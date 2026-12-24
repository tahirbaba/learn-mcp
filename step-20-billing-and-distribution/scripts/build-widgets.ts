/**
 * npm run build:widgets
 * Builds each widget in widgets/ into ONE self-contained HTML file (React, the ext-apps
 * App and the CSS all inlined) in widgets/dist/. The host renders it in a sandboxed iframe
 * whose CSP blocks scripts from other origins, so nothing may be loaded from a CDN.
 * The Worker imports these files as text and serves them as ui:// resources.
 * One build per widget, because a single-file bundle can't share chunks between pages.
 */
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export const WIDGET_NAMES = ["orders-table", "sales-chart", "order-form", "report-status", "dashboard", "plan"] as const;
const root = fileURLToPath(new URL("../widgets", import.meta.url).href);

for (const [i, name] of WIDGET_NAMES.entries()) {
  await build({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir: "dist",
      emptyOutDir: i === 0, // clear old output once, then add each widget
      rollupOptions: { input: `${root}/${name}.html` },
    },
  });
  console.log(`built widgets/dist/${name}.html`);
}
