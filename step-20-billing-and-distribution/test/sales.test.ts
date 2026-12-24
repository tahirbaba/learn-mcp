import { beforeAll, describe, expect, it } from "vitest";
import { QUESTION_NAMES } from "../src/sales/questions";
import { hasTestDb, query, seedCompany } from "./db";
import { callTool, rpc } from "./mcp";
import { signUp, tokenFor } from "./users";

// These tests run the real migrations and queries against a real Postgres
// (TEST_DATABASE_URL). A mock could not catch a wrong SQL statement.
describe.skipIf(!hasTestDb)("sales tools on Postgres", () => {
  let token: string;
  let orgId: string;

  beforeAll(async () => {
    const user = await signUp("Sales Rep");
    orgId = user.orgId;
    expect(await seedCompany(orgId)).toBe(180);
    token = await tokenFor(user, orgId);
  });

  it("lists the sales, order, company and search tools, with the right annotations", async () => {
    const { tools } = (await rpc("tools/list", {}, token)).result as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    };
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "add_policy_document",
        "add_to_draft",
        "answer_business_question",
        "approve_report",
        "bulk_import_orders",
        "clear_draft",
        "compare_designs",
        "create_order",
        "describe_schema",
        "find_products",
        "generate_sales_report",
        "get_company_playbook",
        "get_company_settings",
        "get_import_status",
        "get_report_status",
        "get_my_plan",
        "get_sales_summary",
        "invite_member",
        "list_company_members",
        "list_my_companies",
        "list_orders",
        "list_recent_events",
        "open_order_form",
        "remove_member",
        "search_sales_policy",
        "show_sales_dashboard",
        "start_sales_report",
        "submit_draft",
        "update_company_playbook",
        "update_company_settings",
        "upgrade_plan",
        "view_draft",
      ].sort(),
    );
    const writes = new Set(["create_order", "update_company_settings", "invite_member", "remove_member", "add_policy_document", "update_company_playbook", "add_to_draft", "clear_draft", "submit_draft", "bulk_import_orders", "start_sales_report", "approve_report", "generate_sales_report", "upgrade_plan"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!writes.has(tool.name));
      // remove_member destroys a membership; add_policy_document replaces a document's rules;
      // clear_draft throws away the draft order (step 11).
      expect(tool.annotations?.destructiveHint, tool.name).toBe(["remove_member", "add_policy_document", "clear_draft"].includes(tool.name));
    }
  });

  describe("the migrations", () => {
    it("record every migration once, in order", async () => {
      const rows = await query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
      expect(rows.map((r) => r.name)).toEqual([
        "0001_flat_sales.sql",
        "0002_first_normal_form.sql",
        "0003_second_normal_form.sql",
        "0004_third_normal_form.sql",
        "0005_copy_demo_company.sql",
        "0006_connector_role.sql",
        "0007_row_level_security.sql",
        "0008_company_settings.sql",
        "0009_search_by_meaning.sql",
        "0010_company_playbook.sql",
        "0011_order_imports.sql",
        "0012_sales_reports.sql",
        "0013_report_tasks.sql",
        "0014_events.sql",
        "0015_billing.sql",
      ]);
    });

    it("keep every sale: the normalized tables hold the same revenue as the 1NF rows", async () => {
      const [{ flat, normalized }] = await query<{ flat: string; normalized: string }>(
        `SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_1nf WHERE org_id = 'org_demo') AS flat,
                (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = 'org_demo') AS normalized`,
        [],
        "org_demo",
      );
      expect(normalized).toBe(flat);
    });

    it("refuse a row that points at another company's customer", async () => {
      const other = await signUp("Other company");
      await seedCompany(other.orgId);
      const [{ customer_id }] = await query<{ customer_id: string }>(
        "SELECT customer_id FROM customers WHERE org_id = $1 LIMIT 1",
        [other.orgId],
        other.orgId,
      );
      await expect(
        query("INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'X-1', $2, '2025-01-01')", [
          orgId,
          customer_id,
        ], orgId),
      ).rejects.toThrow(/foreign key/);
    });

    it("enforce the CHECK constraints", async () => {
      await expect(query("UPDATE order_items SET quantity = 0 WHERE org_id = $1", [orgId], orgId)).rejects.toThrow(/check constraint/);
    });
  });

  describe("describe_schema", () => {
    it("shows the five tables with their keys", async () => {
      const result = await callTool("describe_schema", {}, token);
      const tables = (result.structuredContent as { tables: { table: string; constraints: { definition: string }[] }[] }).tables;
      expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
      const items = tables.find((t) => t.table === "order_items")!;
      expect(items.constraints.map((c) => c.definition)).toContain("PRIMARY KEY (org_id, order_id, line_no)");
      expect(items.constraints.some((c) => c.definition.startsWith("FOREIGN KEY (org_id, order_id) REFERENCES orders"))).toBe(true);
    });
  });

  describe("answer_business_question", () => {
    it.each(QUESTION_NAMES)("answers %s", async (question) => {
      const result = await callTool("answer_business_question", { question, year: 2025, limit: 5 }, token);
      expect(result.isError).toBeFalsy();
      expect(Array.isArray((result.structuredContent as { rows: unknown[] }).rows)).toBe(true);
    });

    it("uses the latest year with sales when none is given", async () => {
      const result = await callTool("answer_business_question", { question: "monthly_revenue" }, token);
      const out = result.structuredContent as { year: number; rows: { month: string }[] };
      expect(out.year).toBe(2025);
      expect(out.rows).toHaveLength(10); // default limit
      expect(out.rows[0].month).toBe("2025-01");
    });

    it("finds the product that has never been sold", async () => {
      const result = await callTool("answer_business_question", { question: "unsold_products" }, token);
      expect((result.structuredContent as { rows: { product: string }[] }).rows.map((r) => r.product)).toEqual(["Floor Cleaner 1L"]);
    });

    it("rejects a question that isn't on the list", async () => {
      const response = await rpc("tools/call", { name: "answer_business_question", arguments: { question: "DROP TABLE orders" } }, token);
      const result = response.result as { isError?: boolean } | undefined;
      expect(response.error !== undefined || result?.isError === true).toBe(true);
    });
  });

  describe("compare_designs", () => {
    it("shows why the spreadsheet gave Ali Traders two cities", async () => {
      const result = await callTool("compare_designs", { topic: "customer_cities" }, token);
      const out = result.structuredContent as { flat: { customer: string; cities: string[] }[]; normalized: { city: string }[] };
      expect(out.flat).toEqual([expect.objectContaining({ customer: "Ali Traders", cities: ["Islamabad", "Rawalpindi"] })]);
      expect(out.normalized).toEqual([{ customer: "Ali Traders", city: "Islamabad" }]);
    });

    it("shows the revenue a naive sum of the spreadsheet misses", async () => {
      const result = await callTool("compare_designs", { topic: "total_revenue" }, token);
      const out = result.structuredContent as { flat: { rows_with_several_products: number }[]; anomalies: string[] };
      expect(out.flat[0].rows_with_several_products).toBe(5);
      expect(out.anomalies[0]).toMatch(/misses \d+\.\d{2} in revenue/);
    });

    it("explains the price kept on purpose", async () => {
      const result = await callTool("compare_designs", { topic: "product_prices" }, token);
      expect((result.structuredContent as { explanation: string }).explanation).toMatch(/copy on purpose/);
    });
  });
});
