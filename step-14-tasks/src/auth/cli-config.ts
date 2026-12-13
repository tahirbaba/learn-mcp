/**
 * Used only by Better Auth's CLI (`npm run auth:generate`) to write the D1 schema
 * migration. It is never deployed.
 *
 * The schema depends on the plugins, so this file must use the SAME plugins as
 * src/auth/auth.ts. The values here are placeholders: only the shape matters.
 * An empty in-memory SQLite database tells the CLI to write the full schema for SQLite,
 * which is what D1 runs.
 */
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { DatabaseSync } from "node:sqlite";

export const auth = betterAuth({
  baseURL: "http://localhost:5173",
  secret: "placeholder-only-used-to-generate-the-schema-000000",
  database: new DatabaseSync(":memory:"),
  emailAndPassword: { enabled: true },
  plugins: [
    organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),
    jwt(),
    mcp({ resource: "http://localhost:5173/mcp", loginPage: "/login", consentPage: "/consent" }),
    cimd({ fetchClientMetadataResource: fetch, metadataProfile: "mcp-2026-07-28" }),
  ],
});
