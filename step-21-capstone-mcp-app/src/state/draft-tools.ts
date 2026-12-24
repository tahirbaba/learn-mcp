import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createPurchaseOrder, PoLine } from "../inventory/po-tools";
import { Sku, text } from "../inventory/stock-tools";
import { ConfirmationFields, confirmationTokenInput, requireConfirmation } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { databaseError, toolError } from "../tenant/db";
import { uiFor, WIDGETS } from "../widgets/resources";
import { checkWriteLimit, userState } from "./limits";
import type { Draft } from "./user-state";

/**
 * Extra 2: a draft purchase order built over a conversation ("add 50 basmati... and 20
 * canola too"), kept in the caller's own UserState Durable Object, then submitted as one
 * real purchase order in Neon.
 */

const DraftOut = z.object({
  supplier: z.string().nullable(),
  note: z.string(),
  lines: z.array(z.object({ sku: z.string(), quantity: z.number().int() })),
});
const publicDraft = (d: Draft | null) => (d ? { supplier: d.supplier, note: d.note, lines: d.lines } : { supplier: null, note: "", lines: [] });
const describeDraft = (d: Draft | null) =>
  !d || d.lines.length === 0 ? "The draft purchase order is empty." : `Draft for ${d.supplier ?? "(no supplier yet)"}:\n${d.lines.map((l) => `- ${l.sku} x ${l.quantity}`).join("\n")}`;

export function registerDraftTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to the draft purchase order",
      description:
        "Adds products to the signed-in user's own draft purchase order (kept for a day), and sets its supplier or note. Quantities add up for a SKU already in it. Use it when the user builds an order over several messages; when they are done, call submit_po_draft. For a one-shot order use create_purchase_order instead.",
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).optional().describe("The supplier's name, as list_suppliers shows it."),
        note: z.string().trim().max(500).optional(),
        lines: z.array(z.object({ sku: Sku, quantity: z.number().int().min(1).max(100000) })).max(50).default([]),
      }),
      outputSchema: DraftOut,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ supplier, note, lines }) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const r = await userState(ctx).addToDraft({ supplier, note, lines });
      if (!r.ok) return toolError(r.error);
      return { content: text(describeDraft(r.draft)), structuredContent: publicDraft(r.draft) };
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "Show the draft purchase order",
      description: "Shows the signed-in user's own draft purchase order: supplier, note and lines. Only the user who built it can see it.",
      inputSchema: z.object({}),
      outputSchema: DraftOut,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const d = await userState(ctx).getDraft();
      return { content: text(describeDraft(d)), structuredContent: publicDraft(d) };
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear the draft purchase order",
      description:
        "Throws away the signed-in user's whole draft purchase order. Saved purchase orders are not touched. The server asks the user to confirm by typing CLEAR (or, without elicitation, returns a confirmation_token to send back).",
      inputSchema: z.object({ confirmation_token: confirmationTokenInput }),
      outputSchema: z.object({ cleared: z.boolean().optional(), ...ConfirmationFields }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, request: ServerContext) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const ask = await requireConfirmation(ctx, request, {
        tool: "clear_po_draft",
        args,
        word: "CLEAR",
        summary: "This throws away your whole draft purchase order (saved purchase orders are not touched).",
      });
      if (ask) return ask;
      const r = await userState(ctx).clearDraft();
      if (!r.ok) return toolError(r.error ?? "Couldn't clear the draft.");
      return { content: text("Cleared the draft purchase order."), structuredContent: { cleared: true } };
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit the draft purchase order",
      description:
        "Turns the signed-in user's draft into a real purchase order (exactly as create_purchase_order would) and empties the draft. Show the draft to the user and get their go-ahead first. The result is shown as the purchase-order card.",
      inputSchema: z.object({}),
      outputSchema: z.object({ po_ref: z.string(), status: z.string(), total: z.number() }).passthrough(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: uiFor(WIDGETS.poCard),
    },
    async () => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const state = userState(ctx);
      const claim = await state.claimDraft();
      if (!claim.ok) return toolError(claim.error);
      try {
        const lines = claim.draft.lines.map((l) => PoLine.parse(l));
        const created = await createPurchaseOrder(ctx, { supplier: claim.draft.supplier!, lines, note: claim.draft.note });
        if (!created.ok) {
          await state.releaseClaim(claim.token);
          return toolError(`${created.error} The draft is kept; fix it with add_to_po_draft or clear_po_draft.`);
        }
        await state.finishSubmit(claim.token);
        return { content: text(`Submitted as ${created.card.po_ref} (${created.card.status.replace("_", " ")}).`), structuredContent: created.card };
      } catch (error) {
        await state.releaseClaim(claim.token);
        return databaseError(error);
      }
    },
  );
}
