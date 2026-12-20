import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCalvanaAvailability,
  buildCalvanaBookingChange,
  buildCalvanaCreateBooking,
  buildCalvanaRoute,
  CalvanaSchedulingInputError,
  CalvanaSchedulingResponseError,
  parseCalvanaAvailability,
  parseCalvanaRoute,
} from "./schedulingContract";

const formId = "frm_00000000000000000000000001";
const calendarId = "cal_00000000000000000000000001";
const hostMemberId = "mem_00000000000000000000000001";
const setterMemberId = "mem_00000000000000000000000002";
const startAt = "2026-11-16T15:00:00Z";
const answers = [
  { questionId: "qst_00000000000000000000000001", value: "Dana" },
  { questionId: "qst_00000000000000000000000002", value: "dana@example.com" },
];
const wireAnswers = answers.map(({ questionId, value }) => ({ question_id: questionId, value }));
const route = { formId, answers };
const availability = {
  calendarId,
  startDate: "2026-11-01",
  endDate: "2026-11-14",
  timezone: "America/New_York",
};
const create = { ...route, calendarId, startAt, timezone: "Europe/Warsaw" };

describe("Calvana scheduling requests", () => {
  it("routes pooled or pinned answers, preserving checkbox and multi-select values", () => {
    expect(buildCalvanaRoute(route)).toStrictEqual({ formId, body: { answers: wireAnswers } });
    expect(
      buildCalvanaRoute({
        ...route,
        hostMemberId,
        setterMemberId,
        answers: [
          ...answers,
          { questionId: "qst_interest", value: ["  A ", "B"] },
          {
            questionId: "qst_confirm",
            value: false,
          },
        ],
      }),
    ).toStrictEqual({
      formId,
      body: {
        answers: [
          ...wireAnswers,
          { question_id: "qst_interest", value: ["A", "B"] },
          {
            question_id: "qst_confirm",
            value: false,
          },
        ],
        host_member_id: hostMemberId,
        setter_member_id: setterMemberId,
      },
    });
    expect(buildCalvanaRoute({ formId, answers: [] }).body).toEqual({ answers: [] });
  });

  it.each([
    { ...route, answers: [answers[0], answers[0]] },
    { ...route, answers: [{ questionId: formId, value: "Dana" }] },
    { ...route, answers: [{ questionId: "qst_email", value: { email: "dana@example.com" } }] },
    { ...route, answers: [{ questionId: "qst_opt", value: ["A", 1] }] },
    { ...route, answers: [{ questionId: "qst_long", value: "x".repeat(3_001) }] },
    { ...route, formId: "frm_example/route" },
    { ...route, hostMemberId: calendarId },
    { ...route, hostMemberIds: [hostMemberId] },
  ])("rejects invalid routes without exposing the supplied answers", (input) => {
    expect(() => buildCalvanaRoute(input as typeof route)).toThrow(CalvanaSchedulingInputError);
    expect(() => buildCalvanaRoute(input as typeof route)).toThrow(
      /^The Calvana scheduling request is invalid\.$/,
    );
  });

  it("uses one inclusive calendar window across a daylight saving transition", () => {
    const query = { start_date: "2026-11-01", end_date: "2026-11-14", timezone: "America/New_York" };
    expect(buildCalvanaAvailability(availability)).toStrictEqual({ calendarId, query });
    expect(buildCalvanaAvailability({ ...availability, hostMemberId })).toStrictEqual({
      calendarId,
      query: { ...query, host_member_id: hostMemberId },
    });
  });

  it.each([
    { ...availability, endDate: "2026-11-15" },
    { ...availability, endDate: "2026-10-31" },
    { ...availability, startDate: "2026-02-30" },
    { ...availability, timezone: "Mars/Olympus" },
    { ...availability, timezone: "+05:00" },
    { ...availability, calendarId: formId },
  ])("rejects invalid availability windows", (input) => {
    expect(() => buildCalvanaAvailability(input)).toThrow(CalvanaSchedulingInputError);
  });

  it("creates on the expected calendar with explicit empty UTMs and provider host assignment", () => {
    expect(buildCalvanaCreateBooking(create)).toStrictEqual({
      form_id: formId,
      calendar_id: calendarId,
      start_at: startAt,
      timezone: "Europe/Warsaw",
      answers: wireAnswers,
      url_params: {},
    });
  });

  it("passes the pin, attribution and supported create fields using vendor names", () => {
    expect(
      buildCalvanaCreateBooking({
        ...create,
        hostMemberId,
        setterMemberId,
        channel: "linkedin",
        prospectIp: "::ffff:203.0.113.24",
        guestEmails: ["sam.rivera@example.com"],
        urlParams: { utm_source: " YouTube ", utm_content: "vid-042" },
      }),
    ).toStrictEqual({
      form_id: formId,
      calendar_id: calendarId,
      start_at: startAt,
      timezone: "Europe/Warsaw",
      answers: wireAnswers,
      host_member_id: hostMemberId,
      setter_member_id: setterMemberId,
      channel: "linkedin",
      prospect_ip: "::ffff:203.0.113.24",
      guest_emails: ["sam.rivera@example.com"],
      url_params: { utm_source: "YouTube", utm_content: "vid-042" },
    });
  });

  it.each([
    { ...create, calendarId: undefined },
    { ...create, answers: [answers[0]] },
    { ...create, startAt: "2026-11-16T15:00:00" },
    { ...create, startAt: "2026-02-29T15:00:00Z" },
    { ...create, prospectIp: "203.0.113.24:443" },
    { ...create, prospectIp: "fe80::1%en0" },
    { ...create, guestEmails: ["invalid email"] },
    { ...create, urlParams: { utm_source: "main", visitor_id: "123" } },
    { ...create, urlParams: { utm_source: " " } },
  ])("rejects malformed bookings and non-UTM URL parameters", (input) => {
    expect(() => buildCalvanaCreateBooking(input as typeof create)).toThrow(CalvanaSchedulingInputError);
  });

  it("builds each supported booking change with its own body shape", () => {
    const bookingId = "bkg_00000000000000000000000001";
    expect(buildCalvanaBookingChange({ operation: "reschedule", bookingId, startAt })).toStrictEqual({
      operation: "reschedule",
      bookingId,
      body: { start_at: startAt },
    });
    expect(
      buildCalvanaBookingChange({ operation: "reschedule", bookingId, startAt, hostMemberId }),
    ).toStrictEqual({
      operation: "reschedule",
      bookingId,
      body: { start_at: startAt, host_member_id: hostMemberId },
    });
    expect(buildCalvanaBookingChange({ operation: "change_host", bookingId, hostMemberId })).toStrictEqual({
      operation: "change_host",
      bookingId,
      body: { host_member_id: hostMemberId },
    });
    expect(
      buildCalvanaBookingChange({ operation: "cancel", bookingId, reason: "  Changed travel plans  " }),
    ).toStrictEqual({
      operation: "cancel",
      bookingId,
      body: { reason: "Changed travel plans" },
    });
    expect(buildCalvanaBookingChange({ operation: "cancel", bookingId })).toStrictEqual({
      operation: "cancel",
      bookingId,
      body: {},
    });
    expect(buildCalvanaBookingChange({ operation: "confirm", bookingId })).toStrictEqual({
      operation: "confirm",
      bookingId,
    });
  });

  it.each([
    { operation: "cancel", bookingId: "bkg_example", reason: "  " },
    { operation: "reschedule", bookingId: "bkg_example", startAt: "2026-11-16" },
    { operation: "change_host", bookingId: "bkg_example" },
    { operation: "confirm", bookingId: "bkg_example", reason: "unrelated" },
    { operation: "confirm", bookingId: calendarId },
    { operation: "restore", bookingId: "bkg_example" },
  ])("rejects fields that do not belong to the booking operation", (input) => {
    expect(() => buildCalvanaBookingChange(input as Parameters<typeof buildCalvanaBookingChange>[0])).toThrow(
      CalvanaSchedulingInputError,
    );
  });
});

function publishedExample(operation: string): Record<string, unknown> {
  const reference = readFileSync(new URL("../../.docs/calvana/api/reference.md", import.meta.url), "utf8");
  const section = reference.split(`<a id="${operation}"></a>`)[1]?.split("[Operation index]")[0];
  const body = section?.match(/<summary>200 response example<\/summary>\s*```json\r?\n([\s\S]*?)^```/m)?.[1];
  if (!body) throw new Error(`Missing Calvana response example for ${operation}`);
  return JSON.parse(body) as Record<string, unknown>;
}

describe("Calvana scheduling responses", () => {
  it("uses the published routing result and safely closes other outcomes", () => {
    const example = publishedExample("route_form_answers");
    expect(parseCalvanaRoute({ ...example, email: "private@example.com" })).toStrictEqual({
      result: "calendar",
      calendarId,
    });
    for (const result of ["incomplete", "disqualified"]) {
      expect(parseCalvanaRoute({ ...example, result, calendar_id: null })).toStrictEqual({ result });
    }
    for (const result of ["finished", "dead_end", "future_result"]) {
      expect(parseCalvanaRoute({ ...example, result, calendar_id: null })).toStrictEqual({
        result: "unavailable",
      });
    }
    expect(() => parseCalvanaRoute({ ...example, calendar_id: null })).toThrow(
      CalvanaSchedulingResponseError,
    );
    expect(() => parseCalvanaRoute({ ...example, result: "disqualified" })).toThrow(
      CalvanaSchedulingResponseError,
    );
  });

  it("reads the published slots, preserving their ISO timestamps", () => {
    expect(parseCalvanaAvailability(publishedExample("get_calendar_availability"))).toStrictEqual({
      calendarId,
      timezone: "UTC",
      days: [
        {
          date: "2026-11-15",
          slots: [
            { startAt: "2026-11-15T09:00:00.000Z", endAt: "2026-11-15T09:30:00.000Z" },
            { startAt: "2026-11-15T09:30:00.000Z", endAt: "2026-11-15T10:00:00.000Z" },
            { startAt: "2026-11-15T10:00:00.000Z", endAt: "2026-11-15T10:30:00.000Z" },
            { startAt: "2026-11-15T10:30:00.000Z", endAt: "2026-11-15T11:00:00.000Z" },
          ],
        },
      ],
    });
  });

  it("strips unknown fields throughout the availability result and rejects reversed slots", () => {
    const object = {
      object: "availability",
      calendar_id: calendarId,
      timezone: "UTC",
      guests: ["secret@example.com"],
    };
    const day = { date: "2026-11-16", metadata: "private" };
    const slot = { start_at: startAt, end_at: "2026-11-16T15:30:00Z", host_email: "private@example.com" };
    expect(parseCalvanaAvailability({ ...object, days: [{ ...day, slots: [slot] }] })).toStrictEqual({
      calendarId,
      timezone: "UTC",
      days: [{ date: day.date, slots: [{ startAt, endAt: slot.end_at }] }],
    });
    expect(parseCalvanaAvailability({ ...object, days: [] })).toStrictEqual({
      calendarId,
      timezone: "UTC",
      days: [],
    });
    expect(() =>
      parseCalvanaAvailability({ ...object, days: [{ ...day, slots: [{ ...slot, end_at: startAt }] }] }),
    ).toThrow(CalvanaSchedulingResponseError);
  });
});
