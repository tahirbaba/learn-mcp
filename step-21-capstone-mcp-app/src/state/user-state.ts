import { DurableObject } from "cloudflare:workers";

/**
 * UserState (extra 2, from step 11): one Durable Object per signed-in user per company,
 * named "org:<orgId>:user:<userId>" by tenantObjectName (src/tenant/keys.ts), never from
 * tool input.
 *
 * It holds small state that must be strongly consistent for one user:
 * - a DRAFT PURCHASE ORDER built over several tool calls (add_to_po_draft, view_po_draft,
 *   clear_po_draft, submit_po_draft). The real purchase order still goes to Neon.
 * - a RATE LIMIT: at most 20 write-tool calls per minute.
 *
 * All requests for one name reach this one object, and it handles them one at a time
 * between storage calls (input gates), so two simultaneous calls can't both read a stale
 * count or both submit the same draft. The /mcp handler stays stateless.
 */

export type DraftLine = { sku: string; quantity: number };
export type Draft = {
  supplier: string | null;
  note: string;
  lines: DraftLine[];
  updated_at: number;
};

export type RateResult = { ok: true; remaining: number } | { ok: false; retry_after_seconds: number };
export type AddResult = { ok: true; draft: Draft } | { ok: false; error: string };
/** Claimed by submit_po_draft so a second submit can't save the same draft twice. */
export type ClaimResult = { ok: true; token: string; draft: Draft } | { ok: false; error: string };

export const WRITE_LIMIT = 20;
export const WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** A submit that crashed mid-way releases its claim after this long. */
const CLAIM_TTL_MS = 60_000;
export const MAX_DRAFT_LINES = 50;
export const MAX_QUANTITY = 100_000;

type Claim = { token: string; at: number };

export class UserState extends DurableObject<Env> {
  /** Sliding window: a call is allowed while fewer than WRITE_LIMIT calls fall in the last minute. */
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

  /** Adds lines (quantities add up for a SKU already in it) and sets the supplier or note. */
  async addToDraft(change: { supplier?: string; note?: string; lines?: DraftLine[] }, now = Date.now()): Promise<AddResult> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is being submitted right now. Wait for submit_po_draft to finish, then try again." };
    const draft: Draft = (await this.getDraft()) ?? { supplier: null, note: "", lines: [], updated_at: now };
    if (change.supplier) draft.supplier = change.supplier;
    if (change.note !== undefined) draft.note = change.note;
    for (const line of change.lines ?? []) {
      const existing = draft.lines.find((l) => l.sku === line.sku);
      if (existing) existing.quantity += line.quantity;
      else draft.lines.push({ ...line });
    }
    if (draft.lines.length > MAX_DRAFT_LINES) return { ok: false, error: `A draft can hold at most ${MAX_DRAFT_LINES} products.` };
    const tooMany = draft.lines.find((l) => l.quantity > MAX_QUANTITY);
    if (tooMany) return { ok: false, error: `${tooMany.sku} would reach ${tooMany.quantity} units; one line can hold at most ${MAX_QUANTITY}.` };
    draft.updated_at = now;
    await this.ctx.storage.put("draft", draft);
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);
    return { ok: true, draft };
  }

  /** Clears the draft. Refused while a submit holds it. */
  async clearDraft(now = Date.now()): Promise<{ ok: boolean; error?: string }> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is being submitted right now, so it can't be cleared." };
    await this.ctx.storage.delete("draft");
    return { ok: true };
  }

  /** submit_po_draft's first half: takes the draft for one submit. */
  async claimDraft(now = Date.now()): Promise<ClaimResult> {
    if (await this.claimed(now)) return { ok: false, error: "This draft is already being submitted. Check list_purchase_orders in a moment before trying again." };
    const draft = await this.getDraft();
    if (!draft || draft.lines.length === 0) return { ok: false, error: "There is no draft purchase order to submit. Add products with add_to_po_draft first." };
    if (!draft.supplier) return { ok: false, error: "The draft has no supplier yet. Set one with add_to_po_draft." };
    const token = crypto.randomUUID();
    await this.ctx.storage.put("claim", { token, at: now } satisfies Claim);
    return { ok: true, token, draft };
  }

  /** The purchase order is saved in Neon: delete the draft. Only after the save, never before. */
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

  /** The clean-up alarm, about a day after the last change. */
  async alarm(): Promise<void> {
    const draft = await this.getDraft();
    if (!draft) return;
    const due = draft.updated_at + DRAFT_TTL_MS;
    if (Date.now() >= due) await this.ctx.storage.delete(["draft", "claim"]);
    else await this.ctx.storage.setAlarm(due);
  }

  private async claimed(now: number): Promise<boolean> {
    const claim = await this.ctx.storage.get<Claim>("claim");
    return !!claim && claim.at > now - CLAIM_TTL_MS;
  }
}
