import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { databaseError, withDb } from "../db/client";
import { COMPARE_TOPICS, compare } from "./compare";
import { QUESTION_NAMES, QUESTIONS } from "./questions";
import { describeSchema } from "./schema-info";

/**
 * The three read-only sales tools. Every query is fixed and parameterized, and every
 * query about sales is filtered by the caller's company (orgId from the verified
 * token). No tool accepts SQL, a table name or a company ID from the model.
 */

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const Row = z.record(z.string(), z.unknown());

const text = (t: string) => [{ type: "text" as const, text: t }];

/** Short, readable table for the text summary; the full rows go in structuredContent. */
function summarize(rows: Record<string, unknown>[], max = 12): string {
  if (rows.length === 0) return "(no rows)";
  const lines = rows.slice(0, max).map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`).join(", "));
  if (rows.length > max) lines.push(`… and ${rows.length - max} more (see structured content)`);
  return lines.join("\n");
}

export function registerSalesTools(server: McpServer, orgId: string): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Lists the sales database's tables (customers, categories, products, orders, order_items) with their columns, types, primary keys, foreign keys and other constraints, read live from Postgres. Use it when the user asks how the data is organized, what a table holds or how tables relate, or before explaining the design. It shows structure only, no sales data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            constraints: z.array(z.object({ name: z.string(), definition: z.string() })),
          }),
        ),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const tables = await withDb((db) => describeSchema(db));
        const summary = tables
          .map((t) => `${t.table}: ${t.columns.map((c) => c.name).join(", ")}\n  ${t.constraints.map((c) => c.definition).join("\n  ")}`)
          .join("\n");
        return { content: text(`The sales database has ${tables.length} tables:\n${summary}`), structuredContent: { tables } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company sales: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, orders_per_month, inactive_customers (no order in the last 90 days of the year), unsold_products and sold_below_list_price. Pick the question closest to what the user asked; if none fits, say so rather than guessing. Amounts are in Pakistani rupees. The year defaults to the latest year that has sales.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which named question to answer."),
        year: z.number().int().min(2000).max(2100).optional().describe("The calendar year, for example 2025. Leave it out for the latest year with sales."),
        limit: z.number().int().min(1).max(50).default(10).describe("How many rows to return at most (1 to 50)."),
      }),
      outputSchema: z.object({ question: z.string(), description: z.string(), year: z.number().int(), rows: z.array(Row) }),
      annotations: READ_ONLY,
    },
    async ({ question, year, limit }) => {
      try {
        const q = QUESTIONS[question];
        const result = await withDb(async (db) => {
          const chosenYear =
            year ??
            Number(
              (await db.query<{ y: number | null }>("SELECT max(extract(year FROM order_date))::int AS y FROM orders WHERE org_id = $1", [orgId])).rows[0]?.y ??
                new Date().getUTCFullYear(),
            );
          const { rows } = await db.query(q.sql, [orgId, chosenYear, limit]);
          return { chosenYear, rows };
        });
        return {
          content: text(`${q.describe} (${result.chosenYear}):\n${summarize(result.rows)}`),
          structuredContent: { question, description: q.describe, year: result.chosenYear, rows: result.rows },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Asks the same question of the original flat sales spreadsheet and of the normalized (3NF) tables, and reports the differences and the anomalies the flat design causes. Topics: customer_cities (why one customer has two cities in the spreadsheet), product_prices (several prices per product, and the price copied on purpose to order lines) and total_revenue (rows with several products in one cell). Use it when the user asks why the data was normalized or what was wrong with the spreadsheet.",
      inputSchema: z.object({ topic: z.enum(COMPARE_TOPICS).describe("Which comparison to run.") }),
      outputSchema: z.object({
        topic: z.string(),
        flat: z.array(Row),
        normalized: z.array(Row),
        anomalies: z.array(z.string()),
        explanation: z.string(),
      }),
      annotations: READ_ONLY,
    },
    async ({ topic }) => {
      try {
        const result = await withDb((db) => compare(db, orgId, topic));
        return {
          content: text(
            `Flat spreadsheet:\n${summarize(result.flat)}\n\nNormalized tables:\n${summarize(result.normalized)}\n\nAnomalies:\n${result.anomalies.map((a) => `- ${a}`).join("\n")}\n\n${result.explanation}`,
          ),
          structuredContent: result,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
