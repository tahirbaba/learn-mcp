/**
 * The MCP Apps widgets (step 9). Each widget is a self-contained HTML file built from
 * widgets/ by `npm run build:widgets`, served here as a ui:// resource with the MCP Apps
 * mime type. A tool says which widget shows its result with _meta.ui.resourceUri
 * (uiFor below); the host fetches the resource and renders it in a sandboxed iframe.
 *
 * Only standard @modelcontextprotocol/ext-apps APIs, so the same widgets work in Claude
 * and ChatGPT. The HTML holds no data: every number comes from a tool result for the
 * signed-in company, and any call the widget makes goes back to /mcp with the user's
 * token, where the tenant is resolved and checked again.
 */
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import orderForm from "../../widgets/dist/order-form.html?raw";
import ordersTable from "../../widgets/dist/orders-table.html?raw";
import reportStatus from "../../widgets/dist/report-status.html?raw";
import salesChart from "../../widgets/dist/sales-chart.html?raw";
import dashboard from "../../widgets/dist/dashboard.html?raw";
import plan from "../../widgets/dist/plan.html?raw";

/**
 * Hosts cache a widget page by its URI, so a fixed widget can keep showing the
 * old page (Claude kept the Rs 0 customer chart after the fix was deployed).
 * Bump this version whenever a widget changes, so hosts fetch the new page.
 */
const WIDGET_VERSION = "v3";

export const WIDGETS = {
  ordersTable: `ui://stockroom/${WIDGET_VERSION}/orders-table.html`,
  salesChart: `ui://stockroom/${WIDGET_VERSION}/sales-chart.html`,
  orderForm: `ui://stockroom/${WIDGET_VERSION}/order-form.html`,
  // Step 14: a report job's progress, then the report (TaskStatus).
  reportStatus: `ui://stockroom/${WIDGET_VERSION}/report-status.html`,
  // Step 19: the intent-driven dashboard (KPI cards, a chart and tables from the library).
  dashboard: `ui://stockroom/${WIDGET_VERSION}/dashboard.html`,
  // Step 20: the company's plan and usage (no checkout inside it).
  plan: `ui://stockroom/${WIDGET_VERSION}/plan.html`,
} as const;

const PAGES: { uri: string; title: string; description: string; html: string }[] = [
  { uri: WIDGETS.ordersTable, title: "Orders table", description: "A table of the company's orders, with Load more.", html: ordersTable },
  { uri: WIDGETS.salesChart, title: "Sales chart", description: "A bar chart of sales by month, product or customer.", html: salesChart },
  { uri: WIDGETS.orderForm, title: "Order form", description: "A form to create an order from the company's customers and products.", html: orderForm },
  { uri: WIDGETS.reportStatus, title: "Report status", description: "A sales report job's progress, then the finished report.", html: reportStatus },
  { uri: WIDGETS.dashboard, title: "Sales dashboard", description: "Headline numbers, a chart and tables for one focus: overview, products, customers, regions or what needs attention.", html: dashboard },
  { uri: WIDGETS.plan, title: "Plan and usage", description: "The company's plan, this month's usage and what each plan includes.", html: plan },
];

/**
 * The _meta a tool adds to show a widget. ui.resourceUri is the standard key; the older
 * flat "ui/resourceUri" key is set too, for hosts that still read it.
 */
export const uiFor = (uri: string) => ({ ui: { resourceUri: uri }, [RESOURCE_URI_META_KEY]: uri });

export function registerWidgets(server: McpServer): void {
  for (const page of PAGES) {
    registerAppResource(server, page.title, page.uri, { description: page.description }, async () => ({
      contents: [{ uri: page.uri, mimeType: RESOURCE_MIME_TYPE, text: page.html }],
    }));
  }
}
