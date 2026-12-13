/**
 * The bulk import's CSV, read by bulk_import_orders before anything is queued. Only the
 * header and the sizes are checked here; each row is validated by the queue consumer,
 * which records a reason for every row it can't save.
 *
 * Format: one order (with one product line) per row.
 *   customer_email,product,quantity,order_date
 *   orders@karachifoods.example,Green Tea 500g,3,2026-12-01
 * order_date is optional (an empty cell means today, Pakistan time).
 */

export const MAX_CSV_BYTES = 64 * 1024;
export const MAX_ROWS = 500;
export const BATCH_SIZE = 50;

export const REQUIRED_COLUMNS = ["customer_email", "product", "quantity"] as const;
export const OPTIONAL_COLUMNS = ["order_date"] as const;

export type CsvRow = { row_no: number; customer_email: string; product: string; quantity: string; order_date: string };

export type ParseResult = { ok: true; rows: CsvRow[] } | { ok: false; error: string };

/** Splits one CSV line into cells, honouring "quoted, cells" and "" escapes. */
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") {
      out.push(cell);
      cell = "";
    } else cell += ch;
  }
  out.push(cell);
  return out.map((c) => c.trim());
}

export function parseCsv(text: string): ParseResult {
  if (new TextEncoder().encode(text).length > MAX_CSV_BYTES) {
    return { ok: false, error: `The CSV is larger than ${MAX_CSV_BYTES / 1024} KB. Split it into smaller imports.` };
  }
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = cells(lines[0] ?? "").map((h) => h.toLowerCase());
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  const unknown = header.filter((h) => !(REQUIRED_COLUMNS as readonly string[]).includes(h) && !(OPTIONAL_COLUMNS as readonly string[]).includes(h));
  if (missing.length > 0 || unknown.length > 0 || new Set(header).size !== header.length) {
    return {
      ok: false,
      error: `The first line must be the header: customer_email,product,quantity (and optionally order_date), each once.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}${unknown.length ? ` Unknown: ${unknown.join(", ")}.` : ""}`,
    };
  }
  const at = (name: string) => header.indexOf(name);
  const rows: CsvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "") continue; // blank lines, including a trailing newline
    const c = cells(lines[i]);
    rows.push({
      row_no: rows.length + 1,
      customer_email: c[at("customer_email")] ?? "",
      product: c[at("product")] ?? "",
      quantity: c[at("quantity")] ?? "",
      order_date: at("order_date") >= 0 ? (c[at("order_date")] ?? "") : "",
    });
    if (rows.length > MAX_ROWS) return { ok: false, error: `The CSV has more than ${MAX_ROWS} rows. Split it into smaller imports.` };
  }
  if (rows.length === 0) return { ok: false, error: "The CSV has a header but no rows to import." };
  return { ok: true, rows };
}

/** Splits rows into queue messages of at most BATCH_SIZE rows. */
export function batches<T>(rows: T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
