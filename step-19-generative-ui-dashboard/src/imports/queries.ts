/**
 * The imports SQL (step 12). Every query names the company as org_id = $1 (the second
 * guard after row-level security, checked by test/query-check.test.ts).
 */
export const IMPORT_SQL = {
  /** $2 import_id, $3 created_by, $4 total_rows. Does nothing if the ID is already used. */
  CREATE: `
    INSERT INTO imports (org_id, import_id, created_by, total_rows)
    SELECT $1, $2::uuid, $3, $4
     WHERE NOT EXISTS (SELECT 1 FROM imports WHERE org_id = $1 AND import_id = $2::uuid)`,

  /** The import a message belongs to: same company, same user. $2 import_id, $3 user. */
  FIND_FOR_USER: `
    SELECT import_id::text AS import_id, status, total_rows, refused_reason,
           created_at, finished_at
      FROM imports WHERE org_id = $1 AND import_id = $2::uuid AND created_by = $3`,

  /** The user's newest import. $2 user. */
  LATEST_FOR_USER: `
    SELECT import_id::text AS import_id, status, total_rows, refused_reason,
           created_at, finished_at
      FROM imports WHERE org_id = $1 AND created_by = $2
     ORDER BY created_at DESC LIMIT 1`,

  /** $2 import_id. */
  FIND: `
    SELECT import_id::text AS import_id, status, created_by
      FROM imports WHERE org_id = $1 AND import_id = $2::uuid`,

  /** Has this row been handled already (a retried message)? $2 import_id, $3 row_no. */
  ROW_EXISTS: `
    SELECT 1 FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid AND row_no = $3`,

  /**
   * $2 import_id, $3 row_no, $4 status, $5 order_ref, $6 reason. Records an outcome only
   * for a running import of this company, and only once per row (a redelivered message).
   */
  RECORD_ROW: `
    INSERT INTO import_rows (org_id, import_id, row_no, status, order_ref, reason)
    SELECT $1, $2::uuid, $3, $4, $5, $6
      FROM imports WHERE org_id = $1 AND import_id = $2::uuid AND status = 'running'
    ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,

  /** Marks the import done once every row has an outcome. $2 import_id. */
  FINISH_IF_COMPLETE: `
    UPDATE imports i SET status = 'done', finished_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status = 'running'
       AND (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2::uuid) >= i.total_rows`,

  /** $2 import_id, $3 reason. */
  REFUSE: `
    UPDATE imports SET status = 'refused', refused_reason = $3, finished_at = now()
     WHERE org_id = $1 AND import_id = $2::uuid AND status = 'running'`,

  /** $2 import_id. */
  COUNTS: `
    SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
           count(*) FILTER (WHERE status = 'failed')::int AS failed
      FROM import_rows WHERE org_id = $1 AND import_id = $2::uuid`,

  /** The first failed rows, for the status report. $2 import_id, $3 limit. */
  FAILED_ROWS: `
    SELECT row_no, reason FROM import_rows
     WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
     ORDER BY row_no LIMIT $3`,
} as const;
