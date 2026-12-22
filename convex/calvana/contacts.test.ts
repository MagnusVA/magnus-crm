import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness, qualifiedLifecycle } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import { seal } from "./api";

const UPDATED_AT = "2026-12-18T15:00:00.000Z";
const NEWER = "2026-12-18T16:00:00.000Z";
const NOW = Date.parse(UPDATED_AT);
const GENERATION = 1;
const REQUEST_ID = "44e2096d-03e4-42b2-9316-536ce4ba9260";
const WORKSPACE = "wsp_fixture";
const BOOKING = "bkg_fixture";
const PROSPECT = "pro_fixture";
const SUBMISSION = "sub_fixture";
const HOST = "mem_closer";
const OTHER_HOST = "mem_other";
const CONTACT_PATH = `/v1/prospects/${PROSPECT}`;
const NOTES_PATH = `${CONTACT_PATH}/notes`;
const CRM_CONTACT = { fullName: "Dana Jones", email: "dana.crm@example.com", phone: "+14155550122" };
const prospect = {
  object: "prospect",
  id: PROSPECT,
  first_name: "Dana",
  last_name: "Jones",
  email: "dana.calvana@example.com",
  phone: "+14155550123",
  spam: false,
  form_progress: "booked",
  channel: null,
  created_at: UPDATED_AT,
  updated_at: UPDATED_AT,
};
const note = {
  object: "note",
  id: "not_fixture",
  prospect_id: PROSPECT,
  content: "Asked for a demo.",
  source: "app",
  author: { id: HOST, name: "Casey", email: "casey@example.com" },
  created_at: UPDATED_AT,
  updated_at: UPDATED_AT,
};
const noteChange = { type: "note", content: "Wants a demo for 12 seats." } as const;
const contactChange = { type: "contact", firstName: "Dani", email: "dana.new@example.com" } as const;
const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const { contacts } = api.calvana;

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

async function fixture() {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });
  const scope = { tenantId, workspaceId: WORKSPACE };
  const key = await seal(scope, "key", "fixture_calvana_key");
  const ids = await t.run(async ({ db }) => {
    const host = (await db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_closer"))
      .unique())!;
    const otherCloserId = await db.insert("users", {
      tenantId,
      workosUserId: "user_other",
      email: "other@example.com",
      role: "closer",
      isActive: true,
    });
    await db.patch("tenants", tenantId, { bookingProvider: "calvana", bookingProviderVersion: 2 });
    await db.insert("calvanaConnections", {
      ...scope,
      name: "Fixture",
      timezone: "UTC",
      key,
      keyId: "key_fixture",
      secret: "unused",
      endpointId: "whe_fixture",
      routeHash: "fixture",
      generation: GENERATION,
      connectedAt: NOW,
      verifiedAt: NOW,
      checkedAt: NOW,
      approvedAt: NOW,
      catalog: {
        members: [HOST, OTHER_HOST].map((id) => ({
          id,
          name: id,
          email: `${id}@example.com`,
          active: true,
          takesCalls: true,
          pickable: true,
        })),
        calendars: [],
        forms: [],
      },
      mappings: {
        hosts: [
          { memberId: HOST, userId: host._id },
          { memberId: OTHER_HOST, userId: otherCloserId },
        ],
        calendars: [],
        forms: [],
        analytics: false,
      },
    });
    const leadId = await db.insert("leads", {
      tenantId,
      ...CRM_CONTACT,
      status: "active",
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
    const opportunityId = await db.insert("opportunities", {
      tenantId,
      leadId,
      assignedCloserId: host._id,
      source: "calvana",
      stage: "booked",
      outcome: "open",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const meetingId = await db.insert("meetings", {
      tenantId,
      opportunityId,
      assignedCloserId: host._id,
      bookingProvider: "calvana",
      calvanaBookingId: BOOKING,
      calvanaProspectId: PROSPECT,
      calvanaHostId: HOST,
      scheduledAt: NOW + 86_400_000,
      durationMinutes: 60,
      status: "scheduled",
      createdAt: NOW,
    });
    const linkId = await db.insert("calvanaObjects", {
      ...scope,
      subjectId: BOOKING,
      meetingId,
      leadId,
      prospectId: PROSPECT,
      observed: 2,
      applied: 2,
    });
    return { meetingId, leadId, opportunityId, linkId, otherCloserId };
  });
  return {
    t,
    tenantId,
    admin,
    closer,
    ...ids,
    otherCloser: t.withIdentity({ subject: "user_other", org_id: "org_test" }),
    command: {
      meetingId: ids.meetingId,
      generation: GENERATION,
      updatedAt: UPDATED_AT,
      requestId: REQUEST_ID,
    },
  };
}

async function holdContact(
  { t, tenantId, meetingId, leadId, linkId }: Awaited<ReturnType<typeof fixture>>,
  kind: "booking" | "prospect" | "submission",
) {
  const scope = { tenantId, workspaceId: WORKSPACE };
  const source = {
    booking: { subjectId: BOOKING, type: "booking.created", reason: "identity_conflict" },
    prospect: {
      subjectId: PROSPECT,
      type: "prospect.updated",
      reason: "Review conflicting identifiers before using this Calvana contact.",
    },
    submission: {
      subjectId: SUBMISSION,
      type: "submission.booked",
      reason: "The form and booking identify different people.",
    },
  }[kind];
  await t.run(async ({ db }) => {
    const contactReviewReceiptId = await db.insert("calvanaReceipts", {
      ...scope,
      ...source,
      eventId: "evt_contact_review",
      revision: 3,
      occurredAt: NOW,
      receivedAt: NOW,
      meetingId,
      state: "held",
    });
    if (kind === "booking") {
      await db.patch("calvanaObjects", linkId, { contactReviewReceiptId, observed: 3 });
      return;
    }
    if (kind === "submission") {
      await db.patch("meetings", meetingId, { calvanaSubmissionId: SUBMISSION });
    }
    await db.insert("calvanaObjects", {
      ...scope,
      subjectId: source.subjectId,
      leadId,
      prospectId: PROSPECT,
      ...(kind === "submission" ? { bookingId: BOOKING } : {}),
      observed: 3,
      applied: 2,
      contactReviewReceiptId,
    });
  });
}

function page(data: unknown[], next: string | null = null) {
  return Response.json({ object: "list", data, has_more: next !== null, next_cursor: next });
}

it("reads the linked prospect and pages only that prospect's notes for staff with access", async () => {
  const { admin, closer, meetingId } = await fixture();
  const cursor = "next+page=1";
  const olderNote = { ...note, id: "not_older", source: "api", author: null };
  fetchStub.mockImplementation(async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (init.method === "GET" && pathname === CONTACT_PATH) return Response.json(prospect);
    if (init.method === "GET" && pathname === NOTES_PATH) {
      expect(searchParams.get("limit")).toBe("25");
      return searchParams.get("cursor") === cursor ? page([olderNote]) : page([note], cursor);
    }
    throw new Error("Unexpected provider request");
  });

  const first = await admin.action(contacts.read, { meetingId });
  expect(first).toEqual({
    generation: GENERATION,
    updatedAt: UPDATED_AT,
    canEdit: true,
    firstName: "Dana",
    lastName: "Jones",
    email: prospect.email,
    phone: prospect.phone,
    spam: false,
    notes: [{ id: note.id, content: note.content, author: note.author.name, at: note.updated_at }],
    next: expect.any(String),
  });
  expect(first.next).not.toBe(cursor);
  expect(await closer.action(contacts.read, { meetingId, cursor: first.next! })).toMatchObject({
    canEdit: false,
    notes: [{ id: olderNote.id, author: null }],
    next: null,
  });
  await expect(closer.action(contacts.read, { meetingId, cursor })).rejects.toThrow();
  expect(fetchStub).toHaveBeenCalledTimes(4);
});

it("rejects a provider page that includes a note from a different prospect", async () => {
  const { admin, meetingId } = await fixture();
  const otherNote = {
    ...note,
    id: "not_other",
    prospect_id: "pro_other",
    content: "Another prospect's note",
  };
  fetchStub.mockImplementation(async (url) =>
    new URL(url).pathname === CONTACT_PATH ? Response.json(prospect) : page([note, otherNote]),
  );
  await expect(admin.action(contacts.read, { meetingId })).rejects.toThrow();
  expect(fetchStub).toHaveBeenCalledTimes(2);
});

it("blocks writes by the assigned closer and reads after the deal changes hands", async () => {
  const { t, closer, otherCloser, meetingId, opportunityId, otherCloserId, command } = await fixture();
  await expect(closer.action(contacts.write, { ...command, change: noteChange })).rejects.toThrow();
  await expect(otherCloser.action(contacts.read, { meetingId })).rejects.toThrow();
  await t.run(({ db }) => db.patch("opportunities", opportunityId, { assignedCloserId: otherCloserId }));
  await expect(closer.action(contacts.read, { meetingId })).rejects.toThrow();
  await expect(otherCloser.action(contacts.read, { meetingId })).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it("requires both the current Calvana host mapping and the CRM owner for closer access", async () => {
  const { t, closer, otherCloser, meetingId } = await fixture();
  await t.run(({ db }) => db.patch("meetings", meetingId, { calvanaHostId: OTHER_HOST }));
  await expect(closer.action(contacts.read, { meetingId })).rejects.toThrow();
  await expect(otherCloser.action(contacts.read, { meetingId })).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it("discards a response when the closer loses access during the provider read", async () => {
  const { t, closer, meetingId, opportunityId, otherCloserId } = await fixture();
  let respond!: (value: Response) => void;
  const notes = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  fetchStub.mockImplementation(async (url) => {
    if (new URL(url).pathname === CONTACT_PATH) return Response.json(prospect);
    return notes;
  });
  const pending = closer.action(contacts.read, { meetingId });
  try {
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2));
    await t.run(({ db }) => db.patch("opportunities", opportunityId, { assignedCloserId: otherCloserId }));
  } finally {
    respond(page([note]));
  }
  await expect(pending).rejects.toThrow();
});

it("rejects caller-provided prospect IDs and mismatched workspace links before fetching", async () => {
  const { t, admin, meetingId, linkId, command } = await fixture();
  const arbitrary = { meetingId, prospectId: "pro_other" };
  await expect(admin.action(contacts.read, arbitrary)).rejects.toThrow("prospectId");
  await expect(
    admin.action(contacts.write, { ...command, ...arbitrary, change: noteChange }),
  ).rejects.toThrow("prospectId");
  await t.run(({ db }) => db.patch("calvanaObjects", linkId, { workspaceId: "wsp_other" }));
  await expect(admin.action(contacts.read, { meetingId })).rejects.toThrow();
  await expect(admin.action(contacts.write, { ...command, change: noteChange })).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it.each(["booking", "prospect", "submission"] as const)(
  "blocks contact and note access when only the %s is held for contact review",
  async (kind) => {
    const h = await fixture();
    const detail = () => h.closer.query(api.closer.meetingDetail.getMeetingDetail, { meetingId: h.meetingId });
    expect((await detail()).meeting.calvanaProspectId).toBe(PROSPECT);
    await holdContact(h, kind);
    const held = await detail();
    expect(held.meeting.calvanaProspectId).toBeUndefined();
    expect(held.meeting.calvanaSubmissionId).toBeUndefined();
    expect(held.bookingAnswers).toEqual([]);
    expect(held.meetingHistory.map(m => m.calvanaProspectId)).toEqual([undefined]);

    await expect(h.admin.action(contacts.read, { meetingId: h.meetingId })).rejects.toThrow();
    await expect(h.closer.action(contacts.read, { meetingId: h.meetingId })).rejects.toThrow();
    await expect(h.admin.action(contacts.write, { ...h.command, change: noteChange })).rejects.toThrow();
    await expect(h.admin.action(contacts.write, { ...h.command, change: contactChange })).rejects.toThrow();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(await h.t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
  },
);

it.each(["booking", "submission"] as const)(
  "blocks contact access and hides answers for a newer sibling when only the older %s is marked",
  async (kind) => {
    const h = await fixture();
    const { t, tenantId, leadId, opportunityId, closer, admin } = h;
    const siblingBookingId = "bkg_sibling";
    const siblingSubmissionId = "sub_sibling";
    const answer = {
      fieldKey: "goal",
      question: "What would you like to discuss?",
      answer: "A demo for our team",
      capturedAt: Date.parse(NEWER),
    };
    vi.setSystemTime(answer.capturedAt);
    const meetingId = await t.run(async ({ db }) => {
      const { _id, _creationTime, ...original } = (await db.get("meetings", h.meetingId))!;
      const meetingId = await db.insert("meetings", {
        ...original,
        calvanaBookingId: siblingBookingId,
        calvanaFormId: "frm_fixture",
        calvanaSubmissionId: siblingSubmissionId,
        createdAt: answer.capturedAt,
        scheduledAt: original.scheduledAt + 86_400_000,
      });
      const state = { tenantId, workspaceId: WORKSPACE, leadId, prospectId: PROSPECT, observed: 2, applied: 2 };
      await db.insert("calvanaObjects", { ...state, subjectId: siblingBookingId, meetingId });
      await db.insert("calvanaObjects", {
        ...state, subjectId: siblingSubmissionId, bookingId: siblingBookingId, formId: "frm_fixture",
      });
      await db.insert("meetingFormResponses", {
        tenantId, leadId, opportunityId, meetingId,
        fieldKey: answer.fieldKey, questionLabelSnapshot: answer.question, answerText: answer.answer,
        capturedAt: answer.capturedAt,
      });
      return meetingId;
    });
    const detail = () => closer.query(api.closer.meetingDetail.getMeetingDetail, { meetingId });
    expect(await detail()).toMatchObject({
      meeting: { calvanaProspectId: PROSPECT, calvanaSubmissionId: siblingSubmissionId },
      bookingAnswers: [answer],
    });
    fetchStub
      .mockResolvedValueOnce(Response.json({ ...prospect, email: CRM_CONTACT.email, phone: CRM_CONTACT.phone }))
      .mockResolvedValueOnce(page([note]));
    await expect(closer.action(contacts.read, { meetingId })).resolves.toMatchObject({
      email: CRM_CONTACT.email, phone: CRM_CONTACT.phone, notes: [{ id: note.id }],
    });
    fetchStub.mockClear();

    await holdContact(h, kind);

    const unavailable = "Refresh the meeting and check the linked Calvana contact.";
    await expect(closer.action(contacts.read, { meetingId })).rejects.toThrow(unavailable);
    await expect(admin.action(contacts.read, { meetingId })).rejects.toThrow(unavailable);
    await expect(admin.action(contacts.write, { ...h.command, meetingId, change: noteChange }))
      .rejects.toThrow(unavailable);
    await expect(admin.action(contacts.write, { ...h.command, meetingId, change: contactChange }))
      .rejects.toThrow(unavailable);
    expect(fetchStub).not.toHaveBeenCalled();
    expect(await t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);

    const held = await detail();
    expect(held.meeting.calvanaProspectId).toBeUndefined();
    expect(held.meeting.calvanaSubmissionId).toBeUndefined();
    expect(held.bookingAnswers).toEqual([]);
  },
);

it("withholds a sibling meeting's in-flight contact and notes when its prospect is held", async () => {
  const h = await fixture();
  const siblingId = await h.t.run(async ({ db }) => {
    const { _id, _creationTime, ...original } = (await db.get("meetings", h.meetingId))!;
    const siblingBookingId = "bkg_sibling";
    const meetingId = await db.insert("meetings", {
      ...original,
      calvanaBookingId: siblingBookingId,
      scheduledAt: original.scheduledAt + 86_400_000,
    });
    await db.insert("calvanaObjects", {
      tenantId: h.tenantId,
      workspaceId: WORKSPACE,
      subjectId: siblingBookingId,
      meetingId,
      leadId: h.leadId,
      prospectId: PROSPECT,
      observed: 2,
      applied: 2,
    });
    return meetingId;
  });
  let respond!: (response: Response) => void;
  const notes = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  fetchStub.mockResolvedValueOnce(Response.json(prospect)).mockReturnValueOnce(notes);

  const pending = h.closer.action(contacts.read, { meetingId: siblingId });
  try {
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2));
    await holdContact(h, "prospect");
  } finally {
    respond(page([note]));
  }
  await expect(pending).rejects.toThrow();
  expect(fetchStub.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname])).toEqual([
    ["GET", CONTACT_PATH],
    ["GET", NOTES_PATH],
  ]);
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
});

it.each([
  { operation: "a note", change: noteChange },
  { operation: "a contact edit", change: contactChange },
])("blocks sending $operation when the prospect is held during preflight", async ({ change }) => {
  const h = await fixture();
  let respond!: (response: Response) => void;
  const preflight = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  fetchStub.mockReturnValueOnce(preflight);

  const pending = h.admin.action(contacts.write, { ...h.command, change });
  try {
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1));
    await holdContact(h, "prospect");
  } finally {
    respond(Response.json(prospect));
  }
  await expect(pending).rejects.toThrow();
  expect(fetchStub.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname])).toEqual([
    ["GET", CONTACT_PATH],
  ]);
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
});

it("withholds the acknowledgement of a sent note while its prospect is held", async () => {
  const h = await fixture();
  fetchStub
    .mockResolvedValueOnce(Response.json(prospect))
    .mockResolvedValueOnce(Response.json({ ...note, content: noteChange.content }, { status: 201 }));
  const request = { ...h.command, change: noteChange };
  await expect(h.admin.action(contacts.write, request)).resolves.toEqual({ status: "sent" });
  fetchStub.mockClear();

  await holdContact(h, "prospect");
  await expect(h.admin.action(contacts.write, request)).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it("does not fetch notes if a contact review starts during the prospect read", async () => {
  const h = await fixture();
  fetchStub.mockImplementationOnce(async () => {
    await holdContact(h, "prospect");
    return Response.json(prospect);
  }).mockResolvedValueOnce(page([note]));
  await expect(h.closer.action(contacts.read, { meetingId: h.meetingId })).rejects.toThrow();
  expect(fetchStub.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([CONTACT_PATH]);
});

it.each(["read", "write"])("checks access after the provider wait before the %s contact GET", async operation => {
  const h = await fixture();
  const provider = await import("./api");
  const send = provider.request;
  const spy = vi.spyOn(provider, "request").mockImplementation((ctx, conn, path, options) =>
    send({ ...ctx, runMutation: async (ref, ...args) => {
      const result = await ctx.runMutation(ref, ...args);
      if (getFunctionName(ref) === "calvana/api:reserve") await holdContact(h, "prospect");
      return result;
    } }, conn, path, options),
  );
  try {
    const pending = operation === "read"
      ? h.closer.action(contacts.read, { meetingId: h.meetingId })
      : h.admin.action(contacts.write, { ...h.command, change: noteChange });
    await expect(pending).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
  expect(fetchStub).not.toHaveBeenCalled();
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
});

async function interruptDispatch() {
  const provider = await import("./api");
  const send = provider.request;
  return vi.spyOn(provider, "request").mockImplementation(async (ctx, conn, path, options) => {
    if (options?.method !== "POST") return send(ctx, conn, path, options);
    const query = vi.spyOn(ctx, "runQuery").mockRejectedValueOnce(new Error("Temporary query failure"));
    try {
      return await send(ctx, conn, path, options);
    } finally {
      query.mockRestore();
    }
  });
}

it.each(["retry", "new edit"])("releases an unsent contact request after a query failure for a %s", async followUp => {
  const h = await fixture();
  const request = { ...h.command, change: noteChange };
  fetchStub.mockImplementation(async (_, init) => Response.json(init.method === "POST" ? note : prospect));
  const spy = await interruptDispatch();
  try {
    await expect(h.admin.action(contacts.write, request)).rejects.toThrow("This attempt stopped before sending.");
    await expect(h.admin.action(contacts.write, request)).rejects.toThrow("This attempt stopped before sending.");
  } finally {
    spy.mockRestore();
  }
  const rows = () => h.t.run(({ db }) => db.query("bookingCommands").take(3));
  const [first] = await rows();
  expect(first).toMatchObject({ state: "failed", error: "access_check_interrupted", contactAttempt: 2 });
  expect(fetchStub.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET"]);
  const next = followUp === "retry" ? request : { ...request, requestId: REQUEST_ID + "2" };
  await expect(h.admin.action(contacts.write, next)).resolves.toEqual({ status: "sent" });
  expect(fetchStub.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET", "GET", "POST"]);
  const key = new Headers(fetchStub.mock.calls[3][1].headers).get("Idempotency-Key");
  if (followUp === "retry") {
    expect(key).toBe(first.key);
    expect(await rows()).toMatchObject([{ _id: first._id, state: "sent", contactAttempt: 3 }]);
  } else {
    expect(key).not.toBe(first.key);
    expect(await rows()).toMatchObject([{ _id: first._id, state: "failed" }, { state: "sent" }]);
  }
});

it("keeps an uncertain note locked after a retry stops before dispatch", async () => {
  const h = await fixture();
  const request = { ...h.command, change: noteChange };
  fetchStub.mockImplementation(async (_, init) => {
    if (init.method === "POST") throw new Error("Lost the response");
    return Response.json(prospect);
  });
  await expect(h.admin.action(contacts.write, request)).resolves.toEqual({ status: "uncertain" });
  const spy = await interruptDispatch();
  try {
    await expect(h.admin.action(contacts.write, request)).resolves.toEqual({ status: "uncertain" });
  } finally {
    spy.mockRestore();
  }
  await expect(h.admin.action(contacts.write, { ...request, requestId: REQUEST_ID + "2" })).rejects.toThrow();
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(2))).toMatchObject([
    { state: "uncertain", contactAttempt: 2 },
  ]);
  expect(fetchStub.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
});

it("stops a reserved contact edit after the provider budget wait and before dispatch", async () => {
  const h = await fixture();
  fetchStub.mockResolvedValueOnce(Response.json(prospect));
  const provider = await import("./api");
  const send = provider.request;
  const spy = vi.spyOn(provider, "request").mockImplementation((ctx, conn, path, options) => {
    if (options?.method !== "PATCH") return send(ctx, conn, path, options);
    return send({ ...ctx, runMutation: async (ref, ...args) => {
      const result = await ctx.runMutation(ref, ...args);
      if (getFunctionName(ref) === "calvana/api:reserve") await holdContact(h, "prospect");
      return result;
    } }, conn, path, options);
  });
  try {
    await expect(h.admin.action(contacts.write, { ...h.command, change: contactChange })).rejects.toThrow(/contact/);
  } finally {
    spy.mockRestore();
  }
  expect(fetchStub.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  expect(await h.t.run(({ db }) => db.query("bookingCommands").take(2))).toMatchObject([
    { state: "failed", error: "access_changed" },
  ]);
});

it.each([false, true])("keeps a late contact attempt from releasing a newer one (legacy %s)", async legacy => {
  const h = await fixture();
  const args = {
    ...h.command, change: noteChange, prospect: PROSPECT, fingerprint: "same-edit", key: "fixture-key",
    current: { email: prospect.email, phone: prospect.phone },
  };
  const reserve = async () => {
    const r = await h.admin.mutation(internal.calvana.contacts.reserve, args);
    if (r.sent) throw new Error("Unexpected acknowledgement");
    return { id: r.id, attempt: r.attempt };
  };
  const access = (reservation: Awaited<ReturnType<typeof reserve>>) =>
    h.admin.query(internal.calvana.contacts.access, { meetingId: h.meetingId, editing: true, reservation });
  const older = await reserve();
  await expect(access(older)).resolves.toMatchObject({ prospect: PROSPECT });
  if (legacy) await h.t.run(({ db }) => db.patch("bookingCommands", older.id, { contactAttempt: undefined }));
  vi.setSystemTime(NOW + 31_000);
  const newer = await reserve();
  expect(newer.id).toBe(older.id);
  expect(newer.attempt).toBeGreaterThan(older.attempt);
  await expect(access(older)).rejects.toThrow();
  await h.t.mutation(internal.calvana.scheduling.finish, {
    id: older.id, state: "failed", contactAttempt: legacy ? undefined : older.attempt,
  });
  await expect(access(newer)).resolves.toMatchObject({ prospect: PROSPECT });
  await holdContact(h, "prospect");
  await expect(access(newer)).rejects.toThrow();
  expect(fetchStub).not.toHaveBeenCalled();
});

it("rejects a stale prospect timestamp before it can send a write", async () => {
  const { admin, command } = await fixture();
  fetchStub.mockResolvedValueOnce(Response.json({ ...prospect, updated_at: NEWER }));
  await expect(admin.action(contacts.write, { ...command, change: noteChange })).rejects.toThrow();
  expect(fetchStub.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
});

it.each([
  {
    method: "PATCH",
    path: CONTACT_PATH,
    change: contactChange,
    body: { first_name: "Dani", email: "dana.new@example.com" },
    response: { ...prospect, first_name: "Dani", email: "dana.new@example.com", updated_at: NEWER },
    status: 200,
  },
  {
    method: "POST",
    path: NOTES_PATH,
    change: noteChange,
    body: { content: noteChange.content },
    response: { ...note, author: null, source: "api", content: noteChange.content },
    status: 201,
  },
])(
  "sends the explicit admin $method once on retry and preserves the CRM contact",
  async ({ method, path, change, body, response, status }) => {
    const { t, admin, leadId, command } = await fixture();
    fetchStub
      .mockResolvedValueOnce(Response.json(prospect))
      .mockResolvedValueOnce(Response.json(response, { status }));
    const request = { ...command, change };
    await expect(admin.action(contacts.write, request)).resolves.toEqual({ status: "sent" });
    await expect(admin.action(contacts.write, request)).resolves.toEqual({ status: "sent" });

    const [[readUrl, read], [writeUrl, write]] = fetchStub.mock.calls;
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expect([read.method, new URL(readUrl).pathname]).toEqual(["GET", CONTACT_PATH]);
    expect([write.method, new URL(writeUrl).pathname]).toEqual([method, path]);
    expect(new Headers(write.headers).get("Idempotency-Key")).toEqual(expect.any(String));
    expect(JSON.parse(String(write.body))).toEqual(body);
    expect(await t.run(({ db }) => db.get("leads", leadId))).toMatchObject(CRM_CONTACT);
  },
);

it("reuses the provider idempotency key when the first note acknowledgement is lost", async () => {
  const { admin, command } = await fixture();
  fetchStub
    .mockResolvedValueOnce(Response.json(prospect))
    .mockRejectedValueOnce(new Error("Lost the response"))
    .mockResolvedValueOnce(Response.json(prospect))
    .mockResolvedValueOnce(
      Response.json(
        { ...note, content: noteChange.content, author: null, source: "api" },
        {
          status: 201,
          headers: { "Idempotent-Replayed": "true" },
        },
      ),
    );
  const request = { ...command, change: noteChange };
  await expect(admin.action(contacts.write, request)).resolves.toEqual({ status: "uncertain" });
  await expect(admin.action(contacts.write, request)).resolves.toEqual({ status: "sent" });
  const posts = fetchStub.mock.calls.filter(([, init]) => init.method === "POST");
  expect(posts).toHaveLength(2);
  const [[firstUrl, first], [retryUrl, retry]] = posts;
  expect(firstUrl).toBe(retryUrl);
  expect(first.body).toBe(retry.body);
  const key = new Headers(first.headers).get("Idempotency-Key");
  expect(key).toBeTruthy();
  expect(new Headers(retry.headers).get("Idempotency-Key")).toBe(key);
});

it("withholds a changed external contact and its notes if the current email belongs to someone else", async () => {
  const { t, leadId, closer, admin, meetingId, command } = await fixture();
  await t.run(async ({ db }) => {
    const lead = await db.get("leads", leadId);
    await db.insert("leads", {
      tenantId: lead!.tenantId,
      email: prospect.email,
      status: "active",
      firstSeenAt: NOW,
      updatedAt: NOW,
      ...qualifiedLifecycle(NOW),
    });
  });
  fetchStub
    .mockResolvedValueOnce(Response.json(prospect))
    .mockResolvedValueOnce(Response.json(prospect));
  const conflict = "This contact detail belongs to another person in Magnus.";
  await expect(closer.action(contacts.read, { meetingId })).rejects.toThrow(conflict);
  await expect(admin.action(contacts.write, { ...command, change: noteChange })).rejects.toThrow(conflict);
  expect(fetchStub.mock.calls.map(([url, init]) => [init.method, new URL(url).pathname])).toEqual([
    ["GET", CONTACT_PATH],
    ["GET", CONTACT_PATH],
  ]);
  expect(await t.run(({ db }) => db.query("bookingCommands").take(1))).toEqual([]);
});
