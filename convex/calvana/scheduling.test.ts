import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness, qualifiedLifecycle } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import { seal } from "./api";
import type { Catalog, Mappings } from "./schema";

const NOW = Date.parse("2026-12-18T15:00:00Z");
const DAY = "2026-12-19";
const START = `${DAY}T15:00:00Z`;
const LATER = `${DAY}T16:00:00Z`;
const FORM = "frm_strategy";
const PERSONAL_FORM = "frm_personal";
const CALENDAR = "cal_strategy";
const PERSONAL_CALENDAR = "cal_personal";
const HOST = "mem_closer";
const OTHER_HOST = "mem_second";
const BOOKING = "bkg_strategy";
const PROSPECT = "pro_existing";
const SUBMISSION = "sub_strategy";
const EMAIL = "existing@example.com";
const WORKSPACE = "wsp_fixture";
const KEY = "fixture_calvana_key";
const KEY_ID = "key_fixture";
const REVISION = 9;
const guard = { version: 2, generation: 1 };
const answers = [
  { questionId: "qst_name", value: "Dana" },
  { questionId: "qst_email", value: "dana@example.com" },
];
const wireAnswers = answers.map(({ questionId, value }) => ({ question_id: questionId, value }));
const route = { ...guard, formId: FORM, answers };
const availability = {
  ...guard,
  formId: FORM,
  calendarId: CALENDAR,
  timezone: "UTC",
  startDate: DAY,
  endDate: DAY,
};
const create = {
  operation: "create",
  formId: FORM,
  calendarId: CALENDAR,
  startAt: START,
  timezone: "UTC",
  answers,
};
const wireCreate = {
  form_id: FORM,
  calendar_id: CALENDAR,
  start_at: START,
  timezone: "UTC",
  answers: wireAnswers,
  url_params: {},
};
const existingBooking = {
  object: "booking",
  id: BOOKING,
  status: "scheduled",
  attendance: "upcoming",
  outcome: null,
  start_at: START,
  end_at: LATER,
  timezone: "UTC",
  calendar: { id: CALENDAR, name: "Strategy", duration_minutes: 60 },
  host: { id: HOST, name: HOST, email: `${HOST}@calvana.example` },
  setter: null,
  booked_by: null,
  prospect: { id: PROSPECT, first_name: "Existing", last_name: "", email: EMAIL, phone: "" },
  guest_emails: [],
  form: { id: FORM, name: FORM },
  submission_id: SUBMISSION,
  answers: [
    {
      question_id: "qst_name",
      question_text: "Name",
      type: "text",
      value: "Existing",
      text: "Existing",
      truncated: false,
    },
    {
      question_id: "qst_email",
      question_text: "Email",
      type: "email",
      value: EMAIL,
      text: EMAIL,
      truncated: false,
    },
  ],
  confirmation: { confirmed: false, confirmed_at: null, source: null },
  free: false,
  reschedule_count: 0,
  conferencing: null,
  links: null,
  channel: null,
  url_params: {},
  booked_at: new Date(NOW).toISOString(),
  created_at: new Date(NOW).toISOString(),
  updated_at: new Date(NOW).toISOString(),
};
const cancelledBooking = {
  ...existingBooking,
  status: "cancelled",
  attendance: "cancelled",
  outcome: {
    status: "cancelled",
    recorded_at: new Date(NOW).toISOString(),
    recorded_by: "host",
    cancel_reasons: [],
  },
  free: true,
};
const { scheduling, settings, analytics } = api.calvana;
const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 3).toString("base64"));
  vi.stubGlobal("fetch", fetchStub.mockReset().mockRejectedValue(new Error("Unexpected provider request")));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function outgoing(index: number) {
  const [url, init] = fetchStub.mock.calls[index];
  return {
    url: new URL(url),
    method: init.method,
    headers: new Headers(init.headers),
    body: init.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
  };
}

function routed(calendarId = CALENDAR) {
  return Response.json({ object: "route", result: "calendar", calendar_id: calendarId });
}

function available(headers?: HeadersInit) {
  return Response.json(
    {
      object: "availability",
      calendar_id: CALENDAR,
      timezone: "UTC",
      days: [{ date: DAY, slots: [{ start_at: START, end_at: LATER }] }],
    },
    { headers },
  );
}

function acknowledged({ host = HOST, startAt = START, formId = FORM, calendarId = CALENDAR } = {}) {
  return Response.json({
    object: "booking",
    id: BOOKING,
    status: "scheduled",
    start_at: startAt,
    calendar: { id: calendarId },
    form: { id: formId },
    host: { id: host },
  });
}

function holdResponse() {
  let respond!: (response: Response) => void;
  fetchStub.mockReturnValueOnce(
    new Promise((resolve) => {
      respond = resolve;
    }),
  );
  return respond;
}

function command(input: object, requestId = "request_booking_1", expected = guard) {
  return { ...expected, requestId, input: JSON.stringify(input) };
}

async function fixture() {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const scope = { tenantId, workspaceId: WORKSPACE };
  const key = await seal(scope, "key", KEY);
  const ids = await t.run(async ({ db }) => {
    const assigned = (await db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_closer"))
      .unique())!;
    const secondId = await db.insert("users", {
      tenantId,
      workosUserId: "user_second",
      email: "second@example.com",
      role: "closer",
      isActive: true,
    });
    const programId = await db.insert("tenantPrograms", {
      tenantId,
      name: "Strategy",
      normalizedName: "strategy",
      linkCode: "strategy",
      createdAt: NOW,
      updatedAt: NOW,
      createdByUserId: assigned._id,
    });
    const catalog: Catalog = {
      members: [HOST, OTHER_HOST].map((id) => ({
        id,
        name: id,
        email: `${id}@calvana.example`,
        active: true,
        takesCalls: true,
        pickable: true,
      })),
      calendars: [
        { id: CALENDAR, name: "Strategy", active: true, duration: 60, hosts: [HOST, OTHER_HOST] },
        { id: PERSONAL_CALENDAR, name: "Personal", active: true, duration: 60, hosts: [HOST] },
      ],
      forms: [
        [FORM, CALENDAR],
        [PERSONAL_FORM, PERSONAL_CALENDAR],
      ].map(([id, calendarId]) => ({
        id,
        name: id,
        url: `https://calvana.com/book/fixture/${id}`,
        live: true,
        calendars: [calendarId],
        updatedAt: new Date(NOW).toISOString(),
        questions: [
          { id: "qst_name", text: "Name", type: "text", contact: "first_name", options: [], required: true },
          { id: "qst_email", text: "Email", type: "email", contact: "email", options: [], required: true },
        ],
      })),
    };
    const mappings: Mappings = {
      hosts: [
        { memberId: HOST, userId: assigned._id },
        { memberId: OTHER_HOST, userId: secondId },
      ],
      calendars: catalog.calendars.map(({ id }) => ({ calendarId: id, programId })),
      forms: [
        { formId: FORM, purpose: "routing", shared: true, teamIds: [] },
        { formId: PERSONAL_FORM, purpose: "personal", shared: true, teamIds: [] },
      ],
      analytics: false,
    };
    await db.patch("tenants", tenantId, {
      bookingProvider: "calvana",
      bookingProviderVersion: guard.version,
    });
    const connId = await db.insert("calvanaConnections", {
      ...scope,
      name: "Fixture",
      timezone: "UTC",
      key,
      keyId: KEY_ID,
      secret: "unused",
      endpointId: "whe_fixture",
      routeHash: "fixture",
      generation: guard.generation,
      connectedAt: NOW,
      verifiedAt: NOW,
      checkedAt: NOW,
      approvedAt: NOW,
      catalog,
      mappings,
    });
    return { assignedId: assigned._id, connId, programId, mappings };
  });

  async function existingMeeting(
    provider: "calvana" | "calendly" = "calvana",
    scheduledAt = Date.parse(START),
  ) {
    return t.run(async ({ db }) => {
      const leadId = await db.insert("leads", {
        tenantId,
        email: EMAIL,
        status: "active",
        firstSeenAt: NOW,
        updatedAt: NOW,
        ...qualifiedLifecycle(NOW),
      });
      const opportunityId = await db.insert("opportunities", {
        tenantId,
        leadId,
        assignedCloserId: ids.assignedId,
        source: provider,
        stage: "booked",
        outcome: "open",
        createdAt: NOW,
        updatedAt: NOW,
      });
      const meetingId = await db.insert("meetings", {
        tenantId,
        opportunityId,
        assignedCloserId: ids.assignedId,
        scheduledAt,
        durationMinutes: 60,
        status: "scheduled",
        createdAt: NOW,
        ...(provider === "calvana"
          ? {
              bookingProvider: provider,
              calvanaBookingId: BOOKING,
              calvanaHostId: HOST,
              calvanaCalendarId: CALENDAR,
              calvanaFormId: FORM,
              calvanaProspectId: PROSPECT,
              calvanaSubmissionId: SUBMISSION,
              calvanaTimeZone: "UTC",
              calvanaConfirmed: false,
              calvanaFree: false,
              calvanaEvidence: { attendance: "upcoming", updatedAt: NOW },
            }
          : {
              calendlyEventUri: "https://api.calendly.com/scheduled_events/fixture",
              calendlyInviteeUri: "https://api.calendly.com/scheduled_events/fixture/invitees/person",
            }),
      });
      if (provider === "calvana") {
        await db.insert("calvanaObjects", {
          ...scope,
          subjectId: BOOKING,
          meetingId,
          leadId,
          prospectId: PROSPECT,
          formId: FORM,
          observed: REVISION,
          applied: REVISION,
          lastEventAt: NOW,
          lastType: "booking.created",
        });
      }
      return meetingId;
    });
  }

  async function selectCalendly(beforeConfirm?: () => Promise<void>) {
    await t.run(async ({ db }) => {
      await db.insert("tenantCalendlyConnections", {
        tenantId,
        connectionStatus: "connected",
        calendlyRefreshToken: "fixture_refresh",
        lastWebhookVerifiedAt: Date.now(),
        calendlyWebhookSigningKey: "fixture_secret",
        calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
      });
      await db.insert("eventTypeConfigs", {
        tenantId,
        displayName: "Strategy",
        createdAt: NOW,
        bookingProgramId: ids.programId,
        calendlyEventTypeUri: "https://api.calendly.com/event_types/fixture",
        bookingBaseUrl: "https://calendly.com/fixture/strategy",
      });
    });
    const input = { provider: "calendly" as const, expectedVersion: guard.version };
    const review = await admin.query(settings.previewSwitch, { provider: "calendly" });
    if (review.busy.length) {
      await expect(admin.mutation(settings.select, input)).rejects.toThrow("Review");
    }
    await beforeConfirm?.();
    const version = await admin.mutation(settings.select, { ...input, confirmation: review.confirmation });
    return { ...guard, version };
  }

  return {
    t,
    admin,
    closer,
    scope,
    ...ids,
    existingMeeting,
    selectCalendly,
    otherCloser: t.withIdentity({ subject: "user_second", org_id: "org_test" }),
    commands: () => t.run(({ db }) => db.query("bookingCommands").take(10)),
  };
}

it("lists approved pools and requires the same closer pin on routing, availability and create", async () => {
  const { admin, closer } = await fixture();
  const adminOptions = await admin.query(scheduling.options, {});
  expect(adminOptions).toMatchObject({
    ...guard,
    timezone: "UTC",
    hosts: [{ id: HOST }, { id: OTHER_HOST }],
  });
  expect(adminOptions?.forms.find((f) => f.id === FORM)).not.toHaveProperty("hostMemberId");
  expect(adminOptions?.forms.find((f) => f.id === PERSONAL_FORM)).toMatchObject({ hostMemberId: HOST });
  expect(await closer.query(scheduling.options, {})).toMatchObject({
    forms: [
      { id: FORM, hostMemberId: HOST },
      { id: PERSONAL_FORM, hostMemberId: HOST },
    ],
    hosts: [{ id: HOST }],
  });

  await expect(closer.action(scheduling.route, route)).rejects.toThrow("settings changed");
  await expect(
    closer.action(scheduling.availability, { ...availability, hostMemberId: OTHER_HOST }),
  ).rejects.toThrow("settings changed");
  await expect(
    closer.action(scheduling.submit, command({ ...create, hostMemberId: OTHER_HOST })),
  ).rejects.toThrow("settings changed");
  expect(fetchStub).not.toHaveBeenCalled();

  fetchStub
    .mockResolvedValueOnce(routed())
    .mockResolvedValueOnce(available())
    .mockResolvedValueOnce(acknowledged());
  await expect(closer.action(scheduling.route, { ...route, hostMemberId: HOST })).resolves.toEqual({
    result: "calendar",
    calendarId: CALENDAR,
  });
  await expect(
    closer.action(scheduling.availability, { ...availability, hostMemberId: HOST }),
  ).resolves.toEqual({
    calendarId: CALENDAR,
    timezone: "UTC",
    days: [{ date: DAY, slots: [{ startAt: START, endAt: LATER }] }],
  });
  await expect(closer.action(scheduling.submit, command({ ...create, hostMemberId: HOST }))).resolves.toEqual(
    { status: "sent", bookingId: BOOKING },
  );

  const routing = outgoing(0);
  expect(routing.url.href).toBe(`https://api.calvana.com/v1/forms/${FORM}/route`);
  expect(routing.method).toBe("POST");
  expect(routing.body).toEqual({ answers: wireAnswers, host_member_id: HOST });
  expect(routing.headers.get("Authorization")).toBe(`Bearer ${KEY}`);
  const times = outgoing(1);
  expect(times.url.pathname).toBe(`/v1/calendars/${CALENDAR}/availability`);
  expect(times.method).toBe("GET");
  expect(Object.fromEntries(times.url.searchParams)).toEqual({
    start_date: DAY,
    end_date: DAY,
    timezone: "UTC",
    host_member_id: HOST,
  });
  expect(outgoing(2).body).toEqual({ ...wireCreate, host_member_id: HOST });
});

it("rejects a routed calendar outside the chosen form and leaves a pooled create unpinned", async () => {
  const { t, admin, commands } = await fixture();
  fetchStub
    .mockResolvedValueOnce(routed(PERSONAL_CALENDAR))
    .mockResolvedValueOnce(acknowledged({ host: OTHER_HOST }));
  await expect(admin.action(scheduling.route, route)).rejects.toThrow("settings changed");
  await expect(admin.action(scheduling.submit, command(create))).resolves.toEqual({
    status: "sent",
    bookingId: BOOKING,
  });
  const request = outgoing(1);
  expect(request.url.pathname).toBe("/v1/bookings");
  expect(request.method).toBe("POST");
  expect(request.body).toEqual(wireCreate);
  expect(await commands()).toMatchObject([{ state: "sent", providerBookingId: BOOKING }]);
  expect(await t.run(({ db }) => db.query("meetings").first())).toBeNull();
});

it("serializes duplicate submits and conflicting creates while a named closer's booking is in flight", async () => {
  const { closer, commands } = await fixture();
  const input = { ...create, hostMemberId: HOST };
  const request = command(input);
  const respond = holdResponse();
  const first = closer.action(scheduling.submit, request);
  await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
  try {
    await expect(closer.action(scheduling.submit, request)).rejects.toThrow("already being updated");
    await expect(closer.action(scheduling.submit, command(input, "request_booking_2"))).rejects.toThrow(
      "already being updated",
    );
    const otherAnswers = [answers[0], { ...answers[1], value: "other@example.com" }];
    await expect(
      closer.action(scheduling.submit, command({ ...input, answers: otherAnswers }, "request_booking_3")),
    ).rejects.toThrow("already being updated");
  } finally {
    respond(acknowledged());
    await first;
  }
  const result = { status: "sent", bookingId: BOOKING };
  expect(await first).toEqual(result);
  expect(await closer.action(scheduling.submit, request)).toEqual(result);
  await expect(closer.action(scheduling.submit, command({ ...input, startAt: LATER }))).rejects.toThrow(
    "settings changed",
  );
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(await commands()).toMatchObject([{ requestId: request.requestId, state: "sent" }]);
});

it.each([true, false])(
  "fences a changed generation and permits a retry only on the same key identity (%s)",
  async (sameKey) => {
    const { t, admin, connId, scope, commands } = await fixture();
    const request = command(create);
    fetchStub.mockRejectedValueOnce(new Error("Provider response was lost"));
    await expect(admin.action(scheduling.submit, request)).resolves.toEqual({ status: "uncertain" });
    const [saved] = await commands();
    expect(saved).toMatchObject({ state: "uncertain", keyId: KEY_ID, request: expect.any(String) });
    expect(saved.request).not.toContain("dana@example.com");

    const rotatedKey = "fixture_rotated_key";
    const sealed = await seal(scope, "key", rotatedKey);
    const generation = guard.generation + 1;
    await t.run(({ db }) =>
      db.patch("calvanaConnections", connId, {
        generation,
        key: sealed,
        keyId: sameKey ? KEY_ID : "key_replacement",
      }),
    );
    await expect(admin.action(scheduling.submit, request)).rejects.toThrow("settings changed");
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const retry = { ...request, generation };
    if (!sameKey) {
      await expect(admin.action(scheduling.submit, retry)).rejects.toThrow("API key changed");
      expect(fetchStub).toHaveBeenCalledTimes(1);
      return;
    }

    fetchStub.mockResolvedValueOnce(acknowledged());
    await expect(admin.action(scheduling.submit, retry)).resolves.toEqual({
      status: "sent",
      bookingId: BOOKING,
    });
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect(outgoing(0).headers.get("Idempotency-Key")).toBe(saved.key);
    expect(outgoing(1).headers.get("Idempotency-Key")).toBe(saved.key);
    expect(outgoing(1).headers.get("Authorization")).toBe(`Bearer ${rotatedKey}`);
    expect(fetchStub.mock.calls[1][1].body).toBe(fetchStub.mock.calls[0][1].body);
    const [finished] = await commands();
    expect(finished.state).toBe("sent");
    expect(finished.request).toBeUndefined();
  },
);

it.each([
  { change: "analytics only", remapped: false },
  { change: "personal calendar remapped to Direct", remapped: true },
])("checks the original route when retrying a staff create ($change)", async ({ remapped }) => {
  const { admin, mappings, commands } = await fixture();
  const originalVersion = await admin.mutation(settings.saveMappings, {
    expectedVersion: guard.version,
    checkedAt: NOW,
    mappings,
  });
  vi.setSystemTime(Date.now() + 1000);
  const input = {
    ...create,
    formId: PERSONAL_FORM,
    calendarId: PERSONAL_CALENDAR,
    hostMemberId: HOST,
  };
  const request = command(input, "request_booking_1", { ...guard, version: originalVersion });
  fetchStub.mockRejectedValueOnce(new Error("Provider response was lost"));
  await expect(admin.action(scheduling.submit, request)).resolves.toEqual({ status: "uncertain" });
  const [saved] = await commands();
  expect(saved).toMatchObject({ state: "uncertain", version: originalVersion, createdAt: Date.now() });

  // A reservation and an approval can happen in the same millisecond.
  const version = await admin.mutation(settings.saveMappings, {
    expectedVersion: originalVersion,
    checkedAt: NOW,
    mappings: remapped ? {
      ...mappings,
      calendars: mappings.calendars.map((cal) => cal.calendarId === PERSONAL_CALENDAR
        ? { ...cal, programId: null }
        : cal),
    } : { ...mappings, analytics: true },
  });
  const retry = { ...request, version };
  if (remapped) {
    expect(await admin.query(scheduling.options, {})).toMatchObject({
      version,
      forms: expect.arrayContaining([expect.objectContaining({
        id: PERSONAL_FORM,
        calendars: [PERSONAL_CALENDAR],
        hostMemberId: HOST,
      })]),
    });
    await expect(admin.action(scheduling.submit, retry)).rejects.toThrow("settings changed");
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(await commands()).toEqual([saved]);
    return;
  }

  fetchStub.mockResolvedValueOnce(acknowledged({ formId: PERSONAL_FORM, calendarId: PERSONAL_CALENDAR }));
  await expect(admin.action(scheduling.submit, retry)).resolves.toEqual({ status: "sent", bookingId: BOOKING });
  expect(fetchStub).toHaveBeenCalledTimes(2);
  expect(outgoing(1).headers.get("Idempotency-Key")).toBe(saved.key);
  expect(await commands()).toMatchObject([{ _id: saved._id, state: "sent", providerBookingId: BOOKING }]);
});

it("a host cannot control someone else's deal through an assigned invitation", async () => {
  const { t, closer, admin, existingMeeting } = await fixture();
  const meetingId = await existingMeeting();
  await t.run(async ({ db }) => {
    const m = await db.get("meetings", meetingId);
    await db.patch("opportunities", m!.opportunityId, { assignedCloserId: undefined });
  });
  expect(await closer.query(scheduling.options, { meetingId })).toBeNull();
  expect(await admin.query(scheduling.options, { meetingId })).toMatchObject({ booking: { canEdit: true } });
  await expect(
    closer.action(
      scheduling.submit,
      command({ operation: "cancel", meetingId, revision: REVISION }, "request_cancel_denied"),
    ),
  ).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it.each([0, 2])(
  "refuses a pending move when confirming busy times %i minutes after preview",
  async (minutes) => {
    const { t, admin, existingMeeting, selectCalendly } = await fixture();
    await existingMeeting("calvana", NOW + 60_000);
    await expect(
      selectCalendly(async () => {
        await t.run(async ({ db }) => {
          const state = (await db.query("calvanaObjects").unique())!;
          await db.patch("calvanaObjects", state._id, { observed: REVISION + 1 });
        });
        vi.setSystemTime(NOW + minutes * 60_000);
      }),
    ).rejects.toThrow("Calvana");
    const preview = await admin.query(settings.previewSwitch, { provider: "calendly" });
    expect(preview.blocking).toEqual([expect.stringContaining("Calvana")]);
    expect((await admin.query(settings.status, {})).selected).toBe("calvana");
  },
);

it("stops new Calvana bookings after switching to Calendly and keeps management for an existing slot", async () => {
  const { t, admin, closer, existingMeeting, selectCalendly } = await fixture();
  const meetingId = await existingMeeting();
  const current = await selectCalendly();
  expect(current.version).toBe(guard.version + 1);
  expect(await admin.query(scheduling.options, {})).toBeNull();
  await expect(admin.action(scheduling.route, route)).rejects.toThrow("settings changed");
  await expect(admin.action(scheduling.availability, availability)).rejects.toThrow("settings changed");
  await expect(admin.action(scheduling.submit, command(create))).rejects.toThrow("settings changed");
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await closer.query(scheduling.options, { meetingId })).toMatchObject({
    ...current,
    forms: [],
    booking: { id: BOOKING, canEdit: true, revision: REVISION },
  });

  fetchStub
    .mockResolvedValueOnce(available())
    .mockResolvedValueOnce(Response.json(existingBooking))
    .mockResolvedValueOnce(Response.json(cancelledBooking));
  const { formId: _formId, ...existingAvailability } = availability;
  await expect(
    closer.action(scheduling.availability, {
      ...existingAvailability,
      ...current,
      meetingId,
      hostMemberId: HOST,
    }),
  ).resolves.toMatchObject({ calendarId: CALENDAR });
  const cancel = { operation: "cancel", meetingId, revision: REVISION };
  const request = command(cancel, "request_cancel_1", current);
  await expect(closer.action(scheduling.submit, request)).resolves.toEqual({
    status: "sent",
    bookingId: BOOKING,
  });
  await expect(closer.action(scheduling.submit, request)).resolves.toEqual({
    status: "sent",
    bookingId: BOOKING,
  });
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(outgoing(1)).toMatchObject({ method: "GET", body: undefined });
  expect(outgoing(1).url.pathname).toBe(`/v1/bookings/${BOOKING}`);
  expect(outgoing(1).headers.get("Authorization")).toBe(`Bearer ${KEY}`);
  expect(outgoing(2)).toMatchObject({ method: "POST", body: {} });
  expect(outgoing(2).url.pathname).toBe(`/v1/bookings/${BOOKING}/cancel`);
  expect(await t.run(({ db }) => db.get("meetings", meetingId))).toMatchObject({ status: "scheduled" });
});

it.each([
  ["moved", { ...existingBooking, start_at: LATER, end_at: `${DAY}T17:00:00Z` }],
  ["shortened", { ...existingBooking, end_at: `${DAY}T15:30:00Z` }],
  [
    "assigned to a different host",
    {
      ...existingBooking,
      host: { id: OTHER_HOST, name: OTHER_HOST, email: `${OTHER_HOST}@calvana.example` },
    },
  ],
  [
    "moved to a different calendar",
    { ...existingBooking, calendar: { ...existingBooking.calendar, id: PERSONAL_CALENDAR } },
  ],
  ["linked to a different form", { ...existingBooking, form: { id: PERSONAL_FORM, name: PERSONAL_FORM } }],
  [
    "linked to a different prospect",
    { ...existingBooking, prospect: { ...existingBooking.prospect, id: "pro_other" } },
  ],
  ["already cancelled", cancelledBooking],
])("does not cancel an existing slot that Calvana reports as %s", async (_label, booking) => {
  const { admin, existingMeeting, commands } = await fixture();
  const meetingId = await existingMeeting();
  fetchStub.mockResolvedValueOnce(Response.json(booking));
  await expect(
    admin.action(scheduling.submit, command({ operation: "cancel", meetingId, revision: REVISION })),
  ).rejects.toThrow();
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(outgoing(0).method).toBe("GET");
  expect(outgoing(0).url.pathname).toBe(`/v1/bookings/${BOOKING}`);
  expect((await commands()).filter((row) => row.state !== "failed")).toEqual([]);
});

it("does not cancel an existing slot Calvana cannot verify", async () => {
  const { admin, existingMeeting, commands } = await fixture();
  const meetingId = await existingMeeting();
  fetchStub.mockResolvedValueOnce(Response.json({ code: "resource_not_found" }, { status: 404 }));
  await expect(
    admin.action(scheduling.submit, command({ operation: "cancel", meetingId, revision: REVISION })),
  ).rejects.toThrow();
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(outgoing(0).method).toBe("GET");
  expect((await commands()).filter((row) => row.state !== "failed")).toEqual([]);
});

it("does not send a cancellation when a new revision applies during the preflight read", async () => {
  const { t, scope, admin, existingMeeting, commands } = await fixture();
  const meetingId = await existingMeeting();
  const respond = holdResponse();
  const pending = admin.action(
    scheduling.submit,
    command({ operation: "cancel", meetingId, revision: REVISION }),
  );
  // Attach the assertion before releasing the response, including on test failure.
  const rejected = expect(pending).rejects.toThrow("settings changed");
  try {
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
    const event = {
      id: "evt_conference_ready",
      object: "event",
      type: "booking.updated",
      api_version: "v1",
      timestamp: new Date(NOW + 1_000).toISOString(),
      revision: REVISION + 1,
      test: false,
      workspace_id: WORKSPACE,
      actor: { type: "system", member_id: null, api_key_id: null, app: null, reason: "conferencing" },
      data: {
        object: {
          ...existingBooking,
          updated_at: new Date(NOW + 1_000).toISOString(),
          conferencing: { provider: "google_meet", status: "ready" },
        },
        previous: { conferencing: null },
      },
    };
    const raw = JSON.stringify(event);
    await t.mutation(internal.calvana.inbox.receive, {
      ...scope,
      generation: guard.generation,
      eventId: event.id,
      subjectId: BOOKING,
      type: event.type,
      revision: event.revision,
      occurredAt: Date.parse(event.timestamp),
      body: await seal(scope, `event:${event.id}`, raw),
      fromLog: true,
    });
    const receipt = await t.run(({ db }) =>
      db
        .query("calvanaReceipts")
        .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", scope.tenantId).eq("eventId", event.id))
        .unique(),
    );
    await t.mutation(internal.calvana.inbox.commit, { id: receipt!._id, generation: guard.generation, raw });
    expect(await admin.query(scheduling.options, { meetingId })).toMatchObject({
      booking: {
        id: BOOKING,
        canEdit: true,
        revision: REVISION + 1,
        startAt: Date.parse(START),
        hostMemberId: HOST,
      },
    });
  } finally {
    respond(Response.json(existingBooking));
    await rejected;
  }
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(outgoing(0).method).toBe("GET");
  expect((await commands()).filter((row) => row.state !== "failed")).toEqual([]);
});

it.each(["route", "availability"] as const)(
  "discards an in-flight %s response after switching providers",
  async (operation) => {
    const { admin, selectCalendly } = await fixture();
    const respond = holdResponse();
    const pending =
      operation === "route"
        ? admin.action(scheduling.route, route)
        : admin.action(scheduling.availability, availability);
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
    await selectCalendly();
    respond(operation === "route" ? routed() : available());
    await expect(pending).rejects.toThrow("settings changed");
  },
);

it("rejects an unauthorized or stale local booking before contacting Calvana", async () => {
  const { t, scope, admin, otherCloser, existingMeeting, commands } = await fixture();
  const meetingId = await existingMeeting();
  await t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Other",
      contactEmail: "other@example.com",
      createdBy: "test",
      workosOrgId: "org_other",
      status: "active",
      inviteExpiresAt: NOW,
    });
    await db.insert("users", {
      tenantId,
      role: "tenant_admin",
      workosUserId: "user_other_admin",
      email: "other@example.com",
      isActive: true,
    });
    await db.insert("calvanaConnections", {
      tenantId,
      workspaceId: "wsp_other",
      name: "Other",
      timezone: "UTC",
      key: "unused",
      secret: "unused",
      endpointId: "whe_other",
      routeHash: "other",
      generation: 1,
      connectedAt: NOW,
      verifiedAt: NOW,
      checkedAt: NOW,
      catalog: { members: [], calendars: [], forms: [] },
      mappings: { hosts: [], calendars: [], forms: [], analytics: false },
    });
  });
  const otherAdmin = t.withIdentity({ subject: "user_other_admin", org_id: "org_other" });
  const confirm = { operation: "confirm", meetingId, revision: REVISION };
  expect(await otherAdmin.query(scheduling.options, { meetingId })).toBeNull();
  await expect(
    otherAdmin.action(scheduling.submit, command(confirm, "request_confirm_1", { ...guard, version: 0 })),
  ).rejects.toThrow("settings changed");
  expect(await otherCloser.query(scheduling.options, { meetingId })).toBeNull();
  await expect(otherCloser.action(scheduling.submit, command(confirm))).rejects.toThrow("settings changed");
  await expect(
    admin.action(scheduling.submit, command({ ...confirm, revision: REVISION - 1 })),
  ).rejects.toThrow("settings changed");
  await t.run(async ({ db }) => {
    const cursor = await db
      .query("calvanaObjects")
      .withIndex("by_tenantId_and_subjectId", (q) =>
        q.eq("tenantId", scope.tenantId).eq("subjectId", BOOKING),
      )
      .unique();
    await db.patch("calvanaObjects", cursor!._id, { observed: REVISION + 1 });
  });
  await expect(admin.action(scheduling.submit, command(confirm))).rejects.toThrow("settings changed");
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await commands()).toEqual([]);
});

it("keeps a definitive prospect conflict from turning into a duplicate or an implicit reschedule", async () => {
  const { admin, commands } = await fixture();
  const request = command(create);
  fetchStub.mockResolvedValueOnce(Response.json({ code: "prospect_already_booked" }, { status: 409 }));
  await expect(admin.action(scheduling.submit, request)).rejects.toThrow("This person already has a call");
  await expect(admin.action(scheduling.submit, request)).rejects.toThrow("This request was refused");
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(outgoing(0).url.pathname).toBe("/v1/bookings");
  const [failed] = await commands();
  expect(failed).toMatchObject({ state: "failed", error: "prospect_already_booked" });
  expect(failed.request).toBeUndefined();
});

it("rejects pooled and pinned bookings overlapping a legacy Calendly appointment and allows the adjacent slot", async () => {
  const { admin, closer, existingMeeting, commands } = await fixture();
  await existingMeeting("calendly", Date.parse(START) - 30 * 60_000);
  await expect(admin.action(scheduling.submit, command(create))).rejects.toThrow(
    "calendar invitation overlaps",
  );
  const input = { ...create, hostMemberId: HOST };
  await expect(closer.action(scheduling.submit, command(input))).rejects.toThrow(
    "calendar invitation overlaps",
  );
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await commands()).toEqual([]);
  const startAt = `${DAY}T15:30:00Z`;
  fetchStub.mockResolvedValueOnce(acknowledged({ startAt }));
  await expect(closer.action(scheduling.submit, command({ ...input, startAt }))).resolves.toEqual({
    status: "sent",
    bookingId: BOOKING,
  });
});

it("shares routing and availability cooldown across staff and resumes after the provider reset", async () => {
  const { admin, closer } = await fixture();
  fetchStub.mockResolvedValueOnce(available({ RateLimit: '"availability"; r=0; t=7' }));
  await expect(admin.action(scheduling.availability, availability)).resolves.toMatchObject({
    calendarId: CALENDAR,
  });
  await expect(closer.action(scheduling.route, { ...route, hostMemberId: HOST })).rejects.toThrow(
    "Try again in 7s",
  );
  expect(fetchStub).toHaveBeenCalledTimes(1);
  vi.setSystemTime(NOW + 7_000);
  fetchStub.mockResolvedValueOnce(routed());
  await expect(closer.action(scheduling.route, { ...route, hostMemberId: HOST })).resolves.toEqual({
    result: "calendar",
    calendarId: CALENDAR,
  });
});

it("discards an analytics response after the connection generation changes in flight", async () => {
  const { t, admin, closer, connId, mappings } = await fixture();
  await t.run(({ db }) =>
    db.patch("calvanaConnections", connId, { mappings: { ...mappings, analytics: true } }),
  );
  const query = { input: JSON.stringify({ panel: "options" }) };
  await expect(closer.action(analytics.read, query)).rejects.toThrow("Insufficient permissions");
  expect(fetchStub).not.toHaveBeenCalled();

  const respond = holdResponse();
  const pending = admin.action(analytics.read, query);
  await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
  expect(outgoing(0).url.pathname).toBe("/v1/analytics/options");
  await t.run(({ db }) => db.patch("calvanaConnections", connId, { generation: guard.generation + 1 }));
  respond(
    Response.json({
      object: "analytics_options",
      today: DAY,
      timezone: "UTC",
      first_call_at: null,
      metrics: [],
      numbers: [],
      forms: [],
      dimensions: [],
    }),
  );
  await expect(pending).rejects.toThrow("Report access changed");
});
