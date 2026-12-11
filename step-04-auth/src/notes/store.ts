import { env } from "cloudflare:workers";
import { Note, type NoteSummary } from "./schema";

/**
 * Notes storage in Workers KV.
 *
 * Why not memory: Cloudflare runs many copies (isolates) of this Worker around
 * the world and recycles them at any time. A note kept in a variable would be
 * lost on the next deploy or restart, and a later call that lands on another
 * copy would never see it. KV is shared by every copy.
 *
 * KV is eventually consistent: a change can take up to a minute to reach other
 * regions. That is fine for notes. Business data moves to Postgres in step 5.
 *
 * Step 4 adds sign-in and prefixes every key with the company and user
 * (org:<orgId>:user:<userId>:note:<id>); for now every note shares one prefix.
 *
 * Step 3: each note also has tags, so summarize_notes can focus on one tag.
 */
const PREFIX = "note:";

/** Stored as KV metadata, so list_notes can show each note without reading it in full. */
type NoteMetadata = Pick<NoteSummary, "title" | "customer" | "tags" | "createdAt">;

function key(id: string): string {
  return `${PREFIX}${id}`;
}

export async function createNote(input: {
  title: string;
  body: string;
  customer?: string;
  tags?: string[];
}): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    customer: input.customer ?? null,
    // Duplicates are dropped, so ['pricing', 'pricing'] is stored once.
    tags: [...new Set(input.tags ?? [])],
    createdAt: new Date().toISOString(),
  };
  const metadata: NoteMetadata = {
    title: note.title,
    customer: note.customer,
    tags: note.tags,
    createdAt: note.createdAt,
  };
  await env.NOTES.put(key(note.id), JSON.stringify(note), { metadata });
  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(key(id), "json");
  // Validate what comes back from storage too, so a damaged record fails clearly.
  return raw === null ? null : Note.parse(raw);
}

/** Returns true if the note existed and was deleted. */
export async function deleteNote(id: string): Promise<boolean> {
  if ((await env.NOTES.get(key(id))) === null) return false;
  await env.NOTES.delete(key(id));
  return true;
}

/**
 * Lists notes, newest first within the page returned, optionally for one customer or tag.
 * KV lists keys in key order, not by date, and can only filter by key prefix,
 * so the customer and tag filters are applied to each page's metadata here.
 */
export async function listNotes(options: {
  customer?: string;
  tag?: string;
  limit: number;
  cursor?: string;
}): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  const wanted = options.customer?.toLowerCase();
  const tag = options.tag?.toLowerCase();
  const notes: NoteSummary[] = [];
  let cursor = options.cursor;

  // Read pages until we have enough matches or run out of keys. Each page asks only for
  // the number of notes still needed, so a page never holds more than we return and
  // the cursor never skips a note. Ten pages bounds the work for a narrow customer filter.
  for (let page = 0; page < 10; page++) {
    const result = await env.NOTES.list<NoteMetadata>({
      prefix: PREFIX,
      cursor,
      limit: options.limit - notes.length,
    });
    for (const k of result.keys) {
      const meta = k.metadata;
      if (!meta) continue;
      if (wanted && meta.customer?.toLowerCase() !== wanted) continue;
      if (tag && !meta.tags.includes(tag)) continue;
      notes.push({ id: k.name.slice(PREFIX.length), ...meta });
    }
    cursor = result.list_complete ? undefined : result.cursor;
    if (!cursor || notes.length >= options.limit) break;
  }

  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, nextCursor: cursor ?? null };
}

/**
 * The plain-text form of a note, used by get_note and by the note://{id} resource,
 * so the model sees the same text whichever way it reads a note.
 */
export function noteToText(note: Note): string {
  const lines = [`# ${note.title}`, `Customer: ${note.customer ?? "none"}`];
  if (note.tags.length) lines.push(`Tags: ${note.tags.join(", ")}`);
  lines.push(`Created: ${note.createdAt}`, "", note.body);
  return lines.join("\n");
}
