import type { Client } from "pg";
import { type Passage, toVector } from "./policy.ts";
import { SEARCH_SQL } from "./queries.ts";

/**
 * Writing passages, shared by the add_policy_document tool (in the Worker) and the
 * npm run embed script (in Node). `db` must already be inside a transaction with the
 * company set (forTenant in the Worker; the script does the same by hand), so row-level
 * security checks every row written here.
 */
type Db = Pick<Client, "query">;

export async function replaceDocument(
  db: Db,
  doc: { orgId: string; documentId: string; title: string; updatedBy: string },
  passages: Passage[],
  embeddings: number[][],
): Promise<number> {
  if (embeddings.length !== passages.length) throw new Error("One embedding per passage is needed.");
  await db.query(SEARCH_SQL.UPSERT_DOCUMENT, [doc.orgId, doc.documentId, doc.title, doc.updatedBy]);
  await db.query(SEARCH_SQL.DELETE_PASSAGES, [doc.orgId, doc.documentId]);
  await db.query(SEARCH_SQL.INSERT_PASSAGES, [
    doc.orgId,
    doc.documentId,
    passages.map((p) => p.line),
    passages.map((p) => p.content),
    embeddings.map(toVector),
  ]);
  return passages.length;
}
