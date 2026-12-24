# Changelog

## 18.0.0 (2026-12-24)

- Two environments, production (`learn-mcp-step-18`) and staging (`learn-mcp-step-18-staging`), each with its own D1, KV, Neon branch, queues and Workflow (`environments.ts`, `cloudflare.config.ts` modes).
- CI/CD: tests on every push; staging deploy and the tool-choice eval on merge to `main`; production after a manual approval.
- Queue handlers recognise their queue by suffix, so the same code serves both environments.
- No tool, schema or migration changes from 17.0.0.
