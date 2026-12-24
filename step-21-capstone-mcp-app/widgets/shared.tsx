/**
 * What every Stockroom widget shares. Each widget runs in the host's sandboxed iframe and
 * talks to the host only through the standard MCP Apps `App` (from @modelcontextprotocol/ext-apps),
 * so the same bundle works in Claude and ChatGPT. Nothing here is client-specific.
 *
 * The widget never fetches data itself: the host hands it the tool's result
 * (ontoolresult), and any further call goes back through the host to /mcp with the same
 * signed-in user's token, so the server re-checks the company on every call.
 */
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import "./styles.css";

type ToolResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };

/** The text of a tool result, for showing an error the server returned. */
export function textOf(result: ToolResult): string {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n").trim() || "Something went wrong.";
}

/** Connects to the host and keeps the latest tool result this widget was opened with. */
export function useToolResult<T>(name: string): { app: App | null; data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Handlers are set before the App connects, so the first result is never missed.
    onAppCreated: (created) => {
      created.ontoolresult = (result: ToolResult) => {
        if (result.isError) {
          setError(textOf(result));
        } else {
          setError(null);
          setData((result.structuredContent ?? null) as T | null);
        }
      };
    },
  });
  // The host's colours, fonts and light or dark theme, as CSS variables (styles.css uses them).
  useHostStyles(app, app?.getHostContext());
  return { app, data, error: error ?? connectError?.message ?? null };
}

/** An amount in the company's currency (PKR shows as Rs). */
export const money = (value: string | number, currency = "PKR") =>
  `${currency === "PKR" ? "Rs" : currency} ${Number(value).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export function Status({ error, loading }: { error: string | null; loading: boolean }) {
  if (error) return <p className="error" role="alert">{error}</p>;
  if (loading) return <p className="muted">Loading…</p>;
  return null;
}
