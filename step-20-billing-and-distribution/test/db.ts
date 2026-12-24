import { companyUsage } from "../src/state/limits";
import { env } from "cloudflare:workers";
import { Client } from "pg";

/** True when a test database is configured; the database tests skip without one. */
export const hasTestDb = env.TEST_OWNER_URL !== "";

async function open(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  // Same reason as in src/tenant/db.ts: a late socket error must not go unhandled.
  client.on("error", () => {});
  await client.connect();
  return client;
}

export type TestDatabase = "shared" | "dedicated";

/** A connection as a test database's OWNER (default: the shared one). Close it with end(). */
export const ownerClient = (database: TestDatabase = "shared") =>
  open(database === "shared" ? env.TEST_OWNER_URL : env.TEST_ENTERPRISE_OWNER_URL);

/** A connection as stockroom_connector, through the same Hyperdrive binding the Worker uses. */
export const connectorClient = () => open(env.HYPERDRIVE.connectionString);

/**
 * Runs one query as the owner. Row-level security is forced on the owner too, so give the
 * company (orgId) for any business table; it is set for that one transaction, as in forTenant.
 */
export async function query<T extends Record<string, unknown>>(
  sql: string,
  params: unknown[] = [],
  orgId?: string,
  database: TestDatabase = "shared",
): Promise<T[]> {
  const client = await ownerClient(database);
  try {
    await client.query("BEGIN");
    if (orgId) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await client.query<T>(sql, params);
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/** Copies the demo company's sales into a test company, the way `npm run db:seed` does. */
export async function seedCompany(orgId: string, database: TestDatabase = "shared"): Promise<number> {
  const [row] = await query<{ copied: number }>("SELECT copy_demo_company($1) AS copied", [orgId], undefined, database);
  return row?.copied ?? 0;
}

/**
 * Step 20: puts a company on a plan, as the webhook would (billing data lives in the
 * shared database for every tier), and refreshes its CompanyUsage copy of the limit.
 */
export async function setPlan(orgId: string, planId: "free" | "pro" | "business", status: "active" | "canceled" = "active"): Promise<void> {
  await query(
    `INSERT INTO company_plans (org_id, plan_id, status, plan_event_at) VALUES ($1, $2, $3, extract(epoch FROM now())::bigint)
     ON CONFLICT (org_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status, plan_event_at = EXCLUDED.plan_event_at`,
    [orgId, planId, status],
    orgId,
    "shared",
  );
  const [plan] = await query<{ monthly_units: number }>("SELECT monthly_units FROM plans WHERE plan_id = $1", [planId]);
  await companyUsage({ orgId }).setPlan({ plan_id: planId, monthly_units: plan!.monthly_units });
}
