/**
 * npm run db:migrate -- dev    (or: -- prod)
 * Applies db/migrations/*.sql, as the owner role, to the branch you name.
 */
import { fileURLToPath } from "node:url";
import { migrate } from "./migrate-lib.ts";
import { ownerUrl } from "./target.ts";

const { url } = ownerUrl("npm run db:migrate -- <dev|prod>");
// fileURLToPath handles Windows drive letters and spaces in folder names.
await migrate(url, fileURLToPath(new URL("../db/migrations", import.meta.url).href));
