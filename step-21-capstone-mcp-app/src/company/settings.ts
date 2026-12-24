import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Db, forTenant } from "../tenant/db";
import { tenantKey } from "../tenant/keys";

/**
 * Per-company settings: stored in Neon (company_settings, under row-level security) and
 * cached in Workers KV under org:<orgId>:settings, so most reads skip the database.
 *
 * The cache key is built ONLY with tenantKey(ctx, ...), from the verified company, so two
 * companies can never read each other's entry. An update writes Neon first, then deletes
 * the cache entry, so the next read loads the new values. KV is eventually consistent
 * (another location may serve the old entry for up to about a minute), which is fine for
 * settings like these; anything that must be exact belongs in Neon or a Durable Object.
 */

export const CURRENCIES = ["PKR", "USD", "AED", "SAR", "GBP", "EUR"] as const;

export const Settings = z.object({
  currency: z.enum(CURRENCIES),
  approval_threshold: z
    .number()
    .min(0)
    .max(100_000_000)
    .describe("A purchase order whose total is at or above this needs a manager's approval; below it, it is approved when created."),
  default_lead_time_days: z.number().int().min(1).max(120).describe("Days a supplier takes to deliver when the supplier has no lead time of its own."),
  updated_at: z.string().nullable().describe("When a manager last changed them (ISO 8601), or null for the defaults."),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = { currency: "PKR", approval_threshold: 50000, default_lead_time_days: 7, updated_at: null };

/** How long a cached entry lives. The update tool also deletes it, so this is a backstop. */
const CACHE_TTL_SECONDS = 300;

/** Every settings query, in one registry the query check reads. Each says org_id = $1. */
export const SETTINGS_SQL = {
  GET: `SELECT currency, approval_threshold::float8 AS approval_threshold, default_lead_time_days, updated_at
          FROM company_settings
         WHERE org_id = $1`,
  // An upsert: the first update creates the row, later ones change it.
  UPSERT: `INSERT INTO company_settings AS s (org_id, currency, approval_threshold, default_lead_time_days, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (org_id) DO UPDATE
              SET currency = EXCLUDED.currency,
                  approval_threshold = EXCLUDED.approval_threshold,
                  default_lead_time_days = EXCLUDED.default_lead_time_days,
                  updated_by = EXCLUDED.updated_by,
                  updated_at = now()
            WHERE s.org_id = $1
           RETURNING currency, approval_threshold::float8 AS approval_threshold, default_lead_time_days, updated_at`,
} as const;

type Row = { currency: string; approval_threshold: number; default_lead_time_days: number; updated_at: Date | string };

function fromRow(row: Row | undefined): Settings {
  if (!row) return DEFAULT_SETTINGS;
  return Settings.parse({
    currency: row.currency,
    approval_threshold: Number(row.approval_threshold),
    default_lead_time_days: Number(row.default_lead_time_days),
    updated_at: new Date(row.updated_at).toISOString(),
  });
}

export const settingsCacheKey = (ctx: Pick<TenantContext, "orgId">) => tenantKey(ctx, "settings");

/** The company's settings, from the KV cache if it has them, else from Neon (and cached). */
export async function getSettings(ctx: TenantContext): Promise<{ settings: Settings; cached: boolean }> {
  const key = settingsCacheKey(ctx);
  const hit = await env.SETTINGS_CACHE.get(key, "json");
  const parsed = Settings.safeParse(hit);
  if (parsed.success) return { settings: parsed.data, cached: true };

  const settings = await forTenant(ctx, async (db: Db) => fromRow((await db.query<Row>(SETTINGS_SQL.GET, [ctx.orgId])).rows[0]));
  await env.SETTINGS_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, cached: false };
}

export type SettingsChange = Partial<Pick<Settings, "currency" | "approval_threshold" | "default_lead_time_days">>;

/** Writes the change to Neon (merged onto the current values), then clears the cache. */
export async function updateSettings(ctx: TenantContext, change: SettingsChange): Promise<Settings> {
  const settings = await forTenant(ctx, async (db: Db) => {
    const current = fromRow((await db.query<Row>(SETTINGS_SQL.GET, [ctx.orgId])).rows[0]);
    const next = { ...current, ...change };
    const { rows } = await db.query<Row>(SETTINGS_SQL.UPSERT, [ctx.orgId, next.currency, next.approval_threshold, next.default_lead_time_days, ctx.userId]);
    return fromRow(rows[0]);
  });
  await env.SETTINGS_CACHE.delete(settingsCacheKey(ctx));
  return settings;
}
