# Tenancy decision record (step 7)

Stockroom's sales server serves many companies (tenants). Each one's orders, customers and settings must stay invisible to every other company. This record compares the ways to keep them apart, says which one the server uses and why, lists every place the server touches company data, and records the cross-tenant test results.

## The three isolation models

| | **Pool**: shared tables + row-level security | **Bridge**: a schema per tenant | **Silo**: a database (or Neon project) per tenant |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`; Postgres policies hide other companies' rows. One bug in a policy or a role with `BYPASSRLS` could expose everyone, so it needs two guards (policy + `org_id = $1` in every query) and tests | Better: a query can only see the schema on its `search_path`. A wrong `search_path` on a pooled connection leaks, though | Strongest: separate databases; a misrouted query finds nothing |
| **Cost** | Lowest: one database, one Hyperdrive config, one pool | Low money, but the catalogue grows with every tenant (tables × tenants) | Highest: compute, storage, a Hyperdrive config and a pool per tenant. Neon's scale to zero helps, but each project is still billed and has limits |
| **Migrations** | Run once | Run once per schema; must loop and can half-fail | Run once per database; must loop, and every database must end on the same version |
| **Noisy neighbour** | One heavy company slows the shared database. Needs per-company limits (step 11) | Same database, same problem | Contained: a heavy tenant only slows itself |
| **Backups and restore** | Whole-database. Restoring ONE company means copying its rows out of a branch | Per schema, with `pg_dump -n` | Per tenant: Neon branching and point-in-time restore for that one database |
| **Compliance** | Hard to promise "your data is in its own database" or a region | In between | Easy: own database, own region, own keys, can be deleted whole |
| **Onboarding** | A row in D1 and a seed. Instant | Create a schema and migrate it | Create a database, migrate it, create a Hyperdrive config, deploy |

(Neon's [multitenancy guide](https://neon.com/docs/guides/multitenancy) and book chapter 19 make the same trade-offs.)

## Decision

- **Default (shared tier): pool.** Shared tables in the branch's `neondb` database, row-level security FORCEd on every business table, the company set per transaction with `set_config('app.tenant_id', $1, true)`, the Worker connecting as `stockroom_connector` (no `BYPASSRLS`), and every query still saying `org_id = $1`. Small distributors and retailers are price-sensitive; pool is the cheapest and the simplest to run.
- **Enterprise tier: silo.** A company that pays for it (or needs it for compliance) gets a **dedicated database**, `stockroom_enterprise`, behind its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). It gets the **same numbered migrations**, so it also has row-level security as a second guard. In this bootcamp it sits on the same Neon branch as the shared database to stay on the free plan; for a real client it would be its own Neon project, in the region the client asks for.
- **Not chosen: bridge.** It costs nearly what pool costs but adds per-schema migrations and a `search_path` that must be reset on every pooled connection. It gives less than silo for the customers who need real separation.

The tier lives in D1, in the `tenant` table (`organizationId`, `tier`, `databaseBinding`). No row means shared. Only the operator writes it (with a `cf d1 query`); no tool can.

## How the tenant context flows

1. `/mcp` verifies the access token (signature, issuer, audience, expiry).
2. `resolveTenant` (`src/tenant/context.ts`) runs **one D1 query per request**: is this user still a member of the company in the token, with what role, and on which tier? No membership → `403`. A tier and binding that don't agree, or a binding it doesn't know → `403` (it fails closed).
3. `buildServer` hands that one `TenantContext { orgId, userId, role, tier, database, clientId, requestId }` to every tool.
4. Tools call `forTenant(ctx, work)` (`src/tenant/db.ts`), **the tenant router**: it picks `HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE` from the context, opens a transaction, sets the company and runs the tool's queries. Tools never look at the tier.
5. KV keys, Durable Object names and background-work envelopes are built only with `tenantKey`, `tenantObjectName` and `envelopeFor` (`src/tenant/keys.ts`), all starting with `org:<orgId>`.

The company comes **only** from the token, chosen on the sign-in page when the user connects. A token speaks for one company for its whole life; to work in another company the user reconnects. No tool, resource or prompt takes a company or user ID as input, and an extra `org_id` argument is dropped by the input schema.

## Every place the server touches company data

| Where | What | How it gets the company |
| --- | --- | --- |
| `list_orders`, `create_order` | Orders, customers, products in Neon | `forTenant(ctx)` + `org_id = $1` + RLS |
| `describe_schema`, `answer_business_question`, `get_sales_summary`, `compare_designs` | Sales tables and the staging tables in Neon | Same |
| `get_company_settings`, `update_company_settings` | `company_settings` in Neon; cached in KV | Same, and the KV key `tenantKey(ctx, "settings")` = `org:<orgId>:settings` |
| `list_my_companies` | Memberships in D1 | `ctx.userId`; marks `ctx.orgId` as current |
| `list_company_members`, `invite_member`, `remove_member` | Members and invitations in D1 | `ctx.orgId` in every `WHERE`; admin role from `ctx.role` |
| `/accept-invitation` | Invitations in D1 | Better Auth's own endpoint, for the signed-in user only |
| Resources and prompts | None: this server registers no resources or prompts | n/a (the tests check that guessing returns "Method not found") |
| Logs | One `tenant_db` line per transaction | `org:<orgId>`, tier, binding and request ID. No rows, no SQL |

## Roles

Membership decides **which** company's data a call may touch; the role decides **what** it may do there. Both are read from D1 on every request, so a removed member loses access on their next call (even with an unexpired token), and a demoted admin loses the admin tools on their next call. This closes the gap book lesson 18.14 describes, where a removed person's token keeps working until it expires.

Admin-only: `list_company_members`, `update_company_settings`, `invite_member`, `remove_member`. A member gets a clear `403 Forbidden` message. An admin can't remove themself, so a company always keeps an admin.

## Limits (written down on purpose)

- **No email is sent.** `invite_member` returns a link, and the admin shares it. The invitee must sign in with the invited address, **and that address must be verified** (`requireEmailVerificationOnInvitation: true`). Because there is no email sender, the operator verifies an address by hand, with a `cf d1 query` that sets `emailVerified = 1` for that user (see NOTES.md). Without this rule, anyone who signed up with someone else's address could accept their invitation.
- **Removing a member** doesn't revoke their tokens; it doesn't need to, because the next request finds no membership and returns `403`.
- **Changing a company's tier** means copying its rows to the other database and changing its `tenant` row in the same maintenance window. There is no tool for it yet.
- **Settings cache**: KV is eventually consistent, so another location may show old settings for up to about a minute after an update (the entry also expires after 5 minutes).
- **Single sign-on** (optional prompt 6) is not built in this step.
- **Noisy neighbours** on the shared tier have no per-company limit yet (step 11 adds rate limits with Durable Objects).

## Cross-tenant test results

`test/tenancy/` runs with `npm test`, against two test databases (shared and dedicated), as `stockroom_connector` through local Hyperdrive bindings. Company A is shared-tier, company B dedicated. Each has the demo data plus one marked order only it has.

| Attempt (as A, against B) | Result |
| --- | --- |
| Read B's marked data through every read tool | Refused: none of B's data appears, A's own marker does |
| A guessed `list_orders` cursor built from B's newest order | Refused: only A's orders come back |
| `create_order` for B's customer | Refused: "No customer with that email" |
| Guessed resource URIs and prompts with B's ID | Refused: "Method not found" (none exist) |
| Extra `org_id: B` argument on a read and on `update_company_settings` | Ignored: A's data, A's settings changed, B's unchanged |
| KV: read or clear B's settings entry | Refused: keys are `org:<orgId>:settings`, an update clears only the caller's key |
| A query with its `WHERE org_id` removed, in both databases | RLS still returns only the company's own rows; misrouted to the other database, it finds nothing |
| A token for a company the user isn't in | `403` |
| A removed member's unexpired token | `403` on the next request |
| A member, or a demoted admin, calling admin tools | `403 Forbidden` |
| Accepting an invitation as someone else, or with an unverified email | Refused; accepted only after the email is verified |

**Proof the suite can fail** (planted, run, then removed): routing every dedicated company to the shared database failed 4 tests; skipping the admin check failed 4; skipping the membership check failed 5.

Run on 2026-12-12 in Claude's cloud container against a local Postgres 16 (owner without superuser): **88 tests passed** (8 files). Without `TEST_DATABASE_URL`, 28 pass and 60 database tests are skipped.
