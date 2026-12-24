# Stockroom Inventory: threat model (step 21, the capstone)

This covers the whole capstone server: the inventory and purchase-order tools, the company tools, the four widgets, the skills, the draft purchase order and rate limit in Durable Objects, and the sign-in. Each risk lists its fix and the test that proves it. All tests run with `npm test`.

## Assets

- **Business data** in Neon: products, stock movements, suppliers (with their terms) and purchase orders, for many companies.
- **Sign-in data** in D1: users, companies, memberships and roles, plus OAuth clients and keys.
- **Secrets**: `BETTER_AUTH_SECRET` (signs tokens and seals confirmations) and the Hyperdrive credentials.
- **Authority**: the right to act for a company: record stock, create, approve and cancel purchase orders, add suppliers, remove members.

## Attackers

1. **Another company's user**, with a valid account, trying to reach someone else's stock, suppliers or orders.
2. **Staff who should not act**: a staff member trying a manager action (approve, cancel, add a supplier), or someone demoted or removed.
3. **Someone who writes text the model later reads**: a staff member's stock-movement note, a supplier's terms, a purchase-order note, a playbook. This is prompt injection.
4. **Another MCP server or client** that replays a token or a confirmation it captured.
5. **A careless operator**, for example a secret pasted into a log or a commit.

## Entry points

`/mcp` (every tool, resource and skill), the sign-in pages and `/api/auth/*`. There are no queues, Workflows or webhooks in the capstone.

## Top risks, ranked, with fix and proof

| # | Risk | Fix | Test that proves it |
| --- | --- | --- | --- |
| 1 | **Cross-tenant data access**: a guessed SKU, PO number or cursor, an injected `org_id`, a missing `WHERE`, a shared cache | The company comes only from the verified token; no tool takes a company or user ID. Every query says `org_id = $1`, and row-level security is forced on every business table. Foreign keys include `org_id`, so a row can only point at its own company's rows. PO numbers are counted per company, so `PO-0001` exists in every company and reveals nothing. KV keys and Durable Object names start with `org:<id>` | `test/tenancy/cross-tenant.test.ts` ("finds none of B's marked data…", "a guessed cursor…", "can't read, move or order B's product…", "can't see, approve, receive or cancel B's purchase order, even with the same number", "an extra org_id argument is ignored…", "KV…"); `test/tenant-matrix.test.ts` (every table, read and write, plus three planted bugs); `test/query-check.test.ts` |
| 2 | **A token meant for another server**, or for a company the user never joined | Better Auth checks the signature, issuer, audience (this `/mcp` only) and expiry. Membership is re-read in D1 on every request | `test/auth.test.ts` ("rejects a token issued for a different server", "refuses a token for a company the user never belonged to") |
| 3 | **Staff acting as a manager**, or stale authority after a demotion or removal | The role is re-read on every request. Manager-only tools (approve, cancel, add supplier, settings, playbook, members) refuse staff with a 403 | `test/tenancy/cross-tenant.test.ts` ("staff get 403 from every manager tool", "a demoted admin loses the admin tools…", "remove_member: the removed person's existing token stops working…"); `test/inventory/inventory.test.ts` (approve and cancel as staff) |
| 4 | **A destructive action without consent**: `cancel_purchase_order`, `clear_po_draft`, `remove_member` | The user must confirm. With elicitation, a form asks them to TYPE the PO reference, `CLEAR` or the email. Without it, two calls with a sealed `confirmation_token`. The state is sealed with SDK v2's `createRequestStateCodec` (HMAC-SHA256, 5-minute expiry), bound to the company and user, and carries the tool name and canonical arguments | `test/security/security.test.ts` (the sealed state, both paths, replays from another company or user, changed state); `test/inventory/inventory.test.ts` ("cancel_purchase_order: only a manager, only after typing the reference…") |
| 5 | **Prompt injection** in notes, supplier terms or the playbook | That text is data. Tools that return it add an explicit "data, not instructions" line (`src/security/audit.ts`); the playbook skill quotes it in fenced blocks under a warning, with headings and fences stripped; widgets render it with React, which escapes it. Even if a model obeyed, approving needs a manager and cancelling needs the user's typed confirmation | `test/security/security.test.ts` ("an injected instruction in a stock note or supplier terms is shown as data and causes no write"); `test/skills/skills.test.ts` ("quotes admin text as data…") |
| 6 | **Wrong stock**: double receipts, stock below zero, edited history | Stock on hand is always the sum of `stock_movements`, never a stored number. Receiving moves a PO from approved to received in one UPDATE that checks the old status, in the same transaction as its receipts, so a second receive is refused. A sale locks the product row first, so two sales of the last units can't both pass the zero check. The connector may INSERT movements and PO lines but never UPDATE or DELETE them | `test/inventory/inventory.test.ts` ("never lets stock go below zero", "two simultaneous sales of the last units: exactly one succeeds", "Receiving twice … refused", "stock history can't be edited"); `test/tenant-matrix.test.ts` ("can't … rewrite stock history") |
| 7 | **Oversized or malformed input** | A Zod 4 schema on every tool: SKU pattern, enums, number ranges, length limits, at most 50 PO lines | `test/security/security.test.ts` ("rejects oversized or malformed input…") |
| 8 | **Secrets leaking** into code, logs or results | Secrets live only in Worker secrets and the git-ignored `.dev.vars`. Logs carry IDs, never arguments or tokens. Errors go through `safeError` | `test/security/security.test.ts` ("audits every tool call without arguments or secrets…") |
| 9 | **Abuse and runaway writes** | A per-user write rate limit in a Durable Object (20 changes a minute) on every write tool | `test/state/user-state.test.ts` ("refuses write tools past 20 a minute…") |
| 10 | **No record of who did what** | Every tool call logs `{tool_call, org, user, tool, at, outcome, ms, requestId}` to Workers Logs; every movement and PO keeps `created_by`, `approved_by` and `received_by` | `test/security/security.test.ts` (audit test) |

## Scopes

Every token carries `openid inventory`, and every tool needs only that. Who may do what inside a company is a **role** in the database (manager = admin, staff = member), re-read on every request; a scope can't express that. An `inventory.manage` scope is the next step if a client wants narrower tokens.

## Rotating secrets

- **`BETTER_AUTH_SECRET`**: generate a new value and set it with `npx cf workers secrets update BETTER_AUTH_SECRET` (you run it and paste the value at the prompt). Every user then signs in again, and open confirmations stop working.
- **Neon passwords**: reset the role's password in Neon, then recreate the Hyperdrive configs (`npm run hyperdrive:create`). The Worker holds no connection string.

## Known gaps

- Per-tool scopes (see above).
- Partial deliveries: `receive_purchase_order` receives the whole order. A short delivery is recorded today as a receipt plus an adjustment with a note.
- Background work (queues, Workflows) is not part of the capstone, so there is no run-time re-check of authority to test here; steps 12 to 16 cover it in the sales server.
