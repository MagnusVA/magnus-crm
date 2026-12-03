import rateLimiter from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getErrorCode } from "../../lib/errors";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import {
  registerComponents,
  qualifiedLifecycle,
} from "../../tests/bookingHarness";
import { initialSettings } from "../callInsights/settings";
import { sealSecret, sha256Hex } from "../lib/secretBox";
import { grantAad } from "./config";
import { insertReceipt } from "./ingest";
import { meetingSchema, recordingFields } from "./validators";
import { verifyFathomSignature } from "./webhook";
import { attachRecordingCore } from "./recordings";
import { readTranscriptPage } from "./transcript";

const tokenKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const accessToken = "test-closer-access";
const refreshToken = "test-closer-refresh";
const fathomBase = "https://api.fathom.ai/external/v1";
const tokenUrl = `${fathomBase}/oauth2/token`;
const summaryUrl = `${fathomBase}/recordings/42/summary`;
const transcriptUrl = `${fathomBase}/recordings/42/transcript`;
const routeKey = "closer_webhook_key_with_32_characters";

vi.mock("../auth", () => ({ authKit: { registerRoutes: () => {} } }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-03T18:00:00Z"));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("FATHOM_CLIENT_ID", "fathom-test-client");
  vi.stubEnv("FATHOM_CLIENT_SECRET", "fathom-test-secret");
  vi.stubEnv("FATHOM_TOKEN_KEY", tokenKey);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
  vi.stubEnv("CONVEX_SITE_URL", "https://site.example.com");
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const secret = `whsec_${btoa("test-secret-with-enough-entropy")}`;
async function signedHeaders(
  body: string,
  id = "message-one",
  stamp = String(Math.floor(Date.now() / 1000)),
) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("test-secret-with-enough-entropy"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${stamp}.${body}`),
    ),
  );
  return new Headers({
    "webhook-id": id,
    "webhook-timestamp": stamp,
    "webhook-signature": `v1,${btoa(String.fromCharCode(...bytes))}`,
  });
}
async function fixture() {
  const t = convexTest({ schema, modules: convexTestModules });
  registerComponents(t);
  rateLimiter.register(t);
  const fetch = mockFathom();
  const ids = await t.run(async (ctx) => {
    const tenantId = await ctx.db.insert("tenants", {
      companyName: "Test",
      contactEmail: "owner@example.com",
      workosOrgId: "org_test",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    const closerId = await ctx.db.insert("users", {
      tenantId,
      email: "closer@example.com",
      workosUserId: "user_closer",
      role: "closer",
      isActive: true,
    });
    const otherId = await ctx.db.insert("users", {
      tenantId,
      email: "other@example.com",
      workosUserId: "user_other",
      role: "closer",
      isActive: true,
    });
    const adminId = await ctx.db.insert("users", {
      tenantId,
      email: "admin@example.com",
      workosUserId: "user_admin",
      role: "tenant_admin",
      isActive: true,
    });
    const connectionId = await ctx.db.insert("fathomCloserConnections", {
      tenantId,
      userId: closerId,
      revision: 1,
      status: "active",
      connectedAt: Date.now(),
    });
    const grantKey = "test-grant";
    const grantId = await ctx.db.insert("fathomGrants", {
      tenantId,
      connectionId,
      userId: closerId,
      grantKey,
      state: "active",
      accessTokenEnc: await sealSecret(tokenKey, accessToken, grantAad(tenantId, grantKey, "access")),
      refreshTokenEnc: await sealSecret(tokenKey, refreshToken, grantAad(tenantId, grantKey, "refresh")),
      accessExpiresAt: Date.now() + 3600_000,
      tokenVersion: 1,
      liveWatermark: Date.now(),
      historyEpoch: 0,
    });
    await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
    return { tenantId, closerId, otherId, adminId, connectionId, grantId, grantKey };
  });
  return {
    t,
    fetch,
    ...ids,
    closer: t.withIdentity({ subject: "user_closer", org_id: "org_test" }),
    admin: t.withIdentity({ subject: "user_admin", org_id: "org_test" }),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function payload(overrides: Record<string, unknown> = {}) {
  return {
    recording_id: 42,
    title: "Sales call",
    meeting_title: "Intro",
    url: "https://fathom.video/calls/42",
    share_url: "https://fathom.video/share/42",
    recorded_by: { email: "closer@example.com", name: "Closer in Fathom" },
    recording_start_time: new Date(Date.now() - 3600_000).toISOString(),
    recording_end_time: new Date(Date.now()).toISOString(),
    scheduled_start_time: new Date(Date.now() - 3600_000).toISOString(),
    scheduled_end_time: new Date(Date.now()).toISOString(),
    calendar_invitees_domains_type: "one_or_more_external",
    calendar_invitees: [{ email: "prospect@example.com", is_external: true }],
    transcript: [
      {
        speaker: {
          display_name: "Closer",
          matched_calendar_invitee_email: "closer@example.com",
        },
        timestamp: "00:00:01",
        text: "Hello",
      },
      {
        speaker: { display_name: "Prospect" },
        timestamp: "00:00:02",
        text: "Hi",
      },
    ],
    default_summary: { markdown_formatted: "Summary" },
    action_items: [
      {
        description: "Send proposal",
        assignee: { email: "closer@example.com" },
        recording_timestamp: "00:01:00",
      },
    ],
    ...overrides,
  };
}
function mockFathom(
  respond: (url: string, init: RequestInit) => Response | Promise<Response> = (url) => {
    throw new Error(`Unexpected fetch to ${url}`);
  },
) {
  const fetch = vi.fn((url: string, init: RequestInit) => respond(url, init));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function receive(
  f: Fixture,
  data = payload(),
  message = "message-one",
  feed: "oauth" | "sync" = "oauth",
) {
  const payloadStorageId = await f.t.run((ctx) =>
    ctx.storage.store(new Blob([JSON.stringify(data)], { type: "application/json" })),
  );
  const webhookMessageId = `${feed}:${f.grantId}:${message}`;
  if (feed === "oauth") {
    expect(await f.t.mutation(internal.fathom.ingest.receive, {
      grantId: f.grantId,
      webhookMessageId,
      payloadStorageId,
    })).toBe(true);
  } else {
    expect(await f.t.run(async (ctx) => {
      const grant = await ctx.db.get("fathomGrants", f.grantId);
      if (!grant) throw new Error("Missing grant");
      return insertReceipt(ctx, { grant, webhookMessageId, payloadStorageId });
    })).toBe(true);
  }
  const event = await f.t.run((ctx) =>
    ctx.db
      .query("fathomWebhookEvents")
      .withIndex("by_tenantId_and_webhookMessageId", (q) =>
        q.eq("tenantId", f.tenantId).eq("webhookMessageId", webhookMessageId),
      )
      .unique(),
  );
  if (!event) throw new Error("Missing receipt");
  return { event, payloadStorageId };
}

async function ingest(f: Fixture, data = payload(), message = "message-one") {
  const receipt = await receive(f, data, message);
  await f.t.action(internal.fathom.ingest.process, { eventId: receipt.event._id });
  return receipt;
}

async function storageIds(f: Fixture) {
  return f.t.run(async (ctx) => (await ctx.db.system.query("_storage").take(20)).map((file) => file._id));
}

async function grant(f: Fixture) {
  return f.t.run((ctx) => ctx.db.get("fathomGrants", f.grantId));
}

async function connection(f: Fixture) {
  return f.t.run((ctx) => ctx.db.get("fathomCloserConnections", f.connectionId));
}

async function legacyConnection(f: Fixture) {
  return f.t.run((ctx) => ctx.db.insert("tenantFathomConnections", {
    tenantId: f.tenantId,
    apiKey: "test-legacy-key",
    keyLast4: "-key",
    webhookSecret: secret,
    webhookId: "legacy-hook",
    connectionStatus: "connected",
    triggeredFor: [],
    connectedByUserId: f.adminId,
    connectedAt: Date.now(),
  }));
}

async function reserveRoute(f: Fixture, ready: boolean) {
  const routeKeyHash = await sha256Hex(routeKey);
  const webhookSecretEnc = ready
    ? await sealSecret(tokenKey, secret, grantAad(f.tenantId, f.grantKey, "webhookSecret"))
    : undefined;
  await f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, {
    routeKeyHash,
    webhookSecretEnc,
    routeReservedAt: Date.now(),
  }));
}

async function meeting(
  f: Fixture,
  args: {
    at?: number;
    userId?: Id<"users">;
    email?: string;
    name?: string;
    joinUrl?: string;
    status?: Doc<"meetings">["status"];
  } = {},
) {
  return f.t.run(async (ctx) => {
    const leadId = await ctx.db.insert("leads", {
      tenantId: f.tenantId,
      status: "active",
      firstSeenAt: Date.now(),
      updatedAt: Date.now(),
      ...qualifiedLifecycle(Date.now()),
    });
    const opportunityId = await ctx.db.insert("opportunities", {
      tenantId: f.tenantId,
      leadId,
      assignedCloserId: args.userId ?? f.closerId,
      stage: "booked",
      outcome: "open",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    if (args.email)
      await ctx.db.insert("leadIdentifiers", {
        tenantId: f.tenantId,
        leadId,
        type: "email",
        value: args.email,
        rawValue: args.email,
        confidence: "verified",
        source: "manual_entry",
        createdAt: Date.now(),
      });
    return ctx.db.insert("meetings", {
      tenantId: f.tenantId,
      opportunityId,
      assignedCloserId: args.userId ?? f.closerId,
      calendlyEventUri: `event-${opportunityId}`,
      calendlyInviteeUri: `invitee-${opportunityId}`,
      scheduledAt: args.at ?? Date.now() - 3600_000,
      durationMinutes: 60,
      status: args.status ?? "scheduled",
      createdAt: Date.now(),
      meetingJoinUrl: args.joinUrl,
      ...(args.name ? { leadName: args.name } : {}),
    });
  });
}
/** A transcript where the closer and one named guest each say a real sentence. */
function spoken(guest: string, guestAt = "00:00:20") {
  return [
    {
      speaker: { display_name: "Closer", matched_calendar_invitee_email: "closer@example.com" },
      timestamp: "00:00:01",
      text: "Thanks for joining today, tell me a little about your business.",
    },
    {
      speaker: { display_name: guest },
      timestamp: guestAt,
      text: "Sure, we coach about twenty clients a month and want to double that.",
    },
  ];
}
async function recordings(f: Fixture) {
  return f.t.run((ctx) =>
    ctx.db
      .query("callRecordings")
      .withIndex("by_tenantId_and_fathomRecordingId", (q) =>
        q.eq("tenantId", f.tenantId),
      )
      .take(100),
  );
}

describe("Fathom webhook", () => {
  it("verifies the raw body, signature versions, timestamp tolerance and tampering", async () => {
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    expect(await verifyFathomSignature(secret, headers, body)).toBe(true);
    headers.set(
      "webhook-signature",
      `v2,garbage v1,%%% ${headers.get("webhook-signature")}`,
    );
    expect(await verifyFathomSignature(secret, headers, body)).toBe(true);
    expect(await verifyFathomSignature(secret, headers, `${body} `)).toBe(
      false,
    );
    expect(
      await verifyFathomSignature(
        secret,
        await signedHeaders(
          body,
          "old",
          String(Math.floor(Date.now() / 1000) - 301),
        ),
        body,
      ),
    ).toBe(false);
    expect(
      await verifyFathomSignature(
        secret,
        await signedHeaders(
          body,
          "future",
          String(Math.floor(Date.now() / 1000) + 301),
        ),
        body,
      ),
    ).toBe(false);
    headers.set("webhook-timestamp", "garbage");
    expect(await verifyFathomSignature(secret, headers, body)).toBe(false);
  });

  it("returns 404 for an unknown grant route and the removed team webhook", async () => {
    const f = await fixture();
    const connectionId = await legacyConnection(f);
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    for (const url of [`/webhooks/fathom/g/${routeKey}`, `/webhooks/fathom?c=${connectionId}`]) {
      expect((await f.t.fetch(url, { method: "POST", headers, body })).status).toBe(404);
    }
    expect(await storageIds(f)).toEqual([]);
  });

  it("returns 503 while a grant route has no webhook secret", async () => {
    const f = await fixture();
    await reserveRoute(f, false);
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    expect((await f.t.fetch(`/webhooks/fathom/g/${routeKey}`, {
      method: "POST", headers, body,
    })).status).toBe(503);
    expect(await storageIds(f)).toEqual([]);
  });

  it("rejects a bad signature without storing a receipt or payload", async () => {
    const f = await fixture();
    await reserveRoute(f, true);
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    expect((await f.t.fetch(`/webhooks/fathom/g/${routeKey}`, {
      method: "POST", headers, body: `${body} `,
    })).status).toBe(401);
    expect(await storageIds(f)).toEqual([]);
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5))).toEqual([]);
    expect((await connection(f))?.lastWebhookAt).toBeUndefined();
  });

  it("accepts a delivery signed with the app's webhook secret only when it's set", async () => {
    const f = await fixture();
    await reserveRoute(f, true);
    // The webhook's own stored secret differs; Fathom signed with the app's.
    const own = `whsec_${btoa("a-different-per-webhook-secret")}`;
    const sealed = await sealSecret(tokenKey, own, grantAad(f.tenantId, f.grantKey, "webhookSecret"));
    await f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, { webhookSecretEnc: sealed }));
    const body = JSON.stringify(payload());
    const post = async (id: string) =>
      (await f.t.fetch(`/webhooks/fathom/g/${routeKey}`, {
        method: "POST", headers: await signedHeaders(body, id), body,
      })).status;

    expect(await post("without-app-secret")).toBe(401);
    vi.stubEnv("FATHOM_WEBHOOK_SECRET", secret);
    expect(await post("with-app-secret")).toBe(200);
    const receipts = await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5));
    expect(receipts.map((r) => r.webhookMessageId)).toEqual([`oauth:${f.grantId}:with-app-secret`]);
  });

  it.each(["missing", "stale"])("rejects a %s webhook timestamp before reading the body", async (kind) => {
    const f = await fixture();
    await reserveRoute(f, true);
    const stamp = Math.floor(Date.now() / 1000) - (kind === "stale" ? 301 : 0);
    const headers = await signedHeaders(JSON.stringify(payload()), "bad-timestamp", String(stamp));
    if (kind === "missing") headers.delete("webhook-timestamp");
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Webhook body could not be read"));
      },
    });
    const request = { method: "POST", headers, body, duplex: "half" };

    expect((await f.t.fetch(`/webhooks/fathom/g/${routeKey}`, request)).status).toBe(401);
    expect(await storageIds(f)).toEqual([]);
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5))).toEqual([]);
  });

  it("stores one pending receipt and deletes the duplicate webhook payload", async () => {
    const f = await fixture();
    await reserveRoute(f, true);
    const url = `/webhooks/fathom/g/${routeKey}`;
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    expect((await f.t.fetch(url, { method: "POST", headers, body })).status).toBe(200);
    const rows = await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5));
    expect(rows).toHaveLength(1);
    const [receipt] = rows;
    expect(receipt).toMatchObject({
      grantId: f.grantId,
      webhookMessageId: `oauth:${f.grantId}:message-one`,
      status: "pending",
    });
    expect((await connection(f))?.lastWebhookAt).toBe(Date.now());
    const payloadId = receipt.payloadStorageId;
    if (!payloadId) throw new Error("Missing webhook payload");
    const stored = await f.t.run(async (ctx) => (await ctx.storage.get(payloadId))?.text());
    expect(stored).toBe(body);

    expect((await f.t.fetch(url, { method: "POST", headers, body })).status).toBe(200);
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5))).toEqual(rows);
    expect(await storageIds(f)).toEqual([payloadId]);
  });

  it("returns 404 for a signed delivery on a retired grant route", async () => {
    const f = await fixture();
    await reserveRoute(f, true);
    await f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, { state: "retired" }));
    const body = JSON.stringify(payload());
    const headers = await signedHeaders(body);
    expect((await f.t.fetch(`/webhooks/fathom/g/${routeKey}`, {
      method: "POST", headers, body,
    })).status).toBe(404);
    expect(await storageIds(f)).toEqual([]);
  });
});
describe("Fathom matching", () => {
  it("matches the invited prospect's booking, emits once and leaves meeting attendance unchanged", async () => {
    const f = await fixture(),
      meetingId = await meeting(f, { email: "prospect@example.com" });
    await ingest(f);
    await ingest(f, payload(), "message-two");
    const rows = await recordings(f);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      meetingId,
      matchMethod: "time_email",
      matchStatus: "matched",
      scope: "single",
    });
    const m = await f.t.run((ctx) => ctx.db.get("meetings", meetingId));
    expect(m?.status).toBe("scheduled");
    expect(m?.heldMarkedAt).toBeUndefined();
    const events = await f.t.run((ctx) =>
      ctx.db
        .query("domainEvents")
        .withIndex("by_tenantId_and_eventType_and_occurredAt", (q) =>
          q
            .eq("tenantId", f.tenantId)
            .eq("eventType", "meeting.recording_matched"),
        )
        .take(10),
    );
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe("system");
    expect(
      await f.closer.query(api.fathom.recordings.forMeeting, { meetingId }),
    ).toMatchObject({
      summary: "Summary",
      minutes: 60,
      transcriptPageCount: 1,
    });
    const transcript = await f.t.run((ctx) =>
      readTranscriptPage(ctx, rows[0]._id, 2, 1),
    );
    expect(transcript).toMatchObject({
      page: 2,
      pageCount: 2,
      lines: [{ speaker: "Prospect", text: "Hi" }],
    });
  });

  it("never matches on time alone: the nearby booking is only suggested", async () => {
    const f = await fixture(),
      meetingId = await meeting(f);
    await ingest(f);
    const [row, ...rest] = await recordings(f);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ matchStatus: "unmatched", suggestedMeetingIds: [meetingId] });
    expect(row.meetingId).toBeUndefined();
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId })).toBeNull();
  });

  it("matches by the name the prospect spoke under", async () => {
    const f = await fixture();
    const meetingId = await meeting(f, { name: "Dana Whitfield" });
    await ingest(f, payload({ calendar_invitees: [{ email: "closer@example.com", is_external: false }], transcript: spoken("Dana Whitfield") }));
    expect(await recordings(f)).toMatchObject([
      { meetingId, matchMethod: "speaker_name", matchStatus: "matched", scope: "single" },
    ]);
  });

  it.each(["tie", "none", "placeholder"])(
    "leaves the recording unmatched without one clear person: %s",
    async (mode) => {
      const f = await fixture();
      if (mode !== "none") {
        const email = mode === "placeholder" ? "email@gmail.com" : "prospect@example.com";
        await meeting(f, { email });
        await meeting(f, { email: mode === "tie" ? email : undefined });
      }
      await ingest(
        f,
        payload({
          calendar_invitees: [
            { email: mode === "placeholder" ? "email@gmail.com" : "prospect@example.com", is_external: true },
          ],
        }),
      );
      const rows = await recordings(f);
      expect(rows).toHaveLength(1);
      expect(rows[0].matchStatus).toBe("unmatched");
    },
  );

  it("holds a recording with another booking inside it as a source with a waiting part", async () => {
    const f = await fixture();
    const start = Date.now() - 3600_000;
    const meetingId = await meeting(f, { email: "prospect@example.com", at: start });
    const laterId = await meeting(f, { at: start + 30 * 60_000 });
    await ingest(f);
    const rows = await recordings(f);
    const source = rows.find((row) => !row.sourceRecordingId)!;
    const parts = rows.filter((row) => row.sourceRecordingId);
    expect(source).toMatchObject({
      matchStatus: "matched",
      scope: "shared",
      reviewState: "needs_review",
      reviewReason: "split_needed",
      suggestedMeetingIds: [laterId],
    });
    expect(source.meetingId).toBeUndefined();
    expect(parts).toMatchObject([
      { meetingId, sourceRecordingId: source._id, matchStatus: "matched", matchMethod: "time_email" },
    ]);
    expect(parts[0].transcriptStorageId).toBeUndefined();
    expect(parts[0].summaryMarkdown).toBeUndefined();
    // The meeting has a recording, with nothing of it readable yet.
    expect(await f.closer.query(api.fathom.recordings.forMeeting, { meetingId })).toMatchObject({
      part: "waiting",
      transcriptPageCount: 0,
      actionItems: [],
    });
    expect(await f.t.run((ctx) => readTranscriptPage(ctx, parts[0]._id, 1, 100))).toMatchObject({ lines: [] });
    // Nor is the source's transcript: it holds more than one call.
    expect(await f.t.run((ctx) => readTranscriptPage(ctx, source._id, 1, 100))).toMatchObject({ lines: [] });
  });
});
describe("Fathom assignment and retention", () => {
  it("enforces closer ownership and lets admins reassign, without recording attendance", async () => {
    const f = await fixture();
    await ingest(f);
    const [recording] = await recordings(f);
    const own = await meeting(f),
      other = await meeting(f, { userId: f.otherId });
    const actor = {
      tenantId: f.tenantId,
      userId: f.closerId,
      role: "closer" as const,
    };
    await expect(
      f.t.run((ctx) =>
        attachRecordingCore(ctx, actor, {
          recordingId: recording._id,
          meetingId: other,
        }),
      ),
    ).rejects.toThrow("cannot access");
    await expect(
      f.t.run((ctx) =>
        attachRecordingCore(
          ctx,
          { ...actor, userId: f.otherId },
          { recordingId: recording._id, notASalesCall: true },
        ),
      ),
    ).rejects.toThrow("cannot assign");
    await f.t.run((ctx) =>
      attachRecordingCore(ctx, actor, {
        recordingId: recording._id,
        meetingId: own,
      }),
    );
    await expect(
      f.t.run((ctx) =>
        attachRecordingCore(ctx, actor, {
          recordingId: recording._id,
          notASalesCall: true,
        }),
      ),
    ).rejects.toThrow("cannot assign");
    await f.admin.mutation(api.fathom.recordings.attach, {
      recordingId: recording._id,
      meetingId: other,
    });
    expect((await recordings(f))[0]).toMatchObject({
      meetingId: other,
      matchedByUserId: f.adminId,
      matchMethod: "manual",
    });
    expect(
      (await f.t.run((ctx) => ctx.db.get("meetings", other)))?.heldMarkedAt,
    ).toBeUndefined();
  });
  it("lets the closer mark their unmatched recording Not a sales call", async () => {
    const f = await fixture();
    await ingest(f);
    const [r] = await recordings(f);
    await f.closer.mutation(api.fathom.recordings.attach, {
      recordingId: r._id,
      notASalesCall: true,
    });
    expect((await recordings(f))[0].matchStatus).toBe("ignored");
    expect(
      (await f.closer.query(api.fathom.recordings.unmatched, {})).recordings,
    ).toHaveLength(0);
  });
  it("purges raw events and expired transcripts, preserving summaries", async () => {
    const f = await fixture();
    const { event, payloadStorageId } = await ingest(f);
    const [r] = await recordings(f);
    const transcriptStorageId = r.transcriptStorageId;
    if (!transcriptStorageId) throw new Error("Missing transcript before purge");
    vi.setSystemTime(Date.now() + 91 * 86400_000);
    await f.t.mutation(internal.fathom.maintenance.purge, {});
    const [row] = await recordings(f);
    expect(row.summaryMarkdown).toBe("Summary");
    expect(row.transcriptStorageId).toBeUndefined();
    expect(row.transcriptDeletedAt).toBe(Date.now());
    expect(await f.t.run((ctx) => ctx.db.system.get("_storage", transcriptStorageId))).toBeNull();
    expect(await f.t.run((ctx) => ctx.db.system.get("_storage", payloadStorageId))).toBeNull();
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id))).toBeNull();
  });
});

const alternateEmail = "closer@personal.example";

async function approveAlternateEmail(f: Fixture, email = alternateEmail) {
  await f.t.run(async (ctx) => {
    await ctx.db.patch("fathomGrants", f.grantId, {
      provenEmail: email,
      provenBy: "admin",
      provenByUserId: f.adminId,
      provenAt: Date.now() - 3600_000,
    });
    await ctx.db.patch("fathomCloserConnections", f.connectionId, {
      accountEmail: email,
    });
  });
}

async function expectDiscarded(f: Fixture, receipt: Awaited<ReturnType<typeof receive>>) {
  expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", receipt.event._id))).toBeNull();
  expect(await f.t.run((ctx) => ctx.db.system.get("_storage", receipt.payloadStorageId))).toBeNull();
}

async function classify(f: Fixture, eventId: Id<"fathomWebhookEvents">, data: ReturnType<typeof payload>) {
  const fields = recordingFields(meetingSchema.parse(data));
  return f.t.mutation(internal.fathom.ingest.classify, {
    eventId,
    recorderEmail: fields.recordedByEmail,
    recorderName: fields.recorderDisplayName,
    onlyInternal: fields.onlyInternal,
    recordingStartAt: fields.recordingStartAt,
    recordingEndAt: fields.recordingEndAt,
    title: fields.title,
  });
}

async function matchedMeetingWithHooks(f: Fixture) {
  await f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, {
    callInsights: initialSettings(f.adminId, Date.now()),
    secondOpinion: {
      mode: "on",
      monthlyCapUsd: 40,
      changedAt: Date.now(),
      changedByUserId: f.adminId,
    },
  }));
  return meeting(f, { email: "prospect@example.com", status: "no_show" });
}

async function expectMatchHooksOnce(
  f: Fixture,
  meetingId: Id<"meetings">,
  recordingId: Id<"callRecordings">,
) {
  const { events, opinions, jobs } = await f.t.run(async (ctx) => ({
    events: await ctx.db.query("domainEvents").withIndex("by_tenantId_and_eventType_and_occurredAt", (q) =>
      q.eq("tenantId", f.tenantId).eq("eventType", "meeting.recording_matched"),
    ).take(5),
    opinions: await ctx.db.query("secondOpinions").take(5),
    jobs: await ctx.db.system.query("_scheduled_functions").take(20),
  }));
  expect(events).toMatchObject([{ entityId: meetingId, source: "system" }]);
  expect(JSON.parse(events[0].metadata ?? "null")).toMatchObject({ recordingId });
  expect(opinions).toMatchObject([
    { meetingId, recordingId, trigger: "recording_matched", status: "queued" },
  ]);
  expect(jobs.filter((job) => job.name === "secondOpinion/run:run").map((job) => job.args)).toEqual([
    [{ secondOpinionId: opinions[0]._id, attempt: 0 }],
  ]);
  expect(jobs.filter((job) => job.name === "callInsights/trigger:onMatched").map((job) => job.args)).toEqual([
    [{ recordingId }],
  ]);
}

describe("Per-closer Fathom ingestion", () => {
  it("stores the grant owner's recording and queues both match hooks once", async () => {
    const f = await fixture();
    const meetingId = await matchedMeetingWithHooks(f);
    await meeting(f, { userId: f.otherId });
    const { event } = await ingest(f);
    const rows = await recordings(f);
    expect(rows).toMatchObject([{
      fathomRecordingId: 42,
      recordedByUserId: f.closerId,
      recorderDisplayName: "Closer in Fathom",
      meetingId,
      matchStatus: "matched",
      rawEventId: event._id,
    }]);
    await expectMatchHooksOnce(f, meetingId, rows[0]._id);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("drops what Fathom marks internal and keeps a call from the closer's own Zoom room", async () => {
    const f = await fixture();
    const start = Date.now() - 3600_000;
    const meetingId = await meeting(f, { at: start + 10 * 60_000, status: "held" });
    // Fathom's verdict stands even with a meeting at that time.
    const dropped = await ingest(f, payload({
      calendar_invitees_domains_type: "only_internal",
      calendar_invitees: [],
    }), "internal");
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", dropped.event._id))).toMatchObject({
      status: "dropped",
      droppedRecordedByEmail: "closer@example.com",
    });
    expect(await recordings(f)).toEqual([]);

    // An "Impromptu Zoom Meeting": external by Fathom's flag, only the closer invited.
    const kept = await ingest(f, payload({
      recording_id: 43,
      calendar_invitees: [{ email: "closer@example.com", is_external: false }],
    }), "impromptu");
    expect((await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", kept.event._id)))?.status).toBe("processed");
    expect(await recordings(f)).toMatchObject([
      { fathomRecordingId: 43, matchStatus: "unmatched", suggestedMeetingIds: [meetingId] },
    ]);
  });

  it("drops a call where only proven team members spoke, and keeps one with only the closer", async () => {
    const f = await fixture();
    const staffLine = (name: string, email: string, text: string) => ({
      speaker: { display_name: name, matched_calendar_invitee_email: email }, timestamp: "00:00:05", text,
    });
    const invitees = { calendar_invitees: [{ email: "closer@example.com", is_external: false }] };
    const team = await ingest(f, payload({
      ...invitees,
      transcript: [
        staffLine("Closer", "closer@example.com", "Let us go through the numbers for this week."),
        staffLine("Admin", "admin@example.com", "Sure, I have them ready."),
      ],
    }), "team");
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", team.event._id))).toMatchObject({
      status: "dropped",
    });
    // Fathom sometimes puts a whole sales call under the recorder's name.
    await ingest(f, payload({
      ...invitees,
      recording_id: 44,
      transcript: [staffLine("Closer", "closer@example.com", "Thanks for joining, tell me about your business.")],
    }), "alone");
    expect((await recordings(f)).map((row) => row.fathomRecordingId)).toEqual([44]);
  });

  it("still matches a canceled booking when the prospect's email points to it", async () => {
    const f = await fixture();
    const canceledId = await meeting(f, { status: "canceled", email: "prospect@example.com" });
    await meeting(f, { at: Date.now() - 3600_000 - 10 * 60_000, status: "scheduled" });
    await ingest(f);
    expect(await recordings(f)).toMatchObject([{ meetingId: canceledId, matchMethod: "time_email" }]);
  });

  it("ingests a sync recording but waits for a webhook to prove the Magnus email", async () => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch("users", f.closerId, { email: "Closer@Example.COM" }));
    await ingest(f, payload({ recorded_by: { email: alternateEmail } }), "candidate");
    const candidate = (await grant(f))?.candidate;
    expect(candidate?.email).toBe(alternateEmail);

    const { event } = await receive(f, payload({ recording_id: 43 }), "43", "sync");
    await f.t.action(internal.fathom.ingest.process, { eventId: event._id });
    expect(await recordings(f)).toMatchObject([{ fathomRecordingId: 43, recordedByUserId: f.closerId }]);
    expect((await grant(f))?.provenEmail).toBeUndefined();
    expect((await grant(f))?.candidate).toEqual(candidate);

    await ingest(f, payload({ recorded_by: { email: " closer@example.com " } }));
    expect(await grant(f)).toMatchObject({
      provenEmail: "closer@example.com",
      provenBy: "magnus_email",
      provenAt: Date.now(),
    });
    expect((await grant(f))?.candidate).toBeUndefined();
    expect((await connection(f))?.accountEmail).toBe("closer@example.com");
    expect((await recordings(f)).find((row) => row.fathomRecordingId === 42))
      .toMatchObject({ recordedByUserId: f.closerId });
  });

  it("rejects approval of a leftover candidate on a proven grant", async () => {
    const f = await fixture();
    await ingest(f, payload({ recorded_by: { email: alternateEmail } }));
    // Older grants could retain the candidate after proof by Magnus email.
    await f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, {
      provenEmail: "closer@example.com",
      provenBy: "magnus_email",
      provenAt: Date.now(),
    }));

    const approve = f.admin.mutation(api.fathom.closerConnections.approveCandidate, {
      connectionId: f.connectionId,
      grantId: f.grantId,
      email: alternateEmail,
    });
    expect(await approve.then(() => "resolved", getErrorCode)).toBe("fathom.approval_stale");
  });

  it("preserves an admin's earlier proof when the closer records under their Magnus email", async () => {
    const f = await fixture();
    await approveAlternateEmail(f);
    const before = await grant(f);
    await ingest(f);
    expect(await grant(f)).toEqual(before);
    expect((await connection(f))?.accountEmail).toBe(alternateEmail);
    expect(await recordings(f)).toMatchObject([{ recordedByUserId: f.closerId }]);
  });

  it("keeps only the first unknown webhook recorder as a candidate, without proof or history", async () => {
    const f = await fixture();
    const start = Date.now() - 3600_000;
    await meeting(f, { at: start + 30 * 60_000 });
    const first = await ingest(f, payload({
      recorded_by: { email: " Unknown@Example.net ", name: "Unknown Recorder" },
      title: "Candidate's call",
      transcript: undefined,
      default_summary: undefined,
    }));
    await expectDiscarded(f, first);
    const candidate = {
      email: "unknown@example.net",
      name: "Unknown Recorder",
      callTitle: "Candidate's call",
      recordingStartAt: start,
      matchedOwnMeeting: true,
      seenAt: Date.now(),
    };
    const afterFirst = await grant(f);
    expect(afterFirst?.candidate).toEqual(candidate);
    expect(afterFirst?.provenEmail).toBeUndefined();
    expect(afterFirst?.provenBy).toBeUndefined();
    expect(afterFirst?.history).toBeUndefined();
    expect(afterFirst?.historyEpoch).toBe(0);
    expect(afterFirst?.otherRecorderDrops ?? 0).toBe(0);
    expect((await connection(f))?.accountEmail).toBeUndefined();

    const second = await ingest(f, payload({
      recorded_by: { email: "someone-else@example.net" },
      recording_id: 43,
    }), "message-two");
    await expectDiscarded(f, second);
    expect(await grant(f)).toMatchObject({ candidate, otherRecorderDrops: 1 });
    expect(await recordings(f)).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each(["sync", "rejected"] as const)("discards an unknown recorder without a candidate for %s intake", async (kind) => {
    const f = await fixture();
    const email = "unknown@example.net";
    if (kind === "rejected") {
      await f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, { rejectedEmails: [email] }));
    }
    const feed = kind === "sync" ? "sync" : "oauth";
    const receipt = await receive(f, payload({ recorded_by: { email } }), "42", feed);
    await f.t.action(internal.fathom.ingest.process, { eventId: receipt.event._id });
    await expectDiscarded(f, receipt);
    expect((await grant(f))?.candidate).toBeUndefined();
    expect((await grant(f))?.otherRecorderDrops).toBe(1);
    expect(await recordings(f)).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it.each([
    { description: "another active user's Magnus email", email: "other@example.com" },
    { description: "a Magnus email shared by two active users", email: "closer@example.com" },
  ])("discards and counts $description", async ({ email }) => {
    const f = await fixture();
    await f.t.run((ctx) => ctx.db.patch("users", f.otherId, { email }));
    const receipt = await ingest(f, payload({ recorded_by: { email } }));
    await expectDiscarded(f, receipt);
    expect((await grant(f))?.otherRecorderDrops).toBe(1);
    expect((await grant(f))?.candidate).toBeUndefined();
    expect((await grant(f))?.provenEmail).toBeUndefined();
    expect(await recordings(f)).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("discards and counts a webhook recorder approved for another closer's current grant", async () => {
    const f = await fixture();
    const other = await f.t.run(async (ctx) => {
      const connectionId = await ctx.db.insert("fathomCloserConnections", {
        tenantId: f.tenantId, userId: f.otherId, revision: 1, status: "active",
      });
      const grantId = await ctx.db.insert("fathomGrants", {
        tenantId: f.tenantId, userId: f.otherId, connectionId, grantKey: "other-grant",
        state: "active", tokenVersion: 1, liveWatermark: Date.now(), historyEpoch: 0,
      });
      await ctx.db.patch("fathomCloserConnections", connectionId, { currentGrantId: grantId });
      return { connectionId, grantId };
    });
    await approveAlternateEmail({ ...f, ...other });

    const receipt = await ingest(f, payload({ recorded_by: { email: alternateEmail } }));

    await expectDiscarded(f, receipt);
    const unproven = await grant(f);
    expect(unproven?.otherRecorderDrops).toBe(1);
    expect(unproven?.candidate).toBeUndefined();
    expect(unproven?.provenEmail).toBeUndefined();
    expect(await recordings(f)).toEqual([]);
  });

  it("accepts an admin-approved alternate email until another active user claims it in Magnus", async () => {
    const f = await fixture();
    await approveAlternateEmail(f);
    const recordedBy = { email: alternateEmail, name: "Closer with alternate login" };
    await ingest(f, payload({ recorded_by: recordedBy }));
    const before = await recordings(f);
    expect(before).toMatchObject([{ recordedByUserId: f.closerId, recordedByEmail: alternateEmail }]);

    await f.t.run((ctx) => ctx.db.patch("users", f.otherId, { email: alternateEmail }));
    const receipt = await ingest(f, payload({
      recording_id: 43,
      recorded_by: recordedBy,
    }), "message-two");
    await expectDiscarded(f, receipt);
    expect((await grant(f))?.otherRecorderDrops).toBe(1);
    expect(await recordings(f)).toEqual(before);
  });

  it("gives a Magnus email stored with capitals precedence over an approved login", async () => {
    const f = await fixture();
    const email = "owner@example.com";
    await approveAlternateEmail(f, email);
    await f.t.run((ctx) => ctx.db.patch("users", f.otherId, { email: "Owner@Example.COM" }));

    const receipt = await ingest(f, payload({ recorded_by: { email } }));
    expect(await recordings(f)).toEqual([]);
    await expectDiscarded(f, receipt);
  });

  it("gives the active Magnus owner precedence over an approval even with five older inactive users", async () => {
    const f = await fixture();
    await approveAlternateEmail(f);
    await f.t.run(async (ctx) => {
      for (let i = 0; i < 5; i++) {
        await ctx.db.insert("users", {
          tenantId: f.tenantId,
          email: alternateEmail,
          workosUserId: `former_user_${i}`,
          role: "closer",
          isActive: false,
        });
      }
    });
    vi.setSystemTime(Date.now() + 1000);
    await f.t.run((ctx) => ctx.db.insert("users", {
      tenantId: f.tenantId,
      email: alternateEmail,
      workosUserId: "new_magnus_owner",
      role: "closer",
      isActive: true,
    }));
    const receipt = await ingest(f, payload({ recorded_by: { email: alternateEmail } }));
    expect(await recordings(f)).toEqual([]);
    await expectDiscarded(f, receipt);
    expect((await grant(f))?.otherRecorderDrops).toBe(1);
  });

  it("discards a classified alternate-email recording when the Magnus owner changes before commit", async () => {
    const f = await fixture();
    await approveAlternateEmail(f);
    const data = payload({ recorded_by: { email: alternateEmail } });
    const receipt = await receive(f, data);
    const eventId = receipt.event._id;
    expect(await classify(f, eventId, data)).toEqual({ userId: f.closerId });

    await f.t.run((ctx) => ctx.db.patch("users", f.otherId, { email: alternateEmail }));
    expect(await f.t.mutation(internal.fathom.ingest.commit, {
      eventId,
      data: recordingFields(meetingSchema.parse(data)),
      transcriptLineCount: 0,
      evidence: { links: [], suggestions: [], whole: false, several: false, staffOnly: false },
    })).toBe(false);
    await expectDiscarded(f, receipt);
    expect(await recordings(f)).toEqual([]);
  });

  it("marks a duplicate processed without fetching or modifying an existing recording", async () => {
    const f = await fixture();
    const connectionId = await legacyConnection(f);
    const recordingId = await f.t.run((ctx) => ctx.db.insert("callRecordings", {
      tenantId: f.tenantId,
      connectionId,
      recordedByUserId: f.otherId,
      recordedByEmail: "other@example.com",
      recorderDisplayName: "Original recorder",
      fathomRecordingId: 42,
      url: "https://fathom.video/calls/42",
      shareUrl: "https://fathom.video/share/42",
      title: "Original title",
      recordingStartAt: Date.now() - 3600_000,
      recordingEndAt: Date.now(),
      transcriptDeletedAt: Date.now() - 1,
      transcriptLineCount: 4,
      inviteeEmails: ["original@example.com"],
      createdAt: Date.now() - 3600_000,
      matchStatus: "unmatched",
    }));
    const before = await f.t.run((ctx) => ctx.db.get("callRecordings", recordingId));
    const { event, payloadStorageId } = await ingest(f, payload({
      default_summary: undefined,
      transcript: undefined,
    }));
    expect(await recordings(f)).toEqual([before]);
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id))).toMatchObject({
      status: "processed",
      processedAt: Date.now(),
    });
    expect(await storageIds(f)).toEqual([payloadStorageId]);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("commits one concurrent webhook and sync recording and removes the loser's transcript", async () => {
    const f = await fixture();
    const meetingId = await matchedMeetingWithHooks(f);
    const data = payload({ transcript: undefined });
    const webhook = await receive(f, data);
    const sync = await receive(f, data, "42", "sync");

    // Both actions pass the existing-recording check before either fetch can return.
    let releaseFetches!: () => void;
    const bothFetching = new Promise<void>((resolve) => { releaseFetches = resolve; });
    let requests = 0;
    const fetch = mockFathom(async (url, init) => {
      if (url !== transcriptUrl || (init.method ?? "GET") !== "GET") {
        throw new Error("Unexpected Fathom request");
      }
      requests++;
      const text = `Transcript for request ${requests}`;
      if (requests === 2) releaseFetches();
      await bothFetching;
      return Response.json({
        transcript: [{ speaker: { display_name: "Prospect" }, timestamp: "00:00:01", text }],
      });
    });
    await Promise.all([webhook, sync].map(({ event }) =>
      f.t.action(internal.fathom.ingest.process, { eventId: event._id }).finally(releaseFetches),
    ));

    expect(fetch).toHaveBeenCalledTimes(2);
    const rows = await recordings(f);
    expect(rows).toMatchObject([{ meetingId, recordedByUserId: f.closerId, transcriptLineCount: 1 }]);
    const [recording] = rows;
    expect(recording.transcriptStorageId).toBeDefined();
    expect(new Set(await storageIds(f))).toEqual(new Set([
      webhook.payloadStorageId, sync.payloadStorageId, recording.transcriptStorageId,
    ]));
    expect(await f.t.run((ctx) => ctx.db.query("fathomWebhookEvents").take(5))).toMatchObject([
      { _id: webhook.event._id, status: "processed" },
      { _id: sync.event._id, status: "processed" },
    ]);
    await expectMatchHooksOnce(f, meetingId, recording._id);
  });

  it.each([
    ["retired grant", (f: Fixture) =>
      f.t.run((ctx) => ctx.db.patch("fathomGrants", f.grantId, { state: "retired" }))],
    ["connection that needs reconnect", (f: Fixture) =>
      f.t.run((ctx) => ctx.db.patch("fathomCloserConnections", f.connectionId, { status: "needs_reconnect" }))],
    ["deactivated closer", (f: Fixture) =>
      f.t.run((ctx) => ctx.db.patch("users", f.closerId, { isActive: false }))],
    ["user who is no longer a closer", (f: Fixture) =>
      f.t.run((ctx) => ctx.db.patch("users", f.closerId, { role: "tenant_admin" }))],
    ["suspended tenant", (f: Fixture) =>
      f.t.run((ctx) => ctx.db.patch("tenants", f.tenantId, { status: "suspended" }))],
  ] as const)("fails without retry at classification and commit for a %s", async (_reason, fence) => {
    const f = await fixture();
    const data = payload({ transcript: undefined, default_summary: undefined });
    const waiting = await receive(f, data);
    const inFlight = await receive(f, data, "message-two");
    expect(await classify(f, inFlight.event._id, data)).toEqual({ userId: f.closerId });
    await fence(f);
    await f.t.action(internal.fathom.ingest.process, { eventId: waiting.event._id });
    expect(await f.t.mutation(internal.fathom.ingest.commit, {
      eventId: inFlight.event._id,
      data: recordingFields(meetingSchema.parse(data)),
      transcriptLineCount: 0,
      evidence: { links: [], suggestions: [], whole: false, several: false, staffOnly: false },
    })).toBe(false);
    for (const { event } of [waiting, inFlight]) {
      const failed = await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id));
      expect(failed).toMatchObject({ status: "failed", processJobId: event.processJobId });
      expect(failed?.nextAttemptAt).toBeUndefined();
    }
    expect(await recordings(f)).toEqual([]);
    const payloadIds = [waiting.payloadStorageId, inFlight.payloadStorageId];
    expect((await storageIds(f)).filter((id) => !payloadIds.includes(id))).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });
});

function fetchedRequests(fetch: ReturnType<typeof mockFathom>) {
  return fetch.mock.calls.map(([url, init]) => ({
    url,
    method: init.method ?? "GET",
    authorization: new Headers(init.headers).get("Authorization"),
  }));
}

describe("Fathom recording fetches", () => {
  it("keeps a receipt retryable when a transcript fetch needs missing app settings", async () => {
    const f = await fixture();
    vi.stubEnv("FATHOM_CLIENT_ID", undefined);

    const { event } = await ingest(f, payload({ transcript: undefined }));

    expect(f.fetch).not.toHaveBeenCalled();
    const receipt = await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id));
    expect(receipt).toMatchObject({ status: "failed", attempts: 1 });
    expect(receipt?.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(receipt?.processJobId).not.toBe(event.processJobId);
    expect(await recordings(f)).toEqual([]);
  });

  it.each([
    { description: "summary and transcript", missingSummary: true, missingTranscript: true, urls: [summaryUrl, transcriptUrl] },
    { description: "summary", missingSummary: true, missingTranscript: false, urls: [summaryUrl] },
    { description: "transcript", missingSummary: false, missingTranscript: true, urls: [transcriptUrl] },
    { description: "neither field", missingSummary: false, missingTranscript: false, urls: [] },
  ])("fetches only missing fields with the grant's bearer token: $description", async ({ missingSummary, missingTranscript, urls }) => {
    const f = await fixture();
    const full = payload();
    const fetch = mockFathom((url, init) => {
      if ((init.method ?? "GET") === "GET") {
        if (url === summaryUrl) return Response.json({ summary: { markdown_formatted: "Fetched summary" } });
        if (url === transcriptUrl) return Response.json({ transcript: [full.transcript[0]] });
      }
      throw new Error("Unexpected Fathom request");
    });
    await ingest(f, payload({
      default_summary: missingSummary ? undefined : full.default_summary,
      transcript: missingTranscript ? undefined : full.transcript,
    }));
    expect(fetchedRequests(fetch)).toEqual(urls.map((url) => ({
      url, method: "GET", authorization: `Bearer ${accessToken}`,
    })));
    expect(await recordings(f)).toMatchObject([{
      summaryMarkdown: missingSummary ? "Fetched summary" : "Summary",
      transcriptLineCount: missingTranscript ? 1 : 2,
    }]);
  });

  it("stores a recording when Fathom returns no summary or transcript", async () => {
    const f = await fixture();
    const fetch = mockFathom((url, init) => {
      if ((init.method ?? "GET") === "GET") {
        if (url === summaryUrl) return Response.json({ summary: null });
        if (url === transcriptUrl) return Response.json({ transcript: null });
      }
      throw new Error("Unexpected Fathom request");
    });
    const { event } = await ingest(f, payload({ default_summary: undefined, transcript: null }));
    const rows = await recordings(f);
    expect(rows).toMatchObject([{ transcriptLineCount: 0 }]);
    expect(rows[0].summaryMarkdown).toBeUndefined();
    expect(rows[0].transcriptStorageId).toBeUndefined();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([summaryUrl, transcriptUrl]);
    expect(await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id))).toMatchObject({ status: "processed" });
  });

  it.each([
    { description: "retries with the refreshed token", retryStatus: 200 },
    { description: "stops after a second 401", retryStatus: 401 },
  ])("$description after the first request returns 401", async ({ retryStatus }) => {
    const f = await fixture();
    const newAccessToken = "refreshed-closer-access";
    const fetch = mockFathom((url, init) => {
      if (url === tokenUrl && init.method === "POST") {
        return Response.json({
          access_token: newAccessToken,
          refresh_token: "refreshed-closer-refresh",
          expires_in: 3600,
        });
      }
      if (url === summaryUrl && (init.method ?? "GET") === "GET") {
        if (new Headers(init.headers).get("Authorization") === `Bearer ${newAccessToken}` && retryStatus === 200) {
          return Response.json({ summary: { markdown_formatted: "After refresh" } });
        }
        return new Response(null, { status: 401 });
      }
      throw new Error("Unexpected Fathom request");
    });
    const { event } = await receive(f, payload({ default_summary: undefined }));
    await vi.advanceTimersByTimeAsync(0);
    await f.t.finishInProgressScheduledFunctions();

    expect(fetchedRequests(fetch)).toEqual([
      { url: summaryUrl, method: "GET", authorization: `Bearer ${accessToken}` },
      { url: tokenUrl, method: "POST", authorization: null },
      { url: summaryUrl, method: "GET", authorization: `Bearer ${newAccessToken}` },
    ]);
    const tokenRequest = fetch.mock.calls[1][1];
    expect(new Headers(tokenRequest.headers).get("Content-Type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(tokenRequest.body)))).toEqual({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: "fathom-test-client",
      client_secret: "fathom-test-secret",
    });
    expect((await grant(f))?.tokenVersion).toBe(2);
    const receipt = await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id));
    expect(receipt?.nextAttemptAt).toBeUndefined();
    if (retryStatus === 200) {
      expect(receipt?.status).toBe("processed");
      expect((await connection(f))?.status).toBe("active");
      expect(await recordings(f)).toMatchObject([{ summaryMarkdown: "After refresh" }]);
    } else {
      expect(receipt).toMatchObject({ status: "failed", attempts: 1, processJobId: event.processJobId });
      expect((await connection(f))?.status).toBe("needs_reconnect");
      expect(await recordings(f)).toEqual([]);
      const jobs = await f.t.run((ctx) => ctx.db.system.query("_scheduled_functions").take(10));
      expect(jobs.filter((job) => job.name === "fathom/ingest:process").map((job) => job.state.kind)).toEqual(["success"]);
    }
  });

  it("schedules a new processing job after a 429 with Retry-After", async () => {
    const f = await fixture();
    const fetch = mockFathom((url, init) => {
      if (url === summaryUrl && (init.method ?? "GET") === "GET") {
        return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      }
      throw new Error("Unexpected Fathom request");
    });
    const { event } = await receive(f, payload({ default_summary: undefined }));
    const retryAt = Date.now() + 120_000;
    await vi.advanceTimersByTimeAsync(0);
    await f.t.finishInProgressScheduledFunctions();

    expect(fetchedRequests(fetch)).toEqual([
      { url: summaryUrl, method: "GET", authorization: `Bearer ${accessToken}` },
    ]);
    const receipt = await f.t.run((ctx) => ctx.db.get("fathomWebhookEvents", event._id));
    expect(receipt).toMatchObject({ status: "failed", attempts: 1 });
    expect(receipt?.nextAttemptAt).toBeGreaterThanOrEqual(retryAt);
    const processJobId = receipt?.processJobId;
    if (!processJobId) throw new Error("Missing retry job");
    expect(processJobId).not.toBe(event.processJobId);
    expect(await f.t.run((ctx) => ctx.db.system.get("_scheduled_functions", processJobId))).toMatchObject({
      name: "fathom/ingest:process",
      scheduledTime: retryAt,
      state: { kind: "pending" },
      args: [{ eventId: event._id }],
    });
    expect(await recordings(f)).toEqual([]);
  });
});

describe("Retired team-key intake", () => {
  it("returns false for the original arguments and leaves cleanup to the caller", async () => {
    const f = await fixture();
    const connectionId = await legacyConnection(f);
    const originalPayload = JSON.stringify(payload());
    const payloadStorageId = await f.t.run((ctx) =>
      ctx.storage.store(new Blob([originalPayload], { type: "application/json" })),
    );
    const snapshot = () => f.t.run(async (ctx) => ({
      connection: await ctx.db.get("tenantFathomConnections", connectionId),
      closerConnection: await ctx.db.get("fathomCloserConnections", f.connectionId),
      grant: await ctx.db.get("fathomGrants", f.grantId),
      receipts: await ctx.db.query("fathomWebhookEvents").take(5),
      recordings: await ctx.db.query("callRecordings").take(5),
      jobs: await ctx.db.system.query("_scheduled_functions").take(5),
      files: await ctx.db.system.query("_storage").take(5),
    }));
    const before = await snapshot();
    expect(await f.t.mutation(internal.fathom.processor.ingest, {
      connectionId,
      webhookMessageId: "old-stored-delivery",
      payloadStorageId,
    })).toBe(false);
    expect(await f.t.mutation(internal.fathom.processor.ingest, {
      connectionId,
      webhookMessageId: "old-inline-delivery",
      payload: originalPayload,
    })).toBe(false);
    expect(await snapshot()).toEqual(before);
  });
});
