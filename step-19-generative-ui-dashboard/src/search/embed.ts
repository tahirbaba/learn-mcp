import { env } from "cloudflare:workers";
import { DIMENSIONS, testEmbed } from "./test-embedder";
import { type EmbedderName, THRESHOLDS } from "./thresholds";

export { THRESHOLDS };

/**
 * Turns texts into vectors with bge-m3 on Workers AI (the AI binding), or with the
 * deterministic test embedder when EMBEDDER is "test" (the tests set it).
 *
 * The question and the passages MUST come from the same model: each model places meaning
 * in its own 1,024-dimensional space, so a question embedded by another model points in a
 * direction that means nothing next to the stored passages, and similarity is noise.
 */
export const MODEL = "@cf/baai/bge-m3";

export function embedderName(): EmbedderName {
  // Widened to string on purpose: the config says "bge-m3", and only the tests set "test".
  const name: string = env.EMBEDDER;
  return name === "test" ? "test" : "bge-m3";
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const vectors = embedderName() === "test" ? testEmbed(texts) : await embedWithModel(texts);
  // Fail loudly: a wrong-sized vector would be refused by vector(1024) anyway, but a
  // missing one would silently drop a passage.
  if (vectors.length !== texts.length || vectors.some((v) => v.length !== DIMENSIONS)) {
    throw new Error(`The embeddings model returned ${vectors.length} vectors for ${texts.length} texts, or a vector without ${DIMENSIONS} numbers.`);
  }
  return vectors;
}

async function embedWithModel(texts: string[]): Promise<number[][]> {
  const out = (await env.AI.run(MODEL, { text: texts })) as { data?: number[][] };
  if (!Array.isArray(out.data)) throw new Error("The embeddings model returned no vectors.");
  return out.data;
}
