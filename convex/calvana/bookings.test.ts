import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness, bookingPayload, testLeadGenTeam } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { resolveLeadIdentity } from "../leads/identityResolution";
import { currentSlot } from "../lib/bookingSlots";
import { sha256Hex } from "../lib/secretBox";
import { open, seal } from "./api";
import { bookingFields, canonical, deliveryDigest } from "./cancellation";
import { parseCalvanaEvent } from "./events";
import { objectState } from "./inbox";
import { approvedRoutes, reviewedOriginalRoute, routeStillMatches } from "./routeHistory";
import { reconcileBookingFact, recordBookingFact } from "../pipeline/bookingFacts";
import { earlierBookingWaiting, holdKeyFor, releaseNextHeldBooking, WAITING_FOR_EARLIER_BOOKING } from "../pipeline/holdOrder";

const now = Date.parse("2026-12-14T15:00:00Z");
const iso = (millis: number) => new Date(millis).toISOString();
const slot = (hours: number) => ({
  start_at: iso(now + hours * 3_600_000),
  end_at: iso(now + (hours + 1) * 3_600_000),
});
const host = { id: "mem_sam", name: "Sam" };
const nextHost = { id: "mem_jo", name: "Jo" };
const booking = {
  object: "booking",
  id: "bkg_a",
  status: "scheduled",
  booked_at: iso(now),
  updated_at: iso(now),
  ...slot(24),
  calendar: { id: "cal_blue" },
  form: { id: "frm_strategy" },
  submission_id: "sub_a",
  host,
  prospect: { id: "pro_jane", email: "jane@example.com", first_name: "Jane" },
  attendance: "upcoming",
  free: false,
  confirmation: { confirmed: false },
  url_params: { utm_source: "north", utm_medium: "maria", utm_campaign: "strategy" },
  answers: [{ question_id: "qst_color", question_text: "Color", type: "dropdown", value: "Blue" }],
};
const workspaceId = "wsp_test";
const signingKey = Buffer.alloc(32, 5);
const route = "calvana_bookings_fixture_route_123456789";
const staffActor = { type: "api_key", api_key_id: "key_magnus" };
function delivery(
  type: string,
  revision: number,
  object: object = booking,
  previous: object | null = null,
  actor?: typeof staffActor,
) {
  return JSON.stringify({
    id: "evt_" + revision,
    object: "event",
    type,
    api_version: "v1",
    timestamp: iso(now + revision * 1000),
    revision,
    test: false,
    workspace_id: workspaceId,
    data: { object, previous },
    actor,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now + 100_000);
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 1).toString("base64"));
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

async function harness({ direct = false, singleHost = false } = {}) {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const scope = { tenantId, workspaceId };
  const secret = await seal(scope, "secret", `whsec_${signingKey.toString("base64")}`);
  const routeHash = await sha256Hex(route);
  const seeded = await t.run(async (ctx) => {
    const users = await ctx.db.query("users").take(100);
    const first = users.find((u) => u.role === "closer")!;
    const adminId = users.find((u) => u.role === "tenant_admin")!._id;
    const secondId = await ctx.db.insert("users", {
      tenantId,
      role: "closer",
      isActive: true,
      workosUserId: "user_jo",
      email: "jo@example.com",
    });
    const programId = await ctx.db.insert("tenantPrograms", {
      tenantId,
      name: "Blue",
      normalizedName: "blue",
      createdAt: 0,
      updatedAt: 0,
      createdByUserId: first._id,
    });
    const teamId = await testLeadGenTeam(ctx, tenantId, "north");
    await ctx.db.insert("dmClosers", {
      tenantId,
      teamId,
      displayName: "Maria",
      slug: "maria",
      isActive: true,
      utmMedium: "maria",
      normalizedUtmMedium: "maria",
      createdAt: 0,
      updatedAt: 0,
    });
    await ctx.db.patch("tenants", tenantId, { bookingProvider: "calvana" });
    const connectionId = await ctx.db.insert("calvanaConnections", {
      ...scope,
      name: "Studio",
      timezone: "UTC",
      key: "sealed",
      secret,
      routeHash,
      endpointId: "whe_test",
      generation: 1,
      connectedAt: now - 1000,
      verifiedAt: now - 1000,
      checkedAt: now,
      approvedAt: now - 500,
      catalog: {
        members: [host, nextHost].map((h) => ({
          ...h,
          email: h.name + "@example.org",
          active: true,
          takesCalls: true,
          pickable: true,
        })),
        calendars: [
          {
            id: "cal_blue",
            name: "Strategy",
            active: true,
            hosts: direct || singleHost ? [host.id] : [host.id, nextHost.id],
            duration: 60,
          },
        ],
        forms: [
          {
            id: "frm_strategy",
            name: "Strategy",
            url: "https://calvana.com/book/studio/strategy",
            live: true,
            calendars: ["cal_blue"],
            questions: [],
            updatedAt: iso(now - 1000),
          },
        ],
      },
      mappings: {
        hosts: [
          { memberId: host.id, userId: first._id },
          { memberId: nextHost.id, userId: secondId },
        ],
        calendars: [{ calendarId: "cal_blue", programId: direct ? null : programId }],
        forms: [{ formId: "frm_strategy", shared: true, purpose: "routing", teamIds: [] }],
        analytics: false,
      },
    });
    return { connectionId, programId, adminId, firstId: first._id, secondId, teamId };
  });
  async function receive(raw: string, { signed = false } = {}) {
    const e = parseCalvanaEvent(JSON.parse(raw));
    if (signed) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", signingKey)
        .update(`${e.id}.${timestamp}.${raw}`)
        .digest("base64");
      const response = await t.fetch(`/webhooks/calvana/c/${route}`, {
        method: "POST",
        body: raw,
        headers: {
          "webhook-id": e.id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${signature}`,
        },
      });
      expect(response.status).toBe(204);
    } else {
      await t.mutation(internal.calvana.inbox.receive, {
        ...scope,
        generation: 1,
        eventId: e.id,
        subjectId: e.subjectId!,
        type: e.type,
        revision: e.revision,
        occurredAt: e.timestamp,
        fromLog: true,
        body: await seal(scope, "event:" + e.id, raw),
      });
    }
    return t.run((ctx) =>
      ctx.db
        .query("calvanaReceipts")
        .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", tenantId).eq("eventId", e.id))
        .unique(),
    );
  }
  async function apply(raw: string, options?: { signed?: boolean }) {
    const receipt = (await receive(raw, options))!;
    await t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation: 1 });
    return t.run((ctx) => ctx.db.get("calvanaReceipts", receipt._id));
  }
  const state = () =>
    t.run(async (ctx) => ({
      meetings: await ctx.db.query("meetings").take(100),
      deals: await ctx.db.query("opportunities").take(100),
      leads: await ctx.db.query("leads").take(100),
      credits: await ctx.db.query("dealAttributions").take(100),
      receipts: await ctx.db.query("calvanaReceipts").take(100),
    }));
  async function saveMappings(programId?: Id<"tenantPrograms"> | null) {
    const [conn, tenant] = await t.run(({ db }) => Promise.all([
      db.get("calvanaConnections", seeded.connectionId),
      db.get("tenants", tenantId),
    ]));
    const current = conn!.mappings!;
    return admin.mutation(api.calvana.settings.saveMappings, {
      checkedAt: conn!.checkedAt,
      expectedVersion: tenant!.bookingProviderVersion ?? 0,
      mappings: programId === undefined ? current : {
        ...current,
        calendars: [{ calendarId: booking.calendar.id, programId }],
      },
    });
  }
  return { t, admin, closer, tenantId, ...seeded, receive, apply, state, saveMappings };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const readSettlements = (h: Harness) => h.t.run(({ db }) => db.query("bookingSettlements").take(8));

async function expectCalvanaSettlements(
  h: Harness,
  deal: Pick<Doc<"opportunities">, "_id" | "leadId">,
  expected: Array<{ receipt: Doc<"calvanaReceipts">; kind?: "created" | "restored" }>,
) {
  const rows = await readSettlements(h);
  expect(rows).toHaveLength(expected.length);
  for (const { receipt, kind = "created" } of expected) {
    const row = rows.find((entry) => entry.meetingId === receipt.meetingId && entry.kind === kind);
    expect(row).toBeDefined();
    const event = await h.t.run(({ db }) => db.get("domainEvents", row!.eventId));
    expect(event).toMatchObject({
      tenantId: h.tenantId, entityType: "meeting", entityId: receipt.meetingId,
      eventType: kind === "created" ? "meeting.created" : "meeting.restored",
      leadId: deal.leadId, source: "pipeline", toStatus: "scheduled",
    });
    expect(JSON.parse(event!.metadata!)).toEqual({
      source: "calvana", opportunityId: deal._id,
      ...(kind === "restored" && { fromCloserId: expect.any(String), toCloserId: expect.any(String) }),
    });
    expect(row).toStrictEqual({
      _id: expect.any(String), _creationTime: expect.any(Number),
      tenantId: h.tenantId, kind, provider: "calvana",
      meetingId: receipt.meetingId, eventId: event!._id, eventInsertedAt: event!._creationTime,
      opportunityId: deal._id, leadId: deal.leadId,
      source: {
        receiptId: receipt._id, workspaceId: receipt.workspaceId, revision: receipt.revision,
        occurredAt: receipt.occurredAt, receivedAt: receipt.receivedAt, insertedAt: receipt._creationTime,
      },
    });
  }
  return rows;
}

type Change = Omit<Doc<"bookingProviderChanges">, "_id" | "_creationTime">;

async function originalAssignment(
  edit: (history: Change[], current: Doc<"calvanaConnections">, team: Id<"attributionTeams">) => void,
  setupVersion?: number,
) {
  const h = await harness();
  return h.t.run(async (ctx) => {
    const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
    const setup: Change = {
      tenantId: h.tenantId, userId: h.adminId, version: 1, previous: "calendly", selected: "calendly",
      paused: false, reason: "setup", changedAt: now - 8_000, mappings: conn.mappings,
      routes: approvedRoutes(conn, conn.mappings!),
    };
    const history = [structuredClone(setup), { ...structuredClone(setup), changedAt: now - 500, version: 2 }];
    edit(history, conn, h.teamId);
    for (const entry of history) await ctx.db.insert("bookingProviderChanges", entry);
    const version = history.at(-1)?.version ?? 0;
    const route = { hostId: host.id, calendarId: "cal_blue", formId: "frm_strategy" };
    const receipt = { receivedAt: now - 2_000, fromLog: false, proposal: { setupVersion, requiresOwner: false } };
    const reviewed = await reviewedOriginalRoute(ctx, conn, route, now - 5_000, receipt, version, { hasTracking: false });
    const strict = await routeStillMatches(ctx, conn, route, now - 5_000);
    return { reviewed, strict };
  });
}

it.each([
  ["legacy routes", (row: Change) => { row.routes = undefined; }, /routing|calendar/i],
  ["unassigned host", (row: Change) => { row.mappings!.hosts.shift(); }, /closer/i],
  ["different host pool", (row: Change) => { row.routes!.calendars[0].hosts.pop(); }, /host/i],
] as const)("requires a separate decision for an original with %s and keeps ordinary routing strict", async (_, edit, note) => {
  const result = await originalAssignment(([setup]) => edit(setup));
  expect(result.strict).toBe(false);
  expect(result.reviewed).toMatchObject({ hasPriorSetup: true, assignmentNotes: expect.arrayContaining([expect.stringMatching(note)]) });
});

it.each([
  ["missing setup details", (c: Change) => { c.mappings = undefined; }],
  ["unknown form", (c: Change) => { c.mappings!.forms = []; }],
  ["moved handle", (c: Change) => { c.mappings!.forms[0].handleQuestion = "qst_other"; }],
  ["changed audience", (c: Change) => { c.mappings!.forms[0].shared = false; }],
  ["different purpose", (c: Change) => { c.mappings!.forms[0].purpose = "return"; }],
  ["excluded host", (c: Change) => { c.routes!.calendars[0].hosts.shift(); }],
  ["missing host pool", (c: Change) => { c.routes!.calendars = []; }],
  ["calendar removed from form", (c: Change) => { c.routes!.forms[0].calendars = []; }],
  ["other workspace", (c: Change) => { c.routes!.workspaceId = "wsp_other"; }],
  ["recorded Direct", (c: Change) => { c.mappings!.calendars[0].programId = null; }],
  ["closer assigned elsewhere", (c: Change) => { c.mappings!.hosts = [{ ...c.mappings!.hosts[0], memberId: nextHost.id }]; }],
  ["exact booking boundary", (c: Change) => { c.changedAt = now - 5_000; }],
  ["overlapping invalidation", (c: Change) => { c.invalidatedAt = now - 5_000; }],
] as const)("holds a verified original when the booking setup shows %s", async (_, edit) => {
  expect((await originalAssignment(([setup]) => edit(setup))).reviewed).toEqual(expect.any(String));
});

it.each([
  ["unmapped form", (r: Change) => { r.mappings!.forms = []; r.routes!.forms = []; }, /didn’t include this form/i],
  ["orphaned route", (r: Change) => { r.mappings!.forms = []; }, /without a form assignment/i],
  ["duplicate form", (r: Change) => { r.mappings!.forms.push(r.mappings!.forms[0]); }, /more than once/i],
  ["duplicate route", (r: Change) => { r.routes!.forms.push(r.routes!.forms[0]); }, /multiple routes/i],
  ["cleared question", (r: Change) => { r.mappings!.forms[0].handleQuestion = "qst_previous"; }, /current setup.*no Instagram question/i],
  ["return form", (r: Change) => { r.mappings!.forms[0].purpose = "return"; }, /return calls/i],
  ["other purpose", (r: Change) => { r.mappings!.forms[0].purpose = "personal"; }, /different purpose/i],
  ["team sharing", (r: Change) => { r.mappings!.forms[0].shared = false; }, /sharing settings/i],
] as const)("explains the exact original form hold for %s", async (_, edit, expected) => {
  const { reviewed } = await originalAssignment(([setup]) => edit(setup));
  expect(reviewed).toMatch(expected);
});

it("distinguishes a missing Instagram question from a changed one and reports simultaneous differences", async () => {
  for (const old of [undefined, "qst_previous"]) {
    const { reviewed } = await originalAssignment(([setup], current) => {
      current.mappings!.forms[0].handleQuestion = "qst_current";
      setup.mappings!.forms[0].handleQuestion = old;
      setup.mappings!.forms[0].shared = false;
      setup.routes!.forms[0].calendars = [];
    });
    expect(reviewed).toMatch(old ? /different Instagram question/i : /no Instagram question/i);
    expect(reviewed).toMatch(/sharing settings/i);
    expect(reviewed).toMatch(/booked calendar/i);
    expect(reviewed).not.toMatch(/qst_/);
  }
});

it.each(["sharing", "team list", "both", "missing routes", "duplicate team", "duplicate live form",
  "duplicate calendar", "repeated destination", "host excluded"] as const)("checks the form audience and route together for %s", async (change) => {
  const result = await originalAssignment(([setup], current, team) => {
    const old = setup.mappings!.forms[0];
    const live = current.mappings!.forms[0];
    live.handleQuestion = old.handleQuestion = "qst_handle";
    old.shared = change === "team list";
    old.teamIds = [team];
    if (change === "sharing") live.teamIds = [team];
    if (change === "missing routes") setup.routes = undefined;
    if (change === "duplicate team") old.teamIds.push(team);
    if (change === "duplicate live form") current.catalog.forms.push(current.catalog.forms[0]);
    if (change === "duplicate calendar") current.catalog.calendars.push({ ...current.catalog.calendars[0], hosts: [] });
    if (change === "repeated destination") setup.routes!.forms[0].calendars.push("cal_blue");
    if (change === "host excluded") setup.routes!.calendars[0].hosts.shift();
  });
  expect(result.strict).toBe(false);
  if (change === "sharing" || change === "team list" || change === "both") {
    expect(result.reviewed).toMatchObject({
      assignmentNotes: expect.arrayContaining([expect.stringMatching(/no .*tracking/i)]),
    });
  } else {
    expect(result.reviewed).toEqual(expect.any(String));
  }
});

it("holds an original when a later approval discovers drift covering the booking", async () => {
  const result = await originalAssignment(([, latest]) => { latest.invalidatedAt = now - 5_100; });
  expect(result.reviewed).toMatch(/changed|valid/i);
});

it("holds a missing unlink revision even across a pause, booking, fresh setup and delayed delivery", async () => {
  const result = await originalAssignment((rows) => {
    rows[1].version = 4;
    rows[1].changedAt = now - 3_000;
    rows.splice(1, 0, { ...rows[0], changedAt: now - 6_000, version: 3,
      reason: "pause", paused: true, routes: undefined, mappings: undefined });
  }, 4);
  expect(result.reviewed).toMatch(/incomplete|missing/i);
});

it.each(["switch", "connection", "pause"] as const)("checks the setup that preceded a proposal at a %s version", async (reason) => {
  const result = await originalAssignment((rows) => {
    rows[1].version = 3;
    rows.splice(1, 0, { ...rows[0], changedAt: now - 3_000, version: 2,
      reason, selected: "calvana", routes: undefined, mappings: undefined });
  }, 2);
  expect(result.reviewed).toMatchObject({ hasPriorSetup: true, assignmentNotes: [] });
});

it("checks both proven intervals even when a fresh setup superseded a later unlink", async () => {
  const result = await originalAssignment((rows) => {
    rows[1].version = 4;
    rows[1].changedAt = now - 3_000;
    rows.splice(1, 0, { ...rows[0], changedAt: now - 4_000, version: 2, reason: "switch",
      selected: "calvana", routes: undefined, mappings: undefined });
  }, 4);
  expect(result.reviewed).toMatchObject({ hasPriorSetup: true, assignmentNotes: [] });
});

it("doesn’t spend the history budget on changes after the original proposal", async () => {
  const result = await originalAssignment((rows) => {
    rows[1].changedAt = now - 3_000;
    for (let i = 4; i < 35; i++) rows.push({ ...rows[1], version: i, changedAt: now - 500 + i });
  }, 2);
  expect(result.reviewed).toMatchObject({ hasPriorSetup: true, assignmentNotes: [] });
});

it("holds for a conflicting assignment during an unversioned review even if a later setup restored it", async () => {
  const result = await originalAssignment((rows) => {
    const changed = structuredClone(rows[1]);
    changed.changedAt = now - 1_000;
    changed.mappings!.calendars[0].programId = null;
    rows[1].version = 3;
    rows.splice(1, 0, changed);
  });
  expect(result.reviewed).toMatch(/program/i);
});

it("discloses a missing program at processing even when it was known at booking", async () => {
  const result = await originalAssignment(([, later]) => {
    later.changedAt = now - 3_000;
    later.mappings!.calendars = [];
    later.routes!.calendars = [];
  }, 2);
  expect(result.reviewed).toMatchObject({
    assignmentNotes: expect.arrayContaining([expect.stringMatching(/review|processed/i)]),
  });
});

it.each([0, 1, 3, -1, 1.5])("holds an impossible proposal version (%s) for an original", async (version) => {
  const result = await originalAssignment(([, later]) => { later.changedAt = now - 3_000; }, version);
  expect(result.reviewed).toEqual(expect.any(String));
});

it("accepts zero only before any recorded change, and does not infer prior approval", async () => {
  const result = await originalAssignment((rows) => { rows.shift(); rows[0].version = 1; }, 0);
  expect(result.reviewed).toMatchObject({ hasPriorSetup: false });
});

it.each([false, true])("checks a pre-setup proposal through a pause and reconnect (missing resume %s)", async (missing) => {
  const result = await originalAssignment((rows) => {
    const connection: Change = { ...rows[0], reason: "connection", routes: undefined, mappings: undefined };
    rows.splice(0, rows.length, connection,
      { ...connection, version: 2, changedAt: now - 4_000, reason: "pause", paused: true },
      { ...connection, version: 3, changedAt: now - 3_000, reason: "pause" },
      { ...connection, version: 4, changedAt: now - 2_500 });
    if (missing) rows.splice(2, 1);
  }, 4);
  if (missing) expect(result.reviewed).toMatch(/incomplete/i);
  else expect(result.reviewed).toMatchObject({ hasPriorSetup: false, assignmentNotes: [] });
});

it("checks possible unversioned destinations without treating a later host pool as booking-time evidence", async () => {
  const result = await originalAssignment(([, later]) => { later.routes!.calendars[0].hosts.shift(); });
  expect(result.reviewed).toMatchObject({ assignmentNotes: expect.arrayContaining([expect.stringMatching(/version/i)]) });
});

it("keeps originals held when the bounded setup history cannot reach the present", async () => {
  const result = await originalAssignment((rows) => {
    for (let i = 3; i <= 25; i++) rows.push({ ...rows[1], version: i, changedAt: now - 500 + i });
  });
  expect(result.reviewed).toMatch(/incomplete|too long/i);
});

async function expectRouteReview(
  h: Awaited<ReturnType<typeof harness>>,
  id: Id<"calvanaReceipts">,
  setupVersion: number,
  program: string,
) {
  const { meetings, deals, leads, credits, receipts } = await h.state();
  expect(receipts).toMatchObject([{ _id: id, state: "held" }]);
  expect({ meetings, deals, leads, credits }).toEqual({ meetings: [], deals: [], leads: [], credits: [] });
  const { held } = await h.admin.query(api.calvana.settings.status, {});
  expect(held).toMatchObject([{
    id,
    mayReview: true,
    reason: expect.stringMatching(/original Calvana route.*changed/i),
    proposal: {
      after: Date.parse(booking.start_at),
      afterHost: host.name,
      program,
      setupVersion,
      status: "scheduled",
      requiresOwner: false,
    },
  }]);
}

it("reuses the existing CRM writers and credits each original booking once", async () => {
  const h = await harness();
  const raw = delivery("booking.created", 1);
  await h.apply(raw);
  await h.apply(raw);
  const result = await h.state();
  expect(result.receipts).toMatchObject([{ state: "applied" }]);
  expect(result.meetings).toHaveLength(1);
  const [m] = result.meetings;
  expect(m).toMatchObject({
    bookingProvider: "calvana",
    calvanaBookingId: booking.id,
    assignedCloserId: h.firstId,
    bookingProgramId: h.programId,
    attributionResolution: "mapped",
    scheduledAt: Date.parse(booking.start_at),
    createdAt: now,
  });
  expect(m.calendlyEventUri).toBeUndefined();
  expect(m.calendlyInviteeUri).toBeUndefined();
  expect(result.deals).toMatchObject([
    {
      source: "calvana",
      stage: "booked",
      firstMeetingId: m._id,
      nextMeetingId: m._id,
      firstBookingProgramId: h.programId,
    },
  ]);
  expect(result.leads).toMatchObject([{ email: "jane@example.com", lifecycleStage: "booked" }]);
  expect(
    result.credits
      .filter((c) => c.source.kind === "booking_utm")
      .map((c) => c.role)
      .sort(),
  ).toEqual(["dm_closer", "dm_team"]);
});

async function upcomingFixture(signed = true) {
  const h = await harness();
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "calvana_fixture_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key, connectedAt: now + 5_000 }));
  await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: Date.now(), raw: JSON.stringify(booking),
  });
  const raw = delivery("booking.created", 1);
  const receipt = (await h.receive(raw, { signed }))!;
  await h.t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation: 1 });
  const fetch = vi.fn((input: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    const url = new URL(input);
    if (url.pathname === "/v1/bookings")
      return Response.json({ data: [booking], next_cursor: null, has_more: false });
    expect(url.pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(booking);
  });
  vi.stubGlobal("fetch", fetch);
  return { ...h, receipt, raw };
}

it("leaves an event log replay for individual review even when it matches the current call", async () => {
  const h = await upcomingFixture(false);
  const before = await h.state();
  expect(h.receipt.fromLog).toBe(true);
  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: booking.id, source: "event", issue: expect.any(String) }]);
  expect(rows[0].key).toBeUndefined();
  expect(await h.state()).toEqual(before);
});

it("uses the verified original event once when an upcoming import also has snapshots", async () => {
  const h = await upcomingFixture();
  const before = await h.state();
  expect(before.receipts).toMatchObject([
    { state: "held", baseline: true },
    { state: "held", type: "booking.created", reason: expect.stringContaining("earlier link") },
  ]);
  const { rows } = await h.admin.action(api.calvana.upcoming.preview, {});
  expect(rows).toMatchObject([{ id: booking.id, source: "event", key: expect.any(String), host: "Sam" }]);
  expect(await h.state()).toEqual(before);
  const approval = { id: booking.id, key: rows[0].key! };
  expect(await h.admin.action(api.calvana.upcoming.applyOne, approval)).toEqual({ imported: true });
  await h.apply(h.raw);
  expect(await h.admin.action(api.calvana.upcoming.applyOne, approval)).toMatchObject({ imported: false });
  const result = await h.state();
  expect(result.receipts).toMatchObject([
    { state: "ignored", coveredBy: h.receipt._id },
    { state: "applied", reviewedBy: h.adminId },
  ]);
  expect(result.meetings).toMatchObject([{
    calvanaBookingId: booking.id, assignedCloserId: h.firstId, createdAt: now, attributionResolution: "mapped",
  }]);
  expect(result.credits.filter((c) => c.source.kind === "booking_utm").map((c) => c.role).sort())
    .toEqual(["dm_closer", "dm_team"]);
  await expectCalvanaSettlements(h, result.deals[0], [{ receipt: result.receipts[1] }]);
  const { history } = await h.admin.action(api.calvana.bookingCheck.lookup, { id: booking.id });
  expect(history).toMatchObject({ observedRevision: 1, appliedRevision: 1, truncated: false });
  expect(history.receipts).toEqual([
    { id: before.receipts[0]._id, type: "booking.snapshot", state: "ignored", revision: -1, coveredBy: h.receipt._id },
    { id: h.receipt._id, type: "booking.created", state: "applied", revision: 1, delivery: "Signed webhook" },
  ]);
});

it.each(["unproven route", "changed host", "newer event", "queued Calendly booking", "dismissal"] as const)(
  "does not bypass a signed booking review through a snapshot after a %s",
  async (change) => {
    const h = await upcomingFixture();
    const { rows: [row] } = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(row.key).toEqual(expect.any(String));
    if (change === "unproven route") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", h.receipt._id, {
        reason: "The original Calvana route is uncertain or has changed.",
      }));
    } else if (change === "newer event") {
      await h.receive(delivery("booking.cancelled", 2, { ...booking, status: "cancelled" }));
    } else if (change === "queued Calendly booking") {
      const payload = bookingPayload("other-provider", booking.prospect.email);
      await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
        tenantId: h.tenantId, calendlyEventUri: payload.uri, eventType: "invitee.created",
        payload: JSON.stringify({ created_at: iso(now + 1), payload }),
      });
    } else if (change === "dismissal") {
      await h.admin.mutation(api.calvana.inbox.review, { id: h.receipt._id, decision: "dismiss" });
    } else {
      const changed = { ...booking, host: nextHost };
      vi.stubGlobal("fetch", (input: string) => Response.json(new URL(input).pathname === "/v1/bookings"
        ? { data: [changed], next_cursor: null, has_more: false } : changed));
    }
    const before = await h.state();
    expect(await h.admin.action(api.calvana.upcoming.applyOne, { id: row.id, key: row.key! }))
      .toMatchObject({ imported: false });
    const again = await h.admin.action(api.calvana.upcoming.preview, {});
    expect(again.rows[0].key).toBeUndefined();
    expect(again.rows[0].issue).toBeTruthy();
    expect(await h.state()).toEqual(before);
  },
);

async function preActivationOriginal(atSwitch = false, { processOriginal = true } = {}) {
  const h = await harness();
  const existing = bookingPayload("before-first-calvana-activation", booking.prospect.email);
  await h.t.run(async ({ db }) => {
    await db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
    await db.insert("tenantCalendlyConnections", {
      tenantId: h.tenantId,
      connectionStatus: "connected",
      calendlyRefreshToken: "fixture-refresh",
      calendlyWebhookSigningKey: "fixture-signing",
      calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
      lastWebhookVerifiedAt: now,
    });
    await db.insert("eventTypeConfigs", {
      tenantId: h.tenantId,
      calendlyEventTypeUri: existing.scheduled_event.event_type,
      displayName: "Strategy",
      bookingBaseUrl: "https://calendly.com/closer/strategy",
      bookingProgramId: h.programId,
      bookingProgramName: "Blue",
      bookingProgramMappingStatus: "mapped",
      createdAt: now - 2_000,
    });
  });
  const existingAt = iso(now - 1_000);
  const rawEventId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId, calendlyEventUri: existing.uri, eventType: "invitee.created",
    payload: JSON.stringify({ created_at: existingAt, payload: { ...existing, created_at: existingAt } }),
  }))!;
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId });
  async function select(provider: "calvana" | "calendly", expectedVersion: number) {
    const { blocking, confirmation } = await h.admin.query(api.calvana.settings.previewSwitch, { provider });
    expect(blocking).toEqual([]);
    return h.admin.mutation(api.calvana.settings.select, { provider, expectedVersion, confirmation });
  }
  const startedAt = Date.now();
  const setupVersion = await select("calvana", 0);
  const observe = (value: typeof booking) => h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: Date.now(), raw: JSON.stringify(value),
  });
  const originalBooking = {
    ...booking,
    ...(atSwitch && { booked_at: iso(startedAt), updated_at: iso(startedAt) }),
    prospect: { ...booking.prospect, phone: "+12025550123" },
    reschedule_count: 0,
  };
  const updatedBooking = {
    ...booking,
    ...(atSwitch && { booked_at: iso(startedAt) }),
    updated_at: iso(atSwitch ? startedAt + 1_000 : now + 2_000),
    prospect: { ...booking.prospect, email: "updated@example.net" },
  };
  // The snapshot existed before the signed event created any local booking history.
  const snapshotId = (await observe(updatedBooking))!;
  const raw = delivery("booking.created", 1, originalBooking);
  const { _id } = (await h.receive(raw, { signed: true }))!;
  if (processOriginal) await h.t.action(internal.calvana.inbox.process, { id: _id });
  const original = (await h.t.run(({ db }) => db.get("calvanaReceipts", _id)))!;
  const update = (await h.receive(delivery("booking.updated", 2, updatedBooking, originalBooking)))!;
  const snapshot = (await h.t.run(({ db }) => db.get("calvanaReceipts", snapshotId)))!;
  expect(original).toMatchObject({ state: processOriginal ? "held" : "pending", body: expect.any(String) });
  if (processOriginal) {
    expect(original).toMatchObject({
      proposal: { setupVersion, requiresOwner: false, after: Date.parse(booking.start_at) },
    });
    expect(original.identityKey).toBeUndefined();
  }
  expect(original.meetingId).toBeUndefined();
  expect(update.state).toBe("pending");
  expect(snapshot).toMatchObject({ state: "held", proposal: { requiresOwner: false } });
  return { ...h, select, observe, startedAt, setupVersion, original, update, snapshot, raw };
}

async function replayLog(h: Awaited<ReturnType<typeof preActivationOriginal>>, ...deliveries: string[]) {
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "calvana_fixture_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    const { pathname } = new URL(input);
    expect(["/v1/events", "/v1/bookings"]).toContain(pathname);
    return Response.json({
      data: pathname === "/v1/events" ? deliveries.map((raw) => JSON.parse(raw)) : [],
      next_cursor: pathname === "/v1/events" ? "after-replay" : null,
      has_more: false,
    });
  });
  await h.t.action(internal.calvana.sync.pull, { tenantId: h.tenantId });
  const conn = await h.t.run(({ db }) => db.get("calvanaConnections", h.connectionId));
  expect(conn?.syncCursor).toBe("after-replay");
}

function originalEnvelope(raw: string) {
  return JSON.parse(raw) as { id: string; data: { object: typeof booking & { reschedule_count?: number } } };
}

async function linkedReviewReplayFixture() {
  const h = await harness();
  const readObject = (id = booking.id) => h.t.run((ctx) => objectState(ctx, h.tenantId, id));
  const baselineAt = now + 1_500;
  vi.setSystemTime(baselineAt);
  const copy = (await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: baselineAt, raw: JSON.stringify(booking),
  }))!;
  await h.admin.mutation(api.calvana.inbox.review, { id: copy, decision: "retry" });
  await h.t.mutation(internal.calvana.sync.adopt, { id: copy, generation: 1, raw: JSON.stringify(booking) });
  const cursor = (await readObject())!;
  const meetingId = cursor.meetingId!;
  expect(cursor).toMatchObject({ baselineAt, applied: -1, meetingId: expect.any(String) });
  expect(await h.t.run(({ db }) => db.get("calvanaReceipts", copy))).toMatchObject({
    baseline: true, state: "applied", meetingId,
  });

  vi.setSystemTime(now + 100_000);
  const original = delivery("booking.created", 1);
  const terminal = {
    ...booking, status: "cancelled", attendance: "cancelled", free: true, updated_at: iso(now + 1_900),
    outcome: { status: "cancelled", recorded_at: iso(now + 1_800) },
  };
  const cancellation = delivery("booking.cancelled", 2, terminal, { status: "scheduled", attendance: "upcoming" });
  const reviewed: { row: Doc<"calvanaReceipts">; digest: string }[] = [];
  for (const raw of [original, cancellation]) {
    const row = (await h.receive(raw, { signed: true }))!;
    await h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1, verifiedBaselineAt: baselineAt });
    reviewed.push({ row, digest: await deliveryDigest(JSON.parse(raw)) });
  }
  expect((await h.state()).deals).toMatchObject([{ stage: "closed", outcome: "lost", lostReason: "canceled" }]);
  const [creation, canceled] = reviewed.map(({ row }) => row);
  const terminalDigest = await sha256Hex(canonical(bookingFields(terminal)));
  // The import and lifecycle writers ran above. Seed only the audit fields
  // and delivery digests that a successful linked review would retain.
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaObjects", cursor._id, {
      linkedReview: {
        reviewedBy: h.adminId, reviewedAt: Date.now(), key: "fixture_review_key", anchor: 1, through: 2,
        effect: "cancel", original: meetingId, final: meetingId, terminal: terminalDigest, copy,
        events: [
          { receipt: creation._id, prior: "ignored", action: "covered" },
          { receipt: canceled._id, prior: "held", action: "applied" },
        ],
      },
    });
    for (const { row, digest } of reviewed) {
      await db.patch("calvanaReceipts", row._id, {
        protectedDelivery: { kind: "reviewed", providerId: row.eventId, revision: row.revision, digest },
      });
    }
  });
  const restored = { ...booking, updated_at: iso(now + 3_000) };
  const restore = delivery("booking.restored", 3, restored, { status: terminal.status, attendance: terminal.attendance });
  return { ...h, readObject, baselineAt, original, cancellation, canceled, restored, restore, meetingId };
}

it("keeps a signed linked review replay and its new ID alias inert before a later legitimate change", async () => {
  const h = await linkedReviewReplayFixture();
  const cursor = (await h.readObject())!;
  expect(currentSlot(cursor)).toBe(true);
  const before = await h.state();
  expect(before.receipts.find((row) => row._id === h.canceled._id)?.body).toBeUndefined();
  await h.receive(h.cancellation, { signed: true });
  expect(await h.state()).toEqual(before);

  const event = originalEnvelope(h.cancellation);
  const raw = JSON.stringify({ ...event, id: "evt_linked_alias", data: { ...event.data, object: {
    ...event.data.object, links: { join_url: "https://calvana.example/fixture/join" },
  } } });
  const alias = (await h.receive(raw, { signed: true }))!;
  expect(alias).toMatchObject({
    state: "ignored", coveredBy: h.canceled._id, protectedDelivery: { kind: "alias", revision: 2 },
  });
  expect(alias.body).toBeUndefined();
  await h.receive(raw, { signed: true });
  expect(await h.state()).toEqual({ ...before, receipts: [...before.receipts, alias] });
  expect(await h.readObject()).toEqual(cursor);

  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "calvana_fixture_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
  vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
    expect(init.method).toBe("GET");
    expect(new URL(input).pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(h.restored);
  });
  const later = (await h.receive(h.restore))!;
  expect(later.state).toBe("pending");
  await h.t.action(internal.calvana.inbox.process, { id: later._id });
  const state = await h.state();
  expect(state.receipts.find((row) => row._id === later._id)).toMatchObject({ state: "applied", meetingId: h.meetingId });
  expect(state.meetings).toMatchObject([{ _id: h.meetingId, status: "scheduled" }]);
  expect(state.deals).toMatchObject([{ stage: "booked", outcome: "open" }]);
  const next = (await h.readObject())!;
  expect(next).toMatchObject({ applied: 3, observed: 3, linkedReview: cursor.linkedReview });
  expect(currentSlot(next)).toBe(true);
  // A normal later restore has its usual body retention and replay policy.
  await h.receive(h.restore);
  expect(await h.readObject()).toEqual(next);
  expect(await h.state()).toEqual(state);
  await expectCalvanaSettlements(h, state.deals[0], [
    { receipt: state.receipts.find((row) => row.baseline)! },
    { receipt: state.receipts.find((row) => row._id === later._id)!, kind: "restored" },
  ]);
});

it("compares a later linked review replay while its ordinary receipt still has a body", async () => {
  const h = await linkedReviewReplayFixture();
  const pending = (await h.receive(h.restore, { signed: true }))!;
  expect(pending.state).toBe("pending");
  await h.receive(h.restore, { signed: true });
  const before = await h.state();
  const changed = originalEnvelope(h.restore);
  changed.data.object.reschedule_count = 2;
  const raw = JSON.stringify(changed);
  await h.receive(raw, { signed: true });
  const conflict = (await h.readObject())!.linkedConflict;
  expect(conflict).toBeDefined();
  const after = await h.state();
  expect(after.receipts.find((r) => r._id === conflict)).toMatchObject({
    type: "booking.conflict", state: "held", protectedDelivery: { providerId: pending.eventId, revision: 3 },
  });
  expect(after.receipts.find((r) => r._id === pending._id)).toEqual(pending);
  expect(after.meetings).toEqual(before.meetings);
  await h.receive(raw, { signed: true });
  expect(await h.state()).toEqual(after);
});

it("quarantines a contradictory prior revision and deduplicates its linked review replay aliases", async () => {
  const h = await linkedReviewReplayFixture();
  const { receipts: originalReceipts, ...crm } = await h.state();
  const cursor = (await h.readObject())!;
  expect(currentSlot(cursor)).toBe(true);
  const event = originalEnvelope(h.original);
  event.id = "evt_linked_contradiction";
  event.data.object.reschedule_count = 1;
  const raw = JSON.stringify(event);
  const conflict = (await h.receive(raw, { signed: true }))!;
  expect(conflict).toMatchObject({
    type: "booking.conflict", state: "held", subjectId: booking.id, revision: -2,
    protectedDelivery: { kind: "conflict", providerId: event.id, revision: 1 },
  });
  expect(await open({ tenantId: h.tenantId, workspaceId }, `event:${event.id}`, conflict.body!)).toBe(raw);
  const heldCursor = (await h.readObject())!;
  expect(heldCursor).toEqual({ ...cursor, linkedConflict: conflict._id });
  expect(currentSlot(heldCursor)).toBe(false);

  await h.receive(raw, { signed: true });
  const repeated = JSON.stringify({ ...event, id: "evt_linked_conflict_alias" });
  const alias = (await h.receive(repeated, { signed: true }))!;
  expect(alias).toMatchObject({ state: "ignored", coveredBy: conflict._id, protectedDelivery: { kind: "alias" } });
  expect(alias.body).toBeUndefined();
  await h.receive(repeated, { signed: true });
  expect(await h.state()).toEqual({ ...crm, receipts: [...originalReceipts, conflict, alias] });
  expect(await h.readObject()).toEqual(heldCursor);
});

it.each(["from", "to"] as const)("quarantines a linked review replay reparented %s the reviewed booking", async (direction) => {
  const h = await linkedReviewReplayFixture();
  const other = { ...booking, id: "bkg_unrelated", submission_id: "sub_unrelated", prospect: {
    id: "pro_unrelated", email: "other@example.com", first_name: "Other",
  } };
  const ordinary = (await h.apply(delivery("booking.created", 10, other)))!;
  expect(ordinary).toMatchObject({ state: "applied", subjectId: other.id });
  const before = await h.state();
  const unrelated = await h.readObject(other.id);
  const event = originalEnvelope(h.original);
  if (direction === "from") event.data.object = other;
  else event.id = ordinary.eventId;
  await h.receive(JSON.stringify(event), { signed: true });
  const { receipts, ...crm } = await h.state();
  const { receipts: previous, ...beforeCrm } = before;
  expect(crm).toEqual(beforeCrm);
  const conflicts = receipts.filter((row) => row.type === "booking.conflict");
  expect(conflicts).toMatchObject([{
    subjectId: booking.id, state: "held", body: expect.any(String), protectedDelivery: { providerId: event.id, revision: 1 },
  }]);
  expect(await h.readObject()).toMatchObject({ linkedConflict: conflicts[0]._id });
  expect(await h.readObject(other.id)).toEqual(unrelated);
  expect(receipts.filter((row) => row._id !== conflicts[0]._id)).toEqual(previous);
});

it("blocks a stale failed worker and legacy actions after a linked review replay is quarantined", async () => {
  const h = await linkedReviewReplayFixture();
  const later = (await h.receive(h.restore, { signed: true }))!;
  const args = { id: later._id };
  const connection = { connectionId: h.connectionId, generation: 1 };
  for (let i = 0; i < 3; i++) await h.t.mutation(internal.calvana.inbox.failed, { ...args, connection });
  expect(await h.t.query(internal.calvana.inbox.pending, args)).toMatchObject({
    row: { _id: later._id, state: "pending", attempts: 3, body: expect.any(String) },
  });
  const ordinary = (await h.receive(delivery("booking.updated", 4)))!;
  for (let i = 0; i < 4; i++) await h.t.mutation(internal.calvana.inbox.failed, { id: ordinary._id, connection });
  const event = originalEnvelope(h.original);
  event.data.object.host = nextHost;
  await h.receive(JSON.stringify(event), { signed: true });
  const cursor = (await h.readObject())!;
  expect(cursor.linkedConflict).toEqual(expect.any(String));
  const before = await h.state();
  expect(before.receipts.find((row) => row._id === ordinary._id)).toMatchObject({ state: "held", body: expect.any(String) });

  // This worker read the pending row before the conflicting webhook arrived.
  await h.t.mutation(internal.calvana.inbox.failed, { ...args, connection });
  expect(await h.state()).toEqual(before);
  expect(await h.t.query(internal.calvana.inbox.pending, args)).toBeNull();
  await h.t.mutation(internal.calvana.inbox.commit, {
    ...args, raw: h.restore, generation: 1, verifiedBaselineAt: h.baselineAt,
  });
  for (const decision of ["retry", "dismiss"] as const) {
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: ordinary._id, decision })).rejects.toThrow();
  }
  expect(await h.state()).toEqual(before);
  expect(await h.readObject()).toEqual(cursor);
});

it.each(["same event ID", "different event ID", "reparented event ID"] as const)(
  "quarantines a divergent %s while the pre-activation original is still held",
  async (scenario) => {
    const h = await preActivationOriginal();
    const readObject = (id: string) => h.t.run((ctx) => objectState(ctx, h.tenantId, id));
    const cursor = await readObject(booking.id);
    expect(cursor).toMatchObject({ applied: -1, observed: h.update.revision });
    expect(cursor?.meetingId).toBeUndefined();
    const { receipts: originalReceipts, ...originalCrm } = await h.state();
    await h.receive(h.raw, { signed: true });
    expect(await h.state()).toEqual({ ...originalCrm, receipts: originalReceipts });

    const message = originalEnvelope(h.raw);
    if (scenario === "different event ID") {
      message.id = "evt_other_delivery";
      message.data.object.reschedule_count = 1;
    } else {
      message.data.object.host = nextHost;
      if (scenario === "reparented event ID") message.data.object.id = "bkg_unrelated_claim";
    }
    const raw = JSON.stringify(message);
    await h.receive(raw, { signed: true });
    const { receipts, ...crm } = await h.state();
    expect(crm).toEqual(originalCrm);
    const conflicts = receipts.filter((row) => row.type === "booking.conflict");
    expect(conflicts).toMatchObject([{
      state: "held", subjectId: booking.id, revision: -2,
      protectedDelivery: { providerId: message.id, revision: h.original.revision }, body: expect.any(String),
    }]);
    const [conflict] = conflicts;
    expect(receipts.filter((row) => row._id !== conflict._id)).toEqual(originalReceipts);
    if (scenario === "different event ID") expect(conflict.eventId).toBe(message.id);
    else expect(conflict.eventId).not.toBe(message.id);
    expect(await open({ tenantId: h.tenantId, workspaceId }, `event:${message.id}`, conflict.body!)).toBe(raw);
    expect(await readObject(booking.id)).toEqual(cursor);
    expect(await readObject("bkg_unrelated_claim")).toBeNull();

    await replayLog(h, h.raw, raw);
    await h.receive(raw, { signed: true });
    for (const row of [h.original, conflict]) {
      for (const decision of ["retry", "dismiss"] as const) {
        await expect(h.admin.mutation(api.calvana.inbox.review, {
          id: row._id, decision, setupVersion: row.proposal?.setupVersion,
        })).rejects.toThrow();
      }
    }
    await h.t.action(internal.calvana.inbox.process, { id: conflict._id });
    expect(await h.state()).toEqual({ ...crm, receipts });
    expect(await readObject(booking.id)).toEqual(cursor);
    expect(await readObject("bkg_unrelated_claim")).toBeNull();
  },
);

it("covers an equivalent alternate ID and quarantines its later divergent delivery before approval", async () => {
  const h = await preActivationOriginal();
  const message = originalEnvelope(h.raw);
  const providerId = "evt_alternate";
  const alias = {
    ...message,
    id: providerId,
    data: {
      ...message.data,
      object: { ...message.data.object, links: { join_url: "https://calvana.example/fixture/join" } },
    },
  };
  const covered = await h.receive(JSON.stringify(alias), { signed: true });
  expect(covered).toMatchObject({
    eventId: providerId, state: "ignored", coveredBy: h.original._id, subjectId: booking.id,
  });
  expect(covered?.body).toBeUndefined();

  const raw = JSON.stringify({ ...alias, data: { ...alias.data, object: { ...alias.data.object, host: nextHost } } });
  await h.receive(raw, { signed: true });
  const { receipts } = await h.state();
  expect(receipts.find((row) => row.eventId === h.original.eventId)).toEqual(h.original);
  expect(receipts.find((row) => row.eventId === providerId)).toEqual(covered);
  const conflicts = receipts.filter((row) => row.type === "booking.conflict");
  expect(conflicts).toMatchObject([{
    state: "held", subjectId: booking.id, revision: -2,
    protectedDelivery: { providerId, revision: h.original.revision }, body: expect.any(String),
  }]);
  expect(conflicts[0].eventId).not.toBe(providerId);
  expect(await open({ tenantId: h.tenantId, workspaceId }, `event:${providerId}`, conflicts[0].body!)).toBe(raw);
});

it("covers a pre-activation original’s repeated conflict at a previously unseen revision", async () => {
  const h = await preActivationOriginal();
  const event = originalEnvelope(delivery("booking.updated", h.update.revision + 1));
  event.id = h.original.eventId;
  await h.receive(JSON.stringify(event), { signed: true });
  const before = await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id));
  const conflict = (await h.state()).receipts.find((row) => row.type === "booking.conflict")!;
  expect(conflict).toMatchObject({ state: "held", revision: -2, subjectId: booking.id, body: expect.any(String) });
  event.id = "evt_fresh_conflict_replay";
  const repeat = await h.receive(JSON.stringify(event), { signed: true });
  expect(repeat).toMatchObject({ state: "ignored", coveredBy: conflict._id, protectedDelivery: { kind: "alias" } });
  expect(await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id))).toEqual(before);
  expect((await h.state()).receipts.filter((r) => r.type === "booking.conflict")).toEqual([conflict]);
});

it("quarantines a changed delivery while the pre-activation original is queued for its first processing", async () => {
  const h = await preActivationOriginal(false, { processOriginal: false });
  const message = originalEnvelope(h.raw);
  message.data.object.host = nextHost;
  await h.receive(JSON.stringify(message), { signed: true });
  const { receipts } = await h.state();
  expect(receipts.find((row) => row.eventId === h.original.eventId)).toEqual(h.original);
  expect(receipts.filter((row) => row.type === "booking.conflict")).toMatchObject([{
    state: "held", subjectId: booking.id, revision: -2,
    protectedDelivery: { providerId: h.original.eventId, revision: h.original.revision },
  }]);
  await h.t.action(internal.calvana.inbox.process, { id: h.original._id });
  const held = await h.t.run(({ db }) => db.get("calvanaReceipts", h.original._id));
  expect(held).toMatchObject({ state: "held", body: h.original.body });
  expect(held?.proposal).toBeUndefined();
  expect(held?.reason).toContain("invitation changed");
});

it("does not quarantine a reused ordinary event ID under an unrelated pre-activation original", async () => {
  const h = await preActivationOriginal();
  const other = originalEnvelope(h.raw);
  other.id = "evt_ordinary_unrelated";
  other.data.object.id = "bkg_ordinary_unrelated";
  await h.receive(JSON.stringify(other), { signed: true });
  const message = originalEnvelope(h.raw);
  message.id = other.id;
  // The canonical receipt is no longer a pending pre-activation original.
  const ordinary = (await h.state()).receipts.find(({ eventId }) => eventId === other.id)!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", ordinary._id, { state: "ignored", body: undefined }));
  const before = await h.state();
  await h.receive(JSON.stringify(message), { signed: true });
  expect(await h.state()).toEqual(before);
});

it("holds an unknown booking event at the original revision only for a valid raw booking subject", async () => {
  const h = await preActivationOriginal();
  const readObject = (id: string) => h.t.run((ctx) => objectState(ctx, h.tenantId, id));
  const cursor = await readObject(booking.id);
  const providerId = "evt_unknown_booking";
  const envelope = {
    ...originalEnvelope(h.raw),
    type: "booking.foo",
  };
  for (const [id, subject] of [
    ["evt_unknown_wrong_kind", { ...booking, object: "prospect" }],
    ["evt_unknown_wrong_prefix", { ...booking, id: "pro_wrong_prefix" }],
  ] as const) {
    await h.receive(JSON.stringify({ ...envelope, id, data: { ...envelope.data, object: subject } }), { signed: true });
  }
  const raw = JSON.stringify({ ...envelope, id: providerId });
  await h.receive(raw, { signed: true });
  const { receipts } = await h.state();
  const conflicts = receipts.filter((row) => row.type === "booking.conflict");
  expect(conflicts).toMatchObject([{
    eventId: providerId, state: "held", subjectId: booking.id, revision: -2,
    protectedDelivery: { providerId, revision: h.original.revision }, body: expect.any(String),
  }]);
  await h.t.action(internal.calvana.inbox.process, { id: conflicts[0]._id });
  expect((await h.state()).receipts).toEqual(receipts);
  expect(await open({ tenantId: h.tenantId, workspaceId }, `event:${providerId}`, conflicts[0].body!)).toBe(raw);
  expect(await readObject(booking.id)).toEqual(cursor);
  expect(await readObject("pro_wrong_prefix")).toBeNull();
});

it("preserves event log provenance for an identical pending pre-activation original", async () => {
  const h = await preActivationOriginal(false, { processOriginal: false });
  expect(h.original.fromLog).toBe(false);
  const same = await h.receive(h.raw);
  expect(same).toEqual({ ...h.original, fromLog: true });
});

it.each(["retry", "dismiss"] as const)("keeps ordinary held updates available to %s after a workspace change", async (decision) => {
  const h = await harness();
  const row = (await h.receive(delivery("booking.updated", 2)))!;
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaReceipts", row._id, { state: "held" });
    await db.patch("calvanaConnections", h.connectionId, { workspaceId: "wsp_other" });
  });
  await h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision });
  const saved = await h.t.run(({ db }) => db.get("calvanaReceipts", row._id));
  expect(saved?.state).toBe(decision === "retry" ? "pending" : "ignored");
});

it("keeps ordinary event ID deduplication for a live booking", async () => {
  const h = await harness();
  const raw = delivery("booking.created", 1);
  const row = (await h.receive(raw, { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: row._id });
  const before = await h.state();
  expect(before.receipts).toMatchObject([{ _id: row._id, state: "applied" }]);
  expect(before.meetings).toHaveLength(1);
  await h.receive(raw, { signed: true });
  const changed = originalEnvelope(raw);
  changed.data.object.host = nextHost;
  await h.receive(JSON.stringify(changed), { signed: true });
  expect(await h.state()).toEqual(before);
  const duplicate = await h.apply(delivery("booking.created", 2), { signed: true });
  expect(duplicate).toMatchObject({ state: "ignored", meetingId: before.meetings[0]._id });
  await expectCalvanaSettlements(h, before.deals[0], [{ receipt: before.receipts[0] }]);
});

const instagramAnswer = {
  question_id: "qst_instagram", question_text: "Instagram", type: "text",
  text: booking.prospect.email, value: booking.prospect.email, truncated: false,
};
const untrackedContactBooking = {
  ...booking,
  prospect: { ...booking.prospect, phone: "+17789559253" },
  channel: null, setter: null, booked_by: null, url_params: {},
  answers: [instagramAnswer],
};

async function contactAnswerHarness() {
  const h = await harness();
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", h.connectionId, {
      catalog: {
        ...conn.catalog, forms: [{ ...conn.catalog.forms[0], questions: [{
          id: instagramAnswer.question_id, text: instagramAnswer.question_text, type: "text",
          contact: "none", required: false, options: [],
        }] }],
      },
      mappings: {
        ...conn.mappings!, forms: [{ ...conn.mappings!.forms[0], handleQuestion: instagramAnswer.question_id }],
      },
    });
  });
  const importBooking = async (input: object = untrackedContactBooking) => {
    const row = (await h.receive(delivery("booking.created", 1, input), { signed: true }))!;
    await h.t.action(internal.calvana.inbox.process, { id: row._id });
    return h.state();
  };
  return { ...h, importBooking };
}

it("keeps an ordinary Calvana email-shaped Instagram answer as a form response only", async () => {
  const h = await contactAnswerHarness();
  const { prospect } = untrackedContactBooking;
  const { leads, meetings, deals, credits, receipts } = await h.importBooking();
  const [lead] = leads;
  const [meeting] = meetings;
  expect(leads).toMatchObject([{ email: prospect.email, phone: prospect.phone }]);
  expect(deals).toMatchObject([{ leadId: lead._id, stage: "booked" }]);
  expect(meetings).toMatchObject([{
    opportunityId: deals[0]._id, calvanaBookingId: booking.id,
    assignedCloserId: h.firstId, status: "scheduled", scheduledAt: Date.parse(booking.start_at),
  }]);
  expect(receipts).toMatchObject([{ state: "applied", meetingId: meeting._id }]);
  expect(credits.filter((credit) => credit.meetingId === meeting._id)).toMatchObject([{
    role: "closer", source: { kind: "booking_closer", userId: h.firstId },
  }]);
  const { responses, identifiers } = await h.t.run(async ({ db }) => ({
    responses: await db.query("meetingFormResponses")
      .withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id)).take(10),
    identifiers: await db.query("leadIdentifiers").take(10),
  }));
  expect(responses).toMatchObject([{
    questionLabelSnapshot: instagramAnswer.question_text, answerText: prospect.email,
  }]);
  for (const type of ["email", "phone"] as const) {
    expect(identifiers).toContainEqual(expect.objectContaining({
      leadId: lead._id, type, value: prospect[type], source: "calvana_booking",
      sourceMeetingId: meeting._id, confidence: "verified",
    }));
  }
  expect({ identifiers: identifiers.map(({ type }) => type).sort(), handles: lead.socialHandles }).toEqual({
    identifiers: ["email", "phone"], handles: undefined,
  });
});

it("preserves original letter case on an ordinary Calvana response without using it as Instagram", async () => {
  const h = await contactAnswerHarness();
  const email = "Jane@Example.com";
  const { leads, receipts } = await h.importBooking({
    ...untrackedContactBooking,
    prospect: { ...untrackedContactBooking.prospect, email },
    answers: [{ ...instagramAnswer, text: email, value: email }],
  });
  expect(receipts).toMatchObject([{ state: "applied" }]);
  expect(leads).toMatchObject([{ email: email.toLowerCase() }]);
  expect(leads[0].socialHandles).toBeUndefined();
  expect(await h.t.run(({ db }) => db.query("meetingFormResponses").take(2)))
    .toMatchObject([{ answerText: email }]);
});

it("keeps an existing ordinary Calvana person and their real Instagram when the form repeats their email", async () => {
  const h = await contactAnswerHarness();
  const { prospect } = untrackedContactBooking;
  const prior = await h.t.run(async ({ db }) => {
    const at = now - 10_000;
    const leadId = await db.insert("leads", {
      tenantId: h.tenantId, email: prospect.email, phone: prospect.phone, status: "active",
      socialHandles: [{ type: "instagram", handle: "existing.profile" }],
      firstSeenAt: at, updatedAt: at, lifecycleStage: "booked",
      lifecycleStageEnteredAt: { booked: at }, disposition: "open",
    });
    for (const type of ["email", "phone"] as const) {
      await db.insert("leadIdentifiers", {
        tenantId: h.tenantId, leadId, type, value: prospect[type], rawValue: prospect[type],
        source: "manual_entry", confidence: "verified", createdAt: at,
      });
    }
    return leadId;
  });
  const { leads, deals, receipts } = await h.importBooking();
  expect(receipts).toMatchObject([{ state: "applied" }]);
  expect(deals).toMatchObject([{ leadId: prior }]);
  expect(leads).toMatchObject([{ _id: prior, socialHandles: [{ type: "instagram", handle: "existing.profile" }] }]);
  const identifiers = await h.t.run(({ db }) => db.query("leadIdentifiers").take(10));
  expect(identifiers.map((r) => r.type).sort()).toEqual(["email", "phone"]);
});

it.each(["pending", "held"] as const)(
  "holds a later Calvana booking for the same person under different identifiers while the earlier split match is %s",
  async (earlierState) => {
    const h = await contactAnswerHarness();
    const emailQuestion = { id: "qst_email", text: "Email", type: "email", contact: "email" } as const;
    await h.t.run(async ({ db }) => {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const [form] = conn.catalog.forms;
      await db.patch("calvanaConnections", conn._id, {
        catalog: {
          ...conn.catalog,
          forms: [{ ...form, questions: [...form.questions, { ...emailQuestion, required: true, options: [] }] }],
        },
      });
    });
    await h.saveMappings();
    const approvedAt = Date.now();
    const seedPerson = (email: string, handle?: string) => h.t.run((ctx) => resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email, socialHandle: handle ? { platform: "instagram", handle } : undefined,
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - 10_000,
      initialLifecycle: { stage: "qualified", at: now - 10_000 },
    }));
    await seedPerson(booking.prospect.email);
    await seedPerson("profile-owner@example.org", "profile.previous");
    await seedPerson("profile-owner@example.org", "profile.current");
    const unrelatedOwner = await seedPerson("other-owner@example.net", "other.profile");

    const receive = async (revision: number, key: string, email: string, handle: string) => {
      const bookedAt = iso(approvedAt + revision * 1_000);
      const raw = JSON.stringify({
        ...originalEnvelope(delivery("booking.created", revision, {
          ...untrackedContactBooking, ...slot(revision * 24),
          id: "bkg_" + key, submission_id: "sub_" + key, booked_at: bookedAt, updated_at: bookedAt,
          prospect: { id: "pro_" + key, email },
          answers: [
            {
              question_id: emailQuestion.id, question_text: emailQuestion.text, type: emailQuestion.type,
              value: email, text: email, truncated: false,
            },
            { ...instagramAnswer, value: handle, text: handle },
          ],
        })),
        timestamp: bookedAt,
        actor: { type: "prospect" },
      });
      return (await h.receive(raw, { signed: true }))!;
    };
    const process = (id: Id<"calvanaReceipts">) => h.t.action(internal.calvana.inbox.process, { id });
    const readReceipt = (id: Id<"calvanaReceipts">) => h.t.run(({ db }) => db.get("calvanaReceipts", id));

    vi.setSystemTime(approvedAt + 10_000);
    const earlier = await receive(1, "split_match", booking.prospect.email, "@profile.previous");
    const expectSplitHold = async () => {
      expect(await readReceipt(earlier._id)).toMatchObject({
        state: "held", reason: "The submitted identifiers match different people.", body: earlier.body,
      });
    };
    if (earlierState === "held") {
      await process(earlier._id);
      await expectSplitHold();
    }
    vi.setSystemTime(Date.now() + 1_000);
    const later = await receive(2, "same_person", "new-address@example.org", "@profile.current");
    expect(later).toMatchObject({ state: "pending", identityKey: expect.any(String) });
    expect(earlier.identityKey).toEqual(expect.any(String));
    expect(later.identityKey).not.toBe(earlier.identityKey);
    expect(later.occurredAt).toBeGreaterThan(earlier.occurredAt);
    expect(later.receivedAt).toBeGreaterThan(earlier.receivedAt);

    const readEvidence = () => h.t.run(async (ctx) => ({
      earlierInvitation: await objectState(ctx, h.tenantId, earlier.subjectId),
      identifiers: await ctx.db.query("leadIdentifiers").take(20),
      responses: await ctx.db.query("meetingFormResponses").take(20),
      activity: await ctx.db.query("domainEvents").take(20),
      reviews: await ctx.db.query("bookingReviews").take(20),
    }));
    const before = await h.state();
    const evidence = await readEvidence();
    expect(before.receipts[0]).toMatchObject({ _id: earlier._id, state: earlierState, body: earlier.body });

    await process(later._id);
    expect(await h.state()).toEqual({
      ...before,
      receipts: [
        before.receipts[0],
        expect.objectContaining({
          _id: later._id, state: "held", body: later.body,
          reason: "An earlier Calvana booking needs a contact review. Retry this booking after the review.",
        }),
      ],
    });
    expect(await readEvidence()).toEqual(evidence);

    const unrelated = await receive(3, "unrelated", "other-address@example.net", "@other.profile");
    await process(unrelated._id);
    const { meetings, deals, receipts } = await h.state();
    expect(meetings).toMatchObject([{ calvanaBookingId: unrelated.subjectId }]);
    expect(deals).toMatchObject([{ _id: meetings[0].opportunityId, leadId: unrelatedOwner.leadId }]);
    expect(receipts[2]).toMatchObject({ _id: unrelated._id, state: "applied", meetingId: meetings[0]._id });
    expect(receipts[0]).toEqual(before.receipts[0]);

    if (earlierState === "pending") {
      await process(earlier._id);
      await expectSplitHold();
    }
  },
);

it.each([
  { scenario: "genuine Instagram", answer: { text: "@Jane.Social", value: "@Jane.Social" }, handle: "jane.social" },
  { scenario: "raw case mismatch", answer: { text: booking.prospect.email.toUpperCase() } },
  { scenario: "raw padding mismatch", answer: { value: ` ${booking.prospect.email} ` } },
  { scenario: "tracked link", tracking: { url_params: booking.url_params }, dmCredit: true },
  { scenario: "channel-only tracked link", tracking: { channel: "partner" } },
  { scenario: "setter", tracking: { setter: { id: "mem_setter" } } },
  { scenario: "staff booking", tracking: { booked_by: { id: "mem_staff" } } },
  { scenario: "unrecognized tracking parameter", tracking: { url_params: { via: "partner" } } },
])("keeps ordinary Calvana Instagram handling for $scenario", async ({ answer, handle, tracking, dmCredit }) => {
  const h = await contactAnswerHarness();
  const expectedHandle = handle ?? booking.prospect.email;
  const { leads, credits, receipts } = await h.importBooking({
    ...untrackedContactBooking, ...tracking, answers: [{ ...instagramAnswer, ...answer }],
  });
  expect(receipts).toMatchObject([{ state: "applied" }]);
  expect(leads).toMatchObject([{ socialHandles: [{ type: "instagram", handle: expectedHandle }] }]);
  expect(await h.t.run(({ db }) => db.query("leadIdentifiers").take(10))).toContainEqual(expect.objectContaining({
    leadId: leads[0]._id, type: "instagram", value: expectedHandle, source: "calvana_booking",
  }));
  if (dmCredit) {
    expect(credits.filter((credit) => credit.source.kind === "booking_utm").map((credit) => credit.role).sort())
      .toEqual(["dm_closer", "dm_team"]);
  }
});

it.each([false, true])("keeps ordinary Calvana Instagram handling for independent Slack qualification (enriched: %s)", async (enriched) => {
  const h = await contactAnswerHarness();
  const { prospect } = untrackedContactBooking;
  const submittedAt = now - 60_000;
  const installationId = await h.t.run(({ db }) => db.insert("slackInstallations", {
    tenantId: h.tenantId, teamId: "T1", teamName: "Test", isEnterpriseInstall: false, appId: "A1",
    botUserId: "B1", botAccessToken: "fixture", scopes: [], installedByWorkosUserId: "user_admin",
    installedAt: submittedAt - 1000, tokenExpiresAt: 0, refreshToken: "fixture", status: "active",
  }));
  const receivedAt = Date.now();
  vi.setSystemTime(submittedAt);
  const qualified = await h.t.mutation(internal.slack.createQualifiedLead.create, {
    tenantId: h.tenantId, installationId, fullName: "Jane", handle: "@jane.social",
    country: "Honduras", leadType: "pt", qualifiedBy: { slackUserId: "U1", slackTeamId: "T1", submittedAt },
  });
  vi.setSystemTime(receivedAt);
  if (qualified.kind !== "created") throw new Error("Expected a new qualified deal");
  const { opportunityId, leadId } = qualified;
  await h.t.run(async ({ db }) => {
    await db.patch("leads", leadId, { email: prospect.email, phone: prospect.phone });
    for (const type of ["email", "phone"] as const) {
      await db.insert("leadIdentifiers", {
        tenantId: h.tenantId, leadId, type, value: prospect[type], rawValue: prospect[type],
        source: "manual_entry", confidence: "verified", createdAt: submittedAt,
      });
    }
  });
  const result = enriched ? await changedContactAnswer(h, now) : await h.importBooking();
  const { leads, deals, meetings, credits, receipts } = result;
  expect(receipts).toMatchObject([{ state: "applied" }]);
  expect(deals).toMatchObject([{ _id: opportunityId, leadId, stage: "booked", source: "slack_qualified" }]);
  expect(meetings).toMatchObject([{ opportunityId, calvanaBookingId: booking.id }]);
  expect(credits.map(({ role }) => role).sort()).toEqual(["closer", "setter"]);
  expect(leads).toMatchObject([{ socialHandles: [
    { type: "instagram", handle: "jane.social" }, { type: "instagram", handle: prospect.email },
  ] }]);
  expect(await h.t.run(({ db }) => db.query("leadIdentifiers").take(10))).toContainEqual(expect.objectContaining({
    leadId, type: "instagram", value: prospect.email, source: "calvana_booking",
  }));
});

it.each([false, true])("holds an ordinary Calvana email-shaped Instagram identity match (known contacts: %s)", async (knownContacts) => {
  const h = await contactAnswerHarness();
  const { prospect } = untrackedContactBooking;
  await h.t.run(async ({ db }) => {
    const at = now - 10_000;
    const base = {
      tenantId: h.tenantId, status: "active" as const, firstSeenAt: at, updatedAt: at,
      lifecycleStage: "qualified" as const, lifecycleStageEnteredAt: { qualified: at }, disposition: "open" as const,
    };
    const otherLead = await db.insert("leads", { ...base, email: "other@example.org", fullName: "Other Person" });
    await db.insert("leadIdentifiers", {
      tenantId: h.tenantId, leadId: otherLead, type: "instagram", value: prospect.email, rawValue: prospect.email,
      source: "manual_entry", confidence: "verified", createdAt: at,
    });
    if (knownContacts) {
      const leadId = await db.insert("leads", { ...base, email: prospect.email, phone: prospect.phone });
      for (const type of ["email", "phone"] as const) {
        await db.insert("leadIdentifiers", {
          tenantId: h.tenantId, leadId, type, value: prospect[type], rawValue: prospect[type],
          source: "manual_entry", confidence: "verified", createdAt: at,
        });
      }
    }
  });
  const related = () => h.t.run(async ({ db }) => ({
    identifiers: await db.query("leadIdentifiers").take(10),
    responses: await db.query("meetingFormResponses").take(10),
    events: await db.query("domainEvents").take(10),
  }));
  const { receipts: _, ...before } = await h.state();
  const initialRelated = await related();
  const { receipts, ...after } = await h.importBooking();
  expect(receipts).toMatchObject([{ state: "held" }]);
  expect(receipts[0].meetingId).toBeUndefined();
  expect(after).toEqual(before);
  expect(await related()).toEqual(initialRelated);
  expect(receipts[0].reason).toMatch(/independent email and phone/);
  await expectProtectedContact(h, receipts[0]._id);
});

async function changedContactAnswer(h: Awaited<ReturnType<typeof contactAnswerHarness>>, bookedAt: number) {
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "fixture_calvana_booking_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
  const other = { question_id: "qst_goal", type: "long_text", question_text: "Goal" };
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
    object: "submission", id: booking.submission_id, booking_id: booking.id, form: booking.form, prospect: untrackedContactBooking.prospect,
    answers: [{ ...instagramAnswer, value: "another.value" }, { ...other, text: "Full", value: "Full", truncated: false }],
  })));
  return h.importBooking({
    ...untrackedContactBooking, booked_at: iso(bookedAt),
    answers: [instagramAnswer, { ...other, text: "Part", value: "Part", truncated: true }],
  });
}

it("keeps an earlier ordinary Calvana creation with an Instagram discrepancy in historical review", async () => {
  const h = await contactAnswerHarness();
  const later = { ...untrackedContactBooking, id: "bkg_later", submission_id: "sub_later",
    booked_at: iso(now + 10_000), updated_at: iso(now + 10_000), ...slot(48) };
  const raw = delivery("booking.created", 11, later);
  const applied = await h.apply(raw);
  expect(applied?.state).toBe("applied");
  const before = await h.state();
  const after = await changedContactAnswer(h, now);
  const earlier = after.receipts.find((row) => row.subjectId === booking.id);
  expect(earlier).toMatchObject({
    state: "held", reason: expect.stringContaining("A later booking has already been recorded"),
    proposal: { requiresOwner: false, after: Date.parse(booking.start_at) },
  });
  expect(earlier?.identityKey).toBeUndefined();
  expect(after.leads).toEqual(before.leads);
  expect(after.deals).toEqual(before.deals);
  expect(after.meetings).toEqual(before.meetings);
  expect(after.credits).toEqual(before.credits);
});

it("routes a pre-activation Calvana Instagram discrepancy to historical review before checking the answer", async () => {
  const h = await contactAnswerHarness();
  const { receipts, leads, meetings } = await changedContactAnswer(h, now - 5_000);
  expect(receipts).toMatchObject([{
    state: "held", reason: expect.stringContaining("outside the active booking window"),
    proposal: { requiresOwner: false, after: Date.parse(booking.start_at) },
  }]);
  expect(receipts[0].identityKey).toBeUndefined();
  expect([leads, meetings]).toEqual([[], []]);
});

it.each([
  { scenario: "same answer", retained: instagramAnswer, completed: instagramAnswer, state: "applied" },
  { scenario: "removed", retained: instagramAnswer, completed: undefined, state: "held" },
  { scenario: "added", retained: undefined, completed: instagramAnswer, state: "held" },
  {
    scenario: "changed full value", retained: instagramAnswer,
    completed: { ...instagramAnswer, value: "jane.social" }, state: "held",
  },
  {
    scenario: "changed retained text", retained: { ...instagramAnswer, text: "jane.social" },
    completed: instagramAnswer, state: "held",
  },
])("compares the ordinary Calvana Instagram answer after completing another question ($scenario)", async ({ retained, completed, state }) => {
  const h = await contactAnswerHarness();
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "fixture_calvana_booking_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
  const goal = { question_id: "qst_goal", question_text: "Goal", type: "long_text" };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
    object: "submission", id: booking.submission_id, booking_id: booking.id,
    form: booking.form, prospect: untrackedContactBooking.prospect,
    answers: [...(completed ? [completed] : []), { ...goal, text: "Full answer", value: "Full answer", truncated: false }],
  }));
  vi.stubGlobal("fetch", fetch);
  const { leads, deals, meetings, credits, receipts } = await h.importBooking({
    ...untrackedContactBooking,
    answers: [...(retained ? [retained] : []), { ...goal, text: "Partial", value: "Partial", truncated: true }],
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.calvana.com/v1/submissions/${booking.submission_id}`,
    expect.objectContaining({ method: "GET" }),
  );
  expect(receipts).toMatchObject([{ state }]);
  const identifiers = await h.t.run(({ db }) => db.query("leadIdentifiers").take(10));
  const responses = await h.t.run(({ db }) => db.query("meetingFormResponses").take(10));
  if (state === "held") {
    expect({ leads, deals, meetings, credits, responses, identifiers }).toEqual({
      leads: [], deals: [], meetings: [], credits: [], responses: [], identifiers: [],
    });
    const id = receipts[0]._id;
    expect(receipts[0].proposal).toBeUndefined();
    await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
    await h.t.action(internal.calvana.inbox.process, { id });
    const again = await h.state();
    expect(again.receipts).toMatchObject([{
      _id: id, state: "held", body: receipts[0].body, reason: receipts[0].reason, reviewedBy: expect.any(String),
    }]);
    expect([again.leads, again.meetings, again.credits, again.deals]).toEqual([[], [], [], []]);
  } else {
    expect(leads[0].socialHandles).toBeUndefined();
    expect(identifiers.map(({ type }) => type).sort()).toEqual(["email", "phone"]);
    expect(responses).toMatchObject([
      { questionLabelSnapshot: instagramAnswer.question_text, answerText: booking.prospect.email },
      { questionLabelSnapshot: goal.question_text, answerText: "Full answer" },
    ]);
  }
});

it("protects an existing person when the booking is stamped exactly at the first switch", async () => {
  const h = await preActivationOriginal(true);
  expect(h.original.occurredAt).toBe(h.startedAt);
  for (const decision of ["retry", "dismiss"] as const) {
    await expect(h.admin.mutation(api.calvana.inbox.review, {
      id: h.original._id, decision, setupVersion: h.setupVersion,
    })).rejects.toThrow(/person/i);
  }
});

it.each([
  ["known.person", "different.person", "held"],
  ["different.person", "known.person", "held"],
  ["different.person", "different.person", "applied"],
] as const)("checks both retained and completed Instagram answers (%s to %s)", async (retained, completed, state) => {
  const h = await preActivationOriginal();
  const [lead] = (await h.state()).leads;
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", h.connectionId, { mappings: {
      ...conn.mappings!, forms: [{ ...conn.mappings!.forms[0], handleQuestion: "qst_handle" }],
    } });
    await db.insert("leadIdentifiers", {
      tenantId: h.tenantId, leadId: lead._id, type: "instagram", value: "known.person", rawValue: "known.person",
      source: "manual_entry", confidence: "verified", createdAt: now - 1,
    });
  });
  const raw = (value: string, truncated: boolean) => delivery("booking.created", 3, {
    ...booking, id: "bkg_enriched", submission_id: "sub_enriched",
    prospect: { id: "pro_enriched", email: "enriched@example.org", first_name: "Separate" },
    answers: [
      { question_id: "qst_handle", question_text: "Instagram", type: "text", value },
      { question_id: "qst_goals", question_text: "Goals", type: "long_text", value: "Goals", truncated },
    ],
  });
  const row = (await h.apply(raw(retained, true)))!;
  expect(row).toMatchObject({ state: "held", proposal: { setupVersion: h.setupVersion } });
  // Skip does not fetch the full answers. Even a new-looking handle may
  // become an existing match when the retry reads the current submission.
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id: row._id, decision: "dismiss",
  })).rejects.toThrow(/person/i);
  const { receipts: _, ...before } = await h.state();
  // A pre-deploy Retry was queued before completeAnswers fetched the full submission.
  await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, {
    state: "pending", reviewedBy: h.adminId, reviewedAt: Date.now(), reason: undefined,
  }));
  await h.t.mutation(internal.calvana.inbox.commit, { id: row._id, generation: 1, raw: raw(completed, false) });
  const { receipts, ...after } = await h.state();
  expect(receipts.find((r) => r._id === row._id)?.state).toBe(state);
  if (state === "held") {
    expect(after).toEqual(before);
    await expect(h.admin.mutation(api.calvana.inbox.review, {
      id: row._id, decision: "dismiss",
    })).rejects.toThrow(/person/i);
    expect((await h.state()).receipts.find((r) => r._id === row._id)?.body).toBe(row.body);
  }
});

it.each([
  ["original", "retry"],
  ["original", "dismiss"],
  ["snapshot", "retry"],
  ["snapshot", "dismiss"],
] as const)("blocks generic review of the protected %s via %s", async (source, decision) => {
  const h = await preActivationOriginal();
  const row = h[source];
  const before = await h.state();
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id: row._id, decision, setupVersion: row.proposal?.setupVersion,
  })).rejects.toThrow();
  expect(await h.state()).toEqual(before);
});

it.each(["original", "snapshot"] as const)(
  "rolls back a generic review batch that includes the protected %s",
  async (source) => {
    const h = await preActivationOriginal();
    vi.setSystemTime(Date.parse(booking.end_at) + 2 * 86_400_000);
    const unrelated = (await h.observe({
      ...booking,
      id: "bkg_unrelated_snapshot",
      prospect: { id: "pro_unrelated_snapshot", email: "unrelated@example.org", first_name: "New" },
    }))!;
    const before = await h.state();
    await expect(h.admin.mutation(api.calvana.inbox.dismissHistory, {
      ids: [unrelated, h[source]._id],
    })).rejects.toThrow();
    expect(await h.state()).toEqual(before);
    expect(await h.admin.mutation(api.calvana.inbox.dismissHistory, { ids: [unrelated] })).toBe(1);
  },
);

it.each(["with the same setup version", "after switching back to Calendly"] as const)(
  "rechecks a queued generic review %s before writing CRM state",
  async (scenario) => {
    const h = await preActivationOriginal();
    const { _id: id } = h.original;
    const readRelated = () => h.t.run(async ({ db }) => ({
      identifiers: await db.query("leadIdentifiers").take(20),
      booking: await db.query("calvanaObjects")
        .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", h.tenantId).eq("subjectId", booking.id))
        .unique(),
    }));
    const related = await readRelated();
    const before = await h.state();
    expect(before.leads).toMatchObject([{ email: booking.prospect.email }]);
    expect(before.meetings).toHaveLength(1);
    expect(before.deals).toHaveLength(1);
    expect(before.credits.length).toBeGreaterThan(0);
    expect(related.identifiers).toContainEqual(expect.objectContaining({ type: "email", value: booking.prospect.email }));
    expect(related.booking).toMatchObject({ applied: -1, observed: h.update.revision });
    expect(related.booking?.meetingId).toBeUndefined();
    // Reproduce a generic Retry queued by the previous build.
    await h.t.run(({ db }) => db.patch("calvanaReceipts", id, {
      state: "pending", reviewedBy: h.adminId, reviewedAt: Date.now(), attempts: 0, reason: undefined,
    }));
    if (scenario === "after switching back to Calendly") {
      vi.setSystemTime(Date.now() + 1_000);
      expect(await h.select("calendly", h.setupVersion)).toBe(h.setupVersion + 1);
    }
    await h.t.action(internal.calvana.inbox.process, { id });
    const { receipts, ...crm } = await h.state();
    const { receipts: priorReceipts, ...priorCrm } = before;
    expect(crm).toEqual(priorCrm);
    expect(await readRelated()).toEqual(related);
    const held = receipts.find((row) => row._id === id);
    expect(held?.state).toBe("held");
    expect(held?.body).toBe(h.original.body);
    expect(held?.proposal).toEqual(h.original.proposal);
    expect(held?.meetingId).toBeUndefined();
    const check = await h.admin.action(api.calvana.appointmentReview.details, { id });
    expect(check.reviewPerson).toBe(scenario !== "after switching back to Calendly");
    if (!check.reviewPerson) expect(check.stale).toMatch(/person/i);
    expect(receipts.filter((row) => row._id !== id)).toEqual(priorReceipts.filter((row) => row._id !== id));
  },
);

it("keeps generic review for an unmatched older original and normal ingestion for a live match", async () => {
  const h = await preActivationOriginal();
  const unmatched = (await h.apply(delivery("booking.created", 3, {
    ...booking,
    id: "bkg_unmatched",
    submission_id: "sub_unmatched",
    prospect: { id: "pro_unmatched", email: "new@example.org", first_name: "New" },
  })))!;
  expect(unmatched.state).toBe("held");
  await h.admin.mutation(api.calvana.inbox.review, {
    id: unmatched._id, decision: "retry", setupVersion: unmatched.proposal?.setupVersion,
  });
  await h.t.action(internal.calvana.inbox.process, { id: unmatched._id });
  vi.setSystemTime(h.startedAt + 2_000);
  const live = (await h.receive(delivery("booking.created", 101, {
    ...booking, id: "bkg_live_match", submission_id: "sub_live_match",
    booked_at: iso(h.startedAt + 1), updated_at: iso(h.startedAt + 1),
  }), { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: live._id });
  const { deals, leads, meetings, receipts } = await h.state();
  expect(receipts.find((row) => row._id === unmatched._id)?.state).toBe("applied");
  expect(receipts.find((row) => row._id === live._id)?.state).toBe("applied");
  expect(receipts.find((row) => row._id === h.original._id)).toEqual(h.original);
  expect(leads).toHaveLength(2);
  expect(meetings.map((meeting) => meeting.calvanaBookingId)).toEqual([undefined, "bkg_unmatched", "bkg_live_match"]);
  expect(deals.find((deal) => deal._id === meetings[2].opportunityId)?.leadId)
    .toBe(leads.find((lead) => lead.email === booking.prospect.email)?._id);
});

it("stores intentional Direct calls without a program and keeps their snapshot when moved after a remap", async () => {
  const h = await harness({ direct: true });
  await h.t.run(({ db }) => db.patch("tenantPrograms", h.programId, { linkCode: "blue" }));
  const original = delivery("booking.created", 1, {
    ...booking,
    url_params: { ...booking.url_params, utm_content: "blue" },
  });
  expect(await h.apply(original)).toMatchObject({ state: "applied" });
  await h.apply(original);
  const before = await h.state();
  expect(before.meetings).toHaveLength(1);
  expect(before.deals).toHaveLength(1);
  const [first] = before.meetings;
  expect(first).toMatchObject({
    assignedCloserId: h.firstId,
    bookingProgramMappingStatus: "direct",
    utmParams: { ...booking.url_params, utm_content: "blue" },
    attributionResolution: "mapped",
  });
  expect(first.bookingProgramId).toBeUndefined();
  expect(first.bookingProgramName).toBeUndefined();
  expect(before.deals[0].firstBookingProgramMappingStatus).toBe("direct");
  expect(before.deals[0].firstBookingProgramId).toBeUndefined();
  expect(before.deals[0].firstBookingProgramName).toBeUndefined();

  await h.t.run(async ({ db }) => {
    const c = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", c._id, {
      mappings: {
        ...c.mappings!,
        calendars: [{ calendarId: "cal_blue", programId: h.programId }],
        hosts: [
          { memberId: host.id, userId: h.secondId },
          { memberId: nextHost.id, userId: h.firstId },
        ],
      },
    });
  });
  const move = delivery("booking.rescheduled", 2, { ...booking, ...slot(8) }, slot(24));
  expect(await h.apply(move)).toMatchObject({ state: "applied" });
  const after = await h.state();
  expect(after.meetings).toMatchObject([
    { _id: first._id, status: "canceled", bookingProgramMappingStatus: "direct" },
    {
      status: "scheduled",
      rescheduledFromMeetingId: first._id,
      opportunityId: first.opportunityId,
      assignedCloserId: first.assignedCloserId,
      bookingProgramMappingStatus: "direct",
    },
  ]);
  expect(after.meetings[1].bookingProgramId).toBeUndefined();
  expect(after.meetings[1].bookingProgramName).toBeUndefined();
  expect(after.deals).toMatchObject([
    { _id: first.opportunityId, firstBookingProgramMappingStatus: "direct" },
  ]);
  expect(after.deals[0].firstBookingProgramId).toBeUndefined();
  expect(after.deals[0].firstBookingProgramName).toBeUndefined();
  const utmCredits = after.credits.filter((c) => c.source.kind === "booking_utm");
  expect(utmCredits.map((c) => c.role).sort()).toEqual(["dm_closer", "dm_team"]);
  expect(utmCredits.map((c) => c.meetingId)).toEqual([first._id, first._id]);
});

it.each([
  { original: "Direct", direct: true, proposal: "Blue" },
  { original: "fixed", direct: false, proposal: "Direct · unassigned" },
])("holds a delayed booking after its $original calendar is remapped", async ({ direct, proposal }) => {
  const h = await harness({ direct, singleHost: true });
  await h.saveMappings();
  const bookedAt = Date.now() + 1000;
  vi.setSystemTime(bookedAt + 1000);
  const version = await h.saveMappings(direct ? h.programId : null);
  vi.setSystemTime(Date.now() + 2000);

  const raw = delivery("booking.created", 103, { ...booking, booked_at: iso(bookedAt) });
  const receipt = (await h.receive(raw, { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });

  await expectRouteReview(h, receipt._id, version, proposal);
});

it("shows both the signed host and the Magnus closer who receives a delayed Direct call", async () => {
  const h = await harness({ direct: true });
  const expectedVersion = await h.saveMappings();
  const bookedAt = Date.now() + 1000;
  vi.setSystemTime(bookedAt + 1000);
  const conn = await h.t.run(async ({ db }) => {
    await db.patch("users", h.secondId, { fullName: "Jo Closer" });
    return (await db.get("calvanaConnections", h.connectionId))!;
  });
  const setupVersion = await h.admin.mutation(api.calvana.settings.saveMappings, {
    checkedAt: conn.checkedAt,
    expectedVersion,
    mappings: { ...conn.mappings!, hosts: [{ memberId: host.id, userId: h.secondId }] },
  });
  const receipt = (await h.apply(delivery("booking.created", 103, {
    ...booking, booked_at: iso(bookedAt), host: { ...host, name: "Sam at booking" },
  })))!;
  const { held } = await h.admin.query(api.calvana.settings.status, {});
  expect(held).toMatchObject([{ id: receipt._id, proposal: {
    afterHost: "Sam at booking", afterCloser: "Jo Closer", setupVersion,
  } }]);
  await h.admin.mutation(api.calvana.inbox.review, { id: receipt._id, decision: "retry", setupVersion });
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
  expect((await h.state()).meetings).toMatchObject([{ assignedCloserId: h.secondId }]);
});

it("requires review of a renewed Direct proposal even if it matches the original again", async () => {
  const h = await harness({ direct: true });
  await h.saveMappings();
  const bookedAt = Date.now() + 1000;
  vi.setSystemTime(bookedAt + 1000);
  const first = await h.saveMappings(h.programId);
  const raw = delivery("booking.created", 103, { ...booking, booked_at: iso(bookedAt) });
  const receipt = (await h.apply(raw))!;
  const id = receipt._id;
  await expectRouteReview(h, id, first, "Blue");

  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry", setupVersion: first });
  vi.setSystemTime(bookedAt + 2000);
  const second = await h.saveMappings(null);
  await h.t.action(internal.calvana.inbox.process, { id });
  await expectRouteReview(h, id, second, "Direct · unassigned");
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id, decision: "retry", setupVersion: first,
  })).rejects.toThrow(/booking details changed/i);
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry", setupVersion: second });
  await h.t.action(internal.calvana.inbox.process, { id });
  expect((await h.state()).meetings).toMatchObject([{ bookingProgramMappingStatus: "direct" }]);
});

it("withdraws approval when a mapped Direct calendar outside the selected forms changes hosts", async () => {
  const h = await harness({ direct: true });
  const { catalog, generation } = await h.t.run(async ({ db }) => {
    const c = (await db.get("calvanaConnections", h.connectionId))!;
    const spare = { ...c.catalog.calendars[0], id: "cal_spare", name: "Direct" };
    const catalog = { ...c.catalog, calendars: [...c.catalog.calendars, spare] };
    await db.patch("calvanaConnections", c._id, {
      catalog,
      mappings: {
        ...c.mappings!,
        calendars: [...c.mappings!.calendars, { calendarId: spare.id, programId: null }],
      },
    });
    return { catalog, generation: c.generation };
  });
  await h.saveMappings();
  vi.setSystemTime(Date.now() + 1000);
  await h.t.mutation(internal.calvana.connections.updateCatalog, {
    tenantId: h.tenantId, generation, checkedAt: Date.now(),
    catalog: {
      ...catalog,
      calendars: catalog.calendars.map((c) => c.id === "cal_spare" ? { ...c, hosts: [nextHost.id] } : c),
    },
  });
  expect((await h.admin.query(api.calvana.settings.status, {})).calvana?.ready).toBe(false);
  const raw = delivery("booking.created", 102, {
    ...booking, calendar: { id: "cal_spare" }, host: nextHost, form: undefined,
    submission_id: undefined, booked_at: iso(Date.now()),
  });
  const receipt = (await h.receive(raw, { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
  const { receipts, meetings } = await h.state();
  expect(meetings).toHaveLength(0);
  expect(receipts[0]).toMatchObject({ state: "held", reason: expect.stringMatching(/original Calvana route/) });
  expect(receipts[0].identityKey).toBeUndefined();
});

it("a retired Direct host cannot block the same person’s next valid booking", async () => {
  const h = await harness({ direct: true });
  await h.saveMappings();
  const bookedAt = Date.now() + 1000;
  vi.setSystemTime(bookedAt + 1000);
  const { catalog, generation } = (await h.t.run(({ db }) => db.get("calvanaConnections", h.connectionId)))!;
  await h.t.mutation(internal.calvana.connections.updateCatalog, {
    tenantId: h.tenantId, generation, checkedAt: Date.now(),
    catalog: { ...catalog, calendars: catalog.calendars.map((c) => ({ ...c, hosts: [nextHost.id] })) },
  });
  const version = await h.saveMappings();
  const old = await h.apply(delivery("booking.created", 103, { ...booking, booked_at: iso(bookedAt) }));
  await expectRouteReview(h, old!._id, version, "Direct · unassigned");
  expect(old?.identityKey).toBeUndefined();
  vi.setSystemTime(bookedAt + 3000);
  const current = await h.apply(delivery("booking.created", 104, {
    ...booking, id: "bkg_after_retirement", submission_id: "sub_after_retirement",
    host: nextHost, booked_at: iso(Date.now()),
  }));
  expect(current?.state).toBe("applied");
  expect((await h.state()).meetings).toMatchObject([{ assignedCloserId: h.secondId }]);
});

it.each([false, true])(
  "holds a first delivery booked during catalog drift after reapproving identical routes (intervening approval: %s)",
  async (interveningApproval) => {
    const h = await harness({ direct: true });
    await h.saveMappings();
    const { catalog, generation } = (await h.t.run(({ db }) => db.get("calvanaConnections", h.connectionId)))!;
    const scope = { tenantId: h.tenantId, generation };
    const lastGood = Date.now() + 2000;
    vi.setSystemTime(lastGood);
    await h.t.mutation(internal.calvana.connections.updateCatalog, { ...scope, checkedAt: lastGood, catalog });
    const bookedAt = lastGood + 1000;
    if (interveningApproval) {
      vi.setSystemTime(bookedAt + 500);
      await h.saveMappings();
    }

    vi.setSystemTime(lastGood + 2000);
    await h.t.mutation(internal.calvana.connections.updateCatalog, {
      ...scope,
      checkedAt: Date.now(),
      error: "configuration_changed",
    });
    vi.setSystemTime(lastGood + 3000);
    await h.t.mutation(internal.calvana.connections.updateCatalog, {
      ...scope,
      checkedAt: Date.now(),
      catalog: { ...catalog, forms: catalog.forms.map((form) => ({ ...form, updatedAt: iso(Date.now()) })) },
    });
    expect(await h.admin.query(api.calvana.settings.status, {})).toMatchObject({ calvana: { ready: false } });
    vi.setSystemTime(lastGood + 4000);
    const version = await h.saveMappings();
    expect(await h.admin.query(api.calvana.settings.status, {})).toMatchObject({ calvana: { ready: true } });

    vi.setSystemTime(lastGood + 5000);
    const raw = delivery("booking.created", 106, { ...booking, booked_at: iso(bookedAt) });
    const receipt = (await h.receive(raw, { signed: true }))!;
    await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
    await expectRouteReview(h, receipt._id, version, "Direct · unassigned");

    const verified = delivery("booking.created", 101, {
      ...booking,
      id: "bkg_before_drift",
      submission_id: "sub_before_drift",
      booked_at: iso(lastGood - 1000),
    });
    const verifiedReceipt = (await h.receive(verified, { signed: true }))!;
    await h.t.action(internal.calvana.inbox.process, { id: verifiedReceipt._id });
    expect((await h.state()).meetings).toMatchObject([{
      calvanaBookingId: "bkg_before_drift",
      assignedCloserId: h.firstId,
      bookingProgramMappingStatus: "direct",
    }]);
  },
);

it.each(["direct", "unmapped"] as const)(
  "starts a separate deal for an ordinary Direct booking when the existing follow-up is %s",
  async (mappingStatus) => {
    const h = await harness({ direct: true });
    expect(await h.apply(delivery("booking.created", 1))).toMatchObject({ state: "applied" });
    const { meetings: [first], deals: [followUpDeal] } = await h.state();
    vi.setSystemTime(first.scheduledAt);
    await h.closer.mutation(api.closer.followUpMutations.createManualReminderFollowUpPublic, {
      opportunityId: followUpDeal._id,
      meetingId: first._id,
      contactMethod: "call",
      reminderScheduledAt: now + 48 * 3_600_000,
    });
    expect((await h.state()).deals[0]).toMatchObject({ stage: "follow_up" });
    if (mappingStatus === "unmapped") {
      await h.t.run(({ db }) => db.patch("opportunities", followUpDeal._id, {
        firstBookingProgramMappingStatus: "unmapped",
      }));
    }

    const newBooking = {
      ...booking,
      ...slot(72),
      id: "bkg_direct_again",
      submission_id: "sub_direct_again",
      booked_at: iso(Date.now() + 1000),
    };
    expect(await h.apply(delivery("booking.created", 2, newBooking))).toMatchObject({ state: "applied" });
    const { leads, meetings, deals } = await h.state();
    expect(leads).toHaveLength(1);
    expect(deals).toMatchObject([
      {
        _id: followUpDeal._id,
        leadId: leads[0]._id,
        stage: "follow_up",
        firstBookingProgramMappingStatus: mappingStatus,
      },
      { leadId: leads[0]._id, stage: "booked", firstBookingProgramMappingStatus: "direct" },
    ]);
    expect(meetings[1]).toMatchObject({
      opportunityId: deals[1]._id,
      bookingProgramMappingStatus: "direct",
    });
    expect(meetings[1].rescheduledFromMeetingId).toBeUndefined();
  },
);

it("two people can use the same tracked link without sharing a deal or losing credit", async () => {
  const h = await harness();
  for (let i = 0; i < 20; i++) {
    const b = {
      ...booking,
      id: "bkg_" + i,
      submission_id: "sub_" + i,
      prospect: { id: "pro_" + i, email: "p" + i + "@example.com" },
    };
    await h.apply(delivery("booking.created", i + 1, b));
  }
  const result = await h.state();
  expect(result.leads).toHaveLength(20);
  expect(result.meetings).toHaveLength(20);
  expect(result.deals).toHaveLength(20);
  expect(result.credits.filter((c) => c.role === "dm_closer")).toHaveLength(20);
});

it.each([
  { identity: "email", prospect: { ...booking.prospect, phone: "" } },
  { identity: "phone", prospect: { ...booking.prospect, email: "", phone: "+14155550123" } },
])("applies queued Calvana bookings oldest first for a shared $identity", async ({ prospect }) => {
  const h = await harness();
  const newerBooking = {
    ...booking,
    ...slot(48),
    id: "bkg_newer",
    submission_id: "sub_newer",
    booked_at: iso(now + 2000),
    updated_at: iso(now + 2000),
    prospect,
  };
  const newer = (await h.receive(delivery("booking.created", 2, newerBooking), { signed: true }))!;
  vi.setSystemTime(Date.now() + 1000);
  const older = (await h.receive(delivery("booking.created", 1, { ...booking, prospect }), {
    signed: true,
  }))!;
  expect(newer.receivedAt).toBeLessThan(older.receivedAt);
  expect(newer.state).toBe("pending");
  expect(older.state).toBe("pending");

  await h.t.action(internal.calvana.inbox.process, { id: newer._id });
  const waiting = await h.state();
  expect(waiting.receipts).toMatchObject([
    { _id: newer._id, state: "held", reason: "waiting_for_earlier_booking" },
    { _id: older._id, state: "pending" },
  ]);
  expect(waiting).toMatchObject({ meetings: [], leads: [], deals: [], credits: [] });

  await h.t.action(internal.calvana.inbox.process, { id: older._id });
  const released = await h.state();
  expect(released.receipts).toMatchObject([
    { _id: newer._id, state: "pending" },
    { _id: older._id, state: "applied" },
  ]);
  expect(released.meetings).toMatchObject([{ calvanaBookingId: booking.id }]);

  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const { receipts, leads, meetings, deals, credits } = await h.state();
  expect(leads).toHaveLength(1);
  expect(meetings).toMatchObject([
    { calvanaBookingId: booking.id, attributionResolution: "mapped" },
    { calvanaBookingId: newerBooking.id },
  ]);
  const [first, rebook] = meetings;
  expect(deals).toMatchObject([
    { _id: first.opportunityId, leadId: leads[0]._id, firstMeetingId: first._id },
  ]);
  expect(rebook.opportunityId).toBe(first.opportunityId);
  expect(receipts).toMatchObject([
    { _id: newer._id, state: "applied", meetingId: rebook._id },
    { _id: older._id, state: "applied", meetingId: first._id },
  ]);
  const utmCredits = credits.filter((c) => c.source.kind === "booking_utm");
  expect(utmCredits.map((c) => c.role).sort()).toEqual(["dm_closer", "dm_team"]);
  expect(utmCredits.map((c) => c.meetingId)).toEqual([first._id, first._id]);
});

async function expectProtectedContact(h: Awaited<ReturnType<typeof harness>>, id: Id<"calvanaReceipts">) {
  const before = await h.state();
  const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: now, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(page.find(row => row.id === id)).toMatchObject({ contactReview: "conflict", mayReview: false, canDismiss: false });
  for (const decision of ["retry", "dismiss"] as const)
    await expect(h.admin.mutation(api.calvana.inbox.review, { id, decision })).rejects.toThrow(/contact/i);
  await expect(h.admin.mutation(api.calvana.inbox.dismissHistory, { ids: [id] })).rejects.toThrow();
  expect(await h.state()).toEqual(before);
}

it.each([
  ["submission.completed", "identity_conflict"],
  ["submission.created", "invalid_identity_relationship"],
  ["submission.abandoned", "Review conflicting form identifiers."],
  ["booking.created", "The form and booking identify different people."],
  ["booking.created", "This Calvana prospect is already linked to someone else. Review the contact details."],
] as const)("keeps old clients from skipping a contact review on %s (%s)", async (type, reason) => {
  const h = await harness();
  const subject = type === "booking.created" ? booking : {
    object: "submission", id: booking.submission_id, status: "partial", form: booking.form, prospect: booking.prospect,
  };
  const row = (await h.receive(delivery(type, 1, subject)))!;
  const id = row._id;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", id, { state: "held", reason }));
  await expectProtectedContact(h, id);
});

it.each(["retry", "dismiss"] as const)("keeps %s available for form failures outside contact review", async decision => {
  const h = await harness();
  const row = (await h.receive(delivery("submission.completed", 1, {
    object: "submission", id: booking.submission_id, status: "partial", form: booking.form, prospect: booking.prospect,
  })))!;
  const id = row._id;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", id, {
    state: "held", reason: "Processing failed. Check the connection and retry.",
  }));
  const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: now, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(page[0]).toMatchObject({ id, mayReview: true, checkOnly: false });
  expect(page[0].contactReview).toBeUndefined();
  await h.admin.mutation(api.calvana.inbox.review, { id, decision });
  expect((await h.state()).receipts[0].state).toBe(decision === "retry" ? "pending" : "ignored");
});

it.each(["contact", "legacy", "ordinary"] as const)(
  "only an ordinary undisputed retry can trigger a new historical Slack alert (%s)", async (source) => {
    const h = await harness();
    const phone = "+12025551000";
    if (source !== "ordinary") await h.t.run((ctx) => resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: "existing@example.org", phone, fullName: "Phone owner",
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - 500,
      initialLifecycle: { stage: "qualified", at: now - 500 },
    }));
    const raw = delivery("booking.created", 1, { ...booking, prospect: { ...booking.prospect, phone } });
    const { _id: id } = (await h.receive(raw, { signed: true }))!;
    if (source === "ordinary") {
      await h.t.run(({ db }) => db.patch("calvanaReceipts", id, {
        state: "held", reason: "Processing failed. Check the connection and retry.",
      }));
    } else {
      await h.t.mutation(internal.calvana.inbox.commit, { id, raw, generation: 1 });
      expect((await h.state()).receipts[0]).toMatchObject({ state: "held", reason: "phone_match_new_email" });
    }

    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { connectedAt: now + 1000 }));
    if (source === "ordinary") {
      await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
    } else {
      await expect(h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" }))
        .rejects.toThrow(/contact/i);
      // A retry already queued at deployment must still suppress its alert,
      // including when an older client never recorded the original reason.
      await h.t.run(({ db }) => db.patch("calvanaReceipts", id, {
        state: "pending", reviewedBy: h.adminId, reviewedAt: now, reason: undefined,
        suppressHoldAlert: source === "contact" ? true : undefined,
      }));
    }
    await h.t.mutation(internal.calvana.inbox.commit, { id, raw, generation: 1 });
    expect((await h.state()).receipts[0]).toMatchObject({ state: "held", proposal: { requiresOwner: false } });
    const jobs = await h.t.run(({ db }) => db.system.query("_scheduled_functions").take(20));
    const alert = await h.t.query(internal.calvana.inbox.heldAlert, { id });
    expect(jobs.filter(job => job.name === "slack/heldBookingNotify:post")).toHaveLength(source === "ordinary" ? 1 : 0);
    expect(alert).toEqual(source === "ordinary" ? { tenantId: h.tenantId, start: Date.parse(booking.start_at) } : null);
  },
);

it("keeps a stale public link for review without delaying the next live booking", async () => {
  const h = await harness();
  const live = delivery("booking.created", 2, {
    ...booking,
    id: "bkg_current",
    submission_id: "sub_current",
  });
  const stale = delivery("booking.created", 1, { ...booking, booked_at: iso(now - 2000) });
  const older = (await h.receive(stale, { signed: true }))!;
  const newer = (await h.receive(live, { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: newer._id });
  expect((await h.state()).receipts[1]).toMatchObject({
    state: "held",
    reason: "waiting_for_earlier_booking",
  });
  await h.t.action(internal.calvana.inbox.process, { id: older._id });
  await h.receive(stale, { signed: true });
  const pending = await h.admin.query(api.calvana.settings.status, {});
  expect(pending.held.find((r) => r.id === older._id)?.proposal).toMatchObject({
    after: Date.parse(booking.start_at),
    afterHost: host.name,
    program: "Blue",
    requiresOwner: false,
  });
  vi.stubEnv("APP_URL", "https://app.example.test");
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", send);
  await h.t.run(({ db }) =>
    db.insert("slackInstallations", {
      tenantId: h.tenantId,
      teamId: "T1",
      teamName: "Team",
      appId: "A1",
      isEnterpriseInstall: false,
      botUserId: "B1",
      botAccessToken: "fixture",
      scopes: [],
      installedByWorkosUserId: "fixture",
      installedAt: now,
      tokenExpiresAt: now + 86_400_000,
      refreshToken: "fixture",
      status: "active",
      notifyChannelId: "C_GENERAL",
      bookingReviewChannelId: "C_REVIEW",
    }),
  );
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(url).toBe("https://slack.com/api/chat.postMessage");
  const alert = JSON.parse(String(init.body));
  expect(alert.channel).toBe("C_REVIEW");
  expect(alert.text).toContain("/workspace/booking/inbox?setup=calvana");
  expect(alert.text).not.toContain(booking.prospect.email);
  const { meetings, receipts } = await h.state();
  expect(receipts[0]).toMatchObject({ state: "held", reason: expect.stringContaining("earlier link") });
  expect(receipts[0].identityKey).toBeUndefined();
  expect(receipts[1].state).toBe("applied");
  expect(meetings).toMatchObject([{ calvanaBookingId: "bkg_current" }]);
});

async function mixedSlots(calendlyHour = 12) {
  const h = await harness();
  const fixture = bookingPayload("before-provider-switch", booking.prospect.email);
  const bookedAt = iso(now - 1000);
  const starts = slot(calendlyHour);
  const payload = {
    ...fixture,
    created_at: bookedAt,
    scheduled_event: { ...fixture.scheduled_event, start_time: starts.start_at, end_time: starts.end_at },
  };
  await h.t.run(async ({ db }) => {
    await db.patch("tenants", h.tenantId, { bookingProviderVersion: 1 });
    await db.insert("bookingProviderChanges", {
      tenantId: h.tenantId,
      userId: h.adminId,
      reason: "switch",
      version: 1,
      previous: "calendly",
      selected: "calvana",
      paused: false,
      changedAt: now - 500,
    });
    await db.insert("eventTypeConfigs", {
      tenantId: h.tenantId,
      calendlyEventTypeUri: payload.scheduled_event.event_type,
      displayName: "Strategy",
      bookingProgramId: h.programId,
      bookingProgramName: "Blue",
      bookingProgramMappingStatus: "mapped",
      createdAt: now - 2000,
    });
  });
  const rawEventId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: payload.uri,
    eventType: "invitee.created",
    payload: JSON.stringify({ created_at: bookedAt, payload }),
  }))!;
  const calendlyReceipt = () =>
    h.t.run((ctx) =>
      ctx.db
        .query("webhookDeliveries")
        .withIndex("by_rawEventId", (q) => q.eq("rawEventId", rawEventId))
        .unique(),
    );
  expect(await calendlyReceipt()).toMatchObject({ status: "queued" });

  const newer = (await h.receive(delivery("booking.created", 1), { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: newer._id });
  expect(await h.state()).toMatchObject({
    receipts: [{ _id: newer._id, state: "held", reason: "waiting_for_earlier_booking" }],
    meetings: [],
  });

  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId });
  expect(await calendlyReceipt()).toMatchObject({ status: "applied" });
  expect(await h.state()).toMatchObject({
    receipts: [{ _id: newer._id, state: "pending" }],
    meetings: [{ calendlyInviteeUri: payload.uri }],
  });

  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const { receipts, meetings, deals, leads } = await h.state();
  expect(receipts).toMatchObject([{ _id: newer._id, state: "applied" }]);
  expect(leads).toHaveLength(1);
  expect(deals).toHaveLength(1);
  expect(meetings).toMatchObject([
    { calendlyInviteeUri: payload.uri, opportunityId: deals[0]._id },
    { calvanaBookingId: booking.id, opportunityId: deals[0]._id },
  ]);

  return { h, meetings, deals };
}

it("moving an original Calendly invitation leaves the other call's no-show return open", async () => {
  const { h, meetings, deals } = await mixedSlots(70);
  const [original, missed] = meetings;
  vi.setSystemTime(missed.scheduledAt + 60_000);
  await h.closer.mutation(api.closer.noShowActions.markNoShow, {
    meetingId: missed._id,
    reason: "no_response",
  });
  await h.t.run(async ({ db }) => {
    await db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
    await db.patch("users", h.firstId, { personalEventTypeUri: "https://calendly.com/closer/return" });
  });
  const { followUpId } = await h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, {
    meetingId: missed._id,
    opportunityId: deals[0]._id,
  });
  const next = bookingPayload("move-original", booking.prospect.email);
  const at = iso(Date.now() + 5000);
  const payload = {
    ...next,
    created_at: at,
    old_invitee: original.calendlyInviteeUri,
    scheduled_event: { ...next.scheduled_event, start_time: slot(84).start_at, end_time: slot(84).end_at },
  };
  const rawEventId = await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: payload.uri,
    eventType: "invitee.created",
    payload: JSON.stringify({ created_at: at, payload }),
  });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEventId! });
  expect((await h.state()).meetings).toMatchObject([
    { status: "canceled" },
    { status: "no_show" },
    { rescheduledFromMeetingId: original._id, status: "scheduled" },
  ]);
  expect(await h.t.run(({ db }) => db.get("followUps", followUpId))).toMatchObject({
    sourceMeetingId: missed._id,
    status: "pending",
  });
});

it("waits for an earlier queued Calendly booking from before the provider switch", async () => {
  const { h, meetings } = await mixedSlots();
  // The older call can still change, but withdrawing its no-show must not
  // reopen the deal after the second call closed it.
  async function fact(eventType: string, occurredAt: number) {
    await h.t.run(async (ctx) => {
      const { calendlyEventUri: eventUri, calendlyInviteeUri: inviteeUri } = meetings[0];
      await recordBookingFact(ctx, {
        tenantId: h.tenantId,
        eventUri,
        inviteeUri: inviteeUri!,
        eventType,
        occurredAt,
        payload: {},
      });
      await reconcileBookingFact(ctx, h.tenantId, eventUri!, inviteeUri!);
    });
  }
  await fact("invitee_no_show.created", meetings[0].scheduledAt + 60_000);
  vi.setSystemTime(meetings[1].scheduledAt + 600_000);
  await h.closer.mutation(api.closer.noShowActions.markNoShow, {
    meetingId: meetings[1]._id,
    reason: "no_response",
  });
  const lost = (await h.state()).deals[0];
  expect(lost).toMatchObject({ stage: "closed", outcome: "lost", lostReason: "no_show" });
  await fact("invitee_no_show.deleted", Date.now() + 1000);
  const after = await h.state();
  expect(after.meetings.map((m) => m.status)).toEqual(["scheduled", "no_show"]);
  expect(after.deals[0]).toMatchObject({ stage: "closed", outcome: "lost", lostAt: lost.lostAt });
});

type MixedBookingReceipt = Doc<"calvanaReceipts"> | Doc<"webhookDeliveries">;
type BookingProvider = "calvana" | "calendly";

async function mixedBookingQueue() {
  const h = await harness();
  const holdKey = (await holdKeyFor(h.tenantId, booking.prospect.email))!;
  let sequence = 0;

  async function receive(provider: BookingProvider, occurredAt: number, receivedAt: number, reason?: string) {
    const revision = ++sequence;
    if (provider === "calvana") {
      const event = delivery("booking.created", revision, {
        ...booking,
        id: "bkg_order_" + revision,
        submission_id: "sub_order_" + revision,
        booked_at: iso(occurredAt),
      });
      const row = (await h.receive(event, { signed: true }))!;
      expect(row.identityKey).toBe(holdKey);
      return h.t.run(async ({ db }) => {
        await db.patch("calvanaReceipts", row._id, {
          receivedAt, state: reason ? "held" : "pending", reason,
        });
        return (await db.get("calvanaReceipts", row._id))!;
      });
    }

    const payload = bookingPayload("order-" + revision, booking.prospect.email);
    const rawEventId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
      tenantId: h.tenantId,
      calendlyEventUri: payload.uri,
      eventType: "invitee.created",
      payload: JSON.stringify({ created_at: iso(occurredAt), payload }),
    }))!;
    return h.t.run(async ({ db }) => {
      const row = (await db.query("webhookDeliveries")
        .withIndex("by_rawEventId", q => q.eq("rawEventId", rawEventId)).unique())!;
      expect(row.holdKey).toBe(holdKey);
      await db.patch("webhookDeliveries", row._id, {
        receivedAt, status: reason ? "blocked" : "queued", reason,
      });
      return (await db.get("webhookDeliveries", row._id))!;
    });
  }

  const read = (row: MixedBookingReceipt) => h.t.run<MixedBookingReceipt | null>(({ db }) => "state" in row
    ? db.get("calvanaReceipts", row._id)
    : db.get("webhookDeliveries", row._id));
  const settle = (row: MixedBookingReceipt) => h.t.run(async (ctx) => {
    if ("state" in row) await ctx.db.patch("calvanaReceipts", row._id, {
      state: "ignored", reason: undefined, identityKey: undefined,
    });
    else await ctx.db.patch("webhookDeliveries", row._id, {
      status: "ignored", reason: undefined, holdKey: undefined,
    });
    await releaseNextHeldBooking(ctx, row, holdKey);
  });

  async function expectReleased(row: MixedBookingReceipt) {
    const result = await read(row);
    expect(result?.reason).toBeUndefined();
    if ("state" in row) expect(result).toMatchObject({ state: "pending" });
    else expect(result).toMatchObject({ status: "queued", generation: row.generation + 1 });
  }

  const waiting = (row: MixedBookingReceipt) => h.t.run(ctx => earlierBookingWaiting(ctx, row, holdKey));
  return { receive, read, settle, expectReleased, waiting, h };
}

it.each([
  { clock: "occurrence", calendlyAt: 2, calendlyArrival: 2, calvanaArrival: 3, savedFirst: "calendly", winner: "calvana" },
  { clock: "arrival", calendlyAt: 1, calendlyArrival: 3, calvanaArrival: 2, savedFirst: "calendly", winner: "calvana" },
  { clock: "Calendly receipt creation", calendlyAt: 1, calendlyArrival: 2, calvanaArrival: 2, savedFirst: "calendly", winner: "calendly" },
  { clock: "Calvana receipt creation", calendlyAt: 1, calendlyArrival: 2, calvanaArrival: 2, savedFirst: "calvana", winner: "calvana" },
] as const)("releases only the next mixed-provider waiter by $clock", async ({
  calendlyAt, calendlyArrival, calvanaArrival, savedFirst, winner,
}) => {
  const { receive, read, settle, expectReleased } = await mixedBookingQueue();
  const settled = await receive("calvana", now, now);
  const providers = {
    calvana: () => receive("calvana", now + 1, now + calvanaArrival, WAITING_FOR_EARLIER_BOOKING),
    calendly: () => receive("calendly", now + calendlyAt, now + calendlyArrival, WAITING_FOR_EARLIER_BOOKING),
  };
  const savedSecond = savedFirst === "calvana" ? "calendly" : "calvana";
  const first = await providers[savedFirst]();
  const second = await providers[savedSecond]();
  expect(first._creationTime).toBeLessThan(second._creationTime);

  await settle(settled);

  const [next, later] = winner === savedFirst ? [first, second] : [second, first];
  await expectReleased(next);
  expect(await read(later)).toEqual(later);
});

it("leaves earlier waiters alone across both providers", async () => {
  const { receive, read, settle } = await mixedBookingQueue();
  const earlierCalvana = await receive("calvana", now, now, WAITING_FOR_EARLIER_BOOKING);
  const earlierCalendly = await receive("calendly", now, now, WAITING_FOR_EARLIER_BOOKING);
  const settled = await receive("calendly", now, now);

  await settle(settled);

  expect(await read(earlierCalvana)).toEqual(earlierCalvana);
  expect(await read(earlierCalendly)).toEqual(earlierCalendly);
});

it("leaves independently held bookings alone across both providers", async () => {
  const { receive, read, settle } = await mixedBookingQueue();
  const settled = await receive("calendly", now, now);
  const disputeCalvana = await receive("calvana", now + 1, now + 2, "phone_match_new_email");
  const disputeCalendly = await receive("calendly", now + 1, now + 2, "phone_match_new_email");

  await settle(settled);

  expect(await read(disputeCalvana)).toEqual(disputeCalvana);
  expect(await read(disputeCalendly)).toEqual(disputeCalendly);
});

it.each(["calvana", "calendly"] as const)(
  "keeps a mixed-provider waiter held while an earlier %s booking is still pending",
  async (provider) => {
    const { receive, read, settle, expectReleased } = await mixedBookingQueue();
    const other = provider === "calvana" ? "calendly" : "calvana";
    const settled = await receive(other, now + 1, now + 4);
    const pending = await receive(provider, now + 2, now + 4);
    const waiter = await receive(other, now + 2, now + 4, WAITING_FOR_EARLIER_BOOKING);

    await settle(settled);
    expect(await read(pending)).toEqual(pending);
    expect(await read(waiter)).toEqual(waiter);

    await settle(pending);
    await expectReleased(waiter);
  },
);

it.each(["calvana", "calendly"] as const)(
  "keeps an incomplete group of %s ties waiting without hiding a strictly earlier booking", async provider => {
    const { receive, settle, read, waiting, expectReleased } = await mixedBookingQueue();
    const other = provider === "calvana" ? "calendly" : "calvana";
    const settled = await receive(other, now, now);
    const first = await receive(other, now + 1, now + 1, WAITING_FOR_EARLIER_BOOKING);
    const ties: MixedBookingReceipt[] = [];
    for (let i = 0; i < 17; i++) {
      // The last insert has the earliest arrival in the group.
      ties.push(await receive(provider, now + 2, now + 20 - i, WAITING_FOR_EARLIER_BOOKING));
    }
    await settle(settled);
    await expectReleased(first);
    await settle(first);
    expect(await waiting(ties[0])).toEqual({ overflow: true });
    for (const waiter of ties) expect(await read(waiter)).toEqual(waiter);
  },
);

it.each(["expired", "already processed", "other invitation"] as const)(
  "does not queue a Calendly waiter with an unavailable payload (%s)", async state => {
    const { h, receive, read, settle } = await mixedBookingQueue();
    const settled = await receive("calvana", now, now);
    const next = await receive("calendly", now + 1, now + 1, WAITING_FOR_EARLIER_BOOKING);
    if (!("rawEventId" in next)) throw new Error("Expected Calendly");
    await h.t.run(async ({ db }) => {
      if (state === "expired") await db.delete("rawWebhookEvents", next.rawEventId);
      else await db.patch("rawWebhookEvents", next.rawEventId, state === "already processed" ?
        { processed: true } : { calendlyEventUri: "other" });
    });
    await settle(settled);
    expect(await read(next)).toEqual(next);
  },
);

it("orders a bring-forward before confirmation even if the confirmation worker runs first", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const moved = { ...booking, ...slot(8), host: nextHost };
  const before = { ...slot(24), host };
  const move = delivery("booking.brought_forward", 4, moved, before);
  const confirm = delivery(
    "booking.confirmed",
    9,
    { ...moved, confirmation: { confirmed: true } },
    { confirmation: { confirmed: false } },
  );
  await h.receive(move);
  expect((await h.apply(confirm))?.state).toBe("pending");
  expect((await h.apply(move))?.state).toBe("applied");
  await h.apply(confirm);
  expect((await h.apply(delivery("booking.updated", 2)))?.state).toBe("ignored");
  const result = await h.state();
  const [original, next] = result.meetings;
  expect(original.status).toBe("canceled");
  expect(next).toMatchObject({
    status: "scheduled",
    assignedCloserId: h.secondId,
    rescheduledFromMeetingId: original._id,
    calvanaBookingId: booking.id,
    calvanaConfirmed: true,
  });
  expect(result.deals).toMatchObject([
    { stage: "booked", firstMeetingId: original._id, nextMeetingId: next._id, latestMeetingId: original._id },
  ]);
  expect(result.credits.filter((c) => c.role === "dm_closer")).toHaveLength(1);
  await expectCalvanaSettlements(h, result.deals[0], [
    { receipt: result.receipts.find((row) => row.revision === 1)! },
    { receipt: result.receipts.find((row) => row.revision === 4)! },
  ]);
});

async function baselineUpdateHarness() {
  const h = await harness();
  expect(await h.apply(delivery("booking.created", 1))).toMatchObject({ state: "applied" });
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "fixture_calvana_key");
  const objectId = await h.t.run(async (ctx) => {
    await ctx.db.patch("calvanaConnections", h.connectionId, { key, syncSince: now + 8_000 });
    const object = (await objectState(ctx, h.tenantId, booking.id))!;
    await ctx.db.patch("calvanaObjects", object._id, { baselineAt: now + 1_500 });
    return object._id;
  });
  const current = { ...booking, confirmation: { confirmed: true } };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    expect(new URL(String(input)).pathname).toBe("/v1/bookings/" + booking.id);
    return Response.json(current);
  });
  vi.stubGlobal("fetch", fetch);
  const processReceipt = (receipt: Doc<"calvanaReceipts">) =>
    h.t.action(internal.calvana.inbox.process, { id: receipt._id });
  const readReceipt = (receipt: Doc<"calvanaReceipts">) =>
    h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id));
  const debits = () => h.t.run(async ({ db }) =>
    Object.fromEntries((await db.query("calvanaBudgets").take(10)).map(({ name, count }) => [name, count])));
  const confirmation = delivery("booking.confirmed", 9, current, { confirmation: booking.confirmation });
  return { ...h, objectId, fetch, processReceipt, readReceipt, debits, confirmation };
}

it.each(["pending", "held"] as const)(
  "defers a baseline-linked log update behind an earlier %s change without checking the booking",
  async (blocker) => {
    const h = await baselineUpdateHarness();
    const later = (await h.receive(h.confirmation))!;
    const earlier = (await h.receive(delivery("booking.updated", 4,
      blocker === "held" ? { ...booking, ...slot(25) } : booking)))!;
    if (blocker === "held") {
      await h.processReceipt(earlier);
      expect(await h.readReceipt(earlier)).toMatchObject({ state: "held", reason: expect.stringContaining("differs") });
    }
    const calls = h.fetch.mock.calls.length;
    const debits = await h.debits();
    await h.processReceipt(later);
    await h.processReceipt(later);
    expect(h.fetch).toHaveBeenCalledTimes(calls);
    expect(await h.debits()).toEqual(debits);
    expect(await h.readReceipt(later)).toEqual(later);

    // Remove the original dispatch so only the release can wake the later update.
    await h.t.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").take(50);
      const original = jobs.find((job) => job.name === "calvana/inbox:process" && job.args[0]?.id === later._id);
      await ctx.scheduler.cancel(original!._id);
    });
    if (blocker === "held") {
      await h.admin.mutation(api.calvana.inbox.review, { id: earlier._id, decision: "dismiss" });
    } else {
      await h.processReceipt(earlier);
      expect(await h.readReceipt(earlier)).toMatchObject({ state: "applied" });
    }
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await h.readReceipt(later)).toMatchObject({ state: "applied" });
    expect((await h.state()).meetings).toMatchObject([{ calvanaConfirmed: true }]);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect((await h.debits())["read/hour"]).toBe(2);
  },
);

it("finds a signed update's missing predecessor before deferring its baseline check", async () => {
  const h = await baselineUpdateHarness();
  const earlier = (await h.receive(delivery("booking.updated", 4, { ...booking, ...slot(25) })))!;
  await h.processReceipt(earlier);
  const later = (await h.receive(h.confirmation, { signed: true }))!;
  h.fetch.mockImplementationOnce(async (input) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe("/v1/events");
    expect(url.searchParams.get("object_id")).toBe(booking.id);
    return Response.json({
      data: [JSON.parse(delivery("booking.updated", 2)), JSON.parse(h.confirmation)],
      has_more: false,
    });
  });
  await h.processReceipt(later);
  expect((await h.state()).receipts).toEqual(expect.arrayContaining([
    expect.objectContaining({ revision: 2, state: "pending", fromLog: true }),
    expect.objectContaining({ _id: earlier._id, state: "held" }),
  ]));
  expect(await h.readReceipt(later)).toEqual(later);
  expect(h.fetch).toHaveBeenCalledTimes(2);
  expect(await h.debits()).toEqual({ read: 2, "read/hour": 2 });
});

it("cleans up an obsolete baseline-linked receipt behind an earlier held change", async () => {
  const h = await baselineUpdateHarness();
  const earlier = (await h.receive(delivery("booking.updated", 4, { ...booking, ...slot(25) })))!;
  await h.processReceipt(earlier);
  const obsolete = (await h.receive(h.confirmation))!;
  await h.t.run(({ db }) => db.patch("calvanaObjects", h.objectId, { applied: obsolete.revision }));

  await h.processReceipt(obsolete);
  expect(await h.readReceipt(earlier)).toMatchObject({ state: "held" });
  const receipt = await h.readReceipt(obsolete);
  expect(receipt?.state).toBe("ignored");
  expect(receipt?.body).toBeUndefined();
});

it.each(["generation", "generation with an earlier event", "baseline"] as const)(
  "rechecks the %s after discovering predecessors for a signed update",
  async (change) => {
    const h = await baselineUpdateHarness();
    const later = (await h.receive(h.confirmation, { signed: true }))!;
    const connectionChanged = change !== "baseline";
    h.fetch.mockImplementationOnce(async () => {
      await h.t.run(({ db }) => connectionChanged
        ? db.patch("calvanaConnections", h.connectionId, { generation: 2 })
        : db.patch("calvanaObjects", h.objectId, { baselineAt: now + 10_000 }));
      return Response.json({
        data: change === "generation with an earlier event" ? [JSON.parse(delivery("booking.updated", 2))] : [],
        has_more: false,
      });
    });
    await h.processReceipt(later);

    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(await h.debits()).toEqual({ read: 1, "read/hour": 1 });
    if (connectionChanged) {
      expect(await h.readReceipt(later)).toEqual(later);
      expect((await h.state()).receipts.map(({ revision }) => revision)).toEqual([1, 9]);
    } else {
      expect(await h.readReceipt(later)).toMatchObject({
        state: "held", reason: expect.stringContaining("predates a reviewed import"),
      });
      expect((await h.state()).meetings).toMatchObject([{ calvanaConfirmed: false }]);
    }
  },
);

it("a sibling survives cancellation and an inherited rebook never steals first touch", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const other = {
    ...booking,
    id: "bkg_second",
    submission_id: "sub_second",
    ...slot(70),
    booked_at: iso(now + 1000),
  };
  await h.apply(delivery("booking.created", 2, other));
  const canceled = { ...booking, status: "cancelled", attendance: "cancelled" };
  await h.apply(delivery("booking.cancelled", 3, canceled, { status: "scheduled" }));
  const { meetings, deals, credits } = await h.state();
  expect(meetings.map((m) => m.status)).toEqual(["canceled", "scheduled"]);
  expect(deals).toMatchObject([
    { stage: "booked", nextMeetingId: meetings[1]._id, firstMeetingId: meetings[0]._id },
  ]);
  expect(credits.filter((c) => c.role === "dm_closer")).toHaveLength(1);
});

it.each([
  { scenario: "identical parameters in a different order", inherited: true },
  { scenario: "a moved original", inherited: true, move: true },
  { scenario: "a moved and restored booking-time review", inherited: true, move: true, reviewedAtBooking: true },
  { scenario: "61 intervening meetings on other calendars", inherited: true, otherCalendars: 61 },
  { scenario: "a later same-calendar original", inherited: false, newerOriginal: true },
  { scenario: "a later same-calendar original beyond the recent window", inherited: false, newerOriginal: true, otherCalendars: 61 },
  { scenario: "an unmarked original", inherited: false, omitMarker: true },
  { scenario: "a cursor from another workspace", inherited: false, otherWorkspace: true },
  { scenario: "a new prospect on the same calendar", inherited: false, otherProspect: true },
  { scenario: "a changed campaign", inherited: false, extraParams: { utm_campaign: "new-campaign" } },
  { scenario: "a changed campaign after a booking-time review", inherited: false, reviewedAtBooking: true,
    extraParams: { utm_campaign: "new-campaign" } },
  { scenario: "an extra raw parameter", inherited: false, extraParams: { campaign_id: "new-campaign" } },
])("checks reviewed tracking before awarding DM credit with $scenario", async ({
  inherited, move, reviewedAtBooking, otherCalendars, newerOriginal, omitMarker, otherWorkspace, otherProspect, extraParams,
}) => {
  const h = await harness();
  const submit = async (revision: number, object: object) => {
    const receipt = (await h.receive(delivery("booking.created", revision, object), { signed: true }))!;
    await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
    return h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id));
  };
  await h.t.run(({ db }) => db.patch("attributionTeams", h.teamId, { usesSharedEventTypes: false }));
  const originalReceipt = (await submit(1, booking))!;
  expect(originalReceipt).toMatchObject({ state: "applied", meetingId: expect.any(String) });
  const { meetings: [original], deals: [deal], credits } = await h.state();
  expect(credits.filter((credit) => credit.source.kind === "booking_utm")).toEqual([]);

  // The reviewed writer clears the public tracking and retains comparison evidence on the cursor.
  const digest = (bookingId: string) => sha256Hex(JSON.stringify([
    "reviewed-source-v1", h.tenantId, workspaceId, bookingId, booking.prospect.id, booking.calendar.id,
    Object.entries(booking.url_params).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
  ]));
  const reviewedSourceDigest = await digest(booking.id);
  const campaignReview = await h.t.run(async ({ db }) => {
    let review: Doc<"calvanaObjects">["campaignReview"];
    if (reviewedAtBooking) {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const mappings = conn.mappings!;
      const setup: Change = {
        tenantId: h.tenantId, userId: h.adminId, version: 1, previous: "calendly", selected: "calendly",
        paused: false, reason: "setup", changedAt: now - 8_000,
        mappings: { ...mappings, forms: mappings.forms.map((form) => ({ ...form, shared: false })) },
      };
      const bookingSetupId = await db.insert("bookingProviderChanges", setup);
      const reviewSetupId = await db.insert("bookingProviderChanges", {
        ...setup, version: 2, changedAt: now + 1_500, previous: "calvana", selected: "calvana",
        mappings, routes: approvedRoutes(conn, mappings),
      });
      review = { kind: "excludedAtBooking", receiptId: originalReceipt._id, bookingSetupId, reviewSetupId, evidence: "digest" };
    }
    const cursor = (await objectState({ db }, h.tenantId, booking.id))!;
    await db.patch("calvanaObjects", cursor._id, {
      ...(!omitMarker && { reviewedSourceDigest }),
      campaignReview: review,
      workspaceId: otherWorkspace ? "wsp_previous" : workspaceId,
    });
    await db.patch("calvanaReceipts", originalReceipt._id, {
      reviewedBy: h.adminId, reviewedAt: reviewedAtBooking ? now + 1_800 : Date.now(),
    });
    await db.patch("meetings", original._id, { utmParams: undefined, attributionResolution: "none" });
    await db.patch("opportunities", deal._id, { utmParams: undefined });
    return review ?? null;
  });
  const cursor = (id: string) => h.t.run((ctx) => objectState(ctx, h.tenantId, id));

  if (move) {
    expect(await h.apply(delivery("booking.rescheduled", 2, { ...booking, ...slot(8) }, slot(24))))
      .toMatchObject({ state: "applied" });
    const replacement = (await h.state()).meetings[1];
    expect(replacement).toMatchObject({ rescheduledFromMeetingId: original._id });
    expect(replacement.utmParams).toBeUndefined();
    expect(replacement.attributionResolution).toBe("none");
    const movedCursor = await cursor(booking.id);
    expect(movedCursor).toMatchObject({ meetingId: replacement._id, reviewedSourceDigest });
    expect(movedCursor?.campaignReview).toEqual(campaignReview ?? undefined);
    if (campaignReview) {
      const moved = { ...booking, ...slot(8) };
      expect(await h.apply(delivery("booking.cancelled", 3, { ...moved, status: "cancelled" }, { status: "scheduled" })))
        .toMatchObject({ state: "applied" });
      const restored = await h.apply(delivery("booking.restored", 4, { ...booking, ...slot(18) }, {
        ...slot(8), status: "cancelled",
      }));
      expect(restored).toMatchObject({ state: "applied", meetingId: expect.any(String) });
      expect(await cursor(booking.id)).toMatchObject({ meetingId: restored!.meetingId, reviewedSourceDigest, campaignReview });
      const restoredSlot = (await h.state()).meetings.find((m) => m._id === restored!.meetingId)!;
      expect(restoredSlot.utmParams).toBeUndefined();
      expect(restoredSlot.attributionResolution).toBe("none");
    }
  }
  if (newerOriginal) {
    expect(await submit(3, {
      ...booking, id: "bkg_unmarked", submission_id: "sub_unmarked", ...slot(48),
      booked_at: iso(now + 2500), updated_at: iso(now + 2500), url_params: {},
    })).toMatchObject({ state: "applied" });
  }
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < (otherCalendars ?? 0); i++) {
      await db.insert("meetings", {
        tenantId: h.tenantId,
        opportunityId: deal._id,
        assignedCloserId: h.firstId,
        bookingProvider: "calvana",
        calvanaBookingId: `bkg_interleaved_${i}`,
        calvanaCalendarId: `cal_interleaved_${i}`,
        calvanaProspectId: booking.prospect.id,
        createdAt: now + 3000 + i,
        scheduledAt: Date.parse(booking.start_at),
        durationMinutes: 60,
        status: "canceled",
      });
    }
    await db.patch("attributionTeams", h.teamId, { usesSharedEventTypes: true });
  });

  const rebook = {
    ...booking,
    id: "bkg_rebook",
    submission_id: "sub_rebook",
    ...(otherProspect && { prospect: { id: "pro_other", email: "other@example.com", first_name: "Other" } }),
    ...slot(70),
    booked_at: iso(now + 5000),
    updated_at: iso(now + 5000),
    url_params: {
      utm_campaign: booking.url_params.utm_campaign,
      utm_medium: booking.url_params.utm_medium,
      utm_source: booking.url_params.utm_source,
      ...extraParams,
    },
  };
  const receipt = await submit(6, rebook);
  expect(receipt).toMatchObject({ state: "applied", meetingId: expect.any(String) });
  expect(receipt?.reviewedAt).toBeUndefined();
  const earnedCredits = (await h.state()).credits.filter((credit) => credit.source.kind === "booking_utm");
  expect(earnedCredits.map((credit) => credit.role).sort()).toEqual(inherited ? [] : ["dm_closer", "dm_team"]);
  expect(earnedCredits.every((credit) => credit.meetingId === receipt?.meetingId)).toBe(true);
  const carryover = campaignReview ? { kind: "possibleCarryover", receiptId: originalReceipt._id } : undefined;
  const rebookCursor = await cursor(rebook.id);
  expect(rebookCursor?.campaignReview).toEqual(inherited ? carryover : undefined);
  expect(rebookCursor?.reviewedSourceDigest).toBe(inherited ? await digest(rebook.id) : undefined);
  if (!inherited) return;
  const repeat = (await h.state()).meetings.find((m) => m._id === receipt!.meetingId)!;
  expect(repeat.utmParams).toBeUndefined();
  expect(repeat.attributionResolution).toBe("none");
  await expect(h.admin.query(api.operations.unmappedUtms.listRecentUnmappedUtms, {})).resolves.toEqual([]);
  if ((move && !reviewedAtBooking) || otherCalendars) return;

  // Every exact repeat remains private. A new acquisition can differ by
  // a key outside the normal display parser, even after several repeats.
  const third = { ...rebook, id: "bkg_third", submission_id: "sub_third", ...slot(90),
    booked_at: iso(now + 6000), updated_at: iso(now + 6000) };
  const thirdReceipt = await submit(7, third);
  expect(thirdReceipt).toMatchObject({ state: "applied" });
  expect(thirdReceipt?.reviewedAt).toBeUndefined();
  const thirdCursor = await cursor(third.id);
  expect(thirdCursor?.campaignReview).toEqual(carryover);
  expect(thirdCursor?.reviewedSourceDigest).toBe(await digest(third.id));
  const afterThird = await h.state();
  const thirdSlot = afterThird.meetings.find((m) => m._id === thirdReceipt!.meetingId)!;
  expect(thirdSlot.utmParams).toBeUndefined();
  expect(thirdSlot.attributionResolution).toBe("none");
  expect(afterThird.credits.some((c) => c.source.kind === "booking_utm")).toBe(false);
  const distinct = { ...third, id: "bkg_distinct", submission_id: "sub_distinct", ...slot(110),
    booked_at: iso(now + 7000), updated_at: iso(now + 7000),
    url_params: { ...third.url_params, campaign_id: "different" } };
  const fresh = await submit(8, distinct);
  expect(fresh).toMatchObject({ state: "applied" });
  expect((await cursor(distinct.id))?.campaignReview).toBeUndefined();
  expect((await h.state()).credits.filter((c) => c.source.kind === "booking_utm")
    .map((c) => c.meetingId)).toEqual([fresh!.meetingId, fresh!.meetingId]);
});

it("restores only the matching system loss and keeps attendance separate from the result", async () => {
  const h = await harness();
  const created = (await h.apply(delivery("booking.created", 1)))!;
  await h.apply(
    delivery("booking.cancelled", 2, { ...booking, status: "cancelled" }, { status: "scheduled" }),
  );
  expect((await h.state()).deals[0]).toMatchObject({ lostReason: "canceled", outcome: "lost" });
  const restore = delivery("booking.restored", 3, booking, { status: "cancelled" });
  const restored = (await h.apply(restore))!;
  await h.apply(restore);
  const evidence = { ...booking, attendance: "no_show_both", outcome: { status: "no_show_both" } };
  await h.apply(delivery("booking.outcome_recorded", 6, evidence));
  const { meetings, deals } = await h.state();
  expect(meetings).toMatchObject([
    { status: "scheduled", calvanaEvidence: { attendance: "no_show_both", outcome: "no_show_both" } },
  ]);
  expect(deals).toMatchObject([{ stage: "booked", outcome: "open" }]);
  expect(await h.t.run((ctx) => ctx.db.query("paymentRecords").take(100))).toEqual([]);
  await expectCalvanaSettlements(h, deals[0], [{ receipt: created }, { receipt: restored, kind: "restored" }]);
});

it("holds unresolved bookings without partial writes and retries on admin approval", async () => {
  const h = await harness();
  const raw = delivery("booking.created", 1);
  await h.t.run((ctx) => ctx.db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  const row = await h.apply(raw);
  expect(row?.state).toBe("held");
  expect((await h.state()).leads).toHaveLength(0);
  expect(await readSettlements(h)).toEqual([]);
  await expect(
    h.closer.mutation(api.calvana.inbox.review, { id: row!._id, decision: "retry", setupVersion: row!.proposal?.setupVersion }),
  ).rejects.toThrow();
  await h.admin.mutation(api.calvana.inbox.review, { id: row!._id, decision: "retry", setupVersion: row!.proposal?.setupVersion });
  await h.t.action(internal.calvana.inbox.process, { id: row!._id });
  const { meetings, deals, receipts } = await h.state();
  expect(meetings).toHaveLength(1);
  await expectCalvanaSettlements(h, deals[0], [{ receipt: receipts[0] }]);
});

it("loads complete submission answers before applying the signed booking", async () => {
  const h = await harness();
  const apiKey = "fixture_calvana_booking_key";
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", apiKey);
  await h.t.run((ctx) => ctx.db.patch("calvanaConnections", h.connectionId, { key }));
  const answer = {
    question_id: "qst_goal",
    question_text: "Goal",
    type: "long_text",
    value: "I want to book a strategy call. ".repeat(80).trim(),
  };
  const answers = [
    ...booking.answers,
    { ...answer, question_text: "Updated form label", text: answer.value, truncated: false },
  ];
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    Response.json({
      object: "submission",
      id: booking.submission_id,
      booking_id: booking.id,
      form: booking.form,
      prospect: booking.prospect,
      answers,
    }),
  );
  vi.stubGlobal("fetch", fetch);
  const raw = delivery("booking.created", 1, {
    ...booking,
    answers: [...booking.answers, { ...answer, value: answer.value.slice(0, 2000), truncated: true }],
  });

  const receipt = (await h.receive(raw, { signed: true }))!;
  expect((await h.state()).meetings).toEqual([]);
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });

  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.calvana.com/v1/submissions/${booking.submission_id}`,
    expect.objectContaining({ method: "GET", headers: expect.any(Headers) }),
  );
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
  const result = await h.state();
  expect(result.meetings).toMatchObject([
    { calvanaBookingId: booking.id, scheduledAt: Date.parse(booking.start_at) },
  ]);
  const [meeting] = result.meetings;
  expect(result.receipts).toMatchObject([{ state: "applied", meetingId: meeting._id }]);
  expect(
    await h.t.run((ctx) =>
      ctx.db
        .query("meetingFormResponses")
        .withIndex("by_meetingId", (q) => q.eq("meetingId", meeting._id))
        .take(10),
    ),
  ).toMatchObject([
    { questionLabelSnapshot: "Color", answerText: "Blue" },
    { questionLabelSnapshot: answer.question_text, answerText: answer.value },
  ]);
});

it.each(["missing move", "unmapped host", "recorded result"])(
  "holds a delayed change after a %s",
  async (kind) => {
    const h = await harness();
    await h.apply(delivery("booking.created", 1));
    const [m] = (await h.state()).meetings;
    if (kind === "recorded result") {
      await h.t.run((ctx) =>
        ctx.db.patch("meetings", m._id, { status: "held" as Doc<"meetings">["status"] }),
      );
    }
    const change =
      kind === "missing move"
        ? delivery("booking.confirmed", 3, { ...booking, ...slot(8) })
        : delivery(
            "booking.rescheduled",
            3,
            { ...booking, ...slot(8), host: kind === "unmapped host" ? { id: "mem_other" } : nextHost },
            { ...slot(24), host },
          );
    expect((await h.apply(change))?.state).toBe("held");
    const state = await h.state();
    expect(state.meetings).toHaveLength(1);
    expect(state.meetings[0].status).toBe(kind === "recorded result" ? "held" : "scheduled");
  },
);

async function twoSlots() {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const other = {
    ...booking,
    id: "bkg_later",
    submission_id: "sub_later",
    ...slot(70),
    booked_at: iso(now + 1000),
  };
  await h.apply(delivery("booking.created", 2, other));
  const {
    meetings: [a, b],
    deals: [deal],
  } = await h.state();
  vi.setSystemTime(a.scheduledAt);
  return { ...h, a, b, deal };
}

it("records and undoes the earlier no-show without closing the deal or changing Friday", async () => {
  const h = await twoSlots();
  await h.closer.mutation(api.closer.noShowActions.markNoShow, { meetingId: h.a._id, reason: "no_response" });
  expect((await h.state()).meetings.map((m) => m.status)).toEqual(["no_show", "scheduled"]);
  expect((await h.state()).deals[0]).toMatchObject({
    stage: "booked",
    outcome: "open",
    nextMeetingId: h.b._id,
  });
  await h.closer.mutation(api.closer.noShowActions.undoNoShow, { meetingId: h.a._id });
  expect((await h.state()).meetings.map((m) => m.status)).toEqual(["scheduled", "scheduled"]);
});

it("waits for a received move before accepting a result on the old slot", async () => {
  const h = await twoSlots();
  const move = delivery("booking.rescheduled", 3, { ...booking, ...slot(30) }, { ...slot(24), host });
  await h.receive(move, { signed: true });
  await expect(
    h.admin.mutation(api.closer.payments.logPayment, {
      opportunityId: h.deal._id,
      meetingId: h.a._id,
      programId: h.programId,
      amount: 100,
      currency: "USD",
      paymentType: "deposit",
    }),
  ).rejects.toThrow("updated invitation");
  await expect(
    h.closer.mutation(api.closer.noShowActions.markNoShow, {
      meetingId: h.a._id,
      reason: "no_response",
    }),
  ).rejects.toThrow("updated invitation");
  expect((await h.apply(move))?.state).toBe("applied");
  expect(await h.t.run((ctx) => ctx.db.query("paymentRecords").first())).toBeNull();
});

it.each(["before", "after"])(
  "keeps the other appointment payable when booked %s a callback is set",
  async (order) => {
    const h = await harness();
    await h.apply(delivery("booking.created", 1));
    const {
      meetings: [a],
      deals: [deal],
    } = await h.state();
    const later = () =>
      h.apply(
        delivery("booking.created", 2, {
          ...booking,
          id: "bkg_later",
          submission_id: "sub_later",
          ...slot(70),
          booked_at: iso(Date.now()),
        }),
      );
    if (order === "before") await later();
    vi.setSystemTime(a.scheduledAt);
    await h.closer.mutation(api.closer.followUpMutations.createManualReminderFollowUpPublic, {
      opportunityId: deal._id,
      meetingId: a._id,
      contactMethod: "call",
      reminderScheduledAt: now + 71 * 3600000,
    });
    if (order === "after") {
      vi.setSystemTime(a.scheduledAt + 1000);
      await later();
    }
    const {
      meetings: [, b],
      deals,
    } = await h.state();
    expect(deals).toMatchObject([{ _id: deal._id, stage: "booked" }]);
    expect(await h.t.run((ctx) => ctx.db.query("followUps").first())).toMatchObject({
      sourceMeetingId: a._id,
      status: "pending",
    });
    const details = await h.closer.query(api.closer.meetingDetail.getMeetingDetail, { meetingId: b._id });
    expect(details?.activeFollowUp).toBeNull();
    vi.setSystemTime(b.scheduledAt);
    await h.admin.mutation(api.closer.payments.logPayment, {
      opportunityId: deal._id,
      meetingId: b._id,
      programId: h.programId,
      amount: 100,
      currency: "USD",
      paymentType: "deposit",
    });
    const ledger = await h.t.run(async (ctx) => ({
      tasks: await ctx.db.query("followUps").take(100),
      payments: await ctx.db.query("paymentRecords").take(100),
    }));
    expect(ledger.tasks).toMatchObject([{ sourceMeetingId: a._id, status: "expired" }]);
    expect(ledger.payments).toMatchObject([{ meetingId: b._id }]);
    expect((await h.state()).deals[0].outcome).toBe("won");
    const late = delivery(
      "booking.cancelled",
      8,
      { ...booking, status: "cancelled" },
      { status: "scheduled" },
    );
    expect((await h.apply(late))?.state).toBe("held");
    expect((await h.state()).deals[0].outcome).toBe("won");
  },
);

it.each([true, false])(
  "never charges the later appointment from a callback (source recorded: %s)",
  async (explicit) => {
    const h = await twoSlots();
    const followUpId = await h.t.run((ctx) =>
      ctx.db.insert("followUps", {
        tenantId: h.tenantId,
        opportunityId: h.deal._id,
        leadId: h.deal.leadId,
        closerId: h.firstId,
        type: "manual_reminder",
        contactMethod: "call",
        reminderScheduledAt: h.a.scheduledAt + 3600000,
        reason: "closer_initiated",
        status: "pending",
        createdAt: h.a.scheduledAt,
        sourceMeetingId: explicit ? h.a._id : undefined,
      }),
    );
    const details = {
      followUpId,
      programId: h.programId,
      amount: 150,
      currency: "USD",
      paymentType: "deposit" as const,
    };
    await expect(
      h.admin.mutation(api.closer.reminderOutcomes.logReminderPayment, {
        ...details,
        meetingId: h.b._id,
      }),
    ).rejects.toThrow("earlier held call");
    await h.admin.mutation(api.closer.reminderOutcomes.logReminderPayment, details);
    const payment = await h.t.run((ctx) => ctx.db.query("paymentRecords").unique());
    expect(payment?.meetingId).toEqual(explicit ? h.a._id : undefined);
  },
);

async function staffRequest(
  h: Awaited<ReturnType<typeof harness>>,
  operation: "create" | "note" | "contact" = "create",
) {
  const requestId = "from_magnus";
  const lock = await sha256Hex(h.tenantId + ":cal_blue:jane@example.com");
  const request = await seal(
    { tenantId: h.tenantId, workspaceId },
    `command:${requestId}`,
    JSON.stringify({ operation }),
  );
  return h.t.run(async (ctx) => {
    await ctx.db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
    return ctx.db.insert("bookingCommands", {
      tenantId: h.tenantId,
      userId: h.firstId,
      provider: "calvana",
      requestId,
      fingerprint: "fixture",
      operation,
      version: 1,
      generation: 1,
      keyId: staffActor.api_key_id,
      key: "key",
      request,
      ...(operation === "create"
        ? {
            lock,
            formId: booking.form.id,
            calendarId: booking.calendar.id,
            hostId: host.id,
            start: Date.parse(booking.start_at),
          }
        : {}),
      state: "sending",
      createdAt: now,
      updatedAt: now,
    });
  });
}

it.each([true, false])(
  "joins the staff response exactly once (webhook first: %s) and suppresses inherited credit",
  async (early) => {
    const h = await harness();
    const raw = delivery("booking.created", 1, booking, null, staffActor);
    const id = await staffRequest(h);
    if (early) {
      expect((await h.apply(raw))?.state).toBe("held");
      expect((await h.state()).meetings).toHaveLength(0);
    }
    await h.t.mutation(internal.calvana.scheduling.finish, { id, state: "sent", bookingId: booking.id });
    await h.apply(raw);
    await h.apply(raw);
    const result = await h.state();
    expect(result.meetings).toHaveLength(1);
    expect(result.meetings[0].utmParams).toBeUndefined();
    expect(result.credits.filter((c) => c.role === "dm_closer")).toHaveLength(0);
    expect((await h.t.run((ctx) => ctx.db.get("bookingCommands", id)))?.eventId).toBe(
      result.receipts[0].eventId,
    );
    await expectCalvanaSettlements(h, result.deals[0], [{ receipt: result.receipts[0] }]);
  },
);

it("holds a signed staff create whose reservation predates a calendar remap", async () => {
  const h = await harness({ direct: true });
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", conn._id, {
      keyId: staffActor.api_key_id,
      catalog: {
        ...conn.catalog,
        forms: conn.catalog.forms.map((form) => ({
          ...form,
          questions: [
            { id: "qst_name", text: "Name", type: "text", contact: "first_name", required: true, options: [] },
            { id: "qst_email", text: "Email", type: "email", contact: "email", required: true, options: [] },
          ],
        })),
      },
    });
  });
  const originalVersion = await h.saveMappings();
  vi.setSystemTime(Date.now() + 1000);
  const requestId = "staff_create_during_remap";
  const input = JSON.stringify({
    operation: "create",
    calendarId: booking.calendar.id,
    formId: booking.form.id,
    startAt: booking.start_at,
    timezone: "UTC",
    hostMemberId: host.id,
    answers: [
      { questionId: "qst_name", value: booking.prospect.first_name },
      { questionId: "qst_email", value: booking.prospect.email },
    ],
  });
  const reserved = await h.closer.mutation(internal.calvana.scheduling.reserve, {
    version: originalVersion,
    generation: 1,
    requestId,
    input,
    key: "fixture_idempotency_key",
    protectedRequest: await seal({ tenantId: h.tenantId, workspaceId }, `command:${requestId}`, input),
    fingerprint: await sha256Hex(input),
  });
  if ("drift" in reserved || reserved.recorded) throw new Error("Expected a new booking reservation");

  vi.setSystemTime(Date.now() + 1000);
  const version = await h.saveMappings(h.programId);
  vi.setSystemTime(Date.now() + 2000);
  await h.t.mutation(internal.calvana.scheduling.finish, {
    id: reserved.commandId,
    state: "sent",
    bookingId: booking.id,
  });
  const raw = delivery("booking.created", 104, { ...booking, booked_at: iso(Date.now()) }, null, staffActor);
  const receipt = (await h.receive(raw, { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });

  expect(await h.t.run(({ db }) => db.get("bookingCommands", reserved.commandId))).toMatchObject({
    version: originalVersion,
    state: "sent",
    providerBookingId: booking.id,
    eventId: receipt.eventId,
  });
  await expectRouteReview(h, receipt._id, version, "Blue");
});

it("lets an admin reconcile an uncertain create with one signed booking receipt", async () => {
  const h = await harness();
  const id = await staffRequest(h);
  const readCommand = () => h.t.run((ctx) => ctx.db.get("bookingCommands", id));
  const raw = delivery("booking.created", 1, booking, null, staffActor);
  const alternative = (await h.receive(
    delivery(
      "booking.created",
      2,
      { ...booking, id: "bkg_unselected", submission_id: "sub_unselected" },
      null,
      staffActor,
    ),
    { signed: true },
  ))!;
  await h.t.action(internal.calvana.inbox.process, { id: alternative._id });
  const receipt = (await h.receive(raw, { signed: true }))!;
  const readReceipt = () => h.t.run((ctx) => ctx.db.get("calvanaReceipts", receipt._id));
  await h.t.mutation(internal.calvana.scheduling.finish, {
    id,
    state: "uncertain",
    error: "request_timeout",
  });
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
  expect((await h.state()).receipts).toMatchObject([
    { _id: alternative._id, state: "held", waitingFor: id },
    { _id: receipt._id, state: "held", waitingFor: id },
  ]);
  expect((await h.state()).meetings).toEqual([]);

  const uncertain = (await readCommand())!;
  const candidates = await h.admin.query(api.calvana.inboxQueue.matches, {
    id, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(candidates.page).toMatchObject([
    { id: alternative._id, waitingFor: id }, { id: receipt._id, waitingFor: id },
  ]);
  expect(JSON.stringify(candidates.page)).not.toContain(booking.prospect.email);
  await expect(h.admin.action(api.calvana.appointmentReview.details, { id: receipt._id }))
    .resolves.toMatchObject({ email: booking.prospect.email });
  expect(await readCommand()).toEqual(uncertain);
  const resolution = { id, updatedAt: uncertain.updatedAt, receiptId: receipt._id };
  await expect(h.closer.mutation(api.calvana.scheduling.resolve, resolution)).rejects.toThrow(
    "Insufficient permissions",
  );
  await expect(
    h.admin.mutation(api.calvana.scheduling.resolve, { ...resolution, updatedAt: now }),
  ).rejects.toThrow("Refresh before trying again");
  expect(await readCommand()).toEqual(uncertain);
  expect(await readReceipt()).toMatchObject({ state: "held", waitingFor: id });

  await h.admin.mutation(api.calvana.scheduling.resolve, resolution);
  expect(await readReceipt()).toMatchObject({ state: "pending" });
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });
  await h.t.action(internal.calvana.inbox.process, { id: alternative._id });
  expect((await h.receive(raw, { signed: true }))?._id).toBe(receipt._id);
  await h.t.action(internal.calvana.inbox.process, { id: receipt._id });

  const result = await h.state();
  expect(result.receipts).toHaveLength(2);
  expect(result.meetings).toMatchObject([{ calvanaBookingId: booking.id }]);
  expect(result.meetings[0].utmParams).toBeUndefined();
  const applied = result.receipts.filter((row) => row.state === "applied");
  expect(applied).toMatchObject([{ _id: receipt._id, meetingId: result.meetings[0]._id }]);
  const resolved = (await readCommand())!;
  expect(resolved).toMatchObject({
    state: "sent",
    providerBookingId: booking.id,
    eventId: receipt.eventId,
    resolvedAt: Date.now(),
    resolvedBy: h.adminId,
  });
  expect(resolved.request).toBeUndefined();
  await expect(
    h.admin.mutation(api.calvana.scheduling.resolve, { ...resolution, updatedAt: resolved.updatedAt }),
  ).rejects.toThrow("Refresh before trying again");
});

it.each(["create", "note", "contact"] as const)(
  "closes an uncertain %s without a confirmed receipt as failed",
  async (operation) => {
    const h = await harness();
    const id = await staffRequest(h, operation);
    const readCommand = () => h.t.run((ctx) => ctx.db.get("bookingCommands", id));
    await h.t.mutation(internal.calvana.scheduling.finish, {
      id,
      state: "uncertain",
      error: "request_timeout",
    });
    const uncertain = (await readCommand())!;
    expect(uncertain.request).toBeDefined();

    await h.admin.mutation(api.calvana.scheduling.resolve, { id, updatedAt: uncertain.updatedAt });

    const resolved = (await readCommand())!;
    expect(resolved).toMatchObject({
      state: "failed",
      error: "manually_reviewed",
      resolvedAt: Date.now(),
      resolvedBy: h.adminId,
    });
    expect(resolved.eventId).toBeUndefined();
    expect(resolved.providerBookingId).toBeUndefined();
    expect(resolved.request).toBeUndefined();
    expect((await h.state()).meetings).toEqual([]);
  },
);

it.each(["held", "no_show"] as const)(
  "records attendance (%s) for a second call after payment without moving the sale",
  async (status) => {
    const h = await twoSlots();
    await h.admin.mutation(api.closer.payments.logPayment, {
      opportunityId: h.deal._id,
      meetingId: h.a._id,
      programId: h.programId,
      amount: 100,
      currency: "USD",
      paymentType: "deposit",
    });
    const input = {
      meetingId: h.b._id,
      scheduledAt: h.b.scheduledAt,
      expectedOutcome: "won" as const,
      status,
    };
    await expect(h.closer.mutation(api.closer.meetingActions.recordAttendance, input)).rejects.toThrow(
      "eligible",
    );
    vi.setSystemTime(h.b.scheduledAt);
    await expect(
      h.closer.mutation(api.closer.meetingActions.recordAttendance, { ...input, expectedOutcome: "lost" }),
    ).rejects.toThrow("eligible");
    await h.closer.mutation(api.closer.meetingActions.recordAttendance, input);
    await expect(h.closer.mutation(api.closer.meetingActions.recordAttendance, input)).rejects.toThrow(
      "eligible",
    );
    const result = await h.state();
    expect(result.meetings).toMatchObject([{ status: "held" }, { status }]);
    expect(result.deals).toMatchObject([{ stage: "closed", outcome: "won" }]);
    expect(await h.t.run((ctx) => ctx.db.query("paymentRecords").take(5))).toMatchObject([
      { meetingId: h.a._id },
    ]);
  },
);

it("an external transfer moves only the invitation until an admin transfers the deal", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const transfer = delivery("booking.host_changed", 2, { ...booking, host: nextHost }, { host });
  expect(await h.apply(transfer)).toMatchObject({ state: "applied" });
  const {
    meetings: [slot],
    deals: [deal],
  } = await h.state();
  expect(slot.assignedCloserId).toBe(h.secondId);
  expect(deal.assignedCloserId).toBe(h.firstId);
  const second = h.t.withIdentity({ subject: "user_jo", org_id: "org_test" });
  const { getMeetingDetail } = api.closer.meetingDetail;
  const args = { meetingId: slot._id };
  for (const actor of [h.closer, second]) {
    await expect(actor.query(getMeetingDetail, args)).rejects.toThrow("Not your meeting");
  }
  const options = await h.admin.query(api.calvana.scheduling.options, args);
  expect(options?.booking?.transfer).toMatchObject({ fromUserId: h.firstId, toUserId: h.secondId });
  const input = {
    ...args,
    version: options!.version,
    generation: options!.generation,
    revision: 2,
    updatedAt: deal.updatedAt,
    fromUserId: h.firstId,
    toUserId: h.secondId,
  };
  await expect(second.mutation(api.calvana.scheduling.completeHandoff, input)).rejects.toThrow();
  await expect(
    h.admin.mutation(api.calvana.scheduling.completeHandoff, { ...input, revision: 1 }),
  ).rejects.toThrow();
  await h.admin.mutation(api.calvana.scheduling.completeHandoff, input);
  await expect(h.admin.mutation(api.calvana.scheduling.completeHandoff, input)).rejects.toThrow();
  expect(await second.query(getMeetingDetail, args)).toMatchObject({
    opportunity: { assignedCloserId: h.secondId },
  });
  const { credits } = await h.state();
  expect(credits.filter((c) => c.source.kind === "reassignment")).toHaveLength(1);
  expect(credits.filter((c) => c.source.kind === "booking_closer")).toHaveLength(1);
});

it("rejects a deal handoff while its other invitation is with another closer", async () => {
  const h = await twoSlots();
  await h.apply(delivery("booking.host_changed", 3, { ...booking, host: nextHost }, { host }));
  const input = {
    meetingId: h.a._id,
    version: 0,
    generation: 1,
    revision: 3,
    updatedAt: h.deal.updatedAt,
    fromUserId: h.firstId,
    toUserId: h.secondId,
  };
  await expect(h.admin.mutation(api.calvana.scheduling.completeHandoff, input)).rejects.toThrow(
    "All scheduled invitations",
  );
  expect((await h.state()).deals[0].assignedCloserId).toBe(h.firstId);
});

it("retires only the deleted submission across cleanup batches and keeps the original receipt audit", async () => {
  const h = await harness();
  const subjectId = booking.submission_id;
  const rows = [];
  for (let revision = 1; revision <= 17; revision++) {
    const receipt = (await h.receive(delivery("submission.completed", revision, {
      object: "submission", id: subjectId, status: "partial", form: booking.form, prospect: booking.prospect,
    })))!;
    rows.push(receipt);
    if (revision % 2) await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, {
      state: "held", reason: "phone_match_new_email", reviewedBy: h.adminId, reviewedAt: now,
    }));
  }
  const others = await h.t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Other tenant", contactEmail: "other@example.com", workosOrgId: "org_other",
      status: "active", inviteExpiresAt: 0, createdBy: "test",
    });
    const receipt = {
      state: "held" as const, tenantId: h.tenantId, workspaceId, subjectId, revision: 1,
      type: "submission.created", occurredAt: now, receivedAt: now, body: "leave intact",
    };
    return Promise.all([
      db.insert("calvanaReceipts", { ...receipt, eventId: "evt_foreign", tenantId }),
      db.insert("calvanaReceipts", { ...receipt, eventId: "evt_unrelated", subjectId: "sub_other" }),
      db.insert("calvanaReceipts", { ...receipt, eventId: "evt_unlinked", workspaceId: "wsp_other" }),
    ]);
  });
  const untouched = () => h.t.run(({ db }) => Promise.all(others.map(id => db.get("calvanaReceipts", id))));
  const before = await untouched();
  const deletion = delivery("submission.deleted", 20, { id: subjectId, object: "submission", deleted: true });
  expect(await h.apply(deletion)).toMatchObject({ state: "applied" });
  const last = rows.at(-1)!;
  const readObject = () => h.t.run(ctx => objectState(ctx, h.tenantId, subjectId));
  const deleted = await readObject();
  expect(deleted).toMatchObject({ deleted: true, lastType: "submission.deleted", applied: 20 });
  await expect(h.admin.mutation(api.calvana.inbox.review, { id: last._id, decision: "retry" })).rejects.toThrow();
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const { receipts, meetings } = await h.state();
  for (const row of rows) {
    const cleared = receipts.find(r => r._id === row._id);
    expect(cleared).toMatchObject({ state: "ignored", eventId: row.eventId });
    expect(cleared?.body).toBeUndefined();
    if (row.revision % 2) expect(cleared).toMatchObject({ reviewedBy: h.adminId, reviewedAt: now });
  }
  expect(await untouched()).toEqual(before);
  expect(meetings).toEqual([]);
  const late = (await h.receive(delivery("submission.created", 21, { id: subjectId, object: "submission" })))!;
  expect(late.state).toBe("ignored");
  expect(late.body).toBeUndefined();
  expect(await readObject()).toEqual(deleted);
});

it.each(["connection", "workspace", "seal", "origin", "type", "body", "timestamp", "subject", "missing marker", "previous"] as const)(
  "refuses a stale or inconsistent submission deletion (%s)", async (change) => {
    const h = await harness();
    await h.apply(delivery("booking.created", 1));
    const subjectId = booking.submission_id;
    const marker = { object: "submission", id: subjectId, deleted: true };
    const original = delivery("submission.deleted", 5, marker);
    const row = (await h.receive(original))!;
    const object = (await h.t.run(ctx => objectState(ctx, h.tenantId, subjectId)))!;
    let raw = original;
    if (change === "connection")
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { generation: 2 }));
    if (change === "workspace")
      await h.t.run(({ db }) => db.patch("calvanaObjects", object._id, { workspaceId: "wsp_other" }));
    if (change === "seal")
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body: "corrupt" }));
    if (change === "origin")
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { fromLog: undefined }));
    if (change === "type")
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { type: "submission.created" }));
    if (change === "body") raw = original + " ";
    if (change === "timestamp")
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { occurredAt: row.occurredAt - 1 }));
    if (change === "subject" || change === "missing marker" || change === "previous") {
      raw = delivery("submission.deleted", 5, {
        ...marker, id: change === "subject" ? "sub_other" : subjectId, deleted: change !== "missing marker",
      }, change === "previous" ? { status: "partial" } : null);
      const body = await seal({ tenantId: h.tenantId, workspaceId }, "event:" + row.eventId, raw);
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { body }));
    }
    const read = () => h.t.run(async ctx => ({
      form: await objectState(ctx, h.tenantId, subjectId),
      receipts: await ctx.db.query("calvanaReceipts").take(10),
      answers: await ctx.db.query("meetingFormResponses").take(10),
    }));
    const before = await read();
    expect(before.answers).toHaveLength(1);
    await expect(h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 })).rejects.toThrow();
    expect(await read()).toEqual(before);
  },
);

it.each(["events", "snapshot"] as const)(
  "discards late %s discovery from a booked submission deleted during the provider read", async (source) => {
    const h = await harness();
    const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "fixture_calvana_key");
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
    const booked = (await h.receive(delivery("submission.booked", 2, {
      object: "submission", id: booking.submission_id, status: "booked", form: booking.form,
      booking_id: booking.id, prospect: booking.prospect, routed_calendar: booking.calendar,
    }), { signed: true }))!;
    const deletion = delivery("submission.deleted", 3, {
      object: "submission", id: booking.submission_id, deleted: true,
    });
    const paths: string[] = [];
    vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      paths.push(pathname);
      if (pathname === "/v1/events" && source === "snapshot")
        return Response.json({ data: [], has_more: false, next_cursor: null });
      await h.apply(deletion);
      if (pathname === "/v1/events")
        return Response.json({ data: [JSON.parse(delivery("booking.created", 1))], has_more: false, next_cursor: null });
      return Response.json(booking);
    }));
    await h.t.action(internal.calvana.inbox.process, { id: booked._id });
    expect(paths).toEqual(source === "events" ? ["/v1/events"] : ["/v1/events", "/v1/bookings/" + booking.id]);
    const state = await h.state();
    expect(state.receipts).toMatchObject([
      { _id: booked._id, state: "ignored" }, { type: "submission.deleted", state: "applied" },
    ]);
    expect(state.receipts.every(r => !r.body)).toBe(true);
    expect(state.meetings).toEqual([]);
    expect(await h.t.run(ctx => objectState(ctx, h.tenantId, booking.id))).toBeNull();
  },
);

it("removes a deleted submission's answers across moved slots and never reimports them", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const answers = () => h.t.run((ctx) => ctx.db.query("meetingFormResponses").take(20));
  const moved = { ...booking, ...slot(60) };
  await h.apply(delivery("booking.rescheduled", 2, moved, { ...slot(24), host }));
  expect(await answers()).toHaveLength(2);
  const deletion = delivery("submission.deleted", 3, {
    object: "submission",
    id: booking.submission_id,
    deleted: true,
  });
  expect(await h.apply(deletion)).toMatchObject({ state: "applied" });
  expect(await answers()).toEqual([]);
  const later = delivery("booking.rescheduled", 4, { ...booking, ...slot(100) }, { ...slot(60), host });
  expect(await h.apply(later)).toMatchObject({ state: "applied" });
  expect(await answers()).toEqual([]);
});

it.each(["booking.rescheduled", "booking.brought_forward"])(
  "accepts only changed previous fields in a same-host %s",
  async (type) => {
    const h = await harness();
    await h.apply(delivery("booking.created", 1));
    const next = { ...booking, ...slot(8) };
    await expect(h.apply(delivery(type, 2, next, slot(24)))).resolves.toMatchObject({ state: "applied" });
    const { meetings } = await h.state();
    expect(meetings).toMatchObject([
      { status: "canceled" },
      { assignedCloserId: h.firstId, status: "scheduled", rescheduledFromMeetingId: meetings[0]._id },
    ]);
    // A missing prior host is only safe while the existing host remains unchanged.
    const other = { ...next, ...slot(50), host: nextHost };
    await expect(h.apply(delivery(type, 3, other, slot(8)))).resolves.toMatchObject({ state: "held" });
    expect((await h.state()).meetings).toHaveLength(2);
  },
);

async function contactReviewedSlot() {
  const h = await harness();
  const providerBooking = { ...booking, url_params: undefined };
  const original = (await h.apply(delivery("booking.created", 1, {
    ...providerBooking,
    prospect: { ...booking.prospect, email: "booked@example.com", first_name: "Booked person" },
    answers: [{ ...booking.answers[0], value: "Original answer" }],
  })))!;
  expect(original).toMatchObject({ state: "applied", meetingId: expect.any(String) });
  const { deals: [deal] } = await h.state();

  // Model an applied review whose provider contact belongs to another person.
  const contactLeadId = await h.t.run(async (ctx) => {
    const { leadId } = await resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: booking.prospect.email, fullName: booking.prospect.first_name,
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - 1000,
      initialLifecycle: { stage: "qualified", at: now - 1000 },
    });
    const cursor = (await objectState(ctx, h.tenantId, booking.id))!;
    const contactReviewReceiptId = original._id;
    await ctx.db.patch("calvanaObjects", cursor._id, { contactReviewReceiptId });
    const shared = {
      tenantId: h.tenantId, workspaceId, applied: 1, observed: 1, leadId,
      prospectId: booking.prospect.id, contactReviewReceiptId,
    };
    await ctx.db.insert("calvanaObjects", { ...shared, subjectId: booking.prospect.id });
    await ctx.db.insert("calvanaObjects", {
      ...shared, subjectId: booking.submission_id, bookingId: booking.id, formId: booking.form.id,
      routedCalendarId: booking.calendar.id, progress: "booked",
    });
    return leadId;
  });
  expect(contactLeadId).not.toBe(deal.leadId);

  const read = () => h.t.run(async (ctx) => ({
    booking: await objectState(ctx, h.tenantId, booking.id),
    prospect: await objectState(ctx, h.tenantId, booking.prospect.id),
    submission: await objectState(ctx, h.tenantId, booking.submission_id),
    profiles: (await ctx.db.query("leads").take(5)).map(({
      _id, email, fullName, phone, customFields, customFieldLabels, socialHandles,
    }) => ({ _id, email, fullName, phone, customFields, customFieldLabels, socialHandles })),
    identifiers: await ctx.db.query("leadIdentifiers").take(10),
    answers: await ctx.db.query("meetingFormResponses").take(10),
  }));
  return { ...h, providerBooking, original, deal, contactLeadId, read };
}

it.each([
  { submission: "an intact submission", deleted: false },
  { submission: "a verified deleted submission", deleted: true },
])("moves and restores a contact-reviewed invitation with $submission", async ({ deleted }) => {
  const h = await contactReviewedSlot();
  const signed = { signed: true };
  const original = await h.read();
  const { credits: originalCredits } = await h.state();
  expect(original.answers).toMatchObject([{ meetingId: h.original.meetingId, answerText: "Original answer" }]);
  expect(original.prospect).toMatchObject({ leadId: h.contactLeadId, contactReviewReceiptId: h.original._id });
  expect(original.submission).toMatchObject({ leadId: h.contactLeadId, contactReviewReceiptId: h.original._id });
  const references = deleted ? { form: null, submission_id: null, answers: [] } : {};
  let revision = 1;
  if (deleted) {
    const deletion = delivery("submission.deleted", ++revision, {
      object: "submission", id: booking.submission_id, deleted: true,
    });
    expect(await h.apply(deletion, signed)).toMatchObject({ state: "applied", fromLog: false });
    expect(await h.read()).toEqual({
      ...original,
      submission: expect.objectContaining({ workspaceId, deleted: true, contactReviewReceiptId: h.original._id }),
      answers: [],
    });
  }
  const before = await h.read();
  const assertReplacement = async (receipt: Doc<"calvanaReceipts"> | null, count: number,
    priorMeetingId: Id<"meetings"> | undefined, hour: number,
  ) => {
    expect(receipt).toMatchObject({ state: "applied", fromLog: false, meetingId: expect.any(String) });
    const { meetings, deals, credits } = await h.state();
    expect(meetings).toHaveLength(count);
    expect(meetings.find((m) => m._id === priorMeetingId)?.status).toBe("canceled");
    expect(meetings.find((m) => m._id === receipt?.meetingId)).toMatchObject({
      status: "scheduled", scheduledAt: Date.parse(slot(hour).start_at),
      rescheduledFromMeetingId: priorMeetingId, opportunityId: h.deal._id, assignedCloserId: h.firstId,
      calvanaBookingId: booking.id, calvanaProspectId: booking.prospect.id,
      calvanaSubmissionId: booking.submission_id, calvanaFormId: booking.form.id,
      calvanaCalendarId: booking.calendar.id, calvanaHostId: host.id, leadName: "Booked person",
    });
    expect(deals).toMatchObject([{ _id: h.deal._id, leadId: h.deal.leadId, outcome: "open" }]);
    expect(credits.slice(0, originalCredits.length)).toEqual(originalCredits);
    expect(credits.slice(originalCredits.length)).toMatchObject(meetings.slice(1).map(meeting => ({
      meetingId: meeting._id, opportunityId: h.deal._id, source: { kind: "booking_closer", userId: h.firstId },
    })));
    expect(await h.read()).toEqual({
      ...before,
      booking: expect.objectContaining({
        applied: revision, meetingId: receipt?.meetingId, leadId: h.deal.leadId,
        contactReviewReceiptId: h.original._id, prospectId: booking.prospect.id,
      }),
    });
  };
  const moved = { ...h.providerBooking, ...slot(8), ...references };
  const move = await h.apply(delivery("booking.rescheduled", ++revision, moved, slot(24)), signed);
  await assertReplacement(move, 2, h.original.meetingId, 8);

  expect(await h.apply(delivery("booking.cancelled", ++revision, { ...moved, status: "cancelled" }, { status: "scheduled" }), signed))
    .toMatchObject({ state: "applied", meetingId: move?.meetingId });
  const restored = await h.apply(delivery("booking.restored", ++revision, {
    ...moved, ...slot(18), answers: [],
  }, { ...slot(8), status: "cancelled" }), signed);
  await assertReplacement(restored, 3, move?.meetingId, 18);
  await expectCalvanaSettlements(h, h.deal, [
    { receipt: h.original }, { receipt: move! }, { receipt: restored! },
  ]);
});

it.each([
  { change: "no verified deletion", deleted: false, fields: {} },
  { change: "a deletion in another workspace", deleted: true, foreign: true, fields: {} },
  { change: "an omitted answer list", deleted: true, fields: { answers: undefined } },
  { change: "an unsupported answer", deleted: true, fields: { answers: [{ type: "unsupported" }] } },
  { change: "only a null submission", deleted: true, fields: { form: booking.form } },
  { change: "only a null form", deleted: true, fields: { submission_id: booking.submission_id } },
  { change: "another submission", deleted: true, fields: { submission_id: "sub_other" } },
  { change: "another form", deleted: true, fields: { form: { id: "frm_other" } } },
  { change: "another prospect", deleted: true, fields: { prospect: { ...booking.prospect, id: "pro_other" } } },
])("holds a redacted move of a contact-reviewed invitation with $change", async ({ deleted, foreign, fields }) => {
  const h = await contactReviewedSlot();
  const signed = { signed: true };
  const deletion = delivery("submission.deleted", 2, {
    object: "submission", id: booking.submission_id, deleted: true,
  });
  const deletionReceipt = deleted ? await h.apply(deletion, signed) : undefined;
  if (deleted) expect(deletionReceipt).toMatchObject({ state: "applied", fromLog: false });
  if (foreign) {
    const { submission } = await h.read();
    await h.t.run(({ db }) => db.patch("calvanaObjects", submission!._id, { workspaceId: "wsp_other" }));
  }
  const raw = delivery("booking.rescheduled", 3, {
    ...h.providerBooking, ...slot(8), form: null, submission_id: null, answers: [], ...fields,
  }, slot(24));
  await h.receive(raw, signed);
  const before = await h.read();
  const state = await h.state();
  const held = await h.apply(raw, signed);
  expect(held).toMatchObject({ state: "held", fromLog: false, body: expect.any(String) });
  expect(held?.meetingId).toBeUndefined();
  await expectProtectedContact(h, held!._id);
  if (deleted) expect(await h.apply(deletion, signed)).toEqual(deletionReceipt);
  expect(await h.apply(raw, signed)).toEqual(held);
  expect(await h.read()).toEqual(before);
  expect(await h.state()).toEqual({
    ...state, receipts: state.receipts.map(receipt => receipt._id === held!._id ? held : receipt),
  });
});

it.each(["submission", "prospect"] as const)(
  "holds a move that changes the contact-reviewed invitation's %s",
  async (changed) => {
    const h = await contactReviewedSlot();
    const next = {
      ...h.providerBooking,
      ...slot(8),
      ...(changed === "submission"
        ? { submission_id: "sub_other" }
        : { prospect: { ...booking.prospect, id: "pro_other" } }),
    };
    const raw = delivery("booking.rescheduled", 2, next, slot(24));
    await h.receive(raw);
    const before = await h.read();
    const state = await h.state();
    const held = await h.apply(raw);
    expect(held).toMatchObject({ state: "held", body: expect.any(String) });
    expect(held?.meetingId).toBeUndefined();
    await expectProtectedContact(h, held!._id);
    expect(await h.state()).toEqual({ ...state, receipts: [h.original, held] });
    expect(await h.read()).toEqual(before);
  },
);

it("keeps the original submission on later updates to a contact-reviewed slot", async () => {
  const h = await contactReviewedSlot();
  const raw = delivery("booking.updated", 2, {
    ...h.providerBooking, submission_id: "sub_unverified", updated_at: iso(now + 2000),
  });
  await h.receive(raw);
  const before = await h.read();
  const held = await h.apply(raw);
  expect(held).toMatchObject({ state: "held", body: expect.any(String) });
  await expectProtectedContact(h, held!._id);
  expect(await h.read()).toEqual(before);
});

it("keeps existing invitations on their original program after the form is retired", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  await h.t.run(async ({ db }) => {
    const c = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", c._id, {
      approvedAt: undefined,
      mappings: { ...c.mappings!, forms: [], calendars: [] },
    });
  });
  await expect(
    h.apply(delivery("booking.rescheduled", 2, { ...booking, ...slot(8) }, slot(24))),
  ).resolves.toMatchObject({ state: "applied" });
  const { meetings } = await h.state();
  expect(meetings[1]).toMatchObject({
    bookingProgramId: h.programId,
    rescheduledFromMeetingId: meetings[0]._id,
  });
});

it("a paid call does not block updates to a sibling invitation", async () => {
  const h = await twoSlots();
  await h.admin.mutation(api.closer.payments.logPayment, {
    opportunityId: h.deal._id,
    meetingId: h.a._id,
    programId: h.programId,
    amount: 100,
    currency: "USD",
    paymentType: "deposit",
  });
  const second = {
    ...booking,
    id: "bkg_later",
    submission_id: "sub_later",
    ...slot(70),
    booked_at: iso(now + 1000),
    host: nextHost,
  };
  expect((await h.apply(delivery("booking.host_changed", 3, second, { host })))?.state).toBe("applied");
  const moved = { ...second, ...slot(72) };
  expect((await h.apply(delivery("booking.rescheduled", 4, moved, slot(70))))?.state).toBe("applied");
  const live = await h.state();
  expect(live.meetings[2]).toMatchObject({
    status: "scheduled",
    assignedCloserId: h.secondId,
    rescheduledFromMeetingId: h.b._id,
  });
  expect(live.deals).toMatchObject([{ outcome: "won", assignedCloserId: h.firstId }]);
  await expect(
    h.apply(delivery("booking.cancelled", 5, { ...moved, status: "cancelled" }, { status: "scheduled" })),
  ).resolves.toMatchObject({ state: "applied" });
  const { meetings, deals } = await h.state();
  expect(meetings.map((m) => m.status)).toEqual(["held", "canceled", "canceled"]);
  expect(deals).toMatchObject([{ outcome: "won" }]);
  expect(await h.t.run((ctx) => ctx.db.query("paymentRecords").take(5))).toMatchObject([
    { meetingId: h.a._id },
  ]);
});

it("a cancellation during a host handoff cannot decide the deal for the original closer", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const changed = { ...booking, host: nextHost };
  await h.apply(delivery("booking.host_changed", 2, changed, { host }));
  await expect(
    h.apply(delivery("booking.cancelled", 3, { ...changed, status: "cancelled" }, { status: "scheduled" })),
  ).resolves.toMatchObject({ state: "applied" });
  const { meetings, deals } = await h.state();
  expect(meetings[0].status).toBe("canceled");
  expect(deals).toMatchObject([{ outcome: "open", assignedCloserId: h.firstId }]);
  const { cancellations } = await h.admin.query(api.calvana.settings.status, {});
  expect(cancellations).toMatchObject([{ meetingId: meetings[0]._id }]);
  const args = { id: cancellations[0].id };
  await expect(h.closer.mutation(api.calvana.settings.acknowledgeCancellation, args)).rejects.toThrow();
  await h.admin.mutation(api.calvana.settings.acknowledgeCancellation, args);
  expect((await h.admin.query(api.calvana.settings.status, {})).cancellations).toEqual([]);
  expect((await h.state()).receipts[2]).toMatchObject({ state: "applied", reviewedBy: h.adminId });
});

it.each(["calendly", "calvana"])("redeems the exact Calendly return with %s selected", async (provider) => {
  const h = await twoSlots();
  const args = { meetingId: h.a._id, opportunityId: h.deal._id };
  await h.closer.mutation(api.closer.noShowActions.markNoShow, { meetingId: h.a._id, reason: "no_response" });
  await h.t.run(async ({ db }) => {
    await db.patch("tenants", h.tenantId, { bookingProvider: "calendly" });
    await db.patch("users", h.firstId, { personalEventTypeUri: "https://calendly.com/closer/return" });
  });
  const { followUpId } = await h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, args);
  if (provider === "calvana") {
    await h.t.run(async ({ db }) => {
      await db.patch("calvanaConnections", h.connectionId, { checkedAt: Date.now() });
      await db.insert("eventTypeConfigs", {
        tenantId: h.tenantId,
        displayName: "Return",
        calendlyEventTypeUri: "https://api.calendly.com/event_types/return",
        calendlySchedulingUrl: "https://calendly.com/closer/return",
        calendlyOwnerUri: (await db.get("users", h.firstId))!.calendlyUserUri,
        calendlySyncStatus: "active",
        createdAt: Date.now(),
      });
      await db.insert("tenantCalendlyConnections", {
        tenantId: h.tenantId,
        connectionStatus: "connected",
        calendlyRefreshToken: "fixture-refresh",
        calendlyWebhookSigningKey: "fixture-signing",
        calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
      });
    });
    const review = await h.admin.query(api.calvana.settings.previewSwitch, { provider });
    expect(review.blocking).toEqual([]);
    expect(review.warnings).toHaveLength(1);
    await h.admin.mutation(api.calvana.settings.select, { provider, expectedVersion: 0, confirmation: review.confirmation });
  }
  const link = await h.closer.query(api.closer.taskLinks.preview, { followUpId });
  const base = bookingPayload("return-sibling", booking.prospect.email);
  const at = iso(Date.now() + 5000);
  const payload = {
    ...base,
    created_at: at,
    tracking: Object.fromEntries(new URL(link!.url).searchParams),
    scheduled_event: { ...base.scheduled_event, start_time: slot(84).start_at, end_time: slot(84).end_at },
  };
  const rawEventId = await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: payload.uri,
    eventType: "invitee.created",
    payload: JSON.stringify({ created_at: at, payload }),
  });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEventId! });
  const state = await h.state();
  expect(state.deals).toHaveLength(1);
  expect(state.meetings).toMatchObject([
    { status: "no_show" },
    { _id: h.b._id, status: "scheduled" },
    { calendlyInviteeUri: payload.uri, opportunityId: h.deal._id, rescheduledFromMeetingId: h.a._id },
  ]);
  expect(await h.t.run(({ db }) => db.get("followUps", followUpId))).toMatchObject({ status: "booked" });

  vi.setSystemTime(h.b.scheduledAt);
  await h.closer.mutation(api.closer.noShowActions.markNoShow, { meetingId: h.b._id, reason: "no_response" });
  if (provider === "calvana") {
    await expect(h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, {
      meetingId: h.b._id,
      opportunityId: h.deal._id,
    })).rejects.toThrow("Set up a Calvana return form");
    return;
  }
  const other = await h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, {
    meetingId: h.b._id,
    opportunityId: h.deal._id,
  });
  // Moving the return from the original invitation carries the first link's UTMs.
  const next = bookingPayload("move-return", booking.prospect.email);
  const movedAt = iso(Date.now() + 5000);
  const moved = {
    ...next,
    created_at: movedAt,
    old_invitee: payload.uri,
    tracking: payload.tracking,
    scheduled_event: { ...next.scheduled_event, start_time: slot(96).start_at, end_time: slot(96).end_at },
  };
  const moveId = await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: moved.uri,
    eventType: "invitee.created",
    payload: JSON.stringify({ created_at: movedAt, payload: moved }),
  });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: moveId! });
  expect((await h.state()).meetings).toMatchObject([
    { status: "no_show" },
    { status: "no_show" },
    { status: "canceled" },
    { status: "scheduled", opportunityId: h.deal._id, rescheduledFromMeetingId: state.meetings[2]._id },
  ]);
  expect(await h.t.run(({ db }) => db.get("followUps", other.followUpId))).toMatchObject({
    status: "pending",
    sourceMeetingId: h.b._id,
  });
});

it.each(["closer", "admin"])(
  "a %s can issue one no-show return without replacing another upcoming call",
  async (role) => {
    const h = await twoSlots();
    const args = { meetingId: h.a._id, opportunityId: h.deal._id };
    await h.closer.mutation(api.closer.noShowActions.markNoShow, {
      meetingId: h.a._id,
      reason: "no_response",
    });
    await h.t.run(async ({ db }) => {
      const c = (await db.get("calvanaConnections", h.connectionId))!;
      const formId = "frm_return";
      await db.patch("calvanaConnections", h.connectionId, {
        checkedAt: Date.now(),
        catalog: {
          ...c.catalog,
          calendars: [{ ...c.catalog.calendars[0], hosts: [host.id] }],
          forms: [
            ...c.catalog.forms,
            { ...c.catalog.forms[0], id: formId, url: "https://calvana.com/book/studio/return" },
          ],
        },
        mappings: {
          ...c.mappings!,
          forms: [...c.mappings!.forms, { formId, purpose: "return", shared: false, teamIds: [] }],
        },
      });
    });
    const send = () =>
      role === "closer"
        ? h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, args)
        : h.admin.mutation(api.admin.meetingActions.adminCreateRescheduleLink, args);
    const { followUpId } = await send();
    await expect(send()).rejects.toThrow();
    await expect(
      h.closer.mutation(api.closer.noShowActions.undoNoShow, { meetingId: h.a._id }),
    ).rejects.toThrow();
    expect((await h.state()).deals[0]).toMatchObject({ stage: "booked", nextMeetingId: h.b._id });
    if (role === "admin") {
      // Simulate a link selected directly from a refreshed Calendly-era task.
      await h.t.run((ctx) => ctx.db.patch("followUps", followUpId, { calvanaFormId: undefined }));
    }
    const preview = await h.closer.query(api.closer.taskLinks.preview, { followUpId });
    const tags = Object.fromEntries(new URL(preview!.url).searchParams);
    const b = {
      ...booking,
      ...slot(84),
      id: "bkg_return",
      form: { id: "frm_return" },
      submission_id: "sub_return",
      booked_at: iso(Date.now() + 5000),
      url_params: tags,
    };
    expect(await h.apply(delivery("booking.created", 3, b))).toMatchObject({ state: "applied" });
    const result = await h.state();
    expect(result.deals).toHaveLength(1);
    expect(result.meetings.map((m) => m.status)).toEqual(["no_show", "scheduled", "scheduled"]);
    expect(result.meetings[2].rescheduledFromMeetingId).toBe(h.a._id);
    expect(await h.closer.query(api.closer.taskLinks.preview, { followUpId })).toBeNull();
  },
);

it("issues and redeems an exact no-show return from a dedicated Direct form without a program code", async () => {
  const h = await harness({ direct: true });
  expect(await h.apply(delivery("booking.created", 1))).toMatchObject({ state: "applied" });
  const { meetings: [first], deals: [deal] } = await h.state();
  vi.setSystemTime(first.scheduledAt);
  await h.closer.mutation(api.closer.noShowActions.markNoShow, {
    meetingId: first._id,
    reason: "no_response",
  });

  const formId = "frm_return";
  const url = "https://calvana.com/book/studio/return";
  await h.t.run(async ({ db }) => {
    const c = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", c._id, {
      checkedAt: Date.now(),
      catalog: { ...c.catalog, forms: [...c.catalog.forms, { ...c.catalog.forms[0], id: formId, url }] },
      mappings: {
        ...c.mappings!,
        forms: [...c.mappings!.forms, { formId, purpose: "return", shared: false, teamIds: [] }],
      },
    });
  });
  const { followUpId } = await h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, {
    meetingId: first._id,
    opportunityId: deal._id,
  });
  const preview = await h.closer.query(api.closer.taskLinks.preview, { followUpId });
  const link = new URL(preview!.url);
  expect(link.origin + link.pathname).toBe(url);
  const tags = Object.fromEntries(link.searchParams);
  expect(tags).toMatchObject({ utm_medium: "noshow_resched", utm_campaign: deal._id, utm_content: first._id });
  const returned = {
    ...booking,
    ...slot(72),
    id: "bkg_direct_return",
    form: { id: formId },
    submission_id: "sub_direct_return",
    booked_at: iso(Date.now() + 1000),
    url_params: tags,
  };
  expect(await h.apply(delivery("booking.created", 2, returned))).toMatchObject({ state: "applied" });
  const { meetings, deals, receipts } = await h.state();
  expect(deals).toHaveLength(1);
  expect(meetings).toHaveLength(2);
  expect(meetings[1]).toMatchObject({
    rescheduledFromMeetingId: first._id,
    opportunityId: deal._id,
    bookingProgramMappingStatus: "direct",
  });
  expect(meetings[1].bookingProgramId).toBeUndefined();
  expect(await h.t.run(({ db }) => db.get("followUps", followUpId))).toMatchObject({ status: "booked" });
  await expectCalvanaSettlements(h, deal, receipts.map((receipt) => ({ receipt })));
});

it.each([true, false])(
  "recovers a missing booking from a booked submission (retained event: %s)",
  async (retained) => {
    const h = await harness();
    const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "fixture_calvana_key");
    await h.t.run((ctx) => ctx.db.patch("calvanaConnections", h.connectionId, { key }));
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/events" && url.searchParams.get("object_id") === booking.id) {
        return Response.json({
          data: retained ? [JSON.parse(delivery("booking.created", 1))] : [],
          has_more: false,
          next_cursor: null,
        });
      }
      expect(url.pathname).toBe("/v1/bookings/" + booking.id);
      return Response.json(booking);
    });
    vi.stubGlobal("fetch", fetch);
    const sub = delivery("submission.booked", 2, {
      object: "submission",
      id: booking.submission_id,
      status: "booked",
      form: booking.form,
      booking_id: booking.id,
      prospect: booking.prospect,
      routed_calendar: booking.calendar,
    });
    const received = (await h.receive(sub, { signed: true }))!;
    await h.t.action(internal.calvana.inbox.process, { id: received._id });
    expect((await h.state()).meetings).toHaveLength(0);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const state = await h.state();
    if (retained) {
      expect(state.meetings).toMatchObject([{ calvanaBookingId: booking.id }]);
      expect(state.receipts.map((r) => r.state)).toEqual(["applied", "applied"]);
      const duplicate = await h.receive(delivery("booking.created", 1), { signed: true });
      expect(duplicate?.state).toBe("applied");
      expect((await h.state()).meetings).toHaveLength(1);
      await expectCalvanaSettlements(h, state.deals[0], [{ receipt: state.receipts[1] }]);
    } else {
      expect(await readSettlements(h)).toEqual([]);
      expect(state.meetings).toHaveLength(0);
      expect(state.receipts).toMatchObject([
        { state: "applied" },
        { state: "held", type: "booking.snapshot" },
      ]);
    }
  },
);

it("keeps pre-switch Calvana form activity out of the CRM and recovery list", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  await h.t.run(({ db }) => db.patch("tenants", h.tenantId, { bookingProvider: "calendly" }));
  const sub = {
    object: "submission",
    id: "sub_legacy",
    status: "partial",
    form: booking.form,
    prospect: booking.prospect,
    created_at: iso(now + 1500),
  };
  await h.apply(delivery("submission.abandoned", 2, sub));
  const { events, form } = await h.t.run(async ({ db }) => ({
    events: await db.query("domainEvents").take(40),
    form: await db
      .query("calvanaObjects")
      .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", h.tenantId).eq("subjectId", sub.id))
      .unique(),
  }));
  expect(events.filter((e) => e.eventType === "lead.calvana_form")).toEqual([]);
  expect(form?.recoveryAt).toBeUndefined();
});

it("records one form touch on an existing person and holds a conflicting booking", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const sub = {
    object: "submission",
    id: "sub_next",
    status: "partial",
    form: booking.form,
    prospect: booking.prospect,
    routed_calendar: booking.calendar,
    created_at: iso(now + 1500),
  };
  await h.apply(delivery("submission.created", 2, sub));
  await h.apply(delivery("submission.abandoned", 3, sub));
  const event = await h.t.run((ctx) => ctx.db.query("domainEvents").take(25));
  expect(event.filter((e) => e.eventType === "lead.calvana_form")).toHaveLength(1);
  const receipt = await h.apply(
    delivery("booking.created", 4, {
      ...booking,
      id: "bkg_different",
      submission_id: sub.id,
      prospect: { id: "pro_different", email: "different@example.org" },
    }),
  );
  expect(receipt).toMatchObject({ state: "held", reason: "The form and call identify different Calvana prospects." });
  await expectProtectedContact(h, receipt!._id);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt!._id, { reason: "Submission and call do not match." }));
  await expectProtectedContact(h, receipt!._id);
  const state = await h.state();
  expect(state.leads).toHaveLength(1);
  expect(state.meetings).toHaveLength(1);
  expect(state.credits.filter((c) => c.role === "dm_closer")).toHaveLength(1);
});

it.each([
  ["retry", "current"], ["dismiss", "current"], ["retry", "legacy"], ["dismiss", "legacy"],
  ["retry", "missing saved prospect"],
] as const)("allows %s when only the calendar differs during contact review (%s)", async (decision, mode) => {
  const h = await harness();
  const form = await h.apply(delivery("submission.created", 1, {
    object: "submission", id: booking.submission_id, status: "partial", form: booking.form,
    prospect: booking.prospect, routed_calendar: booking.calendar,
  }));
  expect(form?.state).toBe("applied");
  await h.t.run(async ctx => {
    const saved = await objectState(ctx, h.tenantId, booking.submission_id);
    await ctx.db.patch("calvanaObjects", saved!._id, {
      routedCalendarId: "cal_previous", prospectId: mode === "missing saved prospect" ? undefined : booking.prospect.id,
    });
  });
  const raw = delivery("booking.created", 2);
  const receipt = (await h.receive(raw, { signed: true }))!;
  expect(receipt.occurredAt).toBe(now);
  await h.t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation: 1 });
  expect(await h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id)))
    .toMatchObject({ state: "held", reason: "Check the form, calendar and booking references." });
  if (mode !== "current") await h.t.run(({ db }) =>
    db.patch("calvanaReceipts", receipt._id, { reason: "Submission and call do not match." }));
  const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: now, paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(page[0]).toMatchObject({ id: receipt._id, mayReview: true });
  expect(page[0].contactReview).toBeUndefined();
  await h.admin.mutation(api.calvana.inbox.review, { id: receipt._id, decision });
  expect((await h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id)))?.state)
    .toBe(decision === "retry" ? "pending" : "ignored");
});

it.each([
  ["prospect", "confirmation"], ["submission", "confirmation"], ["prospect", "move"], ["submission", "move"],
] as const)("distinguishes a booked form's %s mismatch after %s during contact review", async (mismatch, update) => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const receipt = (await h.apply(delivery("submission.booked", 2, {
    object: "submission", status: "booked", booking_id: booking.id, form: booking.form,
    id: mismatch === "prospect" ? booking.submission_id : "sub_other",
    prospect: mismatch === "prospect" ? { id: "pro_other" } : booking.prospect, routed_calendar: booking.calendar,
  })))!;
  expect(receipt.state).toBe("held");
  const id = receipt._id;
  const next = update === "confirmation"
    ? delivery("booking.confirmed", 3, { ...booking, confirmation: { confirmed: true } }, { confirmation: booking.confirmation })
    : delivery("booking.rescheduled", 3, { ...booking, ...slot(8) }, slot(24));
  expect((await h.apply(next))?.state).toBe("applied");
  if (mismatch === "prospect") {
    expect(receipt.reason).toBe("The form and call identify different Calvana prospects.");
    await expectProtectedContact(h, id);
    await h.t.run(({ db }) => db.patch("calvanaReceipts", id, { reason: "Submission and call do not match." }));
    await expectProtectedContact(h, id);
  } else {
    expect(receipt.reason).toBe("Check the form, calendar and booking references.");
    await h.t.run(({ db }) => db.patch("calvanaReceipts", id, { reason: "Submission and call do not match." }));
    const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
      group: "events", cutoff: now, paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page[0]).toMatchObject({ id, mayReview: true });
    await h.admin.mutation(api.calvana.inbox.review, { id, decision: "dismiss" });
    expect((await h.t.run(({ db }) => db.get("calvanaReceipts", id)))?.state).toBe("ignored");
  }
});

it("keeps an older contact review protected after a later form update changes the saved prospect", async () => {
  const h = await harness();
  const form = {
    object: "submission", id: booking.submission_id, status: "partial", form: booking.form,
    prospect: { id: "pro_first" }, routed_calendar: booking.calendar,
  };
  expect((await h.apply(delivery("submission.created", 1, form)))?.state).toBe("applied");
  const raw = delivery("booking.created", 2);
  const receipt = (await h.receive(raw, { signed: true }))!;
  await h.t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation: 1 });
  expect((await h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id)))?.reason)
    .toBe("The form and call identify different Calvana prospects.");
  await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { reason: "Submission and call do not match." }));
  await expectProtectedContact(h, receipt._id);
  expect((await h.apply(delivery("submission.completed", 3, { ...form, prospect: booking.prospect })))?.state).toBe("applied");
  expect((await h.t.run(ctx => objectState(ctx, h.tenantId, form.id)))?.prospectId).toBe(booking.prospect.id);
  await expectProtectedContact(h, receipt._id);
});

it.each(["booking.rescheduled", "booking.brought_forward"])("keeps a %s prospect mismatch in contact review", async type => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  await h.apply(delivery("submission.created", 2, {
    object: "submission", id: booking.submission_id, status: "partial", form: booking.form,
    prospect: { id: "pro_other" }, routed_calendar: booking.calendar,
  }));
  const moved = (await h.apply(delivery(type, 3, { ...booking, ...slot(8) }, slot(24))))!;
  expect(moved).toMatchObject({ state: "held", reason: "The form and call identify different Calvana prospects." });
  await expectProtectedContact(h, moved._id);
  await h.t.run(({ db }) => db.patch("calvanaReceipts", moved._id, { reason: "Submission and call do not match." }));
  await expectProtectedContact(h, moved._id);
});

async function unbookedFormFixture(twoOwners = false) {
  const h = await harness();
  const phone = "+12025551000";
  const prospect = { ...booking.prospect, phone };
  const { leadId } = await h.t.run(async (ctx) => {
    await ctx.db.patch("tenants", h.tenantId, { bookingProviderVersion: 1 });
    await ctx.db.insert("bookingProviderChanges", {
      tenantId: h.tenantId, userId: h.adminId, version: 1, reason: "switch",
      previous: "calendly", selected: "calvana", paused: false, changedAt: now - 500,
    });
    return resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: "phone-owner@example.org", phone, fullName: "Phone owner",
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - 2000,
      initialLifecycle: { stage: "qualified", at: now - 2000 },
    });
  });
  const newContact = (email?: string, phone?: string) => h.t.run((ctx) => resolveLeadIdentity(ctx, {
    tenantId: h.tenantId, email, phone, fullName: "Another contact",
    identifierSource: "manual_entry", createIdentifiers: true, createdAt: now,
    initialLifecycle: { stage: "qualified", at: now },
  }));
  const setEmail = (id: Id<"leads">, email: string) => h.admin.mutation(api.leads.mutations.updateLead, { leadId: id, email });
  const owner = twoOwners ? await newContact("previous@example.org") : undefined;
  if (owner) await setEmail(owner.leadId, prospect.email);
  const payload = { ...bookingPayload("identity-review", prospect.email), text_reminder_number: phone };
  const rawEventId = (await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId, calendlyEventUri: payload.uri, eventType: "invitee.created",
    payload: JSON.stringify({ created_at: iso(now - 1000), payload }),
  }))!;
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId });
  const [review] = await h.t.run(({ db }) => db.query("bookingReviews").take(2));
  const sub = {
    object: "submission", id: "sub_unbooked", status: "partial", booking_id: null,
    form: booking.form, prospect, routed_calendar: booking.calendar, qualified: true,
    created_at: iso(now + 500),
  };
  if (owner) {
    expect(review).toMatchObject({ kind: "held", booking: { email: prospect.email, phone } });
  } else {
    expect(review).toMatchObject({
      tenantId: h.tenantId, kind: "identity_check", reason: "phone_match_new_email",
      conflicts: [{ leadId, via: "phone" }], booking: { email: prospect.email, phone },
    });
  }
  const decide = (decision: "same_person" | "different_person") =>
    h.admin.mutation(api.pipeline.identityDecisions.decideIdentityCheck, { reviewId: review._id, decision });
  return { h, leadId, prospect, sub, review, decide, newContact, setEmail, owner };
}

const unmarkedContactBooking = {
  ...booking,
  id: "bkg_unmarked_contact",
  submission_id: "sub_unmarked_contact",
  ...slot(48),
  booked_at: iso(now + 4000),
  updated_at: iso(now + 4000),
};

async function protectedContactActivityFixture(
  sharedPerson = false, marker: "all" | "booking" | "submission" = "all", withNewerBooking = false,
) {
  const h = await harness();
  const receipt = (await h.apply(delivery("booking.created", 1)))!;
  expect(receipt).toMatchObject({ state: "applied", subjectId: booking.id });
  const { meetings: [meeting], deals: [deal] } = await h.state();
  const prospect = { ...booking.prospect, object: "prospect", spam: false, updated_at: iso(now + 2000) };
  const submission = {
    object: "submission", id: booking.submission_id, status: "booked", booking_id: booking.id,
    prospect, form: booking.form, routed_calendar: booking.calendar, created_at: iso(now - 100),
  };
  expect(await h.apply(delivery("prospect.created", 2, prospect))).toMatchObject({ state: "applied" });
  expect(await h.apply(delivery("submission.booked", 3, submission))).toMatchObject({ state: "applied" });
  const applySigned = (raw: string) => h.apply(raw, { signed: true });
  if (withNewerBooking) {
    expect(await applySigned(delivery("booking.created", 4, unmarkedContactBooking)))
      .toMatchObject({ state: "applied" });
    expect(await applySigned(delivery("submission.booked", 5, {
      ...submission, id: unmarkedContactBooking.submission_id, booking_id: unmarkedContactBooking.id,
    }))).toMatchObject({ state: "applied" });
  }

  const contactReviewReceiptId = receipt._id;
  const linkedLeadId = await h.t.run(async (ctx) => {
    const { leadId } = sharedPerson ? deal : await resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, email: "separate-contact@example.com", fullName: "Separate Contact",
      identifierSource: "manual_entry", createIdentifiers: true, createdAt: now - 2000,
      initialLifecycle: { stage: "qualified", at: now - 2000 },
    });
    const savedBooking = (await objectState(ctx, h.tenantId, booking.id))!;
    const savedProspect = (await objectState(ctx, h.tenantId, prospect.id))!;
    const savedSubmission = (await objectState(ctx, h.tenantId, submission.id))!;
    if (marker !== "submission") await ctx.db.patch("calvanaObjects", savedBooking._id, { contactReviewReceiptId });
    if (marker === "all") await ctx.db.patch("calvanaObjects", savedProspect._id, { contactReviewReceiptId, leadId });
    else await ctx.db.delete("calvanaObjects", savedProspect._id);
    if (marker !== "booking") await ctx.db.patch("calvanaObjects", savedSubmission._id, { contactReviewReceiptId, leadId });
    return leadId;
  });
  const tracked = (subjectId: string) => h.t.run(ctx => objectState(ctx, h.tenantId, subjectId));
  const answers = () => h.t.run(({ db }) => db.query("meetingFormResponses")
    .withIndex("by_meetingId", q => q.eq("meetingId", meeting._id)).take(10));
  const contactState = () => h.t.run(async ({ db }) => ({
    leads: await db.query("leads").take(10),
    identifiers: await db.query("leadIdentifiers").take(20),
    formTouches: await db.query("domainEvents").withIndex("by_tenantId_and_eventType_and_occurredAt", q =>
      q.eq("tenantId", h.tenantId).eq("eventType", "lead.calvana_form")).take(10),
  }));
  return { h, deal, prospect, submission, contactReviewReceiptId, linkedLeadId, tracked, applySigned, answers, contactState };
}

it.each([
  { evidence: "links to the same person", sharedPerson: true, marker: "all" },
  { evidence: "links to different people", sharedPerson: false, marker: "all" },
  { evidence: "only a booking marker", sharedPerson: false, marker: "booking" },
  { evidence: "only a submission marker", sharedPerson: false, marker: "submission" },
] as const)("ignores a protected prospect's note with $evidence", async ({ sharedPerson, marker }) => {
  const { prospect, linkedLeadId, deal, tracked, applySigned, contactState } =
    await protectedContactActivityFixture(sharedPerson, marker);
  expect(linkedLeadId === deal.leadId).toBe(sharedPerson);
  if (marker !== "all") {
    expect(await tracked(prospect.id)).toBeNull();
    expect((await tracked(booking.id))?.contactReviewReceiptId !== undefined).toBe(marker === "booking");
    expect((await tracked(booking.submission_id))?.contactReviewReceiptId !== undefined).toBe(marker === "submission");
  }
  const before = await contactState();
  const note = {
    object: "note", id: "not_disputed", prospect_id: prospect.id, author: host,
    source: "app", content: "Private note about this prospect", created_at: iso(now + 4000),
  };
  const receipt = await applySigned(delivery("note.created", 4, note));
  expect(receipt).toMatchObject({ state: "ignored", fromLog: false });
  expect(receipt?.body).toBeUndefined();
  expect((await tracked(note.id))?.leadId).toBeUndefined();
  expect(await contactState()).toEqual(before);
});

it.each(["booking", "submission"] as const)(
  "keeps an older %s contact marker effective after an unmarked sibling booking", async (marker) => {
    const { h, deal, prospect, tracked, applySigned, contactState } =
      await protectedContactActivityFixture(false, marker, true);
    const business = await h.state();
    const { meetings } = business;
    expect(meetings).toMatchObject([
      { calvanaBookingId: booking.id, calvanaProspectId: prospect.id, opportunityId: deal._id, createdAt: now },
      {
        calvanaBookingId: unmarkedContactBooking.id, calvanaProspectId: prospect.id,
        calvanaSubmissionId: unmarkedContactBooking.submission_id, createdAt: now + 4000,
      },
    ]);
    expect(await tracked(prospect.id)).toBeNull();
    const sibling = await tracked(unmarkedContactBooking.id);
    const siblingSubmission = await tracked(unmarkedContactBooking.submission_id);
    expect(sibling?.meetingId).toBe(meetings[1]._id);
    expect(siblingSubmission?.bookingId).toBe(unmarkedContactBooking.id);
    expect(sibling?.contactReviewReceiptId).toBeUndefined();
    expect(siblingSubmission?.contactReviewReceiptId).toBeUndefined();
    const before = await contactState();

    const note = {
      object: "note", id: "not_after_sibling", prospect_id: prospect.id, author: host,
      source: "app", content: "Private note about this prospect", created_at: iso(now + 6000),
    };
    const nextBooking = {
      ...booking, id: "bkg_after_sibling", submission_id: "sub_after_sibling", ...slot(72),
      booked_at: iso(now + 7000), updated_at: iso(now + 7000),
      prospect: { ...booking.prospect, first_name: "Updated name", phone: "+12025550123" },
    };
    const noteReceipt = await applySigned(delivery("note.created", 6, note));
    const bookingReceipt = await applySigned(delivery("booking.created", 7, nextBooking));
    expect({ noteReceipt, bookingReceipt }).toMatchObject({
      noteReceipt: { state: "ignored", fromLog: false },
      bookingReceipt: {
        state: "held", fromLog: false, body: expect.any(String),
        reason: "Review the contact on the original Calvana booking.",
      },
    });
    expect(noteReceipt?.body).toBeUndefined();
    expect((await tracked(note.id))?.leadId).toBeUndefined();
    expect(await contactState()).toEqual(before);
    expect(await h.state()).toEqual({ ...business, receipts: expect.any(Array) });
  },
);

it("holds a new Calvana booking when the prospect's meeting history exceeds the contact check limit", async () => {
  const h = await harness();
  expect(await h.apply(delivery("booking.created", 1), { signed: true })).toMatchObject({ state: "applied" });
  const { deals: [deal] } = await h.state();
  await h.t.run(async ({ db }) => {
    for (let i = 0; i < 128; i++) {
      await db.insert("meetings", {
        tenantId: h.tenantId, opportunityId: deal._id, assignedCloserId: h.firstId,
        bookingProvider: "calvana", calvanaBookingId: `bkg_older_contact_${i}`,
        calvanaProspectId: booking.prospect.id, createdAt: now + i + 1,
        scheduledAt: Date.parse(booking.start_at), durationMinutes: 60, status: "canceled",
      });
    }
  });
  const businessState = () => h.t.run(async ({ db }) => ({
    meetings: await db.query("meetings").take(130),
    leads: await db.query("leads").take(10),
    deals: await db.query("opportunities").take(10),
    credits: await db.query("dealAttributions").take(10),
  }));
  const before = await businessState();
  expect(before.meetings).toHaveLength(129);
  const receipt = await h.apply(delivery("booking.created", 2, unmarkedContactBooking), { signed: true });
  expect(receipt).toMatchObject({ state: "held", fromLog: false, body: expect.any(String) });
  expect(await businessState()).toEqual(before);
});

it("keeps a protected prospect update from taking the latest meeting's person", async () => {
  const { prospect, linkedLeadId, deal, contactReviewReceiptId, tracked, applySigned, contactState } =
    await protectedContactActivityFixture();
  expect(linkedLeadId).not.toBe(deal.leadId);
  const before = await contactState();
  await applySigned(delivery("prospect.updated", 4, {
    ...prospect, first_name: "Updated name", phone: "+12025550123", updated_at: iso(now + 4000),
  }, { first_name: prospect.first_name, phone: null }));
  expect(await tracked(prospect.id)).toMatchObject({ applied: 4, leadId: linkedLeadId, contactReviewReceiptId });
  await applySigned(delivery("prospect.updated", 5, { ...prospect, spam: true }, { spam: false }));
  expect(await tracked(prospect.id)).toMatchObject({ applied: 5, spam: true, leadId: linkedLeadId, contactReviewReceiptId });
  expect(await contactState()).toEqual(before);
});

it("blocks contact attribution and recovery for a new unbooked form sharing a protected prospect", async () => {
  const { h, deal, submission, linkedLeadId, tracked, applySigned, answers, contactState } =
    await protectedContactActivityFixture();
  expect(linkedLeadId).not.toBe(deal.leadId);
  const before = await contactState();
  const beforeAnswers = await answers();
  const form = {
    ...submission, id: "sub_disputed_followup", status: "partial", booking_id: null, qualified: true,
    created_at: iso(now + 3500), updated_at: iso(now + 4000),
  };
  const held = await applySigned(delivery("submission.abandoned", 4, form));
  expect(held).toMatchObject({ state: "held", body: expect.any(String) });
  await expectProtectedContact(h, held!._id);
  const saved = await tracked(form.id);
  expect(saved?.leadId).toBeUndefined();
  expect(saved?.recoveryAt).toBeUndefined();
  expect(await h.admin.query(api.calvana.recovery.list, {})).toEqual([]);
  expect(await contactState()).toEqual(before);
  expect(await answers()).toEqual(beforeAnswers);
});

it("clears a verified deleted submission's content and keeps its contact review reference", async () => {
  const { h, prospect, submission, contactReviewReceiptId, linkedLeadId, tracked, applySigned, answers } =
    await protectedContactActivityFixture();
  const beforeBooking = await tracked(booking.id);
  const beforeProspect = await tracked(prospect.id);
  const { meetings: beforeMeetings } = await h.state();
  expect(await tracked(submission.id)).toMatchObject({
    contactReviewReceiptId, leadId: linkedLeadId, prospectId: prospect.id, bookingId: booking.id,
  });
  expect(await answers()).toMatchObject([{ questionLabelSnapshot: "Color", answerText: "Blue" }]);

  const receipt = await applySigned(delivery("submission.deleted", 4, {
    object: "submission", id: submission.id, deleted: true,
  }));
  expect(receipt).toMatchObject({ state: "applied", fromLog: false });
  expect(receipt?.body).toBeUndefined();
  const deleted = await tracked(submission.id);
  expect(deleted).toMatchObject({ deleted: true, contactReviewReceiptId });
  expect(deleted?.leadId).toBeUndefined();
  expect(deleted?.bookingId).toBeUndefined();
  expect(deleted?.prospectId).toBeUndefined();
  expect(await answers()).toEqual([]);
  expect(await tracked(booking.id)).toEqual(beforeBooking);
  expect(await tracked(prospect.id)).toEqual(beforeProspect);
  expect((await h.state()).meetings).toEqual(beforeMeetings);
});

it.each(["same_person", "different_person"] as const)(
  "checks an unbooked Calvana form independently of a Calendly identity answer (%s)", async (decision) => {
    const { h, leadId, prospect, sub, decide, newContact } = await unbookedFormFixture();
    await decide(decision);
    // The answer is persisted before the queued Calendly retry can claim the email.
    const leadState = () => h.t.run(async ({ db }) => ({
      leads: await db.query("leads").take(5),
      identifiers: await db.query("leadIdentifiers").take(10),
    }));
    const before = await leadState();
    const raw = delivery("submission.abandoned", 1, sub);
    const receipt = await h.apply(raw);
    const afterForm = await leadState();
    const formState = await h.state();
    const { form, touches } = await h.t.run(async (ctx) => ({
      form: await objectState(ctx, h.tenantId, sub.id),
      touches: (await ctx.db.query("domainEvents").take(25)).filter((event) => event.eventType === "lead.calvana_form"),
    }));

    const booked = await h.apply(delivery("booking.created", 2, { ...booking, prospect }));
    expect(booked).toMatchObject({ state: "applied" });
    const { deals, leads } = await h.state();
    const person = leads.find((lead) => lead._id === deals[0]?.leadId);
    if (decision === "same_person") {
      expect(person?._id).toBe(leadId);
    } else {
      expect(person).toMatchObject({ email: prospect.email });
      expect(person?._id).not.toBe(leadId);
      expect(person?.phone).toBeUndefined();
    }

    // Once the booking has applied, the same address can match directly
    // through an alternate identifier or the new person's primary email.
    const fresh = { ...sub, id: "sub_after_booking", prospect: { ...booking.prospect, id: "pro_other" } };
    const later = await h.apply(delivery("submission.created", 3, fresh));
    expect(later).toMatchObject({ state: "held", reason: "identity_conflict", body: expect.any(String) });
    const latest = await h.t.run(async ({ db }) => (await db.query("domainEvents").take(50))
      .filter((event) => event.eventType === "lead.calvana_form"));
    expect(latest).toEqual([]);

    expect(receipt).toMatchObject({ state: "held", reason: "phone_match_new_email", body: expect.any(String) });
    expect(await open({ tenantId: h.tenantId, workspaceId }, `event:${receipt!.eventId}`, receipt!.body!)).toBe(raw);
    expect(afterForm).toEqual(before);
    expect(formState).toMatchObject({ credits: [], meetings: [], deals: [] });
    expect(form).toMatchObject({ observed: 1, applied: -1 });
    expect(form?.leadId).toBeUndefined();
    expect(form?.recoveryAt).toBeUndefined();
    expect(touches).toEqual([]);

    const settlements = await expectCalvanaSettlements(h, deals[0], [{ receipt: booked! }]);
    const survivor = await newContact("survivor@example.org");
    await h.admin.mutation(api.leads.merge.mergeLead, { sourceLeadId: person!._id, targetLeadId: survivor.leadId });
    expect(await h.t.run(({ db }) => db.get("opportunities", deals[0]._id)))
      .toMatchObject({ leadId: survivor.leadId });
    expect(await readSettlements(h)).toEqual(settlements);
    expect(await h.apply(delivery("submission.created", 4, { ...fresh, id: "sub_after_merge" })))
      .toMatchObject({ state: "held", reason: "identity_conflict" });
  },
);

it("holds an unbooked Calvana form when the phone owner has no primary email but was ruled out", async () => {
  const { h, sub, leadId, decide } = await unbookedFormFixture();
  await decide("different_person");
  await h.t.run(({ db }) => db.patch("leads", leadId, { email: undefined }));
  expect(await h.apply(delivery("submission.created", 1, sub)))
    .toMatchObject({ state: "held", reason: "identity_conflict", body: expect.any(String) });
  expect((await h.t.run((ctx) => objectState(ctx, h.tenantId, sub.id)))?.leadId).toBeUndefined();
});

it("keeps a phone exclusion on an unbooked Calvana form through repeated merges", async () => {
  const { h, sub, leadId, decide, newContact } = await unbookedFormFixture();
  await decide("different_person");
  await h.t.run(({ db }) => db.patch("leads", leadId, { email: undefined }));
  let survivor = leadId;
  for (let i = 0; i < 9; i++) {
    const next = await newContact(undefined, "+1202555110" + i);
    await h.admin.mutation(api.leads.merge.mergeLead, { sourceLeadId: survivor, targetLeadId: next.leadId });
    survivor = next.leadId;
  }
  expect(await h.apply(delivery("submission.created", 1, sub)))
    .toMatchObject({ state: "held", reason: "identity_conflict", body: expect.any(String) });
  expect((await h.t.run((ctx) => objectState(ctx, h.tenantId, sub.id)))?.leadId).toBeUndefined();
});

it("keeps an independent phone match on an unbooked Calvana form with many unrelated decisions", async () => {
  const { h, sub, prospect, review, decide, newContact } = await unbookedFormFixture();
  await decide("different_person");
  for (let i = 0; i < 16; i++) {
    const { leadId } = await newContact("other-" + i + "@example.org");
    await h.t.run(({ db }) => db.insert("bookingIdentityDecisions", {
      tenantId: h.tenantId, email: prospect.email, leadId, decision: "different_person",
      reviewId: review._id, decidedByUserId: h.adminId, decidedAt: now,
    }));
  }
  const phone = "+12025551099";
  const matched = await newContact(undefined, phone);
  expect(await h.apply(delivery("submission.created", 1, { ...sub, prospect: { ...prospect, phone } })))
    .toMatchObject({ state: "applied" });
  expect((await h.t.run((ctx) => objectState(ctx, h.tenantId, sub.id)))?.leadId).toBe(matched.leadId);
});

it.each(["primary", "identifier", "merged alternate", "two merges", "earlier review", "other phone"] as const)(
  "preserves an independent match on an unbooked Calvana form (%s)", async (source) => {
    const { h, sub, prospect, review, decide, newContact, setEmail, owner } = await unbookedFormFixture(source === "earlier review");
    const phone = "+12025551099";
    const matched = owner ?? (source === "other phone" ? await newContact(undefined, phone)
      : await newContact(source === "primary" ? "previous@example.org" : prospect.email));
    if (source === "primary") await setEmail(matched.leadId, prospect.email);
    if (source === "merged alternate") await setEmail(matched.leadId, "primary@example.org");
    let expected = matched.leadId;
    if (source === "two merges") {
      const intermediate = await newContact("intermediate@example.org");
      await h.admin.mutation(api.leads.merge.mergeLead, { sourceLeadId: expected, targetLeadId: intermediate.leadId });
      expected = intermediate.leadId;
    }
    if (owner) {
      await h.admin.mutation(api.pipeline.bookingReviews.keepSeparate, { reviewId: review._id, bookForEmailOwner: true });
      // A decision made before the independent owner was saved explicitly.
      const [answer] = await h.t.run(({ db }) => db.query("bookingIdentityDecisions").take(1));
      await h.t.run(({ db }) => db.patch("bookingIdentityDecisions", answer._id, { priorEmailOwnerId: undefined }));
    } else {
      await decide("different_person");
    }
    if (source === "merged alternate" || source === "two merges") {
      const survivor = await newContact("survivor@example.org");
      await h.admin.mutation(api.leads.merge.mergeLead, { sourceLeadId: expected, targetLeadId: survivor.leadId });
      expected = survivor.leadId;
    }
    const contact = source === "other phone" ? { ...booking.prospect, phone } : booking.prospect;
    expect(await h.apply(delivery("submission.created", 1, { ...sub, prospect: contact })))
      .toMatchObject({ state: "applied" });
    expect((await h.t.run((ctx) => objectState(ctx, h.tenantId, sub.id)))?.leadId).toBe(expected);
  },
);

async function rosterHistoryFixture(singleHost = true) {
  const h = await harness({ singleHost });
  const calendarId = booking.calendar.id;
  const spareId = "cal_spare";
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    const spare = { ...conn.catalog.calendars[0], id: spareId, name: "Spare", hosts: [host.id] };
    await db.patch("calvanaConnections", conn._id, {
      catalog: {
        ...conn.catalog,
        calendars: [...conn.catalog.calendars, spare],
        forms: conn.catalog.forms.map((form) => ({ ...form, calendars: [...form.calendars, spareId] })),
      },
      mappings: {
        ...conn.mappings!,
        calendars: [...conn.mappings!.calendars, { calendarId: spareId, programId: h.programId }],
      },
    });
  });

  async function save() {
    const version = await h.saveMappings();
    return (await h.t.run(({ db }) => db.query("bookingProviderChanges")
      .withIndex("by_tenantId_and_reason_and_version", (q) =>
        q.eq("tenantId", h.tenantId).eq("reason", "setup").eq("version", version)).unique()))!;
  }

  const approval = await save();
  const at = (offset: number) => approval.changedAt + offset;
  vi.setSystemTime(at(2_000));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    checkedAt: at(2_000), lastGoodCatalogAt: at(2_000),
  }));

  async function accept(
    hosts: string[], checkedAt: number, acceptedAt: number, setup = approval, changedId = calendarId,
    observedAbsent: string[] | null = [],
  ) {
    vi.setSystemTime(acceptedAt);
    await h.t.run(async ({ db }) => {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const previousHosts = conn.catalog.calendars.find((c) => c.id === changedId)!.hosts;
      await db.insert("calvanaRosterChanges", {
        tenantId: h.tenantId, workspaceId: conn.workspaceId, calendarId: changedId, generation: conn.generation,
        setupId: setup._id, setupVersion: setup.version,
        previousCheckedAt: conn.lastGoodCatalogAt!, checkedAt, acceptedAt, previousHosts, hosts,
        ...(observedAbsent && { observedAbsent }),
      });
      await db.patch("calvanaConnections", conn._id, {
        checkedAt, lastGoodCatalogAt: checkedAt, rosterAt: acceptedAt,
        catalog: {
          ...conn.catalog,
          calendars: conn.catalog.calendars.map((c) => c.id === changedId ? { ...c, hosts } : c),
        },
      });
    });
  }

  function matches(bookedAt: number, hostId = host.id, id = calendarId, commandVersion?: number) {
    return h.t.run(async (ctx) => {
      const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
      return routeStillMatches(ctx, conn, { calendarId: id, formId: booking.form.id, hostId }, bookedAt, commandVersion);
    });
  }

  return { h, approval, at, save, accept, matches, spareId };
}

it.each([
  { change: "added", removal: false, pool: [host.id, nextHost.id] },
  { change: "removed", removal: true, pool: [host.id] },
])("checks the roster interval when a mapped host is $change", async ({ removal, pool }) => {
  const { at, accept, matches, spareId } = await rosterHistoryFixture(!removal);
  await accept(pool, at(4_000), at(5_000));
  vi.setSystemTime(at(7_000));

  const cases = [
    { label: "retained host before the last observation", time: 1_000, member: host.id, expected: true },
    { label: "retained host at the last observation", time: 2_000, member: host.id, expected: false },
    { label: "retained host inside the gap", time: 3_000, member: host.id, expected: false },
    { label: "retained host at acceptance", time: 5_000, member: host.id, expected: false },
    { label: "retained host after acceptance", time: 6_000, member: host.id, expected: true },
    { label: "changed host before the gap", time: 1_000, member: nextHost.id, expected: false },
    { label: "changed host inside the gap", time: 3_000, member: nextHost.id, expected: false },
    { label: "changed host after acceptance", time: 6_000, member: nextHost.id, expected: !removal },
  ];
  for (const { label, time, member, expected } of cases) {
    expect(await matches(at(time), member), label).toBe(expected);
  }
  expect(await matches(at(3_000), host.id, spareId)).toBe(true);
});

it("preserves a known roster gap after rotation in the same workspace", async () => {
  const { h, approval, at, accept, matches, spareId } = await rosterHistoryFixture();
  await accept([host.id, nextHost.id], at(4_000), at(5_000));

  vi.setSystemTime(at(7_000));
  await h.t.run(async ({ db }) => {
    await db.patch("calvanaConnections", h.connectionId, {
      generation: 2, verifiedAt: at(7_000), checkedAt: at(7_000), lastGoodCatalogAt: at(7_000),
    });
    const version = approval.version + 1;
    await db.patch("tenants", h.tenantId, { bookingProviderVersion: version });
    await db.insert("bookingProviderChanges", {
      tenantId: h.tenantId, userId: h.adminId, version, changedAt: at(7_000),
      previous: "calvana", selected: "calvana", paused: false, reason: "connection",
    });
  });
  expect(await matches(at(3_000))).toBe(false);
  expect(await matches(at(3_000), host.id, spareId)).toBe(true);
  await accept([nextHost.id], at(9_000), at(10_000));
  vi.setSystemTime(at(12_000));
  expect(await matches(at(11_000), nextHost.id)).toBe(true);
  expect(await matches(at(11_000), host.id)).toBe(false);
});

it.each(["signed", "snapshot", "withdrawn setup"])("a reviewed %s original cannot bypass a known roster gap", async (kind) => {
  const { h, at, approval, accept } = await rosterHistoryFixture();
  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  if (kind === "withdrawn setup") {
    await h.t.run(({ db }) => db.patch("bookingProviderChanges", approval._id, { invalidatedAt: at(6_000) }));
    vi.setSystemTime(at(7_000));
    await h.saveMappings();
  }
  vi.setSystemTime(at(8_000));
  const booked = iso(at(kind === "withdrawn setup" ? 6_500 : 3_000));
  const remote = { ...booking, booked_at: booked, updated_at: booked };
  if (kind === "signed") {
    const raw = delivery("booking.created", 106, remote);
    const row = (await h.receive(raw, { signed: true }))!;
    const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id: row._id, generation: 1, raw });
    await commit();
    const retry = { id: row._id, decision: "retry" as const, setupVersion: approval.version };
    await expect(h.admin.mutation(api.calvana.inbox.review, retry)).rejects.toThrow(/open the appointment again/i);
    await h.admin.mutation(api.calvana.inbox.review, { ...retry, proposalRosterAt: at(5_000) });
    await commit();
    expect((await h.state()).receipts[0]).toMatchObject({ state: "held", fromLog: false });
  } else {
    const raw = JSON.stringify(remote);
    const id = (await h.t.mutation(internal.calvana.sync.observe, {
      tenantId: h.tenantId, generation: 1, at: Date.now(), raw,
    }))!;
    await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry", proposalRosterAt: at(5_000) });
    await expect(h.t.mutation(internal.calvana.sync.adopt, { id, generation: 1, raw })).rejects.toThrow(/route|host list/i);
  }
  expect((await h.state()).meetings).toHaveLength(0);
});

it("uses both roster gaps after a swap-back and rejects the earlier staff reservation", async () => {
  const { at, approval, accept, matches, spareId } = await rosterHistoryFixture();
  const reservedAt = at(1_000);
  const matchesReservation = (id: string) => matches(reservedAt, host.id, id, approval.version);
  expect(await matchesReservation(booking.calendar.id)).toBe(true);

  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  expect(await matchesReservation(booking.calendar.id)).toBe(false);
  await accept([host.id], at(7_000), at(8_000));
  vi.setSystemTime(at(10_000));
  // The first gap is [2s, 5s]. The second starts at the first observation and ends at 8s.
  for (const time of [2_000, 3_000, 4_000, 5_000, 6_000, 8_000]) {
    expect(await matches(at(time)), `booking at ${time} ms`).toBe(false);
  }
  expect(await matches(reservedAt)).toBe(true);
  expect(await matches(at(9_000))).toBe(true);
  expect(await matchesReservation(booking.calendar.id)).toBe(false);
  expect(await matchesReservation(spareId)).toBe(true);
});

it("preserves the roster gap across a cached re-save and a later manual approval", async () => {
  const { at, save, accept, matches, spareId } = await rosterHistoryFixture();
  vi.setSystemTime(at(3_000));
  const cachedApproval = await save();
  await accept([host.id, nextHost.id], at(4_000), at(5_000), cachedApproval);
  expect(await matches(at(3_500))).toBe(false);

  vi.setSystemTime(at(7_000));
  await save();
  expect(await matches(at(1_000))).toBe(true);
  expect(await matches(at(2_500))).toBe(false);
  expect(await matches(at(3_500))).toBe(false);
  expect(await matches(at(3_500), host.id, spareId)).toBe(true);
  expect(await matches(at(6_000), nextHost.id)).toBe(true);
});

it("checks roster membership at the original booking even after a second manual save", async () => {
  const { h, at, accept, save } = await rosterHistoryFixture();
  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  vi.setSystemTime(at(7_000));
  const latest = await save();
  vi.setSystemTime(at(10_000));
  async function review(time: number) {
    return h.t.run(async (ctx) => {
      const conn = (await ctx.db.get("calvanaConnections", h.connectionId))!;
      return reviewedOriginalRoute(ctx, conn, {
        calendarId: booking.calendar.id, formId: booking.form.id, hostId: nextHost.id,
      }, at(time), {
        receivedAt: at(8_000), fromLog: false, proposal: { setupVersion: latest.version, requiresOwner: false },
      }, latest.version, { hasTracking: false });
    });
  }
  expect(await review(1_000)).toMatch(/wasn’t on the calendar/);
  expect(await review(3_000)).toMatch(/host list/);
  expect(await review(6_000)).toMatchObject({ hasPriorSetup: true });
});

it.each(["duplicate time", "duplicate host", "invalid clock", "wrong setup", "future generation"] as const)(
  "rejects ambiguous roster history (%s) without blocking another calendar", async (problem) => {
    const { h, at, accept, matches, spareId } = await rosterHistoryFixture();
    await accept([host.id, nextHost.id], at(4_000), at(5_000));
    await h.t.run(async ({ db }) => {
      const entry = (await db.query("calvanaRosterChanges").unique())!;
      const { _id, _creationTime, ...fields } = entry;
      if (problem === "duplicate time") await db.insert("calvanaRosterChanges", fields);
      if (problem === "duplicate host") await db.patch("calvanaRosterChanges", _id, { hosts: [host.id, host.id] });
      if (problem === "invalid clock") await db.patch("calvanaRosterChanges", _id, { checkedAt: at(6_000) });
      if (problem === "wrong setup") await db.patch("calvanaRosterChanges", _id, { setupVersion: 40 });
      if (problem === "future generation") await db.patch("calvanaRosterChanges", _id, { generation: 3 });
    });
    vi.setSystemTime(at(8_000));
    expect(await matches(at(7_000))).toBe(false);
    expect(await matches(at(7_000), host.id, spareId)).toBe(true);
  },
);

it("checks the actual booking time against roster history on a reviewed staff receipt", async () => {
  const { h, at, approval, accept } = await rosterHistoryFixture();
  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  vi.setSystemTime(at(8_000));
  const id = await staffRequest(h);
  await h.t.run(({ db }) => db.patch("bookingCommands", id, { createdAt: at(6_000), version: approval.version }));
  await h.t.mutation(internal.calvana.scheduling.finish, { id, state: "sent", bookingId: booking.id });
  const raw = delivery("booking.created", 108, { ...booking, booked_at: iso(at(3_000)) }, null, staffActor);
  const row = (await h.apply(raw))!;
  expect(row.state).toBe("held");
  expect(row.proposal?.setupVersion).toBe(approval.version);
  await h.admin.mutation(api.calvana.inbox.review, {
    id: row._id, decision: "retry", setupVersion: approval.version, proposalRosterAt: at(5_000),
  });
  expect((await h.apply(raw))?.state).toBe("held");
  expect((await h.state()).meetings).toHaveLength(0);
});

async function historicalRosterProposal(legacy = false) {
  const { h, approval, at, accept, spareId } = await rosterHistoryFixture();
  if (!legacy) await accept([host.id, nextHost.id], at(4_000), at(5_000), approval, spareId);
  vi.setSystemTime(at(6_000));

  // This signed original predates Calvana intake. Its host remains on the
  // calendar throughout both observations, and no person already matches it.
  const raw = JSON.stringify({
    ...JSON.parse(delivery("booking.created", 1, {
      ...booking,
      booked_at: iso(now - 2_000),
      booked_by: null,
      url_params: {},
    })),
    actor: { type: "prospect" },
  });
  const { _id: id } = (await h.receive(raw, { signed: true }))!;
  const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id, raw, generation: 1 });
  const read = () => h.t.run(({ db }) => db.get("calvanaReceipts", id));
  const retry = (proposalRosterAt?: number) => h.admin.mutation(api.calvana.inbox.review, {
    id, decision: "retry", setupVersion: approval.version, proposalRosterAt,
  });
  const alerts = () => h.t.run(async ({ db }) =>
    (await db.system.query("_scheduled_functions").take(50)).filter(
      (job) => job.name === "slack/heldBookingNotify:post" && job.args[0]?.receiptId === id,
    ));
  const nextRosterAt = at(8_000);
  const changeRoster = async () => {
    await accept(legacy ? [host.id, nextHost.id] : [host.id], at(7_000), nextRosterAt, approval, spareId);
    vi.setSystemTime(at(9_000));
  };

  await commit();
  const original = (await read())!;
  expect(original).toMatchObject({
    state: "held", fromLog: false, body: expect.any(String),
    reason: expect.stringContaining("outside the active booking window"),
    proposal: { setupVersion: approval.version, requiresOwner: false },
  });
  expect(original.proposalRosterAt).toBe(legacy ? undefined : at(5_000));
  return { h, id, original, commit, read, retry, alerts, changeRoster, nextRosterAt };
}

it.each([
  { scenario: "before retry", legacy: false, changeAfterRetry: false },
  { scenario: "after retry but before the worker commits", legacy: false, changeAfterRetry: true },
  { scenario: "before retry from a legacy proposal", legacy: true, changeAfterRetry: false },
])("refreshes historical booking consent when the roster changes $scenario", async ({ legacy, changeAfterRetry }) => {
  const { h, original, commit, read, retry, alerts, changeRoster, nextRosterAt } = await historicalRosterProposal(legacy);
  const previousAlerts = await alerts();
  expect(previousAlerts).toHaveLength(1);
  const displayed = original.proposalRosterAt;
  const { receipts: _, ...before } = await h.state();

  if (!changeAfterRetry) await changeRoster();
  await retry(displayed);
  if (changeAfterRetry) {
    expect(await read()).toMatchObject({ state: "pending", reviewedBy: h.adminId });
    await changeRoster();
  }
  await commit();

  const refreshed = await read();
  expect(refreshed).toMatchObject({
    state: "held", body: original.body, proposal: original.proposal, proposalRosterAt: nextRosterAt,
  });
  expect(refreshed?.reviewedBy).toBeUndefined();
  expect(refreshed?.reviewedAt).toBeUndefined();
  expect(refreshed?.meetingId).toBeUndefined();
  expect(await alerts()).toEqual(previousAlerts);

  await expect(retry(displayed)).rejects.toThrow(/open the appointment again/i);
  await commit();
  expect(await read()).toEqual(refreshed);
  const { receipts: _after, ...after } = await h.state();
  expect(after).toEqual(before);

  await retry(nextRosterAt);
  await commit();
  expect(await read()).toMatchObject({ state: "applied", reviewedBy: h.adminId, meetingId: expect.any(String) });
  expect((await h.state()).meetings.map((meeting) => meeting.calvanaBookingId)).toEqual([booking.id]);
  expect(await alerts()).toEqual(previousAlerts);
});

it("accepts an unstamped historical proposal when the roster still has no stamp", async () => {
  const { h, commit, read, retry } = await historicalRosterProposal(true);
  await retry();
  await commit();
  expect(await read()).toMatchObject({ state: "applied", meetingId: expect.any(String) });
  expect((await h.state()).meetings.map((meeting) => meeting.calvanaBookingId)).toEqual([booking.id]);
});

it("keeps a queued schedule copy on hold after a roster change and reversal", async () => {
  const { h, at, accept, approval, spareId } = await rosterHistoryFixture();
  const raw = JSON.stringify({ ...booking, booked_at: iso(at(1_000)) });
  const observe = () => h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: Date.now(), raw,
  });
  const id = (await observe())!;
  const [copy] = (await h.state()).receipts;
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "retry" });
  await accept([host.id, nextHost.id], at(4_000), at(5_000), approval, spareId);
  await accept([host.id], at(7_000), at(8_000), approval, spareId);
  await h.t.mutation(internal.calvana.sync.adopt, { id, generation: 1, raw });
  const { receipts: [held], meetings } = await h.state();
  expect(meetings).toHaveLength(0);
  expect(held).toMatchObject({ _id: id, state: "held", bindingHash: copy.bindingHash, proposal: copy.proposal });
  expect(held.reviewedBy ?? held.reviewedAt).toBeUndefined();
  expect(held.proposalRosterAt).toBeUndefined();
  expect(held.reason).toBe(copy.reason);
  const fresh = await observe();
  expect(fresh).toBeTruthy();
  expect(fresh).not.toBe(id);
  const next = (await h.state()).receipts.find((r) => r._id === fresh)!;
  expect(next.proposalRosterAt).toBe(at(8_000));
  expect(next.bindingHash).not.toBe(held.bindingHash);
});

it("releases the next booking when a roster change expires a signed retry without a proposal", async () => {
  const { h, at, accept, approval, spareId } = await rosterHistoryFixture();
  const raw = delivery("booking.created", 1, { ...booking, booked_at: iso(at(1_000)) });
  const old = (await h.receive(raw, { signed: true }))!;
  await h.t.run(({ db }) => db.patch("calvanaReceipts", old._id, {
    state: "held", reason: "Processing failed. Check the connection and retry.",
  }));
  const next = (await h.receive(delivery("booking.created", 2, {
    ...booking, id: "bkg_later", submission_id: "sub_later", booked_at: iso(at(1_500)), ...slot(48),
  }), { signed: true }))!;
  await h.t.action(internal.calvana.inbox.process, { id: next._id });
  expect((await h.state()).receipts[1].reason).toBe("waiting_for_earlier_booking");
  await h.admin.mutation(api.calvana.inbox.review, { id: old._id, decision: "retry" });
  await accept([host.id, nextHost.id], at(3_000), at(4_000), approval, spareId);
  await h.t.mutation(internal.calvana.inbox.commit, { id: old._id, raw, generation: 1 });
  const { receipts, meetings } = await h.state();
  expect(meetings).toHaveLength(0);
  expect(receipts[0]).toMatchObject({ state: "held", body: old.body, reason: expect.stringContaining("hosts changed") });
  expect(receipts[0].identityKey).toBeUndefined();
  expect(receipts[0].reviewedBy).toBeUndefined();
  expect(receipts[1]).toMatchObject({ _id: next._id, state: "pending" });
  await h.t.action(internal.calvana.inbox.process, { id: next._id });
  expect((await h.state()).meetings).toMatchObject([{ calvanaBookingId: next.subjectId }]);
});

it.each([false, true])("rechecks the roster for a transfer retry without a proposal (legacy=%s)", async (legacy) => {
  const { h, at, approval, accept, spareId } = await rosterHistoryFixture(false);
  const initial = { ...booking, booked_at: iso(at(1_000)) };
  expect((await h.apply(delivery("booking.created", 1, initial)))?.state).toBe("applied");
  // A temporarily inactive on-calendar closer can still use ordinary Retry.
  await h.t.run(({ db }) => db.patch("users", h.secondId, { isActive: false }));
  const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host });
  const row = (await h.receive(raw, { signed: true }))!;
  const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
  await commit();
  await h.t.run(({ db }) => db.patch("users", h.secondId, { isActive: true }));
  if (!legacy) await accept([host.id, nextHost.id], at(3_000), at(4_000), approval, spareId);
  const retry = (rosterAt?: number) => h.admin.mutation(api.calvana.inbox.review, {
    id: row._id, decision: "retry", ...(rosterAt === undefined ? {} : { rosterAt }),
  });
  const before = await h.state();
  expect(before.receipts[1]).toMatchObject({ state: "held", reason: expect.stringMatching(/inactive/) });
  expect(before.receipts[1].proposal).toBeUndefined();
  const shown = await h.admin.action(api.calvana.appointmentReview.details, { id: row._id });
  expect(shown.rosterAt).toBe(legacy ? undefined : at(4_000));
  await retry(shown.rosterAt);
  await accept([nextHost.id], at(6_000), at(7_000));
  await commit();
  const after = await h.state();
  expect(after.meetings).toEqual(before.meetings);
  expect(after.deals).toEqual(before.deals);
  expect(after.receipts[1]).toMatchObject({ state: "held", body: row.body });
  expect(after.receipts[1].reviewedBy ?? after.receipts[1].reviewedAt).toBeUndefined();
  await expect(retry(shown.rosterAt)).rejects.toThrow(/open the appointment again/i);
  await retry(at(7_000));
  await commit();
  const fresh = await h.state();
  expect(fresh.meetings).toMatchObject([{ assignedCloserId: h.secondId }]);
  expect(fresh.deals).toEqual(before.deals);
  expect(fresh.credits).toEqual(before.credits);
});

it("preserves a signed off-calendar transfer receipt after its host joins the verified roster", async () => {
  const { h, at, accept } = await rosterHistoryFixture();
  const initial = { ...booking, booked_at: iso(at(1_000)) };
  await h.apply(delivery("booking.created", 1, initial));
  const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host });
  const row = (await h.receive(raw, { signed: true }))!;
  await h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
  const before = await h.state();
  expect(before.receipts[1]).toMatchObject({ state: "held", body: row.body, transferCheck: true });
  await accept([host.id, nextHost.id], at(6_000), at(7_000));
  for (const decision of ["retry", "dismiss"] as const) {
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision, rosterAt: at(7_000) }))
      .rejects.toThrow(/history/);
  }
  expect(await h.state()).toEqual(before);
});

it("dismisses a historical booking after its proposal's roster changes", async () => {
  const { h, id, read, changeRoster } = await historicalRosterProposal();
  await changeRoster();
  await h.admin.mutation(api.calvana.inbox.review, { id, decision: "dismiss" });
  const row = await read();
  expect(row).toMatchObject({ state: "ignored", reviewedBy: h.adminId });
  expect(row?.body).toBeUndefined();
  expect((await h.state()).meetings).toHaveLength(0);
});

it("rechecks the live roster and saved proposal when opening an Inbox appointment", async () => {
  const { h, id, original, commit, retry, changeRoster, nextRosterAt } = await historicalRosterProposal();
  const detail = () => h.admin.action(api.calvana.appointmentReview.details, { id });
  const { rosterAt, proposalRosterAt } = await detail();
  expect(rosterAt).toBe(original.proposalRosterAt);
  expect(proposalRosterAt).toBe(original.proposalRosterAt);
  const { page } = await h.admin.query(api.calvana.inboxQueue.list, {
    group: "events", cutoff: Date.now(), paginationOpts: { cursor: null, numItems: 10 },
  });
  expect(page).toMatchObject([{ id, proposalRosterAt }]);

  const { row, conn, userId, version } = await h.admin.query(internal.calvana.appointmentReview.source, { id });
  const verify = (liveRosterAt: number | undefined) => h.admin.query(internal.calvana.appointmentReview.verify, {
    id, tenantId: h.tenantId, userId, version, generation: conn.generation, workspaceId: conn.workspaceId,
    eventId: row.eventId, reviewedAt: row.reviewedAt, proposalVersion: row.proposal?.setupVersion,
    bookingId: row.subjectId, rosterAt: liveRosterAt, proposalRosterAt,
  });
  const changed = /open the appointment again/i;

  // Interleave the two queries used by details without racing the sealed event read.
  await changeRoster();
  await expect(verify(rosterAt)).rejects.toThrow(changed);
  await expect(detail()).resolves.toMatchObject({ rosterAt: nextRosterAt, proposalRosterAt });
  await expect(verify(nextRosterAt)).resolves.toMatchObject({ rosterAt: nextRosterAt, proposalRosterAt });

  await retry(proposalRosterAt);
  await commit();
  await expect(verify(nextRosterAt)).rejects.toThrow(changed);
  await expect(detail()).resolves.toMatchObject({ rosterAt: nextRosterAt, proposalRosterAt: nextRosterAt });
});

it.each([
  { scenario: "during a known roster gap", beforeInspection: false, assignment: "round_robin" },
  ...["round_robin", "priority", "capacity_weighted"].map((assignment) => ({
    scenario: "before inspection with a mapped host absent from a " + assignment + " calendar",
    beforeInspection: true, assignment,
  })),
])("holds a signed booking $scenario and releases the next booking for the same email", async ({ beforeInspection, assignment }) => {
  const { h, approval, at, accept, save, spareId } = await rosterHistoryFixture(!beforeInspection);
  const rosterAt = at(5_000);
  const newHost = { id: "mem_kai", name: "Kai" };
  const bookedHost = beforeInspection ? newHost : host;
  let setupVersion = approval.version;
  if (beforeInspection) {
    await h.t.run(async ({ db }) => {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const userId = await db.insert("users", {
        tenantId: h.tenantId, role: "closer", isActive: true,
        workosUserId: "user_kai", email: "kai@example.com",
      });
      await db.patch("calvanaConnections", conn._id, {
        catalog: {
          ...conn.catalog,
          members: [...conn.catalog.members, {
            ...newHost, email: "kai@example.org", active: true, takesCalls: true, pickable: true,
          }],
          calendars: conn.catalog.calendars.map((calendar) => calendar.id === booking.calendar.id
            ? { ...calendar, health: "operational", policy: {
              assignment, formId: null, bufferBefore: 0, bufferAfter: 0,
              minimumNotice: 0, windowDays: 30, capacities: [1, 1],
            } }
            : calendar),
        },
        mappings: { ...conn.mappings!, hosts: [...conn.mappings!.hosts, { memberId: newHost.id, userId }] },
      });
    });
    const setup = await save();
    setupVersion = setup.version;
    // The current roster stamp came from a different calendar before this
    // booking. The shared calendar still lists only its two original hosts.
    await accept([host.id, nextHost.id], at(4_000), rosterAt, setup, spareId);
  } else {
    await accept([host.id, nextHost.id], at(4_000), rosterAt);
  }
  vi.setSystemTime(at(9_000));

  const signedCreation = (revision: number, bookedAt: number, fields: Partial<typeof booking>) =>
    JSON.stringify({
      ...JSON.parse(delivery("booking.created", revision, {
        ...booking, ...fields, booked_at: iso(bookedAt), updated_at: iso(bookedAt),
        booked_by: null, channel: null, setter: null, url_params: {},
      })),
      timestamp: iso(bookedAt),
      actor: { type: "prospect" },
    });
  const raw = signedCreation(1, at(beforeInspection ? 6_000 : 3_000), { host: bookedHost });
  const laterId = "bkg_after_roster_hold";
  const laterRaw = signedCreation(2, at(7_000), {
    ...slot(48), id: laterId, submission_id: "sub_after_roster_hold",
  });
  const earlier = (await h.receive(raw, { signed: true }))!;
  const later = (await h.receive(laterRaw, { signed: true }))!;
  expect(earlier.identityKey).toEqual(expect.any(String));
  expect(later.identityKey).toBe(earlier.identityKey);

  const process = (id: Id<"calvanaReceipts">) => h.t.action(internal.calvana.inbox.process, { id });
  await process(later._id);
  expect((await h.state()).receipts[1]).toMatchObject({
    _id: later._id, state: "held", reason: "waiting_for_earlier_booking",
  });
  await process(earlier._id);

  const released = await h.state();
  const held = released.receipts[0];
  expect(held).toMatchObject({
    _id: earlier._id, state: "held", fromLog: false, reason: "Check the calendar’s host list when this booking was made.",
    body: earlier.body, proposalRosterAt: rosterAt,
    proposal: {
      after: Date.parse(booking.start_at), afterHost: bookedHost.name,
      afterCloser: beforeInspection ? "kai@example.com" : "closer@example.com",
      program: "Blue", setupVersion, status: "scheduled", requiresOwner: false,
    },
  });
  expect(held.identityKey).toBeUndefined();
  expect(await open({ tenantId: h.tenantId, workspaceId }, "event:" + held.eventId, held.body!)).toBe(raw);
  expect(released.receipts[1]).toMatchObject({ _id: later._id, state: "pending" });
  expect(released).toMatchObject({ meetings: [], leads: [], deals: [], credits: [] });

  const alerts = () => h.t.run(async ({ db }) =>
    (await db.system.query("_scheduled_functions").take(50)).filter(
      (job) => job.name === "slack/heldBookingNotify:post",
    ));
  expect(await alerts()).toHaveLength(0);
  expect(await h.receive(raw, { signed: true })).toEqual(held);
  expect(await h.t.query(internal.calvana.inbox.heldAlert, { id: earlier._id })).toBeNull();
  const status = await h.admin.query(api.calvana.settings.status, {});
  expect(status.held.find((r) => r.id === earlier._id)).toMatchObject({
    checkOnly: true, mayReview: false, canSkipRoster: true, reason: held.reason,
  });
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id: earlier._id, decision: "retry", setupVersion, proposalRosterAt: rosterAt, rosterAt,
  })).rejects.toThrow("Check the calendar’s host list");
  expect(await h.state()).toEqual(released);
  expect(await alerts()).toHaveLength(0);

  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    const checks = (await db.system.query("_scheduled_functions").take(50))
      .filter((job) => job.name === "calvana/connections:recheckRoster");
    expect(checks).toHaveLength(beforeInspection ? 1 : 0);
    if (beforeInspection) {
      expect(conn.rosterRecheckAt).toBeGreaterThan(Date.now());
      // A normal inspection can win the race with the scheduled recheck.
      await db.patch("calvanaConnections", conn._id, { rosterRecheckAt: undefined });
    }
  });
  await h.t.finishAllScheduledFunctions(vi.runAllTimers);
  const applied = await h.state();
  expect(applied.receipts).toEqual([held, expect.objectContaining({ _id: later._id, state: "applied" })]);
  expect(applied.meetings).toMatchObject([{ calvanaBookingId: laterId }]);
  expect(applied.leads).toHaveLength(1);
  await expect(h.admin.mutation(api.calvana.inbox.review, {
    id: earlier._id, decision: "dismiss",
  })).rejects.toThrow("Check this booking against the existing person");
});

it.each(["Direct", "inactive", "unmapped", "staff"])(
  "keeps the ordinary off-calendar hold for a %s booking before roster inspection",
  async (scenario) => {
    const h = await harness({ direct: scenario === "Direct", singleHost: true });
    await h.t.run(async ({ db }) => {
      const conn = (await db.get("calvanaConnections", h.connectionId))!;
      const { catalog, mappings } = conn;
      catalog.calendars[0].policy = {
        assignment: "round_robin", formId: null, bufferBefore: 0, bufferAfter: 0,
        minimumNotice: 0, windowDays: 30, capacities: [1],
      };
      if (scenario === "inactive") catalog.members[1].active = false;
      if (scenario === "unmapped") mappings!.hosts.pop();
      await db.patch("calvanaConnections", conn._id, { catalog, mappings });
    });
    const row = await h.apply(JSON.stringify({
      ...JSON.parse(delivery("booking.created", 1, {
        ...booking, host: nextHost, booked_by: scenario === "staff" ? host : null,
      })),
      actor: { type: "prospect" },
    }));
    expect(row).toMatchObject({
      state: "held", reason: "Check the actual calendar, form and host against the approved route.",
    });
    expect(row?.proposal).toBeUndefined();
  },
);

it.each(["api", "new setup", "Direct", "personal"])(
  "keeps the historical route check for a roster gap after %s",
  async (scenario) => {
    const { h, at, accept } = await rosterHistoryFixture();
    await accept([host.id, nextHost.id], at(4_000), at(5_000));
    vi.setSystemTime(at(7_000));
    if (scenario === "new setup") await h.saveMappings();
    if (scenario === "Direct" || scenario === "personal") {
      await h.t.run(async ({ db }) => {
        const { mappings } = (await db.get("calvanaConnections", h.connectionId))!;
        if (scenario === "Direct") mappings!.calendars[0].programId = null;
        else mappings!.forms[0].purpose = "personal";
        await db.patch("calvanaConnections", h.connectionId, { mappings });
      });
    }
    const raw = JSON.stringify({
      ...JSON.parse(delivery("booking.created", 1, {
        ...booking, booked_at: iso(at(3_000)), booked_by: null, url_params: {},
      })),
      actor: scenario === "api" ? { type: "api_key", api_key_id: "key_other" } : { type: "prospect" },
    });
    const row = await h.apply(raw);
    expect(row?.reason).toContain("original Calvana route");
    expect(row?.proposal).toBeDefined();
  },
);

it("preserves program review when an absent host booked before a cached setup save", async () => {
  const { h, at } = await rosterHistoryFixture();
  await h.t.run(async ({ db }) => {
    const { catalog } = (await db.get("calvanaConnections", h.connectionId))!;
    catalog.calendars[0].policy = {
      assignment: "round_robin", formId: null, bufferBefore: 0, bufferAfter: 0,
      minimumNotice: 0, windowDays: 30, capacities: [1],
    };
    await db.patch("calvanaConnections", h.connectionId, { catalog });
  });
  vi.setSystemTime(at(5_000));
  const programId = await h.t.run(async ({ db }) => db.insert("tenantPrograms", {
    tenantId: h.tenantId, name: "Green", normalizedName: "green", linkCode: "green",
    createdByUserId: h.adminId, createdAt: Date.now(), updatedAt: Date.now(),
  }));
  await h.t.run(async ({ db }) => {
    const { mappings } = (await db.get("calvanaConnections", h.connectionId))!;
    mappings!.calendars[0].programId = programId;
    await db.patch("calvanaConnections", h.connectionId, { mappings });
  });
  await h.saveMappings();
  const raw = JSON.stringify({
    ...JSON.parse(delivery("booking.created", 1, {
      ...booking, host: nextHost, booked_at: iso(at(3_000)), booked_by: null, url_params: {},
    })),
    actor: { type: "prospect" },
  });
  const row = await h.apply(raw);
  expect(row?.reason).toContain("original Calvana route");
  expect(row?.proposal?.program).toBe("Green");
});

it.each(["same prospect", "same contact", "unrelated person"])(
  "checks %s against a later call before skipping a roster hold",
  async (scenario) => {
    const { h, at, accept } = await rosterHistoryFixture();
    await accept([host.id, nextHost.id], at(4_000), at(5_000));
    vi.setSystemTime(at(7_000));
    const raw = JSON.stringify({
      ...JSON.parse(delivery("booking.created", 1, {
        ...booking, booked_at: iso(at(3_000)), booked_by: null, url_params: {},
      })),
      actor: { type: "prospect" },
    });
    const { _id: id } = (await h.receive(raw, { signed: true }))!;
    await h.t.mutation(internal.calvana.inbox.commit, { id, raw, generation: 1 });
    const original = (await h.state()).receipts[0];
    expect(original.reason).toContain("calendar’s host list");
    const later = await h.apply(delivery("booking.created", 2, {
      ...booking, ...slot(48), id: "bkg_after_hold", submission_id: "sub_after_hold",
      booked_at: iso(at(6_000)), url_params: {},
      prospect: {
        id: scenario === "same prospect" ? booking.prospect.id : "pro_other",
        email: scenario === "same contact" ? booking.prospect.email : "other@example.org",
      },
    }));
    expect(later?.state).toBe("applied");
    const skip = h.admin.mutation(api.calvana.inbox.review, { id, decision: "dismiss" });
    if (scenario === "unrelated person") {
      await skip;
      expect((await h.state()).receipts[0]).toMatchObject({ state: "ignored", reviewedBy: h.adminId });
    } else {
      await expect(skip).rejects.toThrow("Check this booking against the existing person");
      expect((await h.state()).receipts[0]).toEqual(original);
    }
    expect((await h.state()).meetings).toMatchObject([{ calvanaBookingId: "bkg_after_hold" }]);
  },
);

it.each([false, true])("holds an affected signed booking during roster deferral (stamped: %s)", async (stamped) => {
  const { h, at, accept, spareId } = await rosterHistoryFixture();
  if (stamped) await accept([host.id, nextHost.id], at(4_000), at(5_000));
  vi.setSystemTime(at(10_000));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    rosterPending: {
      calendarIds: [booking.calendar.id],
      previousCheckedAt: at(stamped ? 4_000 : 2_000),
      observedAt: at(7_000),
      attempts: 1,
    },
  }));

  const signedCreation = (revision: number, bookedAt: number, fields: Partial<typeof booking>) =>
    JSON.stringify({
      ...JSON.parse(delivery("booking.created", revision, {
        ...booking, ...fields, booked_at: iso(bookedAt), updated_at: iso(bookedAt),
        booked_by: null, channel: null, setter: null, url_params: {},
      })),
      timestamp: iso(bookedAt),
      actor: { type: "prospect" },
    });
  const raw = signedCreation(1, at(8_000), {});
  const laterId = "bkg_spare_during_roster_deferral";
  const laterRaw = signedCreation(2, at(9_000), {
    ...slot(48), id: laterId, calendar: { id: spareId }, submission_id: "sub_spare_during_roster_deferral",
  });
  const earlier = (await h.receive(raw, { signed: true }))!;
  const later = (await h.receive(laterRaw, { signed: true }))!;
  expect(earlier.identityKey).toEqual(expect.any(String));
  expect(later.identityKey).toBe(earlier.identityKey);

  const process = (id: Id<"calvanaReceipts">) => h.t.action(internal.calvana.inbox.process, { id });
  await process(later._id);
  expect((await h.state()).receipts[1]).toMatchObject({ state: "held", reason: "waiting_for_earlier_booking" });
  await process(earlier._id);

  const released = await h.state();
  const held = released.receipts[0];
  expect(held).toMatchObject({
    _id: earlier._id, state: "held", fromLog: false, body: earlier.body,
    reason: "Check the calendar’s host list when this booking was made.",
  });
  expect(held.identityKey).toBeUndefined();
  expect(await open({ tenantId: h.tenantId, workspaceId }, "event:" + held.eventId, held.body!)).toBe(raw);
  expect(released.receipts[1]).toMatchObject({ _id: later._id, state: "pending" });
  expect(released).toMatchObject({ meetings: [], leads: [], deals: [], credits: [] });
  expect(await h.t.run(async ({ db }) => (await db.system.query("_scheduled_functions").take(50))
    .some((job) => job.name === "slack/heldBookingNotify:post"))).toBe(false);

  await process(later._id);
  const applied = await h.state();
  expect(applied.receipts).toEqual([held, expect.objectContaining({ _id: later._id, state: "applied" })]);
  expect(applied.meetings).toMatchObject([{ calvanaBookingId: laterId, calvanaCalendarId: spareId }]);
});

it("keeps a transfer pending during a host check and resumes it under the verified pool", async () => {
  const { h, at, accept } = await rosterHistoryFixture(false);
  const initial = { ...booking, booked_at: iso(at(1_000)) };
  expect((await h.apply(delivery("booking.created", 1, initial)))?.state).toBe("applied");
  const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host });
  const row = (await h.receive(raw, { signed: true }))!;
  const before = await h.state();
  vi.setSystemTime(at(3_000));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    rosterPending: {
      calendarIds: [booking.calendar.id], previousCheckedAt: at(2_000), observedAt: at(3_000), attempts: 1,
    },
  }));
  const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
  await commit();
  const waiting = await h.state();
  expect(waiting.receipts[1]).toMatchObject({ state: "pending", body: row.body });
  expect(waiting.meetings).toEqual(before.meetings);
  expect(waiting.deals).toEqual(before.deals);
  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: undefined }));
  await commit();
  const final = await h.state();
  expect(final.receipts[1].state).toBe("applied");
  expect(final.meetings[0].calvanaHostId).toBe(nextHost.id);
  expect(final.deals).toEqual(before.deals);
  expect(final.credits).toEqual(before.credits);
});

async function pendingHostCheck(h: Awaited<ReturnType<typeof harness>>) {
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", h.connectionId, { rosterPending: {
      calendarIds: [booking.calendar.id], previousCheckedAt: conn.checkedAt, observedAt: Date.now(), attempts: 1,
    } });
  });
}

it("rechecks the calendar before a deal handoff while host verification is pending", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  await h.apply(delivery("booking.host_changed", 2, { ...booking, host: nextHost }, { host }));
  const before = await h.state();
  const args = { meetingId: before.meetings[0]._id };
  const options = (await h.admin.query(api.calvana.scheduling.options, args))!;
  expect(options.booking?.transfer).toBeDefined();
  await pendingHostCheck(h);
  const { fromUserId, toUserId, updatedAt } = options.booking!.transfer!;
  await expect(h.admin.mutation(api.calvana.scheduling.completeHandoff, {
    ...args, fromUserId, toUserId, updatedAt, version: options.version, generation: options.generation, revision: 2,
  })).rejects.toThrow("settings changed");
  expect((await h.admin.query(api.calvana.scheduling.options, args))?.booking?.transfer).toBeUndefined();
  const after = await h.state();
  expect(after.deals).toEqual(before.deals);
  expect(after.credits).toEqual(before.credits);
});

it("applies each verified same-host move after import during a pending host check", async () => {
  const h = await harness();
  const baselineAt = now + 1_500;
  vi.setSystemTime(baselineAt);
  const copy = (await h.t.mutation(internal.calvana.sync.observe, {
    tenantId: h.tenantId, generation: 1, at: baselineAt, raw: JSON.stringify(booking),
  }))!;
  await h.admin.mutation(api.calvana.inbox.review, { id: copy, decision: "retry" });
  await h.t.mutation(internal.calvana.sync.adopt, { id: copy, generation: 1, raw: JSON.stringify(booking) });
  vi.setSystemTime(now + 100_000);
  const key = await seal({ tenantId: h.tenantId, workspaceId }, "key", "calvana_fixture_key");
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { key }));
  await pendingHostCheck(h);
  for (const [revision, from, to] of [[2, 24, 30], [3, 30, 24]]) {
    const latest = { ...booking, ...slot(to), updated_at: iso(now + revision * 1000) };
    const raw = delivery("booking.rescheduled", revision, latest, slot(from));
    const event = (await h.receive(raw, { signed: true }))!;
    const fetch = vi.fn(async (url: string) => Response.json(new URL(url).pathname === "/v1/events"
      ? { data: [JSON.parse(raw)], has_more: false, next_cursor: null } : latest));
    vi.stubGlobal("fetch", fetch);
    await h.t.action(internal.calvana.inbox.process, { id: event._id });
    expect(fetch).toHaveBeenCalledTimes(2);
    const state = await h.state();
    expect(state.receipts.find((r) => r._id === event._id)?.state).toBe("applied");
    expect(state.meetings.filter((m) => m.status === "scheduled")).toMatchObject([{
      scheduledAt: Date.parse(latest.start_at), assignedCloserId: h.firstId,
    }]);
    expect(state.deals).toMatchObject([{ assignedCloserId: h.firstId }]);
  }
  const { deals, receipts } = await h.state();
  await expectCalvanaSettlements(h, deals[0], receipts.map((receipt) => ({ receipt })));
});

it("checks a different scheduled invitation's pending calendar before the handoff", async () => {
  const h = await twoSlots();
  const other = { ...booking, id: "bkg_later", submission_id: "sub_later", ...slot(70), booked_at: iso(now + 1000) };
  for (const [index, b] of [booking, other].entries()) {
    expect((await h.apply(delivery("booking.host_changed", index + 3, { ...b, host: nextHost }, { host })))?.state)
      .toBe("applied");
  }
  const input = {
    meetingId: h.a._id, version: 0, generation: 1, revision: 3, updatedAt: h.deal.updatedAt,
    fromUserId: h.firstId, toUserId: h.secondId,
  };
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    const otherCalendar = { ...conn.catalog.calendars[0], id: "cal_other" };
    await db.patch("meetings", h.b._id, { calvanaCalendarId: otherCalendar.id });
    await db.patch("calvanaConnections", h.connectionId, {
      catalog: { ...conn.catalog, calendars: [...conn.catalog.calendars, otherCalendar] },
      rosterPending: {
        calendarIds: [otherCalendar.id], previousCheckedAt: conn.checkedAt, observedAt: Date.now(), attempts: 1,
      },
    });
  });
  await expect(h.admin.mutation(api.calvana.scheduling.completeHandoff, input)).rejects.toThrow("settings changed");
  expect((await h.state()).deals[0].assignedCloserId).toBe(h.firstId);
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: undefined }));
  await h.admin.mutation(api.calvana.scheduling.completeHandoff, input);
  expect((await h.state()).deals[0].assignedCloserId).toBe(h.secondId);
});

const thirdTransferHost = { id: "mem_kim", name: "Kim" };

async function addThirdTransferHost(h: Awaited<ReturnType<typeof harness>>) {
  return h.t.run(async ({ db }) => {
    const closerId = await db.insert("users", {
      tenantId: h.tenantId, workosUserId: "user_kim", email: "kim@example.com",
      role: "closer", isActive: true,
    });
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    await db.patch("calvanaConnections", conn._id, {
      catalog: {
        ...conn.catalog,
        members: [...conn.catalog.members, {
          ...thirdTransferHost, email: "kim@example.org", active: true, takesCalls: true, pickable: true,
        }],
        calendars: conn.catalog.calendars.map((calendar) => calendar.id === booking.calendar.id
          ? { ...calendar, hosts: [...calendar.hosts, thirdTransferHost.id] }
          : calendar),
      },
      mappings: {
        ...conn.mappings!,
        hosts: [...conn.mappings!.hosts, { memberId: thirdTransferHost.id, userId: closerId }],
      },
    });
    return closerId;
  });
}

async function applySignedTransferFixtureEvent(h: Awaited<ReturnType<typeof harness>>, raw: string) {
  const receipt = (await h.receive(raw, { signed: true }))!;
  await h.t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation: 1 });
  return h.t.run(({ db }) => db.get("calvanaReceipts", receipt._id));
}

async function applySignedHostChange(
  h: Awaited<ReturnType<typeof harness>>,
  invitation: typeof booking,
  revision: number,
  from: typeof host,
  to: typeof host,
) {
  vi.setSystemTime(Date.now() + 1000);
  const timestamp = iso(Date.now());
  const envelope = originalEnvelope(delivery(
    "booking.host_changed", revision, { ...invitation, host: to, updated_at: timestamp }, { host: from }, staffActor,
  ));
  return applySignedTransferFixtureEvent(h, JSON.stringify({ ...envelope, timestamp }));
}

function transferProjection(h: Awaited<ReturnType<typeof harness>>, meetingId: Id<"meetings">) {
  const projection = () => h.t.run(({ db }) => db.query("meetingProjections")
    .withIndex("by_meetingId", (q) => q.eq("meetingId", meetingId)).unique());
  async function project() {
    const queued = await projection();
    expect(queued?.status).toBe("queued");
    await h.t.mutation(internal.operations.meetingStats.project, {
      projectionId: queued!._id, generation: queued!.generation,
    });
    return projection();
  }
  return { projection, project };
}

function transferEvents(h: Awaited<ReturnType<typeof harness>>, meetingId: Id<"meetings">) {
  return h.t.run(async ({ db }) => (
    await db.query("domainEvents")
      .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
        q.eq("tenantId", h.tenantId).eq("entityType", "meeting").eq("entityId", meetingId))
      .take(10)
  ).filter((event) => event.eventType === "meeting.reassigned"));
}

it("keeps the booked closer and records each leg of an on-calendar host return", async () => {
  const h = await harness();
  const thirdId = await addThirdTransferHost(h);
  const upcoming = {
    ...booking, id: "bkg_later", submission_id: "sub_later", ...slot(70), booked_at: iso(now + 1000),
  };
  for (const [index, invitation] of [booking, upcoming].entries()) {
    expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", index + 1, invitation)))
      .toMatchObject({ state: "applied", fromLog: false });
  }
  const { deals: [deal], meetings: [sibling, meeting] } = await h.state();
  vi.setSystemTime(sibling.scheduledAt);
  await h.admin.mutation(api.closer.payments.logPayment, {
    opportunityId: deal._id, meetingId: sibling._id, programId: h.programId,
    amount: 100, currency: "USD", paymentType: "deposit",
  });
  const payments = () => h.t.run(({ db }) => db.query("paymentRecords")
    .withIndex("by_opportunityId_and_recordedAt", (q) => q.eq("opportunityId", deal._id)).take(5));
  const ledger = await payments();
  expect(ledger).toMatchObject([{ meetingId: sibling._id, attributedCloserId: h.firstId, amountMinor: 10_000 }]);
  const before = await h.state();
  expect(before.deals).toMatchObject([{ _id: deal._id, assignedCloserId: h.firstId, outcome: "won" }]);
  const bookedCredit = before.credits.filter((credit) =>
    credit.meetingId === meeting._id && credit.source.kind === "booking_closer");
  expect(bookedCredit).toMatchObject([{
    role: "closer", opportunityId: deal._id, meetingScheduledAt: meeting.scheduledAt,
    attributedAt: meeting.createdAt, source: { kind: "booking_closer", userId: h.firstId },
  }]);

  const { project } = transferProjection(h, meeting._id);
  const verifyProjection = async (assignedCloserId: Id<"users">) => {
    expect(await project()).toMatchObject({ status: "applied", contribution: { assignedCloserId } });
  };
  await verifyProjection(h.firstId);
  const history: Array<{ at: number; fromCloserId: Id<"users">; toCloserId: Id<"users"> }> = [];
  const changes = [
    [host, h.firstId, nextHost, h.secondId],
    [nextHost, h.secondId, thirdTransferHost, thirdId],
    [thirdTransferHost, thirdId, host, h.firstId],
  ] as const;
  for (const [index, [from, fromCloserId, to, toCloserId]] of changes.entries()) {
    expect(await applySignedHostChange(h, upcoming, index + 3, from, to))
      .toMatchObject({ state: "applied", fromLog: false, meetingId: meeting._id });
    history.push({ at: Date.now(), fromCloserId, toCloserId });

    const after = await h.state();
    expect(after.meetings).toMatchObject([before.meetings[0], {
      _id: meeting._id, opportunityId: deal._id, calvanaBookingId: upcoming.id,
      calvanaHostId: to.id, calvanaCalendarId: meeting.calvanaCalendarId,
      calvanaFormId: meeting.calvanaFormId, calvanaProspectId: meeting.calvanaProspectId,
      scheduledAt: meeting.scheduledAt, durationMinutes: meeting.durationMinutes, status: "scheduled",
      assignedCloserId: toCloserId, reassignedFromCloserId: h.firstId,
    }]);
    expect(after.credits).toEqual(before.credits);
    expect(after.deals).toEqual(before.deals);
    expect(await payments()).toEqual(ledger);
    await verifyProjection(toCloserId);
    const events = await transferEvents(h, meeting._id);
    expect(events.map((event) => ({
      at: event.occurredAt, source: event.source, metadata: JSON.parse(event.metadata!),
    }))).toEqual(history.map(({ at, fromCloserId, toCloserId }) => ({
      at, source: "pipeline", metadata: { source: "calvana", opportunityId: deal._id, fromCloserId, toCloserId },
    })));
  }

  const detail = api.closer.meetingDetail.getMeetingDetail;
  const args = { meetingId: meeting._id };
  expect(await h.closer.query(detail, args)).toMatchObject({ reassignmentInfo: null });
  const formerHost = h.t.withIdentity({ subject: "user_kim", org_id: "org_test" });
  await expect(formerHost.query(detail, args)).rejects.toThrow("Not your meeting");
});

async function expectHeldHostChange(
  h: Awaited<ReturnType<typeof harness>>,
  revision: number,
  from: typeof host,
  to: typeof host,
) {
  const { receipts, ...before } = await h.state();
  const [meeting] = before.meetings;
  const events = await transferEvents(h, meeting._id);
  const previous = await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id));
  const held = await applySignedHostChange(h, booking, revision, from, to);
  expect(held).toMatchObject({ state: "held", reason: expect.any(String), fromLog: false, body: expect.any(String) });
  const { receipts: afterReceipts, ...after } = await h.state();
  expect(after).toEqual(before);
  expect(afterReceipts).toEqual([...receipts, held]);
  expect(await transferEvents(h, meeting._id)).toEqual(events);
  expect(await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id))).toMatchObject({
    applied: previous!.applied, meetingId: meeting._id,
  });
}

it.each([
  "complete history",
  "owner snapshot only",
  "followed by a move",
  "move after 50 receipts",
  "move after 50 events",
  "missing first event",
  "too many events to verify",
  "extra reassigned event after unrelated updates",
  "extra restored event after unrelated updates",
  "wrong event source",
  "wrong provider metadata",
  "wrong final destination",
  "missing first receipt",
  "missing final receipt",
  "mismatched receipt timestamp",
  "tied event times",
  "different receipt workspace",
  "wrong legacy marker",
] as const)("checks Calvana host history before repairing the marker (%s)", async (scenario) => {
  const h = await harness();
  const thirdId = await addThirdTransferHost(h);
  expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", 1)))
    .toMatchObject({ state: "applied" });
  const firstReceipt = (await applySignedHostChange(h, booking, 2, host, nextHost))!;
  const secondReceipt = (await applySignedHostChange(h, booking, 3, nextHost, thirdTransferHost))!;
  const { meetings: [meeting], deals, credits } = await h.state();
  expect(meeting).toMatchObject({
    assignedCloserId: thirdId,
    calvanaHostId: thirdTransferHost.id,
    reassignedFromCloserId: h.firstId,
  });
  expect(credits.filter((credit) => credit.source.kind === "booking_closer")).toMatchObject([{
    tenantId: h.tenantId,
    meetingId: meeting._id,
    opportunityId: meeting.opportunityId,
    meetingScheduledAt: meeting.scheduledAt,
    attributedAt: meeting.createdAt,
    role: "closer",
    source: { kind: "booking_closer", userId: h.firstId },
  }]);

  const [firstEvent, secondEvent] = await transferEvents(h, meeting._id);
  for (const [event, receipt, fromCloserId, toCloserId] of [
    [firstEvent, firstReceipt, h.firstId, h.secondId],
    [secondEvent, secondReceipt, h.secondId, thirdId],
  ] as const) {
    expect(receipt).toMatchObject({
      tenantId: h.tenantId,
      workspaceId,
      subjectId: booking.id,
      meetingId: meeting._id,
      state: "applied",
      type: "booking.host_changed",
      occurredAt: event.occurredAt,
    });
    expect(event).toMatchObject({
      tenantId: h.tenantId, entityType: "meeting", entityId: meeting._id, source: "pipeline",
    });
    expect(JSON.parse(event.metadata!)).toMatchObject({
      source: "calvana", opportunityId: meeting.opportunityId, fromCloserId, toCloserId,
    });
  }

  const detail = () => h.admin.query(api.closer.meetingDetail.getMeetingDetail, { meetingId: meeting._id });
  const reassignmentInfo = {
    reassignedFromCloserName: "jo@example.com",
    reassignedAt: secondReceipt.occurredAt,
  };
  if (scenario === "complete history") {
    expect(await detail()).toMatchObject({ reassignmentInfo });
  }

  await h.t.run(async ({ db }) => {
    // The old writer replaced the marker with the previous host on every leg.
    await db.patch("meetings", meeting._id, {
      reassignedFromCloserId: scenario === "wrong legacy marker" ? thirdId : h.secondId,
    });
    switch (scenario) {
      case "missing first event":
        await db.delete("domainEvents", firstEvent._id);
        break;
      case "too many events to verify":
      case "extra reassigned event after unrelated updates":
      case "extra restored event after unrelated updates": {
        const event = { tenantId: h.tenantId, entityType: "meeting" as const, entityId: meeting._id, source: "pipeline" as const };
        const at = secondEvent.occurredAt;
        const updates = scenario === "too many events to verify" ? 257 : 60;
        for (let i = 1; i <= updates; i++) {
          await db.insert("domainEvents", { ...event, eventType: "meeting.updated", occurredAt: at + i * 10 });
        }
        if (scenario === "too many events to verify") break;
        const restored = scenario === "extra restored event after unrelated updates";
        await db.insert("domainEvents", {
          ...event,
          eventType: restored ? "meeting.restored" : "meeting.reassigned",
          occurredAt: at + 555,
          fromStatus: restored ? "canceled" : "scheduled",
          toStatus: "scheduled",
          metadata: JSON.stringify({
            source: "calvana", opportunityId: meeting.opportunityId, fromCloserId: thirdId, toCloserId: h.firstId,
          }),
        });
        break;
      }
      case "wrong event source":
        await db.patch("domainEvents", firstEvent._id, { source: "admin" });
        break;
      case "wrong provider metadata":
        await db.patch("domainEvents", firstEvent._id, {
          metadata: JSON.stringify({ ...JSON.parse(firstEvent.metadata!), source: "calendly" }),
        });
        break;
      case "wrong final destination":
        await db.patch("domainEvents", secondEvent._id, {
          metadata: JSON.stringify({ ...JSON.parse(secondEvent.metadata!), toCloserId: h.firstId }),
        });
        break;
      case "missing first receipt":
        await db.delete("calvanaReceipts", firstReceipt._id);
        break;
      case "missing final receipt":
        await db.delete("calvanaReceipts", secondReceipt._id);
        break;
      case "tied event times":
        await db.patch("domainEvents", firstEvent._id, { occurredAt: secondEvent.occurredAt });
        await db.patch("calvanaReceipts", firstReceipt._id, { occurredAt: secondEvent.occurredAt });
        break;
      case "different receipt workspace":
        await db.patch("calvanaReceipts", firstReceipt._id, { workspaceId: workspaceId + "-other" });
        break;
      case "mismatched receipt timestamp":
        await db.patch("calvanaReceipts", firstReceipt._id, { occurredAt: firstReceipt.occurredAt + 1 });
        break;
    }
  });

  if (scenario === "owner snapshot only") {
    await h.t.run(({ db }) => db.patch("users", h.adminId, { role: "tenant_master" }));
    const raw = JSON.stringify({ ...booking, host: nextHost, updated_at: iso(Date.now()) });
    const copy = (await h.t.mutation(internal.calvana.sync.observe, {
      tenantId: h.tenantId, generation: 1, at: Date.now(), raw,
    }))!;
    await h.admin.mutation(api.calvana.inbox.review, { id: copy, decision: "retry" });
    const before = await h.state();
    await expect(h.t.mutation(internal.calvana.sync.adopt, { id: copy, generation: 1, raw }))
      .rejects.toThrow(/original booking closer/);
    expect(await h.state()).toEqual(before);
    return;
  }
  if (scenario === "followed by a move" || scenario === "move after 50 receipts" || scenario === "move after 50 events") {
    const revision = scenario === "move after 50 receipts" ? 51 : 4;
    await h.t.run(async (ctx) => {
      const cursor = (await objectState(ctx, h.tenantId, booking.id))!;
      for (let i = 4; i < revision; i++) {
        await ctx.db.insert("calvanaReceipts", {
          tenantId: h.tenantId, workspaceId, subjectId: booking.id, eventId: "evt_update_" + i,
          type: "booking.updated", revision: i, state: "applied", meetingId: meeting._id,
          occurredAt: Date.now(), receivedAt: Date.now(),
        });
      }
      await ctx.db.patch("calvanaObjects", cursor._id, { applied: revision - 1, observed: revision - 1 });
      if (scenario === "move after 50 events") {
        const prior = await ctx.db.query("domainEvents")
          .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
            q.eq("tenantId", h.tenantId).eq("entityType", "meeting").eq("entityId", meeting._id)).take(50);
        for (let i = prior.length; i < 50; i++) {
          await ctx.db.insert("domainEvents", {
            tenantId: h.tenantId, entityId: meeting._id, entityType: "meeting",
            source: "pipeline", eventType: "meeting.updated", occurredAt: Date.now(),
          });
        }
      }
    });
    expect(await detail()).toMatchObject({ reassignmentInfo });
    const moved = { ...booking, ...slot(8), host: thirdTransferHost };
    const move = delivery("booking.brought_forward", revision, moved, { ...slot(24), host: thirdTransferHost });
    expect(await applySignedTransferFixtureEvent(h, move)).toMatchObject({ state: "applied" });
    const [original, replacement] = (await h.state()).meetings;
    expect(replacement.rescheduledFromMeetingId).toBe(original._id);
    expect(await detail()).toMatchObject({ reassignmentInfo });
    expect(await h.admin.query(api.closer.meetingDetail.getMeetingDetail, { meetingId: replacement._id }))
      .toMatchObject({ reassignmentInfo: null });
    return;
  }
  if (scenario !== "complete history") {
    expect(await detail()).toMatchObject({ reassignmentInfo: null });
    await expectHeldHostChange(h, 4, thirdTransferHost, host);
    return;
  }

  expect(await detail()).toMatchObject({ reassignmentInfo });
  expect(await applySignedHostChange(h, booking, 4, thirdTransferHost, host)).toMatchObject({
    state: "applied", meetingId: meeting._id, revision: 4,
  });
  expect(await h.state()).toMatchObject({
    deals,
    credits,
    meetings: [{
      _id: meeting._id,
      opportunityId: meeting.opportunityId,
      assignedCloserId: h.firstId,
      calvanaHostId: host.id,
      reassignedFromCloserId: h.firstId,
    }],
  });
});

it.each(["another closer", "wrong team member", "wrong slot time", "missing", "duplicated"] as const)(
  "holds a host change when the immutable booking closer row is %s",
  async (corruption) => {
    const h = await harness();
    expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", 1))).toMatchObject({ state: "applied" });
    const { credits } = await h.state();
    const [credit] = credits.filter((row) => row.source.kind === "booking_closer");
    expect(credit).toMatchObject({ source: { kind: "booking_closer", userId: h.firstId } });
    await h.t.run(async ({ db }) => {
      switch (corruption) {
        case "another closer":
          await db.patch("dealAttributions", credit._id, {
            source: { kind: "booking_closer", userId: h.secondId },
          });
          break;
        case "wrong team member":
          expect(credit.teamMemberId).toBeDefined();
          await db.patch("users", h.firstId, { teamMemberId: undefined });
          break;
        case "wrong slot time":
          await db.patch("dealAttributions", credit._id, { meetingScheduledAt: credit.meetingScheduledAt! + 60_000 });
          break;
        case "missing":
          await db.delete("dealAttributions", credit._id);
          break;
        case "duplicated": {
          const { _id, _creationTime, ...row } = credit;
          await db.insert("dealAttributions", row);
          break;
        }
      }
    });

    await expectHeldHostChange(h, 2, host, nextHost);
  },
);

it.each(["approved join", "reversed lock", "missing lock"] as const)(
  "checks the exact team-member pair during a transfer with %s",
  async (scenario) => {
    const h = await harness();
    expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", 1))).toMatchObject({ state: "applied" });
    const { credits, deals } = await h.state();
    const from = credits.find((c) => c.source.kind === "booking_closer")!.teamMemberId!;
    const into = await h.t.run(async ({ db }) => {
      const id = await db.insert("teamMembers", {
        tenantId: h.tenantId, displayName: "Same closer", createdAt: now, updatedAt: now,
      });
      await db.patch("users", h.firstId, { teamMemberId: id });
      if (scenario !== "missing lock") {
        await db.insert("teamReviewDecisions", {
          tenantId: h.tenantId, decidedAt: now, decidedByUserId: h.adminId,
          key: scenario === "approved join" ? `joining:${from}:${id}` : `joining:${id}:${from}`,
        });
      }
      return id;
    });
    if (scenario !== "approved join") {
      await expectHeldHostChange(h, 2, host, nextHost);
      return;
    }
    expect(await applySignedHostChange(h, booking, 2, host, nextHost)).toMatchObject({ state: "applied" });
    expect(await h.state()).toMatchObject({
      credits, deals, meetings: [{ assignedCloserId: h.secondId, reassignedFromCloserId: h.firstId }],
    });
    await h.t.mutation(internal.team.review.continueJoin, {
      tenantId: h.tenantId, fromTeamMemberId: from, intoTeamMemberId: into,
    });
    const updated = (await h.state()).credits.filter((c) => c.source.kind === "booking_closer");
    expect(updated).toMatchObject([{ teamMemberId: into, source: { userId: h.firstId } }]);
    expect(await applySignedHostChange(h, booking, 3, nextHost, host)).toMatchObject({ state: "applied" });
  },
);

it("shows original booking credit beside the current Sales Calls host only when proven", async () => {
  const h = await harness();
  expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", 1))).toMatchObject({ state: "applied" });
  const getPage = api.operations.phoneSales.listPhoneSalesMeetings;
  const query = { paginationOpts: { numItems: 1, cursor: null } };
  const [first] = (await h.admin.query(getPage, query)).page;
  expect(first.bookedCloserName).toBeNull();
  expect(await applySignedHostChange(h, booking, 2, host, nextHost)).toMatchObject({ state: "applied" });
  const current = {
    meetingId: first.meetingId, assignedCloserName: "jo@example.com", bookedCloserName: first.assignedCloserName,
  };
  expect((await h.admin.query(getPage, query)).page).toMatchObject([current]);
  expect(await h.admin.query(api.operations.salesCallsDashboard.searchSalesCallsMeetings, {
    searchTerm: "Jane", start: now, end: now + 48 * 3_600_000,
  })).toMatchObject([current]);
  await expect(h.closer.query(getPage, query)).rejects.toThrow("Insufficient permissions");
  const closer = (await h.state()).credits.find((c) => c.source.kind === "booking_closer")!;
  const { _id, _creationTime, ...row } = closer;
  await h.t.run(({ db }) => db.insert("dealAttributions", row));
  expect((await h.admin.query(getPage, query)).page[0].bookedCloserName).toBeNull();
});

it.each([
  { result: "preserves booking credit", conflictingMarker: false },
  { result: "retains the cancellation review when the marker conflicts", conflictingMarker: true },
])("$result during a same-slot restore to a new host", async ({ conflictingMarker }) => {
  const h = await harness();
  const thirdId = await addThirdTransferHost(h);
  expect(await applySignedTransferFixtureEvent(h, delivery("booking.created", 1))).toMatchObject({ state: "applied" });
  const { meetings: [original], credits, deals: [deal] } = await h.state();
  expect(credits.filter((credit) => credit.source.kind === "booking_closer")).toMatchObject([
    { meetingId: original._id, source: { kind: "booking_closer", userId: h.firstId } },
  ]);
  expect(await applySignedHostChange(h, booking, 2, host, nextHost)).toMatchObject({ state: "applied" });

  function applyChange(type: string, revision: number, fields: object, previous: object) {
    vi.setSystemTime(Date.now() + 1000);
    const timestamp = iso(Date.now());
    const raw = delivery(type, revision, { ...booking, ...fields, updated_at: timestamp }, previous);
    return applySignedTransferFixtureEvent(h, JSON.stringify({ ...originalEnvelope(raw), timestamp }));
  }

  const outcome = { status: "cancelled", recorded_at: iso(Date.now() + 1000) };
  const canceled = await applyChange("booking.cancelled", 3, {
    host: nextHost, status: "cancelled", attendance: "cancelled", outcome, free: true,
  }, { status: "scheduled", attendance: "upcoming", outcome: null });
  expect(canceled).toMatchObject({ state: "applied", meetingId: original._id });
  const cursor = () => h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id));
  const beforeCursor = await cursor();
  expect(beforeCursor).toMatchObject({ applied: 3, cancellationReviewId: canceled!._id });

  const { project, projection } = transferProjection(h, original._id);
  const beforeProjection = await project();
  expect(beforeProjection).toMatchObject({
    status: "applied", contribution: { assignedCloserId: h.secondId, meetingStatus: "canceled" },
  });

  if (conflictingMarker) {
    await h.t.run(({ db }) => db.patch("meetings", original._id, { reassignedFromCloserId: h.secondId }));
  }
  const { receipts, ...before } = await h.state();
  const events = () => h.t.run(({ db }) => db.query("domainEvents")
    .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
      q.eq("tenantId", h.tenantId).eq("entityType", "meeting").eq("entityId", original._id))
    .take(10));
  const beforeEvents = await events();

  const restored = await applyChange("booking.restored", 4, { host: thirdTransferHost, outcome: null }, {
    host: nextHost, status: "cancelled", attendance: "cancelled", outcome,
  });
  const { receipts: afterReceipts, ...after } = await h.state();
  const afterEvents = await events();
  if (conflictingMarker) {
    expect(restored).toMatchObject({
      state: "held", fromLog: false, body: expect.any(String), reason: expect.stringMatching(/original booking closer/),
    });
    expect(afterReceipts).toEqual([...receipts, restored]);
    expect(after).toEqual(before);
    expect(afterEvents).toEqual(beforeEvents);
    expect(await projection()).toEqual(beforeProjection);
    expect(await cursor()).toEqual({ ...beforeCursor, observed: 4 });
    await expectCalvanaSettlements(h, deal, [{ receipt: receipts[0] }]);
    return;
  }

  expect(restored).toMatchObject({ state: "applied", fromLog: false, meetingId: original._id });
  expect(after.meetings).toMatchObject([{
    _id: original._id, scheduledAt: original.scheduledAt, durationMinutes: original.durationMinutes,
    status: "scheduled", calvanaHostId: thirdTransferHost.id,
    assignedCloserId: thirdId, reassignedFromCloserId: h.firstId,
  }]);
  expect(after.meetings[0].canceledAt).toBeUndefined();
  expect(after.credits).toEqual(credits);
  expect(after.deals).toMatchObject([{ _id: deal._id, assignedCloserId: h.firstId, stage: "booked", outcome: "open" }]);
  expect(await cursor()).toMatchObject({ applied: 4, meetingId: original._id });
  expect((await cursor())?.cancellationReviewId).toBeUndefined();
  expect(await project()).toMatchObject({
    status: "applied", contribution: { assignedCloserId: thirdId, meetingStatus: "scheduled" },
  });
  expect(afterEvents).toEqual([...beforeEvents, expect.objectContaining({
    eventType: "meeting.restored", source: "pipeline", fromStatus: "canceled", toStatus: "scheduled",
  })]);
  expect(JSON.parse(afterEvents.at(-1)!.metadata!)).toMatchObject({
    source: "calvana", opportunityId: deal._id, fromCloserId: h.secondId, toCloserId: thirdId,
  });
  await expectCalvanaSettlements(h, deal, [
    { receipt: receipts[0] }, { receipt: restored!, kind: "restored" },
  ]);
});

it("uses the replacement slot's own booking credit when its host changes", async () => {
  const h = await harness();
  await h.apply(delivery("booking.created", 1));
  const moved = { ...booking, ...slot(8), host: nextHost };
  expect((await h.apply(delivery("booking.brought_forward", 2, moved, { ...slot(24), host })))?.state).toBe("applied");
  const before = await h.state();
  const [first, replacement] = before.meetings;
  expect(before.credits.filter((c) => c.source.kind === "booking_closer")).toMatchObject([
    { meetingId: first._id, source: { userId: h.firstId } },
    { meetingId: replacement._id, source: { userId: h.secondId } },
  ]);
  expect(await applySignedHostChange(h, moved, 3, nextHost, host)).toMatchObject({ state: "applied" });
  const after = await h.state();
  expect(after.meetings).toMatchObject([first, {
    _id: replacement._id, assignedCloserId: h.firstId, reassignedFromCloserId: h.secondId,
  }]);
  expect(after.deals).toEqual(before.deals);
  expect(after.credits).toEqual(before.credits);
});

async function staffHostCommand(h: Awaited<ReturnType<typeof harness>>, state: "sending" | "uncertain") {
  return h.t.run(({ db }) => db.insert("bookingCommands", {
    tenantId: h.tenantId, userId: h.adminId, provider: "calvana", requestId: "change", key: "key",
    fingerprint: "fixture", version: 1, generation: 1, operation: "change_host", keyId: staffActor.api_key_id,
    providerBookingId: booking.id, calendarId: booking.calendar.id, hostId: nextHost.id,
    expectedRevision: 1, state, createdAt: Date.now(), updatedAt: Date.now(),
  }));
}

it.each([
  "removed", "staff removed", "rejoined", "inspection pending", "interrupted", "unknown interval",
  "failure", "failure while pending",
])(
  "keeps an on-calendar Retry protected if the host leaves before processing (%s)", async (state) => {
    const { h, at, accept } = await rosterHistoryFixture(false);
    const initial = { ...booking, booked_at: iso(at(1_000)) };
    await h.apply(delivery("booking.created", 1, initial));
    await h.t.run(({ db }) => db.patch("users", h.secondId, { isActive: false }));
    const command = state === "staff removed" ? await staffHostCommand(h, "uncertain") : undefined;
    const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host }, command ? staffActor : undefined);
    const row = (await h.receive(raw, { signed: true }))!;
    const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
    await commit();
    if (command) expect(await h.t.run(({ db }) => db.get("bookingCommands", command)))
      .toMatchObject({ state: "sent", eventId: row.eventId });
    await h.t.run(({ db }) => db.patch("users", h.secondId, { isActive: true }));
    await h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "retry" });
    const before = await h.state();
    expect(before.receipts[1]).toMatchObject({ state: "pending", transferCheck: false });
    if (state === "interrupted" || state === "unknown interval") {
      await accept([host.id, nextHost.id], at(6_000), at(7_000), undefined, undefined,
        state === "interrupted" ? [nextHost.id] : null);
    } else {
      await accept([host.id], at(4_000), at(5_000));
      if (!state.endsWith("removed")) await accept([host.id, nextHost.id], at(6_000), at(7_000));
    }
    const fail = () => h.t.mutation(internal.calvana.inbox.failed, {
      id: row._id, connection: { connectionId: h.connectionId, generation: 1 },
    });
    if (state.startsWith("failure"))
      await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { attempts: 3 }));
    if (state.endsWith("pending")) {
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
        rosterPending: {
          calendarIds: [booking.calendar.id], previousCheckedAt: at(6_000), observedAt: at(7_000), attempts: 1,
        },
      }));
      const pending = (await h.state()).receipts[1];
      await (state.startsWith("failure") ? fail() : commit());
      expect((await h.state()).receipts[1]).toEqual(pending);
      await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: undefined }));
    }
    await (state.startsWith("failure") ? fail() : commit());
    const after = await h.state();
    expect(after.receipts[1]).toMatchObject({
      state: "held", transferCheck: true, body: row.body, reviewedBy: h.adminId,
    });
    expect(await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id))).toMatchObject({
      applied: 1, observed: 2, transferReceiptId: row._id,
    });
    await expect(h.admin.mutation(api.calvana.inbox.review, { id: row._id, decision: "dismiss" }))
      .rejects.toThrow(/history/);
    expect(after.meetings).toEqual(before.meetings);
    expect(after.credits).toEqual(before.credits);
  },
);

it.each(["same ID", "different ID"])("protects the original transfer receipt across off-calendar log replay and readdition (%s)", async (which) => {
  const { h, at, accept } = await rosterHistoryFixture(false);
  const initial = { ...booking, booked_at: iso(at(1_000)) };
  await h.apply(delivery("booking.created", 1, initial));
  const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host });
  const row = (await h.receive(raw, { signed: true }))!;
  const before = await h.state();
  await accept([host.id], at(4_000), at(5_000));
  await h.receive(which === "same ID" ? raw : JSON.stringify({ ...JSON.parse(raw), id: "evt_host_log" }));
  await accept([host.id, nextHost.id], at(6_000), at(7_000));
  expect((await h.state()).receipts[1]).toMatchObject({
    transferCheck: true, transferCorroborated: true, fromLog: false, body: row.body,
  });
  expect((await h.t.run((ctx) => objectState(ctx, h.tenantId, booking.id)))?.transferReceiptId).toBe(row._id);
  await h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
  const after = await h.state();
  expect(after.receipts[1]).toMatchObject({ state: "held", body: row.body });
  expect(after.meetings).toEqual(before.meetings);
  expect(after.credits).toEqual(before.credits);
});

it("waits for an in-progress roster check before classifying a transfer to a newly added host", async () => {
  const { h, at, accept } = await rosterHistoryFixture();
  const initial = { ...booking, booked_at: iso(at(1_000)) };
  await h.apply(delivery("booking.created", 1, initial));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, {
    rosterPending: {
      calendarIds: [booking.calendar.id], previousCheckedAt: at(2_000), observedAt: at(3_000), attempts: 1,
    },
  }));
  const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host });
  const row = (await h.receive(raw, { signed: true }))!;
  const commit = () => h.t.mutation(internal.calvana.inbox.commit, { id: row._id, raw, generation: 1 });
  await commit();
  const waiting = await h.state();
  expect(waiting.receipts[1]).toMatchObject({ state: "pending", body: row.body });
  await h.t.run(({ db }) => db.patch("calvanaReceipts", row._id, { attempts: 3 }));
  await h.t.mutation(internal.calvana.inbox.failed, {
    id: row._id, connection: { connectionId: h.connectionId, generation: 1 },
  });
  expect((await h.state()).receipts[1]).toMatchObject({ state: "pending", attempts: 3, body: row.body });
  await accept([host.id, nextHost.id], at(4_000), at(5_000));
  await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: undefined }));
  await commit();
  const after = await h.state();
  expect(after.receipts[1].state).toBe("applied");
  expect(after.meetings[0].assignedCloserId).toBe(h.secondId);
  expect(after.credits).toEqual(waiting.credits);
  expect(after.deals).toEqual(waiting.deals);
});

it.each([
  { state: "sending", removed: false }, { state: "uncertain", removed: false },
  { state: "sending", removed: true }, { state: "uncertain", removed: true },
] as const)(
  "correlates a signed staff echo during roster review ($state, removed=$removed)", async ({ state, removed }) => {
    const { h, at, accept } = await rosterHistoryFixture(false);
    const initial = { ...booking, booked_at: iso(at(1_000)) };
    await h.apply(delivery("booking.created", 1, initial));
    const before = await h.state();
    const commandId = await staffHostCommand(h, state);
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: {
      calendarIds: [booking.calendar.id], previousCheckedAt: at(2_000), observedAt: at(3_000), attempts: 1,
    } }));
    const raw = delivery("booking.host_changed", 2, { ...initial, host: nextHost }, { host }, staffActor);
    const receipt = (await h.receive(raw, { signed: true }))!;
    const args = { id: receipt._id };
    const commit = () => h.t.mutation(internal.calvana.inbox.commit, { ...args, raw, generation: 1 });
    expect(await h.t.query(internal.calvana.inbox.pending, args)).toMatchObject({ protectTransfer: false });
    await h.t.run(({ db }) => db.patch("calvanaReceipts", receipt._id, { attempts: 3 }));
    await h.t.mutation(internal.calvana.inbox.failed, {
      ...args, connection: { connectionId: h.connectionId, generation: 1 },
    });
    expect((await h.state()).receipts[1]).toMatchObject({ state: "pending", attempts: 3 });
    await commit();
    expect(await h.t.run(({ db }) => db.get("bookingCommands", commandId)))
      .toMatchObject({ state: "sent", eventId: receipt.eventId });
    const waiting = await h.state();
    expect(waiting.receipts[1]).toMatchObject({ state: "pending", transferCheck: false, body: receipt.body });
    expect(waiting.meetings).toEqual(before.meetings);
    if (removed) await accept([host.id], at(4_000), at(5_000));
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { rosterPending: undefined }));
    await commit();
    const after = await h.state();
    if (removed) {
      expect(after.receipts[1]).toMatchObject({ state: "held", transferCheck: true, body: receipt.body });
      expect(after.meetings).toEqual(before.meetings);
      await expect(h.admin.mutation(api.calvana.inbox.review, { ...args, decision: "dismiss" }))
        .rejects.toThrow(/history/);
    } else {
      expect(after.receipts[1].state).toBe("applied");
      expect(after.meetings[0].assignedCloserId).toBe(h.secondId);
    }
    expect(after.credits).toEqual(before.credits);
    expect(after.deals).toEqual(before.deals);
  },
);

const calvanaDisputeHandleEmail = "instagram-owner@example.org";

async function calvanaContactDisputeHarness({ mapInstagram = true } = {}) {
  vi.setSystemTime(now - 3_000);
  const h = await contactAnswerHarness();
  const submittedHandle = "@Contact.Order";
  const signingSecret = "fixture-calendly-contact-order";
  const emailQuestion = { id: "qst_contact_email", text: "Email", type: "email" as const,
    contact: "email" as const, required: true, options: [] };
  const phoneQuestion = { id: "qst_contact_phone", text: "Phone", type: "phone" as const,
    contact: "none" as const, required: false, options: [] };
  const seedContact = (
    email: string, fullName: string, { phone, withHandle }: { phone?: string; withHandle?: boolean } = {},
  ) =>
    h.t.run((ctx) => resolveLeadIdentity(ctx, {
      tenantId: h.tenantId, identifierSource: "manual_entry", createIdentifiers: true,
      createdAt: Date.now(), initialLifecycle: { stage: "qualified", at: Date.now() },
      email, fullName, phone, ...(withHandle && { socialHandle: { platform: "instagram", rawValue: submittedHandle } }),
    }));
  await seedContact(booking.prospect.email, "Email Owner");

  const fixture = bookingPayload("calendly-contact-order");
  const eventTypeConfigId = await h.t.run(async ({ db }) => {
    await db.insert("tenantCalendlyConnections", {
      tenantId: h.tenantId, connectionStatus: "connected", calendlyWebhookSigningKey: signingSecret,
    });
    return db.insert("eventTypeConfigs", {
      tenantId: h.tenantId, calendlyEventTypeUri: fixture.scheduled_event.event_type,
      displayName: "Strategy", createdAt: Date.now(), bookingProgramId: h.programId,
      bookingProgramName: "Blue", bookingProgramMappingStatus: "mapped",
      knownCustomFieldKeys: [instagramAnswer.question_text],
      customFieldMappings: mapInstagram
        ? { socialHandleField: instagramAnswer.question_text, socialHandleType: "instagram" }
        : undefined,
    });
  });
  vi.setSystemTime(now - 500);
  const providerChange = { tenantId: h.tenantId, userId: h.adminId, paused: false };
  await h.t.run(async ({ db }) => {
    const conn = (await db.get("calvanaConnections", h.connectionId))!;
    const [form] = conn.catalog.forms;
    await db.patch("calvanaConnections", conn._id, {
      catalog: { ...conn.catalog, forms: [{ ...form, questions: [...form.questions, emailQuestion, phoneQuestion] }] },
    });
    await db.insert("bookingProviderChanges", {
      ...providerChange, reason: "switch", version: 1, previous: "calendly", selected: "calvana", changedAt: now - 1_000,
    });
    await db.insert("bookingProviderChanges", {
      ...providerChange, reason: "setup", version: 2, previous: "calvana", selected: "calvana", changedAt: Date.now(),
      mappings: conn.mappings, routes: approvedRoutes(conn, conn.mappings!),
    });
    await db.patch("tenants", h.tenantId, { bookingProviderVersion: 2 });
  });

  const holdCalvanaDispute = async ({ phone, withHandle }: { phone?: string; withHandle?: boolean }) => {
    const answer = (question: typeof emailQuestion | typeof phoneQuestion, value: string) => ({
      question_id: question.id, question_text: question.text, type: question.type, value, text: value, truncated: false,
    });
    const raw = JSON.stringify({
      ...originalEnvelope(delivery("booking.created", 1, {
        ...booking, created_at: booking.booked_at, booked_by: null, url_params: {},
        prospect: { ...booking.prospect, phone },
        answers: [
          answer(emailQuestion, booking.prospect.email),
          ...(phone ? [answer(phoneQuestion, phone)] : []),
          ...(withHandle ? [{ ...instagramAnswer, value: submittedHandle, text: submittedHandle }] : []),
        ],
      })),
      actor: { type: "prospect" },
    });
    const original = (await h.receive(raw, { signed: true }))!;
    expect(original).toMatchObject({ body: expect.any(String), identityKey: expect.any(String) });
    await h.t.action(internal.calvana.inbox.process, { id: original._id });
    const { receipts: [held] } = await h.state();
    expect(held).toMatchObject({
      _id: original._id, state: "held",
      reason: withHandle ? "The submitted identifiers match different people." : "identity_conflict",
      body: original.body, occurredAt: now, fromLog: false,
    });
    return held;
  };

  const switchToCalendly = async () => {
    vi.setSystemTime(now + 2_000);
    await h.t.run(async ({ db }) => {
      await db.insert("bookingProviderChanges", {
        ...providerChange, reason: "switch", version: 3, previous: "calvana", selected: "calendly", changedAt: Date.now(),
      });
      await db.patch("tenants", h.tenantId, { bookingProvider: "calendly", bookingProviderVersion: 3 });
    });
  };

  const receiveCalendly = async (
    email: string, offset: number,
    { phone, withHandle, oldInvitee }: { phone?: string; withHandle?: boolean; oldInvitee?: string } = {},
  ) => {
    const createdAt = iso(now + offset);
    const invitation = oldInvitee ? bookingPayload("calendly-contact-order-move") : fixture;
    const time = slot(oldInvitee ? 72 : 48);
    const payload = {
      ...invitation,
      email,
      created_at: createdAt,
      text_reminder_number: phone,
      ...(oldInvitee && { old_invitee: oldInvitee }),
      scheduled_event: {
        ...invitation.scheduled_event,
        start_time: time.start_at, end_time: time.end_at,
      },
      ...(withHandle && { questions_and_answers: [
        { question: instagramAnswer.question_text, answer: submittedHandle.toLowerCase(), position: 0 },
      ] }),
    };
    const rawBody = JSON.stringify({ event: "invitee.created", created_at: createdAt, payload });
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = createHmac("sha256", signingSecret).update(`${timestamp}.${rawBody}`).digest("hex");
    const response = await h.t.fetch(`/webhooks/calendly?tenantId=${h.tenantId}`, {
      method: "POST",
      body: rawBody,
      headers: { "Calendly-Webhook-Signature": `t=${timestamp},v1=${signature}` },
    });
    expect(response.status).toBe(200);
    const rawEvent = (await h.t.run(({ db }) => db.query("rawWebhookEvents")
      .withIndex("by_tenantId_and_eventType_and_calendlyEventUri", q => q.eq("tenantId", h.tenantId)
        .eq("eventType", "invitee.created").eq("calendlyEventUri", payload.uri)).unique()))!;
    const calendlyReceipt = () => h.t.run(({ db }) => db.query("webhookDeliveries")
      .withIndex("by_rawEventId", q => q.eq("rawEventId", rawEvent._id)).unique());
    return { rawEvent, rawBody, payload, calendlyReceipt };
  };

  return { ...h, eventTypeConfigId, seedContact, holdCalvanaDispute, switchToCalendly, receiveCalendly };
}

it("locks both Calendly identity answers when a newly mapped question links an earlier Calvana dispute", async () => {
  const h = await calvanaContactDisputeHarness({ mapInstagram: false });
  const phone = "+12025551000";
  const email = "new-calendly-contact@example.org";
  const question = instagramAnswer.question_text;
  await h.seedContact(calvanaDisputeHandleEmail, "Instagram Owner", { withHandle: true });
  const { leadId } = await h.seedContact("phone-owner@example.org", "Phone Owner", { phone });
  vi.setSystemTime(now + 1_000);
  const earlier = await h.holdCalvanaDispute({ withHandle: true });
  await h.switchToCalendly();
  vi.setSystemTime(now + 5_000);
  const { rawEvent, rawBody, calendlyReceipt } = await h.receiveCalendly(email, 3_000, { phone, withHandle: true });
  expect(rawEvent).toMatchObject({ tenantId: h.tenantId, eventType: "invitee.created", payload: rawBody });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  const later = (await calendlyReceipt())!;
  expect(later).toMatchObject({ tenantId: h.tenantId, status: "blocked", reason: "phone_match_new_email" });
  expect(earlier.tenantId).toBe(later.tenantId);
  expect(earlier.occurredAt).toBeLessThan(later.occurredAt);
  expect(earlier.identityKey).not.toBe(later.holdKey);
  const review = (await h.t.run(({ db }) => db.query("bookingReviews")
    .withIndex("by_deliveryId", q => q.eq("deliveryId", later._id)).unique()))!;
  expect(review).toMatchObject({
    tenantId: h.tenantId, kind: "identity_check", status: "open", booking: { email, phone },
    conflicts: [{ leadId, via: "phone" }],
  });
  expect(review.booking).not.toHaveProperty("socialHandle");
  const detail = () => h.admin.query(api.pipeline.bookingReviews.get, { reviewId: review._id });
  const before = await detail();
  expect(before).toMatchObject({
    booking: { payloadAvailable: true, answers: [{ question, answer: "@contact.order" }] },
  });
  expect(before?.waitingForEarlierBooking).toBeUndefined();

  await h.admin.mutation(api.eventTypeConfigs.mutations.updateCustomFieldMappings, {
    eventTypeConfigId: h.eventTypeConfigId,
    customFieldMappings: { socialHandleField: question, socialHandleType: "instagram" },
  });
  expect(await detail()).toMatchObject({ waitingForEarlierBooking: true, status: "open" });
  for (const decision of ["same_person", "different_person"] as const) {
    await expect(h.admin.mutation(api.pipeline.identityDecisions.decideIdentityCheck, {
      reviewId: review._id, decision,
    })).rejects.toThrow(/earlier booking/i);
    expect(await h.t.run(({ db }) => db.query("bookingIdentityDecisions").take(1))).toEqual([]);
    expect(await h.t.run(({ db }) => db.get("bookingReviews", review._id))).toEqual(review);
    expect(await calendlyReceipt()).toEqual(later);
  }
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  expect(await calendlyReceipt()).toMatchObject({ status: "blocked", reason: "waiting_for_calvana_contact_review" });
});

it("answers and applies a Calendly reschedule beside an earlier Calvana dispute on its phone", async () => {
  const h = await calvanaContactDisputeHarness();
  const phone = "+12025551000";
  const originalEmail = "move-owner@example.org";
  const email = "move-new-email@example.org";
  const { leadId } = await h.seedContact(originalEmail, "Phone Owner", { phone });
  await h.switchToCalendly();
  vi.setSystemTime(now + 5_000);
  const original = await h.receiveCalendly(originalEmail, 3_000, { phone });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: original.rawEvent._id });
  expect(await original.calendlyReceipt()).toMatchObject({ status: "applied", leadId });
  const { meetings: [originalMeeting] } = await h.state();
  const oldInvitee = original.payload.uri;
  expect(originalMeeting).toMatchObject({ tenantId: h.tenantId, status: "scheduled", calendlyInviteeUri: oldInvitee });

  const { rawEvent, rawBody, payload, calendlyReceipt } = await h.receiveCalendly(email, 4_000, { phone, oldInvitee });
  expect(payload.old_invitee).toBe(oldInvitee);
  expect(rawEvent).toMatchObject({ tenantId: h.tenantId, eventType: "invitee.created", payload: rawBody });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  const move = (await calendlyReceipt())!;
  expect(move).toMatchObject({
    tenantId: h.tenantId, status: "blocked", reason: "phone_match_new_email", holdKey: expect.any(String),
  });
  const review = (await h.t.run(({ db }) => db.query("bookingReviews")
    .withIndex("by_deliveryId", q => q.eq("deliveryId", move._id)).unique()))!;
  expect(review).toMatchObject({
    tenantId: h.tenantId, kind: "identity_check", status: "open", booking: { email, phone },
    conflicts: [{ leadId, via: "phone" }],
  });

  vi.setSystemTime(now + 6_000);
  const earlier = await h.holdCalvanaDispute({ phone });
  expect(earlier.tenantId).toBe(move.tenantId);
  expect(earlier.occurredAt).toBeLessThan(move.occurredAt);
  expect(earlier.receivedAt).toBeGreaterThan(move.receivedAt);
  expect(earlier.identityKey).not.toBe(move.holdKey);
  const detail = await h.admin.query(api.pipeline.bookingReviews.get, { reviewId: review._id });
  expect(detail).toMatchObject({ status: "open", booking: { payloadAvailable: true } });
  expect(detail?.waitingForEarlierBooking).toBeUndefined();

  await h.admin.mutation(api.pipeline.identityDecisions.decideIdentityCheck, {
    reviewId: review._id, decision: "same_person",
  });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  expect(await calendlyReceipt()).toMatchObject({ status: "applied", leadId });
  expect(await h.t.run(({ db }) => db.get("bookingReviews", review._id)))
    .toMatchObject({ status: "resolved", resolution: "same_person" });
  expect(await h.state()).toMatchObject({
    receipts: [earlier],
    meetings: [
      { _id: originalMeeting._id, status: "canceled" },
      {
        tenantId: h.tenantId, status: "scheduled", calendlyInviteeUri: payload.uri,
        rescheduledFromMeetingId: originalMeeting._id, opportunityId: originalMeeting.opportunityId,
      },
    ],
  });
});

it.each([
  { scenario: "a later invitation with a new email and the submitted Instagram handle",
    email: "alternate-contact@example.org", withHandle: true, offset: 3_000, status: "blocked" },
  { scenario: "a later invitation with the Instagram owner's canonical email",
    email: calvanaDisputeHandleEmail, withHandle: false, offset: 3_000, status: "blocked" },
  { scenario: "an earlier invitation for the Instagram owner",
    email: calvanaDisputeHandleEmail, withHandle: false, offset: -2_000, status: "applied" },
  { scenario: "a later invitation for an unrelated contact",
    email: "unrelated-contact@example.org", withHandle: false, offset: 3_000, status: "applied" },
] as const)("processes $scenario beside a held Calvana contact dispute", async ({
  email, withHandle, offset, status,
}) => {
  const h = await calvanaContactDisputeHarness();
  const { leadId: instagramOwnerId } = await h.seedContact(calvanaDisputeHandleEmail, "Instagram Owner", { withHandle: true });
  vi.setSystemTime(now + 1_000);
  const original = await h.holdCalvanaDispute({ withHandle: true });
  const before = await h.state();
  expect(before.meetings).toEqual([]);
  expect(before.deals).toEqual([]);
  const calvanaObjects = () => h.t.run(({ db }) => db.query("calvanaObjects").take(10));
  const relatedCrmState = () => h.t.run(async ({ db }) => ({
    identifiers: await db.query("leadIdentifiers").take(10),
    formResponses: await db.query("meetingFormResponses").take(10),
    events: await db.query("domainEvents").take(20),
  }));
  const beforeObjects = await calvanaObjects();
  const beforeRelatedCrm = await relatedCrmState();

  await h.switchToCalendly();
  vi.setSystemTime(now + 5_000);
  const { rawEvent, rawBody, payload, calendlyReceipt } = await h.receiveCalendly(email, offset, { withHandle });
  const queued = await calendlyReceipt();
  expect(queued).toMatchObject({ status: "queued", occurredAt: now + offset, holdKey: expect.any(String) });
  expect(queued?.holdKey).not.toBe(original.identityKey);
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });

  const after = await h.state();
  expect(after.receipts).toEqual(before.receipts);
  expect(await calvanaObjects()).toEqual(beforeObjects);
  const receipt = await calendlyReceipt();
  if (status === "blocked") {
    expect(receipt).toMatchObject({ status, reason: "waiting_for_calvana_contact_review" });
    const jobs = await h.t.run(ctx => ctx.db.system.query("_scheduled_functions").take(100));
    expect(jobs.some(job => job.name === "slack/heldBookingNotify:post")).toBe(false);
    expect(await h.t.query(internal.pipeline.heldBookings.getForAlert, { deliveryId: receipt!._id })).toBeNull();
    expect(receipt?.meetingId).toBeUndefined();
    expect(await h.t.run(({ db }) => db.get("rawWebhookEvents", rawEvent._id)))
      .toMatchObject({ processed: false, payload: rawBody });
    expect(after).toEqual(before);
    expect(await relatedCrmState()).toEqual(beforeRelatedCrm);
  } else {
    const lead = after.leads.find((person) => person.email === email);
    expect(lead).toBeDefined();
    if (email === calvanaDisputeHandleEmail) expect(lead?._id).toBe(instagramOwnerId);
    expect(receipt).toMatchObject({ status, leadId: lead?._id, meetingId: expect.any(String) });
    expect(after.meetings).toMatchObject([{
      _id: receipt?.meetingId, calendlyInviteeUri: payload.uri,
      assignedCloserId: h.firstId, bookingProgramId: h.programId,
    }]);
    expect(after.deals).toMatchObject([{ _id: receipt?.opportunityId, leadId: lead?._id }]);
  }
});

it.each([
  { shared: "instagram", email: calvanaDisputeHandleEmail },
  { shared: "instagram", email: "other-handle-owner@example.org" },
  { shared: "instagram", email: "email-alias@example.org" },
  { shared: "instagram", email: "canonical-owner@example.org" },
  { shared: "email", email: calvanaDisputeHandleEmail },
] as const)(
  "waits for an earlier Calvana booking with a shared $shared before booking $email", async ({ shared, email }) => {
    const h = await calvanaContactDisputeHarness();
    await h.seedContact(calvanaDisputeHandleEmail, "First owner", { withHandle: true });
    const { leadId } = await h.seedContact("other-handle-owner@example.org", "Second owner");
    if (email === "email-alias@example.org" || email === "canonical-owner@example.org") {
      await h.t.run(async ({ db }) => {
        const owner = await db.query("leads").withIndex("by_tenantId_and_email", q =>
          q.eq("tenantId", h.tenantId).eq("email", booking.prospect.email)).unique();
        await db.insert("leadIdentifiers", {
          tenantId: h.tenantId, leadId: owner!._id, type: "email", value: email, rawValue: email,
          source: "manual_entry", confidence: "verified", createdAt: Date.now(),
        });
        if (email === "canonical-owner@example.org") {
          await db.patch("leads", owner!._id, { email });
          await db.insert("leadIdentifiers", {
            tenantId: h.tenantId, leadId: owner!._id, type: "phone", value: "000000", rawValue: "000000",
            source: "manual_entry", confidence: "verified", createdAt: Date.now(),
          });
        }
      });
    }
    vi.setSystemTime(now + 1_000);
    await h.holdCalvanaDispute({ withHandle: true });
    await h.t.run(({ db }) => db.insert("leadIdentifiers", {
      tenantId: h.tenantId, leadId, type: shared,
      value: shared === "instagram" ? "contact.order" : booking.prospect.email,
      rawValue: shared === "instagram" ? "@Contact.Order" : booking.prospect.email,
      source: "manual_entry", confidence: "verified", createdAt: Date.now(),
    }));
    await h.switchToCalendly();
    vi.setSystemTime(now + 5_000);
    const { rawEvent, calendlyReceipt } = await h.receiveCalendly(email, 3_000);
    const before = await h.state();
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
    expect(await calendlyReceipt()).toMatchObject({ status: "blocked", reason: "waiting_for_calvana_contact_review" });
    expect(await h.state()).toEqual(before);
  },
);

it.each([
  { overlap: "the submitted phone", withHandle: false },
  { overlap: "the Instagram owner's current email", withHandle: true },
] as const)("keeps both Calendly answers locked when an earlier Calvana dispute shares $overlap", async ({ withHandle }) => {
  const h = await calvanaContactDisputeHarness();
  const phone = "+12025551000";
  const email = "new-calendly-contact@example.org";
  const { leadId } = await h.seedContact(calvanaDisputeHandleEmail, "Phone Owner", { phone, withHandle });
  await h.switchToCalendly();
  vi.setSystemTime(now + 5_000);
  const { rawEvent, calendlyReceipt } = await h.receiveCalendly(email, 3_000, { phone });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  const later = (await calendlyReceipt())!;
  expect(later).toMatchObject({ status: "blocked", reason: "phone_match_new_email", holdKey: expect.any(String) });
  const [review] = await h.t.run(({ db }) => db.query("bookingReviews").take(2));
  expect(review).toMatchObject({
    deliveryId: later._id, kind: "identity_check", status: "open", booking: { email, phone },
    conflicts: [{ leadId, via: "phone" }],
  });

  vi.setSystemTime(now + 6_000);
  if (withHandle) {
    // The email was new when Calendly opened the review. The earlier Calvana
    // receipt only names this person by Instagram and has no submitted phone.
    await h.admin.mutation(api.leads.mutations.updateLead, { leadId, email });
  }
  const earlier = await h.holdCalvanaDispute(withHandle ? { withHandle } : { phone });
  expect(earlier.occurredAt).toBeLessThan(later.occurredAt);
  expect(earlier.receivedAt).toBeGreaterThan(later.receivedAt);
  expect(earlier.identityKey).not.toBe(later.holdKey);

  expect(await h.admin.query(api.pipeline.bookingReviews.get, { reviewId: review._id }))
    .toMatchObject({ waitingForEarlierBooking: true });
  for (const decision of ["same_person", "different_person"] as const) {
    await expect(h.admin.mutation(api.pipeline.identityDecisions.decideIdentityCheck, {
      reviewId: review._id, decision,
    })).rejects.toThrow(/earlier booking/i);
    expect(await h.t.run(({ db }) => db.query("bookingIdentityDecisions").take(1))).toEqual([]);
    expect(await h.t.run(({ db }) => db.get("bookingReviews", review._id))).toEqual(review);
    expect(await calendlyReceipt()).toEqual(later);
  }
});

it.each(["blocked", "queued", "failed"] as const)(
  "rejects an open Calendly merge when an earlier disputed Calvana booking arrives (%s)", async status => {
    const h = await calvanaContactDisputeHarness();
    const { leadId } = await h.seedContact(calvanaDisputeHandleEmail, "Instagram Owner", { withHandle: true });
    const phone = "+12025551000";
    await h.seedContact("phone-owner@example.org", "Phone Owner", { phone });
    await h.switchToCalendly();
    vi.setSystemTime(now + 5_000);
    const { rawEvent, calendlyReceipt } = await h.receiveCalendly(calvanaDisputeHandleEmail, 3_000, { phone });
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
    const later = (await calendlyReceipt())!;
    expect(later).toMatchObject({ status: "blocked", reason: "identity_conflict" });
    const [review] = await h.t.run(({ db }) => db.query("bookingReviews").take(2));
    expect(review).toMatchObject({ deliveryId: later._id, kind: "held", status: "open" });
    const detail = () => h.admin.query(api.pipeline.bookingReviews.get, { reviewId: review._id });
    expect((await detail())?.waitingForEarlierBooking).toBeUndefined();
    vi.setSystemTime(now + 6_000);
    const earlier = await h.holdCalvanaDispute({ withHandle: true });
    expect(earlier.identityKey).not.toBe(later.holdKey);
    expect((await detail())?.waitingForEarlierBooking).toBe(true);
    if (status !== "blocked") {
      await h.admin.mutation(api.pipeline.bookingReviews.retryBooking, { reviewId: review._id });
      expect(await calendlyReceipt()).toMatchObject({ status: "queued" });
      if (status === "failed") await h.t.run(({ db }) => db.patch("webhookDeliveries", later._id, {
        status: "failed", reason: "processing_failed",
      }));
    }
    const pending = await calendlyReceipt();
    expect(pending?.status).toBe(status);
    const before = await h.state();
    await expect(h.admin.mutation(api.pipeline.bookingReviews.mergePeople, {
      reviewId: review._id, keepLeadId: leadId,
    })).rejects.toThrow(/earlier booking/i);
    expect(await h.state()).toEqual(before);
    expect(await h.t.run(({ db }) => db.get("bookingReviews", review._id))).toEqual(review);
    expect(await calendlyReceipt()).toEqual(pending);
    expect((await detail())?.waitingForEarlierBooking).toBe(true);
  });

it.each(["untracked", "conflicting phone"])(
  "checks a non-closer Calendly booking beside a held Calvana contact dispute (%s)", async scenario => {
    const h = await calvanaContactDisputeHarness();
    await h.seedContact(calvanaDisputeHandleEmail, "Instagram Owner", { withHandle: true });
    const phone = scenario === "conflicting phone" ? "+12025551000" : undefined;
    if (phone) await h.seedContact("phone-owner@example.org", "Phone Owner", { phone });
    vi.setSystemTime(now + 1_000);
    await h.holdCalvanaDispute({ withHandle: true });

    // Give the Calendly fixture's host URI to the admin while keeping the Calvana closer mapping.
    await h.t.run(async ({ db }) => {
      const closer = (await db.get("users", h.firstId))!;
      await db.patch("users", h.firstId, { calendlyUserUri: undefined });
      await db.patch("users", h.adminId, { calendlyUserUri: closer.calendlyUserUri });
    });
    const before = await h.state();
    expect(before.deals).toEqual([]);
    const relatedCrmState = () => h.t.run(async ({ db }) => ({
      identifiers: await db.query("leadIdentifiers").take(10),
      formResponses: await db.query("meetingFormResponses").take(10),
      events: await db.query("domainEvents").take(20),
      reviews: await db.query("bookingReviews").take(10),
      calvanaObjects: await db.query("calvanaObjects").take(10),
    }));
    const beforeRelated = await relatedCrmState();

    await h.switchToCalendly();
    vi.setSystemTime(now + 5_000);
    const { rawEvent, calendlyReceipt } = await h.receiveCalendly(calvanaDisputeHandleEmail, 3_000, { phone });
    expect(await calendlyReceipt()).toMatchObject({
      status: "queued", occurredAt: now + 3_000, holdKey: expect.any(String),
    });
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });

    const receipt = await calendlyReceipt();
    if (phone) {
      expect(receipt).toMatchObject({ status: "blocked", reason: "waiting_for_calvana_contact_review" });
      expect(await h.state()).toEqual(before);
      expect(await relatedCrmState()).toEqual(beforeRelated);
      return;
    }
    expect(receipt).toMatchObject({ status: "ignored", reason: "non_closer_host" });
    expect(receipt?.holdKey).toBeUndefined();
    expect(await h.t.run(({ db }) => db.get("rawWebhookEvents", rawEvent._id)))
      .toMatchObject({ processed: true, processingReason: "non_closer_host" });
    expect(await h.state()).toEqual(before);
    expect(await relatedCrmState()).toEqual(beforeRelated);
  });

it.each(["phone candidate", "unreadable evidence", "remapped question", "unrelated queue overflow"] as const)(
  "lets a Calendly booking proceed when only a %s suggests a possible connection", async scenario => {
    const h = await calvanaContactDisputeHarness();
    const phone = "+12025551000";
    const withHandle = scenario !== "phone candidate";
    const { leadId } = await h.seedContact(calvanaDisputeHandleEmail, "Owner", { phone, withHandle });
    const earlier = await h.holdCalvanaDispute(withHandle ? { withHandle } : { phone });
    await h.t.run(async ({ db }) => {
      if (scenario === "unreadable evidence")
        await db.patch("calvanaReceipts", earlier._id, { body: "unreadable" });
      if (scenario === "remapped question") {
        const conn = (await db.get("calvanaConnections", h.connectionId))!;
        await db.patch("calvanaConnections", conn._id, {
          mappings: { ...conn.mappings!, forms: [{ ...conn.mappings!.forms[0], handleQuestion: "qst_other" }] },
        });
      }
      if (scenario === "unrelated queue overflow") {
        for (let i = 0; i < 33; i++) await db.insert("calvanaReceipts", {
          tenantId: h.tenantId, workspaceId: earlier.workspaceId,
          subjectId: "bkg_retained_" + i, eventId: "evt_retained_" + i,
          receivedAt: earlier.receivedAt, occurredAt: earlier.occurredAt, revision: 1,
          state: "pending", type: "booking.created", fromLog: true,
        });
      }
    });
    await h.switchToCalendly();
    vi.setSystemTime(now + 5_000);
    const unrelated = scenario === "unrelated queue overflow";
    const { rawEvent, calendlyReceipt } = await h.receiveCalendly(
      unrelated ? "independent@example.org" : calvanaDisputeHandleEmail, 3_000,
    );
    await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
    expect(await calendlyReceipt()).toMatchObject({
      status: "applied", leadId: unrelated ? expect.any(String) : leadId, meetingId: expect.any(String),
    });
    expect(await h.t.run(({ db }) => db.get("calvanaReceipts", earlier._id))).toMatchObject({
      state: "held", reason: earlier.reason,
    });
  },
);

it.each([
  { source: "a different prospect", reason: "The form and call identify different Calvana prospects." },
  { source: "a different linked person", reason: "The form and booking identify different people." },
  { source: "a shared phone with a placeholder email", reason: "phone_match_new_email" },
  { source: "a different routing calendar", reason: "Check the form, calendar and booking references." },
])("checks a pending Calvana creation with $source before processing a related invitation", async ({ source, reason }) => {
  const h = await calvanaContactDisputeHarness();
  const phone = reason === "phone_match_new_email" ? "+12025551000" : undefined;
  const email = phone ? "email@gmail.com" : booking.prospect.email;
  const routedElsewhere = source === "a different routing calendar";
  const other = await h.seedContact(calvanaDisputeHandleEmail, "Other Owner", { phone });
  if (!phone) {
    await h.seedContact(email, "Email Owner", { withHandle: true });
    await h.t.run(({ db }) => db.insert("calvanaObjects", {
      tenantId: h.tenantId, workspaceId, subjectId: booking.submission_id, observed: 1, applied: 1,
      prospectId: source === "a different prospect" ? "pro_other" : booking.prospect.id,
      routedCalendarId: routedElsewhere ? "cal_other" : booking.calendar.id,
      leadId: source === "a different linked person" ? other.leadId : undefined,
    }));
  }
  vi.setSystemTime(now + 1_000);
  const raw = JSON.stringify({
    ...originalEnvelope(delivery("booking.created", 1, {
      ...booking, created_at: booking.booked_at, booked_by: null, url_params: {},
      prospect: { ...booking.prospect, email, phone },
      answers: [
        { question_id: "qst_contact_email", question_text: "Email", type: "email", value: email, text: email, truncated: false },
        phone ? { question_id: "qst_contact_phone", question_text: "Phone", type: "phone", value: phone, text: phone, truncated: false }
          : { ...instagramAnswer, value: "@Contact.Order", text: "@Contact.Order" },
      ],
    })),
    actor: { type: "prospect" },
  });
  const earlier = (await h.receive(raw, { signed: true }))!;
  expect(earlier.state).toBe("pending");
  await h.switchToCalendly();
  vi.setSystemTime(now + 5_000);
  const { rawEvent, calendlyReceipt } = await h.receiveCalendly(
    phone ? calvanaDisputeHandleEmail : "calendly-later@example.org", 3_000, { phone, withHandle: !phone },
  );
  const before = await h.state();
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEvent._id });
  const later = await calendlyReceipt();
  if (routedElsewhere) expect(later?.status).toBe("applied");
  else {
    expect(later).toMatchObject({ status: "blocked", reason: "waiting_for_calvana_contact_review" });
    expect(await h.state()).toEqual(before);
  }
  await h.t.action(internal.calvana.inbox.process, { id: earlier._id });
  expect(await h.t.run(({ db }) => db.get("calvanaReceipts", earlier._id))).toMatchObject({
    state: "held", reason, body: earlier.body,
  });
});
