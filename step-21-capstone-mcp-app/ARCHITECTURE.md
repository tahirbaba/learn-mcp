# Architecture: Stockroom Inventory (step 21, the capstone)

When coding agents write most of the code, nobody reads every line. So the shape of the server is governed by the rules below, and `scripts/check-architecture.sh` checks them on every push (CI). A rule and the code it governs never change in the same commit.

## Modules

| Folder | What it owns |
| --- | --- |
| `src/index.ts` | The Worker's entry: routes `/mcp` and the auth pages; builds one `McpServer` per request |
| `src/auth/` | Better Auth on D1: sign-in, OAuth, the access token |
| `src/tenant/` | The tenant context (company, user, role, tier from the verified token), the tenant router and transaction (`db.ts`), and every tenant-scoped name (`keys.ts`) |
| `src/security/` | Confirmations for destructive tools, and the audit log of every tool call |
| `src/observability/` | Custom spans (structured log lines) around database, queue and workflow calls |
| `src/inventory/` | The core: stock, movements, suppliers, purchase orders and the dashboard. `queries.ts` holds every inventory SQL statement |
| `src/company/` | Members, invitations and per-company settings (cached in KV) |
| `src/skills/` | Extra 1: the shared weekly-reorder-review skill and each company's playbook |
| `src/state/` | Extra 2: the UserState Durable Object (draft purchase order, write rate limit) |
| `src/widgets/` | MCP Apps widget resources (`ui://`) |

## Rules

| Rule | What it says | Why | Checked by |
| --- | --- | --- | --- |
| A1 | Only `src/tenant/db.ts` imports the database driver (`pg`). Other files may import its *types* only | Every query then goes through `forTenant`, which sets the company; a tool with its own client could skip row-level security | `check-architecture.sh` |
| A2 | Only `src/tenant/db.ts` opens a transaction or sets the tenant (`BEGIN`, `set_config`, `new Client`) | The company must be set per transaction, in one place, with `set_config(..., true)` so it never leaks to a reused connection | `check-architecture.sh` |
| A3 | Only `src/company/settings.ts` touches the settings KV namespace, with keys from `tenantKey` | KV keys must start with the company (`org:<orgId>:...`) | `check-architecture.sh` |
| A4 | Durable Objects are reached only in `src/state/limits.ts`, by a name from `tenantObjectName` | An object named from tool input could be another user's | `check-architecture.sh` |
| A5 | Only `src/auth/auth.ts` and `src/security/confirm.ts` read `BETTER_AUTH_SECRET` | The fewer places hold the secret, the fewer can log or leak it | `check-architecture.sh` |
| A6 | No schema in `src/` has a company, user or tenant ID field (`orgId`, `org_id`, `userId`, `companyId`, `tenantId`...) as a Zod input | The company and user come only from the verified token | `check-architecture.sh` |
| A7 | Every business query has `org_id = $1` | The second guard beside row-level security | `test/query-check.test.ts` |
| A9 | Only `src/inventory/queries.ts` writes a stock movement (`INTO stock_movements`) or changes a purchase order (`UPDATE purchase_orders`) | Stock on hand is the sum of its movements, and a PO only moves through its statuses one way; one registry is where both rules live, and the grants make movements insert-only | `check-architecture.sh`, `test/tenant-matrix.test.ts` |
| A8 | Nothing logs SQL, rows, tool arguments, tokens or secrets | Logs leave the database's protection | Review, and `test/observability/span.test.ts` for spans |

## What the check cannot catch

It is a text search, not a type checker. It cannot see code that reaches the same thing indirectly (a helper that re-exports the `pg` client, a KV namespace passed around in a variable, a secret copied into another variable), a right helper called with the wrong input, or anything in `widgets/`, `scripts/` or `test/`. The top comment of the script says the same. Code review and the cross-tenant tests cover what it can't.

## Where these rules came from

A1 to A8 are carried over from the sales server (steps 17 to 20). Step 20's A9 (the Stripe keys) went with the billing code, which this product doesn't have yet; the capstone's own A9, about stock history, was written with the first inventory code, before any later change to it.

## Changing a rule

Propose it in its own commit, with the reason, before the code that needs it. If the check fails on code nobody changed, decide first whether the rule or the code is wrong; don't loosen the rule to make CI green.
