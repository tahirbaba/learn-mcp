/**
 * Step 17: a custom span around a slow or failure-prone call (database, queue, workflow).
 *
 * Workers traces (observability.traces in cloudflare.config.ts) already record every
 * fetch, queue send, Durable Object and Workflow call automatically. This helper adds one
 * structured log line per span with OUR names and the request ID, so a slow tool call can
 * be split into "database 40 ms, queue 12 ms" in Workers Logs and joined to its
 * tool_call line by requestId.
 *
 * Logged: span name, kind, duration, outcome, error class, org and request ID.
 * Never: SQL, rows, message bodies, arguments or secrets.
 */
export type SpanKind = "db" | "queue" | "workflow";

export type SpanFields = { org?: string; requestId?: string };

export async function span<T>(name: string, kind: SpanKind, fields: SpanFields, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  try {
    const result = await work();
    log(name, kind, fields, started, "ok");
    return result;
  } catch (error) {
    log(name, kind, fields, started, "error", errorType(error));
    throw error;
  }
}

/** An error's class name only (TypeError, DatabaseError...), never its message. */
export function errorType(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string") {
    return (error as { name: string }).name;
  }
  return "unknown";
}

function log(name: string, kind: SpanKind, fields: SpanFields, started: number, outcome: string, error_type?: string): void {
  console.log(
    JSON.stringify({
      event: "span",
      span: name,
      kind,
      ms: Date.now() - started,
      outcome,
      ...(error_type ? { error_type } : {}),
      ...(fields.org ? { org: fields.org } : {}),
      ...(fields.requestId ? { requestId: fields.requestId } : {}),
    }),
  );
}
