import { env } from "cloudflare:workers";
import { inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { databaseError, forBilling, toolError } from "../tenant/db";
import { companyUsage } from "../state/limits";
import { canonicalArgs, clientHasUrlElicitation, confirmCodec } from "../security/confirm";
import { uiFor, WIDGETS } from "../widgets/resources";
import { showUpgradeLinks } from "./meter";
import { monthOf, nextReset, type PlanId, planFor } from "./plans";
import { BILLING_SQL } from "./queries";
import { createCheckoutSession, StripeError } from "./stripe";

/**
 * Step 20: get_my_plan and upgrade_plan. Payment never happens in the chat: upgrade_plan
 * opens Stripe Checkout in the browser (URL-mode elicitation, or a plain link), and the
 * plan changes only when Stripe's signed webhook says it was paid (webhook.ts).
 */

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const CHECKOUT_KEY = "stripe_checkout";
const usd = (cents: number) => (cents === 0 ? "free" : `$${(cents / 100).toFixed(0)} a month`);

const PlanRow = z.object({ plan_id: z.string(), name: z.string(), monthly_units: z.number().int(), max_import_rows: z.number().int(), multi_year_reports: z.boolean(), price: z.string() });

export function registerBillingTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "get_my_plan",
    {
      title: "Show my company's plan and usage",
      description:
        "Shows the signed-in user's company plan (Free, Pro or Business), how many of this month's units it has used and has left, when usage resets, and what each plan includes. Use it when the user asks about their plan, limits, usage or billing, or after an upgrade to check it went through. It never takes payment.",
      outputSchema: z.object({
        plan_id: z.string(),
        plan: z.string(),
        status: z.string(),
        used: z.number().int(),
        limit: z.number().int(),
        remaining: z.number().int(),
        resets_at: z.string(),
        max_import_rows: z.number().int(),
        multi_year_reports: z.boolean(),
        plans: z.array(PlanRow),
        can_upgrade: z.boolean(),
      }),
      annotations: READ_ONLY,
      _meta: uiFor(WIDGETS.plan),
    },
    async () => {
      try {
        const plan = await planFor(ctx);
        const usage = await companyUsage(ctx).usage(monthOf());
        await companyUsage(ctx).setPlan(plan);
        const all = showUpgradeLinks()
          ? ((await forBilling(ctx.orgId, ctx.requestId, (db) => db.query(BILLING_SQL.ALL_PLANS))).rows as { plan_id: string; name: string; monthly_units: number; max_import_rows: number; multi_year_reports: boolean; price_usd_cents: number }[])
          : [];
        const plans = all.map((p) => ({ plan_id: p.plan_id, name: p.name, monthly_units: p.monthly_units, max_import_rows: p.max_import_rows, multi_year_reports: p.multi_year_reports, price: usd(p.price_usd_cents) }));
        const remaining = Math.max(0, plan.monthly_units - usage.used);
        const can_upgrade = showUpgradeLinks() && ctx.role === "admin" && plan.plan_id !== "business";
        const lines = [
          `Plan: ${plan.name}${plan.status === "canceled" ? " (the paid subscription was cancelled)" : ""}. This month: ${usage.used} of ${plan.monthly_units} units used, ${remaining} left; resets ${nextReset().slice(0, 10)}.`,
          `Includes imports of up to ${plan.max_import_rows} rows and ${plan.multi_year_reports ? "multi-year" : "one-year"} reports.`,
        ];
        if (can_upgrade) lines.push(`To upgrade, ask "upgrade to Pro" or "upgrade to Business": payment opens on Stripe's page, outside the chat.`);
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent: {
            plan_id: plan.plan_id,
            plan: plan.name,
            status: plan.status,
            used: usage.used,
            limit: plan.monthly_units,
            remaining,
            resets_at: nextReset(),
            max_import_rows: plan.max_import_rows,
            multi_year_reports: plan.multi_year_reports,
            plans,
            can_upgrade,
          },
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  // A listing that may not promote upgrades (a ChatGPT directory listing) has no upgrade tool.
  if (!showUpgradeLinks()) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade my company's plan",
      description:
        "Starts an upgrade of the signed-in user's company to Pro or Business through Stripe Checkout (test mode). Only a company admin may upgrade. The payment page opens in the browser, outside the chat; NEVER ask the user for card details. The plan changes only after Stripe confirms the payment, so afterwards call get_my_plan to check. Use it only when the user asks to upgrade.",
      inputSchema: z.object({ plan: z.enum(["pro", "business"]).describe("The plan to move to.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, request: ServerContext) => {
      if (ctx.role !== "admin") {
        return toolError("403 Forbidden: only a company admin can change the plan, and your role in this company is member. Ask a company admin to upgrade.");
      }
      // The retry after the browser step: the SDK already verified requestState (sealed,
      // this company and user, 5 minutes). The plan is NOT changed here.
      const state = request.mcpReq.requestState<{ tool: string; args: string }>();
      if (state !== undefined) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Stripe Checkout was opened. When Stripe confirms the payment (usually within seconds), the plan changes. Call get_my_plan to check; if it still shows the old plan, the payment did not go through.",
            },
          ],
        };
      }
      let current: { plan_id: PlanId; name: string };
      let priceId: string | null;
      try {
        current = await planFor(ctx);
        priceId = ((await forBilling(ctx.orgId, ctx.requestId, (db) => db.query(BILLING_SQL.PRICE, [plan]))).rows[0] as { stripe_price_id: string | null } | undefined)?.stripe_price_id ?? null;
      } catch (error) {
        return databaseError(error);
      }
      const rank = { free: 0, pro: 1, business: 2 } as const;
      if (rank[plan] <= rank[current.plan_id]) return toolError(`The company is already on ${current.name}, so there is nothing to upgrade to with ${plan}.`);
      if (!priceId) return toolError("Payments are not set up on this server yet (no Stripe price for that plan). Tell the user to try again later.");

      let session: { id: string; url: string };
      try {
        session = await createCheckoutSession({
          priceId,
          orgId: ctx.orgId,
          successUrl: `${env.BETTER_AUTH_URL}/billing/done`,
          cancelUrl: `${env.BETTER_AUTH_URL}/pricing`,
        });
        // Recorded against THIS company and admin: the webhook finds the company here.
        await forBilling(ctx.orgId, ctx.requestId, (db) => db.query(BILLING_SQL.RECORD_SESSION, [ctx.orgId, session.id, plan, ctx.userId]));
      } catch (error) {
        if (error instanceof StripeError) return toolError(`Stripe could not start the checkout: ${error.message} Nothing was charged.`);
        return databaseError(error);
      }

      const message = `Upgrade to ${plan === "pro" ? "Pro" : "Business"}: Stripe's secure page opens in your browser (test mode: use card 4242 4242 4242 4242). Your plan changes when Stripe confirms the payment.`;
      if (clientHasUrlElicitation(request)) {
        const sealed = await confirmCodec(ctx).mint({ tool: "upgrade_plan", args: canonicalArgs({ plan }) }, request);
        return inputRequired({ inputRequests: { [CHECKOUT_KEY]: inputRequired.elicitUrl({ message, url: session.url }) }, requestState: sealed });
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `${message}\nOpen this link to pay (it opens outside the chat): ${session.url}\nAfter paying, ask me to check the plan (get_my_plan).`,
          },
        ],
      };
    },
  );
}

