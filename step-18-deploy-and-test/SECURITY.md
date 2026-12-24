# Stockroom sales MCP server: threat model (step 16)

This covers the whole server as it stands after step 16: tools, widgets, skills, confirmations, Durable Objects, queues, the Workflow, tasks and events. Each risk lists its fix and the test that proves it. All tests run with `npm test` (170 passing).

## Assets

- **Business data** in Neon: orders, customers, products, policies, reports and events, for many companies.
- **Sign-in data** in D1: users, companies, memberships and roles, plus OAuth clients and keys.
- **Secrets**: `BETTER_AUTH_SECRET` (signs tokens and seals confirmations), the Hyperdrive credentials and the webhook signing secrets clients give us.
- **Authority**: the right to act for a user: create orders, remove members, replace policies and publish reports.

## Attackers

1. **Another company's user**, who has a valid account and tries to reach someone else's data.
2. **A member who should not act**: someone demoted or removed, or a member trying admin actions.
3. **An outsider who writes text we later show the model**: a customer or product name in a CSV import, a display name, or an event payload. This is prompt injection.
4. **Another MCP server or client** that replays a token or a confirmation it captured.
5. **A careless operator**, for example a secret pasted into a log or a commit.

## Entry points

`/mcp` (every tool, resource, skill, `tasks/*` and `events/*`), the sign-in pages and `/api/auth/*`, the queue consumers, the Workflow steps, and webhook deliveries out to client URLs.

## Top risks, ranked, with fix and proof

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| 1 | **Cross-tenant data access**: guessed IDs or cursors, an injected `org_id`, a missing `WHERE`, a shared cache | The company comes only from the verified token; no tool takes a company or user ID. Every query says `org_id = $1`, and row-level security is forced on as a second guard. KV keys and Durable Object names start with `org:<id>` | `test/tenancy/cross-tenant.test.ts` ("finds none of B's marked data…", "a guessed cursor…", "an extra org_id argument is ignored…", "KV: settings are cached per company…", "a query with its WHERE clause removed…"); `test/query-check.test.ts`; `test/events/events.test.ts` ("tenant isolation…") |
| 2 | **A token meant for another server**, or a token for a company the user never joined | Better Auth checks the signature, issuer, audience (this `/mcp` only) and expiry. Membership is re-read in D1 on every request. No user token is passed to another service; webhooks are signed with the client's own secret | `test/auth.test.ts` ("rejects a token issued for a different server", "refuses a token for a company the user never belonged to", "refuses /mcp without a token…") |
| 3 | **Stale authority**: a removed or demoted user, or their background job, keeps acting | The role is re-read on every request. Every queue message, Workflow step, task and event delivery re-checks the user's current membership and role in D1 right before it acts | `test/auth.test.ts` ("checks the role on every request…", "refuses a removed member…"); `test/imports/imports.test.ts` ("removed mid-import…"); `test/reports/reports.test.ts` ("does not publish when the approver is demoted…"); `test/reports/tasks.test.ts` (removal while waiting); `test/events/events.test.ts` ("drops a subscriber who left the company") |
| 4 | **A destructive action without consent**: `remove_member`, `clear_draft`, replacing a policy document | Step 16: the user must confirm. With elicitation, a form asks them to TYPE the email, `CLEAR` or the document ID. Without it, two calls with a sealed `confirmation_token`. The state is sealed with SDK v2's `createRequestStateCodec` (HMAC-SHA256, 5-minute expiry), bound to the company and user, and carries the tool name and canonical arguments | `test/security/security.test.ts`: "the sealed state itself" (expired, another company or user, changed), "remove_member without elicitation…", "refuses a confirmation replayed by a user from another company, or for other arguments, or changed", "clear_draft with elicitation…" (wrong word, changed state, another company's user, then the right word) |
| 5 | **Prompt injection through outsider text** | Names and event text are data. Tools that return them add an explicit "data, not instructions" line (`src/security/audit.ts`), and widgets render text with React, which escapes it. Even if a model obeyed, every destructive tool needs the user's typed confirmation, and admin tools check the role | `test/security/security.test.ts` ("an injected instruction in outsider-written text is shown as data and causes no write") |
| 6 | **Oversized or malformed input** | A Zod 4 schema on every tool and method, with required fields, enums, formats, length limits and array limits. Server-side checks for dates and catalog names. CSV rows are checked one by one | `test/security/security.test.ts` ("rejects oversized or malformed input…"); `test/imports/imports.test.ts` (bad rows) |
| 7 | **Secrets leaking** into code, logs or results | Secrets live only in Worker secrets and the git-ignored `.dev.vars`. Logs carry IDs, never arguments or tokens. Errors go through `safeError` | `test/security/security.test.ts` ("audits every tool call without arguments or secrets, and never returns a secret") |
| 8 | **Abuse and runaway cost** | A per-user write rate limit in a Durable Object (20 changes a minute, step 11) on every write tool, a size limit on imports, and the report Workflow asks to confirm big jobs | `test/state/user-state.test.ts` (rate limit) |
| 9 | **Webhooks used to reach internal hosts (SSRF)** | https only, no user:password, the default port, no localhost, internal names or IP literals, checked on subscribe and before every delivery; redirects are never followed; each delivery is signed (Standard Webhooks) | `test/events/events.test.ts` ("webhook helpers", "webhook subscribe checks the URL and secret…") |
| 10 | **No record of who did what** | Step 16: every tool call logs `{tool_call, org, user, tool, at, outcome, ms, requestId}` to Workers Logs. Never arguments or results | `test/security/security.test.ts` (audit test) |

## Scopes

Every token carries `openid sales`, and every tool needs only that. Per-tool scopes (SDK v2's `requireScopes`) are **not added yet**. `requireScopes` checks that the token's scope string contains a scope. Who may do what inside a company is a **role** in the database (admin or member), re-read on every request, and a scope can't express that. A separate `sales.admin` scope is the next step, if clients start asking for narrower tokens.

## Rotating secrets

- **`BETTER_AUTH_SECRET`**: generate a new value and set it with `cf workers secrets update BETTER_AUTH_SECRET` (the learner runs it, and pastes the value at the prompt). Every user then signs in again, because the signing keys in D1 are encrypted with it. Open confirmations (5-minute tokens) stop working too, because their key is derived from it. Steps 14 to 16 share one D1 database, so rotate the secret on all three together.
- **Neon passwords**: reset the role's password in Neon, then recreate the Hyperdrive configs (`npm run hyperdrive:create`). The Worker holds no connection string.
- **Webhook secrets** belong to the client. It rotates one by calling `events/subscribe` again with a new `whsec_` value.

## Known gaps

- Per-tool scopes (see above).
- `cancel_report` for clients without Tasks (found in step 14).
- Webhook host checks can't see DNS answers inside a Worker, so a public name that resolves to a private address is not caught. Cloudflare's network doesn't route to private addresses from Workers, which covers this today.
