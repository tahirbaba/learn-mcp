import { DurableObject } from "cloudflare:workers";

/**
 * UserState: one Durable Object per signed-in user per company, named
 * "org:<orgId>:user:<userId>" by tenantObjectName (src/tenant/keys.ts), never from tool input.
 *
 * It holds small state that must be strongly consistent for one user:
 * - a DRAFT ORDER built over several tool calls (add_to_draft, view_draft, clear_draft,
 *   submit_draft). The real order still goes to Neon, the source of truth.
 * - a RATE LIMIT: at most 20 write-tool calls per minute.
 *
 * All requests for one name reach this one object, and it handles them one at a time
 * between storage calls (input gates), so two simultaneous calls can't both read a stale
 * count or both submit the same draft. The /mcp handler itself stays stateless: it keeps
 * nothing in memory between requests and only calls these methods (RPC).
 *
 * This is NOT the old McpAgent pattern (one Durable Object per MCP session): the protocol
 * has no sessions any more, and this object is keyed by WHO is calling, not by a connection.
 */

export type DraftLine = { product: string; quantity: number };
export type Draft = {
  customer_email: string | null;
  order_date: string | null;
  items: DraftLine[];
  updated_at: number;
};

export type RateResult = { ok: true; remaining: number } | { ok: false; retry_after_seconds: number };

export type AddResult = { ok: true; draft: Draft } | { ok: false; error: string };

/** Claimed by submit_draft so a second submit can't save the same draft twice. */
export type ClaimResult = { ok: true; token: string; draft: Draft } | { ok: false; error: string };

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit that crashed mid-way releases its claim after this long. */
const CLAIM_TTL_MS = 60_000;
export const MAX_DRAFT_LINES = 20;
export const MAX_QUANTITY = 10_000;

type Claim = { token: string; at: number };

export class UserState extends DurableObject<Env> {
  /**
   * Sliding window: the times of the last write calls in the past minute. A call is
   * allowed while fewer than WRITE_LIMIT remain in the window.
   */
  async checkRate(now = Date.now()): Promise<RateResult> {
    const recent = ((await this.ctx.storage.get<number[]>("writes")) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      const oldest = Math.min(...recent);
      await this.ctx.storage.put("writes", recent);
      return { ok: false, retry_after_seconds: Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put("writes", recent);
    return { ok: true, remaining: WRITE_LIMIT - recent.length };
  }

  async getDraft(): Promise<Draft | null> {
    return (await this.ctx.storage.get<Draft>("draft")) ?? null;
  }

  /**
   * Adds lines to the draft (quantities add up for a product already in it) and sets the
   * customer or date when given. Starts a draft if there is none.
   */
  async addToDraft(change: { customer_email?: string; order_date?: string; items?: DraftLine[] }, now = Date.now()): Promise<AddResult> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is being submitted right now. Wait for submit_draft to finish, then try again." };
    const draft: Draft = (await this.getDraft()) ?? { customer_email: null, order_date: null, items: [], updated_at: now };
    if (change.customer_email) draft.customer_email = change.customer_email;
    if (change.order_date) draft.order_date = change.order_date;
    for (const line of change.items ?? []) {
      const existing = draft.items.find((i) => i.product.toLowerCase() === line.product.toLowerCase());
      if (existing) existing.quantity += line.quantity;
      else draft.items.push({ ...line });
    }
    if (draft.items.length > MAX_DRAFT_LINES) return { ok: false, error: `A draft can hold at most ${MAX_DRAFT_LINES} products. Submit or remove some first.` };
    const tooMany = draft.items.find((i) => i.quantity > MAX_QUANTITY);
    if (tooMany) return { ok: false, error: `${tooMany.product} would reach ${tooMany.quantity} units; one line can hold at most ${MAX_QUANTITY}.` };
    draft.updated_at = now;
    await this.ctx.storage.put("draft", draft);
    await this.scheduleCleanup(now);
    return { ok: true, draft };
  }

  /** Clears the draft. Refused while a submit holds it. */
  async clearDraft(now = Date.now()): Promise<{ ok: boolean; error?: string }> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is being submitted right now, so it can't be cleared." };
    await this.ctx.storage.delete("draft");
    return { ok: true };
  }

  /**
   * submit_draft's first half: takes the draft for one submit. A second submit (or an
   * add or clear) is refused until this one finishes or its claim expires.
   */
  async claimDraft(now = Date.now()): Promise<ClaimResult> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is already being submitted. Check list_orders in a moment before trying again." };
    const draft = await this.getDraft();
    if (!draft || draft.items.length === 0) return { ok: false, error: "There is no draft order to submit. Add products with add_to_draft first." };
    const token = crypto.randomUUID();
    await this.ctx.storage.put("claim", { token, at: now } satisfies Claim);
    return { ok: true, token, draft };
  }

  /** The order is saved in Neon: delete the draft. Only after the save, never before. */
  async finishSubmit(token: string): Promise<void> {
    const claim = await this.ctx.storage.get<Claim>("claim");
    if (claim?.token !== token) return;
    await this.ctx.storage.delete(["claim", "draft"]);
  }

  /** The save failed: keep the draft so the user can fix it and submit again. */
  async releaseClaim(token: string): Promise<void> {
    const claim = await this.ctx.storage.get<Claim>("claim");
    if (claim?.token === token) await this.ctx.storage.delete("claim");
  }

  /**
   * The clean-up alarm. Runs about a day after the last change; if the draft was touched
   * since, it reschedules itself instead. Nothing else keeps the object alive: with no
   * requests and no alarm due, it is evicted from memory and only its storage remains.
   */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete(["draft", "claim"]);
    else await this.ctx.storage.setAlarm(due);
  }

  private async scheduleCleanup(now: number): Promise<void> {
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
  }

  private async claimed(now: number): Promise<boolean> {
    const claim = await this.ctx.storage.get<Claim>("claim");
    return !!claim && claim.at > now - CLAIM_TTL_MS;
  }
}
