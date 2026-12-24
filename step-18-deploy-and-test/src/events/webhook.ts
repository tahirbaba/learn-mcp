/**
 * Webhook helpers (Events extension, webhook delivery). Pure functions, so they are easy
 * to test without a network.
 *
 * - checkCallbackUrl: the server checks every callback URL ITSELF, on subscribe and again
 *   before each delivery, rather than trusting the platform to block internal addresses:
 *   https only, no user:password, the default port, and no host that is local, private
 *   or an IP literal. Deliveries also never follow redirects (redirect: "manual"), so an
 *   allowed host can't bounce a delivery somewhere internal.
 * - signDelivery: Standard Webhooks signatures (webhook-id, webhook-timestamp,
 *   webhook-signature = v1,base64(HMAC-SHA256(secret, id.timestamp.body))), with the
 *   secret the CLIENT supplied at subscribe time, so the receiver can verify every POST.
 */

const PRIVATE_SUFFIXES = [".local", ".localhost", ".internal", ".intranet", ".lan", ".home.arpa", ".corp"];

export function checkCallbackUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The callback URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The callback URL must not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, reason: "The callback URL must use the default https port." };
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || PRIVATE_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes(".")) {
    return { ok: false, reason: "The callback URL must be a public host name, not a local or internal one." };
  }
  // IP literals (IPv4 or [IPv6]) are refused outright: a public service has a host name,
  // and refusing them all avoids parsing every private, loopback and link-local range.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) {
    return { ok: false, reason: "The callback URL must use a host name, not an IP address." };
  }
  if (raw.length > 500) return { ok: false, reason: "The callback URL is longer than 500 characters." };
  return { ok: true, url };
}

/** A Standard Webhooks secret: whsec_ plus base64 of 24 to 64 random bytes. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

/** The three Standard Webhooks headers for one delivery. */
export async function signDelivery(secret: string, webhookId: string, body: string, now = new Date()): Promise<Record<string, string>> {
  const key = secretBytes(secret);
  if (!key) throw new Error("invalid webhook secret");
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const hmac = await crypto.subtle.importKey("raw", key.buffer as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return { "webhook-id": webhookId, "webhook-timestamp": timestamp, "webhook-signature": `v1,${toBase64(signature)}` };
}

/**
 * The subscription's ID, derived from its key (company, user, URL, event name and the
 * empty arguments), as the spec asks: stable across refreshes, and a routing handle only.
 * Knowing it authorizes nothing, because no method accepts it as input.
 */
export async function subscriptionId(orgId: string, userId: string, url: string, name: string): Promise<string> {
  const key = JSON.stringify([orgId, userId, url, name, {}]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return `sub_${[...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
