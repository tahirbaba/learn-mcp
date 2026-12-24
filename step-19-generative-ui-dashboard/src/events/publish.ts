import { env } from "cloudflare:workers";
import { bookkeepingContext } from "../imports/consumer";
import { resolveTenant, type TenantContext } from "../tenant/context";
import { forTenant, safeError } from "../tenant/db";
import { envelopeFor, type TenantEnvelope } from "../tenant/keys";
import { type EventRow, occurrence } from "./catalog";
import { EVENTS_SQL } from "./queries";
import { checkCallbackUrl, signDelivery } from "./webhook";
import { span } from "../observability/span";

/**
 * Step 15: publishing events from the outbox, through the events queue.
 *
 *   order saved + event rows (one transaction)
 *     → requestPublish: a "publish" message (after the commit, so a slow subscriber never
 *       delays create_order)
 *     → publish: claims the company's unpublished events and queues one "deliver" message
 *       per (event, live webhook subscription in THE SAME company)
 *     → deliver: re-checks the subscriber is still a member, re-checks the URL, then POSTs
 *       the signed event. A non-2xx answer retries that one delivery.
 *
 * Poll delivery (events/poll) and list_recent_events read the outbox directly, so they
 * see an event as soon as its order commits, published or not.
 *
 * Delivery is at least once. Duplicates are harmless: a second "publish" message finds
 * nothing left to claim, and a retried delivery carries the same webhook-id and eventId,
 * which the receiver uses to ignore the copy.
 */

export const EVENTS_QUEUE = "learn-mcp-step-19-events";

/**
 * Step 18: staging's queues carry a "-staging" suffix (cloudflare.config.ts), so the
 * handler recognises each queue by how its name ends, not by one fixed name.
 */
export function isEventsQueue(name: string): boolean {
  return name.endsWith("-events");
}

export type PublishMessage = { kind: "publish"; envelope: TenantEnvelope };
export type DeliverMessage = { kind: "deliver"; envelope: TenantEnvelope; eventId: string; subscriptionId: string };
export type EventsMessage = PublishMessage | DeliverMessage;

/** Queues a publish for the caller's company. A failure here loses nothing: the next publish picks the events up. */
export async function requestPublish(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): Promise<void> {
  try {
    await span("events.send_publish", "queue", { org: `org:${ctx.orgId}`, requestId: ctx.requestId }, () =>
      env.EVENTS.send({ kind: "publish", envelope: envelopeFor(ctx) } satisfies PublishMessage),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: "events_publish_not_queued", org: `org:${ctx.orgId}`, error: safeError(error) }));
  }
}

/** Claims unpublished events and fans them out to this company's subscriptions. Returns how many events it claimed. */
export async function publish(envelope: TenantEnvelope): Promise<number> {
  const books = await bookkeepingContext(envelope);
  if (!books) return 0;
  // The claim and the queueing happen in one transaction: if queueing fails, the claim rolls
  // back and the message is retried, so an event is never marked published but not sent.
  return forTenant(books, async (db) => {
    const events = (await db.query<EventRow>(EVENTS_SQL.CLAIM_UNPUBLISHED, [books.orgId])).rows;
    const deliveries: DeliverMessage[] = [];
    for (const event of events) {
      // Only this company's subscriptions: the query says org_id = $1, and RLS agrees.
      const subs = (await db.query<{ id: string }>(EVENTS_SQL.WEBHOOKS_FOR, [books.orgId, event.name])).rows;
      for (const sub of subs) deliveries.push({ kind: "deliver", envelope, eventId: event.event_id, subscriptionId: sub.id });
    }
    for (let i = 0; i < deliveries.length; i += 100) {
      await span("events.send_deliveries", "queue", { org: `org:${books.orgId}`, requestId: envelope.requestId }, () =>
        env.EVENTS.sendBatch(deliveries.slice(i, i + 100).map((body) => ({ body }))),
      );
    }
    console.log(JSON.stringify({ event: "events_published", org: `org:${books.orgId}`, events: events.length, deliveries: deliveries.length, requestId: envelope.requestId }));
    return events.length;
  });
}

export type DeliveryOutcome = "sent" | "dropped" | "retry";

/** One signed POST to one subscriber. */
export async function deliver(message: DeliverMessage, fetcher: typeof fetch = fetch): Promise<DeliveryOutcome> {
  const books = await bookkeepingContext(message.envelope);
  if (!books) return "dropped";
  const found = await forTenant(books, async (db) => {
    const sub = (await db.query(EVENTS_SQL.WEBHOOK, [books.orgId, message.subscriptionId])).rows[0];
    const event = (await db.query<EventRow>(EVENTS_SQL.ONE, [books.orgId, message.eventId])).rows[0];
    return sub && event ? { sub, event } : null;
  });
  if (!found || new Date(found.sub.refresh_before) <= new Date()) return "dropped";
  const { sub, event } = found;

  // Authority at delivery time: the subscriber may have left the company since subscribing.
  const member = await resolveTenant({ sub: String(sub.user_id), org_id: books.orgId, azp: "events" });
  if (!member) {
    await forTenant(books, (db) => db.query(EVENTS_SQL.DROP_WEBHOOK, [books.orgId, sub.id]));
    console.log(JSON.stringify({ event: "webhook_dropped", reason: "subscriber no longer a member", org: `org:${books.orgId}`, subscription: sub.id }));
    return "dropped";
  }
  const checked = checkCallbackUrl(String(sub.url));
  if (!checked.ok) {
    await forTenant(books, (db) => db.query(EVENTS_SQL.WEBHOOK_ERROR, [books.orgId, sub.id, checked.reason]));
    return "dropped";
  }

  const body = JSON.stringify({ ...occurrence(event), cursor: null });
  const headers = await signDelivery(String(sub.secret), `msg_${event.event_id}`, body);
  try {
    const response = await fetcher(checked.url, {
      method: "POST",
      redirect: "manual", // never follow a redirect to somewhere we didn't check
      headers: { ...headers, "content-type": "application/json", "X-MCP-Subscription-Id": String(sub.id) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status >= 200 && response.status < 300) return "sent";
    await forTenant(books, (db) => db.query(EVENTS_SQL.WEBHOOK_ERROR, [books.orgId, sub.id, `http_${response.status >= 500 ? "5xx" : "4xx"}`]));
  } catch (error) {
    await forTenant(books, (db) => db.query(EVENTS_SQL.WEBHOOK_ERROR, [books.orgId, sub.id, "connection_failed"]));
    console.warn(JSON.stringify({ event: "webhook_failed", org: `org:${books.orgId}`, subscription: sub.id, error: safeError(error) }));
  }
  return "retry";
}

function isEventsMessage(body: unknown): body is EventsMessage {
  const m = body as EventsMessage;
  if (!m || typeof m.envelope?.orgId !== "string" || typeof m.envelope?.userId !== "string") return false;
  if (m.kind === "publish") return true;
  return m.kind === "deliver" && typeof m.eventId === "string" && typeof m.subscriptionId === "string";
}

/** The events queue's consumer. */
export async function handleEventsBatch(batch: MessageBatch<unknown>): Promise<void> {
  for (const message of batch.messages) {
    try {
      const body = message.body;
      if (!isEventsMessage(body)) {
        console.error(JSON.stringify({ event: "events_message_dropped", reason: "malformed" }));
        message.ack();
        continue;
      }
      if (body.kind === "publish") {
        await publish(body.envelope);
        message.ack();
      } else if ((await deliver(body)) === "retry") {
        message.retry({ delaySeconds: Math.min(300, 10 * 2 ** message.attempts) });
      } else {
        message.ack();
      }
    } catch (error) {
      console.error(JSON.stringify({ event: "events_message_retry", attempts: message.attempts, error: safeError(error) }));
      message.retry();
    }
  }
}
