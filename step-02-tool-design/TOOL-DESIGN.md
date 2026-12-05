# Bad tool vs good tools

The model never sees our code. It chooses a tool, and fills in its arguments, only from the tool's **name**, **description**, **input schema** and **annotations** (book lesson 17.2). So those four things are a prompt, and a vague prompt gets vague calls.

`src/bad-design/bad-notes-tool.ts` is a deliberately bad version of the notes tools. It is **not registered** on the server; a test checks that only the four good tools are listed.

| | Bad: one `notes` tool | Good: `list_notes`, `get_note`, `create_note`, `delete_note` |
| --- | --- | --- |
| **Name** | `notes`: a noun, so the model can't tell whether it reads, writes or deletes | `verb_noun`: each name says exactly what it does |
| **Description** | None. The model guesses what it does and when to use it | Says what the tool does **and when to use it**, for example "use this only when the user asks to save…" and "call list_notes first if you don't know the ID" |
| **Inputs** | `action` is free text and `data` is anything. Nothing is required or limited, so "add", "create", "save" and "new" are all plausible guesses, and only one works | Required fields, length limits (title ≤ 120, body ≤ 4,000), a UUID for IDs, a 1 to 50 `limit` with a default. Each field has a description with an example |
| **Output** | Plain text "ok" | Structured content (for the model and, from step 9, for widgets) plus a one-line text summary |
| **Annotations** | None, so the host can't tell that one action deletes data and can't ask the user first | `readOnlyHint` on the read tools, `destructiveHint` on `delete_note`, honest `idempotentHint` |
| **Errors** | Throws "bad action": the model learns nothing and often gives up or retries the same mistake | A recoverable error that says what went wrong and what to do next, for example "No note found… Call list_notes to see the current notes and their IDs" |

## Why the good version gets called correctly more often

1. **Choosing.** With four clearly named, clearly described tools, choosing is a match between the user's words and a description. With one vague tool, the model must also invent the right `action` string.
2. **Filling arguments.** A schema with required fields, limits and examples shows the model the exact shape it must send. A loose schema accepts anything, so mistakes only appear later as confusing results.
3. **Recovering.** A clear error tells the model the next call to make, so a wrong ID turns into `list_notes` and then a correct `get_note`, without bothering the user.
4. **Safety.** Annotations let Claude and ChatGPT run read-only tools freely and ask the user before a destructive one. One combined tool forces the host to treat every call as risky, or none of them.
5. **Splitting by side effect.** Read, create and delete are separate tools because they carry different risks. A combined tool can't be marked read-only *and* destructive at the same time.
