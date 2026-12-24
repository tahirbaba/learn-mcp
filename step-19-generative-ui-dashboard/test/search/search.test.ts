import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { passageText, splitIntoRules, toVector } from "../../src/search/policy";
import { SEARCH_SQL } from "../../src/search/queries";
import { testEmbed } from "../../src/search/test-embedder";
import { hasTestDb, query, seedCompany, type TestDatabase } from "../db";
import { callTool, callConfirmed } from "../mcp";
import { addMember, signUp, type TestUser, tokenFor } from "../users";

/**
 * Search by meaning (step 8), with the deterministic test embedder (EMBEDDER = "test" in
 * vitest.config.ts), so the results are the same on every run and need no network.
 * Two companies with DIFFERENT discount rules, one shared and one dedicated: each search
 * must cite only its own company's rules, and abstain when the rules don't cover it.
 */

const DISCOUNTS_A = `# Discounts
1. A new customer can get at most 10 percent discount on their first order.
2. No discount is allowed on Desi Ghee, Sunflower Oil or Sugar.
3. Bulk orders of 50 cartons or more get an extra 3 percent discount.`;

const DISCOUNTS_B = `# Discounts
1. A new customer can get at most 15 percent discount on their first order.
2. No discount is allowed on Desi Ghee or Sugar.
3. Seasonal discounts are offered during Ramadan and Eid.`;

type Search = {
  abstained: boolean;
  passages: { document: string; document_id: string; rule: number; text: string; similarity: number }[];
};
const search = async (question: string, token: string) =>
  (await callTool("search_sales_policy", { question }, token)).structuredContent as Search;

/** Gives every product with a description a test embedding, as `npm run embed` does with bge-m3. */
async function embedProducts(orgId: string, database: TestDatabase) {
  const rows = await query<{ product_id: string; name: string; description: string }>(SEARCH_SQL.PRODUCTS_TO_EMBED, [orgId], orgId, database);
  const vectors = testEmbed(rows.map((r) => `${r.name}: ${r.description}`));
  for (const [i, r] of rows.entries()) {
    await query(SEARCH_SQL.SET_PRODUCT_EMBEDDING, [orgId, r.product_id, toVector(vectors[i]!)], orgId, database);
  }
  return rows.length;
}

describe("splitting a policy into rules", () => {
  it("makes one passage per numbered rule, joining continuation lines", () => {
    expect(splitIntoRules("# Title\n1. First rule\n   still the first rule\n2) Second rule")).toEqual([
      { line: 1, content: "First rule still the first rule" },
      { line: 2, content: "Second rule" },
    ]);
  });

  it("refuses text with no numbered rules, or a repeated number", () => {
    expect(() => splitIntoRules("just a paragraph")).toThrow();
    expect(() => splitIntoRules("1. a\n1. b")).toThrow();
  });

  it("puts the title in the embedded text, so a rule keeps its context", () => {
    expect(passageText("Returns", "Within 7 days.")).toBe("Returns: Within 7 days.");
  });
});

describe.skipIf(!hasTestDb)("search by meaning (test/search)", () => {
  let alice: TestUser; // admin of A (shared)
  let bob: TestUser; // admin of B (dedicated)
  let mona: TestUser; // a plain member of A
  let tokenA: string;
  let tokenB: string;
  let tokenMona: string;

  beforeAll(async () => {
    alice = await signUp("Search A admin");
    bob = await signUp("Search B admin");
    mona = await signUp("Search A member");
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')")
      .bind(bob.orgId)
      .run();
    await addMember(alice.orgId, mona.id, "member");
    await seedCompany(alice.orgId, "shared");
    await seedCompany(bob.orgId, "dedicated");
    tokenA = await tokenFor(alice, alice.orgId);
    tokenB = await tokenFor(bob, bob.orgId);
    tokenMona = await tokenFor(mona, alice.orgId);
    for (const [token, text] of [
      [tokenA, DISCOUNTS_A],
      [tokenB, DISCOUNTS_B],
    ] as const) {
      const added = await callTool("add_policy_document", { document_id: "discounts", title: "Discounts", text }, token);
      expect(added.isError, JSON.stringify(added.content)).toBeFalsy();
      expect(added.structuredContent).toMatchObject({ rules: 3, replaced: false });
    }
  });

  it("cites the rule, with its document and rule number", async () => {
    const result = await search("How much discount can a new customer get?", tokenA);
    expect(result.abstained).toBe(false);
    expect(result.passages[0]).toMatchObject({ document: "Discounts", document_id: "discounts", rule: 1 });
    expect(result.passages[0]!.text).toContain("10 percent");
  });

  it("abstains when the policies don't cover the question", async () => {
    const result = await callTool("search_sales_policy", { question: "Do we deliver to Gilgit on Sundays?" }, tokenA);
    expect((result.structuredContent as Search).abstained).toBe(true);
    expect(result.content[0]!.text).toMatch(/^ABSTAINED\./);
  });

  it("keeps each company's rules apart, across the shared and dedicated databases", async () => {
    const a = await search("How much discount can a new customer get?", tokenA);
    const b = await search("How much discount can a new customer get?", tokenB);
    expect(a.passages.map((p) => p.text).join(" ")).not.toContain("15 percent");
    expect(b.passages[0]!.text).toContain("15 percent");
    expect(b.passages.map((p) => p.text).join(" ")).not.toContain("10 percent");
    // A's rules are only in the shared database and B's only in the dedicated one.
    const count = (orgId: string, database: TestDatabase) =>
      query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1", [orgId], orgId, database).then((r) => r[0]!.n);
    expect(await count(alice.orgId, "shared")).toBe(3);
    expect(await count(alice.orgId, "dedicated")).toBe(0);
    expect(await count(bob.orgId, "dedicated")).toBe(3);
    expect(await count(bob.orgId, "shared")).toBe(0);
  });

  it("finds nothing of another company's even when the tenant setting is wrong (row-level security)", async () => {
    // As the owner (RLS forced) with A's tenant set, asking for B's rows by org_id returns nothing.
    const rows = await query("SELECT * FROM policy_passages WHERE org_id = $1", [bob.orgId], alice.orgId, "shared");
    expect(rows).toHaveLength(0);
  });

  it("lets only an admin add or replace a document", async () => {
    const refused = await callTool("add_policy_document", { document_id: "discounts", title: "Discounts", text: "1. Everything is free." }, tokenMona);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/403/);
    // The member can still search, and A's rules are unchanged.
    expect((await search("How much discount can a new customer get?", tokenMona)).passages[0]!.text).toContain("10 percent");
  });

  it("replaces a document's rules instead of adding to them", async () => {
    const text = "# Discounts\n1. A new customer can get at most 8 percent discount on their first order.";
    // Step 16: replacing asks to confirm first (the two-call fallback here).
    const replaced = await callConfirmed("add_policy_document", { document_id: "discounts", title: "Discounts", text }, tokenA);
    expect(replaced.structuredContent).toMatchObject({ rules: 1, replaced: true });
    const result = await search("How much discount can a new customer get?", tokenA);
    expect(result.passages).toHaveLength(1);
    expect(result.passages[0]!.text).toContain("8 percent");
    // B is untouched.
    expect((await search("How much discount can a new customer get?", tokenB)).passages[0]!.text).toContain("15 percent");
  });

  it("refuses a document that isn't numbered rules, with a clear reason", async () => {
    const result = await callTool("add_policy_document", { document_id: "notes", title: "Notes", text: "We are friendly." }, tokenA);
    expect(result.isError).toBe(true);
  });

  it("finds products by what they are for", async () => {
    expect(await embedProducts(alice.orgId, "shared")).toBe(15);
    const result = await callTool("find_products", { need: "something to wash dishes with" }, tokenA);
    const products = (result.structuredContent as { products: { name: string }[] }).products;
    expect(products.map((p) => p.name)).toContain("Dish Soap 1L");
    // B's products have no embeddings yet: B finds nothing, and never A's products.
    const forB = await callTool("find_products", { need: "something to wash dishes with" }, tokenB);
    expect((forB.structuredContent as { abstained: boolean }).abstained).toBe(true);
  });
});
