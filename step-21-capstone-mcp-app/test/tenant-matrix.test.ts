import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/tenant/db";
import { connectorClient, hasTestDb, ownerClient, query, seedCompany } from "./db";
import { callTool } from "./mcp";
import { signUp, tokenFor } from "./users";

/** A shared-tier company, the way resolveTenant routes one with no tenant row. */
const shared = (orgId: string) => ({ orgId, tier: "shared" as const, database: "HYPERDRIVE" as const });

/**
 * The data matrix (book lesson 19.12): act as company A against EVERY business table and
 * EVERY tool, and find nothing of company B's. Then plant bugs and prove the matrix
 * catches them, because a test that can't fail proves nothing.
 *
 * A and B each get the demo data plus one row only they have, with a marker in its name,
 * so a leak of B's data into A's answers is easy to spot.
 */

const TABLES = ["categories", "suppliers", "products", "purchase_orders", "purchase_order_lines", "stock_movements", "company_settings", "company_playbooks"] as const;
const MARK_A = "Matrix Only A";
const MARK_B = "Matrix Only B";

/** Adds a supplier, product, stock and purchase order that only this company has. */
async function addMarkedRows(orgId: string, mark: string) {
  await query(
    `WITH cat AS (SELECT category_id FROM categories WHERE org_id = $1 ORDER BY category_id LIMIT 1),
          s AS (INSERT INTO suppliers (org_id, name, terms) VALUES ($1, $2 || ' Supplier', $2 || ' terms') RETURNING supplier_id),
          p AS (INSERT INTO products (org_id, sku, name, category_id, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
                SELECT $1, upper(replace($2, ' ', '-')), $2 || ' Product', cat.category_id, 100, 50, 10, s.supplier_id FROM cat, s RETURNING product_id),
          m AS (INSERT INTO stock_movements (org_id, product_id, quantity, kind, note, created_by) SELECT $1, product_id, 5, 'receipt', $2 || ' note', 'test' FROM p),
          o AS (INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, note, created_by)
                SELECT $1, 900, supplier_id, 'awaiting_approval', $2 || ' PO', 'test' FROM s RETURNING po_id)
     INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) SELECT $1, o.po_id, 1, p.product_id, 3, 100 FROM o, p`,
    [orgId, mark],
    orgId,
  );
  await query("INSERT INTO company_settings (org_id, updated_by) VALUES ($1, 'test') ON CONFLICT DO NOTHING", [orgId], orgId);
  await query("INSERT INTO company_playbooks (org_id, reorder_rules, updated_by) VALUES ($1, $2, 'test') ON CONFLICT DO NOTHING", [orgId, `${mark} rules`], orgId);
}

/** Keys of one of B's rows in each table, so the matrix can try to write "for B". */
type OtherKeys = { category_id: string; product_id: string; supplier_id: string; po_id: string };

/** Runs one statement in a savepoint and reports how it ended, without aborting the transaction. */
async function attempt(db: Client, sql: string, params: unknown[]): Promise<{ rows: number } | { refused: string }> {
  await db.query("SAVEPOINT attempt");
  try {
    const result = await db.query(sql, params);
    await db.query("RELEASE SAVEPOINT attempt");
    return { rows: result.rowCount ?? 0 };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT attempt");
    const e = error as { code?: string; message?: string };
    // 42501: refused by a row-level security policy, or no privilege at all. Both are a "no".
    if (e.code === "42501") return { refused: e.message ?? "refused" };
    throw error;
  }
}

/**
 * The table half of the matrix. `db` is already acting as the connector with company A
 * set for its transaction. Returns every leak it finds, as readable sentences.
 */
async function tableLeaks(db: Client, a: string, b: string, other: OtherKeys): Promise<string[]> {
  const leaks: string[] = [];
  for (const table of TABLES) {
    const seen = (await db.query(`SELECT count(*) FILTER (WHERE org_id <> $1)::int AS foreign_rows, count(*)::int AS all_rows FROM ${table}`, [a])).rows[0];
    if (seen.foreign_rows > 0) leaks.push(`${table}: read ${seen.foreign_rows} rows of another company`);
    if (seen.all_rows === 0) leaks.push(`${table}: read none of its own rows (the company isn't reaching the database)`);

    const update = await attempt(db, `UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [b]);
    if ("rows" in update && update.rows > 0) leaks.push(`${table}: updated ${update.rows} rows of another company`);
    const del = await attempt(db, `DELETE FROM ${table} WHERE org_id = $1`, [b]);
    if ("rows" in del && del.rows > 0) leaks.push(`${table}: deleted ${del.rows} rows of another company`);
  }

  // Writing a row FOR the other company, with keys that really exist in its data.
  const inserts: Record<string, [string, unknown[]]> = {
    categories: ["INSERT INTO categories (org_id, name) VALUES ($1, 'matrix category')", [b]],
    suppliers: ["INSERT INTO suppliers (org_id, name) VALUES ($1, 'matrix supplier')", [b]],
    products: ["INSERT INTO products (org_id, sku, name, category_id, unit_cost) VALUES ($1, 'MATRIX-X', 'matrix product', $2, 1)", [b, other.category_id]],
    purchase_orders: ["INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, created_by) VALUES ($1, 999, $2, 'approved', 'x')", [b, other.supplier_id]],
    purchase_order_lines: ["INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost) VALUES ($1, $2, 49, $3, 1, 1)", [b, other.po_id, other.product_id]],
    stock_movements: ["INSERT INTO stock_movements (org_id, product_id, quantity, kind, created_by) VALUES ($1, $2, 1000, 'adjustment', 'x')", [b, other.product_id]],
    company_settings: ["INSERT INTO company_settings (org_id, updated_by) VALUES ($1, 'x') ON CONFLICT DO NOTHING", [b]],
    company_playbooks: ["INSERT INTO company_playbooks (org_id, updated_by) VALUES ($1, 'x') ON CONFLICT DO NOTHING", [b]],
  };
  for (const table of TABLES) {
    const [sql, params] = inserts[table];
    const insert = await attempt(db, sql, params);
    if ("rows" in insert) leaks.push(`${table}: inserted a row for another company`);
  }

  // Moving one of A's own rows over to B must be refused too (WITH CHECK on UPDATE).
  const move = await attempt(db, "UPDATE suppliers SET org_id = $2 WHERE org_id = $1 AND name LIKE 'Matrix%'", [a, b]);
  if ("rows" in move && move.rows > 0) leaks.push("suppliers: moved a row to another company");
  return leaks;
}

/** The tool half of the matrix: every answer must hold A's marker and never B's. */
function toolLeak(name: string, result: unknown): string | null {
  const json = JSON.stringify(result);
  if (json.includes(MARK_B)) return `${name}: answered with another company's data`;
  if (!json.includes(MARK_A)) return `${name}: didn't return the company's own data`;
  return null;
}

/** Runs the table matrix as the connector, the way the Worker connects, then rolls back. */
async function matrixAsConnector(a: string, b: string, other: OtherKeys): Promise<string[]> {
  const db = await connectorClient();
  try {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
    return await tableLeaks(db, a, b, other);
  } finally {
    await db.query("ROLLBACK").catch(() => {});
    await db.end();
  }
}

describe.skipIf(!hasTestDb)("tenant isolation: the data matrix", () => {
  let a: string;
  let b: string;
  let tokenA: string;
  let otherKeys: OtherKeys;

  beforeAll(async () => {
    const alice = await signUp("Company A admin");
    const bob = await signUp("Company B admin");
    a = alice.orgId;
    b = bob.orgId;
    await seedCompany(a, "a");
    await seedCompany(b, "a");
    await addMarkedRows(a, MARK_A);
    await addMarkedRows(b, MARK_B);
    tokenA = await tokenFor(alice, a);
    const [keys] = await query<OtherKeys>(
      `SELECT (SELECT category_id::text FROM categories WHERE org_id = $1 LIMIT 1) AS category_id,
              (SELECT product_id::text FROM products WHERE org_id = $1 LIMIT 1) AS product_id,
              (SELECT supplier_id::text FROM suppliers WHERE org_id = $1 LIMIT 1) AS supplier_id,
              (SELECT po_id::text FROM purchase_orders WHERE org_id = $1 LIMIT 1) AS po_id`,
      [b],
      b,
    );
    otherKeys = keys;
  });

  it("finds nothing of company B's in any table, read or write, as company A", async () => {
    expect(await matrixAsConnector(a, b, otherKeys)).toEqual([]);
  });

  it("finds nothing of company B's in any tool's answer to company A", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_stock", { search: "Matrix", limit: 50 }],
      ["list_stock", { only_low: true, limit: 50 }],
      ["get_product", { sku: "MATRIX-ONLY-A" }],
      ["list_suppliers", {}],
      ["list_purchase_orders", { limit: 50 }],
      ["get_purchase_order", { po_ref: "PO-0900" }],
      ["open_reorder_form", {}],
      ["show_inventory_dashboard", {}],
      ["get_company_playbook", {}],
    ];
    const leaks: string[] = [];
    for (const [name, args] of calls) {
      const result = await callTool(name, args, tokenA);
      expect(result.isError, name).toBeFalsy();
      // The reorder form leaves out products already on an open order (A's marked one is),
      // so for it only the "nothing of B's" half applies.
      const label = `${name} ${JSON.stringify(args)}`;
      const leak = name === "open_reorder_form" ? (JSON.stringify(result).includes(MARK_B) ? `${label}: answered with another company's data` : null) : toolLeak(label, result);
      if (leak) leaks.push(leak);
    }
    expect(leaks).toEqual([]);
  });

  it("gives the same 'not found' for another company's product, supplier and order as for ones that don't exist", async () => {
    const pairs: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["get_product", { sku: "MATRIX-ONLY-B" }, { sku: "NOBODY-SKU" }],
      ["create_purchase_order", { supplier: "Matrix Only B Supplier", lines: [{ sku: "RICE-BAS-5", quantity: 1 }] }, { supplier: "Nobody Supplier", lines: [{ sku: "RICE-BAS-5", quantity: 1 }] }],
      ["create_purchase_order", { supplier: "Indus Grain Traders", lines: [{ sku: "MATRIX-ONLY-B", quantity: 1 }] }, { supplier: "Indus Grain Traders", lines: [{ sku: "NOBODY-SKU", quantity: 1 }] }],
      ["record_stock_movement", { sku: "MATRIX-ONLY-B", kind: "sale", quantity: 1 }, { sku: "NOBODY-SKU", kind: "sale", quantity: 1 }],
    ];
    for (const [tool, theirs, nobody] of pairs) {
      const a1 = await callTool(tool, theirs, tokenA);
      const a2 = await callTool(tool, nobody, tokenA);
      expect(a1.isError, tool).toBe(true);
      const norm = (r: { content: { text: string }[] }) => r.content[0]!.text.replace(/MATRIX-ONLY-B|NOBODY-SKU|Matrix Only B Supplier|Nobody Supplier/g, "X");
      expect(norm(a1), tool).toBe(norm(a2));
    }
    // A's own PO-0900 exists; B's PO-0900 is never shown: A sees only its own.
    const po = await callTool("get_purchase_order", { po_ref: "PO-0900" }, tokenA);
    expect(JSON.stringify(po)).not.toContain(MARK_B);
  });

  it("fails closed: with no company set, the connector sees no rows and can write none", async () => {
    const db = await connectorClient();
    try {
      await db.query("BEGIN");
      for (const table of TABLES) {
        const { rows } = await db.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
      const insert = await attempt(db, "INSERT INTO categories (org_id, name) VALUES ($1, 'no company')", [a]);
      expect("refused" in insert).toBe(true);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      await db.end();
    }
  });

  describe("planted bugs the matrix must catch", () => {
    it("bug 1: a policy whose WITH CHECK is true lets company A write company B's purchase orders", async () => {
      // Plant the bug inside an owner transaction, act as the connector in the same
      // transaction, then roll everything back: the real policy is never changed.
      const db = await ownerClient();
      try {
        await db.query("BEGIN");
        await db.query("ALTER POLICY tenant_isolation ON purchase_orders WITH CHECK (true)");
        await db.query("SET LOCAL ROLE stockroom_connector");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
        const leaks = await tableLeaks(db, a, b, otherKeys);
        expect(leaks).toContain("purchase_orders: inserted a row for another company");
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        await db.end();
      }
    });

    it("bug 2: a query outside forTenant (no company set) is caught: it returns none of the company's own data", async () => {
      // The buggy version of list_suppliers: right SQL, but run on a bare
      // connection instead of inside forTenant, so app.tenant_id is never set.
      const db = await connectorClient();
      let rows: unknown[];
      try {
        rows = (await db.query("SELECT s.name FROM suppliers s WHERE s.org_id = $1 AND s.name LIKE 'Matrix%'", [a])).rows;
      } finally {
        await db.end();
      }
      expect(toolLeak("suppliers outside forTenant", rows)).toBe("suppliers outside forTenant: didn't return the company's own data");

      // The fixed version, inside forTenant, passes the same check.
      const fixed = await forTenant(shared(a), async (tx) => (await tx.query("SELECT s.name FROM suppliers s WHERE s.org_id = $1 AND s.name LIKE 'Matrix%'", [a])).rows);
      expect(toolLeak("suppliers in forTenant", fixed)).toBeNull();
    });

    it("bug 3: a query with no org_id filter is NOT caught by the matrix, because row-level security still hides B", async () => {
      // This is why test/query-check.test.ts exists: only a check of the queries
      // themselves catches a missing filter while the policies are still doing their job.
      const unfiltered = await forTenant(shared(a), async (tx) => (await tx.query("SELECT s.name FROM suppliers s WHERE s.name LIKE 'Matrix%'")).rows);
      expect(toolLeak("suppliers without org_id", unfiltered)).toBeNull(); // the matrix sees nothing wrong
    });
  });
});

describe.skipIf(!hasTestDb)("the roles and the gaps row-level security doesn't cover (lesson 19.10)", () => {
  it("the connector role has no BYPASSRLS, isn't a superuser and owns nothing", async () => {
    const [role] = await query<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; owns: number }>(
      `SELECT rolbypassrls, rolsuper, rolcreaterole,
              (SELECT count(*)::int FROM pg_class WHERE relowner = r.oid) AS owns
         FROM pg_roles r WHERE rolname = 'stockroom_connector'`,
    );
    expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, owns: 0 });
  });

  it("forces row-level security, with USING and WITH CHECK, on every table that has org_id", async () => {
    const tables = await query<{ name: string; enabled: boolean; forced: boolean; policies: number; checked: number }>(
      `SELECT c.relnamespace::regnamespace || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
                  AND pg_get_expr(p.polwithcheck, p.polrelid) LIKE '%app.tenant_id%') AS checked
         FROM pg_class c
        WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id')
        ORDER BY 1`,
    );
    expect(tables.length).toBe(8); // the 6 inventory tables, company_settings and company_playbooks
    for (const t of tables) {
      expect(t, t.name).toEqual(expect.objectContaining({ enabled: true, forced: true, policies: 1, checked: 1 }));
    }
  });

  it("the connector can't change the schema, turn the guard off, or rewrite stock history", async () => {
    const db = await connectorClient();
    try {
      for (const sql of [
        "ALTER TABLE purchase_orders DISABLE ROW LEVEL SECURITY",
        "DROP POLICY tenant_isolation ON purchase_orders",
        "CREATE TABLE sneaky (id int)",
        "TRUNCATE stock_movements",
        "SELECT seed_inventory('org_x', 'a')",
      ]) {
        await expect(db.query(sql), sql).rejects.toThrow(/must be owner|permission denied/);
      }
      // Movements and PO lines are history: the connector may add them, never change or delete them.
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', 'org_x', true)");
      await expect(db.query("UPDATE stock_movements SET quantity = 1")).rejects.toThrow(/permission denied/);
      await db.query("ROLLBACK");
      await db.query("BEGIN");
      await expect(db.query("DELETE FROM purchase_order_lines")).rejects.toThrow(/permission denied/);
      await db.query("ROLLBACK");
    } finally {
      await db.end();
    }
  });

  it("no role may TRUNCATE a business table, and there's no SECURITY DEFINER function or unsafe view", async () => {
    const [gaps] = await query<{ truncatable: number; definers: number; unsafe_views: number; matviews: number }>(
      `SELECT
         (SELECT count(*)::int FROM pg_class c, unnest(ARRAY['stockroom_connector', current_user]) AS r(name)
           WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace
             AND has_table_privilege(r.name, c.oid, 'TRUNCATE')) AS truncatable,
         (SELECT count(*)::int FROM pg_proc WHERE prosecdef AND pronamespace = 'public'::regnamespace) AS definers,
         (SELECT count(*)::int FROM pg_class c WHERE c.relkind = 'v' AND c.relnamespace = 'public'::regnamespace
             AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)) AS unsafe_views,
         (SELECT count(*)::int FROM pg_class c WHERE c.relkind = 'm' AND c.relnamespace = 'public'::regnamespace) AS matviews`,
    );
    expect(gaps).toEqual({ truncatable: 0, definers: 0, unsafe_views: 0, matviews: 0 });
  });
});
