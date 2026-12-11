import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Identity } from "../auth/identity";

/**
 * Company tools. list_company_members shows a role check at work: only a company
 * admin may list who is in the company. The company is always the caller's own,
 * from the verified token, so there is no company ID argument to tamper with.
 */

const Member = z.object({
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string().describe("When they joined the company (ISO 8601)."),
});

export function registerCompanyTools(server: McpServer, identity: Identity): void {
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
      // The role was looked up in D1 for THIS request, so a demotion counts at once.
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: "403 Forbidden: only company admins can list company members, and your role in this company is member. Ask a company admin if you need the member list.",
            },
          ],
        };
      }

      const { results } = await env.AUTH_DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS createdAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt`,
      )
        .bind(identity.orgId)
        .all<{ name: string; email: string; role: string; createdAt: string | number }>();

      const members = results.map((r) => ({
        name: r.name,
        email: r.email,
        role: /owner|admin/.test(r.role) ? ("admin" as const) : ("member" as const),
        joinedAt: new Date(r.createdAt).toISOString(),
      }));
      const text =
        `Your company has ${members.length} member(s):\n` +
        members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { members } };
    },
  );
}
