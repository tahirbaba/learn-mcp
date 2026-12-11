# Step 05 notes: relational databases and normal forms with Neon

**Live MCP URL:** https://learn-mcp-step-05.tahirbaba.workers.dev/mcp

## What changed from step 4

- **Two databases, two jobs.** Sign-in stays in D1 (`AUTH_DB`, a new `learn-mcp-step-05-auth`). Business data (sales) moves to **Neon Postgres**, on its own branch `step-05`. The KV notes and the `NOTES` binding are gone.
- **Driver:** `pg` (node-postgres), the driver Neon recommends with Hyperdrive, which step 6 adds. `src/db/client.ts` opens one connection per tool call and always closes it, with an `error` listener so a dropped connection is logged instead of crashing the request.
- **Migrations:** numbered SQL files in `db/migrations/`, applied once each and in order by `npm run db:migrate` (`scripts/migrate-lib.ts`), which records them in `schema_migrations`. Each file runs in a transaction, so a failing file changes nothing.
- **Three read-only tools** (`src/sales/`): `describe_schema`, `answer_business_question` and `compare_designs`. Every query is fixed and parameterized, and `$1` is always the company from the verified token. No tool takes SQL, a table name or a company ID.
- `list_company_members` from step 4 stays, and the OAuth scope `notes` became `sales`.

## Tables, rows and keys

A **table** holds one kind of thing (customers), a **row** is one of them (Ali Traders), and a **column** is one fact about it (city). A **primary key** names one row: `orders` is keyed by `(org_id, order_id)`. A **foreign key** points at a row in another table: `orders (org_id, customer_id)` must match a row in `customers`. The company (`org_id`) is part of every key, so a row can never point at another company's row; a test tries exactly that and Postgres refuses it.

## The flat spreadsheet and its anomalies

`0001_flat_sales.sql` loads `staging.flat_sales` as the customer sent it: 353 rows for 180 orders in 2025, one row per order line, repeating the customer's name, email and city and the product's name, category and price on every row. Five rows (every 25th order) hold several products in one cell.

| Anomaly | What happens in the flat table | Query |
| --- | --- | --- |
| **Update** | Ali Traders moved to Islamabad in September. Only the newer rows say so: 20 rows still say Rawalpindi, 9 say Islamabad. Which is right? | `SELECT customer_city, count(*) FROM staging.flat_sales WHERE customer_name = 'Ali Traders' GROUP BY 1;` |
| **Insert** | Stockroom adds "Floor Cleaner 1L" to the catalog. There is no row to put it in until someone buys it. | (no query can do it: every row needs an order) |
| **Delete** | Sukkur Distributors ordered once (SO-2025-0097). Delete that order and the customer, their email and city are gone too. | `SELECT * FROM staging.flat_sales WHERE customer_name = 'Sukkur Distributors';` |

The price rise on 1 July also leaves two prices per product (Sugar 1kg: 160 and 176), and the sheet can't say which one is current.

## 1NF, 2NF and 3NF, one form at a time

**1NF (`0002_first_normal_form.sql`).** *Rule:* each cell holds one value, with no repeating groups. *Broken by:* `product_name`, `category`, `unit_price` and `quantity` on the five rows like `"Black Tea 1kg, Sugar 1kg, Desi Ghee 1kg"`. *Fix:* `staging.sales_1nf` splits those cells into one row per product (`unnest(...) WITH ORDINALITY`), numbers each line inside its order, and stores price and quantity as numbers. Key: `(org_id, order_ref, line_no)`. 360 lines.

**2NF (`0003_second_normal_form.sql`).** *Rule:* with a composite key, every other column depends on the whole key. *Broken by:* in `sales_1nf`, `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `(org_id, order_ref)`, not on `line_no`, so they repeat on every line. *Fix:* `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf` (only line facts).

**3NF (`0004_third_normal_form.sql`).** *Rule:* no non-key column depends on another non-key column. *Broken by:* in `orders_2nf`, name and city depend on `customer_email`; in `order_lines_2nf`, `category` depends on `product_name`. *Fix:* `customers`, `categories` and `products` get their own tables, and `orders` and `order_items` point at them. Each customer keeps the city of their latest order (Islamabad for Ali Traders), and each product's `list_price` is the price of its latest sale. "Floor Cleaner 1L" goes straight into `products` with no sale: the insert anomaly is solved.

**The copy we keep on purpose.** `order_items.unit_price` repeats the product's price, which breaks 3NF deliberately. A sale must keep the price it was sold at: when the catalog price changes, last January's invoices must not change with it. `products.list_price` is today's price; `order_items.unit_price` is what the customer paid.

**Constraints:** `NOT NULL` on every column, `CHECK` (quantity > 0, prices ≥ 0, name lengths, an email shape), `UNIQUE (org_id, email)`, `UNIQUE (org_id, name)` and `UNIQUE (org_id, order_ref)`, plus indexes on the foreign keys the questions join on.

**Proof nothing was lost:** a test checks that the revenue in `order_items` equals the revenue in the 1NF rows (Rs 2,283,636.00 for the demo company).

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        bigint category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK, FK
        bigint product_id PK
        text name "UNIQUE per company"
        bigint category_id FK
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        bigint customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    orders {
        text org_id PK, FK
        bigint order_id PK
        text order_ref "UNIQUE per company"
        bigint customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        bigint order_id PK, FK
        int line_no PK
        bigint product_id FK
        int quantity "CHECK > 0"
        numeric unit_price "copy on purpose"
    }
```

## The tools

| Tool | What it does | Why it is safe |
| --- | --- | --- |
| `describe_schema` | Tables, columns, keys and constraints, read live from Postgres's catalog | Structure only, no data |
| `answer_business_question` | One of ten named questions: `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `orders_per_month`, `inactive_customers`, `unsold_products`, `sold_below_list_price`; optional `year` and `limit` (1 to 50) | An enum picks a fixed, reviewed query; the company is `$1` from the token |
| `compare_designs` | `customer_cities`, `product_prices` or `total_revenue`, asked of the flat sheet and the 3NF tables, with the anomalies | Same: fixed queries, filtered by company |

## Your own company's data

Sign-up gives every user a personal company with no sales. `copy_demo_company(org_id)` (migration 0005) copies the demo data into a company, and `npm run db:seed -- <company id>` calls it. Running it twice does nothing.

## Tests

`npm test` runs in the Workers runtime against a **real Postgres** that the test run owns (`TEST_DATABASE_URL`, rebuilt from the migrations by `test/global-setup.ts`), not a mock, because a mock can't catch a wrong SQL statement. It refuses to run if `TEST_DATABASE_URL` equals `DATABASE_URL`. Without it, the database tests are skipped and the auth tests still run.

- 37 tests: the migrations ran in order; no revenue was lost; a foreign key refuses another company's customer; CHECK constraints hold; all ten questions answer; Ali Traders' two cities; the revenue a naive sum misses; tenant isolation between companies and between one user's two companies; no tool takes a company, user or SQL as input.

## Deploying

- **Neon:** project `stockroom` (AWS Singapore), branch `step-05` for this step and `step-05-test` for the tests. New branches made in the console got an expiry date, so I set both to **Never expires**; otherwise the data would vanish before grading. (`step-05` couldn't have a child branch while it had an expiry, so `step-05-test` was made from `production`; the tests rebuild it from the migrations anyway.)
- **Connection strings** go only in `.dev.vars` (git-ignored), with `&channel_binding=require` removed. Never in the chat or the repo.
- **Migrations:** `npm run db:migrate` applied 0001 to 0005 to `step-05`; a second run says the database is up to date.
- **D1:** `learn-mcp-step-05-auth` created with `cf d1 create --name`, auth migrations applied with `--local` and then remotely.
- **Deploy:** `cf deploy --secrets-file <file outside the repo>` with `BETTER_AUTH_SECRET` and `DATABASE_URL`, written from `.dev.vars` by a one-line Node command, then the file was deleted.
- **Seed:** after signing up, `cf d1 query <id> --sql "SELECT id, name FROM organization"` gave my company ID, and `npm run db:seed -- <company id>` copied the 180 demo orders into it.
- **Windows gotcha:** `npm test` failed with "Module not found: ./client" from `pg` because my project folder was under `C:\Users\FARAZ TRADERS\`. Cloudflare's Vitest plugin can't load `pg`'s CommonJS files from a path with a space on Windows. Cloning the repo into `C:\code\learn-mcp` fixed it. The test timeout was also raised to 30 seconds, because every test talks to Neon in Singapore.

## Testing in Claude

Connected `https://learn-mcp-step-05.tahirbaba.workers.dev/mcp` in claude.ai and created a new account (step 5 has its own D1, so the step 4 account doesn't exist here).

- **Explain the schema** (`claude.png`, `claude-2.png`): Claude called `describe_schema` and explained the five tables, the composite keys with `org_id`, the ON DELETE CASCADE, and why `order_items.unit_price` is kept separately from `products.list_price`.
- **Best customers in 2025** (`claude-3.png`): Gujranwala Bazaar first (Rs 254,152, 17 orders). Ali Traders shows **Islamabad**, its one city in the 3NF table.
- **Monthly revenue for 2025** (`claude-4.png`, `claude-5.png`): a chart and a table; the total, Rs 2,283,636, is exactly the figure the test checks against the 1NF rows, so nothing was lost in normalizing.
- **Why two cities for Ali Traders** (`claude-6.png`): Claude called `compare_designs` and explained the update anomaly: 29 rows, some Rawalpindi, some Islamabad; the normalized design stores the city once.

## Testing in ChatGPT

Connected the same URL in ChatGPT with OAuth and signed in with the same account.

- **Explain my database** (`chatgpt.png`, `chatgpt-2.png`): ChatGPT called `describe_schema` and explained the tables, keys and the price kept on purpose. Its example rows (laptops, mice) were made up for illustration, not from my data, a reminder to check a model's examples against the tool's output.
- **Top products in 2025** (`chatgpt-3.png`): Sunflower Oil 5L first (Rs 403,000), then Desi Ghee 1kg and Basmati Rice 5kg, the same data Claude reads.

## Reflection

- **What I learned:** I moved my sales data from one flat spreadsheet-style table into a proper Postgres database on Neon, normalizing it step by step through 1NF, 2NF and 3NF in five migrations. Each table's key includes `org_id`, so one company's data can't link to another's. The design keeps two prices on purpose: `list_price` (today's price) on products and `unit_price` (the price actually sold at) on each order line, so old sales stay correct when prices change. I saw why normalization matters when the old design gave Ali Traders two different cities, an "update anomaly". A test confirmed that 2025 revenue stayed exactly Rs 2,283,636 after normalizing, so no sale was lost.
- **What was hard and how I got past it:** My Windows folder path had a space in it (`FARAZ TRADERS`), and the Cloudflare test plugin couldn't load the Postgres driver from that path. Moving the folder failed with "Access is denied", so I cloned a fresh copy into `C:\code\learn-mcp` and copied only my `.dev.vars` file. One test then failed only on timeout, because every call went from Pakistan to Neon in Singapore. Raising the timeout from 5 to 30 seconds got all 37 tests passing. I also learned not to trust a model's examples blindly: ChatGPT explained my schema with made-up products (Laptop, Mouse) that aren't in my data, so I have to check answers against the tool's real output.
- **What I will learn next on my own:** How to make the business queries faster with indexes, and how to read a query plan to see where the time goes.
