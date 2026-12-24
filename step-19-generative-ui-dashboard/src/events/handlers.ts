import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { forTenant } from "../tenant/db";
import { EVENT_NAMES, EVENTS_EXTENSION, type EventRow, eventDescriptors, occurrence } from "./catalog";
import { EVENTS_SQL } from "./queries";
import { checkCallbackUrl, secretBytes, subscriptionId } from "./webhook";

/**
 * Step 15: the MCP Events extension's methods (io.modelcontextprotocol/events, beta).
 *
 *   events/list         the two event types, with poll and webhook delivery
 *   events/poll         poll delivery: events after the client's cursor (stateless: the
 *                       client holds the cursor, the server holds nothing per client)
 *   events/subscribe    webhook delivery: register (or refresh) a signed callback URL
 *   events/unsubscribe  remove one
 *
 * Push (events/stream) is not offered: it needs a long-lived stream per subscription, and
 * this server is a stateless Worker. events/list says so in each type's `delivery`.
 *
 * Tenancy: every method works on the caller's company only (from the verified token).
 * Events are read with org_id = $1 under row-level security, and subscriptions are keyed
 * by company and user, so no method can reach another company's events or subscriptions.
 */

/** Spec error codes (Events extension, Error Handling). */
const NOT_FOUND = -32023;
const UNSUPPORTED = -32026;

const POLL_MS = 30_000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

const EmptyArguments = z.object({}).strict().optional();
const Name = z.string().min(1).max(100);

const PollParams = z.object({
  name: Name,
  arguments: EmptyArguments,
  cursor: z.string().max(30).nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  maxEvents: z.number().int().min(1).max(100).optional(),
});

const Delivery = z.object({ mode: z.literal("webhook").optional(), url: z.string().max(500), secret: z.string().max(200).optional() });
const SubscribeParams = z.object({
  name: Name,
  arguments: EmptyArguments,
  delivery: Delivery,
  cursor: z.string().max(30).nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  ttlMs: z.number().int().positive().nullable().optional(),
});
const UnsubscribeParams = z.object({ name: Name, arguments: EmptyArguments, delivery: Delivery.pick({ url: true }) });

function knownName(name: string): (typeof EVENT_NAMES)[number] {
  if (!(EVENT_NAMES as readonly string[]).includes(name)) {
    throw new ProtocolError(NOT_FOUND, `Unknown event: ${name}`, { kind: "event" });
  }
  return name as (typeof EVENT_NAMES)[number];
}

/** A cursor is the last seq the client has seen: digits only. */
function parseCursor(cursor: string): string {
  if (!/^\d{1,18}$/.test(cursor)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor.");
  return cursor;
}

export function registerEventHandlers(server: McpServer, ctx: TenantContext): void {
  server.server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });

  server.server.setRequestHandler("events/list", { params: z.object({ cursor: z.string().optional() }).optional() }, async () => ({
    resultType: "complete",
    events: eventDescriptors(),
  }));

  server.server.setRequestHandler("events/poll", { params: PollParams }, async ({ name, cursor, maxAgeMs, maxEvents }) => {
    const event = knownName(name);
    const limit = maxEvents ?? 50;
    return forTenant(ctx, async (db) => {
      // null = "start from now": no events, and a cursor at the newest position.
      if (cursor == null) {
        const head = (await db.query<{ seq: string }>(EVENTS_SQL.HEAD, [ctx.orgId])).rows[0]?.seq ?? "0";
        return { resultType: "complete", events: [], cursor: head, truncated: false, hasMore: false, nextPollMs: POLL_MS };
      }
      const rows = (await db.query<EventRow>(EVENTS_SQL.AFTER, [ctx.orgId, parseCursor(cursor), event, limit + 1])).rows;
      const page = rows.slice(0, limit);
      const oldest = maxAgeMs ? Date.now() - maxAgeMs : 0;
      return {
        resultType: "complete",
        events: page.filter((r) => new Date(r.occurred_at).getTime() >= oldest).map(occurrence),
        cursor: page.at(-1)?.seq ?? cursor,
        truncated: false,
        hasMore: rows.length > limit,
        nextPollMs: POLL_MS,
      };
    });
  });

  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async ({ name, delivery, ttlMs }) => {
    const event = knownName(name);
    if (delivery.mode && delivery.mode !== "webhook") {
      throw new ProtocolError(UNSUPPORTED, "Only webhook delivery uses events/subscribe.", { feature: "deliveryMode", value: delivery.mode });
    }
    const checked = checkCallbackUrl(delivery.url);
    if (!checked.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, checked.reason);
    if (!delivery.secret || !secretBytes(delivery.secret)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "delivery.secret must be whsec_ followed by base64 of 24 to 64 random bytes.");
    }
    // The client suggests a lifetime; the server grants one between a minute and a day.
    // A request for no expiry (null) gets a day too: the spec lets a server refuse it.
    const granted = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs ?? DEFAULT_TTL_MS));
    const refreshBefore = new Date(Date.now() + granted).toISOString();
    const id = await subscriptionId(ctx.orgId, ctx.userId, checked.url.toString(), event);
    return forTenant(ctx, async (db) => {
      const row = (await db.query(EVENTS_SQL.SUBSCRIBE, [ctx.orgId, id, ctx.userId, event, checked.url.toString(), delivery.secret, refreshBefore])).rows[0];
      if (!row) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "That subscription could not be saved.");
      const head = (await db.query<{ seq: string }>(EVENTS_SQL.HEAD, [ctx.orgId])).rows[0]?.seq ?? "0";
      console.log(JSON.stringify({ event: "webhook_subscribed", org: `org:${ctx.orgId}`, subscription: id, name: event, requestId: ctx.requestId }));
      return { resultType: "complete", id, refreshBefore: new Date(row.refresh_before).toISOString(), cursor: head, truncated: false };
    });
  });

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async ({ name, delivery }) => {
    const event = knownName(name);
    const checked = checkCallbackUrl(delivery.url);
    if (!checked.ok) throw new ProtocolError(ProtocolErrorCode.InvalidParams, checked.reason);
    const id = await subscriptionId(ctx.orgId, ctx.userId, checked.url.toString(), event);
    const removed = await forTenant(ctx, async (db) => (await db.query(EVENTS_SQL.UNSUBSCRIBE, [ctx.orgId, id, ctx.userId])).rowCount ?? 0);
    if (removed === 0) throw new ProtocolError(NOT_FOUND, "No such subscription.", { kind: "subscription" });
    return { resultType: "complete" };
  });
}
