# Step 21 notes: Stockroom Inventory (capstone)

**Live /mcp URL:** TODO after deploy: `https://learn-mcp-step-21.muhammadtahirhasnidev.workers.dev/mcp`

**Project defence video:** TODO (link)
**Demo video (up to 3 minutes):** TODO (link)

> Claude drafted this file. Everything marked **TODO** is yours to write or confirm: the reflection, the reading paragraph, the evaluation results, and whether you keep each extra. Change anything that doesn't match what you decide.

## The product

Stockroom Inventory is an inventory and purchasing app for small distributors and retailers. Their staff run the stockroom from Claude or ChatGPT: they check stock, record sales and counts, reorder what is running low, and managers approve purchase orders. The right screen appears in the chat.

**Roles.** A company admin is a **manager**: approves and cancels purchase orders, adds suppliers, changes settings and the playbook, manages members. A member is **staff**: reads everything, records stock movements, creates purchase orders, receives deliveries, builds a draft.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    C[Claude / Claude Desktop]
    G[ChatGPT]
  end
  C -- "Streamable HTTP /mcp + OAuth token" --> W
  G -- "Streamable HTTP /mcp + OAuth token" --> W
  subgraph W[Worker learn-mcp-step-21]
    A[Better Auth: sign-in, tokens] --> T[Tenant context: company, user, role, tier]
    T --> TL[Tools: stock, suppliers, purchase orders, dashboard, company]
    T --> SK[Skills: weekly-reorder-review + company playbook]
    T --> UI[ui:// widgets: stock table, reorder form, PO card, dashboard]
    TL --> R[Tenant router forTenant]
  end
  A --- D1[(D1: sign-in data)]
  TL --- KV[(KV: org:id:settings cache)]
  TL --- DO[(Durable Object per user: PO draft, rate limit)]
  R -- Hyperdrive, role stockroom_connector --> N1[(Neon neondb: shared tables + RLS)]
  R -- Hyperdrive --> N2[(Neon stockroom_enterprise: dedicated company)]
```

**Data (3NF, `db/migrations/0002_inventory.sql`).** `categories`, `suppliers`, `products`, `stock_movements`, `purchase_orders`, `purchase_order_lines`, plus `company_settings` and `company_playbooks`. Every table has `org_id`, its foreign keys include `org_id`, and row-level security is forced on all of them. Stock on hand is always `SUM(stock_movements.quantity)`, never a stored number, and the connector role can only INSERT movements and PO lines (never change or delete history).

**Purchase-order life.** created → `awaiting_approval` (total ≥ the company's `approval_threshold`, default 50,000) or `approved` (below it) → `received` (stock receipts recorded in the same transaction) | `cancelled` (manager, typed confirmation).

## Core rows

| Requirement | How it is met |
| --- | --- |
| Remote server, good tools | 25 tools (`src/inventory/`, `src/company/`, `src/skills/tools.ts`, `src/state/draft-tools.ts`), each with a tight Zod schema, annotations and recoverable error text |
| Sign-in, many companies | Better Auth + D1 with the organization plugin; manager and staff roles re-checked on every request |
| Tenant isolation | Company only from the token; `org_id = $1` in every query (`test/query-check.test.ts`) plus forced RLS; KV keys and Durable Object names start with `org:<id>`; `test/tenant-matrix.test.ts` and `test/tenancy/cross-tenant.test.ts` |
| Business data | The 3NF schema above, seeded for two sample companies (`npm run db:seed -- prod <id> a` grocery, `b` household) |
| Screens in the chat | `list_stock` → stock table, `open_reorder_form` → reorder form, `get_purchase_order` / `create_purchase_order` / approve / receive → PO card, `show_inventory_dashboard` → KPI dashboard |
| Safe against attack | `SECURITY.md`: threat model, typed confirmations for cancel, clear-draft and remove-member, the injection test on stock notes and supplier terms |
| Proven and observable | 105 tests in the Workers runtime; `evals/tool-choice.json` (25 prompts) and `evals/manual-pass.md`; structured logs and traces (`OBSERVABILITY.md`) |
| Production | `environments.ts` (production and staging), `.github/workflows/step-21-ci.yml` (tests, staging, production behind an approval), the release checklist below |
| A price | See "Price" below (TODO: confirm) |

## Extras (proposed by Claude; TODO: confirm or change each)

**1. Skills over MCP (step 10): `weekly-reorder-review` + each company's playbook.**
- *Need:* every week the same review happens (what's low, what's waiting for approval, what arrived), and each company has its own rules ("order rice in multiples of 50", "orders over the threshold: the owner approves").
- *Why not simpler:* putting this in tool descriptions would make them long and would be the same for every company; the playbook must differ per company and be served only to that company (`cacheScope: private`).
- *Cost:* nothing extra to run: one small row per company in Neon.
- *Fallback:* clients without the Skills extension use `get_company_playbook` and the same tools step by step.

**2. Durable Objects (step 11): the draft purchase order and the write rate limit.**
- *Need:* staff build an order over several messages ("add 50 basmati… and 20 canola too") and must not lose it or submit it twice; one runaway client mustn't flood the database with writes.
- *Why not simpler:* KV is eventually consistent (two quick adds could lose one); a Neon "drafts" table would work but needs its own clean-up, and the rate limit needs a strongly consistent counter.
- *Cost:* Durable Objects with SQLite storage; a few requests per write tool call. TODO: check current [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

**Also in the skeleton (carried from step 20), TODO: keep or drop:**
- **Enterprise tier (step 7):** the dedicated database behind the tenant router is still wired in and tested. Keep it only if a client sells to a company that requires its own database; otherwise you can say so and leave it unused.
- **KV settings cache (steps 2 to 7):** the company settings are cached in KV. This is small and cheap; reading them from Neon every time would also work.

**Left out, one line each:**
- *Resources and prompts:* the supplier list and catalog are reached through tools that page and filter; no client asked for starter prompts.
- *SSO:* no sample customer has its own identity provider yet.
- *Search by meaning:* supplier terms are short, one per supplier, and `list_suppliers` shows them whole; there are no long documents to search.
- *Queues (bulk CSV import):* the sample companies have tens of products, not thousands; add it when a client brings a big price list.
- *Workflows (approval with reminders):* approval is one manager click today; reminders and waiting for delivery can come with the first client who asks.
- *Tasks:* no job runs long enough to need one.
- *Events:* no client system is waiting to be told about `stock.low`; the dashboard shows it.
- *Self-serve billing:* the first clients are invoiced monthly (see Price); add Stripe when selling to many small companies.
- *Directory listing:* not until the product has paying clients.

## Set up the capstone's resources (you run these, Claude explains)

All on the **second** Cloudflare account (`npx cf auth activate second-account` in this folder).

1. `npx cf d1 create --name learn-mcp-step-21-auth` and `npx cf kv namespaces create --title learn-mcp-step-21-settings`; paste the two IDs into `environments.ts` (production).
2. Copy `.dev.vars.example` to `.dev.vars`; generate a new `BETTER_AUTH_SECRET` and `CONNECTOR_PASSWORD`.
3. Neon: a new project **stockroom-inventory**; put its owner connection string in `.dev.vars` as `PROD_OWNER_DATABASE_URL`.
4. `npm run db:migrate -- prod` (creates `stockroom_enterprise` too), then `npm run db:connector-password -- prod`.
5. `npm run hyperdrive:create -- shared` and `npm run hyperdrive:create -- dedicated`; paste both IDs into `environments.ts`.
6. `npm run d1:apply -- <D1 id>` for the auth migrations (remote), then deploy with only `BETTER_AUTH_SECRET` in a secrets file.
7. Sign in once from Claude, find your company ID with `npx cf d1 query <auth-db-id> --remote --sql "SELECT id, name FROM organization"`, then `npm run db:seed -- prod <id> a`.

## Set up CI/CD

GitHub fork → Settings → Secrets and variables → Actions: `CLOUDFLARE_API_TOKEN` (Workers edit for the second account) and `CLOUDFLARE_ACCOUNT_ID`. Settings → Environments → `production` → Required reviewers: you. Fill in the staging IDs in `environments.ts` the same way as production (a `staging` Neon branch, `HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- shared|dedicated`). Until then, CI runs only the tests.

## Release checklist (with rollback)

1. `npm test`, `npm run typecheck` and `bash scripts/check-architecture.sh` pass; CI is green.
2. New migrations applied to staging first, then production (`npm run db:migrate -- staging`, then `prod`). Migrations only add; never drop a column in the same release that stops using it.
3. Deploy staging; run `npm run evals -- choice` against it (≥ 80%).
4. Approve the production job (or deploy by hand); try three prompts in Claude and ChatGPT.
5. **Rollback:** `npx cf workers versions list --worker learn-mcp-step-21`, then deploy the previous version with `npx cf workers deployments create`. A database change is undone with a new migration, never by editing an old one.

## Evaluation

The 25 prompts are in `evals/tool-choice.json` (automated, `npm run evals -- choice`) and `evals/manual-pass.md` (Claude and ChatGPT by hand).

TODO: paste the pass rate and the failures you saw, and what you changed.

## Setup for a new client company

1. The owner connects the server in Claude or ChatGPT and signs up: their company is created and they are its manager.
2. They invite staff with `invite_member` (each staff member signs up with that email; you verify the email once).
3. Set the currency, approval threshold and lead time with `update_company_settings`, and the reorder rules with `update_company_playbook`.
4. Load their products and suppliers (today with the seed script or `add_supplier`; a CSV import is the first extra to add for a bigger client).
5. An enterprise client that needs its own database: add a row to the D1 `tenant` table pointing at `HYPERDRIVE_ENTERPRISE`, then seed its data in `stockroom_enterprise`.

## Known limits and fallbacks

- `receive_purchase_order` receives the whole order; a short delivery is a receipt plus an adjustment with a note.
- New products are added by seed or SQL today, not by a tool.
- Clients without Skills: `get_company_playbook`. Clients without elicitation: the two-call `confirmation_token`. Clients without widgets: every tool's text answer stands alone.

## Demo script (3 minutes)

1. (0:00) "How is my stock?" → dashboard: 2 out or low, stock value, orders awaiting approval.
2. (0:30) "Which products are running low?" → stock table, tick "only low".
3. (1:00) "What should I reorder?" → reorder form; change a quantity, submit: one order is approved at once, one waits for approval.
4. (1:45) As the manager: "Approve PO-0002" → PO card turns approved with an expected date.
5. (2:15) "The delivery for PO-0002 arrived" → received; the stock table shows the new stock.
6. (2:40) Switch to the second company in ChatGPT: none of the first company's products appear.

## Price (draft, TODO: confirm the numbers)

Running costs per month, for the first ~10 client companies: Cloudflare Workers paid plan (about $5; Durable Objects, KV and D1 stay inside its included usage at this size), Neon (free plan to start, a paid plan once the data or compute grows). TODO: check [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Neon plans](https://neon.com/docs/introduction/plans) and write the real numbers.

Suggested price: **PKR 7,500 per company per month** (about $27), including up to 5 staff and support by WhatsApp. Reasoning: a stockroom clerk's hour saved each week is worth more than this, and at 10 companies it covers the running costs many times over. TODO: change it after your client interview (CLIENT.md).

## Required reading

TODO, in your own words: which service you would sell first, to whom, and at what price per result (after reading *Sell the work, not the software* and the three pages after it).

## Practice

TODO: `Practice: 1 _, 2 _, …`

## Reflection

TODO (your own three lines):
- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
