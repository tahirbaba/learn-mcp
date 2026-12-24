import { afterEach, describe, expect, it, vi } from "vitest";
import { errorType, span } from "../../src/observability/span";

// Step 17: the span helper logs one structured line per call, and never the error message.
describe("span", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs name, kind, outcome, org and request ID, and returns the result", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await span("tenant_transaction", "db", { org: "org:a", requestId: "r1" }, async () => 42);
    expect(result).toBe(42);
    const line = JSON.parse(String(log.mock.calls[0][0]));
    expect(line).toMatchObject({ event: "span", span: "tenant_transaction", kind: "db", outcome: "ok", org: "org:a", requestId: "r1" });
    expect(typeof line.ms).toBe("number");
  });

  it("logs the error class but not its message, and rethrows", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(span("imports.send_batches", "queue", {}, async () => { throw new TypeError("customer Ali, 03001234567"); })).rejects.toThrow(TypeError);
    const text = String(log.mock.calls[0][0]);
    expect(JSON.parse(text)).toMatchObject({ outcome: "error", error_type: "TypeError" });
    expect(text).not.toContain("Ali");
    expect(text).not.toContain("0300");
  });

  it("errorType falls back to unknown for things that are not errors", () => {
    expect(errorType("boom")).toBe("unknown");
  });
});
