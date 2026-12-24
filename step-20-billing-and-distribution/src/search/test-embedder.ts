/**
 * A deterministic stand-in for bge-m3, for unit tests and CI: no network, no Cloudflare
 * login, and the same text always gives the same 1,024 numbers.
 *
 * It is a "bag of words": each word (lower-cased, with a plain English ending trimmed) is
 * hashed to one of the 1,024 positions, and the vector is scaled to length 1. Two texts
 * that share words point in similar directions; texts with no words in common score 0.
 * So it is good enough to test the plumbing (ranking, the company filter, citations,
 * abstaining), but it knows nothing about MEANING: "refund" and "money back" share no
 * words, so it can't match them. The measured run uses the real model.
 *
 * Pure TypeScript with no Worker imports, so the Node scripts can use it too.
 */
export const DIMENSIONS = 1024;

/** Words that carry no meaning for search. */
const STOP = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its me my no not of on or our so than that the this to up was we what when which who will with you your".split(" "),
);

export function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9%]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, "") || w);
}

/** FNV-1a: a small, fast, stable string hash. */
function hash(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function testEmbed(texts: string[]): number[][] {
  return texts.map((text) => {
    const v = new Array<number>(DIMENSIONS).fill(0);
    for (const w of words(text)) v[hash(w) % DIMENSIONS] += 1;
    const length = Math.hypot(...v);
    // An empty text (only stop words) can't be scaled; it stays all zeros, which pgvector's
    // cosine distance treats as "no direction" (NaN), so give it one tiny fixed direction.
    if (length === 0) {
      v[0] = 1;
      return v;
    }
    return v.map((x) => x / length);
  });
}

/** Cosine similarity of two vectors already scaled to length 1. */
export function similarity(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}
