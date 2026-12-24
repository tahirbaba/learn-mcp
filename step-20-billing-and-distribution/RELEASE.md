# Release checklist (step 18)

## Before the release

- [ ] **Version:** bump `version` in `package.json` and the server version in `src/index.ts` (major for a removed or renamed tool, minor for a new tool or field, patch for a fix).
- [ ] **Changelog:** add a dated entry to `CHANGELOG.md`: what changed for the user, any new migration, any tool description change (tool descriptions are prompts).
- [ ] **Tests:** the step 18 CI run is green on `main` (architecture check, typecheck, retrieval eval, every test including the cross-tenant suite).
- [ ] **Migrations:** any new Neon migration ran on staging first (`npm run db:migrate -- staging`) and only ADDS (new tables, new nullable columns), so the running version keeps working while the new one rolls out.
- [ ] **Staging:** the release is deployed to staging (`npm run deploy:staging`, or CI on merge to `main`), and the cross-client test plan (`TEST-PLAN.md`) passes there, including the tenant isolation rows.
- [ ] **Eval:** `npm run evals` against staging is at or above `evals/tool-choice-baseline.json` (CI blocks the release if not).
- [ ] **Note the current production version ID**, so a rollback is one command:
  `npx cf workers versions list --worker learn-mcp-step-20`

## Release

1. **Gradual rollout.** Upload without deploying, then send 10% of traffic to the new version:
   - `npx cf workers versions create` (prints the new version ID)
   - write `versions.json` with `[{"version_id":"<new>","percentage":10},{"version_id":"<old>","percentage":90}]`
   - `npx cf workers deployments create --worker learn-mcp-step-20 --strategy percentage --versions @versions.json`
2. **Watch for 15 minutes** (below). If nothing is wrong, go to 100%: the same command with `[{"version_id":"<new>","percentage":100}]`.
3. Or, for a small change, approve the `production` job in GitHub Actions, which deploys to 100% at once.

## What to watch after each release

In **Workers & Pages → learn-mcp-step-20 → Observability** (or `npx cf observability tail learn-mcp-step-20`):

- `tool_call` lines with `outcome` `error` or `thrown`, and their `error_type`: any new kind, or more than before
- `span` lines: has `tenant_transaction` `ms` gone up?
- Errors and CPU time on the Metrics tab, compared with the hour before
- The dead-letter queue (`learn-mcp-step-20-order-imports-dlq`) and failed Workflow instances
- One real request per client: sign in, list orders, open a widget

## Rollback

If any of those is wrong, roll back first and investigate after:

1. Write `rollback.json` with `[{"version_id":"<the old version ID>","percentage":100}]`.
2. `npx cf workers deployments create --worker learn-mcp-step-20 --strategy percentage --versions @rollback.json`
3. Check that `npx cf workers deployments list --worker learn-mcp-step-20` shows the old version at 100%, and a tool call works in Claude.
4. A migration is not rolled back: because migrations only add, the old version still works with the new schema.

Rollback is a version change, not a redeploy: it is instant, and it keeps the same Durable Objects, queues, Workflow and data.

## Practice rollback

Done once on production (NOTES.md, "Practice rollback"): deploy, note the version, deploy again, roll back to the first version, check, then roll forward.
