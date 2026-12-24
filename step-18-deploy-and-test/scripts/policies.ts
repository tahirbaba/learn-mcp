import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Passage, splitIntoRules } from "../src/search/policy.ts";

/**
 * Reads one company's policy documents from policies/<set>/*.md: the file name is the
 * document_id, the "# " line is the title, and each numbered line is one rule.
 */
export type PolicyDocument = { documentId: string; title: string; passages: Passage[] };

export const POLICY_SETS = ["company-a", "company-b"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export function loadPolicies(set: PolicySet): PolicyDocument[] {
  const dir = fileURLToPath(new URL(`../policies/${set}`, import.meta.url).href);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? basename(file, ".md");
      return { documentId: basename(file, ".md"), title, passages: splitIntoRules(text) };
    });
}
