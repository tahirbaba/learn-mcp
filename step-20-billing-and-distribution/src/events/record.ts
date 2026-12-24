import type { Db } from "../tenant/db";
import { OrderCreated } from "./catalog";
import { EVENTS_SQL } from "./queries";

/**
 * Writes an order's events into the outbox, INSIDE the order's transaction (the caller's
 * db). If the order rolls back, so do its events; if it commits, they are safely stored
 * even if publishing fails later. Called from writeOrder, so create_order, submit_draft
 * and the import consumer all emit the same way.
 */
export async function recordOrderEvents(
  db: Db,
  orgId: string,
  order: { orderRef: string; date: string; customerName: string; total: string; createdBy: string },
): Promise<void> {
  const data = OrderCreated.parse({
    order_ref: order.orderRef,
    order_date: order.date,
    customer_name: order.customerName.slice(0, 120),
    total: order.total,
  });
  await db.query(EVENTS_SQL.ORDER_CREATED, [orgId, order.orderRef, JSON.stringify(data), order.createdBy]);
  // The month this order belongs to; the threshold event fires at most once for it.
  await db.query(EVENTS_SQL.THRESHOLD, [orgId, `${order.date.slice(0, 7)}-01`, order.createdBy]);
}
