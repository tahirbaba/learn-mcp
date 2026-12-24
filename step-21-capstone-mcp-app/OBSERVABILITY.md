# Observability: where to look when something breaks (step 21)

## What the server records

| Line (`event`) | When | Fields | Never |
| --- | --- | --- | --- |
| `tool_call` | Every tool call (`src/security/audit.ts`) | `org`, `user`, `tool`, `at`, `outcome` (ok, error, confirmation, thrown), `error_type`, `ms`, `requestId` | arguments, results, tokens |
| `span` | Around each tenant transaction (`src/observability/span.ts`) | `span`, `kind` (db), `ms`, `outcome`, `error_type`, `org`, `requestId` | SQL, rows |
| `tenant_db` | Each transaction: which database a company reached | `org`, `tier`, `database`, `requestId` | rows |
| `database error` | Failures | the error class and code only (`safeError`) | Postgres `detail`, which can quote rows |

`requestId` joins a `tool_call` line to its `span` lines. Workers **traces** (on in `cloudflare.config.ts`) add automatic spans for every fetch and Durable Object call.

## Where to look

| Symptom | Look at | Command (Claude runs it, you approve) |
| --- | --- | --- |
| A tool fails in Claude or ChatGPT | `tool_call` lines with `outcome` error or thrown, then the `span` lines with the same `requestId` | `npx cf observability tail learn-mcp-step-21` while you retry |
| A tool is slow | `ms` on `tool_call`, then the `span` time | `npx cf o11y telemetry query` for the last hour, filtered to `event = span` |
| A company sees no stock | `tenant_db` lines: did its queries reach the right database and tier? Was it seeded? | the query above, filtered to the company's `org` |
| A purchase order "won't approve" | the `tool_call` outcome: a 403 means the caller is staff; an error text names the PO's status | `get_purchase_order` |
| Sign-in fails | Better Auth errors in the logs; the D1 `tenant` table | `npx cf d1 query <id> --sql "SELECT count(*) FROM tenant"` |

In the dashboard: **Workers & Pages → learn-mcp-step-21 → Observability** shows the same logs (search by `requestId` or `org`), the traces, and the request, error and CPU-time metrics.
