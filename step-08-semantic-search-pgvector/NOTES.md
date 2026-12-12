# Step 08 notes: search by meaning with pgvector

**Live MCP URL:** TODO (https://learn-mcp-step-08.tahirbaba.workers.dev/mcp once deployed)

**Project defence video:** TODO (step 8 is a milestone: add the link here)

## What changed from step 7

| Area | Step 7 | Step 8 |
| --- | --- | --- |
| Neon | sales tables + `company_settings` | + migration `0009_search_by_meaning.sql`: the `vector` extension, `policy_documents`, `policy_passages` (`embedding vector(1024)`, HNSW index, cosine), and `products.description` + `description_embedding` |
| Row-level security | 10 tables | 12 tables: both policy tables are `ENABLE` + `FORCE` with the same `tenant_isolation` policy |
| Embeddings | n/a | `bge-m3` on Workers AI (`@cf/baai/bge-m3`, 1,024 dimensions) through the `AI` binding (`src/search/embed.ts`). Tests use a deterministic bag-of-words embedder (`EMBEDDER = "test"`) |
| Tools | 12 | + `search_sales_policy` (cites document and rule, abstains below the threshold), `find_products` (by need), `add_policy_document` (admin only, replaces by id) |
| Scripts | n/a | `npm run embed -- prod <company id> <company-a\|company-b> [shared\|dedicated]` loads a policy set and embeds the product descriptions; `npm run eval:retrieval [-- real]` |
| CI | n/a | `.github/workflows/step-08-retrieval.yml` runs the eval and the tests on every push to this step |
| Tests | 89 | 100 (adds `test/search/search.test.ts`) |

## Design decisions

- **One passage per numbered rule.** A rule is the unit a user asks about and the unit we cite ("Discounts, rule 2"). The document title is put in front of the rule before embedding (`Discounts: ...`), so a short rule keeps its context.
- **Abstain, don't guess.** If the closest passage is below the threshold, the tool returns `abstained: true` and text starting with `ABSTAINED.`, and its description tells the model to say the policies don't cover it.
- **Same tables, same guard.** Passages live in Neon beside the sales data, carry `org_id`, and are read only inside `forTenant`, so the shared tier is kept apart by RLS and the dedicated tier by its own database. No separate vector database.
- **Embed outside the transaction.** `add_policy_document` calls the model first, then deletes and inserts the passages in one transaction: if the model fails, nothing changes.

## Resources (all new, nothing shared with step 7)

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-08` |
| D1 (auth) | `learn-mcp-step-08-auth` |
| KV (settings cache) | `learn-mcp-step-08-settings` |
| Neon branch | `step-08` (from `step-07`) |
| Hyperdrive | `learn-mcp-step-08-db` (shared), `learn-mcp-step-08-enterprise-db` (dedicated), caching off |
| Workers AI | `AI` binding, model `@cf/baai/bge-m3` |

## Retrieval (evals/retrieval.json)

12 questions, 6 per company: 5 the policies answer and 1 they don't.

| Embedder | Threshold | Found in top three | Correct abstentions |
| --- | --- | --- | --- |
| test (CI) | 0.1 | 9/10 | 2/2 |
| bge-m3 | TODO | TODO | TODO |

## Tenant isolation

- Both policy tables have forced row-level security; `test/tenant-matrix.test.ts` counts 12 RLS tables.
- `test/search/search.test.ts` gives two companies different discount rules (A shared, B dedicated) and checks that each search returns only its own company's rules, that the rows sit only in the right database, and that a query for the other company's `org_id` returns nothing under RLS.
- Every search query says `org_id = $1` (the query check).

## Reflection

TODO (three lines in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own)
