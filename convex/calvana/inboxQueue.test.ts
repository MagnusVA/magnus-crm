import type { WithoutSystemFields } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

const day = 86_400_000;
const now = Date.parse("2026-12-20T15:00:00Z");
const cutoff = now - day;
const workspaceId = "wsp_inbox_queue";
const historyReason = "Untracked call. Retry to verify and import the current booking without sending invitations.";

type Receipt = WithoutSystemFields<Doc<"calvanaReceipts">>;
type Command = WithoutSystemFields<Doc<"bookingCommands">>;

function event(tenantId: Id<"tenants">, subjectId: string, overrides: Partial<Receipt> = {}): Receipt {
  return {
    tenantId,
    workspaceId,
    subjectId,
    eventId: `evt_${subjectId}`,
    type: "booking.created",
    revision: 1,
    receivedAt: now,
    occurredAt: now - 2 * day,
    state: "held",
    ...overrides,
  };
}

function snapshot(tenantId: Id<"tenants">, subjectId: string, overrides: Partial<Receipt> = {}): Receipt {
  const snapshotHash = "a".repeat(64);
  const bindingHash = "b".repeat(64);
  return event(tenantId, subjectId, {
    eventId: `snapshot:${subjectId}:${snapshotHash}:${bindingHash}`,
    baseline: true,
    type: "booking.snapshot",
    revision: -1,
    snapshotHash,
    bindingHash,
    proposal: { requiresOwner: false, after: cutoff - 1, status: "scheduled" },
    reason: historyReason,
    ...overrides,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => vi.useRealTimers());

async function fixture() {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const { adminId, otherTenantId } = await t.run(async ({ db }) => {
    const user = await db.query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_admin")).unique();
    if (!user) throw new Error("Missing admin fixture");
    const otherTenantId = await db.insert("tenants", {
      companyName: "Other tenant",
      workosOrgId: "org_other",
      contactEmail: "other@example.com",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    await db.patch("tenants", tenantId, { bookingProvider: "calvana" });
    await db.insert("calvanaConnections", {
      tenantId,
      workspaceId,
      name: "Sales",
      timezone: "UTC",
      key: "fixture-key",
      secret: "fixture-secret",
      endpointId: "whe_queue",
      routeHash: "fixture-route-hash",
      generation: 1,
      connectedAt: now - 10 * day,
      verifiedAt: now,
      checkedAt: now,
      approvedAt: now,
      catalog: { members: [], calendars: [], forms: [] },
      mappings: { hosts: [], calendars: [], forms: [], analytics: false },
    });
    return { adminId: user._id, otherTenantId };
  });

  function command(requestId: string, overrides: Partial<Command> = {}): Command {
    return {
      tenantId,
      userId: adminId,
      provider: "calvana",
      requestId,
      key: requestId,
      fingerprint: requestId,
      operation: "create",
      generation: 1,
      version: 0,
      state: "uncertain",
      createdAt: now - day,
      updatedAt: now - day,
      ...overrides,
    };
  }

  return { t, admin, closer, tenantId, adminId, otherTenantId, command };
}

it("pages historical snapshots separately from signed events and snapshots needing attention", async () => {
  const { t, tenantId, otherTenantId, admin, adminId, closer } = await fixture();
  const eligible = await t.run(async ({ db }) => {
    const eligible = await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_history"));
    await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_linked"));
    await db.insert("calvanaObjects", {
      tenantId, workspaceId, subjectId: "bkg_linked", observed: 2, applied: 2,
    });
    await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_cutoff", {
      proposal: { requiresOwner: false, after: cutoff, status: "scheduled" },
    }));
    await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_no_date", {
      proposal: { requiresOwner: false, status: "scheduled" },
    }));
    await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_owner", {
      proposal: { requiresOwner: true, after: cutoff - 1, status: "scheduled" },
    }));
    await db.insert("calvanaReceipts", snapshot(tenantId, "bkg_reviewed", {
      reviewedAt: now - 1, reviewedBy: adminId,
    }));
    await db.insert("calvanaReceipts", event(tenantId, "bkg_old_signed"));
    await db.insert("calvanaReceipts", snapshot(otherTenantId, "bkg_other_tenant"));
    return eligible;
  });

  const list = api.calvana.inboxQueue.list;
  const first = await admin.query(list, { group: "history", cutoff, paginationOpts: { numItems: 1, cursor: null } });
  expect(first.page).toHaveLength(1);
  expect(first.isDone).toBe(false);
  const second = await admin.query(list, {
    group: "history", cutoff, paginationOpts: { numItems: 5, cursor: first.continueCursor },
  });
  expect([...first.page, ...second.page]).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: eligible, subjectId: "bkg_history", canDismiss: true }),
    expect.objectContaining({ subjectId: "bkg_linked", canDismiss: false }),
  ]));
  expect([...first.page, ...second.page]).toHaveLength(2);

  const attentionGroups = [
    ["events", "bkg_old_signed"],
    ["recent", "bkg_cutoff"],
    ["owner", "bkg_owner"],
    ["reviewed", "bkg_reviewed"],
    ["unknown", "bkg_no_date"],
  ] as const;
  for (const [group, subjectId] of attentionGroups) {
    const { page } = await admin.query(list, { group, cutoff, paginationOpts: { numItems: 10, cursor: null } });
    expect(page).toEqual([expect.objectContaining({ subjectId, canDismiss: false })]);
  }
  await expect(admin.query(api.calvana.settings.status, {})).resolves.toMatchObject({
    cutoff, historyCount: 2, moreHistory: false, attentionCount: 5, moreAttention: false,
  });
  vi.setSystemTime(now + 60_000);
  await expect(admin.query(api.calvana.settings.status, {})).resolves.toMatchObject({
    cutoff: cutoff + 60_000, historyCount: 3, attentionCount: 4, latestHistoryAt: cutoff,
  });
  await expect(closer.query(list, {
    group: "history", cutoff, paginationOpts: { numItems: 1, cursor: null },
  })).rejects.toBeInstanceOf(ConvexError);
});

it("limits sealed-event reads and keeps sealed bodies out of status and queue pages", async () => {
  const { t, tenantId, admin } = await fixture();
  const body = "sealed-event-fixture:" + "x".repeat(800_000);
  for (let offset = 0; offset < 24; offset += 4) {
    await t.run(async ({ db }) => {
      for (let index = offset; index < offset + 4; index++) {
        await db.insert("calvanaReceipts", event(tenantId, `bkg_sealed_${index}`, { body }));
      }
    });
  }
  const status = await admin.query(api.calvana.settings.status, {});
  expect(status).toMatchObject({ historyCount: 0, moreHistory: false, moreAttention: true });
  expect(status.attentionCount).toBeGreaterThan(0);
  const result = await admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff, paginationOpts: { numItems: 20, cursor: null },
  });
  expect(result.page.length).toBeGreaterThan(0);
  expect(result.isDone).toBe(false);
  expect(JSON.stringify({ status, result })).not.toContain("sealed-event-fixture:");
});

it("counts only stalled or uncertain Calvana requests and counts their waiting receipts once", async () => {
  const { t, tenantId, otherTenantId, admin, command } = await fixture();
  const { uncertain, stalled, terminalReceipt, missingReceipt } = await t.run(async ({ db }) => {
    for (let index = 0; index < 45; index++) {
      await db.insert("bookingCommands", command(`calendly-${index}`, { provider: "calendly" }));
      await db.insert("bookingCommands", command(`fresh-${index}`, { state: "sending", updatedAt: now }));
    }
    await db.insert("bookingCommands", command("foreign", { tenantId: otherTenantId }));
    const uncertain = await db.insert("bookingCommands", command("uncertain"));
    const stalled = await db.insert("bookingCommands", command("stalled", { state: "sending" }));
    const terminal = await db.insert("bookingCommands", command("terminal", { state: "failed" }));
    const deleted = await db.insert("bookingCommands", command("missing"));
    await db.delete("bookingCommands", deleted);
    await db.insert("calvanaReceipts", event(tenantId, "bkg_waiting", { waitingFor: uncertain }));
    const terminalReceipt = await db.insert("calvanaReceipts", event(tenantId, "bkg_terminal", { waitingFor: terminal }));
    const missingReceipt = await db.insert("calvanaReceipts", event(tenantId, "bkg_missing", { waitingFor: deleted }));
    return { uncertain, stalled, terminalReceipt, missingReceipt };
  });

  const status = await admin.query(api.calvana.settings.status, {});
  expect(status).toMatchObject({ attentionCount: 4, moreAttention: false });
  expect(status.requests.map((request) => request.id).sort()).toEqual([uncertain, stalled].sort());
  const { page } = await admin.query(api.calvana.inboxQueue.list, {
    group: "waiting", cutoff, paginationOpts: { numItems: 20, cursor: null },
  });
  expect(page.map((row) => row.id).sort()).toEqual([terminalReceipt, missingReceipt].sort());
});

it("dismisses only verified history and rejects mixed selections atomically", async () => {
  const { t, tenantId, otherTenantId, admin, adminId, closer, command } = await fixture();
  const { valid, second, invalid } = await t.run(async ({ db }) => {
    const insert = (subjectId: string, overrides?: Partial<Receipt>) =>
      db.insert("calvanaReceipts", snapshot(tenantId, subjectId, overrides));
    const valid = await insert("bkg_valid");
    const second = await insert("bkg_second");
    await db.insert("calvanaReceipts", event(tenantId, "bkg_pending", { state: "pending" }));
    await db.insert("calvanaObjects", {
      tenantId, workspaceId, subjectId: "bkg_linked", observed: 1, applied: 1,
    });
    await db.insert("bookingCommands", command("bound", { providerBookingId: "bkg_command" }));
    const invalid = [
      await insert("bkg_foreign", { tenantId: otherTenantId }),
      await insert("bkg_old_workspace", { workspaceId: "wsp_old" }),
      await insert("bkg_stale", { reason: "The booking changed. Refresh the booking history and review the new slot." }),
      await insert("bkg_owner", { proposal: { after: cutoff - 1, requiresOwner: true, status: "scheduled" } }),
      await insert("bkg_reviewed", { reviewedBy: adminId, reviewedAt: now - 1 }),
      await insert("bkg_attempted", { attempts: 2 }),
      await insert("bkg_unverified", { snapshotHash: undefined }),
      await insert("bkg_recent", { proposal: { after: cutoff, requiresOwner: false, status: "scheduled" } }),
      await insert("bkg_no_longer_held", { state: "ignored" }),
      await insert("bkg_pending"),
      await insert("bkg_linked"),
      await insert("bkg_command"),
      valid,
    ];
    return { valid, second, invalid };
  });

  const dismiss = api.calvana.inbox.dismissHistory;
  for (const id of invalid) {
    await expect(admin.mutation(dismiss, { ids: [valid, id] })).rejects.toBeInstanceOf(ConvexError);
    const row = await t.run(({ db }) => db.get("calvanaReceipts", valid));
    expect(row).toMatchObject({ state: "held", reason: historyReason });
    expect(row?.reviewedAt).toBeUndefined();
  }
  await expect(closer.mutation(dismiss, { ids: [valid] })).rejects.toBeInstanceOf(ConvexError);

  const unboundId = await t.run(({ db }) => db.insert("bookingCommands", command("unbound")));
  await expect(admin.mutation(dismiss, { ids: [valid, second] })).rejects.toBeInstanceOf(ConvexError);
  expect(await t.run(({ db }) => db.get("calvanaReceipts", valid))).toMatchObject({ state: "held" });
  await t.run(({ db }) => db.patch("bookingCommands", unboundId, { state: "failed" }));

  await admin.mutation(dismiss, { ids: [valid, second] });
  const dismissed = await t.run(({ db }) => Promise.all([
    db.get("calvanaReceipts", valid), db.get("calvanaReceipts", second),
  ]));
  for (const row of dismissed) {
    expect(row).toMatchObject({ state: "ignored", attempts: 0, reviewedBy: adminId, reviewedAt: now });
  }
});
