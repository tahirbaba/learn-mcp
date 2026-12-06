# Bootcamp progress and handover

> **For a new Claude session:** read this file first, then `AGENTS.md` (the bootcamp's rules) and the current step's `README.md`. This file records where the work stands, the decisions made, and the problems already solved, so you can continue without repeating them. Update it at the end of every step.

**Learner:** GitHub `tahirbaba` · fork `https://github.com/tahirbaba/learn-mcp` · Windows, Node 24 / npm 11, Command Prompt
**Hackathon:** Pakistan's first FDE Hackathon (`docs/fde-hackathon.md`). Submissions close **Sunday 13 December 2026, 11:59 PM PKT**. Form: https://forms.gle/u1m8F7UjDJxk3J9M6
**Target:** steps 1 to 10 (the "Professional" level) at high quality, then further if time allows. Milestone steps 4, 8 and 10 need a recorded **project defence** video by the learner.

_Last updated: 6 December 2026._

## Status

| Step | Status | Live MCP URL | Tag | Notes |
| --- | --- | --- | --- | --- |
| 00 Readiness check | ⬜ Not done | — | — | Self-check, not graded. The learner does it themselves |
| 01 Hello world | ✅ Done | https://learn-mcp-step-01.tahirbaba.workers.dev/mcp | `step-01-done` (fc0b641) | Works in Claude and ChatGPT; screenshots and own-words section committed |
| 02 Tool design | 🟡 Code merged, not deployed yet | https://learn-mcp-step-02.tahirbaba.workers.dev/mcp (expected) | — | See "Step 02: what is left" |
| 03 to 21 | ⬜ Not started | — | — | Next: step 03, resources and prompts |

Form submission: ⬜ not submitted yet. Submit after step 02 (fork URL, last step completed, that step's live URL). The answer can be edited until the deadline.

### Step 02: what is left

1. Merge PR #4 (`step-02-kv-id`): it puts the KV namespace id `eb476854c33c42ea909cb0ee4c6e7199` (binding `NOTES`) into `step-02-tool-design/wrangler.jsonc`. Before pulling, the learner runs `git checkout -- wrangler.jsonc` in `step-02-tool-design/`, because Wrangler's "add it on your behalf" prompt edited the local file.
2. `git pull`, then `npm run deploy` in `step-02-tool-design/`.
3. In claude.ai, remove the "Stockroom Step 01" connector first (the Free plan allows one custom connector; the step 01 server stays live), then add the step 02 `/mcp` URL. In ChatGPT: Plugins → Add → custom MCP server, Authentication "No authentication".
4. Try the five prompts in `step-02-tool-design/NOTES.md`. The delete prompt should ask for confirmation.
5. Save `claude.png` and `chatgpt.png` in `step-02-tool-design/`, fill in "Tested in clients" in its `NOTES.md`, and confirm the live URL at the top.
6. The learner writes **"In my own words"** themselves (see "Rules we follow").
7. Tag `step-02-done` (GitHub website: Releases → Create a new release → new tag `step-02-done` on `main` → Publish).

## How we work

- **Claude** writes and tests the code in a cloud session, commits to a branch, pushes it to the fork, and opens a pull request **inside the fork** (`base: main`). Never open a PR to `panaversity/learn-mcp`.
- **The learner** merges the PR on GitHub, runs `git pull` on Windows, deploys with Wrangler from their own Cloudflare account, tests in Claude and ChatGPT, and takes the screenshots.
- Claude does not merge PRs or push to `main`; the session's permission check blocks it, and merging stays the learner's decision.
- Tags are made on the GitHub website (Releases), which is easier for the learner than the command line.
- In the cloud session, GitHub's GraphQL API is blocked: use REST, for example `gh api repos/tahirbaba/learn-mcp/pulls -f title=... -f head=<branch> -f base=main -F body=@file`.

## Rules we follow

- **"In my own words" in every `NOTES.md`, and the defence videos, are written and recorded by the learner, never by Claude.** The rubric grades them on the learner's own understanding, and an AI-written defence fails. Claude may explain concepts and check the learner's draft, but must not ghost-write.
- Never commit secrets. KV namespace ids and Worker URLs are not secrets.
- Don't edit bootcamp-owned files (`README.md`, `AGENTS.md`, `SUBMITTING.md`, `.claude/skills/`, step `README.md` files). Learner notes go in each step's `NOTES.md`; this file is ours.
- Each step starts from a copy of the previous step's code, in its own folder, deployed as its own Worker `learn-mcp-step-NN`.

## Accounts and services

| Service | Account / value |
| --- | --- |
| Cloudflare | workers.dev subdomain `tahirbaba`; Wrangler logged in on the learner's PC |
| KV namespace (step 02) | binding `NOTES`, id `eb476854c33c42ea909cb0ee4c6e7199` |
| Claude | claude.ai Free plan: **one custom connector at a time** (Plugins → Add → Add custom connector) |
| ChatGPT | Free plan; custom MCP servers work under Plugins → Add → "Add custom MCP server" |
| Neon | Not set up yet (needed from step 05) |

Security: a GitHub personal access token was once pasted into chat by mistake. It was never used, and the learner was told to delete it. Confirm with the learner that it was revoked.

## Technical decisions and solved problems

These all apply to every later step. Copy the step 02 setup.

- **Packages (pinned):** `agents` 0.34.1, `@modelcontextprotocol/server` 2.4.0 (MCP SDK v2), `zod` 4.6.7, `wrangler` 4.170.0, `typescript` 7.0.2, `@types/node` 26.6.11, `vitest` 5.1.2, `@cloudflare/vitest-plugin` 1.10.2.
- **Test package rename:** the step READMEs mention `@cloudflare/vitest-pool-workers`, which is deprecated and renamed to `@cloudflare/vitest-plugin`. Use the plugin's `cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })` in `vitest.config.ts`, and add `@cloudflare/vitest-plugin/types` to `tsconfig` `types`.
- **npm 11 blocks install scripts.** `package.json` has `allowScripts` approving only `workerd` and `esbuild`, and denies `core-js-pure`. In the cloud container (npm 10) run `npx -y npm@11 install`; plain npm 10 crashes with "Cannot read properties of null (reading 'edgesOut')".
- **MCP server:** `createMcpHandler` from `agents/mcp/server`, created once at module level, with a factory that builds a fresh `McpServer` per request. The factory receives no `env`, so read bindings with `import { env } from "cloudflare:workers"`.
- **Calling `/mcp` by hand (2026-07-28 spec):** send the headers `mcp-protocol-version: 2026-07-28`, `mcp-method: <method>`, and for `tools/call` `mcp-name: <tool>`, plus `params._meta` with `io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities` and `io.modelcontextprotocol/clientInfo`. There is no `initialize` handshake.
- **Tests:** in the Workers test runtime, `exports.default.fetch(...)` sends no Host header, so set `host: "localhost"` or the handler returns 403 "Missing Host header". See `step-02-tool-design/test/mcp.ts` for a reusable helper. KV is **not** reset between tests in the same file, so tests must not assume an empty store.
- **KV paging:** `listNotes` asks each KV page only for as many keys as are still needed, so the cursor never skips notes (a bug caught and fixed during step 02).
- **Wrangler KV prompt:** when `wrangler kv namespace create` offers to add the binding "on your behalf", answer **no**, because the binding is already in `wrangler.jsonc`.
- `compatibility_date` is the day each step is created; no `nodejs_compat` flag.

## Starting a new session

Paste this to the new Claude session:

```text
I'm doing the CCDV-F MCP bootcamp in my fork tahirbaba/learn-mcp for the FDE hackathon (deadline 13 Dec 2026). Read PROGRESS.md in the repo root first, then AGENTS.md. Continue from the status there. Explain things to me in Roman Urdu. Build each step on a branch and open a pull request inside my fork only; I merge, pull, deploy and test on Windows myself. Never write my "In my own words" sections or defence scripts for me.
```
