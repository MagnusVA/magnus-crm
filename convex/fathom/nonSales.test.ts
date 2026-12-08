import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerComponents } from "../../tests/bookingHarness";
import { getErrorCode } from "../../lib/errors";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { MAX_NON_SALES_ENTRIES, nonSalesEntries } from "./nonSales";

const NOW = Date.parse("2026-12-08T12:00:00Z");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules, transactionLimits: true });
  registerComponents(t);
  const ids = await t.run(async (ctx) => {
    const tenant = (name: string, workosOrgId: string) =>
      ctx.db.insert("tenants", {
        companyName: name,
        contactEmail: "owner@example.com",
        workosOrgId,
        status: "active",
        inviteExpiresAt: 0,
        createdBy: "test",
      });
    const tenantId = await tenant("Tenant A", "org_test");
    const tenantB = await tenant("Tenant B", "org_b");
    const user = (tenant: Id<"tenants">, workosUserId: string, email: string, role: Doc<"users">["role"]) =>
      ctx.db.insert("users", { tenantId: tenant, workosUserId, email, role, isActive: true });
    return {
      tenantId,
      tenantB,
      adminId: await user(tenantId, "user_admin", "admin@example.com", "tenant_admin"),
      masterId: await user(tenantId, "user_master", "master@example.com", "tenant_master"),
      closerId: await user(tenantId, "user_closer", "closer@example.com", "closer"),
      adminBId: await user(tenantB, "user_admin_b", "admin@b.example", "tenant_admin"),
    };
  });
  const as = (subject: string, org_id = "org_test") => t.withIdentity({ subject, org_id });
  return {
    t,
    ...ids,
    admin: as("user_admin"),
    master: as("user_master"),
    closer: as("user_closer"),
    adminB: as("user_admin_b", "org_b"),
  };
}

const tenantList = (f: Awaited<ReturnType<typeof fixture>>, tenantId: Id<"tenants">) =>
  f.t.run(async (ctx) => (await ctx.db.get("tenants", tenantId))?.fathomNonSales ?? null);

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return getErrorCode(error) ?? (error instanceof Error ? error.message : String(error));
  }
  throw new Error("Expected the call to be refused");
};

describe("never-a-sales-call list", () => {
  it("starts empty at revision 0", async () => {
    const f = await fixture();
    expect(await f.admin.query(api.fathom.nonSales.list, {})).toEqual({ entries: [], revision: 0, inUse: false });
    expect(nonSalesEntries(await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))).toEqual([]);
  });

  it("lets admins and owners read and save, and records who saved", async () => {
    const f = await fixture();
    await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [{ kind: "email", value: "coach@example.com" }],
      expectedRevision: 0,
    });
    const saved = await f.master.mutation(api.fathom.nonSales.save, {
      entries: [
        { kind: "email", value: "coach@example.com" },
        { kind: "label", value: "Team Standup" },
      ],
      expectedRevision: 1,
    });
    expect(saved.revision).toBe(2);
    expect(await f.admin.query(api.fathom.nonSales.list, {})).toEqual(saved);
    const stored = await tenantList(f, f.tenantId);
    expect(stored).toMatchObject({ revision: 2, changedAt: NOW, changedByUserId: f.masterId });
    expect(nonSalesEntries(await f.t.run((ctx) => ctx.db.get("tenants", f.tenantId)))).toEqual(saved.entries);
  });

  it("refuses a closer both reading and editing", async () => {
    const f = await fixture();
    await expect(f.closer.query(api.fathom.nonSales.list, {})).rejects.toThrow();
    await expect(
      f.closer.mutation(api.fathom.nonSales.save, {
        entries: [{ kind: "email", value: "coach@example.com" }],
        expectedRevision: 0,
      }),
    ).rejects.toThrow();
    expect(await tenantList(f, f.tenantId)).toBeNull();
  });

  it("keeps each tenant's list to itself", async () => {
    const f = await fixture();
    await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [{ kind: "label", value: "Accountant" }],
      expectedRevision: 0,
    });
    expect(await f.adminB.query(api.fathom.nonSales.list, {})).toEqual({ entries: [], revision: 0, inUse: false });
    await f.adminB.mutation(api.fathom.nonSales.save, {
      entries: [{ kind: "label", value: "Lawyer" }],
      expectedRevision: 0,
    });
    expect((await tenantList(f, f.tenantId))?.entries).toEqual([{ kind: "label", value: "Accountant" }]);
    expect((await tenantList(f, f.tenantB))?.entries).toEqual([{ kind: "label", value: "Lawyer" }]);
  });

  it("refuses a save made from a stale revision and keeps the newer list", async () => {
    const f = await fixture();
    await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [{ kind: "label", value: "Accountant" }],
      expectedRevision: 0,
    });
    expect(
      await codeOf(
        f.master.mutation(api.fathom.nonSales.save, {
          entries: [{ kind: "label", value: "Lawyer" }],
          expectedRevision: 0,
        }),
      ),
    ).toBe("fathom.non_sales_changed");
    // A revision from the future is just as wrong.
    expect(
      await codeOf(f.master.mutation(api.fathom.nonSales.save, { entries: [], expectedRevision: 5 })),
    ).toBe("fathom.non_sales_changed");
    expect(await tenantList(f, f.tenantId)).toMatchObject({
      revision: 1,
      entries: [{ kind: "label", value: "Accountant" }],
    });
  });

  it("normalizes emails and labels and drops duplicates, keeping the first", async () => {
    const f = await fixture();
    const saved = await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [
        { kind: "email", value: "  Coach@Example.COM " },
        { kind: "email", value: "coach@example.com" },
        { kind: "label", value: "  Reece   Thompson\t" },
        { kind: "label", value: "reece thompson" },
        { kind: "label", value: "REECE  THOMPSON" },
        // Same text, other kind: both stay.
        { kind: "label", value: "coach@example.com" },
      ],
      expectedRevision: 0,
    });
    expect(saved.entries).toEqual([
      { kind: "email", value: "coach@example.com" },
      { kind: "label", value: "Reece Thompson" },
      { kind: "label", value: "coach@example.com" },
    ]);
  });

  it("refuses an invalid email, an empty or short label, and nothing is saved", async () => {
    const f = await fixture();
    const refused = (entries: { kind: "email" | "label"; value: string }[]) =>
      codeOf(f.admin.mutation(api.fathom.nonSales.save, { entries, expectedRevision: 0 }));
    expect(await refused([{ kind: "email", value: "not-an-email" }])).toBe("fathom.non_sales_invalid_email");
    expect(await refused([{ kind: "email", value: "   " }])).toBe("fathom.non_sales_invalid_email");
    expect(await refused([{ kind: "label", value: "   " }])).toBe("fathom.non_sales_empty_label");
    expect(await refused([{ kind: "label", value: " Al " }])).toBe("fathom.non_sales_short_label");
    expect(await refused([{ kind: "label", value: "x".repeat(201) }])).toBe("fathom.non_sales_long_label");
    expect(await tenantList(f, f.tenantId)).toBeNull();
    // Three characters is enough.
    const saved = await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [{ kind: "label", value: "Ana" }],
      expectedRevision: 0,
    });
    expect(saved.entries).toEqual([{ kind: "label", value: "Ana" }]);
  });

  it("holds at most 100 contacts, counted after duplicates are dropped", async () => {
    const f = await fixture();
    const emails = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ kind: "email" as const, value: `person${i}@example.com` }));
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.nonSales.save, {
          entries: emails(MAX_NON_SALES_ENTRIES + 1),
          expectedRevision: 0,
        }),
      ),
    ).toBe("fathom.non_sales_too_many");
    const saved = await f.admin.mutation(api.fathom.nonSales.save, {
      entries: [...emails(MAX_NON_SALES_ENTRIES), { kind: "email", value: "PERSON0@example.com" }],
      expectedRevision: 0,
    });
    expect(saved.entries).toHaveLength(MAX_NON_SALES_ENTRIES);
  });

  it("moves the revision on by one per save, even when nothing changed", async () => {
    const f = await fixture();
    const entries = [{ kind: "email" as const, value: "coach@example.com" }];
    for (let expected = 0; expected < 3; expected++) {
      const saved = await f.admin.mutation(api.fathom.nonSales.save, { entries, expectedRevision: expected });
      expect(saved.revision).toBe(expected + 1);
    }
    const cleared = await f.admin.mutation(api.fathom.nonSales.save, { entries: [], expectedRevision: 3 });
    expect(cleared).toEqual({ entries: [], revision: 4, inUse: false });
  });
});
