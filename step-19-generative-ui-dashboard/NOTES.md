# Step 19 Notes: Generative UI Dashboard

**Live `/mcp` URL:** https://learn-mcp-step-19.muhammadtahirhasnidev.workers.dev/mcp (after deploy)

## Design: ten intents

The user says what they want in plain words; the model picks the tool (and for the dashboard, the focus); the server fills the panels with the company's live Neon data; the widget lays them out.

| # | Intent (what the user says) | Tool and arguments | Skill | Widget |
| --- | --- | --- | --- | --- |
| 1 | "How are we doing this year?" | `show_sales_dashboard` focus `overview` | | Dashboard: 4 KPIs, revenue by month, top 5 products |
| 2 | "What sells best?" | `show_sales_dashboard` focus `products` | | Dashboard: top product KPI, product bars, category table |
| 3 | "Who should my team call?" | `show_sales_dashboard` focus `customers` | | Dashboard: best customers bars, quiet customers table |
| 4 | "Which cities buy most?" | `show_sales_dashboard` focus `regions` | | Dashboard: top city KPI, city bars |
| 5 | "What needs my attention?" | `show_sales_dashboard` focus `attention` | | Dashboard: three counts, three tables |
| 6 | "Do our monthly sales review" | `show_sales_dashboard` overview, then `get_sales_summary` | `monthly-sales-review` (v1.1.0 starts with the dashboard) | Dashboard, then sales chart |
| 7 | "Chart revenue by month" | `get_sales_summary` group_by `month` | | Sales chart |
| 8 | "Show me Ali Traders' December orders" | `list_orders` customer, from, to | | Orders table |
| 9 | "I want to enter an order" | `open_order_form` | | Order form |
| 10 | "Generate the 2025 report" | `generate_sales_report` | | Report status |

## What changed from step 18

- **Widget library** (`widgets/lib.tsx`): `KpiRow`, `BarList` and `DataTable`, each a title plus plain data, styled only with the host's theme variables. The sales chart now draws with `BarList`; the orders table, order form and report status keep their own layouts (form and report).
- **`show_sales_dashboard`** (`src/sales/dashboard.ts`): one read-only tool, input `focus` (overview, products, customers, regions, attention) and an optional `year`. Its description lists example phrases for each focus and says when to use the narrower tools instead. It runs the same reviewed queries as `answer_business_question`, in one `forTenant` transaction, and returns panels plus a text version for clients that show the model only text.
- **SalesDashboard widget** (`widgets/dashboard.tsx`, `ui://stockroom/v3/dashboard.html`): lays out whatever panels the tool returns. Widget URIs moved to `v3` so hosts fetch the new pages.
- **Skill** `monthly-sales-review` 1.1.0 starts with the dashboard.
- **Evals:** `evals/dashboard-intents.json`, 20 prompts with the expected tool and widget (11 should open the dashboard, 9 should not). `EVAL_SET=dashboard-intents npm run evals -- choice` runs it; `evals/dashboard-manual-pass.md` is the table for the run in Claude and ChatGPT.
- **Tests:** `test/sales/dashboard.test.ts` (each focus's panels, a year with no sales, the overview matching `get_sales_summary`, and a shared and a dedicated company seeing different numbers). 182 tests pass.

## Tenant isolation

Every panel comes from queries with `org_id = $1` inside `forTenant`, so row-level security also applies; the tool takes no company or user. The test gives company B (dedicated database) one huge order and checks that only B's dashboard shows it.

## Eval results

TODO: the manual pass in Claude and ChatGPT (`evals/dashboard-manual-pass.md`).

## Where generative UI worked well, and where a fixed UI would be better

TODO: in my own words, after testing.

## Screenshots

TODO: `claude.png` and `chatgpt.png`, two different intents giving two different dashboards.

## Reflection
