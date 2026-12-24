/**
 * npm run db:connector-password -- <dev|prod|staging>
 * Sets the password of stockroom_connector (created without one by migration 0006) from
 * CONNECTOR_PASSWORD in .dev.vars. The password never appears in a committed file, in
 * this script's output or in a chat: you generate it into .dev.vars yourself.
 * A role belongs to the whole Neon branch, so one password covers both tenant databases.
 */
import pg from "pg";
import { ownerUrl } from "./target.ts";

const { url } = ownerUrl("npm run db:connector-password -- <dev|prod|staging>");
const password = process.env.CONNECTOR_PASSWORD;
if (!password || password.length < 24) {
  console.error("CONNECTOR_PASSWORD in .dev.vars must be at least 24 characters (see .dev.vars.example).");
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  // ALTER ROLE can't take a $1 parameter, so the value is quoted safely by pg instead.
  await client.query(`ALTER ROLE stockroom_connector WITH PASSWORD ${client.escapeLiteral(password)}`);
  console.log("stockroom_connector's password is set. It stays only in .dev.vars (and .env for npm run dev), never in a committed file.");
} finally {
  await client.end();
}
