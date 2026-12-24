import { env } from "cloudflare:workers";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant/context";
import { companyUsage } from "../state/limits";
import { requireConfirmation } from "../security/confirm";
import { CONFIRM_SHARE, featureNeed, monthOf, nextReset, planFor, planRefusal, unitsFor } from "./plans";

/**
 * Step 20: the plan check on EVERY tool call.
 *
 * Wraps registerTool, like the audit log, so every tool (now and later) is metered before
 * it runs:
 *   1. Work out what the call costs (plans.ts: 1 unit, more for imports and reports).
 *   2. If it uses a large share of the month's limit (5% or more), confirm first: a form
 *      elicitation stating the share, or the two-call fallback (step 16's sealed helper).
 *   3. Take the units from the company's CompanyUsage object (one at a time, so
 *      concurrent calls can't pass the limit). At the limit: a clear, recoverable error
 *      with the reset date and, where allowed, how to upgrade. The tool does not run.
 * get_my_plan, upgrade_plan and list_my_companies cost nothing and always run.
 */

/** SHOW_UPGRADE_LINKS = "false" for a ChatGPT directory listing (DISTRIBUTION.md): limits stay, the upgrade link goes. */
export const showUpgradeLinks = () => (env.SHOW_UPGRADE_LINKS as string) !== "false";
export const pricingUrl = () => `${env.BETTER_AUTH_URL}/pricing`;

type Handler = (...a: unknown[]) => Promise<unknown>;

export function limitMessage(used: number, limit: number, planName: string): string {
  const resets = nextReset().slice(0, 10);
  const base = `Monthly limit reached: this company has used ${used} of the ${limit} units its ${planName} plan includes this month, so this call did not run. Usage resets on ${resets}.`;
  if (!showUpgradeLinks()) return `${base} Tell the user; nothing was changed.`;
  return `${base} A company admin can upgrade: ask "upgrade to Pro" here (payment opens on Stripe's page, outside the chat), or see the plans at ${pricingUrl()}. Nothing was changed.`;
}

export function meterTools(server: McpServer, ctx: TenantContext): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) => {
    const tool = String(name);
    const inner = handler as Handler;
    const hasInput = Boolean((config as { inputSchema?: unknown })?.inputSchema);
    const wrapped = async (...a: unknown[]) => {
      const args = (hasInput ? a[0] : {}) as Record<string, unknown>;
      const request = (hasInput ? a[1] : a[0]) as ServerContext;
      const units = unitsFor(tool, args);
      if (units === 0) return inner(...a);

      const usage = companyUsage(ctx);
      const month = monthOf();
      let verdict = await usage.consume(0, month);
      let plan: { name: string; monthly_units: number } | null = null;
      if (!verdict.ok && verdict.reason === "plan_unknown") {
        const p = await planFor(ctx);
        plan = p;
        verdict = await usage.consume(0, month, { plan_id: p.plan_id, monthly_units: p.monthly_units });
      }
      if (!verdict.ok && verdict.reason === "plan_unknown") throw new Error("The company's plan could not be read.");
      const limit = verdict.ok ? verdict.limit : verdict.limit;
      const planName = plan?.name ?? (verdict.ok || verdict.reason === "limit" ? cap(verdict.plan_id) : "current");

      // 2. A heavy call the plan doesn't include is refused by the tool itself (with the
      //    reason), so it is neither confirmed nor counted. A costly one asks first;
      //    nothing is counted until it is confirmed.
      const need = featureNeed(tool, args);
      if (need && planRefusal(await planFor(ctx), need)) return inner(...a);
      if (units > 1 && units >= CONFIRM_SHARE * limit) {
        const share = Math.round((units / limit) * 100);
        const ask = await requireConfirmation(ctx, request, {
          tool,
          args,
          word: "YES",
          summary: `This ${tool.replace(/_/g, " ")} uses ${units} of the ${limit} units your ${planName} plan includes each month (${share}%).`,
          warning: "The units are not given back if you stop the work later.",
        });
        // The two-call fallback's result can't match the tool's own output schema, so it is
        // returned as a (recoverable) error result that carries the token; the audit log
        // still records it as a confirmation.
        const fallback = ask as { content?: { type: "text"; text: string }[]; structuredContent?: { confirmation_required?: boolean; confirmation_token?: string } } | null;
        if (fallback?.structuredContent?.confirmation_required) {
          const token = fallback.structuredContent.confirmation_token;
          return { ...fallback, isError: true, content: [...(fallback.content ?? []), { type: "text" as const, text: `confirmation_token: ${token}` }] };
        }
        if (ask) return ask;
      }

      // 3. Take the units, atomically in the company's object.
      const taken = await usage.consume(units, month);
      if (!taken.ok && taken.reason === "limit") {
        return {
          isError: true,
          content: [{ type: "text" as const, text: limitMessage(taken.used, taken.limit, planName) }],
          structuredContent: { error: "plan_limit", used: taken.used, limit: taken.limit, needed: units, resets_at: nextReset() },
        };
      }
      return inner(...a);
    };
    return register(name, config, wrapped);
  };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
