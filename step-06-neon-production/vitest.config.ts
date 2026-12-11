import { randomBytes } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using cloudflare.config.ts.
// The Postgres test database is rebuilt by test/global-setup.ts (in Node), as its OWNER.
// The Worker under test reaches it the production way: through a (local) Hyperdrive
// binding, as stockroom_connector. So the tests exercise the real role and policies.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const ownerUrl = process.env.TEST_DATABASE_URL ?? "";

  // A fresh password for the test database's connector role on every run. global-setup
  // (same Node process) sets it on the role; it is never written down anywhere.
  process.env.TEST_CONNECTOR_PASSWORD ??= randomBytes(24).toString("base64url");
  let connectorUrl = "postgresql://not-configured:none@127.0.0.1:9/none";
  if (ownerUrl) {
    const url = new URL(ownerUrl);
    url.username = "stockroom_connector";
    url.password = process.env.TEST_CONNECTOR_PASSWORD;
    connectorUrl = url.toString();
  }

  return {
    plugins: [
      cloudflareTest({
        config: true,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests run against http://localhost, so tokens are issued for http://localhost/mcp.
            BETTER_AUTH_URL: "http://localhost",
            BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-for-better-auth-0123456789",
            // The owner's URL, for test setup and checks the tools don't expose. Never the Worker's.
            TEST_OWNER_URL: ownerUrl,
          },
          // Replaces the real Hyperdrive binding: the throwaway test database, as the connector.
          hyperdrives: { HYPERDRIVE: connectorUrl },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/setup.ts"],
      globalSetup: ["./test/global-setup.ts"],
      // A Neon test branch is a network round trip away (Pakistan to Singapore), and a
      // test may connect several times, so the default 5 seconds is too short.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
