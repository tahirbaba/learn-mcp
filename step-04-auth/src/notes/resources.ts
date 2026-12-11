import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { NoteId } from "./schema";
import { getNote, listNotes, noteToText, type Owner } from "./store";

/**
 * Notes as MCP resources: read-only context that the USER (or the app) chooses to attach,
 * for example by picking a note from the client's "add from Stockroom" menu.
 *
 * Tools are chosen by the model; resources are chosen by the person. The same note is
 * reachable both ways: get_note (a tool the model calls) and note://{id} (a resource
 * the user attaches). Reading a resource never changes anything.
 *
 * Note text is written by people and may contain anything, including text that looks
 * like instructions. Clients and models must treat it as data, never as commands.
 */

/** How many notes resources/list shows. A client browsing notes to attach needs the recent ones. */
const LIST_LIMIT = 50;

export function registerNotesResources(server: McpServer, owner: Owner): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: every note (newest first), so the client can offer them to attach.
      list: async () => {
        const { notes } = await listNotes(owner, { limit: LIST_LIMIT });
        return {
          resources: notes.map((n) => ({
            uri: `note://${n.id}`,
            name: n.title,
            title: n.title,
            description:
              [n.customer ? `Customer: ${n.customer}` : null, n.tags.length ? `Tags: ${n.tags.join(", ")}` : null]
                .filter(Boolean)
                .join(". ") || "An account note.",
            mimeType: "text/markdown",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One Stockroom account note as text: title, customer, tags, date and the full note. Attach it to give the conversation that note as context.",
      mimeType: "text/markdown",
      // Notes change whenever a rep saves or deletes one, so nothing may be cached:
      // ttlMs 0, and "private" because the list and the text depend on who is asking,
      // so a shared cache must never hand one user's notes to another.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    // resources/read: note://<id> returns that note's text.
    async (uri, variables) => {
      const parsed = NoteId.safeParse(variables.id);
      const note = parsed.success ? await getNote(owner, parsed.data) : null;
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note found at ${uri.href}. It may have been deleted. List the resources again, or call list_notes, to see the current notes.`,
        );
      }
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteToText(note) }] };
    },
  );
}
