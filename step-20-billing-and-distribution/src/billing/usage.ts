import { DurableObject } from "cloudflare:workers";

/**
 * Step 20: CompanyUsage, one Durable Object per company, named "org:<orgId>"
 * (tenantObjectName with scope "company", src/state/limits.ts), never from tool input.
 *
 * It counts the company's units this month and checks them against its plan's limit. All
 * calls for one company reach this one object, which runs them one at a time between
 * storage calls (input gates), so twenty tool calls at once can't all read the same count
 * and all pass: each sees the count the one before it left.
 *
 * It also keeps a copy of the plan's limit for a minute, so most tool calls don't need a
 * database query to know the plan. Neon is still the source of truth: the copy expires,
 * and the Stripe webhook replaces it (setPlan) the moment a plan changes.
 */

export type PlanLimit = { plan_id: string; monthly_units: number };
export type UsageState = { month: string; used: number };
export type ConsumeResult =
  | { ok: true; used: number; limit: number; plan_id: string }
  | { ok: false; reason: "limit"; used: number; limit: number; plan_id: string }
  | { ok: false; reason: "plan_unknown" };

export const PLAN_CACHE_MS = 60_000;

export class CompanyUsage extends DurableObject<Env> {
  private async state(month: string): Promise<UsageState> {
    const saved = await this.ctx.storage.get<UsageState>("usage");
    return saved && saved.month === month ? saved : { month, used: 0 };
  }

  /** The plan copy, if it is fresh. */
  private async cachedPlan(now: number): Promise<PlanLimit | null> {
    const saved = await this.ctx.storage.get<PlanLimit & { at: number }>("plan");
    return saved && now - saved.at < PLAN_CACHE_MS ? saved : null;
  }

  /** Replaces the plan copy (the webhook, after a change in Neon, or the meter after reading it). */
  async setPlan(plan: PlanLimit, now = Date.now()): Promise<void> {
    await this.ctx.storage.put("plan", { plan_id: plan.plan_id, monthly_units: plan.monthly_units, at: now });
  }

  /**
   * Takes `units` from this month's allowance, or refuses without taking any. With no fresh
   * plan copy and no plan given, answers plan_unknown: the caller reads the plan from Neon
   * and calls again with it.
   */
  async consume(units: number, month: string, plan?: PlanLimit, now = Date.now()): Promise<ConsumeResult> {
    if (plan) await this.setPlan(plan, now);
    const limit = plan ?? (await this.cachedPlan(now));
    if (!limit) return { ok: false, reason: "plan_unknown" };
    const usage = await this.state(month);
    if (usage.used + units > limit.monthly_units) {
      return { ok: false, reason: "limit", used: usage.used, limit: limit.monthly_units, plan_id: limit.plan_id };
    }
    usage.used += units;
    await this.ctx.storage.put("usage", usage);
    return { ok: true, used: usage.used, limit: limit.monthly_units, plan_id: limit.plan_id };
  }

  /** This month's count, for get_my_plan. */
  async usage(month: string): Promise<UsageState> {
    return this.state(month);
  }
}
