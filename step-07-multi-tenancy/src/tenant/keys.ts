import type { TenantContext } from "./context";

/**
 * Tenant-scoped names. Everything the server stores or sends outside the database
 * (KV keys, Durable Object names, cache entries, queue messages, Workflow runs, tasks,
 * events) starts with the company, built here from the verified context, never from
 * tool input. Two companies can then never share an entry (book lesson 18.12).
 */

/** A part of a name: letters, digits, "-", "_" and "." only, so no part can smuggle in a ":". */
const PART = /^[A-Za-z0-9._-]{1,128}$/;

function checkPart(part: string): string {
  if (!PART.test(part)) throw new Error(`Not a safe key part: ${JSON.stringify(part)}`);
  return part;
}

/** A KV key for this company: tenantKey(ctx, "settings") -> "org:<orgId>:settings". */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

/**
 * A Durable Object name for this user in this company ("org:<orgId>:user:<userId>"), or
 * for the whole company with { scope: "company" } ("org:<orgId>"). Used from step 11.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, options: { scope?: "user" | "company" } = {}): string {
  const company = `org:${checkPart(ctx.orgId)}`;
  return options.scope === "company" ? company : `${company}:user:${checkPart(ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to 15). The
 * handler re-checks the user's CURRENT membership and role from it before touching data,
 * because the work may run long after the request that started it.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return { orgId: checkPart(ctx.orgId), userId: checkPart(ctx.userId), requestId: ctx.requestId };
}
