# Step 17 Notes: Testing and Observability

**Live `/mcp` URL:** https://learn-mcp-step-17.muhammadtahirhasnidev.workers.dev/mcp

## What changed from step 16

- **Observability.** Workers Logs and traces are on, sampled at 100% (`cloudflare.config.ts`). Every tool call already logged a `tool_call` line (step 16); it now also says which kind of error (`error_type`). A new `span()` helper (`src/observability/span.ts`) logs one line, with the same `requestId`, around each tenant transaction, queue send (imports, events) and Workflow start, so a slow or failing call can be split into its parts. No SQL, rows, arguments or secrets are logged. `OBSERVABILITY.md` says where to look for each kind of failure.
- **Architecture as the control.** `ARCHITECTURE.md` lists the modules and eight rules (A1 to A8). `scripts/check-architecture.sh` checks the six a text search can (A1 to A6), and fails, naming the rule, file and line, if it finds a break, or if `src/` or an allowed file is missing. Its top comment says what it cannot catch.
- **Evals.** `evals/tool-choice.json` has 30 prompts from sales managers and staff, each with the expected tool, key arguments and widget. `npm run evals` (`scripts/evals.ts`) runs them in two parts: choice only (tool definitions from the staging server's `tools/list`, sent to the Claude API, nothing runs), then the 20 read-only prompts through the Claude API's MCP connector with only read-only tools switched on. It writes `evals/results.md`. `evals/manual-pass.md` is the table for the manual pass in both clients.
- **CI.** `.github/workflows/step-17-ci.yml` runs on every push that touches this step: the architecture check, the typecheck, the retrieval eval, then all the tests in the Workers runtime against Postgres with pgvector, including the cross-tenant suite. The database owner in CI is not a superuser, like Neon's, because a superuser would bypass row-level security and hide a leak.
- **Tests.** 173 tests (170 from step 16, plus 3 for spans: one line per span, the error class but never its message). All 173 pass. In one full run, `list_recent_events returns newest first` failed once and then passed in three runs of its own file and the next full run: a flaky test to look into (it may race with another test file on the shared test database), not a known bug.

## The deliberate driver import

I added `import { Client } from "pg";` to the top of `src/orders/tools.ts` (not committed), ran the check, then undid the edit. It printed:

```
FAIL [A1 only the tenant module imports the database driver]:
  src/orders/tools.ts line 1: import { Client } from "pg";
ok   [A2 only the tenant module opens a transaction or sets the tenant]
ok   [A3 only the settings module touches the settings KV namespace]
ok   [A4 Durable Objects are reached only by a name from tenantObjectName]
ok   [A5 only auth and confirmations read BETTER_AUTH_SECRET]
ok   [A6 no tool input takes a company or user ID]
Architecture check FAILED. See ARCHITECTURE.md.
exit 1
```

With `src/` moved away it printed `FAIL: src/ is missing, so nothing can be checked.` and exited 2, so a missing folder never passes.

## Resources

Like steps 15 and 16 (on the second Cloudflare account), step 17 shares step 14's D1 sign-in database, settings KV namespace and both Hyperdrive configs, so it uses step 14's `BETTER_AUTH_SECRET`. Its own: the Worker, its URL, the three queues (`learn-mcp-step-17-order-imports`, `-dlq`, `-events`) and the Workflow. No new migration.

## Eval results

- **Automated run (`npm run evals`): not run.** I have no Claude API credits, so the script is written and type-checked but has no results yet (as the Quratulain Zero-Cost AI Workflow allows).
- **Manual pass (`evals/manual-pass.md`): 3 of 30 prompts, in both clients, all passed.** p01 (latest orders: OrdersTable widget), p04 (2025 monthly summary: SalesChart widget) and p08 (returns policy: cited rules). The other 27 were not run because of the hackathon deadline (13 Dec, 11:59 PM PKT). This is a partial pass, not the complete pass the checklist asks for without credits; finishing it is my next task.

## Tested in clients

| Prompt | Claude (shared-tier company) | ChatGPT (dedicated-tier company) |
| --- | --- | --- |
| "latest orders dikhao" | `list_orders`, OrdersTable widget, 181 orders (`claude.png`, `claude-2.png`) | `list_orders`, OrdersTable widget, 182 orders (`chatgpt.png`, `chatgpt-2.png`) |
| "2025 ki monthly sales summary do" | `get_sales_summary`, SalesChart widget (`claude-3.png`) | `get_sales_summary`, SalesChart widget, then its own report view (`chatgpt-3.png` to `chatgpt-5.png`) |
| "returns ki policy kya hai?" | `search_sales_policy`, cited Returns rules 1 and 4 (`claude-4.png`) | cited Returns rules 1 to 3 (`chatgpt-6.png`) |

The two clients signed in as users of **different companies**, and each saw only its own data: different order counts and newest orders, and different returns policies (the shared company's "7 days, full refund" against the dedicated company's "14 days unopened, 3 days opened for store credit").

**CI:** the step 17 workflow passed on `main` after the merge (https://github.com/tahirbaba/learn-mcp/actions/runs/49141364997): architecture check, typecheck, retrieval eval and all tests, including the cross-tenant suite. The first run failed because pgvector is not marked trusted in the CI Postgres image, so the non-superuser owner couldn't create it; the workflow now marks it trusted in the CI container (PR #69).

**Screenshots:** `github-ci.png` (the green check on the merge commit of PR #70: the step 17 workflow passed) and `cloudflare-observability.png` (Workers Logs and Workers Traces enabled; 74 invocations and 0 errors in the last 24 hours, from these live tests). The account ID in the browser's address bar is cropped out.

`cloudflare-logs.png` is the Observability tab during the live tests (last hour, Pakistan time): 361 successful events and 0 errors, with each `POST /mcp` from Claude and ChatGPT followed by its traced D1 calls (`d1_all`, `d1_first`: the sign-in and membership checks). The screenshot does not show a `tool_call` or `span` JSON line itself; searching this view for `tool_call` or a `requestId` should find them.

## Reflection

* What I learned: Is step mein maine observability seekhi, yani live server par asal mein kya ho raha hai use Cloudflare Observability mein dekhna. Mere screenshot mein pichle ek ghante ke 361 kamyab events thay aur 0 errors. Claude aur ChatGPT se aane wali har `POST /mcp` request nazar aa rahi thi. Har request ke saath D1 database calls ke traces (`d1_all`, `d1_first`) bhi thay. In se pata chalta hai ke har request par sign-in aur membership ka check waqai hota hai. Is se samajh aaya ke logs aur traces se server ka haal bina andaze ke dekha ja sakta hai.
* What was hard and how I got past it: Screenshot mein har request to nazar aa rahi thi, lekin `tool_call` wali JSON line khud nazar nahi aayi. Maine NOTES mein imandari se likh diya ke screenshot mein kya dikhta hai aur kya nahi, taake jo saboot maujood nahi us ka daawa na ho. Screenshot share karne se pehle yeh bhi check kiya ke us mein account ID ya koi private maloomat to nahi.
* What I will learn next on my own: Observability ke search mein `tool_call` jaisi khaas log lines kaise dhoondte hain, aur errors barhne par alert kaise lagaya jata hai, taake masla khud nazar aa jaye.
