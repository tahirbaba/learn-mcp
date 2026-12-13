# Step 09 notes: generative UI with MCP Apps widgets

**Live MCP URL:** https://learn-mcp-step-09.tahirbaba.workers.dev/mcp

## What changed from step 8

| Area | Step 8 | Step 9 |
| --- | --- | --- |
| Widgets | none | Three React widgets in `widgets/`, each built by `npm run build:widgets` into ONE self-contained HTML file (`widgets/dist/`, not committed) |
| Resources | none | `ui://stockroom/orders-table.html`, `ui://stockroom/sales-chart.html`, `ui://stockroom/order-form.html`, served with the MCP Apps mime type `text/html;profile=mcp-app` (`src/widgets/resources.ts`) |
| Tool to widget links | none | `list_orders` → OrdersTable, `get_sales_summary` → SalesChart, new `open_order_form` → OrderForm, via `_meta.ui.resourceUri` (plus the older flat `ui/resourceUri` key) |
| Widget to server | none | OrdersTable's **Load more** calls `list_orders` and OrderForm's **Create order** calls `create_order`, both with `app.callServerTool` through the host |
| Scripts | `deploy`, `test` | `build:widgets`; `dev`, `test` and `deploy` build the widgets first |
| Tests | 100 | 107 (adds `test/widgets/widgets.test.ts`) |

## Design decisions

- **Standard APIs only.** The widgets use `App` from `@modelcontextprotocol/ext-apps` (through its React hooks `useApp` and `useHostStyles`); the server uses `registerAppResource` from `@modelcontextprotocol/ext-apps/server`. Nothing Claude-only or ChatGPT-only (no `window.openai`).
- **Fixed screens the model selects** (book lesson 20.10). The model picks the widget by picking the tool: the descriptions say TABLE for seeing orders, BAR CHART for trends and overviews, ORDER FORM for entering an order without every detail.
- **Everything inlined.** The host's sandbox blocks scripts from other origins, so React, the ext-apps runtime and the CSS are bundled into each HTML file (`vite-plugin-singlefile`). Each page is about 450 KB; it is fetched once per widget, and the tool results stay small (at most 50 orders, 200 customers and products).
- **Host theming.** `useHostStyles` applies the host's colours and fonts as CSS variables; `styles.css` falls back to `light-dark(...)` colours, so the widgets follow light and dark mode.
- **The widget saves through the same tool.** OrderForm doesn't write anything itself: it calls `create_order`, so the order goes through the same validation, tenant check and transaction as when the model calls it. After saving, it tells the model quietly with `updateModelContext`.

## Tenant isolation

- The widget HTML is static and holds no data: it is the same for every company. All data comes from tool results for the signed-in company.
- Every call a widget makes goes back to `/mcp` with the user's token, so `resolveTenant` re-checks the user's membership and company on each call. A test removes a member and shows the next `open_order_form` call is refused with 403.
- `open_order_form` lists only the caller's company's customers and products (tested with a customer only company B has, B on the dedicated tier); `create_order` from the form refuses another company's customer.
- `resources/list` now shows only the three `ui://stockroom/` pages; there is still no URI that reads a company's data (cross-tenant suite).

## Prompts that should each pick a different widget

- "Show me my latest orders." → OrdersTable
- "How did our sales go month by month this year?" → SalesChart
- "Which products sell the most? Show it as a chart." → SalesChart (by product)
- "I want to enter a new order." → OrderForm

## Checked before deploying

- `npm test`: 107 passed (container, Postgres 16 with pgvector).
- Each widget driven in Chromium through a test host built with the ext-apps `AppBridge`: the table rendered and **Load more** called `list_orders` with the cursor; the chart drew one bar per month; the form called `create_order` with the chosen customer and lines and showed the saved order. No errors in the console.

## Deploying (what I did, on the home PC)

1. Neon branch `step-09` from `step-08`; `.dev.vars` copied from step 8 with a new `BETTER_AUTH_SECRET` and `PROD_OWNER_DATABASE_URL` for `step-09` (the connector password came with the branch). `npm install`, `npm test`: **107 passed**.
2. Created D1 `learn-mcp-step-09-auth`, KV `learn-mcp-step-09-settings` and both Hyperdrive configs (caching off); IDs in `cloudflare.config.ts`.
3. D1 migrations (local, then remote). `npm run deploy -- --secrets-file <temporary file with only BETTER_AUTH_SECRET>` (it builds the widgets first), then deleted the file.
4. Signed up the two users in Claude and ChatGPT, made Muhammad Tahir Dev's company dedicated (D1 `tenant` row, looked up by name), checked both company IDs against D1 before seeding, then `npm run db:seed` (180 orders each) and `npm run embed` (company-a shared, company-b dedicated).

## Tested in Claude and ChatGPT

| Request | Claude (Owais Ahmed's company, shared) | ChatGPT (Muhammad Tahir Dev's company, dedicated) |
| --- | --- | --- |
| "show me my latest orders" | `list_orders` rendered the **OrdersTable** widget: 180 matching orders, 20 shown ([claude.png](claude.png)) | Same widget rendered in ChatGPT ([chatgpt.png](chatgpt.png)) |
| "how did sales go month by month?" | `get_sales_summary` rendered the **SalesChart** widget, one bar per month ([claude-2.png](claude-2.png)) | Same chart rendered in ChatGPT ([chatgpt-2.png](chatgpt-2.png)) |

The same widget bundle rendered in both clients with no client-specific code. Both companies were seeded from the same demo data, so their numbers match; the separation between them is proven by the tests above (`test/widgets/` and the cross-tenant suite), not by these screenshots.

Differences between clients: Claude shows the widget with the tool name and an "Unverified" badge; ChatGPT shows "Opened List orders" and then adds its own summary cards and a text table under the widget. The widgets themselves looked the same.

Not tested live yet: the OrderForm widget (`open_order_form`, saving through `create_order`). It was tested in the container's test host only.

## Reflection

- **What I learned:** Is step mein mere tools sirf text nahi, balki widgets bhi dikhane lage, jaise `open_order_form` se order form aur sales ke charts. Is tarah user chat ke andar hi form bhar sakta hai aur data chart ki shakal mein dekh sakta hai.
- **What was hard and how I got past it:** Step 9 mein bane "Sales by customer" chart mein ek chhupa hua bug tha, jo is step ke tests ne nahi pakda. Chart sirf `revenue` field dekhta tha, jabke customer ka data `spent` field mein aata hai, is liye har customer ke aage Rs 0 aata. Yeh bug Step 10 ki live testing mein samne aaya. Phir chart ko dono fields dekhne wala banaya gaya aur fix Step 9 ke code mein bhi lagaya gaya. Us ke baad Step 9 ke 107 tests pass hue. Is se seekha ke tests pass hona kaafi nahi, widget ko asal mein chala kar dekhna bhi zaroori hai.
- **What I will learn next on my own:** Widgets ke liye aise tests kaise likhte hain jo data ki field ke naam jaisi ghaltiyan khud pakad lein.
