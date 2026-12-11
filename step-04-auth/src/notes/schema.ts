import { z } from "zod";

/**
 * One place for every notes schema. Each Zod schema gives the TypeScript type,
 * the runtime check and the JSON Schema the model reads, so they can never drift apart.
 */

export const NoteId = z
  .uuid("A note ID is a UUID, such as 3f2b6c1e-8a4d-4f7a-9c2e-1b5d7e9f0a12. Call list_notes to find it.")
  .describe("The note's ID, as returned by list_notes or create_note.");

export const Title = z
  .string()
  .trim()
  .min(1, "The title cannot be empty.")
  .max(120, "The title must be 120 characters or fewer.")
  .describe("A short headline, for example 'Call with Ali: price list'.");

export const Body = z
  .string()
  .trim()
  .min(1, "The note text cannot be empty.")
  .max(4000, "The note text must be 4,000 characters or fewer.")
  .describe("The full note: what happened and what to do next.");

export const Customer = z
  .string()
  .trim()
  .min(1)
  .max(120, "The customer name must be 120 characters or fewer.")
  .describe("The customer account the note is about, for example 'Karachi Foods'.");

export const Tag = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,29}$/,
    "A tag is one word of up to 30 letters, numbers or hyphens, for example 'follow-up' or 'pricing'.",
  )
  .describe("A one-word label for grouping notes, for example 'follow-up', 'pricing' or 'complaint'.");

export const Tags = z
  .array(Tag)
  .max(5, "A note can have at most 5 tags.")
  .describe("Up to 5 one-word labels, for example ['follow-up', 'pricing'].");

/** A note as it is stored in KV and returned to the model. */
export const Note = z.object({
  id: NoteId,
  title: z.string(),
  body: z.string(),
  customer: z.string().nullable().describe("The customer account, or null if the note has none."),
  tags: z.array(z.string()).describe("The note's tags, possibly empty."),
  createdAt: z.iso.datetime().describe("When the note was created (ISO 8601, UTC)."),
});
export type Note = z.infer<typeof Note>;

/** The short form list_notes returns, so a long list stays small in the model's context. */
export const NoteSummary = Note.pick({ id: true, title: true, customer: true, tags: true, createdAt: true });
export type NoteSummary = z.infer<typeof NoteSummary>;
