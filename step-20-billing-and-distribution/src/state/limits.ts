import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import { toolError } from "../tenant/db";
import { type UserState, WRITE_LIMIT } from "./user-state";
import type { CompanyUsage } from "../billing/usage";

/**
 * The caller's own UserState object. The name comes ONLY from the verified tenant context
 * (org:<orgId>:user:<userId>), so the same user ID in two companies gets two objects, and
 * no tool argument can point at someone else's.
 */
export function userState(ctx: Pick<TenantContext, "orgId" | "userId">) {
  // The binding is typed loosely by the generated types; the class gives the RPC methods.
  return (env.USER_STATE as DurableObjectNamespace<UserState>).getByName(tenantObjectName(ctx));
}

/**
 * Called at the start of every write tool. Returns null when the call may go ahead, or a
 * recoverable tool error that tells the model how long to wait.
 */
export async function checkWriteLimit(ctx: Pick<TenantContext, "orgId" | "userId">) {
  const rate = await userState(ctx).checkRate();
  if (rate.ok) return null;
  return toolError(
    `Rate limit reached: at most ${WRITE_LIMIT} changes per minute for each user. Nothing was changed. Wait ${rate.retry_after_seconds} seconds, then try again; tell the user if they asked for many changes at once.`,
  );
}

/**
 * Step 20: the company's own CompanyUsage object, named "org:<orgId>" from the verified
 * company only, so one company's usage never counts against another's.
 */
export function companyUsage(ctx: Pick<TenantContext, "orgId">) {
  return (env.COMPANY_USAGE as DurableObjectNamespace<CompanyUsage>).getByName(tenantObjectName({ orgId: ctx.orgId, userId: "" }, { scope: "company" }));
}
