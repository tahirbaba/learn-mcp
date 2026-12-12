# Step 06 notes: production data tools on Neon

**Live MCP URL:** https://learn-mcp-step-06.tahirbaba.workers.dev/mcp

## What changed from step 5

| Area | Step 5 | Step 6 |
| --- | --- | --- |
| Connection | A `DATABASE_URL` secret with the owner's password, one direct connection per call | The `HYPERDRIVE` binding: pooled connections, the Worker holds no connection string |
| Database role | `neondb_owner` (owns everything, could drop tables or turn security off) | `stockroom_connector`: reads and writes business rows only, `NOBYPASSRLS`, owns nothing |
| Company filter | `WHERE org_id = $1` in every query | The same, **plus** row-level security forced on every business table |
| Tools | 3 read-only sales tools | + `list_orders` (filters, cursor pages, summary), `get_sales_summary`, `create_order` (one transaction) |
| Branches | `step-05` | `step-06` (production, behind Hyperdrive). I didn't create a separate `step-06-dev` branch: I tested on the deployed server, and the tests used the throwaway `step-05-test` branch |

## Two roles

- **Owner (`neondb_owner`)** owns the tables and runs `npm run db:migrate` and `npm run db:seed`. Its connection strings are only in my git-ignored `.dev.vars`.
- **Connector (`stockroom_connector`)** is what the Worker connects as, through Hyperdrive. Created in SQL by `db/migrations/0006_connector_role.sql`, **not** in the Neon console, because a console role joins `neon_superuser` and gets `BYPASSRLS`, which skips every policy. It has `SELECT, INSERT, UPDATE, DELETE` on the five business tables and `SELECT` on `staging.flat_sales`, nothing else. Its password is set by `npm run db:connector-password` from `.dev.vars`, so it is in no committed file.

## Hyperdrive

- Workers can't keep a connection open between requests. Without pooling, every tool call opens a new TLS connection to Neon in Singapore (several round trips), and many calls at once can use up Neon's connection limit. Hyperdrive keeps warm connections to Neon near the database and the Worker gets a cheap local one.
- **Query caching is off.** Hyperdrive's cache keys on the query text. `SELECT ... FROM orders LIMIT 20` is the same text for company A and B, but the company is set inside the transaction, which the cache can't see, so a cached answer for A could be handed to B (book lesson 19.9).
- `npm run hyperdrive:create` builds the request from `.dev.vars` and hands it straight to `cf` (no shell), so the password is never printed or saved.

## Row-level security (`db/migrations/0007_row_level_security.sql`)

On all nine tables with `org_id` (the five business tables and the four staging tables):

```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;   -- the owner too
CREATE POLICY tenant_isolation ON orders
  USING      (org_id = current_setting('app.tenant_id', true))   -- which rows it may see
  WITH CHECK (org_id = current_setting('app.tenant_id', true));  -- which rows it may write
```

- **One helper sets the company:** `forTenant(orgId, fn)` in `src/db/tenant.ts` opens a transaction, runs `SELECT set_config('app.tenant_id', $1, true)` with the company from the verified token, runs the tool's queries and commits (or rolls back). Every tool uses it. The `true` makes the setting last for the transaction only, so a pooled connection never carries one company into the next request.
- **It fails closed:** with no company set, `current_setting(..., true)` is null (or `''`), the comparison is never true, and a query sees no rows and can write none.
- **The policy is for every role**, so the owner's seed script must set the company too. `copy_demo_company` (rewritten in 0007) reads the demo company into temporary tables as `org_demo`, then switches to the target company and inserts. It is not `SECURITY DEFINER`.

## The gaps row-level security doesn't cover (lesson 19.10), and how each is closed

| Gap | Closed by |
| --- | --- |
| A role with `BYPASSRLS` or a superuser skips policies | The connector is created in SQL with `NOBYPASSRLS`; a test reads `rolbypassrls` |
| The owner can turn security off or drop a policy | The Worker never connects as the owner; the connector owns nothing (test tries `DISABLE ROW LEVEL SECURITY`, `DROP POLICY`) |
| `TRUNCATE` ignores policies | Revoked from everyone, the owner included; a test checks both roles |
| A `SECURITY DEFINER` function runs as its owner | None exist (test); the seed function runs with the caller's rights and the connector can't execute it |
| A view runs with its owner's rights by default | No views or materialized views (test fails on any view that isn't `security_invoker`) |
| A cache shared across companies | Hyperdrive query caching off |
| "Not found" vs "not yours" reveals that a row exists | `create_order` says the same words for another company's customer and for an email that exists nowhere (tested) |
| Rows in logs and errors | `safeError()` logs only the error class, code and constraint name, never Postgres's `detail` (which can quote row values) |

## The new tools

| Tool | What it does | Notes |
| --- | --- | --- |
| `list_orders` | Orders newest first, filtered by date range, customer and product, 1 to 50 per page | Keyset cursor on `(order_date, order_id)`, opaque to the model; plus a summary of **all** matching orders so the model rarely needs to page |
| `get_sales_summary` | One year's totals by month, product or customer, plus orders, revenue and average order value | Reuses the `answer_business_question` queries |
| `create_order` | A new order for an existing customer (by email) with 1 to 20 lines of catalog products | Zod checks first; lookups and inserts in one `forTenant` transaction; `unit_price` copied from the current `list_price` (the copy on purpose from step 5); a missing product saves nothing |

Every SQL statement lives in a registry (`QUESTIONS`, `COMPARE_SQL`, `ORDERS_SQL`, `SCHEMA_SQL`, `LATEST_YEAR_SQL`), and every business statement says `org_id = $1` itself, so the database guard is the second line, not the only one.

## Proving it: the data matrix and the query check

`test/tenant-matrix.test.ts` (book lesson 19.12). Companies A and B each get the demo data plus one row only they have (`Matrix Only A` / `Matrix Only B`). Acting as A, through the same Hyperdrive binding and role as the Worker:

- **Every table** (`categories`, `products`, `customers`, `orders`, `order_items`, `staging.flat_sales`): read B's rows (must be 0), update and delete B's rows (must touch 0), insert a row for B with B's real keys (must be refused), move one of A's rows to B (must be refused), and A must still see its own rows.
- **Every tool**: the answers must contain A's marker and never B's.
- **No company set**: every table reads 0 rows and an insert is refused.

| Planted bug | Caught by | Why |
| --- | --- | --- |
| 1. A policy whose `WITH CHECK` is `true` | The data matrix: "orders: inserted a row for another company" | The write half of the matrix tries to insert for B. (A policy with **no** `WITH CHECK` wouldn't leak: Postgres then checks new rows with `USING`.) |
| 2. A query outside `forTenant` | The data matrix: "didn't return the company's own data" | With no company set, row-level security fails closed and the query returns nothing, so the positive half of the matrix fails |
| 3. A tool query with no `org_id` in its `WHERE` | **Not** the data matrix (row-level security still hides B, so nothing leaks today). Caught by the query check | `test/query-check.test.ts` fails any registry statement that touches a business table without `org_id = $1`, and any `.query("...")` written inline outside the registries |

Bug 1 is planted inside an owner transaction (`ALTER POLICY ...`, then `SET LOCAL ROLE stockroom_connector`) and rolled back, so the real policy is never changed. The tests prove each planted bug is caught; the real code has none of them.

## Tests

`npm test` runs 60 tests in the Workers runtime. With `TEST_DATABASE_URL` set, global setup wipes that database, applies all seven migrations as its owner, gives the connector a fresh random password, and the Worker under test connects through a local Hyperdrive binding as the connector, so the tests use the real role and policies.

- `auth.test.ts`, `oauth-flow.test.ts`: sign-in, tokens, roles, company per token (from step 5)
- `sales.test.ts`: migrations, constraints and the step 5 tools
- `orders.test.ts`: paging through all 180 orders exactly once, filters, bad cursor, summaries, `create_order` (saved at list price, nothing saved when a product is missing, invalid input refused)
- `tenant-matrix.test.ts`: the data matrix, the three planted bugs, the roles and the 19.10 gaps
- `query-check.test.ts`: every business query filters by `org_id = $1`; no inline SQL

## Deploying

Done on Windows (Command Prompt), in `step-06-neon-production/`:

1. Neon: branch `step-06` from `step-05`, set to never expire.
2. `.dev.vars` from `.dev.vars.example`: a new `BETTER_AUTH_SECRET`, a generated `CONNECTOR_PASSWORD`, `PROD_OWNER_DATABASE_URL` (step-06, role `neondb_owner`, direct, not pooled) and the same `TEST_DATABASE_URL` as step 5 (the `step-05-test` branch).
3. `npm install`, then `npm test`: **59 passed** against Neon (the test branch is wiped and rebuilt, and the Worker under test connects through a local Hyperdrive binding as the connector).
4. `npx cf d1 create --name learn-mcp-step-06-auth` (ID in `cloudflare.config.ts`).
5. `npm run db:migrate -- prod` applied only `0006_connector_role.sql` and `0007_row_level_security.sql` (0001 to 0005 came with the branch).
6. `npm run db:connector-password -- prod`.
7. `npm run hyperdrive:create`: config `learn-mcp-step-06-db`, user `stockroom_connector`, `"caching": { "disabled": true }` (ID in `cloudflare.config.ts`).
8. `npx cf d1 migrations apply <D1 id> --local`, then without `--local` (remote).
9. Deploy with a temporary secrets file holding only `BETTER_AUTH_SECRET`, deleted right after. The deploy listed four bindings: `AUTH_DB` (D1), `HYPERDRIVE` (Hyperdrive Config), `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` (hidden). No `DATABASE_URL`: the Worker holds no connection string.
10. Signed up in Claude (new D1, so a new account and company), found the company ID with `npx cf d1 query <D1 id> --sql "SELECT id, name FROM organization"`, and ran `npm run db:seed -- prod <company id>`: copied 180 demo orders.

Gotcha: in Command Prompt, `<` and `>` redirect input and output, so `npm run db:seed -- prod <company id>` typed literally fails with "The syntax of the command is incorrect". Type only the ID, and copy it rather than retyping (`I` and `l`, `O` and `0` look alike).

How to confirm requests go through Hyperdrive: the Worker has no other way to reach Neon (no connection string binding), and the Cloudflare dashboard's Hyperdrive page for `learn-mcp-step-06-db` shows the queries and connections.

## Testing in Claude

Connector "Stockroom Step 06" in claude.ai.

| Prompt | Tool(s) | Result |
| --- | --- | --- |
| "Show me my latest 5 orders, then show the next 5." | `list_orders` | 180 orders, Rs 2,283,636, 4 Jan to 28 Dec 2025; latest 5 (SO-2025-0180 to 0176) and next 5 (0175 to 0171). See `claude.png` |
| "Create an order for Karachi Foods (orders@karachifoods.example): 3 Green Tea 500g and 2 Floor Cleaner 1L." | `create_order` | Saved WEB-20261211-KNZ9CB: 3 × Rs 715 + 2 × Rs 418 = Rs 2,981, at today's list prices (Green Tea's after the July price rise). See `claude-2.png` |
| "Give me a sales summary for 2025 by product." | `get_sales_summary` | 180 orders, Rs 2,283,636, Rs 12,687 per order; Sunflower Oil 5L first at Rs 403,000. See `claude-3.png` |

### Improvement round after testing in Claude

Claude's own answers pointed at three real problems, all from one cause or another of "the model only sees part of the result":

1. **No cursor in the text.** `list_orders` put `next_cursor` only in `structuredContent`, and Claude saw just the text, so it worked around it with a date filter (correctly, but it shouldn't have to). Fix: the text now ends with the exact cursor to pass, or "This is the last page." Test added.
2. **Rows hidden behind "… and 2 more (see structured content)".** The text summary stopped at 12 rows, so 2 of the 14 products were invisible to Claude. Fix: the text lists every row the caller asked for (the limit is at most 50, so it stays small). Test added.
3. **"Today" in UTC.** At 4 a.m. in Pakistan the UTC date is still yesterday, so the order got 11 December. Fix: `create_order` works out today in `Asia/Karachi`, where Stockroom's customers are (a per-company time zone can come with per-company settings later).

60 tests pass after the fixes.

## Testing in ChatGPT

Custom MCP connector "Stockroom Step 06" in ChatGPT, signed in with the same account (same company), after the improvement round was deployed.

| Prompt | Tool(s) | Result |
| --- | --- | --- |
| "Show me my latest 5 orders, then the next 5." | `list_orders` twice (second page with the cursor) | Latest 5 starts with Claude's new order WEB-20261211-KNZ9CB, then SO-2025-0180 to 0177; next 5 is SO-2025-0176 to 0172, nothing skipped or repeated; 181 orders in total. See `chatgpt.png` and `chatgpt-3.png` |
| "Create an order for Lahore Mart (buying@lahoremart.example): 4 Sugar 1kg and 1 Desi Ghee 1kg." | none yet | ChatGPT first restated the order and asked "should I place this order now?", as the tool description asks. See `chatgpt-4.png` (cropped to remove an ad) |
| "Yes, place it." | `create_order` | Saved WEB-20261212-JUCWDN: 4 × Rs 176 + 1 × Rs 2,420 = Rs 3,124. Dated **12** December: the Pakistan-time fix works (in Claude, before the fix, an order at the same hour got the 11th). See `chatgpt-2.png` |

Both clients paged through the same orders and wrote through the same transaction, through Hyperdrive, as `stockroom_connector`, with row-level security on.

## Reflection

- **What I learned:** My server no longer connects to Neon directly. It goes through Hyperdrive, which makes connections faster and means the server never holds the database password. The server also runs as a limited role, `stockroom_connector`, that can only read and write data. It can't change or drop tables, or switch off security. Row-level security now keeps each company's data separate inside the database itself, so even a bug in my code can't leak one company's orders to another. A "data matrix" test checks this by acting as company A and searching for company B's data, and three bugs added on purpose showed that the test really catches leaks. I also added three new tools: `list_orders` (orders in pages), `get_sales_summary` and `create_order`.
- **What was hard and how I got past it:** Testing in Claude exposed three real problems. `list_orders` didn't put the next-page cursor in its text, `get_sales_summary` showed only 12 of 14 products, and `create_order` took "today" in UTC instead of Pakistan time. After the fixes there were 60 passing tests, and an order placed in ChatGPT got the correct date of 12 December. A smaller problem: my seed command failed with "The syntax of the command is incorrect" because I typed the `< >` placeholder brackets. Windows treats those as special characters, so I copied the real company ID instead. I also kept every secret out of chat and screenshots, using `.dev.vars` and a temporary secrets file that I deleted after deploying.
- **What I will learn next on my own:** How to write my own row-level security policies for a new table, and how to test them with a data matrix like the one in this step.
