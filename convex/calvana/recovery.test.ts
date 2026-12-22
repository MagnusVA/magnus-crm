import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { seal } from "./api";
import { parseCalvanaEvent, type CalvanaEventType } from "./events";
import { objectState } from "./objects";

const now = Date.parse("2026-12-20T15:00:00Z");
const abandonedAt = now - 60_000;
const answeredAt = new Date(abandonedAt - 5 * 60_000).toISOString();
const workspaceId = "wsp_recovery";
const apiKey = "calvana_recovery_fixture_key";
const generation = 1;
const calendar = { id: "cal_recovery", name: "Discovery", duration_minutes: 30 };
const formUrl = "https://calvana.com/team/strategy";
const resumeUrl = `${formUrl}?resume=private_fixture_token`;
const contact = {
  id: "pro_recovery",
  first_name: "Dana",
  last_name: "Delgado",
  email: "dana-recovery@example.com",
  phone: "+14155550123",
};
const prospect = {
  ...contact,
  object: "prospect",
  spam: false,
  form_progress: "partial",
  channel: null,
  created_at: answeredAt,
  updated_at: answeredAt,
};
const submission = {
  object: "submission",
  id: "sub_recovery",
  form: { id: "frm_recovery", name: "Strategy" },
  status: "partial",
  qualified: null,
  score_percent: null,
  prospect: contact,
  answers: [
    { question_id: "qst_recovery", question_text: "Notes", type: "text", value: "Private fixture answer" },
  ],
  routed_calendar: null,
  booking_id: null,
  resume_url: resumeUrl,
  setter: null,
  channel: null,
  url_params: {},
  user_agent: null,
  page_url: null,
  created_at: answeredAt,
  completed_at: null,
  updated_at: answeredAt,
};
const laterBooking = {
  object: "booking",
  id: "bkg_newer",
  status: "scheduled",
  submission_id: "sub_newer",
  prospect: contact,
  booked_at: new Date(now).toISOString(),
  updated_at: new Date(now).toISOString(),
  start_at: new Date(now + 86_400_000).toISOString(),
  end_at: new Date(now + 88_200_000).toISOString(),
  calendar,
  form: submission.form,
  host: { id: "mem_closer" },
  attendance: "upcoming",
};
const recovery = api.calvana.recovery;
const firstPage = { paginationOpts: { cursor: null, numItems: 50 } };
const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function delivery(
  type: CalvanaEventType,
  revision: number,
  object: object = submission,
  occurredAt = abandonedAt + (revision - 2) * 1000,
) {
  return JSON.stringify({
    id: `evt_recovery_${revision}`,
    object: "event",
    type,
    api_version: "v1",
    revision,
    test: false,
    workspace_id: workspaceId,
    timestamp: new Date(occurredAt).toISOString(),
    data: { object, previous: null },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 5).toString("base64"));
  vi.stubGlobal("fetch", fetchStub.mockReset().mockRejectedValue(new Error("Unexpected provider request")));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function connect(
  t: Awaited<ReturnType<typeof bookingHarness>>["t"],
  scope: { tenantId: Id<"tenants">; workspaceId: string },
) {
  const { tenantId } = scope;
  const key = await seal(scope, "key", apiKey);
  return t.run(async ({ db }) => {
    const users = await db
      .query("users")
      .withIndex("by_tenantId_and_isActive", (q) => q.eq("tenantId", tenantId).eq("isActive", true))
      .take(2);
    const admin = users.find((u) => u.role === "tenant_admin")!;
    const closer = users.find((u) => u.role === "closer")!;
    const programId = await db.insert("tenantPrograms", {
      tenantId,
      name: "Sales",
      normalizedName: "sales",
      createdAt: 0,
      updatedAt: 0,
      createdByUserId: admin._id,
    });
    await db.patch("tenants", tenantId, { bookingProvider: "calvana" });
    return db.insert("calvanaConnections", {
      ...scope,
      name: "Recovery",
      timezone: "UTC",
      key,
      keyId: "key_recovery",
      secret: "unused",
      endpointId: `whe_${scope.workspaceId}`,
      routeHash: scope.workspaceId,
      generation,
      connectedAt: abandonedAt - 600_000,
      verifiedAt: abandonedAt - 600_000,
      checkedAt: now,
      approvedAt: abandonedAt - 600_000,
      approvedBy: admin._id,
      catalog: {
        members: [
          {
            id: "mem_closer",
            name: "Closer",
            email: closer.email,
            active: true,
            takesCalls: true,
            pickable: true,
          },
        ],
        calendars: [
          { id: calendar.id, name: calendar.name, active: true, hosts: ["mem_closer"], duration: 30 },
        ],
        forms: [
          {
            ...submission.form,
            url: formUrl,
            live: true,
            calendars: [calendar.id],
            questions: [],
            updatedAt: answeredAt,
          },
        ],
      },
      mappings: {
        hosts: [{ memberId: "mem_closer", userId: closer._id }],
        calendars: [{ calendarId: calendar.id, programId }],
        forms: [{ formId: submission.form.id, teamIds: [], shared: true, purpose: "routing" }],
        analytics: false,
      },
    });
  });
}

async function fixture() {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const scope = { tenantId, workspaceId };
  const connectionId = await connect(t, scope);
  async function apply(raw: string) {
    const event = parseCalvanaEvent(JSON.parse(raw));
    await t.mutation(internal.calvana.inbox.receive, {
      ...scope,
      generation,
      eventId: event.id,
      subjectId: event.subjectId!,
      type: event.type,
      revision: event.revision,
      occurredAt: event.timestamp,
      fromLog: false,
      body: await seal(scope, `event:${event.id}`, raw),
    });
    const receipt = (await t.run(({ db }) =>
      db
        .query("calvanaReceipts")
        .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", tenantId).eq("eventId", event.id))
        .unique(),
    ))!;
    await t.mutation(internal.calvana.inbox.commit, { id: receipt._id, raw, generation });
    return receipt._id;
  }
  async function abandon() {
    await apply(delivery("submission.abandoned", 2));
    const items = await admin.query(recovery.list, {});
    expect(items).toHaveLength(1);
    return items[0].id;
  }
  async function prepareContactReview(subjectId: string) {
    const contactReviewReceiptId = await apply(delivery("prospect.updated", 4, prospect));
    return () =>
      t.run(async ({ db }) => {
        const row = await db
          .query("calvanaObjects")
          .withIndex("by_tenantId_and_subjectId", (q) => q.eq("tenantId", tenantId).eq("subjectId", subjectId))
          .unique();
        if (!row) throw new Error("Missing Calvana object");
        await db.patch("calvanaObjects", row._id, { contactReviewReceiptId });
      });
  }
  return { t, tenantId, admin, closer, connectionId, apply, abandon, prepareContactReview };
}

function providerReads({
  current = submission,
  bookings = [],
  beforeBookingResponse,
}: {
  current?: object;
  bookings?: object[];
  beforeBookingResponse?: () => Promise<void>;
} = {}) {
  fetchStub.mockImplementation(async (input, init) => {
    const url = new URL(input);
    expect(url.origin).toBe("https://api.calvana.com");
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
    if (url.pathname === `/v1/submissions/${submission.id}`) return Response.json(current);
    if (url.pathname === `/v1/prospects/${prospect.id}`) return Response.json(prospect);
    expect(url.pathname).toBe("/v1/bookings");
    expect(url.searchParams.get("prospect_id")).toBe(prospect.id);
    await beforeBookingResponse?.();
    return Response.json({ object: "list", data: bookings, has_more: false, next_cursor: null });
  });
}

it("lists one approved abandonment after retries and releases private details only on review", async () => {
  const { t, admin, apply, abandon } = await fixture();
  const id = await abandon();
  await apply(delivery("submission.abandoned", 2));
  await apply(delivery("submission.created", 1));
  await apply(
    delivery("submission.abandoned", 3, {
      ...submission,
      id: "sub_unapproved",
      form: { id: "frm_unapproved", name: "Unapproved" },
    }),
  );
  const items = await admin.query(recovery.list, {});
  expect(items).toMatchObject([{ id, form: submission.form.name, at: abandonedAt }]);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual(items);
  expect(fetchStub).not.toHaveBeenCalled();

  providerReads();
  await expect(admin.action(recovery.review, { id })).resolves.toEqual({
    name: "Dana Delgado",
    email: contact.email,
    phone: contact.phone,
    resumeUrl,
  });
  expect(fetchStub).toHaveBeenCalledTimes(3);
  const state = await t.run(async ({ db }) => ({
    receipts: await db.query("calvanaReceipts").take(4),
    objects: await db.query("calvanaObjects").take(3),
    people: await db.query("leads").take(1),
    deals: await db.query("opportunities").take(1),
    meetings: await db.query("meetings").take(1),
  }));
  expect(state).toMatchObject({ people: [], deals: [], meetings: [] });
  expect(state.receipts).toHaveLength(3);
  expect(state.receipts.every((row) => row.body === undefined)).toBe(true);
  const serialized = JSON.stringify({ items, state });
  for (const value of [
    contact.email,
    contact.phone,
    contact.first_name,
    contact.last_name,
    "private_fixture_token",
    submission.answers[0].value,
  ]) {
    expect(serialized).not.toContain(value);
  }
});

it.each([
  { scope: "submission", subjectId: submission.id },
  { scope: "prospect", subjectId: prospect.id },
])("blocks recovery when only the $scope needs contact review", async ({ scope, subjectId }) => {
  const { admin, apply, abandon, prepareContactReview } = await fixture();
  const id = await abandon();
  await apply(delivery("submission.abandoned", 3, { ...submission, id: "sub_sibling" }));
  const markContactReview = await prepareContactReview(subjectId);
  const items = await admin.query(recovery.list, {});
  expect(items).toMatchObject([{ at: abandonedAt + 1000 }, { id }]);
  const [sibling] = items;

  await markContactReview();

  const remaining = scope === "submission" ? [sibling] : [];
  expect(await admin.query(recovery.list, {})).toEqual(remaining);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual(remaining);
  const blocked = scope === "submission" ? [id] : [id, sibling.id];
  for (const blockedId of blocked) {
    await expect(admin.action(recovery.review, { id: blockedId })).rejects.toThrow(
      "This unfinished form is no longer available",
    );
    await expect(admin.mutation(recovery.dismiss, { id: blockedId })).rejects.toThrow(
      "This unfinished form is no longer available",
    );
  }
  expect(fetchStub).not.toHaveBeenCalled();
});

it.each([
  { scope: "booking", subjectId: "bkg_older" },
  { scope: "submission", subjectId: "sub_older" },
])("blocks recovery when only an older sibling's $scope needs contact review", async ({ subjectId }) => {
  const { t, tenantId, admin, connectionId, apply, abandon } = await fixture();
  const minute = 60_000;
  const startedAt = Date.parse(answeredAt);
  const activatedAt = startedAt - 180 * minute;
  await t.run(({ db }) => db.patch("calvanaConnections", connectionId, {
    connectedAt: activatedAt,
    verifiedAt: activatedAt,
    approvedAt: activatedAt,
  }));

  const olderBookedAt = startedAt - 120 * minute;
  const newerBookedAt = startedAt - 60 * minute;
  const priorBooking = (id: string, submissionId: string, bookedAt: number) => ({
    ...laterBooking,
    id,
    submission_id: submissionId,
    booked_at: new Date(bookedAt).toISOString(),
    updated_at: new Date(bookedAt).toISOString(),
    start_at: new Date(bookedAt + 10 * minute).toISOString(),
    end_at: new Date(bookedAt + 40 * minute).toISOString(),
  });
  const older = priorBooking("bkg_older", "sub_older", olderBookedAt);
  const newer = priorBooking("bkg_prior_newer", "sub_prior_newer", newerBookedAt);
  vi.setSystemTime(olderBookedAt);
  const contactReviewReceiptId = await apply(delivery("booking.created", 10, older, olderBookedAt));
  await apply(delivery("submission.booked", 11, {
    ...submission,
    id: older.submission_id,
    status: "booked",
    booking_id: older.id,
    resume_url: null,
    created_at: new Date(olderBookedAt - minute).toISOString(),
    completed_at: older.booked_at,
    updated_at: older.booked_at,
  }, olderBookedAt));
  vi.setSystemTime(newerBookedAt);
  await apply(delivery("booking.created", 12, newer, newerBookedAt));
  vi.setSystemTime(now);

  const id = await abandon();
  const items = await admin.query(recovery.list, {});
  expect(items).toMatchObject([{ id, at: abandonedAt }]);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual(items);

  await t.run(async (ctx) => {
    const meetings = await ctx.db.query("meetings")
      .withIndex("by_tenantId_and_calvanaProspectId_and_createdAt", (q) =>
        q.eq("tenantId", tenantId).eq("calvanaProspectId", prospect.id))
      .order("desc")
      .take(3);
    expect(meetings).toMatchObject([
      { calvanaBookingId: newer.id, calvanaSubmissionId: newer.submission_id, createdAt: newerBookedAt },
      { calvanaBookingId: older.id, calvanaSubmissionId: older.submission_id, createdAt: olderBookedAt },
    ]);
    expect(await objectState(ctx, tenantId, prospect.id)).toBeNull();
    const subject = await objectState(ctx, tenantId, subjectId);
    if (!subject) throw new Error("Missing older sibling's Calvana object");
    await ctx.db.patch("calvanaObjects", subject._id, { contactReviewReceiptId });
  });

  expect(await admin.query(recovery.list, {})).toEqual([]);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual([]);
  await expect(admin.action(recovery.review, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  await expect(admin.mutation(recovery.dismiss, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await t.run(({ db }) => db.get("calvanaObjects", id))).toMatchObject({
    recoveryAt: abandonedAt,
  });
});

it("bounds the unfinished form page before checking each prospect and keeps every candidate reachable", async () => {
  const { t, tenantId, admin } = await fixture();
  const ids = await t.run(async ({ db }) => {
    const ids = [];
    for (let i = 0; i < 20; i++) {
      ids.push(await db.insert("calvanaObjects", {
        tenantId, workspaceId, subjectId: `sub_page_${i}`, prospectId: `pro_page_${i}`, formId: submission.form.id,
        progress: "partial", observed: 1, applied: 1, recoveryAt: abandonedAt + i,
      }));
    }
    return ids.reverse();
  });
  const next = (cursor: string | null, endCursor?: string) =>
    admin.query(recovery.page, { paginationOpts: { cursor, numItems: 20, endCursor } });
  const first = await next(null);
  expect(first.page).toHaveLength(8);
  expect(first.isDone).toBe(false);
  const second = await next(first.continueCursor);
  const last = await next(second.continueCursor);
  expect(last.isDone).toBe(true);
  expect([...first.page, ...second.page, ...last.page].map(row => row.id)).toEqual(ids);

  // On a reactive re-read an older client can supply a wider fixed range.
  const wide = await next(null, second.continueCursor);
  expect(wide).toMatchObject({ pageStatus: "SplitRequired", splitCursor: expect.any(String) });
  expect(fetchStub).not.toHaveBeenCalled();
});

it("paginates past more than 50 newer ineligible attempts", async () => {
  const { t, tenantId, admin, abandon } = await fixture();
  const id = await abandon();
  await t.run(async ({ db }) => {
    for (let i = 1; i <= 55; i++) {
      await db.insert("calvanaObjects", {
        tenantId,
        workspaceId,
        subjectId: `sub_unapproved_${i}`,
        prospectId: prospect.id,
        formId: "frm_unapproved",
        progress: "partial",
        observed: 1,
        applied: 1,
        recoveryAt: abandonedAt + i,
      });
    }
  });

  const first = await admin.query(recovery.page, { paginationOpts: { cursor: null, numItems: 500 } });
  expect(first).toMatchObject({ page: [], isDone: false });
  let last = first;
  for (let i = 0; i < 55 && !last.isDone; i++) {
    expect(last.page).toEqual([]);
    last = await admin.query(recovery.page, {
      paginationOpts: { cursor: last.continueCursor, numItems: 50 },
    });
  }
  expect(last).toMatchObject({
    page: [{ id, form: submission.form.name, at: abandonedAt, calendar: null }],
    isDone: true,
  });
  expect(fetchStub).not.toHaveBeenCalled();
});

it.each([
  ["submission.booked", { ...submission, status: "booked", booking_id: "bkg_recovery", resume_url: null }],
  ["submission.blocked", { ...submission, status: "blocked", resume_url: null }],
  ["submission.deleted", { object: "submission", id: submission.id, deleted: true }],
] as const)("closes a candidate after %s and ignores late earlier abandonment", async (type, payload) => {
  const { admin, apply, abandon } = await fixture();
  await abandon();
  await apply(delivery(type, 4, payload));
  await apply(delivery("submission.abandoned", 3));
  expect(await admin.query(recovery.list, {})).toEqual([]);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual([]);
  expect(fetchStub).not.toHaveBeenCalled();
});

it("limits listing, review and dismissal to settings admins in the candidate's tenant", async () => {
  const { t, admin, closer, abandon } = await fixture();
  const id = await abandon();
  const otherTenant = await t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      businessDayAppliedVersion: 0,
      companyName: "Other",
      contactEmail: "other@example.com",
      workosOrgId: "org_other",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    await db.insert("users", {
      tenantId,
      workosUserId: "user_other",
      email: "other@example.com",
      role: "tenant_admin",
      isActive: true,
    });
    await db.insert("users", {
      tenantId,
      workosUserId: "user_other_closer",
      email: "closer@other.example.com",
      role: "closer",
      isActive: true,
    });
    return tenantId;
  });
  await connect(t, { tenantId: otherTenant, workspaceId: "wsp_other" });
  const other = t.withIdentity({ subject: "user_other", org_id: "org_other" });
  await expect(closer.query(recovery.list, {})).rejects.toThrow();
  await expect(closer.query(recovery.page, firstPage)).rejects.toThrow();
  await expect(closer.action(recovery.review, { id })).rejects.toThrow();
  await expect(closer.mutation(recovery.dismiss, { id })).rejects.toThrow();
  expect(await other.query(recovery.list, {})).toEqual([]);
  expect(await other.query(recovery.page, firstPage)).toMatchObject({ page: [], isDone: true });
  await expect(other.action(recovery.review, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  await expect(other.mutation(recovery.dismiss, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await admin.query(recovery.list, {})).toMatchObject([{ id }]);
  await admin.mutation(recovery.dismiss, { id });
  expect(await admin.query(recovery.list, {})).toEqual([]);
  expect((await admin.query(recovery.page, firstPage)).page).toEqual([]);
});

it("withholds private details when approval is withdrawn during review", async () => {
  const { t, admin, connectionId, abandon } = await fixture();
  const id = await abandon();
  providerReads({
    beforeBookingResponse: () =>
      t.run(({ db }) => db.patch("calvanaConnections", connectionId, { approvedAt: undefined })),
  });
  await expect(admin.action(recovery.review, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(await admin.query(recovery.list, {})).toEqual([]);
  expect(await admin.query(recovery.page, firstPage)).toMatchObject({ page: [], isDone: true });
});

it("withholds provider details when the prospect needs contact review during a read", async () => {
  const { admin, abandon, prepareContactReview } = await fixture();
  const id = await abandon();
  providerReads({ beforeBookingResponse: await prepareContactReview(prospect.id) });

  await expect(admin.action(recovery.review, { id })).rejects.toThrow(
    "This unfinished form is no longer available",
  );
  expect(fetchStub).toHaveBeenCalledTimes(3);
});

it("closes a candidate after a live read finds a resumed submission", async () => {
  const { admin, abandon } = await fixture();
  const id = await abandon();
  providerReads({ current: { ...submission, updated_at: new Date(now).toISOString() } });
  await expect(admin.action(recovery.review, { id })).resolves.toBeNull();
  expect(fetchStub).toHaveBeenCalled();
  expect(await admin.query(recovery.list, {})).toEqual([]);
});

it("closes a candidate after the prospect books through a different submission", async () => {
  const { admin, abandon } = await fixture();
  const id = await abandon();
  providerReads({
    bookings: [laterBooking],
  });
  await expect(admin.action(recovery.review, { id })).resolves.toBeNull();
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(await admin.query(recovery.list, {})).toEqual([]);
});

it("preserves a candidate when its submission needs contact review during a booking check", async () => {
  const { t, admin, abandon, prepareContactReview } = await fixture();
  const id = await abandon();
  providerReads({
    bookings: [laterBooking],
    beforeBookingResponse: await prepareContactReview(submission.id),
  });

  await expect(admin.action(recovery.review, { id })).resolves.toBeNull();
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(await t.run(({ db }) => db.get("calvanaObjects", id))).toMatchObject({
    recoveryAt: abandonedAt,
  });
});
