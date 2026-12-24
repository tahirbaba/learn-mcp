import { env } from "cloudflare:workers";
import { createRequestStateCodec, inputRequired, inputResponse, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";

/**
 * Step 16: confirming destructive tools (remove_member, clear_draft, add_policy_document).
 *
 * With a client that supports elicitation, the first call returns input_required with a
 * form that says exactly what will happen and asks the user to TYPE a word the tool names
 * (the member's email, CLEAR, the document id). The retry carries the answer and the
 * requestState we sealed. Without elicitation, two calls: the first returns a summary and
 * a sealed confirmation_token, the second must send it back with the same arguments.
 *
 * What is sealed (SDK v2's createRequestStateCodec: HMAC-SHA256, expiry, constant-time check):
 *   - bind():  company + user, from the verified token (the codec stores only an HMAC tag).
 *              A state minted for one user or company is refused for any other.
 *   - payload: the tool name and the canonical JSON of its arguments, checked by us below,
 *              so a confirmation for one action can't approve a different one.
 *   - expiry:  5 minutes.
 * The key is derived from the BETTER_AUTH_SECRET Worker secret with its own label, so it
 * is never in code and rotates with that secret (SECURITY.md, "Rotating secrets").
 */

const TTL_SECONDS = 300;
const CONFIRM_KEY = "confirm_action";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

export type Pending = { tool: string; args: string };

/** Fields a destructive tool's output adds when it is asking for confirmation instead of acting. */
export const ConfirmationFields = {
  confirmation_required: z.boolean().optional().describe("True when nothing happened yet and the user must confirm."),
  confirmation_token: z.string().optional().describe("Send back, with the same arguments, to confirm (clients without elicitation)."),
};
export const confirmationTokenInput = z
  .string()
  .max(2000)
  .optional()
  .describe("Only for the second call of a confirmation: the confirmation_token from the first call. Never invent one.");

export function confirmCodec(ctx: Pick<TenantContext, "orgId" | "userId">): RequestStateCodec<Pending> {
  return createRequestStateCodec<Pending>({
    key: `stockroom.confirm.v1:${env.BETTER_AUTH_SECRET}`,
    ttlSeconds: TTL_SECONDS,
    bind: () => `${ctx.orgId}\u0000${ctx.userId}`,
  });
}

/** Arguments in a stable order, without the token itself, so the same action always seals the same way. */
export function canonicalArgs(args: Record<string, unknown>): string {
  const { confirmation_token: _ignored, ...rest } = args;
  return JSON.stringify(Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))));
}

/** Step 20: whether the client accepts URL-mode elicitation (opening a page outside the chat). */
export function clientHasUrlElicitation(request: ServerContext): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES] as { elicitation?: { url?: unknown } } | undefined;
  return Boolean(caps?.elicitation && typeof caps.elicitation === "object" && caps.elicitation.url);
}

function clientHasElicitation(request: ServerContext): boolean {
  const envelope = request.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.[CLIENT_CAPABILITIES] as { elicitation?: unknown } | undefined;
  return Boolean(caps?.elicitation);
}

const refusal = (why: string) => ({ isError: true, content: [{ type: "text" as const, text: `${why} Nothing was changed.` }] });

export type ConfirmSpec = {
  tool: string;
  args: Record<string, unknown>;
  /** What the user must type to confirm, e.g. the member's email or CLEAR. */
  word: string;
  /** Exactly what will happen, in one or two sentences. */
  summary: string;
  /** Step 20: the warning after the summary; destructive tools keep the default. */
  warning?: string;
};

/**
 * Returns null when the action is confirmed and may run. Otherwise returns what the tool
 * must return instead: an input_required result, the two-call fallback, or a refusal.
 */
export async function requireConfirmation(ctx: TenantContext, request: ServerContext, spec: ConfirmSpec) {
  const codec = confirmCodec(ctx);
  const pending: Pending = { tool: spec.tool, args: canonicalArgs(spec.args) };
  const same = (p: Pending | undefined) => p?.tool === pending.tool && p.args === pending.args;

  // Two-call fallback, second call: the token must verify (MAC, expiry, company and user)
  // and seal exactly this tool and these arguments.
  const token = spec.args.confirmation_token;
  if (typeof token === "string") {
    let sealed: Pending;
    try {
      sealed = await codec.verify(token, request);
    } catch {
      return refusal("That confirmation is not valid: it has expired, was changed, or was made for another user or company. Ask again.");
    }
    if (!same(sealed)) return refusal("That confirmation was for a different action or different arguments. Ask again.");
    return null;
  }

  // Elicitation retry: the SDK has already verified requestState with the same codec
  // (McpServer's requestState.verify), so a changed, expired or foreign state never gets here.
  const state = request.mcpReq.requestState<Pending>();
  if (state !== undefined) {
    if (typeof state !== "object" || !same(state)) return refusal("That confirmation was for a different action or different arguments.");
    const answer = inputResponse(request.mcpReq.inputResponses, CONFIRM_KEY);
    if (answer.kind !== "elicit" || answer.action !== "accept") return refusal("Cancelled: you did not confirm.");
    const typed = String(answer.content?.confirm_text ?? "").trim().toLowerCase();
    if (typed !== spec.word.toLowerCase()) return refusal(`Cancelled: you typed "${typed.slice(0, 60)}", not "${spec.word}".`);
    return null;
  }

  // First call.
  const sealed = await codec.mint(pending, request);
  if (clientHasElicitation(request)) {
    return inputRequired({
      inputRequests: {
        [CONFIRM_KEY]: inputRequired.elicit({
          mode: "form",
          message: `${spec.summary} ${spec.warning ?? "This can't be undone."} To confirm, type ${spec.word}.`,
          requestedSchema: {
            type: "object",
            properties: { confirm_text: { type: "string", title: `Type ${spec.word} to confirm`, maxLength: 200 } },
            required: ["confirm_text"],
          },
        }),
      },
      requestState: sealed,
    });
  }
  return {
    content: [
      {
        type: "text" as const,
        text: `${spec.summary} Nothing has changed yet. Show this to the user and ask them to confirm. If they say yes, call ${spec.tool} again with the same arguments plus confirmation_token (valid for 5 minutes, only for you).`,
      },
    ],
    structuredContent: { confirmation_required: true, confirmation_token: sealed },
  };
}
