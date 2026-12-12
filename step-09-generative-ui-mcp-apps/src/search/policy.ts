/**
 * Splitting a policy document into passages: ONE PASSAGE PER NUMBERED RULE (book lesson
 * 19.13). A rule is the unit a user asks about and the unit we cite ("Discounts, rule 3"),
 * so it is also the unit we embed. A whole page as one vector would blur several rules
 * into one direction, and a citation could only point at the page.
 *
 * Pure TypeScript, shared by the add_policy_document tool and the npm run embed script.
 */
export type Passage = { line: number; content: string };

export const LIMITS = { rules: 50, ruleChars: 1000, documentChars: 20_000 } as const;

/**
 * "1. New customers may get at most 10% off." -> { line: 1, content: "New customers ..." }
 * Lines that aren't numbered rules (a title, blank lines) are skipped. A rule may continue
 * on the next lines until the next number.
 */
export function splitIntoRules(text: string): Passage[] {
  if (text.length > LIMITS.documentChars) {
    throw new Error(`The document is too long (${text.length} characters; the limit is ${LIMITS.documentChars}). Split it into smaller documents.`);
  }
  const rules: Passage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const numbered = /^(\d{1,3})[.)]\s+(.+)$/.exec(line);
    if (numbered) {
      rules.push({ line: Number(numbered[1]), content: numbered[2]!.trim() });
    } else if (line && !line.startsWith("#") && rules.length > 0) {
      const last = rules[rules.length - 1]!;
      last.content = `${last.content} ${line}`;
    }
  }
  if (rules.length === 0) throw new Error("No numbered rules found. Write each rule on its own line, starting with its number: \"1. ...\".");
  if (rules.length > LIMITS.rules) throw new Error(`Too many rules (${rules.length}; the limit is ${LIMITS.rules}).`);
  const seen = new Set<number>();
  for (const r of rules) {
    if (seen.has(r.line)) throw new Error(`Rule ${r.line} appears twice. Number each rule once.`);
    seen.add(r.line);
    if (r.content.length > LIMITS.ruleChars) throw new Error(`Rule ${r.line} is too long (limit ${LIMITS.ruleChars} characters).`);
  }
  return rules;
}

/** The text that gets embedded: the document's title gives each rule its context. */
export const passageText = (title: string, content: string) => `${title}: ${content}`;

/** pgvector's text form of a vector: "[0.1,0.2,...]". Passed as a $n parameter, never inlined. */
export const toVector = (v: number[]) => `[${v.join(",")}]`;
