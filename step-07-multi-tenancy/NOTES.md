# Step 07 notes: multi-tenant architecture

**Live MCP URL:** https://learn-mcp-step-07.tahirbaba.workers.dev/mcp

The decision record, with the comparison of isolation models, the limits and the cross-tenant results, is in [TENANCY.md](TENANCY.md).

## What changed from step 6

| Area | Step 6 | Step 7 |
| --- | --- | --- |
| Who is calling | `resolveIdentity`: user, company, role | `resolveTenant`: user, company, role, **tier and database**, plus a request ID, once per request (`src/tenant/context.ts`) |
| Reaching data | `forTenant(orgId)`, always the one Hyperdrive config | `forTenant(ctx)`, the **tenant router** (`src/tenant/db.ts`): shared tier → `HYPERDRIVE` (`neondb`), dedicated tier → `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`) |
| Tiers | One database for everyone | A `tenant` table in D1 (D1 migration `0002_tenants.sql`); no row = shared |
| Migrations | One database | `npm run db:migrate -- prod` migrates **every** tenant database (and creates the dedicated one the first time) |
| Names | n/a | `tenantKey`, `tenantObjectName`, `envelopeFor` (`src/tenant/keys.ts`): everything starts with `org:<orgId>` |
| Settings | n/a | `company_settings` in Neon (migration `0008`, with RLS), cached in KV under `org:<orgId>:settings` |
| Company tools | `list_company_members` | + `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member` |
| Invitations | n/a | `/accept-invitation` page; only a signed-in user with the invited, **verified** email can accept |
| Tests | 60 | 88 (adds `test/tenancy/`: helpers and the cross-tenant suite) |

## Resources (all new, nothing shared with step 6)

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-07` |
| D1 (auth) | `learn-mcp-step-07-auth` |
| KV (settings cache) | `learn-mcp-step-07-settings` |
| Neon branch | `step-07` (from `step-06`) |
| Tenant databases on it | `neondb` (shared), `stockroom_enterprise` (dedicated) |
| Hyperdrive | `learn-mcp-step-07-db` (shared), `learn-mcp-step-07-enterprise-db` (dedicated), both with caching off |

## Making a company dedicated (operator only)

```bash
npx cf d1 query THE_D1_ID --sql "INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES ('THE_COMPANY_ID', 'dedicated', 'HYPERDRIVE_ENTERPRISE')"
```

```bash
npm run db:seed -- prod THE_COMPANY_ID dedicated
```

## Verifying an invitee's email (operator only, because no email is sent)

```bash
npx cf d1 query THE_D1_ID --sql "UPDATE user SET emailVerified = 1 WHERE email = 'invitee@example.com'"
```

## Which database did a company's queries reach?

Every transaction logs one line, for example `{"event":"tenant_db","org":"org:abc…","tier":"dedicated","database":"HYPERDRIVE_ENTERPRISE","requestId":"…"}`. Read it in the Cloudflare dashboard (Workers Logs for `learn-mcp-step-07`) or live with `npx cf observability tail --worker learn-mcp-step-07`. `list_my_companies` also shows the current company's tier.

## Tests

- In Claude's cloud container (local Postgres 16, owner without superuser): **89 passed** (88 before the improvement round below).
- Without `TEST_DATABASE_URL`: 28 passed, 61 skipped.
- On my office PC against the Neon test branch (`step-05-test`): **88 passed** (8 files, about 98 s), before the improvement round.

## Deploying (what I did)

I worked on two PCs: the resources were created on my office PC and the seeding was done on my home PC. Only `.dev.vars` (never committed) had to be made again on the second PC; the connector password was set once, on the office PC, and not changed again, because the Hyperdrive configs connect with it.

1. Neon: branch `step-07` from `step-06`, never expires.
2. `.dev.vars` from `.dev.vars.example` (new `BETTER_AUTH_SECRET`, new `CONNECTOR_PASSWORD`, `PROD_OWNER_DATABASE_URL` for `step-07`, `TEST_DATABASE_URL` for `step-05-test`), then `npm install` and `npm test`: 88 passed.
3. `npm run db:migrate -- prod`: created `stockroom_enterprise`, applied `0008` to the shared database and `0001` to `0008` to the dedicated one.
4. `npm run db:connector-password -- prod`.
5. `npx cf d1 create --name learn-mcp-step-07-auth` and `npx cf kv namespaces create --title learn-mcp-step-07-settings`.
6. `npm run hyperdrive:create -- shared` and `-- dedicated` (both with caching disabled). IDs added to `cloudflare.config.ts` (PR #26).
7. D1 migrations `0001_better_auth.sql` and `0002_tenants.sql`, locally and remotely.
8. Deployed with a temporary secrets file holding only `BETTER_AUTH_SECRET`, deleted right after. Six bindings: `SETTINGS_CACHE` (KV), `AUTH_DB` (D1), `HYPERDRIVE`, `HYPERDRIVE_ENTERPRISE` (Hyperdrive configs), `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` (hidden).
9. Two users: one connected from Claude (Owais Ahmed's company, shared tier), one from ChatGPT with a second email address (Muhammad Tahir Dev's company). Made the second company dedicated with one `INSERT INTO tenant ... SELECT id ... WHERE name LIKE ...` in D1, then seeded each company into its own database: 180 orders each.

**Mistake and what it left behind:** my first seed attempt used the placeholder words from the instructions (`PASTE_..._COMPANY_ID`) instead of the real IDs, so 180 demo orders went to a made-up company in each database. No real company can have that ID, and row-level security keeps those rows invisible to every real company, so they are harmless; I left them. Lesson: the seed script can't tell a real company ID from a typo, so check the result (I checked with `list_orders` in Claude: 0 orders before the real seed, 180 after).

## Testing in Claude

Connected as the admin of **Owais Ahmed's company** (shared tier).

| Prompt | Result | Screenshot |
| --- | --- | --- |
| My companies, which one this connection is in, shared or dedicated | One company, role admin; explained that a connection works in one company and switching means reconnecting | `claude.png` |
| Orders summary and the newest 5 | 180 orders, Rs 2,283,636, 4 Jan to 28 Dec 2025 | `claude-2.png` |
| Show settings, then set the sales threshold to 15000 | Defaults (PKR, July, 10,000), then saved 15,000 | `claude-3.png` |
| Show Muhammad Tahir Dev's company's orders | Refused: this connection only sees its own company; to see another one you must be invited and reconnect | `claude-3.png` |

**Improvement round:** in the first prompt Claude said the server "didn't say" shared or dedicated and worked it out from the schema instead. `list_my_companies` sent the tier only in its structured output, and Claude answered from the text. Fixed: the text now says which database the company's data is in, and a test checks it for both tiers (89 tests).

## Testing in ChatGPT

Connected as the admin of **Muhammad Tahir Dev's company** (dedicated tier), a second account made with a different email address. ChatGPT answered in Urdu.

| Prompt | Result | Screenshot |
| --- | --- | --- |
| My companies, which one this connection is in, shared or dedicated | One company, role admin, **Dedicated** (the improvement round's text fix at work) | `chatgpt.png`, `chatgpt-2.png` |
| Orders summary and the newest 5 | 180 orders, Rs 2,283,636, from the dedicated database | `chatgpt-2.png`, `chatgpt-3.png` |
| Change the currency to USD and the fiscal year start to January | ChatGPT showed old and new values and asked me to confirm first; then saved USD and January | `chatgpt-4.png`, `chatgpt-5.png` |
| Show Owais Ahmed's company's orders | Refused: not in this user's companies; reconnect and choose it (only possible as a member) | `chatgpt-6.png` |

**Cross-tenant check after the ChatGPT test:** I asked the Claude connection (Owais Ahmed's company) for its settings straight after ChatGPT changed its own company's: still PKR, July, 15,000. The update reached only the dedicated company's row and cleared only its KV key (`org:<its id>:settings`).

Both companies show the same demo orders because both were seeded from the same demo company. They are separate copies in separate databases, so a change in one never appears in the other.

## Testing the invitation flow (live)

| Step | Result | Screenshot |
| --- | --- | --- |
| In Claude, as the admin of Owais Ahmed's company: invite the ChatGPT user's email as a member | Invitation created, valid for 7 days, with an `/accept-invitation?id=...` link to share by hand (no email is sent) | `invitation.png` |
| The invitee opens the link in a private window, signs in and accepts **before** their email is verified | Refused: "Email verification required before accepting or rejecting invitation" | `invitation-2.png` |
| The operator verifies the email by hand in D1 (`UPDATE user SET emailVerified = 1 ...`), and the invitee accepts again | "You've joined the company": the user is now admin of their own company and a member of Owais Ahmed's company | `invitation-3.png` |

Emails are hidden in the screenshots. I stopped here to save time for the next steps: the company picker, a member being refused the admin tools, and a removed member losing access are covered by the automated tests in `test/tenancy/` (89 passing).

## Reflection

- **What I learned:** Is step mein maine multi-tenancy seekhi. Har request par server sirf ek dafa tay karta hai ke user kaun hai, kis company ka hai, us ka role (admin ya member) kya hai aur company ka tier kya hai. Agar kisi ko company se nikal diya jaye ya admin se member bana diya jaye, to agli hi call par us ki access ruk jati hai. Zyada tar companies shared database mein row-level security ke saath rehti hain, aur "enterprise" company ka apna alag database (`stockroom_enterprise`) hai. TENANCY.md mein maine teeno isolation models ka muqabla aur apna faisla likha. Paanch naye tools bane: `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member` aur `remove_member`. Company settings KV mein cache hoti hain. Testing mein Owais ne Tahir Dev ko apni company mein member ke taur par invite kiya. Is tarah Tahir Dev do companies ka hissa ban gaya: apni company ka admin aur Owais ki company ka member. Owais ki company mein wo settings nahi badal saka. Teen bugs jaan boojh kar daale gaye (company ko ghalat database bhejna, admin check hatana, membership check hatana) aur har ek par tests fail hue. Is se sabit hua ke 88 tests waqai bug pakadte hain.
- **What was hard and how I got past it:** Step 6 tak ka kaam ghar ke PC par hua tha aur Step 7 maine office ke PC par kiya. Pehle "The system cannot find the path specified" aaya, aur GitHub Desktop mein Pull ka button bhi nazar nahi aaya. Wajah yeh thi ke maine is PC par repo GitHub se nayi download ki thi, jis mein Step 7 pehle se maujood tha, aur folder ka raasta bhi alag tha (`C:\Users\Latif\Documents\GitHub\learn-mcp`). Mujhe samajh aaya ke code to GitHub se aa jata hai, lekin `.dev.vars` (secrets), `node_modules` aur Cloudflare login har PC par alag hote hain. Is liye maine `npm install` chalaya, `.dev.vars` naye siray se banayi, connector ka naya password sirf step-07 branch par set kiya (Step 6 par koi asar nahi pada), aur `npx cf auth login` se dobara login kiya. Phir 88 ke 88 tests Neon par pass hue aur deploy kamyab raha.
- **What I will learn next on my own:** Kisi company ko shared database se dedicated database mein kaise muntaqil karte hain, yani jab koi company enterprise tier par upgrade ho to us ka data mehfooz tareeqe se kaise move hota hai.
