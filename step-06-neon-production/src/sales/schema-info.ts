import type { Db } from "../db/tenant";

/** The business tables describe_schema reports, in the order a reader should meet them. */
export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export type TableInfo = {
  table: string;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { name: string; definition: string }[];
};

/** Catalog queries: structure only, no business rows, so no company filter. $1 is the table list. */
export const SCHEMA_SQL = {
  COLUMNS: `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1::text[])
      ORDER BY table_name, ordinal_position`,
  CONSTRAINTS: `SELECT c.conrelid::regclass::text AS table_name, c.conname AS name, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
      WHERE c.connamespace = 'public'::regnamespace AND c.conrelid::regclass::text = ANY($1::text[])
      ORDER BY c.contype DESC, c.conname`,
} as const;

/** Reads the live schema from Postgres's catalog, so the answer always matches the database. */
export async function describeSchema(client: Db): Promise<TableInfo[]> {
  const columns = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    SCHEMA_SQL.COLUMNS,
    [BUSINESS_TABLES],
  );
  const constraints = await client.query<{ table_name: string; name: string; definition: string }>(
    SCHEMA_SQL.CONSTRAINTS,
    [BUSINESS_TABLES],
  );
  return BUSINESS_TABLES.map((table) => ({
    table,
    columns: columns.rows
      .filter((c) => c.table_name === table)
      .map((c) => ({ name: c.column_name, type: c.data_type, nullable: c.is_nullable === "YES" })),
    constraints: constraints.rows.filter((c) => c.table_name === table).map(({ name, definition }) => ({ name, definition })),
  }));
}
