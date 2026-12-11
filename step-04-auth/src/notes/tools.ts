import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Body, Customer, Note, NoteId, NoteSummary, Tag, Tags, Title } from "./schema";
import { createNote, deleteNote, getNote, listNotes, noteToText } from "./store";

/**
 * The notes toolset for Stockroom's sales reps.
 *
 * Design rules used here (book lessons 17.2 and 17.3):
 * - Names are verb_noun, so the model can tell the four apart at a glance.
 * - Each description says what the tool does AND when to use it (or not).
 * - Inputs are tight: required fields, length limits, a UUID for IDs.
 * - Every result has structured content plus a one-line text summary.
 * - Annotations tell the host which tools are safe and which need care.
 * - Errors say what went wrong and what to call next, instead of throwing.
 */

/** A recoverable error: the model reads the text and can try again correctly. */
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

const notFound = (id: string) =>
  toolError(
    `No note found with ID ${id}. It may have been deleted, or the ID may be mistyped. Call list_notes to see the current notes and their IDs.`,
  );

/**
 * onNotesChanged is called after a note is created or deleted, so the server can tell
 * listening clients that the list of note resources changed (see src/index.ts).
 */
export function registerNotesTools(server: McpServer, onNotesChanged: () => void): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the sales rep's account notes, newest first, showing each note's ID, title, customer and tags but not its full text. Use this to browse notes, to find notes about one customer or with one tag, or to look up a note's ID before calling get_note or delete_note.",
      inputSchema: z.object({
        customer: Customer.optional().describe(
          "Only list notes about this customer account (case-insensitive exact match), for example 'Karachi Foods'. Leave it out to list every note.",
        ),
        tag: Tag.optional().describe(
          "Only list notes with this tag, for example 'follow-up'. Leave it out to list notes with any tag.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(1000)
          .optional()
          .describe("To get the next page, pass the nextCursor from the previous list_notes result."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary),
        nextCursor: z
          .string()
          .nullable()
          .describe("Pass this as cursor to get more notes; null when there are no more."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ customer, tag, limit, cursor }) => {
      const result = await listNotes({ customer, tag, limit, cursor });
      const scope = (customer ? ` about ${customer}` : "") + (tag ? ` tagged ${tag}` : "");
      const text =
        result.notes.length === 0
          ? `No notes${scope} yet.`
          : `Found ${result.notes.length} note(s)${scope}:\n` +
            result.notes
              .map(
                (n) =>
                  `- ${n.title}${n.customer ? ` (${n.customer})` : ""}` +
                  `${n.tags.length ? ` #${n.tags.join(" #")}` : ""} [id: ${n.id}]`,
              )
              .join("\n") +
            (result.nextCursor ? "\nMore notes are available: call list_notes with the nextCursor." : "");
      return { content: [{ type: "text", text }], structuredContent: result };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one note",
      description:
        "Returns one account note in full, including its text. Use this when the user wants to read or quote a specific note and you know its ID; if you don't, call list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: Note,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await getNote(id);
      if (!note) return notFound(id);
      return {
        content: [{ type: "text", text: noteToText(note) }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Saves a new account note, for example after a call or visit ('Called Ali at Karachi Foods, wants a price list on Friday'). Use this only when the user asks to save, record or remember something. Each call creates a separate note, so don't call it twice for the same thing.",
      inputSchema: z.object({
        title: Title,
        body: Body,
        customer: Customer.optional().describe(
          "The customer account the note is about, for example 'Karachi Foods'. Leave it out if the note is not about one customer.",
        ),
        tags: Tags.optional(),
      }),
      outputSchema: Note,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // it adds a note and never changes or removes one
        idempotentHint: false, // calling it twice saves two notes
        openWorldHint: false,
      },
    },
    async (input) => {
      const note = await createNote(input);
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" [id: ${note.id}].` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one account note. It cannot be undone. Use this only when the user clearly asks to delete or remove a specific note; confirm which note first if there is any doubt.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({
        deletedId: NoteId,
        title: z.string().describe("The title of the deleted note."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // hosts ask the user before running it
        idempotentHint: true, // deleting the same note twice leaves the same result
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const note = await getNote(id);
      if (!note || !(await deleteNote(id))) return notFound(id);
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Deleted note "${note.title}".` }],
        structuredContent: { deletedId: id, title: note.title },
      };
    },
  );
}
