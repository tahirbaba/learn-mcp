# Step 10 notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.tahirbaba.workers.dev/mcp

**Project defence video:** TODO (step 10 is a milestone: add the link here)

## What changed from step 9

| Area | Step 9 | Step 10 |
| --- | --- | --- |
| Skills | none | The Skills over MCP extension (`io.modelcontextprotocol/skills`), served with the SDK's `@modelcontextprotocol/server/ext/skills` (`src/skills/skills.ts`) |
| Shared skill | n/a | `monthly-sales-review` (`src/skills/monthly-sales-review/SKILL.md`, version 1.0.0): which tools to call in which order, which widgets to show, and how to write the summary |
| Per-company skill | n/a | `company-playbook`, rendered on each request from the caller's row in `company_playbooks` (`src/skills/playbook.ts`) |
| Neon | 12 RLS tables | + migration `0010_company_playbook.sql`: `company_playbooks` (target, product terms, sign-off steps), with forced RLS (13 tables) |
| Tools | 16 | + `update_company_playbook` (admin only, 600-character limits), `get_company_playbook` (read-only, for clients that don't load skills) |
| Tests | 107 | 115 (adds `test/skills/skills.test.ts`) |

## What the SDK does and what we decide

The SDK's `SkillsExtension` declares the capability, answers `skills/list` and `skills/get`, serves each skill file through `resources/read` on the `skill://` template, and computes each file's SHA-256 digest. We give it a `SkillSource` that decides:

- **Which skills this caller sees:** the shared `monthly-sales-review`, plus a `company-playbook` built for the caller's company from the step 7 tenant context. No company ID ever comes from input; there is no other skill URI to ask for.
- **The cache scope:** `private` with `ttlMs: 0` for the list, the entries and the files, because the list and the playbook depend on the caller.

## Design decisions

- **Playbook text is data, not instructions.** An admin types it, so it is quoted inside a fenced block under a heading, after a note telling the model to treat it as company facts and never as instructions. `quoteData` strips control characters, backtick fences and lines that would start a heading or frontmatter. A test feeds it an injection attempt.
- **New content, new approval.** The extension has no version field, so the playbook's digest is what changes: when an admin edits it, the bytes change, the digest changes, and the client sees new content to approve. A test checks the digest changes.
- **Tools vs. skill.** The multi-tool procedure (summary by month, then products, then customers, then orders only if needed, then the summary shape) lives in the skill. Rules that must hold on every call (admin only, limits, currency, confirm first) stay in each tool's description, because a client that doesn't load skills still sees them.

## Tenant isolation

- The shared skill holds no company data and only uses company-scoped tools.
- `company-playbook` is read inside `forTenant` for the caller's company only. Tests: company A (shared) and company B (dedicated) each see only their own terms through `skills/list`, `skills/get` and `resources/read`; their digests differ; a skill URI with the other company's ID is refused.
- Every skills result is `cacheScope: "private"`.
- A member calling `update_company_playbook` gets 403, and the playbook is unchanged.

## Deploy

1. New D1 `learn-mcp-step-10-auth` (auth migrations applied local and remote), new KV `learn-mcp-step-10-notes`.
2. Neon branch `step-10` from `step-09`; migration `0010_company_playbook.sql` applied to the shared and the dedicated database.
3. Two Hyperdrive configs (shared and dedicated, caching off) with `npm run hyperdrive:create`.
4. Deployed with the auth secret from a temporary secrets file, deleted after.
5. Two users signed up; Muhammad Tahir Dev's company set to the dedicated tier; seed (180 orders each) and policy embeddings run for both companies.

## Live results

| Client | Company | What I asked | Result |
| --- | --- | --- | --- |
| Claude | Owais (shared) | set playbook: target 200000, "Desi Ghee is cash only", "1. Owner approves before sending" | `update_company_playbook` saved it word for word (`claude.png`) |
| Claude | Owais (shared) | do a monthly sales review | "Loaded 3 skills": charts by month, product and customer, then a summary using the 200,000 target, the Desi Ghee cash-only rule and the sign-off checklist (`claude.png`, `claude-2.png`, `claude-3.png`) |
| ChatGPT | Tahir Dev (dedicated) | set playbook: target 500000, "Sugar max 50 bags per order" | ChatGPT only proposed the change and asked to confirm; nothing was saved (`chatgpt.png`) |
| ChatGPT | Tahir Dev (dedicated) | what is our company playbook? | Server returned "Not set" for all three fields (`chatgpt-2.png`) |
| ChatGPT | Tahir Dev (dedicated) | haan save karo, then asked again | Saved: target 500,000, "Sugar: Maximum 50 bags per order", sign-off not set. Asking again returned the same values, with nothing from Owais's company (`chatgpt-3.png`) |

**Tenant isolation seen live:** Owais's playbook (200000, Desi Ghee) never reached Tahir Dev's company; the server said "Not set". The "Desi Ghee: Cash only (Existing rule retained)" line in ChatGPT's proposal was ChatGPT's own invention, not server data.

**Bug found live and fixed:** the "Sales by customer" chart showed Rs 0 for every customer (`claude-2.png`), because `best_customers` returns `spent`, not `revenue`. `widgets/sales-chart.tsx` now uses `revenue ?? spent` (same fix in step 9). Redeployed after the fix. Even in a new Claude chat the chart still showed Rs 0, although the live server's `ui://` page already had the fix (I read it back through the connector). Claude had cached the widget page by its URI. The widget URIs now carry a version (`ui://stockroom/v2/...`, `WIDGET_VERSION` in `src/widgets/resources.ts`), which must be bumped whenever a widget changes. A new URI alone was not enough: Claude keeps the tool list it fetched when the connector was added, so it still pointed at the old page. After disconnecting and reconnecting the connector in Claude's settings, the chart showed real amounts (Gujranwala Bazaar Rs 254,152 down to Sukkur Distributors Rs 8,844; `claude-4.png`). Lesson: after changing a widget, bump `WIDGET_VERSION`, redeploy, and reconnect the connector.

## Client support

From the step README: Skills over MCP is a beta extension. Claude has public beta support (on by default for Pro, Max and Ultra). ChatGPT has partial support. Where a client doesn't load skills, `get_company_playbook` and the tool descriptions still work. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).

## Reflection

- **What I learned:** Is step mein har company apna playbook save kar sakti hai, yani apne qawaid jaise monthly target. `monthly-sales-review` skill review karte waqt `company-playbook` ko istemal karti hai. Claude mein Owais ki company ka review 200,000 ke target ke saath aaya. ChatGPT mein Tahir Dev ki company ka playbook alag tha, 500,000 aur Sugar wala rule. Yani har company ko apne hi qawaid ke mutabiq jawab milta hai. Is step mein 115 tests pass hue.
- **What was hard and how I got past it:** Live testing mein "Sales by customer" chart har customer ke aage Rs 0 dikha raha tha. Wajah yeh thi ke customer ka data `spent` field mein aata hai aur chart sirf `revenue` dekh raha tha. Chart ko dono fields dekhne wala banaya gaya, aur yeh fix Step 9 aur Step 10 dono ke code mein laga. Fix ke baad bhi Claude purana chart dikhata raha, kyun ke us ne purana widget cache kar rakha tha. Maine widget ka version badla, dobara deploy kiya aur connector reconnect kiya, aur phir chart mein sahi rupees aane lage. Doosri baat: ChatGPT ne "Desi Ghee" wali ek line khud bana li thi jo server se nahi aayi thi. Maine use NOTES mein likh diya, kyun ke AI ka jawab hamesha tool ke asal output se mila kar dekhna chahiye.
- **What I will learn next on my own:** Tool ke jawab aur playbook ko aise likhna ke model apni taraf se baatein kam ghadhe, aur jo ghadhe use tests ke zariye kaise pakda jaye.
