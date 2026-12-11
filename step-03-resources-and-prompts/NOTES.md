# Step 03 notes: resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.tahirbaba.workers.dev/mcp

## What this step adds

The step 2 notes server now offers the same notes in all three MCP primitives:

| Feature | Primitive | Who chooses it | Why it is this primitive |
| --- | --- | --- | --- |
| `list_notes` | Tool (read-only) | The model | The model decides when it needs to browse or filter notes (by customer or tag) while it works on a request. |
| `get_note` | Tool (read-only) | The model | The model fetches one note in the middle of a task, for example to quote it. |
| `create_note` | Tool | The model, when the user asks | It changes data, and only tools may change data. |
| `delete_note` | Tool (destructive) | The model, when the user asks | It changes data and cannot be undone, so it is a tool with `destructiveHint: true`. |
| `note://{id}` | Resource | The user (or the app) | A person picks a note and attaches it as context before asking. Reading it never changes anything. |
| `summarize_notes` | Prompt | The user | A ready-made request the user starts from the client's menu, with an optional `tag`. It holds no data: its message tells the model which tools and resources to use. |

**Should anything move?** No feature needs to move now. Two notes for later steps:

- `summarize_notes` is a reusable procedure, and in step 10 it is better served as a **skill over MCP**, which the model can find and load by itself in any client.
- Notes are data for one sales rep. From step 4 every key gets the company and user (`org:<orgId>:user:<userId>:note:<id>`), and the resource list and reads must use the same scope.

New in this step as well: notes have optional **tags** (up to 5 one-word labels, stored lower-case), `create_note` accepts them, and `list_notes` can filter by `tag`. The prompt needed this, because "summarize the notes for a tag" needs tags to exist.

## Resources: how they work here

- `resources/templates/list` shows the template `note://{id}`.
- `resources/list` lists the 50 newest notes as `note://<uuid>`, with the customer and tags in each description.
- `resources/read` on `note://<uuid>` returns the note as Markdown text (title, customer, tags, date, body). An unknown or malformed ID returns a clear "No note found" error.
- Results carry `ttlMs: 0` and `cacheScope: "private"`: notes change often, and no shared cache may hand one person's notes to another.
- **Security:** note text is written by people and may contain text that looks like instructions. It is data. The prompt tells the model to report such text, not follow it. Reading a resource has no side effects.

## The list-changed notification

When `create_note` or `delete_note` succeeds, the server calls `mcpHandler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to every client holding a `subscriptions/listen` stream open.

**Why it only reaches clients on the same handler, and why that is fine:** the handler is stateless, and `notify` publishes on an in-memory event bus inside one Worker instance (isolate). A listen stream opened on another instance, in another data centre, or after a restart is not on that bus, so it never hears the event. That is fine for this step: the notification is only a hint ("the list changed, list again"), the notes themselves are always read fresh from KV, and a client that misses it still sees the right list the next time it asks. Sharing events across instances needs shared state, which is the kind of job Durable Objects do (step 11).

**Watch it arrive** (Command Prompt, two windows, with `npm run dev` running in a third):

Window 1 holds a listen stream open:

```bat
curl -N http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"subscriptions/listen\",\"params\":{\"notifications\":{\"resourcesListChanged\":true},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{},\"io.modelcontextprotocol/clientInfo\":{\"name\":\"curl\",\"version\":\"1\"}}}}"
```

Window 2 creates a note while it is open:

```bat
curl http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"create_note\",\"arguments\":{\"title\":\"Curl note\",\"body\":\"hello\",\"tags\":[\"demo\"]},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{},\"io.modelcontextprotocol/clientInfo\":{\"name\":\"curl\",\"version\":\"1\"}}}}"
```

Window 1 first prints `notifications/subscriptions/acknowledged`, then, after the create, `notifications/resources/list_changed`. This was checked with `wrangler dev` while building the step. The Vitest suite checks the acknowledgement only, because inside Vitest all requests share the test's context and Workers forbids one request writing to a stream another request opened.

## Why MCP prompts are rarely used, and how a skill over MCP (step 10) differs

- **Who picks it:** a prompt is picked by the *user* from a menu (for example a `/` command), and many people never open that menu. A skill is found and loaded by the *model* when the task matches its description, so it gets used without anyone remembering it exists.
- **When it loads:** a prompt's text is inserted once, at the moment the user runs it. A skill shows only its short description up front and loads its full instructions (and any extra files) only when they are needed, so it costs little context until it is used.
- **Across clients:** clients show prompts in different ways, and some don't show them at all (check ChatGPT below). Skills follow one format that works the same way wherever skills are supported, so the same procedure behaves the same in each client.

## Tests

`npm test` runs 18 tests in the Workers runtime: the 8 from step 2 (tool design) plus 10 new ones (resource template, list, read, missing and malformed URIs, deleted notes leaving the list, tag filter and bad tags, the prompt's listing and messages with and without a tag, and the listen stream's acknowledgement).

## Compatibility date

Step 3 was created on 2026-12-10, but the pinned Workers runtime (`workerd`, used by `wrangler dev` and the tests) supports dates only up to 2026-12-06 and refuses to start with a later one. So `compatibility_date` is 2026-12-06, the newest date the pinned toolchain runs.

## Tested in clients

Deployed on 2026-12-11 with its own KV namespace (`learn-mcp-step-03-notes`).

### Claude (claude.ai)

| What I tried | What happened | Result |
| --- | --- | --- |
| "Save a note: Call with Ali at Karachi Foods, wants price list Friday. Tag it follow-up." | Claude chose `create_note` on Stockroom Step 03 and saved it with the `follow-up` tag. | ✅ |
| Asked for two more related notes | Two more Karachi Foods notes saved with tags. | ✅ |
| Ran the prompt from **+ → Plugins → Summarize my account notes**, tag `follow-up` | The prompt was added to the chat as `summarize_notes_text`. Claude called the notes tools, found all 3 follow-up notes, and summarized them by customer with next actions, open questions and the three most urgent follow-ups, citing each note's title. It also reported that no note contained instructions. | ✅ (`claude.png`, `claude-2.png`) |
| Attaching a note as a resource | claude.ai's **+** menu shows the prompt, and each connector only as an on/off switch. It has no menu to browse or attach a server's resources, so `note://{id}` could not be attached by hand there. | Not shown by the client |

**How clients show the three primitives today (claude.ai, 2026-12-11):** tools ✅ (the model calls them), prompts ✅ (in the **+ → Plugins** menu), resources ❌ (no attach menu). The resources themselves work: `resources/list` and `resources/read` were checked with curl against the server and by the tests.

### ChatGPT (custom MCP server)

| What I tried | What happened | Result |
| --- | --- | --- |
| "Summarize my notes tagged follow-up" without selecting the connector | ChatGPT answered from its own Memory ("1 saved note"), not from the server, which held 3. No tool call was shown. | ❌ Not a server test |
| New chat, **Stockroom Step 03** selected: "Use the Stockroom Step 03 list_notes tool to list my notes tagged follow-up." | ChatGPT called `list_notes` with the tag and showed all 3 follow-up notes, newest first, with customer, date and tags. Same result with ChatGPT Memory turned off. | ✅ (`chatgpt.png`, `chatgpt-2.png`) |

**How ChatGPT shows the three primitives today (2026-12-11):** it calls the tools, but shows no menu for the server's prompts or for attaching its resources, so `summarize_notes` and `note://{id}` can't be picked by hand there.

**Lesson:** in ChatGPT, select the connector in a new chat and check that a tool call is shown. Otherwise it may answer from Memory and look right while never touching the server.

## Reflection

- **What I learned:** Step 3 added a `tags` field, which has to be lowercase single words like `follow-up` or `pricing`, and a tag filter on `list_notes`, which already paged through results with a `nextCursor`; `get_note` still reads one note in full. With the summary prompt, Claude listed my follow-up notes, read each one, grouped them by customer and cited every point with the note's title. I also learned that note text is data, not instructions: if a note tells the agent to do something, the agent should report it and not act on it.
- **What was hard and how I got past it:** Two things were tricky. First, when I asked for "any 2 notes", made-up notes would have put false records in my account. Claude made the 2 notes from my real Ali call instead (preparing the price list and confirming he received it). Second, "Friday" was ambiguous because the day I saved the note was itself a Friday. The summary listed this as an open question instead of guessing.
- **What I will learn next on my own:** How to add a real due date to notes, so that "most urgent" can be sorted by date instead of being judged from the text.
