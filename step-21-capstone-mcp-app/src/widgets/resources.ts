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
import dashboard from "../../widgets/dist/dashboard.html?raw";
import poCard from "../../widgets/dist/po-card.html?raw";
import reorderForm from "../../widgets/dist/reorder-form.html?raw";
import stockTable from "../../widgets/dist/stock-table.html?raw";

/**
 * Hosts cache a widget page by its URI, so a fixed widget can keep showing the
 * old page .
 * Bump this version whenever a widget changes, so hosts fetch the new page.
 */
const WIDGET_VERSION = "v1";

export const WIDGETS = {
  stockTable: `ui://stockroom-inventory/${WIDGET_VERSION}/stock-table.html`,
  reorderForm: `ui://stockroom-inventory/${WIDGET_VERSION}/reorder-form.html`,
  poCard: `ui://stockroom-inventory/${WIDGET_VERSION}/po-card.html`,
  dashboard: `ui://stockroom-inventory/${WIDGET_VERSION}/dashboard.html`,
} as const;

const PAGES: { uri: string; title: string; description: string; html: string }[] = [
  { uri: WIDGETS.stockTable, title: "Stock table", description: "The company's products with stock on hand and status, with Load more and a low-stock filter.", html: stockTable },
  { uri: WIDGETS.reorderForm, title: "Reorder form", description: "Products to reorder, grouped by supplier, with quantities to adjust before creating purchase orders.", html: reorderForm },
  { uri: WIDGETS.poCard, title: "Purchase-order card", description: "One purchase order: supplier, status, lines, total and the next action.", html: poCard },
  { uri: WIDGETS.dashboard, title: "Inventory dashboard", description: "Headline numbers, stock value by category and what to reorder first.", html: dashboard },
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
