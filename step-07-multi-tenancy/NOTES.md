# Step 07 notes: multi-tenant architecture

**Live MCP URL:** https://learn-mcp-step-07.tahirbaba.workers.dev/mcp

The decision record, with the comparison of isolation models, the limits and the cross-tenant results, is in [TENANCY.md](TENANCY.md).

## What changed from step 6

| Area | Step 6 | Step 7 |
| --- | --- | --- |
| Who is calling | `resolveIdentity`: user, company, role | `resolveTenant`: user, company, role, **tier and database**, plus a request ID, once per request (`src/tenant/context.ts`) |
| Reaching data | `forTenant(orgId)`, always the one Hyperdrive config | `forTenant(ctx)`, the **tenant router** (`src/tenant/db.ts`): shared tier → `HYPERDRIVE` (`neondb`), dedicated tier → `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`) |
| Tiers | One database for everyone | A `tenant` table in D1 (D1 migration `0002_tenants.sql`); no row = shared |
| Migrations | One database | `npm run db:migrate -- prod` migrates **every** tenant database (and creates the dedicated one the first time) |
| Names | n/a | `tenantKey`, `tenantObjectName`, `envelopeFor` (`src/tenant/keys.ts`): everything starts with `org:<orgId>` |
| Settings | n/a | `company_settings` in Neon (migration `0008`, with RLS), cached in KV under `org:<orgId>:settings` |
| Company tools | `list_company_members` | + `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` |
| Invitations | n/a | `/accept-invitation` page; only a signed-in user with the invited, **verified** email can accept |
| Tests | 60 | 88 (adds `test/tenancy/`: helpers and the cross-tenant suite) |

## Resources (all new, nothing shared with step 6)

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-07` |
| D1 (auth) | `learn-mcp-step-07-auth` |
| KV (settings cache) | `learn-mcp-step-07-settings` |
| Neon branch | `step-07` (from `step-06`) |
| Tenant databases on it | `neondb` (shared), `stockroom_enterprise` (dedicated) |
| Hyperdrive | `learn-mcp-step-07-db` (shared), `learn-mcp-step-07-enterprise-db` (dedicated), both with caching off |

## Making a company dedicated (operator only)

```bash
npx cf d1 query THE_D1_ID --sql "INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES ('THE_COMPANY_ID', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
```

```bash
npm run db:seed -- prod THE_COMPANY_ID dedicated
```

## Verifying an invitee's email (operator only, because no email is sent)

```bash
npx cf d1 query THE_D1_ID --sql "UPDATE user SET emailVerified = 1 WHERE email = 'invitee@example.com'"
```

## Which database did a company's queries reach?

Every transaction logs one line, for example `{"event":"tenant_db","org":"org:abc…","tier":"dedicated","database":"HYPERDRIVE_ENTERPRISE","requestId":"…"}`. Read it in the Cloudflare dashboard (Workers Logs for `learn-mcp-step-07`) or live with `npx cf observability tail --worker learn-mcp-step-07`. `list_my_companies` also shows the current company's tier.

## Tests

- In Claude's cloud container (local Postgres 16, owner without superuser): **88 passed**.
- Without `TEST_DATABASE_URL`: 28 passed, 60 skipped.
- On my machine against the Neon test branch: TODO

## Testing in Claude

TODO

## Testing in ChatGPT

TODO

## Reflection

TODO (in my own words: what I learned, what was hard and how I got past it, what I will learn next on my own)
