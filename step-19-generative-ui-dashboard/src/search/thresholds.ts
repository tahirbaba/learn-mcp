/**
 * Below this cosine similarity the closest passage is "not close enough", and the search
 * abstains rather than cite a rule that doesn't answer the question (book lesson 19.15).
 * Each embedder has its own scale, so each has its own threshold. Pure TypeScript, so the
 * eval script (Node) reads the same numbers the Worker uses.
 *
 * bge-m3: chosen with `npm run eval:retrieval -- real` (see NOTES.md, "Retrieval").
 * test:   chosen with `npm run eval:retrieval` (the bag-of-words test embedder).
 */
export const THRESHOLDS = { "bge-m3": 0.5, test: 0.1 } as const;
export type EmbedderName = keyof typeof THRESHOLDS;
