# Distribution: listing Stockroom Sales in the Claude and ChatGPT directories

This is the preparation for listing the server. Nothing has been submitted (the step doesn't require it). Before a real submission, check each item against the current pages, because they change:

- Claude: [Directory vs custom connectors](https://claude.com/docs/connectors/building/directory-vs-custom), [Submission](https://claude.com/docs/connectors/building/submission) and [Review criteria](https://claude.com/docs/connectors/building/review-criteria)
- The `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`)
- OpenAI: [Plugin submission](https://developers.openai.com/plugins/deploy/submission) and [Plugin guidelines, commerce and monetization](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization)

## 1. Checklist

| Area | Requirement | Status in this server |
| --- | --- | --- |
| Transport | Remote MCP over Streamable HTTP at a public HTTPS URL | ✅ `https://learn-mcp-step-20.muhammadtahirhasnidev.workers.dev/mcp` |
| Auth | OAuth (no static bearer tokens) | ✅ Better Auth OAuth with Client ID Metadata Documents (step 4), one company chosen per connection |
| Tool names | Snake case, 64 characters or fewer | ✅ e.g. `list_orders`, `show_sales_dashboard`, `get_my_plan` |
| Tool titles and hints | Every tool has a title, `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` set correctly | ✅ Checked by `test/sales.test.ts` (read-only vs write, destructive set). `upgrade_plan` is the only open-world tool (it calls Stripe) |
| Descriptions | Say what the tool does and when to use it; no instructions to the model about other tools or servers | ✅ Reviewed in step 2 and step 19; evals in `evals/` |
| Destructive actions | Confirmed by the user | ✅ Form elicitation with a typed word, plus the two-call fallback (step 16) |
| Payments | Never collect card details in the chat | ✅ Stripe Checkout in the browser (URL-mode elicitation or a plain link); the plan changes only on Stripe's signed webhook |
| Widgets | Self-contained (no remote scripts), host theme, transparent background, light and dark | ✅ `test/widgets/widgets.test.ts` checks no `<script src>` or stylesheet links |
| Widget layout | Inline height ≤ 500px, no nested scroll, 44pt touch targets, WCAG-AA contrast | ⚠️ Not measured yet: check each widget in both themes in Claude and ChatGPT before submitting |
| Data handling | Least data: no tool takes a company or user ID; nothing personal in logs | ✅ Step 7 and step 16; audit lines hold no arguments or results |
| Tenant isolation | One company can never read another's data | ✅ Cross-tenant suite, tenant matrix and query check in CI |
| Privacy policy | Public URL | ⚠️ Draft below, not published yet |
| Terms of service | Public URL | ⚠️ Draft below, not published yet |
| Support contact | A monitored address | ❌ Missing: needs a support email for the product (not a personal one) |
| Test account | Reviewer credentials with sample data | ⚠️ Plan below; account not created yet |
| Screenshots | 3 to 5 PNGs, 1000px wide or more, only the app's response (no prompt text) | ⚠️ List below; to capture |
| Custom domain | Strongly preferred for a listing | ❌ Missing: the server is on `workers.dev`; a domain goes in `environments.ts` (`domains`) |
| ChatGPT commerce rule | A listed ChatGPT plugin may not show plans, promote upgrades or link to checkout (guidelines, section 5.1) | ✅ Planned: a listing deploy with `SHOW_UPGRADE_LINKS = "false"` (section 4) |

## 2. Privacy policy (draft)

> **Stockroom Sales: privacy policy (draft)**
>
> Stockroom Sales is an MCP server that lets a company's staff ask about their own sales data in Claude or ChatGPT.
>
> **What we store.** The company's business records (customers, products, orders, imports, reports and policy documents), account data for sign-in (name, email, company membership and role), and billing records (plan, Stripe customer and subscription IDs, the Checkout sessions you started). We do not store card details: payment happens on Stripe's page, and Stripe holds them.
>
> **What we log.** For each tool call: the company, the user, the tool name, the time, the outcome and how long it took. Never the arguments, the results, tokens or passwords.
>
> **Who can see it.** Only signed-in members of your company, through the tools, with the role checks each tool applies. Each company's data is kept apart by row-level security, or in its own database on the enterprise tier.
>
> **Where it is processed.** Cloudflare (Workers, D1, KV, Durable Objects, Queues, Workflows, Workers AI for search embeddings), Neon (Postgres) and Stripe (payments). The AI assistant you connect (Claude or ChatGPT) receives the tool results you ask for, under its own privacy policy.
>
> **Retention and deletion.** Business records stay until your company deletes them or closes its account; on closing, we delete the company's records within 30 days. Logs are kept as long as Cloudflare Workers Logs keeps them.
>
> **Contact.** [support email, to be added]

## 3. Terms of service (draft)

> **Stockroom Sales: terms (draft)**
>
> 1. The service answers questions about your company's own data. Check important numbers before acting on them.
> 2. Plans and limits are on the pricing page (`/pricing`). Usage resets monthly. At the limit, tools stop until the reset or an upgrade.
> 3. Paid plans renew monthly through Stripe until cancelled. Cancelling moves the company to Free at the end of the paid period; work queued on a paid feature stops.
> 4. Don't use the service to store data you are not allowed to process, or to attack the service or other companies.
> 5. The service is provided as is. During this bootcamp, Stripe runs in test mode and no real money is charged.

## 4. The ChatGPT listing setting

OpenAI's guidelines (section 5.1) don't allow a listed plugin to show plans, promote upgrades or link to checkout. The same code handles this with one Worker variable:

| `SHOW_UPGRADE_LINKS` | Effect |
| --- | --- |
| `"true"` (default, Claude and a custom ChatGPT connection) | `upgrade_plan` is offered; limit messages and `get_my_plan` mention upgrading and link `/pricing` |
| `"false"` (a ChatGPT directory listing) | No `upgrade_plan` tool; `get_my_plan` shows the plan and usage but no plan list or upgrade hint; limit messages say only when usage resets. **The limits still apply.** |

For a listing, deploy a separate Worker with that variable set to `"false"` (for example a `listing` mode in `environments.ts`), so the Claude listing keeps upgrades.

## 5. Test account for reviewers

- A company **"Stockroom Review Co"** on the shared tier, seeded with the demo sales data (`npm run db:seed -- prod <orgId>`).
- One **admin** reviewer user and one **member** reviewer user, each with its own email and a strong password, given to the reviewers only in the submission form (never in this repo).
- The company on **Pro** (set by a test-mode Stripe checkout), so reviewers can try imports and multi-year reports, with plenty of units left.
- Policy documents loaded (`npm run embed -- prod <orgId> company-a`) so `search_sales_policy` cites real rules.
- Reset before each review: clear drafts, delete test imports, top the usage back up (new month or a fresh company).

## 6. Screenshots to capture

At 1000px wide or more, cropped to the app's response only:

1. The sales dashboard (`show_sales_dashboard`, overview)
2. The orders table with Load more (`list_orders`)
3. The sales chart (`get_sales_summary` by month)
4. The order form (`open_order_form`)
5. Plan and usage (`get_my_plan`), for the Claude listing only

## 7. What is still missing before a real submission

1. A support email for the product.
2. The privacy policy and terms published at public URLs (a page on the Worker, or the company site), reviewed by someone qualified.
3. A custom domain instead of `workers.dev`.
4. The reviewer test account (section 5).
5. The screenshots (section 6).
6. The widget layout check (height, scroll, touch targets, contrast) in both themes in both clients.
7. For ChatGPT: the listing deploy with `SHOW_UPGRADE_LINKS = "false"`, and OpenAI's own organization verification.
8. Stripe in live mode, which this bootcamp does not do: a live account, live keys and prices, and a second look at the webhook and the Stripe tax and invoicing settings.
