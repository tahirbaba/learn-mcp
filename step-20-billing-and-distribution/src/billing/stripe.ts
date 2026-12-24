import { env } from "cloudflare:workers";

/**
 * Step 20: the two things this server needs from Stripe, without the Stripe SDK (one fetch
 * and one HMAC keep the Worker small and every line readable).
 *
 *   createCheckoutSession  POST /v1/checkout/sessions (subscription mode, test mode keys)
 *   verifyStripeSignature  checks the Stripe-Signature header of a webhook:
 *                          t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>,
 *                          within 5 minutes, compared in constant time.
 *
 * Keys: STRIPE_SECRET_KEY (sk_test_...) and STRIPE_WEBHOOK_SECRET (whsec_...), Worker
 * secrets set by you with cf workers secrets update; never in code or chat.
 */

export const STRIPE_API = "https://api.stripe.com/v1";
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export type CheckoutSession = { id: string; url: string };

/** Refuses a live key: this bootcamp runs Stripe in test mode only. */
function secretKey(): string {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeError("STRIPE_SECRET_KEY is not set.");
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) throw new StripeError("Only a Stripe TEST key (sk_test_...) is allowed.");
  return key;
}

export class StripeError extends Error {
  override name = "StripeError";
}

export async function createCheckoutSession(input: { priceId: string; orgId: string; successUrl: string; cancelUrl: string }): Promise<CheckoutSession> {
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": input.priceId,
    "line_items[0][quantity]": "1",
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    // For people reading the Stripe dashboard only. The webhook NEVER trusts it: it finds
    // the company from our own record of this session.
    client_reference_id: input.orgId,
  });
  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${secretKey()}`, "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!response.ok) throw new StripeError(`Stripe refused the Checkout session (HTTP ${response.status}).`);
  const body = (await response.json()) as { id?: unknown; url?: unknown };
  if (typeof body.id !== "string" || !body.id.startsWith("cs_") || typeof body.url !== "string") throw new StripeError("Stripe returned no Checkout session.");
  return { id: body.id, url: body.url };
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

/** Constant-time comparison of two hex strings. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** True only for a body Stripe signed with this secret in the last 5 minutes. */
export async function verifyStripeSignature(rawBody: string, header: string | null, secret: string, now = Date.now()): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=", 2) as [string, string]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!Number.isFinite(t) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  return signatures.some((s) => sameHex(s, expected));
}

/** Builds a Stripe-Signature header, for the tests and for replaying an event by hand. */
export async function signStripePayload(rawBody: string, secret: string, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${await hmacHex(secret, `${t}.${rawBody}`)}`;
}
