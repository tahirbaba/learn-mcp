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

const TABLES = ["categories", "products", "customers", "orders", "order_items", "staging.flat_sales"] as const;
const MARK_A = "Matrix Only A";
const MARK_B = "Matrix Only B";

/** Adds a customer, product and order that only this company has. */
async function addMarkedOrder(orgId: string, mark: string) {
  await query(
    `WITH cat AS (SELECT category_id FROM categories WHERE org_id = $1 ORDER BY category_id LIMIT 1),
          p AS (INSERT INTO products (org_id, name, category_id, list_price) SELECT $1, $2 || ' Product', category_id, 100 FROM cat RETURNING product_id),
          c AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2 || ' Traders', lower(replace($2, ' ', '-')) || '@matrix.example', $2 || ' City') RETURNING customer_id),
          o AS (INSERT INTO orders (org_id, order_ref, customer_id, order_date) SELECT $1, $2 || ' Order', customer_id, '2025-12-31' FROM c RETURNING order_id)
     INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, o.order_id, 1, p.product_id, 1, 100 FROM o, p`,
    [orgId, mark],
    orgId,
  );
}

/** Keys of one of B's rows in each table, so the matrix can try to write "for B". */
type OtherKeys = { category_id: string; product_id: string; customer_id: string; order_id: string };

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
    products: ["INSERT INTO products (org_id, name, category_id, list_price) VALUES ($1, 'matrix product', $2, 1)", [b, other.category_id]],
    customers: ["INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'matrix', 'm@matrix.example', 'X')", [b]],
    orders: ["INSERT INTO orders (org_id, order_ref, customer_id, order_date) VALUES ($1, 'MATRIX-1', $2, '2025-01-01')", [b, other.customer_id]],
    order_items: [
      "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 999, $3, 1, 1)",
      [b, other.order_id, other.product_id],
    ],
    "staging.flat_sales": [
      `INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       VALUES ($1, 'MATRIX-1', '2025-01-01', 'm', 'm@matrix.example', 'X', 'p', 'c', '1', '1')`,
      [b],
    ],
  };
  for (const table of TABLES) {
    const [sql, params] = inserts[table];
    const insert = await attempt(db, sql, params);
    if ("rows" in insert) leaks.push(`${table}: inserted a row for another company`);
  }

  // Moving one of A's own rows over to B must be refused too (WITH CHECK on UPDATE).
  const move = await attempt(db, "UPDATE categories SET org_id = $2 WHERE org_id = $1 AND name = 'Beverages'", [a, b]);
  if ("rows" in move && move.rows > 0) leaks.push("categories: moved a row to another company");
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
    await seedCompany(a);
    await seedCompany(b);
    await addMarkedOrder(a, MARK_A);
    await addMarkedOrder(b, MARK_B);
    tokenA = await tokenFor(alice, a);
    const [keys] = await query<OtherKeys>(
      `SELECT (SELECT category_id::text FROM categories WHERE org_id = $1 LIMIT 1) AS category_id,
              (SELECT product_id::text FROM products WHERE org_id = $1 LIMIT 1) AS product_id,
              (SELECT customer_id::text FROM customers WHERE org_id = $1 LIMIT 1) AS customer_id,
              (SELECT order_id::text FROM orders WHERE org_id = $1 LIMIT 1) AS order_id`,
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
      ["list_orders", { customer: "Matrix", limit: 50 }],
      ["list_orders", { product: "Matrix", limit: 50 }],
      ["list_orders", { from: "2025-12-31", to: "2025-12-31", limit: 50 }],
      ["get_sales_summary", { group_by: "customer", limit: 50 }],
      ["get_sales_summary", { group_by: "product", limit: 50 }],
      ["answer_business_question", { question: "best_customers", limit: 50 }],
      ["answer_business_question", { question: "top_products", limit: 50 }],
      ["answer_business_question", { question: "revenue_by_city", limit: 50 }],
    ];
    const leaks: string[] = [];
    for (const [name, args] of calls) {
      const result = await callTool(name, args, tokenA);
      expect(result.isError, name).toBeFalsy();
      const leak = toolLeak(`${name} ${JSON.stringify(args)}`, result);
      if (leak) leaks.push(leak);
    }
    expect(leaks).toEqual([]);
  });

  it("gives the same 'not found' for another company's customer as for one that doesn't exist", async () => {
    const order = (email: string) => callTool("create_order", { customer_email: email, items: [{ product: "Sugar 1kg", quantity: 1 }] }, tokenA);
    const theirs = await order("matrix-only-b@matrix.example"); // exists, but only in company B
    const nobody = await order("nobody@matrix.example"); // exists nowhere
    expect(theirs.isError).toBe(true);
    expect(theirs.content).toEqual(nobody.content);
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
    it("bug 1: a policy whose WITH CHECK is true lets company A write company B's orders", async () => {
      // Plant the bug inside an owner transaction, act as the connector in the same
      // transaction, then roll everything back: the real policy is never changed.
      const db = await ownerClient();
      try {
        await db.query("BEGIN");
        await db.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)");
        await db.query("SET LOCAL ROLE stockroom_connector");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
        const leaks = await tableLeaks(db, a, b, otherKeys);
        expect(leaks).toContain("orders: inserted a row for another company");
      } finally {
        await db.query("ROLLBACK").catch(() => {});
        await db.end();
      }
    });

    it("bug 2: a query outside forTenant (no company set) is caught: it returns none of the company's own data", async () => {
      // The buggy version of list_orders' summary: right SQL, but run on a bare
      // connection instead of inside forTenant, so app.tenant_id is never set.
      const db = await connectorClient();
      let rows: unknown[];
      try {
        rows = (await db.query("SELECT c.name FROM customers c WHERE c.org_id = $1 AND c.name LIKE 'Matrix%'", [a])).rows;
      } finally {
        await db.end();
      }
      expect(toolLeak("customers outside forTenant", rows)).toBe("customers outside forTenant: didn't return the company's own data");

      // The fixed version, inside forTenant, passes the same check.
      const fixed = await forTenant(shared(a), async (tx) => (await tx.query("SELECT c.name FROM customers c WHERE c.org_id = $1 AND c.name LIKE 'Matrix%'", [a])).rows);
      expect(toolLeak("customers in forTenant", fixed)).toBeNull();
    });

    it("bug 3: a query with no org_id filter is NOT caught by the matrix, because row-level security still hides B", async () => {
      // This is why test/query-check.test.ts exists: only a check of the queries
      // themselves catches a missing filter while the policies are still doing their job.
      const unfiltered = await forTenant(shared(a), async (tx) => (await tx.query("SELECT c.name FROM customers c WHERE c.name LIKE 'Matrix%'")).rows);
      expect(toolLeak("customers without org_id", unfiltered)).toBeNull(); // the matrix sees nothing wrong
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
        WHERE c.relkind = 'r' AND c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id')
        ORDER BY 1`,
    );
    expect(tables.length).toBe(21); // the 9 sales tables, company_settings (step 7), the two policy tables (step 8), company_playbooks (step 10), imports, import_rows (step 12), sales_reports (step 13), events and event_webhooks (step 15), company_plans, checkout_sessions and stripe_events (step 20)
    // Step 20: checkout_sessions has one more policy, the webhook's SELECT-only lookup by
    // exact session or subscription ID (db/migrations/0015_billing.sql).
    for (const t of tables) {
      const policies = t.name === "public.checkout_sessions" ? 2 : 1;
      expect(t, t.name).toEqual(expect.objectContaining({ enabled: true, forced: true, policies, checked: 1 }));
    }
  });

  it("the connector can't change the schema or turn the guard off", async () => {
    const db = await connectorClient();
    try {
      for (const sql of [
        "ALTER TABLE orders DISABLE ROW LEVEL SECURITY",
        "DROP POLICY tenant_isolation ON orders",
        "CREATE TABLE sneaky (id int)",
        "TRUNCATE orders",
        "SELECT copy_demo_company('org_x')",
      ]) {
        await expect(db.query(sql), sql).rejects.toThrow(/must be owner|permission denied/);
      }
    } finally {
      await db.end();
    }
  });

  it("no role may TRUNCATE a business table, and there's no SECURITY DEFINER function or unsafe view", async () => {
    const [gaps] = await query<{ truncatable: number; definers: number; unsafe_views: number; matviews: number }>(
      `SELECT
         (SELECT count(*)::int FROM pg_class c, unnest(ARRAY['stockroom_connector', current_user]) AS r(name)
           WHERE c.relkind = 'r' AND c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
             AND has_table_privilege(r.name, c.oid, 'TRUNCATE')) AS truncatable,
         (SELECT count(*)::int FROM pg_proc WHERE prosecdef AND pronamespace IN ('public'::regnamespace, 'staging'::regnamespace)) AS definers,
         (SELECT count(*)::int FROM pg_class c WHERE c.relkind = 'v' AND c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)
             AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)) AS unsafe_views,
         (SELECT count(*)::int FROM pg_class c WHERE c.relkind = 'm' AND c.relnamespace IN ('public'::regnamespace, 'staging'::regnamespace)) AS matviews`,
    );
    expect(gaps).toEqual({ truncatable: 0, definers: 0, unsafe_views: 0, matviews: 0 });
  });
});
