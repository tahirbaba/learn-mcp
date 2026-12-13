/**
 * npm run eval:retrieval            the test embedder (no network): what CI runs
 * npm run eval:retrieval -- real    bge-m3 through `cf ai run` (your cf login)
 *
 * Measures retrieval with the fixed question set in evals/retrieval.json (book lesson
 * 19.16), for both companies' policies:
 *   - found in top three: for a question the policies answer, the expected rule is among
 *     the three closest passages AND above the threshold
 *   - correct abstentions: for a question they don't answer, the closest passage is below
 *     the threshold, so the search says "not covered"
 * It ranks by cosine similarity in memory, the same ordering pgvector's <=> gives in the
 * database, so it needs no database. It also prints a threshold sweep to help choose the
 * threshold, and fails (exit 1) if a score drops below evals/baseline.json.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { passageText } from "../src/search/policy.ts";
import { similarity, testEmbed } from "../src/search/test-embedder.ts";
import { type EmbedderName, THRESHOLDS } from "../src/search/thresholds.ts";
import { cfEmbed } from "./cf-embed.ts";
import { loadPolicies, POLICY_SETS, type PolicySet } from "./policies.ts";

type Expect = { document: string; line: number } | "abstain";
type Question = { company: PolicySet; question: string; expect: Expect };

const embedder: EmbedderName = process.argv[2] === "real" ? "bge-m3" : "test";
const embed = embedder === "test" ? testEmbed : cfEmbed;
const read = (path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url).href), "utf8"));
const { questions } = read("../evals/retrieval.json") as { questions: Question[] };
const baseline = read("../evals/baseline.json") as Record<EmbedderName, { found: number; abstained: number } | null>;

// Embed every passage of both companies, and every question.
type Indexed = { company: PolicySet; document: string; line: number; text: string; vector: number[] };
const passages: Omit<Indexed, "vector">[] = POLICY_SETS.flatMap((company) =>
  loadPolicies(company).flatMap((d) => d.passages.map((p) => ({ company, document: d.documentId, line: p.line, text: passageText(d.title, p.content) }))),
);
console.log(`embedder: ${embedder}; ${passages.length} passages, ${questions.length} questions`);
const passageVectors = embed(passages.map((p) => p.text));
const index: Indexed[] = passages.map((p, i) => ({ ...p, vector: passageVectors[i]! }));
const questionVectors = embed(questions.map((q) => q.question));

// The three closest passages of the question's OWN company, as the tool does.
const results = questions.map((q, i) => {
  const top = index
    .filter((p) => p.company === q.company)
    .map((p) => ({ document: p.document, line: p.line, similarity: similarity(questionVectors[i]!, p.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
  return { ...q, top };
});

function score(threshold: number) {
  let found = 0;
  let abstained = 0;
  for (const r of results) {
    const kept = r.top.filter((t) => t.similarity >= threshold);
    if (r.expect === "abstain") {
      if (kept.length === 0) abstained++;
    } else {
      const e = r.expect;
      if (kept.some((t) => t.document === e.document && t.line === e.line)) found++;
    }
  }
  return { found, abstained };
}

const answerable = questions.filter((q) => q.expect !== "abstain").length;
const offTopic = questions.length - answerable;
const threshold = THRESHOLDS[embedder];

console.log("\nper question (top similarity, and the rank of the expected rule):");
for (const r of results) {
  const best = r.top[0]?.similarity ?? 0;
  const e = r.expect;
  const rank = e === "abstain" ? "-" : String(r.top.findIndex((t) => t.document === e.document && t.line === e.line) + 1 || "not in top 3");
  const verdict =
    e === "abstain" ? (best < threshold ? "abstains ✓" : "answers ✗") : r.top.some((t, k) => k < 3 && t.similarity >= threshold && t.document === e.document && t.line === e.line) ? "found ✓" : "missed ✗";
  console.log(`  ${r.company} | ${best.toFixed(3)} | rank ${rank} | ${verdict} | ${r.question}`);
}

console.log("\nthreshold sweep (found in top three / correct abstentions):");
for (let t = 0.1; t <= 0.8001; t += 0.05) {
  const s = score(t);
  console.log(`  ${t.toFixed(2)}  ${s.found}/${answerable}  ${s.abstained}/${offTopic}${Math.abs(t - threshold) < 1e-9 ? "   <- the threshold in use" : ""}`);
}

const now = score(threshold);
console.log(`\nat threshold ${threshold}: found in top three ${now.found}/${answerable}, correct abstentions ${now.abstained}/${offTopic}`);
const floor = baseline[embedder];
if (floor && (now.found < floor.found || now.abstained < floor.abstained)) {
  console.error(`FAIL: below the baseline in evals/baseline.json (found ${floor.found}, abstained ${floor.abstained}).`);
  process.exit(1);
}
console.log(floor ? "OK: at or above the baseline." : "No baseline recorded for this embedder yet.");
