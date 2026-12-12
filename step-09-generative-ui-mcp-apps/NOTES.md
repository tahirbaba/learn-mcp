# Step 09 notes: generative UI with MCP Apps widgets

**Live MCP URL:** TODO (https://learn-mcp-step-09.tahirbaba.workers.dev/mcp once deployed)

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

## Reflection

TODO (three lines in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own)
