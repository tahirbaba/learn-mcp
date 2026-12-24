import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { saveOrder } from "../orders/tools";
import type { TenantContext } from "../tenant/context";
import { toolError } from "../tenant/db";
import { checkWriteLimit, userState } from "./limits";
import { type Draft, MAX_DRAFT_LINES, MAX_QUANTITY } from "./user-state";
import { ConfirmationFields, confirmationTokenInput, requireConfirmation } from "../security/confirm";

/**
 * Step 11: a draft order built over several messages ("add 3 green tea", "and 2 sugar",
 * "it's for Karachi Foods"), kept in the user's UserState Durable Object, then saved to
 * Neon by submit_draft through the same saveOrder as create_order.
 */

const text = (t: string) => [{ type: "text" as const, text: t }];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const Line = z.object({
  product: z.string().trim().min(1).max(120).describe("The product's exact catalog name, e.g. \"Green Tea 500g\"."),
  quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`How many units to add (1 to ${MAX_QUANTITY}).`),
});

const DraftShape = z.object({
  customer_email: z.string().nullable(),
  order_date: z.string().nullable(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  updated_at: z.string().nullable(),
  missing: z.array(z.string()),
});

/** The draft as the model sees it, with what is still missing before it can be submitted. */
function shape(draft: Draft | null) {
  const missing: string[] = [];
  if (!draft?.customer_email) missing.push("customer_email");
  if (!draft || draft.items.length === 0) missing.push("items");
  return {
    customer_email: draft?.customer_email ?? null,
    order_date: draft?.order_date ?? null,
    items: draft?.items ?? [],
    updated_at: draft ? new Date(draft.updated_at).toISOString() : null,
    missing,
  };
}

function describe(draft: Draft | null): string {
  const s = shape(draft);
  if (!draft) return "The draft order is empty.";
  const lines = s.items.length ? s.items.map((i) => `- ${i.quantity} × ${i.product}`).join("\n") : "- (no products yet)";
  const who = s.customer_email ? `for ${s.customer_email}` : "with no customer yet";
  const when = s.order_date ? ` dated ${s.order_date}` : " (dated today when submitted)";
  const todo = s.missing.length ? `\nStill needed before submit_draft: ${s.missing.join(", ")}.` : "\nReady: confirm with the user, then call submit_draft.";
  return `Draft order ${who}${when}:\n${lines}${todo}`;
}

export function registerDraftTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Builds an order over several messages. Adds product lines to the signed-in user's draft order (quantities add up if the product is already in it) and/or sets its customer (by email) and order date. Nothing is saved as an order until submit_draft. Use it when the user gives an order a piece at a time; when they give every detail at once, create_order is simpler. Products and the customer are checked when the draft is submitted.",
      inputSchema: z.object({
        customer_email: z.email().max(120).optional().describe("The customer's email address, as stored for the company."),
        order_date: z.string().regex(DATE, "Use the format YYYY-MM-DD.").optional().describe("The order date, YYYY-MM-DD. Leave out for today."),
        items: z.array(Line).max(MAX_DRAFT_LINES).optional().describe("Product lines to add."),
      }),
      outputSchema: DraftShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (change) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      if (!change.customer_email && !change.order_date && !change.items?.length) {
        return toolError("Nothing to add: give product lines, a customer email or an order date.");
      }
      const result = await userState(ctx).addToDraft(change);
      if (!result.ok) return toolError(result.error);
      return { content: text(describe(result.draft)), structuredContent: shape(result.draft) };
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description: "Shows the signed-in user's draft order: customer, date, product lines, and what is still missing before submit_draft.",
      inputSchema: z.object({}),
      outputSchema: DraftShape,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = await userState(ctx).getDraft();
      return { content: text(describe(draft)), structuredContent: shape(draft) };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the signed-in user's whole draft order. Saved orders are not touched. The server asks the user to confirm by typing CLEAR (or, without elicitation, returns a confirmation_token to send back).",
      inputSchema: z.object({ confirmation_token: confirmationTokenInput }),
      outputSchema: z.object({ cleared: z.boolean().optional(), ...ConfirmationFields }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, request) => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      // Step 16: the draft is thrown away for good, so the user types CLEAR to confirm.
      const ask = await requireConfirmation(ctx, request, {
        tool: "clear_draft",
        args,
        word: "CLEAR",
        summary: "This throws away your whole draft order (saved orders are not touched).",
      });
      if (ask) return ask;
      const result = await userState(ctx).clearDraft();
      if (!result.ok) return toolError(result.error ?? "The draft could not be cleared.");
      return { content: text("The draft order was cleared."), structuredContent: { cleared: true } };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Saves the signed-in user's draft order as a real order (the same checks and single transaction as create_order), then clears the draft. If a customer or product is not found, nothing is saved and the draft is kept so it can be fixed. Confirm the draft with the user (view_draft) before calling.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const state = userState(ctx);
      const claim = await state.claimDraft();
      if (!claim.ok) return toolError(claim.error);
      const { draft, token } = claim;
      if (!draft.customer_email) {
        await state.releaseClaim(token);
        return toolError("The draft has no customer yet. Ask the user for the customer's email and add it with add_to_draft.");
      }
      try {
        const result = await saveOrder(ctx, {
          customer_email: draft.customer_email,
          order_date: draft.order_date ?? undefined,
          items: draft.items,
        });
        // Clear the draft only once the order is saved; on any error, keep it to fix.
        if ("isError" in result && result.isError) await state.releaseClaim(token);
        else await state.finishSubmit(token);
        return result;
      } catch (error) {
        await state.releaseClaim(token);
        throw error;
      }
    },
  );
}
