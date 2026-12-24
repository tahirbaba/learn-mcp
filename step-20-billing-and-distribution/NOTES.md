# Step 20 Notes: Billing and Distribution

**Live `/mcp` URL:** https://learn-mcp-step-20.muhammadtahirhasnidev.workers.dev/mcp (after deploy)

## Plans

| Plan | Price (Stripe test mode) | Units a month | Rows per import | Reports |
| --- | --- | --- | --- | --- |
| Free | free | 300 | 100 | one year |
| Pro | $19 a month | 5,000 | 500 | multi-year |
| Business | $99 a month | 50,000 | 500 | multi-year |

A unit is one tool call; `bulk_import_orders` costs 1 unit per 10 rows and a sales report 25 units per year it covers, because those cost us the most (queue messages, Workflow steps, database reads). `get_my_plan`, `upgrade_plan` and `list_my_companies` are free and never blocked.

Why these numbers cover the costs: Free stays inside the free plans of Cloudflare (Workers, D1, KV, Durable Objects) and Neon for a small shop. One Pro customer ($19) pays for Workers Paid ($5 a month) and a small paid Neon plan, and 5,000 units a month is far below what those plans include (check the current Cloudflare and Neon prices before charging real customers); Business adds room for heavy use and a dedicated database.

## How it works

- **Plans in Neon** (`db/migrations/0015_billing.sql`): `plans` (the price list), `company_plans` (no row means Free), `checkout_sessions` (every Checkout session we created, against the company and the admin), `stripe_events` (every event processed). Billing lives in the shared database for every tier (`forBilling` in `src/tenant/db.ts`), under the same forced row-level security.
- **Check on every call** (`src/billing/meter.ts`): wraps `registerTool` like the audit log. It works out the call's units, refuses a paid-only feature through the tool's own message, asks first if the call uses 5% or more of the month (form elicitation that states the share, or the two-call fallback with step 16's sealed token), then takes the units from the company's **CompanyUsage** Durable Object (`org:<orgId>`). At the limit: a recoverable error with the reset date and, where allowed, how to upgrade and the `/pricing` link.
- **CompanyUsage** (`src/billing/usage.ts`): counts units per company per month; one object per company runs calls one at a time, so concurrent calls can't pass the limit. It keeps a one-minute copy of the plan's limit, which the webhook replaces at once.
- **Upgrade** (`upgrade_plan`, admins only): creates a Stripe Checkout session on the server for the signed-in company, records it, then returns `input_required` with a **URL-mode elicitation** that opens Stripe Checkout, or a plain link for clients without it. The plan does NOT change here.
- **Webhook** (`POST /stripe/webhook`, `src/billing/webhook.ts`): verifies Stripe's signature (HMAC-SHA256 over the raw body, 5-minute window, constant-time compare), finds the company through ONE narrow lookup (the `webhook_lookup` policy shows a `checkout_sessions` row only to a transaction that set its exact session or subscription ID; it reads only `org_id`), then in that company's transaction claims the event ID (a redelivery changes nothing) and applies the plan only if the event isn't older than the one that set the current plan. The plan comes from OUR session record, never from metadata.
- **Run-time checks:** the import consumer and the report Workflow re-read the plan before working, so a cancellation stops queued work (`Stopped: ... The company's plan changed after this import started`).
- **`get_my_plan`** and the **Plan and usage** widget: plan, used, left, reset date, a usage bar and the plan list. No checkout inside it.
- **Pages:** `/pricing` (the plans) and `/billing/done` (Stripe returns here).
- **ChatGPT listing:** `SHOW_UPGRADE_LINKS = "false"` keeps the limits and drops `upgrade_plan`, the plan list and every upgrade link (DISTRIBUTION.md, section 4).
- **Architecture rule A9:** only `src/billing/stripe.ts` reads `STRIPE_SECRET_KEY`, only `src/billing/webhook.ts` reads `STRIPE_WEBHOOK_SECRET`.

## Billing tests (`test/billing/billing.test.ts`), all passing

| Test | Result |
| --- | --- |
| A member who isn't an admin tries to upgrade: refused, no Checkout session created | pass |
| A session recorded against company A, with metadata and client_reference_id naming B: only A changes | pass |
| The same event twice: `applied`, then `duplicate`; one row in `stripe_events` | pass |
| A newer cancellation, then an older completion: the older one is `stale`; the plan stays Free | pass |
| 20 tool calls at once with 10 units left: exactly 10 run, 10 get the limit message | pass |
| A cancellation while an import is queued: the next batch is refused, no rows saved | pass |
| Also: bad signature (400), unknown session (ignored), URL-mode upgrade, Free refuses multi-year reports and large imports, a one-year report on Free asks first (8%) | pass |

The whole suite: 195 tests pass.

## Resources

- Worker `learn-mcp-step-20` (second account), with its own queues (`learn-mcp-step-20-order-imports`, `-order-imports-dlq`, `-events`), Workflow (`learn-mcp-step-20-sales-report`) and Durable Objects (`UserState`, `CompanyUsage`).
- Shares step 14's D1, KV and Hyperdrive configs (the free plan's limits; same as steps 15 to 19). Migration 0015 only adds tables, so steps 11 to 19 on the same databases are unaffected.
- Stripe: test mode only. Products and prices from `npm run stripe:setup -- prod`; webhook endpoint `https://learn-mcp-step-20.muhammadtahirhasnidev.workers.dev/stripe/webhook` with the events `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`.

## Test-mode purchase in Claude and ChatGPT

TODO: what happened, with screenshots (`claude.png`, `chatgpt.png`: a limit being reached, and `get_my_plan` after a test-mode upgrade).

## Reflection
