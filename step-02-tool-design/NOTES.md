# Step 02 Notes: Designing Good Tools

**Live MCP URL:** https://learn-mcp-step-02.tahirbaba.workers.dev/mcp

## What I built

Stockroom's first feature: account notes for its customers' sales reps ("Called Ali at Karachi Foods, wants a price list on Friday"). The step 01 demo tools are replaced by four notes tools, stored in Cloudflare Workers KV:

| Tool | Input | Annotations | What it does |
| --- | --- | --- | --- |
| `list_notes` | `customer` (optional), `limit` 1 to 50 (default 20), `cursor` (optional) | read-only, idempotent | Lists notes newest first: ID, title, customer, date, but not the full text. Pages with `nextCursor` |
| `get_note` | `id` (UUID) | read-only, idempotent | Returns one note in full |
| `create_note` | `title` (≤ 120), `body` (≤ 4,000), `customer` (optional, ≤ 120) | not read-only, not destructive, not idempotent | Saves a new note |
| `delete_note` | `id` (UUID) | **destructive**, idempotent | Permanently deletes one note |

Every tool returns structured content plus a short text summary, and answers mistakes (a missing note, a malformed ID, an empty title, a body that is too long) with a recoverable error that tells the model what to do next.

## Files

| File | Why it exists |
| --- | --- |
| `src/index.ts` | The Worker: the handler is created once, and the factory builds a fresh `McpServer` per request (as in step 01) |
| `src/notes/schema.ts` | Every Zod schema in one place: the type, the runtime check and the JSON Schema the model reads |
| `src/notes/store.ts` | Reads and writes notes in KV (the `NOTES` binding) |
| `src/notes/tools.ts` | The four tools: names, descriptions, schemas, annotations and errors |
| `src/bad-design/bad-notes-tool.ts` | A deliberately bad tool for the comparison. **Not registered** on the server |
| `TOOL-DESIGN.md` | The bad-vs-good comparison and why the good design gets called correctly more often |
| `test/notes.test.ts`, `test/mcp.ts` | 8 tests in the Workers runtime against a local KV store |

## Design choices

- **KV, not memory.** Cloudflare runs many copies of the Worker and restarts them at any time. A note in a variable would vanish on the next restart or deploy, and a call that lands on another copy would never see it. KV is shared by every copy. It is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.
- **The `NOTES` binding is read with `import { env } from "cloudflare:workers"`.** The MCP handler's factory receives no `env`, and Cloudflare's module-level `env` is per-Worker configuration, not request data, so the server stays stateless.
- **List metadata.** Each note's title, customer and date are also saved as KV metadata, so `list_notes` shows a page of notes with one KV call instead of reading every note.
- **Paging without gaps.** KV pages by key, so each KV page asks only for as many keys as are still needed. A test pages through notes two at a time and checks that none is skipped or repeated.
- **Customer filter.** KV can only filter by key prefix, so the customer filter is applied to each page's metadata (case-insensitive exact match). Real search arrives with Postgres in step 5 and search by meaning in step 8.
- **No sign-in yet.** Every caller shares one set of notes. Step 4 adds sign-in and prefixes every key with the company and user.

### How Claude and ChatGPT use the annotations

- `readOnlyHint: true` (`list_notes`, `get_note`): the host knows the tool changes nothing, so it can run it with little or no approval.
- `destructiveHint: true` (`delete_note`): the host treats it as risky and asks the user to confirm before running it.
- `idempotentHint`: tells the host whether retrying a call is safe (`delete_note` yes, `create_note` no, because it would save a second note).
- These are **hints** that hosts use for approval prompts. They are not security. The server must still check every call itself, which step 16 hardens with elicitation confirmations.

## Five prompts to test tool selection

| # | Prompt | Expected tool |
| --- | --- | --- |
| 1 | "Save a note: called Ali at Karachi Foods, he wants our price list by Friday." | `create_note` (customer "Karachi Foods") |
| 2 | "What notes do I have about Karachi Foods?" | `list_notes` (customer filter) |
| 3 | "Show me the full text of the Karachi Foods note." | `list_notes` then `get_note` |
| 4 | "Add a note that Quetta Mart paid their invoice today." | `create_note` (customer "Quetta Mart") |
| 5 | "Delete the Quetta Mart note." | `list_notes` then `delete_note`, with a confirmation prompt |

## Tested in clients

Deployed with the `NOTES` binding to the KV namespace `eb476854c33c42ea909cb0ee4c6e7199`.

### claude.ai (custom connector "Stockroom Step 02")

Screenshots: [`claude.png`](claude.png) (prompts 1 to 4) and [`claude-2.png`](claude-2.png) (prompts 3 to 5).

| # | Prompt | Tool Claude chose | Result |
| --- | --- | --- | --- |
| 1 | Save a note: called Ali at Karachi Foods… | `create_note` ("Save a new note") | ✅ Saved "Call with Ali: price list" with customer Karachi Foods |
| 2 | What notes do I have about Karachi Foods? | `list_notes` ("List account notes") | ✅ Found the one note |
| 3 | Show me the full text of the Karachi Foods note. | `get_note` ("Read one note") with the note's ID | ✅ Showed the full text |
| 4 | Add a note that Quetta Mart paid their invoice today. | `create_note` | ✅ Saved "Quetta Mart: invoice paid" |
| 5 | Delete the Quetta Mart note. | `delete_note` | ✅ Deleted it; the Karachi Foods note was kept |

Claude picked the right tool for all five prompts. Afterwards `list_notes` on the live server returned only the Karachi Foods note, confirming that the create and delete calls reached KV. On prompt 5 no confirmation prompt is visible in the screenshot: the `destructiveHint` is a hint, and whether Claude asks first depends on the connector's tool-permission setting in the client.

### ChatGPT (custom MCP server)

| What I tried | What happened | Result |
| --- | --- | --- |
| The five prompts, without selecting the connector | ChatGPT answered from its own Memory ("Memory updated"); the live server gained no notes. | ❌ Not a server test |
| New chat, **Stockroom Step 02** selected: "Use the Stockroom Step 02 list_notes tool to list my notes." | ChatGPT called `list_notes` ("Successfully retrieved") and showed the one note on the server, "Call with Ali: price list" (Karachi Foods), with its ID. | ✅ (`chatgpt.png`, `chatgpt-2.png`) |

**Lesson:** in ChatGPT, select the connector in a new chat and check that a tool call is shown, or it may answer from Memory and never touch the server.

## How to run it

From this folder (`step-02-tool-design/`):

```bash
npm install          # Node 24+ (npm 11)
npm run typecheck    # wrangler types && tsc
npm test             # 8 tests in the Workers runtime, with a local KV store
npm run dev          # local server at http://localhost:8787/mcp
```

## How to deploy

1. Create the KV namespace once, in your own Cloudflare account:
   ```bash
   npx wrangler kv namespace create NOTES
   ```
2. Copy the `id` it prints into `wrangler.jsonc` (already done for this fork). A namespace ID is not a secret, so it is safe to commit. If Wrangler offers to add the binding for you, answer no: the binding is already in the file.
3. Deploy:
   ```bash
   npm run deploy
   ```
   The MCP URL is the printed address plus `/mcp`.

## Reflection

- **What I learned:** A note-saving tool is defined by its fields. In Step 2, `create_note` had only three: a title, a body and an optional customer. Claude worked out from my short sentence ("Call with Ali at Karachi Foods, wants price list Friday") which parts were the title, the body and the customer. I didn't have to fill in any form.
- **What was hard and how I got past it:** I asked for the note to be tagged "follow-up", but the Step 2 tool had no tags field, so that tool couldn't save the tag at all. The fix was the Step 3 tool, which does have tags. This showed me that an agent can only do what its tools allow, so missing features have to be added to the tool itself.
- **What I will learn next on my own:** How to design a tool's input fields before building it, so that common requests like tags, dates or priority already have a place to go.
