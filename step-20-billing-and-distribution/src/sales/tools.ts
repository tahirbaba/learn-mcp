import { uiFor, WIDGETS } from "../widgets/resources";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant } from "../tenant/db";
import { COMPARE_TOPICS, compare } from "./compare";
import { LATEST_YEAR_SQL, QUESTION_NAMES, QUESTIONS } from "./questions";
import { describeSchema } from "./schema-info";
import type { Db } from "../tenant/db";

/** The latest year this company has sales in, or this year if it has none. */
async function latestYear(db: Db, orgId: string): Promise<number> {
  const y = (await db.query<{ y: number | null }>(LATEST_YEAR_SQL, [orgId])).rows[0]?.y;
  return Number(y ?? new Date().getUTCFullYear());
}

/** get_sales_summary's groupings, each answered by one of the named questions. */
const SUMMARY_GROUPS = { month: "monthly_revenue", product: "top_products", customer: "best_customers" } as const;

/**
 * The read-only sales tools. Every query is fixed and parameterized, runs inside
 * forTenant (so row-level security sees the company), and is also filtered by the
 * caller's company (orgId from the verified token) itself. No tool accepts SQL, a table
 * name or a company ID from the model.
 */

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const Row = z.record(z.string(), z.unknown());

const text = (t: string) => [{ type: "text" as const, text: t }];

/**
 * The rows as readable text. Some clients show the model only this text, not
 * structuredContent, so it lists every row the caller asked for (limit is at most 50).
 */
function summarize(rows: Record<string, unknown>[], max = 12): string {
  if (rows.length === 0) return "(no rows)";
  const lines = rows.slice(0, max).map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`).join(", "));
  if (rows.length > max) lines.push(`… and ${rows.length - max} more (see structured content)`);
  return lines.join("\n");
}

export function registerSalesTools(server: McpServer, ctx: TenantContext): void {
  // Queries still say org_id = $1 (the second guard); forTenant(ctx) picks the database.
  const orgId = ctx.orgId;
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Lists the sales database's tables (customers, categories, products, orders, order_items) with their columns, types, primary keys, foreign keys and other constraints, read live from Postgres. Use it when the user asks how the data is organized, what a table holds or how tables relate, or before explaining the design. It shows structure only, no sales data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ name: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const tables = await forTenant(ctx, (db) => describeSchema(db));
        const summary = tables
          .map((t) => `${t.table}: ${t.columns.map((c) => c.name).join(", ")}\n  ${t.constraints.map((c) => c.definition).join("\n  ")}`)
          .join("\n");
        return { content: text(`The sales database has ${tables.length} tables:\n${summary}`), structuredContent: { tables } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, orders_per_month, inactive_customers (no order in the last 90 days of the year), unsold_products and sold_below_list_price. Pick the question closest to what the user asked; if none fits, say so rather than guessing. Amounts are in Pakistani rupees. The year defaults to the latest year that has sales.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which named question to answer."),
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, for example 2025. Leave it out for the latest year with sales."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many rows to return at most (1 to 50)."),
      }),
      outputSchema: z.object({ question: z.string(), description: z.string(), year: z.number().int(), rows: z.array(Row) }),
      annotations: READ_ONLY,
    },
    async ({ question, year, limit }) => {
      try {
        const q = QUESTIONS[question];
        const result = await forTenant(ctx, async (db) => {
          const chosenYear = year ?? (await latestYear(db, orgId));
          const { rows } = await db.query(q.sql, [orgId, chosenYear, limit]);
          return { chosenYear, rows };
        });
        return {
          content: text(`${q.describe} (${result.chosenYear}):\n${summarize(result.rows, limit)}`),
          structuredContent: { question, description: q.describe, year: result.chosenYear, rows: result.rows },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Shows the signed-in user's company sales totals for one year as a BAR CHART (use it for trends, comparisons and overviews), grouped by month, product or customer, plus the year's order count, revenue and average order value. Use it for overviews (\"how did we do this year\", \"which products sell most\") instead of paging through orders with list_orders. The year defaults to the latest year that has sales. Amounts are in Pakistani rupees.",
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]).describe("How to group the totals."),
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, e.g. 2025. Leave it out for the latest year with sales."),
        limit: z.number().int().min(1).max(50).default(12).describe("How many groups to return at most (1 to 50), largest first for products and customers."),
      }),
      // Step 9: the result is shown as the SalesChart widget (a bar chart).
      _meta: uiFor(WIDGETS.salesChart),
      outputSchema: z.object({
        group_by: z.string(),
        year: z.number().int(),
        totals: z.object({ orders: z.number().int(), revenue: z.string(), average_order_value: z.string() }),
        rows: z.array(Row),
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, year, limit }) => {
      try {
        const result = await forTenant(ctx, async (db) => {
          const chosenYear = year ?? (await latestYear(db, orgId));
          const rows = (await db.query(QUESTIONS[SUMMARY_GROUPS[group_by]].sql, [orgId, chosenYear, limit])).rows;
          const totals = (await db.query(QUESTIONS.average_order_value.sql, [orgId, chosenYear, 1])).rows[0];
          return { chosenYear, rows, totals };
        });
        const totals = {
          orders: Number(result.totals.orders),
          revenue: String(result.totals.revenue),
          average_order_value: String(result.totals.average_order_value),
        };
        return {
          content: text(
            `${result.chosenYear}: ${totals.orders} orders, Rs ${totals.revenue} revenue, Rs ${totals.average_order_value} per order on average.\nBy ${group_by}:\n${summarize(result.rows, limit)}`,
          ),
          structuredContent: { group_by, year: result.chosenYear, totals, rows: result.rows },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Asks the same question of the original flat sales spreadsheet and of the normalized (3NF) tables, and reports the differences and the anomalies the flat design causes. Topics: customer_cities (why one customer has two cities in the spreadsheet), product_prices (several prices per product, and the price copied on purpose to order lines) and total_revenue (rows with several products in one cell). Use it when the user asks why the data was normalized or what was wrong with the spreadsheet.",
      inputSchema: z.object({ topic: z.enum(COMPARE_TOPICS).describe("Which comparison to run.") }),
      outputSchema: z.object({
        topic: z.string(),
        flat: z.array(Row),
        normalized: z.array(Row),
        anomalies: z.array(z.string()),
        explanation: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ topic }) => {
      try {
        const result = await forTenant(ctx, (db) => compare(db, orgId, topic));
        return {
          content: text(
            `Flat spreadsheet:\n${summarize(result.flat, 20)}\n\nNormalized tables:\n${summarize(result.normalized, 20)}\n\nAnomalies:\n${result.anomalies.map((a) => `- ${a}`).join("\n")}\n\n${result.explanation}`,
          ),
          structuredContent: result,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
