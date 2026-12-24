import { uiFor, WIDGETS } from "../widgets/resources";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { databaseError, type Db, forTenant, toolError } from "../tenant/db";
import { ORDERS_SQL } from "./queries";
import { checkWriteLimit } from "../state/limits";
import { recordOrderEvents } from "../events/record";
import { requestPublish } from "../events/publish";

/**
 * list_orders (read, paged) and create_order (write, one transaction).
 * The company is the verified token's orgId, passed in by buildServer. No input names a
 * company, a user, a table or SQL.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isoDate = z
  .string()
  .regex(DATE, "Use the format YYYY-MM-DD.")
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), "Not a real calendar date.");

const OrderRow = z.object({
  order_ref: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.number().int(),
  total: z.string(),
});

const text = (t: string) => [{ type: "text" as const, text: t }];

/** The cursor is opaque to the model: base64url of the last row's sort key. */
type Cursor = { d: string; id: string };
const encodeCursor = (c: Cursor) => btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function decodeCursor(raw: string): Cursor | null {
  try {
    const c = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Cursor>;
    if (typeof c.d === "string" && DATE.test(c.d) && typeof c.id === "string" && /^\d{1,18}$/.test(c.id)) {
      return { d: c.d, id: c.id };
    }
  } catch {
    // fall through: a cursor we didn't make
  }
  return null;
}

/**
 * "Today" where Stockroom's customers are. Pakistan is UTC+5, so between midnight and
 * 5 a.m. the UTC date is still yesterday; an order placed then must get today's date.
 * (A per-company time zone setting comes with per-company config in a later step.)
 */
const BUSINESS_TIME_ZONE = "Asia/Karachi";
export const todayLocal = () => new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIME_ZONE }).format(new Date());

/** WEB-20261212-7KQ2XM: readable, sorts by day, and unique enough (the database checks). */
function newOrderRef(date: string): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `WEB-${date.replace(/-/g, "")}-${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

export function registerOrderTools(server: McpServer, ctx: TenantContext): void {
  // Queries still say org_id = $1 (the second guard); forTenant(ctx) picks the database.
  const orgId = ctx.orgId;
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Shows the signed-in user's company orders as a TABLE (use it when the user wants to see, browse or check individual orders), newest first, one page at a time, with a summary of ALL matching orders (count, revenue, date range). Filter by date range (from/to, YYYY-MM-DD, inclusive), by customer (part of the name, e.g. \"Ali\") and by product (part of the name, e.g. \"tea\"). If next_cursor is not null, there are more orders: call again with the same filters and cursor set to next_cursor to get the next page. Prefer the summary and narrower filters over paging through everything. Amounts are in Pakistani rupees.",
      inputSchema: z.object({
        from: isoDate.optional().describe("Earliest order date to include, YYYY-MM-DD."),
        to: isoDate.optional().describe("Latest order date to include, YYYY-MM-DD."),
        customer: z.string().trim().min(1).max(120).optional().describe("Part of the customer's name, any case."),
        product: z.string().trim().min(1).max(120).optional().describe("Part of a product name the order contains, any case."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page (1 to 50)."),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      // Step 9: the result is shown as the OrdersTable widget (a table with Load more).
      _meta: uiFor(WIDGETS.ordersTable),
      outputSchema: z.object({
        orders: z.array(OrderRow),
        next_cursor: z.string().nullable(),
        summary: z.object({
          matching_orders: z.number().int(),
          matching_revenue: z.string(),
          first_order_date: z.string().nullable(),
          last_order_date: z.string().nullable(),
        }),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      if (from && to && from > to) return toolError("'from' is after 'to'. Swap them, or leave one out.");
      const after = cursor ? decodeCursor(cursor) : null;
      if (cursor && !after) {
        return toolError("That cursor isn't valid. Use next_cursor exactly as the previous list_orders call returned it, or leave cursor out to start again.");
      }
      try {
        const filters = [orgId, from ?? null, to ?? null, customer ?? null, product ?? null];
        const { page, summary } = await forTenant(ctx, async (db) => {
          const page = await db.query(ORDERS_SQL.LIST_PAGE, [...filters, after?.d ?? null, after?.id ?? null, limit + 1]);
          const summary = await db.query(ORDERS_SQL.LIST_SUMMARY, filters);
          return { page: page.rows, summary: summary.rows[0] };
        });
        const hasMore = page.length > limit;
        const rows = page.slice(0, limit);
        const last = rows.at(-1);
        const next_cursor = hasMore && last ? encodeCursor({ d: last.order_date, id: last.order_id }) : null;
        const orders = rows.map(({ order_id: _id, ...row }) => row as z.infer<typeof OrderRow>);
        const head = `${summary.matching_orders} matching orders, Rs ${summary.matching_revenue} in total` +
          (summary.first_order_date ? ` (${summary.first_order_date} to ${summary.last_order_date})` : "") +
          `. Showing ${orders.length}:`;
        const lines = orders.map((o) => `- ${o.order_date} ${o.order_ref}: ${o.customer} (${o.city}), ${o.lines} lines, Rs ${o.total}`);
        // Some clients show the model only the text, not structuredContent, so the cursor
        // must be in the text too, or the model can't ask for the next page.
        const more = next_cursor
          ? `More orders match. For the next page, call list_orders again with the same filters and cursor: "${next_cursor}"`
          : "This is the last page.";
        return {
          content: text([head, ...lines, more].join("\n")),
          structuredContent: { orders, next_cursor, summary },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Opens an interactive ORDER FORM in the chat, filled with the company's customers and products, so the user can pick a customer, add product lines and quantities, and create the order themselves. Use it when the user wants to create, enter or place an order but hasn't given every detail (customer email, exact products and quantities). If they have given all of them, call create_order directly instead. The form itself saves the order by calling create_order.",
      inputSchema: z.object({}),
      _meta: uiFor(WIDGETS.orderForm),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
        products: z.array(z.object({ name: z.string(), list_price: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { customers, products } = await forTenant(ctx, async (db) => ({
          customers: (await db.query(ORDERS_SQL.FORM_CUSTOMERS, [orgId])).rows as { name: string; email: string; city: string }[],
          products: (await db.query(ORDERS_SQL.FORM_PRODUCTS, [orgId])).rows as { name: string; list_price: string }[],
        }));
        return {
          content: text(
            `Opened the order form with ${customers.length} customers and ${products.length} products. The user fills it in and creates the order in the form; wait for them.`,
          ),
          structuredContent: { customers, products },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new sales order for one of the company's existing customers (found by email) with one or more lines of existing catalog products (found by exact name, any case). Each line is charged at the product's current list price. Everything is saved in one transaction: either the whole order is saved or nothing is. Confirm the customer, products and quantities with the user before calling. Returns the new order reference and total in Pakistani rupees.",
      inputSchema: z.object({
        customer_email: z.email().max(120).describe("The customer's email address, as stored for the company."),
        order_date: isoDate.optional().describe("The order date, YYYY-MM-DD. Leave out for today (Pakistan time). Can't be in the future."),
        items: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(120).describe("The product's exact catalog name, e.g. \"Green Tea 500g\"."),
              quantity: z.number().int().min(1).max(10000).describe("How many units (1 to 10,000)."),
            }),
          )
          .min(1)
          .max(20)
          .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
            message: "Each product may appear only once; add up the quantities instead.",
          })
          .describe("The order lines, 1 to 20, each product once."),
      }),
      outputSchema: z.object({
        order_ref: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(
          z.object({ line_no: z.number().int(), product: z.string(), quantity: z.number().int(), unit_price: z.string(), line_total: z.string() }),
        ),
        total: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      // Step 11: every write tool checks the caller's rate limit first.
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      return saveOrder(ctx, args);
    },
  );
}

/** What create_order and submit_draft (step 11) both save. */
export type OrderInput = { customer_email: string; order_date?: string; items: { product: string; quantity: number }[] };

/**
 * Saves one order in one transaction: the customer by email, each product by exact name at
 * today's list price. Returns the tool result (isError on a recoverable problem). Shared by
 * create_order and submit_draft, so a draft is checked exactly like a direct order.
 */
export async function saveOrder(ctx: TenantContext, { customer_email, order_date, items }: OrderInput) {
  const orgId = ctx.orgId;
  const date = order_date ?? todayLocal();
  if (date > todayLocal()) return toolError(`The order date ${date} is in the future. Use today or an earlier date.`);
  if (date < "2000-01-01") return toolError("The order date must be in the year 2000 or later.");

  // Lookups and inserts share one transaction: a failure anywhere saves nothing.
  // A "not found" thrown inside it rolls back and becomes a recoverable error below.
  try {
    const saved = await forTenant(ctx, (db) => writeOrder(db, orgId, { customer_email, date, items, createdBy: ctx.userId }));
    // Step 15: the order's events are already in the outbox (same transaction). Publishing is
    // queued AFTER the commit, so a slow subscriber never delays this tool.
    await requestPublish(ctx);

    const lines = saved.lines.map((l) => {
      const unit = saved.prices.get(l.line_no) ?? String(l.product.list_price);
      return {
        line_no: l.line_no,
        product: String(l.product.name),
        quantity: l.item.quantity,
        unit_price: unit,
        line_total: (Number(unit) * l.item.quantity).toFixed(2),
      };
    });
    const total = lines.reduce((sum, l) => sum + Number(l.line_total), 0).toFixed(2);
    const result = { order_ref: saved.orderRef, order_date: date, customer: String(saved.customer.name), city: String(saved.customer.city), lines, total };
    return {
      content: text(
        `Order ${result.order_ref} saved for ${result.customer} (${result.city}) on ${date}, total Rs ${total}:\n` +
          lines.map((l) => `- ${l.quantity} × ${l.product} at Rs ${l.unit_price} = Rs ${l.line_total}`).join("\n"),
      ),
      structuredContent: result,
    };
  } catch (error) {
    if (error instanceof NotFound) return toolError(error.message);
    return databaseError(error);
  }
}

/** A customer or product that isn't in the company's data: the caller's to fix, never retried. */
export class NotFound extends Error {}

/**
 * The order's lookups and inserts, run inside the caller's transaction (db). Throws
 * NotFound before writing anything if the customer or a product doesn't exist. Used by
 * saveOrder and, from step 12, by the queue consumer, which writes the import row in the
 * same transaction so a retried message can't save the order twice.
 */
export async function writeOrder(
  db: Db,
  orgId: string,
  { customer_email, date, items, createdBy }: { customer_email: string; date: string; items: OrderInput["items"]; createdBy: string },
) {
  const customer = (await db.query(ORDERS_SQL.FIND_CUSTOMER, [orgId, customer_email])).rows[0];
  // The same words whether the email doesn't exist or belongs to another company,
  // so the answer reveals nothing about other companies (book lesson 19.10).
  if (!customer) throw new NotFound("No customer with that email address was found. Check the address with the user.");

  const wanted = items.map((i) => i.product.toLowerCase());
  const products = (await db.query(ORDERS_SQL.FIND_PRODUCTS, [orgId, wanted])).rows;
  const byName = new Map(products.map((p) => [String(p.name).toLowerCase(), p]));
  const missing = items.filter((i) => !byName.has(i.product.toLowerCase())).map((i) => i.product);
  if (missing.length > 0) {
    throw new NotFound(`No product named ${missing.map((m) => `"${m}"`).join(", ")} was found in the catalog. Use the exact product name.`);
  }

  const orderRef = newOrderRef(date);
  const order = (await db.query(ORDERS_SQL.INSERT_ORDER, [orgId, orderRef, customer.customer_id, date])).rows[0];
  const lines = items.map((item, index) => ({ line_no: index + 1, item, product: byName.get(item.product.toLowerCase())! }));
  const inserted = await db.query(ORDERS_SQL.INSERT_ITEMS, [
    orgId,
    order.order_id,
    lines.map((l) => l.line_no),
    lines.map((l) => l.product.product_id),
    lines.map((l) => l.item.quantity),
  ]);
  if (inserted.rowCount !== lines.length) throw new Error("not every order line was saved");
  // Step 15: the transactional outbox. The events go in with the order, or not at all.
  const total = inserted.rows.reduce((sum, r) => sum + Number(r.unit_price) * lines[(r.line_no as number) - 1]!.item.quantity, 0).toFixed(2);
  await recordOrderEvents(db, orgId, { orderRef, date, customerName: String(customer.name), total, createdBy });
  return { orderRef, customer, lines, prices: new Map(inserted.rows.map((r) => [r.line_no as number, String(r.unit_price)])) };
}
