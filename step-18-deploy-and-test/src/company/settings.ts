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
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("1 = January ... 7 = July (Pakistan's fiscal year)."),
  sales_threshold: z.number().min(0).max(100_000_000).describe("An order total at or above this counts as a large sale."),
  monthly_sales_target: z.number().min(1).max(1_000_000_000).describe("Step 15: when a month's sales reach this, sales.threshold_reached fires (once that month)."),
  updated_at: z.string().nullable().describe("When an admin last changed them (ISO 8601), or null for the defaults."),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 10000, monthly_sales_target: 500000, updated_at: null };

/** How long a cached entry lives. The update tool also deletes it, so this is a backstop. */
const CACHE_TTL_SECONDS = 300;

/** Every settings query, in one registry the query check reads. Each says org_id = $1. */
export const SETTINGS_SQL = {
  GET: `SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, monthly_sales_target::float8 AS monthly_sales_target, updated_at
          FROM company_settings
         WHERE org_id = $1`,
  // An upsert: the first update creates the row, later ones change it.
  UPSERT: `INSERT INTO company_settings AS s (org_id, currency, fiscal_year_start_month, sales_threshold, monthly_sales_target, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $6, $5, now())
           ON CONFLICT (org_id) DO UPDATE
              SET currency = EXCLUDED.currency,
                  fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
                  sales_threshold = EXCLUDED.sales_threshold,
                  monthly_sales_target = EXCLUDED.monthly_sales_target,
                  updated_by = EXCLUDED.updated_by,
                  updated_at = now()
            WHERE s.org_id = $1
           RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, monthly_sales_target::float8 AS monthly_sales_target, updated_at`,
} as const;

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: number; monthly_sales_target: number; updated_at: Date | string };

function fromRow(row: Row | undefined): Settings {
  if (!row) return DEFAULT_SETTINGS;
  return Settings.parse({
    currency: row.currency,
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    sales_threshold: Number(row.sales_threshold),
    monthly_sales_target: Number(row.monthly_sales_target),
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

export type SettingsChange = Partial<Pick<Settings, "currency" | "fiscal_year_start_month" | "sales_threshold" | "monthly_sales_target">>;

/** Writes the change to Neon (merged onto the current values), then clears the cache. */
export async function updateSettings(ctx: TenantContext, change: SettingsChange): Promise<Settings> {
  const settings = await forTenant(ctx, async (db: Db) => {
    const current = fromRow((await db.query<Row>(SETTINGS_SQL.GET, [ctx.orgId])).rows[0]);
    const next = { ...current, ...change };
    const { rows } = await db.query<Row>(SETTINGS_SQL.UPSERT, [
      ctx.orgId,
      next.currency,
      next.fiscal_year_start_month,
      next.sales_threshold,
      ctx.userId,
      next.monthly_sales_target,
    ]);
    return fromRow(rows[0]);
  });
  await env.SETTINGS_CACHE.delete(settingsCacheKey(ctx));
  return settings;
}
