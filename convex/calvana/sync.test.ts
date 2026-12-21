import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { patchMeetingLifecycle } from "../lib/meetingLifecycle";
import { sha256Hex } from "../lib/secretBox";
import { seal } from "./api";
import type { CalvanaEventType } from "./events";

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

async function fixture() {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const scope = { tenantId, workspaceId };
  const [key, secret, routeHash] = await Promise.all([
    seal(scope, "key", apiKey),
    seal(scope, "secret", `whsec_${signingKey.toString("base64")}`),
    sha256Hex(route),
  ]);
  const { connectionId, adminId } = await t.run(async ({ db }) => {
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
    return { connectionId, adminId: admin!._id };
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
    receive,
    connection: () => t.query(internal.calvana.connections.current, { tenantId }),
    pull: () => t.action(internal.calvana.sync.pull, { tenantId }),
    process: (id: Id<"calvanaReceipts">) => t.action(internal.calvana.inbox.process, { id }),
    state: () =>
      t.run(async ({ db }) => ({
        meetings: await db.query("meetings").take(10),
        deals: await db.query("opportunities").take(10),
        objects: await db.query("calvanaObjects").take(10),
        receipts: await db.query("calvanaReceipts").take(10),
      })),
  };
}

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

it("applies a signed creation while an unreviewed snapshot remains held", async () => {
  const h = await fixture();
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    expect(url.pathname).toBe("/v1/bookings");
    return page([booking]);
  });

  await h.pull();
  await h.receive(event(4, "booking.created"));
  const [, signed] = (await h.state()).receipts;
  await h.process(signed._id);

  expect(await h.state()).toMatchObject({
    receipts: [
      { baseline: true, state: "held" },
      { _id: signed._id, state: "applied" },
    ],
    objects: [{ subjectId: booking.id, observed: 4, applied: 4 }],
    meetings: [{ calvanaBookingId: booking.id }],
  });
});

it("applies a signed receipt while the reviewed snapshot for that booking is being reread", async () => {
  const h = await fixture();
  const read = deferred<void>();
  const response = deferred<Response>();
  stubCalvana((url) => {
    if (url.pathname === "/v1/events") return page([], "tail");
    if (url.pathname === "/v1/bookings") return page([booking]);
    expect(url.pathname).toBe(`/v1/bookings/${booking.id}`);
    read.resolve();
    return response.promise;
  });

  await h.pull();
  const [baseline] = (await h.state()).receipts;
  expect(baseline).toMatchObject({ state: "held", revision: -1 });
  await h.admin.mutation(api.calvana.inbox.review, { id: baseline._id, decision: "retry" });
  const worker = h.process(baseline._id);
  await read.promise;
  try {
    const created = event(4, "booking.created");
    await h.receive(created);
    const receipt = (await h.state()).receipts.find((row) => row.eventId === created.id)!;
    await h.process(receipt._id);
    const during = await h.state();
    expect(during.receipts).toMatchObject([{ state: "pending" }, { state: "applied" }]);
    expect(during.meetings).toMatchObject([{ calvanaBookingId: booking.id }]);
  } finally {
    response.resolve(Response.json(booking));
    await worker;
  }

  expect(await h.state()).toMatchObject({
    receipts: [{ _id: baseline._id, state: "ignored" }, { state: "applied" }],
    objects: [{ subjectId: booking.id, observed: 4, applied: 4 }],
    meetings: [{ calvanaBookingId: booking.id }],
  });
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

async function trackedBooking() {
  const h = await fixture();
  await h.receive(event(4, "booking.created"));
  await h.process((await h.state()).receipts[0]._id);
  return h;
}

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
