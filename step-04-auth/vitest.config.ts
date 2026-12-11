import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using cloudflare.config.ts.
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
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"] },
  };
});
