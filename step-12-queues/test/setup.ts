import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Create the auth tables in the test D1 database before the tests run.
// applyD1Migrations skips migrations that are already applied, so this is safe to repeat.
await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
