import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isRecord } from "../lib/payloadExtraction";
import { bookingFieldIssue } from "./bookingHistory";
import { CALVANA_EVENT_TYPES, parseCalvanaBooking, parseCalvanaEvent } from "./events";

const publishedExamples = readFileSync(
  new URL("../../.docs/calvana/api/webhook-payloads.md", import.meta.url),
  "utf8",
);
const examplesByType = new Map(
  Array.from(
    publishedExamples.matchAll(/^## `([^`]+)`[\s\S]*?^```json\r?\n([\s\S]*?)^```/gm),
    ([, type, body]) => [type, JSON.parse(body) as unknown],
  ),
);

function publishedResponse(operation: string): unknown {
  const reference = readFileSync(new URL("../../.docs/calvana/api/reference.md", import.meta.url), "utf8");
  const section = reference.split(`<a id="${operation}"></a>`)[1];
  const body = section?.match(/^```json\r?\n([\s\S]*?)^```/m)?.[1];
  if (!body) throw new Error(`Missing Calvana reference example for ${operation}`);
  return JSON.parse(body);
}

const bookedAt = "2026-11-12T14:05:00.000Z";
const startsAt = "2026-11-18T14:05:00.000Z";
const endsAt = "2026-11-18T14:35:00.000Z";
const booking = {
  object: "booking",
  id: "bkg_example",
  start_at: startsAt,
  end_at: endsAt,
  booked_at: bookedAt,
  created_at: "2026-11-12T13:59:00Z",
  updated_at: bookedAt,
  timezone: "Europe/Warsaw",
  calendar: { id: "cal_example", name: "Discovery call" },
  form: { id: "frm_example", name: "Inbound" },
  submission_id: "sub_example",
  prospect: {
    id: "pro_example",
    first_name: "Jordan",
    last_name: "Rivera",
    email: "JORDAN@example.com",
    phone: "+14155550123",
  },
  host: { id: "mem_host", name: "Sam Lee", email: "sam.lee@example.com" },
  setter: { id: "mem_setter", name: "Setter" },
  booked_by: { id: "mem_operator", name: "Operator" },
  channel: "inbound",
  confirmation: { confirmed: false, confirmed_at: null, source: null },
  status: "scheduled",
  attendance: "upcoming",
  outcome: null,
  free: false,
  url_params: {
    utm_source: "Main",
    utm_campaign: "  Strategy  ",
    visitor_id: "visitor-1",
    email: "prefill@example.com",
  },
  answers: [
    {
      question_id: "qst_social",
      question_text: "Instagram",
      type: "text",
      value: "@jordan",
      truncated: false,
    },
    {
      question_id: "qst_private",
      question_text: "Attachment",
      type: "file_upload",
      value: "Private attachment",
      text: "Private attachment",
      truncated: false,
    },
    {
      question_id: "qst_truncated",
      question_text: "Phone",
      type: "phone",
      value: "+1415555",
      truncated: true,
    },
  ],
  conferencing: { provider: "zoom", status: "pending", host_url: "https://example.com/private-host" },
  guest_emails: ["guest@example.com"],
  links: { cancel_url: "https://example.com/private-cancel" },
};

function envelope(
  type: string,
  subject: Record<string, unknown>,
  previous: Record<string, unknown> | null = null,
) {
  return {
    id: "evt_example",
    object: "event",
    type,
    api_version: "v1",
    timestamp: bookedAt,
    revision: 2,
    test: false,
    workspace_id: "wsp_example",
    actor: { type: "api_key", api_key_id: "key_magnus", member_id: "mem_unrelated" },
    data: { object: subject, previous },
  };
}

describe("Calvana published webhook examples", () => {
  it.each(CALVANA_EVENT_TYPES)("normalizes %s", (type) => {
    const example = examplesByType.get(type);
    expect(example).toBeDefined();
    expect(parseCalvanaEvent(example)).toMatchObject({
      type,
      kind: type.split(".")[0],
      id: expect.stringMatching(/^evt_/),
      workspaceId: expect.stringMatching(/^wsp_/),
      subjectId: expect.any(String),
      timestamp: expect.any(Number),
      revision: expect.any(Number),
    });
  });
});

it("parses the published booking and event log response objects", () => {
  expect(parseCalvanaBooking(publishedResponse("get_booking"))).toMatchObject({
    id: expect.stringMatching(/^bkg_/),
    startAt: expect.any(Number),
    endAt: expect.any(Number),
  });
  const page = publishedResponse("list_events");
  if (!isRecord(page) || !Array.isArray(page.data)) throw new Error("Missing published Calvana event page");
  expect(page.data.length).toBeGreaterThan(0);
  for (const item of page.data) {
    expect(parseCalvanaEvent(item)).toMatchObject({
      id: expect.stringMatching(/^evt_/),
      revision: expect.any(Number),
      test: false,
    });
  }
});

describe("parseCalvanaBooking", () => {
  it("uses the booked time and keeps only supported identity and scheduling evidence", () => {
    const result = parseCalvanaBooking(booking);
    expect(result).toMatchObject({
      id: "bkg_example",
      bookedAt: Date.parse(bookedAt),
      updatedAt: Date.parse(bookedAt),
      startAt: Date.parse(startsAt),
      endAt: Date.parse(endsAt),
      timezone: "Europe/Warsaw",
      calendar: { id: "cal_example", name: "Discovery call" },
      form: { id: "frm_example", name: "Inbound" },
      submissionId: "sub_example",
      prospect: {
        id: "pro_example",
        name: "Jordan Rivera",
        email: "jordan@example.com",
        phone: "+14155550123",
      },
      host: { id: "mem_host", name: "Sam Lee", email: "sam.lee@example.com" },
      setterId: "mem_setter",
      bookedById: "mem_operator",
      channel: "inbound",
      confirmation: { confirmed: false, confirmedAt: null, source: null },
      free: false,
      conferencing: { provider: "zoom", status: "pending" },
      guestCount: 1,
      truncated: true,
    });
    expect(result.answers).toEqual([
      { id: "qst_social", label: "Instagram", value: "@jordan", type: "text" },
    ]);
    expect(result.urlParams).toEqual({
      utm_source: "Main",
      utm_campaign: "Strategy",
      visitor_id: "visitor-1",
    });
    const serialized = JSON.stringify(result);
    for (const secret of [
      "private-host",
      "private-cancel",
      "guest@example.com",
      "prefill@example.com",
      "Private attachment",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("omits a cut event answer and keeps the complete answer returned by the submission API", () => {
    const paragraph =
      "Our support team handles renewals manually. We want to give customers one place to manage their subscriptions and see when their next payment is due.";
    const text = Array.from({ length: 17 }, () => paragraph).join("\n\n");
    expect(text.length).toBeGreaterThan(2_000);
    const answer = {
      question_id: "qst_goal",
      question_text: "What are you looking to improve?",
      type: "long_text",
      value: text,
      text,
      truncated: false,
    };
    const cut = text.slice(0, 2_000);
    expect(
      parseCalvanaEvent(
        envelope("booking.created", {
          ...booking,
          answers: [{ ...answer, value: cut, text: cut, truncated: true }],
        }),
      ),
    ).toMatchObject({ booking: { answers: [], truncated: true } });
    expect(parseCalvanaBooking({ ...booking, answers: [answer] })).toMatchObject({
      answers: [{ id: answer.question_id, label: answer.question_text, value: text }],
      truncated: false,
    });
  });

  it.each([
    { type: "text", value: "permalink", text: "Display value", expected: "Display value" },
    { type: "website", value: "https://example.com", expected: "https://example.com" },
    { type: "email", value: "jordan@example.com", expected: "jordan@example.com" },
    { type: "phone", value: "+14155550123", expected: "+14155550123" },
    { type: "dropdown", value: ["North", "South"], expected: "North, South" },
    { type: "multiple_choice", value: ["Email", "Phone"], expected: "Email, Phone" },
    { type: "multi_select", value: ["Inbound", "Referrals"], expected: "Inbound, Referrals" },
    {
      type: "multi_select",
      value: ["Inbound", "Referrals"],
      text: "Inbound, Referrals",
      expected: "Inbound, Referrals",
    },
    { type: "checkbox", value: true, expected: "Yes" },
    { type: "checkbox", value: false, text: "No", expected: "No" },
    { type: "checkbox", value: false, expected: "No" },
    { type: "country", value: "Poland", expected: "Poland" },
  ])("normalizes $type answers to CRM text", ({ type, value, text, expected }) => {
    const answer = {
      question_id: "qst_example",
      question_text: "Question",
      type,
      value,
      text,
      truncated: false,
    };
    expect(parseCalvanaBooking({ ...booking, answers: [answer] }).answers).toEqual([
      { id: "qst_example", label: "Question", value: expected, type },
    ]);
  });

  it("enforces the complete answer size limit without cutting a valid Unicode answer", () => {
    const text = "🌻".repeat(3_000);
    const answer = {
      question_id: "qst_example",
      question_text: "Question",
      type: "long_text",
      value: text,
      text,
      truncated: false,
    };
    expect(parseCalvanaBooking({ ...booking, answers: [answer] }).answers).toEqual([
      { id: "qst_example", label: "Question", value: text, type: "long_text" },
    ]);
    const tooLong = text + "🌻";
    expect(
      parseCalvanaBooking({
        ...booking,
        answers: [
          { ...answer, value: tooLong, text: tooLong },
          { ...answer, type: "multi_select", value: ["x".repeat(1_500), "y".repeat(1_500)], text: undefined },
        ],
      }).answers,
    ).toEqual([]);
  });

  it("bounds the number of retained answers and exposes the truncation", () => {
    const answers = Array.from({ length: 51 }, () => booking.answers[0]);
    const result = parseCalvanaBooking({ ...booking, answers });
    expect(result.answers).toHaveLength(50);
    expect(result.truncated).toBe(true);
  });

  it("preserves null and false while omitting missing or malformed observations", () => {
    const result = parseCalvanaBooking({
      object: "booking",
      id: "bkg_sparse",
      status: "future_state",
      attendance: "no_show_both",
      outcome: null,
      free: false,
      start_at: "2026-02-30T14:05:00Z",
      end_at: 123,
      prospect: { id: "pro_sparse", email: "", phone: "not a phone" },
      form: null,
      submission_id: null,
    });
    expect(result).toMatchObject({
      status: "future_state",
      attendance: "no_show_both",
      outcome: null,
      free: false,
      form: null,
      submissionId: null,
    });
    expect(result).not.toHaveProperty("startAt");
    expect(result).not.toHaveProperty("endAt");
    expect(result.bookedAt).toBeUndefined();
    expect(result.answers).toBeUndefined();
    expect(result.prospect?.phone).toBeUndefined();
    expect(result.prospect?.email).toBeUndefined();
    expect(() => parseCalvanaBooking({ object: "booking", id: "secret" })).toThrow(
      /^Invalid Calvana booking$/,
    );
  });
});

describe("Calvana history answer diagnostics", () => {
  const answer = { ...booking.answers[0], question_text: "private-label", value: "@private.profile", text: "private.profile" };
  function issue(answers: unknown) {
    const raw = { ...booking, calendar: { ...booking.calendar, duration_minutes: 30 },
      conferencing: null, setter: null, booked_by: null, reschedule_count: 0, answers };
    return bookingFieldIssue(raw, parseCalvanaBooking(raw), answer.question_id)?.message;
  }

  it("preserves accepted handles and optional unanswered questions", () => {
    expect(issue([answer])).toBeUndefined();
    expect(issue([])).toBeUndefined();
    expect(issue([{ ...answer, value: null, text: "" }])).toBeUndefined();
    expect(issue([{ ...answer, question_id: "qst_another", value: true, type: "checkbox", text: "Yes" }])).toBeUndefined();
  });

  it.each([
    [null, /missing or malformed/],
    [[{ ...answer, question_id: "private-id" }], /invalid identifier/],
    [[{ ...answer, question_text: " " }], /label/],
    [[{ ...answer, type: "private-type" }], /unsupported question type/],
    [[{ ...answer, truncated: true }], /shortened/],
    [[{ ...answer, truncated: undefined }], /truncation flag/],
    [[{ ...answer, value: 42 }], /unsupported value/],
    [[{ ...answer, text: null }], /missing its display text/],
    [Array.from({ length: 51 }, (_, i) => ({ ...answer, question_id: "qst_" + i })), /review limit/],
    [[answer, answer], /more than once/],
    [[{ ...answer, value: null }], /unanswered question/],
    [[{ ...answer, value: "", text: "" }], /Instagram.*blank/],
    [[{ ...answer, question_id: "qst_blank", value: " ", text: "" }], /blank text answer/],
    [[{ ...answer, type: "multi_select", value: [], text: "" }], /empty selection/],
    [[{ ...answer, text: "a".repeat(3001) }], /display an answer in full/],
    [[{ ...answer, type: "long_text" }], /not a text response/],
    [[{ ...answer, text: "?" }], /displayed Instagram answer is not a valid handle/],
    [[{ ...answer, value: "?" }], /submitted Instagram answer is not a valid handle/],
    [[{ ...answer, value: "private_other" }], /do not match/],
  ] as const)("holds and identifies the failed rule without disclosing input %#", (answers, reason) => {
    const message = issue(answers);
    expect(message).toMatch(reason);
    expect(message).not.toMatch(/private|qst_|@/i);
  });
});

describe("parseCalvanaEvent", () => {
  it("preserves exact prior slot and host evidence when events arrive out of order", () => {
    const moved = {
      ...envelope(
        "booking.brought_forward",
        {
          ...booking,
          start_at: "2026-11-17T14:05:00Z",
          end_at: "2026-11-17T14:35:00Z",
          host: { id: "mem_successor", email: "next@example.com", name: "Alex" },
        },
        { start_at: startsAt, end_at: endsAt, host: booking.host },
      ),
      revision: 5,
    };
    const created = envelope("booking.created", booking);
    const later = parseCalvanaEvent(moved);
    const earlier = parseCalvanaEvent(created);
    expect(later).toMatchObject({
      revision: 5,
      subjectId: "bkg_example",
      booking: { startAt: Date.parse("2026-11-17T14:05:00Z"), host: { id: "mem_successor" } },
      actor: { type: "api_key", apiKeyId: "key_magnus" },
    });
    expect(later.kind === "booking" && later.previous).toStrictEqual({
      startAt: Date.parse(startsAt),
      endAt: Date.parse(endsAt),
      host: { id: "mem_host", name: "Sam Lee", email: "sam.lee@example.com" },
    });
    expect(earlier).toMatchObject({ revision: 2, subjectId: "bkg_example", previous: null });
    expect(parseCalvanaEvent(moved)).toEqual(later);
  });

  it("preserves cancellation and the replaced attendance outcome", () => {
    const outcome = {
      status: "no_show_both",
      recorded_at: startsAt,
      recorded_by: "system",
      cancel_reasons: [],
    };
    const canceled = parseCalvanaEvent(
      envelope(
        "booking.cancelled",
        {
          ...booking,
          status: "cancelled",
          attendance: "cancelled",
          free: true,
          outcome: {
            status: "cancelled",
            recorded_at: endsAt,
            recorded_by: "prospect",
            cancel_reasons: ["Chose another vendor"],
          },
        },
        { attendance: "no_show_both", status: "scheduled", outcome },
      ),
    );
    expect(canceled).toMatchObject({
      booking: {
        status: "cancelled",
        free: true,
        outcome: { recordedBy: "prospect", cancelReasons: ["Chose another vendor"] },
      },
      previous: {
        status: "scheduled",
        attendance: "no_show_both",
        outcome: { status: "no_show_both", recordedAt: Date.parse(startsAt) },
      },
    });
  });

  it("keeps non-booking subject facts without copying contact, note contents, or resume links", () => {
    const submitted = parseCalvanaEvent(
      envelope("submission.booked", {
        object: "submission",
        id: "sub_example",
        status: "booked",
        booking_id: "bkg_example",
        form: booking.form,
        routed_calendar: booking.calendar,
        prospect: booking.prospect,
        resume_url: "https://example.com/private-resume",
        answers: booking.answers,
      }),
    );
    expect(submitted).toMatchObject({
      kind: "submission",
      subjectId: "sub_example",
      submission: { prospectId: "pro_example", bookingId: "bkg_example", form: { id: "frm_example" } },
    });
    expect(JSON.stringify(submitted)).not.toMatch(/private-resume|jordan|qst_/i);

    const note = parseCalvanaEvent(
      envelope(
        "note.updated",
        {
          object: "note",
          id: "not_example",
          prospect_id: "pro_example",
          content: "Private note",
          author: null,
          truncated: true,
          updated_at: bookedAt,
        },
        { content: "Old private note" },
      ),
    );
    expect(note).toMatchObject({
      note: { prospectId: "pro_example", authorId: null, contentPresent: true, contentTruncated: true },
    });
    expect(JSON.stringify(note)).not.toMatch(/private note/i);

    expect(
      parseCalvanaEvent(
        envelope("note.deleted", {
          object: "note",
          id: "not_example",
          deleted: true,
        }),
      ),
    ).toMatchObject({ note: { id: "not_example", deleted: true } });
  });

  it("returns only envelope evidence for unknown event types", () => {
    const future = parseCalvanaEvent({ ...envelope("booking.future_change", booking), test: true });
    expect(future).toMatchObject({ kind: "unknown", type: "booking.future_change", test: true });
    expect(future).not.toHaveProperty("booking");
    expect(future).not.toHaveProperty("subjectId");
  });

  it("rejects invalid envelopes and mismatched subjects with safe errors", () => {
    const valid = envelope("booking.created", booking);
    for (const invalid of [
      null,
      { ...valid, timestamp: "secret" },
      { ...valid, test: "false" },
      { ...valid, workspace_id: "secret" },
      { ...valid, revision: 1.5 },
      { ...valid, api_version: "v2" },
    ]) {
      expect(() => parseCalvanaEvent(invalid)).toThrow(/^Invalid Calvana event envelope$/);
    }
    expect(() =>
      parseCalvanaEvent(envelope("booking.created", { object: "prospect", id: "pro_example" })),
    ).toThrow(/^Invalid Calvana event subject$/);
    expect(() =>
      parseCalvanaEvent(envelope("submission.deleted", { object: "submission", id: "sub_example" })),
    ).toThrow(/^Invalid Calvana event subject$/);
  });
});
