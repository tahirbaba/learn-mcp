/**
 * Every search SQL statement, in one registry the query check reads (test/query-check).
 * Each one says org_id = $1, AND runs inside forTenant, so row-level security is the
 * second guard. <=> is pgvector's cosine DISTANCE (0 = same direction, 2 = opposite);
 * similarity = 1 - distance.
 */
export const SEARCH_SQL = {
  NEAREST_PASSAGES: `SELECT d.title, p.document_id, p.line, p.content,
                            1 - (p.embedding <=> $2::vector) AS similarity
                       FROM policy_passages p
                       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
                      WHERE p.org_id = $1
                      ORDER BY p.embedding <=> $2::vector
                      LIMIT 3`,
  NEAREST_PRODUCTS: `SELECT p.name, c.name AS category, p.list_price::text AS list_price, p.description,
                            1 - (p.description_embedding <=> $2::vector) AS similarity
                       FROM products p
                       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
                      WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL
                      ORDER BY p.description_embedding <=> $2::vector
                      LIMIT $3`,
  UPSERT_DOCUMENT: `INSERT INTO policy_documents AS d (org_id, document_id, title, updated_by, updated_at)
                    VALUES ($1, $2, $3, $4, now())
                    ON CONFLICT (org_id, document_id) DO UPDATE
                       SET title = EXCLUDED.title, updated_by = EXCLUDED.updated_by, updated_at = now()
                     WHERE d.org_id = $1`,
  // Replacing a document: delete its old passages, then insert the new ones (one transaction).
  DELETE_PASSAGES: `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
  // The join on the company's own document keeps the org_id = $1 filter (the query check)
  // and inserts nothing if the document isn't this company's.
  INSERT_PASSAGES: `INSERT INTO policy_passages (org_id, document_id, line, content, embedding)
                    SELECT d.org_id, d.document_id, x.line, x.content, x.embedding::vector
                      FROM policy_documents d,
                           unnest($3::int[], $4::text[], $5::text[]) AS x(line, content, embedding)
                     WHERE d.org_id = $1 AND d.document_id = $2`,
  LIST_DOCUMENTS: `SELECT d.document_id, d.title, count(p.line)::int AS rules
                     FROM policy_documents d
                     LEFT JOIN policy_passages p ON p.org_id = d.org_id AND p.document_id = d.document_id
                    WHERE d.org_id = $1
                    GROUP BY d.document_id, d.title
                    ORDER BY d.document_id`,
  PRODUCTS_TO_EMBED: `SELECT product_id::text AS product_id, name, description
                        FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id`,
  SET_PRODUCT_EMBEDDING: `UPDATE products SET description_embedding = $3::vector
                           WHERE org_id = $1 AND product_id = $2::bigint`,
} as const;
