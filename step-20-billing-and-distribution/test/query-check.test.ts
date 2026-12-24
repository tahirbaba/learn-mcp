/// <reference types="vite/client" />
import { describe, expect, it } from "vitest";
import { ORDERS_SQL } from "../src/orders/queries";
import { COMPARE_SQL } from "../src/sales/compare";
import { LATEST_YEAR_SQL, QUESTIONS } from "../src/sales/questions";
import { SCHEMA_SQL } from "../src/sales/schema-info";
import { SETTINGS_SQL } from "../src/company/settings";
import { SEARCH_SQL } from "../src/search/queries";
import { PLAYBOOK_SQL } from "../src/skills/playbook";
import { IMPORT_SQL } from "../src/imports/queries";
import { REPORT_SQL } from "../src/reports/queries";
import { EVENTS_SQL } from "../src/events/queries";
import { BILLING_SQL } from "../src/billing/queries";

/**
 * The query check: the guard for the bug the data matrix CAN'T see.
 *
 * A business query that forgets `org_id = $1` still returns only the right company's
 * rows today, because row-level security hides the rest, so no behaviour test fails.
 * But the server now has one guard instead of two, and the day a policy is wrong (or a
 * role skips it) that query leaks. So we check the queries themselves:
 *
 *   1. Every SQL statement lives in a registry (QUESTIONS, COMPARE_SQL, ORDERS_SQL, ...),
 *      never inline in a .query("...") call, so nothing escapes this check.
 *   2. Every statement that touches a business table says `org_id = $1`.
 */

const BUSINESS_TABLE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:staging\.)?(categories|products|customers|orders|order_items|company_settings|company_playbooks|imports|import_rows|sales_reports|events|event_webhooks|company_plans|checkout_sessions|stripe_events|policy_documents|policy_passages|flat_sales|sales_1nf|orders_2nf|order_lines_2nf)\b/i;
const TENANT_FILTER = /\borg_id\s*=\s*\$1\b/;

/** Names of the statements that touch a business table without filtering by the company. */
export function unscopedQueries(queries: Record<string, string>): string[] {
  return Object.entries(queries)
    .filter(([, sql]) => BUSINESS_TABLE.test(sql) && !TENANT_FILTER.test(sql))
    .map(([name]) => name);
}

const ALL_QUERIES: Record<string, string> = {
  LATEST_YEAR_SQL,
  ...Object.fromEntries(Object.entries(SCHEMA_SQL).map(([name, sql]) => [`SCHEMA_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(QUESTIONS).map(([name, q]) => [`QUESTIONS.${name}`, q.sql])),
  ...Object.fromEntries(Object.entries(COMPARE_SQL).map(([name, sql]) => [`COMPARE_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(ORDERS_SQL).map(([name, sql]) => [`ORDERS_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(SETTINGS_SQL).map(([name, sql]) => [`SETTINGS_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(SEARCH_SQL).map(([name, sql]) => [`SEARCH_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(PLAYBOOK_SQL).map(([name, sql]) => [`PLAYBOOK_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(IMPORT_SQL).map(([name, sql]) => [`IMPORT_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(REPORT_SQL).map(([name, sql]) => [`REPORT_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(EVENTS_SQL).map(([name, sql]) => [`EVENTS_SQL.${name}`, sql])),
  ...Object.fromEntries(Object.entries(BILLING_SQL).map(([name, sql]) => [`BILLING_SQL.${name}`, sql])),
};

describe("the query check", () => {
  it("every business query filters by the company ($1)", () => {
    expect(Object.keys(ALL_QUERIES).length).toBeGreaterThan(20);
    expect(unscopedQueries(ALL_QUERIES)).toEqual([]);
  });

  it("catches planted bug 3, the query the data matrix can't catch", () => {
    const planted = { ...ALL_QUERIES, PLANTED_NO_ORG_FILTER: "SELECT c.name FROM customers c WHERE c.name LIKE 'Matrix%'" };
    expect(unscopedQueries(planted)).toEqual(["PLANTED_NO_ORG_FILTER"]);
  });

  it("no source file runs SQL written inline, outside the registries", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(5);
    // A .query( whose first argument is a string literal: SQL the check above would miss.
    const inline = /\.query(?:<[^>]*>)?\(\s*["'`]/;
    const allowed = new Set(["../src/tenant/db.ts"]); // BEGIN, set_config, COMMIT: no business table
    const offenders = Object.entries(sources)
      .filter(([file, code]) => !allowed.has(file) && inline.test(code))
      .map(([file]) => file);
    expect(offenders).toEqual([]);
  });
});
