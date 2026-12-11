import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using cloudflare.config.ts.
// The Postgres test database is rebuilt by test/global-setup.ts (in Node).
// The D1 migrations are read here (in Node) and applied inside the runtime by test/setup.ts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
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
            // The Worker talks to the throwaway test database, never your Neon branch.
            DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
          },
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
