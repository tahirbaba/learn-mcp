/**
 * The small widget library (from step 19). Every Stockroom Inventory screen is built from these pieces,
 * each with the same kind of props (a title, then plain data), so the model only has to
 * pick WHICH screen fits the user's intent; the server fills the data.
 *
 *   KpiRow     a row of headline numbers (label, value, optional hint)
 *   BarList    a horizontal bar chart (label, an amount in the company's currency)
 *   DataTable  a table (columns, rows; numeric columns right-aligned)
 *
 * They read only the host's theme variables (styles.css), so they match Claude's and
 * ChatGPT's light or dark theme. No data is fetched here.
 */
import { money } from "./shared";

export type Kpi = { label: string; value: string; hint?: string };
export type Bar = { label: string; value: number };
export type Column = { key: string; label: string; numeric?: boolean; money?: boolean };

export function KpiRow({ kpis }: { kpis: Kpi[] }) {
  if (kpis.length === 0) return null;
  return (
    <div className="kpis">
      {kpis.map((k) => (
        <div className="kpi" key={k.label}>
          <div className="kpi-label">{k.label}</div>
          <div className="kpi-value">{k.value}</div>
          {k.hint ? <div className="kpi-hint">{k.hint}</div> : null}
        </div>
      ))}
    </div>
  );
}

export function BarList({ title, bars, currency }: { title?: string; bars: Bar[]; currency?: string }) {
  if (bars.length === 0) return title ? <p className="muted">{title}: nothing to show.</p> : null;
  const max = Math.max(1, ...bars.map((b) => b.value));
  const rowHeight = 26;
  const labelWidth = 150;
  const width = 560;
  const barArea = width - labelWidth - 110;
  const height = bars.length * rowHeight + 4;
  return (
    <section>
      {title ? <h3>{title}</h3> : null}
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={title ?? "Bar chart"}>
        {bars.map((b, i) => {
          const y = i * rowHeight + 2;
          const w = Math.max(2, (b.value / max) * barArea);
          return (
            <g key={`${b.label}-${i}`}>
              <text x={labelWidth - 8} y={y + 16} textAnchor="end" fontSize="12" fill="var(--fg)">
                {b.label.length > 22 ? `${b.label.slice(0, 21)}…` : b.label}
              </text>
              <rect x={labelWidth} y={y + 3} width={w} height={rowHeight - 8} rx="3" fill="var(--accent)" />
              <text x={labelWidth + w + 6} y={y + 16} fontSize="12" fill="var(--muted)">
                {money(b.value, currency)}
              </text>
            </g>
          );
        })}
      </svg>
    </section>
  );
}

export function DataTable({ title, columns, rows, currency }: { title?: string; columns: Column[]; rows: Record<string, unknown>[]; currency?: string }) {
  if (rows.length === 0) return title ? <p className="muted">{title}: nothing to show.</p> : null;
  const cell = (c: Column, v: unknown) => (v === null || v === undefined ? "–" : c.money ? money(String(v), currency) : String(v));
  return (
    <section>
      {title ? <h3>{title}</h3> : null}
      <div className="scroll">
        <table>
          <thead>
            <tr>{columns.map((c) => <th key={c.key} className={c.numeric || c.money ? "num" : undefined}>{c.label}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>{columns.map((c) => <td key={c.key} className={c.numeric || c.money ? "num" : undefined}>{cell(c, r[c.key])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
