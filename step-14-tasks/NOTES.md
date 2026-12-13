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
| ChatGPT (Tahir Dev, dedicated) | "Generate the 2025 report": the report-status widget showed "Report ready": 180 orders, Rs 2,283,636, pages 2/2, awaiting approval. ChatGPT then offered `approve_report` | Fallback, the same as Claude: a `run_id` plus the widget polling `get_report_status` | `chatgpt.png`, `chatgpt-2.png` |

So in this client, Tasks degrade as designed: the same Workflow runs, progress shows through the widget, and big reports still need confirmation. The task-only parts (`input_required`, `tasks/cancel`) are proven by the tests in `test/reports/tasks.test.ts`, not live.

**D1 fix during the live test.** Claude first failed to connect (reference `ofid_8f18be10eed15192`). The cause: `npm run d1:apply` had recorded only `0001_better_auth.sql`, so the `tenant` table from `0002_tenants.sql` was missing, and `resolveTenant` failed on every request. I created the table with `cf d1 query`, using the same SQL as the migration without its comments, and recorded `0002_tenants.sql` in `d1_migrations`. After that, Claude connected.

## Deploy (a second Cloudflare account)

Steps 4 to 13 used the first account's 10 D1 databases and 10 Hyperdrive configs, so step 14 deploys to a second free Cloudflare account (`docs/costs-and-cleanup.md`, option 2). This folder is bound to it with `npx cf auth activate second-account`. Neon is unchanged: the new Hyperdrive configs point at the same databases steps 12 and 13 use.

## Reflection

* What I learned: Is step mein maine MCP ka naya Tasks extension (SEP-2663) seekha. Is ki madad se `tools/call` foran jawab dene ke bajaye ek "task" lauta sakta hai, aur client baad mein `tasks/get` se us ka haal poochta hai.
   * Naya `generate_sales_report` tool ek se zyada saalon ki report bana sakta hai. Workflow orders page-by-page parhta hai aur progress batata rehta hai.
   * Agar report ek saal se lambi ho to woh pehle tasdeeq ka intezar karti hai.
   * `tasks/get`, `tasks/update` aur `tasks/cancel` har call par check karte hain ke task usi company aur usi user ka hai.
   * Jo client Tasks support nahi karta, us ke liye Step 13 wale tools fallback ke taur par maujood hain: pehle `run_id` milta hai, phir TaskStatus widget progress aur report dikhata hai.
Live test mein Claude ne Tasks extension istemal nahi ki, lekin 2025 ki report fallback se kamyabi se chali. 2024 se 2026 wali report par do-call confirmation aayi, jo bilkul sahi tha.
* What was hard and how I got past it: Is step mein sab se zyada masle aaye:
   * D1 ki had: Cloudflare free plan par 10 D1 databases ki had poori ho chuki thi. Step 14 doosre Cloudflare account par banaya, aur naye account ki D1, KV aur Hyperdrive IDs config mein daalni padin.
   * Migrations par "fetch failed": `d1 migrations apply` baar baar "fetch failed" deta raha. `d1 list` chal raha tha, yani connection theek tha, lekin tables nahi ban rahi thin (`num_tables` 0). Hal ke liye ek chhota `d1:apply` script banaya, jo har SQL file `d1 query` ke raaste se chalata hai aur use `d1_migrations` mein darj karta hai. Woh script chal gaya.
   * Deploy par "fetch failed": Build ban gaya, lekin upload "fetch failed" par ruk gaya. Pattern yeh nikla ke chhoti calls chal rahi thin aur badi uploads fail ho rahi thin. `DEBUG=1` laga kar dobara deploy kiya to upload ho gaya, yani yeh internet ka waqti masla tha. Baad mein secret wali file mitayi aur debug band kiya.
   * Claude connect nahi ho raha tha: ChatGPT jud gaya, lekin Claude mein sign up ke baad error aata raha. D1 check kiya to users, companies aur members sahi bane hue thay, lekin `tenant` table bani hi nahi thi. Server har request par isi table se company ka tier parhta hai, is liye query fail ho rahi thi. `d1 query` se table banayi, migration ko darj kiya aur connector dobara joda, to Claude connect ho gaya.
   * SDK ki kami: SDK mein Tasks ka koi helper nahi tha, is liye `tasks/get`, `tasks/update` aur `tasks/cancel` ke handlers hath se likhe. SDK `tasks/update` ke `inputResponses` ko `ctx.mcpReq.inputResponses` mein rakhta hai, is liye code ko is ke mutabiq theek kiya.
   * Cancel nahi ho saka: Tasks ke baghair cancel ka koi tool nahi hai, aur Claude ne yeh imandari se bata diya. Waqt kam tha, is liye ise NOTES mein "finding" ke taur par likh diya.
In sab se seekha ke ek raasta band ho to doosra raasta dhoondna padta hai, aur asal wajah dhoondne ke liye cheezein ek ek kar ke check karni chahiyein.
* What I will learn next on my own: Jo clients Tasks extension istemal nahi karte, un ke liye bhi report cancel karne ka tool kaise banaya jaye. Aur jab Claude aur ChatGPT Tasks ko poori tarah support karein, to wahi report asal task wale raaste se kaise chalti hai.
