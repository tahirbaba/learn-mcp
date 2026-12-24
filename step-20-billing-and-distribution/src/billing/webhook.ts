import { env } from "cloudflare:workers";
import { findBillingCompany, forBilling } from "../tenant/db";
import { companyUsage } from "../state/limits";
import { type PlanId, readPlan } from "./plans";
import { BILLING_SQL } from "./queries";
import { verifyStripeSignature } from "./stripe";

/**
 * Step 20: POST /stripe/webhook. The ONLY way a company's plan changes.
 *
 *   1. Verify Stripe's signature over the raw body (else 400, nothing read).
 *   2. Find the company from OUR record: the Checkout session (or its subscription) we
 *      created for a signed-in admin. Never from metadata, client_reference_id or anything
 *      else in the event: those are only what a client asked Stripe to carry.
 *   3. In that company's transaction (the tenant set by the step 6 helper):
 *        - claim the event ID; a redelivered event finds it taken and changes nothing;
 *        - apply the plan only if this event is not older than the one that set the
 *          current plan (Stripe does not promise order).
 *   4. Tell the company's CompanyUsage object the new limit at once.
 *
 * Handled: checkout.session.completed (to the plan WE recorded for that session),
 * customer.subscription.deleted (back to free, canceled), customer.subscription.updated
 * (unpaid or canceled: back to free). Anything else is acknowledged and ignored.
 */

type StripeEvent = {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
};

const reply = (status: number, message: string) => new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const str = (v: unknown) => (typeof v === "string" ? v : null);

function isEvent(e: unknown): e is StripeEvent {
  const x = e as StripeEvent;
  return !!x && typeof x.id === "string" && x.id.startsWith("evt_") && typeof x.type === "string" && typeof x.created === "number" && typeof x.data?.object === "object";
}

export type WebhookOutcome = "applied" | "duplicate" | "stale" | "ignored" | "unknown_session";

/** What the event asks for, before we know the company. */
function intentOf(event: StripeEvent): { by: { sessionId: string } | { subscriptionId: string }; change: "checkout" | "cancel" } | null {
  const o = event.data.object;
  if (event.type === "checkout.session.completed") {
    const id = str(o.id);
    return id?.startsWith("cs_") ? { by: { sessionId: id }, change: "checkout" } : null;
  }
  const subscription = str(o.id);
  if (!subscription?.startsWith("sub_")) return null;
  if (event.type === "customer.subscription.deleted") return { by: { subscriptionId: subscription }, change: "cancel" };
  if (event.type === "customer.subscription.updated" && ["canceled", "unpaid", "incomplete_expired"].includes(String(o.status))) {
    return { by: { subscriptionId: subscription }, change: "cancel" };
  }
  return null;
}

/** Steps 2 to 4, for an event whose signature has been checked. Exported for the tests. */
export async function processStripeEvent(event: StripeEvent): Promise<WebhookOutcome> {
  const intent = intentOf(event);
  if (!intent) return "ignored";
  const orgId = await findBillingCompany(intent.by);
  if (!orgId) return "unknown_session";

  const result = await forBilling(orgId, `stripe:${event.id}`, async (db) => {
    const claimed = (await db.query(BILLING_SQL.CLAIM_EVENT, [orgId, event.id, event.type])).rows[0];
    if (!claimed) return { outcome: "duplicate" as const };
    const o = event.data.object;
    let planId: PlanId = "free";
    let status: "active" | "canceled" = "canceled";
    let subscription = "subscriptionId" in intent.by ? intent.by.subscriptionId : str(o.subscription);
    if (intent.change === "checkout" && "sessionId" in intent.by) {
      // The plan comes from the session WE recorded, not from the event.
      const session = (await db.query(BILLING_SQL.SESSION, [orgId, intent.by.sessionId])).rows[0] as { plan_id: PlanId } | undefined;
      if (!session) return { outcome: "unknown_session" as const };
      planId = session.plan_id;
      status = "active";
      await db.query(BILLING_SQL.COMPLETE_SESSION, [orgId, intent.by.sessionId, subscription]);
    }
    const applied = (await db.query(BILLING_SQL.APPLY_PLAN, [orgId, planId, status, str(o.customer), subscription, event.created])).rows[0];
    if (!applied) return { outcome: "stale" as const };
    return { outcome: "applied" as const, plan: await readPlan(db, orgId) };
  });

  if (result.outcome === "applied") {
    await companyUsage({ orgId }).setPlan(result.plan);
    console.log(JSON.stringify({ event: "plan_changed", org: `org:${orgId}`, plan: result.plan.plan_id, stripe_event: event.id }));
  } else {
    console.log(JSON.stringify({ event: "stripe_event_skipped", org: `org:${orgId}`, outcome: result.outcome, stripe_event: event.id }));
  }
  return result.outcome;
}

export async function handleStripeWebhook(request: Request): Promise<Response> {
  if (request.method !== "POST") return reply(405, "POST only.");
  const raw = await request.text();
  if (raw.length > 256 * 1024) return reply(413, "Too large.");
  const ok = await verifyStripeSignature(raw, request.headers.get("stripe-signature"), env.STRIPE_WEBHOOK_SECRET ?? "");
  if (!ok) return reply(400, "Invalid signature.");
  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return reply(400, "Not JSON.");
  }
  if (!isEvent(event)) return reply(400, "Not a Stripe event.");
  if (event.data.object.livemode === true) return reply(400, "Live-mode events are refused: this server runs Stripe in test mode only.");
  try {
    const outcome = await processStripeEvent(event);
    // 200 for everything we handled or chose to ignore, so Stripe stops retrying.
    return reply(200, outcome);
  } catch {
    // 500: Stripe retries later. Nothing is half-applied: the change is one transaction.
    console.error(JSON.stringify({ event: "stripe_webhook_failed", stripe_event: event.id }));
    return reply(500, "Try again.");
  }
}
