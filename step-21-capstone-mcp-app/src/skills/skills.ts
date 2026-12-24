/**
 * Skills over MCP (step 10), with the SDK's extension (@modelcontextprotocol/server/ext/skills).
 *
 * The SDK handles the protocol: it declares the io.modelcontextprotocol/skills capability,
 * answers skills/list and skills/get, serves each file through resources/read on the
 * skill:// template, and checks every file against the digests it published.
 *
 * What we decide here:
 * - WHICH skills this caller sees: the shared weekly-reorder-review, plus the
 *   company-playbook built for the caller's company (from the tenant context, never input).
 * - The CACHE SCOPE: private, because the list and the playbook depend on the caller.
 *   No shared cache may hand one company's playbook to another.
 *
 * One extension per request, attached to that request's server, like the tools.
 */
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { TenantContext } from "../tenant/context";
import weeklyReorderReview from "./weekly-reorder-review/SKILL.md?raw";
import { playbookLoader, renderPlaybook } from "./playbook";

const BASE = "skill://";
export const SKILL_URIS = {
  weeklyReorderReview: `${BASE}stockroom/weekly-reorder-review/SKILL.md`,
  companyPlaybook: `${BASE}stockroom/company-playbook/SKILL.md`,
} as const;

type Built = { skill: Skill; text: string };

export function skillsFor(ctx: TenantContext): SkillsExtension {
  const loadPlaybook = playbookLoader(ctx);
  let shared: Promise<Built> | undefined;
  let playbook: Promise<Built> | undefined;

  // The shared skill is the same text for everyone and holds no company's data.
  const sharedSkill = () =>
    (shared ??= skillEntry("stockroom/weekly-reorder-review", { "SKILL.md": weeklyReorderReview }, { baseUri: BASE }).then((skill) => ({
      skill,
      text: weeklyReorderReview,
    })));
  // The playbook is rendered from this company's row; its digest changes when the row does,
  // so a client sees new content and asks for approval again.
  const companySkill = () =>
    (playbook ??= loadPlaybook().then(async (p) => {
      const text = renderPlaybook(p);
      return { skill: await skillEntry("stockroom/company-playbook", { "SKILL.md": text }, { baseUri: BASE }), text };
    }));

  const byUri = async (uri: string): Promise<Built | undefined> => {
    if (uri === SKILL_URIS.weeklyReorderReview) return sharedSkill();
    if (uri === SKILL_URIS.companyPlaybook) return companySkill();
    return undefined;
  };

  const source: SkillSource = {
    async list() {
      return { skills: [(await sharedSkill()).skill, (await companySkill()).skill] };
    },
    async get(uri) {
      return (await byUri(uri))?.skill;
    },
    async read(uri) {
      const built = await byUri(uri);
      return built ? { text: built.text, mimeType: "text/markdown" } : undefined;
    },
  };

  return new SkillsExtension({ source, baseUri: BASE, cacheHint: { ttlMs: 0, cacheScope: "private" } });
}
