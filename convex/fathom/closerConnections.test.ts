import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerComponents } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { getErrorCode } from "../../lib/errors";

const NOW = Date.parse("2026-03-11T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;
const ALT = "alt@fathom.example";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("FATHOM_CLIENT_ID", "fathom_client_id");
  vi.stubEnv("FATHOM_CLIENT_SECRET", "fathom_client_secret");
  vi.stubEnv("FATHOM_TOKEN_KEY", Buffer.from(new Uint8Array(32).fill(7)).toString("base64"));
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.stubEnv("CONVEX_SITE_URL", "https://site.example.com");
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
    const user = (
      tenant: Id<"tenants">,
      workosUserId: string,
      email: string,
      role: Doc<"users">["role"],
      fullName?: string,
    ) =>
      ctx.db.insert("users", {
        tenantId: tenant,
        workosUserId,
        email,
        role,
        isActive: true,
        ...(fullName ? { fullName } : {}),
      });
    return {
      tenantId,
      tenantB,
      closerId: await user(tenantId, "user_closer", "closer@example.com", "closer"),
      otherId: await user(tenantId, "user_other", "other@example.com", "closer", "Other Closer"),
      thirdId: await user(tenantId, "user_third", "third@example.com", "closer"),
      fourthId: await user(tenantId, "user_fourth", "fourth@example.com", "closer"),
      adminId: await user(tenantId, "user_admin", "admin@example.com", "tenant_admin"),
      masterId: await user(tenantId, "user_master", "master@example.com", "tenant_master"),
      adminBId: await user(tenantB, "user_admin_b", "admin@b.example", "tenant_admin"),
      closerBId: await user(tenantB, "user_closer_b", "closer@b.example", "closer"),
    };
  });
  const as = (subject: string, org_id = "org_test") => t.withIdentity({ subject, org_id });
  return {
    t,
    ...ids,
    closer: as("user_closer"),
    other: as("user_other"),
    admin: as("user_admin"),
    master: as("user_master"),
    adminB: as("user_admin_b", "org_b"),
    closerB: as("user_closer_b", "org_b"),
    // A real user presenting another organization.
    closerWrongOrg: as("user_closer", "org_b"),
    adminWrongOrg: as("user_admin", "org_b"),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

type Candidate = NonNullable<Doc<"fathomGrants">["candidate"]>;

async function seedConnection(
  f: Fixture,
  userId: Id<"users">,
  opts: {
    tenantId?: Id<"tenants">;
    status?: Doc<"fathomCloserConnections">["status"];
    candidate?: string;
    provenEmail?: string;
    provenBy?: "admin" | "magnus_email";
    accountEmail?: string;
  } = {},
) {
  return f.t.run(async (ctx) => {
    const tenantId = opts.tenantId ?? f.tenantId;
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId,
      userId,
      status: opts.status ?? "active",
      revision: 1,
      connectedAt: NOW - DAY,
      ...(opts.accountEmail ? { accountEmail: opts.accountEmail } : {}),
    });
    const candidate: Candidate | undefined = opts.candidate
      ? {
          email: opts.candidate,
          name: "Fathom Login",
          seenAt: NOW - HOUR,
          callTitle: "Sales call",
          recordingStartAt: NOW - 2 * HOUR,
          matchedOwnMeeting: true,
        }
      : undefined;
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId,
      userId,
      connectionId,
      state: "active",
      grantKey: "never-return-grant-key",
      accessTokenEnc: "never-return-access-ciphertext",
      refreshTokenEnc: "never-return-refresh-ciphertext",
      webhookSecretEnc: "never-return-webhook-ciphertext",
      routeKeyHash: "never-return-route-hash",
      refreshLease: { holder: "never-return-holder", until: NOW + 1000 },
      tokenVersion: 3,
      liveWatermark: NOW - HOUR,
      historyEpoch: 1,
      historyDoneAt: NOW - HOUR,
      ...(candidate ? { candidate } : {}),
      ...(opts.provenEmail
        ? { provenEmail: opts.provenEmail, provenBy: opts.provenBy ?? "admin", provenAt: NOW - DAY }
        : {}),
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { connectionId, grantId };
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return getErrorCode(error) ?? `non-convex: ${String(error)}`;
  }
  return "resolved";
}

const grantDoc = (f: Fixture, id: Id<"fathomGrants">) =>
  f.t.run((ctx) => ctx.db.get("fathomGrants", id));
const connectionDoc = (f: Fixture, id: Id<"fathomCloserConnections">) =>
  f.t.run((ctx) => ctx.db.get("fathomCloserConnections", id));
const scheduled = (f: Fixture) =>
  f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(100));

const VIEW_KEYS = new Set([
  "connectionId",
  "grantId",
  "status",
  "accountEmail",
  "provenBy",
  "candidate",
  "candidateBlockedReason",
  "approvalInvalid",
  "connectedAt",
  "statusChangedAt",
  "lastWebhookAt",
  "lastSyncedAt",
  "lastOwnRecordingAt",
  "historyImporting",
  "lastErrorCode",
  "otherRecorderDrops",
]);

describe("closerConnections.mine", () => {
  it("returns the closer's Magnus email, the configured flag and no connection before connecting", async () => {
    const f = await fixture();
    expect(await f.closer.query(api.fathom.closerConnections.mine, {})).toEqual({
      configured: true,
      magnusEmail: "closer@example.com",
      connection: null,
    });
    vi.stubEnv("FATHOM_CLIENT_ID", "");
    expect(await f.closer.query(api.fathom.closerConnections.mine, {})).toMatchObject({
      configured: false,
    });
  });

  it("shows status and the candidate but never tokens or grant internals", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    const result = await f.closer.query(api.fathom.closerConnections.mine, {});
    expect(result.connection).toMatchObject({
      connectionId,
      grantId,
      status: "active",
      candidate: { email: ALT, matchedOwnMeeting: true },
      historyImporting: false,
      otherRecorderDrops: 0,
    });
    for (const key of Object.keys(result.connection!)) expect(VIEW_KEYS.has(key)).toBe(true);
    const text = JSON.stringify(result);
    expect(text).not.toContain("never-return");
    for (const field of ["grantKey", "accessTokenEnc", "refreshTokenEnc", "webhookSecretEnc", "routeKeyHash", "refreshLease", "tokenVersion"])
      expect(text).not.toContain(field);
  });

  it("shows only admins whose Magnus email blocks a candidate", async () => {
    const f = await fixture();
    await seedConnection(f, f.closerId, { candidate: "other@example.com" });

    const mine = await f.closer.query(api.fathom.closerConnections.mine, {});
    expect(mine.connection?.candidateBlockedReason).toBe("This login belongs to someone else in Magnus.");
    expect(JSON.stringify(mine)).not.toContain("Other Closer");

    const { rows } = await f.admin.query(api.fathom.coverage.closers, { now: NOW });
    expect(rows.find((row) => row.userId === f.closerId)?.connection?.candidateBlockedReason)
      .toBe("This is Other Closer's Magnus email.");
  });

  it("shows history as paused during Reconnect even when its slot is open", async () => {
    const f = await fixture();
    const { grantId } = await seedConnection(f, f.closerId, { status: "needs_reconnect" });
    await f.t.run((ctx) => ctx.db.patch("fathomGrants", grantId, {
      historyDoneAt: undefined,
      history: {
        fromMs: NOW - 90 * DAY, toMs: NOW, emails: ["closer@example.com"], epoch: 1, startedAt: NOW,
      },
    }));

    const mine = await f.closer.query(api.fathom.closerConnections.mine, {});
    expect(mine.connection).toMatchObject({
      status: "needs_reconnect", historyImporting: false, historyPaused: true,
    });
    // The rate isn't settled while the import is unfinished.
    const { rate } = await f.closer.query(api.fathom.coverage.mine, { now: NOW });
    expect(rate.provisional).toBe(true);
  });

  it("shows history as paused during Reconnect while listed receipts are unfinished", async () => {
    const f = await fixture();
    const { grantId } = await seedConnection(f, f.closerId, { status: "needs_reconnect" });
    await f.t.run((ctx) => ctx.db.insert("fathomWebhookEvents", {
      tenantId: f.tenantId,
      grantId,
      webhookMessageId: `hist:${grantId}:1:42`,
      fromHistory: true,
      status: "pending",
      receivedAt: NOW,
      payload: JSON.stringify({ recording_id: 42 }),
    }));

    const mine = await f.closer.query(api.fathom.closerConnections.mine, {});
    expect(mine.connection).toMatchObject({
      status: "needs_reconnect", historyImporting: false, historyPaused: true,
    });
    const { rate } = await f.closer.query(api.fathom.coverage.mine, { now: NOW });
    expect(rate.provisional).toBe(true);
  });

  it("is for closers only", async () => {
    const f = await fixture();
    expect(await codeOf(f.admin.query(api.fathom.closerConnections.mine, {}))).toBe(
      "auth.insufficient_permissions",
    );
  });

  it("shows another tenant's closer only their own connection", async () => {
    const f = await fixture();
    await seedConnection(f, f.closerId, { candidate: ALT });
    expect(await f.closerB.query(api.fathom.closerConnections.mine, {})).toEqual({
      configured: true,
      magnusEmail: "closer@b.example",
      connection: null,
    });
  });

  it("shows history importing after listing ends until the pending receipt is processed", async () => {
    const f = await fixture();
    const { grantId } = await seedConnection(f, f.closerId);
    const eventId = await f.t.run((ctx) => ctx.db.insert("fathomWebhookEvents", {
      tenantId: f.tenantId,
      grantId,
      webhookMessageId: `hist:${grantId}:1:42`,
      fromHistory: true,
      status: "pending",
      receivedAt: NOW,
      payload: JSON.stringify({
        recording_id: 42,
        recorded_by: { email: "closer@example.com" },
        url: "https://fathom.video/calls/42",
        share_url: "https://fathom.video/share/42",
        title: "Sales call",
        recording_start_time: new Date(NOW - 2 * HOUR).toISOString(),
        recording_end_time: new Date(NOW - HOUR).toISOString(),
        calendar_invitees_domains_type: "one_or_more_external",
        calendar_invitees: [{ email: "buyer@example.com", is_external: true }],
        default_summary: { markdown_formatted: "Summary" },
        transcript: [],
      }),
    }));
    const mine = () => f.closer.query(api.fathom.closerConnections.mine, {});

    expect((await mine()).connection).toMatchObject({ historyImporting: true });
    await f.t.action(internal.fathom.ingest.process, { eventId });
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", eventId)))
      .toMatchObject({ status: "processed" });
    expect((await mine()).connection).toMatchObject({ historyImporting: false });
  });

  it("keeps history importing while one retry is queued behind many final failures", async () => {
    const f = await fixture();
    const { grantId } = await seedConnection(f, f.closerId);
    const receipt = (id: number, nextAttemptAt?: number) => ({
      tenantId: f.tenantId,
      grantId,
      webhookMessageId: `hist:${grantId}:1:${id}`,
      fromHistory: true,
      status: "failed" as const,
      receivedAt: NOW,
      payload: "",
      ...(nextAttemptAt ? { nextAttemptAt } : {}),
    });
    await f.t.run(async (ctx) => {
      for (let id = 1; id <= 30; id++) await ctx.db.insert("fathomWebhookEvents", receipt(id));
    });
    const mine = () => f.closer.query(api.fathom.closerConnections.mine, {});
    expect((await mine()).connection).toMatchObject({ historyImporting: false });
    await f.t.run((ctx) => ctx.db.insert("fathomWebhookEvents", receipt(99, NOW + HOUR)));
    expect((await mine()).connection).toMatchObject({ historyImporting: true });
  });
});

describe("closerConnections.settings", () => {
  it("is for admins with settings:manage only", async () => {
    const f = await fixture();
    expect(await codeOf(f.closer.query(api.fathom.closerConnections.settings, {}))).toBe(
      "auth.insufficient_permissions",
    );
    expect(await f.master.query(api.fathom.closerConnections.settings, {})).toMatchObject({
      configured: true,
    });
  });

  it("counts connected, waiting-for-approval and needs-reconnect closers in the caller's tenant", async () => {
    const f = await fixture();
    await seedConnection(f, f.closerId); // connected
    await seedConnection(f, f.otherId, { candidate: ALT }); // connected, waiting
    await seedConnection(f, f.thirdId, { status: "needs_reconnect", candidate: "x@fathom.example" });
    // Connected, but the candidate is the admin's Magnus email: blocked, not waiting.
    await seedConnection(f, f.fourthId, { candidate: "admin@example.com" });
    await seedConnection(f, f.closerBId, { tenantId: f.tenantB, candidate: "b@fathom.example" });
    expect(await f.admin.query(api.fathom.closerConnections.settings, {})).toMatchObject({
      configured: true,
      closerCount: 4,
      connectedCount: 3,
      waitingApprovalCount: 1,
      needsReconnectCount: 1,
      capped: false,
    });
    expect(await f.adminB.query(api.fathom.closerConnections.settings, {})).toMatchObject({
      closerCount: 1,
      connectedCount: 1,
      waitingApprovalCount: 1,
      needsReconnectCount: 0,
    });
  });

  it("flags the closer's approved login once it becomes another user's Magnus email", async () => {
    const f = await fixture();
    const { connectionId } = await seedConnection(f, f.closerId, {
      provenEmail: ALT,
      accountEmail: ALT,
    });
    const connection = async () => {
      const { rows } = await f.admin.query(api.fathom.coverage.closers, { now: NOW });
      return rows.find((row) => row.userId === f.closerId)?.connection;
    };

    const before = await connection();
    expect(before).toMatchObject({ connectionId, provenBy: "admin" });
    expect(before?.approvalInvalid).toBeUndefined();
    await f.t.run((ctx) => ctx.db.patch("users", f.otherId, { email: ALT }));
    expect(await connection()).toMatchObject({ connectionId, approvalInvalid: true });
  });
});

describe("closerConnections disconnect", () => {
  it.each(["role_changed", "deactivated"] as const)("starts disconnect immediately for %s", async (reason) => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId);
    const userId = f.closerId;

    if (reason === "role_changed") {
      await f.t.mutation(internal.workos.userMutations.updateRole, { userId, role: "tenant_admin" });
    } else {
      await f.t.mutation(internal.workos.userMutations.removeUser, { userId });
    }

    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "disconnecting",
      disconnectReason: reason,
    });
    expect(await grantDoc(f, grantId)).toMatchObject({ state: "retired", retiredAt: NOW });
  });

  it("disconnectMine fences the closer's own connection and retires the grant", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { accountEmail: ALT });
    await f.closer.mutation(api.fathom.closerConnections.disconnectMine, {});
    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "disconnecting",
      revision: 2,
      disconnectReason: "self",
      disconnectedByUserId: f.closerId,
      previousAccountEmails: [ALT],
    });
    expect((await connectionDoc(f, connectionId))!.accountEmail).toBeUndefined();
    expect(await grantDoc(f, grantId)).toMatchObject({ state: "retired", retiredAt: NOW });
    const job = (await scheduled(f)).find((j) => j.name.includes("cleanupGrant"));
    expect(job?.args[0]).toMatchObject({ grantId, finishConnectionId: connectionId, finishRevision: 2 });
    expect(await codeOf(f.admin.mutation(api.fathom.closerConnections.disconnectMine, {}))).toBe(
      "auth.insufficient_permissions",
    );
  });

  it("disconnectCloser lets an admin of the same tenant disconnect a closer", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId);
    await f.admin.mutation(api.fathom.closerConnections.disconnectCloser, { connectionId });
    expect(await connectionDoc(f, connectionId)).toMatchObject({
      status: "disconnecting",
      revision: 2,
      disconnectReason: "admin",
      disconnectedByUserId: f.adminId,
    });
    expect(await grantDoc(f, grantId)).toMatchObject({ state: "retired" });
  });

  it("disconnectCloser refuses a closer and another tenant's admin", async () => {
    const f = await fixture();
    const { connectionId } = await seedConnection(f, f.closerId);
    const before = await connectionDoc(f, connectionId);
    expect(
      await codeOf(f.closer.mutation(api.fathom.closerConnections.disconnectCloser, { connectionId })),
    ).toBe("auth.insufficient_permissions");
    expect(
      await codeOf(f.adminB.mutation(api.fathom.closerConnections.disconnectCloser, { connectionId })),
    ).toBe("fathom.connection_not_found");
    expect(await connectionDoc(f, connectionId)).toEqual(before);
  });
});

describe("closerConnections.approveCandidate", () => {
  it("can't be called by a closer", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    expect(
      await codeOf(
        f.closer.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT }),
      ),
    ).toBe("auth.insufficient_permissions");
    expect((await grantDoc(f, grantId))!.candidate?.email).toBe(ALT);
  });

  it("proves the login, clears the candidate, reopens history and schedules the import", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    const approvedAt = NOW + 2 * HOUR;
    vi.setSystemTime(approvedAt);
    await f.admin.mutation(api.fathom.closerConnections.approveCandidate, {
      connectionId,
      grantId,
      email: "  ALT@Fathom.Example ",
    });
    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({
      provenEmail: ALT,
      provenBy: "admin",
      provenByUserId: f.adminId,
      provenAt: approvedAt,
      historyEpoch: 2,
      history: {
        fromMs: approvedAt - 90 * DAY,
        toMs: approvedAt,
        emails: ["closer@example.com", ALT],
        epoch: 2,
        startedAt: approvedAt,
      },
    });
    expect(grant!.candidate).toBeUndefined();
    expect(grant!.historyDoneAt).toBeUndefined();
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active", accountEmail: ALT });
    expect(
      (await scheduled(f)).some((j) => j.name.includes("kickGrant") && j.args[0]?.grantId === grantId),
    ).toBe(true);
    const view = await f.closer.query(api.fathom.closerConnections.mine, {});
    expect(view.connection).toMatchObject({ provenBy: "admin", accountEmail: ALT, historyImporting: true });
  });

  it("refuses an approval pinned to another grant, or after the candidate email changed", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    const { grantId: otherGrant } = await seedConnection(f, f.otherId, { candidate: ALT });
    const before = await grantDoc(f, grantId);
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.approveCandidate, {
          connectionId,
          grantId: otherGrant,
          email: ALT,
        }),
      ),
    ).toBe("fathom.approval_stale");
    await f.t.run((ctx) =>
      ctx.db.patch("fathomGrants", grantId, {
        candidate: { ...before!.candidate!, email: "changed@fathom.example" },
      }),
    );
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT }),
      ),
    ).toBe("fathom.approval_stale");
    const after = await grantDoc(f, grantId);
    expect(after!.provenEmail).toBeUndefined();
    expect(after!.candidate?.email).toBe("changed@fathom.example");
  });

  it("refuses an email that is another active user's Magnus email and keeps the connection active", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, {
      candidate: "other@example.com",
    });
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.approveCandidate, {
          connectionId,
          grantId,
          email: "other@example.com",
        }),
      ),
    ).toBe("fathom.approval_refused");
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
    const grant = await grantDoc(f, grantId);
    expect(grant!.provenEmail).toBeUndefined();
    expect(grant!.candidate?.email).toBe("other@example.com");
  });

  it("refuses an email already approved for another closer's current grant", async () => {
    const f = await fixture();
    await seedConnection(f, f.otherId, { provenEmail: ALT, provenBy: "admin", accountEmail: ALT });
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT }),
      ),
    ).toBe("fathom.approval_refused");
    expect(await connectionDoc(f, connectionId)).toMatchObject({ status: "active" });
    expect((await connectionDoc(f, connectionId))!.accountEmail).toBeUndefined();
    expect((await grantDoc(f, grantId))!.provenEmail).toBeUndefined();
  });

  it("refuses another tenant's admin", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    expect(
      await codeOf(
        f.adminB.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT }),
      ),
    ).toBe("fathom.connection_not_found");
    expect((await grantDoc(f, grantId))!.provenEmail).toBeUndefined();
  });
});

describe("closerConnections.importPastRecordings", () => {
  const historyReceipt = (f: Fixture, grantId: Id<"fathomGrants">, epoch: number, status: "pending" | "dropped") =>
    f.t.run((ctx) => ctx.db.insert("fathomWebhookEvents", {
      tenantId: f.tenantId,
      grantId,
      webhookMessageId: `hist:${grantId}:${epoch}:42`,
      fromHistory: true,
      status,
      receivedAt: NOW,
      payload: "",
    }));

  it("can't be called by a closer or another tenant's admin", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId);
    expect(await codeOf(f.closer.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId })))
      .toBe("auth.insufficient_permissions");
    expect(await codeOf(f.adminB.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId })))
      .not.toBe("resolved");
    expect((await grantDoc(f, grantId))!.history).toBeUndefined();
  });

  it("reopens the 90-day import under a new epoch, so a dropped recording is listed again", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId);
    await historyReceipt(f, grantId, 1, "dropped");
    const at = NOW + HOUR;
    vi.setSystemTime(at);
    await f.admin.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId });

    const grant = await grantDoc(f, grantId);
    expect(grant).toMatchObject({
      historyEpoch: 2,
      history: { fromMs: at - 90 * DAY, toMs: at, emails: ["closer@example.com"], epoch: 2, startedAt: at },
    });
    expect(grant!.historyDoneAt).toBeUndefined();
    expect(
      (await scheduled(f)).some((j) => j.name.includes("kickGrant") && j.args[0]?.grantId === grantId),
    ).toBe(true);
    // The earlier import's dropped receipt doesn't hide the recording from the new one.
    expect(await f.t.query(internal.fathom.closerSync.unseen, {
      tenantId: f.tenantId,
      items: [{ recordingId: 42, webhookMessageId: `hist:${grantId}:2:42` }],
    })).toEqual([42]);
  });

  it("refuses while an import is open or its receipts are unfinished", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId);
    await historyReceipt(f, grantId, 1, "pending");
    expect(await codeOf(f.admin.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId })))
      .toBe("fathom.import_running");

    await f.t.run(async (ctx) => {
      for (const e of await ctx.db.query("fathomWebhookEvents").take(10)) await ctx.db.delete("fathomWebhookEvents", e._id);
      await ctx.db.patch("fathomGrants", grantId, {
        history: { fromMs: NOW - 90 * DAY, toMs: NOW, emails: ["closer@example.com"], epoch: 1, startedAt: NOW },
      });
    });
    expect(await codeOf(f.admin.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId })))
      .toBe("fathom.import_running");
    expect((await grantDoc(f, grantId))!.historyEpoch).toBe(1);
  });

  it("refuses a connection that needs reconnecting or a grant the admin didn't see", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { status: "needs_reconnect" });
    expect(await codeOf(f.admin.mutation(api.fathom.closerConnections.importPastRecordings, { connectionId, grantId })))
      .toBe("fathom.import_stale");
    const active = await seedConnection(f, f.otherId);
    expect(await codeOf(f.admin.mutation(api.fathom.closerConnections.importPastRecordings, {
      connectionId: active.connectionId,
      grantId,
    }))).toBe("fathom.import_stale");
  });
});

describe("closerConnections candidate rejection and reset", () => {
  it("rejectMyCandidate clears the closer's candidate and remembers the email", async () => {
    const f = await fixture();
    const { grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    // A screen showing another login can't reject the current one.
    expect(
      await codeOf(
        f.closer.mutation(api.fathom.closerConnections.rejectMyCandidate, { grantId, email: "older@x.example" }),
      ),
    ).toBe("fathom.approval_stale");
    expect((await grantDoc(f, grantId))!.candidate?.email).toBe(ALT);
    await f.closer.mutation(api.fathom.closerConnections.rejectMyCandidate, { grantId, email: ALT });
    const grant = await grantDoc(f, grantId);
    expect(grant!.candidate).toBeUndefined();
    expect(grant!.rejectedEmails).toEqual([ALT]);
    expect(
      await codeOf(f.admin.mutation(api.fathom.closerConnections.rejectMyCandidate, { grantId, email: ALT })),
    ).toBe("auth.insufficient_permissions");
  });

  it("rejectCandidate lets an admin of the same tenant clear the candidate", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    expect(
      await codeOf(f.adminB.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: ALT })),
    ).toBe("fathom.connection_not_found");
    expect(
      await codeOf(f.closer.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: ALT })),
    ).toBe("auth.insufficient_permissions");
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: "older@x.example" }),
      ),
    ).toBe("fathom.approval_stale");
    expect((await grantDoc(f, grantId))!.candidate?.email).toBe(ALT);
    await f.admin.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: ALT });
    const grant = await grantDoc(f, grantId);
    expect(grant!.candidate).toBeUndefined();
    expect(grant!.rejectedEmails).toEqual([ALT]);
  });

  it("resetAccount clears an admin-approved login", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, {
      provenEmail: ALT,
      provenBy: "admin",
      accountEmail: ALT,
    });
    await f.t.run((ctx) => ctx.db.patch("fathomGrants", grantId, { provenByUserId: f.adminId }));
    expect(
      await codeOf(f.adminB.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT })),
    ).toBe("fathom.connection_not_found");
    expect(
      await codeOf(f.closer.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT })),
    ).toBe("auth.insufficient_permissions");
    expect(
      await codeOf(
        f.admin.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: "older@x.example" }),
      ),
    ).toBe("fathom.approval_stale");
    await f.admin.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT });
    const grant = await grantDoc(f, grantId);
    expect(grant!.provenEmail).toBeUndefined();
    expect(grant!.provenBy).toBeUndefined();
    expect(grant!.provenAt).toBeUndefined();
    expect(grant!.provenByUserId).toBeUndefined();
    expect(grant!.state).toBe("active");
    const connection = await connectionDoc(f, connectionId);
    expect(connection!.accountEmail).toBeUndefined();
    expect(connection!.previousAccountEmails).toEqual([ALT]);
    expect(connection!.status).toBe("active");
  });
});

describe("closerConnections stale screens", () => {
  it("refuses Reject and Reset from a screen whose login changed meanwhile", async () => {
    const f = await fixture();
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    await f.admin.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT });
    // An approval landed while another screen still showed Reject.
    expect(
      await codeOf(f.admin.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: ALT })),
    ).toBe("fathom.approval_stale");
    expect(
      await codeOf(f.closer.mutation(api.fathom.closerConnections.rejectMyCandidate, { grantId, email: ALT })),
    ).toBe("fathom.approval_stale");
    expect((await grantDoc(f, grantId))!.provenEmail).toBe(ALT);
    await f.admin.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT });
    // The proof is already gone: a second Reset from an old screen is refused.
    expect(
      await codeOf(f.admin.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT })),
    ).toBe("fathom.approval_stale");
  });
});

describe("closerConnections access", () => {
  async function calls(f: Fixture) {
    const { connectionId, grantId } = await seedConnection(f, f.closerId, { candidate: ALT });
    const fns = {
      mine: (as: Fixture["t"]) => as.query(api.fathom.closerConnections.mine, {}),
      settings: (as: Fixture["t"]) => as.query(api.fathom.closerConnections.settings, {}),
      disconnectMine: (as: Fixture["t"]) => as.mutation(api.fathom.closerConnections.disconnectMine, {}),
      disconnectCloser: (as: Fixture["t"]) =>
        as.mutation(api.fathom.closerConnections.disconnectCloser, { connectionId }),
      approveCandidate: (as: Fixture["t"]) =>
        as.mutation(api.fathom.closerConnections.approveCandidate, { connectionId, grantId, email: ALT }),
      rejectMyCandidate: (as: Fixture["t"]) =>
        as.mutation(api.fathom.closerConnections.rejectMyCandidate, { grantId, email: ALT }),
      rejectCandidate: (as: Fixture["t"]) =>
        as.mutation(api.fathom.closerConnections.rejectCandidate, { connectionId, grantId, email: ALT }),
      resetAccount: (as: Fixture["t"]) =>
        as.mutation(api.fathom.closerConnections.resetAccount, { connectionId, grantId, email: ALT }),
    };
    return { connectionId, grantId, fns };
  }
  const closerFns = new Set(["mine", "disconnectMine", "rejectMyCandidate"]);

  it("rejects unauthenticated callers on every public function", async () => {
    const f = await fixture();
    const { fns } = await calls(f);
    for (const [name, call] of Object.entries(fns))
      expect([name, await codeOf(call(f.t))]).toEqual([name, "auth.not_authenticated"]);
  });

  it("rejects a user presenting another organization on every public function", async () => {
    const f = await fixture();
    const { fns, connectionId, grantId } = await calls(f);
    const before = { c: await connectionDoc(f, connectionId), g: await grantDoc(f, grantId) };
    for (const [name, call] of Object.entries(fns)) {
      const as = closerFns.has(name) ? f.closerWrongOrg : f.adminWrongOrg;
      expect([name, await codeOf(call(as as Fixture["t"]))]).toEqual([
        name,
        "auth.organization_mismatch",
      ]);
    }
    expect(await connectionDoc(f, connectionId)).toEqual(before.c);
    expect(await grantDoc(f, grantId)).toEqual(before.g);
  });

  it("never lets another tenant's caller read or change this tenant's connection", async () => {
    const f = await fixture();
    const { fns, connectionId, grantId } = await calls(f);
    const before = { c: await connectionDoc(f, connectionId), g: await grantDoc(f, grantId) };
    for (const [name, call] of Object.entries(fns)) {
      const as = (closerFns.has(name) ? f.closerB : f.adminB) as Fixture["t"];
      const result = await call(as).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, code: getErrorCode(error) }),
      );
      if (result.ok) expect(JSON.stringify(result.value), name).not.toContain(connectionId);
      else expect([name, result.code]).toEqual([name, "fathom.connection_not_found"]);
    }
    expect(await connectionDoc(f, connectionId)).toEqual(before.c);
    expect(await grantDoc(f, grantId)).toEqual(before.g);
  });
});
