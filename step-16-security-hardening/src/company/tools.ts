import type { McpServer } from "@modelcontextprotocol/server";
import { checkWriteLimit } from "../state/limits";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { auth } from "../auth/auth";
import { type TenantContext, toRole } from "../tenant/context";
import { databaseError } from "../tenant/db";
import { CURRENCIES, getSettings, Settings, updateSettings } from "./settings";
import { ConfirmationFields, confirmationTokenInput, requireConfirmation } from "../security/confirm";

/**
 * Company tools: who is in the company, its settings, and a company's life (invite,
 * remove). Every tool works on the caller's OWN company, from the tenant context. No input
 * names a company or a user ID, so there is nothing to tamper with: an extra org_id
 * argument is simply dropped by the input schema.
 *
 * Membership decides which company's data a call may touch (checked in resolveTenant on
 * every request). The role decides what the call may do there: the admin tools check
 * ctx.role, which was read from D1 for THIS request, so a demotion counts at once.
 */

type Text = { type: "text"; text: string };
const text = (t: string): Text => ({ type: "text", text: t });

/** A clear, recoverable 403 for a member who calls an admin tool. */
function adminOnly(ctx: TenantContext, action: string) {
  if (ctx.role === "admin") return null;
  return {
    isError: true,
    content: [
      text(
        `403 Forbidden: only company admins can ${action}, and your role in this company is member. Ask a company admin to do it, or to make you an admin.`,
      ),
    ],
  };
}

const Member = z.object({
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string().describe("When they joined the company (ISO 8601)."),
});

const email = z.string().trim().toLowerCase().email("Give a full email address.").max(254);

/** Invitations last a week; after that the admin sends a new one. */
const INVITATION_DAYS = 7;

export function registerCompanyTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the one this connection works in. A connection works in exactly one company, chosen when the user connected; no tool can switch it. To work in another company, the user disconnects and reconnects the server, then picks that company on the sign-in page.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
        current_tier: z.enum(["shared", "dedicated"]).describe("Where the current company's data is kept."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { results } = await env.AUTH_DB.prepare(
        `SELECT o.id AS id, o.name AS name, m.role AS role
           FROM member m JOIN organization o ON o.id = m.organizationId
          WHERE m.userId = ?
          ORDER BY o.name`,
      )
        .bind(ctx.userId)
        .all<{ id: string; name: string; role: string }>();
      // IDs stay on the server: the model gets names, roles and which one is current.
      const companies = results.map((r) => ({ name: r.name, role: toRole(r.role), current: r.id === ctx.orgId }));
      const current = companies.find((c) => c.current);
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
      const t =
        `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n\n` +
        `This connection works in ${current?.name ?? "one company"} only. ` +
        // Said in the text too, not only in structuredContent: a model often answers from the text.
        (ctx.tier === "dedicated"
          ? "Its data is kept in its own dedicated database (enterprise tier). "
          : "Its data is kept in the shared database, kept apart from other companies by row-level security (shared tier). ") +
        (companies.length > 1
          ? "To work in another one, disconnect and reconnect this server, then choose that company on the sign-in page."
          : "");
      return { content: [text(t.trim())], structuredContent: { companies, current_tier: ctx.tier } };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company with their role (admin or member). Only company admins may use it; for anyone else it returns a 403 Forbidden error. Use it when an admin asks who is in their company or who the admins are.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(Member) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const refused = adminOnly(ctx, "list company members");
      if (refused) return refused;
      const members = await listMembers(ctx);
      const t =
        `Your company has ${members.length} member(s):\n` + members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");
      return { content: [text(t)], structuredContent: { members } };
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Returns the signed-in user's company settings: the currency amounts are reported in, the month the fiscal year starts (7 = July, Pakistan's default) and the order total that counts as a large sale. Any member may read them. Use it before answering questions that depend on the fiscal year or what counts as a large sale.",
      inputSchema: z.object({}),
      outputSchema: Settings,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await getSettings(ctx);
        return { content: [text(describeSettings(settings))], structuredContent: settings };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Changes one or more of the company's settings: currency, fiscal_year_start_month (1 to 12) sales_threshold (the order total that counts as a large sale) and monthly_sales_target (when a month's sales reach it, the sales.threshold_reached event fires, once that month). Only company admins may use it; members get a 403 Forbidden error. Give only the settings to change; the others keep their values. Confirm the new values with the user before calling it.",
      inputSchema: z
        .object({
          currency: z.enum(CURRENCIES).optional().describe("The currency amounts are reported in."),
          fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("1 = January ... 12 = December."),
          sales_threshold: z.number().min(0).max(100_000_000).optional().describe("Order total, in the company's currency."),
          monthly_sales_target: z.number().min(1).max(1_000_000_000).optional().describe("Monthly sales total that fires sales.threshold_reached, in the company's currency."),
        })
        .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined || v.monthly_sales_target !== undefined, {
          message: "Give at least one setting to change.",
        }),
      outputSchema: Settings,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      // Step 11: every write tool checks the caller's rate limit first.
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = adminOnly(ctx, "change company settings");
      if (refused) return refused;
      try {
        const settings = await updateSettings(ctx, change);
        return { content: [text(`Saved. ${describeSettings(settings)}`)], structuredContent: settings };
      } catch (error) {
        return databaseError(error);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invites someone to the signed-in user's company by email, as a member or an admin, and returns an invitation link that lasts 7 days. Only company admins may use it. The server sends no email: give the link to the admin to share with the person. The person opens it, signs in (or creates an account) with that exact email address, and accepts. The address must be verified first.",
      inputSchema: z.object({
        email: email.describe("The invitee's email address. They must sign in with exactly this address."),
        role: z.enum(["member", "admin"]).default("member").describe("Their role once they accept. Default: member."),
      }),
      outputSchema: z.object({ email: z.string(), role: z.enum(["member", "admin"]), invitation_link: z.string(), expires_at: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ email, role }) => {
      // Step 11: every write tool checks the caller's rate limit first.
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = adminOnly(ctx, "invite people to the company");
      if (refused) return refused;

      const existing = await env.AUTH_DB.prepare(
        `SELECT 1 FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND lower(u.email) = ?`,
      )
        .bind(ctx.orgId, email)
        .first();
      if (existing) {
        return { isError: true, content: [text(`${email} is already a member of this company, so no invitation was created.`)] };
      }

      // The organization plugin's own endpoint needs a signed-in browser session, not the
      // connector's OAuth token, so we write the same row through Better Auth's adapter,
      // after checking the admin role ourselves. Its ID is random, so a link can't be guessed.
      const { adapter } = await auth.$context;
      const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
      const invitation = await adapter.create<{ id: string }>({
        model: "invitation",
        data: { organizationId: ctx.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
      });
      const link = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      const t =
        `Invitation created for ${email} as ${role}. It expires on ${expiresAt.toISOString().slice(0, 10)}.\n` +
        `This server sends no email, so share this link with them yourself: ${link}\n` +
        `They must sign in with ${email}, and that address must be verified before they can accept.`;
      return {
        content: [text(t)],
        structuredContent: { email, role, invitation_link: link, expires_at: expiresAt.toISOString() },
      };
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Removes a person from the signed-in user's company by email. They lose access on their very next request, including any connection they already have. Only company admins may use it. You can't remove yourself, so a company always keeps at least one admin. This can't be undone (they would need a new invitation), so confirm the email address with the user before calling it.",
      inputSchema: z.object({ email: email.describe("The email address of the member to remove."), confirmation_token: confirmationTokenInput }),
      outputSchema: z.object({ removed: z.string().optional(), members_left: z.number().int().optional(), ...ConfirmationFields }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, request) => {
      const { email } = args;
      // Step 11: every write tool checks the caller's rate limit first.
      const limited = await checkWriteLimit(ctx);
      if (limited) return limited;
      const refused = adminOnly(ctx, "remove people from the company");
      if (refused) return refused;

      const target = await env.AUTH_DB.prepare(
        `SELECT m.id AS memberId, m.userId AS userId, m.role AS role
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ? AND lower(u.email) = ?`,
      )
        .bind(ctx.orgId, email)
        .first<{ memberId: string; userId: string; role: string }>();
      if (!target) {
        return { isError: true, content: [text(`No member of this company has the email ${email}. Check the address with list_company_members.`)] };
      }
      if (target.userId === ctx.userId) {
        return { isError: true, content: [text("You can't remove yourself. Ask another admin to do it.")] };
      }
      // Step 16: removing someone can't be undone, so the admin types their email to confirm.
      const ask = await requireConfirmation(ctx, request, {
        tool: "remove_member",
        args,
        word: email,
        summary: `This removes ${email} (${toRole(target.role)}) from the company; they lose access on their next request and would need a new invitation.`,
      });
      if (ask) return ask;
      // No "last admin" check is needed: the caller is an admin and can't remove
      // themself, so the company always keeps at least one admin.
      const members = await listMembers(ctx);

      const { adapter } = await auth.$context;
      // Scoped by member ID AND company, so this can only ever delete a row in this company.
      await adapter.delete({
        model: "member",
        where: [
          { field: "id", value: target.memberId },
          { field: "organizationId", value: ctx.orgId },
        ],
      });
      const left = members.length - 1;
      return {
        content: [text(`Removed ${email} from the company. They lose access on their next request. ${left} member(s) left.`)],
        structuredContent: { removed: email, members_left: left },
      };
    },
  );
}

async function listMembers(ctx: TenantContext) {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS createdAt
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY m.createdAt`,
  )
    .bind(ctx.orgId)
    .all<{ name: string; email: string; role: string; createdAt: string | number }>();
  return results.map((r) => ({ name: r.name, email: r.email, role: toRole(r.role), joinedAt: new Date(r.createdAt).toISOString() }));
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function describeSettings(s: Settings): string {
  return (
    `Currency: ${s.currency}. Fiscal year starts in ${MONTHS[s.fiscal_year_start_month - 1]}. ` +
    `Orders of ${s.currency} ${s.sales_threshold.toLocaleString("en-US")} or more count as large sales. ` +
    `The monthly sales target is ${s.currency} ${s.monthly_sales_target.toLocaleString("en-US")}.` +
    (s.updated_at ? ` Last changed ${s.updated_at.slice(0, 10)}.` : " These are the defaults: no admin has changed them yet.")
  );
}
