# Step 18 Notes: Deploy and Test

**Live `/mcp` URL (production):** https://learn-mcp-step-18.muhammadtahirhasnidev.workers.dev/mcp

**Staging:** https://learn-mcp-step-18-staging.muhammadtahirhasnidev.workers.dev/mcp

**Project defence video:** TODO (step 18 is a milestone: add the link here)

## What changed from step 17

- **Two environments.** `cloudflare.config.ts` is now a function of the `cf --mode`: no mode is production (`learn-mcp-step-18`), `--mode staging` is staging (`learn-mcp-step-18-staging`). Each environment's resources are in `environments.ts`: its own Worker, D1 sign-in database, settings KV namespace, Neon branch (through its own two Hyperdrive configs), three queues and Workflow, so no data, settings or messages are shared between them. A mode with missing IDs stops the build with a message naming them, instead of deploying half-configured.
- **Scripts.** `npm run deploy:staging`, `npm run deploy:production`, `npm run build`. The db scripts and `hyperdrive:create` take a `staging` target (`STAGING_OWNER_DATABASE_URL` in `.dev.vars`).
- **Queue handlers** recognise a queue by how its name ends (`-events`, `-dlq`), so the same code serves `learn-mcp-step-18-events` and `learn-mcp-step-18-staging-events`.
- **CI/CD** (`.github/workflows/step-18-cicd.yml`): every push runs the architecture check, typecheck, retrieval eval and all tests (with the cross-tenant suite) against Postgres; a merge to `main` builds staging once with `cf build --mode staging`, deploys that build with `cf deploy --prebuilt`, and runs the step 17 tool-choice eval against staging, which fails the run below the baseline; production deploys only after a person approves the `production` environment. The deploy and eval jobs skip themselves until their secrets are set, so the test job runs from the start.
- **`TEST-PLAN.md`**: every tool and widget, in claude.ai, Claude Desktop and ChatGPT, plus the tenant isolation checks.
- **`RELEASE.md`** and **`CHANGELOG.md`**: versioning, changelog, gradual rollout (10% then 100% with `cf workers deployments create`), what to watch in logs and traces, and rollback.
- **Custom domain:** `domains` in `environments.ts` is empty, because this account has no domain (zone) of its own. With one, adding `"mcp.<your-domain>"` there makes `cf deploy` attach it.
- No tool, schema or migration changes. 173 tests pass locally.

## Set up staging

Not done yet (needs the Cloudflare and Neon accounts):

1. Neon: a branch `step-18-staging` from `step-11`; its owner connection string in `.dev.vars` as `STAGING_OWNER_DATABASE_URL`.
2. `npx cf d1 create --name learn-mcp-step-18-staging-auth`, `npx cf kv namespaces create --title learn-mcp-step-18-staging-settings`, `HYPERDRIVE_TARGET=staging npm run hyperdrive:create -- shared` and `-- dedicated`, and the three `learn-mcp-step-18-staging-*` queues.
3. The four IDs into `environments.ts` (staging).
4. D1 migrations on the staging database, a new `BETTER_AUTH_SECRET` for staging (`npx cf workers secrets update BETTER_AUTH_SECRET --mode staging`), then `npm run deploy:staging`.

## Practice rollback

TODO: version IDs before and after, the rollback command and the check.

## Cross-client test results

TODO: the filled `TEST-PLAN.md` tables, with screenshots `claude.png` and `chatgpt.png`.

## Reflection
