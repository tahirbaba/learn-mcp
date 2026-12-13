# Step 13 notes: Cloudflare Workflows

**Live MCP URL:** https://learn-mcp-step-13.tahirbaba.workers.dev/mcp

## What changed from step 12

| Change | Where |
| --- | --- |
| `SalesReportWorkflow` (a `WorkflowEntrypoint`), declared with `exports.workflow` and bound as `SALES_REPORT` with `bindings.workflow` | `src/reports/workflow.ts`, `cloudflare.config.ts` |
| `start_sales_report` (returns a `run_id` at once), `get_report_status` (step, reason, report), `approve_report` (admins only, sends the approval event) | `src/reports/tools.ts` |
| Neon migration `0012_sales_reports.sql`: table `sales_reports`, row-level security forced | `db/migrations/` |
| Report SQL in a registry, every query with `org_id = $1` | `src/reports/queries.ts` |
| Own queues for this step (`learn-mcp-step-13-order-imports` and its `-dlq`), so step 12's messages are never taken by step 13 | `cloudflare.config.ts`, `src/imports/consumer.ts` |
| Tests: report built in steps and published, a failed step retried, a step out of retries recorded as failed, member can't approve, other company can't see or approve, approver demoted between approval and publish | `test/reports/reports.test.ts` |

## The Workflow's steps

| Step | What it saves | Why it is safe to run twice |
| --- | --- | --- |
| `check starter` | the starter's tier and database, or null | Reads D1 only |
| `count orders` | the year's order count, so the number of page steps is fixed | Reads only (and updates the progress label) |
| `read orders page N` | that page's totals by month, product and customer (never raw rows) | Reads the orders after the previous page's saved last `order_id`, so a retry reads the same orders |
| `compute totals` | the merged report | Pure function of saved results |
| `save report` | true | `UPDATE ... WHERE org_id AND run_id`: a retry writes the same row, never a second copy |
| `wait for approval` | the approval event (approver, request ID) | Waits up to 7 days using no CPU; a timeout ends the run as `expired` |
| `publish` | `published`, or `refused` with the reason | Re-checks in D1 that the approver is still an admin and the starter still a member; the publish `UPDATE` only moves a run that is still `awaiting_approval` |

Step names are fixed text (page numbers come from the saved count, never the clock), because a resumed run matches finished steps to saved results by name.

## Design decisions

- **The tool returns at once.** `start_sales_report` records the run, creates the instance with `id = run_id` and the tenant envelope as params, and answers in a second. The model polls `get_report_status`.
- **Tenant isolation.** Every lookup is by the caller's company and the `run_id`, so another company's `run_id` finds nothing ("No sales report with that run_id was found in your company", the same answer as for a run that doesn't exist). `approve_report` finds the run the same way before sending the event.
- **Authority at run time.** The approval may come days after the request. Right before publishing, the Workflow re-checks the approver's role and the starter's membership in D1, not the role captured at approval. Tested: an admin approves, is demoted while the publish step waits to retry, and the report ends `refused` ("the person who approved is no longer an admin").
- **Failures say what to do next.** Steps that talk to Neon retry 3 times with exponential backoff. If one runs out of retries, the run is recorded as `failed` with "Start a new report", so the status tool never shows a dead run as running.

## Resources

- New: D1 `learn-mcp-step-13-auth`, KV `learn-mcp-step-13-settings`, queues `learn-mcp-step-13-order-imports` and `-dlq`, Workflow `learn-mcp-step-13-sales-report` (created on deploy).
- **Reused (free-plan limits):** no new Neon branch or Hyperdrive config. Like step 12, step 13 uses step 11's shared Hyperdrive and step 10's dedicated one. Migration 0012 only adds a table, so steps 10 to 12 keep working.

## First live test: an empty year

The first prompt asked for "this year's" report, so both clients passed `year: 2026`, but the demo orders are from 2025. The Workflow itself worked end to end in both clients (started, awaiting approval, approved, published), but it built and published an **empty** report (0 orders, Rs 0). Claude even advised not to approve it. Screenshots: `claude-2026-empty*.png`, `chatgpt-2026-empty*.png`.

Fix: `start_sales_report` now counts the year's orders before starting a run. A year with no orders is refused with what to do next ("Your company has no orders in 2026, so no report was started. The latest year with orders is 2025: start the report for 2025, or leave year out."), and no Workflow instance is created (tested).

## Live results (2025 report)

| Client (company, tier) | What happened | Screenshot |
| --- | --- | --- |
| Claude (Owais, shared) | Started the 2025 report; by the time Claude checked, it was built and awaiting approval: 180 orders, Rs 2,283,636, top product Sunflower Oil 5L (Rs 403,000), top customer Gujranwala Bazaar (Rs 254,152). Claude did not approve on its own ("You didn't ask me to publish it"). After "Yes, approve it": published | `claude.png`, `claude-2.png` |
| ChatGPT (Tahir Dev, dedicated) | Started (status running, run ID shown), then status awaiting approval with the full report: monthly table (Jan to Dec), top 5 products and top 5 customers. After approval: "Successfully published", processing completed | `chatgpt.png` to `chatgpt-4.png` |

Both companies show the same totals because both were seeded with the same 180 demo orders; they are separate rows in separate databases (shared `neondb` and dedicated `stockroom_enterprise`).

## Deploy

D1 `learn-mcp-step-13-auth` (migrations applied locally, then remote), KV, both step-13 queues, `npm run db:migrate -- prod` (0012 on both databases), then deploy. The deploy output listed `env.SALES_REPORT (SalesReportWorkflow)`, the Producer and both Consumers, and `workflow: learn-mcp-step-13-sales-report`.

## Reflection

* What I learned: Is step mein maine Cloudflare Workflows seekhe, yani lamba kaam jo background mein qadam ba qadam chalta hai aur beech mein rukne par bhi gum nahi hota. `start_sales_report` saal bhar ki sales report banana shuru karta hai aur foran ek `run_id` de deta hai. Workflow (`learn-mcp-step-13-sales-report`) peeche saal ke saare orders pages mein parhta hai, aur revenue ko mahine, product aur customer ke hisaab se jod kar report save karta hai. `get_report_status` se status dekha jata hai: running, awaiting_approval, published waghera. Report khud publish nahi hoti. Company ka admin `approve_report` se manzoori deta hai, tab hi woh published hoti hai. Live test mein sab se achhi baat yeh thi ke Claude ne report khud approve nahi ki aur kaha "You didn't ask me to publish it". Yani approval wala flow bilkul waisa chala jaisa chahiye tha. Claude aur ChatGPT dono mein report ka shuru hona, totals ke saath status aur published hona nazar aaya.
* What was hard and how I got past it: Step 11 ka tag theek karne ke liye main repo ki jad (`C:\code\learn-mcp`) mein chala gaya tha, aur D1 ki migration command wahin se chala di. Is par error aaya, kyun ke wahan na migrations ka folder hai aur na project wala `cf`. Is liye wahan purana `cf v0.15.0` chal gaya. Wapas `step-13-cloudflare-workflows` folder mein ja kar command dobara chalayi, to output mein `cf v1.1.0` aaya aur dono D1 migrations lag gayin. Is se seekha ke har command se pehle dekhna chahiye ke main sahi folder mein hoon. Phir deploy ke output mein Workflow, `SALES_REPORT` binding aur dono queues ke Consumer dekh kar tasdeeq ki ke sab ban gaya hai.
* What I will learn next on my own: Agar admin waqt par approve na kare to report "expired" kaise hoti hai, aur fail hone wale workflow ko beech ke qadam se dobara kaise chalate hain.
