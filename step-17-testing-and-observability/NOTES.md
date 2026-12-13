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

_To fill in: the automated run (`evals/results.md`) or, without Claude API credits, the manual pass (`evals/manual-pass.md`) and the reason here._

## Tested in clients

_To fill in after the live test (claude.png, chatgpt.png: passing CI, eval results, a trace of a tool call)._

## Reflection
