import migrationsTest from "@convex-dev/migrations/test";
import { createHmac } from "node:crypto";
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { businessDateForInstant, businessDayRange } from "../../lib/businessDay";
import { bookingHarness, bookingPayload, qualifiedLifecycle, testLeadGenTeam } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { resolveLeadIdentity } from "../leads/identityResolution";
import { resolveAttributionForTenant, resolutionPatch } from "../lib/attribution/resolveAttribution";
import { recordProviderChange } from "../lib/bookingProvider";
import { patchMeetingLifecycle } from "../lib/meetingLifecycle";
import { patchOpportunityLifecycle, transitionOpportunity } from "../lib/opportunityActivity";
import { sha256Hex } from "../lib/secretBox";
import { ensureUserTeamMember } from "../lib/teamMembers";
import { getTenantBusinessDay } from "../lib/tenantBusinessDay";
import { bookedProgramPatch } from "../pipeline/bookedProgram";
import { reconcileBookingFact, recordBookingFact } from "../pipeline/bookingFacts";
import { recordInsertedBooking, syncLeadFromBooking } from "../pipeline/inviteeCreated";
import { adoptRawDelivery, deliveryMetadata } from "../pipeline/receipts";
import { earlierContactDispute } from "./contactOrder";
import { insertMeetingAggregate } from "../reporting/writeHooks";
import { expireStaleSlackOpportunity } from "../slack/staleExpiry";
import { CatalogReservations, request, seal } from "./api";
import { bookingFields, canonical, predatesImport } from "./cancellation";
import { createLock } from "./commands";
import { parseCalvanaBooking, type CalvanaEventType } from "./events";
import { ingest } from "./inbox";
import { reviewPerson } from "./inboxQueue";
import { readTransferHistory, transferState, verifiedTransfers } from "./transferHistory";
import type { Mappings } from "./schema";
import { pullPage, snapshotHash } from "./sync";

const day = 86_400_000;
const hour = 3_600_000;
const now = Date.parse("2026-12-20T15:00:00Z");
const connectedAt = now - 60 * day;
const workspaceId = "wsp_sync";
const route = "calvana_sync_fixture_route_0123456789";
const signingKey = Buffer.alloc(32, 5);
const apiKey = "calvana_sync_fixture_key";
const iso = (millis: number) => new Date(millis).toISOString();

const booking = {
  object: "booking",
  id: "bkg_sync",
  status: "scheduled",
  booked_at: iso(now - 24 * day),
  updated_at: iso(now - 24 * day),
  start_at: iso(now + day),
  end_at: iso(now + day + hour),
  calendar: { id: "cal_sync" },
  host: { id: "mem_closer" },
  prospect: { id: "pro_sync", email: "prospect@example.com" },
  attendance: "upcoming",
};

function event(
  revision: number,
  type: CalvanaEventType,
  payload: object = booking,
  previous: object | null = null,
) {
  return {
    id: `evt_${revision}`,
    object: "event",
    api_version: "v1",
    type,
    revision,
    test: false,
    timestamp: booking.booked_at,
    workspace_id: workspaceId,
    data: { object: payload, previous },
  };
}

function page(data: unknown[] = [], nextCursor: string | null = null, more = false) {
  return Response.json({ data, next_cursor: nextCursor, has_more: more });
}

function stubCalvana(respond: (url: URL) => Response | Promise<Response>) {
  const fetch = vi.fn((input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://api.calvana.com");
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
    return respond(url);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 4).toString("base64"));
  vi.stubEnv("WORKOS_CLIENT_ID", "client_test");
  vi.stubEnv("WORKOS_API_KEY", "sk_test");
  vi.stubEnv("WORKOS_WEBHOOK_SECRET", "whsec_test");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function fixture(leadGenTeam = false) {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true, leadGenTeam });
  migrationsTest.register(t);
  const scope = { tenantId, workspaceId };
  const [key, secret, routeHash] = await Promise.all([
    seal(scope, "key", apiKey),
    seal(scope, "secret", `whsec_${signingKey.toString("base64")}`),
    sha256Hex(route),
  ]);
  const { connectionId, adminId, closerId, programId } = await t.run(async ({ db }) => {
    const admin = await db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_admin"))
      .unique();
    const closer = await db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_closer"))
      .unique();
    const programId = await db.insert("tenantPrograms", {
      tenantId,
      name: "Sales",
      normalizedName: "sales",
      createdAt: connectedAt,
      updatedAt: connectedAt,
      createdByUserId: admin!._id,
    });
    await db.patch("tenants", tenantId, { bookingProvider: "calvana" });
    const connectionId = await db.insert("calvanaConnections", {
      ...scope,
      key,
      secret,
      routeHash,
      connectedAt,
      endpointId: "whe_sync",
      generation: 1,
      name: "Sales",
      timezone: "UTC",
      verifiedAt: connectedAt,
      approvedAt: connectedAt,
      checkedAt: now,
      lastScanAt: now,
      catalog: {
        members: [
          {
            id: booking.host.id,
            email: "closer@example.com",
            name: "Closer",
            active: true,
            takesCalls: true,
            pickable: true,
          },
        ],
        calendars: [
          { id: booking.calendar.id, name: "Sales", active: true, hosts: [booking.host.id], duration: 60 },
        ],
        forms: [],
      },
      mappings: {
        hosts: [{ memberId: booking.host.id, userId: closer!._id }],
        calendars: [{ calendarId: booking.calendar.id, programId }],
        forms: [],
        analytics: false,
      },
    });
    return { connectionId, adminId: admin!._id, closerId: closer!._id, programId };
  });

  async function receive(delivery: ReturnType<typeof event>) {
    const body = JSON.stringify(delivery);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", signingKey)
      .update(`${delivery.id}.${timestamp}.${body}`)
      .digest("base64");
    const response = await t.fetch(`/webhooks/calvana/c/${route}`, {
      method: "POST",
      body,
      headers: {
        "webhook-id": delivery.id,
        "webhook-timestamp": timestamp,
        "webhook-signature": `v1,${signature}`,
      },
    });
    expect(response.status).toBe(204);
  }

  return {
    t,
    tenantId,
    connectionId,
    admin,
    adminId,
    closer,
    closerId,
    programId,
    receive,
    connection: () => t.query(internal.calvana.connections.current, { tenantId }),
    pull: () => t.action(internal.calvana.sync.pull, { tenantId }),
    process: (id: Id<"calvanaReceipts">) => t.action(internal.calvana.inbox.process, { id }),
    state: () =>
      t.run(async ({ db }) => ({
        leads: await db.query("leads").take(10),
        identifiers: await db.query("leadIdentifiers").take(10),
        meetings: await db.query("meetings").take(10),
        deals: await db.query("opportunities").take(10),
        objects: await db.query("calvanaObjects").take(10),
        receipts: await db.query("calvanaReceipts").take(16),
      })),
  };
}

it("starts sync immediately and staggers a due catalog refresh for the same connection", async () => {
  const h = await fixture();
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: now - hour }));
  await h.t.mutation(internal.calvana.sync.tick, {});
  const jobs = await h.t.run(({ db }) => db.system.query("_scheduled_functions").take(10));
  expect(jobs.find((j) => j.name === "calvana/sync:pull")).toMatchObject({ scheduledTime: now });
  const refresh = jobs.find((j) => j.name === "calvana/connections:refreshScheduled");
  expect(refresh?.scheduledTime).toBeGreaterThan(now);
  expect(refresh?.scheduledTime).toBeLessThan(now + 120_000);
  // A worker from before the rollout can still execute this queued job.
  expect(refresh?.args).toEqual([{ tenantId: h.tenantId }]);
});

it.each(["row limit", "byte limit", "reconnected"] as const)(
  "paces stale receipts and continues past a blocked page (%s)", async (scenario) => {
    const h = await fixture();
    const args = { tenantId: h.tenantId, connectionId: h.connectionId, generation: 1 };
    const large = scenario === "byte limit";
    const items = await h.t.run(async ({ db }) => {
      const ids = [];
      for (let i = 0; i < (large ? 10 : 31); i++) {
        ids.push(await db.insert("calvanaReceipts", {
          tenantId: h.tenantId, workspaceId, type: "booking.updated", subjectId: "bkg_stale_" + i,
          eventId: "evt_stale_" + i, revision: 2, occurredAt: now - hour,
          receivedAt: now - hour, state: "pending", body: large ? "x".repeat(300_000) : "x",
        }));
      }
      return ids;
    });
    const jobs = () => h.t.run(async ({ db }) => (await db.system.query("_scheduled_functions").take(100))
      .filter((job) => job.name === "calvana/inbox:process"));
    const progress = () => h.t.run(({ db }) => db.query("calvanaReceiptSweeps").unique());
    const before = await h.connection();
    await h.t.mutation(internal.calvana.sync.tick, {});
    expect(await jobs()).toHaveLength(0);
    const sweep = await h.t.run(async ({ db }) => (await db.system.query("_scheduled_functions").take(5))
      .find((job) => job.name === "calvana/sync:sweepStale"));
    expect(sweep?.args).toEqual([args]);
    expect(sweep?.scheduledTime).toBeGreaterThan(now);
    await h.t.mutation(internal.calvana.sync.sweepStale, args);
    const first = await jobs();
    if (large) {
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThan(items.length);
    } else expect(first).toHaveLength(30);
    expect(new Set(first.map((job) => job.scheduledTime)).size).toBe(first.length);
    expect(first.every((job) => job.scheduledTime > now)).toBe(true);
    const saved = await progress();
    expect(saved).toMatchObject({ ...args, cutoff: now - 300_000, cursor: expect.any(String) });
    expect(await h.connection()).toEqual(before);
    const firstIds = first.map((job) => job.args[0].id as Id<"calvanaReceipts">);
    vi.setSystemTime(now + 120_000);
    if (scenario === "reconnected") {
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
      await h.t.mutation(internal.calvana.sync.sweepStale, args);
      expect(await jobs()).toHaveLength(first.length);
      expect(await progress()).toEqual(saved);
      await h.t.mutation(internal.calvana.sync.sweepStale, { ...args, generation: 2 });
      expect(await progress()).toMatchObject({ generation: 2, cutoff: now - 180_000 });
      expect((await jobs()).slice(first.length).map((job) => job.args[0].id)).toEqual(firstIds);
      return;
    }
    // The last item in the first page can finish before the next tick.
    await h.t.run(({ db }) => db.patch("calvanaReceipts", firstIds.at(-1)!, { state: "applied" }));
    await h.t.mutation(internal.calvana.sync.sweepStale, args);
    const all = await jobs();
    expect(all).toHaveLength(items.length);
    expect(new Set(all.map((job) => job.args[0].id))).toEqual(new Set(items));
    expect(await progress()).toBeNull();
    await h.t.mutation(internal.calvana.sync.sweepStale, args);
    expect((await jobs())[items.length].args[0].id).toBe(firstIds[0]);
  },
);

it.each(["already checked", "reconnected"])("skips a delayed refresh when %s", async (scenario) => {
  const h = await fixture();
  if (scenario === "reconnected")
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2, checkedAt: now - 1_000 }));
  const before = await h.connection();
  const fetch = stubCalvana(() => new Response("", { status: 403 }));
  const job = { tenantId: h.tenantId };
  await h.t.action(internal.calvana.connections.refreshScheduled, job);
  expect(fetch).not.toHaveBeenCalled();
  expect(await h.connection()).toEqual(before);
});

it("keeps a delayed scope denial until a later good refresh without backdating its checkpoint", async () => {
  const h = await fixture();
  const update = internal.calvana.connections.updateCatalog;
  const scope = { tenantId: h.tenantId, generation: 1 };
  const denial = { ...scope, checkedAt: now + 1_000, error: "insufficient_scope" };
  const newer = { ...scope, checkedAt: now + 2_000, error: "configuration_changed" };
  const catalog = (await h.connection())!.catalog;
  await h.t.mutation(update, newer);
  await h.t.mutation(update, { ...denial, generation: 0 });
  expect((await h.connection())?.error).toBe("configuration_changed");
  await h.t.mutation(update, denial);
  expect(await h.connection()).toMatchObject({
    checkedAt: newer.checkedAt, lastGoodCatalogAt: now, error: "insufficient_scope",
  });
  await h.t.mutation(update, { ...scope, checkedAt: now + 3_000, catalog });
  await h.t.mutation(update, denial);
  expect((await h.connection())?.error).toBeUndefined();
  await h.t.mutation(update, { ...newer, checkedAt: now + 4_000 });
  await h.t.mutation(update, denial);
  expect((await h.connection())?.error).toBe("configuration_changed");
});

it("never shortens an active Calvana cooldown when responses finish out of order", async () => {
  const h = await fixture();
  const args = { tenantId: h.tenantId, generation: 1, bucket: "read" as const };
  const reserve = () => h.t.mutation(internal.calvana.api.reserve, args);
  expect(await reserve()).toBe(0);
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 90_000 });
  vi.setSystemTime(now + 10_000);
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 2_000 });
  expect(await reserve()).toBe(80_000);
  vi.setSystemTime(now + 90_000);
  expect(await reserve()).toBe(0);
});

it("keeps provider cooldowns visible to the previous worker and restores the local window once", async () => {
  const h = await fixture();
  const args = { tenantId: h.tenantId, generation: 1, bucket: "read" as const };
  const counter = () => h.t.run(({ db }) => db.query("calvanaBudgets")
    .withIndex("by_tenantId_and_name", (q) => q.eq("tenantId", h.tenantId).eq("name", "read")).unique());
  const reserve = () => h.t.mutation(internal.calvana.api.reserve, args);
  expect(await reserve()).toBe(0);
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 2_000 });
  vi.setSystemTime(now + 1_000);
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 3_000 });
  expect(await counter()).toMatchObject({ count: Number.MAX_SAFE_INTEGER, resetAt: now + 4_000 });
  vi.setSystemTime(now + 4_000);
  expect(await reserve()).toBe(0);
  expect(await reserve()).toBe(0);
  expect(await counter()).toMatchObject({ count: 3, resetAt: now + 60_000 });
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 1_000 });
  vi.setSystemTime(now + 5_000);
  expect(await reserve()).toBe(0);
  expect(await counter()).toMatchObject({ count: 4, resetAt: now + 60_000 });
});

it("resumes after a short provider cooldown without refilling the current local window", async () => {
  const h = await fixture();
  const args = { tenantId: h.tenantId, generation: 1, bucket: "read" as const };
  await h.t.run(({ db }) => db.insert("calvanaBudgets", {
    tenantId: h.tenantId, name: "read", count: 299, resetAt: now + 60_000,
  }));
  await h.t.mutation(internal.calvana.api.waitUntilReset, { ...args, delayMs: 2_000 });
  const reserve = () => h.t.mutation(internal.calvana.api.reserve, { ...args, bucket: "availability" });
  expect(await reserve()).toBe(2_000);
  vi.setSystemTime(now + 2_000);
  expect(await reserve()).toBe(0);
  expect(await reserve()).toBe(58_000);
});

it.each(["calvanaConnections", "calvanaBudgets"])("retries a conflicting %s reservation before sending the GET", async (table) => {
  const h = await fixture();
  const conn = (await h.connection())!;
  const fetch = stubCalvana(() => Response.json({ ok: true }));
  const catalog = new CatalogReservations();
  let attempts = 0;
  // Inject the mutation boundary error. convex-test serializes database writes.
  const result = h.t.action(async (ctx) => request({
    ...ctx,
    runMutation: (ref, ...args) => {
      if (++attempts === 1)
        throw new Error(`Documents read from or written to the "${table}" table changed while this mutation was being run and on every subsequent retry.`);
      return ctx.runMutation(ref, ...args);
    },
  }, conn, "/workspace", { catalog }));
  await vi.waitFor(() => expect(attempts).toBe(1), { interval: 5 });
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(200);
  expect(await result).toEqual({ ok: true });
  expect(attempts).toBe(2);
  expect(fetch).toHaveBeenCalledTimes(1);
  const counts = await h.t.run(({ db }) => db.query("calvanaBudgets").take(4));
  expect(counts.map((row) => row.count)).toEqual([1, 1]);
});

it.each([1, 3])("preserves the sync cursor through %i reservation conflicts", async (conflicts) => {
  const h = await fixture();
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { syncCursor: "saved" }));
  const conn = (await h.connection())!;
  const fetch = stubCalvana((url) => {
    expect(url.searchParams.get("cursor")).toBe("saved");
    return page([event(4, "booking.created")], "advanced", true);
  });
  let attempts = 0;
  const sync = h.t.action((ctx) => pullPage({
    ...ctx,
    runMutation: (ref, ...args) => {
      if (getFunctionName(ref) === "calvana/api:reserve" && ++attempts <= conflicts)
        throw new Error("Documents changed while this mutation was being run");
      return ctx.runMutation(ref, ...args);
    },
  }, conn, "events"));
  await vi.waitFor(() => expect(attempts).toBe(1), { interval: 5 });
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  await sync;
  if (conflicts === 3) {
    expect(attempts).toBe(3);
    expect(fetch).not.toHaveBeenCalled();
    expect(await h.connection()).toMatchObject({ syncCursor: "saved", syncError: "sync_failed" });
    expect((await h.state()).receipts).toHaveLength(0);
    await h.pull();
  } else expect(attempts).toBe(2);
  expect(await h.connection()).toMatchObject({ syncCursor: "advanced" });
  expect((await h.connection())?.syncError).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect((await h.state()).receipts).toHaveLength(1);
  const budgets = await h.t.run(({ db }) => db.query("calvanaBudgets").take(4));
  expect(budgets.map((r) => r.count)).toEqual([1, 1]);
});

it.each(["generation", "unknown", "post", "route", "availability"] as const)(
  "reserves an ordinary request before HTTP under contention (%s)", async (scenario) => {
    const h = await fixture();
    const conn = (await h.connection())!;
    const fetch = stubCalvana(() => page());
    const path = scenario === "route" ? "/forms/frm_sync/route" :
      scenario === "availability" ? "/calendars/cal_sync/availability" : "/events";
    const write = scenario === "post" || scenario === "route";
    const conflict = "Documents changed while this mutation was being run";
    let attempts = 0;
    const response = h.t.action((ctx) => request({
      ...ctx,
      runMutation: (ref, ...args) => {
        attempts++;
        if (scenario === "generation") throw new ConvexError(conflict);
        if (scenario === "unknown") throw new Error("Unexpected failure");
        if (attempts === 1) throw new Error(conflict);
        return ctx.runMutation(ref, ...args);
      },
    }, conn, scenario === "post" ? "/bookings" : path,
    write ? { method: "POST", body: {} } : scenario === "availability" ? { method: "GET" } : {}));
    const done = Promise.allSettled([response]);
    await vi.waitFor(() => expect(attempts).toBe(1), { interval: 5 });
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    const [result] = await done;
    const recovered = scenario === "availability";
    expect(result.status).toBe(recovered ? "fulfilled" : "rejected");
    expect(attempts).toBe(recovered ? 2 : 1);
    expect(fetch).toHaveBeenCalledTimes(recovered ? 1 : 0);
    const counters = await h.t.run(({ db }) => db.query("calvanaBudgets").take(4));
    expect(counters.map((r) => r.count)).toEqual(recovered ? [1, 1, 1] : []);
  },
);

it.each(["conflict", "unknown", "changed connection", "deadline"])(
  "stops further catalog reservations after a %s", async (kind) => {
    const catalog = new CatalogReservations();
    if (kind === "deadline") vi.setSystemTime(now + 120_000);
    const take = vi.fn(async () => {
      if (kind === "changed connection") throw new ConvexError("Booking connection changed.");
      if (kind === "unknown") throw new Error("Unknown fault");
      throw new Error("Documents changed while this mutation was being run");
    });
    const failed = Promise.allSettled([catalog.take(take), catalog.take(take)]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await failed).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(take).toHaveBeenCalledTimes(kind === "deadline" ? 0 : kind === "conflict" ? 3 : 1);
  },
);

it.each([
  { elapsed: 900, queued: 0 }, { elapsed: 1_500, queued: 0 },
  { elapsed: 900, queued: 50 }, { elapsed: 900, queued: 200 },
])("keeps the original cooldown after a $elapsed ms failure and $queued ms queue delay", async ({ elapsed, queued }) => {
  const h = await fixture();
  const conn = (await h.connection())!;
  const fetch = stubCalvana(() => Response.json({ code: "rate_limited" }, {
    status: 429, headers: { "Retry-After": "1" },
  }));
  let calls = 0;
  await expect(h.t.action((ctx) => request({
    ...ctx, runMutation: (ref, ...args) => {
      if (++calls === 2) {
        vi.setSystemTime(now + elapsed);
        return Promise.reject(new Error("Interrupted cooldown write"));
      }
      if (calls === 3) vi.setSystemTime(now + elapsed + queued);
      return ctx.runMutation(ref, ...args);
    },
  }, conn, "/members"))).rejects.toMatchObject({ status: 429 });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await h.t.mutation(internal.calvana.api.reserve, {
    tenantId: h.tenantId, generation: 1, bucket: "read",
  })).toBe(Math.max(0, 1_000 - elapsed - queued));
});

it("uses the longer rate-limit header once, without retrying a booking write", async () => {
  const h = await fixture();
  const conn = (await h.connection())!;
  const fetch = vi.fn(() => Response.json({ code: "rate_limited" }, {
    status: 429, headers: { RateLimit: '"book";r=0;t=70', "Retry-After": "2" },
  }));
  vi.stubGlobal("fetch", fetch);
  let mutations = 0;
  await expect(h.t.action((ctx) => request({
    ...ctx, runMutation: (ref, ...args) => {
      mutations++;
      return ctx.runMutation(ref, ...args);
    },
  }, conn, "/bookings", { method: "POST", body: {} }))).rejects.toMatchObject({
    code: "rate_limited", retryAfterMs: 70_000,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mutations).toBe(2);
  expect(await h.t.mutation(internal.calvana.api.reserve, {
    tenantId: h.tenantId, generation: 1, bucket: "book",
  })).toBe(70_000);
});

it("rejects a stale checkpoint after another worker advances the cursor", async () => {
  const h = await fixture();
  const checkpoint = {
    tenantId: h.tenantId,
    generation: 1,
    which: "events" as const,
    from: connectedAt - 1,
    at: now,
    more: false,
  };
  await h.t.mutation(internal.calvana.sync.checkpoint, { ...checkpoint, next: "newer" });
  await h.t.mutation(internal.calvana.sync.checkpoint, { ...checkpoint, at: now + 1, next: "stale" });
  await h.t.mutation(internal.calvana.sync.checkpoint, { ...checkpoint, error: "invalid_cursor" });
  expect(await h.connection()).toMatchObject({ syncCursor: "newer", lastSyncAt: now });
  expect((await h.connection())?.syncError).toBeUndefined();
});

it("fences receipts and checkpoints when a connection changes during an event log read", async () => {
  const h = await fixture();
  const read = deferred<void>();
  const response = deferred<Response>();
  stubCalvana((url) => {
    expect(url.pathname).toBe("/v1/events");
    read.resolve();
    return response.promise;
  });

  const worker = h.pull();
  await read.promise;
  try {
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
  } finally {
    response.resolve(page([event(4, "booking.created")], "stale-generation"));
    await worker;
  }

  const current = await h.connection();
  expect(current?.generation).toBe(2);
  expect(current?.syncCursor).toBeUndefined();
  expect(current?.lastSyncAt).toBeUndefined();
  expect(current?.syncError).toBeUndefined();
  expect(await h.state()).toMatchObject({ meetings: [], objects: [], receipts: [] });
});

it("rewinds an invalid cursor, deduplicates replay, and saves the final empty-page cursor", async () => {
  const h = await fixture();
  const created = event(4, "booking.created");
  await h.receive(created);
  await h.t.run(({ db }) =>
    db.patch("calvanaConnections", h.connectionId, {
      syncCursor: "invalid",
      syncSince: connectedAt - 1,
      snapshotCursor: "old-snapshot",
      snapshotSince: now - day,
      snapshotStartedAt: now,
    }),
  );
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/bookings") return page();
    expect(url.pathname).toBe("/v1/events");
    const cursor = url.searchParams.get("cursor");
    if (cursor === "invalid") return Response.json({ code: "invalid_cursor" }, { status: 400 });
    expect(url.searchParams.get("created_after")).toBe(iso(now - 30 * day));
    if (cursor === null) return page([created], "first-page", true);
    expect(cursor).toBe("first-page");
    return page([], "tail");
  });

  await h.pull();
  expect(fetch).toHaveBeenCalledTimes(1);
  const reset = await h.connection();
  expect(reset).toMatchObject({ syncError: "invalid_cursor", syncSince: now - 30 * day });
  expect(reset?.syncCursor).toBeUndefined();
  expect(reset?.snapshotCursor).toBeUndefined();
  expect(reset?.snapshotSince).toBeUndefined();

  await h.pull();
  const persisted = await h.state();
  expect(persisted.receipts).toMatchObject([{ eventId: created.id, fromLog: true, state: "pending" }]);
  expect(persisted.objects).toMatchObject([{ observed: 4, applied: -1 }]);
  expect(await h.connection()).toMatchObject({ syncCursor: "first-page" });
  await h.process(persisted.receipts[0]._id);
  await h.pull();

  expect(await h.state()).toMatchObject({
    receipts: [{ eventId: created.id, state: "applied" }],
    objects: [{ observed: 4, applied: 4 }],
    meetings: [{ calvanaBookingId: booking.id }],
  });
  expect(await h.connection()).toMatchObject({ syncCursor: "tail", lastSyncAt: now });
  expect((await h.connection())?.syncError).toBeUndefined();
});

it("records silent historical outcome corrections without changing the event revision or CRM outcome", async () => {
  const h = await fixture();
  const historical = {
    ...booking,
    start_at: iso(now - 21 * day),
    end_at: iso(now - 21 * day + hour),
    attendance: "unknown",
  };
  await h.receive(event(4, "booking.created", historical));
  await h.process((await h.state()).receipts[0]._id);
  const [meeting] = (await h.state()).meetings;
  await h.closer.mutation(api.closer.meetingActions.markAsLost, {
    meetingId: meeting._id,
    opportunityId: meeting.opportunityId,
    reason: "No budget",
  });
  const before = await h.state();
  expect(before.deals).toMatchObject([{ stage: "closed", outcome: "lost" }]);
  expect(before.meetings).toMatchObject([{ calvanaEvidence: { attendance: "unknown" } }]);

  const corrections = [
    { recorded_by: "system", recorded_at: iso(now - day) },
    { recorded_by: "system", recorded_at: iso(now) },
    { recorded_by: "host", recorded_at: iso(now) },
  ];
  let outcome = corrections[0];
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    expect(url.pathname).toBe("/v1/bookings");
    if (url.searchParams.get("sort") === "updated_at") return page();
    expect(url.searchParams.get("sort")).toBe("start_at");
    expect(url.searchParams.get("start_after")).toBe(iso(Date.now() - 30 * day));
    return page([
      { ...historical, attendance: "no_show_both", outcome: { status: "no_show_both", ...outcome } },
    ]);
  });

  for (const [index, correction] of corrections.entries()) {
    const checkedAt = now + (index + 1) * hour;
    vi.setSystemTime(checkedAt);
    outcome = correction;
    await h.admin.mutation(api.calvana.sync.reconcile, { days: 30 });
    await h.pull();

    const after = await h.state();
    expect(after.deals).toEqual(before.deals);
    expect(after.receipts).toEqual(before.receipts);
    expect(after.objects).toEqual([{ ...before.objects[0], checkedAt }]);
    expect(after.meetings).toEqual([
      {
        ...before.meetings[0],
        calvanaEvidence: {
          attendance: "no_show_both",
          outcome: "no_show_both",
          updatedAt: checkedAt,
          outcomeRecordedAt: Date.parse(correction.recorded_at),
          outcomeRecordedBy: correction.recorded_by,
        },
      },
    ]);
  }
  expect(fetch).toHaveBeenCalledTimes(3 * corrections.length);
});

it("imports an untracked snapshot only after an admin reviews it and the worker rereads it", async () => {
  const h = await fixture();
  const historical = { ...booking, booked_at: iso(connectedAt - day) };
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    if (url.pathname === "/v1/bookings") return page([historical]);
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json(historical);
  });

  await h.pull();
  const unreviewed = await h.state();
  expect(unreviewed).toMatchObject({
    meetings: [],
    objects: [],
    receipts: [{ baseline: true, revision: -1, state: "held" }],
  });
  const id = unreviewed.receipts[0]._id;
  await h.process(id);
  await expect(h.closer.mutation(api.calvana.inbox.review, { id, decision: "retry" })).rejects.toThrow(
    "Insufficient permissions",
  );
  expect(await h.state()).toEqual(unreviewed);
  expect(fetch).toHaveBeenCalledTimes(2);

  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
  await h.process(id);
  await h.process(id);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await h.state()).toMatchObject({
    meetings: [{ calvanaBookingId: booking.id, createdAt: Date.parse(historical.booked_at) }],
    objects: [{ subjectId: booking.id, observed: -1, applied: -1 }],
    receipts: [{ _id: id, state: "applied", reviewedBy: h.adminId, reviewedAt: now }],
  });
});

it("holds a changed booking when the admin approved a different slot", async () => {
  const h = await fixture();
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    if (url.pathname === "/v1/bookings") return page([booking]);
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json({ ...booking, start_at: iso(now + 2 * day), end_at: iso(now + 2 * day + hour) });
  });

  await h.pull();
  const [baseline] = (await h.state()).receipts;
  expect(baseline.state).toBe("held");
  await h.admin.mutation(api.calvana.inbox.review, { id: baseline._id, decision: "retry" });
  await h.process(baseline._id);

  expect(await h.state()).toMatchObject({
    meetings: [],
    deals: [],
    objects: [],
    receipts: [{ _id: baseline._id, state: "held", reviewedBy: h.adminId }],
  });
});

it("holds a late cancellation from before an approved baseline without canceling its slot", async () => {
  const h = await fixture();
  const cancellation = {
    ...event(9, "booking.cancelled", { ...booking, status: "cancelled" }, { status: "scheduled" }),
    timestamp: iso(now - 20 * day),
  };
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") {
      return page(url.searchParams.get("object_id") === booking.id ? [cancellation] : [], "tail");
    }
    if (url.pathname === "/v1/bookings") return page([booking]);
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json(booking);
  });

  await h.pull();
  const [baseline] = (await h.state()).receipts;
  await h.admin.mutation(api.calvana.inbox.review, { id: baseline._id, decision: "retry" });
  await h.process(baseline._id);
  const imported = await h.state();
  expect(imported.receipts).toMatchObject([{ state: "applied" }]);

  await h.receive(cancellation);
  const [, late] = (await h.state()).receipts;
  await h.process(late._id);
  const after = await h.state();
  expect(after.receipts).toMatchObject([{ state: "applied" }, { eventId: cancellation.id, state: "held" }]);
  expect(after.objects).toMatchObject([{ subjectId: booking.id, observed: 9, applied: -1 }]);
  expect(after.meetings).toEqual(imported.meetings);
  expect(after.deals).toEqual(imported.deals);
});

it("only offers Check booking when a signed creation links a historical import proposal", async () => {
  const h = await fixture();
  const historical = {
    ...booking, start_at: iso(now - 3 * day), end_at: iso(now - 3 * day + hour),
  };
  const unrelated = {
    ...historical, id: "bkg_unrelated_snapshot",
    prospect: { id: "pro_unrelated_snapshot", email: "unrelated@example.com" },
  };
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    expect(url.pathname).toBe("/v1/bookings");
    return page([historical, unrelated]);
  });
  const list = async () => (await h.admin.query(api.calvana.inboxQueue.list, {
    group: "history", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
  })).page;

  await h.pull();
  const unlinked = await recoveryState(h);
  expect(unlinked.meetings).toEqual([]);
  expect(unlinked.objects).toEqual([]);
  expect(unlinked.receipts).toHaveLength(2);
  const saved = unlinked.receipts.find(({ subjectId }) => subjectId === historical.id)!;
  expect(saved).toMatchObject({ state: "held", type: "booking.snapshot", revision: -1,
    baseline: true, proposal: { requiresOwner: false }, snapshotHash: expect.any(String) });
  const loaded = await list();
  const stale = loaded.find(({ subjectId }) => subjectId === historical.id)!;
  const other = loaded.find(({ subjectId }) => subjectId === unrelated.id)!;
  expect(stale).toMatchObject({ id: saved._id, checkOnly: false, mayReview: true, canDismiss: true });
  expect(other).toMatchObject({ checkOnly: false, mayReview: true, canDismiss: true });

  const created = event(4, "booking.created", historical);
  await h.receive(created);
  const real = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
  await h.process(real._id);
  const before = await recoveryState(h);
  const [meeting] = before.meetings;
  expect(before.receipts.find(({ _id }) => _id === saved._id)).toEqual(saved);
  expect(before.receipts.find(({ _id }) => _id === real._id)).toMatchObject({
    state: "applied", type: "booking.created", meetingId: meeting._id,
  });
  expect(before.objects).toMatchObject([{ subjectId: historical.id, observed: 4, applied: 4, meetingId: meeting._id }]);
  expect(before.objects[0].baselineAt).toBeUndefined();
  expect(before.credits).toContainEqual(expect.objectContaining({ role: "closer", meetingId: meeting._id }));
  const connection = await h.connection();
  fetch.mockClear();

  const current = await list();
  expect(current.find(({ id }) => id === stale.id)).toMatchObject({
    proposal: stale.proposal, related: true, checkOnly: true, mayReview: false, canSkipRoster: false, canDismiss: false,
  });
  expect(current.find(({ id }) => id === other.id)).toEqual(other);
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id: stale.id, decision: "retry", setupVersion: stale.proposal?.setupVersion, proposalRosterAt: stale.proposalRosterAt,
  })).rejects.toThrow(/check (?:the )?booking/i);
  await expect(h.admin.mutation(api.calvana.inbox.review, { id: stale.id, decision: "dismiss" }))
    .rejects.toThrow(/check (?:the )?booking/i);
  await expect(h.admin.mutation(api.calvana.inbox.dismissHistory, { ids: [other.id, stale.id] }))
    .rejects.toThrow(/nothing was dismissed/i);

  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(before);
  expect(await h.connection()).toEqual(connection);
});

it.each([
  "before a queued worker reads",
  "during a successful read",
  "during a failed read",
  "before a scheduled retry",
] as const)("preserves the original import after a real creation links the call %s", async (timing) => {
  const h = await fixture();
  await observeBooking(h, booking);
  const [copy] = (await h.state()).receipts;
  const id = copy._id;
  expect(copy).toMatchObject({ state: "held", baseline: true, revision: -1, proposal: { requiresOwner: false } });
  await h.admin.mutation(api.calvana.inbox.review, {
    id, decision: "retry", proposalRosterAt: copy.proposalRosterAt, setupVersion: copy.proposal?.setupVersion,
  });

  const inFlight = timing === "during a successful read" || timing === "during a failed read";
  const started = deferred<void>();
  const response = deferred<Response>();
  const failed = () => Response.json({ code: "unavailable" }, { status: 503 });
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe("/v1/bookings/" + booking.id);
    if (timing === "before a scheduled retry") return failed();
    if (!inFlight) return Response.json(booking);
    started.resolve();
    return response.promise;
  });
  if (timing === "before a scheduled retry") {
    await h.process(id);
    const retried = await recoveryState(h);
    expect(retried.receipts[0]).toMatchObject({ _id: id, state: "pending", attempts: 1 });
    expect(retried.outgoingJobs).toContainEqual(expect.objectContaining({
      name: "calvana/inbox:process", args: [{ id }], scheduledTime: now + 30_000, state: { kind: "pending" },
    }));
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear();
  }

  const worker = inFlight ? h.process(id) : null;
  let before: Awaited<ReturnType<typeof recoveryState>>;
  try {
    if (worker) {
      await expect(Promise.race([started.promise.then(() => true), worker.then(() => false)])).resolves.toBe(true);
    }
    const created = event(4, "booking.created");
    await h.receive(created);
    const real = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
    await h.process(real._id);
    if (timing === "during a failed read") {
      await h.receive(event(5, "booking.confirmed", {
        ...booking, updated_at: iso(now),
        confirmation: { confirmed: true, confirmed_at: iso(now), source: "email" },
      }));
    }
    before = await recoveryState(h);
    const [meeting] = before.meetings;
    expect(before.receipts.find(({ _id }) => _id === real._id)).toMatchObject({
      state: "applied", type: "booking.created", revision: 4, meetingId: meeting._id,
    });
    expect(before.objects).toMatchObject([{
      subjectId: booking.id, applied: 4, observed: timing === "during a failed read" ? 5 : 4, meetingId: meeting._id,
    }]);
    expect(before.objects[0].baselineAt).toBeUndefined();
    expect(before.credits).toContainEqual(expect.objectContaining({ role: "closer", meetingId: meeting._id }));
    expect(before.receipts.find(({ _id }) => _id === id)).toMatchObject({
      state: "pending", reviewedBy: h.adminId, reviewedAt: now,
    });
    if (timing === "during a failed read") {
      expect(before.receipts.find(({ revision }) => revision === 5)).toMatchObject({ state: "pending" });
    }
  } finally {
    if (worker) {
      response.resolve(timing === "during a failed read" ? failed() : Response.json(booking));
      await worker;
    }
  }
  if (!worker) {
    const obsolete = { id, connection: { connectionId: h.connectionId, generation: 0 } };
    expect(await h.t.mutation(internal.calvana.inbox.prepareImportRead, {
      ...obsolete, reviewedBy: h.adminId, reviewedAt: now,
    })).toBe(false);
    await h.t.mutation(internal.calvana.inbox.failed, obsolete);
    expect(await recoveryState(h)).toEqual(before);
    await h.process(id);
  }

  const after = await recoveryState(h);
  const held = after.receipts.find(({ _id }) => _id === id)!;
  const queued = before.receipts.find(({ _id }) => _id === id)!;
  expect(held.reason).toMatch(/check (?:the )?booking/i);
  expect(held.reason).not.toBe(copy.reason);
  expect(held.attempts).toBe(queued.attempts);
  expect({ ...held, reason: copy.reason, attempts: copy.attempts }).toEqual(copy);
  expect({ ...after, receipts: after.receipts.filter(({ _id }) => _id !== id) })
    .toEqual({ ...before, receipts: before.receipts.filter(({ _id }) => _id !== id) });
  expect(fetch).toHaveBeenCalledTimes(inFlight ? 1 : 0);

  await h.process(id);
  expect(fetch).toHaveBeenCalledTimes(inFlight ? 1 : 0);
  expect(await recoveryState(h)).toEqual(after);
});

it("rechecks a queued import after reserving a provider read and before dispatch", async () => {
  const h = await fixture();
  await observeBooking(h, booking);
  const [copy] = (await h.state()).receipts;
  await h.admin.mutation(api.calvana.inbox.review, { id: copy._id, decision: "retry" });
  const reserved = deferred<void>();
  const proceed = deferred<void>();
  const fetch = stubCalvana(() => Response.json(booking));
  const provider = await import("./api");
  const send = provider.request;
  const spy = vi.spyOn(provider, "request").mockImplementationOnce((ctx, conn, path, options) =>
    send({ ...ctx, runMutation: async (ref, ...args) => {
      const result = await ctx.runMutation(ref, ...args);
      if (getFunctionName(ref) === "calvana/api:reserve") {
        reserved.resolve();
        await proceed.promise;
      }
      return result;
    } }, conn, path, options));
  const worker = h.process(copy._id);
  try {
    await expect(Promise.race([reserved.promise.then(() => true), worker.then(() => false)])).resolves.toBe(true);
    const created = event(4, "booking.created");
    await h.receive(created);
    const real = (await h.state()).receipts.find(r => r.eventId === created.id)!;
    await h.process(real._id);
    expect((await h.state()).objects[0]).toMatchObject({ applied: 4, meetingId: expect.any(String) });
  } finally {
    proceed.resolve();
    await worker;
    spy.mockRestore();
  }
  expect(fetch).not.toHaveBeenCalled();
  const after = await recoveryState(h);
  const held = after.receipts.find(r => r._id === copy._id)!;
  expect(held).toMatchObject({ state: "held", reason: expect.stringMatching(/check booking/i),
    attempts: 0, proposal: copy.proposal, snapshotHash: copy.snapshotHash, bindingHash: copy.bindingHash });
  expect(held.reviewedBy).toBeUndefined();
  expect(held.reviewedAt).toBeUndefined();
  expect(after.meetings).toHaveLength(1);
});

const movedBooking = {
  ...booking,
  start_at: iso(now + 2 * day),
  end_at: iso(now + 2 * day + hour),
  updated_at: iso(now),
};

async function observeBooking(h: Awaited<ReturnType<typeof fixture>>, remote: typeof booking) {
  await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId,
    generation: 1,
    raw: JSON.stringify(remote),
    at: Date.now(),
  });
}

const preConnectionBooking = {
  ...booking,
  booked_at: iso(connectedAt - day),
  updated_at: iso(connectedAt - day),
};

type Fixture = Awaited<ReturnType<typeof fixture>>;
const handle = "private_profile";

it.each(["inside the gap", "before a host addition"])("keeps a pre-setup booking out of a batch %s (roster)", async (when) => {
  const h = await fixture();
  const conn = (await h.connection())!;
  const bookedAt = connectedAt - (when === "inside the gap" ? 500 : 2_000);
  const remote = { ...preConnectionBooking, booked_at: iso(bookedAt), updated_at: iso(bookedAt) };
  stubCalvana((url) => url.pathname.endsWith("/" + remote.id) ? Response.json(remote) : page([remote]));
  const { rows: [first] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(first.key).toEqual(expect.any(String));
  await h.t.run(async ({ db }) => {
    const setupId = await db.insert("bookingProviderChanges", {
      tenantId: h.tenantId, userId: h.adminId, version: 1, selected: "calvana", previous: "calvana",
      reason: "setup", changedAt: connectedAt, mappings: conn.mappings, paused: false,
    });
    await db.insert("calvanaRosterChanges", {
      tenantId: h.tenantId, workspaceId, calendarId: booking.calendar.id, generation: 1, setupId, setupVersion: 1,
      previousCheckedAt: connectedAt - 600, checkedAt: connectedAt + 100, acceptedAt: connectedAt + 200,
      previousHosts: when === "inside the gap" ? [booking.host.id, "mem_old"] : ["mem_old"], hosts: [booking.host.id],
    });
    await db.patch("calvanaConnections", h.connectionId, { rosterAt: connectedAt + 200 });
  });
  const { rows: [held] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(held.issue).toMatch(/host list/i);
  expect(held.key).toBeUndefined();
  await expect(h.admin.action(api.calvana.upcoming.applyOne, { id: remote.id, key: first.key! }))
    .resolves.toMatchObject({ imported: false, issue: held.issue });
  expect((await h.state()).meetings).toHaveLength(0);
});

async function withInstagramForm(h: Fixture) {
  const conn = (await h.connection())!;
  const form = {
    id: "frm_sync", name: "Intake", live: true, url: "https://calvana.com/book/sales/intake",
    calendars: [booking.calendar.id], updatedAt: iso(connectedAt),
    questions: [{ id: "qst_handle", text: "Instagram", type: "text", required: false, options: [], contact: "" }],
  };
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, forms: [form] },
    mappings: {
      ...conn.mappings!,
      forms: [{ formId: form.id, shared: true, purpose: "routing", teamIds: [], handleQuestion: form.questions[0].id }],
    },
  }));
  return {
    ...preConnectionBooking,
    form: { id: form.id },
    answers: [{ question_id: form.questions[0].id, question_text: "Instagram", type: "text", value: "@PRIVATE_Profile" }],
  };
}

async function seedPerson(h: Fixture, email: string, fullName?: string, instagram?: string) {
  const { leadId } = await h.t.run((ctx) => resolveLeadIdentity(ctx, {
    tenantId: h.tenantId, email, fullName,
    socialHandle: instagram ? { platform: "instagram", handle: instagram } : undefined,
    identifierSource: "manual_entry", createIdentifiers: true, createdAt: now,
    initialLifecycle: { stage: "qualified", at: now },
  }));
  return leadId;
}

it.each(["snapshot", "event"] as const)("holds a normalized Instagram match in a mapped %s preview", async (source) => {
  const h = await fixture();
  const remote = await withInstagramForm(h);
  const existingEmail = "existing@example.org";
  const leadId = await seedPerson(h, existingEmail, "Private CRM Name", handle);
  if (source === "event") {
    await h.receive(event(4, "booking.created", remote));
    await h.process((await h.state()).receipts[0]._id);
    expect((await h.state()).receipts).toMatchObject([{ state: "held", reason: expect.stringMatching(/original|window/i) }]);
  }
  const before = await h.state();
  stubCalvana(() => page([remote]));

  const result = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(result.rows).toMatchObject([{ id: remote.id, source, issue: expect.stringMatching(/Instagram/i) }]);
  expect(result.rows[0].key).toBeUndefined();
  const output = JSON.stringify(result).toLowerCase();
  for (const value of [remote.prospect.email, remote.prospect.id, existingEmail, "Private CRM Name", handle, leadId]) {
    expect(output).not.toContain(value.toLowerCase());
  }
  expect(await h.state()).toEqual(before);
});

it("flags a mismatched submission before offering to import its call", async () => {
  const h = await fixture();
  const remote = { ...preConnectionBooking, submission_id: "sub_mismatch" };
  await h.t.run(({ db }) => db.insert("calvanaObjects", {
    tenantId: h.tenantId, workspaceId, subjectId: remote.submission_id, observed: 1, applied: 1,
    prospectId: "pro_unrelated", bookingId: remote.id,
  }));
  const before = await h.state();
  stubCalvana(() => page([remote]));

  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: remote.id, issue: expect.stringMatching(/submission/i) }]);
  expect(rows[0].key).toBeUndefined();
  expect(JSON.stringify(rows)).not.toMatch(/pro_unrelated|sub_mismatch/);
  expect(await h.state()).toEqual(before);
});

it.each(["prospect", "prior submission", "current submission"])("holds a Calvana %s linked to a person without any meetings", async (link) => {
  const h = await fixture();
  const remote = { ...preConnectionBooking, submission_id: "sub_current" };
  const leadId = await seedPerson(h, "different-email@example.org");
  await h.t.run(({ db }) => db.insert("calvanaObjects", {
    tenantId: h.tenantId, workspaceId, observed: 1, applied: 1, leadId,
    ...(link === "prospect" ? { subjectId: remote.prospect.id } : {
      subjectId: link === "prior submission" ? "sub_earlier" : remote.submission_id,
      prospectId: remote.prospect.id,
    }),
  }));
  const before = await h.state();
  expect(before.meetings).toEqual([]);
  stubCalvana(() => page([remote]));

  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: remote.id, issue: expect.stringMatching(/prospect/i) }]);
  expect(rows[0].key).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain(leadId);
  expect(await h.state()).toEqual(before);
});

it("explains a phone-only match with a different email without exposing either contact", async () => {
  const h = await fixture();
  const phone = "+12025551000";
  const remote = { ...preConnectionBooking, prospect: { ...booking.prospect, phone } };
  const existingEmail = "existing@example.org";
  const leadId = await seedPerson(h, existingEmail);
  await h.t.run(({ db }) => db.insert("leadIdentifiers", {
    tenantId: h.tenantId, leadId, type: "phone", value: phone, rawValue: phone,
    source: "manual_entry", confidence: "verified", createdAt: now,
  }));
  const before = await h.state();
  stubCalvana(() => page([remote]));
  const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(row.issue).toMatch(/phone.*different email/i);
  expect(row.key).toBeUndefined();
  const output = JSON.stringify(row);
  for (const value of [phone, phone.slice(2), remote.prospect.email, existingEmail, leadId]) {
    expect(output).not.toContain(value);
  }
  expect(await h.state()).toEqual(before);
});

it("flags an existing similar name on the same private email domain", async () => {
  const h = await fixture();
  const remote = {
    ...preConnectionBooking,
    prospect: { id: booking.prospect.id, first_name: "Robin", last_name: "Rivera", email: "r.rivera@private.example" },
  };
  await seedPerson(h, "robin@private.example", "Robin Rivera");
  const before = await h.state();
  stubCalvana(() => page([remote]));

  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: remote.id, issue: expect.stringMatching(/similar/i) }]);
  expect(rows[0].key).toBeUndefined();
  expect(JSON.stringify(rows)).not.toMatch(/Rivera|private\.example/i);
  expect(await h.state()).toEqual(before);
});

it("returns a sanitized hold when two people claim a handle after preview and still imports a separate call", async () => {
  const h = await fixture();
  const remote = await withInstagramForm(h);
  const safe = {
    ...preConnectionBooking,
    id: "bkg_independent", start_at: movedBooking.start_at, end_at: movedBooking.end_at,
    prospect: { id: "pro_independent", email: "new@example.org" },
    url_params: { utm_source: "fixture-routing" },
  };
  await h.receive(event(4, "booking.created", safe));
  const [signed] = (await h.state()).receipts;
  await h.process(signed._id);
  const fetch = stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${remote.id}`) return Response.json(remote);
    if (url.pathname === `/v1/bookings/${safe.id}`) return Response.json(safe);
    expect(url.pathname).toBe("/v1/bookings");
    const prospectId = url.searchParams.get("prospect_id");
    return page([remote, safe].filter((b) => !prospectId || b.prospect.id === prospectId));
  });
  const { rows: [first, second] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(first).toMatchObject({ id: remote.id, key: expect.any(String) });
  expect(second).toMatchObject({ id: safe.id, source: "event", key: expect.any(String) });

  const leadIds = [await seedPerson(h, "one@example.org", undefined, handle), await seedPerson(h, "two@example.org")];
  await h.t.run(({ db }) => db.insert("leadIdentifiers", {
    tenantId: h.tenantId, leadId: leadIds[1], type: "instagram", value: handle,
    rawValue: handle, source: "manual_entry", confidence: "verified", createdAt: now,
  }));
  const before = await h.state();
  const held = await h.admin.action(api.calvana.upcoming.applyOne, { id: first.id, key: first.key! });
  expect(held).toMatchObject({ imported: false, issue: expect.stringMatching(/conflict|more than one/i) });
  const recheck = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(recheck.rows[0]).toMatchObject({ id: remote.id, issue: expect.stringMatching(/conflict|more than one/i) });
  expect(recheck.rows[0].key).toBeUndefined();
  const output = JSON.stringify([held, recheck]).toLowerCase();
  for (const value of [...leadIds, handle, remote.prospect.email, remote.prospect.id, "shared_identifier", "one@example.org", "two@example.org"]) {
    expect(output).not.toContain(value);
  }
  expect(await h.state()).toEqual(before);

  await expect(h.admin.action(api.calvana.upcoming.applyOne, { id: second.id, key: second.key! }))
    .resolves.toMatchObject({ imported: true });
  expect(await h.state()).toMatchObject({
    meetings: [{
      calvanaBookingId: safe.id, assignedCloserId: h.closerId, createdAt: Date.parse(safe.booked_at),
      utmParams: safe.url_params,
    }],
    objects: [{ subjectId: safe.id, observed: signed.revision, applied: signed.revision }],
    receipts: [{ _id: signed._id, subjectId: safe.id, state: "applied", reviewedBy: h.adminId }],
  });
  expect(fetch).toHaveBeenCalledTimes(6);
});

it("imports current fixed and fresh Direct calls, retires stale snapshots, and resumes after interruption", async () => {
  const h = await fixture();
  const fixed = { ...preConnectionBooking, url_params: { utm_source: "team-a" } };
  const direct = {
    ...preConnectionBooking,
    id: "bkg_direct",
    start_at: movedBooking.start_at,
    end_at: movedBooking.end_at,
    calendar: { id: "cal_direct" },
    prospect: { id: "pro_direct", email: "direct@example.com" },
  };
  const c = (await h.connection())!;
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: {
      ...c.catalog,
      calendars: [...c.catalog.calendars, { ...c.catalog.calendars[0], id: direct.calendar.id, name: "Direct" }],
    },
    mappings: {
      ...c.mappings!,
      calendars: [...c.mappings!.calendars, { calendarId: direct.calendar.id, programId: null }],
    },
  }));
  // This older copy has already elapsed. The live appointment was moved forward.
  await observeBooking(h, { ...fixed, start_at: iso(now - 3 * day), end_at: iso(now - 3 * day + hour) });
  await observeBooking(h, { ...fixed, updated_at: iso(connectedAt - day + hour) });
  await observeBooking(h, fixed);
  const before = await h.state();
  expect(before.receipts).toHaveLength(3);
  expect(before.receipts.every((receipt) => receipt.state === "held")).toBe(true);

  let pageAfter = now;
  const fetch = stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${fixed.id}`) return Response.json(fixed);
    if (url.pathname === `/v1/bookings/${direct.id}`) return Response.json(direct);
    expect(url.pathname).toBe("/v1/bookings");
    expect(url.searchParams.get("status")).toBe("scheduled");
    if (url.searchParams.has("prospect_id")) {
      const ids = url.searchParams.get("prospect_id")!.split(",");
      return page([fixed, direct].filter((b) => ids.includes(b.prospect.id)));
    }
    expect(url.searchParams.get("sort")).toBe("start_at");
    expect(url.searchParams.get("limit")).toBe("20");
    const cursor = url.searchParams.get("cursor");
    if (!cursor) pageAfter = Date.now();
    expect(url.searchParams.get("start_after")).toBe(iso(pageAfter));
    return cursor ? page([direct]) : page([fixed, fixed], "next", true);
  });
  await expect(h.closer.action(api.calvana.upcoming.preview, {})).rejects.toThrow("Insufficient permissions");
  expect(fetch).not.toHaveBeenCalled();
  const first = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(first).toMatchObject({
    after: now, cursor: "next", cutover: connectedAt,
    rows: [{
      id: fixed.id, start: Date.parse(fixed.start_at), host: "Closer", closer: "closer@example.com",
      calendar: "Sales", program: "Sales", source: "snapshot", key: expect.any(String),
    }],
  });
  expect(JSON.stringify(first)).not.toContain(fixed.prospect.email);
  vi.setSystemTime(now + 1);
  const second = await h.admin.action(api.calvana.upcoming.preview, { after: first.after, cursor: first.cursor! });
  expect(second).toMatchObject({
    after: now, cursor: null,
    rows: [{
      id: direct.id, start: Date.parse(direct.start_at), host: "Closer", closer: "closer@example.com",
      calendar: "Direct", program: expect.stringMatching(/Direct.*unassigned/i),
      source: "snapshot", key: expect.any(String),
    }],
  });
  expect(await h.state()).toEqual(before);

  const fixedApproval = { id: fixed.id, key: first.rows[0].key! };
  const attempts = await Promise.all([
    h.admin.action(api.calvana.upcoming.applyOne, fixedApproval),
    h.admin.action(api.calvana.upcoming.applyOne, fixedApproval),
  ]);
  expect(attempts.filter((attempt) => attempt.imported)).toHaveLength(1);
  const interrupted = await h.state();
  expect(interrupted.receipts).toHaveLength(3);
  const applied = interrupted.receipts.find((r) => r.state === "applied");
  expect(applied).toMatchObject({ _id: before.receipts[2]._id, baseline: true, revision: -1, reviewedBy: h.adminId });
  expect(interrupted.receipts.filter((r) => r.state === "ignored").map((r) => r._id)).toEqual(
    before.receipts.slice(0, 2).map((r) => r._id),
  );
  expect(interrupted.meetings).toMatchObject([{ calvanaBookingId: fixed.id }]);
  expect(await h.admin.action(api.calvana.upcoming.applyOne, fixedApproval)).toMatchObject({ imported: false });
  expect(await h.state()).toEqual(interrupted);
  const resumed = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(resumed.rows).toEqual([]);
  const pending = await h.admin.action(api.calvana.upcoming.preview, { after: resumed.after, cursor: resumed.cursor! });
  expect(await h.admin.action(api.calvana.upcoming.applyOne, {
    id: direct.id, key: pending.rows[0].key!,
  })).toMatchObject({ imported: true });

  const after = await h.state();
  expect(after.meetings).toMatchObject([
    {
      calvanaBookingId: fixed.id,
      calvanaHostId: fixed.host.id,
      assignedCloserId: h.closerId,
      bookingProgramId: h.programId,
      bookingProgramMappingStatus: "mapped",
      scheduledAt: Date.parse(fixed.start_at),
      createdAt: Date.parse(fixed.booked_at),
    },
    {
      calvanaBookingId: direct.id,
      calvanaHostId: direct.host.id,
      assignedCloserId: h.closerId,
      bookingProgramMappingStatus: "direct",
      scheduledAt: Date.parse(direct.start_at),
      createdAt: Date.parse(direct.booked_at),
    },
  ]);
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.meetings[1].bookingProgramId).toBeUndefined();
  expect(after.leads).toHaveLength(2);
  expect(after.deals).toMatchObject([
    { firstBookingProgramId: h.programId, firstBookingProgramMappingStatus: "mapped" },
    { firstBookingProgramMappingStatus: "direct" },
  ]);
  expect(after.deals[1].firstBookingProgramId).toBeUndefined();
  expect(after.objects).toHaveLength(2);
  expect(after.receipts).toHaveLength(4);
  expect(after.receipts.filter((r) => r.state === "applied")).toHaveLength(2);
  const credits = await h.t.run(({ db }) => db.query("dealAttributions").take(10));
  expect(credits.filter((credit) => credit.source.kind === "booking_utm")).toEqual([]);
});

it("uses the first verified Calvana activation and never a later reconnection", async () => {
  const h = await fixture();
  const verified = connectedAt + 30_000;
  await h.t.run(async ({ db }) => {
    for (const version of [1, 2]) {
      await db.insert("bookingProviderChanges", {
        tenantId: h.tenantId, userId: h.adminId, version, reason: "connection",
        previous: version === 1 ? "calendly" : "calvana", selected: "calvana",
        paused: false, changedAt: version === 1 ? verified : verified + day,
      });
    }
  });
  const duringSetup = { ...preConnectionBooking, booked_at: iso(verified - 1) };
  stubCalvana(() => page([duringSetup, { ...booking, booked_at: iso(verified), id: "bkg_live" }]));
  expect(await h.admin.action(api.calvana.upcoming.preview, {})).toMatchObject({
    cutover: verified, rows: [{ id: duringSetup.id, key: expect.any(String) }],
  });
});

it("holds both calls for a prospect across pages and checks again on confirmation", async () => {
  const h = await fixture();
  const first = preConnectionBooking;
  const second = { ...first, id: "bkg_second", start_at: movedBooking.start_at, end_at: movedBooking.end_at };
  let additional = false;
  stubCalvana((url) => {
    if (url.pathname === "/v1/bookings/" + first.id) return Response.json(first);
    if (!additional) return page([first]);
    if (url.searchParams.has("prospect_id")) {
      expect(url.searchParams.get("prospect_id")).toBe(first.prospect.id);
      return page([first, second]);
    }
    return url.searchParams.has("cursor") ? page([second]) : page([first], "next", true);
  });
  const { rows: [single] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(single.key).toBeTruthy();
  additional = true;
  const one = await h.admin.action(api.calvana.upcoming.preview, {});
  const two = await h.admin.action(api.calvana.upcoming.preview, { after: one.after, cursor: one.cursor! });
  for (const row of [...one.rows, ...two.rows]) {
    expect(row.issue).toMatch(/multiple|more than one/i);
    expect(row.key).toBeUndefined();
  }
  expect(await h.admin.action(api.calvana.upcoming.applyOne, { id: first.id, key: single.key! }))
    .toMatchObject({ imported: false });
  expect(await h.state()).toMatchObject({ meetings: [], objects: [], receipts: [], deals: [] });
});

it.each(["calendly to calvana", "calvana to calendly"] as const)(
  "keeps the first activation cutoff after switching back when the first switch was %s",
  async (firstSwitch) => {
    const h = await fixture();
    const firstWasActivation = firstSwitch === "calendly to calvana";
    const firstSwitchAt = connectedAt + day;
    const cutover = firstWasActivation ? firstSwitchAt : connectedAt;
    await h.t.run(async ({ db }) => {
      const switches = firstWasActivation ? ["calvana", "calendly", "calvana"] as const : ["calendly", "calvana"] as const;
      for (const [index, selected] of switches.entries()) {
        await db.insert("bookingProviderChanges", {
          tenantId: h.tenantId,
          userId: h.adminId,
          reason: "switch",
          version: index + 1,
          previous: selected === "calvana" ? "calendly" : "calvana",
          selected,
          paused: false,
          changedAt: firstSwitchAt + index * day,
        });
      }
      await db.patch("tenants", h.tenantId, { bookingProviderVersion: switches.length });
    });
    const eligible = { ...preConnectionBooking, booked_at: iso(cutover - 1), updated_at: iso(cutover - 1) };
    const afterCutover = { ...eligible, id: "bkg_live", booked_at: iso(cutover + 1), updated_at: iso(cutover + 1) };
    const exact = { ...eligible, id: "bkg_exact", booked_at: iso(cutover), updated_at: iso(cutover) };
    const past = { ...eligible, id: "bkg_past", start_at: iso(now - hour), end_at: iso(now) };
    const canceled = { ...eligible, id: "bkg_canceled", status: "cancelled" };
    const unknown = { ...eligible, id: "bkg_unknown", calendar: { id: "cal_unknown" }, prospect: { id: "pro_unknown" } };
    const missingDate = { ...eligible, id: "bkg_undated", booked_at: null, prospect: { id: "pro_no_date" } };
    stubCalvana((url) => {
      expect(url.pathname).toBe("/v1/bookings");
      return page([eligible, afterCutover, exact, past, canceled, unknown, missingDate]);
    });

    const preview = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(preview.cutover).toBe(cutover);
    expect(preview.rows).toMatchObject([
      { id: eligible.id, key: expect.any(String) },
      { id: unknown.id, issue: expect.any(String) },
      { id: missingDate.id, issue: expect.stringMatching(/when.*booked/i) },
    ]);
    expect(preview.rows[1].key).toBeUndefined();
    expect(preview.rows[2].key).toBeUndefined();
    const checkedAgain = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(checkedAgain.rows[1]).toEqual(preview.rows[1]);
    expect(await h.state()).toMatchObject({ meetings: [], objects: [], receipts: [], deals: [] });
  },
);

it.each(["a cancellation", "the booking disappears", "the start time arrives", "the mapping changes", "a staff create starts"] as const)(
  "refuses to apply an upcoming approval after %s",
  async (change) => {
    const h = await fixture();
    const remote = { ...preConnectionBooking, start_at: iso(now + 1), end_at: iso(now + 1 + hour) };
    await observeBooking(h, remote);
    const before = await h.state();
    stubCalvana(async (url) => {
      if (url.pathname === "/v1/bookings") return page([remote]);
      expect(url.pathname).toBe(`/v1/bookings/${remote.id}`);
      if (change === "a cancellation") return Response.json({ ...remote, status: "cancelled" });
      if (change === "the booking disappears") return Response.json({ code: "resource_not_found" }, { status: 404 });
      if (change === "the start time arrives") vi.setSystemTime(now + 1);
      if (change === "the mapping changes") {
        const c = (await h.connection())!;
        await h.t.run(async ({ db }) => {
          await db.patch("tenants", h.tenantId, { bookingProviderVersion: 1 });
          await db.patch("calvanaConnections", h.connectionId, {
            mappings: { ...c.mappings!, calendars: [{ calendarId: remote.calendar.id, programId: null }] },
          });
        });
      }
      if (change === "a staff create starts") {
        await h.t.run(({ db }) => db.insert("bookingCommands", {
          tenantId: h.tenantId, userId: h.adminId, provider: "calvana", generation: 1, version: 0,
          requestId: "staff_create", key: "fixture", fingerprint: "fixture", operation: "create",
          state: "sending", createdAt: now, updatedAt: now,
        }));
      }
      return Response.json(remote);
    });

    const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(row.key).toEqual(expect.any(String));
    expect(await h.admin.action(api.calvana.upcoming.applyOne, { id: row.id, key: row.key! })).toMatchObject({ imported: false });
    expect(await h.state()).toEqual(before);
  },
);

it.each(["admin role", "connection generation"] as const)(
  "checks the %s again after rereading an upcoming appointment",
  async (change) => {
    const h = await fixture();
    const remote = preConnectionBooking;
    const read = deferred<void>();
    const response = deferred<Response>();
    stubCalvana((url) => {
      if (url.pathname === "/v1/bookings") return page([remote]);
      expect(url.pathname).toBe(`/v1/bookings/${remote.id}`);
      read.resolve();
      return response.promise;
    });
    const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(row.key).toEqual(expect.any(String));
    const worker = h.admin.action(api.calvana.upcoming.applyOne, { id: row.id, key: row.key! });
    try {
      expect(await Promise.race([read.promise, worker])).toBeUndefined();
      await h.t.run(({ db }) => change === "admin role"
        ? db.patch("users", h.adminId, { role: "closer" })
        : db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
    } finally {
      response.resolve(Response.json(remote));
    }
    await expect(worker).rejects.toThrow();
    expect(await h.state()).toMatchObject({ leads: [], meetings: [], deals: [], receipts: [], objects: [] });
  },
);

it.each([
  ["an occupied slot", /same time|slot/i],
  ["an existing person", /already.*Magnus|email/i],
  ["a likely duplicate", /similar/i],
] as const)(
  "keeps an upcoming appointment for review when ordinary ingestion creates %s after preview",
  async (conflict, issue) => {
    const h = await fixture();
    const remote = {
      ...preConnectionBooking,
      prospect: { ...preConnectionBooking.prospect, first_name: "Robin", last_name: "Rivera" },
    };
    const concurrent = {
      ...(conflict === "an occupied slot" ? booking : movedBooking),
      id: "bkg_concurrent",
      prospect: conflict === "an existing person" ? remote.prospect : {
        ...(conflict === "a likely duplicate" ? remote.prospect : booking.prospect),
        id: "pro_concurrent",
        email: "concurrent@example.com",
      },
    };
    const read = deferred<void>();
    const response = deferred<Response>();
    stubCalvana((url) => {
      if (url.pathname === "/v1/bookings") return page([remote, concurrent]);
      expect(url.pathname).toBe(`/v1/bookings/${remote.id}`);
      read.resolve();
      return response.promise;
    });
    const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(row).toMatchObject({ id: remote.id, key: expect.any(String) });
    const worker = h.admin.action(api.calvana.upcoming.applyOne, { id: row.id, key: row.key! });
    try {
      expect(await Promise.race([read.promise, worker])).toBeUndefined();
      await h.receive(event(4, "booking.created", concurrent));
      const [signed] = (await h.state()).receipts;
      await h.process(signed._id);
      expect(await h.state()).toMatchObject({ meetings: [{ calvanaBookingId: concurrent.id }] });
    } finally {
      response.resolve(Response.json(remote));
    }
    expect(await worker).toMatchObject({ imported: false, issue: expect.stringMatching(issue) });
    expect(await h.state()).toMatchObject({
      leads: [{ email: concurrent.prospect.email }],
      meetings: [{ calvanaBookingId: concurrent.id }],
      receipts: [{ subjectId: concurrent.id, state: "applied" }],
    });
  },
);

async function trackedBooking(created = event(4, "booking.created")) {
  const h = await fixture();
  await h.receive(created);
  await h.process((await h.state()).receipts[0]._id);
  return h;
}

async function protectedSnapshotFixture() {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const original = {
    ...intake, booked_at: booking.booked_at, updated_at: booking.updated_at,
    start_at: iso(now - day), end_at: iso(now - day + hour),
    submission_id: "sub_snapshot_original", attendance: "unknown",
  };
  await h.receive(event(4, "booking.created", original));
  const [created] = (await h.state()).receipts;
  await h.process(created._id);
  const { meetings: [meeting], receipts: [applied], objects: [object] } = await h.state();
  expect(applied).toMatchObject({ state: "applied", meetingId: meeting._id });
  expect(meeting).toMatchObject({
    calvanaSubmissionId: original.submission_id, calvanaFormId: original.form.id,
    calvanaEvidence: { attendance: "unknown" },
  });
  const attended = {
    ...original, attendance: "conducted",
    outcome: { status: "conducted", recorded_at: original.end_at, recorded_by: "system" },
  };
  return { h, original, applied, object, attended };
}

it.each(["original prospect", "incoming submission"] as const)(
  "holds snapshot attendance when only the %s is protected and the submission changes", async (protectedSubject) => {
    const { h, original, applied, object, attended } = await protectedSnapshotFixture();
    const changed = { ...attended, submission_id: "sub_snapshot_replacement" };
    await h.t.run(({ db }) => db.insert("calvanaObjects", {
      tenantId: h.tenantId, workspaceId, observed: 1, applied: 1,
      subjectId: protectedSubject === "original prospect" ? original.prospect.id : changed.submission_id,
      contactReviewReceiptId: applied._id,
    }));
    const before = await recoveryState(h);
    expect(object.contactReviewReceiptId).toBeUndefined();

    await observeBooking(h, changed);

    const after = await recoveryState(h);
    const drift = after.receipts.find(row => row.type === "booking.snapshot");
    expect(drift).toMatchObject({
      state: "held", baseline: true, subjectId: original.id,
      proposal: { fromId: before.meetings[0]._id, attendance: "conducted" },
    });
    expect(after.objects.find(row => row._id === object._id)).toMatchObject({
      observed: object.observed, applied: object.applied, driftReceiptId: drift!._id,
    });
    expect(after.meetings).toEqual(before.meetings);
    expect(after.identifiers).toEqual(before.identifiers);
  },
);

it("saves snapshot attendance after a verified submission deletion on a protected booking", async () => {
  const { h, original, applied, object, attended } = await protectedSnapshotFixture();
  await h.t.run(({ db }) => db.patch("calvanaObjects", object._id, { contactReviewReceiptId: applied._id }));
  const deletion = event(5, "submission.deleted", { object: "submission", id: original.submission_id, deleted: true });
  await h.receive(deletion);
  await h.process((await h.state()).receipts.find(row => row.eventId === deletion.id)!._id);
  const before = await recoveryState(h);
  expect(before.objects.find(row => row.subjectId === original.submission_id)).toMatchObject({
    workspaceId, deleted: true, observed: 5, applied: 5, lastType: "submission.deleted",
  });
  expect(before.responses).toEqual([]);

  const erased = { ...attended, form: null, submission_id: null, answers: [] };
  await observeBooking(h, erased);

  const after = await recoveryState(h);
  expect(after.meetings).toEqual([{
    ...before.meetings[0],
    calvanaEvidence: {
      attendance: "conducted", outcome: "conducted", updatedAt: now,
      outcomeRecordedAt: Date.parse(original.end_at), outcomeRecordedBy: "system",
    },
  }]);
  expect(after.receipts).toEqual(before.receipts);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.responses).toEqual(before.responses);
});

async function siblingContactFixture(withProspect = true) {
  const h = await trackedBooking();
  const intake = await withInstagramForm(h);
  const { deals: [deal], meetings: [meeting], receipts: [applied] } = await h.state();
  expect(applied).toMatchObject({ type: "booking.created", state: "applied", meetingId: meeting._id });
  expect(applied.body).toBeUndefined();
  expect(deal).toMatchObject({ stage: "booked", outcome: "open" });

  if (withProspect) {
    await h.receive(event(5, "prospect.created", { ...booking.prospect, object: "prospect" }));
    const prospectReceipt = (await h.state()).receipts.find(row => row.subjectId === booking.prospect.id)!;
    await h.process(prospectReceipt._id);
  }
  const { objects } = await h.state();
  const original = objects.find(row => row.subjectId === booking.id)!;
  const prospect = objects.find(row => row.subjectId === booking.prospect.id)!;
  if (withProspect) expect(prospect).toMatchObject({ applied: 5, leadId: deal.leadId });
  const protect = () => h.t.run(async ({ db }) => {
    await db.patch("calvanaObjects", original._id, { contactReviewReceiptId: applied._id });
    if (prospect) await db.patch("calvanaObjects", prospect._id, { contactReviewReceiptId: applied._id });
  });

  const bookedAt = iso(now - hour);
  const sibling = {
    ...intake,
    id: "bkg_contact_sibling",
    start_at: movedBooking.start_at,
    end_at: movedBooking.end_at,
    booked_at: bookedAt,
    updated_at: bookedAt,
    submission_id: "sub_contact_sibling",
    prospect: { ...booking.prospect, first_name: "New name", phone: "+12025550123" },
  };
  return { h, deal, applied, sibling, protect };
}

it.each(["unrestricted", "booking and prospect", "booking alone"] as const)(
  "checks contact protection (%s) before a signed sibling can join the earlier open deal", async (status) => {
    const { h, deal, applied, sibling, protect } = await siblingContactFixture(status !== "booking alone");
    if (status !== "unrestricted") await protect();
    await h.receive(event(6, "booking.created", sibling));
    const before = await recoveryState(h);
    const receipt = before.receipts.find(row => row.subjectId === sibling.id)!;
    expect(receipt).toMatchObject({ state: "pending", body: expect.any(String) });

    await h.process(receipt._id);

    const after = await recoveryState(h);
    const result = after.receipts.find(row => row._id === receipt._id)!;
    if (status === "unrestricted") {
      expect(result).toMatchObject({ state: "applied", meetingId: expect.any(String) });
      expect(after.meetings.find(row => row._id === result.meetingId)).toMatchObject({
        calvanaBookingId: sibling.id, opportunityId: deal._id,
      });
      expect(after.leads).toMatchObject([{ _id: deal.leadId, phone: sibling.prospect.phone }]);
      return;
    }

    expect(result).toMatchObject({ state: "held", body: receipt.body });
    expect(result.meetingId).toBeUndefined();
    expect(after.objects.find(row => row.subjectId === sibling.id)).toMatchObject({ observed: 6, applied: -1 });
    expect(after.objects.find(row => row.subjectId === sibling.id)?.leadId).toBeUndefined();
    expect(after.objects.find(row => row.subjectId === sibling.id)?.meetingId).toBeUndefined();
    const prospect = after.objects.find(row => row.subjectId === sibling.prospect.id);
    if (status === "booking alone") expect(prospect).toBeUndefined();
    else expect(prospect).toMatchObject({ leadId: deal.leadId, contactReviewReceiptId: applied._id });
    expect(after.receipts.find(row => row._id === applied._id)).toEqual(applied);
    for (const key of ["leads", "identifiers", "deals", "meetings", "events", "credits", "responses"] as const) {
      expect(after[key]).toEqual(before[key]);
    }
  },
);

it.each([
  { source: "history", protectedDuringRead: false },
  { source: "history", protectedDuringRead: true },
  { source: "snapshot", protectedDuringRead: false },
  { source: "snapshot", protectedDuringRead: true },
] as const)(
  "rechecks booked-form discovery from $source when prospect protection changes during the read ($protectedDuringRead)",
  async ({ source, protectedDuringRead }) => {
    const { h, applied, sibling, protect } = await siblingContactFixture();
    const created = event(6, "booking.created", sibling);
    const booked = event(7, "submission.booked", {
      object: "submission", id: sibling.submission_id, status: "booked",
      booking_id: sibling.id, form: sibling.form, prospect: sibling.prospect,
      routed_calendar: sibling.calendar, created_at: sibling.booked_at,
    });
    await h.receive(booked);
    const before = await recoveryState(h);
    const receipt = before.receipts.find(row => row.subjectId === sibling.submission_id)!;
    expect(receipt).toMatchObject({ state: "pending", type: "submission.booked" });

    const fetch = stubCalvana(async (url) => {
      if (url.pathname === "/v1/events") {
        expect(url.searchParams.get("object_id")).toBe(sibling.id);
        if (source === "snapshot") return page();
      } else {
        expect(source).toBe("snapshot");
        expect(url.pathname).toBe(`/v1/bookings/${sibling.id}`);
      }
      if (protectedDuringRead) await protect();
      return source === "history" ? page([created]) : Response.json(sibling);
    });
    await h.process(receipt._id);
    expect(fetch.mock.calls.map(([input]) => new URL(input).pathname)).toEqual(
      source === "history" ? ["/v1/events"] : ["/v1/events", `/v1/bookings/${sibling.id}`],
    );

    const after = await recoveryState(h);
    const discovered = after.receipts.find(row => row.subjectId === sibling.id);
    if (!protectedDuringRead) {
      expect(discovered).toMatchObject(source === "history"
        ? { type: "booking.created", state: "pending", fromLog: true }
        : { type: "booking.snapshot", state: "held", baseline: true });
      return;
    }

    expect(discovered).toBeUndefined();
    expect(after.objects.find(row => row.subjectId === sibling.id)).toBeUndefined();
    expect(after.objects.find(row => row.subjectId === sibling.submission_id)?.leadId).toBeUndefined();
    expect(after.receipts.find(row => row._id === applied._id)).toEqual(applied);
    for (const key of ["leads", "identifiers", "deals", "meetings", "events", "credits", "responses"] as const) {
      expect(after[key]).toEqual(before[key]);
    }
  },
);

async function makeOwner(h: Awaited<ReturnType<typeof fixture>>) {
  await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "tenant_master" }));
  return h.admin;
}

it("freezes a drifted slot until an owner reviews the missing move and keeps both event revisions", async () => {
  const h = await trackedBooking();
  const before = await h.state();
  const [original] = before.meetings;
  const options = (meetingId: Id<"meetings">) => h.admin.query(api.calvana.scheduling.options, { meetingId });
  expect(await options(original._id)).toMatchObject({ booking: { canEdit: true, revision: 4 } });
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events") {
      expect(url.searchParams.get("object_id")).toBe(booking.id);
      return page([event(4, "booking.created")], "tail");
    }
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json(movedBooking);
  });

  await observeBooking(h, movedBooking);
  await observeBooking(h, movedBooking);
  const held = await h.state();
  expect(held.meetings).toEqual(before.meetings);
  expect(held.deals).toEqual(before.deals);
  const [, baseline] = held.receipts;
  expect(held.receipts).toHaveLength(2);
  expect(baseline).toMatchObject({ state: "held", baseline: true, revision: -1 });
  expect(held.objects).toMatchObject([
    { meetingId: original._id, driftReceiptId: baseline._id, observed: 4, applied: 4 },
  ]);
  expect(await options(original._id)).toMatchObject({ booking: { canEdit: false, revision: 4 } });
  await h.process(baseline._id);
  const review = { id: baseline._id, decision: "retry" as const };
  await expect(h.admin.mutation(api.calvana.inbox.review, review)).rejects.toThrow(/owner|permissions/i);
  expect(await h.state()).toEqual(held);
  expect(fetch).not.toHaveBeenCalled();

  const owner = await makeOwner(h);
  await owner.mutation(api.calvana.inbox.review, review);
  await h.process(baseline._id);

  const after = await h.state();
  const [, replacement] = after.meetings;
  expect((await owner.query(api.calvana.bookingCheck.latest, {}))?.id).toBe(booking.id);
  expect(after.meetings).toMatchObject([
    { _id: original._id, status: "canceled", scheduledAt: original.scheduledAt },
    {
      status: "scheduled",
      calvanaBookingId: booking.id,
      scheduledAt: Date.parse(movedBooking.start_at),
      rescheduledFromMeetingId: original._id,
      opportunityId: original.opportunityId,
    },
  ]);
  expect(after.deals).toMatchObject([
    {
      _id: original.opportunityId,
      stage: "booked",
      outcome: "open",
      nextMeetingId: replacement._id,
    },
  ]);
  expect(after.objects).toMatchObject([{ meetingId: replacement._id, observed: 4, applied: 4 }]);
  expect(after.objects[0].driftReceiptId).toBeUndefined();
  expect(after.receipts[0]).toEqual(before.receipts[0]);
  expect(after.receipts[1]).toMatchObject({
    _id: baseline._id,
    state: "applied",
    revision: -1,
    reviewedBy: h.adminId,
    meetingId: replacement._id,
  });
  const paths = fetch.mock.calls.map(([input]) => new URL(input).pathname);
  expect(paths.slice(0, 2)).toEqual(["/v1/events", `/v1/bookings/${booking.id}`]);
  expect(await options(replacement._id)).toMatchObject({ booking: { canEdit: true, revision: 4 } });

  await h.process(baseline._id);
  expect(fetch).toHaveBeenCalledTimes(paths.length);
  expect(await h.state()).toEqual(after);
});

it.each(["the remote slot changes", "the deal changes"])(
  "keeps the original slot frozen when %s after the owner reviews a missing move",
  async (change) => {
    const h = await trackedBooking();
    await observeBooking(h, movedBooking);
    const held = await h.state();
    const [, baseline] = held.receipts;
    expect(baseline).toMatchObject({ state: "held", baseline: true });
    const owner = await makeOwner(h);
    await owner.mutation(api.calvana.inbox.review, { id: baseline._id, decision: "retry" });
    const before = await h.state();
    const fetch = stubCalvana(async (url) => {
      if (url.pathname === "/v1/events") {
        expect(url.searchParams.get("object_id")).toBe(booking.id);
        return page();
      }
      expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
      if (change === "the deal changes") {
        await h.t.run(({ db }) => db.patch("opportunities", held.deals[0]._id, { updatedAt: now + 1 }));
        return Response.json(movedBooking);
      }
      return Response.json({
        ...movedBooking,
        start_at: iso(now + 3 * day),
        end_at: iso(now + 3 * day + hour),
      });
    });

    await h.process(baseline._id);

    const after = await h.state();
    expect(fetch.mock.calls.map(([input]) => new URL(input).pathname)).toContain(
      `/v1/bookings/${booking.id}`,
    );
    expect(after.meetings).toEqual(before.meetings);
    expect(after.deals).toEqual(
      change === "the deal changes" ? [{ ...before.deals[0], updatedAt: now + 1 }] : before.deals,
    );
    expect(after.objects).toMatchObject([
      { meetingId: held.meetings[0]._id, driftReceiptId: baseline._id, observed: 4, applied: 4 },
    ]);
    expect(after.receipts[1]).toMatchObject({ _id: baseline._id, state: "held" });
  },
);

it("lets an owner adopt a slot when an observed event lacks the original booking", async () => {
  const h = await fixture();
  const historical = { ...movedBooking, booked_at: iso(now - 45 * day) };
  const move = {
    ...event(9, "booking.rescheduled", historical, { start_at: booking.start_at, end_at: booking.end_at }),
    timestamp: iso(now - day),
  };
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events") {
      expect(url.searchParams.get("object_id")).toBe(booking.id);
      return page([move], "tail");
    }
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json(historical);
  });
  await h.receive(move);
  const [signed] = (await h.state()).receipts;
  await h.process(signed._id);
  expect(await h.state()).toMatchObject({
    meetings: [],
    objects: [{ observed: 9, applied: -1 }],
    receipts: [{ state: "held", revision: 9 }],
  });
  fetch.mockClear();

  await observeBooking(h, historical);
  const [, baseline] = (await h.state()).receipts;
  expect(baseline).toMatchObject({ state: "held", baseline: true, revision: -1 });
  const review = { id: baseline._id, decision: "retry" as const };
  await expect(h.admin.mutation(api.calvana.inbox.review, review)).rejects.toThrow(/owner|permissions/i);
  const owner = await makeOwner(h);
  await owner.mutation(api.calvana.inbox.review, review);
  await h.process(baseline._id);

  const after = await h.state();
  expect(after.meetings).toMatchObject([
    { calvanaBookingId: booking.id, status: "scheduled", scheduledAt: Date.parse(historical.start_at) },
  ]);
  expect(after.meetings[0].rescheduledFromMeetingId).toBeUndefined();
  expect(after.objects).toMatchObject([
    { meetingId: after.meetings[0]._id, observed: 9, applied: -1, reviewedThrough: 9 },
  ]);
  expect(after.objects[0].driftReceiptId).toBeUndefined();
  expect(after.receipts[0]).toMatchObject({ _id: signed._id, state: "ignored", coveredBy: baseline._id });
  expect(after.receipts[1]).toMatchObject({ _id: baseline._id, state: "applied", revision: -1 });
  expect(fetch.mock.calls.map(([input]) => new URL(input).pathname).slice(0, 2)).toEqual([
    "/v1/events",
    `/v1/bookings/${booking.id}`,
  ]);
});

it.each(["scheduled", "cancelled"])(
  "gates a later cancellation on the current booking status %s",
  async (status) => {
    const h = await trackedBooking();
    stubCalvana((url) => (url.pathname === "/v1/events" ? page() : Response.json(movedBooking)));
    await observeBooking(h, movedBooking);
    const [, baseline] = (await h.state()).receipts;
    const owner = await makeOwner(h);
    await owner.mutation(api.calvana.inbox.review, { id: baseline._id, decision: "retry" });
    await h.process(baseline._id);
    const repaired = await h.state();
    const [, replacement] = repaired.meetings;
    expect(replacement).toMatchObject({
      status: "scheduled",
      scheduledAt: Date.parse(movedBooking.start_at),
    });

    vi.setSystemTime(now + hour);
    const canceledBooking = { ...movedBooking, status: "cancelled", updated_at: iso(Date.now()) };
    const cancel = {
      ...event(9, "booking.cancelled", canceledBooking, { status: "scheduled" }),
      timestamp: iso(Date.now()),
    };
    const fetch = stubCalvana((url) => {
      if (url.pathname === "/v1/events") {
        expect(url.searchParams.get("object_id")).toBe(booking.id);
        return page([cancel], "tail");
      }
      expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
      return Response.json(status === "cancelled" ? canceledBooking : movedBooking);
    });
    await h.receive(cancel);
    const [, , signed] = (await h.state()).receipts;
    await h.process(signed._id);

    expect(fetch.mock.calls.map(([input]) => new URL(input).pathname)).toEqual([
      "/v1/events",
      `/v1/bookings/${booking.id}`,
    ]);
    const after = await h.state();
    if (status === "scheduled") {
      expect(after.meetings).toEqual(repaired.meetings);
      expect(after.deals).toEqual(repaired.deals);
      expect(after.objects).toMatchObject([{ meetingId: replacement._id, observed: 9, applied: 4 }]);
      expect(after.receipts[2]).toMatchObject({ eventId: cancel.id, revision: 9, state: "held" });
    } else {
      expect(after.meetings).toMatchObject([
        { status: "canceled" },
        { _id: replacement._id, status: "canceled" },
      ]);
      expect(after.objects).toMatchObject([{ meetingId: replacement._id, observed: 9, applied: 9 }]);
      expect(after.receipts[2]).toMatchObject({ eventId: cancel.id, revision: 9, state: "applied" });
    }
  },
);

it("keeps a signed hold visible behind more than fifty historical snapshots", async () => {
  const h = await fixture();
  const urgent = await h.t.run(async ({ db }) => {
    const base = {
      tenantId: h.tenantId, workspaceId, state: "held" as const, receivedAt: now,
      occurredAt: now - 4 * day,
    };
    for (let i = 0; i < 60; i++) {
      await db.insert("calvanaReceipts", {
        ...base, eventId: "snapshot:" + i, subjectId: "bkg_" + i, type: "booking.snapshot",
        revision: -1, baseline: true,
        proposal: { requiresOwner: false, after: now - 3 * day, status: "scheduled" },
      });
    }
    return db.insert("calvanaReceipts", {
      ...base, eventId: "evt_urgent", subjectId: "bkg_now", type: "booking.created",
      revision: 1, receivedAt: now + 1, body: "sealed",
    });
  });
  const status = await h.admin.query(api.calvana.settings.status, {});
  expect(status.held.map((row) => row.id)).toEqual([urgent]);
  expect(status).toMatchObject({ historyCount: 50, moreHistory: true, attentionCount: 1 });
});

it("reveals scoped history evidence on demand without changing the CRM or exposing raw booking data", async () => {
  const h = await fixture();
  const remote = {
    ...booking,
    prospect: { ...booking.prospect, first_name: "Test", last_name: "Guest", phone: "+12025551000" },
    start_at: iso(now - 3 * day), end_at: iso(now - 3 * day + hour),
    attendance: "attended", url_params: { utm_source: "private-tracking" },
  };
  await observeBooking(h, remote);
  const before = await h.state();
  const id = before.receipts[0]._id;
  const read = api.calvana.appointmentReview.details;
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(remote);
  });
  await expect(h.closer.action(read, { id })).rejects.toThrow("Insufficient permissions");
  const status = await h.admin.query(api.calvana.settings.status, {});
  const history = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "history", cutoff: status.cutoff, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(history.page[0]).toMatchObject({ canDismiss: true, proposal: { attendance: "attended" } });
  expect(JSON.stringify(history)).not.toContain(booking.prospect.email);
  expect(fetch).not.toHaveBeenCalled();
  const result = await h.admin.action(read, { id });
  expect(result).toMatchObject({
    name: "Test Guest", email: booking.prospect.email, phone: remote.prospect.phone,
    attendance: "attended", program: "Sales", matches: [], stale: null,
  });
  expect(JSON.stringify(result)).not.toContain("private-tracking");
  expect(JSON.stringify(result)).not.toContain(apiKey);
  expect(await h.state()).toEqual(before);
  stubCalvana(() => Response.json({ ...remote, host: { id: "mem_other" } }));
  expect((await h.admin.action(read, { id })).stale).toContain("changed in Calvana");
  stubCalvana(() => Response.json({ ...remote, id: "bkg_another" }));
  await expect(h.admin.action(read, { id })).rejects.toThrow("review changed");
  await h.admin.mutation(api.calvana.inbox.dismissHistory, { ids: [id] });
  await observeBooking(h, remote);
  expect(await h.state()).toMatchObject({ meetings: [], deals: [], receipts: [{ state: "ignored" }] });
});

it("discards private details if the receipt changes during a Calvana read", async () => {
  const h = await fixture();
  await observeBooking(h, booking);
  const id = (await h.state()).receipts[0]._id;
  const started = deferred<void>();
  const result = deferred<Response>();
  stubCalvana(() => { started.resolve(); return result.promise; });
  const reading = h.admin.action(api.calvana.appointmentReview.details, { id });
  await started.promise;
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "dismiss" });
  result.resolve(Response.json(booking));
  await expect(reading).rejects.toThrow("review changed");
});

it("reads the signed event locally and warns of a same-time Calendly call", async () => {
  const h = await trackedBooking();
  const [meeting] = (await h.state()).meetings;
  await h.t.run(({ db }) => db.patch("meetings", meeting._id, {
    bookingProvider: "calendly", calvanaBookingId: undefined, calvanaProspectId: undefined,
  }));
  const other = { ...booking, id: "bkg_second", prospect: { ...booking.prospect, id: "pro_second" } };
  await h.receive(event(8, "booking.created", other));
  const id = (await h.state()).receipts[1]._id;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", id, { state: "held" }));
  const fetch = stubCalvana(() => { throw new Error("Unexpected network request"); });
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.matches).toMatchObject([{ calls: [{ id: meeting._id, provider: "calendly", sameTime: true, linked: false }] }]);
  expect(fetch).not.toHaveBeenCalled();
});

async function legacyFormHistoryFixture(
  difference: "prospect" | "calendar",
  variant?: "no update" | "unknown link",
) {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const conn = (await h.connection())!;
  const priorCalendar = { id: "cal_legacy_form_previous", name: "Previous routing", duration_minutes: 60 };
  const mappings = {
    ...conn.mappings!,
    calendars: [...conn.mappings!.calendars, { calendarId: priorCalendar.id, programId: h.programId }],
  };
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: {
      ...conn.catalog,
      calendars: [...conn.catalog.calendars, { ...conn.catalog.calendars[0], id: priorCalendar.id, name: priorCalendar.name }],
      forms: conn.catalog.forms.map((form) => ({ ...form, calendars: [...form.calendars, priorCalendar.id] })),
    },
  }));
  vi.setSystemTime(now - 8 * 60_000);
  await saveHistorySetup(h, mappings, 0);
  const personName = "Private Form History Person";
  const personId = await seedPerson(h, "form-history-crm@example.org", personName, handle);

  const submittedAt = now - 6 * 60_000;
  const completedAt = now - 5 * 60_000;
  const bookedAt = now - 4 * 60_000;
  const original = {
    ...linkedHistoryBooking(),
    ...(variant === "unknown link" && { links: { older_link: "https://private-legacy-form.example/old" } }),
    id: "bkg_legacy_form_history", submission_id: "sub_legacy_form_history",
    form: { ...intake.form, name: "Intake" },
    created_at: iso(bookedAt), booked_at: iso(bookedAt), updated_at: iso(bookedAt),
    prospect: { id: "pro_legacy_form_original", first_name: "Private-first", last_name: "Private-last",
      email: "legacy-form-original@example.org", phone: "+12025550121" },
    answers: intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
    url_params: {},
  };
  const earlierProspect = {
    id: "pro_legacy_form_previous", first_name: "Previous-first", last_name: "Previous-last",
    email: "legacy-form-previous@example.org", phone: "+12025550122",
  };
  const completed = {
    object: "submission", id: original.submission_id, status: "partial", booking_id: null,
    form: original.form,
    prospect: difference === "prospect" ? earlierProspect : original.prospect,
    routed_calendar: difference === "calendar" ? priorCalendar : original.calendar,
    answers: original.answers, qualified: true, score_percent: null, setter: null, channel: null,
    created_at: iso(submittedAt), completed_at: iso(completedAt), updated_at: iso(completedAt),
    page_url: "https://private-legacy-form.example/intake",
    user_agent: "private-form-history-browser", resume_url: null, url_params: { visitor_id: "private-form-history-visitor" },
  };
  const booked = {
    ...completed, status: "booked", booking_id: original.id,
    prospect: original.prospect, routed_calendar: original.calendar, updated_at: iso(bookedAt + 1_000),
  };
  const latest = {
    ...original, updated_at: iso(bookedAt + 60_000), conferencing: { provider: "zoom", status: "ready" },
    links: { join_url: "https://private-legacy-form.example/join" },
  };
  const prospect = {
    ...original.prospect, object: "prospect", spam: false, channel: null, form_progress: null,
    created_at: iso(submittedAt), updated_at: booked.updated_at,
  };
  const formFinished = { ...bookingHistoryEvent(1, "submission.completed", completed, null), id: "evt_legacy_form_finished" };
  const callCreated = { ...bookingHistoryEvent(1, "booking.created", original, null), id: "evt_legacy_call_created",
    timestamp: iso(bookedAt + 1_000) };
  const formBooked = { ...bookingHistoryEvent(2, "submission.booked", booked, { status: "partial" }),
    id: "evt_legacy_form_booked" };
  const videoReady = { ...bookingHistoryEvent(2, "booking.updated", latest,
    { conferencing: original.conferencing }, "conferencing"), id: "evt_legacy_call_video" };
  const receive = async (delivery: HistoryDelivery, receivedAt: number, process = true) => {
    vi.setSystemTime(receivedAt);
    await h.receive(delivery);
    const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
    if (process) await h.process(receipt._id);
    return (await h.state()).receipts.find(({ _id }) => _id === receipt._id)!;
  };

  const unexpectedFetch = stubCalvana(() => { throw new Error("Unexpected Calvana read during fixture setup"); });
  const finished = await receive(formFinished, completedAt + 1_000);
  expect(finished).toMatchObject({ type: "submission.completed", state: "applied", fromLog: false });
  expect(finished.body).toBeUndefined();
  const held = await receive(callCreated, bookedAt + 2_000);
  expect(held).toMatchObject({
    type: "booking.created", state: "held", fromLog: false, body: expect.any(String),
    occurredAt: bookedAt, receivedAt: bookedAt + 2_000,
    reason: difference === "prospect" ? "The form and call identify different Calvana prospects."
      : "Check the form, calendar and booking references.",
  });
  expect(held.proposal).toBeUndefined();
  expect(held.baseline).toBeUndefined();
  expect(held.meetingId).toBeUndefined();
  await h.t.run(({ db }) => db.patch("calvanaReceipts", held._id, { reason: "Submission and call do not match." }));
  const corrected = await receive(formBooked, bookedAt + 10_000);
  expect(corrected).toMatchObject({ type: "submission.booked", state: "applied", fromLog: false });
  expect(corrected.body).toBeUndefined();
  const follower = variant === "no update" ? undefined : await receive(videoReady, bookedAt + 61_000, false);
  if (follower) expect(follower).toMatchObject({ type: "booking.updated", state: "pending", fromLog: false, body: expect.any(String) });
  vi.setSystemTime(now);
  expect(unexpectedFetch).not.toHaveBeenCalled();

  const before = await recoveryState(h);
  expect(before.meetings).toEqual([]);
  expect(before.deals).toEqual([]);
  expect(before.objects).toEqual(expect.arrayContaining([
    expect.objectContaining({ subjectId: original.id, observed: follower ? 2 : 1, applied: -1 }),
    expect.objectContaining({ subjectId: booked.id, observed: 2, applied: 2, bookingId: original.id,
      prospectId: original.prospect.id, routedCalendarId: original.calendar.id, formId: original.form.id }),
  ]));

  const histories = {
    booking: { subject: original.id, events: [callCreated, videoReady], cursor: "booking-tail" },
    submission: { subject: booked.id, events: [formFinished, formBooked], cursor: "submission-tail" },
  };
  const paths = {
    booking: "/v1/bookings/" + original.id,
    submission: "/v1/submissions/" + booked.id,
    prospect: "/v1/prospects/" + prospect.id,
  };
  const respond = (url: URL, submissionTail: HistoryDelivery[] = []) => {
    if (url.pathname === paths.booking) return Response.json(latest);
    if (url.pathname === paths.submission) return Response.json(booked);
    if (url.pathname === paths.prospect) return Response.json(prospect);
    expect(url.pathname).toBe("/v1/events");
    const history = Object.values(histories).find(({ subject }) => subject === url.searchParams.get("object_id"));
    expect(history).toBeDefined();
    const cursor = url.searchParams.get("cursor");
    if (!cursor) return page(history!.events, history!.cursor);
    expect(cursor).toBe(history!.cursor);
    return page(history === histories.submission ? submissionTail : [], history!.cursor + "-end");
  };

  const privateValues = [
    held._id, ...(follower ? [follower._id] : []), h.tenantId, personId, personName, "form-history-crm@example.org",
    workspaceId, apiKey, original.id, booked.id, original.form.id, original.host.id, original.calendar.id,
    earlierProspect.id, priorCalendar.id, prospect.id, original.answers[0].question_id, original.answers[0].value,
    handle, prospect.first_name, prospect.last_name, prospect.email, prospect.phone, earlierProspect.first_name,
    earlierProspect.last_name, earlierProspect.email, earlierProspect.phone, completed.page_url, completed.user_agent,
    completed.url_params.visitor_id, latest.links.join_url, ...before.receipts.map(({ eventId }) => eventId),
  ];
  const check = () => h.admin.action(api.calvana.formHistory.check, { id: held._id });
  return { h, held, follower, before, paths, histories, respond, privateValues, check };
}

function expectFormHistoryRedacted(
  result: { summary: string; checks: { label: string; value: string }[] },
  privateValues: string[],
) {
  expect(result).toEqual({
    summary: expect.any(String),
    checks: result.checks.map(() => ({ label: expect.any(String), value: expect.any(String) })),
  });
  const output = JSON.stringify(result).toLowerCase();
  for (const value of privateValues) expect(output).not.toContain(value.toLowerCase());
}

it.each(["prospect", "calendar"] as const)(
  "checks whether a later form correction explains the legacy hold (%s)",
  async (difference) => {
    const f = await legacyFormHistoryFixture(difference);
    const { h, held } = f;
    const fetch = stubCalvana((url) => f.respond(url));
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id: held._id });
    expect(details).toMatchObject({
      canCheckFormHistory: true, instagram: handle, matches: [{ name: "Private Form History Person", calls: [] }],
    });
    const { page: rows } = await h.admin.query(api.calvana.inboxQueue.list, {
      group: "events", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(rows).toContainEqual(expect.objectContaining({
      id: held._id, contactReview: "conflict", mayReview: false, canDismiss: false,
    }));
    await expect(h.t.action(api.calvana.formHistory.check, { id: held._id })).rejects.toThrow("Not authenticated");
    await expect(h.closer.action(api.calvana.formHistory.check, { id: held._id })).rejects.toThrow("Insufficient permissions");
    expect(fetch).not.toHaveBeenCalled();

    const result = await f.check();
    expectFormHistoryRedacted(result, f.privateValues);
    const value = (label: RegExp) => result.checks.find((check) => label.test(check.label))?.value;
    const agrees = /\b(?:agree|agrees|agreement|match|matches|same|consistent|unchanged)\b/i;
    const differs = /\b(?:change|changed|different|differed|differs|disagreed)\b/i;
    expect(value(/current form/i)).toMatch(agrees);
    expect(value(/earlier prospect/i)).toMatch(difference === "prospect" ? differs : agrees);
    expect(value(/earlier calendar|earlier rout/i)).toMatch(difference === "calendar" ? differs : agrees);
    expect(value(/pending update/i)).toMatch(/conferencing|video/i);
    if (difference === "prospect") expect(result.summary).toMatch(/unresolved|couldn.t|cannot|can.t|uncertain/i);
    else expect(result.summary).toMatch(/could explain.*unresolved/);

    const requests = fetch.mock.calls.map(([input]) => new URL(input));
    for (const { subject, cursor } of Object.values(f.histories)) {
      const reads = requests.filter((url) => url.pathname === "/v1/events" && url.searchParams.get("object_id") === subject);
      expect(reads.map((url) => url.searchParams.get("cursor"))).toEqual([null, cursor]);
    }
    for (const path of Object.values(f.paths)) expect(requests.filter((url) => url.pathname === path)).toHaveLength(2);
    expect(await recoveryState(h)).toEqual(f.before);
  },
);

it("keeps the cause unresolved when the Calvana form history changes during the check", async () => {
  const f = await legacyFormHistoryFixture("calendar");
  const removed = {
    object: "submission", id: f.histories.submission.subject, deleted: true, updated_at: iso(now - 1_000),
  };
  const deletion = {
    ...bookingHistoryEvent(3, "submission.deleted", removed, null),
    id: "evt_legacy_form_deleted_during_check",
  };
  Object.assign(deletion.actor, { type: "member", member_id: booking.host.id });
  const fetch = stubCalvana((url) => f.respond(url, [deletion]));
  const result = await f.check();
  expectFormHistoryRedacted(result, [...f.privateValues, deletion.id]);
  expect(fetch.mock.calls.map(([input]) => new URL(input).searchParams.get("cursor"))).toContain(f.histories.submission.cursor);
  expect(result.summary).toMatch(/unresolved|couldn.t|cannot|can.t|uncertain|changed/i);
  expect(JSON.stringify(result.checks)).toMatch(/changed|moving|newer/i);
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["returns data", "rejects the read"] as const)(
  "rechecks the administrator role when Calvana %s after the check began",
  async (provider) => {
    const f = await legacyFormHistoryFixture("prospect");
    const { h } = f;
    let changed = false;
    const fetch = stubCalvana(async (url) => {
      if (!changed) {
        changed = true;
        await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
      }
      if (provider === "rejects the read") {
        return Response.json({ code: "insufficient_scope", message: "private provider error" }, { status: 403 });
      }
      return f.respond(url);
    });
    await expect(f.check()).rejects.toThrow(/insufficient permissions/i);
    expect(fetch).toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(f.before);
  },
);

it.each(["unrelated hold", "old clock", "baseline", "wrong tenant", "no body"] as const)(
  "refuses to read Calvana for an ineligible legacy form hold (%s)",
  async (scenario) => {
    const f = await legacyFormHistoryFixture("calendar");
    const { h, held } = f;
    const fetch = stubCalvana(f.respond);
    await h.t.run(async ({ db }) => {
      const change = scenario === "unrelated hold" ? { reason: "identity_conflict" } :
        scenario === "old clock" ? { occurredAt: held.occurredAt + 1 } :
        scenario === "baseline" ? { baseline: true } :
        scenario === "wrong tenant" ? { tenantId: await db.insert("tenants", {
          companyName: "Other workspace", contactEmail: "other@example.com", workosOrgId: "org_other",
          status: "active", inviteExpiresAt: 0, createdBy: "test",
        }) } : { body: undefined };
      await db.patch("calvanaReceipts", held._id, change);
    });
    await expect(f.check()).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["deleted", "too many receipts"] as const)(
  "marks the held form history unavailable before provider reads (%s)",
  async (scenario) => {
    const f = await legacyFormHistoryFixture("calendar");
    const { h } = f;
    const fetch = stubCalvana(f.respond);
    const sub = f.before.objects.find(row => row.subjectId === f.histories.submission.subject)!;
    await h.t.run(async ({ db }) => {
      if (scenario === "deleted") await db.patch("calvanaObjects", sub._id, { deleted: true });
      else for (let revision = 3; revision <= 33; revision++) {
        await db.insert("calvanaReceipts", {
          tenantId: h.tenantId, workspaceId, subjectId: sub.subjectId, eventId: "evt_extra_" + revision,
          type: "submission.completed", revision, occurredAt: now, receivedAt: now, fromLog: true, state: "ignored",
        });
      }
    });
    const before = await recoveryState(h);
    const result = await f.check();
    expect(result.checks).toContainEqual(expect.objectContaining({
      value: expect.stringMatching(scenario === "deleted" ? /delet/ : /too many/i),
    }));
    expectFormHistoryRedacted(result, f.privateValues);
    expect(await recoveryState(h)).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(["missing event", "changed content", "other workspace", "spam changed", "busy"] as const)(
  "keeps the held form history unresolved with inconsistent evidence (%s)",
  async (scenario) => {
    const f = await legacyFormHistoryFixture("calendar");
    let contacts = 0;
    stubCalvana(async (url) => {
      if (scenario === "busy") return Response.json({ code: "rate_limited", message: "private response" }, { status: 429 });
      if (url.pathname === f.paths.prospect && scenario === "spam changed" && ++contacts === 2)
        return Response.json({ ...await f.respond(url).json(), spam: true });
      const history = f.histories.booking;
      if (!url.searchParams.has("cursor") && url.searchParams.get("object_id") === history.subject) {
        const [first, last] = history.events;
        if (scenario === "missing event") return page([first], history.cursor);
        if (scenario === "changed content") return page([first, { ...last, actor: first.actor }], history.cursor);
        if (scenario === "other workspace") return page([{ ...first, workspace_id: "ws_other" }, last], history.cursor);
      }
      return f.respond(url);
    });
    const result = await f.check();
    expectFormHistoryRedacted(result, [...f.privateValues, "private response"]);
    expect(result.summary).toMatch(/unresolved/);
    expect(result.checks).toContainEqual(expect.objectContaining({
      label: "History", value: expect.stringMatching(scenario === "spam changed" ? /changed/ :
        scenario === "busy" ? /busy/ : /does not match|could not/),
    }));
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it.each(["ignored receipt", "changed calendar", "changed mapping", "new prospect"] as const)(
  "keeps the held form history distinct from present-day changes (%s)",
  async (condition) => {
    const f = await legacyFormHistoryFixture("calendar");
    const { h } = f;
    if (condition === "ignored receipt") {
      const prior = f.before.receipts.find(row => row.type === "submission.completed")!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", prior._id, { state: "ignored" }));
    } else if (condition === "changed mapping") {
      const mappings = (await h.connection())!.mappings!;
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
        mappings: { ...mappings, forms: [{ ...mappings.forms[0], handleQuestion: "qst_other" }] },
      }));
    }
    const before = await recoveryState(h);
    stubCalvana(async (url) => {
      const response = f.respond(url);
      if (condition === "changed calendar" && url.pathname === f.paths.submission)
        return Response.json({ ...await response.json(), routed_calendar: { id: "cal_other" } });
      if (condition === "new prospect" && url.pathname === f.paths.booking)
        return Response.json({ ...await response.json(), prospect: { id: "pro_other" } });
      return response;
    });
    const result = await f.check();
    expectFormHistoryRedacted(result, [...f.privateValues, "qst_other", "cal_other", "pro_other"]);
    expect(result.summary).toMatch(/unresolved/);
    expect(result.summary).not.toMatch(/could explain/);
    const expected = condition === "ignored receipt" ? { label: "Earlier calendar", value: "No earlier value" }
      : condition === "changed mapping" ? { label: "Instagram answer", value: "Unverified" }
      : { label: "Current form", value: expect.stringMatching(/do not both match/) };
    expect(result.checks).toContainEqual(expected);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["before opening", "during the check"] as const)(
  "excludes a matching staff create from the held form history %s",
  async (when) => {
    const { h, held, histories, respond, check } = await legacyFormHistoryFixture("calendar");
    const created = histories.booking.events[0];
    const keyId = "key_staff_create";
    const apiEvent = { ...created, actor: { ...created.actor, type: "api_key", api_key_id: keyId } };
    const body = await seal((await h.connection())!, "event:" + held.eventId, JSON.stringify(apiEvent));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", held._id, { body }));
    const command = () => h.t.run(({ db }) => db.insert("bookingCommands", {
      tenantId: h.tenantId, userId: h.adminId, provider: "calvana", operation: "create", state: "sent",
      requestId: "request", key: "key", keyId, fingerprint: "test", generation: 1,
      version: 1, providerBookingId: held.subjectId, createdAt: now, updatedAt: now,
    }));
    const fetch = stubCalvana(async url => {
      if (url.searchParams.get("object_id") === held.subjectId && !url.searchParams.has("cursor")) {
        await command();
        return page([apiEvent, histories.booking.events[1]], histories.booking.cursor);
      }
      return respond(url);
    });
    if (when === "before opening") {
      await command();
      const details = await h.admin.action(api.calvana.appointmentReview.details, { id: held._id });
      expect(details.canCheckFormHistory).toBe(false);
    }
    await expect(check()).rejects.toThrow(/changed/i);
    if (when === "before opening") expect(fetch).not.toHaveBeenCalled();
    else expect(fetch).toHaveBeenCalled();
    expect((await h.state()).receipts.find(r => r._id === held._id)).toMatchObject({ state: "held", body });
  },
);

it.each(["same prospect", "other prospect", "other prospect snapshot"] as const)(
  "checks for competing receipts even when no meeting survives in the held form history (%s)", async scenario => {
    const f = await legacyFormHistoryFixture("calendar");
    const { h } = f;
    const original = f.before.objects.find(row => row.subjectId === f.histories.submission.subject)!;
    await h.t.run(async ({ db }) => {
      const scope = { tenantId: h.tenantId, workspaceId, subjectId: "bkg_other_invitation" };
      await db.insert("calvanaObjects", {
        ...scope, prospectId: scenario === "same prospect" ? original.prospectId : "pro_unrelated",
        formId: original.formId, observed: 1, applied: 1,
      });
      await db.insert("calvanaReceipts", {
        ...scope, eventId: "evt_other_create", revision: 1, state: "applied",
        type: scenario === "other prospect snapshot" ? "booking.snapshot" : "booking.created",
        baseline: scenario === "other prospect snapshot" ? true : undefined,
        fromLog: false, occurredAt: f.held.occurredAt - 1000, receivedAt: f.held.receivedAt - 1000,
      });
    });
    const before = await recoveryState(h);
    stubCalvana(f.respond);
    const result = await f.check();
    expect(result.checks).toContainEqual({ label: "Other calls", value: expect.stringMatching(/may have changed/) });
    expect(result.summary).not.toMatch(/could explain/);
    expectFormHistoryRedacted(result, [...f.privateValues, "bkg_other_invitation", "evt_other_create", "pro_unrelated"]);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each([1, 33])("bounds competing calls in the held form history (%i unrelated receipts)", async count => {
  const f = await legacyFormHistoryFixture("calendar");
  const { h } = f;
  const { tenantId } = h;
  await h.t.run(async ({ db }) => {
    const leadId = await db.insert("leads", {
      tenantId, status: "active", firstSeenAt: now, updatedAt: now, ...qualifiedLifecycle(now),
    });
    const opportunityId = await db.insert("opportunities", {
      tenantId, leadId, source: "calvana", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
    });
    for (let i = 0; i < count; i++) {
      const subjectId = "bkg_other_" + i;
      const meetingId = await db.insert("meetings", {
        tenantId, opportunityId, assignedCloserId: h.closerId, status: "scheduled", bookingProvider: "calvana",
        calvanaBookingId: subjectId, calvanaSubmissionId: "sub_other_" + i,
        scheduledAt: now + hour, durationMinutes: 60, createdAt: now,
      });
      await db.insert("calvanaReceipts", {
        tenantId, workspaceId, subjectId, meetingId, state: "applied", revision: 1, eventId: "evt_other_" + i,
        type: i === 0 ? "booking.snapshot" : "booking.created", occurredAt: now, receivedAt: now,
      });
    }
  });
  const before = await recoveryState(h);
  stubCalvana(f.respond);
  const result = await f.check();
  if (count === 1) expect(result.summary).toMatch(/could explain.*unresolved/);
  else {
    expect(result.summary).not.toMatch(/could explain/);
    expect(result.checks).toContainEqual({ label: "Other calls", value: expect.stringMatching(/Too many records/) });
  }
  expectFormHistoryRedacted(result, [...f.privateValues, "bkg_other_", "sub_other_", "evt_other_"]);
  expect(await recoveryState(h)).toEqual(before);
});

it("does not request held form history when no update ever followed the creation", async () => {
  const f = await legacyFormHistoryFixture("calendar", "no update");
  expect(f.follower).toBeUndefined();
  const fetch = stubCalvana(f.respond);
  const result = await f.check();
  expect(result.checks).toContainEqual({ label: "History", value: expect.stringMatching(/missing or unreadable/) });
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["six updates", "missing follower", "corrupted follower", "absent follower", "absent form update"] as const)(
  "does not start provider reads for unusable local evidence in the held form history (%s)",
  async (scenario) => {
    const f = await legacyFormHistoryFixture("calendar");
    const { h, follower } = f;
    if (!follower) throw new Error("Expected a pending update");
    const fetch = stubCalvana(f.respond);
    await h.t.run(async ({ db }) => {
      if (scenario === "six updates") {
        const { _id, _creationTime, ...saved } = follower;
        for (let revision = 3; revision <= 6; revision++) {
          await db.insert("calvanaReceipts", { ...saved, revision, eventId: "evt_additional_" + revision });
        }
      } else if (scenario === "absent follower") {
        await db.delete("calvanaReceipts", follower._id);
      } else if (scenario === "absent form update") {
        const booked = f.before.receipts.find(row => row.type === "submission.booked")!;
        await db.delete("calvanaReceipts", booked._id);
      } else {
        await db.patch("calvanaReceipts", follower._id, {
          body: scenario === "missing follower" ? undefined : f.held.body,
        });
      }
    });
    const before = await recoveryState(h);
    const result = await f.check();
    expect(result.checks).toContainEqual(expect.objectContaining({
      value: expect.stringMatching(scenario === "six updates" ? /too many/i : /missing or unreadable/),
    }));
    expect(fetch).not.toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["booking", "contact", "unknown link", "retained link", "returned link"] as const)(
  "retains a current disagreement when Calvana omits an earlier event from the held form history (%s)", async field => {
    const f = await legacyFormHistoryFixture("calendar",
      field === "unknown link" || field === "retained link" ? "unknown link" : undefined);
    stubCalvana(async (url) => {
      const booking = f.histories.booking;
      if (url.searchParams.get("object_id") === booking.subject && !url.searchParams.has("cursor")) {
        if (field === "unknown link") return page([], "omitted");
        if (field === "retained link" || field === "returned link") {
          const [first, last] = booking.events;
          const links = field === "retained link" ? null : { other_url: "https://private-legacy-form.example/new" };
          return page([{ ...first, data: { ...first.data, object: { ...first.data.object, links } } }, last], booking.cursor);
        }
      }
      if (url.searchParams.get("object_id") === f.histories.submission.subject && !url.searchParams.has("cursor"))
        return page([f.histories.submission.events[1]], "omitted");
      const response = f.respond(url);
      if (field !== "booking" && url.pathname === f.paths.prospect)
        return Response.json({ ...await response.json(), email: "changed@example.org" });
      return field !== "contact" && url.pathname === f.paths.submission
        ? Response.json({ ...await response.json(), booking_id: "bkg_unexpected" })
        : response;
    });
    const result = await f.check();
    expect(result.summary).toMatch(/unresolved/);
    expect(result.checks).toContainEqual({ label: "History", value: expect.stringMatching(/does not match/) });
    expect(result.checks).toContainEqual(field === "booking"
      ? { label: "Current form", value: expect.stringMatching(/do not both match/) }
      : { label: "Original contact", value: expect.stringMatching(/contact fields differ/) });
    if (field.endsWith("link"))
      expect(result.checks).toContainEqual({ label: "Current form", value: expect.stringMatching(/do not both match/) });
    expectFormHistoryRedacted(result, [...f.privateValues, "bkg_unexpected", "changed@example.org",
      "https://private-legacy-form.example/old", "https://private-legacy-form.example/new"]);
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it("discards the held form history if the local submission changes during the provider check", async () => {
  const f = await legacyFormHistoryFixture("calendar");
  const sub = f.before.objects.find(row => row.subjectId === f.histories.submission.subject)!;
  stubCalvana(async (url) => {
    if (url.searchParams.get("cursor") === f.histories.submission.cursor)
      await f.h.t.run(({ db }) => db.patch("calvanaObjects", sub._id, { observed: sub.observed + 1 }));
    return f.respond(url);
  });
  await expect(f.check()).rejects.toThrow(/changed/i);
});

it("describes a later call with the same Calvana prospect without implying it came first", async () => {
  const h = await trackedBooking();
  const [later] = (await h.state()).meetings;
  const other = { ...booking, id: "bkg_earlier", booked_at: iso(later.createdAt - 1000),
    prospect: { ...booking.prospect, email: "other@example.org" } };
  await h.receive(event(5, "booking.created", other));
  const id = (await h.state()).receipts[1]._id;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", id, { state: "held", reason: "phone_match_new_email" }));
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details.matches).toMatchObject([{ via: ["Same Calvana prospect"], calls: [{ id: later._id }] }]);
});

it.each([
  { scenario: "Instagram and email match different people", reason: "The submitted identifiers match different people.", damage: "",
    submittedEmail: true, linkedActivity: false,
    matches: [{ name: "Email owner", via: ["Email"] }, { name: "Instagram owner", via: ["Instagram"] }] },
  { scenario: "an earlier form touch belongs to the email owner", reason: "The submitted identifiers match different people.",
    damage: "", submittedEmail: true, linkedActivity: true,
    matches: [
      { name: "Email owner", via: ["Email", "Submission link", "Prospect link"] },
      { name: "Instagram owner", via: ["Instagram"] },
    ],
  },
  ...["", "disagreeing Instagram text", "duplicate Instagram", "pending submission", "deleted submission", "pending prospect",
    "contact spam", "different form", "skipped update",
    "remapped handle", "remapped to phone owner", "same handle reapproved", "changed live answer"].map(damage => ({
    scenario: "the phone matches a person with a different email", reason: "phone_match_new_email", damage,
    submittedEmail: false, linkedActivity: false, matches: [{ name: "Phone owner", via: ["Phone"] }],
  })),
])("shows held contact evidence when $scenario ($damage)", async ({ reason, submittedEmail, linkedActivity, matches, damage }) => {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const conn = (await h.connection())!;
  const [form] = conn.catalog.forms;
  const phone = "+12025551000";
  const contactAnswers = [
    {
      question: { id: "qst_email", text: "Email", type: "email", contact: "email", required: true, options: [] },
      value: submittedEmail ? booking.prospect.email : undefined,
    },
    {
      question: { id: "qst_phone", text: "Phone", type: "phone", contact: "none", required: true, options: [] },
      value: phone,
    },
    { question: { ...form.questions[0], contact: "none" }, value: intake.answers[0].value },
  ];
  const remap = damage.startsWith("remapped") || damage === "same handle reapproved";
  if (remap) contactAnswers.push({
    question: { ...form.questions[0], id: "qst_other", text: "Other profile", contact: "none" }, value: "@unrelated",
  });
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, forms: [{ ...form, questions: contactAnswers.map(({ question }) => question) }] },
  }));
  if (remap) {
    vi.setSystemTime(now - 1000);
    await saveHistorySetup(h, conn.mappings!, 0);
    vi.setSystemTime(now);
  }
  const emailOwnerId = submittedEmail ? await seedPerson(h, booking.prospect.email, "Email owner") : undefined;
  if (submittedEmail) {
    await seedPerson(h, "instagram-owner@example.org", "Instagram owner", handle);
  } else {
    await h.t.run((ctx) => resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: "phone-owner@example.org", phone, fullName: "Phone owner",
      socialHandle: damage === "remapped to phone owner" || damage === "changed live answer" ?
        { platform: "instagram", handle: "unrelated" } : undefined,
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now,
      initialLifecycle: { stage: "qualified", at: now },
    }));
  }
  const submittedAt = now + 1_000;
  const bookedAt = linkedActivity ? now + 4_000 : now;
  const remote = {
    ...linkedHistoryBooking(),
    created_at: iso(bookedAt), booked_at: iso(bookedAt), updated_at: iso(bookedAt),
    prospect: { ...booking.prospect, phone },
    form: intake.form, submission_id: "sub_held_contacts",
    answers: contactAnswers.flatMap(({ question: { id, text, type }, value }) =>
      value ? [{ question_id: id, question_text: text, type, value, text: value, truncated: false }] : []),
  };
  const instagram = remote.answers.find(a => a.question_id === "qst_handle")!;
  if (damage === "disagreeing Instagram text") instagram.value = "@another_person";
  if (damage === "duplicate Instagram") remote.answers.push({ ...instagram });
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe("/v1/bookings/" + remote.id);
    return Response.json(remote);
  });
  const receive = async (delivery: ReturnType<typeof event>) => {
    await h.receive(delivery);
    const receipt = (await h.state()).receipts.find(row => row.eventId === delivery.id)!;
    await h.process(receipt._id);
    return receipt._id;
  };
  const privateTracking = "private-earlier-form-tracking";
  if (linkedActivity) {
    const completedAt = submittedAt + 1_000;
    vi.setSystemTime(completedAt);
    const completed = {
      object: "submission", id: remote.submission_id, status: "partial", booking_id: null,
      prospect: booking.prospect, form: remote.form, routed_calendar: remote.calendar, qualified: true,
      answers: remote.answers.filter(answer => answer.question_id === "qst_email"),
      created_at: iso(submittedAt), completed_at: iso(completedAt), updated_at: iso(completedAt),
      url_params: { utm_source: privateTracking },
    };
    await receive(bookingHistoryEvent(1, "submission.completed", completed, null));
    const prospectUpdatedAt = completedAt + 1_000;
    vi.setSystemTime(prospectUpdatedAt);
    const prospect = { ...booking.prospect, object: "prospect", updated_at: iso(prospectUpdatedAt), spam: false };
    await receive(bookingHistoryEvent(2, "prospect.updated", prospect, null));
    vi.setSystemTime(bookedAt);
  }
  const id = await receive(bookingHistoryEvent(4, "booking.created", remote, null));
  if (remap) {
    vi.setSystemTime(now + 1000);
    const mappings = conn.mappings!;
    await saveHistorySetup(h, damage.startsWith("remapped") ? {
      ...mappings, forms: [{ ...mappings.forms[0], handleQuestion: "qst_other" }],
    } : mappings, 1);
  }
  const hidden = !!damage && damage !== "same handle reapproved" && damage !== "changed live answer";
  const unavailable = new Map([
    ["pending submission", /latest form update/i],
    ["pending prospect", /latest Calvana contact update/i],
    ["deleted submission", /submission was deleted/i],
    ["contact spam", /contact is marked as spam/i],
    ["different form", /different records/i],
    ["skipped update", /form update was skipped/i],
  ]).get(damage);
  if (unavailable) await h.t.run(async ({ db }) => {
    const subjectId = damage === "pending prospect" || damage === "contact spam" ? remote.prospect.id : remote.submission_id;
    await db.insert("calvanaObjects", {
      tenantId: h.tenantId, workspaceId, subjectId, bookingId: remote.id, observed: 2,
      applied: damage.startsWith("pending") || damage === "skipped update" ? 1 : 2,
      deleted: damage === "deleted submission", spam: damage === "contact spam",
      formId: damage === "different form" ? "frm_different" : undefined,
    });
    if (damage === "skipped update") await db.insert("calvanaReceipts", {
      tenantId: h.tenantId, workspaceId, subjectId, type: "submission.completed", revision: 2,
      eventId: "evt_skipped", state: "ignored", reviewedAt: now, receivedAt: now, occurredAt: now,
    });
  });
  const before = await recoveryState(h);
  const held = before.receipts.find(row => row._id === id)!;
  if (linkedActivity) {
    expect(before.receipts.slice(0, 2)).toMatchObject([
      { type: "submission.completed", state: "applied" },
      { type: "prospect.updated", state: "applied" },
    ]);
    expect(before.objects.find(row => row.subjectId === remote.submission_id)).toMatchObject({
      leadId: emailOwnerId, submittedAt,
    });
    expect(before.objects.find(row => row.subjectId === remote.prospect.id)).toMatchObject({ leadId: emailOwnerId });
    expect(before.events.filter(row => row.eventType === "lead.calvana_form")).toMatchObject([
      { entityType: "lead", entityId: emailOwnerId, leadId: emailOwnerId, occurredAt: submittedAt },
    ]);
  }
  expect(held).toMatchObject({ state: "held", type: "booking.created", reason, body: expect.any(String) });
  expect(held.proposal).toBeUndefined();
  expect(held.baseline).toBeUndefined();
  expect(before.meetings).toEqual([]);
  expect(before.deals).toEqual([]);

  if (submittedEmail) {
    const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
      group: "events", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page).toMatchObject([{
      id, contactReview: "conflict", checkOnly: false, mayReview: false, canSkipRoster: false, canDismiss: false,
    }]);
    for (const decision of ["retry", "dismiss"] as const) {
      await expect(h.admin.mutation(api.calvana.inbox.review, { id, decision, rosterAt: conn.rosterAt }))
        .rejects.toThrow(/contact/i);
    }
    expect(await recoveryState(h)).toEqual(before);
  }

  const details = api.calvana.appointmentReview.details;
  await expect(h.t.action(details, { id })).rejects.toThrow("Not authenticated");
  await expect(h.closer.action(details, { id })).rejects.toThrow("Insufficient permissions");
  const info = await h.admin.action(details, { id });
  expect.soft(info).toMatchObject({
    email: remote.prospect.email,
    phone,
    contactEvidence: {
      email: submittedEmail, phone: !unavailable, instagram: !hidden,
      issues: linkedActivity ? expect.arrayContaining([expect.stringMatching(/form activity.*submission time/i)])
        : submittedEmail ? [] : expect.arrayContaining([expect.any(String)]),
    },
    matches: expect.arrayContaining(matches.map((match) => ({ ...match, calls: [] }))),
  });
  if (unavailable) expect(info.contactEvidence?.issues).toEqual([
    expect.stringMatching(unavailable), expect.stringMatching(/couldn.t verify.*earlier.*booking/i),
  ]);
  expect(info.matches).toHaveLength(matches.length);
  expect.soft(info.instagram).toBe(hidden ? undefined : handle);
  expect(JSON.stringify(info)).not.toContain("@another_person");
  if (linkedActivity) {
    expect(JSON.stringify(info)).not.toContain(privateTracking);
    const issues = info.contactEvidence?.issues.join(" ");
    for (const value of [remote.prospect.email, phone, handle]) expect(issues).not.toContain(value);
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(before);

  if (linkedActivity && emailOwnerId) {
    const survivor = await seedPerson(h, "survivor@example.org", "Surviving person");
    await h.admin.mutation(api.leads.merge.mergeLead, { sourceLeadId: emailOwnerId, targetLeadId: survivor });
    const merged = await recoveryState(h);
    expect(merged.objects.find(row => row.subjectId === remote.submission_id)?.leadId).toBe(survivor);
    expect(merged.objects.find(row => row.subjectId === remote.prospect.id)?.leadId).toBe(survivor);
    expect(merged.events.find(row => row.eventType === "lead.calvana_form")?.entityId).toBe(emailOwnerId);
    const checked = await h.admin.action(details, { id });
    expect(checked.matches).toContainEqual({
      name: "Surviving person", via: ["Email", "Submission link", "Prospect link"], calls: [],
    });
    expect(checked.contactEvidence).toEqual(info.contactEvidence);
    expect(await recoveryState(h)).toEqual(merged);
    expect(fetch).not.toHaveBeenCalled();
  }

  if (!submittedEmail && damage !== "different form") {
    if (damage === "changed live answer") instagram.value = instagram.text = "@unrelated";
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect.soft(checked.current.instagram).toBe(hidden || damage === "changed live answer" ? undefined : handle);
    expect(checked.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/phone.*different email/i)]));
    expect(checked.recovery).toBeUndefined();
    expect(checked.person).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await recoveryState(h)).toEqual(before);
  }
});

it.each([
  { booking: "an earlier Calvana invitation with the same Instagram", provider: "calvana", match: "handle",
    issue: /earlier Calvana booking/i },
  { booking: "an earlier Calvana invitation with the Instagram owner's email", provider: "calvana", match: "owner",
    issue: /earlier Calvana booking/i },
  { booking: "an earlier Calvana invitation without an optional handle", provider: "calvana", match: "blank" },
  { booking: "an earlier Calvana invitation after clearing the mapped question", provider: "calvana", match: "cleared",
    issue: /couldn.t verify.*earlier.*booking/i },
  { booking: "an earlier Calvana invitation without its original answers", provider: "calvana", match: "handle",
    missingBody: true, issue: /couldn.t verify.*earlier.*booking/i },
  { booking: "a later Calvana invitation with the same Instagram", provider: "calvana", match: "handle", later: true },
  { booking: "an unrelated earlier Calvana invitation", provider: "calvana", match: "neither" },
  { booking: "an earlier blocked Calendly invitation with the Instagram owner's email", provider: "calendly",
    status: "blocked", issue: /earlier Calendly booking/i },
  { booking: "an earlier Calendly invitation linked only by an inferred handle", provider: "calendly",
    status: "blocked", weak: "inferred", issue: /couldn.t verify.*earlier.*booking/i },
  { booking: "an earlier Calendly invitation pointing at a polluted profile", provider: "calendly",
    status: "blocked", weak: "polluted", issue: /couldn.t verify.*earlier.*booking/i },
  { booking: "an earlier failed Calendly invitation with the same phone", provider: "calendly",
    status: "failed", issue: /earlier Calendly booking/i },
  { booking: "an earlier unprocessed Calendly invitation without a receipt", provider: "calendly",
    status: "orphan", issue: /couldn.t verify.*earlier.*booking/i },
] as const)("explains booking order during contact review for $booking", async (scenario) => {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const conn = (await h.connection())!;
  const [form] = conn.catalog.forms;
  const questions = [
    ...form.questions,
    { id: "qst_email", text: "Email", type: "email", contact: "email", required: true, options: [] },
    { id: "qst_phone", text: "Phone", type: "phone", contact: "none", required: true, options: [] },
  ];
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, forms: [{ ...form, questions }] },
  }));
  const ownerEmail = "instagram-owner@example.org";
  const phone = "+12025551000";
  const otherEmail = "earlier@example.org";
  const otherPhone = "+12025552000";
  const otherHandle = "earlier_private_profile";
  await seedPerson(h, booking.prospect.email, "Submitted email owner");
  const owner = await seedPerson(h, ownerEmail, "Instagram owner", handle);
  const fetch = stubCalvana(() => { throw new Error("Unexpected network request"); });

  function submission(key: string, at: number, email: string, phone: string, instagram: string) {
    return {
      ...linkedHistoryBooking(),
      id: "bkg_" + key,
      created_at: iso(at), booked_at: iso(at), updated_at: iso(at),
      prospect: { id: "pro_" + key, email, phone },
      form: intake.form, submission_id: "sub_" + key,
      answers: questions.map(({ id, text, type }) => {
        const value = type === "email" ? email : type === "phone" ? phone : "@" + instagram;
        return { question_id: id, question_text: text, type, value, text: value, truncated: false };
      }),
    };
  }

  const bookedAt = now + 2_000;
  vi.setSystemTime(bookedAt);
  const original = submission("order_review", bookedAt, booking.prospect.email, phone, handle);
  await h.receive(bookingHistoryEvent(4, "booking.created", original, null));
  const [{ _id: id }] = (await h.state()).receipts;
  await h.process(id);
  expect((await h.state()).receipts).toMatchObject([{
    _id: id, state: "held", reason: "The submitted identifiers match different people.",
  }]);

  // Receive the competing invitation after the hold. Its booking time still controls order.
  const receivedAt = now + 4_000;
  const earlierAt = now + 1_000;
  vi.setSystemTime(receivedAt);
  const privateValues = [
    original.id, original.prospect.id, original.submission_id, original.prospect.email,
    phone, ownerEmail, handle, otherEmail, otherPhone, otherHandle,
  ];
  if (scenario.provider === "calvana") {
    await seedPerson(h, otherEmail, "Earlier email owner");
    await seedPerson(h, "other-handle-owner@example.org", "Earlier Instagram owner", otherHandle);
    const at = "later" in scenario ? now + 3_000 : earlierAt;
    const other = submission("order_contender", at, scenario.match === "owner" ? ownerEmail : otherEmail,
      otherPhone, scenario.match === "handle" || scenario.match === "cleared" ? handle : otherHandle);
    if (scenario.match === "blank") other.answers = other.answers.filter(a => a.question_id !== "qst_handle");
    if (scenario.match === "cleared") {
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
        approvedAt: receivedAt, mappings: { ...conn.mappings!, forms: conn.mappings!.forms.map(
          f => ({ ...f, handleQuestion: undefined })) },
      }));
    }
    await h.receive(bookingHistoryEvent(5, "booking.created", other, null));
    expect((await h.state()).receipts[1]).toMatchObject({
      subjectId: other.id, state: "pending", occurredAt: at, receivedAt,
    });
    if ("missingBody" in scenario) {
      const previous = (await h.state()).receipts[1];
      await h.t.run(({ db }) => db.patch("calvanaReceipts", previous._id, { body: undefined }));
    }
    privateValues.push(other.id, other.prospect.id, other.submission_id);
  } else {
    const status = scenario.status;
    const invitee = bookingPayload("order-review-predecessor", status === "blocked" ? ownerEmail : otherEmail);
    const textReminderNumber = status === "failed" ? "+1 (202) 555-1000" : otherPhone;
    const eventType = "invitee.created";
    await h.t.run(async ({ db }) => {
      const raw = {
        tenantId: h.tenantId, calendlyEventUri: invitee.uri, eventType, receivedAt, processed: false,
        payload: JSON.stringify({
          event: eventType, created_at: iso(earlierAt),
          payload: { ...invitee, created_at: iso(earlierAt), text_reminder_number: textReminderNumber },
        }),
      };
      const { key, eventUri, occurredAt } = await deliveryMetadata(raw);
      const rawEventId = await db.insert("rawWebhookEvents", raw);
      if ("weak" in scenario) {
        if (scenario.weak === "inferred") {
          const ig = await db.query("leadIdentifiers").withIndex("by_tenantId_and_type_and_value", q =>
            q.eq("tenantId", h.tenantId).eq("type", "instagram").eq("value", handle)).unique();
          await db.patch("leadIdentifiers", ig!._id, { confidence: "inferred", source: "calendly_booking" });
        } else {
          await db.insert("leadIdentifiers", { tenantId: h.tenantId, leadId: owner, type: "phone",
            value: "000000", rawValue: "000000", confidence: "verified", source: "calendly_booking", createdAt: now });
        }
      }
      if (status === "orphan") return;
      await db.patch("rawWebhookEvents", rawEventId, { occurredAt });
      await db.insert("webhookDeliveries", {
        tenantId: h.tenantId, key, eventType, eventUri, inviteeUri: invitee.uri,
        rawEventId, occurredAt, receivedAt, status, generation: 0,
        reason: status === "blocked" ? "legacy_delivery_requires_review" : "processing_failed",
      });
    });
    if ("weak" in scenario) {
      // With the order reversed, the normal writer must still wait on a
      // possible link. The admin view needs stronger proof to claim one.
      const waiting = await h.t.run(async ctx => {
        const later = (await ctx.db.query("webhookDeliveries").unique())!;
        return earlierContactDispute(ctx, { ...later, occurredAt: receivedAt }, { email: ownerEmail });
      });
      expect(waiting).toBe(true);
    }
    privateValues.push(invitee.uri, invitee.scheduled_event.uri, invitee.name, textReminderNumber);
  }

  const before = await legacyCancellationState(h);
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details).toMatchObject({
    reviewPerson: false,
    contactEvidence: {
      email: true, phone: true, instagram: scenario.provider !== "calvana" || scenario.match !== "cleared",
      issues: "issue" in scenario && scenario.issue ? [expect.stringMatching(scenario.issue)] : [],
    },
  });
  const issues = details.contactEvidence!.issues.join(" ").toLowerCase();
  for (const { _id, eventId } of before.receipts) privateValues.push(_id, eventId);
  for (const { _id, key } of before.deliveries) privateValues.push(_id, key);
  for (const { _id } of before.rawEvents) privateValues.push(_id);
  for (const { _id, fullName } of before.leads) privateValues.push(_id, ...(fullName ? [fullName] : []));
  for (const value of privateValues) expect(issues).not.toContain(value.toLowerCase());
  expect(fetch).not.toHaveBeenCalled();
  expect(await legacyCancellationState(h)).toEqual(before);
});

it("explains the held earlier form and waiting booked form without suggesting identity links", async () => {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const conn = (await h.connection())!;
  const [form] = conn.catalog.forms;
  const phone = "+12025551000";
  const contactQuestions = [
    { id: "qst_email", text: "Email", type: "email", contact: "email", required: true, options: [] },
    { id: "qst_phone", text: "Phone", type: "phone", contact: "none", required: true, options: [] },
  ];
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, forms: [{ ...form, questions: [...form.questions, ...contactQuestions] }] },
  }));
  await h.t.run((ctx) => resolveLeadIdentity(ctx, {
    tenantId: h.tenantId, email: "phone-owner@example.org", phone, fullName: "Phone owner",
    identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - day,
    initialLifecycle: { stage: "qualified", at: now - day },
  }));

  const prospect = { ...booking.prospect, phone };
  const createdAt = iso(now - 60_000);
  const completedAt = iso(now - 30_000);
  const submissionId = "sub_waiting_contacts";
  const answers = [
    ...contactQuestions.map(({ id, text, type }) => {
      const value = type === "email" ? prospect.email : phone;
      return { question_id: id, question_text: text, type, value, text: value, truncated: false };
    }),
    ...intake.answers.map(answer => ({ ...answer, text: answer.value, truncated: false })),
  ];
  const remote = {
    ...linkedHistoryBooking(), prospect, answers, form: intake.form, submission_id: submissionId,
    created_at: createdAt, booked_at: iso(now), updated_at: iso(now),
  };
  const completed = {
    object: "submission", id: submissionId, status: "partial", booking_id: null,
    prospect, answers, form: remote.form, routed_calendar: remote.calendar, qualified: true,
    created_at: createdAt, completed_at: completedAt, updated_at: completedAt,
  };
  const fetch = stubCalvana(() => { throw new Error("Unexpected network request"); });
  const receive = async (delivery: ReturnType<typeof event>) => {
    await h.receive(delivery);
    const receipt = (await h.state()).receipts.find(row => row.eventId === delivery.id)!;
    await h.process(receipt._id);
    return receipt._id;
  };
  const started = { ...completed, completed_at: null, updated_at: createdAt };
  const startedDelivery = bookingHistoryEvent(1, "submission.created", started, null);
  const formReceiptId = await receive(startedDelivery);
  await receive(bookingHistoryEvent(2, "submission.completed", completed, null));
  const id = await receive(bookingHistoryEvent(3, "booking.created", remote, null));
  const booked = { ...completed, status: "booked", booking_id: remote.id, updated_at: remote.booked_at };
  const bookedDelivery = bookingHistoryEvent(4, "submission.booked", booked, { status: "partial" });
  await receive(bookedDelivery);

  const before = await recoveryState(h);
  expect(before.receipts).toMatchObject([
    { subjectId: submissionId, type: "submission.created", state: "held", reason: "phone_match_new_email" },
    { subjectId: submissionId, type: "submission.completed", state: "pending" },
    { _id: id, subjectId: remote.id, type: "booking.created", state: "held", reason: "phone_match_new_email" },
    { subjectId: submissionId, type: "submission.booked", state: "pending" },
  ]);
  expect(before.objects.find(row => row.subjectId === submissionId)).toMatchObject({ observed: 4, applied: -1 });
  expect(before.meetings).toEqual([]);
  expect(before.deals).toEqual([]);

  const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(page).toHaveLength(2);
  for (const receiptId of [formReceiptId, id]) {
    expect(page.find(row => row.id === receiptId)).toMatchObject({
      contactReview: "phone", checkOnly: false, mayReview: false, canSkipRoster: false, canDismiss: false,
    });
    for (const decision of ["retry", "dismiss"] as const) {
      await expect(h.admin.mutation(api.calvana.inbox.review, { id: receiptId, decision, rosterAt: conn.rosterAt }))
        .rejects.toThrow(/contact/i);
    }
  }
  expect(await recoveryState(h)).toEqual(before);

  const info = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(info.contactEvidence).toEqual({
    email: false, phone: false, instagram: false,
    issues: expect.arrayContaining([
      expect.stringMatching(/earlier form.*phone/i),
      expect.stringMatching(/booked form.*waiting/i),
    ]),
  });
  expect(info.instagram).toBeUndefined();
  expect(info.matches).toEqual([{ name: "Phone owner", via: ["Phone"], calls: [] }]);
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(before);

  // A blocked form update must not mask order evidence from the original creation.
  const earlier = { ...remote, id: "bkg_prior_shared", submission_id: "sub_prior_shared",
    prospect: { ...prospect, id: "pro_prior_shared" }, booked_at: iso(now - 1_000) };
  await h.receive(bookingHistoryEvent(6, "booking.created", earlier, null));
  const overlap = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(overlap.contactEvidence?.issues).toEqual(expect.arrayContaining([
    expect.stringMatching(/earlier form.*phone/i), expect.stringMatching(/earlier Calvana booking/i),
  ]));
  const prior = (await h.state()).receipts.find(r => r.subjectId === earlier.id)!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", prior._id, { state: "ignored", body: undefined }));

  const heldForm = before.receipts[0];
  const bookedForm = before.receipts[3];
  await h.t.run(({ db }) => db.patch("calvanaReceipts", heldForm._id, { body: bookedForm.body }));
  const changed = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(changed.contactEvidence?.issues).toEqual([expect.stringMatching(/latest form update/i)]);

  await h.t.run(async ({ db }) => {
    await db.patch("calvanaReceipts", heldForm._id, { body: heldForm.body });
    await db.patch("calvanaReceipts", bookedForm._id, { workspaceId: "wsp_other" });
  });
  const unrelated = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(unrelated.contactEvidence?.issues).toEqual([expect.stringMatching(/earlier form.*phone/i)]);

  await h.t.run(({ db }) => db.patch("calvanaReceipts", bookedForm._id, { workspaceId }));
  const deletion = {
    ...event(5, "submission.deleted", { id: submissionId, object: "submission", deleted: true }),
    timestamp: iso(now),
    actor: { type: "member", member_id: booking.host.id, api_key_id: null, app: null, reason: null },
  };
  await h.receive(deletion);
  const deleting = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(deleting.contactEvidence).toEqual({
    email: false, phone: false, instagram: false, issues: [expect.stringMatching(/form deletion/i)],
  });
  const pending = (await h.state()).receipts.find(row => row.eventId === deletion.id)!;
  expect(pending).toMatchObject({ subjectId: submissionId, state: "pending", fromLog: false });
  await h.process(pending._id);

  const erased = await recoveryState(h);
  expect(erased.objects.find(row => row.subjectId === submissionId)).toMatchObject({
    _id: before.objects.find(row => row.subjectId === submissionId)!._id,
    tenantId: h.tenantId, workspaceId, subjectId: submissionId,
    observed: 5, applied: 5, deleted: true, lastType: "submission.deleted",
  });
  expect(erased.objects.find(row => row.subjectId === remote.id))
    .toEqual(before.objects.find(row => row.subjectId === remote.id));
  const earlierForms = before.receipts.filter(row => row.subjectId === submissionId);
  for (const prior of earlierForms) {
    expect(prior.body).toEqual(expect.any(String));
    const receipt = erased.receipts.find(row => row._id === prior._id);
    expect(receipt).toMatchObject({
      eventId: prior.eventId, subjectId: prior.subjectId, revision: prior.revision, type: prior.type,
      tenantId: h.tenantId, workspaceId, state: "ignored",
    });
    expect(receipt?.body).toBeUndefined();
  }
  const appliedDeletion = erased.receipts.find(row => row._id === pending._id);
  expect(appliedDeletion).toMatchObject({ eventId: deletion.id, revision: 5, state: "applied" });
  expect(appliedDeletion?.body).toBeUndefined();
  const heldBooking = before.receipts.find(row => row._id === id)!;
  expect(heldBooking.body).toEqual(expect.any(String));
  expect(erased.receipts.find(row => row._id === id)).toEqual(heldBooking);

  expect(erased.events).toEqual(before.events);
  expect(erased.leads).toEqual(before.leads);
  expect(erased.identifiers).toEqual(before.identifiers);
  expect(erased.meetings).toEqual([]);
  expect(erased.deals).toEqual([]);
  expect(erased.responses).toEqual([]);

  await h.t.mutation(internal.calvana.inbox.commit, {
    id: bookedForm._id, raw: JSON.stringify(bookedDelivery), generation: conn.generation,
  });
  await h.t.mutation(internal.calvana.inbox.failed, {
    id: bookedForm._id, connection: { connectionId: h.connectionId, generation: conn.generation },
  });
  await h.receive(startedDelivery);
  await h.receive(deletion);
  expect(await recoveryState(h)).toEqual(erased);

  const lateBooked = await receive({ ...bookedDelivery, id: "evt_late_booked_alias" });
  const lateDeletion = await receive({ ...deletion, id: "evt_late_deleted_alias" });
  const afterAliases = await recoveryState(h);
  const aliases = [lateBooked, lateDeletion].map(id => afterAliases.receipts.find(row => row._id === id));
  expect(aliases).toMatchObject([
    { eventId: "evt_late_booked_alias", subjectId: submissionId, revision: 4, state: "ignored" },
    { eventId: "evt_late_deleted_alias", subjectId: submissionId, revision: 5, state: "ignored" },
  ]);
  expect(aliases.every(row => row?.body === undefined)).toBe(true);
  expect({ ...afterAliases, receipts: afterAliases.receipts.filter(row => !aliases.includes(row)) }).toEqual(erased);

  const deleted = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(deleted.contactEvidence).toEqual({
    email: false, phone: false, instagram: false,
    issues: [expect.stringMatching(/form submission was deleted/i), expect.stringMatching(/couldn.t verify.*earlier.*booking/i)],
  });
  expect(deleted.instagram).toBeUndefined();
  expect(deleted.matches).toEqual(info.matches);
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(afterAliases);
});

it("restricts booking comparison to admins and reads only a matching booking ID", async () => {
  const h = await fixture();
  const lookup = api.calvana.bookingCheck.lookup;
  const remote = {
    ...booking,
    prospect: { ...booking.prospect, first_name: "Test", last_name: "Guest", phone: "+12025551000" },
    answers: [{ question_id: "qst_private", question_text: "Private", type: "text", value: "private-answer" }],
    url_params: { utm_source: "private-tracking" },
  };
  let returnedId = booking.id;
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    expect(url.search).toBe("");
    return Response.json({ ...remote, id: returnedId });
  });
  const before = await h.state();
  const connection = await h.connection();
  await expect(h.t.action(lookup, { id: booking.id })).rejects.toThrow("Not authenticated");
  await expect(h.closer.action(lookup, { id: booking.id })).rejects.toThrow("Insufficient permissions");
  await expect(h.closer.query(api.calvana.bookingCheck.latest, {})).rejects.toThrow("Insufficient permissions");
  for (const id of ["bkg_", "pro_sync", "bkg_../bookings", "bkg_123%2F", `bkg_${"a".repeat(129)}`]) {
    await expect(h.admin.action(lookup, { id })).rejects.toThrow("Enter a Calvana booking ID");
  }
  expect(fetch).not.toHaveBeenCalled();

  const result = await h.admin.action(lookup, { id: ` ${booking.id} ` });
  expect(result).toMatchObject({
    id: booking.id, checkedAt: now,
    current: { name: "Test Guest", email: remote.prospect.email, phone: remote.prospect.phone },
  });
  const output = JSON.stringify(result);
  for (const value of [remote.prospect.id, "private-answer", "private-tracking", apiKey, connection!.key, connection!.secret]) {
    expect(output).not.toContain(value);
  }

  returnedId = "bkg_another";
  await expect(h.admin.action(lookup, { id: booking.id })).rejects.toThrow(/booking.*changed/i);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await h.state()).toEqual(before);
  expect(await h.connection()).toEqual(connection);
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
  const budgets = await h.t.run(({ db }) => db.query("calvanaBudgets").take(5));
  expect(budgets.map(({ name, count }) => ({ name, count }))).toEqual([
    { name: "read", count: 2 }, { name: "read/hour", count: 2 },
  ]);
});

it.each([
  {
    changed: "admin access",
    update: (h: Fixture) => h.t.run(({ db }) => db.patch("users", h.adminId, { isActive: false })),
  },
  {
    changed: "the authenticated actor",
    update: (h: Fixture) => h.t.run(async ({ db }) => {
      await db.patch("users", h.adminId, { workosUserId: "user_former_admin" });
      await db.patch("users", h.closerId, { workosUserId: "user_admin", role: "tenant_admin" });
    }),
  },
  {
    changed: "the provider version",
    update: (h: Fixture) => h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProviderVersion: 1 })),
  },
  {
    changed: "the connection workspace",
    update: (h: Fixture) => h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { workspaceId: "wsp_other" })),
  },
  {
    changed: "the connection generation",
    update: (h: Fixture) => h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 })),
  },
  {
    changed: "admin access before a missing-booking response",
    missing: true,
    update: (h: Fixture) => h.t.run(({ db }) => db.patch("users", h.adminId, { isActive: false })),
  },
])("withholds booking comparison after $changed changes during the read", async ({ update, missing }) => {
  const h = await fixture();
  const before = await h.state();
  const started = deferred<void>();
  const response = deferred<Response>();
  const fetch = stubCalvana(() => {
    started.resolve();
    return response.promise;
  });
  const checking = h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  try {
    expect(await Promise.race([started.promise, checking])).toBeUndefined();
    await update(h);
  } finally {
    response.resolve(missing ? Response.json({ code: "resource_not_found" }, { status: 404 }) : Response.json(booking));
  }
  await expect(checking).rejects.toThrow(/changed|inactive|permissions/i);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await h.state()).toEqual(before);
});

it("shows a normalized Instagram match in booking comparison without exposing the person in bulk preview", async () => {
  const h = await fixture();
  const remote = await withInstagramForm(h);
  const email = "existing@example.org";
  const name = "Private CRM Name";
  const leadId = await seedPerson(h, email, name, handle);
  const before = await h.state();
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/bookings") return page([remote]);
    expect(url.pathname).toBe(`/v1/bookings/${remote.id}`);
    return Response.json(remote);
  });

  const preview = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(preview.rows).toMatchObject([{ id: remote.id, issue: expect.stringMatching(/Instagram/i) }]);
  expect(preview.rows[0].key).toBeUndefined();
  const output = JSON.stringify(preview).toLowerCase();
  for (const value of [leadId, email, name, handle, remote.prospect.email]) {
    expect(output).not.toContain(value.toLowerCase());
  }

  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(result).toMatchObject({ person: { id: leadId, via: expect.stringMatching(/Instagram/i), deals: [] } });
  expect(result.linked).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await h.state()).toEqual(before);

  await observeBooking(h, remote);
  const id = (await h.state()).receipts[0]._id;
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details.matches).toEqual([{ name, calls: [] }]);
  expect(details.instagram).toBe(handle);
});

it.each(["free text", "mismatched submission", "deleted submission"])(
  "does not display or match a configured handle from %s", async (source) => {
    const h = await fixture();
    const remote = { ...await withInstagramForm(h), submission_id: "sub_handle" };
    const answer = source === "free text" ? "My private answer says call me on Friday" : handle;
    remote.answers[0].value = answer;
    await seedPerson(h, "unrelated@example.org", "Unrelated person", answer.toLowerCase());
    if (source !== "free text") await h.t.run(({ db }) => db.insert("calvanaObjects", {
      tenantId: h.tenantId, workspaceId, subjectId: remote.submission_id, observed: 1, applied: 1,
      bookingId: source === "mismatched submission" ? "bkg_unrelated" : remote.id,
      deleted: source === "deleted submission",
    }));
    await observeBooking(h, remote);
    stubCalvana(() => Response.json(remote));
    const id = (await h.state()).receipts[0]._id;
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(details.instagram).toBeUndefined();
    expect(details.matches).toEqual([]);
    expect(JSON.stringify(details).toLowerCase()).not.toContain(answer.toLowerCase());
    const check = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(check.current.instagram).toBeUndefined();
    expect(check.person).toBeUndefined();
    expect(JSON.stringify(check).toLowerCase()).not.toContain(answer.toLowerCase());
  },
);

it("does not treat a backdated identifier from a Calvana import as prior Instagram evidence", async () => {
  const h = await fixture();
  const remote = await withInstagramForm(h);
  await seedPerson(h, "another@example.org", "Private Name", handle);
  await h.t.run(async ({ db }) => {
    const ig = (await db.query("leadIdentifiers").take(3)).find((r) => r.type === "instagram")!;
    await db.patch("leadIdentifiers", ig._id, {
      createdAt: Date.parse(remote.booked_at) - hour, source: "calvana_booking",
    });
  });
  stubCalvana(() => Response.json(remote));
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(result.person?.via).toBe("Instagram");
  expect(result.person?.evidence).toEqual([]);
  expect(result.warnings).toContain("Magnus recorded the handle after this call was booked.");
});

it("withholds reviewed recovery when the earlier Instagram capture is voided", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  const { submissionId } = await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const lookup = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  const result = await lookup();
  expect(result.person?.evidence).toContain("Instagram captured by Lead Gen before booking");
  expect(result.recovery?.target).toBe("new");
  await h.admin.mutation(api.leadGen.corrections.voidSubmission, { submissionId, reason: "Incorrect capture" });
  const before = await recoveryState(h);
  const after = await lookup();
  expect(after.person?.id).toBe(result.person?.id);
  expect(after.person?.evidence).not.toContain("Instagram captured by Lead Gen before booking");
  expect(after.recovery).toBeUndefined();
  expect(after.recoveryIssue).toEqual(expect.any(String));
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: result.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
});

async function recoveryFixture(lookback = 3 * hour) {
  // Convex orders creation times monotonically even when the test clock moves back.
  vi.setSystemTime(Date.parse(preConnectionBooking.booked_at) - lookback);
  try {
    return await fixture(true);
  } finally {
    vi.setSystemTime(now);
  }
}

async function reviewedBooking(h: Fixture, direct = false) {
  const remote = await withInstagramForm(h);
  if (direct) {
    const { mappings } = (await h.connection())!;
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
      mappings: { ...mappings!, calendars: [{ calendarId: remote.calendar.id, programId: null }] },
    }));
  }
  return {
    ...remote,
    prospect: { ...remote.prospect, first_name: "Booking", last_name: "Guest", phone: "+12025551000" },
    url_params: { utm_source: "team-a" },
  };
}

type ReviewedBooking = Awaited<ReturnType<typeof reviewedBooking>>;

function stubReviewedBooking(current: () => ReviewedBooking, competing?: ReviewedBooking) {
  return stubCalvana((url) => {
    const remote = current();
    if (url.pathname === `/v1/bookings/${remote.id}`) return Response.json(remote);
    expect(url.pathname).toBe("/v1/bookings");
    expect(url.searchParams.get("status")).toBe("scheduled");
    if (url.searchParams.has("prospect_id") || !competing) return page([remote]);
    return url.searchParams.get("cursor") ? page([competing]) : page([remote], "next", true);
  });
}

async function captureBeforeBooking(h: Fixture, remote: ReviewedBooking) {
  vi.setSystemTime(Date.parse(remote.booked_at) - 2 * hour);
  try {
    return await h.admin.mutation(api.leadGen.capture.submit, {
      source: "instagram", rawHandleOrProfileUrl: handle, originKind: "follower",
    });
  } finally {
    vi.setSystemTime(now);
  }
}

async function submitFixtureQualification(h: Fixture, submittedAt: number, slackUserId: string) {
  const installationId = await h.t.run(async ({ db }) => {
    const installed = await db.query("slackInstallations").withIndex("by_tenantId", (q) =>
      q.eq("tenantId", h.tenantId)).unique();
    return installed?._id ?? await db.insert("slackInstallations", {
      tenantId: h.tenantId, teamId: "T1", teamName: "Test", isEnterpriseInstall: false, appId: "A1",
      botUserId: "B1", botAccessToken: "xoxb", scopes: [], notifyChannelId: "C1",
      notifyChannelName: "qualified", installedByWorkosUserId: "user_admin",
      installedAt: submittedAt - day, tokenExpiresAt: 0, refreshToken: "r", status: "active",
    });
  });
  return h.t.mutation(internal.slack.createQualifiedLead.create, {
    tenantId: h.tenantId, installationId, fullName: "CRM Guest", handle: "@Private_Profile",
    country: "Honduras", leadType: "pt", qualifiedBy: { slackUserId, slackTeamId: "T1", submittedAt },
  });
}

async function qualifyAroundBooking(h: Fixture, remote: ReviewedBooking, offset: number, slackUserId = "U1") {
  const submittedAt = Date.parse(remote.booked_at) + offset;
  vi.setSystemTime(submittedAt);
  try {
    const qualified = await submitFixtureQualification(h, submittedAt, slackUserId);
    if (qualified.kind !== "created") throw new Error("Expected a new qualified deal");
    return qualified;
  } finally {
    vi.setSystemTime(now);
  }
}

async function recoveryState(h: Fixture) {
  return {
    ...await h.state(),
    ...await h.t.run(async ({ db }) => ({
      credits: await db.query("dealAttributions").take(10),
      events: await db.query("domainEvents").take(30),
      responses: await db.query("meetingFormResponses").take(10),
      commands: await db.query("bookingCommands").take(10),
      outgoingJobs: (await db.system.query("_scheduled_functions").take(40))
        .filter(({ name }) => /^(calvana\/|slack\/)|notify|remind|invitation/i.test(name)),
    })),
  };
}

const oldIntake = {
  customFields: { Instagram: "@Private_Profile", city: "Tegucigalpa" },
  customFieldLabels: { city: "City" },
};

const calendlyOrigin = "https://api.calendly.com";
const legacyEventUri = calendlyOrigin + "/scheduled_events/3fb86603-91e4-4b62-9eb8-3cef9677e42b";
const legacyInviteeUri = legacyEventUri + "/invitees/4f08f4b1-2158-4dc3-99a4-4a5c377d2e1c";
const otherEventUri = calendlyOrigin + "/scheduled_events/2533ac24-0ace-48b0-8aed-5e26e3667e35";
const otherInviteeUri = otherEventUri + "/invitees/6d369c71-1190-450d-89eb-64fb6a952ab2";
const legacyHostUri = calendlyOrigin + "/users/7490c1c0-0c29-49a5-9a13-dd56c9204a4a";
const legacyProfileUri = calendlyOrigin + "/users/GBGBDCAADAEDCRZ2";
const legacyOrgUri = calendlyOrigin + "/organizations/EBHAAFHDCAEQTSEZ";
const legacyToken = "calendly_legacy_review_fixture_token";
const legacyHostEmail = "prior-host-calendly@example.com";
const legacyPrivateNote = "Private provider cancellation note";

async function previousSlackLoss(canceled = false) {
  const h = await recoveryFixture(34 * day);
  const remote = await reviewedBooking(h);
  const bookedAt = Date.parse(remote.booked_at);
  const { leadId, opportunityId: dealId } = await qualifyAroundBooking(h, remote, -33 * day);
  const prior: { dealId: Id<"opportunities">; lostAt: number; canceledAt?: number } = {
    dealId, lostAt: bookedAt - 2 * hour,
  };
  if (canceled) {
    prior.canceledAt = prior.lostAt = bookedAt - 31 * day;
    const createdAt = bookedAt - 32 * day;
    const scheduledAt = bookedAt - 30 * day;
    const eventUri = legacyEventUri;
    const inviteeUri = legacyInviteeUri;
    vi.setSystemTime(createdAt);
    await h.t.run(async (ctx) => {
      const { db } = ctx;
      const { tenantId } = h;
      const closerId = await db.insert("users", {
        tenantId, workosUserId: "prior_closer", email: "prior-closer@example.com",
        role: "closer", isActive: true,
      });
      const { email, phone } = remote.prospect;
      const lead = await syncLeadFromBooking(ctx, (await db.get("leads", leadId))!, {
        inviteeEmail: email, inviteePhone: phone, inviteeName: undefined, latestCustomFields: oldIntake.customFields,
        now: createdAt,
      });
      await db.patch("leads", leadId, { customFieldLabels: oldIntake.customFieldLabels });
      const opportunity = await transitionOpportunity(ctx, dealId, {
        to: { stage: "booked" }, source: "pipeline", occurredAt: createdAt,
        fields: { assignedCloserId: closerId, calendlyEventUri: eventUri },
      });
      const program = bookedProgramPatch(undefined);
      const utmParams = { utm_source: "team-a" };
      const attribution = await resolveAttributionForTenant(ctx, { tenantId, utmParams });
      const meetingId = await db.insert("meetings", {
        tenantId, opportunityId: dealId, assignedCloserId: closerId,
        bookingProvider: "calendly", calendlyEventUri: eventUri, calendlyInviteeUri: inviteeUri,
        status: "scheduled", callClassification: "new", scheduledAt, durationMinutes: 60, createdAt,
        ...program, ...resolutionPatch(attribution), utmParams,
      });
      await recordInsertedBooking(ctx, {
        provider: "calendly", tenantId, meetingId, scheduledAt, lead, leadIdentifiers: { email, phone },
        opportunityForFirstBooking: opportunity, slackJoinEventOpportunityId: dealId, meetingBookingProgram: program,
        utmParams, resolvedAttribution: attribution, bookingQuestionsAndAnswers: [], receivedAt: createdAt, now: createdAt,
      });
    });
    vi.setSystemTime(prior.lostAt);
    await h.t.run(async (ctx) => {
      await recordBookingFact(ctx, {
        tenantId: h.tenantId, eventUri, inviteeUri, eventType: "invitee.canceled", occurredAt: prior.lostAt, payload: {},
      });
      await reconcileBookingFact(ctx, h.tenantId, eventUri, inviteeUri);
    });
  } else {
    vi.setSystemTime(prior.lostAt);
    expect(await h.t.run((ctx) => expireStaleSlackOpportunity(ctx, dealId, prior.lostAt))).toBe(true);
  }
  vi.setSystemTime(now);
  return { h, remote, bookedAt, leadId, prior };
}

async function legacyCancellationFixture() {
  const { h, remote, bookedAt, leadId, prior } = await previousSlackLoss(true);
  const scheduledAt = bookedAt - 30 * day;
  const providerCanceledAt = prior.lostAt - 1_000;
  const grantId = await h.t.run(async ({ db }) => {
    const fact = (await db.query("calendlyBookingFacts").unique())!;
    await db.delete("calendlyBookingFacts", fact._id);
    await db.insert("calendlyBookingFacts", {
      tenantId: h.tenantId, eventUri: otherEventUri, inviteeUri: otherInviteeUri, canceledAt: now - day,
    });
    const closerId = (await db.get("opportunities", prior.dealId))!.assignedCloserId!;
    await db.patch("users", closerId, { calendlyUserUri: legacyHostUri });
    await db.insert("calendlyOrgMembers", {
      tenantId: h.tenantId, calendlyUserUri: legacyHostUri, matchedUserId: closerId,
      email: legacyHostEmail, lastSyncedAt: now - hour,
    });
    return db.insert("tenantCalendlyConnections", {
      tenantId: h.tenantId, connectionStatus: "connected", calendlyOrganizationUri: legacyOrgUri,
      calendlyUserUri: legacyProfileUri, calendlyAccessToken: legacyToken,
      calendlyRefreshToken: "calendly_legacy_review_fixture_refresh", calendlyTokenExpiresAt: now + hour,
    });
  });
  await observeBooking(h, remote);
  const cancellation = {
    created_at: iso(providerCanceledAt), canceled_by: "Booking Guest", canceler_type: "invitee",
    reason: legacyPrivateNote,
  };
  const canceledEvent = {
    uri: legacyEventUri, status: "canceled", start_time: iso(scheduledAt), end_time: iso(scheduledAt + hour),
    event_guests: [] as { email: string }[],
    created_at: iso(bookedAt - 32 * day), updated_at: cancellation.created_at, cancellation,
    event_memberships: [{ user: legacyHostUri, user_email: legacyHostEmail, user_name: "Prior Closer" }],
    invitees_counter: { total: 1, active: 0, limit: 1 },
  };
  const invitee = {
    uri: legacyInviteeUri, status: "canceled", event: legacyEventUri, email: remote.prospect.email,
    created_at: canceledEvent.created_at,
    no_show: null as { uri: string } | null,
    rescheduled: false, old_invitee: null as string | null, new_invitee: null as string | null, cancellation,
  };
  return { h, remote, leadId, prior, grantId, scheduledAt, providerCanceledAt, canceledEvent, invitee };
}

type LegacyCancellation = Awaited<ReturnType<typeof legacyCancellationFixture>>;

function stubLegacyCancellation(f: LegacyCancellation, options: {
  outsideOrganization?: boolean;
  eventStatus?: number;
  inviteeStatus?: number;
  onInviteeRead?: () => Promise<void>;
} = {}) {
  const calvana = stubReviewedBooking(() => f.remote);
  const calendly = vi.fn(async (url: URL, init: RequestInit) => {
    expect(init.method ?? "GET").toBe("GET");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${legacyToken}`);
    switch (url.pathname) {
      case "/users/me":
        return Response.json({ resource: { uri: legacyProfileUri, current_organization: legacyOrgUri } });
      case "/scheduled_events": {
        const { searchParams } = url;
        expect(searchParams.get("organization")).toBe(legacyOrgUri);
        expect(searchParams.get("user")).toBe(legacyHostUri);
        expect(searchParams.get("status")).toBe("canceled");
        expect(searchParams.get("min_start_time")).toBeTruthy();
        expect(searchParams.get("max_start_time")).toBeTruthy();
        expect(Date.parse(searchParams.get("min_start_time")!)).toBeLessThanOrEqual(f.scheduledAt);
        expect(Date.parse(searchParams.get("max_start_time")!)).toBeGreaterThanOrEqual(f.scheduledAt);
        return Response.json({
          collection: options.outsideOrganization ? [] : [f.canceledEvent],
          pagination: { count: options.outsideOrganization ? 0 : 1, next_page: null, next_page_token: null },
        });
      }
      case new URL(legacyEventUri).pathname:
        return Response.json({ resource: f.canceledEvent }, { status: options.eventStatus ?? 200 });
      case new URL(legacyInviteeUri).pathname:
        await options.onInviteeRead?.();
        return Response.json({ resource: f.invitee }, { status: options.inviteeStatus ?? 200 });
      default:
        throw new Error(`Unexpected Calendly request ${url.pathname}`);
    }
  });
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    const url = new URL(input);
    return url.origin === calendlyOrigin ? calendly(url, init) : calvana(input, init);
  });
  return { calvana, calendly };
}

async function legacyCancellationState(h: Fixture) {
  return {
    ...await recoveryState(h),
    ...await h.t.run(async ({ db }) => ({
      facts: await db.query("calendlyBookingFacts").take(10),
      deliveries: await db.query("webhookDeliveries").take(10),
      rawEvents: await db.query("rawWebhookEvents").take(10),
      grants: await db.query("tenantCalendlyConnections").take(10),
    })),
  };
}

type SameTimeCancellation = {
  created_at: string;
  canceled_by?: string;
  canceler_type?: string;
  reason?: string;
};

async function originalInvitationFixture(abandonment?: "held" | "intermediate") {
  const h = await fixture();
  const { tenantId } = h;
  const intake = await withInstagramForm(h);
  const conn = (await h.connection())!;
  const [form] = conn.catalog.forms;
  const contactQuestions = [
    { id: "qst_email", text: "Email", type: "email", contact: "email", required: true, options: [] },
    { id: "qst_phone", text: "Phone", type: "phone", contact: "none", required: true, options: [] },
  ];
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, forms: [{ ...form, questions: [...form.questions, ...contactQuestions] }] },
  }));
  const bookedAt = now - 60_000;
  const earlierAt = bookedAt - 12 * day;
  const priorStart = earlierAt + 2 * hour;
  const phone = "+12025551000";
  const phoneAnswer = "+1 (202) 555-1000";
  const priorEmail = "invitation-guest@example.org";
  const profileName = "Earlier CRM Profile";
  const prospect = {
    ...booking.prospect, first_name: "Ada", last_name: "Guest", email: "invitation-guest@example.com", phone,
  };
  const scheduledEvent = {
    uri: legacyEventUri, name: "Prior strategy call", status: "active",
    start_time: iso(priorStart), end_time: iso(priorStart + hour),
    event_type: calendlyOrigin + "/event_types/0f1efbed-0c58-402f-b00b-5d2744ac1a68",
    created_at: iso(earlierAt - 2_000), updated_at: iso(earlierAt - 1_000), event_guests: [],
    event_memberships: [{ user: legacyHostUri, user_email: legacyHostEmail, user_name: "Prior Closer" }],
    invitees_counter: { total: 1, active: 1, limit: 1 }, cancellation: null,
  };
  const invitee = {
    uri: legacyInviteeUri, event: legacyEventUri, email: priorEmail, name: "Ada Guest", status: "active",
    created_at: iso(earlierAt), updated_at: iso(earlierAt), scheduled_event: scheduledEvent,
    rescheduled: false, old_invitee: null, new_invitee: null, cancellation: null, no_show: null,
    questions_and_answers: [{ question: "Phone ", answer: phoneAnswer, position: 0 }],
  };

  vi.setSystemTime(earlierAt - day);
  try {
    const leadId = await h.t.run(async (ctx) => {
      await ctx.db.patch("tenants", tenantId, { bookingProvider: "calendly" });
      await ctx.db.patch("users", h.closerId, { calendlyUserUri: legacyHostUri });
      await ctx.db.insert("calendlyOrgMembers", {
        tenantId, calendlyUserUri: legacyHostUri, matchedUserId: h.closerId,
        email: legacyHostEmail, lastSyncedAt: earlierAt - day,
      });
      const { leadId } = await resolveLeadIdentity(ctx, {
        tenantId, email: priorEmail, phone, fullName: profileName, identifierSource: "manual_entry",
        createIdentifiers: true, createdAt: Date.now(), initialLifecycle: { stage: "qualified", at: Date.now() },
      });
      return leadId;
    });

    vi.setSystemTime(earlierAt);
    const rawId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
      tenantId, calendlyEventUri: legacyInviteeUri, eventType: "invitee.created",
      payload: JSON.stringify({ event: "invitee.created", created_at: iso(earlierAt), payload: invitee }),
    }))!;
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawId });

    vi.setSystemTime(bookedAt - hour);
    await h.t.run(async (ctx) => {
      const tenant = (await ctx.db.get("tenants", tenantId))!;
      await recordProviderChange(ctx, tenant, h.adminId, "switch", { selected: "calvana" });
    });

    const startedAt = iso(bookedAt - (abandonment ? 12 * 60_000 : 60_000));
    const completedAt = iso(bookedAt - (abandonment === "intermediate" ? 11 * 60_000 : 30_000));
    const answers = [
      ...intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
      ...contactQuestions.map(({ id, text, type }) => {
        const value = type === "email" ? prospect.email : phone;
        return { question_id: id, question_text: text, type, value, text: value, truncated: false };
      }),
    ];
    const remote = {
      ...linkedHistoryBooking(), prospect, answers, form: intake.form, submission_id: "sub_original_invitation",
      created_at: startedAt, booked_at: iso(bookedAt), updated_at: iso(bookedAt),
    };
    const started = {
      object: "submission", id: remote.submission_id, status: "partial", booking_id: null,
      prospect, answers, form: remote.form, routed_calendar: remote.calendar, qualified: true,
      created_at: startedAt, completed_at: null, updated_at: startedAt,
    };
    const completed = {
      ...started, status: abandonment ? "partial" : "completed", completed_at: completedAt, updated_at: completedAt,
    };
    const booked = { ...completed, status: "booked", booking_id: remote.id, updated_at: remote.booked_at };
    const ready = { ...remote, updated_at: iso(bookedAt + 1_000), conferencing: { provider: "zoom", status: "ready" } };
    const confirmedAt = iso(bookedAt + 2_000);
    const confirmed = { ...ready, updated_at: confirmedAt,
      confirmation: { confirmed: true, confirmed_at: confirmedAt, source: "email" } };
    const transferred = { ...confirmed, updated_at: iso(bookedAt + 3_000), host: { ...remote.host, id: "mem_new_host" } };
    const createForm = bookingHistoryEvent(abandonment ? 3 : 1, "submission.created", started, null);
    const completeForm = bookingHistoryEvent(
      abandonment === "held" ? 6 : createForm.revision + 1,
      "submission.completed",
      completed,
      abandonment ? null : { status: started.status },
    );
    const abandonForm = {
      ...event(5, "submission.abandoned",
        abandonment === "held" ? { ...started, routed_calendar: null } : completed),
      timestamp: iso(bookedAt - 6 * 60_000),
      actor: { type: "system", reason: "abandoned", member_id: null, api_key_id: null, app: null },
    };
    // The first retained form delivery can be the abandonment itself.
    const formEvents = [
      abandonment === "held" ? abandonForm : createForm,
      completeForm,
      ...(abandonment === "intermediate" ? [abandonForm] : []),
    ];
    const createBooking = bookingHistoryEvent(abandonment ? 8 : 3, "booking.created", remote, null);
    const bookedForm = bookingHistoryEvent(abandonment ? 7 : 4, "submission.booked", booked, { status: completed.status });
    const hostChange = bookingHistoryEvent(abandonment ? 11 : 8, "booking.host_changed", transferred, { host: confirmed.host });
    const events = [
      ...formEvents, createBooking, bookedForm,
      bookingHistoryEvent(abandonment ? 9 : 5, "booking.updated", ready, { conferencing: remote.conferencing }, "conferencing"),
      bookingHistoryEvent(abandonment ? 10 : 6, "booking.confirmed", confirmed, { confirmation: ready.confirmation }),
      { ...hostChange, actor: { ...hostChange.actor, type: "member", member_id: transferred.host.id } },
    ];

    vi.setSystemTime(now);
    for (const delivery of events) {
      await h.receive(delivery);
      if (delivery.revision <= Math.max(createBooking.revision, bookedForm.revision)) {
        const receipt = (await h.state()).receipts.find((row) => row.eventId === delivery.id)!;
        await h.process(receipt._id);
      }
    }

    const state = await legacyCancellationState(h);
    const [formReceipt] = state.receipts;
    const bookingReceipt = state.receipts[formEvents.length];
    const id = bookingReceipt._id;
    const formReceiptId = formReceipt._id;
    const [firstForm, ...laterForms] = formEvents;
    expect(state.receipts).toMatchObject([
      { eventId: firstForm.id, type: firstForm.type, state: "held", reason: "phone_match_new_email" },
      ...laterForms.map(({ id: eventId, type, timestamp }) => ({
        eventId, type, occurredAt: Date.parse(timestamp), state: "pending",
      })),
      { eventId: createBooking.id, type: "booking.created", state: "held", reason: "phone_match_new_email", fromLog: false },
      { type: "submission.booked", state: "pending" },
      { type: "booking.updated", state: "pending" },
      { type: "booking.confirmed", state: "pending" },
      { type: "booking.host_changed", state: "pending" },
    ]);
    expect(bookingReceipt.meetingId).toBeUndefined();
    expect(state.objects).toMatchObject([
      { subjectId: remote.submission_id, applied: -1, observed: bookedForm.revision },
      { subjectId: remote.id, applied: -1, observed: hostChange.revision },
    ]);

    const [delivery] = state.deliveries;
    const [call] = state.meetings;
    const [raw] = state.rawEvents;
    expect(state.meetings).toHaveLength(1);
    expect(delivery).toMatchObject({ status: "applied", generation: 1, leadId, meetingId: call._id, rawEventId: rawId });
    expect(raw).toMatchObject({ _id: rawId, processed: true, receivedAt: earlierAt });
    expect(state.leads).toMatchObject([{ _id: leadId, fullName: profileName }]);
    expect(state.responses).toMatchObject([{
      tenantId, leadId, meetingId: call._id, opportunityId: call.opportunityId,
      questionLabelSnapshot: "Phone", answerText: phoneAnswer, capturedAt: raw.receivedAt,
    }]);
    return { h, id, delivery, call, raw, formReceiptId, remote, events };
  } finally {
    vi.setSystemTime(now);
  }
}

it.each(["held", "intermediate"] as const)(
  "compares original invitations after %s abandonment without exposing form answers", async abandonment => {
    const fetch = vi.fn(() => { throw new Error("Unexpected network request"); });
    vi.stubGlobal("fetch", fetch);
    const { h, id } = await originalInvitationFixture(abandonment);
    const before = await legacyCancellationState(h);
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id });

    expect(details.originalInvitations).toEqual({
      status: "compared", name: "same", profileName: "different", email: "username", phone: "same",
      phoneSource: "answer", resumed: true,
    });
    expect(details.contactEvidence).toEqual({
      email: false, phone: false, instagram: false,
      issues: expect.arrayContaining([expect.stringMatching(/earlier form.*phone/i), expect.stringMatching(/booked form.*waiting/i)]),
    });
    expect(details.instagram).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(await legacyCancellationState(h)).toEqual(before);
  }, 15_000,
);

it("compares original invitations for a phone-only hold with pending form and booking updates", async () => {
  const fetch = vi.fn(() => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", fetch);
  const { h, id, delivery, call, raw, remote } = await originalInvitationFixture();
  const before = await legacyCancellationState(h);
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });

  expect(details.matches).toEqual([{
    name: "Earlier CRM Profile", via: ["Phone"],
    calls: [{ id: call._id, at: call.scheduledAt, status: "scheduled", provider: "calendly", sameTime: false, linked: false }],
  }]);
  expect(details.originalInvitations).toEqual({
    status: "compared", name: "same", profileName: "different", email: "username", phone: "same", phoneSource: "answer",
  });
  expect(details.contactEvidence).toEqual({
    email: false, phone: false, instagram: false,
    issues: expect.arrayContaining([expect.stringMatching(/earlier form.*phone/i), expect.stringMatching(/booked form.*waiting/i)]),
  });
  expect(details.instagram).toBeUndefined();
  const comparison = JSON.stringify(details.originalInvitations);
  for (const value of [remote.id, remote.submission_id, remote.prospect.email, remote.prospect.phone,
    "Ada Guest", "Earlier CRM Profile", "invitation-guest@example.org", "+1 (202) 555-1000",
    id, delivery._id, delivery.key, call._id, raw._id, legacyInviteeUri]) {
    expect(comparison).not.toContain(value);
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(await legacyCancellationState(h)).toEqual(before);
}, 15_000);

it.each([
  ["a malformed completion route", "submission.completed", { routed_calendar: "cal_invalid" }, "formRoute"],
  ["a malformed earlier booking reference", "submission.created", { booking_id: 42 }, "formStatus"],
  ["a competing booking on the form", "submission.booked", { booking_id: "bkg_other" }, "formStatus"],
  ["another contact on form completion", "submission.completed", { prospect: { id: "pro_other" } }, "formContact"],
  ["an abandoned form with an omitted booking reference", "submission.abandoned", { booking_id: undefined }, "formStatus"],
  ["an abandoned form with a booking reference", "submission.abandoned", { booking_id: "bkg_other" }, "formStatus"],
  ["an abandoned form with an omitted route", "submission.abandoned", { routed_calendar: undefined }, "formRoute"],
  ["an abandoned form with a malformed route", "submission.abandoned", { routed_calendar: "cal_invalid" }, "formRoute"],
  ["an abandoned form routed to another calendar", "submission.abandoned", { routed_calendar: { id: "cal_other" } }, "formRoute"],
  ["an abandoned form with another contact", "submission.abandoned", { prospect: { id: "pro_other" } }, "formContact"],
  ["an abandonment referring to another form", "submission.abandoned", { form: { id: "frm_other" } }, "formContact"],
  ["an abandoned form with the wrong status", "submission.abandoned", { status: "completed" }, "formStatus"],
  ["a different slot on a host update", "booking.host_changed", { start_at: iso(now + 7 * day) }, "slotChange"],
  ["a different contact on a confirmation", "booking.confirmed",
    { prospect: { ...booking.prospect, phone: "+12025550197" } }, "contactChange"],
] as const)("keeps original invitations unavailable for %s", async (_, type, change, detail) => {
  const { h, id, events } = await originalInvitationFixture("intermediate");
  const update = events.find(e => e.type === type)!;
  const row = (await h.state()).receipts.find(r => r.eventId === update.id)!;
  const altered = { ...update, data: { ...update.data, object: { ...update.data.object, ...change } } };
  const body = await seal((await h.connection())!, "event:" + row.eventId, JSON.stringify(altered));
  await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.originalInvitations).toEqual({ status: "unavailable", reason: "calvana", detail });
  expect(result.instagram).toBeUndefined();
});

it.each([
  ["ties booking.created only", 0, 2_000],
  ["follows booking.created only", 1_000, 2_000],
  ["ties submission.booked only", -2_000, -2_000],
  ["follows submission.booked only", -1_000, -2_000],
] as const)("keeps original invitations unavailable when the signed abandonment time %s", async (_, abandonedDelta, bookedDelta) => {
  const { h, id, remote, events } = await originalInvitationFixture("intermediate");
  const conn = (await h.connection())!;
  const { receipts } = await h.state();
  for (const [type, delta] of [["submission.abandoned", abandonedDelta], ["submission.booked", bookedDelta]] as const) {
    const update = events.find(e => e.type === type)!;
    const row = receipts.find(r => r.eventId === update.id)!;
    const occurredAt = Date.parse(remote.booked_at) + delta;
    const altered = { ...update, timestamp: iso(occurredAt) };
    const body = await seal(conn, "event:" + row.eventId, JSON.stringify(altered));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body, occurredAt }));
  }
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.originalInvitations).toEqual({ status: "unavailable", reason: "calvana", detail: "formOrder" });
});

it("keeps original invitations unavailable for two separately delivered abandonments", async () => {
  const { h, id, events } = await originalInvitationFixture("intermediate");
  const abandoned = events.find(e => e.type === "submission.abandoned")!;
  const booked = events.find(e => e.type === "submission.booked")!;
  const duplicate = { ...abandoned, id: "evt_duplicate_abandonment", revision: abandoned.revision + 1,
    timestamp: iso(Date.parse(abandoned.timestamp) + 1_000) };
  expect(duplicate.revision).toBeLessThan(booked.revision);
  await h.receive(duplicate);
  expect((await h.state()).receipts.find(row => row.eventId === duplicate.id)?.state).toBe("pending");
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.originalInvitations).toEqual({ status: "unavailable", reason: "calvana", detail: "formOrder" });
});

it.each([
  ["an unreadable abandonment", "submission.abandoned"],
  ["an unknown form update", "submission.changed"],
] as const)("keeps original invitations unavailable for %s", async (_, type) => {
  const { h, id, events } = await originalInvitationFixture("intermediate");
  const abandoned = events.find(e => e.type === "submission.abandoned")!;
  const row = (await h.state()).receipts.find(r => r.eventId === abandoned.id)!;
  const body = type === "submission.abandoned" ? "unreadable" :
    await seal((await h.connection())!, "event:" + row.eventId, JSON.stringify({ ...abandoned, type }));
  await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body, type }));
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.originalInvitations).toEqual({ status: "unavailable", reason: "calvana", detail: "formUpdate" });
});

it.each([
  ["pending contact", "projection"], ["spam", "projection"], ["marked", "projection"], ["form deleted", "projection"],
  ["missing last update", "bookingHistory"], ["wrong workspace", "formUpdate"], ["more than eight updates", "limit"],
  ["competing person", "candidate"], ["competing form link", "candidate"],
] as const)(
  "keeps the existing appointment review usable without comparing original invitations for %s", async (scenario, detail) => {
    const { h, id, remote, formReceiptId } = await originalInvitationFixture();
    const { objects, receipts, identifiers } = await h.state();
    const [form, original] = objects;
    if (scenario === "more than eight updates") {
      for (let i = 9; i <= 13; i++)
        await h.receive(bookingHistoryEvent(i, "booking.updated", { ...remote, updated_at: iso(now + i) }, null));
    } else if (scenario === "competing person" || scenario === "competing form link") {
      const other = await seedPerson(h, "another-phone-candidate@example.org");
      await h.t.run(async ({ db }) => {
        if (scenario === "competing person") {
          const hit = identifiers.find(i => i.type === "phone")!;
          await db.insert("leadIdentifiers", { tenantId: h.tenantId, leadId: other, type: hit.type,
            value: hit.value, rawValue: hit.rawValue, confidence: hit.confidence, source: hit.source, createdAt: now });
        } else await db.patch("calvanaObjects", form._id, { leadId: other });
      });
    } else await h.t.run(async ({ db }) => {
      if (scenario === "pending contact")
        await db.insert("calvanaObjects", { tenantId: h.tenantId, workspaceId, subjectId: remote.prospect.id,
          observed: 2, applied: 1 });
      else if (scenario === "wrong workspace") await db.patch("calvanaReceipts", formReceiptId, { workspaceId: "wsp_elsewhere" });
      else if (scenario === "missing last update") await db.delete("calvanaReceipts", receipts.at(-1)!._id);
      else if (scenario === "marked") await db.patch("calvanaObjects", original._id, { contactReviewReceiptId: id });
      else await db.patch("calvanaObjects", form._id, scenario === "spam" ? { spam: true } : { deleted: true });
    });
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(details.originalInvitations).toEqual({
      status: "unavailable", reason: detail === "candidate" ? "candidate" : "calvana", detail,
    });
    expect(details.contactEvidence).toMatchObject({ email: false, phone: false, instagram: false });
  },
);

it("compares original invitations across mixed sources and later attendance without replaying portal links", async () => {
  const { h, id, remote } = await originalInvitationFixture();
  const joined = { ...remote, attendance: "joined", updated_at: iso(now), links: { manage: null } };
  await h.receive(bookingHistoryEvent(10, "booking.prospect_joined", joined, null, "attendance"));
  const last = (await h.state()).receipts.at(-1)!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", last._id, { fromLog: true }));
  const result = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(result.originalInvitations?.status).toBe("compared");
});

it("keeps original invitations subject to booking admin access and the checked creation body", async () => {
  const { h, id, remote } = await originalInvitationFixture();
  await expect(h.closer.action(api.calvana.appointmentReview.details, { id })).rejects.toThrow();
  const { row, conn, userId, version } = await h.admin.query(internal.calvana.appointmentReview.source, { id });
  const args = {
    id, tenantId: conn.tenantId, userId, version, generation: conn.generation, workspaceId: conn.workspaceId,
    rosterAt: conn.rosterAt, eventId: row.eventId, bookingId: remote.id, formId: remote.form.id,
    submissionId: remote.submission_id, prospectId: remote.prospect.id, phone: remote.prospect.phone,
    digest: await sha256Hex(row.body!), submitted: { email: true, phone: true, instagram: true },
  };
  await expect(h.admin.query(internal.calvana.appointmentReview.verify, { ...args, digest: "changed" }))
    .rejects.toThrow(/review changed/);
  await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
  await expect(h.admin.query(internal.calvana.appointmentReview.verify, args)).rejects.toThrow();
});

type OriginalInvitationFixture = Awaited<ReturnType<typeof originalInvitationFixture>>;

async function originalInvitationMeetingEvent(db: MutationCtx["db"], call: OriginalInvitationFixture["call"]) {
  const events = await db.query("domainEvents")
    .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", q =>
      q.eq("tenantId", call.tenantId).eq("entityType", "meeting").eq("entityId", call._id))
    .take(8);
  return events.find(e => e.eventType === "meeting.created")!;
}

it.each([
  ["the creation receipt is missing", ({ db }, { delivery }) =>
    db.delete("webhookDeliveries", delivery._id)],
  ["the creation body was purged", ({ db }, { raw }) =>
    db.delete("rawWebhookEvents", raw._id)],
  ["the creation body is unreadable", ({ db }, { raw }) =>
    db.patch("rawWebhookEvents", raw._id, { payload: "" })],
  ["the creation body belongs to another tenant", async ({ db }, { raw }) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Other workspace", contactEmail: "other-workspace@example.com", workosOrgId: "org_other",
      status: "active", inviteExpiresAt: 0, createdBy: "test",
    });
    await db.patch("rawWebhookEvents", raw._id, { tenantId });
  }],
  ["its original event URI disagrees", ({ db }, { raw }) => {
    const envelope = JSON.parse(raw.payload);
    envelope.payload.event = otherEventUri;
    return db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  }],
  ["the retained invitation names a predecessor", ({ db }, { raw }) => {
    const envelope = JSON.parse(raw.payload);
    envelope.payload.old_invitee = otherInviteeUri;
    return db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  }],
  ["the recorded slot moved", ({ db }, { call }) =>
    db.patch("meetings", call._id, { scheduledAt: call.scheduledAt + hour })],
  ["the meeting was canceled", ({ db }, { call }) =>
    db.patch("meetings", call._id, { status: "canceled", canceledAt: now })],
] satisfies [string, (ctx: MutationCtx, f: OriginalInvitationFixture) => Promise<void>][])(
  "original invitations are unavailable when %s", async (_, change) => {
    const f = await originalInvitationFixture();
    await f.h.t.run(ctx => change(ctx, f));
    const details = await f.h.admin.action(api.calvana.appointmentReview.details, { id: f.id });
    expect(details.originalInvitations?.status).toBe("unavailable");
  },
);

it.each(["deal metadata", "invalid metadata", "lead"] as const)(
  "original invitations are unavailable when the earlier meeting creation names another %s", async field => {
    const { h, id, call } = await originalInvitationFixture();
    const otherLead = await seedPerson(h, "other-original-invitation@example.org");
    await h.t.run(async ({ db }) => {
      const creation = await originalInvitationMeetingEvent(db, call);
      await db.patch("domainEvents", creation._id, field === "lead" ? { leadId: otherLead }
        : { metadata: field === "invalid metadata" ? "{" : JSON.stringify({ opportunityId: otherLead }) });
    });
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(details.originalInvitations).toEqual({ status: "unavailable", reason: "calendly", detail: "event" });
  },
);

it.each(["the same deal", "a separate deal after the new booking"] as const)(
  "original invitations are unavailable with a competing Calendly call on %s", async scenario => {
    const { h, id, call, delivery, raw, remote } = await originalInvitationFixture();
    await h.t.run(async ({ db }) => {
      const { tenantId, assignedCloserId, durationMinutes } = call;
      const leadId = delivery.leadId!;
      const sameDeal = scenario === "the same deal";
      const createdAt = (sameDeal ? delivery.occurredAt : Date.parse(remote.booked_at)) + 1_000;
      const scheduledAt = sameDeal ? call.scheduledAt - hour : Date.parse(remote.start_at) + hour;
      const opportunityId = sameDeal ? call.opportunityId : await db.insert("opportunities", {
        tenantId, leadId, assignedCloserId, calendlyEventUri: otherEventUri,
        stage: "booked", outcome: "open", source: "calendly", createdAt, updatedAt: createdAt,
      });
      const meetingId = await db.insert("meetings", {
        tenantId, opportunityId, assignedCloserId, scheduledAt, durationMinutes, createdAt,
        calendlyEventUri: otherEventUri, calendlyInviteeUri: otherInviteeUri, status: "scheduled",
      });
      const envelope = JSON.parse(raw.payload);
      envelope.created_at = iso(createdAt);
      Object.assign(envelope.payload, { uri: otherInviteeUri, event: otherEventUri, created_at: iso(createdAt),
        old_invitee: sameDeal ? null : raw.calendlyEventUri });
      Object.assign(envelope.payload.scheduled_event, {
        uri: otherEventUri, start_time: iso(scheduledAt), end_time: iso(scheduledAt + durationMinutes * 60_000),
      });
      const secondRaw = {
        tenantId, calendlyEventUri: otherInviteeUri, eventType: "invitee.created", processed: true,
        receivedAt: createdAt, occurredAt: createdAt, payload: JSON.stringify(envelope),
      };
      const { key } = await deliveryMetadata(secondRaw);
      const rawEventId = await db.insert("rawWebhookEvents", secondRaw);
      await db.insert("webhookDeliveries", {
        tenantId, key, rawEventId, eventUri: otherEventUri, inviteeUri: otherInviteeUri, eventType: secondRaw.eventType,
        generation: 1, occurredAt: createdAt, receivedAt: createdAt, status: "applied", meetingId, opportunityId, leadId,
      });
      await db.insert("domainEvents", {
        tenantId, entityType: "meeting", entityId: meetingId, eventType: "meeting.created", occurredAt: createdAt,
        leadId, source: "pipeline", toStatus: "scheduled", metadata: JSON.stringify({ opportunityId }),
      });
    });
    const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(details.originalInvitations?.status).toBe("unavailable");
  },
);

it("original invitations can be compared after a lagged generation-zero adoption", async () => {
  const { h, id, call, delivery, raw } = await originalInvitationFixture();
  await h.t.run(async ctx => {
    await ctx.db.delete("webhookDeliveries", delivery._id);
    const createdAt = raw.receivedAt + day;
    await ctx.db.patch("meetings", call._id, { createdAt });
    const creation = await originalInvitationMeetingEvent(ctx.db, call);
    await ctx.db.patch("domainEvents", creation._id, { occurredAt: createdAt });
    const adopted = await adoptRawDelivery(ctx, raw);
    expect(adopted).toMatchObject({ generation: 0, status: "applied", meetingId: call._id });
    expect(adopted.opportunityId).toBeUndefined();
    expect(adopted.leadId).toBeUndefined();
  });
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details.originalInvitations?.status).toBe("compared");
});

it.each([
  ["a no-show", ["invitee_no_show.created"], "no_show", "compared"],
  ["a withdrawn no-show", ["invitee_no_show.created", "invitee_no_show.deleted"], "scheduled", "compared"],
  ["a cancellation", ["invitee.canceled"], "canceled", "unavailable"],
] as const)("original invitations keep their historical boundary after %s", async (_, events, status, expected) => {
  const { h, id, call, raw } = await originalInvitationFixture();
  const { payload } = JSON.parse(raw.payload);
  const at = Math.max(now, call.scheduledAt + call.durationMinutes * 60_000);
  for (const [index, eventType] of events.entries()) {
    vi.setSystemTime(at + index * 1_000);
    const rawEventId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
      tenantId: h.tenantId, eventType, calendlyEventUri: raw.calendlyEventUri,
      payload: JSON.stringify({
        event: eventType, created_at: iso(Date.now()),
        payload: eventType === "invitee.canceled" ? {
          ...payload, status: "canceled", cancellation: { created_at: iso(Date.now()), reason: "Schedule conflict" },
        } : payload,
      }),
    }))!;
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId });
  }
  expect(await h.t.run(({ db }) => db.get("meetings", call._id))).toMatchObject({ status });
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details.originalInvitations?.status).toBe(expected);
});

it.each([
  ["a different invitation name", { name: "Different Invitee" }, { name: "different" }],
  ["the CRM profile name on the earlier invitation", { name: "Earlier CRM Profile" },
    { name: "different", profileName: "same" }],
  ["a missing invitation name", { name: undefined }, { name: "unknown", profileName: "unknown" }],
  ["the same normalized email", { email: " INVITATION-GUEST@EXAMPLE.COM " }, { email: "same" }],
  ["a different email username", { email: "other-invitee@example.org" }, { email: "different" }],
  ["a placeholder email", { email: "email@gmail.com" }, { email: "unknown" }],
  ["an inconsistent saved phone answer", {}, { phone: "unknown", phoneSource: undefined }],
  ["a corroborated fake phone", {}, { phone: "unknown", phoneSource: undefined }],
  ["a phone without a country code", {}, { phone: "unknown", phoneSource: undefined }],
  ["ambiguous Phone answers", {}, { phone: "unknown", phoneSource: undefined }],
  ["only a reminder number", { questions_and_answers: [], text_reminder_number: "+1 (202) 555-1000" },
    { phone: "same", phoneSource: "reminder" }],
] as const)("original invitations expose only comparison labels for %s", async (scenario, change, expected) => {
  const { h, id, call, raw } = await originalInvitationFixture();
  await h.t.run(async ({ db }) => {
    const envelope = JSON.parse(raw.payload);
    Object.assign(envelope.payload, change);
    if (scenario === "an inconsistent saved phone answer" || scenario === "a corroborated fake phone" ||
        scenario === "a phone without a country code" || scenario === "only a reminder number") {
      const response = (await db.query("meetingFormResponses").withIndex("by_meetingId", q =>
        q.eq("meetingId", call._id)).unique())!;
      if (scenario === "only a reminder number") await db.delete("meetingFormResponses", response._id);
      else {
        const phone = scenario === "a corroborated fake phone" ? "+1 123 456 7890"
          : scenario === "a phone without a country code" ? "(202) 555-1000" : "+1 202 555 0197";
        if (scenario !== "an inconsistent saved phone answer") envelope.payload.questions_and_answers[0].answer = phone;
        await db.patch("meetingFormResponses", response._id, { answerText: phone });
      }
    }
    if (scenario === "ambiguous Phone answers")
      envelope.payload.questions_and_answers.push({ question: "Phone", answer: "+1 202 555 0197", position: 1 });
    await db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  });
  const details = await h.admin.action(api.calvana.appointmentReview.details, { id });
  expect(details.originalInvitations).toEqual({
    status: "compared", name: "same", profileName: "different", email: "username",
    phone: "same", phoneSource: "answer", ...expected,
  });
});

async function sameTimeFixture(fromLog = false) {
  const at = Date.parse(booking.start_at);
  const bookedAt = Date.parse(booking.booked_at);
  const earlierAt = bookedAt - day;
  const email = booking.prospect.email;
  const scheduledEvent = {
    uri: legacyEventUri, name: "Original strategy call", status: "active",
    start_time: booking.start_at, end_time: booking.end_at,
    event_type: calendlyOrigin + "/event_types/0f1efbed-0c58-402f-b00b-5d2744ac1a68",
    created_at: iso(earlierAt - 2_000), updated_at: iso(earlierAt - 1_000),
    event_guests: [] as { email: string }[],
    event_memberships: [{ user: legacyHostUri, user_email: legacyHostEmail, user_name: "Prior Closer" }],
    invitees_counter: { total: 1, active: 1, limit: 1 },
    cancellation: null as SameTimeCancellation | null,
  };
  const invitee = {
    uri: legacyInviteeUri, event: legacyEventUri, email, name: "Booking Guest", status: "active",
    created_at: iso(earlierAt - 1_000), updated_at: iso(earlierAt - 1_000),
    rescheduled: false, old_invitee: null as string | null, new_invitee: null as string | null,
    no_show: null as { uri: string } | null, cancellation: null as SameTimeCancellation | null,
  };

  vi.setSystemTime(earlierAt);
  try {
    const h = await fixture();
    const { tenantId } = h;
    const grant = await h.t.run(async ({ db }) => {
      await db.patch("tenants", tenantId, { bookingProvider: "calendly" });
      const hostId = await db.insert("users", {
        tenantId, workosUserId: "same_time_calendly_host", email: legacyHostEmail,
        role: "closer", isActive: true, calendlyUserUri: legacyHostUri,
      });
      await db.insert("calendlyOrgMembers", {
        tenantId, calendlyUserUri: legacyHostUri, matchedUserId: hostId,
        email: legacyHostEmail, lastSyncedAt: earlierAt,
      });
      const grantId = await db.insert("tenantCalendlyConnections", {
        tenantId, connectionStatus: "connected", calendlyOrganizationUri: legacyOrgUri,
        calendlyUserUri: legacyProfileUri, calendlyAccessToken: legacyToken,
        calendlyRefreshToken: "calendly_same_time_fixture_refresh", calendlyTokenExpiresAt: now + hour,
      });

      return { hostId, grantId };
    });
    const rawId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
      tenantId, calendlyEventUri: legacyInviteeUri, eventType: "invitee.created",
      payload: JSON.stringify({
        event: "invitee.created", created_at: iso(earlierAt), payload: { ...invitee, scheduled_event: scheduledEvent },
      }),
    }))!;
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawId });
    const delivery = (await h.t.run(({ db }) => db.query("webhookDeliveries").unique()))!;
    expect(delivery).toMatchObject({ status: "applied", generation: 1, meetingId: expect.any(String) });
    vi.setSystemTime(bookedAt - hour);
    await h.t.run(async ctx => {
      await recordProviderChange(ctx, (await ctx.db.get("tenants", tenantId))!, h.adminId, "switch", { selected: "calvana" });
    });

    vi.setSystemTime(bookedAt);
    if (fromLog) {
      const first = { ...booking, conferencing: { provider: "zoom", status: "pending" } };
      const ready = { ...first, updated_at: iso(bookedAt + 1_000), conferencing: { provider: "zoom", status: "ready" } };
      const events = [
        bookingHistoryEvent(4, "booking.created", first, null),
        bookingHistoryEvent(5, "booking.updated", ready, { conferencing: first.conferencing }, "conferencing"),
      ];
      vi.setSystemTime(bookedAt + 2_000);
      stubCalvana(url => url.pathname === "/v1/events" ? page(events, "sync-tail") : page());
      await h.pull();
    } else {
      await h.receive(event(4, "booking.created"));
    }
    for (const row of (await h.state()).receipts) await h.process(row._id);
    const { receipts: [applied] } = await h.state();
    expect(applied).toMatchObject({ state: "applied", fromLog, occurredAt: bookedAt, meetingId: expect.any(String) });
    return {
      h, args: { id: booking.id, meetingId: applied.meetingId!, earlierId: delivery.meetingId!, leadId: delivery.leadId!, at },
      ...grant, earlierDealId: delivery.opportunityId!, rawId, deliveryId: delivery._id, event: scheduledEvent, invitee,
    };
  } finally {
    vi.setSystemTime(now);
  }
}

type SameTimeFixture = Awaited<ReturnType<typeof sameTimeFixture>>;

function stubSameTime(f: SameTimeFixture, onInvitee?: () => Promise<void>) {
  const respond = (body: unknown) => Response.json(body, { headers: { "X-RateLimit-Remaining": "20" } });
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe(calendlyOrigin);
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + legacyToken);
    switch (url.pathname) {
      case "/scheduled_events": {
        const status = url.searchParams.get("status");
        expect(["active", "canceled"]).toContain(status);
        expect(url.searchParams.size).toBe(6);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          organization: legacyOrgUri, user: legacyHostUri, status, count: "20",
          min_start_time: iso(f.args.at - 1_000), max_start_time: iso(f.args.at + 1_000),
        });
        const eventStatus = f.event.status === "canceled" ? "canceled" : "active";
        const collection = status === eventStatus ? [f.event] : [];
        return respond({ collection, pagination: { count: collection.length, next_page: null, next_page_token: null } });
      }
      case new URL(legacyEventUri).pathname:
        expect(url.search).toBe("");
        return respond({ resource: f.event });
      case new URL(legacyInviteeUri).pathname:
        expect(url.search).toBe("");
        await onInvitee?.();
        return respond({ resource: f.invitee });
      default:
        throw new Error("Unexpected Calendly invitation request");
    }
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function sameTimeHostState(h: Fixture) {
  const { grants, ...crm } = await legacyCancellationState(h);
  const { users, roster } = await h.t.run(async ({ db }) => ({
    users: await db.query("users").take(10),
    roster: await db.query("calendlyOrgMembers").take(10),
  }));
  return { users, roster, grants, crm };
}

it.each([
  ["a missing roster member", "active", ({ db }, _, memberId) => db.delete("calendlyOrgMembers", memberId)],
  ["an unmatched roster member", "active", ({ db }, _, memberId) =>
    db.patch("calendlyOrgMembers", memberId, { matchedUserId: undefined })],
  ["a reverse-only roster link", "active", ({ db }, f) =>
    db.patch("users", f.hostId, { calendlyUserUri: undefined })],
  ["all saved host links missing", "canceled", async ({ db }, f, memberId) => {
    await db.delete("calendlyOrgMembers", memberId);
    await db.patch("users", f.hostId, { calendlyUserUri: undefined });
    await db.patch("opportunities", f.earlierDealId, { hostCalendlyUserUri: undefined });
  }],
  ["a matching roster URI in another tenant", "active", async ({ db }, _, memberId) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Other workspace", contactEmail: "other-admin@example.org", workosOrgId: "org_other",
      status: "active", inviteExpiresAt: 0, createdBy: "test",
    });
    const matchedUserId = await db.insert("users", {
      tenantId, workosUserId: "another_tenant_host", email: legacyHostEmail,
      role: "closer", isActive: true, calendlyUserUri: legacyHostUri,
    });
    await db.patch("calendlyOrgMembers", memberId, { tenantId, matchedUserId });
  }],
  ["omitted original memberships with reciprocal links", "active", async ({ db }, f) => {
    const raw = (await db.get("rawWebhookEvents", f.rawId))!;
    const envelope: { payload: { scheduled_event: { event_memberships?: unknown } } } = JSON.parse(raw.payload);
    delete envelope.payload.scheduled_event.event_memberships;
    await db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  }],
] satisfies [
  string, "active" | "canceled", (ctx: MutationCtx, f: SameTimeFixture, memberId: Id<"calendlyOrgMembers">) => Promise<void>,
][])("Calendly invitation verifies the host with %s", async (_, status, change) => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ctx => {
    const member = (await ctx.db.query("calendlyOrgMembers").unique())!;
    await change(ctx, f, member._id);
  });
  if (status === "canceled") {
    const cancellation = { created_at: iso(now - hour) };
    f.event.status = f.invitee.status = "canceled";
    f.event.updated_at = f.invitee.updated_at = cancellation.created_at;
    f.event.cancellation = f.invitee.cancellation = cancellation;
    f.event.invitees_counter.active = 0;
  }

  const before = await sameTimeHostState(f.h);
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status, checkedAt: now });
  expect(fetch.mock.calls.map(([input]) => {
    const url = new URL(input);
    return url.searchParams.get("status") ?? url.pathname;
  })).toEqual([
    "active", ...(status === "canceled" ? ["canceled"] : []),
    new URL(legacyEventUri).pathname, new URL(legacyInviteeUri).pathname,
  ]);
  expect(await sameTimeHostState(f.h)).toEqual(before);
});

it("Calendly invitation discards provider evidence when a compatible roster link appears during the final GET", async () => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    const member = (await db.query("calendlyOrgMembers").unique())!;
    await db.delete("calendlyOrgMembers", member._id);
  });
  const before = await sameTimeHostState(f.h);
  const member = {
    tenantId: f.h.tenantId, calendlyUserUri: legacyHostUri, matchedUserId: f.hostId,
    email: legacyHostEmail, lastSyncedAt: now,
  };
  let memberId: Id<"calendlyOrgMembers"> | undefined;
  const fetch = stubSameTime(f, async () => {
    memberId = await f.h.t.run(({ db }) => db.insert("calendlyOrgMembers", member));
  });
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "changed", checkedAt: now });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await sameTimeHostState(f.h)).toEqual({
    ...before, roster: [{ ...member, _id: memberId, _creationTime: expect.any(Number) }],
  });
});

it("Calendly invitation checks the other deal after a Calvana creation and video update arrive through the event log", async () => {
  const f = await sameTimeFixture(true);
  const remote = {
    ...booking, updated_at: iso(Date.parse(booking.booked_at) + 1_000), conferencing: { provider: "zoom", status: "ready" },
  };
  const calvana = stubCalvana(url => {
    expect(url.pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(remote);
  });
  const comparison = await f.h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  expect(comparison).toMatchObject({
    linked: { id: f.args.meetingId, at: f.args.at, status: "scheduled", sameSlot: true },
    history: { applied: 2, pending: 0, held: 0, truncated: false },
    person: { id: f.args.leadId },
  });
  expect(comparison.person!.deals.flatMap(d => d.calls)).toContainEqual(expect.objectContaining({
    id: f.args.earlierId, provider: "calendly", sameTime: true, status: "scheduled",
  }));
  expect(calvana).toHaveBeenCalledTimes(1);
  const before = await legacyCancellationState(f.h);
  expect(await f.h.state()).toMatchObject({
    leads: [{ _id: f.args.leadId }],
    meetings: [
      { _id: f.args.earlierId, assignedCloserId: f.hostId, scheduledAt: f.args.at, status: "scheduled" },
      { _id: f.args.meetingId, assignedCloserId: f.h.closerId, scheduledAt: f.args.at, status: "scheduled" },
    ],
    deals: [
      { _id: f.earlierDealId, firstBookingProgramMappingStatus: "unmapped" },
      { firstBookingProgramId: f.h.programId },
    ],
    receipts: [
      { type: "booking.created", fromLog: true, state: "applied" },
      { type: "booking.updated", fromLog: true, state: "applied" },
    ],
  });
  const fetch = stubSameTime(f);
  expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args)).toEqual({ status: "active", checkedAt: now });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await legacyCancellationState(f.h)).toEqual(before);
});

it.each(["active", "canceled", "rescheduled"] as const)(
  "Calendly invitation returns the observed %s status without writing", async (status) => {
    const f = await sameTimeFixture();
    if (status !== "active") {
      const cancellation = {
        created_at: iso(now - hour), canceled_by: f.invitee.name, canceler_type: "invitee",
        reason: legacyPrivateNote,
      };
      f.event.status = f.invitee.status = "canceled";
      f.event.updated_at = f.invitee.updated_at = cancellation.created_at;
      f.event.cancellation = { ...cancellation };
      f.invitee.cancellation = cancellation;
      f.event.invitees_counter.active = 0;
      f.invitee.rescheduled = status === "rescheduled";
      f.invitee.new_invitee = f.invitee.rescheduled ? otherInviteeUri : null;
    }

    const before = await legacyCancellationState(f.h);
    const fetch = stubSameTime(f);
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args)).toEqual({
      status, checkedAt: now,
    });
    expect(fetch.mock.calls.map(([input]) => {
      const url = new URL(input);
      return url.searchParams.get("status") ?? url.pathname;
    })).toEqual([
      "active", ...(status === "active" ? [] : ["canceled"]),
      new URL(legacyEventUri).pathname, new URL(legacyInviteeUri).pathname,
    ]);
    expect(await legacyCancellationState(f.h)).toEqual(before);
  },
);

it.each([
  ["null", null],
  ["a non-array", { user: legacyHostUri }],
  ["an invalid host URI", [{ user: legacyHostUri + " " }]],
  ["empty", []],
  ["multiple", [{ user: legacyHostUri }, { user: legacyProfileUri }]],
] as const)("Calendly invitation rejects %s original memberships with reciprocal CRM links", async (_, memberships) => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    const raw = (await db.get("rawWebhookEvents", f.rawId))!;
    const envelope = JSON.parse(raw.payload);
    envelope.payload.scheduled_event.event_memberships = memberships;
    await db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "hostOriginal", checkedAt: now });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["a conflicting deal host", "hostConflict", ({ db }, f) =>
    db.patch("opportunities", f.earlierDealId, { hostCalendlyUserUri: legacyProfileUri })],
  ["a conflicting assignee host", "hostConflict", ({ db }, f) =>
    db.patch("users", f.hostId, { calendlyUserUri: legacyProfileUri })],
  ["deal and assignee hosts that agree on another account without a roster", "hostConflict", async ({ db }, f, member) => {
    await db.patch("opportunities", f.earlierDealId, { hostCalendlyUserUri: legacyProfileUri });
    await db.patch("users", f.hostId, { calendlyUserUri: legacyProfileUri });
    await db.delete("calendlyOrgMembers", member);
  }],
  ["another inactive user owns the host URI", "hostConflict", async ({ db }, f) => {
    await db.patch("users", f.hostId, { calendlyUserUri: undefined });
    await db.patch("users", f.h.closerId, { calendlyUserUri: legacyHostUri, isActive: false });
  }],
  ["the host's roster row matches a different user", "hostConflict", ({ db }, f, member) =>
    db.patch("calendlyOrgMembers", member, { matchedUserId: f.h.closerId })],
  ["the assignee's roster match points to another host", "hostConflict", ({ db }, _f, member) =>
    db.patch("calendlyOrgMembers", member, { calendlyUserUri: legacyProfileUri })],
  ["the user URI index has two matches", "hostAmbiguous", ({ db }, f) =>
    db.patch("users", f.h.closerId, { calendlyUserUri: legacyHostUri })],
  ["the roster URI index has two matches", "hostAmbiguous", async ({ db }, f) => {
    await db.insert("calendlyOrgMembers", {
      tenantId: f.h.tenantId, calendlyUserUri: legacyHostUri, email: "duplicate-host@example.org", lastSyncedAt: now,
    });
  }],
  ["the roster assignee index has two matches", "hostAmbiguous", async ({ db }, f) => {
    await db.insert("calendlyOrgMembers", {
      tenantId: f.h.tenantId, calendlyUserUri: legacyProfileUri, matchedUserId: f.hostId,
      email: "duplicate-assignee@example.org", lastSyncedAt: now,
    });
  }],
  ["the legacy invitation lacks a reciprocal roster mapping", "host", async ({ db }, f, member) => {
    const raw = (await db.get("rawWebhookEvents", f.rawId))!;
    const envelope = JSON.parse(raw.payload);
    delete envelope.payload.scheduled_event.event_memberships;
    await db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
    await db.delete("calendlyOrgMembers", member);
  }],
  ["the assignee is pending", "host", ({ db }, f) =>
    db.patch("users", f.hostId, { invitationStatus: "pending" })],
  ["the host records exhaust the shared byte budget", "limit", async ({ db }, f, member) => {
    // Each document fits individually. The assignee and roster row are each read twice.
    const padding = "x".repeat(560 * 1024);
    await db.patch("users", f.hostId, { fullName: padding });
    await db.patch("calendlyOrgMembers", member, { name: padding });
  }],
] satisfies [string, string, (ctx: MutationCtx, f: SameTimeFixture, member: Id<"calendlyOrgMembers">) => Promise<void>][])(
  "Calendly invitation is unverified when %s", async (_, reason, change) => {
    const f = await sameTimeFixture();
    await f.h.t.run(async (ctx) => {
      const member = (await ctx.db.query("calendlyOrgMembers").unique())!;
      await change(ctx, f, member._id);
    });
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", reason, checkedAt: now });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["the receipt is missing", "receiptMissing", ({ db }, f) => db.delete("webhookDeliveries", f.deliveryId)],
  ["the receipt is indexed only by invitee", "invitation", ({ db }, f) =>
    db.patch("webhookDeliveries", f.deliveryId, { eventUri: undefined })],
  ["the receipt is indexed only by event", "invitation", ({ db }, f) =>
    db.patch("webhookDeliveries", f.deliveryId, { inviteeUri: otherInviteeUri })],
  ["the receipt is duplicated", "limit", async ({ db }, f) => {
    const { _id, _creationTime, ...receipt } = (await db.get("webhookDeliveries", f.deliveryId))!;
    await db.insert("webhookDeliveries", receipt);
  }],
  ["the original body is missing", "bodyMissing", ({ db }, f) => db.delete("rawWebhookEvents", f.rawId)],
  ["the original body is unprocessed", "invitation", ({ db }, f) =>
    db.patch("rawWebhookEvents", f.rawId, { processed: false })],
  ["the original body is duplicated", "limit", async ({ db }, f) => {
    const { _id, _creationTime, ...raw } = (await db.get("rawWebhookEvents", f.rawId))!;
    await db.insert("rawWebhookEvents", raw);
  }],
  ["the receipt has no sink at generation one", "invitation", ({ db }, f) =>
    db.patch("webhookDeliveries", f.deliveryId, { leadId: undefined, opportunityId: undefined })],
  ["the generation one meeting uses processing time", "invitation", async ({ db }, f) => {
    const receipt = (await db.get("webhookDeliveries", f.deliveryId))!;
    await db.patch("meetings", f.args.earlierId, { createdAt: receipt.occurredAt + 2_000 });
  }],
  ["the adopted meeting predates its own invitation", "invitation", async ({ db }, f) => {
    const receipt = (await db.get("webhookDeliveries", f.deliveryId))!;
    await db.patch("webhookDeliveries", receipt._id, { generation: 0 });
    await db.patch("meetings", f.args.earlierId, { createdAt: receipt.occurredAt - 1 });
  }],
  ["the receipt names the other deal at generation zero", "invitation", async ({ db }, f) => {
    const current = (await db.get("meetings", f.args.meetingId))!;
    await db.patch("webhookDeliveries", f.deliveryId, { generation: 0, opportunityId: current.opportunityId });
  }],
] satisfies [string, string, (ctx: MutationCtx, f: SameTimeFixture) => Promise<void>][])(
  "Calendly invitation is unverified without an exact applied original when %s", async (_, reason, change) => {
    const f = await sameTimeFixture();
    await f.h.t.run((ctx) => change(ctx, f));
    const before = await legacyCancellationState(f.h);
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", reason, checkedAt: expect.any(Number) });
    expect(fetch).not.toHaveBeenCalled();
    expect(await legacyCancellationState(f.h)).toEqual(before);
  },
);

it.each([
  ["a contradictory email", { email: "other-invitee@example.org" }],
  ["a conflicting parent event", { event: otherEventUri }],
  ["a predecessor", { old_invitee: otherInviteeUri }],
] as const)("Calendly invitation is unverified when its retained body has %s", async (_, change) => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    const raw = (await db.get("rawWebhookEvents", f.rawId))!;
    const envelope: { payload: Record<string, unknown> } = JSON.parse(raw.payload);
    Object.assign(envelope.payload, change);
    await db.patch("rawWebhookEvents", raw._id, { payload: JSON.stringify(envelope) });
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "invitation", checkedAt: expect.any(Number) });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(["before the switch", "at the switch", "reviewed import", "missing receipt"] as const)(
  "Calendly invitation needs a live Calvana creation (%s)", async scenario => {
    const f = await sameTimeFixture();
    await f.h.t.run(async ({ db }) => {
      const row = (await db.query("calvanaReceipts").unique())!;
      if (scenario === "missing receipt") {
        await db.delete("calvanaReceipts", row._id);
      } else if (scenario === "reviewed import") {
        await db.patch("calvanaReceipts", row._id, {
          reviewedBy: f.h.adminId, reviewedAt: now, proposal: { requiresOwner: false, setupVersion: 1 },
        });
      } else {
        const change = (await db.query("bookingProviderChanges").unique())!;
        await db.patch("bookingProviderChanges", change._id, {
          changedAt: row.occurredAt + (scenario === "before the switch" ? 1 : 0),
        });
      }
    });
    const fetch = stubSameTime(f);
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .toEqual({ status: "unverified", reason: "calvana", checkedAt: now });
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, { ...f.args, earlierId: f.args.meetingId }))
      .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: now });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("Calendly invitation verifies the earlier booking for a converted person", async () => {
  const f = await sameTimeFixture();
  await f.h.t.run(({ db }) => db.patch("leads", f.args.leadId, { status: "converted" }));
  const before = await legacyCancellationState(f.h);
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "active", checkedAt: now });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await legacyCancellationState(f.h)).toEqual(before);
});

it.each([2_000, day, day + 2_000])("Calendly invitation verifies a generation zero adoption processed %i ms later", async lag => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ctx => {
    const raw = (await ctx.db.get("rawWebhookEvents", f.rawId))!;
    await ctx.db.delete("webhookDeliveries", f.deliveryId);
    await ctx.db.patch("meetings", f.args.earlierId, { createdAt: raw.receivedAt + lag });
    const adopted = await adoptRawDelivery(ctx, raw);
    expect(adopted).toMatchObject({ generation: 0, status: "applied", meetingId: f.args.earlierId });
    expect(adopted.opportunityId).toBeUndefined();
    expect(adopted.leadId).toBeUndefined();
  });
  const before = await legacyCancellationState(f.h);
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "active", checkedAt: expect.any(Number) });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await legacyCancellationState(f.h)).toEqual(before);
});

it("Calendly invitation requires an authenticated Booking admin and approved setup", async () => {
  const f = await sameTimeFixture();
  const { h, args } = f;
  const fetch = stubSameTime(f);
  const action = api.calvana.legacyCalendly.checkSameTime;
  await expect(h.t.action(action, args)).rejects.toThrow(/not authenticated/i);
  await expect(h.closer.action(action, args)).rejects.toThrow(/insufficient permissions/i);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { approvedAt: undefined }));
  await expect(h.admin.action(action, args)).rejects.toThrow(/calvana connection.*setup/i);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["the booking ID", async ({ args }) => ({ id: args.id + "_different" })],
  ["the Calvana meeting ID", async ({ args }) => ({ meetingId: args.earlierId })],
  ["the Calendly meeting ID", async ({ args }) => ({ earlierId: args.meetingId })],
  ["the person ID", async ({ h }) => ({ leadId: await seedPerson(h, "another-person@example.org") })],
  ["the scheduled time by one millisecond", async ({ args }) => ({ at: args.at + 1 })],
] satisfies [string, (f: SameTimeFixture) => Promise<Partial<SameTimeFixture["args"]>>][])(
  "Calendly invitation is unverified when the selection disagrees on %s", async (_, select) => {
    const f = await sameTimeFixture();
    const args = { ...f.args, ...await select(f) };
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, args))
      .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: expect.any(Number) });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("Calendly invitation is unverified when the earlier meeting points outside the tenant", async () => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Other workspace", contactEmail: "other-admin@example.org", workosOrgId: "org_other",
      status: "active", inviteExpiresAt: 0, createdBy: "test",
    });
    await db.patch("opportunities", f.earlierDealId, { tenantId });
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: expect.any(Number) });
  expect(fetch).not.toHaveBeenCalled();
});

it("Calendly invitation is unverified when two earlier Calendly meetings share the slot", async () => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    const { args, hostId } = f;
    const { tenantId } = f.h;
    const { createdAt } = (await db.get("meetings", args.earlierId))!;
    const opportunityId = await db.insert("opportunities", {
      tenantId, leadId: args.leadId, assignedCloserId: hostId, calendlyEventUri: otherEventUri,
      stage: "booked", outcome: "open", source: "calendly",
      createdAt: createdAt - hour, updatedAt: createdAt - hour,
    });
    await db.insert("meetings", {
      tenantId, opportunityId, assignedCloserId: hostId, bookingProvider: "calendly",
      calendlyEventUri: otherEventUri, calendlyInviteeUri: otherInviteeUri, status: "scheduled",
      scheduledAt: args.at, durationMinutes: 60, createdAt: createdAt - hour,
    });
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: expect.any(Number) });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["a duplicate Calvana object", async ({ db }, f) => {
    const { _id, _creationTime, ...object } = (await db.query("calvanaObjects")
      .withIndex("by_tenantId_and_subjectId", q => q.eq("tenantId", f.h.tenantId).eq("subjectId", f.args.id)).unique())!;
    await db.insert("calvanaObjects", object);
  }],
  ["a duplicate linked meeting", async ({ db }, f) => {
    const { _id, _creationTime, ...meeting } = (await db.get("meetings", f.args.meetingId))!;
    await db.insert("meetings", { ...meeting, scheduledAt: f.args.at + hour });
  }],
  ["two Calvana meetings and a missing Calendly grant", async ({ db }, f) => {
    await db.patch("meetings", f.args.earlierId, {
      bookingProvider: "calvana", calvanaBookingId: "bkg_earlier", calendlyEventUri: undefined, calendlyInviteeUri: undefined,
    });
    await db.delete("tenantCalendlyConnections", f.grantId);
  }],
] satisfies [string, (ctx: MutationCtx, f: SameTimeFixture) => Promise<void>][])(
  "Calendly invitation returns only the selection reason for %s", async (_, change) => {
    const f = await sameTimeFixture();
    await f.h.t.run(ctx => change(ctx, f));
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: now });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("Calendly invitation returns only the selection reason when the slot scan is capped", async () => {
  const f = await sameTimeFixture();
  const { tenantId } = f.h;
  const leadId = await seedPerson(f.h, "unrelated-slot-person@example.org");
  await f.h.t.run(async ({ db }) => {
    const opportunityId = await db.insert("opportunities", {
      tenantId, leadId, assignedCloserId: f.hostId, stage: "booked", outcome: "open", source: "calendly",
      createdAt: now, updatedAt: now,
    });
    for (let i = 0; i < 63; i++) {
      await db.insert("meetings", {
        tenantId, opportunityId, assignedCloserId: f.hostId, status: "scheduled", scheduledAt: f.args.at,
        durationMinutes: 60, createdAt: now,
      });
    }
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: now });
  expect(fetch).not.toHaveBeenCalled();
});

it("Calendly invitation discloses an unresolved command only for the exact pair", async () => {
  const f = await sameTimeFixture();
  const { tenantId, adminId } = f.h;
  const lock = await sha256Hex(tenantId + ":" + f.args.id);
  await f.h.t.run(({ db }) => db.insert("bookingCommands", {
    tenantId, userId: adminId, provider: "calvana", requestId: "cancel", key: "key", fingerprint: "test",
    version: 1, generation: 1, operation: "cancel", providerBookingId: f.args.id, meetingId: f.args.meetingId,
    expectedRevision: 4, lock, state: "uncertain", createdAt: now, updatedAt: now,
  }));
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason: "command", checkedAt: now });
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, { ...f.args, earlierId: f.args.meetingId }))
    .resolves.toEqual({ status: "unverified", reason: "selection", checkedAt: now });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["an unusable CRM email", "contact", ({ db }, f) =>
    db.patch("leads", f.args.leadId, { email: "email@gmail.com" })],
  ["a conflicting earlier deal", "record", ({ db }, f) =>
    db.patch("opportunities", f.earlierDealId, { calendlyEventUri: otherEventUri })],
  ["a stored cancellation fact", "fact", (ctx, f) => recordBookingFact(ctx, {
    tenantId: f.h.tenantId, eventUri: legacyEventUri, inviteeUri: legacyInviteeUri,
    eventType: "invitee.canceled", occurredAt: now, payload: {},
  })],
  ["an inactive host", "host", ({ db }, f) => db.patch("users", f.hostId, { isActive: false })],
] satisfies [string, string, (ctx: MutationCtx, f: SameTimeFixture) => Promise<void>][])(
  "Calendly invitation explains %s before reading Calendly", async (_, reason, change) => {
    const f = await sameTimeFixture();
    await f.h.t.run(ctx => change(ctx, f));
    const before = await legacyCancellationState(f.h);
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", reason, checkedAt: now });
    expect(fetch).not.toHaveBeenCalled();
    expect(await legacyCancellationState(f.h)).toEqual(before);
  },
);

it.each(["missing", "expiring within the request budget"] as const)(
  "Calendly invitation makes no request when its grant is %s", async (grant) => {
    const f = await sameTimeFixture();
    await f.h.t.run(({ db }) => grant === "missing"
      ? db.delete("tenantCalendlyConnections", f.grantId)
      : db.patch("tenantCalendlyConnections", f.grantId, { calendlyTokenExpiresAt: now + 12_000 }));
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", reason: "grant", checkedAt: expect.any(Number) });
    expect(fetch).not.toHaveBeenCalled();
  },
);

async function seedSameTimeSuccessor(
  f: SameTimeFixture, status: "queued" | "blocked" | "failed" | "ignored", previous = legacyInviteeUri,
) {
  await f.h.t.run(async ({ db }) => {
    const createdAt = iso(now);
    const eventType = "invitee.created";
    const processed = status === "ignored";
    const reason = processed ? "non_closer_host_untracked_reschedule" : undefined;
    const raw = {
      tenantId: f.h.tenantId, calendlyEventUri: otherInviteeUri, eventType, processed,
      occurredAt: now, receivedAt: now, processingReason: reason,
      payload: JSON.stringify({
        event: eventType, created_at: createdAt,
        payload: {
          ...f.invitee, uri: otherInviteeUri, event: otherEventUri,
          old_invitee: previous, created_at: createdAt,
          scheduled_event: {
            ...f.event, uri: otherEventUri, created_at: createdAt, updated_at: createdAt,
            start_time: iso(f.args.at + hour), end_time: iso(f.args.at + 2 * hour),
          },
        },
      }),
    };
    const { key, eventUri, occurredAt } = await deliveryMetadata(raw);
    const rawEventId = await db.insert("rawWebhookEvents", raw);
    await db.insert("webhookDeliveries", {
      tenantId: f.h.tenantId, inviteeUri: otherInviteeUri, eventType, key, eventUri,
      occurredAt, receivedAt: now, rawEventId, status, generation: 1, reason,
      processedAt: processed ? now : undefined,
    });
  });
}

it.each(["queued", "blocked", "failed", "malformed"] as const)(
  "Calendly invitation is unverified before any request with a %s reverse successor", async (status) => {
    const f = await sameTimeFixture();
    if (status === "malformed") await seedSameTimeSuccessor(f, "queued", legacyInviteeUri + " ");
    else await seedSameTimeSuccessor(f, status);
    const fetch = stubSameTime(f);
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args)).resolves.toEqual({
      status: "unverified", reason: status === "malformed" ? "pendingIncomplete" : "pendingConflict",
      checkedAt: expect.any(Number),
    });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  ["an unmatched raw body", 1, "pendingIncomplete"],
  ["more than 48 raw bodies", 49, "pendingLimit"],
] as const)("Calendly invitation stops a tenant-wide pending scan with %s", async (_, count, reason) => {
  const f = await sameTimeFixture();
  await f.h.t.run(async ({ db }) => {
    for (let i = 0; i < count; i++) {
      await db.insert("rawWebhookEvents", {
        tenantId: f.h.tenantId, calendlyEventUri: otherInviteeUri, eventType: "invitee.created",
        payload: "{}", processed: false, receivedAt: now + i,
      });
    }
  });
  const fetch = stubSameTime(f);
  await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .resolves.toEqual({ status: "unverified", reason, checkedAt: now });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["a change to Calvana approval", (f) => f.h.t.run(({ db }) =>
    db.patch("calvanaConnections", f.h.connectionId, { approvedAt: undefined }))],
  ["a grant refresh", (f) => f.h.t.run(({ db }) => db.patch("tenantCalendlyConnections", f.grantId, {
    calendlyAccessToken: "calendly_rotated_fixture_token", lastTokenRefreshAt: now,
  }))],
  ["a cancellation fact", (f) => f.h.t.run((ctx) => recordBookingFact(ctx, {
    tenantId: f.h.tenantId, eventUri: legacyEventUri, inviteeUri: legacyInviteeUri,
    eventType: "invitee.canceled", occurredAt: now, payload: {},
  }))],
  ["an already ignored reverse successor", (f) => seedSameTimeSuccessor(f, "ignored")],
] satisfies [string, (f: SameTimeFixture) => Promise<void>][])(
  "Calendly invitation discards provider evidence after %s arrives during the final read", async (_, change) => {
    const f = await sameTimeFixture();
    let afterChange: Awaited<ReturnType<typeof legacyCancellationState>> | undefined;
    const fetch = stubSameTime(f, async () => {
      await change(f);
      afterChange = await legacyCancellationState(f.h);
    });
    await expect(f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .resolves.toEqual({ status: "unverified", checkedAt: expect.any(Number), reason: "changed" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(afterChange).toBeDefined();
    expect(await legacyCancellationState(f.h)).toEqual(afterChange);
  },
);

it.each([["succeeds", true], ["fails", true], ["succeeds", false], ["fails", false]] as const)(
  "Calendly invitation rejects revoked Booking access when the final read %s and approval is %s", async (response, approved) => {
    const f = await sameTimeFixture();
    const { h } = f;
    const before = await legacyCancellationState(h);
    const fetch = stubSameTime(f, async () => {
      await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
      if (!approved) await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { approvedAt: undefined }));
      if (response === "fails") throw new Error("Private Calendly provider failure");
    });
    await expect(h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .rejects.toThrow(/insufficient permissions/i);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(await legacyCancellationState(h)).toEqual(before);
  },
);

it.each([
  ["email", { email: "different@example.org" }, "disagreement"],
  ["event", { event: otherEventUri }, "disagreement"],
  ["no-show", { no_show: { uri: "unrelated" } }, "invitee"],
  ["creation after Calvana", { created_at: booking.booked_at }, "disagreement"],
  ["creation after the CRM record", { created_at: iso(Date.parse(booking.booked_at) - hour) }, "disagreement"],
  ["move without cancellation", { rescheduled: true, new_invitee: otherInviteeUri }, "disagreement"],
] as const)("Calendly invitation rejects a conflicting provider %s", async (_, fields, reason) => {
  const f = await sameTimeFixture();
  Object.assign(f.invitee, fields);
  const fetch = stubSameTime(f);
  expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .toEqual({ status: "unverified", checkedAt: now, reason });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([
  [true, null], [true, legacyInviteeUri], [true, otherInviteeUri + "?private=yes"],
  [true, "https://example.org/invitees/test"], [false, otherInviteeUri],
] as const)("Calendly invitation requires consistent reschedule links (%s, %s)", async (rescheduled, new_invitee) => {
  const f = await sameTimeFixture();
  const cancellation = { created_at: iso(now - hour) };
  Object.assign(f.event, { status: "canceled", cancellation });
  f.event.invitees_counter.active = 0;
  Object.assign(f.invitee, { status: "canceled", rescheduled, new_invitee, cancellation });
  const fetch = stubSameTime(f);
  expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .toEqual({ status: "unverified", checkedAt: now, reason: "disagreement" });
  expect(fetch).toHaveBeenCalledTimes(4);
});

it.each([
  ["quota", "quota"],
  ["truncated", "listing"],
  ["wrong host", "disagreement"],
  ["duplicate", "listing"],
  ["invalid listed event", "listing"],
  ["401", "access"],
  ["403", "access"],
  ["404", "unavailable"],
  ["429", "quota"],
  ["503", "unavailable"],
  ["too large", "listing"],
] as const)(
  "Calendly invitation stops at the organization listing on %s", async (scenario, reason) => {
    const f = await sameTimeFixture();
    const fetch = stubSameTime(f);
    if (scenario === "wrong host") f.event.event_memberships[0].user = legacyProfileUri;
    if (scenario === "invalid listed event") f.event.event_memberships = [];
    if (scenario === "too large") fetch.mockResolvedValueOnce(new Response(" ".repeat(512 * 1024 + 1)));
    else if (Number(scenario)) fetch.mockResolvedValueOnce(new Response(legacyPrivateNote, { status: Number(scenario) }));
    else {
      const collection = scenario === "duplicate" ? [f.event, f.event] : [f.event];
      fetch.mockResolvedValueOnce(Response.json({
        collection, pagination: { count: collection.length, next_page: scenario === "truncated" ? "next" : null },
      }, { headers: { "X-RateLimit-Remaining": scenario === "quota" ? "5" : "20" } }));
    }
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .toEqual({ status: "unverified", checkedAt: now, reason });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["a null listing", 1, "listing", () => Response.json(null)],
  ["malformed JSON", 1, "listing", () => new Response(legacyPrivateNote)],
  ["invalid UTF-8", 1, "listing", () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode('{"collection":[],"pagination":{"count":0,"next_page":null},"note":"');
    const suffix = encoder.encode('"}');
    return new Response(new Uint8Array([...prefix, 0xff, ...suffix]));
  }],
  ["a transport error", 1, "unavailable", () => { throw new TypeError(legacyPrivateNote); }],
  ["a null event envelope", 2, "event", () => Response.json(null)],
  ["a missing exact event", 2, "missing", () => new Response(legacyPrivateNote, { status: 404 })],
  ["an invalid invitee envelope", 3, "invitee", () => Response.json({ resource: null })],
  ["a missing exact invitee", 3, "missing", () => new Response(legacyPrivateNote, { status: 404 })],
] as const)(
  "Calendly invitation returns a fixed reason for %s", async (_, call, reason, response) => {
    const f = await sameTimeFixture();
    const fetch = stubSameTime(f);
    const normalResponse = fetch.getMockImplementation()!;
    for (let i = 1; i < call; i++) fetch.mockImplementationOnce(normalResponse);
    fetch.mockImplementationOnce(async () => response());
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .toEqual({ status: "unverified", checkedAt: now, reason });
    expect(fetch).toHaveBeenCalledTimes(call);
  },
);

it("Calendly invitation reports a miss only after both complete listings", async () => {
  const f = await sameTimeFixture();
  f.event.uri = otherEventUri;
  const fetch = stubSameTime(f);
  expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .toEqual({ status: "unverified", checkedAt: now, reason: "notListed" });
  expect(fetch.mock.calls.map(([input]) => new URL(input).searchParams.get("status"))).toEqual(["active", "canceled"]);
});

it("Calendly invitation rejects an event that changed between the list and the exact read", async () => {
  const f = await sameTimeFixture();
  const fetch = stubSameTime(f);
  fetch.mockResolvedValueOnce(Response.json({ collection: [f.event], pagination: { count: 1, next_page: null } }));
  f.event.start_time = iso(f.args.at + 1);
  expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
    .toEqual({ status: "unverified", checkedAt: now, reason: "disagreement" });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(["applied replacement", "replacement during adoption", "malformed predecessor", "over budget", "separate call"] as const)(
  "Calendly invitation checks later calls on other deals with one shared budget (%s)", async scenario => {
    const f = await sameTimeFixture();
    const tenantId = f.h.tenantId;
    const leadId = f.args.leadId;
    await f.h.t.run(async ({ db }) => {
      const count = scenario === "over budget" ? 5 : 1;
      let createdAt = now;
      if (scenario === "replacement during adoption") {
        const receipt = (await db.get("webhookDeliveries", f.deliveryId))!;
        await db.patch("webhookDeliveries", receipt._id, { generation: 0 });
        await db.patch("meetings", f.args.earlierId, { createdAt: receipt.occurredAt + 2_000 });
        createdAt = receipt.occurredAt + 1_000;
      }
      for (let i = 0; i < count; i++) {
        const eventUri = otherEventUri.slice(0, -1) + i;
        const inviteeUri = otherInviteeUri.replace(otherEventUri, eventUri);
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId, assignedCloserId: f.hostId, source: "calendly", stage: "booked", outcome: "open",
          createdAt, updatedAt: now,
        });
        const meetingId = await db.insert("meetings", {
          tenantId, opportunityId, assignedCloserId: f.hostId, calendlyEventUri: eventUri, calendlyInviteeUri: inviteeUri,
          status: "scheduled", scheduledAt: f.args.at + (i + 1) * hour, durationMinutes: 60, createdAt,
        });
        const raw = {
          tenantId, eventType: "invitee.created", calendlyEventUri: inviteeUri, receivedAt: createdAt, processed: true,
          payload: JSON.stringify({
            event: "invitee.created", created_at: iso(createdAt), payload: {
              uri: inviteeUri, event: eventUri, scheduled_event: { uri: eventUri },
              old_invitee: scenario === "applied replacement" || scenario === "replacement during adoption" ? legacyInviteeUri :
                scenario === "malformed predecessor" ? legacyInviteeUri + " " : null,
              notes: scenario === "over budget" ? "a".repeat(460 * 1024) : "",
            },
          }),
        };
        const { key } = await deliveryMetadata(raw);
        const rawEventId = await db.insert("rawWebhookEvents", raw);
        await db.insert("webhookDeliveries", {
          tenantId, eventType: raw.eventType, key, inviteeUri, eventUri, generation: 1, status: "applied",
          rawEventId, occurredAt: createdAt, receivedAt: createdAt, meetingId, opportunityId, leadId,
        });
      }
    });
    const fetch = stubSameTime(f);
    const separate = scenario === "separate call";
    const expected = separate ? { status: "active", checkedAt: now }
      : { status: "unverified", reason: scenario === "over budget" ? "limit" : "related", checkedAt: now };
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args)).toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(separate ? 3 : 0);
  },
);

it.each([
  ["sending", "succeeds"], ["uncertain", "succeeds"], ["sent", "succeeds"], ["sending", "fails"],
] as const)(
  "Calendly invitation discards the result if a staff cancellation is %s and the final provider read %s", async (state, response) => {
    const f = await sameTimeFixture();
    const { tenantId, adminId } = f.h;
    const lock = await sha256Hex(tenantId + ":" + f.args.id);
    let reserved = false;
    const fetch = stubSameTime(f, async () => {
      await f.h.t.run(({ db }) => db.insert("bookingCommands", {
        tenantId, userId: adminId, provider: "calvana", requestId: "cancel", key: "key", fingerprint: "test",
        version: 1, generation: 1, operation: "cancel", providerBookingId: f.args.id, meetingId: f.args.meetingId,
        expectedRevision: 4, lock, state, createdAt: now, updatedAt: now,
      }));
      reserved = true;
      if (response === "fails") throw new Error(legacyPrivateNote);
    });
    expect(await f.h.admin.action(api.calvana.legacyCalendly.checkSameTime, f.args))
      .toEqual({ status: "unverified", checkedAt: now, reason: "changed" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(reserved).toBe(true);
  },
);

it("recovers a verified legacy cancellation only by explicit review and fresh confirmation", async () => {
  const f = await legacyCancellationFixture();
  const { h, remote, leadId, prior, providerCanceledAt } = f;
  const { lookup, applyReviewed } = api.calvana.bookingCheck;
  const { calvana, calendly } = stubLegacyCancellation(f);
  const id = remote.id;
  const input = { id, reviewLegacyCancellation: true };
  const before = await legacyCancellationState(h);
  expect(before.deals).toMatchObject([{ _id: prior.dealId, stage: "closed", outcome: "lost" }]);
  expect(before.meetings).toMatchObject([{ opportunityId: prior.dealId, status: "canceled", canceledAt: prior.canceledAt }]);
  expect(before.facts).toMatchObject([{ eventUri: otherEventUri, inviteeUri: otherInviteeUri }]);
  await expect(h.closer.action(lookup, input)).rejects.toThrow(/permissions/i);
  expect(calvana).not.toHaveBeenCalled();
  const comparison = await h.admin.action(lookup, { id });
  expect(comparison.recovery).toBeUndefined();
  expect(comparison.recoveryIssue).toEqual(expect.any(String));
  expect(calendly).not.toHaveBeenCalled();

  const checked = await h.admin.action(lookup, input);
  expect(checked, checked.recoveryIssue).toMatchObject({
    person: { id: leadId },
    recovery: { key: expect.any(String), target: "new", prior: { ...prior, providerCanceledAt } },
  });
  const evidenceReads = ["/scheduled_events", new URL(legacyEventUri).pathname, new URL(legacyInviteeUri).pathname];
  expect(calendly.mock.calls.map(([url]) => url.pathname)).toEqual(expect.arrayContaining(evidenceReads));
  const publicResponse = JSON.stringify(checked);
  for (const privateValue of [legacyEventUri, legacyInviteeUri, legacyHostUri, legacyOrgUri,
    legacyProfileUri, legacyToken, legacyPrivateNote, legacyHostEmail]) {
    expect(publicResponse).not.toContain(privateValue);
  }
  expect(await legacyCancellationState(h)).toEqual(before);

  const approval = { id, key: checked.recovery!.key };
  const clientEvidence = { ...approval, providerCanceledAt };
  calvana.mockClear();
  calendly.mockClear();
  await expect(h.admin.action(applyReviewed, clientEvidence)).rejects.toThrow(/unexpected field.*providerCanceledAt/i);
  await expect(h.closer.action(applyReviewed, approval)).rejects.toThrow(/permissions/i);
  expect(calendly).not.toHaveBeenCalled();
  expect(calvana).not.toHaveBeenCalled();
  const applied = await h.admin.action(applyReviewed, approval);
  expect(applied, applied.issue).toMatchObject({ imported: true, meetingId: expect.any(String) });
  expect(calendly.mock.calls.map(([url]) => url.pathname)).toEqual(expect.arrayContaining(evidenceReads));
  expect(calvana.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(
    expect.arrayContaining([`/v1/bookings/${id}`, "/v1/bookings"]),
  );
  expect(calendly.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...calvana.mock.invocationCallOrder.slice(0, -1)));
  expect(calvana.mock.invocationCallOrder.at(-1)).toBeGreaterThan(Math.max(...calendly.mock.invocationCallOrder));
  const after = await legacyCancellationState(h);
  expect(after.deals).toEqual([...before.deals, expect.objectContaining({
    leadId, source: "calvana", stage: "booked", outcome: "open", firstMeetingId: applied.meetingId,
  })]);
  const newDeal = after.deals[1];
  expect(after.meetings).toEqual([...before.meetings, expect.objectContaining({
    _id: applied.meetingId, opportunityId: newDeal._id, calvanaBookingId: id, assignedCloserId: h.closerId,
  })]);
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    role: "closer", opportunityId: newDeal._id, meetingId: applied.meetingId,
    source: { kind: "booking_closer", userId: h.closerId },
  })]);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.leads).toHaveLength(1);
  for (const field of ["_id", "email", "phone", "fullName", "customFields", "customFieldLabels"] as const)
    expect(after.leads[0][field]).toEqual(before.leads[0][field]);
  for (const field of ["facts", "deliveries", "rawEvents", "grants", "outgoingJobs", "commands"] as const)
    expect(after[field]).toEqual(before[field]);
  await expect(h.admin.action(applyReviewed, approval)).resolves.toMatchObject({ imported: false });
  expect(await legacyCancellationState(h)).toEqual(after);
});

it.each([
  "no grant",
  "an expiring grant",
  "no host mapping",
  "duplicate host mapping",
  "no newer tenant fact",
  "fact reuses the invitee on another event",
  "an unprocessed replacement",
  "a blocked creation with malformed predecessor evidence",
  "a missing raw body for a queued creation",
  "a retained cancellation with no compact receipt",
  "a different invitee at the same event without a receipt",
  "a retained no-show without a receipt",
  "an unadopted replacement without a receipt",
  "a different original host on the earlier deal",
  "an inactive closer",
  "a deleted closer",
  "a foreign invitee URL",
  "delivery names another invitee on the event",
] as const)("withholds legacy cancellation recovery when local evidence has %s", async (scenario) => {
  const f = await legacyCancellationFixture();
  const { h, remote, prior, grantId } = f;
  await h.t.run(async ({ db }) => {
    if (scenario === "no grant") {
      await db.delete("tenantCalendlyConnections", grantId);
    } else if (scenario === "an expiring grant") {
      await db.patch("tenantCalendlyConnections", grantId, { calendlyTokenExpiresAt: now + 5_000 });
    } else if (scenario === "no host mapping" || scenario === "duplicate host mapping") {
      const member = (await db.query("calendlyOrgMembers").unique())!;
      if (scenario === "no host mapping") {
        await db.delete("calendlyOrgMembers", member._id);
      } else {
        await db.insert("calendlyOrgMembers", {
          tenantId: h.tenantId, calendlyUserUri: legacyProfileUri, matchedUserId: member.matchedUserId,
          email: "another-host@example.com", lastSyncedAt: now,
        });
      }
    } else if (scenario === "no newer tenant fact") {
      await db.delete("calendlyBookingFacts", (await db.query("calendlyBookingFacts").unique())!._id);
    } else if (scenario === "fact reuses the invitee on another event") {
      await db.insert("calendlyBookingFacts", {
        tenantId: h.tenantId, eventUri: otherEventUri, inviteeUri: legacyInviteeUri, canceledAt: prior.lostAt,
      });
    } else if (scenario === "an unprocessed replacement" || scenario === "a missing raw body for a queued creation" ||
        scenario === "a blocked creation with malformed predecessor evidence") {
      const eventType = "invitee.created";
      const payload = { uri: otherInviteeUri, event: otherEventUri, scheduled_event: { uri: otherEventUri },
        old_invitee: scenario === "an unprocessed replacement" ? legacyInviteeUri : { uri: legacyInviteeUri } };
      const rawEventId = await db.insert("rawWebhookEvents", {
        tenantId: h.tenantId, calendlyEventUri: otherInviteeUri, eventType,
        payload: JSON.stringify({ event: eventType, payload }), processed: false, receivedAt: now,
      });
      await db.insert("webhookDeliveries", {
        tenantId: h.tenantId, eventUri: otherEventUri, inviteeUri: otherInviteeUri, key: "replacement",
        eventType, rawEventId, occurredAt: prior.lostAt, receivedAt: now,
        status: scenario.includes("blocked") ? "blocked" : "queued", generation: 1,
      });
      if (scenario.includes("missing")) await db.delete("rawWebhookEvents", rawEventId);
    } else if (scenario === "a different original host on the earlier deal") {
      await db.patch("opportunities", prior.dealId, { hostCalendlyUserUri: legacyProfileUri });
    } else if (scenario === "an unadopted replacement without a receipt") {
      const payload = { uri: otherInviteeUri, event: otherEventUri, scheduled_event: { uri: otherEventUri },
        old_invitee: legacyInviteeUri };
      await db.insert("rawWebhookEvents", {
        tenantId: h.tenantId, calendlyEventUri: otherInviteeUri, eventType: "invitee.created",
        payload: JSON.stringify({ event: "invitee.created", payload }), processed: false, receivedAt: now,
      });
    } else if (scenario === "a retained cancellation with no compact receipt" ||
        scenario === "a different invitee at the same event without a receipt" ||
        scenario === "a retained no-show without a receipt") {
      await db.insert("rawWebhookEvents", {
        tenantId: h.tenantId,
        calendlyEventUri: scenario.includes("different") ? otherInviteeUri.replace(otherEventUri, legacyEventUri) : legacyInviteeUri,
        eventType: scenario.includes("no-show") ? "invitee_no_show.created" : "invitee.canceled",
        payload: "{}", processed: false, receivedAt: now,
      });
    } else if (scenario === "an inactive closer" || scenario === "a deleted closer") {
      const call = (await db.query("meetings").unique())!;
      await db.patch("users", call.assignedCloserId, scenario === "an inactive closer" ? { isActive: false } : { deletedAt: now });
    } else if (scenario === "a foreign invitee URL") {
      const call = (await db.query("meetings").unique())!;
      await db.patch("meetings", call._id, { calendlyInviteeUri: otherInviteeUri });
    } else {
      const eventType = "invitee.canceled";
      const inviteeUri = legacyEventUri + "/invitees/6d369c71-1190-450d-89eb-64fb6a952ab2";
      const rawEventId = await db.insert("rawWebhookEvents", {
        tenantId: h.tenantId, calendlyEventUri: legacyEventUri, eventType, payload: "{}", processed: true,
        occurredAt: prior.lostAt, receivedAt: now,
      });
      await db.insert("webhookDeliveries", {
        tenantId: h.tenantId, eventUri: legacyEventUri, inviteeUri, key: eventType + ":" + inviteeUri,
        eventType, rawEventId, occurredAt: prior.lostAt, receivedAt: now, status: "ignored", generation: 1,
      });
      await db.delete("rawWebhookEvents", rawEventId);
    }
  });
  const { calendly } = stubLegacyCancellation(f);
  const before = await legacyCancellationState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id, reviewLegacyCancellation: true });
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toEqual(expect.any(String));
  expect(calendly).not.toHaveBeenCalled();
  expect(await legacyCancellationState(h)).toEqual(before);
});

it.each([
  ["the event is absent from the organization", undefined, { outsideOrganization: true }],
  ["the event was deleted", undefined, { eventStatus: 404 }],
  ["access to the invitee is forbidden", undefined, { inviteeStatus: 403 }],
  ["the event is active", (f) => { f.canceledEvent.status = "active"; }],
  ["the slot changed", (f) => { f.canceledEvent.end_time = iso(f.scheduledAt + 2 * hour); }],
  ["there are multiple invitees", (f) => { f.canceledEvent.invitees_counter.total = 2; }],
  ["an additional guest is present", (f) => { f.canceledEvent.event_guests.push({ email: "guest@example.com" }); }],
  ["the invitee has a no-show record", (f) => { f.invitee.no_show = { uri: "no-show" }; }],
  ["the cancellation is later than the CRM timestamp", (f) => { f.invitee.cancellation.created_at = iso(f.prior.lostAt + 1); }],
  ["the event was canceled before it existed", (f) => { f.canceledEvent.created_at = iso(f.prior.lostAt + 1); }],
  ["the invitee was canceled before the invitation", (f) => { f.invitee.created_at = iso(f.prior.lostAt + 1); }],
  ["the event came after the recorded booking", (f) => { f.canceledEvent.created_at = iso(f.prior.lostAt - hour); }],
  ["the invitation came after the recorded booking", (f) => { f.invitee.created_at = iso(f.prior.lostAt - hour); }],
  ["the host changed", (f) => { f.canceledEvent.event_memberships[0].user = legacyProfileUri; }],
  ["the contact changed", (f) => { f.invitee.email = "unrelated@example.com"; }],
  ["the invitee rescheduled", (f) => { f.invitee.rescheduled = true; }],
  ["the invitee has a predecessor", (f) => { f.invitee.old_invitee = otherInviteeUri; }],
  ["the invitee has a successor", (f) => { f.invitee.new_invitee = otherInviteeUri; }],
] satisfies [string, ((f: LegacyCancellation) => void)?, Parameters<typeof stubLegacyCancellation>[1]?][])(
  "withholds legacy cancellation recovery when %s",
  async (_scenario, change, options?: Parameters<typeof stubLegacyCancellation>[1]) => {
    const f = await legacyCancellationFixture();
    const { h, remote } = f;
    change?.(f);
    const { calendly } = stubLegacyCancellation(f, options);
    const before = await legacyCancellationState(h);
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id, reviewLegacyCancellation: true });
    expect(calendly).toHaveBeenCalled();
    expect(checked.recovery).toBeUndefined();
    expect(checked.recoveryIssue).toEqual(expect.any(String));
    expect(JSON.stringify(checked)).not.toContain(legacyPrivateNote);
    expect(await legacyCancellationState(h)).toEqual(before);
  },
);

it.each(["changed cancellation time", "expired grant", "fact arriving during confirmation", "a move during the Calendly read"] as const)(
  "rejects legacy cancellation consent after a change to the evidence (%s)", async (scenario) => {
    const f = await legacyCancellationFixture();
    const { h, remote, prior, grantId } = f;
    const { lookup, applyReviewed } = api.calvana.bookingCheck;
    stubLegacyCancellation(f);
    const checked = await h.admin.action(lookup, { id: remote.id, reviewLegacyCancellation: true });
    expect(checked, checked.recoveryIssue).toMatchObject({ recovery: { target: "new", key: expect.any(String) } });
    if (scenario === "changed cancellation time") {
      f.invitee.cancellation.created_at = iso(f.providerCanceledAt - 1_000);
    } else if (scenario === "expired grant") {
      await h.t.run(({ db }) => db.patch("tenantCalendlyConnections", grantId, { calendlyTokenExpiresAt: now - 1 }));
    }
    let lateFact: Id<"calendlyBookingFacts"> | undefined;
    const { calendly } = stubLegacyCancellation(f, {
      onInviteeRead: scenario === "a move during the Calendly read" ? async () => {
        remote.start_at = iso(Date.parse(remote.start_at) + 2 * hour);
        remote.end_at = iso(Date.parse(remote.end_at) + 2 * hour);
      } : scenario === "fact arriving during confirmation" ? async () => {
        lateFact = await h.t.run(({ db }) => db.insert("calendlyBookingFacts", {
          tenantId: h.tenantId, eventUri: legacyEventUri, inviteeUri: legacyInviteeUri, canceledAt: prior.lostAt,
        }));
      } : undefined,
    });
    const { facts, ...before } = await legacyCancellationState(h);
    await expect(h.admin.action(applyReviewed, { id: remote.id, key: checked.recovery!.key }))
      .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
    const { facts: afterFacts, ...after } = await legacyCancellationState(h);
    expect(after).toEqual(before);
    if (scenario === "fact arriving during confirmation") {
      expect(lateFact).toEqual(expect.any(String));
      expect(afterFacts).toEqual([...facts, expect.objectContaining({ _id: lateFact })]);
    } else {
      expect(afterFacts).toEqual(facts);
    }
    if (scenario === "expired grant") expect(calendly).not.toHaveBeenCalled();
  },
);

it.each(["expired Slack", "newer qualification", "canceled Calendly"] as const)(
  "recovers the exact reviewed target while preserving the prior %s history", async (history) => {
    const canceled = history === "canceled Calendly";
    const { h, remote, bookedAt, leadId, prior } = await previousSlackLoss(canceled);
    const current = history === "newer qualification" ? await qualifyAroundBooking(h, remote, -hour, "U2") : undefined;
    if (current) expect(current.leadId).toBe(leadId);
    await observeBooking(h, remote);
    stubReviewedBooking(() => remote);
    const before = await recoveryState(h);
    const oldDeal = before.deals.find(({ _id }) => _id === prior.dealId)!;
    expect(oldDeal).toMatchObject({ stage: "closed", outcome: "lost", lostAt: prior.lostAt });
    expect(oldDeal._creationTime).toBeLessThan(prior.lostAt);
    if (current) {
      const qualification = before.deals.find(({ _id }) => _id === current.opportunityId)!;
      expect(qualification._creationTime).toBeGreaterThan(prior.lostAt);
      expect(qualification._creationTime).toBeLessThan(bookedAt);
      expect(before.credits).toContainEqual(expect.objectContaining({
        role: "setter", opportunityId: qualification._id, source: expect.objectContaining({ slackUserId: "U2" }),
      }));
    }
    expect(before.credits).toContainEqual(expect.objectContaining({
      role: "setter", opportunityId: prior.dealId, source: expect.objectContaining({ slackUserId: "U1" }),
    }));
    if (canceled) {
      expect(before.leads[0]).toMatchObject(oldIntake);
      expect(before.meetings).toMatchObject([{
        _id: oldDeal.firstMeetingId, opportunityId: prior.dealId, status: "canceled", canceledAt: prior.canceledAt,
      }]);
      expect(before.credits).toContainEqual(expect.objectContaining({
        opportunityId: prior.dealId, meetingId: oldDeal.firstMeetingId, role: "closer",
        source: { kind: "booking_closer", userId: oldDeal.assignedCloserId },
      }));
      expect(before.credits).toContainEqual(expect.objectContaining({
        opportunityId: prior.dealId, meetingId: oldDeal.firstMeetingId, role: "dm_team", source: { kind: "booking_utm" },
      }));
    }
    const reopens = history === "expired Slack";
    expect(before.leads[0].disposition).toBe(reopens ? "unresponsive" : "open");
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(checked, checked.recoveryIssue || checked.warnings.join(", ")).toMatchObject({
      person: { id: leadId },
      recovery: {
        key: expect.any(String), target: current ? "qualified" : "new", prior, leadGen: [],
        ...(current && { dealId: current.opportunityId }),
        ...(reopens && { reopens: true }),
      },
    });
    if (!current) expect(checked.recovery?.dealId).toBeUndefined();
    if (!reopens) expect(checked.recovery).not.toMatchObject({ reopens: true });
    expect(await recoveryState(h)).toEqual(before);

    const approval = { id: remote.id, key: checked.recovery!.key };
    const applied = await h.admin.action(api.calvana.bookingCheck.applyReviewed, approval);
    expect(applied, applied.issue).toMatchObject({ imported: true, meetingId: expect.any(String) });
    const after = await recoveryState(h);
    const target = after.deals.find(({ _id }) => _id !== prior.dealId)!;
    expect(after.deals).toHaveLength(2);
    expect(target).toMatchObject({
      stage: "booked", outcome: "open", source: current ? "slack_qualified" : "calvana",
      leadId, assignedCloserId: h.closerId, firstMeetingId: applied.meetingId,
    });
    if (current) expect(target._id).toBe(current.opportunityId);
    expect(after.deals.find(({ _id }) => _id === prior.dealId)).toEqual(oldDeal);
    expect(after.meetings).toEqual([...before.meetings, expect.objectContaining({
      _id: applied.meetingId, opportunityId: target._id, assignedCloserId: h.closerId,
      calvanaBookingId: remote.id, bookingProgramId: h.programId, scheduledAt: Date.parse(remote.start_at),
      status: "scheduled", createdAt: bookedAt,
    })]);
    expect(after.meetings.find(({ _id }) => _id === applied.meetingId)?.utmParams).toBeUndefined();
    expect(after.credits).toEqual([...before.credits, expect.objectContaining({
      role: "closer", opportunityId: target._id, meetingId: applied.meetingId,
      source: { kind: "booking_closer", userId: h.closerId },
    })]);
    expect(after.receipts).toMatchObject([{
      _id: before.receipts[0]._id, state: "applied", reviewedBy: h.adminId, meetingId: applied.meetingId,
    }]);
    expect(after.leads).toHaveLength(1);
    expect(after.leads[0]).toMatchObject({ _id: leadId, disposition: "open", lifecycleStage: "booked" });
    if (reopens) expect(after.leads[0]).toMatchObject({ dispositionSource: "system", dispositionSetAt: bookedAt });
    for (const field of ["email", "phone", "fullName", "customFields", "customFieldLabels"] as const)
      expect(after.leads[0][field]).toEqual(before.leads[0][field]);
    expect(after.identifiers).toEqual(before.identifiers);
    expect(after.responses).toMatchObject([{
      meetingId: applied.meetingId, leadId, questionLabelSnapshot: "Instagram", answerText: remote.answers[0].value,
    }]);
    expect(after.outgoingJobs).toEqual(before.outgoingJobs);
    await expect(h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id })).resolves.toMatchObject({
      history: { applied: 1, held: 0 },
      linked: { id: applied.meetingId, sameSlot: true, program: "Sales", acquisition: "No DM credit on this call" },
    });
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval)).resolves.toMatchObject({ imported: false });
    expect(await recoveryState(h)).toEqual(after);
  },
);

it.each(["notes", "reschedule"] as const)("rejects prior loss consent after a change to %s", async (change) => {
  const { h, remote, prior } = await previousSlackLoss(true);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked, checked.recoveryIssue).toMatchObject({ recovery: { target: "new", prior, key: expect.any(String) } });

  if (change === "notes") {
    await h.t.run((ctx) => patchOpportunityLifecycle(ctx, prior.dealId, { notes: "Worked after this booking" }));
  } else {
    await h.t.run(async ({ db }) => {
      const fact = (await db.query("calendlyBookingFacts").unique())!;
      await db.patch("calendlyBookingFacts", fact._id, { rescheduled: true });
    });
  }
  const before = await recoveryState(h);
  const fresh = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(fresh.recovery).toBeUndefined();
  expect(fresh.recoveryIssue).toMatch(change === "notes" ? /date/i : /rescheduled/i);
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["unresponsive", "not_a_fit"] as const)(
  "withholds reviewed recovery with an administrator's %s disposition", async (disposition) => {
    const { h, remote, bookedAt, leadId } = await previousSlackLoss();
    await observeBooking(h, remote);
    stubReviewedBooking(() => remote);
    const original = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(original, original.recoveryIssue).toMatchObject({ recovery: { target: "new", reopens: true } });

    vi.setSystemTime(bookedAt - hour);
    await h.admin.mutation(api.leads.lifecycleAdmin.setDisposition, { leadId, disposition, reason: "Reviewed by staff" });
    vi.setSystemTime(now);
    const before = await recoveryState(h);
    expect(before.leads[0]).toMatchObject({ disposition, dispositionSource: "admin", dispositionSetAt: bookedAt - hour });
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(checked.person?.id).toBe(leadId);
    expect(checked.recovery).toBeUndefined();
    expect(checked.recoveryIssue).toEqual(expect.any(String));
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: original.recovery!.key }))
      .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["adjacent", "long overlap"] as const)("rechecks the closer's %s call during confirmation", async (kind) => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery?.target).toBe("new");

  const leadId = await seedPerson(h, "someone-else@example.org");
  const start = Date.parse(remote.start_at);
  await h.t.run(async ({ db }) => {
    const opportunityId = await db.insert("opportunities", {
      tenantId: h.tenantId, leadId, source: "calendly", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
    });
    await db.insert("meetings", {
      tenantId: h.tenantId, opportunityId, assignedCloserId: h.closerId, status: "scheduled", bookingProvider: "calendly",
      scheduledAt: start - (kind === "adjacent" ? hour : 25 * hour),
      durationMinutes: kind === "adjacent" ? 60 : 26 * 60, createdAt: now,
    });
  });
  const before = await recoveryState(h);
  const applied = await h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key });
  if (kind === "adjacent") {
    expect(applied, applied.issue).toMatchObject({ imported: true });
    expect((await h.state()).meetings).toEqual([...before.meetings, expect.objectContaining({
      _id: applied.meetingId, scheduledAt: start, calvanaBookingId: remote.id,
    })]);
  } else {
    expect(applied).toMatchObject({ imported: false, issue: expect.stringMatching(/overlap/i) });
    expect(await recoveryState(h)).toEqual(before);
  }
});

it.each([
  { scenario: "matching Instagram", instagram: "matching", truncatedIntake: false, issue: /shares this person/i },
  { scenario: "matching Instagram and truncated intake", instagram: "matching", truncatedIntake: true,
    issue: /shares this person/i },
  { scenario: "different contacts and truncated intake", instagram: "different", truncatedIntake: true },
  { scenario: "an intact handle without a submission reference", instagram: "noref", truncatedIntake: true },
  { scenario: "an unrelated unmapped form", instagram: "unmapped", truncatedIntake: true },
  { scenario: "a match only in the completed submission", instagram: "completed", truncatedIntake: true,
    issue: /shares this person/i },
  { scenario: "an omitted answer without a truncation marker", instagram: "omitted", truncatedIntake: false,
    issue: /shares this person/i },
  { scenario: "a genuinely unanswered optional question", instagram: "optional", truncatedIntake: false },
  { scenario: "an unanswered optional handle and truncated intake", instagram: "optional", truncatedIntake: true },
  { scenario: "an optional handle absent from 51 full answers", instagram: "optional", truncatedIntake: true,
    long: true },
  { scenario: "a matching handle beyond the 50-answer limit", instagram: "omitted", truncatedIntake: true,
    long: true, issue: /schedule.*form details/i },
  { scenario: "an omitted matching handle and truncated intake", instagram: "omitted", truncatedIntake: true,
    issue: /shares this person/i },
  { scenario: "a changed submission after review", instagram: "changed", truncatedIntake: true },
  { scenario: "an unavailable submission", instagram: "removed", truncatedIntake: true,
    issue: /schedule.*form details/i },
  { scenario: "truncated Instagram verified as unrelated", instagram: "truncated", truncatedIntake: false },
  { scenario: "truncated Instagram verified as the same person", instagram: "truncatedMatch", truncatedIntake: false,
    issue: /shares this person/i },
  { scenario: "truncated Instagram still missing from the full answers", instagram: "truncatedMissing", truncatedIntake: false,
    issue: /schedule.*form details/i },
  { scenario: "no answers array on the event", instagram: "noAnswers", truncatedIntake: false,
    issue: /shares this person/i },
])("rechecks a historical create with $scenario after its queue key is cleared", async ({
  instagram, truncatedIntake, issue, long,
}) => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery?.target).toBe("new");

  const createdAt = iso(Date.parse(remote.booked_at) - hour);
  const instagramAnswer = {
    ...remote.answers[0],
    value: instagram === "matching" ? remote.answers[0].value : "@Another_Profile",
    truncated: instagram.startsWith("truncated"),
  };
  const intakeAnswer = {
    question_id: "qst_goals", question_text: "Goals", type: "long_text", value: "A partial answer", truncated: true,
  };
  const competing = {
    ...remote, id: "bkg_older_hold", booked_at: createdAt, updated_at: createdAt,
    form: instagram === "unmapped" ? { id: "frm_other" } : remote.form,
    ...(instagram !== "noref" && { submission_id: "sub_older" }),
    start_at: iso(now - day), end_at: iso(now - day + hour), attendance: "conducted",
    prospect: { id: "pro_older_hold", email: "another@example.com", phone: "+12025551001" },
    answers: instagram === "noAnswers" ? undefined : [
      ...(["omitted", "optional"].includes(instagram) ? [] : [instagramAnswer]),
      ...(truncatedIntake ? [intakeAnswer] : []),
    ],
  };
  let fullHandle = ["completed", "omitted", "noAnswers", "truncatedMatch"].includes(instagram)
    ? remote.answers[0].value : instagramAnswer.value;
  let removed = false;
  const reads = stubCalvana((url) => {
    if (removed && url.pathname === "/v1/submissions/sub_older")
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (url.pathname === "/v1/submissions/sub_older") return Response.json({
      object: "submission", id: competing.submission_id, booking_id: competing.id,
      form: competing.form, prospect: competing.prospect,
      answers: [
        ...Array.from({ length: long ? 51 : 1 }, (_, i) => ({
          ...intakeAnswer, question_id: "qst_goals_" + i, value: "Complete answer", truncated: false,
        })),
        ...(["optional", "truncatedMissing"].includes(instagram) ? [] :
          [{ ...instagramAnswer, value: fullHandle, truncated: false }]),
      ],
    });
    if (url.pathname === "/v1/bookings/" + remote.id) return Response.json(remote);
    expect(url.pathname).toBe("/v1/bookings");
    return page([remote]);
  });
  await h.receive({ ...event(4, "booking.created", competing), timestamp: createdAt });
  const original = (await h.state()).receipts.find(({ subjectId }) => subjectId === competing.id)!;
  expect(original.identityKey).toEqual(expect.any(String));
  await h.process(original._id);
  removed = instagram === "removed";
  const before = await recoveryState(h);
  const held = before.receipts.find(({ _id }) => _id === original._id)!;
  const heldObject = before.objects.find(({ subjectId }) => subjectId === competing.id);
  expect(held).toMatchObject({ state: "held", type: "booking.created", body: expect.any(String) });
  expect(held.identityKey).toBeUndefined();
  expect(heldObject).toMatchObject({ observed: original.revision, applied: -1 });
  const fresh = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(await recoveryState(h)).toEqual(before);
  for (const privateValue of [held.body!, "sub_older", competing.prospect.email, "@Another_Profile"])
    expect(JSON.stringify(fresh)).not.toContain(privateValue);
  const approval = { id: remote.id, key: checked.recovery!.key };
  if (instagram === "changed") {
    expect(fresh.recovery?.key).toBe(approval.key);
    fullHandle = remote.answers[0].value;
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval))
      .resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/shares this person/i) });
    expect(await recoveryState(h)).toEqual(before);
  } else if (issue) {
    expect(fresh.recovery).toBeUndefined();
    expect(fresh.recoveryIssue).toMatch(issue);
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval))
      .resolves.toMatchObject({ imported: false, issue: expect.stringMatching(issue) });
    expect(await recoveryState(h)).toEqual(before);
  } else {
    expect(fresh.recovery, fresh.recoveryIssue).toMatchObject({ target: "new", key: approval.key });
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval))
      .resolves.toMatchObject({ imported: true });
    const after = await recoveryState(h);
    expect(after.meetings).toMatchObject([{ calvanaBookingId: remote.id }]);
    expect(after.receipts.find(({ _id }) => _id === held._id)).toEqual(held);
    expect(after.objects.find(({ subjectId }) => subjectId === competing.id)).toEqual(heldObject);
  }
  if (instagram === "different" || instagram === "changed")
    expect(reads.mock.calls.filter(([url]) => url.endsWith("/submissions/sub_older"))).toHaveLength(3);
  if (instagram === "optional" || instagram === "omitted")
    expect(reads.mock.calls.filter(([url]) => url.endsWith("/submissions/sub_older"))).toHaveLength(truncatedIntake ? 3 : 2);
});

it.each(["new", "changed"])("refuses a %s form receipt during the schedule read", async (kind) => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  const started = deferred<void>();
  const listing = deferred<Response>();
  const competing = {
    ...remote, id: "bkg_pending_form", submission_id: "sub_pending_form",
    prospect: { id: "pro_pending", email: "another@example.com", phone: "+12025551001" },
    answers: [{ ...remote.answers[0], value: "@Another_Profile" },
      { ...remote.answers[0], question_id: "qst_goals", truncated: true }],
  };
  const receive = () => h.receive(event(4, "booking.created", competing));
  if (kind === "changed") await receive();
  stubCalvana((url) => {
    if (url.pathname === "/v1/bookings/" + remote.id) return Response.json(remote);
    if (url.pathname === "/v1/submissions/sub_pending_form") return Response.json({
      object: "submission", id: competing.submission_id, booking_id: competing.id,
      form: competing.form, prospect: competing.prospect, answers: [competing.answers[0]],
    });
    expect(url.pathname).toBe("/v1/bookings");
    started.resolve();
    return listing.promise;
  });
  const applying = h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key });
  let before: Awaited<ReturnType<typeof recoveryState>>;
  try {
    expect(await Promise.race([started.promise, applying])).toBeUndefined();
    if (kind === "new") await receive();
    else {
      const pending = (await h.state()).receipts.find((row) => row.subjectId === competing.id)!;
      await h.process(pending._id);
      expect((await h.state()).receipts.find((row) => row._id === pending._id)?.state).toBe("held");
    }
    before = await recoveryState(h);
  } finally {
    listing.resolve(page([remote]));
  }
  await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/waiting Calvana/i) });
  expect(await recoveryState(h)).toEqual(before);
});

it("does not promise capture credit when the earliest touch was a respark", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h, true);
  const { leadId } = await captureBeforeBooking(h, remote);
  if (!leadId) throw new Error("Missing person for respark");
  // This older timeline touch has no capture metadata or qualifying batch item.
  await h.t.run(({ db }) => db.insert("domainEvents", {
    tenantId: h.tenantId, leadId, entityType: "lead", entityId: leadId,
    eventType: "lead.resparked", source: "pipeline", occurredAt: Date.parse(remote.booked_at) - 3 * hour,
  }));
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const check = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(check.recovery).toMatchObject({ target: "new", leadGen: [] });
  const result = await h.admin.action(api.calvana.bookingCheck.applyReviewed, {
    id: remote.id, key: check.recovery!.key,
  });
  expect(result.imported).toBe(true);
  expect((await recoveryState(h)).credits.map((row) => row.role)).toEqual(["closer"]);
});

it("recovers an untracked Direct snapshot on the already captured person without adding contacts", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h, true);
  const { leadId, prospectId } = await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const before = await recoveryState(h);
  expect(before).toMatchObject({
    leads: [{ _id: leadId, lifecycleStage: "in_conversation" }], deals: [], receipts: [{ state: "held" }],
  });

  const { rows: [bulk] } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(bulk.key).toBeUndefined();
  expect(bulk.issue).toMatch(/Instagram/i);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked).toMatchObject({
    current: { program: "Direct · unassigned" },
    person: { id: leadId, via: "Instagram" },
    recovery: { target: "new", key: expect.any(String) },
  });
  expect(await recoveryState(h)).toEqual(before);

  const approval = { id: remote.id, key: checked.recovery!.key };
  const applied = await h.admin.action(api.calvana.bookingCheck.applyReviewed, approval);
  expect(applied, applied.issue).toMatchObject({ imported: true, meetingId: expect.any(String) });
  const after = await recoveryState(h);
  const [deal] = after.deals;
  expect(after).toMatchObject({
    leads: [{ _id: leadId, lifecycleStage: "booked", lifecycleStageEnteredAt: { booked: Date.parse(remote.booked_at) } }],
    deals: [{
      leadId, stage: "booked", outcome: "open", firstBookingProgramMappingStatus: "direct",
      firstMeetingId: applied.meetingId, createdAt: Date.parse(remote.booked_at),
    }],
    meetings: [{
      _id: applied.meetingId, opportunityId: deal._id, assignedCloserId: h.closerId,
      calvanaBookingId: remote.id, calvanaHostId: remote.host.id, bookingProgramMappingStatus: "direct", status: "scheduled",
      createdAt: Date.parse(remote.booked_at), scheduledAt: Date.parse(remote.start_at),
    }],
    receipts: [{
      _id: before.receipts[0]._id, state: "applied", baseline: true, revision: -1, reviewedBy: h.adminId,
      meetingId: applied.meetingId,
    }],
    commands: [], outgoingJobs: before.outgoingJobs,
  });
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.leads[0].email).toBeUndefined();
  expect(after.leads[0].phone).toBeUndefined();
  expect(after.leads[0].fullName).toBeUndefined();
  expect(after.meetings[0].bookingProgramId).toBeUndefined();
  expect(deal.firstBookingProgramId).toBeUndefined();
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.credits).toMatchObject([
    { role: "closer", opportunityId: deal._id, meetingId: applied.meetingId },
    { role: "lead_gen", opportunityId: deal._id, source: { kind: "capture", prospectId } },
  ]);
  expect(await h.admin.action(api.calvana.bookingCheck.applyReviewed, approval)).toMatchObject({ imported: false });
  expect(await recoveryState(h)).toEqual(after);
});

it.each([undefined, "U1", "U2"])("requires one credited setter for the exact Slack qualified deal (repeat by %s)", async (repeatBy) => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  const { leadId, opportunityId } = await qualifyAroundBooking(h, remote, -hour);
  if (repeatBy) {
    const original = await h.t.run(({ db }) => db.query("slackQualificationEvents").unique());
    const submittedAt = Date.parse(remote.booked_at) - hour / 2;
    vi.setSystemTime(submittedAt);
    try {
      await expect(h.t.mutation(internal.slack.createQualifiedLead.create, {
        tenantId: h.tenantId, installationId: original!.installationId, fullName: "CRM Guest",
        handle: "@Private_Profile", country: "Honduras", leadType: "pt",
        qualifiedBy: { slackUserId: repeatBy, slackTeamId: "T1", submittedAt },
      })).resolves.toMatchObject({ kind: "duplicate_pending", existingOpportunityId: opportunityId });
    } finally {
      vi.setSystemTime(now);
    }
  }
  await observeBooking(h, { ...remote, start_at: movedBooking.start_at, end_at: movedBooking.end_at });
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const before = await recoveryState(h);
  const [stale, current] = before.receipts;
  const [setter] = before.credits;
  expect(before.deals).toMatchObject([{ _id: opportunityId, stage: "qualified" }]);
  expect(setter).toMatchObject({ role: "setter", opportunityId, source: { kind: "slack_qualification", slackUserId: "U1" } });
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  if (repeatBy === "U2") {
    expect(before.credits.filter((r) => r.role === "setter")).toHaveLength(2);
    expect(checked.recovery).toBeUndefined();
    expect(checked.recoveryIssue).toMatch(/setter/i);
    expect(await recoveryState(h)).toEqual(before);
    return;
  }
  expect(checked, checked.recoveryIssue || checked.warnings.join(", ")).toMatchObject({
    person: { id: leadId, evidence: expect.arrayContaining(["Same Instagram in a Slack qualification before booking"]) },
    recovery: { target: "qualified", dealId: opportunityId, key: expect.any(String) },
  });
  expect(await recoveryState(h)).toEqual(before);

  const approval = { id: remote.id, key: checked.recovery!.key };
  const attempts = await Promise.all([
    h.admin.action(api.calvana.bookingCheck.applyReviewed, approval),
    h.admin.action(api.calvana.bookingCheck.applyReviewed, approval),
  ]);
  expect(attempts.filter((attempt) => attempt.imported), JSON.stringify(attempts)).toHaveLength(1);
  const applied = attempts.find((attempt) => attempt.imported)!;
  const after = await recoveryState(h);
  expect(after).toMatchObject({
    leads: [{ _id: leadId, fullName: "CRM Guest", lifecycleStage: "booked" }],
    deals: [{ _id: opportunityId, leadId, stage: "booked", source: "slack_qualified", assignedCloserId: h.closerId }],
    meetings: [{ _id: applied.meetingId, opportunityId, bookingProgramId: h.programId, status: "scheduled" }],
    objects: [{ subjectId: remote.id, leadId, meetingId: applied.meetingId, applied: -1, observed: -1 }],
    receipts: [
      { _id: stale._id, state: "ignored", coveredBy: current._id },
      { _id: current._id, state: "applied", reviewedBy: h.adminId, reviewedAt: now, meetingId: applied.meetingId },
    ],
    commands: [], outgoingJobs: before.outgoingJobs,
  });
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.leads[0].email).toBeUndefined();
  expect(after.leads[0].phone).toBeUndefined();
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.credits).toEqual([
    setter,
    expect.objectContaining({ role: "closer", meetingId: applied.meetingId, opportunityId }),
  ]);
});

it("holds a qualification after booking even when the same Instagram was captured before booking", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  const { leadId } = await captureBeforeBooking(h, remote);
  expect((await qualifyAroundBooking(h, remote, hour)).leadId).toBe(leadId);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const before = await recoveryState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.person?.id).toBe(leadId);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toEqual(expect.any(String));
  expect(await recoveryState(h)).toEqual(before);
});

it("invalidates reviewed consent when a second outstanding deal appears during confirmation", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  const { leadId, opportunityId } = await qualifyAroundBooking(h, remote, -hour);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery).toMatchObject({ target: "qualified", dealId: opportunityId });

  const started = deferred<void>();
  const listing = deferred<Response>();
  stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${remote.id}`) return Response.json(remote);
    expect(url.pathname).toBe("/v1/bookings");
    started.resolve();
    return listing.promise;
  });
  const applying = h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key });
  let before: Awaited<ReturnType<typeof recoveryState>>;
  try {
    expect(await Promise.race([started.promise, applying])).toBeUndefined();
    await h.t.run(({ db }) => db.insert("opportunities", {
      tenantId: h.tenantId, leadId, source: "calendly", stage: "booked", outcome: "open",
      createdAt: now, updatedAt: now,
    }));
    before = await recoveryState(h);
  } finally {
    listing.resolve(page([remote]));
  }
  await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  stubReviewedBooking(() => remote);
  const rechecked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(rechecked.recovery).toBeUndefined();
  expect(rechecked.recoveryIssue).toEqual(expect.any(String));
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["matching", "unrelated", "missing"] as const)(
  "checks a later schedule page with a %s handle when the answer limit is reached", async (kind) => {
    const h = await recoveryFixture();
    const remote = await reviewedBooking(h);
    await captureBeforeBooking(h, remote);
    await observeBooking(h, remote);
    const intake = { ...remote.answers[0], question_id: "qst_goals", question_text: "Goals", value: "Goals" };
    const other = {
      ...remote, id: "bkg_other_page", start_at: movedBooking.start_at, end_at: movedBooking.end_at,
      prospect: { ...remote.prospect, id: "pro_other", email: "another@example.com", phone: "+12025551001" },
      answers: Array.from({ length: 51 }, (_, i) => i === (kind === "missing" ? 50 : 0)
        ? { ...remote.answers[0], value: kind === "unrelated" ? "@different_person" : remote.answers[0].value }
        : { ...intake, question_id: "qst_goal_" + i }),
    };
    stubReviewedBooking(() => remote, other);
    const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    if (kind === "unrelated") expect(result.recovery?.target).toBe("new");
    else {
      expect(result.recovery).toBeUndefined();
      expect(result.recoveryIssue).toMatch(kind === "matching" ? /shares this person/i : /full Calvana schedule/i);
    }
  },
);

it("detects a competing booking with the same handle and a different prospect on a later page", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery?.target).toBe("new");

  const competing = {
    ...remote, id: "bkg_competing", start_at: movedBooking.start_at, end_at: movedBooking.end_at,
    prospect: { ...remote.prospect, id: "pro_competing", email: "another@example.com", phone: "+12025551001" },
  };
  const fetch = stubReviewedBooking(() => remote, competing);
  const before = await recoveryState(h);
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(fetch.mock.calls.some(([url]) => new URL(url).searchParams.get("cursor") === "next")).toBe(true);
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["ordinary", "provider switch", "failed fetch"])("requires person review after an upcoming retry (%s)", async (scenario) => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  const fetch = stubReviewedBooking(() => remote);
  const before = await recoveryState(h);
  const id = before.receipts[0]._id;
  const evidence = await h.admin.action(api.calvana.appointmentReview.details, { id });
  // A stale tab might still send the original retry mutation.
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
  const switchProvider = scenario === "provider switch";
  if (scenario === "failed fetch") {
    fetch.mockRejectedValueOnce(new Error("Temporarily unavailable"));
    await h.process(id);
    expect((await h.state()).receipts[0]).toMatchObject({ state: "pending", attempts: 1 });
  }
  if (switchProvider) {
    await h.t.run(async (ctx) => {
      const tenant = await ctx.db.get("tenants", h.tenantId);
      await recordProviderChange(ctx, tenant!, h.adminId, "switch", { selected: "calendly" });
    });
  }
  await h.process(id);
  const after = await recoveryState(h);
  expect(after.meetings).toEqual([]);
  expect(after.deals).toEqual([]);
  expect(after.leads).toEqual(before.leads);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.receipts[0]).toMatchObject({ state: "held", reviewedBy: h.adminId, reason: expect.stringMatching(/person/i) });
  expect(evidence.reviewPerson).toBe(true);
  await expect(h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" })).rejects.toThrow(/person/i);
  expect(await recoveryState(h)).toEqual(after);
  if (switchProvider) {
    const inactive = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(inactive.reviewPerson).toBe(false);
    expect(inactive.stale).toMatch(/person/i);
    await h.t.run(async (ctx) => {
      const tenant = await ctx.db.get("tenants", h.tenantId);
      await recordProviderChange(ctx, tenant!, h.adminId, "switch", { selected: "calvana" });
    });
  }
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery?.target).toBe("new");
  if (scenario === "failed fetch") {
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, {
      id: remote.id, key: checked.recovery!.key,
    })).resolves.toMatchObject({ imported: true });
    expect((await h.state()).meetings).toHaveLength(1);
  }
});

it.each(["meeting", "request", "prospect", "submission"] as const)(
  "blocks a reviewed copy when a conflicting %s arrives between comparison and confirmation", async (kind) => {
    const h = await recoveryFixture();
    const remote = { ...await reviewedBooking(h), submission_id: "sub_reviewed" };
    await captureBeforeBooking(h, remote);
    await observeBooking(h, remote);
    stubReviewedBooking(() => remote);
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(checked.recovery?.target).toBe("new");
    const scheduledAt = Date.parse(remote.start_at) - 15 * 60_000;
    const tenantId = h.tenantId;
    if (kind === "meeting") {
      const leadId = await seedPerson(h, "different@example.org");
      await h.t.run(async ({ db }) => {
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId, source: "calendly", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
        });
        await db.insert("meetings", {
          tenantId, opportunityId, assignedCloserId: h.closerId, scheduledAt,
          durationMinutes: 45, status: "scheduled", bookingProvider: "calendly", createdAt: now,
        });
      });
    } else if (kind === "request") {
      await h.t.run(({ db }) => db.insert("bookingCommands", {
        tenantId, userId: h.adminId, requestId: "busy", key: "pending", fingerprint: "request", version: 0,
        provider: "calvana", generation: 1, state: "uncertain", operation: "reschedule", providerBookingId: "bkg_different",
        start: scheduledAt, end: scheduledAt + hour, hostId: remote.host.id, createdAt: now, updatedAt: now,
      }));
    } else {
      const subjectId = kind === "prospect" ? remote.prospect.id : remote.submission_id;
      await h.t.run(({ db }) => db.insert("calvanaObjects", { tenantId, workspaceId, subjectId, applied: -1, observed: 2 }));
    }
    const before = await recoveryState(h);
    const fresh = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
    expect(fresh.recovery).toBeUndefined();
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key }))
      .resolves.toMatchObject({ imported: false });
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("binds reviewed consent to the administrator and the complete provider answers", async () => {
  const h = await recoveryFixture();
  let remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  await h.t.run(({ db }) => db.insert("users", {
    tenantId: h.tenantId, workosUserId: "other_admin", role: "tenant_admin", email: "other@example.com", isActive: true,
  }));
  const otherAdmin = h.t.withIdentity({ subject: "other_admin", org_id: "org_test" });
  stubReviewedBooking(() => remote);
  const before = await recoveryState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery?.target).toBe("new");
  const approval = { id: remote.id, key: checked.recovery!.key };
  await expect(otherAdmin.action(api.calvana.bookingCheck.applyReviewed, approval))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });

  remote = { ...remote, answers: [...remote.answers, {
    question_id: "qst_new", question_text: "Intake answer", type: "text", value: "changed after review",
  }] };
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  const rechecked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(rechecked.recovery).toMatchObject({ target: "new", key: expect.any(String) });
  expect(rechecked.recovery?.key).not.toBe(approval.key);
  expect(await recoveryState(h)).toEqual(before);
});

async function comparisonSnapshot(h: Fixture) {
  const remote = {
    ...preConnectionBooking,
    id: "bkg_reviewed_snapshot",
    start_at: movedBooking.start_at,
    end_at: movedBooking.end_at,
    prospect: { id: "pro_reviewed_snapshot", email: "snapshot@example.com" },
    url_params: { utm_source: "private-tracking" },
  };
  await observeBooking(h, remote);
  const receipt = (await h.state()).receipts.find((row) => row.subjectId === remote.id)!;
  stubCalvana((url) => {
    expect(url.pathname).toBe(`/v1/bookings/${remote.id}`);
    return Response.json(remote);
  });
  await h.admin.mutation(api.calvana.inbox.review, { id: receipt._id, decision: "retry" });
  await h.process(receipt._id);
  const state = await h.state();
  expect(state.receipts.find((row) => row._id === receipt._id)).toMatchObject({
    state: "applied", type: "booking.snapshot", baseline: true,
  });
  return { remote, state };
}

it("compares an applied snapshot with its verified CRM link and no booking acquisition credit", async () => {
  const h = await fixture();
  const { remote, state: before } = await comparisonSnapshot(h);
  const [meeting] = before.meetings;
  const [deal] = before.deals;
  const credits = () => h.t.run(({ db }) => db.query("dealAttributions").take(10));
  const originalCredits = await credits();
  expect(meeting.utmParams).toBeUndefined();
  expect(originalCredits.some((credit) => credit.source.kind === "booking_utm")).toBe(false);
  const lookup = api.calvana.bookingCheck.lookup;
  const result = await h.admin.action(lookup, { id: remote.id });
  expect(result).toMatchObject({
    id: remote.id,
    history: { held: 0, pending: 0, applied: 1 },
    linked: {
      id: meeting._id, at: meeting.scheduledAt, sameSlot: true, stage: deal.stage, outcome: deal.outcome,
      program: "Sales", acquisition: "No DM credit on this call",
    },
  });
  expect(deal.stage).toBe("booked");
  expect(JSON.stringify(result)).not.toContain("private-tracking");
  expect(await h.state()).toEqual(before);
  expect(await credits()).toEqual(originalCredits);

  await h.t.run(({ db }) => db.patch("meetings", meeting._id, { calvanaBookingId: "bkg_other" }));
  const inconsistent = await h.state();
  const mismatch = await h.admin.action(lookup, { id: remote.id });
  expect(mismatch.linked).toBeUndefined();
  expect(mismatch.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/link|record/i)]));
  expect(await h.state()).toEqual(inconsistent);
});

it("shows actionable hold reasons without exposing an unknown worker error", async () => {
  const h = await fixture();
  await observeBooking(h, preConnectionBooking);
  const [receipt] = (await h.state()).receipts;
  stubCalvana(() => Response.json(preConnectionBooking));
  const read = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: preConnectionBooking.id });
  expect((await read()).history.reasons).toEqual([expect.stringMatching(/unlinked schedule copy/i)]);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, {
    reason: "The original scheduling task was already used or changed.",
  }));
  expect((await read()).history.reasons).toEqual([expect.stringMatching(/scheduling task.*return link/i)]);
  const missingMove = "A prior move or transfer is missing. Replay the booking history.";
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { reason: missingMove }));
  expect((await read()).history.reasons).toEqual([missingMove]);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { reason: "private worker message" }));
  const next = await read();
  expect(next.history.held).toBe(1);
  expect(JSON.stringify(next)).not.toContain("private worker message");
});

function bookingHistoryEvent(
  revision: number,
  type: CalvanaEventType,
  payload: { updated_at: string },
  previous: object | null,
  reason: "conferencing" | "attendance" | null = null,
) {
  return {
    ...event(revision, type, payload, previous),
    timestamp: payload.updated_at,
    actor: { type: reason ? "system" : "prospect", reason, member_id: null as string | null, api_key_id: null, app: null },
  };
}

type HistoryMappings = (setup: Mappings, h: Fixture) => Mappings | Promise<Mappings>;
type HistoryDelivery = ReturnType<typeof bookingHistoryEvent>;
type AmendElapsedHistory = (later: HistoryDelivery[]) => HistoryDelivery[];

async function saveHistorySetup(h: Fixture, mappings: Mappings, expectedVersion: number) {
  const checkedAt = Date.now();
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt }));
  await h.admin.mutation(api.calvana.settings.saveMappings, { expectedVersion, checkedAt, mappings });
}

async function heldBookingHistory({
  fromLog = false, copy = false, guests = [] as string[], bookedAt = Date.parse(booking.booked_at),
  reviewAt = now, variant = "standard", fields = {} as Record<string, unknown>, confirmationChanges = 0, elapsed,
  history, cancellation = false, deferCreation = false,
}: {
  fromLog?: boolean; copy?: boolean; guests?: string[]; bookedAt?: number; reviewAt?: number;
  variant?: string; fields?: Record<string, unknown>; confirmationChanges?: number;
  elapsed?: { amend?: AmendElapsedHistory; beforeSetup?: boolean };
  cancellation?: boolean; deferCreation?: boolean;
  history?: {
    prior: HistoryMappings;
    current?: HistoryMappings;
    superseding?: HistoryMappings;
    processing?: HistoryMappings;
    legacy?: boolean; direct?: boolean; keepProposalVersion?: boolean; modernPrefix?: boolean;
  };
} = {}) {
  vi.setSystemTime(bookedAt - 3 * hour);
  const h = await fixture(true);
  const remote = await reviewedBooking(h, elapsed?.beforeSetup);
  const original = {
    ...remote, booked_at: iso(bookedAt), created_at: iso(bookedAt), updated_at: iso(bookedAt),
    ...(elapsed ? { start_at: iso(reviewAt - day), end_at: iso(reviewAt - day + hour) } : {}),
    calendar: { ...remote.calendar, name: "Sales", duration_minutes: 60 },
    host: { ...remote.host, name: "Closer", email: "calvana-host@example.com" },
    form: { ...remote.form, name: "Intake" },
    attendance: "upcoming", timezone: "UTC", outcome: null, free: false, guest_emails: guests,
    confirmation: variant === "missing confirmation" ? undefined : {
      confirmed: false, confirmed_at: null as string | null, source: null as string | null,
    },
    conferencing: variant === "missing conferencing" ? undefined :
      variant === "no video" ? null : { provider: "zoom", status: "pending" },
    reschedule_count: 0, setter: null, booked_by: null, links: null, channel: null, submission_id: "sub_history_fixture",
    url_params: {}, answers: [
      ...remote.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
      ...(!variant.includes("blank") ? [] : [{ question_id: variant === "duplicate blank" ? "qst_handle" : "qst_optional",
        question_text: variant === "blank label" ? " " : "Anything else?",
        type: variant === "unsupported blank" ? "new_type" : "text",
        value: null, text: "", truncated: variant === "shortened blank" }]),
    ],
    ...fields,
  };
  const ready = !original.conferencing ? original : {
    ...original, updated_at: iso(bookedAt + 60_000), conferencing: { ...original.conferencing, status: "ready" },
  };
  const created = bookingHistoryEvent(elapsed ? 16 : cancellation ? 2 : 4, "booking.created", original, null);
  if (variant === "api booking") Object.assign(created.actor, { type: "api_key", api_key_id: "key_booking" });
  const later = original.conferencing
    ? [bookingHistoryEvent(elapsed ? 17 : cancellation ? 3 : 7, "booking.updated", ready,
      { conferencing: original.conferencing }, "conferencing")]
    : [];
  let terminal = ready;
  for (let i = 0; i < confirmationChanges; i++) {
    const previous = terminal.confirmation;
    const updatedAt = iso(bookedAt + (i + 2) * 60_000);
    const confirmed = i % 2 === 0;
    terminal = { ...terminal, updated_at: updatedAt, confirmation: {
      confirmed, confirmed_at: confirmed ? updatedAt : null, source: confirmed ? "portal" : null,
    } };
    later.push(bookingHistoryEvent(9 + i * 2, confirmed ? "booking.confirmed" : "booking.unconfirmed",
      terminal, { confirmation: previous }));
  }
  const recordedAt = iso(Date.parse(original.end_at) + 60_000);
  const currentBooking = elapsed ? {
    ...terminal, updated_at: recordedAt, attendance: "conducted",
    outcome: { status: "conducted", recorded_at: recordedAt, recorded_by: "system", cancel_reasons: [] },
  } : terminal;
  if (elapsed) {
    const hostJoined = bookingHistoryEvent(18, "booking.host_joined", ready, null);
    const prospectJoined = bookingHistoryEvent(19, "booking.prospect_joined", ready, null);
    later.push(
      { ...hostJoined, timestamp: original.start_at,
        actor: { ...hostJoined.actor, type: "member", member_id: original.host.id } },
      { ...prospectJoined, timestamp: iso(Date.parse(original.start_at) + 60_000) },
      bookingHistoryEvent(20, "booking.outcome_recorded", currentBooking, { attendance: "upcoming", outcome: null }, "attendance"),
    );
  }

  const currentSetup = history && (await h.connection())!.mappings!;
  const prefix = Number(!!history?.modernPrefix) + Number(!!history?.superseding);
  if (history && currentSetup) {
    if (history.modernPrefix) {
      vi.setSystemTime(bookedAt - 2.5 * hour);
      await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
      await saveHistorySetup(h, currentSetup, 0);
    }
    vi.setSystemTime(bookedAt - 2 * hour);
    const prior = await history.prior(currentSetup, h);
    await h.t.run(async (ctx) => {
      await ctx.db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
      if (history.legacy) {
        // Early setup writes persisted assignments before they captured route edges.
        await ctx.db.patch("calvanaConnections", h.connectionId, {
          mappings: prior, approvedAt: Date.now(), checkedAt: Date.now(),
        });
        await recordProviderChange(ctx, (await ctx.db.get("tenants", h.tenantId))!, h.adminId, "setup", { mappings: prior });
      }
    });
    if (!history.legacy) await saveHistorySetup(h, prior, Number(!!history.modernPrefix));
    if (history.superseding) {
      vi.setSystemTime(bookedAt - 1.5 * hour);
      const mappings = await history.superseding(prior, h);
      await h.t.run(async (ctx) => {
        const tenant = (await ctx.db.get("tenants", h.tenantId))!;
        await recordProviderChange(ctx, tenant, h.adminId, "setup", { mappings });
      });
    }
  }
  const booked = { ...remote, booked_at: original.booked_at };
  const captured = cancellation ? await captureBeforeBooking(h, booked) : undefined;
  const qualified = await qualifyAroundBooking(h, booked, -hour);
  // Insert the qualification before the switch so the handle's database creation time predates the booking.
  vi.setSystemTime(bookedAt + hour);
  try {
    await h.t.run(async (ctx) => {
      await ctx.db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
      const tenant = await ctx.db.get("tenants", h.tenantId);
      await recordProviderChange(ctx, tenant!, h.adminId, "switch", { selected: "calvana" });
    });
  } finally {
    vi.setSystemTime(elapsed || cancellation ? bookedAt + 2 * hour : history ? reviewAt - 2 * hour : reviewAt);
  }
  if (history?.processing && currentSetup) {
    vi.setSystemTime(reviewAt - 3 * hour);
    await saveHistorySetup(h, await history.processing(currentSetup, h), 2 + prefix);
    vi.setSystemTime(reviewAt - 2 * hour);
  }
  if (elapsed) {
    // Each setup confirmation changes the binding without changing the slot or
    // its owner. The three copies were seen before the event log caught up.
    await observeBooking(h, ready);
    for (const version of history ? [2, 3] : [1, 2]) {
      vi.setSystemTime(Date.now() + hour);
      await saveHistorySetup(h, (await h.connection())!.mappings!, version);
      await observeBooking(h, ready);
    }
  }
  if (copy) await observeBooking(h, terminal);
  if (fromLog) {
    stubCalvana((url) => url.pathname === "/v1/events" ? page([created], "sync-tail") : page());
    await h.pull();
  } else {
    await h.receive(created);
  }
  const receipt = (await h.state()).receipts.find((row) => row.eventId === created.id)!;
  if (variant === "shortened blank") stubCalvana(() => Response.json({
    object: "submission", id: original.submission_id, booking_id: original.id, form: original.form,
    prospect: original.prospect, answers: original.answers.map((a) => ({ ...a, truncated: false })),
  }));
  if (!deferCreation) await h.process(receipt._id);
  if (history && currentSetup) {
    if (history.legacy) await h.t.run(async ({ db }) => {
      // Keep the signed delivery and original hold. An older proposal may omit its setup version.
      const held = (await db.get("calvanaReceipts", receipt._id))!;
      await db.patch("calvanaReceipts", receipt._id, {
        proposal: { ...held.proposal!, afterCloser: undefined,
          setupVersion: history.keepProposalVersion ? held.proposal!.setupVersion : undefined },
      });
    });
    vi.setSystemTime(reviewAt - 5 * 60_000);
    const current = history.current ? await history.current(currentSetup, h) : currentSetup;
    await saveHistorySetup(h, history.direct ? {
      ...current, calendars: [{ calendarId: original.calendar.id, programId: null }],
    } : current, (history.processing ? 3 : 2) + prefix + (elapsed ? 2 : 0));
    vi.setSystemTime(reviewAt);
  }
  const deliveries = elapsed?.amend?.(later) ?? later;
  if (elapsed?.beforeSetup) {
    vi.setSystemTime(reviewAt);
    await saveHistorySetup(h, (await h.connection())!.mappings!, 3);
    stubCalvana((url) => url.pathname === "/v1/events" ? page(deliveries, "after-attendance") : page());
    await h.pull();
  } else {
    for (const delivery of deliveries) await h.receive(delivery);
  }
  return { h, original, ready, terminal: currentBooking, created, later: deliveries, qualified, captured };
}

function historyResponses(
  terminal: { id: string },
  events: object[],
  { tail = [] as object[], scheduled = [terminal] as object[] } = {},
) {
  return (url: URL) => {
    if (url.pathname === `/v1/bookings/${terminal.id}`) return Response.json(terminal);
    if (url.pathname === "/v1/bookings") {
      expect(url.searchParams.get("status")).toBe("scheduled");
      return page(scheduled);
    }
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.get("object_id")).toBe(terminal.id);
    return page(url.searchParams.has("cursor") ? tail : events, "history-end");
  };
}

function stubHistoryCheck(terminal: { id: string }, created: object, later: object[]) {
  return stubCalvana(historyResponses(terminal, [created, ...later]));
}

function linkedHistoryBooking() {
  return {
    ...booking, created_at: booking.booked_at, timezone: "UTC",
    start_at: iso(now + hour), end_at: iso(now + 2 * hour),
    calendar: { ...booking.calendar, name: "Sales", duration_minutes: 60 },
    host: { ...booking.host, name: "Closer", email: "host@example.com" },
    prospect: { ...booking.prospect, first_name: "Ada", last_name: "Guest", phone: "+12025550000" },
    answers: [], free: false, guest_emails: [], reschedule_count: 0, outcome: null,
    form: null, submission_id: null, setter: null, booked_by: null, channel: null,
    links: null,
    confirmation: { confirmed: false, confirmed_at: null, source: null },
    conferencing: { provider: "zoom", status: "pending" },
  };
}

// A schedule copy arrived before the event cursor caught up. The worker
// ignores the creation on the linked slot and holds the old video update.
async function linkedHistoryFixture() {
  const h = await fixture();
  const original = { ...linkedHistoryBooking(), url_params: { utm_source: "private-tag" } };
  const ready = { ...original, updated_at: iso(now - 22 * day), conferencing: { provider: "zoom", status: "ready" } };
  await observeBooking(h, ready);
  const [copy] = (await h.state()).receipts;
  stubCalvana(() => Response.json(ready));
  await h.admin.mutation(api.calvana.inbox.review, { id: copy._id, decision: "retry" });
  await h.process(copy._id);
  const created = { ...bookingHistoryEvent(2, "booking.created", original, null), timestamp: iso(now - 23 * day) };
  const video = bookingHistoryEvent(3, "booking.updated", ready, { conferencing: original.conferencing }, "conferencing");
  await h.receive(created);
  await h.receive({ ...video, data: { ...video.data, object: { ...ready, links: { join_url: "private-join" } } } });
  const [, first, next] = (await h.state()).receipts;
  await h.process(first._id);
  stubHistoryCheck(ready, created, [video]);
  await h.process(next._id);
  const state = await h.state();
  expect(state.receipts.map((r) => r.state)).toEqual(["applied", "ignored", "held"]);
  expect(state.receipts[1].body).toBeUndefined();
  expect(state.receipts[2].reason).toContain("predates a reviewed import");
  const lookup = (reviewLinkedHistory = true) => h.admin.action(api.calvana.bookingCheck.lookup,
    { id: ready.id, reviewLinkedHistory });
  return { h, lookup, original, ready, created, video, state };
}

const linkedReconciliationRevisions = {
  "elapsed cancellation": 4,
  "contact answer cancellation": 4,
  "future cancellation": 7,
  "attendance": 2,
  "prospect no-show attendance": 4,
  "confirmed attendance": 2,
  "imported move attendance": 4,
  "imported move cancellation": 4,
  "member move": 6,
  "two host moves": 2,
  "two host moves during middle slot": 2,
  "two host moves and conducted": 2,
  "prospect move": 1,
};

type LinkedContactAnswerVariant = "submitted value" | "displayed value" | "case mismatch" | "padded answer" |
  "form edited after start" | "submission after booking" | "valid profile link" |
  "misleading second contact" | "unanswered required contact" | "campaign" | "channel" |
  "booked host cancellation" | "different move actor" | "outcome before import" | "outcome at import" | "tracked case mismatch";

type HeldLiveCopyVariant = "standard" | "tracked" | "new contact" | "qualified";
const trackedCopyQuestion = {
  id: "qst_booking_goal", text: "What would you like help with?", type: "text", required: true, options: [], contact: "",
};
const trackedCopyAnswer = "Build a consistent training schedule";

async function heldLiveCopyFixture(reapprove = true, variant: HeldLiveCopyVariant = "standard") {
  vi.setSystemTime(now - 5 * 60_000);
  const h = await fixture();
  const intake = variant !== "standard" ? await withInstagramForm(h) : undefined;
  const registry = intake && await h.t.run((ctx) => seedCampaignRegistry(ctx, h, true));
  const { catalog, mappings: savedMappings } = (await h.connection())!;
  const mappings = registry ? {
    ...savedMappings!,
    forms: savedMappings!.forms.map((form) => ({ ...form, shared: false, teamIds: [registry.sourceTeamId] })),
  } : savedMappings!;
  if (variant === "tracked") {
    // Independent contact evidence predates the real booking.
    await h.t.run(ctx => resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: booking.prospect.email, phone: "+12025550000", fullName: "Ada Guest",
      socialHandle: { platform: "instagram", handle }, identifierSource: "manual_entry",
      createIdentifiers: true, createdAt: Date.now(), initialLifecycle: { stage: "qualified", at: Date.now() },
    }));
  } else if (variant === "qualified") {
    const qualification = await submitFixtureQualification(h, Date.now(), "U1");
    expect(qualification).toMatchObject({ kind: "created", isNewLead: true });
  }
  if (intake) {
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
      catalog: { ...catalog, forms: catalog.forms.map((form) =>
        ({ ...form, questions: [...form.questions, trackedCopyQuestion] })) },
    }));
  }
  await saveHistorySetup(h, mappings, 0);

  const bookedAt = iso(now - 4 * 60_000);
  const original = {
    ...linkedHistoryBooking(), booked_at: bookedAt, created_at: bookedAt, updated_at: bookedAt,
    url_params: {},
    ...(intake && {
      form: { ...intake.form, name: "Intake" }, submission_id: "sub_tracked_live_copy",
      url_params: reviewedCampaignParams,
      answers: [
        ...intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
        { question_id: trackedCopyQuestion.id, question_text: trackedCopyQuestion.text, type: trackedCopyQuestion.type,
          value: trackedCopyAnswer, text: trackedCopyAnswer, truncated: false },
      ],
    }),
  };
  const ready = { ...original, updated_at: iso(now - 3 * 60_000), conferencing: { provider: "zoom", status: "ready" } };
  const confirmedAt = iso(now - 2 * 60_000);
  const current = { ...ready, updated_at: confirmedAt,
    confirmation: { confirmed: true, confirmed_at: confirmedAt, source: "email" } };
  const created = bookingHistoryEvent(5, "booking.created", original, null);
  const updated = bookingHistoryEvent(6, "booking.updated", ready, { conferencing: original.conferencing }, "conferencing");
  const confirmed = bookingHistoryEvent(7, "booking.confirmed", current, { confirmation: ready.confirmation });
  const events = [created, updated, confirmed];

  const tracked = variant !== "standard";
  vi.setSystemTime(now - (tracked ? 210_000 : 60_000));
  const snapshot = tracked ? original : current;
  await observeBooking(h, snapshot);
  const unlinked = await h.state();
  expect(unlinked.objects).toEqual([]);
  expect(unlinked.meetings).toEqual([]);
  expect(unlinked.receipts).toHaveLength(1);
  const [copy] = unlinked.receipts;
  expect(copy._creationTime).toBeLessThan(now);
  expect(copy).toMatchObject({ type: "booking.snapshot", revision: -1, baseline: true, state: "held",
    proposal: { requiresOwner: false, after: Date.parse(current.start_at), afterHost: "Closer", status: "scheduled",
      attendance: "upcoming" } });
  expect(copy.proposal?.fromId).toBeUndefined();
  expect(copy.snapshotHash).toBe(await snapshotHash(parseCalvanaBooking(snapshot)));
  expect(copy.bindingHash).toMatch(/^[a-f0-9]{64}$/);

  // The saved mapping remains usable, but its new approval has a different binding.
  vi.setSystemTime(now);
  if (reapprove) await saveHistorySetup(h, mappings, 1);
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") {
      const scoped = url.searchParams.get("object_id");
      if (scoped) expect(scoped).toBe(current.id);
      return page(scoped ? events : [created], "sync-tail");
    }
    expect(url.pathname).toBe("/v1/bookings");
    return page();
  });
  await h.pull();
  const process = async (delivery: HistoryDelivery) => {
    const row = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
    await h.process(row._id);
  };
  await process(created);
  for (const delivery of [updated, confirmed]) {
    await h.receive(delivery);
    await process(delivery);
  }

  const before = await recoveryState(h);
  expect(before.meetings).toMatchObject([{ calvanaBookingId: current.id, status: "scheduled", calvanaConfirmed: true }]);
  const [meeting] = before.meetings;
  expect(before.objects).toMatchObject([{ meetingId: meeting._id, observed: 7, applied: 7 }]);
  expect(before.objects[0].baselineAt).toBeUndefined();
  expect(before.objects[0].driftReceiptId).toBeUndefined();
  expect(before.receipts).toHaveLength(4);
  expect(before.receipts[0]).toEqual(copy);
  expect(before.receipts.slice(1)).toMatchObject(events.map((delivery, index) => ({ eventId: delivery.id,
    revision: delivery.revision, state: "applied", fromLog: index === 0, meetingId: meeting._id })));
  expect(before.receipts.every(({ body }) => body === undefined)).toBe(true);
  const lookup = (reviewLinkedHistory = true, reviewLinkedChanges = true, reviewHeldImport = false) =>
    h.admin.action(api.calvana.bookingCheck.lookup, { id: current.id, reviewLinkedHistory, reviewLinkedChanges, reviewHeldImport });
  return { h, current, events, before, lookup, registry };
}

async function retirementState(h: Fixture) {
  return {
    ...await recoveryState(h),
    connection: await h.connection(),
    jobs: await h.t.run(({ db }) => db.system.query("_scheduled_functions").take(100)),
  };
}

async function previewLiveCopyRetirement(variant: HeldLiveCopyVariant = "standard") {
  const f = await heldLiveCopyFixture(true, variant);
  await f.h.t.run(({ db }) => db.insert("users", { tenantId: f.h.tenantId, workosUserId: "other_copy_admin",
    role: "tenant_admin", email: "other-copy-admin@example.org", isActive: true }));
  const other = f.h.t.withIdentity({ subject: "other_copy_admin", org_id: "org_test" });
  const before = await retirementState(f.h);
  const fetch = stubCalvana(historyResponses(f.current, f.events));
  const checked = await f.lookup(true, true, true);
  expect(checked.retirement?.key).toMatch(/^[a-f0-9]{64}$/);
  expect(await retirementState(f.h)).toStrictEqual(before);
  const approval = { id: f.current.id, key: checked.retirement!.key };
  const retire = (key = approval.key) => f.h.admin.action(api.calvana.bookingCheck.retireImport,
    { id: approval.id, key });
  return { ...f, before, checked, approval, retire, fetch, other };
}

it("retires just the obsolete import and continues processing the live booking", async () => {
  const { h, current, events, before, lookup, checked, approval, retire, fetch, other } = await previewLiveCopyRetirement();
  const [copy, creation] = before.receipts;
  const [meeting] = before.meetings;
  expect(checked.recovery ?? checked.cancellation ?? checked.reconciliation).toBeUndefined();
  expect(JSON.stringify([checked.retirement, checked.history.eventCheck])).toMatch(/earlier values cannot be compared/i);
  expect((await lookup(true, true)).retirement).toBeUndefined();
  expect(before.deals[0]).toMatchObject({ leadId: before.leads[0]._id, assignedCloserId: h.closerId });
  expect(before.credits).toContainEqual(expect.objectContaining({
    meetingId: meeting._id, source: { kind: "booking_closer", userId: h.closerId },
  }));
  fetch.mockClear();
  const reviewedAt = now + 1_000;
  vi.setSystemTime(reviewedAt);
  await expect(retire()).resolves.toMatchObject({ applied: true });
  const reads = fetch.mock.calls.map(([request]) => {
    const url = new URL(request);
    return [url.pathname, url.searchParams.get("cursor")];
  });
  expect(reads.slice(-3)).toEqual([
    ["/v1/events", null], ["/v1/bookings/" + current.id, null], ["/v1/events", "history-end"],
  ]);

  const after = await retirementState(h);
  const [retired, ...applied] = after.receipts;
  const { importReview, reason, ...kept } = retired;
  const { reason: priorReason, ...original } = copy;
  expect([undefined, priorReason]).toContain(reason);
  expect(importReview).toMatchObject({ key: approval.key });
  expect(JSON.stringify(importReview)).not.toMatch(/@example|bkg_|evt_|utm_|prospect|answers|payload/i);
  expect(kept).toStrictEqual({
    ...original, state: "ignored", coveredBy: creation._id, reviewedBy: h.adminId, reviewedAt,
  });
  expect({ ...after, receipts: [copy, ...applied] }).toStrictEqual(before);

  const visible = await lookup(true, true, true);
  expect(visible.retirement).toBeUndefined();
  expect(visible.history).toMatchObject({ held: 0, pending: 0, applied: 3, appliedRevision: 7, observedRevision: 7 });
  expect(visible.history.receipts).toContainEqual(expect.objectContaining({
    id: copy._id, state: "ignored", revision: -1, coveredBy: creation._id,
  }));
  expect(JSON.stringify(visible)).not.toMatch(/importReview|snapshotHash|bindingHash/);
  expect(JSON.stringify(visible)).not.toContain(approval.key);
  const offline = stubCalvana(() => Response.json({}, { status: 503 }));
  const readback = { revision: 7, through: 7, reviewedAt };
  expect(visible.history.retiredImport).toStrictEqual(readback);
  await expect(h.admin.query(api.calvana.bookingCheck.retiredImportResult, { id: current.id })).resolves.toStrictEqual(readback);
  await expect(h.closer.query(api.calvana.bookingCheck.retiredImportResult, { id: current.id })).rejects.toThrow();
  await expect(retire()).resolves.toMatchObject({ applied: true });
  expect(offline).not.toHaveBeenCalled();
  const differentKey = (approval.key.startsWith("0") ? "1" : "0") + approval.key.slice(1);
  await expect(retire(differentKey)).resolves.toMatchObject({ applied: false });
  await expect(other.action(api.calvana.bookingCheck.retireImport, approval)).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(after);

  const next = { ...current, updated_at: iso(now + 2_000),
    confirmation: { confirmed: false, confirmed_at: null, source: null } };
  const delivery = bookingHistoryEvent(8, "booking.unconfirmed", next, { confirmation: current.confirmation });
  vi.setSystemTime(now + 2_000);
  stubCalvana(historyResponses(next, [...events, delivery]));
  await h.receive(delivery);
  const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
  await h.process(receipt._id);
  const advanced = await recoveryState(h);
  expect(advanced.receipts.slice(0, 4)).toStrictEqual(after.receipts);
  expect(advanced.receipts[4]).toMatchObject({
    _id: receipt._id, revision: 8, state: "applied", fromLog: false, meetingId: meeting._id,
  });
  expect(advanced.objects).toStrictEqual([{
    ...after.objects[0], observed: 8, applied: 8, lastType: delivery.type, lastEventAt: Date.parse(delivery.timestamp),
  }]);
  expect(advanced.meetings).toStrictEqual([{
    ...meeting, calvanaConfirmed: false, calvanaEvidence: { ...meeting.calvanaEvidence, updatedAt: now + 2_000 },
  }]);
  expect([advanced.leads, advanced.identifiers, advanced.deals, advanced.credits])
    .toStrictEqual([after.leads, after.identifiers, after.deals, after.credits]);
  const latest = await lookup(true, true, true);
  expect(latest.retirement).toBeUndefined();
  expect(latest.history).toMatchObject({ held: 0, applied: 4, observedRevision: 8, appliedRevision: 8,
    retiredImport: readback });
  await expect(retire()).resolves.toMatchObject({ applied: true });
  expect(await recoveryState(h)).toStrictEqual(advanced);
});

it("keeps a copy on hold when the booking created its own Instagram evidence", async () => {
  const { h, lookup, current, events, before } = await heldLiveCopyFixture(true, "new contact");
  stubCalvana(historyResponses(current, events));
  const preview = await lookup(true, true, true);
  expect(preview.retirement).toBeUndefined();
  expect(preview.warnings).toContain("Magnus recorded the handle after this call was booked.");
  expect(await recoveryState(h)).toStrictEqual(before);
});

it.each(["same booking", "single-use request", "unconfirmed creation", "roster pending", "event replay"] as const)(
  "rechecks %s evidence before closing an import proposal", async problem => {
    const { h, before, lookup, current, retire } = await previewLiveCopyRetirement();
    await h.t.run(async ({ db }) => {
      if (problem === "roster pending") {
        await db.patch("calvanaConnections", h.connectionId, {
          rosterPending: { calendarIds: [current.calendar.id], attempts: 1, previousCheckedAt: now - 60_000, observedAt: now },
        });
      } else if (problem === "event replay") {
        await db.patch("calvanaReceipts", before.receipts[1]._id, { replayedDigest: "different" });
      } else {
        await db.insert("bookingCommands", {
          tenantId: h.tenantId, userId: h.adminId, requestId: "busy", key: "pending", fingerprint: "request",
          version: 2, provider: "calvana", generation: 1, state: problem === "single-use request" ? "sent" : "uncertain",
          operation: problem === "same booking" ? "reschedule" : "create",
          lock: problem === "single-use request" ? "single-use:" + before.deals[0]._id : undefined,
          providerBookingId: problem === "same booking" ? current.id : undefined, createdAt: now, updatedAt: now,
        });
      }
    });
    const changed = await retirementState(h);
    expect((await lookup(true, true, true)).retirement).toBeUndefined();
    await expect(retire()).resolves.toMatchObject({ applied: false });
    expect(await retirementState(h)).toStrictEqual(changed);
  },
);

it.each(["unknown creation", "log video", "log confirmation", "evidence clock"] as const)(
  "requires the applied delivery evidence for import retirement (%s)", async problem => {
    const { h, current, events, before, lookup } = await heldLiveCopyFixture();
    const [, original, video, confirmation] = before.receipts;
    const [meeting] = before.meetings;
    await h.t.run(async ({ db }) => {
      if (problem === "evidence clock") await db.patch("meetings", meeting._id, {
        calvanaEvidence: { ...meeting.calvanaEvidence!, updatedAt: confirmation.receivedAt + 1 },
      });
      else if (problem === "unknown creation") await db.patch("calvanaReceipts", original._id, { fromLog: undefined });
      else await db.patch("calvanaReceipts", (problem === "log video" ? video : confirmation)._id, { fromLog: true });
    });
    const changed = await retirementState(h);
    stubCalvana(historyResponses(current, events));
    const checked = await lookup(true, true, true);
    expect(checked.retirement).toBeUndefined();
    expect(checked.history.eventCheck?.message).toMatch(/delivery|evidence/);
    expect(await retirementState(h)).toStrictEqual(changed);
  },
);

it("retires the tracked copy captured at creation and preserves the original answers and credit", async () => {
  const { h, current, before, checked, retire, registry } = await previewLiveCopyRetirement("tracked");
  const [copy, creation, ...later] = before.receipts;
  const [meeting] = before.meetings;
  const [lead] = before.leads;
  expect(checked.history.eventCheck?.changes).toContain("The saved booking fields, including the update time, match revision 5.");
  expect(checked.history.eventCheck?.changes).toContain("The copy matches an earlier approved setup with no booking linked at capture.");
  expect(lead).toMatchObject({ email: current.prospect.email, phone: current.prospect.phone });
  expect(before.identifiers).toContainEqual(expect.objectContaining({ leadId: lead._id, type: "instagram", value: handle }));
  expect(before.responses).toMatchObject(current.answers.map((answer) => ({
    meetingId: meeting._id, opportunityId: meeting.opportunityId, leadId: lead._id,
    questionLabelSnapshot: answer.question_text, answerText: answer.text,
  })));
  expect(meeting).toMatchObject({ attributionResolution: "mapped", utmParams: reviewedCampaignParams });
  expect(before.credits).toMatchObject([
    { meetingId: meeting._id, role: "dm_team", teamId: registry!.sourceTeamId, source: { kind: "booking_utm" } },
    { meetingId: meeting._id, role: "dm_closer", teamMemberId: expect.any(String),
      source: { kind: "booking_utm", dmCloserId: registry!.mediumId } },
    { meetingId: meeting._id, role: "closer", teamMemberId: registry!.teamMemberId,
      source: { kind: "booking_closer", userId: h.closerId } },
  ]);
  await expect(retire()).resolves.toMatchObject({ applied: true });
  const after = await retirementState(h);
  expect(after.receipts).toMatchObject([
    { _id: copy._id, state: "ignored", coveredBy: creation._id, reviewedBy: h.adminId, reviewedAt: now,
      importReview: { key: checked.retirement!.key } },
    creation, ...later,
  ]);
  expect({ ...after, receipts: [copy, ...after.receipts.slice(1)] }).toStrictEqual(before);
});

async function qualifiedPreview() {
  const f = await heldLiveCopyFixture(true, "qualified");
  await f.h.t.run(({ db }) => db.insert("users", { tenantId: f.h.tenantId, workosUserId: "other_copy_admin",
    role: "tenant_admin", email: "other-copy-admin@example.org", isActive: true }));
  const other = f.h.t.withIdentity({ subject: "other_copy_admin", org_id: "org_test" });
  const before = await retirementState(f.h);
  const fetch = stubCalvana(historyResponses(f.current, f.events));
  const args = { id: f.current.id, reviewLinkedHistory: true, reviewLinkedChanges: true,
    reviewHeldImport: true, reviewQualifiedImport: "qualified-v1" as const };
  const check = () => f.h.admin.action(api.calvana.bookingCheck.lookup, args);
  const checked = await check();
  const plan = checked.retirement;
  expect(plan?.qualified, checked.history.eventCheck?.message).toMatchObject({
    version: "qualified-v1", labelsDiffer: true, qualifiedAt: before.deals[0].qualifiedAt,
    bookedAt: before.meetings[0].createdAt, expiresAt: Date.now() + 120_000,
  });
  expect(plan).toMatchObject({ revision: 5, through: 7, labels: { calvana: "Ada Guest", magnus: "CRM Guest" } });
  expect(await retirementState(f.h)).toStrictEqual(before);
  const { version, expiresAt } = plan!.qualified!;
  const approval = { id: args.id, key: plan!.key, qualifiedConsent: { version, expiresAt } };
  const retire = () => f.h.admin.action(api.calvana.bookingCheck.retireImport, approval);
  return { ...f, before, check, checked, approval, retire, fetch, other };
}

it("resolves only the superseded proposal on a qualified deal with different display names", async () => {
  const { h, before, fetch, retire, checked } = await qualifiedPreview();
  const [copy, creation] = before.receipts;
  fetch.mockClear();
  await expect(retire()).resolves.toEqual({ applied: true });
  expect(fetch).toHaveBeenCalledTimes(3);
  const after = await retirementState(h);
  const original = { ...copy };
  delete original.reason;
  expect(after.receipts[0]).toStrictEqual({
    ...original, state: "ignored", coveredBy: creation._id,
    reviewedBy: h.adminId, reviewedAt: Date.now(), importReview: {
      revision: 5, through: 7, key: checked.retirement!.key, qualified: checked.retirement!.qualified,
    },
  });
  expect({ ...after, receipts: [copy, ...after.receipts.slice(1)] }).toStrictEqual(before);
});

it("requires qualified consent from the admin who previewed the proposal", async () => {
  const { h, before, approval, other } = await qualifiedPreview();
  const { id, key, qualifiedConsent } = approval;
  const oldPreview = await h.admin.action(api.calvana.bookingCheck.lookup, {
    id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewHeldImport: true,
  });
  expect(oldPreview.retirement).toBeUndefined();
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, { id, key }))
    .resolves.toMatchObject({ applied: false });
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, {
    ...approval, qualifiedConsent: {
      ...qualifiedConsent, version: "qualified-v0" as unknown as typeof qualifiedConsent.version,
    },
  })).rejects.toThrow();
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, {
    ...approval, qualifiedConsent: { ...qualifiedConsent, expiresAt: qualifiedConsent.expiresAt - 1 },
  })).resolves.toMatchObject({ applied: false });
  await expect(other.action(api.calvana.bookingCheck.retireImport, approval))
    .resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(before);
});

it("requires a new qualified approval after a display label changes", async () => {
  const { h, before, approval, retire } = await qualifiedPreview();
  await h.t.run(({ db }) => db.patch("leads", before.leads[0]._id, { fullName: "Edited CRM display label" }));
  const edited = await retirementState(h);
  const fresh = await h.admin.action(api.calvana.bookingCheck.lookup, {
    id: approval.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewHeldImport: true,
    reviewQualifiedImport: "qualified-v1",
  });
  expect(fresh.retirement?.key).toMatch(/^[a-f0-9]{64}$/);
  expect(fresh.retirement!.key).not.toBe(approval.key);
  await expect(retire()).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(edited);
});

it.each([
  { problem: "expiry before confirmation", expire: true, atTail: false },
  { problem: "expiry during confirmation", expire: true, atTail: true },
  { problem: "disabling before confirmation", expire: false, atTail: false },
  { problem: "disabling during confirmation", expire: false, atTail: true },
])("keeps the qualified proposal held after $problem", async ({ expire, atTail }) => {
  const { h, current, events, approval, before, retire } = await qualifiedPreview();
  const { expiresAt } = approval.qualifiedConsent;
  const invalidate = () => {
    if (expire) vi.setSystemTime(expiresAt);
    else vi.stubEnv("CALVANA_QUALIFIED_IMPORT_REVIEW_DISABLED", "1");
  };
  const respond = historyResponses(current, events);
  const reads = stubCalvana((url) => {
    if (atTail && url.searchParams.get("cursor") === "history-end") invalidate();
    return respond(url);
  });
  if (atTail && expire) vi.setSystemTime(expiresAt - 1);
  if (!atTail) {
    invalidate();
    if (!expire) {
      const disabled = await h.admin.action(api.calvana.bookingCheck.lookup, {
        id: current.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewHeldImport: true,
        reviewQualifiedImport: "qualified-v1",
      });
      expect(disabled.retirement).toBeUndefined();
      reads.mockClear();
    }
  }
  await expect(retire()).resolves.toMatchObject({ applied: false });
  if (atTail) {
    expect(reads.mock.calls.some(([request]) => new URL(request).searchParams.get("cursor") === "history-end"))
      .toBe(true);
  } else {
    expect(reads).not.toHaveBeenCalled();
  }
  expect(await retirementState(h)).toStrictEqual(before);
});

it("recovers a lost qualified confirmation response after expiry and disabling", async () => {
  const { h, current, before, approval, retire, other } = await qualifiedPreview();
  const reviewedAt = Date.now();
  await retire();
  const after = await retirementState(h);
  const [copy] = after.receipts;
  const [, creation, , confirmation] = before.receipts;
  const qualified = {
    qualifiedAt: before.deals[0].qualifiedAt,
    bookedAt: Date.parse(current.booked_at),
    labelsDiffer: true,
  };
  expect(copy.importReview?.qualified).toStrictEqual({ ...approval.qualifiedConsent, ...qualified });
  const readback = { revision: creation.revision, through: confirmation.revision, reviewedAt, qualified };
  vi.setSystemTime(approval.qualifiedConsent.expiresAt + 1);
  vi.stubEnv("CALVANA_QUALIFIED_IMPORT_REVIEW_DISABLED", "1");
  const online = await h.admin.action(api.calvana.bookingCheck.lookup, {
    id: current.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewHeldImport: true,
  });
  expect(online.history.retiredImport).toStrictEqual(readback);

  const offline = stubCalvana(() => Response.json({}, { status: 503 }));
  await expect(h.admin.query(api.calvana.bookingCheck.retiredImportResult, { id: current.id }))
    .resolves.toStrictEqual(readback);
  await expect(retire()).resolves.toMatchObject({ applied: true });
  await expect(other.action(api.calvana.bookingCheck.retireImport, approval))
    .resolves.toMatchObject({ applied: false });
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, { id: approval.id, key: approval.key }))
    .resolves.toMatchObject({ applied: false });
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, {
    ...approval, qualifiedConsent: { ...approval.qualifiedConsent, expiresAt: approval.qualifiedConsent.expiresAt + 2 },
  })).resolves.toMatchObject({ applied: false });
  expect(offline).not.toHaveBeenCalled();
  expect(await retirementState(h)).toStrictEqual(after);
});

it.each([true, false])("checks exact qualified consent if another confirmation commits during the provider read (%s)", async (identical) => {
  const { h, current, events, approval, retire } = await qualifiedPreview();
  const readingTail = deferred<void>();
  const releaseTail = deferred<void>();
  const respond = historyResponses(current, events);
  let paused = false;
  stubCalvana(async (url) => {
    if (!paused && url.searchParams.get("cursor") === "history-end") {
      paused = true;
      readingTail.resolve();
      await releaseTail.promise;
    }
    return respond(url);
  });
  const applying = identical ? retire() : h.admin.action(api.calvana.bookingCheck.retireImport, {
    ...approval, qualifiedConsent: { ...approval.qualifiedConsent, expiresAt: approval.qualifiedConsent.expiresAt - 1 },
  });
  let after: Awaited<ReturnType<typeof retirementState>>;
  try {
    expect(await Promise.race([readingTail.promise, applying])).toBeUndefined();
    await expect(retire()).resolves.toMatchObject({ applied: true });
    after = await retirementState(h);
    vi.stubEnv("CALVANA_QUALIFIED_IMPORT_REVIEW_DISABLED", "1");
  } finally {
    releaseTail.resolve();
  }
  await expect(applying).resolves.toMatchObject({ applied: identical });
  expect(await retirementState(h)).toStrictEqual(after);
});

it.each([
  "earlier merge", "missing setter", "unlinked Slack user", "duplicate qualification", "late qualification",
  "backfilled touch", "other qualification", "different original deal", "missing booking event", "repointed meeting",
  "extra meeting credit", "changed answer", "changed DM mapping", "unverified phone", "handle from booking",
  "later handle", "duplicate identifier", "missing handle", "pending create",
  "tracker form", "tracker prospect", "ambiguous setter",
] as const)("requires the original Slack and booking evidence for a qualified import (%s)", async problem => {
  const { h, before, check, retire, registry } = await qualifiedPreview();
  const [lead] = before.leads;
  const [meeting] = before.meetings;
  const setter = before.credits.find(r => r.role === "setter")!;
  const handleRow = before.identifiers.find(r => r.type === "instagram")!;
  const touch = before.events.find(e => e.eventType === "lead.slack_qualified")!;
  const joined = before.events.find(e => e.eventType === "slack_qualified_lead_booked")!;
  const { tenantId } = h;
  const priorBooking = meeting.createdAt - 500;
  const sourceLeadId = problem === "earlier merge" ? await seedPerson(h, "previous-merge@example.org") : undefined;
  if (problem === "backfilled touch" || problem === "duplicate qualification") vi.setSystemTime(priorBooking);
  await h.t.run(async ({ db }) => {
    switch (problem) {
      case "earlier merge": {
        await db.insert("leadMergeHistory", {
          tenantId, sourceLeadId: sourceLeadId!, targetLeadId: lead._id, mergedByUserId: h.adminId, mergedAt: priorBooking,
          identifiersMoved: 1, opportunitiesMoved: 1, meetingsMoved: 0,
        });
        break;
      }
      case "missing setter":
        // Equal labels must not allow fallback to ordinary approval.
        await db.patch("leads", lead._id, { fullName: "Ada Guest" });
        await db.delete("dealAttributions", setter._id);
        break;
      case "unlinked Slack user":
        await db.patch("slackUsers", (await db.query("slackUsers").unique())!._id, { teamMemberId: undefined });
        break;
      case "duplicate qualification":
      case "other qualification":
      case "late qualification": {
        const { _id, _creationTime, ...event } = (await db.query("slackQualificationEvents").unique())!;
        const second = await db.insert("slackQualificationEvents", event);
        if (problem === "late qualification") {
          await db.delete("slackQualificationEvents", _id);
          await db.patch("dealAttributions", setter._id, {
            source: { kind: "slack_qualification", qualificationEventId: second, slackUserId: event.slackUserId },
          });
        } else if (problem === "other qualification") {
          await db.patch("slackQualificationEvents", second, { resultKind: "duplicate_pending" });
          await db.patch("domainEvents", touch._id, {
            metadata: JSON.stringify({ ...JSON.parse(touch.metadata!), qualificationEventId: second }),
          });
        }
        break;
      }
      case "backfilled touch": {
        // Even a backfill with the right data before booking followed opportunity.created.
        const { _id, _creationTime, ...event } = touch;
        await db.delete("domainEvents", _id);
        await db.insert("domainEvents", event);
        break;
      }
      case "different original deal":
        await db.patch("domainEvents", before.events.find(e => e.eventType === "meeting.created")!._id,
          { metadata: JSON.stringify({ opportunityId: "another-deal", source: "calvana" }) });
        break;
      case "missing booking event":
        await db.delete("domainEvents", joined._id);
        break;
      case "repointed meeting":
      case "extra meeting credit": {
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId: lead._id, source: "calvana", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
        });
        if (problem === "repointed meeting") await db.patch("domainEvents", joined._id, { entityId: opportunityId });
        else {
          const { _id, _creationTime, ...row } = before.credits.find(r => r.meetingId === meeting._id)!;
          await db.insert("dealAttributions", { ...row, opportunityId });
        }
        break;
      }
      case "changed answer":
        await db.patch("meetingFormResponses", before.responses.at(-1)!._id, { answerText: "Different answer" });
        break;
      case "changed DM mapping":
        await db.patch("attributionTeams", registry!.sourceTeamId, { normalizedUtmSource: "different" });
        break;
      case "unverified phone":
        await db.patch("leadIdentifiers", before.identifiers.find(r => r.type === "phone")!._id, { confidence: "inferred" });
        break;
      case "handle from booking":
        await db.patch("leadIdentifiers", handleRow._id, { source: "calvana_booking", sourceMeetingId: meeting._id });
        break;
      case "duplicate identifier":
      case "later handle":
      case "missing handle": {
        const { _id, _creationTime, ...identifier } = handleRow;
        if (problem !== "duplicate identifier") await db.delete("leadIdentifiers", _id);
        if (problem !== "missing handle") await db.insert("leadIdentifiers", identifier);
        break;
      }
      case "tracker form":
        await db.patch("calvanaObjects", before.objects[0]._id, { formId: "frm_other" });
        break;
      case "tracker prospect":
        await db.patch("calvanaObjects", before.objects[0]._id, { prospectId: "pro_other" });
        break;
      case "ambiguous setter": {
        const { _id, _creationTime, ...original } = (await db.query("slackUsers").unique())!;
        await db.insert("slackUsers", { ...original, slackUserId: "U2" });
        break;
      }
      case "pending create":
        await db.insert("bookingCommands", {
          tenantId, userId: h.adminId, provider: "calvana", operation: "create", state: "sent",
          providerBookingId: "bkg_other", key: "key", keyId: "key_id",
          requestId: "request", fingerprint: "test", generation: 1, version: 1, createdAt: now, updatedAt: now,
        });
    }
  });
  vi.setSystemTime(now);
  const changed = await retirementState(h);
  expect((await check()).retirement).toBeUndefined();
  await expect(retire()).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(changed);
});

it("keeps a repointed qualification out of ordinary import review even when the labels agree", async () => {
  const { h, before, lookup, check } = await qualifiedPreview();
  await h.t.run(async ({ db }) => {
    await db.patch("leads", before.leads[0]._id, { fullName: "Ada Guest" });
    await db.patch("opportunities", before.deals[0]._id, {
      source: "calvana", qualifiedAt: undefined, qualifiedBy: undefined,
    });
    await db.delete("dealAttributions", before.credits.find(r => r.role === "setter")!._id);
  });
  const original = await retirementState(h);
  expect((await lookup(true, true, true)).retirement).toBeUndefined();
  expect((await check()).retirement).toBeUndefined();
  expect(await retirementState(h)).toStrictEqual(original);
});

it("keeps an ordinary import review available after a later already-booked Slack submission", async () => {
  const { h, lookup } = await previewLiveCopyRetirement("tracked");
  vi.advanceTimersByTime(1000);
  expect(await submitFixtureQualification(h, Date.now(), "U1")).toMatchObject({ kind: "existing_opportunity_bump" });
  const before = await retirementState(h);
  const { retirement } = await lookup(true, true, true);
  expect(retirement?.key).toBeDefined();
  expect(retirement?.qualified).toBeUndefined();
  expect(await retirementState(h)).toStrictEqual(before);
});

it.each(["same phone", "same Instagram", "omitted", "blank label", "different display", "duplicate",
  "missing text", "null text", "blank text", "missing flag", "invalid flag", "truncated", "over limit",
  "at limit", "distinct"] as const)("rechecks qualified retirement on a correlated create (%s)", async (scenario) => {
  const { h, check, retire, current } = await qualifiedPreview();
  const answer = { ...current.answers[0], value: "@Other.Person", text: "other.person" };
  const profile = (length: number) => "https://instagram.com/Other.Person/?ref=".padEnd(length, "x");
  const answers = {
    "same Instagram": current.answers,
    "same phone": [answer],
    omitted: current.answers.slice(1),
    "blank label": [{ ...answer, question_text: "" }],
    "different display": [{ ...answer, value: "@PRIVATE_Profile" }],
    duplicate: [answer, answer],
    "missing text": [{ ...answer, text: undefined }],
    "null text": [{ ...answer, text: null }],
    "blank text": [{ ...answer, text: " " }],
    "missing flag": [{ ...answer, truncated: undefined }],
    "invalid flag": [{ ...answer, truncated: "false" }],
    truncated: [{ ...answer, truncated: true }],
    "over limit": [{ ...answer, value: profile(257), text: profile(257) }],
    "at limit": [{ ...answer, value: profile(256), text: profile(256) }],
    distinct: [answer],
  }[scenario];
  const other = { ...linkedHistoryBooking(), id: "bkg_other",
    form: current.form, answers, submission_id: "sub_other",
    prospect: { ...current.prospect, id: "pro_other", email: "another@example.com",
      phone: scenario === "same phone" ? current.prospect.phone : "+12025550077" } };
  const created = bookingHistoryEvent(4, "booking.created", other, null);
  await h.receive(created);
  await h.t.run(({ db }) => db.insert("bookingCommands", {
    tenantId: h.tenantId, userId: h.adminId, provider: "calvana", operation: "create", state: "sent",
    requestId: "request", key: "key", keyId: "key_id", fingerprint: "test", generation: 1,
    version: 1, providerBookingId: other.id, eventId: created.id, lock: "other", createdAt: now, updatedAt: now,
  }));
  const before = await retirementState(h);
  expect(before.receipts.find(r => r.eventId === created.id)).toMatchObject({ state: "pending", subjectId: other.id });
  const result = await check();
  if (scenario === "distinct" || scenario === "at limit") {
    expect(result.retirement?.qualified).toBeDefined();
    await expect(retire()).resolves.toMatchObject({ applied: true });
    expect((await retirementState(h)).meetings).toStrictEqual(before.meetings);
    return;
  }
  expect(result.retirement).toBeUndefined();
  expect(result.history.eventCheck?.message).toMatch(/competing bookings/);
  await expect(retire()).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(before);
});

it.each(["complete", "unapplied", "behind", "same deal", "other workspace"] as const)(
  "checks a prior qualified create on the same calendar and email (%s)", async (scenario) => {
    const { h, check, current, retire, before } = await qualifiedPreview();
    const lock = await sha256Hex(h.tenantId + ":" + createLock(current.calendar.id, current.prospect.email));
    await h.t.run(async ({ db }) => {
      const { _id, _creationTime, ...meeting } = before.meetings[0];
      const id = "bkg_previous";
      const opportunityId = scenario === "same deal" ? meeting.opportunityId : await db.insert("opportunities", {
        tenantId: h.tenantId, leadId: before.deals[0].leadId, source: "calvana", stage: "closed", outcome: "lost",
        createdAt: now - 2 * day, updatedAt: now - day,
      });
      const meetingId = await db.insert("meetings", { ...meeting, opportunityId,
        calvanaBookingId: id, scheduledAt: now - day, status: "canceled", canceledAt: now - day });
      const workspace = scenario === "other workspace" ? "wsp_elsewhere" : workspaceId;
      const eventId = "evt_previous";
      await db.insert("calvanaReceipts", {
        tenantId: h.tenantId, workspaceId: workspace, subjectId: id, eventId, type: "booking.created",
        revision: 4, state: scenario === "unapplied" ? "ignored" : "applied", meetingId,
        fromLog: false, attempts: 0, receivedAt: now - 2 * day, occurredAt: now - 2 * day,
      });
      await db.insert("calvanaObjects", {
        tenantId: h.tenantId, workspaceId: workspace, subjectId: id, applied: 4, observed: scenario === "behind" ? 5 : 4,
        meetingId, leadId: before.deals[0].leadId, lastType: "booking.created", lastEventAt: now - 2 * day,
      });
      await db.insert("bookingCommands", {
        tenantId: h.tenantId, userId: h.adminId, provider: "calvana", operation: "create", state: "sent",
        requestId: "prior", key: "key", keyId: "key_id", fingerprint: "test", generation: 1, calendarId: current.calendar.id,
        version: 1, providerBookingId: id, eventId, lock, createdAt: now - 2 * day, updatedAt: now - 2 * day,
      });
    });
    const saved = await retirementState(h);
    const preview = await check();
    expect(!!preview.retirement?.qualified, preview.history.eventCheck?.message).toBe(scenario === "complete");
    await expect(retire()).resolves.toMatchObject({ applied: scenario === "complete" });
    if (scenario !== "complete") expect(await retirementState(h)).toStrictEqual(saved);
    else expect((await retirementState(h)).meetings).toStrictEqual(saved.meetings);
  },
);

it("checks qualified proposals independently of completed Calvana command volume", async () => {
  const { h, check, retire, before } = await qualifiedPreview();
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 51; i++) {
      await db.insert("bookingCommands", {
        tenantId: h.tenantId, userId: h.adminId, provider: "calvana", operation: i % 2 ? "create" : "confirm",
        state: "sent", requestId: "request" + i, key: "key", keyId: "key_id", fingerprint: "test", generation: 1,
        version: 1, providerBookingId: "bkg_completed_" + i, eventId: "evt_completed_" + i,
        lock: "other" + i, createdAt: now, updatedAt: now,
      });
    }
  });
  expect((await check()).retirement?.qualified).toBeDefined();
  await expect(retire()).resolves.toEqual({ applied: true });
  expect((await h.state()).meetings).toStrictEqual(before.meetings);
});

it("checks qualified evidence when the names agree and uses an independent decision", async () => {
  const { h, before, check, approval, lookup } = await qualifiedPreview();
  await h.t.run(({ db }) => db.patch("leads", before.leads[0]._id, { fullName: "Ada Guest" }));
  const updated = await check();
  expect(updated.retirement?.qualified?.labelsDiffer).toBe(false);
  expect(updated.retirement?.key).not.toBe(approval.key);
  expect((await lookup(true, true, true)).retirement).toBeUndefined();
  await expect(h.admin.action(api.calvana.bookingCheck.retireImport, { ...approval, key: updated.retirement!.key }))
    .resolves.toEqual({ applied: true });
});

it("preserves the original Slack qualification on a linked Calvana import", async () => {
  const { h, current, before, registry } = await heldLiveCopyFixture(true, "qualified");
  const [lead] = before.leads;
  const [deal] = before.deals;
  const [meeting] = before.meetings;
  const [, creation] = before.receipts;
  const bookedAt = Date.parse(current.booked_at);
  const submittedAt = now - 5 * 60_000;
  const qualifiedBy = { slackUserId: "U1", slackTeamId: "T1", submittedAt };
  const { qualification, slackUser } = await h.t.run(async ({ db }) => ({
    qualification: (await db.query("slackQualificationEvents").unique())!,
    slackUser: (await db.query("slackUsers").unique())!,
  }));
  const setterTeamMemberId = slackUser.teamMemberId;
  expect(setterTeamMemberId).toEqual(expect.any(String));
  expect(setterTeamMemberId).not.toBe(registry!.teamMemberId);
  expect(slackUser).toMatchObject({
    tenantId: h.tenantId, installationId: qualification.installationId,
    slackUserId: qualifiedBy.slackUserId, slackTeamId: qualifiedBy.slackTeamId,
  });
  expect(current.prospect).toMatchObject({ first_name: "Ada", last_name: "Guest" });
  expect(before.leads).toMatchObject([{
    fullName: "CRM Guest", email: current.prospect.email, phone: current.prospect.phone,
  }]);
  expect(before.deals).toMatchObject([{
    leadId: lead._id, source: "slack_qualified", assignedCloserId: h.closerId, stage: "booked", qualifiedBy,
  }]);
  expect(qualification).toMatchObject({
    tenantId: h.tenantId, leadId: lead._id, opportunityId: deal._id, resultKind: "created_opportunity",
    platform: "instagram", handleSnapshot: "@Private_Profile", submittedAt, qualifiedBy,
  });
  expect(meeting).toMatchObject({
    opportunityId: deal._id, leadName: lead.fullName, attributionResolution: "mapped", utmParams: reviewedCampaignParams,
    calvanaProspectId: current.prospect.id, calvanaSubmissionId: current.submission_id, createdAt: bookedAt,
  });
  const [instagram] = before.identifiers;
  expect(before.identifiers).toMatchObject([
    { type: "instagram", value: handle, leadId: lead._id, confidence: "verified", source: "slack_qualified",
      createdAt: submittedAt },
    { type: "email", value: current.prospect.email, leadId: lead._id, confidence: "verified",
      source: "calvana_booking", sourceMeetingId: meeting._id },
    { type: "phone", value: current.prospect.phone, leadId: lead._id, confidence: "verified",
      source: "calvana_booking", sourceMeetingId: meeting._id },
  ]);
  expect(before.responses).toMatchObject(current.answers.map((answer) => ({
    meetingId: meeting._id, opportunityId: deal._id, leadId: lead._id, capturedAt: creation.receivedAt,
    questionLabelSnapshot: answer.question_text, answerText: answer.text,
  })));
  const [setterCredit] = before.credits;
  expect(before.credits).toMatchObject([
    { role: "setter", opportunityId: deal._id, teamMemberId: setterTeamMemberId, attributedAt: submittedAt,
      source: { kind: "slack_qualification", slackUserId: qualifiedBy.slackUserId, qualificationEventId: qualification._id } },
    { meetingId: meeting._id, role: "dm_team", teamId: registry!.sourceTeamId, source: { kind: "booking_utm" } },
    { meetingId: meeting._id, role: "dm_closer", teamMemberId: expect.any(String),
      source: { kind: "booking_utm", dmCloserId: registry!.mediumId } },
    { meetingId: meeting._id, role: "closer", teamMemberId: registry!.teamMemberId,
      source: { kind: "booking_closer", userId: h.closerId } },
  ]);
  expect(setterCredit.meetingId).toBeUndefined();
  const evidenceEvents = before.events.filter(({ eventType }) =>
    eventType !== "opportunity.stage_changed" && eventType !== "lead.lifecycle_stage_changed");
  expect(evidenceEvents.map(({ metadata, ...event }) => ({
    ...event, metadata: metadata && JSON.parse(metadata),
  }))).toMatchObject([
    { eventType: "lead.slack_qualified", entityId: lead._id, leadId: lead._id, source: "pipeline",
      occurredAt: submittedAt, teamMemberId: setterTeamMemberId,
      metadata: { qualificationEventId: qualification._id, opportunityId: deal._id, resultKind: "created_opportunity" } },
    { eventType: "opportunity.created", entityId: deal._id, leadId: lead._id, source: "pipeline",
      occurredAt: deal.createdAt, teamMemberId: setterTeamMemberId, toStatus: "qualified",
      metadata: { source: "slack_qualified" } },
    { eventType: "meeting.created", entityId: meeting._id, leadId: lead._id, source: "pipeline",
      occurredAt: bookedAt, metadata: { opportunityId: deal._id, source: "calvana" } },
    { eventType: "slack_qualified_lead_booked", entityId: deal._id, leadId: lead._id, source: "pipeline",
      occurredAt: bookedAt, metadata: { leadId: lead._id, meetingId: meeting._id } },
  ]);
  const [touch, dealCreated] = evidenceEvents;
  for (const record of [lead, deal, instagram, qualification, setterCredit, touch, dealCreated]) {
    expect(record._creationTime).toBeLessThan(bookedAt);
  }
  expect(setterCredit._creationTime).toBeGreaterThan(qualification._creationTime);
  expect(touch._creationTime).toBeGreaterThan(setterCredit._creationTime);
  expect(dealCreated._creationTime).toBeGreaterThan(touch._creationTime);
});

it.each(["answer text", "DM credit link"] as const)(
  "rejects tracked copy retirement when the saved %s changes after preview", async (change) => {
    const { h, before, lookup, retire, registry } = await previewLiveCopyRetirement("tracked");
    await h.t.run(async ({ db }) => {
      if (change === "answer text") {
        const response = before.responses.find(({ questionLabelSnapshot }) => questionLabelSnapshot === trackedCopyQuestion.text)!;
        await db.patch("meetingFormResponses", response._id, { answerText: "Changed goal" });
      } else {
        const credit = before.credits.find(({ role }) => role === "dm_closer")!;
        await db.patch("dealAttributions", credit._id, { teamMemberId: registry!.teamMemberId });
      }
    });
    const changed = await retirementState(h);
    expect((await lookup(true, true, true)).retirement).toBeUndefined();
    await expect(retire()).resolves.toMatchObject({ applied: false });
    expect(await retirementState(h)).toStrictEqual(changed);
  },
);

it.each(["terminal unavailable", "nonquiet tail", "copy binding changed", "proof deadline", "expired history"] as const)(
  "preserves every row when a fresh retirement check encounters %s", async (failure) => {
    const { h, current, events, before, retire } = await previewLiveCopyRetirement();
    const [copy] = before.receipts;
    const change = { ...current, updated_at: iso(now),
      confirmation: { confirmed: false, confirmed_at: null, source: null } };
    const newTail = bookingHistoryEvent(8, "booking.unconfirmed", change, { confirmation: current.confirmation });
    const serve = historyResponses(current, events, { tail: failure === "nonquiet tail" ? [newTail] : [] });
    let afterDrift: typeof before | undefined;
    if (failure === "expired history") {
      vi.setSystemTime(now + 31 * day);
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() }));
      afterDrift = await retirementState(h);
    }
    stubCalvana(async url => {
      if (failure === "terminal unavailable" && url.pathname === "/v1/bookings/" + current.id)
        return Response.json({ message: "private terminal error" }, { status: 503 });
      if (url.searchParams.get("cursor") === "history-end") {
        if (failure === "copy binding changed" && !afterDrift) {
          await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, { bindingHash: "different" }));
          afterDrift = await retirementState(h);
        }
        if (failure === "proof deadline") vi.setSystemTime(now + 10 * 60_000);
      }
      return serve(url);
    });
    const result = await retire();
    expect(result).toMatchObject({ applied: false });
    expect(JSON.stringify(result)).not.toContain("private terminal error");
    if (failure === "copy binding changed") expect(afterDrift).toBeDefined();
    expect(await retirementState(h)).toStrictEqual(afterDrift ?? before);
  },
);

it.each(["contact", "attribution", "missing creation"] as const)(
  "withholds retirement on incomplete or contradictory %s evidence", async (failure) => {
    const { h, current, events, before, lookup, retire } = await previewLiveCopyRetirement();
    const changed = failure === "contact" ? {
      prospect: { ...current.prospect, email: "different@example.org", phone: "+12025550199" },
    } : failure === "attribution" ? {
      url_params: { utm_source: "private-source", utm_medium: "dm", utm_campaign: "private-campaign" },
    } : {};
    const log = (failure === "missing creation" ? events.slice(1) : events).map(event => ({
      ...event, data: { ...event.data, object: { ...event.data.object, ...changed } },
    }));
    const terminal = { ...current, ...changed };
    if (failure === "attribution")
      expect(await snapshotHash(parseCalvanaBooking(terminal))).toBe(before.receipts[0].snapshotHash);
    stubCalvana(historyResponses(terminal, log));
    const checked = await lookup(true, true, true);
    expect(checked.retirement).toBeUndefined();
    expect(JSON.stringify(checked.history.eventCheck ?? {})).not.toMatch(/different@example\.org|private-source|private-campaign/);
    await expect(retire()).resolves.toMatchObject({ applied: false });
    expect(await retirementState(h)).toStrictEqual(before);
  },
);

it("ties retirement to the original approver and current setup", async () => {
  const { h, lookup, approval, retire, before: untouched, other } = await previewLiveCopyRetirement();
  await expect(h.closer.action(api.calvana.bookingCheck.retireImport, approval)).rejects.toThrow();
  await expect(other.action(api.calvana.bookingCheck.retireImport, approval)).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(untouched);

  vi.setSystemTime(now + 1_000);
  await saveHistorySetup(h, (await h.connection())!.mappings!, 2);
  const before = await retirementState(h);
  const fresh = await lookup(true, true, true);
  expect(fresh.retirement?.key).toMatch(/^[a-f0-9]{64}$/);
  expect(fresh.retirement!.key).not.toBe(approval.key);
  await expect(retire()).resolves.toMatchObject({ applied: false });
  expect(await retirementState(h)).toStrictEqual(before);
});

it("checks the held import projection on a call applied from live events", async () => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture();
  const connection = await h.connection();
  const fetch = stubCalvana(historyResponses(current, events));
  const preview = await h.admin.query(api.calvana.settings.status, {});
  expect(preview.held.find(({ id }) => id === before.receipts[0]._id)).toMatchObject({
    checkOnly: true, mayReview: false, canSkipRoster: false, reason: expect.stringMatching(/check booking/i),
  });
  const recent = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "recent", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(recent.page.find(({ id }) => id === before.receipts[0]._id)).toMatchObject({
    checkOnly: true, mayReview: false, canSkipRoster: false, canDismiss: false,
  });
  expect(fetch).not.toHaveBeenCalled();
  const ordinary = await lookup(false, false);
  expect(ordinary.history.eventCheck).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();

  const checked = await lookup();
  const bookingPath = `/v1/bookings/${current.id}`;
  expect(fetch.mock.calls.map(([requestUrl]) => {
    const url = new URL(requestUrl);
    return [url.pathname, url.searchParams.get("cursor")];
  })).toEqual([[bookingPath, null], ["/v1/events", null], [bookingPath, null], ["/v1/events", "history-end"]]);
  expect(checked.linked).toMatchObject({ id: before.meetings[0]._id, sameSlot: true });
  expect(checked.history).toMatchObject({ held: 1, pending: 0, applied: 3, observedRevision: 7, appliedRevision: 7 });
  expect(checked.history.receipts).toEqual(ordinary.history.receipts);
  expect(checked.recovery).toBeUndefined();
  expect(checked.cancellation).toBeUndefined();
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.history.eventCheck).toMatchObject({ verified: false,
    message: "The booking event already linked this call. The earlier import proposal stays on hold. No changes were made.",
    changes: expect.arrayContaining([
      "The saved booking fields, including the update time, match revision 7.",
      "The copy matches an earlier approved setup with no booking linked at capture.",
      "The copy did not retain full answers, tracking, guests, video or confirmation. Earlier values cannot be compared.",
    ]) });
  expect(JSON.stringify(checked.history.eventCheck)).not.toMatch(/evt_|bkg_|mem_|[a-f0-9]{64}|@example|"key"/i);
  expect(await recoveryState(h)).toEqual(before);
  expect(await h.connection()).toEqual(connection);
});

it("separates the current setup from an ambiguous held import copy projection", async () => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture(false);
  // Video readiness can change without changing the fields saved in a copy.
  const first = events[0].data.object;
  events[1] = { ...events[1], data: { ...events[1].data,
    object: { ...events[1].data.object, updated_at: events[0].timestamp } } };
  const [copy] = before.receipts;
  const hash = await snapshotHash(parseCalvanaBooking(first));
  await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id,
    { snapshotHash: hash, eventId: "snapshot:" + current.id + ":" + hash + ":" + copy.bindingHash }));
  const state = await recoveryState(h);
  stubCalvana(historyResponses(current, events));
  const checked = await lookup(true, false);
  expect(checked.history.eventCheck).toMatchObject({ verified: false, message: expect.stringContaining("unresolved"),
    changes: expect.arrayContaining([
      "The copy matches the current setup with no booking linked at capture.",
      "The saved booking fields match more than one revision.",
    ]) });
  expect(checked.reconciliation).toBeUndefined();
  expect(await recoveryState(h)).toEqual(state);
});

it("drops the held import diagnosis when a signed event arrives during the final history read", async () => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture();
  const serve = historyResponses(current, events);
  const changed = { ...current, updated_at: iso(now), confirmation: { confirmed: false, confirmed_at: null, source: null } };
  const delivery = bookingHistoryEvent(8, "booking.unconfirmed", changed, { confirmation: current.confirmation });
  let during: Awaited<ReturnType<typeof recoveryState>> | undefined;
  stubCalvana(async (url) => {
    if (url.pathname === "/v1/events" && url.searchParams.get("cursor") === "history-end") {
      await h.receive(delivery);
      during = await recoveryState(h);
    }
    return serve(url);
  });

  const checked = await lookup();
  expect(during).toMatchObject({ objects: [{ observed: 8, applied: 7 }],
    receipts: [...before.receipts, expect.objectContaining({ eventId: delivery.id, state: "pending" })] });
  expect(checked.history.eventCheck).toEqual({ verified: false,
    message: "The saved booking history changed during this check. Check the booking again.", changes: [] });
  expect(checked.recovery).toBeUndefined();
  expect(checked.cancellation).toBeUndefined();
  expect(checked.reconciliation).toBeUndefined();
  expect(await recoveryState(h)).toEqual(during);
});

it.each([
  ["missing setup", "could not verify the setup"],
  ["different generation", "could not verify the setup"],
  ["ambiguous setup", "could not verify the setup"],
  ["binding", "copy reference"],
  ["command", "booking request exists"],
  ["attempted", "earlier review"],
  ["label", "Check the saved proposal"],
  ["event time", "Check the event, applied receipt"],
  ["update time", "No revision matches"],
  ["unverified actor", "who made this change"],
  ["newer invitation", "differs from the last event"],
  ["tail", "Another event arrived"],
  ["denied", "denied access to booking history"],
] as const)("keeps the held import copy separate on %s", async (change, reason) => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture();
  const [copy, , video] = before.receipts;
  await h.t.run(async ({ db }) => {
    const [prior] = await db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_changedAt",
      q => q.eq("tenantId", h.tenantId).eq("reason", "setup")).take(1);
    if (change === "missing setup") await db.patch("bookingProviderChanges", prior._id, { routes: undefined });
    if (change === "different generation") await db.patch("bookingProviderChanges", prior._id, {
      routes: { ...prior.routes!, generation: 2 },
    });
    if (change === "ambiguous setup") {
      const { _id, _creationTime, ...another } = prior;
      await db.insert("bookingProviderChanges", { ...another, version: 20 });
    }
    if (change === "binding") await db.patch("calvanaReceipts", copy._id, { bindingHash: "invalid" });
    if (change === "attempted") await db.patch("calvanaReceipts", copy._id, { attempts: 1 });
    if (change === "label") await db.patch("calvanaReceipts", copy._id, {
      proposal: { ...copy.proposal!, afterHost: "private prior label" },
    });
    if (change === "event time") await db.patch("calvanaReceipts", video._id, { occurredAt: video.occurredAt - 1 });
    if (change === "command") await db.insert("bookingCommands", {
      tenantId: h.tenantId, userId: h.adminId, requestId: "busy", key: "pending", fingerprint: "request",
      version: 2, provider: "calvana", generation: 1, state: "uncertain", operation: "reschedule",
      providerBookingId: current.id, createdAt: now, updatedAt: now,
    });
  });
  const terminal = { ...current };
  if (change === "update time") {
    terminal.updated_at = iso(now - 90_000);
    events[2] = bookingHistoryEvent(7, "booking.confirmed", terminal, events[2].data.previous);
  }
  if (change === "newer invitation") terminal.updated_at = iso(now);
  if (change === "unverified actor") events[1] = { ...events[1], actor: events[0].actor };
  const serve = historyResponses(terminal, events, { tail: change === "tail" ? [events[2]] : [] });
  stubCalvana(url => change === "denied" && url.pathname === "/v1/events"
    ? Response.json({ message: "private denial" }, { status: 403 }) : serve(url));
  const state = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(false);
  const explanation = JSON.stringify(checked.history.eventCheck);
  expect(explanation).toContain(reason);
  expect(explanation).not.toMatch(/already linked this call|private prior label|private denial|bkg_|evt_|@example|[a-f0-9]{64}/i);
  expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation).toBeUndefined();
  expect(await recoveryState(h)).toEqual(state);
});

it("limits the held import copy comparison to authorized admins and original unlinked proposals", async () => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture();
  const fetch = stubCalvana(historyResponses(current, events));
  await expect(h.closer.action(api.calvana.bookingCheck.lookup, { id: current.id, reviewLinkedHistory: true }))
    .rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const [copy] = before.receipts;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id,
    { proposal: { ...copy.proposal!, requiresOwner: true } }));
  expect((await lookup()).history.eventCheck).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([["server failure", "history is unavailable"], ["large response", "history is too large"]] as const)(
  "preserves the live booking when the held import terminal read returns a %s", async (failure, issue) => {
    const { h, current, events, before, lookup } = await heldLiveCopyFixture();
    const serve = historyResponses(current, events);
    let reads = 0;
    stubCalvana(url => {
      if (url.pathname === "/v1/bookings/" + current.id && ++reads > 1) {
        return failure === "large response" ? Response.json({ extra: "x".repeat(1024 * 1024) }) :
          Response.json({ message: "private failure" }, { status: 503 });
      }
      return serve(url);
    });
    const checked = await lookup();
    expect(checked.linked?.id).toBe(before.meetings[0]._id);
    expect(checked.history.eventCheck).toMatchObject({ verified: false, message: expect.stringContaining(issue) });
    expect(JSON.stringify(checked)).not.toContain("private failure");
    expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each([
  ["missing deal", "before lookup"], ["wrong person", "before lookup"],
  ["missing deal", "during initial read"], ["wrong person", "during initial read"],
  ["missing deal", "during history"], ["wrong person", "during history"],
] as const)("keeps the ordinary warning for a held import with a %s %s", async (change, when) => {
  const { h, current, events, before, lookup } = await heldLiveCopyFixture();
  const serve = historyResponses(current, events);
  let state: typeof before | undefined;
  const breakLink = async () => {
    if (change === "missing deal") await h.t.run(({ db }) => db.delete("opportunities", before.deals[0]._id));
    else {
      const leadId = await seedPerson(h, "another@example.org");
      await h.t.run(({ db }) => db.patch("calvanaObjects", before.objects[0]._id, { leadId }));
    }
    state = await recoveryState(h);
  };
  if (when === "before lookup") await breakLink();
  const fetch = stubCalvana(async url => {
    if (!state && (when === "during initial read" || url.searchParams.get("cursor") === "history-end")) await breakLink();
    return serve(url);
  });
  const checked = await lookup();
  expect(checked.warnings).toContain("The booking link and CRM records do not agree. Check the meeting and deal before importing.");
  expect(checked.history.eventCheck).toBeUndefined();
  expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(when === "during history" ? 4 : 1);
  expect(await recoveryState(h)).toEqual(state);
});

async function linkedReconciliationFixture(
  scenario: keyof typeof linkedReconciliationRevisions,
  withForm = scenario === "two host moves and conducted",
  contactVariant?: LinkedContactAnswerVariant,
  amendHistory?: (deliveries: HistoryDelivery[]) => void,
  earlierMemberMove = false,
) {
  const cancel = scenario.endsWith("cancellation");
  const contactAnswer = scenario === "contact answer cancellation";
  const diagnoseCancellation = contactAnswer && contactVariant === "tracked case mismatch";
  const importedMove = scenario.startsWith("imported move ");
  const noShow = scenario === "prospect no-show attendance";
  const future = scenario === "future cancellation";
  const prospectMove = scenario === "prospect move";
  const memberMove = scenario === "member move";
  const conductedAfterMoves = scenario === "two host moves and conducted";
  const moveDuringMiddle = scenario === "two host moves during middle slot" || conductedAfterMoves;
  const twoMoves = scenario === "two host moves" || moveDuringMiddle;
  const move = prospectMove || memberMove || twoMoves;
  const drift = scenario === "elapsed cancellation" || memberMove;
  const confirmed = future || contactAnswer || importedMove || scenario === "confirmed attendance" || prospectMove;
  const firstRevision = linkedReconciliationRevisions[scenario];
  const bookedAt = now - 2 * day;
  const startAt = now + (conductedAfterMoves ? 3 * hour : hour);
  const endAt = startAt + hour;
  vi.setSystemTime(bookedAt - hour);
  const h = await fixture();
  const intake = withForm || contactAnswer || importedMove || scenario === "confirmed attendance" || prospectMove
    ? await withInstagramForm(h) : undefined;
  const connection = (await h.connection())!;
  const otherMember = { id: "mem_operator", email: "operator@example.com", name: "Operator",
    active: true, takesCalls: false, pickable: false };
  const secondHost = { id: "mem_second_closer", email: "second-closer@example.com", name: "Second closer",
    active: true, takesCalls: true, pickable: true };
  const staff = scenario === "attendance" || prospectMove;
  const secondCloserId = prospectMove ? await h.t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_second_closer", email: secondHost.email,
      fullName: secondHost.name, role: "closer", isActive: true,
    });
    await ensureUserTeamMember(ctx, userId);
    return userId;
  }) : undefined;
  const secondContact = {
    id: "qst_contact_email", text: "Contact email", type: "email", required: true, contact: "email", options: [],
  };
  if (future || staff || memberMove || contactAnswer || conductedAfterMoves) await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...connection.catalog,
      members: [...connection.catalog.members, otherMember, ...(prospectMove ? [secondHost] : [])],
      calendars: prospectMove ? connection.catalog.calendars.map((calendar) => ({
        ...calendar, hosts: [...calendar.hosts, secondHost.id],
      })) : connection.catalog.calendars,
      forms: contactAnswer ? connection.catalog.forms.map((form) => ({
        ...form,
        updatedAt: iso(bookedAt - day),
        questions: [
          ...form.questions.map((q) => ({ ...q, contact: "none", required: true })),
          ...(contactVariant === "misleading second contact" || contactVariant === "unanswered required contact"
            ? [secondContact] : []),
        ],
      })) : connection.catalog.forms,
    },
  }));
  const mappings = secondCloserId ? { ...connection.mappings!,
    hosts: [...connection.mappings!.hosts, { memberId: secondHost.id, userId: secondCloserId }],
  } : connection.mappings!;
  if (conductedAfterMoves || diagnoseCancellation) await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  await saveHistorySetup(h, mappings, 0);

  const original = {
    ...linkedHistoryBooking(), booked_at: iso(bookedAt), created_at: iso(bookedAt), updated_at: iso(bookedAt),
    host: { id: booking.host.id, name: "Closer", email: "closer@example.com" },
    start_at: iso(contactAnswer || importedMove ? startAt + day : startAt),
    end_at: iso(contactAnswer || importedMove ? endAt + day : endAt),
    ...(diagnoseCancellation && {
      prospect: { ...linkedHistoryBooking().prospect, email: booking.prospect.email.toUpperCase() },
    }),
    url_params: importedMove || diagnoseCancellation
      ? { utm_source: "private-source", utm_medium: "private-medium", utm_campaign: "private-campaign" }
      : contactVariant === "campaign" ? { utm_source: "private-campaign" } : {},
    channel: contactVariant === "channel" ? "private-channel" : null,
    booked_by: staff ? { id: otherMember.id, email: otherMember.email, name: otherMember.name } : null,
    ...(intake && {
      form: { ...intake.form, name: "Intake" }, submission_id: "sub_sync_form",
      answers: intake.answers.map((a) => {
        const email = booking.prospect.email;
        const answer = contactAnswer ? (contactVariant === "case mismatch" ? email.toUpperCase() :
          contactVariant === "padded answer" ? ` ${email} ` : email) : a.value;
        return { ...a, value: contactVariant === "submitted value" ? "another@example.net" : answer,
          text: contactVariant === "displayed value" ? "another@example.net" : answer, truncated: false };
      }),
    }),
  };
  if (contactVariant === "misleading second contact") original.answers!.push({
    question_id: secondContact.id, question_text: secondContact.text, type: secondContact.type,
    value: "another@example.net", text: "another@example.net", truncated: false,
  });
  if (contactVariant === "form edited after start") original.created_at = iso(bookedAt - day - 1);
  if (contactVariant === "submission after booking") original.created_at = iso(bookedAt + 1);
  if (contactVariant === "valid profile link") {
    const link = "instagram.com/coach?ref=user@example.com";
    original.prospect.email = link;
    Object.assign(original.answers![0], { text: link, value: link });
  }
  const ready = { ...original, updated_at: iso(bookedAt + 60_000), conferencing: { provider: "zoom", status: "ready" } };
  const beforeConfirmation = contactAnswer ? {
    ...ready, updated_at: iso(bookedAt + 120_000), start_at: iso(startAt), end_at: iso(endAt), reschedule_count: 1,
  } : ready;
  const confirmationAt = Date.parse(beforeConfirmation.updated_at) + 60_000;
  const confirmedBooking = confirmed ? {
    ...beforeConfirmation, updated_at: iso(confirmationAt),
    confirmation: { confirmed: true, confirmed_at: iso(confirmationAt), source: "email" },
  } : ready;
  const created = bookingHistoryEvent(firstRevision, "booking.created", original, null);
  if (staff) Object.assign(created.actor, { type: "member", member_id: otherMember.id });
  const video = bookingHistoryEvent(firstRevision + 1, "booking.updated", ready,
    { conferencing: original.conferencing }, "conferencing");
  const prefix = [created, video];
  if (contactAnswer) {
    const move = bookingHistoryEvent(firstRevision + 2, "booking.rescheduled", beforeConfirmation,
      { start_at: ready.start_at, end_at: ready.end_at });
    if (contactVariant === "different move actor") Object.assign(move.actor, { type: "member", member_id: booking.host.id });
    prefix.push(move);
  }
  if (confirmed) prefix.push(bookingHistoryEvent(firstRevision + prefix.length, "booking.confirmed", confirmedBooking,
    { confirmation: beforeConfirmation.confirmation }));
  const anchor = importedMove ? {
    ...confirmedBooking, updated_at: iso(confirmationAt + 60_000), start_at: iso(startAt), end_at: iso(endAt),
    reschedule_count: 1, confirmation: ready.confirmation,
  } : confirmedBooking;
  if (importedMove) prefix.push(bookingHistoryEvent(firstRevision + prefix.length, "booking.rescheduled", anchor, {
    start_at: confirmedBooking.start_at, end_at: confirmedBooking.end_at, confirmation: confirmedBooking.confirmation,
  }));
  const anchorRevision = prefix.at(-1)!.revision;

  if (conductedAfterMoves || diagnoseCancellation) {
    vi.setSystemTime(now - 121_000);
    await h.t.run(async (ctx) => {
      const tenant = (await ctx.db.get("tenants", h.tenantId))!;
      await recordProviderChange(ctx, tenant, h.adminId, "switch", { selected: "calvana" });
    });
    vi.setSystemTime(now - 120_000);
    await observeBooking(h, original);
    vi.setSystemTime(now - 110_000);
    await observeBooking(h, ready);
    if (conductedAfterMoves) {
      // Here the video revision persisted through another setup approval.
      vi.setSystemTime(now - 105_000);
      await saveHistorySetup(h, mappings, 2);
    }
    vi.setSystemTime(now - 100_000);
    await observeBooking(h, beforeConfirmation);
  } else if (!contactAnswer) {
    vi.setSystemTime(now - 120_000);
    await observeBooking(h, ready);
    const [earlierCopy] = (await h.state()).receipts;
    await h.admin.mutation(api.calvana.inbox.review, { id: earlierCopy._id, decision: "dismiss" });
  }
  vi.setSystemTime(now - 60_000);
  await saveHistorySetup(h, mappings, conductedAfterMoves ? 3 : diagnoseCancellation ? 2 : 1);
  // Keep the original CRM fields clean even in tests where the authenticated
  // history carries tracking parameters or disagrees on the raw answer.
  const approved = contactAnswer && !diagnoseCancellation ? {
    ...anchor, url_params: {}, channel: null,
    answers: anchor.answers!.map((a) => a.question_id === intake!.answers[0].question_id
      ? { ...a, value: booking.prospect.email, text: booking.prospect.email } : a),
  } : anchor;
  await observeBooking(h, approved);
  const copy = (await h.state()).receipts.at(-1)!;
  vi.setSystemTime(now);
  if (conductedAfterMoves || diagnoseCancellation) {
    stubCalvana(historyResponses(approved, []));
    const { rows: [proposal] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(proposal?.key, proposal?.issue).toEqual(expect.any(String));
    await expect(h.admin.action(api.calvana.upcoming.applyOne, { id: approved.id, key: proposal.key! }))
      .resolves.toEqual({ imported: true });
  } else {
    stubCalvana(() => Response.json(approved));
    await h.admin.mutation(api.calvana.inbox.review, { id: copy._id, decision: "retry" });
    await h.process(copy._id);
  }

  if (prospectMove) {
    const submittedAt = now + 5 * 60_000;
    vi.setSystemTime(submittedAt);
    const qualification = await submitFixtureQualification(h, submittedAt, "U1");
    expect(qualification).toMatchObject({ kind: "existing_opportunity_bump" });
  }

  const middleStart = now + (conductedAfterMoves ? hour : 3 * hour);
  const at = moveDuringMiddle ? middleStart + 10 * 60_000 : cancel || move ? now + 30 * 60_000 : endAt + 60_000;
  const moved = (prior: typeof anchor, starts: number, changedAt: number) => ({
    ...prior, start_at: iso(starts), end_at: iso(starts + hour), updated_at: iso(changedAt),
  });
  const middle = moved(anchor, middleStart, now + 10 * 60_000);
  const lastMoveStart = now + (earlierMemberMove ? 45 * 60_000 : twoMoves ? 6 * hour : prospectMove ? 2 * day : day);
  const movedTerminal = {
    ...moved(twoMoves ? middle : anchor, lastMoveStart, at),
    ...(prospectMove && {
      host: { id: secondHost.id, email: secondHost.email, name: secondHost.name },
      reschedule_count: 1, confirmation: { confirmed: false, confirmed_at: null, source: null },
    }),
  };
  const attendance = noShow ? "no_show_prospect" : "conducted";
  const recordedAt = conductedAfterMoves ? lastMoveStart + hour + 60_000 : at;
  const terminal = move && !conductedAfterMoves ? movedTerminal : cancel ? {
    ...anchor, status: "cancelled", attendance: "cancelled", free: true, conferencing: null, updated_at: iso(at),
    outcome: { status: "cancelled",
      recorded_at: iso(contactVariant === "outcome before import" ? now - 1 :
        contactVariant === "outcome at import" ? now : at),
      recorded_by: "host", cancel_reasons: [] },
  } : {
    ...(conductedAfterMoves ? movedTerminal : anchor), attendance, updated_at: iso(recordedAt + 1_000),
    outcome: { status: attendance, recorded_at: iso(recordedAt), recorded_by: "system", cancel_reasons: [] },
  };
  const firstMove = bookingHistoryEvent(anchorRevision + 1, "booking.rescheduled", twoMoves ? middle : movedTerminal, {
    start_at: anchor.start_at, end_at: anchor.end_at,
    ...(prospectMove && { host: anchor.host, confirmation: anchor.confirmation }),
  });
  const earlyJoin = { ...bookingHistoryEvent(anchorRevision + 2, "booking.host_joined", middle, null),
    timestamp: iso(moveDuringMiddle ? middleStart + 5 * 60_000 : now + 20 * 60_000) };
  const secondMove = bookingHistoryEvent(anchorRevision + 3, "booking.rescheduled", movedTerminal,
    { start_at: middle.start_at, end_at: middle.end_at });
  if (moveDuringMiddle) secondMove.timestamp = iso(at + 60_000);
  for (const delivery of twoMoves ? [firstMove, earlyJoin, secondMove] : memberMove ? [firstMove] : []) {
    Object.assign(delivery.actor, { type: "member", member_id: memberMove ? otherMember.id : original.host.id });
  }
  const suffix = conductedAfterMoves ? [firstMove, earlyJoin, secondMove,
    { ...bookingHistoryEvent(anchorRevision + 4, "booking.host_joined", movedTerminal, null),
      actor: earlyJoin.actor, timestamp: iso(lastMoveStart + 1_000) },
    { ...bookingHistoryEvent(anchorRevision + 5, "booking.prospect_joined", movedTerminal, null),
      timestamp: iso(lastMoveStart + 2_000) },
    { ...bookingHistoryEvent(anchorRevision + 6, "booking.outcome_recorded", terminal,
      { attendance: "upcoming", outcome: null }, "attendance"), timestamp: iso(recordedAt + 2_000) },
  ] : move ? (twoMoves ? [firstMove, earlyJoin, secondMove] : [firstMove]) :
    cancel ? [bookingHistoryEvent(anchorRevision + 1, "booking.cancelled", terminal,
    { status: "scheduled", attendance: "upcoming", outcome: null })] : [
    { ...bookingHistoryEvent(anchorRevision + 1, "booking.host_joined", anchor, null), timestamp: iso(startAt + 1_000) },
    ...(noShow ? [] : [
      { ...bookingHistoryEvent(anchorRevision + 2, "booking.prospect_joined", anchor, null), timestamp: iso(startAt + 2_000) },
    ]),
    { ...bookingHistoryEvent(anchorRevision + (noShow ? 2 : 3), "booking.outcome_recorded", terminal,
      { attendance: "upcoming", outcome: null }, "attendance"), timestamp: iso(at + 2_000) },
  ];
  if (!move) Object.assign(suffix[0].actor, {
    type: "member",
    member_id: future || (contactAnswer && contactVariant !== "booked host cancellation") ? otherMember.id : original.host.id,
  });
  const events = [...prefix, ...suffix];
  // Change the events before ingesting them so the retained bodies and the
  // authenticated log agree even for deliberately unsupported histories.
  amendHistory?.(events);
  const last = suffix.at(-1)!;
  const reviewedAt = conductedAfterMoves ? recordedAt + 60_000 : earlierMemberMove ? now + 35 * 60_000 :
    future ? startAt - 60_000 : moveDuringMiddle ? now + 5 * hour : endAt + 2 * 60_000;
  vi.setSystemTime(reviewedAt);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: reviewedAt }));
  // Process the real late deliveries before looking up the full linked history.
  stubHistoryCheck(terminal, created, [video]);
  const receive = conductedAfterMoves || diagnoseCancellation ? async (item: HistoryDelivery) => {
    await h.t.action((ctx) => ingest(ctx, connection, JSON.stringify(item), true));
  } : h.receive;
  const failCancellation = async () => {
    const failed = (await h.state()).receipts.find(({ eventId }) => eventId === last.id)!;
    stubCalvana(() => new Response(null, { status: 503 }));
    for (let attempt = 0; attempt < 4; attempt++) await h.process(failed._id);
  };
  if (diagnoseCancellation) {
    // A log delivery can retry before its predecessors are discovered.
    await receive(last);
    await failCancellation();
  }
  for (const item of prefix) await receive(item);
  const received = (await h.state()).receipts;
  const createdRow = received.find(({ eventId }) => eventId === created.id)!;
  const videoRow = received.find(({ eventId }) => eventId === video.id)!;
  await h.process(createdRow._id);
  await h.process(videoRow._id);
  if (!diagnoseCancellation) {
    for (const item of suffix) await receive(item);
  }
  const processingFailed = diagnoseCancellation || (!contactAnswer && !importedMove && (cancel || confirmed || memberMove));
  if (processingFailed && !diagnoseCancellation) await failCancellation();
  if (drift) await observeBooking(h, terminal);

  const id = original.id;
  const respond = historyResponses(terminal, events);
  const lookup = (reviewLinkedChanges = true, reviewLinkedMoves = false) => h.admin.action(api.calvana.bookingCheck.lookup,
    { id, reviewLinkedHistory: true, ...(reviewLinkedChanges ? { reviewLinkedChanges } : {}),
      ...(reviewLinkedMoves ? { reviewLinkedMoves } : {}) });
  const reconcile = (key: string) => h.admin.action(api.calvana.bookingCheck.reconcileLinked, { id, key });
  const readResult = (reviewLinkedMoves = false) => h.admin.query(api.calvana.bookingCheck.linkedResult,
    { id, ...(reviewLinkedMoves ? { reviewLinkedMoves } : {}) });
  const queue = () => h.closer.query(api.closer.dashboard.getMeetingsNeedingOutcome, { before: endAt + hour });
  const before = await recoveryState(h);
  const [meeting] = before.meetings;
  const [deal] = before.deals;
  const [lead] = before.leads;
  expect(before.meetings).toMatchObject([{ opportunityId: deal._id,
    calvanaBookingId: id, scheduledAt: startAt, assignedCloserId: h.closerId, status: "scheduled",
    createdAt: bookedAt, calvanaConfirmed: confirmed && !importedMove, calvanaFree: false,
    calvanaEvidence: { attendance: "upcoming" } }]);
  expect(before.receipts.find(({ _id }) => _id === copy._id)).toMatchObject({ state: "applied", meetingId: meeting._id,
    reviewedBy: h.adminId, reviewedAt: now, receivedAt: copy.receivedAt, proposal: { requiresOwner: false } });
  if (conductedAfterMoves || diagnoseCancellation) {
    const earlier = before.receipts.filter((r) => r.baseline && r._id !== copy._id);
    expect(earlier).toHaveLength(3);
    for (const row of earlier) {
      expect(row).toMatchObject({ state: "ignored", coveredBy: copy._id });
      expect(row.receivedAt).toBeLessThan(copy.receivedAt);
      expect(row.reviewedBy).toBeUndefined();
      expect(row.reviewedAt).toBeUndefined();
    }
  }
  expect(before.deals).toMatchObject([{ leadId: lead._id, firstMeetingId: meeting._id,
    assignedCloserId: h.closerId, stage: "booked", outcome: "open" }]);
  expect(before.credits).toMatchObject([{ meetingId: meeting._id, opportunityId: deal._id,
    role: "closer", source: { kind: "booking_closer", userId: h.closerId } }]);
  expect(before.objects).toMatchObject([{ baselineAt: now, applied: created.revision, observed: last.revision,
    meetingId: meeting._id, leadId: lead._id }]);
  expect(before.receipts.filter((row) => !row.baseline).sort((a, b) => a.revision - b.revision)).toMatchObject(events.map((item, index) => ({
    eventId: item.id, revision: item.revision, occurredAt: index === 0 ? bookedAt : Date.parse(item.timestamp),
    state: index === 0 ? "ignored" : index === 1 || (item === last && processingFailed) ? "held" : "pending",
  })));
  expect(before.receipts.find(({ _id }) => _id === createdRow._id)?.body).toBeUndefined();
  expect(before.receipts.find(({ _id }) => _id === videoRow._id)?.reason).toContain("predates a reviewed import");
  if (processingFailed) expect(before.receipts.find(({ eventId }) => eventId === last.id)).toMatchObject({
    attempts: 4, reason: expect.stringMatching(/processing failed/i), body: expect.any(String),
  });
  const driftId = before.objects[0].driftReceiptId;
  if (drift) expect(before.receipts.find(({ _id }) => _id === driftId)).toMatchObject({ state: "held", baseline: true,
    proposal: { requiresOwner: true, fromId: meeting._id, after: Date.parse(terminal.start_at), status: terminal.status } });
  if (!amendHistory) {
    expect(Date.parse(created.timestamp)).toBe(bookedAt);
    expect(Date.parse(prefix.at(-1)!.timestamp)).toBeLessThan(copy.receivedAt);
    expect(suffix.every(({ timestamp }) => Date.parse(timestamp) > now)).toBe(true);
  }
  if (cancel) {
    expect(Date.parse(last.timestamp)).toBeLessThan(startAt);
    expect(reviewedAt < startAt).toBe(future);
  }
  return { h, id, at, startAt, reviewedAt, anchorRevision, last, prefix, suffix, before, meeting, deal, lead, terminal,
    respond, lookup, reconcile, readResult, queue, driftId, secondCloserId, middle };
}

async function linkedContactAnswerFixture(variant?: LinkedContactAnswerVariant) {
  const f = await linkedReconciliationFixture("contact answer cancellation", true, variant);
  const args = { id: f.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedContactAnswers: true };
  const check = () => f.h.admin.action(api.calvana.bookingCheck.lookup, args);
  const { before, meeting, lead, terminal } = f;
  expect(before.receipts.filter(({ baseline }) => baseline)).toHaveLength(1);
  expect(before.receipts.filter(({ baseline }) => !baseline).map(({ revision, state }) => [revision, state])).toEqual([
    [4, "ignored"], [5, "held"], [6, "pending"], [7, "pending"], [8, "pending"],
  ]);
  expect(before.receipts.find(({ revision }) => revision === 4)?.body).toBeUndefined();
  expect(before.objects[0].driftReceiptId).toBeUndefined();
  expect(meeting.utmParams).toBeUndefined();
  expect(meeting.attributionResolution).toBe("none");
  expect(before.identifiers).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "email", value: terminal.prospect.email, leadId: lead._id,
      source: "calvana_booking", sourceMeetingId: meeting._id, confidence: "verified" }),
    expect.objectContaining({ type: "phone", value: terminal.prospect.phone, leadId: lead._id,
      source: "calvana_booking", sourceMeetingId: meeting._id, confidence: "verified" }),
  ]));
  return { ...f, check };
}

const cancellationDiagnosis = /Calvana canceled[\s\S]*capitalization[\s\S]*campaign/i;

async function cancellationDiagnosisFixture(amendHistory?: (events: HistoryDelivery[]) => void) {
  const f = await linkedReconciliationFixture("contact answer cancellation", true, "tracked case mismatch", amendHistory);
  const check = () => f.h.admin.action(api.calvana.bookingCheck.lookup, {
    id: f.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedContactAnswers: true,
  });
  return { ...f, check };
}

it("explains a linked Calvana cancellation held on the answer spelling and campaign evidence", async () => {
  const f = await cancellationDiagnosisFixture();
  const { h, before, prefix, terminal, last, meeting } = f;
  const applied = before.receipts.find((row) => row.baseline && row.state === "applied")!;
  expect(applied.snapshotHash).toBe(await snapshotHash(parseCalvanaBooking(prefix.at(-1)!.data.object)));
  const earlier = before.receipts.filter((row) => row.baseline && row.state === "ignored");
  expect(earlier).toHaveLength(3);
  expect(earlier.every((row) => row.coveredBy === applied._id && row.receivedAt < applied.receivedAt)).toBe(true);
  expect(before.receipts.find((row) => row.eventId === prefix[0].id))
    .toMatchObject({ state: "ignored", fromLog: true, meetingId: meeting._id });
  expect(before.receipts.find((row) => row.eventId === last.id))
    .toMatchObject({ state: "held", fromLog: true, attempts: 4, body: expect.any(String) });
  expect(terminal.answers?.[0]).toMatchObject({ value: booking.prospect.email, text: booking.prospect.email });
  expect(terminal.prospect.email).toBe(booking.prospect.email.toUpperCase());
  expect(before.identifiers).toContainEqual(expect.objectContaining({
    type: "instagram", value: booking.prospect.email, sourceMeetingId: meeting._id,
  }));
  expect(before.credits.map(({ role }) => role)).toEqual(["closer"]);

  const fetch = stubCalvana(f.respond);
  const checked = await f.check();
  expect(checked.reconciliationIssue).toMatch(cancellationDiagnosis);
  expect(checked.history.eventCheck?.verified).toBe(false);
  expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation ?? checked.retirement).toBeUndefined();
  expect(checked.current.instagram).toBeUndefined();
  expect(checked.person?.evidence.join(" ")).not.toMatch(/Instagram/i);
  expect(JSON.stringify([checked.reconciliationIssue, checked.history.eventCheck]))
    .not.toMatch(/prospect@example\.com|private-(source|medium|campaign)|(?:bkg|sub|mem|evt)_|[a-f0-9]{64}/i);
  expect(fetch.mock.calls.some(([input]) => new URL(input).searchParams.get("cursor") === "history-end")).toBe(true);
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["cancellation recorded before import", "different saved cancellation", "invalid earlier move", "new tail event"] as const)(
  "withholds the linked cancellation diagnosis with %s",
  async (problem) => {
    const f = await cancellationDiagnosisFixture((events) => {
      if (problem === "cancellation recorded before import") {
        const { outcome } = events.at(-1)!.data.object as { outcome: { recorded_at: string } };
        outcome.recorded_at = iso(now - 1);
      }
      if (problem === "invalid earlier move") Object.assign(events[2].data.previous!, { end_at: iso(now + 3 * day) });
    });
    if (problem === "different saved cancellation") {
      const receipt = f.before.receipts.find(({ eventId }) => eventId === f.last.id)!;
      const changed = { ...f.last, data: { ...f.last.data, previous: { status: "scheduled" } } };
      const body = await seal({ tenantId: f.h.tenantId, workspaceId }, "event:" + f.last.id, JSON.stringify(changed));
      await f.h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { body }));
    }
    const before = await recoveryState(f.h);
    stubCalvana(problem === "new tail event"
      ? historyResponses(f.terminal, [...f.prefix, ...f.suffix], { tail: [f.last] })
      : f.respond);
    const checked = await f.check();
    expect(checked.reconciliationIssue ?? "").not.toMatch(/Calvana canceled/i);
    expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation ?? checked.retirement).toBeUndefined();
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(before);
  },
);

it("requires roster evidence tied to the preserved approval after rotation in a linked contact review", async () => {
  const f = await linkedContactAnswerFixture();
  const { h } = f;
  stubCalvana(f.respond);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
  expect((await f.check()).reconciliation).toBeUndefined();
  await h.t.run(async ({ db }) => {
    const setup = (await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", h.tenantId).eq("reason", "setup")).order("desc").first())!;
    const acceptedAt = now - 30_000;
    await db.insert("calvanaRosterChanges", {
      tenantId: h.tenantId, workspaceId, calendarId: booking.calendar.id, generation: 2,
      setupId: setup._id, setupVersion: setup.version, previousCheckedAt: acceptedAt - 1_000,
      checkedAt: acceptedAt - 100, acceptedAt, previousHosts: [booking.host.id], hosts: [booking.host.id],
    });
    await db.patch("calvanaConnections", h.connectionId, { rosterAt: acceptedAt });
  });
  const restored = await f.check();
  expect(restored.reconciliation?.effect, restored.reconciliationIssue ?? restored.history.eventCheck?.message).toBe("cancel");
  // The next admin re-saved a cached list. Discovery of drift later
  // invalidated the cached setup as far back as the check before import.
  await h.t.run(async ({ db }) => {
    const saved = (await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", h.tenantId).eq("reason", "setup")).order("desc").first())!;
    const { _id, _creationTime, ...data } = saved;
    const routes = { ...saved.routes!, generation: 2 };
    await db.insert("bookingProviderChanges", {
      ...data, routes, version: saved.version + 1, changedAt: now + 5_000, invalidatedAt: now - 30_100,
    });
    await db.insert("bookingProviderChanges", {
      ...data, routes, version: saved.version + 2, changedAt: now + 6_000,
    });
    await db.patch("calvanaConnections", h.connectionId, { approvedAt: now + 6_000 });
    await db.patch("tenants", h.tenantId, { bookingProviderVersion: saved.version + 2 });
  });
  expect((await f.check()).reconciliation).toBeUndefined();
});

it("reconciles a linked contact answer only with the current client and applies only the cancellation", async () => {
  const f = await linkedContactAnswerFixture();
  const { h, before, meeting, deal, lead, terminal } = f;
  expect(lead.socialHandles).toEqual([{ type: "instagram", handle: terminal.prospect.email }]);
  expect(before.identifiers).toContainEqual(expect.objectContaining({
    type: "instagram", value: terminal.prospect.email, leadId: lead._id, sourceMeetingId: meeting._id,
  }));
  expect(before.responses).toMatchObject([{ meetingId: meeting._id, leadId: lead._id,
    questionLabelSnapshot: "Instagram", answerText: terminal.prospect.email }]);
  expect(f.reviewedAt).toBeGreaterThan(f.startAt + hour);
  const fetch = stubCalvana(f.respond);
  const old = await f.lookup();
  expect(old.reconciliation).toBeUndefined();
  expect(old.reconciliationIssue).toMatch(/displayed Instagram answer.*valid handle/i);
  const identity = await import("../leads/identityResolution");
  const inspect = vi.spyOn(identity, "inspectBookingIdentity");
  let preview: Awaited<ReturnType<typeof f.check>>;
  try {
    preview = await f.check();
    expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [, input] of inspect.mock.calls) {
      expect(input).toMatchObject({ email: terminal.prospect.email, phone: terminal.prospect.phone });
      expect(input.socialHandle).toBeUndefined();
    }
  } finally {
    inspect.mockRestore();
  }
  expect(preview.current.instagram).toBeUndefined();
  expect(preview.person?.evidence.join(" ")).not.toMatch(/instagram/i);
  expect(preview.reconciliation, preview.reconciliationIssue).toMatchObject({
    anchor: 7, through: 8, effect: "cancel", at: f.at,
    decisions: expect.arrayContaining([
      expect.stringMatching(/move.*already in the approved copy/i),
      expect.stringMatching(/email/i),
      expect.stringMatching(/apply the cancellation and close the deal as lost/i),
    ]),
  });
  expect(preview.reconciliation!.decisions.join(" ")).not.toContain(terminal.prospect.email);
  expect(await recoveryState(h)).toEqual(before);
  const { key } = preview.reconciliation!;
  fetch.mockClear();
  const writer = await import("./apply");
  const spy = vi.spyOn(writer, "applySlot");
  try {
    expect(await f.reconcile(key)).toMatchObject({ applied: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][3]).toMatchObject({ revision: 8, type: "booking.cancelled" });
  } finally {
    spy.mockRestore();
  }
  const requests = fetch.mock.calls.map(([input]) => new URL(input));
  expect(requests.some((url) => url.pathname === `/v1/bookings/${f.id}`)).toBe(true);
  expect(requests.some((url) => url.pathname === "/v1/events" && url.searchParams.get("cursor") === "history-end")).toBe(true);
  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{ _id: meeting._id, opportunityId: deal._id, assignedCloserId: h.closerId,
    calvanaBookingId: f.id, calvanaFormId: meeting.calvanaFormId, calvanaSubmissionId: meeting.calvanaSubmissionId,
    calvanaProspectId: meeting.calvanaProspectId, calvanaCalendarId: meeting.calvanaCalendarId,
    calvanaHostId: meeting.calvanaHostId, scheduledAt: f.startAt,
    attributionResolution: "none", status: "canceled", canceledAt: f.at, calvanaCancellationLoss: true,
    calvanaConfirmed: true, calvanaFree: true,
    calvanaEvidence: { attendance: "cancelled", outcome: "cancelled", outcomeRecordedAt: f.at, outcomeRecordedBy: "host" },
  }]);
  expect(after.meetings[0].rescheduledFromMeetingId).toBeUndefined();
  expect(after.deals).toMatchObject([{ _id: deal._id, assignedCloserId: h.closerId, leadId: lead._id,
    stage: "closed", outcome: "lost", lostAt: f.at, lostReason: "canceled" }]);
  expect(after.deals[0].lostByUserId).toBeUndefined();
  const contact = ({ _id, fullName, email, phone, socialHandles, customFields, customFieldLabels }: typeof lead) => ({
    _id, fullName, email, phone, socialHandles, customFields, customFieldLabels,
  });
  expect(after.leads.map(contact)).toEqual(before.leads.map(contact));
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.responses).toEqual(before.responses);
  expect(after.credits).toEqual(before.credits);
  expect(after.commands).toEqual(before.commands);
  const copy = before.receipts.find(({ baseline }) => baseline)!;
  expect(after.receipts.find(({ _id }) => _id === copy._id)).toEqual(copy);
  expect(after.receipts.filter(({ baseline }) => !baseline)).toMatchObject([4, 5, 6, 7, 8].map((revision) => ({
    revision, state: revision === 8 ? "applied" : "ignored", reviewedBy: h.adminId,
    ...(revision === 8 ? { meetingId: meeting._id } : { coveredBy: copy._id }),
    protectedDelivery: { kind: "reviewed", revision, digest: expect.any(String) },
  })));
  expect(after.receipts.filter(({ baseline }) => !baseline).every(({ body }) => body === undefined)).toBe(true);
  expect(after.objects).toMatchObject([{ applied: 8, observed: 8, meetingId: meeting._id, leadId: lead._id,
    linkedReview: { anchor: 7, through: 8, original: meeting._id, final: meeting._id, effect: "cancel", copy: copy._id,
      events: ["covered", "covered", "covered", "covered", "applied"].map((action) => ({ action })) },
  }]);
  const readback = { anchor: 7, through: 8, effect: "cancel", reviewedAt: f.reviewedAt, changed: false };
  expect((await f.lookup()).history.reconciled).toMatchObject(readback);
  const offline = stubCalvana(() => new Response(null, { status: 503 }));
  await expect(f.readResult()).resolves.toMatchObject(readback);
  await expect(f.reconcile(key)).resolves.toMatchObject({ applied: true });
  for (const item of [...f.prefix, ...f.suffix]) await h.receive(item);
  expect(offline).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(after);
});

it.each([
  "submitted value", "displayed value", "case mismatch", "padded answer", "misleading second contact",
  "unanswered required contact", "campaign", "channel", "booked host cancellation", "different move actor",
  "outcome before import", "outcome at import", "form edited after start", "submission after booking",
] as const)("keeps a linked contact answer held with conflicting provider evidence (%s)", async (variant) => {
  const f = await linkedContactAnswerFixture(variant);
  expect(f.lead.socialHandles).toEqual([{ type: "instagram", handle: f.terminal.prospect.email }]);
  stubCalvana(f.respond);
  const result = await f.check();
  expect(result.reconciliation).toBeUndefined();
  expect(result.reconciliationIssue).toBeTruthy();
  expect(result.reconciliationIssue).not.toMatch(/@|private-campaign|private-channel/);
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each([
  "another person's email", "another person's phone", "another person's Instagram key", "different profile phone",
  "unverified phone", "missing email", "other identifier source", "other source meeting",
  "alternate Instagram identifier", "alternate Instagram contact", "different deal with same provider prospect",
  "different stored answer", "pending submission recovery",
] as const)("keeps a linked contact answer held with conflicting CRM evidence (%s)", async (variant) => {
  const f = await linkedContactAnswerFixture();
  const { h, before, lead, meeting, terminal } = f;
  const type = variant === "another person's phone" || variant === "unverified phone" ? "phone" :
    variant === "another person's Instagram key" || variant === "alternate Instagram identifier" ? "instagram" : "email";
  const identifier = before.identifiers.find((row) => row.type === type)!;
  const other = variant.startsWith("another person") || variant === "different deal with same provider prospect"
    ? await seedPerson(h, "other-person@example.org") : undefined;
  await h.t.run(async ({ db }) => {
    if (variant.startsWith("another person")) {
      const { _id, _creationTime, ...fields } = identifier;
      await db.insert("leadIdentifiers", {
        ...fields, leadId: other!, sourceMeetingId: undefined, source: "manual_entry", createdAt: f.reviewedAt,
      });
    } else if (variant === "different profile phone") {
      await db.patch("leads", lead._id, { phone: "+12025550117" });
    } else if (variant === "unverified phone") {
      await db.patch("leadIdentifiers", identifier._id, { confidence: "inferred" });
    } else if (variant === "missing email") {
      await db.delete("leadIdentifiers", identifier._id);
    } else if (variant === "other identifier source") {
      await db.patch("leadIdentifiers", identifier._id, { source: "calendly_booking" });
    } else if (variant === "other source meeting" || variant === "different deal with same provider prospect") {
      const opportunityId = await db.insert("opportunities", {
        tenantId: h.tenantId, leadId: other ?? lead._id, source: "calendly", stage: "booked", outcome: "open",
        createdAt: now, updatedAt: now,
      });
      const otherMeetingId = await db.insert("meetings", {
        tenantId: h.tenantId, opportunityId, assignedCloserId: h.closerId, status: "scheduled",
        bookingProvider: variant === "other source meeting" ? "calendly" : "calvana",
        ...(variant === "different deal with same provider prospect" ? {
          calvanaBookingId: "bkg_different_deal", calvanaProspectId: terminal.prospect.id,
        } : {}),
        scheduledAt: f.startAt + 2 * day, durationMinutes: meeting.durationMinutes, createdAt: now,
      });
      if (variant === "other source meeting") {
        await db.patch("leadIdentifiers", identifier._id, { sourceMeetingId: otherMeetingId });
      }
    } else if (variant === "pending submission recovery") {
      await db.insert("calvanaObjects", {
        tenantId: h.tenantId, workspaceId, subjectId: meeting.calvanaSubmissionId!,
        observed: 3, applied: 3, recoveryAt: now, progress: "partial",
        prospectId: terminal.prospect.id, formId: meeting.calvanaFormId,
      });
    } else if (variant === "alternate Instagram identifier") {
      await db.patch("leadIdentifiers", identifier._id, { rawValue: "different_profile", value: "different_profile" });
    } else if (variant === "alternate Instagram contact") {
      await db.patch("leads", lead._id, { socialHandles: [
        ...lead.socialHandles!, { type: "instagram", handle: "different_profile" },
      ] });
    } else {
      await db.patch("meetingFormResponses", before.responses[0]._id, { answerText: "changed answer" });
    }
  });
  const held = await recoveryState(h);
  stubCalvana(f.respond);
  const result = await f.check();
  expect(result.reconciliation).toBeUndefined();
  expect(result.reconciliationIssue).toBeTruthy();
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(h)).toEqual(held);
});

it.each(["stored response", "mapped catalog contact field"] as const)(
  "rejects stale linked contact answer approval after a change to the %s", async (variant) => {
    const f = await linkedContactAnswerFixture();
    stubCalvana(f.respond);
    const { reconciliation, reconciliationIssue } = await f.check();
    expect(reconciliation, reconciliationIssue).toBeDefined();
    let during = f.before;
    let raced = false;
    stubCalvana(async (url) => {
      if (url.searchParams.has("cursor") && !raced) {
        raced = true;
        const { catalog } = (await f.h.connection())!;
        await f.h.t.run(async ({ db }) => {
          if (variant === "stored response")
            await db.patch("meetingFormResponses", f.before.responses[0]._id, { answerText: "changed answer" });
          else await db.patch("calvanaConnections", f.h.connectionId, {
            catalog: { ...catalog, forms: catalog.forms.map((form) => ({
              ...form, questions: form.questions.map((question) => ({ ...question, contact: "email" })),
            })) },
          });
        });
        during = await recoveryState(f.h);
      }
      return f.respond(url);
    });
    expect(await f.reconcile(reconciliation!.key)).toMatchObject({ applied: false });
    expect(raced).toBe(true);
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(during);
  },
);

it.each(["held by phone", "pending by email", "same prospect", "unreadable", "sent but held", "unrelated applied"] as const)(
  "checks another creation before offering a linked contact answer cancellation (%s)", async (scenario) => {
    const f = await linkedContactAnswerFixture();
    const { h, terminal } = f;
    const other = { ...booking, id: "bkg_competing", booked_at: iso(now + 120_000), updated_at: iso(now + 120_000), prospect: {
      id: scenario === "same prospect" ? terminal.prospect.id : "pro_competing",
      email: scenario === "pending by email" ? terminal.prospect.email : "other@example.net",
      phone: scenario === "held by phone" ? terminal.prospect.phone : "+12025550119",
    } };
    await h.receive(bookingHistoryEvent(15, "booking.created", other, null));
    const receipt = (await h.state()).receipts.find((r) => r.subjectId === other.id)!;
    if (scenario === "unrelated applied") {
      stubCalvana((url) => url.pathname === "/v1/events" ? page([]) : Response.json(other));
      await h.process(receipt._id);
      const applied = (await h.state()).receipts.find((r) => r._id === receipt._id)!;
      expect(applied.state, applied.reason).toBe("applied");
    } else {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, {
        state: scenario === "pending by email" ? "pending" : "held", identityKey: undefined,
        ...(scenario === "unreadable" ? { body: "unreadable" } : {}),
      }));
    }
    if (scenario === "sent but held" || scenario === "unrelated applied") {
      await h.t.run(({ db }) => db.insert("bookingCommands", {
        tenantId: h.tenantId, userId: h.adminId, provider: "calvana", operation: "create",
        requestId: "other", keyId: "key_other", key: "other", fingerprint: "other", generation: 1, version: 1,
        state: "sent", eventId: receipt.eventId, providerBookingId: other.id,
        createdAt: now, updatedAt: now,
      }));
    }
    const before = await recoveryState(h);
    stubCalvana(f.respond);
    const result = await f.check();
    if (scenario === "unrelated applied") expect(result.reconciliation, result.reconciliationIssue).toBeDefined();
    else {
      expect(result.reconciliation).toBeUndefined();
      expect(result.reconciliationIssue).toMatch(/competing bookings/i);
    }
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["log", "invitation"] as const)("stops a linked contact answer check when time runs out after the %s", async (step) => {
  const f = await linkedContactAnswerFixture();
  stubCalvana(f.respond);
  const { key } = (await f.check()).reconciliation!;
  const fetch = stubCalvana((url) => {
    if (step === "log" || url.pathname.startsWith("/v1/bookings/")) vi.setSystemTime(f.reviewedAt + 60_000);
    return f.respond(url);
  });
  expect(await f.reconcile(key)).toMatchObject({ applied: false });
  expect(fetch).toHaveBeenCalledTimes(step === "log" ? 1 : 2);
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each([undefined, "valid profile link"] as const)("keeps the linked contact answer deadline out of an ordinary cancellation (%s)", async (variant) => {
  const f = await linkedReconciliationFixture("elapsed cancellation", !!variant, variant);
  stubCalvana(f.respond);
  const { key } = (await f.lookup()).reconciliation!;
  const fetch = stubCalvana((url) => {
    if (url.pathname === "/v1/events" && !url.searchParams.has("cursor"))
      vi.setSystemTime(f.reviewedAt + 60_000);
    return f.respond(url);
  });
  expect(await f.reconcile(key)).toEqual({ applied: true });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(await f.readResult()).toMatchObject({ effect: "cancel" });
});

it.each(["sending", "uncertain", "sent", "single use", "booking lock", "contact lock", "expired"] as const)(
  "checks the linked contact answer again at commit (%s)", async (scenario) => {
    const f = await linkedContactAnswerFixture();
    const { h, deal, id, terminal } = f;
    stubCalvana(f.respond);
    const { key } = (await f.check()).reconciliation!;
    let raced = false;
    let during = f.before;
    stubCalvana(async (url) => {
      if (url.searchParams.has("cursor") && !raced) {
        raced = true;
        if (scenario === "expired") vi.setSystemTime(f.reviewedAt + 60_000);
        else {
          const lock = scenario === "single use" ? "single-use:" + deal._id :
            await sha256Hex(h.tenantId + ":" + (scenario === "booking lock" ? id :
              createLock(terminal.calendar.id, terminal.prospect.email)));
          const create = scenario === "sending" || scenario === "uncertain" || scenario === "sent";
          await h.t.run(({ db }) => db.insert("bookingCommands", {
            tenantId: h.tenantId, userId: h.adminId, provider: scenario === "single use" ? "calendly" : "calvana",
            operation: create ? "create" : "scheduling_link", lock: create ? "different-lock" : lock,
            requestId: "request", key: "key", keyId: "key_id", fingerprint: "test", generation: 1, version: 1,
            providerBookingId: "bkg_other", eventId: "evt_unseen", state: create ? scenario : "sending",
            createdAt: now, updatedAt: now,
          }));
        }
        during = await recoveryState(h);
      }
      return f.respond(url);
    });
    const answer = await f.reconcile(key);
    expect(raced).toBe(true);
    expect(answer).toMatchObject({ applied: false });
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(h)).toEqual(during);
  },
);

it("records one loss for overlapping confirmations of a linked contact answer after worker failures", async () => {
  const f = await linkedContactAnswerFixture();
  const cancel = f.before.receipts.find((r) => r.revision === 8)!;
  stubCalvana(() => new Response(null, { status: 503 }));
  for (let i = 0; i < 4; i++) await f.h.process(cancel._id);
  expect((await f.h.state()).receipts.find((r) => r._id === cancel._id)).toMatchObject({
    state: "held", attempts: 4, reason: expect.stringMatching(/processing failed/i),
  });
  stubCalvana(f.respond);
  const { key } = (await f.check()).reconciliation!;
  let overlap = false;
  stubCalvana(async (url) => {
    if (url.searchParams.has("cursor") && !overlap) {
      overlap = true;
      expect(await f.reconcile(key)).toMatchObject({ applied: true });
    }
    return f.respond(url);
  });
  expect(await f.reconcile(key)).toMatchObject({ applied: true });
  expect(overlap).toBe(true);
  const after = await recoveryState(f.h);
  expect(after.events.filter((e) => e.eventType === "opportunity.marked_lost")).toHaveLength(1);
  expect(after.meetings).toHaveLength(1);
  expect(after.credits).toEqual(f.before.credits);
});

it("rolls back a linked contact answer cancellation if the real writer changes the recorded contact", async () => {
  const f = await linkedContactAnswerFixture();
  stubCalvana(f.respond);
  const { reconciliation, reconciliationIssue } = await f.check();
  expect(reconciliation, reconciliationIssue).toBeDefined();
  const writer = await import("./apply");
  const apply = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    const { db } = args[0];
    expect(await db.get("meetings", f.meeting._id)).toMatchObject({ status: "canceled", canceledAt: f.at });
    expect(await db.get("opportunities", f.deal._id)).toMatchObject({ stage: "closed", outcome: "lost" });
    await db.patch("leads", f.lead._id, { socialHandles: [{ type: "instagram", handle: "different_profile" }] });
    return result;
  });
  try {
    expect(await f.reconcile(reconciliation!.key)).toMatchObject({ applied: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(f.before);
  } finally {
    spy.mockRestore();
  }
});

it("keeps a host move held after a middle-slot join when the linked contact answer capability is present", async () => {
  const f = await linkedReconciliationFixture("two host moves during middle slot");
  const [, join] = f.suffix;
  const clocks = [f.middle.start_at, join.timestamp, f.terminal.updated_at, f.last.timestamp, f.middle.end_at];
  expect(clocks).toEqual([...clocks].sort());
  expect(new Set(clocks).size).toBe(clocks.length);
  stubCalvana(f.respond);
  const args = { id: f.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedMoves: true,
    reviewLinkedContactAnswers: true };
  const result = await f.h.admin.action(api.calvana.bookingCheck.lookup, args);
  expect(result.reconciliation).toBeUndefined();
  expect(result.reconciliationIssue).toMatch(/^Revision 6.*before both scheduled start times/);
  expect(result.reconciliationIssue).toContain("Move recorded during the prior slot");
  expect(result.reconciliationIssue).toContain("Booking updated during the prior slot");
  expect(result.reconciliationIssue).toContain("after the host join");
  expect(result.reconciliationIssue).toContain("Host join recorded during the prior slot");
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

function updateOnJoin(join: HistoryDelivery) {
  join.data.object = { ...join.data.object, updated_at: join.timestamp };
}

type JoinedFixture = Awaited<ReturnType<typeof linkedReconciliationFixture>>;

function joinedLookup(f: JoinedFixture) {
  return f.h.admin.action(api.calvana.bookingCheck.lookup, {
    id: f.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedMoves: true,
    reviewJoinedMoves: "joined-v1",
  });
}

async function joinedPreview(f: JoinedFixture) {
  const result = await joinedLookup(f);
  const plan = result.reconciliation;
  expect(plan?.effect, result.reconciliationIssue).toBe("moveAttendance");
  if (!plan?.joined || !plan.joinedConsent) throw new Error("Missing the joined move review");
  return { ...plan, joined: plan.joined, joinedConsent: plan.joinedConsent };
}

function applyJoined(f: JoinedFixture, plan: Awaited<ReturnType<typeof joinedPreview>>) {
  return f.h.admin.action(api.calvana.bookingCheck.reconcileLinked, {
    id: f.id, key: plan.key, joinedConsent: plan.joinedConsent,
  });
}

it("applies both host moves and attendance while keeping the middle join and the closer’s result separate", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, events => {
    for (const i of [3, 5, 6]) updateOnJoin(events[i]);
  });
  const { h, before, suffix } = f;
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const [firstMovedAt, middleJoinedAt, secondMovedAt, hostJoinedAt, prospectJoinedAt] =
    suffix.map(({ timestamp }) => Date.parse(timestamp));
  const middleAt = Date.parse(f.middle.start_at);
  const finalAt = Date.parse(f.terminal.start_at);
  const recordedAt = Date.parse(f.terminal.outcome!.recorded_at);
  expect(plan.joined).toEqual({
    originalAt: f.startAt, middleAt, finalAt, firstMovedAt, secondMovedAt,
    middleJoinedAt, hostJoinedAt, prospectJoinedAt, recordedAt,
  });
  expect(plan.joinedConsent).toEqual({ version: "joined-v1", expiresAt: Date.now() + 120_000 });
  expect(plan.moves).toEqual([
    { from: f.startAt, to: middleAt, hostChanged: false },
    { from: middleAt, to: finalAt, hostChanged: false },
  ]);
  expect(await recoveryState(h)).toEqual(before);
  const applied = await applyJoined(f, plan);
  expect(applied, applied.issue).toMatchObject({ applied: true });
  const after = await recoveryState(h);
  const [original, middle, final] = after.meetings;
  expect(after.meetings).toMatchObject([
    { _id: f.meeting._id, scheduledAt: f.startAt, status: "canceled", canceledAt: firstMovedAt },
    { rescheduledFromMeetingId: original._id, scheduledAt: middleAt, status: "canceled", canceledAt: secondMovedAt },
    { rescheduledFromMeetingId: middle._id, scheduledAt: finalAt, status: "scheduled",
      calvanaEvidence: { attendance: "conducted", outcome: "conducted", outcomeRecordedAt: recordedAt } },
  ]);
  expect(after.deals).toMatchObject([{ _id: f.deal._id, stage: "booked", outcome: "open",
    assignedCloserId: h.closerId, firstMeetingId: original._id }]);
  expect(after.credits[0]).toEqual(before.credits[0]);
  expect(after.credits).toMatchObject(after.meetings.map(({ _id, createdAt }) => ({
    opportunityId: f.deal._id, meetingId: _id, attributedAt: createdAt, role: "closer",
    source: { kind: "booking_closer", userId: h.closerId },
  })));
  expect(after.commands).toEqual(before.commands);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.receipts.filter(r => r.baseline)).toEqual(before.receipts.filter(r => r.baseline));
  const [obj] = after.objects;
  expect(obj).toMatchObject({
    applied: f.last.revision, observed: f.last.revision, meetingId: final._id,
    linkedReview: { original: original._id, final: final._id, effect: "moveAttendance",
      reviewedBy: h.adminId, joined: { middle: middle._id, times: plan.joined, expiresAt: plan.joinedConsent.expiresAt } },
  });
  const events = after.receipts.filter(r => !r.baseline).sort((a, b) => a.revision - b.revision);
  const settlements = await h.t.run(({ db }) => db.query("bookingSettlements").take(4));
  expect(settlements).toMatchObject([
    { meetingId: original._id, source: { receiptId: after.receipts.find(r => r.baseline && r.state === "applied")!._id } },
    { meetingId: middle._id, source: { receiptId: events[2]._id } },
    { meetingId: final._id, source: { receiptId: events[4]._id } },
  ]);
  expect(obj.linkedReview?.events).toEqual(events.map((r, i) => ({
    receipt: r._id, prior: before.receipts.find(old => old._id === r._id)!.state, action: i < 2 ? "covered" : "applied",
  })));
  for (const [i, event] of suffix.entries()) {
    const row = events[i + 2];
    expect(row).toMatchObject({ state: "applied", eventId: event.id, occurredAt: Date.parse(event.timestamp),
      meetingId: (i < 2 ? middle : final)._id, protectedDelivery: { kind: "reviewed" } });
    expect(row.body).toBeUndefined();
  }
  expect(await joinedLookup(f)).toMatchObject({
    history: { reconciled: { joined: plan.joined, effect: "moveAttendance", changed: false } },
    linked: { id: final._id, needsOutcome: true, sameSlot: true },
  });

  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const projected = await h.t.run(async ({ db }) => Promise.all(after.meetings.map(async (m) => {
    const row = await db.query("meetingProjections").withIndex("by_meetingId", q => q.eq("meetingId", m._id)).unique();
    return row?.contribution?.meetingStatus;
  })));
  expect(projected).toEqual(["moved", "moved", "scheduled"]);
});

it("keeps both host moves held when the import and the entire log lack a form submission", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted", false);
  expect(f.meeting.calvanaSubmissionId).toBeUndefined();
  expect(f.terminal.form).toBeNull();
  expect(f.before.responses).toHaveLength(0);
  stubCalvana(f.respond);
  const result = await joinedLookup(f);
  expect(result.reconciliation).toBeUndefined();
  expect(result.reconciliationIssue).toMatch(/submission linked to the original appointment/);
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it("holds a competing reschedule after a later update has applied beyond both host moves", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  const { h, terminal, last } = f;
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  expect(await applyJoined(f, plan)).toMatchObject({ applied: true });
  vi.setSystemTime(f.reviewedAt + 1000);
  const update = bookingHistoryEvent(last.revision + 1, "booking.updated",
    { ...terminal, updated_at: iso(Date.now()) }, null, "conferencing");
  await h.receive(update);
  const receipt = (await h.state()).receipts.find(r => r.eventId === update.id)!;
  await h.process(receipt._id);
  const saved = await recoveryState(h);
  expect(saved.objects[0].applied).toBe(update.revision);
  expect(saved.receipts.find(r => r._id === receipt._id)?.state).toBe("applied");
  const move = { ...f.suffix[2], id: "evt_competing_move", revision: update.revision, timestamp: update.timestamp,
    data: { object: { ...terminal, updated_at: update.timestamp, start_at: iso(Date.now() + hour),
      end_at: iso(Date.now() + 2 * hour) }, previous: { start_at: terminal.start_at, end_at: terminal.end_at } } };
  await h.receive(move);
  await h.receive(move);
  const blocked = await recoveryState(h);
  expect(blocked.objects[0].linkedConflict).toBeDefined();
  expect(blocked.receipts.filter(r => r.type === "booking.conflict")).toMatchObject([
    { state: "held", protectedDelivery: { providerId: move.id, revision: move.revision } },
  ]);
  expect(blocked.receipts.find(r => r._id === receipt._id)).toEqual(saved.receipts.find(r => r._id === receipt._id));
  expect(blocked.objects[0].linkedReview).toEqual(saved.objects[0].linkedReview);
  expect(blocked.meetings).toEqual(saved.meetings);
  expect(blocked.credits).toEqual(saved.credits);
});

it("protects the middle host join after both host moves and after the body is cleared", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  expect(await applyJoined(f, plan)).toMatchObject({ applied: true });
  const { h } = f;
  const saved = await recoveryState(h);
  const middleJoin = f.suffix[1];
  const original = saved.receipts.find(r => r.eventId === middleJoin.id)!;
  await h.receive(middleJoin);
  const alias = { ...middleJoin, id: "evt_middle_join_replay" };
  await h.receive(alias);
  const replay = await recoveryState(h);
  expect(replay.receipts.find(r => r.eventId === alias.id)).toMatchObject({
    state: "ignored", coveredBy: original._id, protectedDelivery: { kind: "alias" },
  });
  expect(replay.objects[0].linkedConflict).toBeUndefined();
  const changed = { ...alias, timestamp: iso(Date.parse(middleJoin.timestamp) + 1) };
  await h.receive(changed);
  await h.receive(changed);
  const held = await recoveryState(h);
  expect(held.receipts.filter(r => r.type === "booking.conflict")).toMatchObject([
    { state: "held", body: expect.any(String), protectedDelivery: { providerId: alias.id } },
  ]);
  expect(held.objects[0].linkedConflict).toBeDefined();
  expect(held.objects[0].linkedReview).toEqual(saved.objects[0].linkedReview);
  expect(held.receipts.find(r => r._id === original._id)).toEqual(original);
  expect(held.meetings).toEqual(saved.meetings);
  expect(held.credits).toEqual(saved.credits);
  expect((await joinedLookup(f)).history.reconciled).toMatchObject({ changed: true, joined: plan.joined });
});

it("hides the joined move approval and saved decision from older booking checks", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  const fetch = stubCalvana(f.respond);

  await expect(f.h.closer.action(api.calvana.bookingCheck.lookup, {
    id: f.id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedMoves: true,
    reviewJoinedMoves: "joined-v1",
  })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect((await f.lookup(true, true)).reconciliation).toBeUndefined();

  const plan = await joinedPreview(f);
  const args = { id: f.id, key: plan.key, joinedConsent: plan.joinedConsent };
  fetch.mockClear();
  await expect(f.h.closer.action(api.calvana.bookingCheck.reconcileLinked, args)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(f.reconcile(plan.key)).resolves.toMatchObject({ applied: false });
  expect(await recoveryState(f.h)).toEqual(f.before);

  const applied = await applyJoined(f, plan);
  expect(applied, applied.issue).toMatchObject({ applied: true });
  const legacy = await f.lookup(true, true);
  expect(legacy.reconciliation).toBeUndefined();
  expect(legacy.history.reconciled).toBeUndefined();
  const offline = stubCalvana(() => new Response(null, { status: 503 }));
  await expect(f.readResult(true)).resolves.toBeNull();
  await expect(f.h.closer.query(api.calvana.bookingCheck.linkedResult, {
    id: f.id, reviewJoinedMoves: "joined-v1",
  })).rejects.toThrow();
  expect(offline).not.toHaveBeenCalled();
});

it.each([
  { change: "expiry before confirmation", expire: true, atTail: false },
  { change: "expiry during confirmation", expire: true, atTail: true },
  { change: "disabling before confirmation", expire: false, atTail: false },
  { change: "disabling during confirmation", expire: false, atTail: true },
])("keeps the joined move history held after $change", async ({ expire, atTail }) => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const { expiresAt } = plan.joinedConsent;
  const invalidate = () => {
    if (expire) vi.setSystemTime(expiresAt);
    else vi.stubEnv("CALVANA_JOINED_MOVE_REVIEW_DISABLED", "1");
  };
  if (!atTail) {
    invalidate();
    if (!expire) expect((await joinedLookup(f)).reconciliation).toBeUndefined();
  } else if (expire) {
    vi.setSystemTime(expiresAt - 1);
  }
  const fetch = stubCalvana((url) => {
    if (atTail && url.searchParams.get("cursor") === "history-end") invalidate();
    return f.respond(url);
  });
  await expect(applyJoined(f, plan)).resolves.toMatchObject({ applied: false });
  if (atTail) expect(fetch.mock.calls.some(([url]) =>
    new URL(url).searchParams.get("cursor") === "history-end")).toBe(true);
  await expect(f.h.admin.query(api.calvana.bookingCheck.linkedResult, {
    id: f.id, reviewJoinedMoves: "joined-v1",
  })).resolves.toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it("replays the exact joined move approval for its reviewer after expiry and disabling", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  const { h, id } = f;
  await h.t.run(({ db }) => db.insert("users", {
    tenantId: h.tenantId, workosUserId: "joined_other_admin", role: "tenant_admin",
    email: "joined-other-admin@example.com", isActive: true,
  }));
  const other = h.t.withIdentity({ subject: "joined_other_admin", org_id: "org_test" });
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const reviewedAt = Date.now();
  const approved = {
    anchor: f.anchorRevision, through: f.last.revision, effect: "moveAttendance",
    reviewedAt, joined: plan.joined, changed: false,
  };
  const applied = await applyJoined(f, plan);
  expect(applied, applied.issue).toMatchObject({ applied: true });
  const saved = await recoveryState(h);

  const { joinedConsent, key } = plan;
  vi.setSystemTime(joinedConsent.expiresAt + 1);
  vi.stubEnv("CALVANA_JOINED_MOVE_REVIEW_DISABLED", "1");
  expect((await joinedLookup(f)).history.reconciled).toMatchObject(approved);
  const offline = stubCalvana(() => new Response(null, { status: 503 }));
  await expect(h.admin.query(api.calvana.bookingCheck.linkedResult, {
    id, reviewJoinedMoves: "joined-v1",
  })).resolves.toMatchObject(approved);
  await expect(applyJoined(f, plan)).resolves.toMatchObject({ applied: true });
  await expect(other.action(api.calvana.bookingCheck.reconcileLinked, { id, key, joinedConsent }))
    .resolves.toMatchObject({ applied: false });
  await expect(f.reconcile(key)).resolves.toMatchObject({ applied: false });
  await expect(h.admin.action(api.calvana.bookingCheck.reconcileLinked, {
    id, key, joinedConsent: { ...joinedConsent, expiresAt: joinedConsent.expiresAt + 2 },
  })).resolves.toMatchObject({ applied: false });
  expect(offline).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(saved);
});

it("binds both host moves to one reviewer and a fixed deadline before committing once", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  const { h, id } = f;
  await h.t.run(({ db }) => db.insert("users", {
    tenantId: h.tenantId, workosUserId: "user_reviewing_join", role: "tenant_admin",
    email: "reviewing-join@example.com", isActive: true,
  }));
  const other = h.t.withIdentity({ subject: "user_reviewing_join", org_id: "org_test" });
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const { key, joinedConsent } = plan;
  expect(await other.action(api.calvana.bookingCheck.reconcileLinked, { id, key, joinedConsent }))
    .toMatchObject({ applied: false });
  vi.setSystemTime(f.reviewedAt + 1000);
  expect(await applyJoined(f, { ...plan, joinedConsent: { ...joinedConsent, expiresAt: joinedConsent.expiresAt + 1000 } }))
    .toMatchObject({ applied: false });
  expect(await recoveryState(h)).toEqual(f.before);
  const results = await Promise.all([applyJoined(f, plan), applyJoined(f, plan)]);
  expect(results).toMatchObject([{ applied: true }, { applied: true }]);
  const saved = await recoveryState(h);
  expect(saved.meetings).toHaveLength(3);
  expect(saved.credits).toHaveLength(3);
  expect(saved.objects[0].linkedReview?.reviewedBy).toBe(h.adminId);
});

it("keeps the joined move approval times after a later schedule change", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const applied = await applyJoined(f, plan);
  expect(applied, applied.issue).toMatchObject({ applied: true });

  vi.setSystemTime(f.reviewedAt + 1);
  const later = { ...f.terminal, updated_at: iso(Date.now()) };
  stubCalvana(historyResponses(later, [...f.prefix, ...f.suffix]));
  const sameSlot = await joinedLookup(f);
  expect(sameSlot.history.reconciled?.changed).toBe(true);
  expect(sameSlot.linked?.needsOutcome).toBeFalsy();
  const moved = {
    ...later,
    start_at: iso(Date.parse(f.terminal.start_at) + 30_000),
    end_at: iso(Date.parse(f.terminal.end_at) + 30_000),
  };
  stubCalvana(historyResponses(moved, [...f.prefix, ...f.suffix]));
  const changed = {
    anchor: f.anchorRevision, through: f.last.revision, effect: "moveAttendance",
    joined: plan.joined, changed: true,
  };
  const current = await joinedLookup(f);
  expect(current.history.reconciled).toMatchObject(changed);
  expect(current.linked?.needsOutcome).toBeFalsy();

  await observeBooking(f.h, moved);
  const afterMove = await recoveryState(f.h);
  const offline = stubCalvana(() => new Response(null, { status: 503 }));
  await expect(f.h.admin.query(api.calvana.bookingCheck.linkedResult, {
    id: f.id, reviewJoinedMoves: "joined-v1",
  })).resolves.toMatchObject(changed);
  expect(offline).not.toHaveBeenCalled();
  expect(await recoveryState(f.h)).toEqual(afterMove);
});

it.each(["one place left", "filled after preview"] as const)(
  "rechecks the closer’s outcome queue for joined moves (%s)", async (capacity) => {
    const f = await linkedReconciliationFixture("two host moves and conducted");
    const { h } = f;
    const { tenantId, closerId } = h;
    const leadId = await seedPerson(h, "other-queue-person@example.org");
    const finalEnd = Date.parse(f.terminal.end_at);
    const addQueueCalls = (from: number, to: number) => h.t.run(async ({ db }) => {
      for (let i = from; i < to; i++) {
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId, assignedCloserId: closerId, source: "calendly",
          stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
        });
        await db.insert("meetings", {
          tenantId, opportunityId, assignedCloserId: closerId, bookingProvider: "calendly",
          status: "scheduled", scheduledAt: finalEnd + i * 60_000, durationMinutes: 1, createdAt: now,
        });
      }
    });
    const daySetting = await h.t.run((ctx) => getTenantBusinessDay(ctx, tenantId));
    const { end } = businessDayRange(businessDateForInstant(f.reviewedAt, daySetting), daySetting);
    expect(finalEnd + 29 * 60_000).toBeLessThan(end);
    const queue = () => h.closer.query(api.closer.dashboard.getMeetingsNeedingOutcome, { before: end });
    const linkedCalls = () => h.t.run(({ db }) => db.query("meetings")
      .withIndex("by_tenantId_and_calvanaBookingId", (q) => q.eq("tenantId", tenantId).eq("calvanaBookingId", f.id))
      .take(4));

    await addQueueCalls(0, 29);
    stubCalvana(f.respond);
    const plan = await joinedPreview(f);
    if (capacity === "filled after preview") {
      await addQueueCalls(29, 30);
      const before = await recoveryState(h);
      await expect(applyJoined(f, plan)).resolves.toMatchObject({ applied: false });
      expect((await joinedLookup(f)).reconciliationIssue).toMatch(/closer’s queue/);
      expect(await linkedCalls()).toEqual([f.meeting]);
      expect(await recoveryState(h)).toEqual(before);
      expect((await queue()).meetings).toHaveLength(30);
      return;
    }

    const result = await applyJoined(f, plan);
    expect(result, result.issue).toMatchObject({ applied: true });
    const calls = await linkedCalls();
    expect(calls).toHaveLength(3);
    const middle = calls.find((m) => m.rescheduledFromMeetingId === f.meeting._id)!;
    const final = calls.find((m) => m.rescheduledFromMeetingId === middle._id)!;
    expect((await joinedLookup(f)).linked).toMatchObject({ id: final._id, needsOutcome: true });
    const due = (await queue()).meetings;
    expect(due).toHaveLength(30);
    expect(due.at(-1)?.meetingId).toBe(final._id);

    const { responses } = await recoveryState(h);
    expect(f.before.responses).not.toHaveLength(0);
    expect(responses.filter((r) => r.meetingId === f.meeting._id)).toEqual(f.before.responses);
    const contents = ({ _id, _creationTime, meetingId, ...answer }: (typeof responses)[number]) => answer;
    for (const replacement of [middle, final]) {
      expect(responses.filter((r) => r.meetingId === replacement._id).map(contents))
        .toEqual(f.before.responses.map(contents));
    }
  },
);

async function joinedCommitState(h: Fixture) {
  const { meetingsByStatus } = await import("../reporting/aggregates");
  return {
    ...await recoveryState(h),
    ...await h.t.run(async (ctx) => ({
      settlements: await ctx.db.query("bookingSettlements").take(4),
      followUps: await ctx.db.query("followUps").take(10),
      projections: await ctx.db.query("meetingProjections").take(10),
      scheduled: await ctx.db.system.query("_scheduled_functions").take(100),
      meetingCount: await meetingsByStatus.count(ctx, { namespace: h.tenantId }),
    })),
  };
}

it("rolls back both joined moves, conducted evidence, receipts and queued work on a late failure", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted");
  stubCalvana(f.respond);
  const plan = await joinedPreview(f);
  const before = await joinedCommitState(f.h);
  const writer = await import("./inbox");
  const { reportingPool } = await import("../pipeline/workpools");
  const recordApplied = writer.recordApplied;
  const enqueue = vi.spyOn(reportingPool, "enqueueMutation");
  const projectionName = getFunctionName(internal.operations.meetingStats.project);
  let projectionWorkIds: Awaited<ReturnType<typeof reportingPool.enqueueMutation>>[] = [];
  const recorded = vi.spyOn(writer, "recordApplied").mockImplementation(async (...args) => {
    await recordApplied(...args);
    const [ctx, cursor, row, applied] = args;
    if (row.revision !== f.last.revision) return;

    const final = await ctx.db.get("meetings", applied.meetingId!);
    const middle = await ctx.db.get("meetings", final!.rescheduledFromMeetingId!);
    expect(middle).toMatchObject({
      rescheduledFromMeetingId: f.meeting._id,
      scheduledAt: Date.parse(f.middle.start_at),
      status: "canceled",
    });
    expect(final).toMatchObject({
      scheduledAt: Date.parse(f.terminal.start_at),
      status: "scheduled",
      calvanaEvidence: {
        attendance: "conducted",
        outcome: "conducted",
        outcomeRecordedAt: Date.parse(f.terminal.outcome!.recorded_at),
      },
    });
    expect(await ctx.db.get("calvanaReceipts", row._id)).toMatchObject({
      state: "applied", meetingId: final!._id,
    });
    expect(await ctx.db.get("calvanaObjects", cursor._id)).toMatchObject({
      applied: f.last.revision, meetingId: final!._id,
    });
    projectionWorkIds = await Promise.all(enqueue.mock.calls.flatMap(([, fn], i) =>
      getFunctionName(fn) === projectionName ? [enqueue.mock.results[i].value] : []));
    expect(projectionWorkIds.length).toBeGreaterThanOrEqual(2);
    expect(await reportingPool.statusBatch(ctx, projectionWorkIds)).toEqual(
      projectionWorkIds.map(() => ({ state: "pending", previousAttempts: 0 })),
    );

    expect((await ctx.db.query("bookingSettlements").take(4)).map(row => row.meetingId))
      .toEqual([f.meeting._id, middle!._id, final!._id]);
    // Force the real reconciliation postcondition to reject the written deal.
    await ctx.db.patch("opportunities", f.deal._id, { assignedCloserId: f.h.adminId });
  });
  try {
    await expect(applyJoined(f, plan)).resolves.toMatchObject({ applied: false });
    expect(projectionWorkIds.length).toBeGreaterThanOrEqual(2);
    expect(await joinedCommitState(f.h)).toEqual(before);
    expect(await f.h.t.run((ctx) => reportingPool.statusBatch(ctx, projectionWorkIds))).toEqual(
      projectionWorkIds.map(() => ({ state: "finished" })),
    );
  } finally {
    recorded.mockRestore();
    enqueue.mockRestore();
  }
});

it.each(["a changed booking ledger", "a new pending follow-up"] as const)(
  "rejects a joined move approval when the final provider read races with %s", async (change) => {
    const f = await linkedReconciliationFixture("two host moves and conducted");
    const { h } = f;
    stubCalvana(f.respond);
    const plan = await joinedPreview(f);
    let during: Awaited<ReturnType<typeof joinedCommitState>> | undefined;
    stubCalvana(async (url) => {
      if (url.searchParams.get("cursor") === "history-end" && !during) {
        await h.t.run(async ({ db }) => {
          if (change === "a changed booking ledger") {
            // Keep valid credit while changing the exact ledger the admin reviewed.
            const [original] = f.before.credits;
            await db.patch("dealAttributions", original._id, { createdAt: original.createdAt + 1 });
          } else {
            await db.insert("followUps", {
              tenantId: h.tenantId, opportunityId: f.deal._id, leadId: f.lead._id, closerId: h.closerId,
              sourceMeetingId: f.meeting._id, type: "manual_reminder", reason: "closer_initiated",
              contactMethod: "call", reminderScheduledAt: f.reviewedAt + hour, status: "pending",
              createdAt: f.reviewedAt,
            });
          }
        });
        during = await joinedCommitState(h);
      }
      return f.respond(url);
    });
    await expect(applyJoined(f, plan)).resolves.toMatchObject({ applied: false, issue: expect.any(String) });
    expect(during).toBeDefined();
    expect(await joinedCommitState(h)).toEqual(during);
    if (change === "a changed booking ledger") {
      stubCalvana(f.respond);
      expect((await joinedPreview(f)).key).not.toBe(plan.key);
    }
  },
);

it.each(["no joins", "the middle join", "all joins"] as const)("diagnoses both host moves with booking timestamp changes on %s", async (clock) => {
  const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, events => {
    if (clock !== "no joins") updateOnJoin(events[3]);
    if (clock === "all joins") {
      updateOnJoin(events[5]);
      updateOnJoin(events[6]);
    }
  });
  const [earlierMove, middleJoin, laterMove, hostJoin, prospectJoin, outcome] = f.suffix;
  const middleStart = Date.parse(f.middle.start_at);
  const middleEnd = Date.parse(f.middle.end_at);
  const finalStart = Date.parse(f.terminal.start_at);
  const finalEnd = Date.parse(f.terminal.end_at);
  expect(Date.parse(earlierMove.timestamp)).toBeLessThan(middleStart);
  expect(middleStart).toBeLessThan(f.startAt);
  const middleClocks = [middleStart, Date.parse(middleJoin.timestamp), f.at, Date.parse(laterMove.timestamp),
    Math.min(middleEnd, finalStart)];
  const finalClocks = [finalStart, Date.parse(hostJoin.timestamp), Date.parse(prospectJoin.timestamp), finalEnd,
    Date.parse(f.terminal.outcome!.recorded_at), Date.parse(f.terminal.updated_at), Date.parse(outcome.timestamp), f.reviewedAt];
  for (const clocks of [middleClocks, finalClocks]) {
    expect(clocks).toEqual([...clocks].sort((a, b) => a - b));
    expect(new Set(clocks).size).toBe(clocks.length);
  }
  expect(f.before.receipts.filter((row) => !row.baseline)).toMatchObject([
    { fromLog: true, state: "ignored", meetingId: f.meeting._id },
    { fromLog: true, state: "held", body: expect.any(String) },
    ...f.suffix.map(() => ({ fromLog: true, state: "pending", body: expect.any(String) })),
  ]);
  const connection = await f.h.connection();
  const fetch = stubCalvana(f.respond);
  const result = await f.lookup(true, true);
  expect(result).toMatchObject({
    current: { at: finalStart, attendance: "conducted" },
    linked: { id: f.meeting._id, at: f.startAt, stage: "booked", outcome: "open", program: "Sales", sameSlot: false },
    history: { eventCheck: { verified: false }, appliedRevision: f.prefix[0].revision, observedRevision: outcome.revision },
  });
  expect(result.reconciliationIssue).toMatch(/Both moves.*conducted/i);
  expect(result.reconciliationIssue).not.toMatch(/bkg_|evt_|mem_|@example|private_profile|[a-f0-9]{64}/i);
  expect(result.reconciliation ?? result.recovery ?? result.cancellation).toBeUndefined();
  expect(fetch.mock.calls.map(([requestUrl]) => {
    const url = new URL(requestUrl);
    return [url.pathname, url.searchParams.get("cursor")];
  })).toEqual([[`/v1/bookings/${f.id}`, null], ["/v1/events", null],
    [`/v1/bookings/${f.id}`, null], ["/v1/events", "history-end"]]);

  const olderClient = await f.lookup(false, true);
  expect(olderClient.reconciliationIssue).toBeUndefined();
  expect(olderClient.reconciliation).toBeUndefined();
  expect(await f.reconcile("a".repeat(64))).toMatchObject({ applied: false });
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
  expect(await f.h.connection()).toEqual(connection);
});

it.each([
  ["a prospect performing the second move", (events: HistoryDelivery[]) => {
    events[4].actor = { ...events[4].actor, type: "prospect", member_id: null };
  }],
  ["the update at the middle join", (events: HistoryDelivery[]) => {
    events[4].data.object = { ...events[4].data.object, updated_at: events[3].timestamp };
  }],
  ["the final host joining before the destination starts", (events: HistoryDelivery[]) => {
    events[5].timestamp = iso(parseCalvanaBooking(events[5].data.object).startAt! - 1_000);
  }],
] as const)("keeps a conducted two-move history held with %s", async (_change, amend) => {
  const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, amend);
  stubCalvana(f.respond);
  const result = await joinedLookup(f);
  expect(result.reconciliationIssue).toEqual(expect.any(String));
  expect(result.reconciliationIssue).not.toMatch(/Both moves.*conducted/i);
  expect(result.reconciliation).toBeUndefined();
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it("keeps a different booked member out of the joined-history timing check", async () => {
  const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, events => {
    const host = { id: "mem_operator", email: "operator@example.com", name: "Operator" };
    for (const event of events.slice(4)) {
      Object.assign(event.data.object, { host });
      if (event.actor.type === "member") event.actor = { ...event.actor, member_id: host.id };
    }
  });
  expect((await f.h.connection())!.catalog.members.some(m => m.id === "mem_operator")).toBe(true);
  stubCalvana(f.respond);
  const result = await joinedLookup(f);
  expect(result.reconciliationIssue).toMatch(/^Revision 6 · The move does not match the preceding time, host and invitation/);
  expect(result.reconciliation).toBeUndefined();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

function joinBeforeFinalSlot(events: HistoryDelivery[]) {
  const host = events[5];
  host.timestamp = iso(parseCalvanaBooking(host.data.object).startAt! - 1);
}

function conductBeforeFinalSlotEnds(events: HistoryDelivery[]) {
  const outcome = events[7];
  const { endAt } = parseCalvanaBooking(outcome.data.object);
  // Keep the outcome event, retained body, and terminal GET on the same payload.
  Object.assign(outcome.data.object, {
    outcome: { status: "conducted", recorded_at: iso(endAt! - 1), recorded_by: "system", cancel_reasons: [] },
  });
}

it.each([
  ["a creation recorded at the same time as the video update", 1, /same time/i,
    (events: HistoryDelivery[]) => { events[0].timestamp = events[1].timestamp; }],
  ["the first move updated at the previous event", 2, /booking update time/i,
    (events: HistoryDelivery[]) => {
      events[2].data.object = { ...events[2].data.object, updated_at: events[1].timestamp };
    }],
  ["a join with unexpected previous values", 6, /unexpected booking change/i,
    (events: HistoryDelivery[]) => {
      updateOnJoin(events[6]);
      events[6].data.previous = { attendance: "upcoming" };
    }],
  ["a join update before the preceding booking update", 6, /update time/i,
    (events: HistoryDelivery[]) => {
      updateOnJoin(events[5]);
      events[6].data.object = { ...events[6].data.object, updated_at: iso(Date.parse(events[5].timestamp) - 1) };
    }],
  ["a booking update after the join event", 3, /update time/i,
    (events: HistoryDelivery[]) => {
      const join = events[3];
      join.data.object = { ...join.data.object, updated_at: iso(Date.parse(join.timestamp) + 1) };
    }],
  ["a join changing the time zone as well as the booking update time", 5, /invitation changed/i,
    (events: HistoryDelivery[]) => {
      updateOnJoin(events[5]);
      events[5].data.object = { ...events[5].data.object, timezone: "America/New_York" };
    }],
  ["the second move at the middle slot end", 4, /at or after the end of the middle slot/i,
    (events: HistoryDelivery[]) => { events[4].timestamp = iso(parseCalvanaBooking(events[3].data.object).endAt!); }],
  ["the second move at the destination start", 4, /at or after the new slot started/i,
    (events: HistoryDelivery[]) => { events[4].timestamp = iso(parseCalvanaBooking(events[4].data.object).startAt!); }],
  ["the final joins recorded at the same time", 6, /same time/i,
    (events: HistoryDelivery[]) => { events[6].timestamp = events[5].timestamp; }],
  ["the final prospect joining at the slot end", 6, /at or after the end of the new slot/i,
    (events: HistoryDelivery[]) => {
      events[6].timestamp = iso(parseCalvanaBooking(events[6].data.object).endAt!);
    }],
  ["attendance recorded before the new slot ended", 7, /before the new slot ended/i, conductBeforeFinalSlotEnds],
  ["a nonstandard system outcome", 7, /automatic attendance check/i,
    (events: HistoryDelivery[]) => {
      const { outcome } = events[7].data.object as { outcome: object };
      Object.assign(outcome, { unrecognized: "private_profile" });
    }],
  ["an early final host join followed by an early attendance record", 5, /before the new slot started/i,
    (events: HistoryDelivery[]) => {
      joinBeforeFinalSlot(events);
      conductBeforeFinalSlotEnds(events);
    }],
] as const)("reports the first joined-history timing problem with %s", async (_change, index, hint, amend) => {
  const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, amend);
  const events = [...f.prefix, ...f.suffix];
  expect(events.at(-1)!.data.object).toEqual(f.terminal);
  const connection = await f.h.connection();
  const fetch = stubCalvana(f.respond);

  const result = await joinedLookup(f);
  expect(result.reconciliationIssue).toMatch(new RegExp(`^Revision ${events[index].revision} · `));
  expect(result.reconciliationIssue).toMatch(hint);
  expect(result.reconciliationIssue).not.toMatch(/bkg_|evt_|mem_|@example|private_profile|[a-f0-9]{64}|\d{4}-\d{2}-\d{2}T/i);
  expect(result.history.eventCheck?.verified).toBe(false);
  expect(result.reconciliation ?? result.recovery ?? result.cancellation).toBeUndefined();
  expect(await f.readResult(true)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(await recoveryState(f.h)).toEqual(f.before);
  expect(await f.h.connection()).toEqual(connection);
});

it.each(["later retained body", "terminal GET", "log tail"] as const)(
  "withholds the joined-history timing detail when the %s disagrees", async (change) => {
    const f = await linkedReconciliationFixture("two host moves and conducted", true, undefined, joinBeforeFinalSlot);
    const events = [...f.prefix, ...f.suffix];
    const connection = await f.h.connection();
    if (change === "later retained body") {
      const prospectJoin = events[6];
      const row = f.before.receipts.find(({ eventId }) => eventId === prospectJoin.id)!;
      const different = { ...prospectJoin, data: { ...prospectJoin.data, previous: { attendance: "upcoming" } } };
      const body = await seal(connection!, "event:" + prospectJoin.id, JSON.stringify(different));
      await f.h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
    }
    const before = await recoveryState(f.h);
    const serve = historyResponses(f.terminal, events, { tail: change === "log tail" ? [f.last] : [] });
    let bookingReads = 0;
    const fetch = stubCalvana((url) => {
      if (change === "terminal GET" && url.pathname === `/v1/bookings/${f.id}` && ++bookingReads === 2) {
        return Response.json({ ...f.terminal, updated_at: iso(f.reviewedAt) });
      }
      return serve(url);
    });

    const result = await joinedLookup(f);
    expect(result.reconciliationIssue ?? "").not.toMatch(/before the new slot started/i);
    expect(result.history.eventCheck?.verified).toBe(false);
    expect(result.reconciliation ?? result.recovery ?? result.cancellation).toBeUndefined();
    expect(await f.readResult(true)).toBeNull();
    expect(fetch.mock.calls.map(([requestUrl]) => {
      const url = new URL(requestUrl);
      return [url.pathname, url.searchParams.get("cursor")];
    })).toEqual([[`/v1/bookings/${f.id}`, null], ["/v1/events", null],
      [`/v1/bookings/${f.id}`, null], ["/v1/events", "history-end"]]);
    expect(await recoveryState(f.h)).toEqual(before);
    expect(await f.h.connection()).toEqual(connection);
  },
);

it.each(["different join", "join timestamp updated only in the log", "missing join", "changed terminal", "nonempty tail"] as const)(
  "keeps a conducted two-move history held after a %s in the provider read", async (change) => {
    const f = await linkedReconciliationFixture("two host moves and conducted");
    stubCalvana(f.respond);
    const plan = await joinedPreview(f);
    const events = [...f.prefix, ...f.suffix];
    const terminal = change === "changed terminal" ? { ...f.terminal, updated_at: iso(f.reviewedAt) } : f.terminal;
    const tail = change === "nonempty tail" ? [f.last] : [];
    if (change === "different join") {
      events[5] = { ...events[5], timestamp: iso(Date.parse(events[5].timestamp) + 1) };
    }
    if (change === "join timestamp updated only in the log") updateOnJoin(events[3]);
    if (change === "missing join") events.splice(5, 1);
    stubCalvana(historyResponses(terminal, events, { tail }));
    expect(await applyJoined(f, plan)).toMatchObject({ applied: false });
    const result = await joinedLookup(f);
    expect(result.reconciliationIssue ?? "").not.toMatch(/Both moves.*conducted/i);
    expect(result.reconciliation).toBeUndefined();
    expect(result.history.eventCheck?.verified).toBe(false);
    expect(await f.readResult(true)).toBeNull();
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it.each(["middle", "final", "credit", "answer", "identifier", "sent create"] as const)(
  "points out the remaining CRM issue on a conducted two-move history (%s)", async (problem) => {
    const f = await linkedReconciliationFixture("two host moves and conducted");
    const { h, before } = f;
    const { tenantId, closerId } = h;
    const conflict = problem === "middle" || problem === "final";
    const other = conflict && await seedPerson(h, "other-slot@example.org");
    await h.t.run(async ({ db }) => {
      if (other) {
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId: other, source: "calendly", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
        });
        const start = Date.parse((problem === "middle" ? f.middle : f.terminal).start_at);
        await db.insert("meetings", {
          tenantId, opportunityId, assignedCloserId: closerId, status: problem === "middle" ? "held" : "no_show",
          bookingProvider: "calendly", scheduledAt: start - hour, durationMinutes: 61, createdAt: now,
        });
      } else if (problem === "sent create") {
        await db.insert("bookingCommands", {
          tenantId, userId: h.adminId, provider: "calvana", operation: "create",
          lock: await sha256Hex(tenantId + ":" + createLock(f.terminal.calendar.id, f.terminal.prospect.email)),
          providerBookingId: "bkg_other", eventId: "evt_unseen", state: "sent",
          requestId: "request", key: "key", keyId: "key_id", fingerprint: "test", generation: 1, version: 1,
          createdAt: now, updatedAt: now,
        });
      } else if (problem === "credit") {
        await db.patch("dealAttributions", before.credits[0]._id, { attributedAt: now });
      } else if (problem === "answer") {
        await db.patch("meetingFormResponses", before.responses[0]._id, { answerText: "other" });
      } else {
        await db.patch("leadIdentifiers", before.identifiers.find(i => i.type === "phone")!._id, { confidence: "inferred" });
      }
    });
    const saved = await recoveryState(h);
    stubCalvana(f.respond);
    const result = await joinedLookup(f);
    expect(result.reconciliationIssue).toMatch(conflict ? /overlap/ :
      problem === "sent create" ? /outstanding.*request/ :
      problem === "credit" ? /booking credit/ : problem === "answer" ? /form answers/ : /email, phone/);
    expect(result.reconciliation).toBeUndefined();
    expect(await recoveryState(h)).toEqual(saved);
  },
);

it.each(["an earlier copy without coverage", "a different retained join body"] as const)(
  "keeps a conducted two-move history held with %s", async (change) => {
    const f = await linkedReconciliationFixture("two host moves and conducted");
    const { h } = f;
    if (change === "an earlier copy without coverage") {
      const earlier = f.before.receipts.find((row) => row.baseline && row.state === "ignored")!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", earlier._id, { coveredBy: undefined }));
    } else {
      const join = f.suffix[3];
      const row = f.before.receipts.find((receipt) => receipt.eventId === join.id)!;
      const different = { ...join, data: { ...join.data, previous: { attendance: "upcoming" } } };
      const body = await seal((await h.connection())!, "event:" + join.id, JSON.stringify(different));
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
    }
    const before = await recoveryState(h);
    stubCalvana(f.respond);
    const result = await joinedLookup(f);
    expect(result.reconciliationIssue).toEqual(expect.any(String));
    expect(result.reconciliationIssue).not.toMatch(/Both moves.*conducted/i);
    expect(result.reconciliation).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);
  },
);

async function linkedCancellationWithSibling(scenario: "future cancellation" | "elapsed cancellation" = "elapsed cancellation") {
  const f = await linkedReconciliationFixture(scenario, scenario === "future cancellation");
  const { h, id, terminal, startAt, reviewedAt } = f;
  const host = {
    id: "mem_sibling_closer", email: "sibling-closer@example.com", name: "Sibling closer",
    active: true, takesCalls: true, pickable: true,
  };
  vi.setSystemTime(now + 5 * 60_000);
  const intake = await withInstagramForm(h);
  const { catalog, mappings } = (await h.connection())!;
  const { closerId, sourceTeamId, dmCloserId } = await h.t.run(async (ctx) => {
    const { db } = ctx;
    const closerId = await db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_sibling_closer", email: host.email,
      fullName: host.name, role: "closer", isActive: true,
    });
    await ensureUserTeamMember(ctx, closerId);
    const sourceTeamId = await testLeadGenTeam(ctx, h.tenantId, reviewedCampaignParams.utm_source);
    const dmCloserId = await db.insert("dmClosers", {
      tenantId: h.tenantId, teamId: sourceTeamId, slug: "sibling-dm", displayName: "Sibling DM",
      utmMedium: reviewedCampaignParams.utm_medium, normalizedUtmMedium: reviewedCampaignParams.utm_medium,
      isActive: true, createdAt: Date.now(), updatedAt: Date.now(),
    });
    await db.patch("calvanaConnections", h.connectionId, {
      catalog: {
        ...catalog, members: [...catalog.members, host],
        calendars: catalog.calendars.map((calendar) => ({ ...calendar, hosts: [...calendar.hosts, host.id] })),
      },
    });
    return { closerId, sourceTeamId, dmCloserId };
  });
  await saveHistorySetup(h, {
    ...mappings!, hosts: [...mappings!.hosts, { memberId: host.id, userId: closerId }],
    forms: mappings!.forms.map((form) => ({ ...form, shared: false, teamIds: [sourceTeamId] })),
  }, 2);
  const bookedAt = now + 10 * 60_000;
  const siblingAt = startAt + 2 * day;
  const original = {
    ...linkedHistoryBooking(), id: `${id}_sibling`,
    booked_at: iso(bookedAt), created_at: iso(bookedAt), updated_at: iso(bookedAt),
    start_at: iso(siblingAt), end_at: iso(siblingAt + hour), prospect: terminal.prospect,
    host: { id: host.id, email: host.email, name: host.name },
    form: { ...intake.form, name: "Intake" }, submission_id: "sub_sibling",
    url_params: reviewedCampaignParams,
    answers: intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
  };
  const sibling = { ...original, updated_at: iso(bookedAt + 60_000), conferencing: { provider: "zoom", status: "ready" } };
  const created = { ...bookingHistoryEvent(1, "booking.created", original, null), id: "evt_sibling_created" };
  const video = {
    ...bookingHistoryEvent(2, "booking.updated", sibling, { conferencing: original.conferencing }, "conferencing"),
    id: "evt_sibling_video",
  };
  vi.setSystemTime(reviewedAt);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: reviewedAt }));
  stubCalvana((url) => {
    if (url.pathname === "/v1/bookings") return page();
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.has("object_id")).toBe(false);
    return page([created, video], "workspace-log-end");
  });
  await h.pull();
  const connection = await h.connection();
  expect(connection).toMatchObject({ checkedAt: reviewedAt, syncCursor: "workspace-log-end" });
  expect(connection?.syncError).toBeUndefined();
  const rows = (await h.state()).receipts.filter(({ subjectId }) => subjectId === sibling.id);
  expect(rows).toMatchObject([created, video].map((item) => ({ eventId: item.id, fromLog: true, state: "pending" })));
  for (const row of rows) await h.process(row._id);

  const before = await recoveryState(h);
  const siblingMeeting = before.meetings.find(({ calvanaBookingId }) => calvanaBookingId === sibling.id)!;
  const siblingObject = before.objects.find(({ subjectId }) => subjectId === sibling.id)!;
  const siblingRows = before.receipts.filter(({ subjectId }) => subjectId === sibling.id);
  expect(siblingMeeting, JSON.stringify(siblingRows.map(({ state, reason }) => ({ state, reason })))).toMatchObject({
    opportunityId: f.deal._id, bookingProvider: "calvana", bookingProgramId: h.programId,
    assignedCloserId: closerId, calvanaHostId: host.id, calvanaProspectId: terminal.prospect.id,
    scheduledAt: siblingAt, createdAt: bookedAt, status: "scheduled", calvanaConfirmed: false, calvanaFree: false,
    calvanaEvidence: { attendance: "upcoming" }, attributionResolution: "mapped", utmParams: reviewedCampaignParams,
  });
  expect(siblingMeeting.rescheduledFromMeetingId).toBeUndefined();
  expect(before.deals).toMatchObject([{ _id: f.deal._id, leadId: f.lead._id, firstMeetingId: f.meeting._id,
    assignedCloserId: h.closerId, stage: "booked", outcome: "open", nextMeetingId: f.meeting._id,
    latestMeetingId: siblingMeeting._id }]);
  expect(siblingObject).toMatchObject({ workspaceId, meetingId: siblingMeeting._id, leadId: f.lead._id,
    applied: video.revision, observed: video.revision, lastType: video.type, lastEventAt: Date.parse(video.timestamp) });
  expect(siblingObject.baselineAt).toBeUndefined();
  expect(siblingRows).toMatchObject([created, video].map((item) => ({ eventId: item.id, fromLog: true, state: "applied",
    meetingId: siblingMeeting._id, revision: item.revision })));
  expect(siblingRows.every(({ body }) => body === undefined)).toBe(true);
  const credits = () => h.t.run(async ({ db }) => {
    const forMeeting = (meetingId: Id<"meetings">) => db.query("dealAttributions")
      .withIndex("by_tenantId_and_meetingId", (q) => q.eq("tenantId", h.tenantId).eq("meetingId", meetingId)).take(10);
    return {
      deal: await db.query("dealAttributions").withIndex("by_tenantId_and_opportunityId_and_role", (q) =>
        q.eq("tenantId", h.tenantId).eq("opportunityId", f.deal._id)).take(10),
      primary: await forMeeting(f.meeting._id),
      sibling: await forMeeting(siblingMeeting._id),
    };
  });
  const credit = await credits();
  expect(credit.deal).toHaveLength(4);
  expect(credit.primary).toEqual(f.before.credits);
  expect(credit.sibling).toMatchObject([
    { role: "dm_team", teamId: sourceTeamId, source: { kind: "booking_utm" } },
    { role: "dm_closer", teamMemberId: expect.any(String), source: { kind: "booking_utm", dmCloserId } },
    { role: "closer", teamMemberId: expect.any(String), source: { kind: "booking_closer", userId: closerId } },
  ]);
  expect(before.responses).toMatchObject([...f.before.responses, { meetingId: siblingMeeting._id, leadId: f.lead._id,
    opportunityId: f.deal._id, questionLabelSnapshot: "Instagram" }]);

  const primaryCursor = "primary-history-end";
  const siblingCursor = "sibling-history-end";
  const primaryEvents = [...f.prefix, ...f.suffix];
  const respond = (url: URL) => {
    if (url.pathname === `/v1/bookings/${id}`) return Response.json(terminal);
    if (url.pathname === `/v1/bookings/${sibling.id}`) return Response.json(sibling);
    expect(url.pathname).toBe("/v1/events");
    const objectId = url.searchParams.get("object_id");
    expect([id, sibling.id]).toContain(objectId);
    const cursor = objectId === id ? primaryCursor : siblingCursor;
    const events = objectId === id ? primaryEvents : [created, video];
    if (!url.searchParams.has("cursor")) return page(events, cursor);
    expect(url.searchParams.get("cursor")).toBe(cursor);
    return page([], cursor);
  };
  const check = () => h.admin.action(api.calvana.bookingCheck.lookup, {
    id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedCancellations: true,
  });
  const read = () => h.admin.query(api.calvana.bookingCheck.linkedResult, { id, reviewLinkedCancellations: true });
  const expectReads = (fetch: ReturnType<typeof stubCalvana>) => {
    const calls = fetch.mock.calls.map(([input]) => new URL(input));
    const subject = (url: URL) => url.searchParams.get("object_id");
    const cursor = (url: URL) => url.searchParams.get("cursor");
    const primaryTail = calls.findIndex((url) => subject(url) === id && cursor(url) === primaryCursor);
    const siblingLog = calls.findIndex((url) => subject(url) === sibling.id && !cursor(url));
    const siblingGet = calls.findIndex((url, index) => index > siblingLog && url.pathname === `/v1/bookings/${sibling.id}`);
    const siblingTail = calls.findIndex((url) => subject(url) === sibling.id && cursor(url) === siblingCursor);
    const primaryGet = calls.findLastIndex((url) => url.pathname === `/v1/bookings/${id}`);
    expect(calls.findIndex((url) => subject(url) === id && !cursor(url))).toBeGreaterThanOrEqual(0);
    expect(siblingLog).toBeGreaterThanOrEqual(0);
    expect(siblingGet).toBeGreaterThan(siblingLog);
    expect(siblingTail).toBeGreaterThan(siblingGet);
    expect(primaryGet).toBeGreaterThan(siblingTail);
    expect(primaryTail).toBeGreaterThan(primaryGet);
    expect(calls.slice(primaryTail + 1).map(({ pathname, searchParams }) => [pathname, searchParams.get("cursor")]))
      .toEqual([[`/v1/bookings/${sibling.id}`, null], ["/v1/events", siblingCursor]]);
  };
  return { ...f, before, sibling, siblingAt, siblingMeeting, siblingObject, siblingRows, primaryCursor, siblingCursor,
    respond, check, read, credits, credit, expectReads, created, video };
}

it.each(["future cancellation", "elapsed cancellation"] as const)(
  "applies only the linked %s with an independently booked sibling", async (scenario) => {
    const f = await linkedCancellationWithSibling(scenario);
    const { h, before, meeting, siblingMeeting, siblingAt, deal, id } = f;
    const legacyFetch = stubCalvana(f.respond);
    expect((await f.lookup()).reconciliation).toBeUndefined();
    expect(legacyFetch.mock.calls.map(([url]) => url).some((url) => url.includes(f.sibling.id))).toBe(false);
    const fetch = stubCalvana(f.respond);
    await expect(h.closer.action(api.calvana.bookingCheck.lookup, {
      id, reviewLinkedHistory: true, reviewLinkedChanges: true, reviewLinkedCancellations: true,
    })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();

    const checked = await f.check();
    expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({
      key: expect.any(String), anchor: f.anchorRevision, through: f.last.revision, effect: "cancelOnly", at: f.at, siblingAt,
    });
    expect(checked.reconciliation!.decisions).toContainEqual(expect.stringMatching(
      new RegExp(`^Revision ${f.last.revision} · .*only this call.*leave the deal open`, "i"),
    ));
    expect(checked.reconciliation!.decisions.join(" ")).not.toMatch(/lost|close the deal/i);
    expect(JSON.stringify(checked)).not.toMatch(new RegExp(`${f.sibling.id}|${f.sibling.host.id}|${f.video.id}|${f.sibling.submission_id}|${reviewedCampaignParams.utm_source}`));
    f.expectReads(fetch);
    expect(await recoveryState(h)).toEqual(before);
    const key = checked.reconciliation!.key;
    fetch.mockClear();
    await expect(h.closer.action(api.calvana.bookingCheck.reconcileLinked, { id, key })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    const result = await f.reconcile(key);
    expect(result, result.issue).toMatchObject({ applied: true });
    f.expectReads(fetch);

    const after = await recoveryState(h);
    expect(after.meetings).toMatchObject([{ _id: meeting._id, assignedCloserId: h.closerId,
      opportunityId: deal._id, scheduledAt: f.startAt, canceledAt: f.at, calvanaCancellationLoss: false,
      status: "canceled", calvanaEvidence: { attendance: "cancelled", outcome: "cancelled", outcomeRecordedAt: f.at },
    }, { _id: siblingMeeting._id }]);
    expect(after.meetings[1]).toEqual(siblingMeeting);
    expect(after.deals).toMatchObject([{ _id: deal._id, leadId: f.lead._id, firstMeetingId: meeting._id,
      assignedCloserId: h.closerId, stage: "booked", outcome: "open", nextMeetingId: siblingMeeting._id,
      latestMeetingId: siblingMeeting._id, nextMeetingAt: siblingAt, latestMeetingAt: siblingAt,
    }]);
    expect(after.deals[0].lostAt).toBeUndefined();
    expect(after.deals[0].lostReason).toBeUndefined();
    expect(after.deals).toEqual([{ ...before.deals[0], nextMeetingId: siblingMeeting._id, nextMeetingAt: siblingAt }]);
    expect(after.events).toEqual([...before.events,
      expect.objectContaining({ eventType: "meeting.canceled", entityId: meeting._id, occurredAt: f.at }),
    ]);
    expect(after.leads).toEqual([{ ...before.leads[0],
      lastTouch: { eventId: after.events.at(-1)!._id, eventType: "meeting.canceled", occurredAt: f.at },
    }]);
    expect(after).toMatchObject({ identifiers: before.identifiers, credits: before.credits,
      commands: before.commands, responses: before.responses, outgoingJobs: before.outgoingJobs });
    expect(await f.credits()).toEqual(f.credit);
    expect(after.objects.find(({ subjectId }) => subjectId === f.sibling.id)).toEqual(f.siblingObject);
    expect(after.receipts.filter(({ subjectId }) => subjectId === f.sibling.id)).toEqual(f.siblingRows);
    const primaryObject = after.objects.find(({ subjectId }) => subjectId === id);
    expect(primaryObject).toMatchObject({ observed: f.last.revision, applied: f.last.revision,
      linkedReview: { effect: "cancelOnly", through: f.last.revision } });
    expect(primaryObject?.cancellationReviewId).toBeUndefined();
    expect(primaryObject?.driftReceiptId).toBeUndefined();
    if (f.driftId) expect(after.receipts.find(({ _id }) => _id === f.driftId)).toMatchObject({ state: "ignored" });
    expect(after.receipts.find(({ eventId }) => eventId === f.last.id)).toMatchObject({
      state: "applied", meetingId: meeting._id, protectedDelivery: { kind: "reviewed" },
    });
    const final = { effect: "cancelOnly", siblingAt, through: f.last.revision, reviewedAt: f.reviewedAt, changed: false };
    expect((await f.check()).history.reconciled).toMatchObject(final);
    expect((await f.lookup()).history.reconciled).toBeUndefined();
    expect(await h.admin.action(api.calvana.bookingCheck.lookup, { id: f.sibling.id })).toMatchObject({
      current: { at: siblingAt, status: "scheduled", attendance: "upcoming" },
      linked: { id: siblingMeeting._id, stage: "booked", outcome: "open" },
      history: { applied: 2, held: 0, pending: 0, appliedRevision: f.video.revision, observedRevision: f.video.revision },
    });
    const offline = stubCalvana(() => new Response(null, { status: 503 }));
    await expect(f.read()).resolves.toMatchObject(final);
    await expect(f.readResult()).resolves.toBeNull();
    await expect(f.reconcile(key)).resolves.toMatchObject({ applied: true });
    expect(offline).not.toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(after);
  },
);

it.each(["unavailable", "missing creation", "wrong event ID", "unexpected actor", "wrong workspace"] as const)(
  "holds the earlier cancellation if the sibling history is %s", async (scenario) => {
    const f = await linkedCancellationWithSibling();
    stubCalvana((url) => {
      if (url.searchParams.get("object_id") !== f.sibling.id || url.searchParams.has("cursor")) return f.respond(url);
      if (scenario === "unavailable") return new Response(null, { status: 503 });
      if (scenario === "missing creation") return page([f.video], f.siblingCursor);
      const video = scenario === "wrong event ID" ? { ...f.video, id: "evt_another_video" }
        : scenario === "unexpected actor" ? { ...f.video, actor: f.created.actor }
          : { ...f.video, workspace_id: "ws_somewhere_else" };
      return page([f.created, video], f.siblingCursor);
    });
    const checked = await f.check();
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toMatch(/other call/i);
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it("blocks the sibling cancellation when the original submission is awaiting deletion before preview", async () => {
  const f = await linkedCancellationWithSibling("future cancellation");
  stubCalvana(f.respond);
  expect((await f.check()).reconciliation?.effect).toBe("cancelOnly");
  expect(f.meeting.calvanaSubmissionId).toBeTruthy();
  await f.h.receive(event(47, "submission.deleted", {
    object: "submission", id: f.meeting.calvanaSubmissionId, deleted: true,
  }));
  const before = await recoveryState(f.h);
  expect(before.receipts).toContainEqual(expect.objectContaining({
    subjectId: f.meeting.calvanaSubmissionId, type: "submission.deleted", state: "pending",
  }));
  const checked = await f.check();
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toMatch(/original person.*answers/i);
  expect(await recoveryState(f.h)).toEqual(before);
});

it.each([
  ["forbidden", 403, /denied access/i], ["busy", 429, /busy/i], ["too large", 200, /too large/i],
] as const)("explains why the final sibling invitation read failed when %s", async (_, status, issue) => {
  const f = await linkedCancellationWithSibling();
  let reads = 0;
  stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${f.sibling.id}` && ++reads === 2)
      return Response.json({ detail: "private".repeat(status === 200 ? 120_000 : 1) }, { status });
    return f.respond(url);
  });
  const checked = await f.check();
  expect(reads).toBe(2);
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toMatch(issue);
  expect(checked.reconciliationIssue).not.toContain("private");
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["fresh invitation changes", "fresh event tail changes", "proof expires"] as const)(
  "refuses a linked cancellation with an independently booked sibling when its %s during confirmation", async (scenario) => {
    const f = await linkedCancellationWithSibling();
    stubCalvana(f.respond);
    const checked = await f.check();
    expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "cancelOnly" });
    const confirmedAt = iso(f.reviewedAt);
    const changed = { ...f.sibling, updated_at: confirmedAt,
      confirmation: { confirmed: true, confirmed_at: confirmedAt, source: "email" } };
    const confirmation = { ...bookingHistoryEvent(f.video.revision + 1, "booking.confirmed", changed,
      { confirmation: f.sibling.confirmation }), id: "evt_sibling_confirmation" };
    let primaryTailRead = false;
    let changedRead = false;
    stubCalvana((url) => {
      const cursor = url.searchParams.get("cursor");
      const subject = url.searchParams.get("object_id");
      if (subject === f.id && cursor === f.primaryCursor) primaryTailRead = true;
      if (!primaryTailRead) return f.respond(url);
      if (scenario === "fresh invitation changes" && url.pathname === `/v1/bookings/${f.sibling.id}`) {
        changedRead = true;
        return Response.json(changed);
      }
      if (subject === f.sibling.id && cursor === f.siblingCursor) {
        changedRead = true;
        if (scenario === "fresh event tail changes") return page([confirmation], "sibling-confirmed");
        if (scenario === "proof expires") vi.setSystemTime(f.reviewedAt + 61_000);
      }
      return f.respond(url);
    });
    const result = await f.reconcile(checked.reconciliation!.key);
    expect(result, result.issue).toMatchObject({ applied: false, issue: expect.any(String) });
    expect(changedRead).toBe(true);
    expect(await f.read()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it.each(["a historical credit row changes", "a new sibling delivery arrives", "the original slot starts"] as const)(
  "keeps linked cancellation with an independently booked sibling atomic when %s", async (scenario) => {
    const f = await linkedCancellationWithSibling(scenario === "the original slot starts" ? "future cancellation" : undefined);
    if (scenario === "the original slot starts") vi.setSystemTime(f.startAt - 1_000);
    stubCalvana(f.respond);
    const checked = await f.check();
    expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "cancelOnly" });
    let during = f.before;
    let primaryTailRead = false;
    stubCalvana(async (url) => {
      if (!primaryTailRead && url.searchParams.get("object_id") === f.id && url.searchParams.get("cursor") === f.primaryCursor) {
        primaryTailRead = true;
        if (scenario === "the original slot starts") vi.setSystemTime(f.startAt);
        if (scenario === "a historical credit row changes") {
          const row = f.credit.sibling.find(({ role }) => role === "dm_team")!;
          await f.h.t.run(({ db }) => db.patch("dealAttributions", row._id, { createdAt: row.createdAt + 1 }));
        }
        if (scenario === "a new sibling delivery arrives") {
          const timestamp = iso(f.reviewedAt);
          const changed = { ...f.sibling, updated_at: timestamp,
            confirmation: { confirmed: true, confirmed_at: timestamp, source: "email" } };
          await f.h.receive({ ...bookingHistoryEvent(f.video.revision + 1, "booking.confirmed", changed,
            { confirmation: f.sibling.confirmation }), id: "evt_sibling_signed_confirmation" });
        }
        during = await recoveryState(f.h);
      }
      return f.respond(url);
    });
    const result = await f.reconcile(checked.reconciliation!.key);
    expect(result, result.issue).toMatchObject({ applied: false, issue: expect.any(String) });
    expect(primaryTailRead).toBe(true);
    expect(await f.read()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(during);
  },
);

it.each([
  ["the next call has started", /other call.*scheduled/i],
  ["there is a third call", /another call/i],
  ["the deal has a payment", /payments/i],
  ["the sibling closer is inactive", /other calendar.*active mapped closer/i],
  ["a Calendly request holds the deal lock", /outstanding scheduling requests/i],
] as const)(
  "does not offer linked cancellation with an independently booked sibling when %s", async (scenario, issue) => {
    const f = await linkedCancellationWithSibling();
    const { h, sibling, deal } = f;
    if (scenario === "the next call has started") {
      vi.setSystemTime(f.siblingAt);
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: f.siblingAt }));
    } else if (scenario === "there is a third call") {
      const at = iso(f.reviewedAt - 1);
      const extra = { ...sibling, id: `${sibling.id}_extra`, submission_id: `${sibling.submission_id}_extra`,
        booked_at: at, created_at: at, updated_at: at, start_at: iso(f.siblingAt + day), end_at: iso(f.siblingAt + day + hour) };
      const delivery = { ...bookingHistoryEvent(1, "booking.created", extra, null), id: "evt_sibling_extra" };
      await h.receive(delivery);
      const row = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
      await h.process(row._id);
      expect((await h.state()).meetings).toMatchObject([f.meeting, f.siblingMeeting,
        { calvanaBookingId: extra.id, opportunityId: deal._id, status: "scheduled" },
      ]);
    } else if (scenario === "the deal has a payment") {
      await h.t.run(({ db }) => db.insert("paymentRecords", {
        tenantId: h.tenantId, opportunityId: deal._id, meetingId: f.meeting._id,
        amountMinor: 10_000, currency: "USD", recordedByUserId: h.adminId, programId: h.programId, programName: "Sales",
        paymentType: "deposit", status: "recorded", recordedAt: f.reviewedAt, origin: "admin_meeting",
      }));
    } else if (scenario === "the sibling closer is inactive") {
      await h.t.run(({ db }) => db.patch("users", f.siblingMeeting.assignedCloserId, { isActive: false }));
    } else {
      const lock = `single-use:${deal._id}`;
      await h.t.run(({ db }) => db.insert("bookingCommands", {
        tenantId: h.tenantId, userId: h.closerId, provider: "calendly", requestId: "pending-scheduling-link",
        key: "pending-scheduling-link", lock, fingerprint: lock, opportunityId: deal._id,
        operation: "scheduling_link", version: 1, generation: 0, state: "sending",
        createdAt: f.reviewedAt, updatedAt: f.reviewedAt,
      }));
    }
    const before = await recoveryState(h);
    stubCalvana(f.respond);
    const checked = await f.check();
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toMatch(issue);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("rolls back a linked cancellation if the independently booked sibling changes in the cancellation writer", async () => {
  const f = await linkedCancellationWithSibling();
  stubCalvana(f.respond);
  const checked = await f.check();
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "cancelOnly" });
  const writer = await import("./apply");
  const apply = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    const { db } = args[0];
    expect(await db.get("meetings", f.meeting._id)).toMatchObject({ status: "canceled", calvanaCancellationLoss: false });
    await db.patch("meetings", f.siblingMeeting._id, { calvanaConfirmed: true });
    return result;
  });
  try {
    await expect(f.reconcile(checked.reconciliation!.key)).resolves.toMatchObject({ applied: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await recoveryState(f.h)).toEqual(f.before);
    expect(await f.read()).toBeNull();
  } finally {
    spy.mockRestore();
  }
});

it.each(["elapsed cancellation", "future cancellation", "attendance", "confirmed attendance", "imported move attendance"] as const)(
  "applies linked reconciliation for %s through a fresh admin approval", async (scenario) => {
    const f = await linkedReconciliationFixture(scenario);
    const cancel = scenario.endsWith("cancellation");
    const effect = cancel ? "cancel" : "attendance";
    const { h, before, id, meeting, deal, lead, at, last, prefix, suffix, driftId } = f;
    if (scenario === "confirmed attendance")
      expect(before.responses).toMatchObject([{ meetingId: meeting._id, questionLabelSnapshot: "Instagram" }]);
    const fetch = stubCalvana(f.respond);
    const legacy = await f.lookup(false);
    expect(legacy.reconciliation).toBeUndefined();
    expect(legacy.history.eventCheck?.changes, legacy.history.eventCheck?.message)
      .toContainEqual(expect.stringMatching(/video became ready.*saved event matches/i));
    if (driftId) {
      expect(legacy.history.eventCheck?.changes).toContainEqual(expect.stringMatching(/owner review copy.*current change proposal/i));
      await expect(h.admin.mutation(api.calvana.inbox.review, { id: driftId, decision: "retry" })).rejects.toThrow();
    }
    fetch.mockClear();
    await expect(h.closer.action(api.calvana.bookingCheck.lookup, {
      id, reviewLinkedHistory: true, reviewLinkedChanges: true,
    })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(await f.readResult()).toBeNull();
    const checked = await f.lookup();
    expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({
      key: expect.any(String), anchor: f.anchorRevision, through: last.revision, effect, at,
      decisions: expect.arrayContaining(prefix.concat(suffix).map(({ revision }) =>
        expect.stringMatching(new RegExp(`\\b${revision}\\b`)))),
    });
    if (cancel) expect(checked.reconciliation?.decisions.join(" ")).toMatch(/\b(?:lost|loss)\b/i);
    if (scenario === "imported move attendance") {
      expect(checked.reconciliation?.decisions).toMatchObject([
        expect.stringMatching(/Revision 4 .*original call/), expect.stringMatching(/Revision 5 .*Video setup/),
        expect.stringMatching(/Revision 6 .*reset.*confirmation/i), expect.stringMatching(/Revision 7 .*move already in/i),
        expect.stringMatching(/Revision 8 .*host/i), expect.stringMatching(/Revision 9 .*prospect/i),
        expect.stringMatching(/Revision 10 .*separate from the closer/i),
      ]);
      expect(checked.reconciliation?.moves).toBeUndefined();
      expect(JSON.stringify(checked.reconciliation)).not.toContain("private-");
      expect(meeting.utmParams).toBeUndefined();
      expect(meeting.attributionResolution).toBe("none");
      expect(before.responses).toHaveLength(1);
    }
    expect(JSON.stringify(checked.reconciliation?.decisions)).not.toMatch(/@example|evt_|mem_|snapshot:|[a-f0-9]{64}/);
    expect(checked.linked?.needsOutcome).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);

    const key = checked.reconciliation!.key;
    fetch.mockClear();
    const result = await f.reconcile(key);
    expect(result, result.issue).toMatchObject({ applied: true });
    expect(fetch.mock.calls.map(([url]) => new URL(url)).some((url) =>
      url.pathname === "/v1/events" && url.searchParams.has("cursor"))).toBe(true);

    const after = await recoveryState(h);
    const final = { anchor: f.anchorRevision, through: last.revision, effect, reviewedAt: f.reviewedAt, changed: false };
    expect(after.objects).toMatchObject([{ subjectId: id, leadId: lead._id, meetingId: meeting._id,
      baselineAt: now, observed: last.revision, applied: last.revision, lastType: last.type, lastEventAt: Date.parse(last.timestamp) }]);
    expect(after.objects[0].driftReceiptId).toBeUndefined();
    const [earlierCopy, copy, creation, ...changes] = after.receipts;
    expect(after.receipts).toHaveLength(before.receipts.length);
    expect([earlierCopy, copy]).toEqual(before.receipts.slice(0, 2));
    expect(creation).toMatchObject({ _id: before.receipts[2]._id, state: "ignored", occurredAt: meeting.createdAt });
    expect(changes.slice(0, prefix.length - 1)).toMatchObject(prefix.slice(1).map(({ id: eventId, revision }) => ({
      eventId, revision, state: "ignored", coveredBy: copy._id,
    })));
    expect(changes.slice(prefix.length - 1, prefix.length - 1 + suffix.length)).toMatchObject(
      suffix.map(({ id: eventId, revision, timestamp }) => ({
        eventId, revision, occurredAt: Date.parse(timestamp), state: "applied", meetingId: meeting._id,
      })),
    );
    for (const row of [creation, ...changes].filter(({ baseline }) => !baseline)) {
      expect(row.body).toBeUndefined();
      expect(row.protectedDelivery).toMatchObject({ kind: "reviewed", providerId: row.eventId, revision: row.revision,
        digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    }
    if (driftId) expect(changes.at(-1)).toMatchObject({ _id: driftId, state: "ignored" });
    // A system loss updates the existing person's activity and respark
    // eligibility. It must not rewrite any contact or qualification data.
    expect(after.leads).toEqual(cancel ? [{
      ...lead, resparkGroup: "had_call",
      lastTouch: { eventId: after.events.at(-1)!._id, eventType: "opportunity.marked_lost", occurredAt: at },
    }] : before.leads);
    expect(after).toMatchObject({ identifiers: before.identifiers, credits: before.credits,
      responses: before.responses, commands: before.commands, outgoingJobs: before.outgoingJobs });
    expect(after.meetings).toMatchObject([{
      _id: meeting._id, opportunityId: deal._id, assignedCloserId: h.closerId, scheduledAt: f.startAt,
      createdAt: meeting.createdAt, status: cancel ? "canceled" : "scheduled", calvanaConfirmed: meeting.calvanaConfirmed,
      calvanaFree: cancel, calvanaEvidence: { attendance: cancel ? "cancelled" : "conducted",
        outcome: cancel ? "cancelled" : "conducted", outcomeRecordedAt: at, outcomeRecordedBy: cancel ? "host" : "system" },
    }]);
    if (cancel) {
      expect(after.meetings[0]).toMatchObject({ canceledAt: at, calvanaCancellationLoss: true });
      expect(after.deals).toMatchObject([{ _id: deal._id, leadId: lead._id, firstMeetingId: meeting._id,
        assignedCloserId: h.closerId, stage: "closed", outcome: "lost", lostReason: "canceled", lostAt: at }]);
      expect(after.deals[0].lostByUserId).toBeUndefined();
      expect(after.events).toEqual([...before.events,
        expect.objectContaining({ eventType: "meeting.canceled", entityId: meeting._id, occurredAt: at }),
        expect.objectContaining({ eventType: "opportunity.marked_lost", entityId: deal._id, occurredAt: at }),
      ]);
      expect(await f.queue()).toEqual({ meetings: [], isPartial: false });
    } else {
      expect(after.deals).toEqual(before.deals);
      expect(after.events).toEqual(before.events);
      expect(after.meetings[0]).toEqual({ ...meeting, calvanaEvidence: after.meetings[0].calvanaEvidence });
      expect(await f.queue()).toMatchObject({ meetings: [{ meetingId: meeting._id, scheduledAt: f.startAt }] });
    }
    const fresh = await f.lookup();
    expect(fresh.history).toMatchObject({ held: 0, pending: 0, appliedRevision: last.revision, reconciled: final });
    expect(fresh.linked).toMatchObject({ id: meeting._id, sameSlot: true, stage: cancel ? "closed" : "booked",
      acquisition: "No DM credit on this call" });
    expect(fresh.linked?.needsOutcome).toBe(cancel ? undefined : true);
    expect(fresh.reconciliation).toBeUndefined();

    const offline = stubCalvana(() => new Response(null, { status: 503 }));
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { syncError: "sync_failed" }));
    await expect(f.readResult()).resolves.toMatchObject(final);
    await expect(f.reconcile(key)).resolves.toMatchObject({ applied: true });
    expect(offline).not.toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(after);
    await expect(h.closer.query(api.calvana.bookingCheck.linkedResult, { id })).rejects.toThrow();
  },
);

it("reconciles exact prospect no-show evidence on an imported call and keeps its CRM outcome pending", async () => {
  const f = await linkedReconciliationFixture("prospect no-show attendance", true);
  const { h, before, id, meeting, deal, at } = f;
  const copy = before.receipts.find(({ baseline, state }) => baseline && state === "applied")!;
  expect(copy).toMatchObject({ reviewedBy: h.adminId, reviewedAt: now });
  expect(before.responses).toMatchObject([{ meetingId: meeting._id, questionLabelSnapshot: "Instagram" }]);
  expect(before.receipts.filter(({ baseline }) => !baseline)).toMatchObject([
    { revision: 4, type: "booking.created", state: "ignored" },
    { revision: 5, type: "booking.updated", state: "held", reason: expect.stringContaining("predates a reviewed import") },
    { revision: 6, type: "booking.host_joined", state: "pending" },
    { revision: 7, type: "booking.outcome_recorded", state: "pending" },
  ]);
  const reviewerId = await h.t.run(({ db }) => db.insert("users", {
    tenantId: h.tenantId, workosUserId: "attendance_admin", role: "tenant_admin",
    email: "attendance-admin@example.com", isActive: true,
  }));
  const reviewer = h.t.withIdentity({ subject: "attendance_admin", org_id: "org_test" });
  const options = { id, reviewLinkedHistory: true, reviewLinkedChanges: true };
  const fetch = stubCalvana(f.respond);
  await expect(h.closer.action(api.calvana.bookingCheck.lookup, options)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const checked = await reviewer.action(api.calvana.bookingCheck.lookup, options);
  expect(checked.current).toMatchObject({ status: "scheduled", attendance: "no_show_prospect" });
  const completed = { anchor: 5, through: 7, effect: "attendance" };
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({
    ...completed, at, key: expect.any(String),
  });
  expect(await recoveryState(h)).toEqual(before);

  const approval = { id, key: checked.reconciliation!.key };
  fetch.mockClear();
  await expect(h.closer.action(api.calvana.bookingCheck.reconcileLinked, approval)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  const result = await reviewer.action(api.calvana.bookingCheck.reconcileLinked, approval);
  expect(result, result.issue).toMatchObject({ applied: true });
  const reads = fetch.mock.calls.map(([url]) => new URL(url));
  const terminal = reads.findIndex(({ pathname }) => pathname === "/v1/bookings/" + id);
  expect(terminal).toBeGreaterThan(0);
  expect(reads.slice(terminal + 1).some(({ pathname, searchParams }) =>
    pathname === "/v1/events" && searchParams.get("cursor") === "history-end")).toBe(true);

  const after = await recoveryState(h);
  const outcomeReceipt = after.receipts.find(({ eventId }) => eventId === f.last.id)!;
  expect(after.meetings).toEqual([{ ...meeting, calvanaEvidence: {
    attendance: "no_show_prospect", outcome: "no_show_prospect", updatedAt: outcomeReceipt.receivedAt,
    outcomeRecordedAt: at, outcomeRecordedBy: "system",
  } }]);
  expect(after).toMatchObject({
    deals: [deal], leads: before.leads, credits: before.credits, responses: before.responses,
    identifiers: before.identifiers, events: before.events, commands: before.commands, outgoingJobs: before.outgoingJobs,
  });
  expect(after.receipts.filter(({ baseline }) => baseline)).toEqual(before.receipts.filter(({ baseline }) => baseline));
  expect(after.receipts.filter(({ baseline }) => !baseline)).toMatchObject([
    { revision: 4, state: "ignored" },
    { revision: 5, state: "ignored", coveredBy: copy._id },
    { revision: 6, state: "applied", meetingId: meeting._id },
    { revision: 7, state: "applied", meetingId: meeting._id },
  ]);
  expect(after.objects).toMatchObject([{
    subjectId: id, meetingId: meeting._id, observed: 7, applied: 7, lastType: "booking.outcome_recorded",
    linkedReview: { ...completed, original: meeting._id, final: meeting._id, copy: copy._id, reviewedBy: reviewerId },
  }]);
  expect(await f.queue()).toMatchObject({ meetings: [{ meetingId: meeting._id, scheduledAt: f.startAt }] });
  expect(await f.lookup()).toMatchObject({
    linked: { id: meeting._id, status: "scheduled", stage: "booked", outcome: "open", needsOutcome: true },
    history: { appliedRevision: 7, observedRevision: 7, held: 0, pending: 0, reconciled: { ...completed, changed: false } },
  });

  // A later observation can differ without moving the revision cursor.
  // Never use the old approval to describe this new invitation as reviewed.
  const changed = { ...f.terminal, prospect: { ...f.terminal.prospect, name: "Changed after approval" } };
  stubCalvana(historyResponses(changed, [...f.prefix, ...f.suffix]));
  const stale = await f.lookup();
  expect(stale.history.reconciled?.changed).toBe(true);
  expect(stale.linked?.needsOutcome).toBeUndefined();
});

it("verifies a prospect no-show after the clock changed upcoming attendance to unknown", async () => {
  const f = await linkedReconciliationFixture("prospect no-show attendance", true, undefined, (events) => {
    Object.assign(events.at(-1)!.data, { previous: { attendance: "unknown", outcome: null } });
  });
  stubCalvana(f.respond);
  const checked = await f.lookup();
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "attendance", through: 7 });
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each([
  "missing host join", "different join actor", "different outcome", "manual outcome", "different service",
  "contradictory outcome", "premature report", "late join", "wrong prior attendance", "prospect join",
] as const)(
  "keeps the imported prospect absence on hold for %s", async (scenario) => {
    const f = await linkedReconciliationFixture("prospect no-show attendance", true, undefined, (events) => {
      const outcome = events.at(-1)!;
      const result = (outcome.data.object as { outcome: { recorded_at: string } }).outcome;
      if (scenario === "manual outcome") Object.assign(result, { recorded_by: "host" });
      if (scenario === "different service") Object.assign(outcome.actor, { reason: "conferencing" });
      if (scenario === "contradictory outcome") Object.assign(result, { status: "conducted" });
      if (scenario === "premature report") result.recorded_at = iso(now + 2 * hour - 1);
      if (scenario === "late join") events.at(-2)!.timestamp = iso(Date.parse(result.recorded_at) + 1);
      if (scenario === "wrong prior attendance")
        Object.assign(outcome.data, { previous: { attendance: "conducted", outcome: null } });
      if (scenario === "prospect join") {
        const join = events.at(-2)!;
        Object.assign(join, { type: "booking.prospect_joined" });
        Object.assign(join.actor, { type: "prospect", member_id: null });
      }
      if (scenario === "different join actor") {
        const host = events.find(({ type }) => type === "booking.host_joined")!;
        Object.assign(host.actor, { type: "prospect", member_id: null });
      }
      if (scenario === "different outcome") {
        const { object } = events.at(-1)!.data;
        Object.assign(object, { attendance: "no_show_both", outcome: {
          status: "no_show_both", recorded_by: "system",
          recorded_at: (object as { outcome: { recorded_at: string } }).outcome.recorded_at, cancel_reasons: [],
        } });
      }
    });
    const events = [...f.prefix, ...f.suffix].filter(({ type }) =>
      scenario !== "missing host join" || type !== "booking.host_joined");
    stubCalvana(historyResponses(f.terminal, events));
    const checked = await f.lookup();
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toEqual(expect.any(String));
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(f.before);
  },
);

it("keeps imported prospect no-show evidence held when the terminal invitation changes before approval", async () => {
  const f = await linkedReconciliationFixture("prospect no-show attendance", true);
  stubCalvana(f.respond);
  const checked = await f.lookup();
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "attendance", through: 7 });

  const changed = { ...f.terminal, attendance: "unknown", outcome: null };
  stubCalvana(historyResponses(changed, [...f.prefix, ...f.suffix]));
  const result = await f.reconcile(checked.reconciliation!.key);
  expect(result).toMatchObject({ applied: false, issue: expect.any(String) });
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["before preview", "during confirmation"] as const)(
  "keeps a held owner copy that matches the imported move attendance terminal %s", async (arrival) => {
    const f = await linkedReconciliationFixture("imported move attendance");
    const { h, meeting } = f;
    const terminal = parseCalvanaBooking(f.terminal);
    const hash = await snapshotHash(terminal);
    const { repairContext } = await import("./sync");
    // The scanner defers new proposals once pending events exist. Stage the
    // same proposal here to exercise a held copy that already exists.
    const holdOwnerCopy = async () => {
      await h.t.run(async (ctx) => {
        const { db } = ctx;
        const conn = (await db.get("calvanaConnections", h.connectionId))!;
        const object = (await db.get("calvanaObjects", f.before.objects[0]._id))!;
        const { binding } = await repairContext(ctx, conn, terminal, object);
        const at = Date.now();
        const receiptId = await db.insert("calvanaReceipts", {
          tenantId: h.tenantId, workspaceId, subjectId: f.id,
          eventId: "snapshot:" + f.id + ":" + hash + ":" + binding,
          baseline: true, type: "booking.snapshot", revision: -1,
          snapshotHash: hash, bindingHash: binding,
          occurredAt: terminal.bookedAt ?? at, receivedAt: at, state: "held",
          proposal: {
            requiresOwner: true, fromId: meeting._id, before: meeting.scheduledAt,
            beforeHost: conn.catalog.members.find(({ id }) => id === meeting.calvanaHostId)?.name,
            after: terminal.startAt,
            afterHost: conn.catalog.members.find(({ id }) => id === terminal.host?.id)?.name,
            calendar: conn.catalog.calendars.find(({ id }) => id === terminal.calendar?.id)?.name,
            form: conn.catalog.forms.find(({ id }) => id === terminal.form?.id)?.name,
            attendance: terminal.attendance, status: terminal.status,
          },
          reason: "Calendar details differ. Replay events before accepting a correction.",
        });
        await db.patch("calvanaObjects", object._id, { driftReceiptId: receiptId, checkedAt: at });
      });
      return recoveryState(h);
    };

    stubCalvana(f.respond);
    let held: Awaited<ReturnType<typeof recoveryState>> | undefined;
    if (arrival === "before preview") {
      held = await holdOwnerCopy();
      const checked = await f.lookup();
      expect(checked.reconciliation).toBeUndefined();
      expect(checked.reconciliationIssue).toBeTruthy();
    } else {
      const checked = await f.lookup();
      expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "attendance" });
      stubCalvana(async (url) => {
        if (url.pathname === "/v1/events" && url.searchParams.has("cursor") && !held)
          held = await holdOwnerCopy();
        return f.respond(url);
      });
      await expect(f.reconcile(checked.reconciliation!.key)).resolves.toMatchObject({ applied: false });
    }

    expect(held).toBeDefined();
    expect(held!.receipts.find(({ _id }) => _id === held!.objects[0].driftReceiptId)).toMatchObject({
      baseline: true, snapshotHash: hash, state: "held",
      proposal: {
        requiresOwner: true, fromId: meeting._id, after: meeting.scheduledAt, attendance: "conducted",
      },
    });
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(h)).toEqual(held);
  },
);

it("requires imported move attendance to reflect the confirmation reset", async () => {
  const f = await linkedReconciliationFixture("imported move attendance");
  const { h, meeting } = f;
  expect(meeting.calvanaConfirmed).toBe(false);
  stubCalvana(f.respond);
  const approved = await f.lookup();
  expect(approved.reconciliation, approved.reconciliationIssue).toMatchObject({ effect: "attendance" });

  await h.t.run(({ db }) => db.patch("meetings", meeting._id, { calvanaConfirmed: true }));
  const confirmed = await recoveryState(h);
  const denied = await f.lookup();
  expect(denied.reconciliation).toBeUndefined();
  expect(denied.reconciliationIssue).toBeTruthy();
  await expect(f.reconcile(approved.reconciliation!.key)).resolves.toMatchObject({ applied: false });
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(h)).toEqual(confirmed);

  await h.t.run(({ db }) => db.patch("meetings", meeting._id, { calvanaConfirmed: false }));
  const reset = await f.lookup();
  expect(reset.reconciliation, reset.reconciliationIssue).toMatchObject({ effect: "attendance" });
  expect(await recoveryState(h)).toEqual(f.before);
});

it.each(["reviewed source", "campaign review", "stored UTMs", "UTM truncation", "attribution resolution", "closer credit"] as const)(
  "keeps imported move attendance held when CRM has %s", async (marker) => {
    const f = await linkedReconciliationFixture("imported move attendance");
    const { h, meeting } = f;
    const [cursor] = f.before.objects;
    const copy = f.before.receipts.find(({ baseline, state }) => baseline && state === "applied")!;
    stubCalvana(f.respond);
    const approved = await f.lookup();
    expect(approved.reconciliation, approved.reconciliationIssue).toMatchObject({ effect: "attendance" });

    await h.t.run(({ db }) => {
      switch (marker) {
        case "reviewed source":
          return db.patch("calvanaObjects", cursor._id, { reviewedSourceDigest: "a".repeat(64) });
        case "campaign review":
          return db.patch("calvanaObjects", cursor._id, {
            campaignReview: { kind: "possibleCarryover", receiptId: copy._id },
          });
        case "stored UTMs":
          return db.patch("meetings", meeting._id, { utmParams: { utm_source: "stored-source" } });
        case "UTM truncation":
          return db.patch("meetings", meeting._id, { utmTruncated: true });
        case "attribution resolution":
          return db.patch("meetings", meeting._id, { attributionResolution: "unmapped" });
        case "closer credit": {
          const credit = f.before.credits.find(({ role, meetingId }) => role === "closer" && meetingId === meeting._id)!;
          return db.patch("dealAttributions", credit._id, { source: { kind: "booking_closer", userId: h.adminId } });
        }
      }
    });

    const before = await recoveryState(h);
    const denied = await f.lookup();
    expect(denied.reconciliation).toBeUndefined();
    expect(denied.reconciliationIssue).toBeTruthy();
    await expect(f.reconcile(approved.reconciliation!.key)).resolves.toMatchObject({ applied: false });
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("rolls back all three imported move attendance writes if the final write also changes a recording link", async () => {
  const f = await linkedReconciliationFixture("imported move attendance");
  stubCalvana(f.respond);
  const approved = await f.lookup();
  expect(approved.reconciliation, approved.reconciliationIssue).toMatchObject({ effect: "attendance" });
  const queue = await f.queue();
  const writer = await import("./apply");
  const apply = writer.applySlot;
  let changedLink = false;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    if (args[3].revision === f.last.revision) {
      await args[0].db.patch("meetings", f.meeting._id, {
        fathomLink: "https://fathom.video/share/unexpected-fixture-link",
      });
      changedLink = true;
    }
    return result;
  });
  try {
    await expect(f.reconcile(approved.reconciliation!.key)).resolves.toMatchObject({ applied: false });
    expect(spy.mock.calls.map(([, , , row]) => row.revision)).toEqual([8, 9, 10]);
    expect(changedLink).toBe(true);
    expect(await f.readResult()).toBeNull();
    expect(await f.queue()).toEqual(queue);
    expect(await recoveryState(f.h)).toEqual(f.before);
  } finally {
    spy.mockRestore();
  }
});

it("keeps an imported move cancellation out of the attendance review", async () => {
  const f = await linkedReconciliationFixture("imported move cancellation");
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toContain("original import");
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["member moved", "host changed", "wrong previous", "duration changed", "count unchanged", "no reset",
  "move at import", "join at import", "join after outcome", "wrong host joined", "swapped joins",
  "manual outcome", "internal source", "extra tag", "missing tag", "unsafe tag", "padded tag", "changed source",
  "nonempty channel"] as const)("refuses imported move attendance with %s", async (problem) => {
  const f = await linkedReconciliationFixture("imported move attendance", true, undefined, (events) => {
    const [, , , move, host, prospect] = events;
    if (problem === "member moved") {
      Object.assign(move.actor, { type: "member", member_id: booking.host.id });
      for (const e of events.slice(3)) Object.assign(e.data.object, { reschedule_count: 0 });
    }
    if (problem === "host changed") {
      const previous = { id: "mem_previous", name: "Earlier host", email: "earlier@example.com" };
      for (const e of events.slice(0, 3)) Object.assign(e.data.object, { host: previous });
      Object.assign(move.data.previous!, { host: previous });
    }
    if (problem === "wrong previous") Object.assign(move.data.previous!, { start_at: iso(now - day) });
    if (problem === "duration changed") {
      const end_at = iso(now + day + 3 * hour);
      for (const e of events.slice(0, 3)) Object.assign(e.data.object, { end_at });
      Object.assign(move.data.previous!, { end_at });
    }
    if (problem === "count unchanged")
      for (const e of events.slice(3)) Object.assign(e.data.object, { reschedule_count: 0 });
    if (problem === "no reset") {
      const { confirmation } = move.data.previous as { confirmation: object };
      for (const e of events.slice(3)) Object.assign(e.data.object, { confirmation });
      Reflect.deleteProperty(move.data.previous!, "confirmation");
    }
    if (problem === "move at import") move.timestamp = iso(now);
    if (problem === "join at import") host.timestamp = iso(now);
    if (problem === "join after outcome") prospect.timestamp = iso(now + 2 * hour + 60_001);
    if (problem === "wrong host joined") host.actor.member_id = "mem_other";
    if (problem === "swapped joins") {
      [host.type, prospect.type] = [prospect.type, host.type];
      [host.actor, prospect.actor] = [prospect.actor, host.actor];
    }
    if (problem === "manual outcome") Object.assign(events.at(-1)!.actor, {
      type: "member", member_id: booking.host.id, reason: null,
    });
    for (const [i, event] of events.entries()) {
      const tags = { utm_source: "private-source", utm_medium: "private-medium", utm_campaign: "private-campaign" };
      if (problem === "internal source") tags.utm_source = "PTDOM";
      if (problem === "extra tag") Object.assign(tags, { unknown: "private-extra" });
      if (problem === "missing tag") Reflect.deleteProperty(tags, "utm_campaign");
      if (problem === "unsafe tag") tags.utm_campaign = "private@example.com";
      if (problem === "padded tag") tags.utm_medium += " ";
      if (problem === "changed source" && i === 0) tags.utm_source = "private-other";
      if (problem === "nonempty channel") Object.assign(event.data.object, { channel: "private-channel" });
      Object.assign(event.data.object, { url_params: tags });
    }
  });
  if (problem === "no reset")
    await f.h.t.run(({ db }) => db.patch("meetings", f.meeting._id, { calvanaConfirmed: true }));
  const before = await recoveryState(f.h);
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toBeTruthy();
  expect(JSON.stringify([checked.reconciliationIssue, checked.history.eventCheck])).not.toMatch(/private-|@example|mem_/);
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(f.h)).toEqual(before);
});

it.each(["prospect", "submission", "recovery", "duplicate copy"] as const)(
  "blocks imported move attendance with unresolved %s history", async (kind) => {
    const f = await linkedReconciliationFixture("imported move attendance");
    const { h, meeting } = f;
    if (kind === "duplicate copy") {
      const ignored = f.before.receipts.find((r) => r.baseline && r.state === "ignored")!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", ignored._id, { state: "applied", meetingId: meeting._id }));
    } else if (kind === "recovery") {
      await h.t.run(({ db }) => db.insert("calvanaObjects", {
        tenantId: h.tenantId, workspaceId, subjectId: meeting.calvanaSubmissionId!,
        observed: 3, applied: 3, recoveryAt: now, progress: "partial",
      }));
    } else if (kind === "submission") {
      await h.receive(event(47, "submission.deleted", {
        object: "submission", id: meeting.calvanaSubmissionId, deleted: true,
      }));
    } else {
      await h.t.run(({ db }) => db.insert("calvanaObjects", {
        tenantId: h.tenantId, workspaceId, subjectId: meeting.calvanaProspectId!, observed: 4, applied: 3,
      }));
    }
    const before = await recoveryState(h);
    stubCalvana(f.respond);
    const checked = await f.lookup();
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toBeTruthy();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps recordings and accepts clock ties for imported move attendance", async () => {
  const f = await linkedReconciliationFixture("imported move attendance", true, undefined, (events) => {
    const at = iso(now + 2 * hour);
    const [, , , , host, prospect, outcome] = events;
    host.timestamp = prospect.timestamp = outcome.timestamp = at;
    Object.assign(outcome.data.object, { updated_at: at,
      outcome: { status: "conducted", recorded_at: at, recorded_by: "system", cancel_reasons: [] } });
  });
  const link = "https://fathom.video/share/recording";
  const { h, meeting } = f;
  await h.t.run(async ({ db }) => {
    await db.patch("meetings", meeting._id, { fathomLink: link });
    await db.insert("callRecordings", {
      tenantId: h.tenantId, meetingId: meeting._id, recordedByUserId: h.closerId,
      recordedByEmail: "closer@example.com", fathomRecordingId: 123,
      url: "https://fathom.video/calls/123", shareUrl: link, title: "Sales",
      recordingStartAt: f.startAt, recordingEndAt: f.startAt + hour, inviteeEmails: [],
      matchStatus: "matched", createdAt: f.reviewedAt,
    });
  });
  const recordings = () => h.t.run(({ db }) => db.query("callRecordings").take(2));
  const before = await recordings();
  stubCalvana(f.respond);
  const checked = await f.lookup();
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "attendance" });
  await expect(f.reconcile(checked.reconciliation!.key)).resolves.toMatchObject({ applied: true });
  const after = await recoveryState(h);
  expect(after.meetings).toEqual([{ ...meeting, fathomLink: link, calvanaEvidence: after.meetings[0].calvanaEvidence }]);
  expect(after.objects[0].linkedReview?.events.map((e) => e.action)).toEqual([
    "covered", "covered", "covered", "covered", "applied", "applied", "applied",
  ]);
  expect(after.objects[0].linkedReview?.retired).toBeUndefined();
  expect(await recordings()).toEqual(before);
});

it("rechecks the provider tail before recording imported move attendance", async () => {
  const f = await linkedReconciliationFixture("imported move attendance");
  stubCalvana(f.respond);
  const preview = await f.lookup();
  expect(preview.reconciliation, preview.reconciliationIssue).toMatchObject({ effect: "attendance" });
  stubCalvana(historyResponses(f.terminal, [...f.prefix, ...f.suffix], { tail: [f.last] }));
  await expect(f.reconcile(preview.reconciliation!.key)).resolves.toMatchObject({ applied: false });
  expect(await f.readResult()).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["member move", "two host moves", "prospect move"] as const)(
  "applies linked reconciliation for %s and preserves the original booking", async (scenario) => {
    const f = await linkedReconciliationFixture(scenario);
    const { h, before, id, meeting, deal, lead, last, prefix, suffix, driftId, secondCloserId } = f;
    const terminalAt = Date.parse(f.terminal.start_at);
    const twoMoves = scenario === "two host moves";
    const moveSteps = suffix.filter(({ type }) => type === "booking.rescheduled");
    const targetTimes = twoMoves ? [Date.parse(f.middle.start_at), terminalAt] : [terminalAt];
    const qualification = () => h.t.run(async ({ db }) => ({
      events: await db.query("slackQualificationEvents").take(3),
      rows: (await db.query("operationsQualificationRows").take(3)).map(({ updatedAt, ...row }) => row),
    }));
    const originalQualification = await qualification();
    if (secondCloserId) {
      expect(before.responses).toMatchObject([{ meetingId: meeting._id, leadId: lead._id,
        questionLabelSnapshot: "Instagram", answerText: "@PRIVATE_Profile", capturedAt: expect.any(Number) }]);
      expect(originalQualification.events).toMatchObject([{ leadId: lead._id, opportunityId: deal._id,
        resultKind: "already_booked", countrySnapshot: "Honduras", leadTypeSnapshot: "pt" }]);
      expect(originalQualification.rows).toMatchObject([{ firstMeetingId: meeting._id, assignedCloserId: h.closerId,
        dealStage: "booked", dealOutcome: "open" }]);
    }
    expect(f.reviewedAt).toBeGreaterThan(f.startAt);
    expect(f.reviewedAt).toBeLessThan(terminalAt);
    for (const [index, step] of moveSteps.entries()) {
      expect(Date.parse(step.timestamp)).toBeLessThan(index === 0 ? f.startAt : targetTimes[index - 1]);
      expect(Date.parse(step.timestamp)).toBeLessThan(targetTimes[index]);
    }
    if (twoMoves) {
      expect(suffix[1]).toMatchObject({ type: "booking.host_joined",
        data: { object: f.middle, previous: null } });
      expect(Date.parse(suffix[1].timestamp)).toBeLessThan(targetTimes[0]);
    }

    const fetch = stubCalvana(f.respond);
    const legacy = await f.lookup();
    expect(legacy.reconciliation).toBeUndefined();
    expect(legacy.history.eventCheck?.changes).toContainEqual(expect.stringMatching(/rescheduled/i));
    expect((await f.lookup(false, true)).reconciliation).toBeUndefined();
    if (driftId)
      await expect(h.admin.mutation(api.calvana.inbox.review, { id: driftId, decision: "retry" })).rejects.toThrow();

    const checked = await f.lookup(true, true);
    expect(checked.linked).toMatchObject({ id: meeting._id, sameSlot: false, stage: "booked", outcome: "open" });
    expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({
      key: expect.any(String), anchor: f.anchorRevision, through: last.revision, effect: "move",
      moves: targetTimes.map((to, index) => ({ from: index === 0 ? f.startAt : targetTimes[index - 1],
        to, hostChanged: !!secondCloserId })),
      decisions: expect.arrayContaining([...prefix, ...suffix].map(({ revision }) =>
        expect.stringMatching(new RegExp(`\\b${revision}\\b`)))),
    });
    expect(JSON.stringify(checked.reconciliation?.decisions)).not.toMatch(/@example|evt_|mem_|snapshot:|[a-f0-9]{64}/);
    expect(await recoveryState(h)).toEqual(before);
    expect(await f.readResult(true)).toBeNull();

    const key = checked.reconciliation!.key;
    fetch.mockClear();
    const result = await f.reconcile(key);
    expect(result, result.issue).toMatchObject({ applied: true });
    expect(fetch.mock.calls.map(([url]) => new URL(url)).some((url) =>
      url.pathname === "/v1/events" && url.searchParams.has("cursor"))).toBe(true);
    const after = await recoveryState(h);
    const replacements = after.meetings.slice(1);
    const finalMeeting = after.meetings.at(-1)!;
    expect(after.meetings.map((m) => m.status)).toEqual(twoMoves ? ["canceled", "canceled", "scheduled"] :
      ["canceled", "scheduled"]);
    expect(after.meetings[0]).toMatchObject({ _id: meeting._id, assignedCloserId: h.closerId,
      scheduledAt: f.startAt, createdAt: meeting.createdAt, calvanaConfirmed: !!secondCloserId });
    for (const [index, replacement] of replacements.entries()) {
      const predecessor = after.meetings[index];
      expect(predecessor.canceledAt).toBe(Date.parse(moveSteps[index].timestamp));
      expect(predecessor.calvanaCancellationLoss).not.toBe(true);
      expect(replacement).toMatchObject({ rescheduledFromMeetingId: predecessor._id, opportunityId: deal._id,
        assignedCloserId: secondCloserId ?? h.closerId, scheduledAt: targetTimes[index],
        calvanaBookingId: id, calvanaHostId: f.terminal.host.id, calvanaProspectId: meeting.calvanaProspectId,
        bookingProgramId: h.programId, bookingProgramMappingStatus: "mapped",
        calvanaConfirmed: false, calvanaFree: false, calvanaEvidence: { attendance: "upcoming" },
      });
      expect(replacement.calvanaFormId).toBe(meeting.calvanaFormId);
      expect(replacement.calvanaSubmissionId).toBe(meeting.calvanaSubmissionId);
      expect(replacement.utmParams).toBeUndefined();
      expect(replacement.calvanaEvidence?.outcome).toBeUndefined();
    }
    expect(after.deals).toMatchObject([{ _id: deal._id, leadId: lead._id, stage: "booked", outcome: "open",
      assignedCloserId: h.closerId, firstMeetingId: meeting._id, firstMeetingAt: meeting.scheduledAt,
      firstBookingProgramId: h.programId, latestMeetingId: finalMeeting._id, nextMeetingId: finalMeeting._id,
      nextMeetingAt: terminalAt }]);
    expect(after.events.filter(({ eventType }) => eventType === "opportunity.marked_lost")).toHaveLength(0);
    expect(after.events.slice(before.events.length).map(({ eventType, entityId }) => ({ eventType, entityId })))
      .toEqual(replacements.flatMap((replacement) => [
        { eventType: "meeting.canceled", entityId: replacement.rescheduledFromMeetingId },
        { eventType: "meeting.created", entityId: replacement._id },
      ]));
    expect(after.leads).toMatchObject([{ _id: lead._id, fullName: lead.fullName, email: lead.email, phone: lead.phone,
      lifecycleStage: lead.lifecycleStage, lifecycleStageEnteredAt: lead.lifecycleStageEnteredAt }]);
    expect(after.leads[0].customFields).toEqual(lead.customFields);
    expect(after.leads[0].customFieldLabels).toEqual(lead.customFieldLabels);
    expect(after.leads[0].country).toBe(lead.country);
    expect(after.leads[0].leadType).toBe(lead.leadType);
    expect(after.identifiers).toEqual(before.identifiers);
    expect(await qualification()).toEqual(originalQualification);
    expect(after.commands).toEqual(before.commands);
    expect(after.outgoingJobs).toEqual(before.outgoingJobs);

    const replacementCloser = await h.t.run(({ db }) => db.get("users", secondCloserId ?? h.closerId));
    expect(replacementCloser?.teamMemberId).toBeDefined();
    expect(after.credits).toEqual([...before.credits, ...replacements.map((replacement) => expect.objectContaining({
      tenantId: h.tenantId, meetingId: replacement._id, opportunityId: deal._id, role: "closer",
      meetingScheduledAt: replacement.scheduledAt, attributedAt: replacement.createdAt,
      teamMemberId: replacementCloser?.teamMemberId, source: { kind: "booking_closer", userId: replacementCloser?._id },
    }))]);
    expect(after.responses.filter(({ meetingId }) => meetingId === meeting._id)).toEqual(before.responses);
    const contents = ({ _id, _creationTime, meetingId, ...response }: (typeof before.responses)[number]) => response;
    for (const replacement of replacements) {
      expect(after.responses.filter(({ meetingId }) => meetingId === replacement._id).map(contents))
        .toEqual(before.responses.map(contents));
    }
    expect(after.responses).toHaveLength(before.responses.length * after.meetings.length);

    const [tracker] = after.objects;
    const [earlierCopy, copy] = before.receipts.filter(({ baseline }) => baseline);
    expect(after.receipts).toHaveLength(before.receipts.length);
    expect(after.receipts.slice(0, 2)).toEqual([earlierCopy, copy]);
    expect(tracker).toMatchObject({ subjectId: id, baselineAt: now, observed: last.revision, applied: last.revision,
      meetingId: finalMeeting._id, leadId: lead._id, linkedReview: { effect: "move", anchor: f.anchorRevision,
        through: last.revision, original: meeting._id, final: finalMeeting._id, copy: copy._id, reviewedBy: h.adminId } });
    expect(tracker.driftReceiptId).toBeUndefined();
    if (driftId) {
      expect(tracker.linkedReview?.retired).toBe(driftId);
      const drift = before.receipts.find((row) => row._id === driftId)!;
      expect(after.receipts.find((row) => row._id === driftId)).toEqual({ ...drift, state: "ignored",
        reason: "Verified against the current invitation." });
    }
    const [creation, ...covered] = tracker.linkedReview!.events.slice(0, prefix.length);
    expect(creation).toMatchObject({ prior: "ignored", action: "covered" });
    for (const { receipt, action } of covered) {
      expect(action).toBe("covered");
      expect(after.receipts.find(({ _id }) => _id === receipt)).toMatchObject({ state: "ignored", coveredBy: copy._id });
    }
    for (const [index, item] of suffix.entries()) {
      const target = twoMoves && index < 2 ? replacements[0] : finalMeeting;
      const row = after.receipts.find(({ eventId }) => eventId === item.id)!;
      expect(row).toMatchObject({ state: "applied", meetingId: target._id, revision: item.revision,
        protectedDelivery: { kind: "reviewed", providerId: item.id, revision: item.revision } });
      expect(row.body).toBeUndefined();
    }

    const final = { anchor: f.anchorRevision, through: last.revision, effect: "move", reviewedAt: f.reviewedAt, changed: false };
    const fresh = await f.lookup(true, true);
    expect(fresh.reconciliation).toBeUndefined();
    expect(fresh.history).toMatchObject({ held: 0, pending: 0, appliedRevision: last.revision, reconciled: final });
    expect(fresh.linked).toMatchObject({ id: finalMeeting._id, sameSlot: true, stage: "booked", outcome: "open",
      original: { id: meeting._id, status: "canceled", at: f.startAt }, at: terminalAt,
      acquisition: "No DM credit on this call" });
    expect(fresh.linked?.needsOutcome).toBeUndefined();
    expect((await f.lookup()).history.reconciled).toBeUndefined();
    expect(await f.readResult()).toBeNull();
    if (driftId) {
      const changed = { ...f.terminal, start_at: iso(terminalAt + hour), end_at: iso(terminalAt + 2 * hour) };
      stubCalvana(historyResponses(changed, [...prefix, ...suffix]));
      const rechecked = await f.lookup(true, true);
      expect(rechecked.history.reconciled).toMatchObject({ ...final, changed: true });
      expect(rechecked.linked).toMatchObject({ id: finalMeeting._id, sameSlot: false, at: terminalAt });
      expect(await recoveryState(h)).toEqual(after);
    }

    const offline = stubCalvana(() => new Response(null, { status: 503 }));
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { syncError: "sync_failed" }));
    await expect(f.readResult(true)).resolves.toMatchObject(final);
    await expect(f.reconcile(key)).resolves.toMatchObject({ applied: true });
    for (const item of suffix) await h.receive(item);
    expect(offline).not.toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(after);
  },
);

it.each(["middle", "final"] as const)("rejects overlapping work on the %s slot of a linked move", async (which) => {
  const f = await linkedReconciliationFixture("two host moves");
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  const start = Date.parse((which === "middle" ? f.middle : f.terminal).start_at);
  const { tenantId, closerId } = f.h;
  const leadId = await seedPerson(f.h, "other-slot@example.org");
  await f.h.t.run(async ({ db }) => {
    const opportunityId = await db.insert("opportunities", {
      tenantId, leadId, source: "calendly", stage: "booked", outcome: "open", createdAt: now, updatedAt: now,
    });
    await db.insert("meetings", {
      tenantId, opportunityId, assignedCloserId: closerId, status: "scheduled", bookingProvider: "calendly",
      scheduledAt: start - hour, durationMinutes: 61, createdAt: now,
    });
  });
  const before = await recoveryState(f.h);
  expect(await f.reconcile(checked.reconciliation!.key)).toMatchObject({ applied: false, issue: expect.stringMatching(/overlap/) });
  expect(await recoveryState(f.h)).toEqual(before);
});

it.each(["recorded at start", "updated during slot", "recorded at new end", "conflicting times", "wrong prior slot"] as const)(
  "explains linked move timing against the preceding slot (%s)", async (scenario) => {
    const f = await linkedReconciliationFixture("two host moves");
    const { h, last, middle, terminal, prefix, suffix } = f;
    const priorStart = Date.parse(middle.start_at);
    const updatedAt = priorStart + (scenario === "updated during slot" || scenario === "conflicting times" ? 5 : -15) * 60_000;
    const occurredAt = scenario === "recorded at new end" ? Date.parse(terminal.end_at)
      : scenario === "updated during slot" ? updatedAt + 60_000 : priorStart;
    const object = { ...terminal, updated_at: iso(updatedAt) };
    const changed = { ...last, timestamp: iso(occurredAt), data: {
      ...last.data, object,
      previous: scenario === "wrong prior slot" ? {
        start_at: iso(f.startAt), end_at: iso(f.startAt + hour),
      } : last.data.previous,
    } };
    const row = f.before.receipts.find(({ eventId }) => eventId === last.id)!;
    const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + last.id, JSON.stringify(changed));
    vi.setSystemTime(Math.max(occurredAt, updatedAt) + 60_000);
    await h.t.run(async ({ db }) => {
      await db.patch("calvanaReceipts", row._id, { body, occurredAt });
      await db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() });
    });
    stubCalvana(historyResponses(object, [...prefix, ...suffix.slice(0, -1), changed]));
    const before = await recoveryState(h);
    const checked = await f.lookup(true, true);
    expect(checked.reconciliation).toBeUndefined();
    const issue = checked.reconciliationIssue;
    if (scenario === "wrong prior slot") {
      expect(issue).toBe("Revision 6 · The move does not match the preceding time, host and invitation.");
    } else if (scenario === "conflicting times") {
      expect(issue).toBe("Revision 6 · The booking update is dated after Calvana recorded the move.");
    } else if (scenario === "recorded at new end") {
      expect(issue).toContain("Move recorded after the prior slot ended, at the new end.");
    } else {
      expect(issue).toMatch(/^Revision 6 · Calvana did not verify the move before both scheduled start times\./);
      if (scenario === "recorded at start") {
        expect(issue).toContain("Booking updated before the prior slot started");
        expect(issue).toContain("Move recorded at the prior start");
      } else {
        expect(issue).toMatch(/updated during the prior slot/i);
      }
      expect(issue).toContain("Host join recorded before the prior slot started");
      expect(issue).toContain("before the new start");
      expect(issue).toContain("after the host join");
      expect(issue).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b|\b\d{13}\b/);
    }
    expect(await f.readResult(true)).toBeNull();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("explains conflicting original answers without disclosing them in linked history", async () => {
  const f = await linkedReconciliationFixture("confirmed attendance");
  const [created, ...later] = f.prefix;
  const original = created.data.object as typeof f.terminal;
  const answer = { ...original.answers[0], question_text: "Private fixture answer label",
    value: "@private_submitted_fixture", text: "@private_display_fixture" };
  const changed = { ...created, data: { ...created.data, object: { ...original, answers: [answer] } } };
  stubCalvana(historyResponses(f.terminal, [changed, ...later, ...f.suffix]));
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toBe("Revision 2 · The submitted and displayed Instagram handles do not match.");
  expect(checked.history.eventCheck?.changes).toContainEqual(expect.stringMatching(/^Revision 2 .*handles do not match/));
  const diagnostic = JSON.stringify([checked.reconciliationIssue, checked.history.eventCheck]);
  for (const privateValue of [answer.question_text, answer.value, answer.text, answer.question_id, created.id]) {
    expect(diagnostic).not.toContain(privateValue);
  }
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it("keeps other booking details out of the revision-level answer diagnostic", async () => {
  const f = await linkedReconciliationFixture("attendance");
  const [created, ...later] = f.prefix;
  const object = { ...created.data.object, timezone: "" };
  const changed = { ...created, data: { ...created.data, object } };
  stubCalvana(historyResponses(f.terminal, [changed, ...later, ...f.suffix]));
  const checked = await f.lookup(true);
  expect(checked.reconciliationIssue).toMatch(/time zone/);
  const changes = checked.history.eventCheck?.changes;
  expect(changes).toContainEqual(expect.stringMatching(/^Revision 3 .*changed video, time zone/));
  expect(changes?.join(" ")).not.toContain("Check the time zone and invitation creation time.");
  expect(checked.reconciliation).toBeUndefined();
});

it("keeps deleted answers erased when moving a linked call with an applied submission deletion", async () => {
  const f = await linkedReconciliationFixture("prospect move");
  stubCalvana(f.respond);
  const old = await f.lookup(true, true);
  const deletion = event(47, "submission.deleted", {
    object: "submission", id: f.meeting.calvanaSubmissionId, deleted: true,
  });
  stubCalvana(() => page([deletion]));
  await f.h.receive(deletion);
  const row = (await f.h.state()).receipts.find((r) => r.eventId === deletion.id)!;
  await f.h.process(row._id);
  const before = await recoveryState(f.h);
  expect(before.responses).toEqual([]);
  expect(before.objects).toContainEqual(expect.objectContaining({ deleted: true, lastType: "submission.deleted" }));
  stubCalvana(f.respond);
  expect(await f.reconcile(old.reconciliation!.key)).toMatchObject({ applied: false });
  expect(await recoveryState(f.h)).toEqual(before);
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "move" });
  expect(await f.reconcile(checked.reconciliation!.key)).toMatchObject({ applied: true });
  const after = await recoveryState(f.h);
  expect(after.responses).toEqual([]);
  expect(after.meetings).toHaveLength(2);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.leads[0].customFields).toEqual(before.leads[0].customFields);
});

it.each(["move count", "old host", "confirmation", "new credit", "start time"] as const)(
  "holds a linked prospect move when agreement on the %s is insufficient", async (problem) => {
    const f = await linkedReconciliationFixture("prospect move");
    const { h, last, prefix, terminal } = f;
    const object = { ...terminal,
      ...(problem === "move count" && { reschedule_count: 0 }),
      ...(problem === "confirmation" && { confirmation: { confirmed: true, confirmed_at: iso(f.at), source: "email" } }),
      ...(problem === "new credit" && { url_params: { utm_medium: "private-channel" } }),
    };
    const changed = { ...last, timestamp: problem === "start time" ? iso(f.startAt) : last.timestamp,
      data: { ...last.data, object, previous: problem === "old host"
        ? { ...last.data.previous, host: object.host } : last.data.previous } };
    const row = f.before.receipts.find(({ eventId }) => eventId === last.id)!;
    const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + last.id, JSON.stringify(changed));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body, occurredAt: Date.parse(changed.timestamp) }));
    const before = await recoveryState(h);
    stubCalvana(historyResponses(object, [...prefix, changed]));
    const checked = await f.lookup(true, true);
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toMatch(/move|invitation|time|host|confirmation/i);
    expect(JSON.stringify(checked)).not.toContain("private-channel");
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("declines a linked move once the replacement has started without clearing its held copy", async () => {
  const f = await linkedReconciliationFixture("member move");
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  vi.setSystemTime(Date.parse(f.terminal.start_at));
  await f.h.t.run(({ db }) => db.patch("calvanaConnections", f.h.connectionId, { checkedAt: Date.now() }));
  expect(await f.reconcile(checked.reconciliation!.key)).toMatchObject({ applied: false, issue: expect.stringMatching(/started/) });
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["confirmed host", "same host actor", "no owner proposal"] as const)(
  "holds a linked move outside the reviewed event sequences (%s)", async (variant) => {
    const f = await linkedReconciliationFixture(variant === "confirmed host" ? "prospect move" : "member move");
    const { h, last, prefix, terminal, meeting, driftId } = f;
    const anchor = prefix.at(-1)!.data.object as typeof terminal;
    const object = { ...anchor, start_at: terminal.start_at, end_at: terminal.end_at, updated_at: terminal.updated_at };
    const changed = { ...last,
      actor: variant === "no owner proposal" ? last.actor : { ...last.actor, type: "member", member_id: meeting.calvanaHostId! },
      data: { object, previous: { start_at: anchor.start_at, end_at: anchor.end_at } } };
    const row = f.before.receipts.find(({ eventId }) => eventId === last.id)!;
    const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + last.id, JSON.stringify(changed));
    await h.t.run(async ({ db }) => {
      await db.patch("calvanaReceipts", row._id, { body });
      if (variant === "no owner proposal") {
        await db.patch("calvanaReceipts", driftId!, { state: "ignored" });
        await db.patch("calvanaObjects", f.before.objects[0]._id, { driftReceiptId: undefined });
      }
    });
    const before = await recoveryState(h);
    stubCalvana(historyResponses(object, [...prefix, changed]));
    const checked = await f.lookup(true, true);
    expect(checked.reconciliation).toBeUndefined();
    expect(checked.reconciliationIssue).toMatch(/move|sequence|history/i);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps a linked move and owner copy held when the event misstates the old slot", async () => {
  const f = await linkedReconciliationFixture("member move");
  const { h, last, prefix, terminal } = f;
  const changed = { ...last, data: { ...last.data,
    previous: { start_at: iso(f.startAt + 60_000), end_at: iso(f.startAt + hour + 60_000) },
  } };
  const row = f.before.receipts.find(({ eventId }) => eventId === last.id)!;
  const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + last.id, JSON.stringify(changed));
  await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
  const before = await recoveryState(h);
  stubCalvana(historyResponses(terminal, [...prefix, changed]));
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation).toBeUndefined();
  expect(checked.reconciliationIssue).toBeTruthy();
  expect(before.objects[0].driftReceiptId).toBe(f.driftId);
  expect(before.receipts.find(({ _id }) => _id === f.driftId)?.state).toBe("held");
  expect(await recoveryState(h)).toEqual(before);
});

it("keeps a linked move atomic when the replacement closer is deactivated during confirmation", async () => {
  const f = await linkedReconciliationFixture("prospect move");
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  expect(checked.reconciliation, checked.reconciliationIssue).toMatchObject({ effect: "move" });
  let deactivated = false;
  stubCalvana(async (url) => {
    if (url.pathname === "/v1/events" && url.searchParams.has("cursor") && !deactivated) {
      deactivated = true;
      await f.h.t.run(({ db }) => db.patch("users", f.secondCloserId!, { isActive: false }));
    }
    return f.respond(url);
  });
  await expect(f.reconcile(checked.reconciliation!.key)).resolves.toMatchObject({ applied: false });
  expect(deactivated).toBe(true);
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it.each(["exact", "changed digest", "wrong receipt"] as const)(
  "checks a linked reconciliation alias against its original receipt (%s)", async (scenario) => {
    const f = await linkedReconciliationFixture("future cancellation");
    const video = f.prefix[1];
    const original = f.before.receipts.find((r) => r.eventId === video.id)!;
    await f.h.receive({ ...video, id: "evt_alias_video" });
    const alias = (await f.h.state()).receipts.find((r) => r.eventId === "evt_alias_video")!;
    expect(alias).toMatchObject({ state: "ignored", coveredBy: original._id, protectedDelivery: { kind: "alias" } });
    if (scenario !== "exact") await f.h.t.run(({ db }) => db.patch("calvanaReceipts", alias._id,
      scenario === "changed digest" ? { protectedDelivery: { ...alias.protectedDelivery!, digest: "invalid" } } :
        { coveredBy: f.before.receipts.find((r) => r.eventId === f.last.id)!._id }));
    stubCalvana(f.respond);
    const before = await recoveryState(f.h);
    const checked = await f.lookup();
    if (scenario !== "exact") {
      expect(checked.reconciliation).toBeUndefined();
      expect(await recoveryState(f.h)).toEqual(before);
      return;
    }
    expect(checked.reconciliation, checked.reconciliationIssue).toBeDefined();
    expect(checked.history.reasons.join(" ")).not.toMatch(/retry in the Inbox/i);
    expect(await f.reconcile(checked.reconciliation!.key)).toMatchObject({ applied: true });
    const after = await recoveryState(f.h);
    expect(after.receipts.find((r) => r._id === alias._id)).toEqual(alias);
    expect(after.objects[0].linkedReview!.events.map((e) => e.receipt)).toEqual(
      f.before.receipts.filter((r) => !r.baseline).map((r) => r._id));
  },
);

it.each(["adoption", "quarantine"])("returns a queued owner copy to held during linked reconciliation (%s)", async (race) => {
  const f = await linkedReconciliationFixture("elapsed cancellation");
  const { h } = f;
  await h.t.run(async ({ db }) => {
    await db.patch("users", h.adminId, { role: "tenant_master" });
    await db.patch("calvanaReceipts", f.driftId!, {
      state: "pending", reviewedBy: h.adminId, reviewedAt: Date.now(), reason: undefined,
    });
  });
  if (race === "quarantine") {
    await h.receive({ ...f.last, data: { ...f.last.data, previous: { status: "changed" } } });
  } else await h.t.mutation(internal.calvana.sync.adopt, {
    id: f.driftId!, generation: 1, raw: JSON.stringify(f.terminal),
  });
  const after = await recoveryState(h);
  const copy = after.receipts.find((r) => r._id === f.driftId)!;
  expect(copy).toMatchObject({ state: "held", proposal: { requiresOwner: true } });
  expect(copy.reviewedBy).toBeUndefined();
  expect(copy.reviewedAt).toBeUndefined();
  expect(after.meetings).toEqual(f.before.meetings);
  if (race === "quarantine") {
    expect(after.objects[0].linkedConflict).toBeDefined();
    return;
  }
  expect(after.objects).toEqual(f.before.objects);
  stubCalvana(f.respond);
  const checked = await f.lookup();
  expect(checked.reconciliation, checked.reconciliationIssue).toBeDefined();
});

it.each(["local hold", "changed tail", "unavailable tail"])(
  "returns the saved linked reconciliation to an overlapping confirmation (%s)", async (scenario) => {
    const f = await linkedReconciliationFixture("future cancellation");
    stubCalvana(f.respond);
    const { key } = (await f.lookup()).reconciliation!;
    let overlap = false;
    stubCalvana(async (url) => {
      if (url.searchParams.has("cursor") && !overlap) {
        overlap = true;
        expect(await f.reconcile(key)).toMatchObject({ applied: true });
        const later = { ...f.last, id: "evt_later", revision: f.last.revision + 1 };
        await f.h.receive(later);
        const next = (await f.h.state()).receipts.find((r) => r.eventId === later.id)!;
        await f.h.t.run(({ db }) => db.patch("calvanaReceipts", next._id, { state: "held" }));
        if (scenario === "changed tail") return page([later], "newer");
        if (scenario === "unavailable tail") return new Response(null, { status: 503 });
      }
      return f.respond(url);
    });
    expect(await f.reconcile(key)).toMatchObject({ applied: true });
    expect(overlap).toBe(true);
    const after = await recoveryState(f.h);
    expect(after.events.filter((e) => e.eventType === "opportunity.marked_lost")).toHaveLength(1);
    expect(after.receipts.find((r) => r.eventId === "evt_later")?.state).toBe("held");
  },
);

it.each(["a changed sealed receipt", "the slot starting", "a sent command", "a recording", "an uncertain command",
  "the canceling member leaving the catalog",
  "a changed profile", "a changed closer credit", "a missed call", "a changed tail"] as const)(
  "keeps linked reconciliation atomic when confirmation races with %s", async (scenario) => {
    const f = await linkedReconciliationFixture("future cancellation");
    stubCalvana(f.respond);
    const checked = await f.lookup();
    expect(checked.reconciliation, checked.reconciliationIssue).toBeDefined();
    let during = f.before;
    let raced = false;
    stubCalvana(async (url) => {
      if (url.searchParams.has("cursor") && !raced) {
        raced = true;
        if (scenario === "the slot starting") vi.setSystemTime(f.startAt);
        else if (scenario === "a changed tail") return page([f.last], "a-different-tail");
        else if (scenario === "the canceling member leaving the catalog") {
          const { catalog } = (await f.h.connection())!;
          await f.h.t.run(({ db }) => db.patch("calvanaConnections", f.h.connectionId, {
            catalog: { ...catalog, members: catalog.members.filter((m) => m.id !== "mem_operator") },
          }));
        } else if (scenario === "a changed sealed receipt") {
          const row = f.before.receipts.find(({ eventId }) => eventId === f.last.id)!;
          const changed = { ...f.last, data: { ...f.last.data, previous: { status: "scheduled" } } };
          const body = await seal({ tenantId: f.h.tenantId, workspaceId }, "event:" + row.eventId, JSON.stringify(changed));
          await f.h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
        } else {
          const { h, meeting, lead } = f;
          await h.t.run(async ({ db }) => {
            if (scenario === "a recording") await db.patch("meetings", meeting._id, { fathomLink: "private" });
            else if (scenario === "a missed call") await db.patch("meetings", meeting._id, { status: "no_show" });
            else if (scenario === "a changed profile") await db.patch("leads", lead._id, oldIntake);
            else if (scenario === "a changed closer credit") {
              const credit = f.before.credits.find((c) => c.role === "closer")!;
              await db.patch("dealAttributions", credit._id, { source: { kind: "booking_closer", userId: h.adminId } });
            } else await db.insert("bookingCommands", {
              tenantId: h.tenantId, userId: h.adminId, requestId: "race", key: "pending", fingerprint: "request",
              version: 0, provider: "calvana", generation: 1, operation: "reschedule", createdAt: now, updatedAt: now,
              ...(scenario === "a sent command" ? { state: "sent" as const, providerBookingId: f.id } :
                { state: "uncertain" as const }),
            });
          });
        }
        during = await recoveryState(f.h);
      }
      return f.respond(url);
    });
    await expect(f.reconcile(checked.reconciliation!.key)).resolves.toMatchObject({ applied: false });
    expect(raced).toBe(true);
    expect(await f.readResult()).toBeNull();
    expect(await recoveryState(f.h)).toEqual(during);
  },
);

it.each(["after start", "future envelope", "stale update", "incorrect previous", "unverified member",
  "contact change", "incomplete prospect", "wrong claim"] as const)(
  "refuses linked reconciliation with matching provider and sealed cancellation but %s", async (kind) => {
    const f = await linkedReconciliationFixture("elapsed cancellation");
    const { h, last, terminal } = f;
    const item = {
      ...last, timestamp: kind === "after start" ? iso(f.startAt + 1) :
        kind === "future envelope" ? iso(f.reviewedAt + 1) : last.timestamp,
      actor: kind === "unverified member" ? { ...last.actor, member_id: "mem_other" } : last.actor,
      data: {
        ...last.data, previous: kind === "incorrect previous" ? { status: "scheduled" } : last.data.previous,
        object: {
          ...terminal, updated_at: kind === "stale update" ? iso(f.at - 1) : terminal.updated_at,
          prospect: { ...terminal.prospect,
            ...(kind === "contact change" ? { last_name: "Another" } : {}),
            ...(kind === "incomplete prospect" ? { phone: undefined } : {}) },
          outcome: kind === "wrong claim" ? { ...terminal.outcome, recorded_by: "prospect" } : terminal.outcome,
        },
      },
    };
    const row = f.before.receipts.find((r) => r.eventId === last.id)!;
    const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + last.id, JSON.stringify(item));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body, occurredAt: Date.parse(item.timestamp) }));
    stubCalvana(historyResponses(item.data.object, [...f.prefix, item]));
    const before = await recoveryState(h);
    const result = await f.lookup();
    expect(result.reconciliation).toBeUndefined();
    expect(result.reconciliationIssue).toBeTruthy();
    if (kind === "incomplete prospect") expect(result.reconciliationIssue).toContain("prospect contact fields");
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("rechecks linked reconciliation permissions after the final request and keeps the original hold", async () => {
  const f = await linkedReconciliationFixture("future cancellation");
  stubCalvana(f.respond);
  const plan = (await f.lookup()).reconciliation!;
  for (const row of f.before.receipts.filter((r) => r.state === "held")) {
    for (const decision of ["retry", "dismiss"] as const)
      await expect(f.h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision })).rejects.toThrow();
  }
  stubCalvana(async (url) => {
    if (url.searchParams.has("cursor")) {
      await f.h.t.run(({ db }) => db.patch("users", f.h.adminId, { isActive: false }));
      return new Response(null, { status: 503 });
    }
    return f.respond(url);
  });
  await expect(f.reconcile(plan.key)).rejects.toThrow();
  await expect(f.readResult()).rejects.toThrow();
  expect(await recoveryState(f.h)).toEqual(f.before);
});

it("rolls back both linked moves and the middle join if the final deal owner changes", async () => {
  const f = await linkedReconciliationFixture("two host moves");
  stubCalvana(f.respond);
  const plan = (await f.lookup(true, true)).reconciliation!;
  const writer = await import("./apply");
  const apply = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    if (args[3].revision === f.last.revision)
      await args[0].db.patch("opportunities", f.deal._id, { assignedCloserId: f.h.adminId });
    return result;
  });
  try {
    await expect(f.reconcile(plan.key)).resolves.toMatchObject({ applied: false });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await recoveryState(f.h)).toEqual(f.before);
    expect(await f.readResult(true)).toBeNull();
  } finally {
    spy.mockRestore();
  }
});

it("rolls back linked reconciliation after real cancellation writes if the postcondition fails", async () => {
  const f = await linkedReconciliationFixture("elapsed cancellation");
  stubCalvana(f.respond);
  const plan = (await f.lookup()).reconciliation!;
  const writer = await import("./apply");
  const apply = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    await args[0].db.patch("leads", f.lead._id, oldIntake);
    return result;
  });
  try {
    await expect(f.reconcile(plan.key)).resolves.toMatchObject({ applied: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await recoveryState(f.h)).toEqual(f.before);
    expect(await f.readResult()).toBeNull();
  } finally {
    spy.mockRestore();
  }
});

it("keeps equal-time scans from overwriting linked reconciliation and reports later changes", async () => {
  const f = await linkedReconciliationFixture("attendance");
  await f.h.t.run(({ db }) => db.patch("users", f.h.adminId, { role: "tenant_master" }));
  stubCalvana(f.respond);
  const plan = (await f.lookup()).reconciliation!;
  expect(await f.reconcile(plan.key)).toMatchObject({ applied: true });
  const applied = await recoveryState(f.h);
  await f.h.t.mutation(internal.calvana.sync.observe, {
    tenantId: f.h.tenantId, generation: 1, at: f.reviewedAt, raw: JSON.stringify(f.prefix.at(-1)!.data.object),
  });
  expect(await recoveryState(f.h)).toEqual(applied);
  const moved = { ...f.terminal, start_at: iso(f.startAt + day), end_at: iso(f.startAt + day + hour) };
  await f.h.t.mutation(internal.calvana.sync.observe, {
    tenantId: f.h.tenantId, generation: 1, at: f.reviewedAt + 1, raw: JSON.stringify(moved),
  });
  expect(await f.readResult()).toMatchObject({ changed: true, through: f.last.revision });
});

it("compares linked history across two moves and an intervening join without changing any records", async () => {
  const { h, lookup, created, ready, video } = await linkedHistoryFixture();
  const middle = { ...ready, reschedule_count: 1, updated_at: iso(now + 60_000),
    start_at: iso(now + 3 * hour), end_at: iso(now + 4 * hour) };
  const final = { ...middle, reschedule_count: 2, updated_at: iso(now + 4 * hour),
    host: { ...middle.host, id: "mem_second" }, start_at: iso(now + day), end_at: iso(now + day + hour) };
  const beforeMove = ({ start_at, end_at }: typeof ready) => ({ start_at, end_at });
  const join = bookingHistoryEvent(5, "booking.host_joined", middle, null);
  const later = [
    bookingHistoryEvent(4, "booking.rescheduled", middle, beforeMove(ready)),
    { ...join, timestamp: middle.start_at, actor: { ...join.actor, type: "member", member_id: middle.host.id } },
    bookingHistoryEvent(6, "booking.rescheduled", final, { ...beforeMove(middle), host: middle.host }),
  ];
  vi.setSystemTime(now + 5 * hour);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() }));
  for (const item of later) await h.receive(item);
  const before = await recoveryState(h);
  const fetch = stubHistoryCheck(final, created, [video, ...later]);
  const legacy = await lookup(false);
  expect(legacy.history.eventCheck).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  const checked = await lookup();
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/v1/bookings/bkg_sync", "/v1/events", "/v1/bookings/bkg_sync", "/v1/events",
  ]);
  expect(checked.linked?.sameSlot).toBe(false);
  expect(checked.recovery).toBeUndefined();
  expect(checked.cancellation).toBeUndefined();
  expect(checked.history.eventCheck?.verified).toBe(false);
  const changes = checked.history.eventCheck!.changes;
  expect(changes).toContainEqual(expect.stringMatching(/Revision 3.*original CRM slot and host/));
  expect(changes.join(" ")).not.toContain("previous values differ");
  expect(changes).toEqual(expect.arrayContaining([
    expect.stringMatching(/Revision 2.*metadata only/i), expect.stringMatching(/Revision 3.*video.*ready.*matches/i),
    expect.stringMatching(/Revision 4.*time/i), expect.stringMatching(/Revision 5.*host joined/i),
    expect.stringMatching(/Revision 6.*time.*host/i), expect.stringMatching(/Applied copy.*revision 3/i),
  ]));
  expect(JSON.stringify(checked.history.eventCheck)).not.toMatch(/private-|evt_|mem_|@example|bkg_|[a-f0-9]{64}/);
  expect(await recoveryState(h)).toEqual(before);
});

it("compares six linked history events and distinguishes an ambiguous copy from a recorded CRM result", async () => {
  const { h, lookup, created, ready, video } = await linkedHistoryFixture();
  const confirmed = { ...ready, confirmation: { confirmed: true, source: "email", confirmed_at: iso(now) },
    updated_at: iso(now) };
  const host = bookingHistoryEvent(5, "booking.host_joined", confirmed, null);
  const terminal = { ...confirmed, updated_at: iso(now + 3 * hour), attendance: "conducted",
    outcome: { status: "conducted", recorded_at: iso(now + 3 * hour), recorded_by: "system", cancel_reasons: [] } };
  const later = [
    bookingHistoryEvent(4, "booking.confirmed", confirmed, { confirmation: ready.confirmation }),
    { ...host, timestamp: ready.start_at, actor: { ...host.actor, type: "member", member_id: ready.host.id } },
    { ...bookingHistoryEvent(6, "booking.prospect_joined", confirmed, null), timestamp: ready.start_at },
    bookingHistoryEvent(7, "booking.outcome_recorded", terminal, { attendance: "unknown", outcome: null }, "attendance"),
  ];
  vi.setSystemTime(now + 3 * hour);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() }));
  for (const item of later) await h.receive(item);
  // Take a second, owner-only schedule copy of the confirmed slot. The
  // subsequent joins have identical booking projections.
  const [copy] = (await h.state()).receipts;
  const hash = await snapshotHash(parseCalvanaBooking(confirmed));
  await h.t.run(async ({ db }) => {
    const id = await db.insert("calvanaReceipts", {
      tenantId: h.tenantId, workspaceId, subjectId: ready.id, revision: -1, eventId: "snapshot:private",
      type: "booking.snapshot", baseline: true, state: "held", occurredAt: now, receivedAt: now,
      proposal: { requiresOwner: true, fromId: copy.meetingId }, snapshotHash: hash,
    });
    const obj = (await db.query("calvanaObjects").first())!;
    await db.patch("calvanaObjects", obj._id, { driftReceiptId: id });
  });
  const before = await recoveryState(h);
  const events = [created, video, ...later];
  stubCalvana((url) => {
    if (!url.pathname.endsWith("/events")) return Response.json(terminal);
    expect(url.searchParams.get("object_id")).toBe(ready.id);
    const cursor = url.searchParams.get("cursor");
    if (!cursor) return page(events.slice(0, 3), "next", true);
    return page(cursor === "next" ? events.slice(3) : [], "end");
  });
  const { history, linked, recovery } = await lookup();
  expect(history.eventCheck?.changes).toEqual(expect.arrayContaining([
    expect.stringMatching(/Owner review copy.*ambiguous.*4, 5, 6.*current change proposal/),
    expect.stringMatching(/Revision 4.*Confirmed.*matches/),
    expect.stringMatching(/Revision 7.*Provider outcome.*clock.*matches/),
  ]));
  expect(linked?.status).toBe("scheduled");
  expect(recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
});

it("keeps later linked history findings when earlier fields, receipts or provider events disagree", async () => {
  const { h, lookup, created, ready, video, state } = await linkedHistoryFixture();
  const canceled = { ...ready, status: "cancelled", free: true, attendance: "cancelled",
    updated_at: iso(now), outcome: { status: "cancelled", cancel_reasons: ["private-reason"] } };
  const last = bookingHistoryEvent(5, "booking.cancelled", canceled,
    { status: "scheduled", attendance: "upcoming", outcome: null });
  await h.receive(last);
  await h.t.run(async ({ db }) => {
    const receipt = (await db.query("calvanaReceipts")
      .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", h.tenantId).eq("eventId", last.id)).unique())!;
    await db.patch("calvanaReceipts", receipt._id, { state: "held", reason: "Processing failed. Check the connection and retry." });
  });
  const altered = { ...video, data: { previous: { conferencing: null }, object: {
    ...ready, answers: [{ text: "private-answer", truncated: true }], guest_emails: ["private-guest@example.org"],
    url_params: { private_key: "private-answer" }, private_field: "private-value",
  } } };
  const absent = bookingHistoryEvent(4, "booking.host_joined", ready, null);
  const before = await recoveryState(h);
  const current = { ...canceled, prospect: { ...canceled.prospect, last_name: "New" } };
  stubHistoryCheck(current, created, [altered, absent, last]);
  const result = await lookup();
  expect(result.history.eventCheck?.message).toContain("differs from the last event in contact");
  expect(result.history.eventCheck?.changes).toEqual(expect.arrayContaining([
    expect.stringMatching(/Revision 3.*incomplete.*previous values differ.*guests.*answers.*source.*other fields.*saved event differs/i),
    expect.stringMatching(/Revision 4.*missing in Magnus/), expect.stringMatching(/Revision 5.*Canceled.*saved event matches.*processing failed/),
  ]));
  expect(JSON.stringify(result.history.eventCheck)).not.toMatch(/private|video became ready|snapshot:|evt_|@example/i);
  expect(result.cancellation).toBeUndefined();
  expect(result.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
  stubHistoryCheck(canceled, created, [last]);
  const changes = (await lookup()).history.eventCheck!.changes;
  expect(changes).toContainEqual(expect.stringMatching(/Revision 3.*missing from Calvana/));
  expect(changes).toContainEqual(expect.stringMatching(/Revision 5.*numbers skip/));
  expect(JSON.stringify(changes)).not.toContain(state.receipts[2]._id);
});

it.each(["admin", "receipt", "slot", "setup"] as const)(
  "rechecks linked history when the %s changes during the final provider read", async (which) => {
    const { h, lookup, created, ready, video, state } = await linkedHistoryFixture();
    const serve = historyResponses(ready, [created, video]);
    let changed = false;
    stubCalvana(async (url) => {
      if (url.searchParams.has("cursor")) {
        changed = true;
        await h.t.run(async ({ db }) => {
          if (which === "admin") await db.patch("users", h.adminId, { isActive: false });
          if (which === "receipt") await db.patch("calvanaReceipts", state.receipts[2]._id, {
            body: await seal({ tenantId: h.tenantId, workspaceId }, "event:" + video.id, JSON.stringify(video)),
          });
          if (which === "slot") await db.patch("meetings", state.meetings[0]._id, { calvanaConfirmed: true });
          if (which === "setup") await db.patch("calvanaConnections", h.connectionId, { generation: 2 });
        });
        if (which === "admin") return new Response("private", { status: 403 });
      }
      return serve(url);
    });
    if (which === "admin" || which === "setup") {
      await expect(lookup()).rejects.toThrow(/active|change|permission/i);
    } else {
      expect((await lookup()).history.eventCheck).toMatchObject({
        verified: false, message: expect.stringMatching(/changed during/), changes: [],
      });
    }
    expect(changed).toBe(true);
  },
);

it.each(["workspace", "event count", "bytes", "cursor", "pages", "tail", "denied", "busy"] as const)(
  "leaves incomplete linked history on hold for %s", async (which) => {
    const { h, lookup, created, ready, video } = await linkedHistoryFixture();
    const before = await recoveryState(h);
    let count = 0;
    stubCalvana((url) => {
      if (!url.pathname.endsWith("/events")) return Response.json(ready);
      count++;
      switch (which) {
        case "workspace": return page([{ ...created, workspace_id: "wsp_wrong" }], "end");
        case "event count": return page(Array(13).fill(video), "end");
        case "bytes": return page([{ ...created, data: { private: "x".repeat(2 * 1024 * 1024) } }], "end");
        case "cursor": return page([created], null);
        case "pages": return page([], "more" + count, true);
        case "tail": return page(count === 1 ? [created, video] : [video], "end");
        case "denied": return new Response("private", { status: 403 });
        case "busy": return new Response("private", { status: 429 });
      }
    });
    const res = await lookup();
    const issue = which === "busy" ? /busy/ : which === "denied" ? /denied/ : which === "tail" ? /Another event/
      : which === "event count" || which === "bytes" ? /too large/ : /unavailable/;
    expect(res.history.eventCheck).toMatchObject({ verified: false, message: expect.stringMatching(issue), changes: [] });
    expect(res.recovery).toBeUndefined();
    expect(count).toBe(which === "pages" ? 3 : which === "tail" ? 2 : 1);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps the linked history byte allowance separate from the ordinary receipt projection", async () => {
  const { h, lookup, created, ready, video } = await linkedHistoryFixture();
  const large = { ...ready, guest_emails: ["x".repeat(235_000)] };
  const later = [4, 5, 6].map((n) => bookingHistoryEvent(n, "booking.prospect_joined", large, null));
  for (const e of later) await h.receive(e);
  stubHistoryCheck(ready, created, [video, ...later]);
  const ordinary = await lookup(false);
  expect(ordinary.history.truncated).toBe(true);
  const checked = await lookup();
  expect(checked.history.receipts).toEqual(ordinary.history.receipts);
  expect(checked.history.eventCheck?.changes).toContainEqual(expect.stringMatching(/Revision 6.*saved event matches/));
  expect(JSON.stringify(checked.history.eventCheck)).not.toContain("xxxxxxxx");
});

it("preserves ordinary large booking reads with the linked history flag", async () => {
  const h = await fixture();
  const fetch = stubCalvana(() => Response.json({ ...booking, other: "x".repeat(800 * 1024) }));
  const check = await h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id, reviewLinkedHistory: true });
  expect(check.history.eventCheck).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["oversized", "busy"] as const)("handles a linked history booking read safely (%s)", async (scenario) => {
  const { h, lookup, ready, created, video } = await linkedHistoryFixture();
  const before = await recoveryState(h);
  let reads = 0;
  stubCalvana((url) => {
    if (url.pathname.endsWith("/events")) return page([created, video], "end");
    reads++;
    if (scenario === "oversized") return Response.json({ ...ready, other: "x".repeat(1024 * 1024) });
    return reads > 1 ? new Response("private", { status: 429 }) : Response.json(ready);
  });
  if (scenario === "oversized") await expect(lookup()).rejects.toThrow(/too large/);
  else expect((await lookup()).history.eventCheck?.message).toContain("busy");
  expect(reads).toBe(scenario === "oversized" ? 1 : 2);
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["actor", "truncated", "previous", "status", "outcome", "attendance", "free"] as const)(
  "does not infer automatic video setup from incomplete linked history (%s)", async (which) => {
    const { lookup, ready, created, video } = await linkedHistoryFixture();
    const common = which === "truncated" ? { answers: [{ text: "private-answer", truncated: true }] }
      : which === "actor" || which === "previous" ? {} : { [which]: undefined };
    const start = { ...created, data: { ...created.data, object: { ...created.data.object, ...common } } };
    const update = {
      ...video, actor: which === "actor" ? { ...video.actor, app: "private-app" } : video.actor,
      data: { object: { ...ready, ...common }, previous: which === "previous" ? null : video.data.previous },
    };
    stubHistoryCheck(ready, start, [update]);
    const check = (await lookup()).history.eventCheck!;
    expect(check.changes).toContainEqual(expect.stringMatching(/Revision 3.*video.*saved event differs/i));
    expect(JSON.stringify(check)).not.toMatch(/private|video became ready/i);
  },
);

it("bounds the private linked history read and preserves the earlier receipt list on overflow", async () => {
  const { h, lookup, ready, created, video } = await linkedHistoryFixture();
  await h.t.run(async ({ db }) => {
    for (let revision = 4; revision <= 50; revision++) {
      await db.insert("calvanaReceipts", {
        tenantId: h.tenantId, workspaceId, subjectId: ready.id, type: "booking.updated", eventId: "evt_more_" + revision,
        revision, occurredAt: now, receivedAt: now, state: "pending", body: "x".repeat(80_000),
      });
    }
  });
  const fetch = stubHistoryCheck(ready, created, [video]);
  const prior = await lookup(false);
  const checked = await lookup();
  expect(checked.history.truncated).toBe(true);
  expect(checked.history.receipts).toEqual(prior.history.receipts);
  expect(checked.history.eventCheck?.changes).toContainEqual(expect.stringMatching(/Revision 50.*missing/));
  await h.receive(bookingHistoryEvent(51, "booking.updated", ready, null));
  fetch.mockClear();
  const capped = await lookup();
  expect(capped.history.eventCheck?.message).toContain("too large");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps linked history private when a closer requests it or the connection has changed", async () => {
  const { h, lookup, ready, state } = await linkedHistoryFixture();
  const fetch = stubCalvana(() => Response.json(ready));
  await expect(h.closer.action(api.calvana.bookingCheck.lookup, {
    id: ready.id, reviewLinkedHistory: true,
  })).rejects.toThrow(/permission/i);
  expect(fetch).not.toHaveBeenCalled();
  await h.t.run(({ db }) => db.patch("calvanaObjects", state.objects[0]._id, { workspaceId: "wsp_other" }));
  await expect(lookup()).rejects.toThrow(/changed/i);
  expect(fetch).toHaveBeenCalledTimes(1);
});

async function canceledBeforeImportHistory({
  copy = true, retainVideo = false, fields = {} as Record<string, unknown>, invalid = "", deferCreation = false,
} = {}) {
  const { h, original, ready, created, later, qualified, captured } = await heldBookingHistory({
    copy, fields, fromLog: true, cancellation: true, deferCreation,
  });
  const bookedAt = Date.parse(original.booked_at);
  const canceledAt = bookedAt + 3 * hour;
  const terminal = {
    ...ready, status: "cancelled", attendance: "cancelled", updated_at: iso(canceledAt),
    free: true, conferencing: retainVideo ? ready.conferencing : null,
    outcome: { status: "cancelled", recorded_at: iso(canceledAt), recorded_by: "prospect", cancel_reasons: [] },
  };
  if (invalid === "wrong actor") terminal.outcome.recorded_by = "host";
  if (invalid === "late outcome") terminal.outcome.recorded_at = iso(canceledAt + hour);
  if (invalid === "source changed") Object.assign(terminal, { url_params: { utm_source: "different" } });
  const cancelled = bookingHistoryEvent(invalid === "missing revision" ? 5 : 4, "booking.cancelled", terminal, {
    status: "scheduled", attendance: invalid === "wrong previous" ? "unknown" : "upcoming", outcome: null,
  });
  vi.setSystemTime(canceledAt);
  await h.receive(cancelled);
  vi.setSystemTime(now);
  const events = [created, ...later, cancelled];
  const id = original.id;
  return {
    h, id, original, terminal, events, created, cancelled, captured, qualified, bookedAt, canceledAt,
    lookup: () => h.admin.action(api.calvana.bookingCheck.lookup, { id, reviewCancellations: true }),
    acknowledge: (key: string) => h.admin.action(api.calvana.bookingCheck.acknowledgeCancellation, { id, key }),
  };
}

type CanceledBeforeImportHistory = Awaited<ReturnType<typeof canceledBeforeImportHistory>>;

function restoredCancellation({ terminal }: CanceledBeforeImportHistory, shift: number, restoredAt = now + 60_000) {
  const restored = {
    ...terminal, status: "scheduled", attendance: "upcoming", outcome: null, free: false,
    start_at: iso(Date.parse(terminal.start_at) + shift), end_at: iso(Date.parse(terminal.end_at) + shift),
    updated_at: iso(restoredAt),
  };
  const event = bookingHistoryEvent(5, "booking.restored", restored, {
    status: terminal.status, attendance: terminal.attendance, outcome: terminal.outcome,
    ...(shift ? { start_at: terminal.start_at, end_at: terminal.end_at } : {}),
  });
  return { restored, event };
}

function cancellationHistoryResponses(
  { terminal, events, bookedAt }: CanceledBeforeImportHistory,
  { tail = [] as object[], scheduled = [] as object[] } = {},
) {
  const respond = historyResponses(terminal, events, { tail, scheduled });
  return (url: URL) => {
    if (url.pathname === "/v1/bookings") expect(url.searchParams.get("start_after")).toBe(iso(bookedAt - 1));
    return respond(url);
  };
}

async function cancellationKey(history: CanceledBeforeImportHistory) {
  stubCalvana(cancellationHistoryResponses(history));
  const checked = await history.lookup();
  expect(checked.cancellation, [checked.recoveryIssue, checked.history.eventCheck?.message, ...checked.warnings].join(", "))
    .toMatchObject({ key: expect.any(String), canceledAt: history.canceledAt });
  return checked.cancellation!.key;
}

async function cancellationQueue(h: Fixture) {
  return (await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: now - day, paginationOpts: { numItems: 10, cursor: null },
  })).page;
}

it("keeps an equivalent event ID from blocking review of a scheduled original", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ copy: true });
  await h.receive({ ...created, id: "evt_created_alias" });
  stubHistoryCheck(terminal, created, later);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(result.recovery?.original?.revisions, result.recoveryIssue).toEqual([4, 7]);
  expect(result.cancellation).toBeUndefined();
});

it("retains an earlier cancellation decision when a later event ID is reparented", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, id, cancelled, terminal, acknowledge } = history;
  const alias = { ...cancelled, id: "evt_pre_review_alias" };
  await h.receive(alias);
  await expect(acknowledge(await cancellationKey(history))).resolves.toEqual({ reviewed: true });
  const before = await recoveryState(h);
  const changed = { ...alias, data: { ...alias.data, object: { ...terminal, id: "bkg_unrelated" } } };
  await h.receive(changed);
  await h.receive(changed);
  const after = await recoveryState(h);
  expect(after.receipts.filter((r) => r.state === "held")).toMatchObject([{
    type: "booking.conflict", subjectId: id, protectedDelivery: { providerId: alias.id }, body: expect.any(String),
  }]);
  expect({ ...after, receipts: after.receipts.filter((r) => r.state !== "held") }).toEqual(before);
});

it("refuses a stale cancellation review after the exact Slack credit changes", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, acknowledge } = history;
  const key = await cancellationKey(history);
  const setter = (await recoveryState(h)).credits.find((r) => r.role === "setter")!;
  await h.t.run(({ db }) => db.patch("dealAttributions", setter._id, { createdAt: setter.createdAt + 1 }));
  const changed = await recoveryState(h);
  await expect(acknowledge(key)).resolves.toMatchObject({ reviewed: false });
  expect(await recoveryState(h)).toEqual(changed);
});

it("only offers Check booking for the cancellation and its retained changes", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, id, acknowledge, cancelled, terminal } = history;
  expect(await cancellationQueue(h)).toMatchObject([{ subjectId: id, checkOnly: true, mayReview: false }]);
  await expect(acknowledge(await cancellationKey(history))).resolves.toMatchObject({ reviewed: true });
  expect(await cancellationQueue(h)).toEqual([]);
  const changed = { ...terminal, channel: "private-channel" };
  await h.receive({ ...cancelled, data: { ...cancelled.data, object: changed } });
  const queue = await cancellationQueue(h);
  expect(queue).toMatchObject([{ subjectId: id, checkOnly: true, mayReview: false, canDismiss: false }]);
  for (const privateValue of ["private-channel", "protectedDelivery", cancelled.id, "digest", "body"])
    expect(JSON.stringify(queue)).not.toContain(privateValue);
});

it("keeps a queued cancellation before import reviewable without sending an alert", async () => {
  const history = await canceledBeforeImportHistory({ deferCreation: true });
  const { h, created } = history;
  const before = await recoveryState(h);
  const original = before.receipts.find((r) => r.eventId === created.id)!;
  expect(original.state).toBe("pending");
  await h.process(original._id);
  const after = await recoveryState(h);
  expect(after.outgoingJobs).toEqual(before.outgoingJobs);
  expect(after.commands).toEqual(before.commands);
  expect(after.meetings).toEqual([]);
  expect(await cancellationKey(history)).toBeTruthy();
});

it("acknowledges a cancellation before import once without changing the CRM", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, id, original, bookedAt, canceledAt, captured, qualified, created, lookup, acknowledge } = history;
  const before = await recoveryState(h);
  const creation = before.receipts.find(({ eventId }) => eventId === created.id)!;
  const copy = before.receipts.find(({ baseline }) => baseline)!;
  expect(before.meetings).toEqual([]);
  expect(before.deals).toMatchObject([{
    _id: qualified.opportunityId, source: "slack_qualified", stage: "qualified", outcome: "open",
  }]);
  const submission = await h.t.run(({ db }) => db.get("leadGenSubmissions", captured!.submissionId));
  expect(submission!._creationTime).toBeLessThan(bookedAt);
  expect(submission!.submittedAt).toBeLessThan(bookedAt);
  expect(creation).toMatchObject({ state: "held", fromLog: true, reason: expect.stringMatching(/outside the active booking window/),
    body: expect.any(String) });
  expect(copy).toMatchObject({ state: "held", proposal: { requiresOwner: false, after: Date.parse(original.start_at) } });
  expect(copy.receivedAt).toBeLessThan(canceledAt);
  expect(before.receipts.filter(({ state }) => state === "pending")).toMatchObject([
    { revision: 3, type: "booking.updated", body: expect.any(String) },
    { revision: 4, type: "booking.cancelled", body: expect.any(String) },
  ]);

  const fetch = stubCalvana(cancellationHistoryResponses(history));
  const old = await h.admin.action(api.calvana.bookingCheck.lookup, { id, reviewOriginals: true });
  expect(old.cancellation).toBeUndefined();
  expect(old.recovery).toBeUndefined();
  const checked = await lookup();
  expect(checked.cancellation, [checked.recoveryIssue, checked.history.eventCheck?.message, ...checked.warnings].join(", "))
    .toMatchObject({ key: expect.any(String), canceledAt });
  expect(checked.recovery).toBeUndefined();
  expect(checked.person).toMatchObject({ id: qualified.leadId, via: "Instagram",
    evidence: expect.arrayContaining(["Instagram captured by Lead Gen before booking"]) });
  expect(checked.history.canceledBeforeImport).toBeUndefined();
  const key = checked.cancellation!.key;
  for (const row of [creation, copy]) {
    await expect(h.admin.mutation(api.calvana.inbox.review, {
      id: row._id, decision: "retry", setupVersion: row.proposal?.setupVersion,
    })).rejects.toThrow();
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "dismiss" })).rejects.toThrow();
  }
  await expect(h.admin.mutation(api.calvana.inbox.dismissHistory, { ids: [copy._id] })).rejects.toThrow();
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id, key })).resolves.toMatchObject({ imported: false });
  expect(await recoveryState(h)).toEqual(before);

  fetch.mockClear();
  const results = await Promise.all([acknowledge(key), acknowledge(key)]);
  expect(results.filter(({ reviewed }) => reviewed), results.map(({ issue }) => issue).join(", ")).toHaveLength(1);
  const reads = fetch.mock.calls.map(([url]) => new URL(url));
  expect(reads.filter((url) => url.pathname === `/v1/bookings/${id}`).length).toBeGreaterThanOrEqual(2);
  expect(reads.some((url) => url.pathname === "/v1/events" && !url.searchParams.has("cursor"))).toBe(true);
  expect(reads.some((url) => url.pathname === "/v1/events" && url.searchParams.has("cursor"))).toBe(true);
  expect(reads.some((url) => url.pathname === "/v1/bookings")).toBe(true);

  const after = await recoveryState(h);
  expect({ ...after, objects: before.objects, receipts: before.receipts }).toEqual(before);
  expect(after.objects.find(({ subjectId }) => subjectId === id)).toMatchObject({
    observed: 4, applied: -1, reviewedThrough: 4,
    canceledBeforeImport: { reviewedBy: h.adminId, reviewedAt: now, canceledAt, revision: 4,
      evidence: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect(after.objects.find(({ subjectId }) => subjectId === id)?.meetingId).toBeUndefined();
  expect(after.receipts).toHaveLength(4);
  for (const receipt of after.receipts) {
    expect(receipt).toMatchObject({ state: "ignored" });
    expect(receipt.body).toBeUndefined();
    expect(receipt.meetingId).toBeUndefined();
  }
  expect(after.receipts.find(({ _id }) => _id === copy._id)).toMatchObject({ coveredBy: creation._id });
  expect(await lookup()).toMatchObject({ history: {
    canceledBeforeImport: { reviewedAt: now, canceledAt, revision: 4, needsReview: false },
  } });
  await expect(acknowledge(key)).resolves.toMatchObject({ reviewed: false });
  expect(await recoveryState(h)).toEqual(after);
});

it.each([
  "video remained on the canceled invitation", "no held schedule copy", "no matching Instagram handle",
  "voided Lead Gen evidence", "no Slack qualification event", "an owner repair proposal",
  "wrong actor", "late outcome", "source changed", "missing revision", "wrong previous",
] as const)("withholds cancellation review before import (%s)", async (change) => {
  const history = await canceledBeforeImportHistory({
    invalid: change,
    retainVideo: change === "video remained on the canceled invitation",
    copy: change !== "no held schedule copy",
    fields: change === "no matching Instagram handle" ? { answers: [{
      question_id: "qst_handle", question_text: "Instagram", type: "text",
      value: "@unknown_person", text: "@unknown_person", truncated: false,
    }] } : {},
  });
  const { h, created, captured, qualified, lookup } = history;
  if (change === "voided Lead Gen evidence") await h.admin.mutation(api.leadGen.corrections.voidSubmission, {
    submissionId: captured!.submissionId, reason: "Incorrect capture",
  });
  if (change === "no Slack qualification event") await h.t.run(async ({ db }) => {
    const qualification = await db.query("slackQualificationEvents").withIndex("by_tenantId_and_opportunityId", (q) =>
      q.eq("tenantId", h.tenantId).eq("opportunityId", qualified.opportunityId)).unique();
    await db.delete("slackQualificationEvents", qualification!._id);
  });
  if (change === "an owner repair proposal") {
    await makeOwner(h);
    const creation = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
    await h.t.run(({ db }) => db.patch("calvanaReceipts", creation._id, {
      proposal: { ...creation.proposal!, requiresOwner: true },
    }));
  }
  const before = await recoveryState(h);
  stubCalvana(cancellationHistoryResponses(history));
  const checked = await lookup();
  expect(checked.cancellation).toBeUndefined();
  expect(checked.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["different event log", "new event tail", "replacement on the schedule", "a changed final invitation"] as const)(
  "leaves the cancellation unacknowledged after a provider change (%s)", async (change) => {
    const history = await canceledBeforeImportHistory();
    const { h, id, events, cancelled, canceledAt, acknowledge } = history;
    const { restored, event } = restoredCancellation(history, day, now - 60_000);
    const key = await cancellationKey(history);
    const replacedAt = iso(canceledAt + hour);
    const replacement = {
      ...restored, id: "bkg_cancel_replacement", submission_id: "sub_cancel_replacement",
      booked_at: replacedAt, created_at: replacedAt, updated_at: replacedAt,
      prospect: { ...restored.prospect, id: "pro_cancel_replacement", email: "replacement@example.org", phone: "+12025551001" },
    };
    const different = { ...cancelled, data: { ...cancelled.data, previous: { status: "scheduled" } } };
    const respond = cancellationHistoryResponses({
      ...history, events: change === "different event log" ? [...events.slice(0, -1), different] : events,
    }, { tail: change === "new event tail" ? [event] : [], scheduled: change === "replacement on the schedule" ? [replacement] : [] });
    let readCount = 0;
    stubCalvana((url) => {
      if (url.pathname === `/v1/bookings/${id}` && ++readCount > 1 && change === "a changed final invitation")
        return Response.json(restored);
      return respond(url);
    });
    const before = await recoveryState(h);
    await expect(acknowledge(key)).resolves.toMatchObject({ reviewed: false, issue: expect.any(String) });
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["a conflicting delivery", "revoked admin permissions"] as const)(
  "keeps the cancellation audit atomic when confirmation races with %s", async (change) => {
    const history = await canceledBeforeImportHistory();
    const { h, cancelled, terminal, lookup, acknowledge } = history;
    const key = await cancellationKey(history);
    const atTail = deferred<void>();
    const releaseTail = deferred<void>();
    const respond = cancellationHistoryResponses(history);
    stubCalvana(async (url) => {
      if (url.pathname === "/v1/events" && url.searchParams.has("cursor")) {
        atTail.resolve();
        await releaseTail.promise;
      }
      return respond(url);
    });
    const confirming = acknowledge(key);
    let before: Awaited<ReturnType<typeof recoveryState>>;
    try {
      expect(await Promise.race([atTail.promise, confirming])).toBeUndefined();
      if (change === "revoked admin permissions") {
        await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
      } else {
        await h.receive({ ...cancelled, data: { ...cancelled.data, object: { ...terminal, free: false } } });
      }
      before = await recoveryState(h);
    } finally {
      releaseTail.resolve();
    }
    if (change === "revoked admin permissions") {
      await expect(confirming).rejects.toThrow(/permissions/i);
    } else {
      expect(before.receipts).toContainEqual(expect.objectContaining({
        type: "booking.conflict", state: "held", body: expect.any(String),
      }));
      await expect(confirming).resolves.toMatchObject({ reviewed: false, issue: expect.any(String) });
      expect((await lookup()).cancellation).toBeUndefined();
    }
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("covers an exact replay after body disposal and retains a divergent replay for individual review", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, id, cancelled, terminal, lookup, acknowledge } = history;
  await expect(acknowledge(await cancellationKey(history))).resolves.toMatchObject({ reviewed: true });
  const approved = await recoveryState(h);
  const canonical = approved.receipts.find(({ eventId }) => eventId === cancelled.id)!;
  expect(canonical.body).toBeUndefined();
  await h.receive(cancelled);
  expect(await recoveryState(h)).toEqual(approved);

  const alias = { ...cancelled, id: "evt_cancel_alias", data: { ...cancelled.data, object: {
    ...terminal, links: { manage_url: "https://calvana.com/bookings/private-test-link",
      confirm_url: null, join_url: null, guest_url: null },
  } } };
  await h.receive(alias);
  const replayed = await recoveryState(h);
  const covered = replayed.receipts.find(({ eventId }) => eventId === alias.id);
  expect(covered).toMatchObject({ state: "ignored", coveredBy: canonical._id });
  expect(covered?.body).toBeUndefined();
  expect((await lookup()).history.canceledBeforeImport).toMatchObject({ needsReview: false });

  const conflicting = { ...alias, data: { ...alias.data, object: { ...terminal, free: false } } };
  await h.receive(conflicting);
  await h.receive(conflicting);
  const repeat = { ...conflicting, id: "evt_cancel_conflict_repeat" };
  await h.receive(repeat);
  await h.receive(repeat);
  const held = await recoveryState(h);
  expect(held.receipts.find(({ eventId }) => eventId === cancelled.id)).toEqual(canonical);
  expect(held.receipts.find(({ eventId }) => eventId === alias.id)).toEqual(covered);
  const conflicts = held.receipts.filter(({ type }) => type === "booking.conflict");
  expect(conflicts).toMatchObject([{
    subjectId: id, state: "held", body: expect.any(String), protectedDelivery: { providerId: alias.id },
  }]);
  expect(held.receipts.find(({ eventId }) => eventId === repeat.id)).toMatchObject({
    state: "ignored", subjectId: id, coveredBy: conflicts[0]._id, protectedDelivery: { kind: "alias" },
  });
  const selected = await h.admin.action(api.calvana.bookingCheck.lookup, {
    id, reviewReceiptId: conflicts[0]._id,
  });
  expect(selected.history.canceledBeforeImport?.previousMatches).toBe(false);
  for (const decision of ["retry", "dismiss"] as const)
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: conflicts[0]._id, decision })).rejects.toThrow();
  const checked = await lookup();
  expect(checked.history.canceledBeforeImport).toMatchObject({ needsReview: true });
  expect(checked.cancellation).toBeUndefined();
  expect(checked.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(held);
  expect({ ...held, objects: approved.objects, receipts: approved.receipts }).toEqual(approved);
});

it.each(["changed source", "wrong previous time", "missing previous outcome", "revision gap", "different invitation"] as const)(
  "cannot verify a restore against the cancellation audit with %s", async (change) => {
    const history = await canceledBeforeImportHistory();
    const { h, id, acknowledge } = history;
    await expect(acknowledge(await cancellationKey(history))).resolves.toMatchObject({ reviewed: true });
    const { restored, event } = restoredCancellation(history, day);
    if (change === "changed source") Object.assign(restored, { url_params: { private_key: "unverified-source" } });
    if (change === "wrong previous time") Object.assign(event.data.previous!, { start_at: iso(now + hour) });
    if (change === "missing previous outcome") Object.assign(event.data.previous!, { outcome: undefined });
    if (change === "revision gap") event.revision++;
    vi.setSystemTime(now + 2 * 60_000);
    await h.receive(event);
    const before = await recoveryState(h);
    const held = before.receipts.find((r) => r.eventId === event.id)!;
    stubCalvana(historyResponses(change === "different invitation" ? history.terminal : restored, [event]));
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id, reviewReceiptId: held._id });
    expect(checked.history.canceledBeforeImport).toMatchObject({ previousMatches: false, needsReview: true });
    expect(JSON.stringify(checked)).not.toContain("unverified-source");
    expect(checked.recovery ?? checked.cancellation).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps a restore from a schedule scan that began before the cancellation review", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, acknowledge } = history;
  await expect(acknowledge(await cancellationKey(history))).resolves.toMatchObject({ reviewed: true });
  const { restored } = restoredCancellation(history, 0);
  await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: now - 1, raw: JSON.stringify(restored),
  });
  expect((await h.state()).receipts.filter((r) => r.protectedDelivery?.kind === "snapshot"))
    .toMatchObject([{ state: "held", body: expect.any(String) }]);
});

it.each([["the same slot", 0], ["a new slot", day]] as const)(
  "holds a restore at %s after the canceled history expires", async (_, shift) => {
    const start = now + 14 * day;
    const history = await canceledBeforeImportHistory({ fields: { start_at: iso(start), end_at: iso(start + hour) } });
    const { h, id, canceledAt, lookup, acknowledge } = history;
    await expect(acknowledge(await cancellationKey(history))).resolves.toMatchObject({ reviewed: true });
    const approved = await recoveryState(h);
    const restoredAt = now + 8 * day;
    const { restored, event } = restoredCancellation(history, shift, restoredAt);
    vi.setSystemTime(restoredAt);
    // The catalog refreshes independently of Calvana's event retention.
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: restoredAt }));
    stubCalvana(historyResponses(restored, [event]));
    await observeBooking(h, restored);
    await observeBooking(h, restored);
    const copies = (await h.state()).receipts.filter(({ protectedDelivery }) => protectedDelivery?.kind === "snapshot");
    expect(copies).toMatchObject([{ state: "held", body: expect.any(String) }]);
    const upcoming = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(upcoming.rows.find((row) => row.id === id)?.key).toBeUndefined();
    await h.receive(event);
    const delivered = (await h.state()).receipts.find(({ eventId }) => eventId === event.id)!;
    expect(delivered).toMatchObject({ state: "held", revision: 5, body: expect.any(String) });
    await h.process(delivered._id);

    const held = await recoveryState(h);
    expect(held.receipts.find(({ _id }) => _id === delivered._id)).toEqual(delivered);
    expect(held.objects.find(({ subjectId }) => subjectId === id)).toMatchObject({ reviewedThrough: 4, applied: -1,
      canceledBeforeImport: { reviewedAt: now, canceledAt, revision: 4 } });
    for (const row of held.receipts.filter(({ state }) => state === "held")) {
      await expect(h.admin.mutation(api.calvana.inbox.review, {
        id: row._id, decision: "retry", setupVersion: row.proposal?.setupVersion,
      })).rejects.toThrow();
      await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "dismiss" })).rejects.toThrow();
    }
    const checked = await lookup();
    expect(checked.history.canceledBeforeImport).toMatchObject({ needsReview: true });
    const eventCheck = await h.admin.action(api.calvana.bookingCheck.lookup, { id, reviewReceiptId: delivered._id });
    const copyCheck = await h.admin.action(api.calvana.bookingCheck.lookup, { id, reviewReceiptId: copies[0]._id });
    expect(eventCheck.history.canceledBeforeImport?.previousMatches).toBe(true);
    expect(copyCheck.history.canceledBeforeImport?.previousMatches).toBe(false);
    expect(checked.history.canceledBeforeImport?.previousMatches).toBeUndefined();
    expect(checked.cancellation).toBeUndefined();
    expect(checked.recovery).toBeUndefined();
    expect(await recoveryState(h)).toEqual(held);
    expect({ ...held, objects: approved.objects, receipts: approved.receipts }).toEqual(approved);
  },
);

async function elapsedDirectHistory(amend?: AmendElapsedHistory, setup: "direct" | "later" | "program" = "direct") {
  const history = await heldBookingHistory({
    fromLog: true, elapsed: { amend, beforeSetup: setup === "later" }, history: setup === "later" ? undefined : {
      direct: setup === "direct",
      prior: (mappings) => setup === "program" ? mappings :
        { ...mappings, calendars: [{ calendarId: booking.calendar.id, programId: null }] },
    },
  });
  const { h, original } = history;
  const args = { id: original.id, reviewOriginals: true, reviewRouteGaps: true };
  const elapsedArgs = { ...args, reviewElapsedOriginals: true };
  return {
    ...history,
    lookup: () => h.admin.action(api.calvana.bookingCheck.lookup, elapsedArgs),
    oldLookup: () => h.admin.action(api.calvana.bookingCheck.lookup, args),
    apply: (key: string) => h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key }),
  };
}

function elapsedHistoryResponses(
  { terminal, created, later }: Awaited<ReturnType<typeof elapsedDirectHistory>>,
  { tail = [] as object[], historical = [terminal] as object[], laterBookings = [] as object[] } = {},
) {
  const respond = historyResponses(terminal, [created, ...later], { tail, scheduled: historical });
  return (url: URL) => {
    if (url.pathname === "/v1/bookings") {
      const before = url.searchParams.get("start_before");
      if (before) expect(Date.parse(before)).toBe(Date.parse(terminal.end_at));
      else {
        expect(url.searchParams.get("status")).toBe("scheduled");
        expect(url.searchParams.get("start_after")).toBe(iso(Date.parse(terminal.end_at) - 1));
        return page(laterBookings);
      }
    }
    return respond(url);
  };
}

it("reviews an elapsed Direct call once and puts it in the assigned closer’s outcome queue", async () => {
  const fixture = await elapsedDirectHistory();
  const { h, original, created, later, qualified, lookup, oldLookup, apply } = fixture;
  const daySetting = await h.t.run((ctx) => getTenantBusinessDay(ctx, h.tenantId));
  const { end } = businessDayRange(businessDateForInstant(now, daySetting), daySetting);
  const queue = () => h.closer.query(api.closer.dashboard.getMeetingsNeedingOutcome, { before: end });
  const before = await recoveryState(h);
  const history = [created, ...later];
  const copies = before.receipts.filter(({ baseline }) => baseline);
  expect(copies).toHaveLength(3);
  expect(copies.every((row) => row.state === "held" && row.receivedAt < Date.parse(original.start_at))).toBe(true);
  expect(before.receipts.find(({ eventId }) => eventId === created.id)).toMatchObject({ state: "held", fromLog: true });
  expect(before.meetings).toEqual([]);
  expect(before.deals).toMatchObject([{ _id: qualified.opportunityId, source: "slack_qualified", stage: "qualified" }]);
  expect(await queue()).toEqual({ meetings: [], isPartial: false });
  const fetch = stubCalvana(elapsedHistoryResponses(fixture));

  const old = await oldLookup();
  expect(old.history.eventCheck).toMatchObject({ verified: true });
  expect(old.recovery).toBeUndefined();
  const checked = await lookup();
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({
    target: "qualified", dealId: qualified.opportunityId, key: expect.any(String),
    original: { elapsed: true, revisions: [16, 17, 18, 19, 20], copies: 3 },
  });
  expect(await recoveryState(h)).toEqual(before);

  fetch.mockClear();
  const confirm = () => apply(checked.recovery!.key);
  const attempts = await Promise.all([confirm(), confirm()]);
  const imports = attempts.filter(({ imported }) => imported);
  expect(imports, attempts.map(({ issue }) => issue).join(", ")).toMatchObject([{ imported: true, meetingId: expect.any(String) }]);
  const [{ meetingId }] = imports;
  const reads = fetch.mock.calls.map(([url]) => new URL(url));
  expect(reads.filter((url) => url.pathname === `/v1/bookings/${original.id}`).length).toBeGreaterThanOrEqual(2);
  expect(reads.some((url) => url.pathname === "/v1/events" && !url.searchParams.has("cursor"))).toBe(true);
  expect(reads.some((url) => url.pathname === "/v1/events" && url.searchParams.has("cursor"))).toBe(true);
  expect(reads.some((url) => url.pathname === "/v1/bookings" && url.searchParams.has("start_before"))).toBe(true);

  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{
    _id: meetingId, opportunityId: qualified.opportunityId, calvanaBookingId: original.id,
    calvanaHostId: original.host.id, assignedCloserId: h.closerId, bookingProgramMappingStatus: "direct",
    scheduledAt: Date.parse(original.start_at), durationMinutes: 60, status: "scheduled",
    createdAt: Date.parse(original.booked_at), attributionResolution: "none",
    calvanaEvidence: { attendance: "conducted", outcome: "conducted", outcomeRecordedBy: "system",
      outcomeRecordedAt: Date.parse(original.end_at) + 60_000 },
  }]);
  const [meeting] = after.meetings;
  for (const field of ["bookingProgramId", "callProgram", "soldProgramId", "utmParams", "heldMarkedAt", "noShowMarkedAt",
    "canceledAt", "fathomLink", "notes"] as const) expect(meeting[field], field).toBeUndefined();
  expect(after.deals).toMatchObject([{
    _id: qualified.opportunityId, source: "slack_qualified", leadId: qualified.leadId, stage: "booked", outcome: "open",
    assignedCloserId: h.closerId, firstMeetingId: meetingId, qualifiedBy: before.deals[0].qualifiedBy,
  }]);
  expect(before.credits).toMatchObject([{ role: "setter", source: { kind: "slack_qualification", slackUserId: "U1" } }]);
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    role: "closer", meetingId, opportunityId: qualified.opportunityId, source: { kind: "booking_closer", userId: h.closerId },
  })]);
  expect(after.commands).toEqual(before.commands);
  expect(after.outgoingJobs).toEqual(before.outgoingJobs);
  expect(await h.t.run(async ({ db }) => ({
    recording: await db.query("callRecordings").first(),
    comment: await db.query("meetingComments").first(),
    payment: await db.query("paymentRecords").first(),
    task: await db.query("followUps").first(),
    insights: await db.query("callInsightRuns").first(),
    secondOpinion: await db.query("secondOpinions").first(),
  }))).toEqual({ recording: null, comment: null, payment: null, task: null, insights: null, secondOpinion: null });
  expect(after.objects).toMatchObject([{
    subjectId: original.id, meetingId, leadId: qualified.leadId, observed: 20, applied: 20, lastType: "booking.outcome_recorded",
  }]);
  const creationRow = before.receipts.find(({ eventId }) => eventId === created.id)!;
  expect(after.receipts).toHaveLength(8);
  expect(after.receipts.filter(({ baseline }) => baseline)).toMatchObject(copies.map(({ _id }) => ({
    _id, state: "ignored", coveredBy: creationRow._id,
  })));
  for (const delivery of history) {
    const receipt = after.receipts.find(({ eventId }) => eventId === delivery.id);
    expect(receipt).toMatchObject({ state: "applied", revision: delivery.revision, meetingId });
    expect(receipt?.body).toBeUndefined();
  }
  expect(after.receipts.find(({ _id }) => _id === creationRow._id)).toMatchObject({
    reviewedBy: h.adminId, reviewedAt: now, fromLog: true,
  });
  expect(await queue()).toMatchObject({ meetings: [{ meetingId, scheduledAt: Date.parse(original.start_at) }] });
  await expect(lookup()).resolves.toMatchObject({
    history: { held: 0, pending: 0, applied: 5, appliedRevision: 20 },
    linked: { id: meetingId, sameSlot: true, needsOutcome: true },
  });

  await expect(confirm()).resolves.toMatchObject({ imported: false });
  for (const delivery of history) await h.receive(delivery);
  for (const row of after.receipts.filter(({ state }) => state === "applied")) await h.process(row._id);
  expect(await recoveryState(h)).toEqual(after);

  await h.t.run((ctx) => transitionOpportunity(ctx, qualified.opportunityId, { to: { stage: "follow_up" }, source: "closer" }));
  expect(await queue()).toEqual({ meetings: [], isPartial: false });
  expect((await lookup()).linked).not.toMatchObject({ needsOutcome: true });
});

it("verifies an elapsed Direct call from before setup with log-only attendance and the silent change to unknown", async () => {
  const fixture = await elapsedDirectHistory((events) => events.map((e) => e.type === "booking.outcome_recorded"
    ? { ...e, data: { ...e.data, previous: { attendance: "unknown", outcome: null } } } : e), "later");
  const { h, lookup, apply } = fixture;
  stubCalvana(elapsedHistoryResponses(fixture));
  const checked = await lookup();
  expect(checked.recovery, checked.recoveryIssue ?? checked.history.eventCheck?.message).toBeDefined();
  expect(checked.recovery?.original).toMatchObject({ currentAssignment: true, elapsed: true, copies: 3 });
  expect((await h.state()).receipts.filter((r) => !r.baseline).map((r) => r.fromLog)).toEqual(Array(5).fill(true));
  expect((await apply(checked.recovery!.key)).imported).toBe(true);
  expect((await lookup()).linked?.needsOutcome).toBe(true);
});

it.each([{ role: "tenant_admin" as const }, { isActive: false }])(
  "doesn’t claim an elapsed Direct call is in the queue after its closer loses access with %o", async (change) => {
    const fixture = await elapsedDirectHistory();
    const { h, lookup, apply } = fixture;
    stubCalvana(elapsedHistoryResponses(fixture));
    expect((await apply((await lookup()).recovery!.key)).imported).toBe(true);
    expect((await lookup()).linked?.needsOutcome).toBe(true);
    await h.t.run(({ db }) => db.patch("users", h.closerId, change));
    await expect(h.closer.query(api.closer.dashboard.getMeetingsNeedingOutcome, { before: now }))
      .rejects.toThrow(/permissions|inactive/i);
    expect((await lookup()).linked?.needsOutcome).toBeUndefined();
  },
);

it("keeps a mapped program outside elapsed Direct review even with complete attendance", async () => {
  const fixture = await elapsedDirectHistory(undefined, "program");
  const before = await recoveryState(fixture.h);
  stubCalvana(elapsedHistoryResponses(fixture));
  const current = await fixture.lookup();
  expect(current.history.eventCheck?.verified).toBe(true);
  expect(current.recovery).toBeUndefined();
  expect(current.recoveryIssue).toMatch(/Direct/);
  expect(await recoveryState(fixture.h)).toEqual(before);
});

it("rolls back all five elapsed Direct events if the closer loses queue access during replay", async () => {
  const fixture = await elapsedDirectHistory();
  const { h, lookup, apply } = fixture;
  stubCalvana(elapsedHistoryResponses(fixture));
  const before = await recoveryState(h);
  const checked = await lookup();
  const writer = await import("./apply");
  const replay = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await replay(...args);
    if (args[3].type === "booking.outcome_recorded")
      await args[0].db.patch("users", h.closerId, { isActive: false });
    return result;
  });
  try {
    await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: false });
    expect(spy).toHaveBeenCalledTimes(5);
    expect(await recoveryState(h)).toEqual(before);
    expect((await h.t.run(({ db }) => db.get("users", h.closerId)))?.isActive).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

it.each(["absent target", "incomplete page", "contradictory cursor", "later page overlap", "adjacent call"] as const)(
  "checks the whole historical schedule for elapsed Direct review with %s", async (scenario) => {
    const fixture = await elapsedDirectHistory();
    const { h, terminal, lookup } = fixture;
    const before = await recoveryState(h);
    const respond = elapsedHistoryResponses(fixture);
    const start = Date.parse(terminal.start_at);
    let pages = 0;
    stubCalvana((url) => {
      if (!url.searchParams.has("start_before")) return respond(url);
      pages++;
      if (scenario === "absent target") return page();
      if (scenario === "incomplete page") return page([terminal], null, true);
      if (scenario === "contradictory cursor") return page([terminal], "earlier", false);
      if (!url.searchParams.has("cursor")) return page([terminal], "earlier", true);
      return page([{ ...terminal, id: "bkg_past", start_at: iso(start - hour),
        end_at: iso(start + (scenario === "adjacent call" ? 0 : 1)) }]);
    });
    const result = await lookup();
    expect(!!result.recovery).toBe(scenario === "adjacent call");
    expect(pages).toBe(scenario === "adjacent call" || scenario === "later page overlap" ? 2 : 1);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["host entry", "early outcome", "stale update", "update after event", "cancellation reason", "different contact"] as const)(
  "withholds elapsed Direct approval even when the invitation and outcome event agree on %s", async (scenario) => {
    const fixture = await elapsedDirectHistory((events) => events.map((e) => {
      if (e.type !== "booking.outcome_recorded") return e;
      const b = e.data.object as { start_at: string; outcome: object };
      const outcome = {
        ...b.outcome,
        ...(scenario === "host entry" && { recorded_by: "host" }),
        ...(scenario === "early outcome" && { recorded_at: b.start_at }),
        ...(scenario === "cancellation reason" && { cancel_reasons: ["private reason"] }),
      };
      const object = {
        ...b, outcome,
        ...(scenario === "stale update" && { updated_at: events[0].timestamp }),
        ...(scenario === "update after event" && { updated_at: iso(Date.parse(e.timestamp) + 1) }),
        ...(scenario === "different contact" && { guest_emails: ["private@example.org"] }),
      };
      return { ...e, data: { ...e.data, object } };
    }));
    const { h, created, later, lookup } = fixture;
    const before = await recoveryState(h);
    stubCalvana(historyResponses(later.at(-1)!.data.object as { id: string }, [created, ...later]));
    const checked = await lookup();
    expect(checked.history.eventCheck?.verified).toBe(false);
    expect(checked.recovery).toBeUndefined();
    expect(JSON.stringify(checked)).not.toMatch(/private reason|private@example.org/);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each([
  ["a missing prospect join", (events) => events.filter(({ type }) => type !== "booking.prospect_joined")],
  ["a gap between retained revisions", (events) => events.map((delivery) => delivery.revision < 18
    ? delivery : { ...delivery, revision: delivery.revision + 1 })],
  ["a host join from the wrong member", (events) => events.map((delivery) => delivery.type !== "booking.host_joined"
    ? delivery : { ...delivery, actor: { ...delivery.actor, member_id: "mem_other" } })],
  ["an unexpected actor field", (events) => events.map((delivery) => delivery.type !== "booking.prospect_joined"
    ? delivery : { ...delivery, actor: { ...delivery.actor, delegated: null } })],
  ["non-null previous values on a join", (events) => events.map((delivery) => delivery.type !== "booking.host_joined"
    ? delivery : { ...delivery, data: { ...delivery.data, previous: {} } })],
  ["a different previous outcome", (events) => events.map((delivery) => delivery.type !== "booking.outcome_recorded"
    ? delivery : { ...delivery, data: { ...delivery.data, previous: { attendance: "conducted", outcome: null } } })],
] satisfies [string, AmendElapsedHistory][])("holds an elapsed Direct call with %s even when the log matches", async (_, amend) => {
  const fixture = await elapsedDirectHistory(amend);
  const { h, lookup } = fixture;
  const before = await recoveryState(h);
  stubCalvana(elapsedHistoryResponses(fixture));
  const checked = await lookup();
  expect(checked.history.eventCheck).toMatchObject({ verified: false });
  expect(checked.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["a changed copy", "a held CRM overlap", "a CRM no-show overlap", "a remote overlap", "a later identity match", "a duplicate schedule entry"] as const)(
  "refuses elapsed Direct confirmation after %s is discovered", async (conflict) => {
    const fixture = await elapsedDirectHistory();
    const { h, original, terminal, lookup, apply } = fixture;
    stubCalvana(elapsedHistoryResponses(fixture));
    const checked = await lookup();
    expect(checked.recovery, checked.recoveryIssue).toBeDefined();
    const start = Date.parse(original.start_at);
    if (conflict === "a changed copy") {
      const copy = (await h.state()).receipts.find(({ baseline }) => baseline)!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, { receivedAt: start + 60_000 }));
    } else if (conflict === "a held CRM overlap" || conflict === "a CRM no-show overlap") {
      const held = conflict === "a held CRM overlap";
      const tenantId = h.tenantId;
      const leadId = await seedPerson(h, "overlap@example.org");
      await h.t.run(async ({ db }) => {
        const opportunityId = await db.insert("opportunities", {
          tenantId, leadId, source: "calendly", stage: "call_held", outcome: "open", createdAt: start - hour,
          updatedAt: now, assignedCloserId: h.closerId,
        });
        await db.insert("meetings", {
          tenantId, opportunityId, assignedCloserId: h.closerId, bookingProvider: "calendly",
          scheduledAt: start - 30 * 60_000, durationMinutes: 60, createdAt: start - hour,
          ...(held ? { status: "held", heldMarkedAt: now } : { status: "no_show", noShowMarkedAt: now }),
        });
      });
    } else {
      const laterMatch = conflict === "a later identity match";
      const scheduledAt = laterMatch ? now + day : start - 30 * 60_000;
      const answer = laterMatch ? "@PRIVATE_Profile" : "@unrelated_profile";
      const competitor = {
        ...terminal, id: "bkg_competing", submission_id: "sub_competing",
        start_at: iso(scheduledAt), end_at: iso(scheduledAt + hour), attendance: "upcoming", outcome: null,
        prospect: { ...terminal.prospect, id: "pro_competing", email: "competing@example.org", phone: "+12025551111" },
        answers: [{ ...terminal.answers[0], text: answer, value: answer }],
      };
      stubCalvana(elapsedHistoryResponses(fixture, {
        historical: conflict === "a duplicate schedule entry" ? [terminal, terminal] : laterMatch ? [terminal] : [competitor, terminal],
        laterBookings: laterMatch ? [competitor] : [],
      }));
    }
    const before = await recoveryState(h);
    await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: false, issue: expect.any(String) });
    expect((await lookup()).recovery).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("rechecks admin access after an elapsed Direct schedule read fails", async () => {
  const fixture = await elapsedDirectHistory();
  const { h, lookup } = fixture;
  const before = await recoveryState(h);
  const respond = elapsedHistoryResponses(fixture);
  stubCalvana(async (url) => {
    if (!url.searchParams.has("start_before")) return respond(url);
    await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
    return new Response(null, { status: 403 });
  });
  await expect(lookup()).rejects.toThrow(/permissions/i);
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["a changed event tail", "a changed invitation", "revoked permissions"] as const)(
  "refuses elapsed Direct confirmation after %s during the final provider read", async (conflict) => {
    const fixture = await elapsedDirectHistory();
    const { h, terminal, lookup, apply } = fixture;
    stubCalvana(elapsedHistoryResponses(fixture));
    const checked = await lookup();
    expect(checked.recovery, checked.recoveryIssue).toBeDefined();
    const before = await recoveryState(h);
    if (conflict === "a changed event tail") {
      const late = bookingHistoryEvent(21, "booking.outcome_recorded", { ...terminal, updated_at: iso(now) },
        { attendance: terminal.attendance, outcome: terminal.outcome }, "attendance");
      stubCalvana(elapsedHistoryResponses(fixture, { tail: [late] }));
      await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/event|again/i) });
    } else if (conflict === "a changed invitation") {
      let scanned = false;
      const respond = elapsedHistoryResponses(fixture);
      stubCalvana((url) => {
        if (url.pathname === "/v1/bookings" && url.searchParams.has("start_before")) scanned = true;
        if (scanned && url.pathname === "/v1/bookings/" + terminal.id)
          return Response.json({ ...terminal, guest_emails: ["private-change@example.org"] });
        return respond(url);
      });
      await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: false });
      expect(scanned).toBe(true);
    } else {
      const atTail = deferred<void>();
      const releaseTail = deferred<void>();
      const respond = elapsedHistoryResponses(fixture);
      stubCalvana(async (url) => {
        if (url.pathname === "/v1/events" && url.searchParams.has("cursor")) {
          atTail.resolve();
          await releaseTail.promise;
        }
        return respond(url);
      });
      const applying = apply(checked.recovery!.key);
      try {
        expect(await Promise.race([atTail.promise, applying])).toBeUndefined();
        await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
      } finally {
        releaseTail.resolve();
      }
      await expect(applying).rejects.toThrow(/permissions/i);
    }
    expect(await recoveryState(h)).toEqual(before);
  },
);

function reversedObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedObjectKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversedObjectKeys(item)]));
}

it.each([
  ["missing confirmation", false], ["missing conferencing", false], ["no video", true],
  ["blank", true], ["shortened blank", false], ["duplicate blank", false],
  ["blank label", false], ["unsupported blank", false],
] as const)("verifies required original metadata and optional answers for %s", async (variant, verified) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({
    variant, confirmationChanges: Number(variant === "no video" || variant === "missing conferencing"),
  });
  stubHistoryCheck(terminal, created, later);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck?.verified).toBe(verified);
  if (!verified) expect(result.recovery).toBeUndefined();
});

it.each([
  ["missing URL parameters", { url_params: undefined }],
  ["null URL parameters", { url_params: null }],
  ["non-text parameter", { url_params: { campaign: 123 } }],
  ["non-text prototype parameter", { url_params: JSON.parse('{"__proto__":123}') }],
  ["blank parameter", { url_params: { campaign: " " } }],
  ["missing setter", { setter: undefined }],
  ["missing booking member", { booked_by: undefined }],
  ["incomplete setter", { setter: { id: "mem_setter" } }],
  ["blank setter email", { setter: { id: "mem_setter", name: "Setter", email: " " } }],
  ["malformed booking member email", { booked_by: { id: "mem_booker", name: "Booker", email: "missing-domain" } }],
  ["missing channel", { channel: undefined }],
  ["blank channel", { channel: " " }],
] as const)("holds matching events with %s in the original source details", async (_, fields) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ fields });
  stubHistoryCheck(terminal, created, later);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck).toMatchObject({ verified: false, message: expect.stringMatching(/source|credit/i) });
  expect(result.history.eventCheck?.message).not.toContain("Calvana recorded");
  expect(result.recovery).toBeUndefined();
});

it("verifies complete booking sources without displaying private attribution data", async () => {
  const member = { id: "mem_setter", name: "Setter", email: "setter@example.org" };
  const parameters = {
    private_campaign_ref: "private-extra", " UTM_CUSTOM ": "private-custom", gclid: "private-click",
    visitor_id: "private-visitor", utm_term: "private-term", utm_content: "private-content",
    utm_campaign: "private-campaign", utm_medium: "medium@example.org",
    " UTM_SOURCE ": "private-source-variant", utm_source: "private-source",
  };
  const fields = { setter: member, booked_by: member, channel: "private-channel", url_params: parameters };
  const { h, original, terminal, created, later } = await heldBookingHistory({ fields });
  const fetch = stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck?.verified).toBe(true);
  const message = result.history.eventCheck!.message;
  expect(message).toMatch(/^The saved events match Calvana’s event log and the current invitation\. Calvana recorded/);
  const labels = ["setter", "staff booker", "channel", "UTM source (some filtered out)", "UTM medium (filtered out)",
    "UTM campaign", "UTM content", "UTM term", "other UTM", "visitor ID", "ad click ID", "other URL parameters"];
  const positions = labels.map((label) => message.indexOf(label));
  expect(positions.every((position, index) => position > (positions[index - 1] ?? -1))).toBe(true);
  expect(message.match(/UTM source/g)).toHaveLength(1);
  expect(message).toContain("Calvana can carry URL parameters over from an earlier booking.");
  expect(message).toContain("These fields alone don’t establish team credit.");
  expect(message).not.toContain("internal source marker");
  expect(result.recovery).toBeUndefined();
  const output = JSON.stringify(result);
  for (const value of [member.id, member.name, member.email, fields.channel, ...Object.keys(parameters), ...Object.values(parameters)])
    expect(output).not.toContain(value);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    `/v1/bookings/${original.id}`, "/v1/events", `/v1/bookings/${original.id}`, "/v1/events",
  ]);
  expect(await recoveryState(h)).toEqual(before);
});

it.each([
  ["missing form", { form: undefined }, false],
  ["missing timezone", { timezone: undefined }, false],
  ["missing submission", { submission_id: null }, false],
  ["incomplete contact", { prospect: booking.prospect }, false],
  ["blank contact fields", { prospect: { ...booking.prospect, first_name: "", last_name: "", phone: "" } }, true],
  ["no form", { form: null, submission_id: null, answers: [] }, true],
] as const)("checks required raw invitation fields for %s", async (_, fields, verified) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ fields });
  stubHistoryCheck(terminal, created, later);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck?.verified).toBe(verified);
});

it("leaves the last shared read for live work even on a new comparison", async () => {
  const { h, original } = await heldBookingHistory();
  const tenantId = h.tenantId;
  await h.t.run(({ db }) => db.insert("calvanaBudgets", { tenantId, name: "read", count: 299, resetAt: now + 60_000 }));
  const fetch = stubCalvana(() => Response.json(original));
  await expect(h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id })).rejects.toThrow(/busy/i);
  expect(fetch).not.toHaveBeenCalled();
  expect(await h.t.mutation(internal.calvana.api.reserve, { tenantId, generation: 1, bucket: "availability" })).toBe(0);
});

it.each([
  ["read", 270, 1], ["read", 270, 2], ["read", 270, 3], ["read/hour", 27000, 1],
] as const)("reserves live capacity at %s limit %i after %i booking comparison reads", async (name, limit, reads) => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  const tenantId = h.tenantId;
  await h.t.run(({ db }) => db.insert("calvanaBudgets", { tenantId, name, count: limit - reads, resetAt: now + hour }));
  const before = await recoveryState(h);
  const fetch = stubHistoryCheck(terminal, created, later);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck).toMatchObject({ verified: false, message: expect.stringMatching(/busy/i) });
  expect(result.recovery).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(reads);
  expect(await recoveryState(h)).toEqual(before);
  const counters = await h.t.run(({ db }) => db.query("calvanaBudgets").take(3));
  expect(Object.fromEntries(counters.map((r) => [r.name, r.count]))).toEqual({
    read: name === "read" ? limit : reads,
    "read/hour": name === "read/hour" ? limit : reads,
  });
  for (const bucket of ["availability", "read"] as const) {
    expect(await h.t.mutation(internal.calvana.api.reserve, { tenantId, generation: 1, bucket })).toBe(0);
  }
});

it.each([
  { origin: "signed", copy: true, confirm: false, fromLog: false, delivery: "Signed webhook" },
  { origin: "log-observed", copy: false, confirm: true, fromLog: true, delivery: "Seen in event log" },
])("checks $origin preactivation booking history without importing it", async ({ copy, confirm, fromLog, delivery }) => {
  const { h, original, terminal, created, later, qualified } = await heldBookingHistory({
    copy, confirmationChanges: Number(confirm), fromLog,
  });
  const before = await recoveryState(h);
  const connection = await h.connection();
  expect(before.receipts.find((row) => row.eventId === created.id)).toMatchObject({ state: "held", fromLog });
  expect(later.map((entry) => before.receipts.find((row) => row.eventId === entry.id)?.state))
    .toEqual(later.map(() => "pending"));
  expect(before.meetings).toEqual([]);
  const fetch = stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${original.id}`) return Response.json(reversedObjectKeys(terminal));
    if (url.pathname === "/v1/bookings") return page([reversedObjectKeys(terminal)]);
    if (url.searchParams.get("cursor") === "history-tail") return page([], "history-tail");
    return url.searchParams.has("cursor")
      ? page(later.map(reversedObjectKeys), "history-tail")
      : page([reversedObjectKeys(created)], "history+/two=", true);
  });
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(result).toMatchObject({
    current: { email: original.prospect.email, phone: original.prospect.phone },
    person: { id: qualified.leadId },
    history: {
      held: copy ? 2 : 1, pending: later.length, applied: 0, observedRevision: confirm ? 9 : 7, appliedRevision: -1,
      eventCheck: { verified: true, message: "The saved events match Calvana’s event log and the current invitation.", changes: expect.any(Array) },
      receipts: expect.arrayContaining([{ type: "booking.created", revision: 4, state: "held", delivery,
        id: before.receipts.find((row) => row.eventId === created.id)!._id }]),
    },
  });
  expect(result.history.eventCheck?.changes).toEqual([
    expect.stringMatching(/video|conferencing/i),
    ...(confirm ? [expect.stringMatching(/confirmed/i)] : []),
  ]);
  expect(result.recovery, result.recoveryIssue).toMatchObject({
    target: "qualified", dealId: qualified.opportunityId, key: expect.any(String),
    original: { revisions: [created, ...later].map(({ revision }) => revision), copies: copy ? 1 : 0,
      currentAssignment: expect.any(Boolean) },
  });
  expect(result.linked).toBeUndefined();
  const reads = fetch.mock.calls.map(([url]) => new URL(url));
  expect(reads.filter((url) => url.pathname === "/v1/events").map(({ searchParams }) => Object.fromEntries(searchParams)))
    .toEqual([{ object_id: original.id, limit: "6" }, { object_id: original.id, limit: "6", cursor: "history+/two=" },
      { object_id: original.id, limit: "6", cursor: "history-tail" }]);
  expect(reads.every((url) => url.pathname === "/v1/events" ||
    (url.pathname === "/v1/bookings" && url.searchParams.get("status") === "scheduled") ||
    (url.pathname === `/v1/bookings/${original.id}` && url.search === ""))).toBe(true);
  const privateHistory = JSON.stringify(result.history);
  for (const value of [original.prospect.email, original.prospect.phone, original.answers[0].value, original.host.email])
    expect(privateHistory).not.toContain(value);
  const output = JSON.stringify(result);
  expect(result.history.eventCheck).not.toHaveProperty("links");
  for (const value of [original.prospect.id, original.submission_id, original.answers[0].question_id, created.id, ...later.map((row) => row.id),
    ...before.receipts.flatMap((row) => row.body ? [row.body] : []), "history+/two=", apiKey])
    expect(output).not.toContain(value);
  expect(await recoveryState(h)).toEqual(before);
  expect(await h.connection()).toEqual(connection);
});

it.each([
  { description: "the signed creation alone", variant: "no video", confirmationChanges: 0, copy: false, fromLog: false },
  { description: "a signed chain and a matching schedule copy", variant: "standard", confirmationChanges: 1, copy: true, fromLog: false },
  { description: "an observed creation followed by four signed changes", variant: "standard", confirmationChanges: 3, copy: false, fromLog: true },
  { description: "an undated legacy assignment on a fixed calendar", confirmationChanges: 1, legacy: "fixed" },
  { description: "an undated legacy assignment on a now-Direct calendar", confirmationChanges: 1, legacy: "direct" },
  { description: "a signed booking with different team settings and a missing closer", audience: "fixed" },
  { description: "a signed booking with different team settings and a now-Direct calendar", audience: "direct" },
])("imports $description into the exact qualified deal once", async (scenario) => {
  const direct = scenario.legacy === "direct" || scenario.audience === "direct";
  const needsNotes = !!(scenario.legacy || scenario.audience);
  const program = direct ? "Direct · unassigned" : "Sales";
  const { h, original, terminal, created, later, qualified } = await heldBookingHistory({
    ...scenario, history: scenario.audience ? audienceChangeSetup({ direct, missingCloser: true })
      : scenario.legacy ? legacyOriginalSetup(direct) : undefined,
    fields: scenario.audience ? {} : { url_params: { utm_source: "team-a", utm_campaign: "historical campaign" } },
  });
  const history = [created, ...later];
  const latest = history.at(-1)!;
  await h.t.run(({ db }) => db.patch("leads", qualified.leadId, oldIntake));
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  expect(before.credits).toContainEqual(expect.objectContaining({
    role: "setter", opportunityId: qualified.opportunityId,
    source: expect.objectContaining({ kind: "slack_qualification", slackUserId: "U1" }),
  }));
  const originalRow = before.receipts.find(({ eventId }) => eventId === created.id)!;
  const connection = await h.connection();
  const lookup = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  if (scenario.legacy) {
    expect(originalRow).toMatchObject({ fromLog: false, state: "held", proposal: {
      afterHost: original.host.name, program: direct ? "Unmapped program" : "Sales",
    } });
    expect(originalRow.proposal).not.toHaveProperty("afterCloser");
    expect(originalRow.proposal).not.toHaveProperty("setupVersion");
  }
  if (needsNotes) {
    const oldClient = await lookup();
    expect(oldClient.history.eventCheck?.verified).toBe(true);
    expect(oldClient.recovery).toBeUndefined();
    expect(oldClient.recoveryIssue).toMatch(/reload/i);
  }
  const checked = needsNotes ? await lookupOriginalRoute(h, original.id) : await lookup();
  expect(checked, checked.recoveryIssue || checked.warnings.join(", ")).toMatchObject({
    current: { closer: "closer@example.com", program },
    person: { id: qualified.leadId, via: "Instagram" },
    recovery: { target: "qualified", dealId: qualified.opportunityId, key: expect.any(String),
      original: { revisions: history.map(({ revision }) => revision), copies: Number(!!scenario.copy),
        currentAssignment: expect.any(Boolean) } },
  });
  if (needsNotes) expect(checked.recovery?.original).toMatchObject({
    currentAssignment: true, assignmentNotes: expect.arrayContaining([expect.any(String)]),
  });
  if (scenario.audience) {
    const notes = checked.recovery!.original!.assignmentNotes!.join(" ");
    expect(notes).toMatch(/sharing.*team.*no recorded tracking/i);
    expect(notes).toMatch(/didn’t record a closer/i);
    if (direct) expect(notes).toMatch(/didn’t record a program/i);
  }
  expect(await recoveryState(h)).toEqual(before);

  const approval = { id: original.id, key: checked.recovery!.key };
  const apply = () => h.admin.action(api.calvana.bookingCheck.applyReviewed, approval);
  const attempts = scenario.copy || needsNotes ? await Promise.all([apply(), apply()]) : [await apply()];
  const imports = attempts.filter(({ imported }) => imported);
  expect(imports, attempts.map(({ issue }) => issue).join(", ")).toMatchObject([
    { imported: true, meetingId: expect.any(String) },
  ]);
  const [applied] = imports;
  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{
    _id: applied.meetingId, opportunityId: qualified.opportunityId, assignedCloserId: h.closerId,
    calvanaBookingId: original.id, calvanaHostId: original.host.id,
    bookingProgramMappingStatus: direct ? "direct" : "mapped",
    scheduledAt: Date.parse(original.start_at), durationMinutes: 60, status: "scheduled",
    createdAt: Date.parse(original.booked_at), calvanaConfirmed: terminal.confirmation!.confirmed,
  }]);
  expect(after.meetings[0].bookingProgramId).toBe(direct ? undefined : h.programId);
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.meetings[0].attributionResolution).toBe("none");
  expect(await h.connection()).toEqual(connection);
  expect(after.deals).toMatchObject([{
    _id: qualified.opportunityId, leadId: qualified.leadId, source: "slack_qualified",
    stage: "booked", outcome: "open", assignedCloserId: h.closerId, firstMeetingId: applied.meetingId,
    qualifiedBy: before.deals[0].qualifiedBy,
  }]);
  expect(after.deals[0].utmParams).toEqual(before.deals[0].utmParams);
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    role: "closer", opportunityId: qualified.opportunityId, meetingId: applied.meetingId,
    source: { kind: "booking_closer", userId: h.closerId },
  })]);
  expect(after.leads).toMatchObject([{ _id: qualified.leadId, lifecycleStage: "booked", ...oldIntake }]);
  for (const field of ["email", "phone", "fullName", "customFields", "customFieldLabels"] as const)
    expect(after.leads[0][field]).toEqual(before.leads[0][field]);
  expect(after.identifiers).toEqual(before.identifiers);
  expect(after.commands).toEqual(before.commands);
  expect(after.outgoingJobs).toEqual(before.outgoingJobs);
  expect(after.events.filter((entry) => entry.eventType === "meeting.created")).toMatchObject([{
    entityId: applied.meetingId, occurredAt: Date.parse(original.booked_at),
  }]);
  expect(after.objects.find(({ subjectId }) => subjectId === original.id)).toMatchObject({
    meetingId: applied.meetingId, leadId: qualified.leadId, observed: latest.revision, applied: latest.revision,
    lastType: latest.type,
  });
  for (const event of history) {
    const receipt = after.receipts.find(({ eventId }) => eventId === event.id);
    expect(receipt).toMatchObject({
      _id: before.receipts.find(({ eventId }) => eventId === event.id)!._id,
      state: "applied", type: event.type, revision: event.revision, meetingId: applied.meetingId,
      fromLog: event === created && !!scenario.fromLog,
    });
    expect(receipt?.body).toBeUndefined();
  }
  expect(after.receipts.find(({ eventId }) => eventId === created.id)).toMatchObject({
    reviewedBy: h.adminId, reviewedAt: now, proposal: originalRow.proposal,
  });
  const copies = after.receipts.filter(({ baseline }) => baseline);
  if (scenario.copy) expect(copies).toMatchObject([{
    _id: before.receipts.find(({ baseline }) => baseline)!._id, state: "ignored",
    coveredBy: before.receipts.find(({ eventId }) => eventId === created.id)!._id,
  }]);
  else expect(copies).toEqual([]);
  await expect(lookup()).resolves.toMatchObject({
    history: { held: 0, pending: 0, applied: history.length, appliedRevision: latest.revision },
    linked: { id: applied.meetingId, sameSlot: true, program, acquisition: "No DM credit on this call" },
  });
  await expect(apply()).resolves.toMatchObject({ imported: false });
  expect(await recoveryState(h)).toEqual(after);

  if (!scenario.copy) return;
  vi.setSystemTime(now + hour);
  const canceled = { ...terminal, status: "cancelled", updated_at: iso(Date.now()) };
  const live = bookingHistoryEvent(latest.revision + 1, "booking.cancelled", canceled, { status: "scheduled" });
  stubHistoryCheck(canceled, created, [...later, live]);
  await h.receive(live);
  const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === live.id)!;
  await h.process(receipt._id);
  const afterLive = await h.state();
  expect(afterLive.meetings).toMatchObject([{ _id: applied.meetingId, status: "canceled", canceledAt: now + hour }]);
  expect(afterLive.receipts.find(({ _id }) => _id === receipt._id)).toMatchObject({
    state: "applied", fromLog: false, meetingId: applied.meetingId,
  });
  expect(afterLive.objects.find(({ subjectId }) => subjectId === original.id)).toMatchObject({
    observed: live.revision, applied: live.revision, lastType: live.type,
  });
});

it.each([
  ["@unrelated_person", false],
  ["https://instagram.com/private_profile/", true],
] as const)("checks the submitted Instagram value %s against its display before approving an original", async (value, valid) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({
    fields: { answers: [{ question_id: "qst_handle", question_text: "Instagram", type: "text",
      value, text: "@Private_Profile", truncated: false }] },
  });
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(result.history.eventCheck?.verified).toBe(valid);
  expect(!!result.recovery).toBe(valid);
  if (!valid) expect(JSON.stringify(result)).not.toContain(value);
  expect(await recoveryState(h)).toEqual(before);
});

it("compares the original schedule entry without collapsing guests to a count", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ guests: ["first-guest@example.com"] });
  const input = { id: original.id, reviewOriginals: true };
  const before = await recoveryState(h);
  const events = [created, ...later];
  stubCalvana(historyResponses(terminal, events, { scheduled: [
    reversedObjectKeys({ ...terminal, links: { join_url: "https://example.org/private" } }) as object,
  ] }));
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, input);
  expect(checked.recovery?.original).toBeDefined();
  stubCalvana(historyResponses(terminal, events, { scheduled: [
    { ...terminal, guest_emails: ["other-guest@example.com"] },
  ] }));
  const current = await h.admin.action(api.calvana.bookingCheck.lookup, input);
  expect(current.recovery).toBeUndefined();
  expect(current.recoveryIssue).toMatch(/schedule/i);
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/schedule/i) });
  expect(await recoveryState(h)).toEqual(before);
});

it("keeps approvals out of clients that cannot display the original revisions", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  const fetch = stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const old = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(old.history.eventCheck?.verified).toBe(true);
  expect(old.recovery).toBeUndefined();
  expect(old.recoveryIssue).toMatch(/reload/i);
  expect(fetch.mock.calls.some(([url]) => new URL(url).pathname === "/v1/bookings")).toBe(false);
  const current = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(current.recovery?.original).toMatchObject({ revisions: [4, 7], currentAssignment: true });
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["lookup", "confirmation"] as const)("protects live capacity during the %s schedule check", async (phase) => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  const input = { id: original.id, reviewOriginals: true };
  const fetch = stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const plan = phase === "confirmation" ? (await h.admin.action(api.calvana.bookingCheck.lookup, input)).recovery : null;
  fetch.mockClear();
  const tenantId = h.tenantId;
  const reads = phase === "confirmation" ? 2 : 4;
  await h.t.run(async ({ db }) => {
    const budget = await db.query("calvanaBudgets").withIndex("by_tenantId_and_name", (q) =>
      q.eq("tenantId", tenantId).eq("name", "read")).unique();
    const values = { tenantId, name: "read", count: 270 - reads, resetAt: now + 60_000 };
    if (budget) await db.patch("calvanaBudgets", budget._id, values);
    else await db.insert("calvanaBudgets", values);
  });
  if (phase === "confirmation") {
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: plan!.key }))
      .resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/busy/i) });
  } else {
    const result = await h.admin.action(api.calvana.bookingCheck.lookup, input);
    expect(result.history.eventCheck?.verified).toBe(true);
    expect(result.recoveryIssue).toMatch(/busy/i);
    expect(result.recovery).toBeUndefined();
  }
  expect(fetch).toHaveBeenCalledTimes(reads);
  expect(await recoveryState(h)).toEqual(before);
  expect(await h.t.mutation(internal.calvana.api.reserve, { tenantId, generation: 1, bucket: "availability" })).toBe(0);
});

it.each([false, true])("rolls back the booking, credit and all receipts if the final revision cannot apply (legacy %s)", async (legacy) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({
    copy: true, confirmationChanges: 1, history: legacy ? legacyOriginalSetup() : undefined,
  });
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const checked = legacy ? await lookupOriginalRoute(h, original.id)
    : await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ key: expect.any(String) });
  const writer = await import("./apply");
  const apply = writer.applySlot;
  const applied: number[] = [];
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await apply(...args);
    const revision = args[3].revision;
    applied.push(revision);
    return revision === later.at(-1)!.revision ? { ...result, ignored: true } : result;
  });
  try {
    await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: checked.recovery!.key }))
      .resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/changed/i) });
    expect(applied).toEqual([4, 7, 9]);
    expect(await recoveryState(h)).toEqual(before);
  } finally {
    spy.mockRestore();
  }
});

it("requires the individual comparison for a historical original and its schedule copy", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ copy: true });
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: original.id }]);
  expect(rows[0].key).toBeUndefined();
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
  await expect(h.admin.action(api.calvana.upcoming.applyOne, {
    id: original.id, key: checked.recovery!.key,
  })).resolves.toMatchObject({ imported: false });
  for (const row of before.receipts.filter(({ state }) => state === "held")) {
    for (const decision of ["retry", "dismiss"] as const) {
      await expect(h.admin.mutation(api.calvana.inbox.review, {
        id: row._id, decision, setupVersion: row.proposal?.setupVersion,
      })).rejects.toThrow();
    }
  }
  expect(await recoveryState(h)).toEqual(before);
});

it("explains a cleared Instagram question even when the original cannot identify a person", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ history: { prior: (setup) => setup } });
  const { mappings, version } = await h.t.run(async ({ db }) => ({
    mappings: (await db.get("calvanaConnections", h.connectionId))!.mappings!,
    version: (await db.get("tenants", h.tenantId))!.bookingProviderVersion!,
  }));
  await saveHistorySetup(h, { ...mappings, forms: mappings.forms.map((f) => ({ ...f, handleQuestion: undefined })) }, version);
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const result = await lookupOriginalRoute(h, original.id);
  expect(result.history.eventCheck?.verified).toBe(true);
  expect(result.person).toBeUndefined();
  expect(result.recovery).toBeUndefined();
  expect(result.recoveryIssue).toMatch(/current setup.*no Instagram question/i);
  expect(await recoveryState(h)).toEqual(before);
});

it("shows the current assignment when the earlier proposal had no mapped closer or program", async () => {
  const { h, original, terminal, created, later, qualified } = await heldBookingHistory();
  const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, {
    proposal: { ...receipt.proposal!, afterCloser: "No closer mapped", program: "Unmapped program" },
  }));
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(checked, checked.recoveryIssue).toMatchObject({
    current: { closer: "closer@example.com", program: "Sales" },
    history: { original: { closer: "No closer mapped", program: "Unmapped program" } },
    recovery: { target: "qualified", dealId: qualified.opportunityId, original: { currentAssignment: true } },
  });
  expect(await recoveryState(h)).toEqual(before);
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: true });
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.original).toEqual(checked.history.original);
  expect(result.linked).toMatchObject({ closer: "closer@example.com", program: "Sales" });
});

function legacyOriginalSetup(direct = false) {
  return { legacy: true, direct, prior: (setup: Mappings) => ({
    ...setup, hosts: [], calendars: direct ? [] : setup.calendars,
  }) };
}

function lookupOriginalRoute(h: Fixture, id: string) {
  const comparison = { id, reviewOriginals: true, reviewRouteGaps: true };
  return h.admin.action(api.calvana.bookingCheck.lookup, comparison);
}

function audienceChangeSetup({ direct = false, missingCloser = false, legacy = false, mixed = false } = {}) {
  const prior: HistoryMappings = async (setup, h) => {
    const teamId = await h.t.run((ctx) => testLeadGenTeam(ctx, h.tenantId));
    return {
      ...setup,
      hosts: missingCloser ? [] : setup.hosts,
      calendars: direct ? [] : setup.calendars,
      forms: setup.forms.map((f) => ({ ...f, shared: false, teamIds: [teamId],
        purpose: mixed ? "personal" : f.purpose })),
    };
  };
  return { direct, legacy, prior };
}

it.each([
  { description: "a campaign parameter", fields: { url_params: { utm_source: "team-a" } },
    labels: ["UTM source (passes Magnus filters)"] },
  { description: "parameters ignored by the booking parser", fields: { url_params: { campaign_ref: "private-code", visitorID: "private-variant" } },
    labels: ["other URL parameters"] },
  { description: "a custom key starting with utmost", fields: { url_params: { utmost_ref: "private-code" } },
    labels: ["other URL parameters"] },
  { description: "a noncanonical UTM source and canonical medium", fields: {
    url_params: { " UTM_SourCe ": "private-source", utm_medium: "private-medium" },
  }, labels: ["UTM source (filtered out)", "UTM medium (passes Magnus filters)"] },
  { description: "the internal source marker", fields: { url_params: { utm_source: "PtDoM" } },
    labels: ["UTM source (passes Magnus filters)", "internal source marker"], issue: /original follow-up link/i },
  { description: "an explicit setter", fields: {
    setter: { id: "mem_private_setter", name: "Private Setter", email: "private-setter@example.com" },
  }, labels: ["setter"] },
  { description: "an explicit channel", fields: { channel: "private-channel" }, labels: ["channel"] },
  { description: "a creation observed only in the log", fromLog: true },
  { description: "an API booking with no booking member", variant: "api booking" },
  { description: "missing saved route edges", legacy: true },
  { description: "a different form purpose", mixed: true },
])("holds an audience change with $description", async ({ fields, fromLog, issue, labels, legacy, mixed, variant }) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({
    fields, fromLog, variant, history: audienceChangeSetup({ legacy, mixed }),
  });
  const fetch = stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const checked = await lookupOriginalRoute(h, original.id);
  expect(checked.history.eventCheck?.verified).toBe(true);
  const message = checked.history.eventCheck!.message;
  if (labels) {
    expect(message).toContain("Calvana recorded");
    for (const label of labels) expect(message).toContain(label);
    expect(message).not.toContain("visitor ID");
  } else {
    expect(message).not.toContain("Calvana recorded");
  }
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(issue ?? (variant ? /who placed/i : mixed ? /purpose/i :
    legacy ? /record|route|calendar/i : /tracking|source|signed|sharing|team/i));
  if (mixed) expect(checked.recoveryIssue).toMatch(/sharing.*team/i);
  expect(JSON.stringify(checked)).not.toMatch(/campaign_ref|utmost_ref|visitorID|private-(code|variant|source|medium|channel)|mem_private_setter|private-setter@example\.com|PtDoM/);
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    `/v1/bookings/${original.id}`, "/v1/events", `/v1/bookings/${original.id}`, "/v1/events",
  ]);
  expect(await recoveryState(h)).toEqual(before);
});

const reviewedCampaignParams = {
  utm_source: "private-team-source",
  utm_medium: "private-dm-medium",
  utm_campaign: "private-campaign",
};
const reviewedCampaignSource = {
  setter: { id: "mem_campaign_setter", name: "Campaign Setter", email: "campaign-setter@example.com" },
  channel: "private-campaign-channel",
  booked_by: null,
  url_params: reviewedCampaignParams,
};

async function seedCampaignRegistry(ctx: MutationCtx, h: Fixture, currentAllows: boolean) {
  const { db } = ctx;
  const { tenantId } = h;
  const at = Date.now();
  const sourceTeamId = await testLeadGenTeam(ctx, tenantId, reviewedCampaignParams.utm_source);
  await db.patch("attributionTeams", sourceTeamId, {
    usesSharedEventTypes: currentAllows, createdAt: at, updatedAt: at,
  });
  const mediumId = await db.insert("dmClosers", {
    tenantId, teamId: sourceTeamId, slug: "campaign-dm", displayName: "Campaign DM",
    utmMedium: reviewedCampaignParams.utm_medium, normalizedUtmMedium: reviewedCampaignParams.utm_medium,
    isActive: true, createdAt: at, updatedAt: at,
  });
  const teamMemberId = await db.insert("teamMembers", {
    tenantId, displayName: "Sales Closer", createdAt: at, updatedAt: at,
  });
  await db.patch("users", h.closerId, { teamMemberId });
  await db.patch("tenants", tenantId, { bookingCoverageMigratedAt: at });
  return { sourceTeamId, mediumId, teamMemberId, at };
}

type CampaignRegistry = Awaited<ReturnType<typeof seedCampaignRegistry>>;
type CampaignRegistryChange = (ctx: MutationCtx, registry: CampaignRegistry, h: Fixture) => Promise<void>;

async function heldCampaignBookingHistory({
  originalAllows = false, currentAllows = false, missingOriginalCloser = false, missingOriginalCalendar = false,
  legacy = false, direct = missingOriginalCalendar, keepProposalVersion, modernPrefix, processing,
  explicitCurrentAccess = false, supersedePrior = false, fromLog, bookedAt, reviewAt, fields = {}, changeRegistry,
}: {
  originalAllows?: boolean;
  currentAllows?: boolean;
  missingOriginalCloser?: boolean;
  missingOriginalCalendar?: boolean;
  legacy?: boolean;
  direct?: boolean;
  keepProposalVersion?: boolean;
  modernPrefix?: boolean;
  processing?: HistoryMappings;
  explicitCurrentAccess?: boolean;
  supersedePrior?: boolean;
  fromLog?: boolean;
  bookedAt?: number;
  reviewAt?: number;
  fields?: Record<string, unknown>;
  changeRegistry?: CampaignRegistryChange;
} = {}) {
  const seeded: { registry?: CampaignRegistry } = {};
  const explicitAccess: HistoryMappings = (setup) => ({
    ...setup, forms: setup.forms.map((form) => ({ ...form, shared: false, teamIds: [seeded.registry!.sourceTeamId] })),
  });
  const history = await heldBookingHistory({
    fromLog, bookedAt, reviewAt,
    fields: { ...reviewedCampaignSource, ...(legacy ? { submission_id: "sub_sync" } : {}), ...fields },
    history: { legacy, direct, keepProposalVersion, modernPrefix, processing,
      current: explicitCurrentAccess ? explicitAccess : undefined,
      superseding: supersedePrior ? explicitAccess : undefined,
      prior: async (setup, h) => {
      const teamIds = await h.t.run(async (ctx) => {
        if (legacy) {
          const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
          await ctx.db.patch("calvanaConnections", h.connectionId, {
            catalog: {
              ...conn.catalog,
              calendars: conn.catalog.calendars.map((calendar) => ({ ...calendar, health: "operational" })),
              forms: conn.catalog.forms.map((form) => ({
                ...form, questions: form.questions.map((question) => ({ ...question, contact: "none" })),
              })),
            },
          });
        }
        const registry = await seedCampaignRegistry(ctx, h, currentAllows && !explicitCurrentAccess);
        seeded.registry = registry;
        const otherTeam = await testLeadGenTeam(ctx, h.tenantId);
        await ctx.db.patch("attributionTeams", otherTeam, { createdAt: registry.at, updatedAt: registry.at });
        await changeRegistry?.(ctx, registry, h);
        return originalAllows ? [otherTeam, registry.sourceTeamId] : [otherTeam];
      });
      return {
        ...setup, hosts: missingOriginalCloser ? [] : setup.hosts,
        calendars: missingOriginalCalendar ? [] : setup.calendars,
        forms: setup.forms.map((form) => ({ ...form, shared: false, teamIds })),
      };
    } },
  });
  if (!seeded.registry) throw new Error("Expected the campaign registry to be saved before the booking");
  stubHistoryCheck(history.terminal, history.created, history.later);
  const { h, original } = history;
  const lookup = () => h.admin.action(api.calvana.bookingCheck.lookup, {
    id: original.id, reviewOriginals: true, reviewRouteGaps: true, reviewTrackedOriginals: true,
  });
  const apply = (key: string) => h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key });
  return { ...history, registry: seeded.registry, lookup, apply };
}

type CampaignHistory = Awaited<ReturnType<typeof heldCampaignBookingHistory>>;

async function legacyCampaignResponses({ h, original, terminal, created, later }: CampaignHistory) {
  const { catalog } = (await h.connection())!;
  const [form] = catalog.forms;
  const [calendar] = catalog.calendars;
  const details = {
    submission: {
      id: original.submission_id, object: "submission", status: "booked",
      booking_id: original.id, form: original.form, prospect: original.prospect, routed_calendar: original.calendar,
      setter: original.setter, channel: original.channel, url_params: original.url_params,
      answers: original.answers, qualified: null, score_percent: null, resume_url: null, user_agent: null,
      page_url: "https://example.com/private-submission-page",
      created_at: original.created_at, completed_at: original.booked_at, updated_at: original.updated_at,
    },
    form: {
      id: form.id, object: "form", kind: "routing", name: form.name, live: form.live,
      created_at: form.updatedAt, updated_at: form.updatedAt,
      calendar_ids: form.calendars, booking_link: "https://calvana.com/book/fixture/private-form-link",
      questions: form.questions.map(({ contact, ...question }) => ({
        ...question, contact_field: contact, prefill_key: "instagram",
      })),
    },
    calendar: {
      id: calendar.id, object: "calendar", name: calendar.name, description: "",
      active: calendar.active, duration_minutes: calendar.duration, created_at: form.updatedAt,
      buffer_before_minutes: 0, buffer_after_minutes: 0, minimum_notice_minutes: 0,
      booking_window_days: 30, host_assignment: "round_robin",
      form_id: form.id, health: { state: calendar.health, reason: "" },
      hosts: catalog.members.filter(({ id }) => calendar.hosts.includes(id))
        .map(({ id, name, email }) => ({ member: { id, name, email }, cap: 1 })),
    },
  };
  const paths = {
    submission: `/v1/submissions/${details.submission.id}`,
    form: `/v1/forms/${details.form.id}`,
    calendar: `/v1/calendars/${details.calendar.id}`,
  };
  const history = historyResponses(terminal, [created, ...later]);
  const respond = (url: URL) => {
    for (const kind of ["submission", "form", "calendar"] as const) {
      if (url.pathname === paths[kind]) {
        expect(url.search).toBe("");
        return Response.json(details[kind]);
      }
    }
    return history(url);
  };
  return { details, paths, respond };
}

function expectLegacyRouteOrder(fetch: ReturnType<typeof stubCalvana>, paths: Awaited<ReturnType<typeof legacyCampaignResponses>>["paths"], id: string) {
  const calls = fetch.mock.calls.map(([url]) => new URL(url));
  const lastSchedule = calls.findLastIndex(({ pathname }) => pathname === "/v1/bookings");
  const lastLog = calls.findLastIndex((url) => url.pathname === "/v1/events" && !url.searchParams.has("cursor"));
  const finalBooking = calls.findLastIndex(({ pathname }) => pathname === `/v1/bookings/${id}`);
  expect(lastSchedule).toBeGreaterThanOrEqual(0);
  expect(finalBooking).toBeGreaterThan(lastSchedule);
  expect(calls.filter(({ pathname }) => Object.values(paths).includes(pathname)).map(({ pathname }) => pathname).sort())
    .toEqual(Object.values(paths).sort());
  for (const path of Object.values(paths)) {
    const read = calls.findIndex(({ pathname }) => pathname === path);
    expect(read).toBeGreaterThan(Math.max(lastSchedule, lastLog));
    expect(read).toBeLessThan(finalBooking);
  }
  expect(calls.at(-1)).toMatchObject({ pathname: "/v1/events" });
  expect(calls.at(-1)?.searchParams.get("cursor")).toBe("history-end");
}

function expectPrivateLegacyRoute(value: unknown) {
  const output = JSON.stringify(value);
  expect(output).not.toMatch(/sub_sync|frm_private_reattachment|cal_private_redirect|pro_private_redirect|private-submission-page|private-form-link|private-team-source|private-dm-medium|private-campaign|private-edited-utm|mem_campaign_setter|reviewedSourceDigest|campaignReview|bookingSetupId|reviewSetupId/);
}

const bookingTimeExclusionNote = "The earlier setup was approved while Calendly was selected. It excluded the campaign team when this call was booked. The team has access to the form now. This import adds no DM credit and leaves access to the form unchanged.";

it.each([
  { assignment: "a fixed program", direct: false, keepProposalVersion: false, program: "Sales", note: /record.*closer/i, currentAllows: false },
  { assignment: "explicit single-host Direct", direct: true, keepProposalVersion: true, program: "Direct · unassigned", note: /record.*program/i, currentAllows: false },
  { assignment: "a fixed program with current access", direct: false, keepProposalVersion: false, program: "Sales", note: /record.*closer/i, currentAllows: true },
  { assignment: "explicit single-host Direct with current access", direct: true, keepProposalVersion: true, program: "Direct · unassigned", note: /record.*program/i, currentAllows: true },
])("imports a signed legacy campaign into $assignment", async ({ direct, keepProposalVersion, program, note, currentAllows }) => {
  const campaign = await heldCampaignBookingHistory({
    legacy: true, direct, keepProposalVersion, missingOriginalCloser: !direct, missingOriginalCalendar: direct, currentAllows,
    explicitCurrentAccess: currentAllows && direct,
  });
  const { h, original, qualified, registry, lookup, apply, created } = campaign;
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const before = await recoveryState(h);
  const connection = await h.connection();
  if (currentAllows) expect(connection?.mappings?.forms[0]).toMatchObject(
    direct ? { shared: false, teamIds: [registry.sourceTeamId] } : { shared: true },
  );
  const originalRow = before.receipts.find(({ eventId }) => eventId === created.id)!;
  expect(originalRow).toMatchObject({ fromLog: false, state: "held" });
  expect(originalRow.proposal?.setupVersion).toBe(keepProposalVersion ? 2 : undefined);
  const olderClient = stubCalvana(respond);
  const previous = await lookupOriginalRoute(h, original.id);
  expect(previous.history.eventCheck?.verified).toBe(true);
  expect(previous.recovery).toBeUndefined();
  expect(previous.recoveryIssue).toMatch(/reload/i);
  expect(olderClient.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  const preview = stubCalvana(respond);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({
    target: "qualified", dealId: qualified.opportunityId, key: expect.any(String),
    original: { currentAssignment: true },
  });
  const notes = checked.recovery!.original!.assignmentNotes!.join(" ");
  expect(notes).toMatch(/signed booking/i);
  expect(notes).toMatch(/no DM credit/i);
  expect(notes).toMatch(note);
  if (currentAllows) expect(notes).toContain(bookingTimeExclusionNote);
  expectPrivateLegacyRoute(checked);
  expectLegacyRouteOrder(preview, paths, original.id);
  expect(await recoveryState(h)).toEqual(before);

  const confirmation = stubCalvana(respond);
  const applied = await apply(checked.recovery!.key);
  expect(applied, applied.issue).toMatchObject({ imported: true, meetingId: expect.any(String) });
  expectLegacyRouteOrder(confirmation, paths, original.id);
  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{
    _id: applied.meetingId, opportunityId: qualified.opportunityId, calvanaBookingId: original.id,
    assignedCloserId: h.closerId, bookingProgramMappingStatus: direct ? "direct" : "mapped",
    scheduledAt: Date.parse(original.start_at), attributionResolution: "none",
  }]);
  expect(after.meetings[0].bookingProgramId).toBe(direct ? undefined : h.programId);
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.deals[0].utmParams).toBeUndefined();
  expect(before.credits).toContainEqual(expect.objectContaining({
    role: "setter", opportunityId: qualified.opportunityId,
    source: expect.objectContaining({ kind: "slack_qualification", slackUserId: "U1" }),
  }));
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    opportunityId: qualified.opportunityId, meetingId: applied.meetingId, role: "closer",
    teamMemberId: registry.teamMemberId, source: { kind: "booking_closer", userId: h.closerId },
  })]);
  expect(after.outgoingJobs).toEqual(before.outgoingJobs);
  expect(after.commands).toEqual(before.commands);
  expect(await h.connection()).toEqual(connection);
  const originalCursor = after.objects.find(({ subjectId }) => subjectId === original.id)!;
  expect(originalCursor).toMatchObject({ meetingId: applied.meetingId, reviewedSourceDigest: expect.stringMatching(/^[0-9a-f]{64}$/) });
  if (currentAllows) {
    const [bookingSetup, reviewSetup] = await h.t.run(({ db }) => db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup"))
      .take(3));
    expect(bookingSetup).toMatchObject({ version: 1, selected: "calendly", userId: h.adminId });
    expect(reviewSetup).toMatchObject({ version: 3, selected: "calvana", userId: h.adminId });
    expect(originalCursor.campaignReview).toEqual({
      kind: "excludedAtBooking", receiptId: originalRow._id, bookingSetupId: bookingSetup._id,
      reviewSetupId: reviewSetup._id, evidence: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(after.receipts.find(({ _id }) => _id === originalRow._id)).toMatchObject({
      type: "booking.created", fromLog: false, state: "applied", meetingId: applied.meetingId,
      reviewedBy: h.adminId, reviewedAt: now, proposal: originalRow.proposal,
    });
    expect(after.receipts.every(({ body }) => body === undefined)).toBe(true);
    expect(JSON.stringify(after.objects)).not.toMatch(/private-team-source|private-dm-medium|private-campaign|mem_campaign_setter/);
  } else {
    expect(originalCursor.campaignReview).toBeUndefined();
  }
  const linked = await lookup();
  expect(linked.linked).toMatchObject({ id: applied.meetingId, sameSlot: true, program, acquisition: "No DM credit on this call" });
  expectPrivateLegacyRoute(linked);
  const report = await h.admin.query(api.operations.phoneSales.listPhoneSalesMeetings, {
    paginationOpts: { cursor: null, numItems: 1 },
  });
  expect(report.page).toMatchObject([{
    meetingId: applied.meetingId, attributionResolution: "none",
    attributionTeamName: null, dmCloserName: null, slackUserId: "U1",
  }]);
  expectPrivateLegacyRoute(report);
  await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: false });
  expect(await recoveryState(h)).toEqual(after);
  if (currentAllows && !direct) await checkLegacyCampaignRepeat(campaign, originalRow._id);
});

async function checkLegacyCampaignRepeat({ h, original, registry }: CampaignHistory, receiptId: Id<"calvanaReceipts">) {
  const repeat = {
    ...original, id: "bkg_repeat", submission_id: "sub_repeat",
    booked_at: iso(now), updated_at: iso(now), start_at: iso(now + 48 * hour), end_at: iso(now + 49 * hour),
  };
  const delivery = bookingHistoryEvent(15, "booking.created", repeat, null);
  const before = await recoveryState(h);
  await h.receive({ ...delivery, test: true });
  expect(await recoveryState(h)).toEqual(before);
  await h.receive(delivery);
  await h.process((await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!._id);
  const after = await recoveryState(h);
  const repeats = after.meetings.filter(({ calvanaBookingId }) => calvanaBookingId === repeat.id);
  expect(repeats).toMatchObject([{
    scheduledAt: Date.parse(repeat.start_at), assignedCloserId: h.closerId, attributionResolution: "none",
  }]);
  const [meeting] = repeats;
  expect(meeting.utmParams).toBeUndefined();
  expect(after.deals.every(({ utmParams }) => utmParams === undefined)).toBe(true);
  expect(after.credits.filter(({ source }) => source.kind === "booking_utm")).toEqual([]);
  expect(after.objects.find(({ subjectId }) => subjectId === repeat.id)).toMatchObject({
    meetingId: meeting._id, campaignReview: { kind: "possibleCarryover", receiptId },
  });
  await expect(h.admin.query(api.operations.unmappedUtms.listRecentUnmappedUtms, {})).resolves.toEqual([]);

  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe(`/v1/bookings/${repeat.id}`);
    return Response.json(repeat);
  });
  const lookup = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: repeat.id });
  const linked = await lookup();
  const warning = expect.stringMatching(/campaign.*earlier reviewed booking/i);
  expect(linked).toMatchObject({
    history: { origin: "Signed booking", held: 0, pending: 0, applied: 1 },
    linked: { id: meeting._id, sameSlot: true, acquisition: "DM credit pending review" },
    warnings: expect.arrayContaining([warning]),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expectPrivateLegacyRoute(linked);
  expect(JSON.stringify(linked)).not.toContain(receiptId);

  fetch.mockReturnValueOnce(Response.json({
    ...repeat, start_at: iso(now + 50 * hour), end_at: iso(now + 51 * hour),
  }));
  const drift = await lookup();
  expect(drift.linked).toMatchObject({ sameSlot: false, acquisition: "Credit could not be verified" });
  expect(drift.warnings).not.toEqual(expect.arrayContaining([warning]));

  await h.receive(bookingHistoryEvent(16, "booking.updated", repeat, null));
  const pending = await lookup();
  expect(pending).toMatchObject({
    history: { held: 0, pending: 1, applied: 1 },
    linked: { id: meeting._id, sameSlot: true, acquisition: "DM credit pending review" },
    warnings: expect.arrayContaining([warning, expect.stringMatching(/updates are still processing/i)]),
  });
  expectPrivateLegacyRoute(pending);

  // A recorded award takes priority over the outstanding comparison marker.
  const creditFields = {
    tenantId: h.tenantId, opportunityId: meeting.opportunityId, meetingId: meeting._id, meetingScheduledAt: meeting.scheduledAt,
    attributedAt: meeting.createdAt, createdAt: now,
  };
  await h.t.run(({ db }) => db.insert("dealAttributions", {
    ...creditFields, role: "dm_team", teamId: registry.sourceTeamId, source: { kind: "booking_utm" },
  }));
  const credited = await lookup();
  expect(credited.linked?.acquisition).toBe("DM credit recorded on this call");
  expect(credited.warnings).not.toEqual(expect.arrayContaining([warning]));
  expectPrivateLegacyRoute(credited);

  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 32; i++) await db.insert("dealAttributions", {
      ...creditFields, role: "closer", teamMemberId: registry.teamMemberId,
      source: { kind: "booking_closer", userId: h.closerId },
    });
  });
  const capped = await lookup();
  expect(capped.linked?.acquisition).toBe("Credit could not be verified");
  expect(capped.warnings).not.toEqual(expect.arrayContaining([warning]));
  expectPrivateLegacyRoute(capped);
}

const legacyRouteCeiling = Date.parse("2026-12-21T04:02:00Z");

it.each([
  { description: "an unmapped calendar that now has a fixed program", setup: { missingOriginalCalendar: true, direct: false },
    issue: /program|Direct/i },
  { description: "a modern setup within the earlier prefix", setup: { modernPrefix: true }, issue: /setup|route/i },
  { description: "a booking at the legacy ceiling", setup: { bookedAt: legacyRouteCeiling, reviewAt: legacyRouteCeiling + 5 * hour },
    issue: /setup|route|calendar/i },
  { description: "a creation seen only in the event log", setup: { fromLog: true }, issue: /signed/i },
])("does not use a legacy campaign route with $description", async ({ setup, issue }) => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true, ...setup });
  const { h, lookup } = campaign;
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(issue);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expectPrivateLegacyRoute(checked);
  expect(await recoveryState(h)).toEqual(before);
});

it.each([
  { description: "a partial pool without a proposal version", keepProposalVersion: false, omitRoutes: false },
  { description: "a partial pool with a proposal version", keepProposalVersion: true, omitRoutes: false },
  { description: "an absent route snapshot after the legacy ceiling", keepProposalVersion: true, omitRoutes: true },
])("holds a contradictory modern processing setup with $description", async ({ keepProposalVersion, omitRoutes }) => {
  const campaign = await heldCampaignBookingHistory({
    legacy: true, keepProposalVersion, missingOriginalCloser: true, processing: (setup) => setup,
    ...(omitRoutes ? { bookedAt: legacyRouteCeiling - hour, reviewAt: legacyRouteCeiling + 4 * hour } : {}),
  });
  const { h, created, lookup } = campaign;
  await h.t.run(async ({ db }) => {
    const processing = await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", 3))
      .unique();
    expect(processing?.routes?.calendars).toHaveLength(1);
    if (omitRoutes) expect(processing?._creationTime).toBeGreaterThan(legacyRouteCeiling);
    await db.patch("bookingProviderChanges", processing!._id, {
      routes: omitRoutes ? undefined : { ...processing!.routes!, calendars: [] },
    });
  });
  const before = await recoveryState(h);
  expect(before.receipts.find(({ eventId }) => eventId === created.id)?.proposal?.setupVersion).toBe(keepProposalVersion ? 3 : undefined);
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(/setup|host|calendar/i);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expect(await recoveryState(h)).toEqual(before);
});

it("accepts a known legacy proposal with an unrelated intervening setup and a fresh current approval", async () => {
  const campaign = await heldCampaignBookingHistory({
    legacy: true, keepProposalVersion: true, missingOriginalCloser: true,
  });
  const { h, lookup } = campaign;
  const { mappings } = (await h.connection())!;
  await h.t.run(async ({ db }) => {
    const intervening = await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", 3))
      .unique();
    await db.patch("bookingProviderChanges", intervening!._id, {
      routes: { ...intervening!.routes!, calendars: [] },
    });
  });
  vi.setSystemTime(now - 60_000);
  await saveHistorySetup(h, mappings!, 3);
  vi.setSystemTime(now);
  const { respond } = await legacyCampaignResponses(campaign);
  stubCalvana(respond);
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ key: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
});

it("holds a legacy campaign when the current approved form edge repeats another destination", async () => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, original } = campaign;
  const { catalog, mappings } = (await h.connection())!;
  const spareIds = ["cal_spare_first", "cal_spare_second"];
  const [calendar] = catalog.calendars;
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: {
      ...catalog,
      calendars: [...catalog.calendars, ...spareIds.map((id) => ({ ...calendar, id }))],
      forms: catalog.forms.map((f) => ({ ...f, calendars: [...f.calendars, ...spareIds] })),
    },
  }));
  vi.setSystemTime(now + 60_000);
  await saveHistorySetup(h, {
    ...mappings!, calendars: [...mappings!.calendars, ...spareIds.map((calendarId) => ({ calendarId, programId: h.programId }))],
  }, 3);
  await h.t.run(async ({ db }) => {
    const latest = await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", 4))
      .unique();
    const [form] = latest!.routes!.forms;
    expect(form.calendars).toEqual([original.calendar.id, ...spareIds]);
    await db.patch("bookingProviderChanges", latest!._id, {
      routes: { ...latest!.routes!, forms: [{ ...form, calendars: [original.calendar.id, spareIds[0], spareIds[0]] }] },
    });
  });
  const before = await recoveryState(h);
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(/form|route/i);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expect(await recoveryState(h)).toEqual(before);
});

it("holds a campaign when the legacy setup was inserted after booking with a backdated timestamp", async () => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, original } = campaign;
  await h.t.run(async ({ db }) => {
    const prior = await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", 1))
      .unique();
    const { _id, _creationTime, ...saved } = prior!;
    expect(_creationTime).toBeLessThan(Date.parse(original.booked_at));
    await db.delete("bookingProviderChanges", _id);
    const id = await db.insert("bookingProviderChanges", saved);
    expect((await db.get("bookingProviderChanges", id))?._creationTime).toBeGreaterThan(Date.parse(original.booked_at));
  });
  const before = await recoveryState(h);
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(/setup|route|calendar/i);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expect(await recoveryState(h)).toEqual(before);
});

it.each([
  ["only the original audience", /only.*original.*DM credit/i, true, false],
  ["both audiences", /both.*DM credit/i, true, true],
] as const)("holds a legacy campaign that might receive credit under %s", async (_audience, issue, originalAllows, currentAllows) => {
  const campaign = await heldCampaignBookingHistory({
    legacy: true, missingOriginalCloser: true, originalAllows, currentAllows,
  });
  const { h, lookup } = campaign;
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(issue);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expectPrivateLegacyRoute(checked);
  expect(await recoveryState(h)).toEqual(before);
});

it("uses the last approved legacy campaign audience before booking", async () => {
  const campaign = await heldCampaignBookingHistory({
    legacy: true, missingOriginalCloser: true, currentAllows: true, supersedePrior: true,
  });
  const { h, original, registry, lookup } = campaign;
  const { respond, paths } = await legacyCampaignResponses(campaign);
  const fetch = stubCalvana(respond);
  const prior = await h.t.run(({ db }) => db.query("bookingProviderChanges")
    .withIndex("by_tenantId_and_reason_and_changedAt", (q) => q.eq("tenantId", h.tenantId)
      .eq("reason", "setup").lt("changedAt", Date.parse(original.booked_at))).take(2));
  expect(prior.map(({ mappings }) => mappings!.forms[0].teamIds.includes(registry.sourceTeamId))).toEqual([false, true]);
  expect(prior[1]._creationTime).toBeLessThan(Date.parse(original.booked_at));
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(/both.*DM credit/i);
  expect(fetch.mock.calls.some(([url]) => Object.values(paths).includes(new URL(url).pathname))).toBe(false);
  expectPrivateLegacyRoute(checked);
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["current exclusion", "original eligibility", "a premarked hold"] as const)(
  "rejects prior legacy campaign consent after %s", async (change) => {
    const campaign = await heldCampaignBookingHistory({
      legacy: true, missingOriginalCloser: true, currentAllows: true, explicitCurrentAccess: change === "current exclusion",
    });
    const { h, original, registry, lookup, apply } = campaign;
    const { respond } = await legacyCampaignResponses(campaign);
    stubCalvana(respond);
    const approved = await lookup();
    expect(approved.recovery, approved.recoveryIssue).toMatchObject({
      key: expect.any(String), original: { assignmentNotes: expect.arrayContaining([expect.stringContaining(bookingTimeExclusionNote)]) },
    });

    if (change === "current exclusion") {
      const { mappings } = (await h.connection())!;
      await saveHistorySetup(h, {
        ...mappings!, forms: mappings!.forms.map((form) => ({ ...form, shared: true, teamIds: [] })),
      }, 3);
    } else if (change === "original eligibility") {
      await h.t.run(async ({ db }) => {
        const setup = (await db.query("bookingProviderChanges")
          .withIndex("by_tenantId_and_reason_and_version", (q) => q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", 1))
          .unique())!;
        const mappings = setup.mappings!;
        await db.patch("bookingProviderChanges", setup._id, {
          mappings: { ...mappings, forms: mappings.forms.map((form) => ({
            ...form, teamIds: [...form.teamIds, registry.sourceTeamId],
          })) },
        });
      });
    } else {
      const { receipts, objects } = await h.state();
      const receiptId = receipts.find(({ type }) => type === "booking.created")!._id;
      const cursor = objects.find(({ subjectId }) => subjectId === original.id)!;
      await h.t.run(({ db }) => db.patch("calvanaObjects", cursor._id, { campaignReview: { kind: "possibleCarryover", receiptId } }));
    }

    const before = await recoveryState(h);
    const result = await apply(approved.recovery!.key);
    expect(result).toMatchObject({ imported: false, issue: expect.any(String) });
    expectPrivateLegacyRoute(result);
    expect(await recoveryState(h)).toEqual(before);
    const checked = await lookup();
    if (change === "current exclusion") {
      expect(checked.recovery, checked.recoveryIssue).toMatchObject({
        key: expect.any(String), original: { assignmentNotes: expect.arrayContaining([expect.stringMatching(/neither.*settings/i)]) },
      });
      expect(checked.recovery!.key).not.toBe(approved.recovery!.key);
    } else {
      expect(checked.recovery).toBeUndefined();
      if (change === "original eligibility") expect(checked.recoveryIssue).toMatch(/both.*DM credit/i);
      else expect(checked.history.eventCheck?.verified).toBe(false);
    }
  },
);

it.each([
  { description: "a different routed calendar", kind: "submission", patch: { routed_calendar: { id: "cal_private_redirect" } } },
  { description: "a different prospect", kind: "submission", patch: { prospect: { id: "pro_private_redirect" } } },
  { description: "different campaign parameters", kind: "submission", patch: {
    url_params: { ...reviewedCampaignParams, utm_campaign: "private-edited-utm" },
  } },
  { description: "a standalone form", kind: "form", patch: { kind: "standalone" } },
  { description: "a changed form version", kind: "form", patch: { updated_at: iso(now) } },
  { description: "missing calendar health", kind: "calendar", patch: { health: null } },
  { description: "degraded calendar health", kind: "calendar", patch: { health: { state: "degraded", reason: "private health diagnostic" } } },
  { description: "an oversized form response", kind: "form", patch: { name: "x".repeat(1024 * 1024) } },
] as const)("withholds legacy consent for $description during lookup and apply", async ({ kind, patch }) => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, apply } = campaign;
  const { details, respond, paths } = await legacyCampaignResponses(campaign);
  const before = await recoveryState(h);
  const blockedResponse = (url: URL) => url.pathname === paths[kind]
    ? Response.json({ ...details[kind], ...patch }) : respond(url);
  stubCalvana(blockedResponse);
  const blocked = await lookup();
  expect(blocked.history.eventCheck?.verified).toBe(true);
  expect(blocked.recovery).toBeUndefined();
  expect(blocked.recoveryIssue).toMatch(new RegExp(kind, "i"));
  expectPrivateLegacyRoute(blocked);
  expect(JSON.stringify(blocked)).not.toContain("private health diagnostic");
  expect(await recoveryState(h)).toEqual(before);

  stubCalvana(respond);
  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({ key: expect.any(String) });
  stubCalvana(blockedResponse);
  const result = await apply(approved.recovery!.key);
  expect(result).toMatchObject({ imported: false, issue: expect.stringMatching(new RegExp(kind, "i")) });
  expectPrivateLegacyRoute(result);
  expect(JSON.stringify(result)).not.toContain("private health diagnostic");
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["lookup", "confirmation"] as const)("rechecks the admin if a submission read fails during legacy %s", async (step) => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, apply } = campaign;
  const { respond, paths, details } = await legacyCampaignResponses(campaign);
  stubCalvana(respond);
  const key = step === "confirmation" ? (await lookup()).recovery!.key : undefined;
  const before = await recoveryState(h);
  const started = deferred<void>();
  const response = deferred<Response>();
  stubCalvana((url) => {
    if (url.pathname !== paths.submission) return respond(url);
    started.resolve();
    return response.promise;
  });
  const checking = key ? apply(key) : lookup();
  try {
    expect(await Promise.race([started.promise, checking])).toBeUndefined();
    await h.t.run(({ db }) => db.patch("users", h.adminId, { isActive: false }));
  } finally {
    response.resolve(key ? Response.json({ ...details.submission, booking_id: "bkg_other" })
      : Response.json({ code: "insufficient_scope" }, { status: 403 }));
  }
  await expect(checking).rejects.toThrow(/inactive|permissions/i);
  expect(await recoveryState(h)).toEqual(before);
});

it("checks whether the legacy calendar was reattached after the final schedule page in lookup and apply", async () => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, apply, terminal } = campaign;
  const { details, respond, paths } = await legacyCampaignResponses(campaign);
  stubCalvana(respond);
  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({ key: expect.any(String) });
  const before = await recoveryState(h);

  const reattachDuringScan = () => {
    let finalPage = false;
    return stubCalvana((url) => {
      if (url.pathname === "/v1/bookings") {
        expect(url.searchParams.get("status")).toBe("scheduled");
        if (!url.searchParams.has("cursor")) return page([terminal], "next-schedule", true);
        expect(url.searchParams.get("cursor")).toBe("next-schedule");
        finalPage = true;
        return page();
      }
      if (url.pathname === paths.calendar)
        return Response.json({ ...details.calendar, form_id: finalPage ? "frm_private_reattachment" : details.calendar.form_id });
      return respond(url);
    });
  };
  const expectAfterLastPage = (fetch: ReturnType<typeof stubCalvana>) => {
    const urls = fetch.mock.calls.map(([url]) => new URL(url));
    const cursor = urls.findIndex((url) => url.pathname === "/v1/bookings" && url.searchParams.get("cursor") === "next-schedule");
    expect(cursor).toBeGreaterThan(0);
    for (const path of Object.values(paths)) expect(urls.findIndex(({ pathname }) => pathname === path)).toBeGreaterThan(cursor);
  };
  const preview = reattachDuringScan();
  const blocked = await lookup();
  expect(blocked.recovery).toBeUndefined();
  expect(blocked.recoveryIssue).toMatch(/calendar/i);
  expectPrivateLegacyRoute(blocked);
  expectAfterLastPage(preview);
  const confirmation = reattachDuringScan();
  const result = await apply(approved.recovery!.key);
  expect(result).toMatchObject({ imported: false, issue: expect.stringMatching(/calendar/i) });
  expectPrivateLegacyRoute(result);
  expectAfterLastPage(confirmation);
  expect(await recoveryState(h)).toEqual(before);
});

it("requires fresh legacy consent when the campaign registry changes during submission read", async () => {
  const campaign = await heldCampaignBookingHistory({ legacy: true, missingOriginalCloser: true });
  const { h, lookup, apply, registry } = campaign;
  const { respond, paths } = await legacyCampaignResponses(campaign);
  stubCalvana(respond);
  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({ key: expect.any(String) });
  const before = await recoveryState(h);
  const readingSubmission = deferred<void>();
  const releaseSubmission = deferred<void>();
  stubCalvana(async (url) => {
    if (url.pathname === paths.submission) {
      readingSubmission.resolve();
      await releaseSubmission.promise;
    }
    return respond(url);
  });
  const applying = apply(approved.recovery!.key);
  try {
    expect(await Promise.race([readingSubmission.promise, applying])).toBeUndefined();
    await h.t.run(async ({ db }) => {
      const teamMemberId = await db.insert("teamMembers", {
        tenantId: h.tenantId, displayName: "Relinked Campaign DM", createdAt: now, updatedAt: now,
      });
      await db.patch("dmClosers", registry.mediumId, { teamMemberId });
    });
  } finally {
    releaseSubmission.resolve();
  }
  await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.stringMatching(/changed|again/i) });
  expect(await recoveryState(h)).toEqual(before);
  stubCalvana(respond);
  const fresh = await lookup();
  expect(fresh.recovery, fresh.recoveryIssue).toMatchObject({ key: expect.any(String) });
  expect(fresh.recovery!.key).not.toBe(approved.recovery!.key);
  expect(fresh.recovery!.original!.assignmentNotes).toEqual(approved.recovery!.original!.assignmentNotes);
  const results = await Promise.all([apply(fresh.recovery!.key), apply(fresh.recovery!.key)]);
  expect(results.filter(({ imported }) => imported)).toMatchObject([{ meetingId: expect.any(String) }]);
  const after = await recoveryState(h);
  expect(after.meetings).toHaveLength(1);
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    role: "closer", teamMemberId: registry.teamMemberId, meetingId: after.meetings[0]._id,
  })]);
  expect(after.outgoingJobs).toEqual(before.outgoingJobs);
});

it("holds a reviewed campaign when the original form led to a calendar with no saved host list", async () => {
  const { h, lookup } = await heldCampaignBookingHistory({ missingOriginalCalendar: true });
  const before = await recoveryState(h);
  const result = await lookup();
  expect(result.history.eventCheck?.verified).toBe(true);
  expect(result.recovery).toBeUndefined();
  expect(result.recoveryIssue).toContain("The original setup doesn’t confirm this host on the booked calendar.");
  expect(await recoveryState(h)).toEqual(before);
});

it("imports the reviewed campaign when both audiences exclude its DM team and the client confirms the explanation", async () => {
  const { h, original, qualified, registry, lookup, apply } = await heldCampaignBookingHistory({ missingOriginalCloser: true });
  const before = await recoveryState(h);
  const connection = await h.connection();
  const closer = await h.t.run(({ db }) => db.get("users", h.closerId));
  const oldClient = await lookupOriginalRoute(h, original.id);
  expect(oldClient.history.eventCheck?.verified).toBe(true);
  expect(oldClient.recovery).toBeUndefined();
  expect(oldClient.recoveryIssue).toMatch(/reload/i);
  const trackedFlagAlone = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewTrackedOriginals: true });
  expect(trackedFlagAlone.recovery).toBeUndefined();

  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({
    target: "qualified", dealId: qualified.opportunityId, key: expect.any(String),
    original: { assignmentNotes: expect.arrayContaining([expect.stringMatching(/no DM credit/i)]) },
  });
  expect(await recoveryState(h)).toEqual(before);

  const applied = await apply(approved.recovery!.key);
  expect(applied, applied.issue).toMatchObject({ imported: true, meetingId: expect.any(String) });
  const after = await recoveryState(h);
  expect(before.credits).toContainEqual(expect.objectContaining({
    role: "setter", opportunityId: qualified.opportunityId,
    source: expect.objectContaining({ kind: "slack_qualification", slackUserId: "U1" }),
  }));
  expect(after.credits).toEqual([...before.credits, expect.objectContaining({
    role: "closer", opportunityId: qualified.opportunityId, meetingId: applied.meetingId,
    teamMemberId: registry.teamMemberId, source: { kind: "booking_closer", userId: h.closerId },
  })]);
  expect(after.meetings).toMatchObject([{
    _id: applied.meetingId, opportunityId: qualified.opportunityId, calvanaBookingId: original.id,
    assignedCloserId: h.closerId, attributionResolution: "none",
  }]);
  expect(after.meetings[0].utmParams).toBeUndefined();
  expect(after.deals[0].utmParams).toBeUndefined();
  expect(after.leads[0]).not.toHaveProperty("utmParams");
  expect(await h.connection()).toEqual(connection);
  expect(await h.t.run(({ db }) => db.get("users", h.closerId))).toEqual(closer);
  expect(after.receipts.map(({ state }) => state)).toEqual(["applied", "applied"]);
  expect(after.objects.find(({ subjectId }) => subjectId === original.id)).toMatchObject({
    meetingId: applied.meetingId, reviewedSourceDigest: expect.stringMatching(/\S/),
  });
  const linked = await lookup();
  expect(linked.linked).toMatchObject({ id: applied.meetingId, acquisition: "No DM credit on this call" });
  const report = await h.admin.query(api.operations.phoneSales.listPhoneSalesMeetings, {
    paginationOpts: { cursor: null, numItems: 1 },
  });
  expect(report.page).toMatchObject([{
    meetingId: applied.meetingId, attributionResolution: "none", attributionTeamName: null, dmCloserName: null, slackUserId: "U1",
  }]);
  await expect(h.admin.query(api.operations.unmappedUtms.listRecentUnmappedUtms, {})).resolves.toEqual([]);
  for (const value of [approved, linked, report, after.meetings, after.leads, after.deals]) {
    expect(JSON.stringify(value)).not.toMatch(/private-team-source|private-dm-medium|private-campaign|mem_campaign_setter|reviewedSourceDigest/);
  }
  expect(JSON.stringify(after.objects)).not.toMatch(/private-team-source|private-dm-medium|private-campaign|mem_campaign_setter/);

  // Exercise the real reviewed writer and the ordinary signed reader together.
  const repeat = {
    ...original, id: "bkg_repeat", submission_id: "sub_repeat",
    booked_at: iso(now), updated_at: iso(now), start_at: iso(now + 48 * hour), end_at: iso(now + 49 * hour),
  };
  const live = bookingHistoryEvent(15, "booking.created", repeat, null);
  await h.receive(live);
  await h.process((await h.state()).receipts.find((r) => r.eventId === live.id)!._id);
  const follow = await recoveryState(h);
  const call = follow.meetings.find((m) => m.calvanaBookingId === repeat.id);
  expect(call).toMatchObject({ attributionResolution: "none" });
  expect(call!.utmParams).toBeUndefined();
  expect(follow.credits.filter((r) => r.source.kind === "booking_utm")).toEqual([]);
  await expect(h.admin.query(api.operations.unmappedUtms.listRecentUnmappedUtms, {})).resolves.toEqual([]);
});

it.each([
  ["the original audience", /only.*original.*DM credit/i, true, false],
  ["the current audience", /only.*current.*DM credit/i, false, true],
  ["both audiences", /both.*DM credit/i, true, true],
] as const)("holds a campaign that may receive DM credit under %s", async (_audience, issue, originalAllows, currentAllows) => {
  const { h, lookup } = await heldCampaignBookingHistory({ originalAllows, currentAllows });
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(issue);
  expect(JSON.stringify(checked)).not.toContain(reviewedCampaignParams.utm_medium);
  expect(await recoveryState(h)).toEqual(before);
});

const campaignRegistryHolds = [
  ["inactive team", async ({ db }, { sourceTeamId }) => {
    await db.patch("attributionTeams", sourceTeamId, { isActive: false });
  }],
  ["inactive medium", async ({ db }, { mediumId }) => {
    await db.patch("dmClosers", mediumId, { isActive: false });
  }],
  ["inactive alias for the same source", async (ctx, { at }, h) => {
    const aliasId = await testLeadGenTeam(ctx, h.tenantId, "retired-campaign-team");
    await ctx.db.patch("attributionTeams", aliasId, {
      utmSource: reviewedCampaignParams.utm_source, normalizedUtmSource: reviewedCampaignParams.utm_source, isActive: false,
      createdAt: at, updatedAt: at,
    });
  }],
  ["second active medium", async (ctx, { at }, h) => {
    const teamId = await testLeadGenTeam(ctx, h.tenantId, "other-campaign-team");
    await ctx.db.patch("attributionTeams", teamId, { createdAt: at, updatedAt: at });
    await ctx.db.insert("dmClosers", {
      tenantId: h.tenantId, teamId, slug: "other-campaign-dm", displayName: "Other Campaign DM",
      utmMedium: reviewedCampaignParams.utm_medium, normalizedUtmMedium: reviewedCampaignParams.utm_medium,
      isActive: true, createdAt: at, updatedAt: at,
    });
  }],
  ["missing medium", async ({ db }, { mediumId }) => {
    await db.delete("dmClosers", mediumId);
  }],
  ["medium-only fallback", async ({ db }, { sourceTeamId }) => {
    await db.patch("attributionTeams", sourceTeamId, { utmSource: "moved-source", normalizedUtmSource: "moved-source" });
  }],
  ["medium linked to a different team", async (ctx, { mediumId, at }, h) => {
    const teamId = await testLeadGenTeam(ctx, h.tenantId, "other-campaign-team");
    await ctx.db.patch("attributionTeams", teamId, { createdAt: at, updatedAt: at });
    await ctx.db.patch("dmClosers", mediumId, { teamId });
  }],
  ["an oversized team registry", async ({ db }, { at }, { tenantId }) => {
    for (let i = 0; i < 63; i++) {
      const slug = `other-team-${i}`;
      await db.insert("attributionTeams", {
        tenantId, slug, displayName: slug, utmSource: slug, normalizedUtmSource: slug,
        isActive: false, createdAt: at, updatedAt: at,
      });
    }
  }],
  ["an oversized DM closer registry", async ({ db }, { at, sourceTeamId }, { tenantId }) => {
    for (let i = 0; i < 256; i++) {
      const slug = `other-dm-${i}`;
      await db.insert("dmClosers", {
        tenantId, teamId: sourceTeamId, slug, displayName: slug, utmMedium: slug, normalizedUtmMedium: slug,
        isActive: false, createdAt: at, updatedAt: at,
      });
    }
  }],
  ["no booking coverage migration marker", async ({ db }, _registry, h) => {
    await db.patch("tenants", h.tenantId, { bookingCoverageMigratedAt: undefined });
  }],
  ["booking coverage migrated on the booking timestamp", async ({ db }, { at }, h) => {
    await db.patch("tenants", h.tenantId, { bookingCoverageMigratedAt: at + 2 * hour });
  }],
  ["an unlinked sales closer", async ({ db }, _registry, h) => {
    await db.patch("users", h.closerId, { teamMemberId: undefined });
  }],
] satisfies [string, CampaignRegistryChange][];

it.each(campaignRegistryHolds)("holds a reviewed campaign with %s", async (_case, changeRegistry) => {
  const { h, lookup } = await heldCampaignBookingHistory({ changeRegistry });
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(true);
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toEqual(expect.any(String));
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["team updated", "medium updated", "other team created"] as const)(
  "holds a reviewed campaign when its registry has a postbooking change (%s)", async (change) => {
    const { h, registry, lookup } = await heldCampaignBookingHistory();
    await h.t.run(async (ctx) => {
      if (change === "team updated") {
        await ctx.db.patch("attributionTeams", registry.sourceTeamId, { updatedAt: now });
      } else if (change === "medium updated") {
        await ctx.db.patch("dmClosers", registry.mediumId, { updatedAt: now });
      } else {
        // The normal timestamp fields alone don't establish a historical registry.
        const teamId = await testLeadGenTeam(ctx, h.tenantId, "late-campaign-team");
        await ctx.db.patch("attributionTeams", teamId, { createdAt: registry.at, updatedAt: registry.at });
      }
    });
    const before = await recoveryState(h);
    const checked = await lookup();
    expect(checked.history.eventCheck?.verified).toBe(true);
    expect(checked.recovery).toBeUndefined();
    expect(checked.recoveryIssue).toEqual(expect.any(String));
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each([
  { description: "a noncanonical UTM key", fields: { url_params: { ...reviewedCampaignParams, " UTM_Medium ": reviewedCampaignParams.utm_medium } }, verified: true },
  { description: "an extra URL key hidden by the display parser", fields: { url_params: { ...reviewedCampaignParams, visitorID: "private-extra-value" } }, verified: true },
  { description: "an extra UTM content parameter", fields: { url_params: { ...reviewedCampaignParams, utm_content: "private-task-value" } }, verified: true },
  { description: "an invalid raw campaign value", fields: { url_params: { ...reviewedCampaignParams, utm_campaign: 123 } }, verified: false },
  { description: "no recorded setter", fields: { setter: null }, verified: true },
  { description: "no recorded channel", fields: { channel: null }, verified: true },
])("holds a reviewed campaign with $description", async ({ fields, verified }) => {
  const { h, lookup } = await heldCampaignBookingHistory({ fields });
  const before = await recoveryState(h);
  const checked = await lookup();
  expect(checked.history.eventCheck?.verified).toBe(verified);
  expect(checked.recovery).toBeUndefined();
  expect(JSON.stringify(checked)).not.toMatch(/private-extra-value|private-task-value/);
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["sales closer", "DM closer"] as const)("requires fresh campaign consent when the %s's member link changes during confirmation", async (role) => {
  const { h, terminal, created, later, registry, lookup, apply } = await heldCampaignBookingHistory();
  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({ key: expect.any(String) });
  const readingTail = deferred<void>();
  const releaseTail = deferred<void>();
  const respond = historyResponses(terminal, [created, ...later]);
  stubCalvana(async (url) => {
    if (url.pathname === "/v1/events" && url.searchParams.has("cursor")) {
      readingTail.resolve();
      await releaseTail.promise;
    }
    return respond(url);
  });
  const applying = apply(approved.recovery!.key);
  let before;
  try {
    expect(await Promise.race([readingTail.promise, applying])).toBeUndefined();
    await h.t.run(async ({ db }) => {
      const teamMemberId = await db.insert("teamMembers", {
        tenantId: h.tenantId, displayName: "Relinked Closer", createdAt: now, updatedAt: now,
      });
      if (role === "sales closer") await db.patch("users", h.closerId, { teamMemberId });
      else await db.patch("dmClosers", registry.mediumId, { teamMemberId });
    });
    before = await recoveryState(h);
  } finally {
    releaseTail.resolve();
  }
  await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
  const fresh = await lookup();
  expect(fresh.recovery, fresh.recoveryIssue).toMatchObject({ key: expect.any(String) });
  expect(fresh.recovery!.key).not.toBe(approved.recovery!.key);
  expect(fresh.recovery!.original!.assignmentNotes).toEqual(approved.recovery!.original!.assignmentNotes);
});

it.each([false, true])("rolls back the private comparison when the closer credit loses its member link (legacy campaign with current access %s)", async (currentAllows) => {
  const campaign = await heldCampaignBookingHistory({ legacy: currentAllows, missingOriginalCloser: currentAllows, currentAllows });
  const { h, lookup, apply } = campaign;
  if (currentAllows) stubCalvana((await legacyCampaignResponses(campaign)).respond);
  const before = await recoveryState(h);
  const approved = await lookup();
  expect(approved.recovery, approved.recoveryIssue).toBeDefined();
  const writer = await import("./apply");
  const applySlot = writer.applySlot;
  const spy = vi.spyOn(writer, "applySlot").mockImplementation(async (...args) => {
    const result = await applySlot(...args);
    if (args[4].type === "booking.created") {
      const db = args[0].db;
      const row = (await db.query("dealAttributions").take(8)).find((r) => r.role === "closer")!;
      await db.patch("dealAttributions", row._id, { teamMemberId: undefined });
    }
    return result;
  });
  try {
    await expect(apply(approved.recovery!.key)).resolves.toMatchObject({
      imported: false, issue: expect.stringMatching(/changed/i),
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await recoveryState(h)).toEqual(before);
  } finally {
    spy.mockRestore();
  }
});

async function seedHistoricalCloserCalls(h: Fixture, count = 575) {
  const { tenantId } = h;
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < count; i++) {
      const at = now - day - i * 2 * hour;
      const leadId = await db.insert("leads", {
        tenantId, status: "active", firstSeenAt: at, updatedAt: at, ...qualifiedLifecycle(at),
      });
      const opportunityId = await db.insert("opportunities", {
        tenantId, leadId, source: "calendly", stage: "booked", outcome: "open", createdAt: at, updatedAt: at,
      });
      await db.insert("meetings", {
        tenantId, opportunityId, assignedCloserId: h.closerId, status: "scheduled", bookingProvider: "calendly",
        scheduledAt: at, durationMinutes: 60, createdAt: at,
      });
    }
  });
}

it("imports a reviewed campaign with 575 older disjoint calls for the assigned closer", async () => {
  const { h, original, lookup, apply } = await heldCampaignBookingHistory();
  await seedHistoricalCloserCalls(h);
  const checked = await lookup();
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ key: expect.any(String) });
  await expect(apply(checked.recovery!.key)).resolves.toMatchObject({ imported: true });
  expect((await lookup()).linked).toMatchObject({ at: Date.parse(original.start_at), sameSlot: true });
});

it("keeps the call held if the closer’s scheduled history still exceeds the bounded scan", async () => {
  const { h, lookup } = await heldCampaignBookingHistory();
  await seedHistoricalCloserCalls(h, 1025);
  const checked = await lookup();
  expect(checked.recovery).toBeUndefined();
  expect(checked.recoveryIssue).toMatch(/full schedule for overlap/);
});

it("imports a reviewed schedule copy with 575 older disjoint calls for the assigned closer", async () => {
  const h = await recoveryFixture();
  const remote = await reviewedBooking(h);
  await captureBeforeBooking(h, remote);
  await observeBooking(h, remote);
  await seedHistoricalCloserCalls(h);
  stubReviewedBooking(() => remote);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ key: expect.any(String) });
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: remote.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: true });
});

it.each(["same closer label", "different member for the closer", "fixed program replaced with Direct"] as const)(
  "holds an otherwise verified original with %s in its booking setup", async (conflict) => {
    const direct = conflict === "fixed program replaced with Direct";
    const { h, original, terminal, created, later } = await heldBookingHistory({ history: {
      direct,
      processing: direct ? (setup) => ({
        ...setup, calendars: [{ calendarId: booking.calendar.id, programId: null }],
      }) : undefined,
      prior: async (setup, h) => {
        if (direct) return setup;
        const { memberId } = setup.hosts[0];
        const hosts = await h.t.run(async ({ db }) => {
          if (conflict === "same closer label") {
            const userId = await db.insert("users", {
              tenantId: h.tenantId, workosUserId: "user_former_closer", email: "former@example.com",
              fullName: "closer@example.com", role: "closer", isActive: true,
            });
            return [{ memberId, userId }];
          }
          const { catalog } = (await db.get("calvanaConnections", h.connectionId))!;
          const otherMemberId = "mem_former_closer";
          await db.patch("calvanaConnections", h.connectionId, { catalog: {
            ...catalog, members: [...catalog.members, { ...catalog.members[0], id: otherMemberId }],
          } });
          return [{ memberId: otherMemberId, userId: h.closerId }];
        });
        return { ...setup, hosts };
      },
    } });
    const before = await recoveryState(h);
    const saved = before.receipts.find(({ eventId }) => eventId === created.id)!.proposal;
    expect(saved).toMatchObject({
      afterCloser: conflict === "different member for the closer" ? "No closer mapped" : "closer@example.com",
      program: direct ? "Direct · unassigned" : "Sales",
    });
    stubHistoryCheck(terminal, created, later);
    const result = await lookupOriginalRoute(h, original.id);
    expect(result.history.eventCheck?.verified).toBe(true);
    expect(result.current).toMatchObject({ closer: "closer@example.com", program: saved!.program });
    expect(result.recovery).toBeUndefined();
    expect(result.recoveryIssue).toMatch(direct ? /program|direct/i : /host|closer|member/i);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it.each(["restored edges", "host excluded", "same-note team edit"] as const)("rechecks %s in the booking setup after the confirmation read", async (change) => {
  const teamEdit = change === "same-note team edit";
  const { h, original, terminal, created, later } = await heldBookingHistory({
    history: teamEdit ? audienceChangeSetup() : legacyOriginalSetup(),
  });
  stubHistoryCheck(terminal, created, later);
  const approved = await lookupOriginalRoute(h, original.id);
  expect(approved.recovery, approved.recoveryIssue).toMatchObject({ key: expect.any(String) });
  const approval = { id: original.id, key: approved.recovery!.key };
  const respond = historyResponses(terminal, [created, ...later]);
  const readingTail = deferred<void>();
  const releaseTail = deferred<void>();
  stubCalvana(async (url) => {
    if (url.pathname === "/v1/events" && url.searchParams.has("cursor")) {
      readingTail.resolve();
      await releaseTail.promise;
    }
    return respond(url);
  });
  const before = await recoveryState(h);
  const connection = await h.connection();
  const tenant = await h.t.run(({ db }) => db.get("tenants", h.tenantId));
  const applying = h.admin.action(api.calvana.bookingCheck.applyReviewed, approval);
  try {
    expect(await Promise.race([readingTail.promise, applying])).toBeUndefined();
    await h.t.run(async (ctx) => {
      const { db } = ctx;
      const setups = await db.query("bookingProviderChanges").withIndex("by_tenantId_and_reason_and_version", (q) =>
        q.eq("tenantId", h.tenantId).eq("reason", "setup")).take(2);
      const [prior, current] = setups;
      if (teamEdit) {
        const otherTeam = await testLeadGenTeam(ctx, h.tenantId, "team-b");
        const mappings = prior.mappings!;
        await db.patch("bookingProviderChanges", prior._id, {
          mappings: { ...mappings, forms: mappings.forms.map((f) => ({ ...f, teamIds: [otherTeam] })) },
        });
        return;
      }
      expect(prior.routes).toBeUndefined();
      const routes = current.routes!;
      await db.patch("bookingProviderChanges", prior._id, { routes: change === "restored edges" ? routes : {
        ...routes, calendars: [{ id: original.calendar.id, hosts: ["mem_other_history"] }],
      } });
    });
  } finally {
    releaseTail.resolve();
  }
  await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
  expect(await h.connection()).toEqual(connection);
  expect(await h.t.run(({ db }) => db.get("tenants", h.tenantId))).toEqual(tenant);
  const fresh = await lookupOriginalRoute(h, original.id);
  expect(fresh.history.eventCheck?.verified).toBe(true);
  if (change === "restored edges" || teamEdit) {
    expect(fresh.recovery, fresh.recoveryIssue).toMatchObject({ key: expect.any(String) });
    expect(fresh.recovery!.key).not.toBe(approval.key);
    if (teamEdit) expect(fresh.recovery!.original!.assignmentNotes).toEqual(approved.recovery!.original!.assignmentNotes);
  } else {
    expect(fresh.recovery).toBeUndefined();
    expect(fresh.recoveryIssue).toMatch(/host|route/i);
  }
});

it.each([
  "unknown delivery provenance", "nonpending event", "owner repair", "different hold reason",
  "unknown reason before a generic retry", "missing original host",
  "different display on a competing booking", "different display on a waiting booking",
  "conflicting older proposal", "unverified setter", "old schedule copy differs",
  "competing appointment", "older competing hold without a queue key",
] as const)("refuses reviewed original consent after %s", async (change) => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ copy: change === "old schedule copy differs" });
  stubHistoryCheck(terminal, created, later);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
  const { credits, receipts } = await recoveryState(h);
  const originalRow = receipts.find(({ eventId }) => eventId === created.id)!;
  const changeRow = receipts.find(({ eventId }) => eventId === later[0].id)!;
  await h.t.run(async ({ db }) => {
    switch (change) {
      case "unknown delivery provenance":
        await db.patch("calvanaReceipts", originalRow._id, { fromLog: undefined });
        break;
      case "nonpending event":
        await db.patch("calvanaReceipts", changeRow._id, { state: "ignored" });
        break;
      case "owner repair":
        await db.patch("calvanaReceipts", originalRow._id, { proposal: { ...originalRow.proposal!, requiresOwner: true } });
        await db.patch("users", h.adminId, { role: "tenant_master" });
        break;
      case "different hold reason":
        await db.patch("calvanaReceipts", originalRow._id, { reason: "The original scheduling task was already used or changed." });
        break;
      case "unknown reason before a generic retry":
        await db.patch("calvanaReceipts", originalRow._id, { reason: reviewPerson, reviewedBy: h.adminId, reviewedAt: now });
        break;
      case "missing original host":
        await db.patch("calvanaReceipts", originalRow._id, { proposal: { ...originalRow.proposal!, afterHost: undefined } });
        break;
      case "conflicting older proposal":
        await db.patch("calvanaReceipts", originalRow._id, {
          proposal: { ...originalRow.proposal!, after: Date.parse(movedBooking.start_at) },
        });
        break;
      case "unverified setter": {
        const setter = credits.find(({ role }) => role === "setter")!;
        if (setter.source.kind !== "slack_qualification") throw new Error("Missing original Slack qualification");
        await db.patch("dealAttributions", setter._id, { source: { ...setter.source, slackUserId: "U2" } });
        break;
      }
      case "old schedule copy differs": {
        const copy = receipts.find(({ baseline }) => baseline)!;
        await db.patch("calvanaReceipts", copy._id, { proposal: { ...copy.proposal!, after: Date.parse(movedBooking.start_at) } });
        break;
      }
    }
  });
  if (change === "competing appointment" || change === "different display on a competing booking") {
    const competing = {
      ...terminal, id: "bkg_competing_history", start_at: movedBooking.start_at, end_at: movedBooking.end_at,
      answers: change === "competing appointment" ? terminal.answers : [{ ...terminal.answers[0], text: "@other_handle" }],
      prospect: { ...terminal.prospect, id: "pro_competing_history", email: "other-history@example.org", phone: "+12025551001" },
    };
    stubCalvana(historyResponses(terminal, [created, ...later], { scheduled: [terminal, competing] }));
  }
  if (change === "older competing hold without a queue key" || change === "different display on a waiting booking") {
    const olderAt = iso(Date.parse(original.booked_at) - hour);
    const invitation = {
      ...original, id: "bkg_older_history", booked_at: olderAt, updated_at: olderAt,
      answers: change === "different display on a waiting booking" ? [{ ...original.answers[0], text: "@other_handle" }] : original.answers,
      prospect: { ...original.prospect, id: "pro_older_history", email: "older-history@example.org", phone: "+12025551001" },
    };
    const competing = bookingHistoryEvent(3, "booking.created", invitation, null);
    await h.receive(competing);
    const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === competing.id)!;
    await h.process(receipt._id);
    const held = (await h.state()).receipts.find(({ _id }) => _id === receipt._id);
    expect(held).toMatchObject({ state: "held" });
    expect(held?.identityKey).toBeUndefined();
  }
  const before = await recoveryState(h);
  const fresh = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(fresh.recovery).toBeUndefined();
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
});

it("binds approval to delivery provenance even when every provider event is unchanged", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  stubHistoryCheck(terminal, created, later);
  const lookup = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  const checked = await lookup();
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
  const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { fromLog: true }));
  const before = await recoveryState(h);
  const fresh = await lookup();
  expect(fresh.history.receipts).toContainEqual(expect.objectContaining({ id: receipt._id, delivery: "Seen in event log" }));
  expect(fresh.recovery, fresh.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
  expect(fresh.recovery!.key).not.toBe(checked.recovery!.key);
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, { id: original.id, key: checked.recovery!.key }))
    .resolves.toMatchObject({ imported: false, issue: expect.any(String) });
  expect(await recoveryState(h)).toEqual(before);
});

it("binds an original approval to the administrator, their permissions and the approved setup", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  stubHistoryCheck(terminal, created, later);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
  expect(checked.recovery, checked.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
  const approval = { id: original.id, key: checked.recovery!.key };
  await h.t.run(({ db }) => db.insert("users", {
    tenantId: h.tenantId, workosUserId: "other_history_admin", role: "tenant_admin", email: "other-history-admin@example.org", isActive: true,
  }));
  const otherAdmin = h.t.withIdentity({ subject: "other_history_admin", org_id: "org_test" });
  const before = await recoveryState(h);
  await expect(otherAdmin.action(api.calvana.bookingCheck.applyReviewed, approval)).resolves.toMatchObject({ imported: false });
  await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval)).rejects.toThrow(/permissions/i);
  await h.t.run(async ({ db }) => {
    await db.patch("users", h.adminId, { role: "tenant_admin" });
    await db.patch("calvanaConnections", h.connectionId, { approvedAt: now - hour });
  });
  await expect(h.admin.action(api.calvana.bookingCheck.applyReviewed, approval)).resolves.toMatchObject({ imported: false });
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["received change", "tail join", "different log event", "different final booking", "revoked permission"] as const)(
  "leaves the chain untouched when confirmation sees a %s", async (change) => {
    const { h, original, terminal, created, later } = await heldBookingHistory({ confirmationChanges: 1, copy: true });
    stubHistoryCheck(terminal, created, later);
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id, reviewOriginals: true });
    expect(checked.recovery, checked.recoveryIssue).toMatchObject({ target: "qualified", key: expect.any(String) });
    const approval = { id: original.id, key: checked.recovery!.key };
    const arrival = bookingHistoryEvent(12, "booking.host_joined", { ...terminal, updated_at: iso(now) }, null);
    const events = change === "different log event"
      ? [created, { ...later[0], id: "evt_new_log_id" }, ...later.slice(1)]
      : [created, ...later];
    const respond = historyResponses(terminal, events, { tail: change === "tail join" ? [arrival] : [] });
    const readingTail = deferred<void>();
    const releaseTail = deferred<void>();
    const pauseAtTail = change === "received change" || change === "revoked permission";
    let bookingReads = 0;
    stubCalvana(async (url) => {
      if (pauseAtTail && url.pathname === "/v1/events" && url.searchParams.has("cursor")) {
        readingTail.resolve();
        await releaseTail.promise;
      }
      if (change === "different final booking" && url.pathname === `/v1/bookings/${original.id}` && ++bookingReads > 1)
        return Response.json({ ...terminal, prospect: { ...terminal.prospect, email: "changed-history@example.org" } });
      return respond(url);
    });
    let before = await recoveryState(h);
    const applying = h.admin.action(api.calvana.bookingCheck.applyReviewed, approval);
    try {
      if (pauseAtTail) {
        expect(await Promise.race([readingTail.promise, applying])).toBeUndefined();
        if (change === "received change") await h.receive(arrival);
        else await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "closer" }));
        before = await recoveryState(h);
      }
    } finally {
      releaseTail.resolve();
    }
    if (change === "revoked permission") await expect(applying).rejects.toThrow(/permissions/i);
    else await expect(applying).resolves.toMatchObject({ imported: false, issue: expect.any(String) });
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("holds more than four changes even if the chain and upcoming slot match", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory({ confirmationChanges: 4 });
  expect(later).toHaveLength(5);
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(checked.history.eventCheck).toMatchObject({ verified: false });
  expect(checked.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
});

it("requires the matching Instagram answer even when the original email identifies the qualified person", async () => {
  const { h, original, terminal, created, later, qualified } = await heldBookingHistory({ fields: { answers: [] } });
  await h.t.run(({ db }) => db.patch("leads", qualified.leadId, { email: original.prospect.email }));
  stubHistoryCheck(terminal, created, later);
  const before = await recoveryState(h);
  const checked = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(checked).toMatchObject({
    person: { id: qualified.leadId, via: "Email" }, history: { eventCheck: { verified: true } },
  });
  expect(checked.recovery).toBeUndefined();
  expect(await recoveryState(h)).toEqual(before);
});

it.each([
  "missing event", "extra event", "replaced event ID", "different raw email", "different raw answer",
  "changed live slot", "changed live URL parameters", "contact changed during log read", "missing next cursor", "repeated cursor", "unrecognized confirmation change",
  "cancellation", "added guest", "join during final booking read", "missing tail cursor", "blank tail cursor",
  "whitespace tail cursor", "whitespace next cursor", "missing terminal cursor",
  "replaced guest at the same count", 401, 403, 404, 429,
] as const)("keeps preactivation booking history read-only after %s", async (scenario) => {
  const { h, original, ready, terminal, created, later } = await heldBookingHistory({
    confirmationChanges: Number(scenario === "changed live slot"),
    guests: scenario === "replaced guest at the same count" ? ["original-guest-history@example.org"] : [],
    fields: scenario === "changed live URL parameters" ? { url_params: { utm_source: "private-original-source" } } : undefined,
  });
  const guest = "guest-history@example.org";
  const unexpected = "unmatched-intake-answer";
  let log = [created, ...later];
  let live = terminal;
  const tail = scenario === "missing next cursor" || scenario === "missing terminal cursor" ? null :
    scenario === "whitespace next cursor" ? " " : "history-tail";
  const more = scenario === "missing next cursor" || scenario === "repeated cursor";

  switch (scenario) {
    case "missing event": log = [created]; break;
    case "extra event": log = [...log, { ...later[0], id: "evt_extra", revision: 8 }]; break;
    case "replaced event ID": log = [created, { ...later[0], id: "evt_replaced" }]; break;
    case "different raw email": log[0] = { ...created, data: { ...created.data,
      object: { ...original, prospect: { ...original.prospect, email: original.prospect.email.toUpperCase() } } } }; break;
    case "different raw answer": log[0] = { ...created, data: { ...created.data,
      object: { ...original, answers: [{ ...original.answers[0], value: unexpected }] } } }; break;
    case "changed live slot": live = { ...terminal, start_at: movedBooking.start_at, end_at: movedBooking.end_at }; break;
    case "changed live URL parameters": live = { ...terminal, url_params: { utm_source: "private-changed-source" } }; break;
    case "unrecognized confirmation change": {
      const confirmedAt = iso(Date.parse(ready.updated_at) + 60_000);
      const confirmation = { confirmed: true, confirmed_at: confirmedAt, source: "link", reassigned: true };
      live = { ...ready, updated_at: confirmedAt, confirmation };
      const change = bookingHistoryEvent(9, "booking.confirmed", live, { confirmation: ready.confirmation });
      await h.receive(change);
      log = [...log, change];
      break;
    }
    case "cancellation":
    case "added guest":
    case "replaced guest at the same count": {
      const canceled = scenario === "cancellation";
      live = { ...ready, updated_at: iso(Date.parse(ready.updated_at) + 60_000),
        status: canceled ? "cancelled" : ready.status, guest_emails: canceled ? [] : [guest] };
      const change = bookingHistoryEvent(9, canceled ? "booking.cancelled" : "booking.updated", live,
        canceled ? { status: ready.status } : { guest_emails: ready.guest_emails });
      await h.receive(change);
      log = [...log, change];
      break;
    }
  }
  const before = await recoveryState(h);
  const changedEmail = "changed-during-log@example.org";
  let bookingReads = 0;
  const fetch = stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${original.id}`) {
      bookingReads++;
      return Response.json(scenario === "contact changed during log read" && bookingReads === 2
        ? { ...live, prospect: { ...live.prospect, email: changedEmail } } : live);
    }
    if (typeof scenario === "number") return Response.json({}, { status: scenario });
    if (bookingReads === 2 && scenario === "missing tail cursor") return page([], null);
    if (bookingReads === 2 && scenario === "blank tail cursor") return page([], "");
    if (bookingReads === 2 && scenario === "whitespace tail cursor") return page([], " ");
    if (scenario === "join during final booking read" && bookingReads === 2 && url.searchParams.get("cursor") === tail)
      return page([bookingHistoryEvent(10, "booking.host_joined", live, null)], "history-after-join");
    return page(url.searchParams.has("cursor") ? [] : log, tail, more);
  });
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck).toMatchObject({ verified: false, message: expect.any(String) });
  expect(result.history.eventCheck?.message).not.toContain("These fields alone don’t establish team credit.");
  if (scenario === "changed live URL parameters") {
    expect(result.history.eventCheck?.message).toMatch(/source or credit details differ/);
    expect(result.history.eventCheck?.message).not.toContain("UTM source");
    expect(JSON.stringify(result)).not.toMatch(/private-(original|changed)-source/);
  }
  expect(result.recovery).toBeUndefined();
  const reads = fetch.mock.calls.map(([url]) => new URL(url)).filter((url) => url.pathname === "/v1/events");
  if (typeof scenario === "number" || scenario === "repeated cursor" || scenario === "missing next cursor")
    expect(reads.length).toBeGreaterThan(0);
  if (scenario === "repeated cursor") expect(reads.map((url) => url.searchParams.get("cursor"))).toEqual([null, tail]);
  if (scenario === "missing terminal cursor") {
    expect(reads).toHaveLength(1);
    expect(bookingReads).toBe(1);
  }
  if (scenario === 401 || scenario === 403) expect(result.history.eventCheck?.message).toMatch(/connection/i);
  if (scenario === 429) {
    expect(result.history.eventCheck?.message).toMatch(/busy/i);
    expect(await h.t.mutation(internal.calvana.api.reserve, {
      tenantId: h.tenantId, generation: 1, bucket: "availability",
    })).toBeGreaterThan(0);
  }
  if (scenario === "contact changed during log read") {
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      `/v1/bookings/${original.id}`, "/v1/events", `/v1/bookings/${original.id}`, "/v1/events",
    ]);
    expect(result.current.email).toBe(changedEmail);
    expect(JSON.stringify(result.history)).not.toContain(changedEmail);
  }
  expect(JSON.stringify(result)).not.toContain(unexpected);
  expect(JSON.stringify(result)).not.toContain(guest);
  expect(await recoveryState(h)).toEqual(before);
});

it("withholds preactivation history after booking setup changes while reading the log", async () => {
  const { h, original, terminal, created, later } = await heldBookingHistory();
  const before = await recoveryState(h);
  const started = deferred<void>();
  const response = deferred<Response>();
  stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${original.id}`) return Response.json(terminal);
    expect(url.pathname).toBe("/v1/events");
    started.resolve();
    return response.promise;
  });
  const checking = h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  try {
    expect(await Promise.race([started.promise, checking])).toBeUndefined();
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { approvedAt: now - hour }));
  } finally {
    response.resolve(page([created, ...later], "history-tail"));
  }
  await expect(checking).rejects.toThrow(/changed|setup/i);
  expect(await recoveryState(h)).toEqual(before);
});

it("reports preactivation history beyond provider retention without requesting the log", async () => {
  const { h, original, terminal } = await heldBookingHistory({ bookedAt: now - 31 * day });
  const before = await recoveryState(h);
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe(`/v1/bookings/${original.id}`);
    return Response.json(terminal);
  });
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: original.id });
  expect(result.history.eventCheck).toMatchObject({ verified: false, message: expect.any(String) });
  expect(result.recovery).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await recoveryState(h)).toEqual(before);
});

it("does not read historical events for a live linked booking with a pending update", async () => {
  const h = await trackedBooking();
  await h.receive(event(7, "booking.updated"));
  const before = await recoveryState(h);
  const fetch = stubCalvana((url) => {
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    return Response.json(booking);
  });
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  expect(result.history).toMatchObject({ applied: 1, pending: 1, appliedRevision: 4, observedRevision: 7 });
  expect(result.history.eventCheck).toBeUndefined();
  expect(result.linked?.id).toBe(before.meetings[0]._id);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await recoveryState(h)).toEqual(before);
});

it("keeps the ordinary receipt budget on a live call with large pending updates", async () => {
  const h = await trackedBooking();
  const large = { ...booking, note: "x".repeat(205 * 1024) };
  await h.receive(event(7, "booking.updated", large));
  await h.receive(event(8, "booking.updated", large));
  const fetch = stubCalvana(() => Response.json(booking));
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  expect(result.history.truncated).toBe(true);
  expect(result.history.eventCheck).toBeUndefined();
  expect(result.recovery).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("shows a previous meeting for a returning prospect without treating it as an identity match", async () => {
  const h = await trackedBooking();
  const [call] = (await h.state()).meetings;
  const remote = { ...movedBooking, id: "bkg_return", prospect: { id: booking.prospect.id, email: "new@example.org" } };
  stubCalvana(() => Response.json(remote));
  const read = () => h.admin.action(api.calvana.bookingCheck.lookup, { id: remote.id });
  const result = await read();
  expect(result.previous).toMatchObject({ id: call._id, at: call.scheduledAt, stage: "booked", outcome: "open" });
  expect(result.linked).toBeUndefined();
  expect(result.person).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(booking.prospect.email);
  const [object] = (await h.state()).objects;
  await h.t.run(({ db }) => db.patch("calvanaObjects", object._id, { workspaceId: "wsp_another" }));
  expect((await read()).previous).toBeUndefined();
});

it("suggests a linked live creation for booking comparison ahead of newer updates and applied snapshots", async () => {
  const h = await trackedBooking();
  const [signed] = (await h.state()).receipts;
  vi.setSystemTime(now + 60_000);
  const { state } = await comparisonSnapshot(h);
  expect(state.receipts[1].receivedAt).toBeGreaterThan(signed.receivedAt);
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 65; i++) await db.insert("calvanaReceipts", {
      tenantId: h.tenantId, workspaceId, subjectId: "sub_later", eventId: "evt_later_" + i,
      type: "submission.updated", revision: i, state: "applied", receivedAt: Date.now(), occurredAt: Date.now(),
    });
  });
  const latest = api.calvana.bookingCheck.latest;
  expect(await h.admin.query(latest, {})).toEqual({ id: booking.id, receivedAt: signed.receivedAt });
  await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  expect(await h.admin.query(latest, {})).toBeNull();
  await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calvana" }));
  vi.setSystemTime(now + hour);
  expect(await h.admin.query(latest, {})).toBeNull();
  vi.setSystemTime(now + 60_000);
  expect((await h.admin.query(latest, {}))?.id).toBe(booking.id);

  const object = state.objects.find((row) => row.subjectId === booking.id)!;
  await h.t.run(({ db }) => db.patch("calvanaObjects", object._id, { meetingId: undefined }));
  expect(await h.admin.query(latest, {})).toBeNull();
});

it("distinguishes an incomplete latest-booking search from an exhaustive miss", async () => {
  const h = await trackedBooking();
  const [live] = (await h.state()).receipts;
  const latest = () => h.admin.query(api.calvana.bookingCheck.latest, {});
  const reviewed = (i: number) => ({
    tenantId: h.tenantId, workspaceId, subjectId: "bkg_reviewed_" + i, eventId: "evt_reviewed_" + i,
    type: "booking.created", revision: 1, state: "applied" as const, receivedAt: now + i, occurredAt: now,
    reviewedBy: h.adminId, reviewedAt: now + i,
  });
  await h.t.run(async ({ db }) => {
    for (let i = 1; i < 64; i++) await db.insert("calvanaReceipts", reviewed(i));
  });
  expect(await latest()).toEqual({ id: booking.id, receivedAt: live.receivedAt });
  await h.t.run(({ db }) => db.insert("calvanaReceipts", reviewed(64)));
  expect(await latest()).toEqual({ incomplete: true });
  await h.t.run(({ db }) => db.patch("calvanaReceipts", live._id, { state: "ignored" }));
  expect(await latest()).toBeNull();
});

it("reads the current linked meeting directly past the bounded history of replaced calls", async () => {
  const h = await trackedBooking();
  const before = await h.state();
  const [call] = before.meetings;
  const { _id, _creationTime: _unused, ...fields } = call;
  const currentId = await h.t.run(async ({ db }) => {
    await db.patch("meetings", _id, { status: "canceled" });
    await db.insert("dealAttributions", {
      tenantId: h.tenantId, opportunityId: fields.opportunityId, role: "dm_team",
      source: { kind: "booking_utm" }, meetingId: _id, meetingScheduledAt: fields.scheduledAt,
      attributedAt: fields.createdAt, createdAt: now,
    });
    for (let i = 0; i < 16; i++) await db.insert("meetings", { ...fields, status: "canceled" });
    const meetingId = await db.insert("meetings", fields);
    await db.patch("calvanaObjects", before.objects[0]._id, { meetingId });
    return meetingId;
  });
  stubCalvana(() => Response.json(booking));
  const result = await h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  expect(result.linked?.id).toBe(currentId);
  expect(result.linked?.acquisition).toBe("No DM credit on this call");
  expect(result.linked?.original).toMatchObject({
    id: _id, at: fields.scheduledAt, status: "canceled", acquisition: "DM credit recorded on this call",
  });
  expect(result.warnings).toContain("Some records could not be checked. Review this booking before making changes.");
});

it.each(["move", "restore"])("shows the actual closer after a remap for a %s", async (operation) => {
  const h = await trackedBooking();
  const [original] = (await h.state()).meetings;
  const restore = operation === "restore";
  const remote = restore ? booking : movedBooking;
  const mapped = await h.t.run(async (ctx) => {
    const { db } = ctx;
    const conn = await db.get("calvanaConnections", h.connectionId);
    const userId = await db.insert("users", {
      tenantId: h.tenantId, workosUserId: "remapped", role: "closer",
      fullName: "New closer", email: "remapped@example.com", isActive: true,
    });
    if (restore) await patchMeetingLifecycle(ctx, original._id, { status: "canceled", canceledAt: now });
    await db.patch("users", original.assignedCloserId!, { fullName: "Original closer" });
    await db.patch("calvanaConnections", h.connectionId, {
      mappings: { ...conn!.mappings!, hosts: [{ memberId: booking.host.id, userId }] },
    });
    return userId;
  });
  await observeBooking(h, remote);
  const [, snapshot] = (await h.state()).receipts;
  stubCalvana((url) => url.pathname === "/v1/events" ? page() : Response.json(remote));
  await expect(h.admin.action(api.calvana.appointmentReview.details, { id: snapshot._id }))
    .resolves.toMatchObject({ closer: restore ? "New closer" : "Original closer", meetingId: original._id, stale: null });
  const owner = await makeOwner(h);
  await owner.mutation(api.calvana.inbox.review, { id: snapshot._id, decision: "retry" });
  await h.process(snapshot._id);
  const after = await h.state();
  expect(after.receipts[1].state, after.receipts[1].reason).toBe("applied");
  expect(after.meetings.find((m) => m.status === "scheduled")?.assignedCloserId)
    .toBe(restore ? mapped : original.assignedCloserId);
});

const additionalConsentHost = {
  id: "mem_consent_closer", email: "consent-closer@example.com", name: "Consent fixture closer",
  active: true, takesCalls: true, pickable: true,
};

async function approveConsentHosts(h: Fixture, version: number) {
  const conn = (await h.connection())!;
  const userId = await h.t.run(async (ctx) => {
    const id = await ctx.db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_consent_closer", email: additionalConsentHost.email,
      fullName: additionalConsentHost.name, role: "closer", isActive: true,
    });
    await ensureUserTeamMember(ctx, id);
    await ctx.db.patch("calvanaConnections", h.connectionId, {
      catalog: { ...conn.catalog, members: [...conn.catalog.members, additionalConsentHost] },
    });
    return id;
  });
  await saveHistorySetup(h, {
    ...conn.mappings!, hosts: [...conn.mappings!.hosts, { memberId: additionalConsentHost.id, userId }],
  }, version);
}

// Seed the accepted observation and catalog update together, as the writer will.
async function acceptConsentRoster(h: Fixture, hosts: string[]) {
  const acceptedAt = Date.now() + 10;
  vi.setSystemTime(acceptedAt);
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    const setup = (await db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
        q.eq("tenantId", h.tenantId).eq("reason", "setup")).order("desc").first())!;
    const calendar = conn.catalog.calendars.find(({ id }) => id === booking.calendar.id)!;
    expect(setup.changedAt).toBe(conn.approvedAt);
    const checkedAt = acceptedAt - 1;
    expect(conn.checkedAt).toBeLessThan(checkedAt);
    await db.insert("calvanaRosterChanges", {
      tenantId: conn.tenantId, workspaceId: conn.workspaceId, calendarId: calendar.id,
      generation: conn.generation, setupId: setup._id, setupVersion: setup.version,
      previousCheckedAt: conn.checkedAt, checkedAt, acceptedAt, previousHosts: calendar.hosts, hosts,
    });
    await db.patch("calvanaConnections", h.connectionId, {
      checkedAt, rosterAt: acceptedAt, catalog: {
        ...conn.catalog, calendars: conn.catalog.calendars.map((entry) =>
          entry.id === calendar.id ? { ...entry, hosts } : entry),
      },
    });
  });
  return acceptedAt;
}

async function upcomingRosterFixture() {
  const remote = booking;
  vi.setSystemTime(Date.parse(remote.booked_at) - hour);
  const h = await fixture();
  await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  await approveConsentHosts(h, 0);
  vi.setSystemTime(now);
  await h.t.run(async (ctx) => {
    const tenant = (await ctx.db.get("tenants", h.tenantId))!;
    await recordProviderChange(ctx, tenant, h.adminId, "switch", { selected: "calvana" });
    await ctx.db.patch("calvanaConnections", h.connectionId, { checkedAt: now });
  });
  const conn = (await h.connection())!;
  const serve = (url: URL) => url.pathname.endsWith("/" + remote.id) ? Response.json(remote) : page([remote]);
  stubCalvana(serve);
  const preview = async () => (await h.admin.action(api.calvana.upcoming.preview, {})).rows[0];
  const apply = (key: string) => h.admin.action(api.calvana.upcoming.applyOne, { id: remote.id, key });
  return { h, conn, serve, preview, apply, remote };
}

it("requires a fresh upcoming approval after a roster change and reversal during confirmation", async () => {
  const { h, conn, serve, preview, apply, remote } = await upcomingRosterFixture();
  const before = await h.state();
  const first = await preview();
  expect(first).toMatchObject({ id: remote.id, key: expect.any(String) });

  let restoredAt: number | undefined;
  stubCalvana(async (url) => {
    if (url.searchParams.has("prospect_id") && restoredAt === undefined) {
      await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
      restoredAt = await acceptConsentRoster(h, [booking.host.id]);
    }
    return serve(url);
  });
  await expect(apply(first.key!)).resolves.toMatchObject({ imported: false });
  expect(restoredAt).toEqual(expect.any(Number));
  expect(await h.connection()).toMatchObject({
    rosterAt: restoredAt, catalog: conn.catalog, mappings: conn.mappings, approvedAt: conn.approvedAt,
  });
  expect(await h.state()).toEqual(before);
  const fresh = await preview();
  expect(fresh).toEqual({ ...first, key: expect.any(String) });
  expect(fresh.key).not.toBe(first.key);
  await expect(apply(fresh.key!)).resolves.toEqual({ imported: true });
});

it.each([0, 1])("covers a stale queued copy only with fresh roster consent after %i fetch failures", async (failures) => {
  const { h, preview, apply, remote } = await upcomingRosterFixture();
  const raw = JSON.stringify(remote);
  const id = (await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, raw, at: Date.now(),
  }))!;
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
  if (failures) await h.t.mutation(internal.calvana.inbox.failed, { id });
  expect((await h.state()).receipts[0]).toMatchObject({ state: "pending", attempts: failures });
  const adopted = await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
  await h.t.mutation(internal.calvana.sync.adopt, { id, generation: 1, raw });
  expect((await h.state()).meetings).toHaveLength(0);
  const current = await preview();
  expect(current.key, current.issue).toBeTruthy();
  await expect(apply(current.key!)).resolves.toEqual({ imported: true });
  const { meetings, receipts } = await h.state();
  expect(meetings).toHaveLength(1);
  expect(receipts).toHaveLength(2);
  expect(receipts.find((r) => r._id === id)).toMatchObject({ state: "ignored", coveredBy: receipts[1]._id });
  expect(receipts[1]).toMatchObject({ state: "applied", meetingId: meetings[0]._id, proposalRosterAt: adopted });
});

it("requires fresh linked move consent after a roster change and reversal", async () => {
  const f = await linkedReconciliationFixture("prospect move");
  const conn = (await f.h.connection())!;
  const originalHosts = conn.catalog.calendars.find(({ id }) => id === booking.calendar.id)!.hosts;
  expect(originalHosts).toHaveLength(2);
  stubCalvana(f.respond);
  const first = await f.lookup(true, true);
  expect(first.reconciliation, first.reconciliationIssue).toMatchObject({ effect: "move", key: expect.any(String) });

  await acceptConsentRoster(f.h, [booking.host.id]);
  await acceptConsentRoster(f.h, originalHosts);
  expect(await f.h.connection()).toMatchObject({
    catalog: conn.catalog, mappings: conn.mappings, approvedAt: conn.approvedAt,
  });
  await expect(f.reconcile(first.reconciliation!.key)).resolves.toMatchObject({ applied: false });
  expect(await f.readResult(true)).toBeNull();
  expect(await recoveryState(f.h)).toEqual(f.before);
  const fresh = await f.lookup(true, true);
  expect(fresh.reconciliation, fresh.reconciliationIssue).toEqual({
    ...first.reconciliation, key: expect.any(String),
  });
  expect(fresh.reconciliation!.key).not.toBe(first.reconciliation!.key);
  await expect(f.reconcile(fresh.reconciliation!.key)).resolves.toEqual({ applied: true });
});

it.each(["before the change", "after the change"] as const)(
  "verifies a held copy inserted %s under the same manual approval after roster reversal", async (insertion) => {
    vi.setSystemTime(now - 5 * 60_000);
    const h = await fixture();
    await approveConsentHosts(h, 0);
    const approved = (await h.connection())!;
    const bookedAt = iso(now - 4 * 60_000);
    const original = { ...linkedHistoryBooking(), booked_at: bookedAt, created_at: bookedAt, updated_at: bookedAt, url_params: {} };
    const ready = { ...original, updated_at: iso(now - 3 * 60_000), conferencing: { provider: "zoom", status: "ready" } };
    const confirmedAt = iso(now - 2 * 60_000);
    const current = { ...ready, updated_at: confirmedAt,
      confirmation: { confirmed: true, confirmed_at: confirmedAt, source: "email" } };
    const created = bookingHistoryEvent(5, "booking.created", original, null);
    const updated = bookingHistoryEvent(6, "booking.updated", ready, { conferencing: original.conferencing }, "conferencing");
    const confirmed = bookingHistoryEvent(7, "booking.confirmed", current, { confirmation: ready.confirmation });
    const events = [created, updated, confirmed];
    const readAt = now - 60_000;
    vi.setSystemTime(readAt);
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: readAt }));
    const expand = () => acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
    const capturedRosterAt = insertion === "after the change" ? await expand() : undefined;
    if (capturedRosterAt !== undefined) vi.setSystemTime(capturedRosterAt + 10);
    const copyId = await h.t.mutation(internal.calvana.sync.observe, {
      tenantId: h.tenantId, generation: 1, raw: JSON.stringify(current), at: readAt,
    });
    const [copy] = (await h.state()).receipts;
    expect(copy).toMatchObject({ _id: copyId, receivedAt: readAt, state: "held", baseline: true });
    expect(copy.proposalRosterAt).toBe(capturedRosterAt);
    if (capturedRosterAt !== undefined) expect(copy._creationTime).toBeGreaterThan(copy.receivedAt);

    vi.setSystemTime(now - 30_000);
    if (capturedRosterAt === undefined) await expand();
    await acceptConsentRoster(h, [booking.host.id]);
    vi.setSystemTime(now);
    expect(await h.connection()).toMatchObject({
      catalog: approved.catalog, mappings: approved.mappings, approvedAt: approved.approvedAt,
    });
    stubCalvana((url) => url.pathname === "/v1/events"
      ? page(url.searchParams.has("object_id") ? events : [created], "sync-tail") : page());
    await h.pull();
    for (const delivery of events) {
      if (delivery !== created) await h.receive(delivery);
      const row = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
      await h.process(row._id);
    }

    const before = await recoveryState(h);
    expect(before.receipts).toEqual([copy, ...events.map(({ id }) => expect.objectContaining({ eventId: id, state: "applied" }))]);
    stubCalvana(historyResponses(current, events));
    const checked = await h.admin.action(api.calvana.bookingCheck.lookup, {
      id: current.id, reviewLinkedHistory: true, reviewLinkedChanges: true,
    });
    expect(checked.history.eventCheck).toMatchObject({ verified: false,
      message: expect.stringContaining("The booking event already linked this call"),
      changes: expect.arrayContaining([expect.stringMatching(/copy matches an earlier/i)]),
    });
    expect(checked.reconciliation ?? checked.recovery ?? checked.cancellation).toBeUndefined();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("requires fresh cancellation acknowledgement after a roster change and reversal", async () => {
  const history = await canceledBeforeImportHistory();
  const { h, acknowledge } = history;
  await approveConsentHosts(h, 1);
  const first = await cancellationKey(history);
  const before = await recoveryState(h);
  await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
  await acceptConsentRoster(h, [booking.host.id]);

  await expect(acknowledge(first)).resolves.toMatchObject({ reviewed: false });
  expect(await recoveryState(h)).toEqual(before);
  const fresh = await cancellationKey(history);
  expect(fresh).not.toBe(first);
  await expect(acknowledge(fresh)).resolves.toEqual({ reviewed: true });
});

it("preserves a verified cancellation without any host choice during a pending roster check", async () => {
  const f = await linkedReconciliationFixture("elapsed cancellation");
  stubCalvana(f.respond);
  const { key } = (await f.lookup()).reconciliation!;
  const conn = (await f.h.connection())!;
  await f.h.t.run(({ db }) => db.patch("calvanaConnections", conn._id, {
    rosterPending: {
      calendarIds: [f.meeting.calvanaCalendarId!], previousCheckedAt: conn.checkedAt,
      observedAt: Date.now(), attempts: 1,
    },
  }));
  expect(await f.reconcile(key)).toEqual({ applied: true });
});

it.each([false, true])("uses only a proven historical host list for contact cancellation (inside check: %s)", async (inside) => {
  const f = await linkedContactAnswerFixture();
  stubCalvana(f.respond);
  const checkedAt = now + (inside ? 0 : 1);
  await f.h.t.run(({ db }) => db.patch("calvanaConnections", f.h.connectionId, {
    rosterPending: {
      calendarIds: [f.meeting.calvanaCalendarId!], previousCheckedAt: checkedAt, observedAt: Date.now(), attempts: 1,
    },
  }));
  const result = await f.check();
  expect(!!result.reconciliation).toBe(!inside);
});

it.each(["held", "queued", "being reread"] as const)(
  "keeps a %s off-calendar host proposal when a snapshot returns to the original host",
  async (scenario) => {
    const h = await trackedBooking();
    await approveConsentHosts(h, 0);
    const connection = (await h.connection())!;
    expect(connection.catalog.calendars.find(({ id }) => id === booking.calendar.id)?.hosts)
      .toEqual([booking.host.id]);
    expect(connection.mappings!.hosts).toContainEqual({
      memberId: additionalConsentHost.id, userId: expect.any(String),
    });

    const original = await recoveryState(h);
    const [meeting] = original.meetings;
    expect(meeting).toMatchObject({ status: "scheduled", calvanaHostId: booking.host.id });
    expect(original.receipts).toMatchObject([{ type: "booking.created", revision: 4, state: "applied" }]);
    const options = () => h.admin.query(api.calvana.scheduling.options, { meetingId: meeting._id });
    expect(await options()).toMatchObject({ booking: { canEdit: true, revision: 4 } });

    const transferred = { ...booking, host: { id: additionalConsentHost.id }, updated_at: iso(now) };
    await observeBooking(h, transferred);
    const [, copy] = (await h.state()).receipts;
    expect(copy).toMatchObject({
      type: "booking.snapshot", baseline: true, revision: -1, state: "held",
      snapshotHash: await snapshotHash(parseCalvanaBooking(transferred)), bindingHash: expect.any(String),
      proposal: {
        requiresOwner: true, fromId: meeting._id, status: "scheduled",
        before: meeting.scheduledAt, after: meeting.scheduledAt,
        beforeHost: "Closer", afterHost: additionalConsentHost.name,
      },
    });
    expect(copy.body).toBeUndefined();
    const review = { id: copy._id, decision: "retry" as const };
    await expect(h.admin.mutation(api.calvana.inbox.review, review)).rejects.toThrow(/owner/i);
    const owner = scenario === "held" ? null : await makeOwner(h);
    if (owner) {
      await expect(owner.mutation(api.calvana.inbox.review, review)).rejects.toThrow(/history/);
      // Model a previous release that already queued owner approval.
      await h.t.run(async (ctx) => {
        await ctx.db.patch("calvanaReceipts", copy._id, {
          state: "pending", reviewedBy: h.adminId, reviewedAt: now, reason: undefined, attempts: 0,
        });
        await ctx.scheduler.runAfter(0, internal.calvana.inbox.process, { id: copy._id });
      });
    }

    const beforeReturn = await recoveryState(h);
    const queued = beforeReturn.receipts[1];
    if (owner) {
      expect(queued).toMatchObject({ _id: copy._id, state: "pending", reviewedBy: h.adminId, reviewedAt: now });
      expect(beforeReturn.outgoingJobs).toContainEqual(expect.objectContaining({
        name: "calvana/inbox:process", args: [{ id: copy._id }], state: { kind: "pending" },
      }));
    } else expect(queued).toEqual(copy);

    const observeReturn = async () => {
      vi.setSystemTime(now + 1_000);
      await observeBooking(h, { ...booking, updated_at: iso(Date.now()) });
      const after = await recoveryState(h);
      expect(after.receipts).toEqual(beforeReturn.receipts);
      expect(after.outgoingJobs).toEqual(beforeReturn.outgoingJobs);
      expect(after.objects).toMatchObject([{
        meetingId: meeting._id, observed: 4, applied: 4, driftReceiptId: copy._id,
      }]);
      expect(await options()).toMatchObject({ booking: { canEdit: false, revision: 4 } });
    };

    if (scenario === "being reread") {
      const started = deferred<void>();
      const response = deferred<Response>();
      stubCalvana((url) => {
        if (url.pathname === "/v1/events") return page();
        expect(url.pathname).toBe("/v1/bookings/" + booking.id);
        started.resolve();
        return response.promise;
      });
      const worker = h.process(copy._id);
      try {
        await expect(Promise.race([started.promise.then(() => true), worker.then(() => false)]))
          .resolves.toBe(true);
        await observeReturn();
      } finally {
        response.resolve(Response.json(transferred));
        await worker;
      }

      const { receipts, objects } = await h.state();
      expect(receipts).toHaveLength(2);
      expect(receipts[0]).toEqual(original.receipts[0]);
      expect(receipts[1]).toMatchObject({
        _id: copy._id, eventId: copy.eventId, state: "held", proposal: copy.proposal,
        snapshotHash: copy.snapshotHash, bindingHash: copy.bindingHash,
        reviewedBy: queued.reviewedBy, reviewedAt: queued.reviewedAt,
      });
      expect(receipts[1].body).toBeUndefined();
      expect(objects[0].driftReceiptId).toBe(copy._id);
      const inbox = await owner!.query(api.calvana.inboxQueue.list, {
        group: "owner", cutoff: now - day, paginationOpts: { cursor: null, numItems: 10 },
      });
      expect(inbox.page).toMatchObject([{ id: copy._id, proposal: copy.proposal }]);
    } else await observeReturn();

    const after = await recoveryState(h);
    for (const table of ["leads", "identifiers", "meetings", "deals", "credits", "events", "commands"] as const) {
      expect(after[table], table).toEqual(original[table]);
    }
  },
);

function offCalendarTransfer(invitation = booking) {
  const transferred = { ...invitation, updated_at: iso(Date.now()), host: { id: additionalConsentHost.id } };
  const change = bookingHistoryEvent(5, "booking.host_changed", transferred, { host: invitation.host });
  return {
    ...change,
    actor: { ...change.actor, type: "member", member_id: additionalConsentHost.id },
  };
}

it("preserves an off-calendar host hold through signed retransmissions and stale Inbox actions", async () => {
  const h = await trackedBooking();
  await approveConsentHosts(h, 0);
  const conn = (await h.connection())!;
  expect(conn.catalog.calendars.find(({ id }) => id === booking.calendar.id)?.hosts).toEqual([booking.host.id]);
  expect(conn.mappings?.hosts).toContainEqual({ memberId: additionalConsentHost.id, userId: expect.any(String) });

  vi.setSystemTime(now + 1_000);
  const change = offCalendarTransfer();
  stubCalvana(() => page([event(4, "booking.created")]));
  await h.receive(change);
  const original = (await h.state()).receipts.find(({ eventId }) => eventId === change.id)!;
  await h.process(original._id);
  const before = await recoveryState(h);
  const hold = before.receipts.find(({ _id }) => _id === original._id)!;
  expect(hold).toMatchObject({ state: "held", body: original.body, revision: 5, fromLog: false });
  expect(hold.body).toEqual(expect.any(String));

  await h.receive(change);
  expect(await recoveryState(h)).toEqual(before);
  const alias = { ...change, id: "evt_host_alias" };
  await h.receive(alias);
  await h.receive(alias);
  for (const decision of ["dismiss", "retry"] as const) {
    await expect(h.admin.mutation(api.calvana.inbox.review, {
      id: hold._id, decision, rosterAt: conn.rosterAt,
      setupVersion: hold.proposal?.setupVersion, proposalRosterAt: hold.proposalRosterAt,
    })).rejects.toThrow();
  }

  const after = await recoveryState(h);
  expect(after.receipts).toEqual([...before.receipts, expect.objectContaining({
    eventId: alias.id, subjectId: booking.id, state: "ignored", coveredBy: hold._id,
    protectedDelivery: { kind: "alias", providerId: alias.id, revision: 5, digest: expect.any(String) },
  })]);
  expect(after.receipts.at(-1)?.body).toBeUndefined();
  expect({ ...after, receipts: before.receipts }).toEqual(before);
});

it.each(["same ID", "new ID", "another booking"] as const)(
  "quarantines a competing signed revision before the off-calendar transfer worker (%s)", async (scenario) => {
    const h = await trackedBooking();
    const other = {
      ...booking, id: "bkg_other",
      start_at: iso(now + day + 2 * hour), end_at: iso(now + day + 3 * hour),
      prospect: { id: "pro_other", email: "other@example.com" },
    };
    if (scenario === "another booking") {
      const created = { ...event(4, "booking.created", other), id: "evt_other_created" };
      await h.receive(created);
      const row = (await h.state()).receipts.find(({ eventId }) => eventId === created.id)!;
      await h.process(row._id);
      expect((await h.state()).meetings).toHaveLength(2);
    }
    await approveConsentHosts(h, 0);
    vi.setSystemTime(now + 1_000);
    const change = offCalendarTransfer();
    await h.receive(change);
    const before = await recoveryState(h);
    const original = before.receipts.find(({ eventId }) => eventId === change.id)!;
    expect(original).toMatchObject({ state: "pending", body: expect.any(String), fromLog: false });
    const confirmed = {
      ...booking, updated_at: change.timestamp,
      confirmation: { confirmed: true, confirmed_at: change.timestamp, source: "email" },
    };
    const confirmation = bookingHistoryEvent(5, "booking.confirmed", confirmed, {
      confirmation: { confirmed: false, confirmed_at: null, source: null },
    });
    const competing = scenario === "another booking" ? offCalendarTransfer(other)
      : { ...confirmation, id: scenario === "same ID" ? change.id : "evt_competing_confirmation" };
    await h.receive(competing);
    const held = await recoveryState(h);
    const conflicts = held.receipts.filter((row) => row.protectedDelivery?.kind === "conflict");
    expect(conflicts).toMatchObject([{
      subjectId: booking.id, type: "booking.conflict", state: "held", body: expect.any(String),
      protectedDelivery: { kind: "conflict", providerId: competing.id, revision: 5, digest: expect.any(String) },
    }]);
    const [conflict] = conflicts;
    expect(held.receipts).toHaveLength(before.receipts.length + 1);
    expect(held.receipts.find(({ _id }) => _id === original._id)).toMatchObject({
      eventId: change.id, subjectId: booking.id, type: change.type, revision: 5, body: original.body,
    });
    const tracked = before.objects.find(({ subjectId }) => subjectId === booking.id)!;
    expect(held.objects.find(({ _id }) => _id === tracked._id)).toMatchObject({
      observed: tracked.observed, applied: tracked.applied, meetingId: tracked.meetingId, linkedConflict: conflict._id,
    });
    expect(held.objects.filter(({ _id }) => _id !== tracked._id))
      .toEqual(before.objects.filter(({ _id }) => _id !== tracked._id));
    for (const table of ["meetings", "deals", "credits", "events"] as const)
      expect(held[table]).toEqual(before[table]);

    await h.receive(competing);
    await h.receive(change);
    stubCalvana(() => page());
    await h.process(original._id);
    await h.process(conflict._id);
    for (const decision of ["dismiss", "retry"] as const)
      await expect(h.admin.mutation(api.calvana.inbox.review, { id: conflict._id, decision })).rejects.toThrow();
    expect(await recoveryState(h)).toEqual(held);
  },
);

it.each(["held", "queued"] as const)("keeps a legacy %s transfer receipt across retries and a new roster", async (state) => {
  const h = await trackedBooking();
  await approveConsentHosts(h, 0);
  vi.setSystemTime(now + 1000);
  const change = offCalendarTransfer();
  await h.receive(change);
  const snapshot = await h.state();
  const row = snapshot.receipts.find((r) => r.eventId === change.id)!;
  const obj = snapshot.objects.find((o) => o.subjectId === booking.id)!;
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaObjects", obj._id, { transferReceiptId: undefined });
    await db.patch("calvanaReceipts", row._id, {
      transferCheck: undefined,
      ...(state === "held"
        ? { state: "held" as const, reason: "Review this calendar's new host." }
        : { reviewedBy: h.adminId, reviewedAt: Date.now(), attempts: 0 }),
    });
  });
  await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
  if (state === "queued") {
    const fetch = stubCalvana(() => page());
    await h.process(row._id);
    expect(fetch).not.toHaveBeenCalled();
  }
  for (const decision of ["retry", "dismiss"] as const) {
    await expect(h.admin.mutation(api.calvana.inbox.review, {
      id: row._id, decision, rosterAt: (await h.connection())!.rosterAt,
    })).rejects.toThrow(/history/);
  }
  await h.receive({ ...change, id: "evt_after_legacy" });
  const after = await h.state();
  expect(after.receipts[1]).toMatchObject({ _id: row._id, state: "held", body: row.body });
  expect(after.receipts[2]).toMatchObject({ state: "ignored", coveredBy: row._id });
  expect(after.meetings).toEqual(snapshot.meetings);
  expect(after.deals).toEqual(snapshot.deals);
});

it("quarantines an off-calendar transfer receipt using an ordinary booking's event ID", async () => {
  const h = await trackedBooking();
  await approveConsentHosts(h, 0);
  const other = {
    ...booking, id: "bkg_other", prospect: { id: "pro_other", email: "other@example.com" },
    start_at: iso(now + day + 2 * hour), end_at: iso(now + day + 3 * hour),
  };
  const created = { ...event(4, "booking.created", other), id: "evt_other_created" };
  await h.receive(created);
  const row = (await h.state()).receipts.find((r) => r.eventId === created.id)!;
  await h.process(row._id);
  const before = await h.state();
  vi.setSystemTime(now + 1000);
  const colliding = { ...offCalendarTransfer(), id: created.id };
  await h.receive(colliding);
  await h.receive(colliding);
  const after = await h.state();
  const [conflict] = after.receipts.filter((r) => r.type === "booking.conflict");
  expect(conflict).toMatchObject({
    subjectId: booking.id, state: "held", body: expect.any(String),
    protectedDelivery: { kind: "conflict", providerId: created.id, revision: 5 },
  });
  expect(after.receipts).toEqual([...before.receipts, conflict]);
  expect(after.objects.find((o) => o.subjectId === booking.id)?.linkedConflict).toBe(conflict._id);
  expect(after.meetings).toEqual(before.meetings);
});

it("protects a signed host change when the destination leaves the pool before commit", async () => {
  const h = await trackedBooking();
  await approveConsentHosts(h, 0);
  await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
  const before = await recoveryState(h);
  vi.setSystemTime(now + 1_000);
  const change = offCalendarTransfer();
  await h.receive(change);
  const received = await h.state();
  const row = received.receipts.find(({ eventId }) => eventId === change.id)!;
  expect(row).toMatchObject({ state: "pending", fromLog: false, body: expect.any(String) });
  expect(received.objects[0].transferReceiptId).toBeUndefined();

  const started = deferred<void>();
  const response = deferred<Response>();
  stubCalvana((url) => {
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.get("object_id")).toBe(booking.id);
    started.resolve();
    return response.promise;
  });
  const worker = h.process(row._id);
  try {
    await expect(Promise.race([started.promise.then(() => true), worker.then(() => false)])).resolves.toBe(true);
    await acceptConsentRoster(h, [booking.host.id]);
  } finally {
    response.resolve(page([change]));
    await worker;
  }

  const held = await recoveryState(h);
  expect(held.receipts.find(({ _id }) => _id === row._id)).toMatchObject({
    state: "held", reason: "Review this calendar's new host.", transferCheck: true, fromLog: false, body: row.body,
  });
  expect(held.objects).toMatchObject([{
    meetingId: before.meetings[0]._id, applied: 4, observed: 5, transferReceiptId: row._id,
  }]);
  for (const table of ["meetings", "deals", "credits", "events"] as const) {
    expect(held[table], table).toEqual(before[table]);
  }
  await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "dismiss" }))
    .rejects.toThrow(/history/i);
  expect(await recoveryState(h)).toEqual(held);
});

it.each(["current", "legacy with identical host names"] as const)(
  "protects a signed host change when the destination joins the pool after its %s owner proposal",
  async (scenario) => {
    const h = await trackedBooking();
    await approveConsentHosts(h, 0);
    const legacy = scenario === "legacy with identical host names";
    const displayName = legacy ? "Closer" : additionalConsentHost.name;
    if (legacy) {
      const conn = (await h.connection())!;
      await h.t.run(({ db }) => db.patch("calvanaConnections", conn._id, {
        catalog: {
          ...conn.catalog,
          members: conn.catalog.members.map((member) =>
            member.id === additionalConsentHost.id ? { ...member, name: displayName } : member),
        },
      }));
    }
    const before = await recoveryState(h);
    const [meeting] = before.meetings;
    vi.setSystemTime(now + 1_000);
    const change = offCalendarTransfer();
    await observeBooking(h, { ...booking, host: { id: additionalConsentHost.id }, updated_at: change.timestamp });
    const [, createdCopy] = (await h.state()).receipts;
    expect(createdCopy.transferCheck).toBe(true);
    if (legacy) {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", createdCopy._id, { transferCheck: undefined }));
    }
    const [, copy] = (await h.state()).receipts;
    expect(copy.transferCheck).toBe(legacy ? undefined : true);
    expect(copy.body).toBeUndefined();
    expect(copy).toMatchObject({
      type: "booking.snapshot", baseline: true, state: "held", snapshotHash: expect.any(String), bindingHash: expect.any(String),
      proposal: {
        requiresOwner: true, fromId: meeting._id, status: "scheduled",
        before: meeting.scheduledAt, after: meeting.scheduledAt, beforeHost: "Closer", afterHost: displayName,
      },
    });

    await acceptConsentRoster(h, [booking.host.id, additionalConsentHost.id]);
    const owner = legacy ? await makeOwner(h) : null;
    const returnToOriginal = () => observeBooking(h, { ...booking, updated_at: iso(Date.now()) });
    const retryCopy = () => (owner ?? h.admin).mutation(api.calvana.inbox.review, {
      id: copy._id, decision: "retry",
      setupVersion: copy.proposal?.setupVersion, proposalRosterAt: copy.proposalRosterAt,
    });
    if (legacy) {
      // No signed change exists yet to keep a legacy snapshot from being retired.
      await returnToOriginal();
      const returned = await h.state();
      expect(returned.receipts).toEqual([before.receipts[0], copy]);
      expect(returned.objects).toMatchObject([{
        meetingId: meeting._id, driftReceiptId: copy._id, applied: 4, observed: 4,
      }]);
      await expect(retryCopy()).rejects.toThrow(/history/i);
    }
    await h.receive(change);
    const received = await h.state();
    const row = received.receipts.find(({ eventId }) => eventId === change.id)!;
    expect(row).toMatchObject({ state: "pending", transferCheck: true, fromLog: false, body: expect.any(String) });
    expect(received.objects[0]).toMatchObject({ driftReceiptId: copy._id, transferReceiptId: row._id });

    const fetch = stubCalvana(() => page([change]));
    await h.process(row._id);
    expect(fetch).not.toHaveBeenCalled();
    const held = await recoveryState(h);
    expect(held.receipts.find(({ _id }) => _id === row._id)).toMatchObject({
      state: "held", reason: "Review this calendar's new host.", transferCheck: true, fromLog: false, body: row.body,
    });
    expect(held.receipts.find(({ _id }) => _id === copy._id)).toEqual(copy);
    expect(held.objects).toMatchObject([{
      meetingId: meeting._id, applied: 4, observed: 5, driftReceiptId: copy._id, transferReceiptId: row._id,
    }]);
    for (const table of ["meetings", "deals", "credits", "events"] as const) {
      expect(held[table], table).toEqual(before[table]);
    }
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "dismiss" }))
      .rejects.toThrow(/history/i);
    if (legacy) {
      vi.setSystemTime(Date.now() + 1_000);
      await returnToOriginal();
      await expect(retryCopy()).rejects.toThrow(/history/i);
      await expect(owner!.mutation(api.calvana.inbox.review, {
        id: row._id, decision: "retry", rosterAt: (await h.connection())!.rosterAt,
      })).rejects.toThrow(/history/i);
    }
    expect(await recoveryState(h)).toEqual(held);
  },
);

it("preserves a legacy transfer behind an unrelated hold when a queued owner repair runs", async () => {
  const h = await trackedBooking();
  await approveConsentHosts(h, 0);
  await makeOwner(h);
  const before = await recoveryState(h);
  const [meeting] = before.meetings;
  const [object] = before.objects;
  vi.setSystemTime(now + 1_000);
  const moved = { ...movedBooking, updated_at: iso(Date.now()) };
  const ordinary = bookingHistoryEvent(5, "booking.updated", moved, null);
  const transfer = { ...offCalendarTransfer(), id: "evt_6", revision: 6 };
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page();
    expect(url.pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(moved);
  });
  await h.receive(ordinary);
  const ordinaryRow = (await h.state()).receipts.find((row) => row.eventId === ordinary.id)!;
  await h.process(ordinaryRow._id);
  expect((await h.state()).receipts[1]).toMatchObject({
    _id: ordinaryRow._id, state: "held", body: expect.any(String),
    reason: "A prior move or transfer is missing. Replay the booking history.",
  });
  await h.receive(transfer);
  const transferRow = (await h.state()).receipts.find((row) => row.eventId === transfer.id)!;
  expect(transferRow.body).toEqual(expect.any(String));

  // Bind the snapshot to both held receipts as an earlier release would.
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaObjects", object._id, { transferReceiptId: undefined });
    await db.patch("calvanaReceipts", transferRow._id, {
      state: "held", transferCheck: false,
    });
  });
  await observeBooking(h, moved);
  const snapshot = (await h.state()).receipts.find((row) => row.baseline)!;
  expect(snapshot).toMatchObject({
    state: "held", bindingHash: expect.any(String),
    proposal: { requiresOwner: true, fromId: meeting._id, before: meeting.scheduledAt, after: Date.parse(moved.start_at) },
  });
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaReceipts", transferRow._id, {
      transferCheck: undefined, reason: "Review this calendar's new host.",
    });
    await db.patch("calvanaReceipts", snapshot._id, {
      state: "pending", reviewedBy: h.adminId, reviewedAt: Date.now(), reason: undefined,
    });
  });

  await h.process(snapshot._id);

  const after = await recoveryState(h);
  expect(after.receipts.find((row) => row._id === snapshot._id)).toMatchObject({
    state: "held", proposal: snapshot.proposal, bindingHash: snapshot.bindingHash,
  });
  const protectedTransfer = after.receipts.find((row) => row._id === transferRow._id)!;
  expect(protectedTransfer).toMatchObject({ state: "held", body: transferRow.body });
  expect(protectedTransfer.coveredBy).toBeUndefined();
  expect(after.receipts.find((row) => row._id === ordinaryRow._id)).toMatchObject({
    state: "held", body: ordinaryRow.body,
  });
  expect(after.objects).toMatchObject([{
    meetingId: meeting._id, applied: 4, observed: 6, driftReceiptId: snapshot._id,
  }]);
  expect(after.objects[0].reviewedThrough).toBeUndefined();
  expect(after.meetings).toEqual(before.meetings);
  expect(after.deals).toEqual(before.deals);
  expect(after.credits).toEqual(before.credits);
});

it.each(["continuous roster", "recorded removal and re-addition"] as const)(
  "checks a legacy queued retry after restoring the mapping for a host on the calendar (%s)",
  async (scenario) => {
    const h = await trackedBooking();
    const originalConnection = (await h.connection())!;
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
      catalog: {
        ...originalConnection.catalog,
        calendars: originalConnection.catalog.calendars.map((calendar) => calendar.id === booking.calendar.id
          ? { ...calendar, hosts: [...calendar.hosts, additionalConsentHost.id] }
          : calendar),
      },
    }));
    await approveConsentHosts(h, 0);
    const approved = (await h.connection())!;
    const mappings = approved.mappings!;
    const target = mappings.hosts.find((host) => host.memberId === additionalConsentHost.id)!;
    await h.t.run(async ({ db }) => {
      const setup = await db.query("bookingProviderChanges")
        .withIndex("by_tenantId_and_reason_and_changedAt", (q) =>
          q.eq("tenantId", h.tenantId).eq("reason", "setup"))
        .order("desc").first();
      expect(setup?.routes?.calendars).toContainEqual({
        id: booking.calendar.id, hosts: [booking.host.id, additionalConsentHost.id],
      });
      await db.patch("calvanaConnections", h.connectionId, {
        mappings: { ...mappings, hosts: mappings.hosts.filter((host) => host.memberId !== target.memberId) },
      });
    });
    const before = await recoveryState(h);
    const [meeting] = before.meetings;
    expect(before.credits).toContainEqual(expect.objectContaining({
      meetingId: meeting._id, source: { kind: "booking_closer", userId: h.closerId },
    }));

    vi.setSystemTime(now + 1_000);
    const transferred = { ...booking, host: { id: target.memberId }, updated_at: iso(Date.now()) };
    await h.receive(bookingHistoryEvent(5, "booking.host_changed", transferred, { host: booking.host }));
    stubCalvana(() => page());
    const [, receipt] = (await h.state()).receipts;
    await h.process(receipt._id);
    const held = (await h.state()).receipts[1];
    expect(held).toMatchObject({
      _id: receipt._id, state: "held", reason: "Link the Calvana host to a closer.", body: expect.any(String),
    });

    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { mappings }));
    await h.admin.mutation(api.calvana.inbox.review, {
      id: receipt._id, decision: "retry", rosterAt: approved.rosterAt,
    });
    await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { transferCheck: undefined }));
    expect((await h.state()).receipts[1]).toMatchObject({
      state: "pending", reviewedBy: h.adminId, body: held.body,
    });

    if (scenario === "recorded removal and re-addition") {
      // A completed same-pool poll puts the receipt outside the later removal gap.
      const checkedAt = Date.now() + 1_000;
      expect(receipt.receivedAt).toBeLessThan(checkedAt);
      vi.setSystemTime(checkedAt);
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
        checkedAt, lastGoodCatalogAt: checkedAt,
      }));
      await acceptConsentRoster(h, [booking.host.id]);
      const rosterAt = await acceptConsentRoster(h, [booking.host.id, target.memberId]);
      const current = (await h.connection())!;
      expect(current.catalog.calendars.find(({ id }) => id === booking.calendar.id)?.hosts)
        .toEqual([booking.host.id, target.memberId]);

      const fetch = stubCalvana(() => page());
      await h.process(receipt._id);
      expect(fetch).not.toHaveBeenCalled();
      const protectedState = await recoveryState(h);
      expect(protectedState.receipts[1]).toMatchObject({
        _id: receipt._id, state: "held", reason: "Review this calendar's new host.",
        transferCheck: true, body: held.body, reviewedBy: h.adminId,
      });
      expect(protectedState.objects).toMatchObject([{
        meetingId: meeting._id, applied: 4, observed: 5, transferReceiptId: receipt._id,
      }]);
      for (const table of ["meetings", "deals", "credits", "events"] as const) {
        expect(protectedState[table], table).toEqual(before[table]);
      }
      for (const decision of ["retry", "dismiss"] as const) {
        await expect(h.admin.mutation(api.calvana.inbox.review, { id: receipt._id, decision, rosterAt }))
          .rejects.toThrow(/history/i);
      }
      expect(await recoveryState(h)).toEqual(protectedState);
      return;
    }
    await h.process(receipt._id);

    const after = await recoveryState(h);
    expect(after.receipts[1]).toMatchObject({ state: "applied", meetingId: meeting._id });
    expect(after.receipts[1].body).toBeUndefined();
    expect(after.objects).toMatchObject([{ meetingId: meeting._id, applied: 5, observed: 5 }]);
    expect(after.objects[0].transferReceiptId).toBeUndefined();
    expect(after.meetings).toMatchObject([{
      _id: meeting._id, opportunityId: meeting.opportunityId, status: "scheduled",
      scheduledAt: meeting.scheduledAt, calvanaCalendarId: meeting.calvanaCalendarId,
      calvanaHostId: target.memberId, assignedCloserId: target.userId, reassignedFromCloserId: h.closerId,
    }]);
    expect(after.deals).toEqual(before.deals);
    expect(after.credits).toEqual(before.credits);
  },
);

it.each(["webhook first", "log first", "webhook first with alternate ID", "conflict"] as const)(
  "preserves both sources of a held transfer receipt only after matching the complete delivery (%s)",
  async (scenario) => {
    const h = await trackedBooking();
    await approveConsentHosts(h, 0);
    vi.setSystemTime(now + 1000);
    const change = offCalendarTransfer();
    const logFirst = scenario === "log first";
    const logged = scenario === "webhook first with alternate ID"
      ? { ...change, id: "evt_transfer_second_id" }
      : scenario === "conflict" ? { ...change, actor: { ...change.actor, member_id: booking.host.id } } : change;
    stubCalvana((url) => {
      expect(url.pathname).toBe("/v1/events");
      return page([logged], "log-replay");
    });
    if (logFirst) await h.pull();
    else await h.receive(change);
    const [, row] = (await h.state()).receipts;
    await h.process(row._id);
    const before = await recoveryState(h);
    const original = before.receipts.find(({ _id }) => _id === row._id)!;
    expect(original).toMatchObject({ state: "held", transferCheck: true, fromLog: logFirst, body: row.body });
    expect(original.transferCorroborated).toBeUndefined();

    if (logFirst) await h.receive(change);
    else await h.pull();
    const after = await recoveryState(h);
    const retained = after.receipts.find(({ _id }) => _id === row._id)!;
    if (scenario === "conflict") {
      expect(retained).toEqual(original);
      expect(after.objects[0].linkedConflict).toBeDefined();
    } else {
      expect(retained).toEqual({ ...original, transferCorroborated: true });
      expect(after.objects).toEqual(before.objects);
    }
    for (const table of ["meetings", "deals", "credits", "events"] as const)
      expect(after[table]).toEqual(before[table]);
    await h.receive(change);
    expect(await recoveryState(h)).toEqual(after);
  },
);

async function transferProofFixture(roundTrip = false) {
  const originalHost = { ...booking.host, name: "Closer", email: "closer@example.com" };
  const { id, name, email } = additionalConsentHost;
  const destination = { id, name, email };
  const original = {
    ...booking,
    host: originalHost,
    booked_by: originalHost,
    calendar: { ...booking.calendar, name: "Sales", duration_minutes: 60 },
    prospect: { ...booking.prospect, first_name: "Test", last_name: "Prospect", phone: "" },
    created_at: booking.booked_at,
    timezone: "UTC",
    confirmation: { confirmed: false, confirmed_at: null, source: null },
    conferencing: null,
    outcome: null,
    free: false,
    form: null,
    submission_id: null,
    setter: null,
    channel: null,
    guest_emails: [],
    answers: [],
    reschedule_count: 0,
    links: null,
    url_params: {},
  };
  const creation = bookingHistoryEvent(4, "booking.created", original, null);
  const created = {
    ...creation, actor: { ...creation.actor, type: "member", member_id: originalHost.id },
  };
  const h = await trackedBooking(created);
  await approveConsentHosts(h, 0);

  vi.setSystemTime(now + 1_000);
  const change = offCalendarTransfer(original);
  let current = { ...original, updated_at: change.timestamp, host: destination };
  const transfer = { ...change, data: { ...change.data, object: current } };
  const events: HistoryDelivery[] = [created, transfer];
  await h.receive(transfer);
  const incoming = (await h.state()).receipts.find(({ eventId }) => eventId === transfer.id)!;
  await h.process(incoming._id);

  if (roundTrip) {
    vi.setSystemTime(now + 2_000);
    current = { ...original, updated_at: iso(Date.now()) };
    const back = bookingHistoryEvent(6, "booking.host_changed", current, { host: destination });
    const returned = { ...back, actor: { ...back.actor, type: "member", member_id: originalHost.id } };
    events.push(returned);
    await h.receive(returned);
  }

  vi.setSystemTime(now + 3_000);
  const before = await recoveryState(h);
  const receipt = before.receipts.find(({ _id }) => _id === incoming._id)!;
  expect(before.receipts[0]).toMatchObject({ eventId: created.id, state: "applied", revision: 4 });
  expect(before.receipts[0].body).toBeUndefined();
  expect(receipt).toMatchObject({
    state: "held", revision: 5, fromLog: false, transferCheck: true, body: expect.any(String),
  });
  expect(receipt.body).toBe(incoming.body);
  if (roundTrip) {
    expect(before.receipts[2]).toMatchObject({
      state: "pending", revision: 6, fromLog: false, body: expect.any(String),
    });
  }
  expect(before.objects).toMatchObject([{ applied: 4, observed: roundTrip ? 6 : 5 }]);
  return { h, events, current, receipt, before };
}

type TransferProofRemote = {
  events: HistoryDelivery[];
  terminal: { id: string } & Record<string, unknown>;
  tail: HistoryDelivery[];
  bookingStatus?: number;
};

function stubTransferProof(remote: TransferProofRemote, split = false) {
  return stubCalvana((url) => {
    if (url.pathname === `/v1/bookings/${remote.terminal.id}`)
      return remote.bookingStatus ? Response.json({}, { status: remote.bookingStatus }) : Response.json(remote.terminal);
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.get("object_id")).toBe(remote.terminal.id);
    const cursor = url.searchParams.get("cursor");
    if (!cursor) {
      return split ? page(remote.events.slice(0, 2), "transfer-out", true) : page(remote.events, "transfer-end");
    }
    if (split && cursor === "transfer-out") return page(remote.events.slice(2), "transfer-end");
    expect(cursor).toBe("transfer-end");
    return page(remote.tail, "transfer-end");
  });
}

async function readProviderTransferProof(h: Fixture) {
  const conn = (await h.connection())!;
  return h.t.action((ctx) => readTransferHistory(ctx, conn, booking.id, 4, Date.now() + 10_000));
}

it.each([false, true])("verifies a host transfer with return leg %s", async (roundTrip) => {
  const { h, events, current, before } = await transferProofFixture(roundTrip);
  const fetch = stubTransferProof({ events, terminal: current, tail: [] }, roundTrip);
  expect(await readProviderTransferProof(h)).toBeTruthy();
  expect(fetch.mock.calls.map(([input]) => {
    const url = new URL(input);
    return [url.pathname, url.searchParams.get("cursor")];
  })).toEqual([
    ["/v1/events", null],
    ...(roundTrip ? [["/v1/events", "transfer-out"]] : []),
    [`/v1/bookings/${booking.id}`, null],
    ["/v1/events", "transfer-end"],
  ]);
  expect(await recoveryState(h)).toEqual(before);
});

function changeTransferProofBooking(remote: TransferProofRemote, change: Record<string, unknown>) {
  remote.terminal = { ...remote.terminal, ...change };
  remote.events.at(-1)!.data.object = remote.terminal;
}

const transferProofRejections: { name: string; edit: (remote: TransferProofRemote) => void; reads?: number }[] = [
  { name: "a failed current booking GET", reads: 2, edit: (remote) => { remote.bookingStatus = 404; } },
  { name: "a new event in the tail", reads: 3, edit: ({ events, tail }) => {
    const transfer = events[1];
    const timestamp = iso(Date.now());
    tail.push({ ...transfer, id: "evt_7", revision: 7, timestamp,
      data: { ...transfer.data, object: { ...transfer.data.object, updated_at: timestamp } } });
  } },
  { name: "a test event", edit: ({ events }) => { events.at(-1)!.test = true; } },
  { name: "a different event workspace", edit: ({ events }) => { events.at(-1)!.workspace_id = "wsp_other"; } },
  { name: "a different booking workspace", edit: (remote) => {
    remote.terminal = { ...remote.terminal, workspace_id: "wsp_other" };
  } },
  { name: "a missing prior host", edit: ({ events }) => { events.at(-1)!.data.previous = null; } },
  { name: "a wrong prior host", edit: ({ events }) => {
    events.at(-1)!.data.previous = { host: { id: "mem_other", name: "Other closer", email: "other@example.com" } };
  } },
  { name: "a member actor with an API key identity", edit: ({ events }) => {
    Object.assign(events.at(-1)!.actor, { api_key_id: "key_other" });
  } },
  { name: "an unknown member", edit: ({ events }) => { events.at(-1)!.actor.member_id = "mem_missing"; } },
  { name: "an empty assistant name", edit: ({ events }) => { Object.assign(events.at(-1)!.actor, { app: "" }); } },
  { name: "an unrelated system actor", edit: ({ events }) => {
    Object.assign(events.at(-1)!.actor, { type: "system", reason: "hubspot", member_id: null });
  } },
  { name: "changed form answers", edit: (remote) => {
    changeTransferProofBooking(remote, {
      answers: [{ question_id: "qst_transfer", question_text: "Note", type: "text",
        value: "Different answer", text: "Different answer", truncated: false }],
    });
  } },
  { name: "an additional booking field", edit: (remote) => {
    changeTransferProofBooking(remote, { unexpected_flag: true });
  } },
  { name: "a gap that could hide a round trip", edit: ({ events }) => { events.at(-1)!.revision += 2; } },
  { name: "a duplicate event ID", edit: ({ events }) => { events.at(-1)!.id = events[1].id; } },
  { name: "publication timestamps that go backwards", edit: (remote) => {
    const timestamp = iso(Date.parse(remote.events[1].timestamp) - 1);
    remote.events.at(-1)!.timestamp = timestamp;
    changeTransferProofBooking(remote, { updated_at: timestamp });
  } },
  { name: "a changed terminal slot", edit: (remote) => {
    remote.terminal = { ...remote.terminal, start_at: iso(now + day + hour), end_at: iso(now + day + 2 * hour) };
  } },
];

it.each(transferProofRejections)("rejects transfer history with $name", async ({ edit, reads }) => {
  const { h, events, current, before } = await transferProofFixture(true);
  const remote: TransferProofRemote = { events, terminal: current, tail: [] };
  edit(remote);
  const fetch = stubTransferProof(remote);
  expect(await readProviderTransferProof(h)).toBeNull();
  if (reads !== undefined) expect(fetch).toHaveBeenCalledTimes(reads);
  expect(await recoveryState(h)).toEqual(before);
});

async function readFixtureTransfers(h: Fixture, events: HistoryDelivery[], current: TransferProofRemote["terminal"]) {
  stubTransferProof({ events, terminal: current, tail: [] });
  return readProviderTransferProof(h);
}

async function localTransferStamp(h: Fixture, bookingId: string) {
  return h.t.run(async (ctx) => {
    const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
    return (await transferState(ctx, conn, bookingId))?.stamp ?? null;
  });
}

async function localTransferLegCount(
  h: Fixture,
  bookingId: string,
  stamp: string,
  proof: NonNullable<Awaited<ReturnType<typeof readFixtureTransfers>>>,
) {
  return h.t.run(async (ctx) => {
    const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
    return (await verifiedTransfers(ctx, conn, bookingId, stamp, proof))?.legs.length ?? null;
  });
}

it.each([
  { name: "one held transfer", roundTrip: false, legs: 1 },
  { name: "a held transfer and its pending return", roundTrip: true, legs: 2 },
])("proves $name from the bodyless applied predecessor without changing CRM or receipts",
  async ({ roundTrip, legs }) => {
    const { h, current, events, before } = await transferProofFixture(roundTrip);
    const stamp = await localTransferStamp(h, current.id);
    expect(stamp).toEqual(expect.any(String));
    const proof = await readFixtureTransfers(h, events, current);
    expect(proof).toBeDefined();
    expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(legs);
    expect(await recoveryState(h)).toEqual(before);
  },
);

type LocalTransferFixture = Awaited<ReturnType<typeof transferProofFixture>>;

it.each<{
  change: string;
  seed: (ctx: MutationCtx, f: LocalTransferFixture) => Promise<unknown>;
}>([
  {
    change: "the tracker no longer links to a meeting",
    seed: ({ db }, { before }) =>
      db.patch("calvanaObjects", before.objects[0]._id, { meetingId: undefined }),
  },
  {
    change: "the applied predecessor no longer links to the tracked meeting",
    seed: ({ db }, { before }) =>
      db.patch("calvanaReceipts", before.receipts[0]._id, { meetingId: undefined }),
  },
  {
    change: "the pointed-to transfer belongs to another tenant",
    seed: async ({ db }, { receipt }) => {
      const tenantId = await db.insert("tenants", {
        companyName: "Other tenant", contactEmail: "other@example.com", workosOrgId: "org_other",
        status: "active", inviteExpiresAt: 0, createdBy: "test",
      });
      await db.patch("calvanaReceipts", receipt._id, { tenantId });
    },
  },
  {
    change: "the pointed-to delivery is protected as a conflict",
    seed: async ({ db }, { receipt }) => {
      await db.patch("calvanaReceipts", receipt._id, {
        protectedDelivery: {
          kind: "conflict", providerId: receipt.eventId, revision: receipt.revision,
          digest: await sha256Hex(receipt.body!),
        },
      });
    },
  },
  {
    change: "the retained signed event names a different actor from the fetched log",
    seed: async ({ db }, { events, receipt }) => {
      const [created, transfer] = events;
      const changed = { ...transfer, actor: { ...transfer.actor, member_id: created.actor.member_id } };
      expect(changed.actor.member_id).not.toBe(transfer.actor.member_id);
      const body = await seal(receipt, "event:" + receipt.eventId, JSON.stringify(changed));
      await db.patch("calvanaReceipts", receipt._id, { body });
    },
  },
  {
    change: "the original booking credit is missing",
    seed: ({ db }, { before }) =>
      db.delete("dealAttributions", before.credits.find((credit) => credit.source.kind === "booking_closer")!._id),
  },
  {
    change: "two booking credit rows claim the same meeting",
    seed: ({ db }, { before }) => {
      const { _id, _creationTime, ...credit } = before.credits.find((row) => row.source.kind === "booking_closer")!;
      return db.insert("dealAttributions", credit);
    },
  },
  {
    change: "the CRM assignee changed after the proof started",
    seed: async (ctx, { h, before }) => {
      const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
      const dest = conn.mappings!.hosts.find(({ memberId }) => memberId === additionalConsentHost.id)!;
      await patchMeetingLifecycle(ctx, before.meetings[0]._id, { assignedCloserId: dest.userId });
    },
  },
])("preserves local state when $change", async ({ seed }) => {
  const f = await transferProofFixture(true);
  const { h, current, events } = f;
  const stamp = await localTransferStamp(h, current.id);
  expect(stamp).toEqual(expect.any(String));
  const proof = await readFixtureTransfers(h, events, current);
  expect(proof).toBeDefined();
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(2);

  await h.t.run((ctx) => seed(ctx, f));
  const changed = await recoveryState(h);
  expect(changed.receipts.map(({ _id }) => _id)).toEqual(f.before.receipts.map(({ _id }) => _id));
  expect(changed.receipts.find(({ _id }) => _id === f.receipt._id)).toMatchObject({
    state: "held", body: expect.any(String),
  });
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBeNull();
  const fresh = await localTransferStamp(h, current.id);
  if (fresh !== null) {
    expect(await localTransferLegCount(h, current.id, fresh, proof!)).toBeNull();
  }
  expect(await recoveryState(h)).toEqual(changed);
});

it.each(["unchanged", "owner review", "changed proposal", "another snapshot", "temporary name", "too early"] as const)(
  "matches a transfer proof to an untouched host-only schedule copy (%s)", async (change) => {
    const { h, events, current, receipt } = await transferProofFixture();
    const observed = change === "temporary name"
      ? { ...current, prospect: { ...current.prospect, first_name: "Temporary" } } : current;
    await observeBooking(h, observed);
    const { receipts, objects } = await h.state();
    const copy = receipts.find((r) => r._id === objects[0].driftReceiptId)!;
    expect(copy).toMatchObject({ baseline: true, state: "held", transferCheck: true });
    if (change === "owner review") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
        reviewedBy: h.adminId, reviewedAt: Date.now(),
      }));
    } else if (change === "too early") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, { receivedAt: receipt.occurredAt - 1 }));
    } else if (change === "changed proposal") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
        proposal: { ...copy.proposal!, attendance: "conducted" },
      }));
    } else if (change === "another snapshot") {
      const { _id, _creationTime, ...other } = copy;
      await h.t.run(({ db }) => db.insert("calvanaReceipts", { ...other, eventId: "snapshot:other" }));
    }
    const before = await recoveryState(h);
    const proof = await readFixtureTransfers(h, events, current);
    const result = await h.t.run(async (ctx) => {
      const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
      const state = await transferState(ctx, conn, current.id);
      if (state) return (await verifiedTransfers(ctx, conn, current.id, state.stamp, proof!))?.covered?._id;
    });
    expect(result).toBe(change === "unchanged" ? receipt._id : null);
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps a transfer proof stable on exact aliases and routine retries but rejects a connection change", async () => {
  const { h, events, current, receipt, before } = await transferProofFixture();
  await h.receive({ ...events[1], id: "evt_alias" });
  const proof = await readFixtureTransfers(h, events, current);
  const stamp = await localTransferStamp(h, current.id);
  expect(stamp).toBeTruthy();
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() });
    await db.patch("calvanaObjects", before.objects[0]._id, { checkedAt: Date.now() });
    await db.patch("calvanaReceipts", receipt._id, { attempts: 2 });
  });
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(1);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBeNull();
});

it.each([false, true])("requires the transfer proof to match a reviewed move with later confirmation %s", async (confirmed) => {
  const f = await linkedReconciliationFixture("member move");
  const { h, id, last, terminal } = f;
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  expect((await f.reconcile(checked.reconciliation!.key)).applied).toBe(true);
  vi.setSystemTime(Date.now() + 1_000);
  await approveConsentHosts(h, 2);
  const { id: member_id, name, email } = additionalConsentHost;
  const events = [...f.prefix, ...f.suffix];
  const updated = confirmed ? { ...terminal, updated_at: iso(Date.now()),
    confirmation: { confirmed: true, confirmed_at: iso(Date.now()), source: "email" } } : terminal;
  if (confirmed) {
    const confirmation = bookingHistoryEvent(last.revision + 1, "booking.confirmed", updated,
      { confirmation: terminal.confirmation });
    events.push(confirmation);
    stubCalvana(historyResponses(updated, events));
    await h.receive(confirmation);
    const row = (await h.state()).receipts.find((r) => r.eventId === confirmation.id)!;
    await h.process(row._id);
    expect((await h.state()).objects.find((o) => o.subjectId === id)?.applied).toBe(confirmation.revision);
    vi.setSystemTime(Date.now() + 1_000);
  }
  const applied = events.at(-1)!.revision;
  const current = { ...updated, updated_at: iso(Date.now()), host: { id: member_id, name, email } };
  const changed = bookingHistoryEvent(applied + 1, "booking.host_changed", current, { host: terminal.host });
  const event = { ...changed, actor: { ...changed.actor, type: "member", member_id } };
  await h.receive(event);
  const before = await recoveryState(h);
  events.push(event);
  stubTransferProof({ events, terminal: current, tail: [] });
  const conn = (await h.connection())!;
  const proof = await h.t.action((ctx) => readTransferHistory(ctx, conn, id, applied, Date.now() + 10_000, last.revision));
  const stamp = await localTransferStamp(h, id);
  expect(proof).toBeTruthy();
  expect(stamp).toBeTruthy();
  expect(await localTransferLegCount(h, id, stamp!, proof!)).toBe(1);
  expect(await localTransferLegCount(h, id, stamp!, { ...proof!, invitation: "different" })).toBeNull();
  expect(await recoveryState(h)).toEqual(before);
});

it("permits only a clock-only transition to unknown on a transfer proof after the saved end", async () => {
  const { h, current, events } = await transferProofFixture();
  const after = { ...current, attendance: "unknown" };
  expect(await readFixtureTransfers(h, events, after)).toBeNull();
  vi.setSystemTime(Date.parse(current.end_at));
  expect(await readFixtureTransfers(h, events, after)).toMatchObject({ elapsed: true });
  expect(await readFixtureTransfers(h, events, { ...after, outcome: { status: "conducted" } })).toBeNull();
});

it("orders the transfer proof by revision when two off-calendar deliveries arrive backwards", async () => {
  const { events: [created, outbound], current: middle } = await transferProofFixture();
  const h = await trackedBooking(created);
  await approveConsentHosts(h, 0);
  const host = { id: "mem_final", name: "Final closer", email: "final@example.com" };
  const conn = (await h.connection())!;
  const userId = await h.t.run(async (ctx) => {
    const id = await ctx.db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_final", email: host.email,
      fullName: host.name, role: "closer", isActive: true,
    });
    await ensureUserTeamMember(ctx, id);
    await ctx.db.patch("calvanaConnections", h.connectionId, {
      catalog: { ...conn.catalog, members: [...conn.catalog.members,
        { ...host, active: true, takesCalls: true, pickable: true }] },
    });
    return id;
  });
  await saveHistorySetup(h, { ...conn.mappings!, hosts: [...conn.mappings!.hosts, { memberId: host.id, userId }] }, 1);
  const current = { ...middle, updated_at: iso(Date.now()), host };
  const final = { ...bookingHistoryEvent(6, "booking.host_changed", current, { host: middle.host }),
    actor: outbound.actor };
  await h.receive(final);
  await h.receive(outbound);
  const { receipts, objects } = await h.state();
  expect(objects[0].transferReceiptId).toBe(receipts.find((r) => r.revision === 6)!._id);
  const proof = await readFixtureTransfers(h, [created, outbound, final], current);
  const stamp = await localTransferStamp(h, current.id);
  expect(stamp).toBeTruthy();
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(2);
});

it("verifies a transfer proof after Calvana offboards the original host", async () => {
  const { events: [created, outbound], current } = await transferProofFixture();
  const h = await trackedBooking(created);
  await approveConsentHosts(h, 0);
  const conn = (await h.connection())!;
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    catalog: { ...conn.catalog, members: conn.catalog.members.map((m) =>
      m.id === booking.host.id ? { ...m, active: false, takesCalls: false } : m) },
  }));
  const event = { ...outbound, actor: { ...outbound.actor, type: "system", member_id: null } };
  Object.assign(event.actor, { reason: "offboarding" });
  await h.receive(event);
  const proof = await readFixtureTransfers(h, [created, event], current);
  const stamp = await localTransferStamp(h, current.id);
  expect(stamp).toBeTruthy();
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(1);
});

it("checks a retained predecessor body against the transfer proof", async () => {
  const { h, current, events, before } = await transferProofFixture();
  const [created] = events;
  const row = before.receipts[0];
  const proof = await readFixtureTransfers(h, events, current);
  for (const match of [true, false]) {
    const raw = match ? created : { ...created, actor: events[1].actor };
    const body = await seal(row, "event:" + row.eventId, JSON.stringify(raw));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
    const stamp = await localTransferStamp(h, current.id);
    expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(match ? 1 : null);
  }
});

it.each([false, true])("expires only an exact terminal legacy proposal without claiming transfer proof coverage, return %s",
  async (returned) => {
    const { h, events, current, receipt } = await transferProofFixture();
    await observeBooking(h, current);
    const { objects, receipts } = await h.state();
    const copy = receipts.find((r) => r._id === objects[0].driftReceiptId)!;
    expect(copy.snapshotInvitation).toMatch(/^[a-f0-9]{64}$/);
    await h.t.run(async ({ db }) => {
      await db.patch("calvanaReceipts", copy._id, { snapshotInvitation: undefined, transferCheck: undefined });
      await db.patch("calvanaReceipts", receipt._id, { transferCheck: undefined });
      await db.patch("calvanaObjects", objects[0]._id, { transferReceiptId: undefined });
    });
    if (returned) {
      const outgoing = current.host;
      const returnedBooking = { ...current, updated_at: iso(Date.now()),
        host: { ...booking.host, name: "Closer", email: "closer@example.com" } };
      const leg = bookingHistoryEvent(6, "booking.host_changed", returnedBooking, { host: outgoing });
      const event = { ...leg, actor: events[1].actor };
      events.push(event);
      await h.receive(event);
    }
    const before = await recoveryState(h);
    const proof = await readFixtureTransfers(h, events, events.at(-1)!.data.object as typeof current);
    expect(proof).toBeTruthy();
    const result = await h.t.run(async (ctx) => {
      const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
      const state = await transferState(ctx, conn, current.id);
      if (!state) return;
      const plan = await verifiedTransfers(ctx, conn, current.id, state.stamp, proof!);
      if (plan) return { obsolete: plan.obsolete, covered: !!plan.covered };
    });
    expect(result).toEqual(returned ? null : { obsolete: true, covered: false });
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("separates outside API assignments from Magnus requests in log-only transfer proof", async () => {
  const { events: [created, outbound], current } = await transferProofFixture();
  const h = await trackedBooking(created);
  await approveConsentHosts(h, 0);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { keyId: "key_magnus" }));
  const conn = (await h.connection())!;
  const event = { ...outbound, actor: { ...outbound.actor, type: "api_key", member_id: null } };
  Object.assign(event.actor, { api_key_id: "key_magnus" });
  expect(await readFixtureTransfers(h, [created, event], current)).toBeNull();
  Object.assign(event.actor, { api_key_id: "key_other" });
  await h.t.action((ctx) => ingest(ctx, conn, JSON.stringify(event), true));
  const state = await h.state();
  expect(state.receipts[1]).toMatchObject({ transferCheck: true, fromLog: true });
  const proof = await readFixtureTransfers(h, [created, event], current);
  const stamp = await localTransferStamp(h, current.id);
  expect(await localTransferLegCount(h, current.id, stamp!, proof!)).toBe(1);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    mappings: { ...conn.mappings!, hosts: conn.mappings!.hosts.map((m) => ({ ...m, userId: h.closerId })) },
  }));
  const changed = await localTransferStamp(h, current.id);
  expect(await localTransferLegCount(h, current.id, changed!, proof!)).toBeNull();
});

it("accepts a transfer proof when the last host arrives before an in-pool change on a reviewed move", async () => {
  const f = await linkedReconciliationFixture("prospect move");
  const { h, id, last, terminal } = f;
  stubCalvana(f.respond);
  const checked = await f.lookup(true, true);
  expect((await f.reconcile(checked.reconciliation!.key)).applied).toBe(true);
  vi.setSystemTime(Date.now() + 1_000);
  await approveConsentHosts(h, 2);
  const { id: member_id, name, email } = additionalConsentHost;
  const middle = { ...terminal, updated_at: iso(Date.now()), host: linkedHistoryBooking().host };
  const first = bookingHistoryEvent(last.revision + 1, "booking.host_changed", middle, { host: terminal.host });
  const actor = { ...first.actor, type: "member", member_id };
  const outbound = { ...first, actor };
  vi.setSystemTime(Date.now() + 1_000);
  const current = { ...middle, updated_at: iso(Date.now()), host: { id: member_id, name, email } };
  const final = { ...bookingHistoryEvent(last.revision + 2, "booking.host_changed", current, { host: middle.host }), actor };
  const events = [...f.prefix, ...f.suffix, outbound, final];
  await h.receive(final);
  await h.receive(outbound);
  const earlier = (await h.state()).receipts.find((r) => r.eventId === outbound.id)!;
  expect(earlier.transferCheck).toBe(false);
  stubCalvana(historyResponses(current, events));
  await h.process(earlier._id);
  const before = await recoveryState(h);
  expect(before.receipts.find((r) => r._id === earlier._id)).toMatchObject({
    state: "held", reason: expect.stringContaining("after a reviewed import"), body: earlier.body,
  });
  expect(before.objects.find((o) => o.subjectId === id)?.transferReceiptId)
    .toBe(before.receipts.find((r) => r.eventId === final.id)!._id);
  const conn = (await h.connection())!;
  const proof = await h.t.action((ctx) => readTransferHistory(ctx, conn, id, last.revision, Date.now() + 10_000));
  expect(proof).toBeTruthy();
  const stamp = await localTransferStamp(h, id);
  expect(stamp).toBeTruthy();
  expect(await localTransferLegCount(h, id, stamp!, proof!)).toBe(2);
  expect(await recoveryState(h)).toEqual(before);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", earlier._id, { reason: "Other hold" }));
  expect(await localTransferStamp(h, id)).toBeNull();
});

it.each([true, false])("fingerprints the transfer proof copy of a return before delivery, full match %s", async (match) => {
  const { h, current: middle, events } = await transferProofFixture();
  const current = { ...middle, updated_at: iso(Date.now()), host: {
    ...booking.host, name: "Closer", email: "closer@example.com",
  } };
  const back = { ...bookingHistoryEvent(6, "booking.host_changed", current, { host: middle.host }), actor: events[1].actor };
  const observed = match ? current : { ...current, prospect: { ...current.prospect, first_name: "Temporary" } };
  await observeBooking(h, observed);
  await h.receive(back);
  const { objects, receipts } = await h.state();
  const copy = receipts.find((r) => r._id === objects[0].driftReceiptId)!;
  const proof = await readFixtureTransfers(h, [...events, back], current);
  expect(proof).toBeTruthy();
  const stamp = await localTransferStamp(h, current.id);
  expect(stamp).toBeTruthy();
  const result = await h.t.run(async (ctx) => {
    const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
    const plan = await verifiedTransfers(ctx, conn, current.id, stamp!, proof!);
    if (plan) return { covered: plan.covered?.revision, obsolete: plan.obsolete };
  });
  expect(result).toEqual(match ? { covered: 6, obsolete: false } : null);
  expect(copy.snapshotInvitation).toMatch(/^[a-f0-9]{64}$/);
});

async function earlierOwnerCopyTransferFixture(f: LocalTransferFixture) {
  const { events, current } = f;
  const [created, transfer] = events;
  vi.setSystemTime(now);
  const h = await trackedBooking(created);
  await approveConsentHosts(h, 0);

  vi.setSystemTime(Date.parse(transfer.timestamp) + 500);
  await observeBooking(h, current);
  const proposed = await h.state();
  const copy = proposed.receipts.find(({ _id }) => _id === proposed.objects[0].driftReceiptId)!;
  expect(copy).toMatchObject({
    type: "booking.snapshot", state: "held", baseline: true, transferCheck: true,
    proposal: {
      requiresOwner: true, fromId: proposed.meetings[0]._id, status: "scheduled",
      before: proposed.meetings[0].scheduledAt, after: proposed.meetings[0].scheduledAt,
      beforeHost: "Closer", afterHost: additionalConsentHost.name,
    },
  });
  expect(copy.reviewedBy).toBeUndefined();
  expect(copy.reviewedAt).toBeUndefined();

  vi.setSystemTime(Date.now() + 500);
  await h.receive(transfer);
  const received = await recoveryState(h);
  const receipt = received.receipts.find(({ eventId }) => eventId === transfer.id)!;
  expect(receipt).toMatchObject({ state: "pending", transferCheck: true, body: expect.any(String) });
  expect(receipt.receivedAt).toBeGreaterThan(copy.receivedAt);
  expect(received.receipts.find(({ _id }) => _id === copy._id)).toEqual(copy);
  expect(received.objects[0]).toMatchObject({ applied: 4, observed: 5, driftReceiptId: copy._id });
  return { h, events, current, receipt, copy };
}

it.each([
  { name: "one held transfer", roundTrip: false, earlierCopy: false },
  { name: "a held transfer and its pending return", roundTrip: true, earlierCopy: false },
  { name: "a pending transfer whose owner copy arrived first", roundTrip: false, earlierCopy: true },
])("recovers $name once through the transfer worker", async ({ roundTrip, earlierCopy }) => {
  const f = await transferProofFixture(roundTrip);
  const { h, events, current, receipt, copy } = earlierCopy
    ? await earlierOwnerCopyTransferFixture(f)
    : { ...f, copy: undefined };
  const { deals: [deal], meetings: [meeting] } = await h.state();
  await h.t.run(({ db }) => db.insert("meetingFormResponses", {
    tenantId: h.tenantId, opportunityId: deal._id, leadId: deal.leadId, meetingId: meeting._id,
    fieldKey: "booking_note", questionLabelSnapshot: "Booking note", answerText: "Saved response",
    capturedAt: meeting.createdAt,
  }));
  const before = await recoveryState(h);
  const conn = (await h.connection())!;
  const destination = conn.mappings!.hosts.find(({ memberId }) => memberId === additionalConsentHost.id)!;
  expect(before.credits.filter(({ source }) => source.kind === "booking_closer")).toMatchObject([{
    meetingId: meeting._id, source: { kind: "booking_closer", userId: h.closerId },
  }]);
  expect(deal.assignedCloserId).toBe(h.closerId);

  const proof = await readFixtureTransfers(h, events, current);
  expect(proof?.changes.map(({ id }) => id)).toEqual(events.slice(1).map(({ id }) => id));
  const terminal = proof!.changes.at(-1)!;
  const terminalReceipt = before.receipts.find(({ eventId }) => eventId === terminal.id)!;
  const fetch = stubTransferProof({ events, terminal: current, tail: [] }, roundTrip);
  const recover = () => h.t.action(internal.calvana.transferRecovery.recover, {
    tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id: receipt._id,
  });
  await recover();
  expect(fetch).toHaveBeenCalled();
  expect(fetch.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);

  const after = await recoveryState(h);
  const closers = [h.closerId, destination.userId, ...(roundTrip ? [h.closerId] : [])];
  expect(after.meetings).toEqual([{
    ...meeting,
    assignedCloserId: closers.at(-1),
    calvanaHostId: current.host.id,
    reassignedFromCloserId: h.closerId,
    calvanaEvidence: { attendance: "upcoming", updatedAt: terminalReceipt.receivedAt },
  }]);
  for (const key of ["leads", "identifiers", "deals", "credits", "responses", "commands"] as const) {
    expect(after[key], key).toEqual(before[key]);
  }
  const outboundJobs = (state: typeof before) => state.outgoingJobs
    .filter(({ name }) => /^slack\/|notify|remind|invitation/i.test(name));
  expect(outboundJobs(after)).toEqual(outboundJobs(before));

  expect(after.events.slice(0, before.events.length)).toEqual(before.events);
  expect(after.events.slice(before.events.length).map(({ metadata, ...entry }) => ({
    ...entry, metadata: JSON.parse(metadata ?? "{}"),
  }))).toMatchObject(proof!.changes.map(({ occurredAt }, i) => ({
    eventType: "meeting.reassigned", entityType: "meeting", entityId: meeting._id,
    fromStatus: "scheduled", toStatus: "scheduled", source: "pipeline", occurredAt,
    metadata: {
      source: "calvana", opportunityId: deal._id, fromCloserId: closers[i], toCloserId: closers[i + 1],
    },
  })));

  expect(after.objects).toMatchObject([{
    meetingId: meeting._id, applied: terminal.revision, observed: terminal.revision,
    lastEventAt: terminal.occurredAt, lastType: terminal.type,
  }]);
  expect(after.objects[0].transferReceiptId).toBeUndefined();
  expect(after.objects[0].driftReceiptId).toBeUndefined();
  expect(after.receipts.map(({ _id }) => _id)).toEqual(before.receipts.map(({ _id }) => _id));
  expect(after.receipts.find(({ eventId }) => eventId === events[0].id))
    .toEqual(before.receipts.find(({ eventId }) => eventId === events[0].id));
  for (const fact of proof!.changes) {
    const applied = after.receipts.find(({ eventId }) => eventId === fact.id)!;
    expect(applied).toMatchObject({
      state: "applied", meetingId: meeting._id, fromLog: false, revision: fact.revision,
      protectedDelivery: { providerId: fact.id, revision: fact.revision, digest: fact.delivery },
    });
    expect(applied.body).toBeUndefined();
    expect(applied.reviewedBy).toBeUndefined();
    expect(applied.reviewedAt).toBeUndefined();
  }
  if (copy) {
    const covered = after.receipts.find(({ _id }) => _id === copy._id)!;
    expect(covered).toMatchObject({ state: "ignored", coveredBy: receipt._id });
    expect(covered.body).toBeUndefined();
    expect(covered.reviewedBy).toBeUndefined();
    expect(covered.reviewedAt).toBeUndefined();
  }

  fetch.mockClear();
  for (const delivery of events.slice(1)) await h.receive(delivery);
  await recover();
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(after);
});

function pauseTransferRecovery({ h, receipt, events, current }: Pick<LocalTransferFixture, "h" | "receipt"> &
    { events: HistoryDelivery[]; current: TransferProofRemote["terminal"] }) {
  const started = deferred<void>();
  const release = deferred<void>();
  const fetch = stubTransferProof({ events, terminal: current, tail: [] });
  const respond = fetch.getMockImplementation()!;
  let paused = false;
  fetch.mockImplementation(async (input, init) => {
    const url = new URL(input);
    if (!paused && url.pathname === "/v1/events" && url.searchParams.get("cursor") === "transfer-end") {
      paused = true;
      started.resolve();
      await release.promise;
    }
    return respond(input, init);
  });
  const recover = (id = receipt._id) => h.t.action(internal.calvana.transferRecovery.recover, {
    tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id,
  });
  return { fetch, recover, started: started.promise, release: release.resolve };
}

function expectUnchangedTransferEvidence(
  after: Awaited<ReturnType<typeof recoveryState>>,
  before: Awaited<ReturnType<typeof recoveryState>>,
) {
  for (const key of ["leads", "identifiers", "meetings", "deals", "credits", "events", "responses", "commands"] as const) {
    expect(after[key], key).toEqual(before[key]);
  }
  const tracking = (state: typeof before) => state.objects.map(({
    _id, meetingId, observed, applied, lastType, lastEventAt, transferReceiptId, driftReceiptId,
  }) => ({ _id, meetingId, observed, applied, lastType, lastEventAt, transferReceiptId, driftReceiptId }));
  expect(tracking(after)).toEqual(tracking(before));
  expect(after.receipts).toMatchObject(before.receipts.map(({ attempts: _attempts, ...receipt }) => receipt));
}

it.each(["disable", "meeting assignee", "deal owner", "connection generation", "new held receipt"] as const)(
  "keeps transfer evidence and rejects the in-flight proof after a change to %s",
  async (scenario) => {
    vi.stubEnv("CALVANA_TRANSFER_RECOVERY_DISABLED", "0");
    const f = await transferProofFixture(scenario !== "new held receipt");
    const { h, before, current } = f;
    const { fetch, recover, started, release } = pauseTransferRecovery(f);
    const recovering = recover();
    let changed: Awaited<ReturnType<typeof recoveryState>>;
    try {
      expect(await Promise.race([started.then(() => true), recovering.then(() => false)])).toBe(true);
      expectUnchangedTransferEvidence(await recoveryState(h), before);
      if (scenario === "disable") {
        vi.stubEnv("CALVANA_TRANSFER_RECOVERY_DISABLED", "1");
      } else if (scenario === "connection generation") {
        await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
      } else if (scenario === "new held receipt") {
        await observeBooking(h, current);
        const { objects: [tracked], receipts } = await h.state();
        expect(receipts.find(({ _id }) => _id === tracked.driftReceiptId)).toMatchObject({
          state: "held", type: "booking.snapshot", transferCheck: true,
          proposal: { requiresOwner: true, afterHost: additionalConsentHost.name },
        });
      } else {
        const conn = (await h.connection())!;
        const { userId } = conn.mappings!.hosts.find(({ memberId }) => memberId === additionalConsentHost.id)!;
        if (scenario === "meeting assignee") {
          await h.t.run((ctx) => patchMeetingLifecycle(ctx, before.meetings[0]._id, { assignedCloserId: userId }));
        } else {
          await h.t.run((ctx) => patchOpportunityLifecycle(ctx, before.deals[0]._id, { assignedCloserId: userId }));
        }
      }
      changed = await recoveryState(h);
    } finally {
      release();
      await recovering;
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    expectUnchangedTransferEvidence(await recoveryState(h), changed);
    expect((await h.connection())?.generation).toBe(scenario === "connection generation" ? 2 : 1);
  },
);

it.each(["same receipt", "other transfer receipt"] as const)(
  "runs only one recovery for an overlapping claim on the %s",
  async (scenario) => {
    vi.stubEnv("CALVANA_TRANSFER_RECOVERY_DISABLED", "0");
    const f = await transferProofFixture(true);
    const { h, receipt } = f;
    const other = f.before.receipts.find(({ state }) => state === "pending")!;
    await h.t.run(({ db }) => db.patch("calvanaReceipts", other._id, { transferCheck: true }));
    const before = await recoveryState(h);
    const { fetch, recover, started, release } = pauseTransferRecovery(f);
    const recovering = recover();
    try {
      expect(await Promise.race([started.then(() => true), recovering.then(() => false)])).toBe(true);
      await recover(scenario === "same receipt" ? receipt._id : other._id);
      expect(fetch).toHaveBeenCalledTimes(3);
      expectUnchangedTransferEvidence(await recoveryState(h), before);
    } finally {
      release();
      await recovering;
    }

    const after = await recoveryState(h);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(after.objects).toMatchObject([{ applied: 6, observed: 6 }]);
    expect(after.receipts.map(({ state }) => state)).toEqual(["applied", "applied", "applied"]);
    expect(after.receipts.every(({ body }) => body === undefined)).toBe(true);
    expect(after.meetings).toMatchObject([{
      _id: before.meetings[0]._id, assignedCloserId: h.closerId, calvanaHostId: f.current.host.id,
      reassignedFromCloserId: h.closerId,
    }]);
    expect(after.events.slice(before.events.length).map(({ eventType }) => eventType))
      .toEqual(["meeting.reassigned", "meeting.reassigned"]);
  },
);

function transferArgs({ h, receipt }: Pick<LocalTransferFixture, "h" | "receipt">) {
  return { tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id: receipt._id };
}

const recovery = internal.calvana.transferRecovery;

it.each([
  { scenario: "the transfer first shows the redaction" },
  { scenario: "an applied confirmation first shows the redaction", confirmation: true },
  { scenario: "the transfer also changes the time zone", changedTimeZone: true },
  { scenario: "no deletion was received", missingDeletion: true },
])("checks redacted form transfer recovery when $scenario", async ({
  confirmation, changedTimeZone, missingDeletion,
}) => {
  const h = await fixture();
  const intake = await withInstagramForm(h);
  const original = {
    ...linkedHistoryBooking(), url_params: {},
    form: { ...intake.form, name: "Intake" }, submission_id: "sub_transfer_deleted",
    answers: intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
  };
  const created = bookingHistoryEvent(4, "booking.created", original, null);
  const receiveAndProcess = async (delivery: ReturnType<typeof event>) => {
    await h.receive(delivery);
    const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === delivery.id)!;
    await h.process(receipt._id);
    return receipt._id;
  };
  const createdId = await receiveAndProcess(created);
  const live = await recoveryState(h);
  const [meeting] = live.meetings;
  const [tracker] = live.objects;
  expect(live.receipts).toMatchObject([{ _id: createdId, state: "applied", meetingId: meeting._id }]);
  expect(live.receipts[0].body).toBeUndefined();
  expect(meeting).toMatchObject({
    calvanaProspectId: original.prospect.id, calvanaFormId: original.form.id,
    calvanaSubmissionId: original.submission_id, assignedCloserId: h.closerId,
  });
  expect(live.responses).toMatchObject([{
    meetingId: meeting._id, questionLabelSnapshot: "Instagram", answerText: original.answers[0].text,
  }]);
  expect(live.credits).toContainEqual(expect.objectContaining({
    meetingId: meeting._id, source: { kind: "booking_closer", userId: h.closerId },
  }));
  await h.t.run(({ db }) => db.patch("calvanaObjects", tracker._id, { contactReviewReceiptId: createdId }));
  await approveConsentHosts(h, 0);
  const conn = (await h.connection())!;
  expect(conn.catalog.calendars.find(({ id }) => id === original.calendar.id)?.hosts).toEqual([original.host.id]);
  const destination = conn.mappings!.hosts.find(({ memberId }) => memberId === additionalConsentHost.id)!;

  if (!missingDeletion) {
    vi.setSystemTime(now + 1_000);
    const deletedAt = Date.now();
    const deletion = {
      ...event(2, "submission.deleted", { object: "submission", id: original.submission_id, deleted: true }),
      timestamp: iso(deletedAt),
      actor: { type: "member", member_id: original.host.id, api_key_id: null, app: null, reason: null },
    };
    const deletionId = await receiveAndProcess(deletion);
    const afterDeletion = await recoveryState(h);
    expect(afterDeletion.objects.find(({ subjectId }) => subjectId === original.submission_id)).toMatchObject({
      deleted: true, applied: deletion.revision, lastType: deletion.type, lastEventAt: deletedAt,
    });
    expect(afterDeletion.receipts.find(({ _id }) => _id === deletionId)).toMatchObject({
      subjectId: original.submission_id, workspaceId, type: deletion.type, state: "applied",
      fromLog: false, occurredAt: deletedAt,
    });
    expect(afterDeletion.responses).toEqual([]);
  }

  const events: HistoryDelivery[] = [created];
  const redacted = { ...original, form: null, submission_id: null, answers: [] };
  const confirmationAt = now + 2_000;
  const prior = confirmation ? {
    ...redacted, updated_at: iso(confirmationAt),
    confirmation: { confirmed: true, confirmed_at: iso(confirmationAt), source: "email" },
  } : redacted;
  if (confirmation) {
    vi.setSystemTime(confirmationAt);
    const confirmed = bookingHistoryEvent(5, "booking.confirmed", prior, { confirmation: original.confirmation });
    stubTransferProof({ events: [created, confirmed], terminal: prior, tail: [] });
    const receiptId = await receiveAndProcess(confirmed);
    const confirmedState = await h.state();
    expect(confirmedState.receipts.find(({ _id }) => _id === receiptId)).toMatchObject({
      state: "applied", meetingId: meeting._id,
    });
    expect(confirmedState.meetings[0].calvanaConfirmed).toBe(true);
    events.push(confirmed);
  }
  vi.setSystemTime(now + 3_000);
  const { id, name, email } = additionalConsentHost;
  const current = {
    ...prior, host: { id, name, email }, updated_at: iso(Date.now()),
    ...(changedTimeZone && { timezone: "America/Tegucigalpa" }),
  };
  const change = bookingHistoryEvent(events.at(-1)!.revision + 1, "booking.host_changed", current, { host: prior.host });
  const transfer = { ...change, actor: { ...change.actor, type: "member", member_id: id } };
  events.push(transfer);
  const receiptId = await receiveAndProcess(transfer);
  const before = await recoveryState(h);
  const receipt = before.receipts.find(({ _id }) => _id === receiptId)!;
  expect(receipt).toMatchObject({ state: "held", fromLog: false, transferCheck: true, body: expect.any(String) });
  expect(before.objects.find(({ _id }) => _id === tracker._id)).toMatchObject({
    applied: transfer.revision - 1, observed: transfer.revision, contactReviewReceiptId: createdId,
  });

  const fetch = stubTransferProof({ events, terminal: current, tail: [] });
  const recover = () => h.t.action(recovery.recover, transferArgs({ h, receipt }));
  await recover();
  const after = await recoveryState(h);
  if (changedTimeZone || missingDeletion) {
    expectUnchangedTransferEvidence(after, before);
    return;
  }

  expect(fetch.mock.calls.map(([input]) => {
    const url = new URL(input);
    return [url.pathname, url.searchParams.get("cursor")];
  })).toEqual([["/v1/events", null], [`/v1/bookings/${original.id}`, null], ["/v1/events", "transfer-end"]]);
  expect(after.meetings).toEqual([{
    ...before.meetings[0], assignedCloserId: destination.userId, calvanaHostId: id,
    reassignedFromCloserId: h.closerId, calvanaEvidence: { attendance: "upcoming", updatedAt: receipt.receivedAt },
  }]);
  for (const key of ["leads", "identifiers", "deals", "credits"] as const) expect(after[key]).toEqual(live[key]);
  expect(after.responses).toEqual([]);
  expect(after.events).toEqual([...before.events, expect.objectContaining({
    eventType: "meeting.reassigned", entityId: meeting._id, occurredAt: Date.parse(transfer.timestamp),
  })]);
  expect(after.objects.find(({ _id }) => _id === tracker._id)).toMatchObject({
    applied: transfer.revision, observed: transfer.revision, lastType: transfer.type,
    lastEventAt: Date.parse(transfer.timestamp), meetingId: meeting._id, contactReviewReceiptId: createdId,
  });
  const applied = after.receipts.find(({ _id }) => _id === receiptId)!;
  expect(applied).toMatchObject({
    state: "applied", meetingId: meeting._id, revision: transfer.revision,
    protectedDelivery: { kind: "transfer", providerId: transfer.id, revision: transfer.revision },
  });
  expect(applied.body).toBeUndefined();
  expect(after.receipts.filter(({ _id }) => _id !== receiptId))
    .toEqual(before.receipts.filter(({ _id }) => _id !== receiptId));
  fetch.mockClear();
  await h.receive(transfer);
  await recover();
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(after);
});

it("limits transfer recovery attempts until the retained evidence changes", async () => {
  const f = await transferProofFixture();
  const { h, events, current, receipt, before } = f;
  const args = transferArgs(f);
  const fetch = stubTransferProof({ events, terminal: { ...current, status: "cancelled" }, tail: [] });
  for (let i = 0; i < 5; i++) {
    await h.t.action(recovery.recover, args);
    const after = await recoveryState(h);
    expectUnchangedTransferEvidence(after, before);
    const attempt = after.objects[0].transferAttempt!;
    expect(attempt.count).toBe(Math.min(i + 1, 3));
    vi.setSystemTime(Date.now() + 60_000);
    await h.t.run(async ({ db }) => {
      await db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() });
      await db.patch("calvanaObjects", before.objects[0]._id, { checkedAt: Date.now() });
      await db.patch("calvanaReceipts", receipt._id, { attempts: i + 1 });
    });
  }
  expect(fetch).toHaveBeenCalledTimes(9);
  await observeBooking(h, current);
  const valid = stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, args);
  expect(valid).toHaveBeenCalledTimes(3);
  const { objects: [obj] } = await h.state();
  expect(obj).toMatchObject({ applied: 5, transferThrough: 5 });
  expect(obj.transferAttempt).toBeUndefined();
});

it.each(["expired", "replaced"] as const)("rejects an %s automatic transfer claim", async (condition) => {
  const f = await transferProofFixture();
  const { h, current, events, before } = f;
  const args = transferArgs(f);
  const first = (await h.t.mutation(recovery.claim, args))!;
  const proof = (await readFixtureTransfers(h, events, current))!;
  vi.setSystemTime(first.deadline);
  const next = condition === "replaced" ? await h.t.mutation(recovery.claim, args) : null;
  const finish = (job: typeof first) => h.t.mutation(recovery.finish, {
    ...args, stamp: job.stamp, subjectId: job.subjectId, deadline: job.deadline, proof,
  });
  await finish(first);
  expectUnchangedTransferEvidence(await recoveryState(h), before);
  if (next) {
    await finish(next);
    expect((await h.state()).objects[0]).toMatchObject({ applied: 5, transferThrough: 5 });
  }
});

it.each(["provider id", "new id", "alias id"] as const)(
  "protects a recovered transfer from a conflicting replay with a %s",
  async (channel) => {
    const f = await transferProofFixture(true);
    const { h, events, current, receipt } = f;
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs(f));
    const applied = await recoveryState(h);
    expect(applied.objects[0]).toMatchObject({ applied: 6, transferThrough: 6 });
    const alias = { ...events[1], id: "evt_transfer_repeat" };
    await h.receive(alias);
    await h.receive(alias);
    const after = await h.state();
    expect(after.receipts).toHaveLength(4);
    expect(after.receipts[3]).toMatchObject({
      state: "ignored", coveredBy: receipt._id, protectedDelivery: { kind: "alias" },
    });
    const id = channel === "provider id" ? events[1].id : channel === "alias id" ? alias.id : "evt_different";
    const conflict = { ...events[1], id, actor: { ...events[1].actor, member_id: "mem_other" } };
    await h.receive(conflict);
    await h.receive(conflict);
    const final = await recoveryState(h);
    expect(final.meetings).toEqual(applied.meetings);
    expect(final.events).toEqual(applied.events);
    expect(final.receipts.slice(0, 4)).toEqual(after.receipts);
    expect(final.receipts).toHaveLength(5);
    expect(final.receipts[4]).toMatchObject({
      type: "booking.conflict", state: "held", body: expect.any(String),
      protectedDelivery: { kind: "conflict", revision: 5, providerId: id },
    });
    expect(final.objects[0]).toMatchObject({ applied: 6, observed: 6, linkedConflict: final.receipts[4]._id });
  },
);

it.each(["held", "pending"] as const)("resumes the %s transfer sweep beyond ineligible receipts", async (state) => {
  const f = await transferProofFixture();
  const { h, receipt } = f;
  const { id, ...scope } = transferArgs(f);
  const args = { ...scope, state };
  await h.t.run(async ({ db }) => {
    const { _id, _creationTime, ...prior } = receipt;
    for (let i = 0; i < 6; i++) {
      await db.insert("calvanaReceipts", {
        ...prior, eventId: "earlier" + i, subjectId: "bkg_other" + i, transferCheck: false,
        receivedAt: receipt.receivedAt - 1, state,
      });
    }
    await db.patch("calvanaReceipts", id, { state, transferCheck: state === "held" ? undefined : true });
  });
  const jobs = async () => (await recoveryState(h)).outgoingJobs
    .filter(({ name }) => name === "calvana/transferRecovery:recover");
  const key = state === "held" ? "heldTransferScan" : "pendingTransferScan";
  await h.t.mutation(recovery.sweep, { ...args, generation: 2 });
  expect((await h.connection())![key]).toBeUndefined();
  await h.t.mutation(recovery.sweep, args);
  expect((await h.connection())![key]).toMatchObject({ generation: 1, cursor: expect.any(String) });
  expect(await jobs()).toHaveLength(0);
  await h.t.mutation(recovery.sweep, args);
  expect(await jobs()).toMatchObject([{ args: [{ ...scope, id }] }]);
  expect((await h.connection())![key]).toBeUndefined();
});

it("supersedes the exact terminal legacy copy without claiming approval or granting access", async () => {
  const f = await transferProofFixture();
  const { h, current, events, receipt } = f;
  await observeBooking(h, current);
  const { objects: [obj], meetings: [meeting], deals: [deal] } = await h.state();
  const copyId = obj.driftReceiptId!;
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaObjects", obj._id, { transferReceiptId: undefined });
    await db.patch("calvanaReceipts", receipt._id, { transferCheck: undefined });
    await db.patch("calvanaReceipts", copyId, { transferCheck: undefined, snapshotInvitation: undefined });
  });
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  const copy = after.receipts.find((r) => r._id === copyId)!;
  expect(copy).toMatchObject({
    state: "ignored", reason: expect.stringContaining("superseded"),
    transferAudit: { anchor: after.receipts[0]._id, priorState: "held", verifiedAt: Date.now() },
  });
  expect(copy.coveredBy).toBeUndefined();
  expect(copy.reviewedBy).toBeUndefined();
  expect(after.receipts[1].transferAudit).toEqual(copy.transferAudit);
  expect(after.deals).toEqual([deal]);
  const args = { meetingId: meeting._id };
  const incoming = h.t.withIdentity({ subject: "user_consent_closer", org_id: "org_test" });
  for (const actor of [h.closer, incoming]) {
    await expect(actor.query(api.closer.meetingDetail.getMeetingDetail, args)).rejects.toThrow("Not your meeting");
  }
  const options = await h.admin.query(api.calvana.scheduling.options, args);
  expect(options?.booking?.transfer).toMatchObject({
    fromUserId: deal.assignedCloserId, toUserId: after.meetings[0].assignedCloserId,
  });
});

it("keeps newer attendance when an automatic transfer was delivered late", async () => {
  const f = await transferProofFixture();
  const { h, events, current, before } = f;
  vi.setSystemTime(Date.parse(current.end_at));
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() });
    await db.patch("meetings", before.meetings[0]._id, {
      calvanaEvidence: { updatedAt: Date.now(), attendance: "unknown" },
    });
  });
  stubTransferProof({ events, terminal: { ...current, attendance: "unknown" }, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const { meetings: [meeting], objects: [obj], deals } = await h.state();
  expect(obj.applied).toBe(5);
  expect(meeting).toMatchObject({
    calvanaHostId: current.host.id, status: "scheduled", calvanaEvidence: { attendance: "unknown", updatedAt: Date.now() },
  });
  expect(deals).toEqual(before.deals);
});

it("uses an earlier recovered transfer as the verified predecessor of a later chain", async () => {
  const f = await transferProofFixture();
  const { h, current, events } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const { objects: [prior] } = await h.state();
  expect(prior.applied).toBe(5);
  const original = { ...booking.host, name: "Closer", email: "closer@example.com" };
  vi.setSystemTime(Date.now() + 1_000);
  const middle = { ...current, updated_at: iso(Date.now()), host: original };
  const back = { ...bookingHistoryEvent(6, "booking.host_changed", middle, { host: current.host }),
    actor: events[1].actor };
  vi.setSystemTime(Date.now() + 1_000);
  const last = { ...current, updated_at: iso(Date.now()) };
  const outbound = { ...bookingHistoryEvent(7, "booking.host_changed", last, { host: original }),
    actor: events[1].actor };
  await h.receive(outbound);
  await h.receive(back);
  const next = (await h.state()).receipts.find((r) => r.revision === 7)!;
  stubTransferProof({ events: [...events, back, outbound], terminal: last, tail: [] });
  await h.t.action(recovery.recover, { ...transferArgs(f), id: next._id });
  const after = await recoveryState(h);
  expect(after.objects[0]).toMatchObject({ applied: 7, observed: 7, transferThrough: 7 });
  expect(after.events.filter((e) => e.eventType === "meeting.reassigned")).toHaveLength(3);
  expect(after.meetings[0]).toMatchObject({
    calvanaHostId: last.host.id, reassignedFromCloserId: h.closerId,
    calvanaEvidence: { updatedAt: next.receivedAt },
  });
  expect(after.credits).toEqual(f.before.credits);
});

it.each(["suspended", "workspace", "generation", "tenant", "disabled"] as const)(
  "does no transfer recovery reads for a mismatched or disabled job (%s)",
  async (condition) => {
    const f = await transferProofFixture();
    const { h, events, current } = f;
    const args = transferArgs(f);
    if (condition === "suspended") await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { status: "suspended" }));
    if (condition === "generation") args.generation++;
    if (condition === "tenant") args.tenantId = await h.t.run(({ db }) => db.insert("tenants", {
      companyName: "Other workspace", contactEmail: "other@example.com", workosOrgId: "org_other",
      status: "active", inviteExpiresAt: 0, createdBy: "test",
    }));
    if (condition === "workspace") await h.t.run(({ db }) =>
      db.patch("calvanaReceipts", args.id, { workspaceId: "wrk_elsewhere" }));
    if (condition === "disabled") vi.stubEnv("CALVANA_TRANSFER_RECOVERY_DISABLED", "1");
    const before = await recoveryState(h);
    const fetch = stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, args);
    expect(fetch).not.toHaveBeenCalled();
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("quarantines a conflicting confirmation that reuses a creation id at a recovered transfer revision", async () => {
  const f = await transferProofFixture(true);
  const { h, events, current } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const before = await recoveryState(h);
  expect(before.objects[0].applied).toBe(6);
  const confirmation = { confirmed: true, confirmed_at: events[2].timestamp, source: "link" };
  const confirmed = { ...current, confirmation };
  const conflict = { ...bookingHistoryEvent(6, "booking.confirmed",
    confirmed, { confirmation: current.confirmation }), id: events[0].id };
  await h.receive(conflict);
  await h.receive(conflict);
  const after = await recoveryState(h);
  expect(after.receipts).toHaveLength(4);
  expect(after.receipts[3]).toMatchObject({
    type: "booking.conflict", state: "held", body: expect.any(String),
    protectedDelivery: { revision: 6, providerId: events[0].id, kind: "conflict" },
  });
  expect(after.objects[0]).toMatchObject({ linkedConflict: after.receipts[3]._id, applied: 6 });
  expect(after.receipts.slice(0, 3)).toEqual(before.receipts);
  expect(after.meetings).toEqual(before.meetings);
});

it.each([
  { timing: "in flight", source: "webhook" }, { timing: "exhausted", source: "webhook" },
  { timing: "in flight", source: "log" }, { timing: "exhausted", source: "log" },
])(
  "a matching alias does not restart automatic transfer verification ($timing, $source)",
  async ({ timing, source }) => {
    const f = await transferProofFixture();
    const { h, events } = f;
    const args = transferArgs(f);
    const repeat = async () => {
      const alias = { ...events[1], id: "evt_equivalent" };
      if (source === "log") {
        const conn = (await h.connection())!;
        await h.t.action((ctx) => ingest(ctx, conn, JSON.stringify(alias), true));
        expect((await h.state()).receipts[1].transferCorroborated).toBe(true);
      } else await h.receive(alias);
      expect((await h.state()).receipts[2].protectedDelivery?.kind).toBe("alias");
    };
    if (timing === "in flight") {
      const { recover, started, release } = pauseTransferRecovery(f);
      const running = recover();
      try {
        expect(await Promise.race([started.then(() => true), running.then(() => false)])).toBe(true);
        await repeat();
      } finally {
        release();
        await running;
      }
      expect((await h.state()).objects[0].applied).toBe(5);
    } else {
      for (let i = 0; i < 3; i++) {
        const job = (await h.t.mutation(recovery.claim, args))!;
        vi.setSystemTime(job.deadline);
      }
      await repeat();
      expect(await h.t.mutation(recovery.claim, args)).toBeNull();
    }
  },
);

it.each(["outgoing", "incoming"] as const)("checks a departed %s closer on an automatic transfer", async (side) => {
  const f = await transferProofFixture();
  const { h, events, current } = f;
  const conn = (await h.connection())!;
  const destination = conn.mappings!.hosts.find((host) => host.memberId === current.host.id)!;
  const userId = side === "outgoing" ? h.closerId : destination.userId;
  await h.t.mutation(internal.workos.userMutations.removeUser, { userId });
  expect((await h.connection())!.mappings!.hosts.some((host) => host.userId === userId)).toBe(false);
  const before = await recoveryState(h);
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  if (side === "incoming") expectUnchangedTransferEvidence(after, before);
  else {
    expect(after.meetings[0]).toMatchObject({ assignedCloserId: destination.userId, reassignedFromCloserId: h.closerId });
    expect(after.credits).toEqual(before.credits);
    expect(after.deals).toEqual(before.deals);
  }
});

it.each(["sibling", "same call", "unlinked payment", "billing review"] as const)(
  "preserves the sale and applies an automatic transfer only to a separate call (%s)", async (target) => {
    const f = await transferProofFixture();
    const { h, events, current, before: { deals: [deal] } } = f;
    if (target === "billing review")
      await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { billingOpsEnabled: true }));
    const siblingId = await h.t.run(async (ctx) => {
      const id = await ctx.db.insert("meetings", {
        tenantId: h.tenantId, opportunityId: deal._id, assignedCloserId: h.closerId, status: "scheduled",
        bookingProvider: "calendly", scheduledAt: now - hour, durationMinutes: 30, createdAt: now - day,
      });
      await insertMeetingAggregate(ctx, id);
      return id;
    });
    await h.admin.mutation(api.closer.payments.logPayment, {
      opportunityId: deal._id, meetingId: siblingId, programId: h.programId,
      amount: 100, currency: "USD", paymentType: "deposit",
    });
    const payments = () => h.t.run(({ db }) => db.query("paymentRecords")
      .withIndex("by_opportunityId_and_recordedAt", q => q.eq("opportunityId", deal._id)).take(2));
    if (target === "same call" || target === "unlinked payment") {
      // Simulate a legacy payment whose link does not prove a different appointment.
      const [payment] = await payments();
      await h.t.run(({ db }) => db.patch("paymentRecords", payment._id, {
        meetingId: target === "same call" ? f.before.meetings[0]._id : undefined,
      }));
      const saved = await payments();
      const before = await recoveryState(h);
      const fetch = stubTransferProof({ events, terminal: current, tail: [] });
      await h.t.action(recovery.recover, transferArgs(f));
      expect(fetch).not.toHaveBeenCalled();
      expect(await recoveryState(h)).toEqual(before);
      expect(await payments()).toEqual(saved);
      return;
    }
    const paid = await payments();
    const before = await recoveryState(h);
    expect(paid).toMatchObject([{ meetingId: siblingId, attributedCloserId: h.closerId, amountMinor: 10_000 }]);
    expect(before.deals).toMatchObject([{ outcome: "won", assignedCloserId: h.closerId }]);
    if (target === "billing review") {
      const { recover, started, release } = pauseTransferRecovery(f);
      const running = recover();
      try {
        expect(await Promise.race([started.then(() => true), running.then(() => false)])).toBe(true);
        await h.admin.mutation(api.billing.mutations.markReviewed, { paymentRecordId: paid[0]._id });
        expect((await payments())[0].status).toBe("verified");
      } finally {
        release();
        await running;
      }
    } else {
      stubTransferProof({ events, terminal: current, tail: [] });
      await h.t.action(recovery.recover, transferArgs(f));
    }
    const after = await recoveryState(h);
    expect(after.objects[0].applied).toBe(5);
    expect(after.meetings[0]).toMatchObject({
      status: "scheduled", calvanaHostId: current.host.id, reassignedFromCloserId: h.closerId,
    });
    expect(after.meetings[1]).toEqual(before.meetings[1]);
    expect(after.deals).toEqual(before.deals);
    expect(after.credits).toEqual(before.credits);
    expect(await payments()).toEqual(target === "billing review" ? [{
      ...paid[0], status: "verified", verifiedAt: Date.now(), verifiedByUserId: h.adminId, statusChangedAt: Date.now(),
    }] : paid);
  },
);

it.each(["assignment", "alias"] as const)(
  "blocks the automatic transfer when the old %s conflicts with the verified history", async (problem) => {
    const f = await transferProofFixture();
    const { h, events, current } = f;
    if (problem === "assignment") {
      const conn = (await h.connection())!;
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
        mappings: { ...conn.mappings!, hosts: conn.mappings!.hosts.map(m =>
          m.memberId === booking.host.id ? { ...m, userId: h.adminId } : m) },
      }));
    } else {
      await h.receive({ ...events[1], id: "evt_bad_alias" });
      const alias = (await h.state()).receipts.find((r) => r.eventId === "evt_bad_alias")!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", alias._id, {
        protectedDelivery: { ...alias.protectedDelivery!, digest: "unverified" },
      }));
    }
    const before = await recoveryState(h);
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs(f));
    expectUnchangedTransferEvidence(await recoveryState(h), before);
  },
);

async function importedTransferFixture({
  confirmed = false, roundTrip = false, inPool = false, staff = false, laterConfirmation = false, switchAfterSetup = false,
  legacyUpcoming = false,
} = {}) {
  const minute = 60_000;
  const bookedAt = now - 4 * minute;
  vi.setSystemTime(bookedAt - minute);
  const h = await fixture();
  const intake = staff ? undefined : await withInstagramForm(h);
  const conn = (await h.connection())!;
  const { id, name, email } = additionalConsentHost;
  const destination = { id, name, email };
  const destinationId = await h.t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_import_transfer_closer", email, fullName: name,
      role: "closer", isActive: true,
    });
    await ensureUserTeamMember(ctx, userId);
    await ctx.db.patch("calvanaConnections", h.connectionId, { catalog: {
      ...conn.catalog,
      members: [...conn.catalog.members, additionalConsentHost],
      calendars: conn.catalog.calendars.map((calendar) => calendar.id === booking.calendar.id && inPool
        ? { ...calendar, hosts: [...calendar.hosts, id] } : calendar),
    } });
    return userId;
  });
  if (switchAfterSetup || legacyUpcoming)
    await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  await saveHistorySetup(h, {
    ...conn.mappings!, hosts: [...conn.mappings!.hosts, { memberId: id, userId: destinationId }],
  }, 0);

  if (switchAfterSetup || legacyUpcoming) {
    vi.setSystemTime(legacyUpcoming ? now - 2 * minute - 1_000 : Date.now() + 1_000);
    await h.t.run(async (ctx) => {
      const tenant = await ctx.db.get("tenants", h.tenantId);
      await recordProviderChange(ctx, tenant!, h.adminId, "switch", { selected: "calvana" });
    });
  }
  const originalHost = { ...booking.host, name: "Closer", email: "closer@example.com" };
  const original = {
    ...linkedHistoryBooking(),
    booked_at: iso(bookedAt), created_at: iso(bookedAt), updated_at: iso(bookedAt),
    host: originalHost,
    booked_by: staff ? originalHost : null,
    url_params: staff ? {} : {
      utm_source: "private-source", utm_medium: "private-medium", utm_campaign: "private-campaign",
    },
    ...(intake && {
      form: { ...intake.form, name: "Intake" }, submission_id: "sub_import_transfer",
      answers: intake.answers.map((answer) => ({ ...answer, text: answer.value, truncated: false })),
    }),
  };
  const ready = {
    ...original, updated_at: iso(bookedAt + minute), conferencing: { provider: "zoom", status: "ready" },
  };
  const confirmedAt = iso(laterConfirmation ? now + 500 : bookedAt + 2 * minute);
  const confirmation = {
    ...ready, updated_at: confirmedAt,
    confirmation: { confirmed: true, confirmed_at: confirmedAt, source: "email" },
  };
  const anchor = confirmed ? confirmation : ready;
  const created = bookingHistoryEvent(4, "booking.created", original, null);
  if (staff) Object.assign(created.actor, { type: "member", member_id: originalHost.id });
  const video = bookingHistoryEvent(5, "booking.updated", ready, { conferencing: original.conferencing }, "conferencing");
  const prefix = [created, video];
  if (confirmed || laterConfirmation)
    prefix.push(bookingHistoryEvent(6, "booking.confirmed", confirmation, { confirmation: ready.confirmation }));

  let legacyCopyId: Id<"calvanaReceipts"> | undefined;
  if (legacyUpcoming) {
    vi.setSystemTime(now - minute - 2_000);
    await observeBooking(h, anchor);
    const [older] = (await h.state()).receipts;
    const { after, afterHost, requiresOwner, status } = older.proposal!;
    legacyCopyId = older._id;
    // Preserve the real proposal's booking and setup binding with the original display fields.
    await h.t.run(({ db }) => db.patch("calvanaReceipts", older._id, {
      proposal: { after, afterHost, requiresOwner, status },
    }));
    vi.setSystemTime(now - minute - 1_000);
    await saveHistorySetup(h, (await h.connection())!.mappings!, 2);
  }

  vi.setSystemTime(now - minute);
  await observeBooking(h, anchor);
  const proposal = (await h.state()).receipts.find(r => r.baseline && r._id !== legacyCopyId)!;
  vi.setSystemTime(now);
  if (legacyUpcoming) {
    stubCalvana((url) => {
      if (url.pathname === "/v1/bookings/" + anchor.id) return Response.json(anchor);
      expect(url.pathname).toBe("/v1/bookings");
      return page([anchor]);
    });
    const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(row?.key, row?.issue).toEqual(expect.any(String));
    await expect(h.admin.action(api.calvana.upcoming.applyOne, { id: row.id, key: row.key! }))
      .resolves.toEqual({ imported: true });
  } else {
    stubCalvana((url) => {
      expect(url.pathname).toBe("/v1/bookings/" + anchor.id);
      return Response.json(anchor);
    });
    await h.admin.mutation(api.calvana.inbox.review, { id: proposal._id, decision: "retry" });
    await h.process(proposal._id);
  }

  vi.setSystemTime(now + 1_000);
  stubHistoryCheck(anchor, created, prefix.slice(1));
  for (const item of prefix) await h.receive(item);
  const rows = (await h.state()).receipts;
  for (const item of [created, video]) await h.process(rows.find(({ eventId }) => eventId === item.id)!._id);

  vi.setSystemTime(now + 2_000);
  let current = { ...(laterConfirmation ? confirmation : anchor), updated_at: iso(Date.now()), host: destination };
  const outbound = bookingHistoryEvent(prefix.at(-1)!.revision + 1, "booking.host_changed", current, { host: originalHost });
  Object.assign(outbound.actor, { type: "member", member_id: destination.id });
  const transfers = [outbound];
  await h.receive(outbound);
  if (roundTrip) {
    vi.setSystemTime(now + 3_000);
    current = { ...current, updated_at: iso(Date.now()), host: originalHost };
    const back = bookingHistoryEvent(outbound.revision + 1, "booking.host_changed", current, { host: destination });
    Object.assign(back.actor, { type: "member", member_id: originalHost.id });
    transfers.push(back);
    await h.receive(back);
  }

  vi.setSystemTime(now + 4_000);
  const before = await recoveryState(h);
  const copy = before.receipts.find(({ _id }) => _id === proposal._id)!;
  const receipt = before.receipts.find(({ eventId }) => eventId === outbound.id)!;
  const events = [...prefix, ...transfers];
  const [meeting] = before.meetings;
  expect(before.receipts.filter(({ baseline }) => baseline).map(({ _id }) => _id))
    .toEqual(legacyCopyId ? [legacyCopyId, copy._id] : [copy._id]);
  expect(copy).toMatchObject({
    type: "booking.snapshot", state: "applied", revision: -1, reviewedAt: now, reviewedBy: h.adminId,
    meetingId: meeting._id, snapshotHash: await snapshotHash(parseCalvanaBooking(anchor)),
    proposal: { requiresOwner: false },
  });
  expect(before.meetings).toMatchObject([{
    assignedCloserId: h.closerId, calvanaHostId: originalHost.id, status: "scheduled", calvanaConfirmed: confirmed,
  }]);
  expect(meeting.utmParams).toBeUndefined();
  expect(before.responses).toHaveLength(staff ? 0 : 1);
  expect(before.objects.find(({ subjectId }) => subjectId === anchor.id)).toMatchObject({
    baselineAt: now, applied: created.revision, observed: events.at(-1)!.revision,
    lastType: created.type, meetingId: meeting._id,
  });
  const signed = before.receipts.filter(({ baseline }) => !baseline);
  expect(signed.map(({ eventId, state, fromLog }) => [eventId, state, fromLog])).toEqual(events.map((item, i) =>
    [item.id, i === 0 ? "ignored" : i === 1 ? "held" : "pending", false]));
  expect(signed[0]).toMatchObject({ meetingId: meeting._id });
  expect(signed[0].body).toBeUndefined();
  expect(signed[1].reason).toBe(predatesImport);
  expect(signed.slice(1).every(({ body }) => !!body)).toBe(true);
  return { h, events, current, receipt, before, copy, prefix, transfers, destinationId, original, anchor, legacyCopyId };
}

it.each([
  { name: "a confirmed prospect form with an out-of-pool transfer and return", confirmed: true, roundTrip: true },
  { name: "a prospect form and a single out-of-pool transfer" },
  { name: "a booking imported after choosing a previously configured Calvana setup", switchAfterSetup: true },
  { name: "an untracked member booking and an in-pool transfer", staff: true, inPool: true },
])("recovers an imported host assignment for $name", async (options) => {
  const f = await importedTransferFixture(options);
  const { h, events, current, receipt, before, copy, prefix, transfers, destinationId } = f;
  const fetch = stubTransferProof({ events, terminal: current, tail: [] }, options.roundTrip);
  const recover = () => h.t.action(internal.calvana.transferRecovery.recover, {
    tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id: receipt._id,
  });
  await recover();
  expect(fetch).toHaveBeenCalled();

  const after = await recoveryState(h);
  const final = transfers.at(-1)!;
  const finalReceipt = before.receipts.find(({ eventId }) => eventId === final.id)!;
  const [meeting] = before.meetings;
  const closerIds = [h.closerId, destinationId, ...(options.roundTrip ? [h.closerId] : [])];
  expect(after.meetings).toEqual([{
    ...meeting,
    assignedCloserId: closerIds.at(-1),
    calvanaHostId: current.host.id,
    reassignedFromCloserId: h.closerId,
    calvanaEvidence: { ...meeting.calvanaEvidence, updatedAt: finalReceipt.receivedAt },
  }]);
  for (const key of ["leads", "identifiers", "deals", "credits", "responses", "commands"] as const) {
    expect(after[key], key).toEqual(before[key]);
  }
  const outboundJobs = (state: typeof before) => state.outgoingJobs
    .filter(({ name }) => /^slack\/|notify|remind|invitation/i.test(name));
  expect(outboundJobs(after)).toEqual(outboundJobs(before));
  expect(after.events.slice(0, before.events.length)).toEqual(before.events);
  expect(after.events.slice(before.events.length).map(({ metadata, ...entry }) => ({
    ...entry, metadata: JSON.parse(metadata ?? "{}"),
  }))).toMatchObject(transfers.map((item, i) => ({
    eventType: "meeting.reassigned", entityId: meeting._id, occurredAt: Date.parse(item.timestamp),
    metadata: { source: "calvana", fromCloserId: closerIds[i], toCloserId: closerIds[i + 1] },
  })));
  expect(after.objects.find(({ subjectId }) => subjectId === current.id)).toMatchObject({
    baselineAt: now, applied: final.revision, observed: final.revision, meetingId: meeting._id,
  });
  expect(after.receipts.map(({ _id }) => _id)).toEqual(before.receipts.map(({ _id }) => _id));
  expect(after.receipts.find(({ _id }) => _id === copy._id)).toEqual(copy);
  for (const item of prefix) {
    const covered = after.receipts.find(({ eventId }) => eventId === item.id)!;
    expect(covered).toMatchObject({ state: "ignored", coveredBy: copy._id });
    expect(covered.body).toBeUndefined();
  }
  for (const item of transfers) {
    const applied = after.receipts.find(({ eventId }) => eventId === item.id)!;
    expect(applied).toMatchObject({ state: "applied", meetingId: meeting._id, fromLog: false });
    expect(applied.body).toBeUndefined();
    expect(applied.reviewedBy).toBeUndefined();
  }
  fetch.mockClear();
  await recover();
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(after);
});

function expectImportedTransferUnchanged(
  after: Awaited<ReturnType<typeof recoveryState>>,
  before: Awaited<ReturnType<typeof recoveryState>>,
) {
  const evidence = (state: typeof before) => ({
    ...state,
    objects: state.objects.map(({ transferAttempt: _attempt, checkedAt: _checkedAt, ...row }) => row),
    receipts: state.receipts.map(({ attempts: _attempts, ...row }) => row),
  });
  expect(evidence(after)).toEqual(evidence(before));
}

it.each([
  "a snapshot absent from the verified prefix",
  "a snapshot bound to a different setup",
  "a conflicting ignored prior copy",
  "a different booked program",
  "an earlier decision on the video update",
  "a video replay covered by the wrong delivery",
  "a missing video delivery body",
  "an unrelated hold on the earlier video update",
] as const)("leaves an imported transfer untouched with %s", async (problem) => {
  const { h, anchor, events, current, receipt, copy, prefix, before: original } =
    await importedTransferFixture({ confirmed: true, roundTrip: true });
  const [meeting] = original.meetings;
  const video = original.receipts.find(({ eventId }) => eventId === prefix[1].id)!;

  if (problem === "a snapshot absent from the verified prefix") {
    // The stored reference still names its own digest and the proven setup.
    const digest = await snapshotHash(parseCalvanaBooking({
      ...anchor, updated_at: iso(Date.parse(anchor.updated_at) - 1),
    }));
    await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
      snapshotHash: digest, eventId: `snapshot:${copy.subjectId}:${digest}:${copy.bindingHash}`,
    }));
  } else if (problem === "a snapshot bound to a different setup") {
    const bindingHash = await sha256Hex("different saved Calvana setup");
    await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
      bindingHash, eventId: `snapshot:${copy.subjectId}:${copy.snapshotHash}:${bindingHash}`,
    }));
  } else if (problem === "a conflicting ignored prior copy") {
    const prior = {
      ...anchor,
      start_at: iso(Date.parse(anchor.start_at) + hour),
      end_at: iso(Date.parse(anchor.end_at) + hour),
    };
    const digest = await snapshotHash(parseCalvanaBooking(prior));
    const { _id, _creationTime, ...saved } = copy;
    await h.t.run(({ db }) => db.insert("calvanaReceipts", {
      ...saved,
      eventId: `snapshot:${copy.subjectId}:${digest}:${copy.bindingHash}`,
      snapshotHash: digest,
      receivedAt: copy.receivedAt - 1,
      proposal: { ...copy.proposal!, after: Date.parse(prior.start_at) },
      state: "ignored",
      reviewedBy: undefined,
      reviewedAt: undefined,
      meetingId: undefined,
      reason: "Verified against the current invitation.",
      coveredBy: copy._id,
    }));
  } else if (problem === "a different booked program") {
    expect(meeting.bookingProgramId).toBe(h.programId);
    await h.t.run(async (ctx) => {
      const name = "Other import program";
      const programId = await ctx.db.insert("tenantPrograms", {
        tenantId: h.tenantId, name, normalizedName: name.toLowerCase(),
        createdByUserId: h.adminId, createdAt: now, updatedAt: now,
      });
      await patchMeetingLifecycle(ctx, meeting._id, { bookingProgramId: programId, bookingProgramName: name });
    });
  } else if (problem === "an earlier decision on the video update") {
    await h.t.run(({ db }) => db.patch("calvanaReceipts", video._id, {
      reviewedBy: h.adminId, reviewedAt: video.receivedAt,
    }));
  } else if (problem === "a video replay covered by the wrong delivery") {
    const aliasId = "evt_import_video_alias";
    await h.receive({ ...prefix[1], id: aliasId });
    const alias = (await h.state()).receipts.find(({ eventId }) => eventId === aliasId)!;
    expect(alias).toMatchObject({
      state: "ignored", coveredBy: video._id, protectedDelivery: { kind: "alias" },
    });
    await h.t.run(({ db }) => db.patch("calvanaReceipts", alias._id, { coveredBy: receipt._id }));
  } else if (problem === "a missing video delivery body") {
    await h.t.run(({ db }) => db.patch("calvanaReceipts", video._id, { body: undefined }));
  } else {
    await h.t.run(({ db }) => db.patch("calvanaReceipts", video._id, {
      reason: "Processing failed. Check the connection and retry.",
    }));
  }

  const before = await recoveryState(h);
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(internal.calvana.transferRecovery.recover, {
    tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id: receipt._id,
  });
  expectImportedTransferUnchanged(await recoveryState(h), before);
});

it.each(["new decision", "disabled", "different generation"] as const)(
  "preserves the imported transfer during a concurrent change (%s)", async (change) => {
    vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "0");
    const f = await importedTransferFixture({ confirmed: true, roundTrip: true });
    const { h, prefix, before } = f;
    const video = before.receipts.find(({ eventId }) => eventId === prefix[1].id)!;
    const { recover, started, release } = pauseTransferRecovery(f);
    const running = recover();
    let reviewed: Awaited<ReturnType<typeof recoveryState>>;
    try {
      expect(await Promise.race([started.then(() => true), running.then(() => false)])).toBe(true);
      expectImportedTransferUnchanged(await recoveryState(h), before);
      if (change === "new decision") {
        await h.t.run(({ db }) => db.patch("calvanaReceipts", video._id, {
          reviewedBy: h.adminId, reviewedAt: Date.now(),
        }));
      } else if (change === "disabled") {
        vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "1");
      } else {
        await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
      }
      reviewed = await recoveryState(h);
    } finally {
      release();
      await running;
    }
    expectImportedTransferUnchanged(await recoveryState(h), reviewed);
  },
);

it("covers only pre-import receipts and applies a later confirmation before the imported transfer", async () => {
  const f = await importedTransferFixture({ laterConfirmation: true });
  const { h, events, current, before, prefix, copy, destinationId } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{
    assignedCloserId: destinationId, calvanaConfirmed: true, reassignedFromCloserId: h.closerId,
  }]);
  for (const [i, item] of prefix.entries()) {
    const row = after.receipts.find(r => r.eventId === item.id)!;
    expect(row).toMatchObject({
      state: i === 2 ? "applied" : "ignored",
      protectedDelivery: { kind: "transfer", revision: item.revision, providerId: item.id },
      transferAudit: { anchor: copy._id, priorState: ["ignored", "held", "pending"][i] },
    });
    expect(row.coveredBy).toBe(i === 2 ? undefined : copy._id);
    expect(row.reviewedBy).toBeUndefined();
    expect(row.body).toBeUndefined();
  }
  expect(after.deals).toEqual(before.deals);
  expect(after.credits).toEqual(before.credits);
  await h.receive(prefix[1]);
  expect(await recoveryState(h)).toEqual(after);
  await h.receive({ ...prefix[1], id: "evt_verified_video_replay" });
  expect((await h.state()).receipts.at(-1)).toMatchObject({ state: "ignored", protectedDelivery: { kind: "alias" } });
  await h.receive({ ...prefix[1], id: prefix[0].id });
  expect((await h.state()).objects[0].linkedConflict).toBeTruthy();
  expect((await h.state()).meetings).toEqual(after.meetings);
});

it("discovers a pending in-pool imported transfer after approval changes and preserves prior copies", async () => {
  const f = await importedTransferFixture({ inPool: true, confirmed: true });
  const { h, copy, events, current, receipt, destinationId } = f;
  await saveHistorySetup(h, (await h.connection())!.mappings!, 1);
  const { _id, _creationTime, ...prior } = copy;
  await h.t.run(async ({ db }) => {
    for (let i = 1; i <= 3; i++) {
      const bindingHash = "prior_setup_" + i;
      await db.insert("calvanaReceipts", {
        ...prior, bindingHash, eventId: `snapshot:${copy.subjectId}:${copy.snapshotHash}:${bindingHash}`,
        receivedAt: copy.receivedAt - i, state: "ignored", reviewedBy: undefined, reviewedAt: undefined,
        meetingId: undefined, coveredBy: copy._id,
      });
    }
  });
  const before = await recoveryState(h);
  const { id, ...scope } = transferArgs(f);
  const jobs = async () => (await recoveryState(h)).outgoingJobs
    .filter(({ name }) => name === "calvana/transferRecovery:recover");
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "1");
  await h.t.mutation(recovery.sweep, { ...scope, state: "pending" });
  expect(await jobs()).toHaveLength(0);
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "0");
  await h.t.mutation(recovery.sweep, { ...scope, state: "pending" });
  expect(await jobs()).toHaveLength(1);
  expect(id).toBe(receipt._id);
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  expect(after.meetings[0].assignedCloserId).toBe(destinationId);
  expect(after.receipts.filter(r => r.baseline)).toEqual(before.receipts.filter(r => r.baseline));
  expect(after.objects[0].reviewedThrough).toBeUndefined();
});

it("honors the imported transfer switch after the first recovered chain", async () => {
  const f = await importedTransferFixture({ roundTrip: true });
  const { h, current, events, transfers, destinationId } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const initial = await recoveryState(h);
  expect(initial.objects[0].transferThrough).toBe(transfers[1].revision);

  vi.setSystemTime(now + 10_000);
  const terminal = { ...current, updated_at: iso(Date.now()), host: { id: additionalConsentHost.id, name: additionalConsentHost.name, email: additionalConsentHost.email } };
  const next = bookingHistoryEvent(transfers[1].revision + 1, "booking.host_changed", terminal,
    { host: current.host });
  Object.assign(next.actor, { type: "member", member_id: additionalConsentHost.id });
  await h.receive(next);
  const before = await recoveryState(h);
  const id = before.receipts.find(r => r.eventId === next.id)!._id;
  const run = () => h.t.action(recovery.recover, { ...transferArgs(f), id });
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "1");
  const fetch = stubTransferProof({ events: [...events, next], terminal, tail: [] });
  await run();
  expect(fetch).not.toHaveBeenCalled();
  expectImportedTransferUnchanged(await recoveryState(h), before);
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "0");
  await run();
  const after = await recoveryState(h);
  expect(after.meetings[0].assignedCloserId).toBe(destinationId);
  expect(after.objects[0].transferThrough).toBe(next.revision);
  expect(after.credits).toEqual(before.credits);
  expect(after.deals).toEqual(before.deals);
});

it.each(["member", "staff", "changed duration", "wrong target", "unconfirmed", "wrong revision", "missing command", "other meeting"])(
  "verifies an intervening live host change before the next imported transfer (%s)", async (origin) => {
  const f = await importedTransferFixture();
  const { h, current, events, transfers, original, destinationId } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const initial = await recoveryState(h);
  expect(initial.objects[0].transferThrough).toBe(transfers[0].revision);

  vi.setSystemTime(now + 10_000);
  const inPool = { ...current, updated_at: iso(Date.now()), host: original.host };
  const back = bookingHistoryEvent(transfers[0].revision + 1, "booking.host_changed", inPool, { host: current.host });
  const keyId = "key_magnus";
  if (origin === "member") {
    Object.assign(back.actor, { type: "member", member_id: original.host.id });
  } else {
    Object.assign(back.actor, { type: "api_key", api_key_id: keyId });
    await h.t.run(async ({ db }) => {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const calendars = conn.catalog.calendars.map(c => c.id === original.calendar.id &&
        origin === "changed duration" ? { ...c, duration: 30 } : c);
      await db.patch("calvanaConnections", h.connectionId, { keyId, catalog: { ...conn.catalog, calendars } });
      if (origin === "missing command") return;
      await db.insert("bookingCommands", {
        tenantId: h.tenantId, userId: h.adminId, requestId: "staff-change", operation: "change_host",
        providerBookingId: current.id, meetingId: initial.meetings[0]._id, state: "sending", provider: "calvana",
        calendarId: original.calendar.id, hostId: original.host.id, expectedRevision: back.revision - 1,
        start: Date.parse(original.start_at),
        end: Date.parse(original.start_at) + calendars.find(c => c.id === original.calendar.id)!.duration * 60_000,
        version: 1, generation: 1,
        keyId, key: "fixture", fingerprint: "staff", createdAt: Date.now(), updatedAt: Date.now(),
      });
    });
  }
  stubHistoryCheck(inPool, events[0], [...events.slice(1), back]);
  await h.receive(back);
  const previous = (await h.state()).receipts.find(r => r.eventId === back.id)!;
  await h.process(previous._id);
  const live = await recoveryState(h);
  expect(live.objects[0]).toMatchObject({ applied: back.revision, transferThrough: transfers[0].revision });
  expect(live.meetings[0].assignedCloserId).toBe(h.closerId);
  if (origin !== "member" && origin !== "missing command") {
    expect(live.commands).toMatchObject([{ state: "sent", eventId: back.id }]);
    const [command] = live.commands;
    if (origin !== "staff" && origin !== "changed duration") await h.t.run(({ db }) => db.patch("bookingCommands", command._id,
      origin === "wrong target" ? { hostId: current.host.id } :
      origin === "unconfirmed" ? { state: "failed" } :
      origin === "wrong revision" ? { expectedRevision: back.revision } : { meetingId: undefined }));
  }

  vi.setSystemTime(now + 20_000);
  const terminal = { ...current, updated_at: iso(Date.now()) };
  const next = bookingHistoryEvent(back.revision + 1, "booking.host_changed", terminal, { host: original.host });
  Object.assign(next.actor, { type: "member", member_id: current.host.id });
  await h.receive(next);
  const before = await recoveryState(h);
  const id = before.receipts.find(r => r.eventId === next.id)!._id;
  const run = () => h.t.action(recovery.recover, { ...transferArgs(f), id });
  stubTransferProof({ events: [...events, { ...back, id: "evt_other_leg" }, next], terminal, tail: [] });
  await run();
  expectImportedTransferUnchanged(await recoveryState(h), before);
  vi.setSystemTime(now + 75_000);
  stubTransferProof({ events: [...events, back, next], terminal, tail: [] });
  await run();
  const after = await recoveryState(h);
  if (origin !== "member" && origin !== "staff" && origin !== "changed duration") {
    expectImportedTransferUnchanged(after, before);
    return;
  }
  expect(after.commands).toEqual(before.commands);
  expect(after.meetings[0].assignedCloserId).toBe(destinationId);
  expect(after.objects[0]).toMatchObject({ applied: next.revision, transferThrough: next.revision });
  expect(after.credits).toEqual(before.credits);
  expect(after.deals).toEqual(before.deals);
});

it.each(["ignored", "approved", "both"] as const)(
  "recognizes the exact legacy schedule proposal on %s copies in a batch", async (which) => {
    const f = await importedTransferFixture({ inPool: true, confirmed: true });
    const { h, copy, events, current, destinationId } = f;
    const { _id, _creationTime, ...prior } = copy;
    const { after, afterHost, requiresOwner, status } = copy.proposal!;
    const legacy = { after, afterHost, requiresOwner, status };
    await h.t.run(async ({ db }) => {
      if (which !== "ignored") await db.patch("calvanaReceipts", _id, { proposal: legacy });
      for (let i = 1; i <= 3; i++) {
        const bindingHash = "prior_setup_" + i;
        await db.insert("calvanaReceipts", {
          ...prior, bindingHash, eventId: `snapshot:${copy.subjectId}:${copy.snapshotHash}:${bindingHash}`,
          receivedAt: copy.receivedAt - i, state: "ignored", reviewedBy: undefined, reviewedAt: undefined,
          meetingId: undefined, coveredBy: copy._id,
          proposal: which === "approved" || (which === "ignored" && i === 1) ? copy.proposal : legacy,
        });
      }
    });
    const before = await recoveryState(h);
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs(f));
    const afterState = await recoveryState(h);
    expect(afterState.meetings[0].assignedCloserId).toBe(destinationId);
    expect(afterState.receipts.filter(r => r.baseline)).toEqual(before.receipts.filter(r => r.baseline));
    expect(afterState.deals).toEqual(before.deals);
    expect(afterState.credits).toEqual(before.credits);
  },
);

it.each(["calendar", "form", "attendance", "afterHost", "partial", "other stamp"] as const)(
  "rejects a covered schedule copy with different evidence (%s)", async (problem) => {
    const f = await importedTransferFixture({ confirmed: true });
    const { h, copy, current, events } = f;
    const { _id, _creationTime, ...prior } = copy;
    const bindingHash = "prior_setup";
    const p = { ...copy.proposal! };
    if (problem === "partial") delete p.attendance;
    else if (problem === "attendance") p.attendance = "unknown";
    else if (problem !== "other stamp") p[problem] = "Different";
    await h.t.run(({ db }) => db.insert("calvanaReceipts", {
      ...prior, bindingHash, eventId: `snapshot:${copy.subjectId}:${copy.snapshotHash}:${problem === "other stamp" ? "unrelated" : bindingHash}`,
      receivedAt: copy.receivedAt - 1, state: "ignored", reviewedBy: undefined, reviewedAt: undefined,
      meetingId: undefined, coveredBy: copy._id, proposal: p,
    }));
    const before = await recoveryState(h);
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs(f));
    expectImportedTransferUnchanged(await recoveryState(h), before);
  },
);

it("rechecks a held first transfer after the pre-import video is verified", async () => {
  const f = await importedTransferFixture();
  const { h, current, events, receipt, destinationId } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.process(receipt._id);
  const before = await recoveryState(h);
  expect(before.receipts.find(r => r._id === receipt._id)).toMatchObject({
    state: "held", transferCheck: true, body: expect.any(String),
  });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  expect(after.meetings[0].assignedCloserId).toBe(destinationId);
  expect(after.credits).toEqual(before.credits);
  expect(after.deals).toEqual(before.deals);
});

it("recovers an in-pool host transfer after Upcoming approval covers a legacy snapshot", async () => {
  const f = await importedTransferFixture({ inPool: true, confirmed: true, legacyUpcoming: true });
  const { h, copy, legacyCopyId, events, current, receipt, before, prefix, destinationId } = f;
  const legacy = before.receipts.find(r => r._id === legacyCopyId)!;
  expect(legacy).toMatchObject({
    state: "ignored", coveredBy: copy._id, snapshotHash: copy.snapshotHash,
    proposal: { after: copy.proposal!.after, afterHost: copy.proposal!.afterHost,
      requiresOwner: false, status: "scheduled" },
  });
  expect(legacy.bindingHash).not.toBe(copy.bindingHash);
  expect(legacy.proposal?.calendar).toBeUndefined();
  expect(legacy.proposal?.form).toBeUndefined();
  expect(legacy.proposal?.attendance).toBeUndefined();
  expect(receipt.state).toBe("pending");
  expect(before.credits).toContainEqual(expect.objectContaining({
    meetingId: copy.meetingId, source: { kind: "booking_closer", userId: h.closerId },
  }));

  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  const after = await recoveryState(h);
  expect(after.meetings).toMatchObject([{
    _id: copy.meetingId, assignedCloserId: destinationId, calvanaHostId: current.host.id,
  }]);
  expect(after.objects.find(r => r.subjectId === current.id)).toMatchObject({
    applied: receipt.revision, transferThrough: receipt.revision,
  });
  expect(after.receipts.find(r => r._id === receipt._id)).toMatchObject({ state: "applied" });
  expect(after.receipts.find(r => r.eventId === prefix[1].id))
    .toMatchObject({ state: "ignored", coveredBy: copy._id, transferAudit: { priorState: "held" } });
  expect(after.receipts.filter(r => r.baseline)).toEqual(before.receipts.filter(r => r.baseline));
  expect(after.deals).toEqual(before.deals);
  expect(after.credits).toEqual(before.credits);
});

it.each(["unclaimed", "claimed", "binding", "history", "different event", "different payload", "elapsed", "early", "elapsed with edit"] as const)(
  "explains the import boundary during a transfer comparison without starting recovery (%s)", async (scenario) => {
    const f = await importedTransferFixture({ inPool: true, confirmed: true, legacyUpcoming: true });
    const { h, copy, current, events, legacyCopyId } = f;
    if (scenario === "claimed") expect(await h.t.mutation(recovery.claim, transferArgs(f))).toBeDefined();
    if (scenario === "binding" || scenario === "history") {
      const selected = scenario === "binding" ? copy : f.before.receipts.find(r => r._id === legacyCopyId)!;
      const bindingHash = scenario === "binding" ? "different_setup" : selected.bindingHash;
      const hash = scenario === "history" ? "other_snapshot" : selected.snapshotHash;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", selected._id, {
        eventId: `snapshot:${copy.subjectId}:${hash}:${bindingHash}`, bindingHash, snapshotHash: hash,
      }));
    }
    if (scenario === "different payload") {
      const video = f.before.receipts.find(r => r.eventId === events[1].id)!;
      await h.t.run(({ db }) => db.patch("calvanaReceipts", video._id, { body: "unreadable" }));
    }
    if (scenario.startsWith("elapsed")) {
      vi.setSystemTime(Date.parse(current.end_at));
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() }));
    }
    const before = await recoveryState(h);
    const log = structuredClone(events);
    if (scenario === "different event") log[1].id += "reissued";
    const latest = scenario.startsWith("elapsed") || scenario === "early"
      ? { ...current, attendance: "unknown", ...(scenario === "elapsed with edit" ? { updated_at: iso(Date.now()) } : {}) }
      : current;
    const fetch = stubCalvana(historyResponses(latest, log));
    const args = { id: current.id, reviewLinkedHistory: true, reviewLinkedChanges: true };
    await expect(h.closer.action(api.calvana.bookingCheck.lookup, args)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    const result = await h.admin.action(api.calvana.bookingCheck.lookup, args);
    const message = {
      elapsed: "The import history matches. Magnus has not started verifying this host change.",
      early: "The retained receipts and Calvana history do not establish one complete sequence.",
      "elapsed with edit": "The retained receipts and Calvana history do not establish one complete sequence.",
      "different event": "The retained receipts and Calvana history do not establish one complete sequence.",
      "different payload": "The retained receipts and Calvana history do not establish one complete sequence.",
      binding: "Verify the Calvana setup used when this call was imported.",
      history: "Calvana’s history does not verify every schedule copy and update at import.",
      unclaimed: "The import history matches. Magnus has not started verifying this host change.",
      claimed: "Magnus started checking the host change. The imported call still has its original assignment.",
    };
    expect(result.reconciliationIssue).toBe(message[scenario]);
    expect(result.reconciliation).toBeUndefined();
    const reads = fetch.mock.calls.map(([url]) => new URL(url).pathname);
    expect(reads).toEqual(["/v1/bookings/" + current.id, "/v1/events", "/v1/bookings/" + current.id, "/v1/events"]);
    expect(new URL(fetch.mock.calls.at(-1)![0]).searchParams.get("cursor")).toBe("history-end");
    expect(await recoveryState(h)).toEqual(before);
  },
);

it("keeps the legacy schedule comparison bounded after a failed first read", async () => {
  const f = await importedTransferFixture({ confirmed: true });
  const { h, copy } = f;
  const { after, afterHost, requiresOwner, status } = copy.proposal!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
    proposal: { after, afterHost, requiresOwner, status },
  }));
  const args = transferArgs(f);
  const first = await h.t.mutation(recovery.claim, args);
  expect(first?.stamp).toEqual(expect.any(String));
  for (let i = 2; i <= 4; i++) {
    vi.setSystemTime(Date.now() + 60_000);
    const claim = await h.t.mutation(recovery.claim, args);
    if (i <= 3) expect(claim?.stamp).toBe(first!.stamp);
    else expect(claim).toBeNull();
  }
});

it("preserves an unrelated hold on a first transfer after import", async () => {
  const f = await importedTransferFixture();
  const { h, receipt, events, current } = f;
  await h.process(receipt._id);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { reason: "A separate conflict" }));
  const before = await recoveryState(h);
  const fetch = stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  expect(fetch).not.toHaveBeenCalled();
  expect(await recoveryState(h)).toEqual(before);
});

async function runFollowupMove(h: Fixture, id: Id<"calvanaReceipts">) {
  await h.t.action(recovery.recover, { tenantId: h.tenantId, connectionId: h.connectionId, generation: 1, id });
}

async function followupMoveFixture(
  amend?: (next: { end_at: string }, event: HistoryDelivery) => void,
  transferred = false, receiptFirst = false, earlier = false, logFirst = false,
) {
  const f = await linkedReconciliationFixture("member move", false, undefined, undefined, earlier);
  const { h, id, last } = f;
  stubCalvana(f.respond);
  const preview = await f.lookup(true, true);
  expect(preview.reconciliation?.effect).toBe("move");
  expect(await f.reconcile(preview.reconciliation!.key)).toMatchObject({ applied: true });

  const reviewed = await recoveryState(h);
  const [original, reviewedSlot] = reviewed.meetings;
  const [deal] = reviewed.deals;
  const [reviewedObject] = reviewed.objects;
  const audit = reviewedObject.linkedReview!;
  expect(audit).toMatchObject({
    effect: "move", through: last.revision, original: original._id, final: reviewedSlot._id,
    reviewedBy: h.adminId, terminal: expect.any(String),
  });
  expect(reviewedSlot).toMatchObject({
    status: "scheduled", rescheduledFromMeetingId: original._id, assignedCloserId: h.closerId,
  });

  vi.setSystemTime(Date.now() + 1_000);
  await approveConsentHosts(h, 2);
  let current = f.terminal;
  const events = [...f.prefix, ...f.suffix];
  if (transferred) {
    const { id: hostId, name, email } = additionalConsentHost;
    vi.setSystemTime(Date.now() + 1_000);
    current = { ...current, host: { id: hostId, name, email }, updated_at: iso(Date.now()) };
    const transfer = bookingHistoryEvent(last.revision + 1, "booking.host_changed", current, { host: f.terminal.host });
    Object.assign(transfer.actor, { type: "member", member_id: hostId });
    events.push(transfer);
    await h.receive(transfer);
    const receipt = (await h.state()).receipts.find(({ eventId }) => eventId === transfer.id)!;
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs({ h, receipt }));
  } else {
    // The same assigned host stays active and mapped after leaving the pool.
    await acceptConsentRoster(h, [additionalConsentHost.id]);
  }

  const assigned = await recoveryState(h);
  const [anchor] = assigned.objects;
  const predecessor = assigned.meetings.find(({ _id }) => _id === reviewedSlot._id)!;
  const connection = (await h.connection())!;
  const calendar = connection.catalog.calendars.find(({ id }) => id === current.calendar.id)!;
  expect(calendar.active).toBe(true);
  expect(calendar.hosts).not.toContain(current.host.id);
  const mapping = connection.mappings!.hosts.find(({ memberId }) => memberId === current.host.id)!;
  expect(predecessor).toMatchObject({
    calvanaHostId: current.host.id, assignedCloserId: mapping.userId, status: "scheduled",
  });
  expect(anchor).toMatchObject({
    meetingId: predecessor._id, applied: events.at(-1)!.revision, observed: events.at(-1)!.revision, linkedReview: audit,
  });
  expect(assigned.credits).toEqual(reviewed.credits);
  expect(assigned.deals).toEqual(reviewed.deals);

  const movedAt = Date.now() + 1_000;
  const nextStart = Date.parse(current.start_at) + (earlier ? 5 * 60_000 : 2 * hour);
  const nextEnd = Date.parse(current.end_at) + (earlier ? 5 * 60_000 : 2 * hour);
  const terminal = { ...current, start_at: iso(nextStart), end_at: iso(nextEnd), updated_at: iso(movedAt) };
  const followup = bookingHistoryEvent(anchor.applied + 1, "booking.rescheduled", terminal, {
    start_at: current.start_at, end_at: current.end_at,
  });
  Object.assign(followup.actor, { type: "member", member_id: current.host.id });
  amend?.(terminal, followup);
  const history = [...events, followup];
  vi.setSystemTime(movedAt + 1_000);
  if (!receiptFirst) await observeBooking(h, terminal);
  if (logFirst) {
    stubCalvana(() => page([followup], "move-first-log"));
    await h.pull();
  } else await h.receive(followup);
  const received = (await h.state()).receipts.find(({ eventId }) => eventId === followup.id)!;
  expect(received).toMatchObject({ state: "pending", fromLog: logFirst, body: expect.any(String) });
  if (!receiptFirst) {
    stubCalvana(historyResponses(terminal, history));
    await h.process(received._id);
    expect((await h.state()).receipts.find(({ _id }) => _id === received._id)).toMatchObject({
      state: "held", reason: "Check the actual calendar, form and host against the approved route.", body: received.body,
    });
  } else {
    // The signed delivery arrives while the provider still returns the old slot.
    // Keep its body for a later verified pass. A pending receipt blocks observe.
    stubCalvana(historyResponses(current, history));
    await h.process(received._id);
    expect((await h.state()).receipts.find(({ _id }) => _id === received._id)).toMatchObject({
      state: "held", reason: "The current invitation differs from this change after a reviewed import.", body: received.body,
    });
    vi.setSystemTime(Date.now() + 1_000);
    await observeBooking(h, terminal);
  }

  // The incoming revision changes the binding of a snapshot-first scan.
  // Capture the actual latest proposal before verifying idempotent rereads.
  await observeBooking(h, terminal);
  const before = await recoveryState(h);
  const [cursor] = before.objects;
  const copy = before.receipts.find(({ _id }) => _id === cursor.driftReceiptId)!;
  return { h, id, current, terminal, followup, history, predecessor,
    received: before.receipts.find(r => r._id === received._id)!, copy, audit, assigned, deal,
    original, movedAt, nextStart, mapping, anchor, before, cursor, readResult: f.readResult, lookup: f.lookup };
}

it.each([
  { scenario: "a later roster removal and snapshot-first arrival", transferred: false, receiptFirst: false },
  { scenario: "a later roster removal and delivery-first arrival", transferred: false, receiptFirst: true },
  { scenario: "a verified out-of-pool assignment", transferred: true, receiptFirst: false },
])("applies a second member slot move after $scenario and preserves the prior approval", async ({
  transferred, receiptFirst,
}) => {
  const { h, id, terminal, followup, history, predecessor, received, copy, audit, assigned, deal,
    original, movedAt, nextStart, anchor, before, cursor } = await followupMoveFixture(undefined, transferred, receiptFirst);
  expect(cursor).toMatchObject({
    meetingId: predecessor._id, applied: anchor.applied, observed: followup.revision, linkedReview: audit,
  });
  expect(copy).toMatchObject({
    type: "booking.snapshot", state: "held",
    snapshotInvitation: await sha256Hex(canonical(bookingFields(terminal))),
    proposal: { requiresOwner: true, fromId: predecessor._id, before: predecessor.scheduledAt, after: nextStart },
  });
  expect(copy.reviewedBy).toBeUndefined();
  expect(copy.reviewedAt).toBeUndefined();
  expect(copy._id).not.toBe(audit.copy);
  expect(copy._id).not.toBe(audit.retired);

  await observeBooking(h, terminal);
  const observed = await recoveryState(h);
  expect(observed.meetings).toEqual(before.meetings);
  expect(observed.receipts.find(({ _id }) => _id === copy._id)).toEqual(copy);
  expect(observed.objects[0].driftReceiptId).toBe(copy._id);

  const fetch = stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  const requests = fetch.mock.calls.map(([url, init]) => ({ url: new URL(url), method: init.method }));
  expect(requests.some(({ url }) => url.pathname === "/v1/events" && !url.searchParams.has("cursor"))).toBe(true);
  expect(requests.some(({ url }) => url.pathname === "/v1/events" && url.searchParams.has("cursor"))).toBe(true);
  expect(requests.some(({ url }) => url.pathname === `/v1/bookings/${id}`)).toBe(true);
  expect(requests.every(({ method }) => method === "GET")).toBe(true);

  const after = await recoveryState(h);
  const [old, replaced, replacement] = after.meetings;
  expect(after.meetings).toHaveLength(3);
  expect(old).toEqual(original);
  expect(replaced).toMatchObject({
    _id: predecessor._id, status: "canceled", canceledAt: movedAt, calvanaCancellationLoss: false,
  });
  expect(replacement).toMatchObject({
    status: "scheduled", createdAt: movedAt, scheduledAt: nextStart, durationMinutes: predecessor.durationMinutes,
    rescheduledFromMeetingId: predecessor._id, opportunityId: deal._id,
    assignedCloserId: predecessor.assignedCloserId, calvanaHostId: predecessor.calvanaHostId,
    calvanaBookingId: id, calvanaCalendarId: predecessor.calvanaCalendarId,
    calvanaProspectId: predecessor.calvanaProspectId, calvanaConfirmed: predecessor.calvanaConfirmed,
    bookingProgramId: predecessor.bookingProgramId, bookingProgramMappingStatus: predecessor.bookingProgramMappingStatus,
  });
  expect(after.deals).toMatchObject([{
    _id: deal._id, leadId: deal.leadId, assignedCloserId: deal.assignedCloserId, stage: deal.stage, outcome: deal.outcome,
    firstMeetingId: original._id, firstBookedAt: deal.firstBookedAt, firstBookingProgramId: deal.firstBookingProgramId,
    latestMeetingId: replacement._id, nextMeetingId: replacement._id, nextMeetingAt: nextStart,
  }]);
  expect(after.credits.filter(({ meetingId }) => meetingId !== replacement._id)).toEqual(assigned.credits);
  expect(after.credits.filter(({ meetingId }) => meetingId === replacement._id)).toMatchObject([{
    opportunityId: deal._id, role: "closer", source: { kind: "booking_closer", userId: predecessor.assignedCloserId },
  }]);
  expect(after.events.slice(before.events.length).map(({ eventType }) => eventType)).toEqual([
    "meeting.canceled", "meeting.created",
  ]);
  expect(after.commands).toEqual(assigned.commands);

  expect(after.objects).toMatchObject([{
    applied: followup.revision, observed: followup.revision, meetingId: replacement._id,
    leadId: deal.leadId, lastType: "booking.rescheduled",
  }]);
  expect(after.objects[0].linkedReview).toEqual(audit);
  expect(after.objects[0].driftReceiptId).toBeUndefined();
  for (const prior of assigned.receipts) {
    expect(after.receipts.find(({ _id }) => _id === prior._id)).toEqual(prior);
  }
  const applied = after.receipts.find(({ _id }) => _id === received._id)!;
  expect(applied).toMatchObject({ state: "applied", revision: followup.revision, meetingId: replacement._id });
  expect(applied.body).toBeUndefined();
  expect(applied.reviewedBy).toBeUndefined();
  expect(applied.reviewedAt).toBeUndefined();
  const retired = after.receipts.find(({ _id }) => _id === copy._id)!;
  expect(retired).toMatchObject({
    state: "ignored", snapshotInvitation: copy.snapshotInvitation, bindingHash: copy.bindingHash, proposal: copy.proposal,
  });
  expect(retired.reviewedBy).toBeUndefined();
  expect(retired.reviewedAt).toBeUndefined();
});

it.each([
  "a changed duration",
  "a different previous end within the same minute",
  "an unrelated guest edit",
  "another member moving the booked host's invitation",
  "a different host in the live invitation",
  "a different earlier review terminal",
  "a stale proposal fingerprint",
  "an operator reviewing the proposal during proof",
  "a payment on the current slot",
  "an inactive mapped closer",
  "an event in the tail",
] as const)("keeps the second move held with %s", async (problem) => {
  const { id: otherHostId, name, email } = additionalConsentHost;
  const { h, id, current, terminal, followup, history, predecessor, received, copy } =
    await followupMoveFixture((next, delivery) => {
      if (problem === "a changed duration") next.end_at = iso(Date.parse(next.end_at) + 60_000);
      if (problem === "a different previous end within the same minute") {
        const previous = delivery.data.previous as { end_at: string };
        previous.end_at = iso(Date.parse(previous.end_at) + 1);
      }
      if (problem === "an unrelated guest edit") Object.assign(next, { guest_emails: ["guest@example.com"] });
      if (problem === "another member moving the booked host's invitation") {
        delivery.actor.member_id = otherHostId;
      }
    });
  expect(received).toMatchObject({
    state: "held", fromLog: false, body: expect.any(String),
    reason: "Check the actual calendar, form and host against the approved route.",
  });
  expect(copy.snapshotInvitation).toBe(await sha256Hex(canonical(bookingFields(terminal))));

  if (problem === "a different earlier review terminal") {
    const { objects } = await h.state();
    const cursor = objects.find(({ subjectId }) => subjectId === id)!;
    const audit = cursor.linkedReview!;
    const otherTerminal = await sha256Hex(canonical(bookingFields({ ...current, guest_emails: ["guest@example.com"] })));
    expect(otherTerminal).not.toBe(audit.terminal);
    await h.t.run(({ db }) => db.patch("calvanaObjects", cursor._id, {
      linkedReview: { ...audit, terminal: otherTerminal },
    }));
  } else if (problem === "a stale proposal fingerprint") {
    const stale = await sha256Hex(canonical(bookingFields({ ...terminal, guest_emails: ["prior@example.com"] })));
    expect(stale).not.toBe(copy.snapshotInvitation);
    await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, { snapshotInvitation: stale }));
  } else if (problem === "a payment on the current slot") {
    // A legacy payment can exist before the meeting and deal reflect the result.
    await h.t.run(({ db }) => db.insert("paymentRecords", {
      tenantId: h.tenantId, opportunityId: predecessor.opportunityId, meetingId: predecessor._id,
      amountMinor: 10_000, currency: "USD", recordedByUserId: h.adminId,
      programId: h.programId, programName: "Sales", paymentType: "deposit",
      status: "recorded", recordedAt: Date.now(), origin: "admin_meeting",
    }));
  } else if (problem === "an inactive mapped closer") {
    await h.t.run(({ db }) => db.patch("users", predecessor.assignedCloserId!, { isActive: false }));
  }

  const remote = problem === "a different host in the live invitation"
    ? { ...terminal, host: { id: otherHostId, name, email } }
    : terminal;
  const tail: HistoryDelivery[] = [];
  if (problem === "an event in the tail") {
    const later = {
      ...terminal, updated_at: iso(Date.now()),
      start_at: iso(Date.parse(terminal.start_at) + hour), end_at: iso(Date.parse(terminal.end_at) + hour),
    };
    const next = bookingHistoryEvent(followup.revision + 1, "booking.rescheduled", later, {
      start_at: terminal.start_at, end_at: terminal.end_at,
    });
    Object.assign(next.actor, { type: "member", member_id: terminal.host.id });
    tail.push(next);
  }

  const payments = () => h.t.run(({ db }) => db.query("paymentRecords")
    .withIndex("by_opportunityId_and_recordedAt", (q) => q.eq("opportunityId", predecessor.opportunityId)).take(2));
  const before = await recoveryState(h);
  const paid = await payments();
  const respond = historyResponses(remote, history, { tail });
  let afterOperatorReview: typeof before | undefined;
  const fetch = stubCalvana(async (url) => {
    if (problem === "an operator reviewing the proposal during proof" && !afterOperatorReview &&
        url.pathname === "/v1/events" && url.searchParams.get("cursor") === "history-end") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, {
        reviewedBy: h.adminId, reviewedAt: Date.now(),
      }));
      afterOperatorReview = await recoveryState(h);
    }
    return respond(url);
  });
  await runFollowupMove(h, received._id);
  if (problem === "an operator reviewing the proposal during proof") expect(afterOperatorReview).toBeDefined();
  if (problem === "a different host in the live invitation") {
    expect(fetch.mock.calls.some(([input]) => new URL(input).pathname === `/v1/bookings/${id}`)).toBe(true);
  }
  if (problem === "an event in the tail") {
    expect(fetch.mock.calls.some(([input]) => new URL(input).searchParams.get("cursor") === "history-end")).toBe(true);
  }
  expectImportedTransferUnchanged(await recoveryState(h), afterOperatorReview ?? before);
  expect(await payments()).toEqual(paid);
});

it("discovers a verified follow-up move with an older owner proposal and protects the applied delivery", async () => {
  const f = await followupMoveFixture();
  const { h, copy, received, terminal, history, followup, audit, readResult } = f;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", copy._id, { snapshotInvitation: undefined }));
  const { id, ...scope } = transferArgs({ h, receipt: received });
  const jobs = async () => (await recoveryState(h)).outgoingJobs
    .filter(({ name }) => name === "calvana/transferRecovery:recover");
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "1");
  await h.t.mutation(recovery.sweep, { ...scope, state: "moves" });
  expect(await jobs()).toHaveLength(0);
  vi.stubEnv("CALVANA_TRANSFER_IMPORTS_DISABLED", "0");
  await h.t.mutation(recovery.sweep, { ...scope, state: "moves" });
  expect(await jobs()).toMatchObject([{ args: [{ ...scope, id }] }]);
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, id);
  const after = await recoveryState(h);
  expect(after.meetings).toHaveLength(3);
  const retired = after.receipts.find(r => r._id === copy._id)!;
  expect(retired).toMatchObject({ state: "ignored", reason: expect.stringContaining("superseded") });
  expect(retired.coveredBy).toBeUndefined();
  expect(retired.reviewedBy).toBeUndefined();
  expect(await readResult(true)).toMatchObject({ through: audit.through, changed: true, reviewedAt: audit.reviewedAt });
  await runFollowupMove(h, id);
  await h.receive(followup);
  expect((await recoveryState(h)).meetings).toEqual(after.meetings);
  await h.receive({ ...followup, data: { ...followup.data, object: { ...terminal, guest_emails: ["new@example.com"] } } });
  const replay = await recoveryState(h);
  expect(replay.objects[0].linkedConflict).toBeTruthy();
  expect(replay.meetings).toEqual(after.meetings);
  expect(replay.credits).toEqual(after.credits);
});

it("uses the verified follow-up move as the next assignment anchor without modifying the human review", async () => {
  const { h, received, terminal, history, followup, audit } = await followupMoveFixture(undefined, true);
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  const prior = await recoveryState(h);
  const next = prior.meetings.at(-1)!;
  expect(next.rescheduledFromMeetingId).toBe(prior.meetings[1]._id);
  vi.setSystemTime(Date.now() + 2_000);
  await acceptConsentRoster(h, [additionalConsentHost.id]);
  const invitation = { ...terminal, updated_at: iso(Date.now()), host: linkedHistoryBooking().host };
  const back = bookingHistoryEvent(followup.revision + 1, "booking.host_changed", invitation, { host: terminal.host });
  Object.assign(back.actor, { type: "member", member_id: terminal.host.id });
  await h.receive(back);
  const receipt = await h.t.run(({ db }) => db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_eventId", q => q.eq("tenantId", h.tenantId).eq("eventId", back.id)).unique());
  if (!receipt) throw new Error("Expected the signed return transfer.");
  stubTransferProof({ events: [...history, back], terminal: invitation, tail: [] });
  await h.t.action(recovery.recover, transferArgs({ h, receipt }));
  const after = await recoveryState(h);
  expect(after.objects[0]).toMatchObject({ meetingId: next._id, applied: back.revision, linkedReview: audit });
  expect(after.meetings.at(-1)).toMatchObject({ assignedCloserId: h.closerId, reassignedFromCloserId: next.assignedCloserId });
  expect(after.credits).toEqual(prior.credits);
  expect(after.deals).toEqual(prior.deals);
});

it.each(["same", "different"] as const)("protects a verified follow-up move against a %s payload on a new ID during proof", async kind => {
  const { h, received, before, terminal, followup, history } = await followupMoveFixture();
  const alias = { ...followup, id: "evt_extra_move", data: { ...followup.data,
    object: kind === "same" ? terminal : { ...terminal, guest_emails: ["another@example.com"] } } };
  const respond = historyResponses(terminal, history);
  stubCalvana(async url => {
    if (url.searchParams.get("cursor") === "history-end") await h.receive(alias);
    return respond(url);
  });
  await runFollowupMove(h, received._id);
  const after = await recoveryState(h);
  const duplicate = await h.t.run(({ db }) => db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_eventId", q => q.eq("tenantId", h.tenantId).eq("eventId", alias.id)).unique());
  if (kind === "same") {
    expect(duplicate).toMatchObject({ type: "booking.replay", state: "ignored", coveredBy: received._id });
    expect(after.objects[0].applied).toBe(followup.revision);
    expect(after.meetings).toHaveLength(3);
  } else {
    expect(duplicate).toMatchObject({ type: "booking.conflict", state: "held", body: expect.any(String) });
    expect(after.objects[0].linkedConflict).toBe(duplicate!._id);
    expect(after.meetings).toEqual(before.meetings);
    expect(after.receipts.find(r => r._id === received._id)).toEqual(received);
  }
});

it("keeps the latest canceled slot when a verified follow-up move still precedes it", async () => {
  const { h, received, terminal, history, original } = await followupMoveFixture(undefined, false, false, true);
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  const after = await recoveryState(h);
  expect(after.meetings).toHaveLength(3);
  expect(after.deals[0]).toMatchObject({
    latestMeetingId: original._id, latestMeetingAt: original.scheduledAt,
    nextMeetingId: after.meetings.at(-1)!._id, nextMeetingAt: Date.parse(terminal.start_at),
  });
});

it.each([0, 1_000])("ignores an older schedule read published after a verified follow-up move (%i ms)", async gap => {
  const { h, current, terminal, history, received } = await followupMoveFixture();
  const at = Date.now() + 2_000;
  vi.setSystemTime(at + gap);
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  const before = await recoveryState(h);
  await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, raw: JSON.stringify(current), at,
  });
  expect((await h.state()).objects).toEqual(before.objects);
  expect((await h.state()).receipts).toEqual(before.receipts);
});

it("proves a prospect confirmation between a standalone transfer and a verified follow-up move", async () => {
  const f = await transferProofFixture();
  const { h, current, events } = f;
  stubTransferProof({ events, terminal: current, tail: [] });
  await h.t.action(recovery.recover, transferArgs(f));
  vi.setSystemTime(Date.now() + 1_000);
  const confirmed = { ...current, updated_at: iso(Date.now()),
    confirmation: { confirmed: true, confirmed_at: iso(Date.now()), source: "email" } };
  const confirmation = bookingHistoryEvent(6, "booking.confirmed", confirmed, { confirmation: current.confirmation });
  await h.receive(confirmation);
  const row = (await h.state()).receipts.find(r => r.eventId === confirmation.id)!;
  stubCalvana(historyResponses(confirmed, [...events, confirmation]));
  await h.process(row._id);
  expect((await h.state()).objects[0].applied).toBe(6);
  vi.setSystemTime(Date.now() + 1_000);
  const terminal = { ...confirmed, start_at: iso(Date.parse(current.start_at) + hour),
    end_at: iso(Date.parse(current.end_at) + hour), updated_at: iso(Date.now()) };
  const move = bookingHistoryEvent(7, "booking.rescheduled", terminal, { start_at: current.start_at, end_at: current.end_at });
  Object.assign(move.actor, { type: "member", member_id: terminal.host.id });
  await h.receive(move);
  const received = (await h.state()).receipts.find(r => r.eventId === move.id)!;
  stubCalvana(historyResponses(terminal, [...events, confirmation, move]));
  await h.process(received._id);
  expect((await h.state()).receipts.find(r => r._id === received._id)).toMatchObject({
    state: "held", reason: "Check the actual calendar, form and host against the approved route.",
  });
  await runFollowupMove(h, received._id);
  const after = await recoveryState(h);
  expect(after.objects[0].applied).toBe(7);
  expect(after.meetings.at(-1)).toMatchObject({ scheduledAt: Date.parse(terminal.start_at), calvanaConfirmed: true });
});

it("keeps an exact alias of the earlier approved event when verifying a follow-up move", async () => {
  const { h, received, history, terminal, audit } = await followupMoveFixture();
  const source = history.find(e => e.revision === audit.through)!;
  const alias = { ...source, id: "evt_previous_approved_move_replay" };
  await h.receive(alias);
  const replay = () => h.t.run(({ db }) => db.query("calvanaReceipts")
    .withIndex("by_tenantId_and_eventId", q => q.eq("tenantId", h.tenantId).eq("eventId", alias.id)).unique());
  const before = await replay();
  expect(before).toMatchObject({ type: "booking.replay", state: "ignored", protectedDelivery: { kind: "alias" } });
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  expect((await h.state()).objects[0]).toMatchObject({ applied: received.revision, linkedReview: audit });
  expect(await replay()).toEqual(before);
});

it.each(["pending", "applied", "applied with reused ID"] as const)(
  "quarantines a follow-up move when the conflicting confirmation is %s",
  async timing => {
    const f = await transferProofFixture();
    const { h, current, events } = f;
    stubTransferProof({ events, terminal: current, tail: [] });
    await h.t.action(recovery.recover, transferArgs(f));
    vi.setSystemTime(Date.now() + 1_000);
    const confirmed = { ...current, updated_at: iso(Date.now()),
      confirmation: { confirmed: true, confirmed_at: iso(Date.now()), source: "email" } };
    const confirmation = bookingHistoryEvent(6, "booking.confirmed", confirmed, { confirmation: current.confirmation });
    const terminal = { ...current, start_at: iso(Date.parse(current.start_at) + hour),
      end_at: iso(Date.parse(current.end_at) + hour), updated_at: iso(Date.now()) };
    const move = bookingHistoryEvent(6, "booking.rescheduled", terminal, { start_at: current.start_at, end_at: current.end_at });
    Object.assign(move, { id: timing === "applied with reused ID" ? confirmation.id : "evt_other_time_same_revision" });
    Object.assign(move.actor, { type: "member", member_id: terminal.host.id });
    await h.receive(confirmation);
    const row = (await h.state()).receipts.find(r => r.eventId === confirmation.id)!;
    stubCalvana(historyResponses(confirmed, [...events, confirmation]));
    if (timing !== "pending") await h.process(row._id);
    const before = await recoveryState(h);
    const first = before.receipts.find(r => r._id === row._id)!;
    expect(first.state).toBe(timing === "pending" ? "pending" : "applied");
    await h.receive(move);
    await h.process(row._id);
    const after = await recoveryState(h);
    const conflict = after.receipts.find(r => r.type === "booking.conflict");
    expect(conflict).toMatchObject({ state: "held", body: expect.any(String),
      protectedDelivery: { providerId: move.id, revision: 6, kind: "conflict" } });
    expect(after.objects[0]).toMatchObject({ applied: before.objects[0].applied, observed: 6, linkedConflict: conflict!._id });
    expect(after.meetings).toEqual(before.meetings);
    expect(after.receipts.find(r => r._id === row._id)).toEqual(first);
    await h.receive(move);
    expect(await recoveryState(h)).toEqual(after);
  },
);

it("keeps the follow-up move scan cutoff after confirmation advances the revision", async () => {
  const { h, current, terminal, history, received } = await followupMoveFixture();
  const at = Date.now() + 2_000;
  vi.setSystemTime(at);
  stubCalvana(historyResponses(terminal, history));
  await runFollowupMove(h, received._id);
  const confirmed = { ...terminal, updated_at: iso(at),
    confirmation: { confirmed: true, confirmed_at: iso(at), source: "email" } };
  const confirmation = bookingHistoryEvent(received.revision + 1, "booking.confirmed", confirmed,
    { confirmation: terminal.confirmation });
  await h.receive(confirmation);
  const row = (await h.state()).receipts.find(r => r.eventId === confirmation.id)!;
  stubCalvana(historyResponses(confirmed, [...history, confirmation]));
  await h.process(row._id);
  const before = await recoveryState(h);
  expect(before.objects[0]).toMatchObject({ applied: confirmation.revision, checkedAt: at });
  await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, raw: JSON.stringify(current), at,
  });
  expect(await recoveryState(h)).toEqual(before);
});

it.each(["log only", "log then signed", "signed then log", "signed alias"] as const)(
  "requires an exact signed webhook for a follow-up move with %s", async scenario => {
    const logFirst = scenario !== "signed then log";
    const { h, received, terminal, followup, history } = await followupMoveFixture(undefined, false, false, false, logFirst);
    if (scenario === "signed then log") {
      stubCalvana(() => page([followup], "move-log-replay"));
      await h.pull();
    } else if (scenario !== "log only") {
      await h.receive(scenario === "signed alias" ? { ...followup, id: "evt_move_signed_alias" } : followup);
    }
    const before = await recoveryState(h);
    const retained = before.receipts.find(r => r._id === received._id)!;
    expect(retained.fromLog).toBe(logFirst);
    expect(retained.transferCorroborated).toBe(scenario === "log only" ? undefined : true);
    stubCalvana(historyResponses(terminal, history));
    await runFollowupMove(h, received._id);
    const after = await recoveryState(h);
    if (scenario === "log only") {
      expect(after).toEqual(before);
    } else {
      expect(after.objects[0].applied).toBe(received.revision);
      expect(after.meetings).toHaveLength(3);
    }
  },
);
