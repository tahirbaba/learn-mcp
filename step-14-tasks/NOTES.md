# Step 14 notes: Long-running work with Tasks

**Live MCP URL:** https://learn-mcp-step-14.muhammadtahirhasnidev.workers.dev/mcp

## What changed from step 13

| Change | Where |
| --- | --- |
| `generate_sales_report`: with a client that declares the Tasks extension on its request, answers at once with `resultType: "task"` and a task handle (the Workflow instance ID). Without Tasks it falls back to a `run_id` for `get_report_status`. Covers 1 to 3 years | `src/reports/tools.ts` |
| `tasks/get`, `tasks/update`, `tasks/cancel` (the Tasks extension, SEP-2663, revision 2026-07-28), and the extension advertised in `server/discover` | `src/reports/tasks.ts` |
| Workflow: a report longer than a year waits for the starter to confirm (`input_required` with an elicitation form), progress is recorded page by page, and a run can end as `cancelled` | `src/reports/workflow.ts` |
| Neon migration `0013_report_tasks.sql`: `to_year`, `order_count`, `pages_done`, `pages_total`, and the statuses `awaiting_confirmation` and `cancelled` (only adds, so steps 10 to 13 are unaffected) | `db/migrations/` |
| One view of a run, shared by `get_report_status`, `tasks/get` and the widget | `src/reports/view.ts` |
| `TaskStatus` widget (`ui://stockroom/v2/report-status.html`): progress bar, then the report; polls `get_report_status` every 3 seconds while the job runs | `widgets/report-status.tsx` |
| Step 13's `start_sales_report`, `get_report_status` and `approve_report` kept as the fallback for clients without Tasks | `src/reports/tools.ts` |
| Tests (9 new, 150 in all) | `test/reports/tasks.test.ts` |

## How a task maps to the Workflow

One task = one Workflow instance = one `sales_reports` row, all with the same ID. The server keeps no task state in memory: `tasks/get` reads the row that the Workflow's steps keep up to date, so any copy of the stateless Worker can answer for any task.

| Workflow (row status) | Task status | What `tasks/get` carries |
| --- | --- | --- |
| `running` | `working` | `statusMessage`: the step and pages read |
| `awaiting_confirmation` | `input_required` | `inputRequests.confirm_report_size`: an `elicitation/create` form (years and order count) |
| `awaiting_approval`, `published` | `completed` | `result`: the report, as a tool result |
| `refused`, `expired` | `completed` | `result` with `isError: true` (a tool-level failure, as the spec says) |
| `failed` | `failed` | `error`: a JSON-RPC error |
| `cancelled` | `cancelled` | `statusMessage`: why |

## Ownership and authority

- **Another company's task ID:** the row is found by (the caller's company, task ID) with row-level security on, so it finds nothing. `tasks/get`, `tasks/update` and `tasks/cancel` all answer `-32602 Failed to retrieve task: Task not found`, exactly like an ID that never existed.
- **Within the company:** `tasks/get` and `tasks/cancel` are for the user who started the task or an admin; `tasks/update` (the answer to the confirmation) only for the user who started it.
- **No Tasks on the request:** `tasks/*` answer `-32021 Missing required client capability`, and `generate_sales_report` never returns a task.
- **Authority at run time:** the Workflow checks the confirmation came from the starter, and that the starter is still a member when it arrives. A user removed while the task waits is cancelled with "the person who started the report is no longer a member of the company".
- **Cancel:** marks the row `cancelled` first (only while no report exists yet), then terminates the Workflow instance, so nothing can publish later.

## Tests

| Test | Proves |
| --- | --- |
| Task handle at once, `tasks/get` to the finished report | `resultType: "task"`, durably created, progress 2 of 2 pages, 180 orders |
| Fallback without Tasks | a `run_id` for `get_report_status`; `tasks/get` refused with `-32021` |
| Two-call fallback for a multi-year report without Tasks | nothing starts until `confirmed: true` |
| `input_required`, then `tasks/update` | the elicitation form, then the report for 2024 to 2025 |
| Decline | the task ends `cancelled` |
| `tasks/cancel` | the row is cancelled and the Workflow instance is `terminated` |
| Cross-tenant and within the company | another company's ID looks like a made-up one; a member can't cancel or answer a colleague's task; an admin can look and cancel but not answer |
| Removal while waiting | the task is cancelled with the reason; the removed user is turned away (403) |
| Discovery and widgets | the extension is advertised; both report tools link the TaskStatus widget |

## Client support (Tasks extension)

Live test, 13 Dec 2026, about 19:15 PKT. After the D1 fix below, the dedicated tier was set, and both companies were seeded (180 orders each) and embedded.

| Client (account, tier) | What happened | Task or fallback | Screenshot |
| --- | --- | --- | --- |
| Claude (Owais, shared) | "Generate the 2025 report": `generate_sales_report` started the Workflow. The report-status widget showed the progress bar, then "Report ready": 180 orders, Rs 2,283,636, top products and customers, pages 2/2, awaiting admin approval | Fallback: Claude did not declare the Tasks extension on the call, so it got a `run_id`, and the widget polled `get_report_status` | `claude.png`, `claude-2.png` |
| Claude (Owais, shared) | "2024 to 2026": nothing started. The tool returned the two-call fallback, and Claude asked the user to confirm the 3-year report | Two-call fallback (`confirmed: true`) instead of a task in `input_required` | `claude-3.png` |
| Claude (Owais, shared) | "Start 2023 to 2025, then cancel it": Claude did not start it. It explained that without Tasks there is no cancel (`tasks/cancel` is only reachable through the extension), so the run could not be stopped | Finding: clients without Tasks have no way to cancel. A `cancel_report` fallback tool is a follow-up | `claude-4.png` |
| ChatGPT (Tahir Dev, dedicated) | Connected. Test screenshot still to add | Not yet recorded | `chatgpt.png` (to add) |

So in this client, Tasks degrade as designed: the same Workflow runs, progress shows through the widget, and big reports still need confirmation. The task-only parts (`input_required`, `tasks/cancel`) are proven by the tests in `test/reports/tasks.test.ts`, not live.

**D1 fix during the live test.** Claude first failed to connect (reference `ofid_8f18be10eed15192`). The cause: `npm run d1:apply` had recorded only `0001_better_auth.sql`, so the `tenant` table from `0002_tenants.sql` was missing, and `resolveTenant` failed on every request. I created the table with `cf d1 query`, using the same SQL as the migration without its comments, and recorded `0002_tenants.sql` in `d1_migrations`. After that, Claude connected.

## Deploy (a second Cloudflare account)

Steps 4 to 13 used the first account's 10 D1 databases and 10 Hyperdrive configs, so step 14 deploys to a second free Cloudflare account (`docs/costs-and-cleanup.md`, option 2). This folder is bound to it with `npx cf auth activate second-account`. Neon is unchanged: the new Hyperdrive configs point at the same databases steps 12 and 13 use.

## Reflection

TODO: three lines in your own words (what I learned, what was hard and how I got past it, what I will learn next on my own).
