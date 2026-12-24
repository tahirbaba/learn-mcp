import type { McpServer } from "@modelcontextprotocol/server";
import { checkWriteLimit } from "../state/limits";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { databaseError, forTenant, toolError } from "../tenant/db";
import { embed, embedderName, THRESHOLDS } from "./embed";
import { LIMITS, passageText, splitIntoRules, toVector } from "./policy";
import { SEARCH_SQL } from "./queries";
import { replaceDocument } from "./store";
import { ConfirmationFields, confirmationTokenInput, requireConfirmation } from "../security/confirm";

/**
 * Search by meaning (step 8): search_sales_policy, find_products and add_policy_document.
 * The question is embedded, then compared with the company's own passages only: the
 * company comes from the tenant context (never from tool input), every query says
 * org_id = $1, and it runs in forTenant, so row-level security is the second guard. The
 * same code reaches the shared or the dedicated database through the tenant router.
 */

const Passage = z.object({
  document: z.string().describe("The document's title, to cite."),
  document_id: z.string(),
  rule: z.number().int().describe("The rule (line) number, to cite."),
  text: z.string(),
  similarity: z.number().describe("Cosine similarity to the question, 0 to 1. Higher is closer."),
});

const round = (x: number) => Math.round(x * 1000) / 1000;

export function registerSearchTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the sales policies",
      description:
        "Searches the signed-in user's company sales policies (discounts, returns, credit terms and any others the company added) by MEANING, so the question can use the user's own words. Returns up to three rules, each with its document and rule number: base the answer only on them and cite them, like \"(Discounts, rule 2)\". If abstained is true, nothing in the policies is close enough: tell the user plainly that the company's policies don't cover it, and don't answer from general knowledge.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(500).describe("The user's question, in their own words."),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        passages: z.array(Passage),
        threshold: z.number(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const [vector] = await embed([question]);
        const rows = await forTenant(ctx, async (db) =>
          (
            await db.query<{ title: string; document_id: string; line: number; content: string; similarity: number }>(
              SEARCH_SQL.NEAREST_PASSAGES,
              [ctx.orgId, toVector(vector!)],
            )
          ).rows,
        );
        const threshold = THRESHOLDS[embedderName()];
        const passages = rows
          .map((r) => ({ document: r.title, document_id: r.document_id, rule: r.line, text: r.content, similarity: round(Number(r.similarity)) }))
          .filter((p) => p.similarity >= threshold);

        if (passages.length === 0) {
          const message =
            rows.length === 0
              ? "This company has no sales policies loaded yet, so the question can't be answered from them. Tell the user, and suggest an admin adds the policies."
              : "None of this company's sales policies is close enough to this question. Tell the user the policies don't cover it. Don't guess or answer from general knowledge.";
          return { content: [{ type: "text" as const, text: `ABSTAINED. ${message}` }], structuredContent: { abstained: true, passages: [], threshold, message } };
        }
        const message = "Answer only from these rules and cite each one you use as (document, rule N).";
        const text =
          `${message}\n` + passages.map((p) => `- ${p.document}, rule ${p.rule} (similarity ${p.similarity}): ${p.text}`).join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { abstained: false, passages, threshold, message } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Finds the signed-in user's company products by what they are for, from their descriptions, when the user describes a need rather than a name (\"something for washing dishes\", \"a hot drink for the morning\"). Returns the closest products with their description and price. Mention which description matched; if none is close, say the catalogue has nothing that fits.",
      inputSchema: z.object({
        need: z.string().trim().min(3).max(300).describe("What the user is looking for, in their own words."),
        limit: z.number().int().min(1).max(10).default(3).describe("How many products to return (1 to 10)."),
      }),
      outputSchema: z.object({
        products: z.array(z.object({ name: z.string(), category: z.string(), list_price: z.string(), description: z.string(), similarity: z.number() })),
        abstained: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ need, limit }) => {
      try {
        const [vector] = await embed([need]);
        const rows = await forTenant(ctx, async (db) =>
          (
            await db.query<{ name: string; category: string; list_price: string; description: string; similarity: number }>(
              SEARCH_SQL.NEAREST_PRODUCTS,
              [ctx.orgId, toVector(vector!), limit],
            )
          ).rows,
        );
        const threshold = THRESHOLDS[embedderName()];
        const products = rows.map((r) => ({ ...r, similarity: round(Number(r.similarity)) })).filter((p) => p.similarity >= threshold);
        if (products.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No product in this company's catalogue is close enough to that. Say so; don't suggest products that aren't listed." }],
            structuredContent: { products: [], abstained: true },
          };
        }
        const text = products
          .map((p) => `- ${p.name} (${p.category}, Rs ${p.list_price}, similarity ${p.similarity}): ${p.description}`)
          .join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { products, abstained: false } };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Adds a sales policy document to the signed-in user's company, or replaces the one with the same document_id. The text must be numbered rules, one per line (\"1. ...\", \"2. ...\"); each rule becomes one searchable, citable passage. Only company admins may use it. Replacing removes the old version's rules, so confirm with the user before replacing an existing document.",
      inputSchema: z.object({
        document_id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,59}$/, "Use lower-case letters, digits and dashes, like \"delivery-terms\".")
          .describe("A short id, like \"delivery-terms\". Reusing an id replaces that document."),
        title: z.string().trim().min(1).max(120).describe("The title users will see in citations, like \"Delivery terms\"."),
        text: z.string().min(1).max(LIMITS.documentChars).describe("The rules, one per line, each starting with its number."),
        confirmation_token: confirmationTokenInput,
      }),
      outputSchema: z.object({
        document_id: z.string().optional(),
        title: z.string().optional(),
        rules: z.number().int().optional(),
        replaced: z.boolean().optional(),
        ...ConfirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, request) => {
      const { document_id, title, text } = args;
      // Step 11: every write tool checks the caller's rate limit first.
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      if (ctx.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can add or replace policy documents, and your role in this company is member. Ask a company admin to do it.",
        );
      }
      let passages;
      try {
        passages = splitIntoRules(text);
      } catch (error) {
        return toolError((error as Error).message);
      }
      // Step 16: replacing a document deletes its old rules, so the admin types its id to confirm.
      // Adding a new document deletes nothing and needs no confirmation.
      try {
        const exists = await forTenant(ctx, async (db) =>
          (await db.query<{ document_id: string }>(SEARCH_SQL.LIST_DOCUMENTS, [ctx.orgId])).rows.some((d) => d.document_id === document_id),
        );
        if (exists) {
          const ask = await requireConfirmation(ctx, request, {
            tool: "add_policy_document",
            args,
            word: document_id,
            summary: `This replaces the policy document "${document_id}": its current rules are deleted and replaced by ${passages.length} new rule(s).`,
          });
          if (ask) return ask;
        }
      } catch (error) {
        return databaseError(error);
      }
      try {
        // Embed first (outside the transaction): if the model fails, nothing is changed.
        const embeddings = await embed(passages.map((p) => passageText(title, p.content)));
        const replaced = await forTenant(ctx, async (db) => {
          const before = (await db.query<{ document_id: string }>(SEARCH_SQL.LIST_DOCUMENTS, [ctx.orgId])).rows;
          await replaceDocument(db, { orgId: ctx.orgId, documentId: document_id, title, updatedBy: ctx.userId }, passages, embeddings);
          return before.some((d) => d.document_id === document_id);
        });
        const result = { document_id, title, rules: passages.length, replaced };
        return {
          content: [
            {
              type: "text" as const,
              text: `${replaced ? "Replaced" : "Added"} "${title}" with ${passages.length} rule(s). They can now be found with search_sales_policy.`,
            },
          ],
          structuredContent: result,
        };
      } catch (error) {
        return databaseError(error);
      }
    },
  );
}
