# Step 08 notes: search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.tahirbaba.workers.dev/mcp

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

## Deploying (what I did, on the home PC)

1. Neon branch `step-08` from `step-07`.
2. `.dev.vars` copied from step 7, with a new `BETTER_AUTH_SECRET`, a new `CONNECTOR_PASSWORD` (set only on the `step-08` branch) and `PROD_OWNER_DATABASE_URL` for `step-08`. `npm install`, `npm test`: **100 passed** (with the test database on Neon, so pgvector was tested on Neon too).
3. `npm run db:migrate -- prod`: `0009_search_by_meaning.sql` applied to both `neondb` and `stockroom_enterprise`. `npm run db:connector-password -- prod`.
4. Created D1 `learn-mcp-step-08-auth`, KV `learn-mcp-step-08-settings` and both Hyperdrive configs (caching off); IDs in `cloudflare.config.ts`.
5. D1 migrations (local, then remote). Deployed with a temporary secrets file holding only `BETTER_AUTH_SECRET`, deleted right after. Bindings: `SETTINGS_CACHE`, `AUTH_DB`, `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE`, `AI`, `EMBEDDER` (`bge-m3`), `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET`.
6. Signed up two users: Owais Ahmed's company (shared) and Muhammad Tahir Dev's company, made dedicated with one row in the D1 `tenant` table (looked up by name, so no ID was typed by hand).
7. `npm run db:seed`: 180 orders into each company (shared and dedicated databases).
8. `npm run embed`: Owais's company got policy set `company-a` (14 rules) and Tahir Dev's company got `company-b` (13 rules), plus 15 product descriptions each, all with real bge-m3 embeddings.

## Retrieval (evals/retrieval.json)

12 questions, 6 per company: 5 the policies answer and 1 they don't.

| Embedder | Threshold | Found in top three | Correct abstentions |
| --- | --- | --- | --- |
| test (CI) | 0.1 | 9/10 | 2/2 |
| bge-m3 (live) | **0.5** | **10/10** | **2/2** |

**Why 0.5** ([eval-real.png](eval-real.png), `npm run eval:retrieval -- real`): the two off-topic questions scored 0.410 (Gilgit delivery) and 0.470 (refrigerator warranty), and the lowest top match for an answerable question was 0.582. So 0.5 sits in the gap with room on both sides:

| Threshold | Found in top three | Correct abstentions |
| --- | --- | --- |
| 0.40 | 10/10 | 0/2 (answers off-topic questions) |
| 0.45 | 10/10 | 1/2 |
| **0.50** | **10/10** | **2/2** |
| 0.55 | 10/10 | 2/2 |
| 0.60 | 6/10 (starts missing real rules) | 2/2 |

I kept 0.5 rather than 0.55 because it is further from the 0.582 answer and still above both off-topic scores. These numbers are now the bge-m3 floor in `evals/baseline.json`: a later change that drops below them fails the eval.

## Tested in Claude and ChatGPT

The same two questions in each client. The two companies have different discount rules, so the answers prove each search reads only its own company's policies.

| Question | Claude (Owais Ahmed's company, shared, `company-a`) | ChatGPT (Muhammad Tahir Dev's company, dedicated, `company-b`) |
| --- | --- | --- |
| How much discount can I give a new customer? | **10%**, cited as (Discounts, rule 1), plus Discounts rule 2 and Credit terms rule 1 ([claude.png](claude.png)) | **15%**, cited as Discounts rules 1 and 2 ([chatgpt.png](chatgpt.png)) |
| Do we deliver to Gilgit on Sundays? | Abstained: the policies don't cover delivery | Abstained: "Not covered in company policy" ([chatgpt-2.png](chatgpt-2.png)) |

Live check through the connector: the new-customer question scored **0.721** on Discounts rule 1 (threshold 0.5), and the Gilgit question returned `abstained: true`.

One thing I noticed: ChatGPT added a general tip from the web (Shopify) under its policy answer. The tool's answer itself was correct and cited; the extra tip came from ChatGPT, not from the server.

## Tenant isolation

- Both policy tables have forced row-level security; `test/tenant-matrix.test.ts` counts 12 RLS tables.
- `test/search/search.test.ts` gives two companies different discount rules (A shared, B dedicated) and checks that each search returns only its own company's rules, that the rows sit only in the right database, and that a query for the other company's `org_id` returns nothing under RLS.
- Every search query says `org_id = $1` (the query check).

## Reflection

- **What I learned:** Is step mein maine meaning se search karna seekha. Workers AI har text ko embedding (numbers ki list) mein badalta hai, aur pgvector Postgres ke andar in embeddings se sab se qareeb maane wale nateeje dhoondta hai. Naye tools bane: `find_products`, `search_sales_policy` aur `add_policy_document`. Tests check karte hain ke search sahi nateeja laaye, jawab na milne par server mana kar de (abstain), aur ek company ki search doosri company ka data na dikhaye. Eval script sawalon ke set par search ka maiyar napti hai, aur CI har tabdeeli par tests khud chalata hai.
- **What was hard and how I got past it:** Seed, embed aur eval chalate waqt "fetch failed" ka error aaya. Retry lagane se masla hal ho gaya. Is se seekha ke network wali calls kabhi kabhi fail ho jati hain, is liye un mein retry hona zaroori hai.
- **What I will learn next on my own:** Search ke nateeje behtar kaise karte hain: eval score kaise barhayein, aur keyword search ko meaning wali search ke saath kaise milayein (hybrid search).
