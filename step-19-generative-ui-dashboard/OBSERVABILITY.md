# Observability: where to look when something breaks (step 17)

## What the server records

| Line (`event`) | When | Fields | Never |
| --- | --- | --- | --- |
| `tool_call` | Every tool call (`src/security/audit.ts`) | `org`, `user`, `tool`, `at`, `outcome` (ok, error, confirmation, thrown), `error_type`, `ms`, `requestId` | arguments, results, tokens |
| `span` | Around each tenant transaction, queue send and Workflow start (`src/observability/span.ts`) | `span`, `kind` (db, queue, workflow), `ms`, `outcome`, `error_type`, `org`, `requestId` | SQL, rows, message bodies |
| `tenant_db` | Each transaction: which database a company reached | `org`, `tier`, `database`, `requestId` | rows |
| `database error`, `import_send_failed`, `report_start_failed`, `events_*` | Failures | the error class and code only (`safeError`) | Postgres `detail`, which can quote rows |

`requestId` joins a `tool_call` line to its `span` lines. Workers **traces** (on in `cloudflare.config.ts`, sampled at 100%) add automatic spans for every fetch, queue send, Durable Object and Workflow call, so one request shows as a timeline.

## Where to look

| Symptom | Look at | Command (Claude runs it, you approve) |
| --- | --- | --- |
| A tool fails in Claude or ChatGPT | `tool_call` lines with `outcome` error or thrown, then the `span` lines with the same `requestId` | `npx cf observability tail learn-mcp-step-19` while you retry |
| A tool is slow | `ms` on `tool_call`, then which `span` took the time (db, queue, workflow) | `npx cf o11y telemetry query` for the last hour, filtered to `event = span` |
| A company sees no data | `tenant_db` lines: did its queries reach the right database and tier? | the query above, filtered to the company's `org` |
| A bulk import never finishes | `span` `imports.send_batches`, then the queue consumer's logs and the dead-letter queue | Queues dashboard, `get_import_status` |
| A report is stuck | `span` `reports.start_workflow`, then the Workflow instance's steps | `npx cf workflows instances describe learn-mcp-step-19-sales-report <run_id>` |
| Webhook events don't arrive | `events_published` and `event_webhooks.last_error` | `list_recent_events` (poll fallback) |
| Sign-in fails | Better Auth errors in the logs; the D1 `tenant` table | `npx cf d1 query <id> --sql "SELECT count(*) FROM tenant"` |

In the dashboard: **Workers & Pages → learn-mcp-step-19 → Observability** shows the same logs (search by `requestId` or `org`), the traces, and the request, error and CPU-time metrics.
