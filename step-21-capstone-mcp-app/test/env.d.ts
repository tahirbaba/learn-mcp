// The test-only bindings that vitest.config.ts adds.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** The test database's owner URL ("" when TEST_DATABASE_URL isn't set). */
    TEST_OWNER_URL: string;
    /** The dedicated (enterprise) test database's owner URL ("" without TEST_DATABASE_URL). */
    TEST_ENTERPRISE_OWNER_URL: string;
  }
}
