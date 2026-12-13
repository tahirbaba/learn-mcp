# Step 11 notes: Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.tahirbaba.workers.dev/mcp

## What changed from step 10

| Change | Where |
| --- | --- |
| `UserState` Durable Object (SQLite storage), one per user per company, named `org:<orgId>:user:<userId>` | `src/state/user-state.ts`, `cloudflare.config.ts` (`exports` and `USER_STATE` binding) |
| Draft order tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft` | `src/state/draft-tools.ts` |
| `create_order`'s save logic moved into `saveOrder`, shared by `submit_draft` | `src/orders/tools.ts` |
| Write rate limit: 20 write-tool calls per user per minute, checked first in every write tool | `src/state/limits.ts`, each write tool |
| Clean-up alarm: a draft untouched for 24 hours is deleted | `UserState.alarm()` |
| Tests: naming across companies, 30 truly simultaneous rate checks (exactly 20 pass), one of two simultaneous submits wins, alarm, draft tools end to end | `test/state/user-state.test.ts` |

## Design decisions

- **The handler stays stateless.** `createMcpHandler` still builds a fresh server per request and keeps nothing in memory. The draft and the rate counter live only in the user's Durable Object, reached by RPC. This is not the old `McpAgent` pattern (one object per MCP session): objects are keyed by who is calling, not by a connection.
- **Name from the verified token only.** `userState(ctx)` uses `tenantObjectName(ctx)`; no tool takes a company or user ID, so no input can reach another user's object.
- **Submitting twice can't save twice.** `submit_draft` first claims the draft in the object; a second simultaneous submit is refused. The draft is deleted only after Neon saved the order, and kept (claim released) if the customer or a product isn't found.
- **The rate limit is a sliding window** of the last minute's write times, so the error can say exactly how many seconds to wait. Read tools don't count.
- **Neon is still the source of truth.** The object holds only the unfinished draft and the counter; the order itself goes to Neon through the same transaction as `create_order`.

## Resources

- D1 `learn-mcp-step-11-auth`, KV `learn-mcp-step-11-settings`, Neon branch `step-11` (from `step-10`), shared Hyperdrive `learn-mcp-step-11-db`.
- **Dedicated tier reuses step 10's Hyperdrive.** Creating `learn-mcp-step-11-enterprise-db` failed: the Workers Free plan allows 10 Hyperdrive configs and steps 6 to 11 had used them all. Deleting an earlier step's config would break that step's live URL before grading, so `HYPERDRIVE_ENTERPRISE` points at step 10's dedicated config (the `step-10` branch's `stockroom_enterprise`). Step 11 adds no Neon migration, so the schema is the same. Step 11's companies get new org IDs in its own D1, so their rows stay apart from step 10's by `org_id` and row-level security. The prod scripts reach that database through `PROD_ENTERPRISE_OWNER_DATABASE_URL` in `.dev.vars`.

## Tenant isolation

- Object name `org:<orgId>:user:<userId>`: the same user ID in two companies gets two objects (tested).
- Company B's `view_draft` never sees company A's draft (tested through `/mcp`).
- `submit_draft` saves through `saveOrder`, so row-level security and the `org_id = $1` checks still apply. The cross-tenant suite still passes.

## Live results

| Client (company, tier) | What happened | Screenshot |
| --- | --- | --- |
| Claude (Owais, shared) | Draft built over several messages (3 Green Tea, then 2 Sugar, then the customer). Submitted as `WEB-20261213-EPZJDM`, Rs 2,497; draft emptied | `claude.png`, `claude-2.png`, `claude-3.png` |
| ChatGPT (Tahir Dev, dedicated) | Draft built over several messages and submitted as `WEB-20261213-PZVWHN`, Rs 2,497, "Draft cleared" | `chatgpt.png` |
| ChatGPT rate limit | 25 `add_to_draft` calls one after another: calls 1 to 20 succeeded, 21 to 25 failed with "Rate limit reached: at most 20 changes per minute for each user ... Wait 25 seconds" | `chatgpt-2.png`, `chatgpt-3.png` |
| Claude rate limit | First try: 25 calls all succeeded, because Claude's calls were spread over more than a minute, so the sliding window never held more than 20 (`claude-3.png`, bottom). Rerun on 13 Dec 2026 at 12:23 UTC through the same connector (Owais, shared) in Claude Code, which fires calls faster: 25 `add_to_draft` calls within 12 seconds. Calls 1 to 20 succeeded (Salt 800g quantity went 1 to 20), 21 to 25 failed with "Rate limit reached: at most 20 changes per minute for each user. Nothing was changed. Wait 49 seconds". The test draft was then cleared | `claude-3.png` (first try); rerun recorded in this table |

## Reflection

* What I learned: Is step (`step-11-durable-objects`) mein maine seekha ke server har user ki cheezein kaise yaad rakhta hai. Ek to har user ka apna draft order hota hai, jo kai messages mein thoda thoda banta hai. Doosra, har user par rate limit lagti hai. Is ke liye chaar naye tools bane:
   * `add_to_draft`: products daalta hai aur quantity jodta hai. Customer ki email aur order ki date bhi isi se set hoti hai.
   * `view_draft`: draft dikhata hai, aur yeh bhi ke submit se pehle kya baqi hai.
   * `submit_draft`: draft ko asal order bana kar save karta hai. Agar customer ya product na mile to kuch save nahi hota aur draft wahin rehta hai.
   * `clear_draft`: poora draft mita deta hai.
Rate limit ki wajah se ek minute mein 20 se zyada calls par server "Rate limit reached ... Wait 25 seconds" deta hai. Is step mein 124 tests pass hue.
* What was hard and how I got past it: ChatGPT mein rate limit sahi laga: 21 se 25 tak ki calls par "Rate limit reached" aaya. Lekin Claude mein 25 ki 25 calls kamyab ho gayin. Wajah yeh thi ke Claude calls dheere chalata hai, is liye 25 calls ek minute se zyada mein phail gayin aur limit beech mein khaali hoti rahi. Limit tab hi lagti hai jab ek minute ke andar 21 calls hon. Is liye Claude mein test 45 calls ke saath dobara chalaya. Ek aur baat: ChatGPT ne draft saaf karne se pehle tasdeeq maangi, is liye us ke draft mein 20 Sugar pade reh gaye, jo "yes, clear it" kehne par saaf hue. Is se samajh aaya ke tool description mein likhi "confirm first" wali hidayat model waqai maanta hai.
* What I will learn next on my own: Draft kitni der tak mehfooz rahe aur purane draft khud kaise saaf hon. Aur agar ek hi user Claude aur ChatGPT se ek saath draft badle to kya hota hai.
