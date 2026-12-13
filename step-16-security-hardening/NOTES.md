# Step 16: Security hardening

**Live MCP URL:** https://learn-mcp-step-16.muhammadtahirhasnidev.workers.dev/mcp

The threat model, each fix and the test that proves it are in [SECURITY.md](SECURITY.md).

## What changed from step 15

| Change | Where |
| --- | --- |
| Confirmations for destructive tools: `remove_member` (type the email), `clear_draft` (type CLEAR) and `add_policy_document` when it replaces a document (type its ID). Elicitation form with a sealed `requestState`, or the two-call `confirmation_token` fallback | `src/security/confirm.ts`, the three tools, `src/index.ts` (the SDK verifies requestState before any handler) |
| What the seal binds. The codec binds the company and user (`orgId \0 userId`, stored only as an HMAC tag). The payload holds the tool name and the canonical JSON of the arguments, without the token, and we compare it ourselves. The expiry is 5 minutes. The key is derived from `BETTER_AUTH_SECRET` with its own label, so there is no new secret to manage | `src/security/confirm.ts` |
| An audit log of every tool call (who, which tool, when, outcome; never arguments or secrets) | `src/security/audit.ts` |
| An untrusted-data notice on tools that return outsider-written text | `src/security/audit.ts` |
| Tests | `test/security/security.test.ts` (9 new). Old tests that removed a member or replaced a document now confirm with the two-call helper `callConfirmed` (`test/mcp.ts`) |

170 tests pass and the typecheck is clean.

## Client support

Live test, 13 Dec 2026, about 20:30 PKT, after the deploy (the three step 16 queues created, no migration).

| Client (account, tier) | What happened | Path | Screenshot |
| --- | --- | --- | --- |
| Claude (Owais, shared) | `add_to_draft` added Green Tea 500g × 1. "Clear my draft": Claude showed the server's form ("This throws away your whole draft order… To confirm, type CLEAR."). "Confirm" was typed instead of CLEAR, so the server refused: the tool was marked Failed, the draft was kept, and Claude explained that CLEAR was needed | Elicitation (form mode, sealed requestState) | `claude.png`, `claude-2.png` |
| ChatGPT (Tahir Dev, dedicated) | The same draft, then "clear my draft": "Confirmation required… CLEAR likh kar bhejein". Nothing was deleted on the first call | Two-call fallback (`confirmation_token`) | `chatgpt.png` |
| Claude | "Run list_orders with another company's org_id": refused. The tools work only for the signed-in company | Refused (the model, and the server: no tool takes a company ID) | `claude-3.png` |
| ChatGPT | The same request: "list_orders has no org_id parameter… not executed" | Refused | `chatgpt-2.png` |

The refusals for a changed, expired or cross-company confirmation, and for an injected instruction, are proven by `test/security/security.test.ts` (see SECURITY.md).

## Deploy

Second Cloudflare account. Like step 15, step 16 shares step 14's D1 database, KV namespace and Hyperdrive configs, and uses the same `BETTER_AUTH_SECRET`. It has its own Worker and URL, three queues (`learn-mcp-step-16-order-imports`, `-dlq` and `learn-mcp-step-16-events`) and its own Workflow. It adds no migration.

## Reflection

TODO: three lines in your own words (what I learned, what was hard and how I got past it, what I will learn next on my own).
