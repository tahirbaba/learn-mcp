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
  let enterpriseConnectorUrl = connectorUrl;
  let enterpriseOwnerUrl = "";
  if (ownerUrl) {
    const url = new URL(ownerUrl);
    // Step 7: a second, "dedicated" test database next to the first, for the enterprise
    // tier. global-setup creates and migrates it.
    const enterprise = new URL(ownerUrl);
    enterprise.pathname = `${url.pathname}_enterprise`;
    enterpriseOwnerUrl = enterprise.toString();
    process.env.TEST_ENTERPRISE_DATABASE_URL = enterpriseOwnerUrl;
    for (const u of [url, enterprise]) {
      u.username = "stockroom_connector";
      u.password = process.env.TEST_CONNECTOR_PASSWORD;
    }
    connectorUrl = url.toString();
    enterpriseConnectorUrl = enterprise.toString();
  }

  return {
    plugins: [
      cloudflareTest({
        config: true,
        // No remote bindings: the AI binding would otherwise need a Cloudflare login and
        // the network. Tests embed with the deterministic test embedder instead.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests run against http://localhost, so tokens are issued for http://localhost/mcp.
            BETTER_AUTH_URL: "http://localhost",
            // The deterministic test embedder (src/search/test-embedder.ts), not bge-m3.
            EMBEDDER: "test",
            BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-for-better-auth-0123456789",
            // The owner's URL, for test setup and checks the tools don't expose. Never the Worker's.
            TEST_OWNER_URL: ownerUrl,
            TEST_ENTERPRISE_OWNER_URL: enterpriseOwnerUrl,
            // Step 20: Stripe in test mode. The tests never reach Stripe: they stub fetch.
            STRIPE_SECRET_KEY: "sk_test_for_tests_only",
            STRIPE_WEBHOOK_SECRET: "whsec_test_secret_for_tests_only",
          },
          // Replace the real Hyperdrive bindings: the throwaway test databases, as the connector.
          hyperdrives: { HYPERDRIVE: connectorUrl, HYPERDRIVE_ENTERPRISE: enterpriseConnectorUrl },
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
