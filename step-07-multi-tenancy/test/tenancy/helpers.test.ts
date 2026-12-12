import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveTenant, type TenantContext, toRole } from "../../src/tenant/context";
import { connectionStringFor } from "../../src/tenant/db";
import { envelopeFor, tenantKey, tenantObjectName } from "../../src/tenant/keys";
import { addMember, signUp } from "../users";

/**
 * Unit tests for the tenant module: the context, the helpers that build every tenant-scoped
 * name, and the router's refusal of anything it doesn't know. No Postgres needed.
 */

const ctx: TenantContext = {
  orgId: "orgA",
  userId: "user1",
  role: "member",
  tier: "shared",
  database: "HYPERDRIVE",
  clientId: "https://client.example/oauth/client.json",
  requestId: "req-1",
};

describe("tenant-scoped names", () => {
  it("tenantKey starts every KV key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "summary-2025")).toBe("org:orgA:cache:summary-2025");
    expect(tenantKey({ ...ctx, orgId: "orgB" }, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it("tenantKey refuses parts that could climb into another company's keys", () => {
    for (const bad of ["", "a:b", "org:orgB", "../x", "a b", "x".repeat(129)]) {
      expect(() => tenantKey(ctx, bad), JSON.stringify(bad)).toThrow();
    }
  });

  it("tenantObjectName names a Durable Object per user, or per company", () => {
    expect(tenantObjectName(ctx, { scope: "user" })).toBe("org:orgA:user:user1");
    expect(tenantObjectName(ctx, { scope: "company" })).toBe("org:orgA");
  });

  it("envelopeFor carries the company, user and request, and nothing else", () => {
    expect(envelopeFor(ctx)).toEqual({ orgId: "orgA", userId: "user1", requestId: "req-1" });
  });

  it("toRole maps Better Auth's roles to admin or member", () => {
    expect(toRole("owner")).toBe("admin");
    expect(toRole("admin")).toBe("admin");
    expect(toRole("member")).toBe("member");
    expect(toRole("member, admin")).toBe("admin");
    expect(toRole("anything-else")).toBe("member");
  });
});

describe("the tenant router", () => {
  it("routes shared to HYPERDRIVE and dedicated to HYPERDRIVE_ENTERPRISE", () => {
    expect(connectionStringFor({ tier: "shared", database: "HYPERDRIVE" })).toBe(env.HYPERDRIVE.connectionString);
    expect(connectionStringFor({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" })).toBe(
      env.HYPERDRIVE_ENTERPRISE.connectionString,
    );
  });

  it("fails closed on a tier and binding that don't agree, or a binding it doesn't know", () => {
    expect(() => connectionStringFor({ tier: "shared", database: "HYPERDRIVE_ENTERPRISE" })).toThrow();
    expect(() => connectionStringFor({ tier: "dedicated", database: "HYPERDRIVE" })).toThrow();
    // Cast on purpose: this is the bad row a typo in the tenant table would produce.
    expect(() => connectionStringFor({ tier: "dedicated", database: "AUTH_DB" as never })).toThrow();
  });
});

describe("resolveTenant", () => {
  it("defaults a company with no tenant row to the shared tier", async () => {
    const user = await signUp("Helper shared");
    const t = await resolveTenant({ sub: user.id, org_id: user.orgId, azp: "c" });
    expect(t).toEqual(expect.objectContaining({ orgId: user.orgId, userId: user.id, role: "admin", tier: "shared", database: "HYPERDRIVE" }));
    expect(t?.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reads the dedicated tier from the tenant table", async () => {
    const user = await signUp("Helper dedicated");
    await env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')")
      .bind(user.orgId)
      .run();
    const t = await resolveTenant({ sub: user.id, org_id: user.orgId });
    expect(t).toEqual(expect.objectContaining({ tier: "dedicated", database: "HYPERDRIVE_ENTERPRISE" }));
  });

  it("the tenant table itself refuses a binding it doesn't know, or a tier and binding that disagree", async () => {
    const user = await signUp("Helper bad row");
    for (const [tier, binding] of [
      ["dedicated", "AUTH_DB"],
      ["shared", "HYPERDRIVE_ENTERPRISE"],
      ["dedicated", "HYPERDRIVE"],
      ["gold", "HYPERDRIVE"],
    ]) {
      await expect(
        env.AUTH_DB.prepare("INSERT INTO tenant (organizationId, tier, databaseBinding) VALUES (?, ?, ?)").bind(user.orgId, tier, binding).run(),
        `${tier}/${binding}`,
      ).rejects.toThrow(/CHECK constraint/);
    }
  });

  it("returns null for a company the user doesn't belong to, or claims that are missing", async () => {
    const alice = await signUp("Helper A");
    const bob = await signUp("Helper B");
    expect(await resolveTenant({ sub: alice.id, org_id: bob.orgId })).toBeNull();
    expect(await resolveTenant({ sub: alice.id })).toBeNull();
    expect(await resolveTenant({ org_id: alice.orgId })).toBeNull();
    expect(await resolveTenant({ sub: 42, org_id: alice.orgId })).toBeNull();
  });

  it("reads the CURRENT role every time", async () => {
    const owner = await signUp("Helper owner");
    const staff = await signUp("Helper staff");
    await addMember(owner.orgId, staff.id, "admin");
    expect((await resolveTenant({ sub: staff.id, org_id: owner.orgId }))?.role).toBe("admin");
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(staff.id, owner.orgId).run();
    expect((await resolveTenant({ sub: staff.id, org_id: owner.orgId }))?.role).toBe("member");
  });
});
