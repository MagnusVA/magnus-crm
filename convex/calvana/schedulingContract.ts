import { z } from "zod";

const formId = z.string().regex(/^frm_[A-Za-z0-9_-]{1,128}$/);
const calendarId = z.string().regex(/^cal_[A-Za-z0-9_-]{1,128}$/);
const memberId = z.string().regex(/^mem_[A-Za-z0-9_-]{1,128}$/);
const bookingId = z.string().regex(/^bkg_[A-Za-z0-9_-]{1,128}$/);
const questionId = z.string().regex(/^qst_[A-Za-z0-9_-]{1,128}$/);

const date = z.iso.date();
const dateTime = z.iso.datetime({ offset: true });
const timezone = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_+/-]{0,127}$/)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });

const answerText = z.string().trim().max(3_000);
const answer = z.strictObject({
  questionId,
  value: z.union([answerText, z.array(answerText), z.boolean()]),
});
const answers = z
  .array(answer)
  .refine((value) => value.length === new Set(value.map(({ questionId }) => questionId)).size);

export type CalvanaAnswerInput = z.input<typeof answer>;

const routeMembers = {
  hostMemberId: memberId.optional(),
  setterMemberId: memberId.optional(),
};

const routeInput = z.strictObject({ formId, answers, ...routeMembers });
const maxAvailabilityDays = 14;
const millisecondsPerDay = 86_400_000;
const availabilityInput = z
  .strictObject({
    calendarId,
    startDate: date,
    endDate: date,
    timezone,
    hostMemberId: memberId.optional(),
  })
  .refine(({ startDate, endDate }) => {
    const span = Date.parse(endDate) - Date.parse(startDate);
    return span >= 0 && span < maxAvailabilityDays * millisecondsPerDay;
  });

const ipv4 = z.ipv4();
const ipv6 = z.ipv6();
const prospectIp = z
  .string()
  .max(45)
  .refine((value) => {
    if (ipv4.safeParse(value).success || ipv6.safeParse(value).success) return true;
    // IPv6 can also write its last 32 bits in dotted decimal.
    const split = value.lastIndexOf(":");
    return (
      split >= 0 &&
      ipv4.safeParse(value.slice(split + 1)).success &&
      ipv6.safeParse(`${value.slice(0, split + 1)}0:0`).success
    );
  });

const utm = z.string().trim().min(1).max(1_000).optional();
const createBookingInput = z.strictObject({
  formId,
  calendarId,
  ...routeMembers,
  // A create needs distinct name and email answers. Calvana checks the actual questions.
  answers: answers.min(2),
  startAt: dateTime,
  timezone,
  channel: z.string().trim().min(1).max(20_000).optional(),
  prospectIp: prospectIp.optional(),
  guestEmails: z.array(z.email().max(254)).max(10).optional(),
  urlParams: z
    .strictObject({
      utm_source: utm,
      utm_medium: utm,
      utm_campaign: utm,
      utm_content: utm,
      utm_term: utm,
    })
    .default({}),
});

const bookingChange = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("reschedule"),
    bookingId,
    startAt: dateTime,
    hostMemberId: memberId.optional(),
  }),
  z.strictObject({ operation: z.literal("change_host"), bookingId, hostMemberId: memberId }),
  z.strictObject({
    operation: z.literal("cancel"),
    bookingId,
    reason: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({ operation: z.literal("confirm"), bookingId }),
]);

export type CalvanaBookingChange = z.input<typeof bookingChange>;

export class CalvanaSchedulingInputError extends Error {
  constructor() {
    super("The Calvana scheduling request is invalid.");
    this.name = "CalvanaSchedulingInputError";
  }
}

export class CalvanaSchedulingResponseError extends Error {
  constructor() {
    super("Calvana returned an unexpected scheduling response.");
    this.name = "CalvanaSchedulingResponseError";
  }
}

function readInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new CalvanaSchedulingInputError();
  return parsed.data;
}

function routeBody(input: z.output<typeof routeInput>) {
  return {
    answers: input.answers.map(({ questionId, value }) => ({ question_id: questionId, value })),
    ...(input.hostMemberId === undefined ? {} : { host_member_id: input.hostMemberId }),
    ...(input.setterMemberId === undefined ? {} : { setter_member_id: input.setterMemberId }),
  };
}

export function buildCalvanaRoute(input: z.input<typeof routeInput>) {
  const parsed = readInput(routeInput, input);
  return { formId: parsed.formId, body: routeBody(parsed) };
}

export function buildCalvanaAvailability(input: z.input<typeof availabilityInput>) {
  const parsed = readInput(availabilityInput, input);
  return {
    calendarId: parsed.calendarId,
    query: {
      start_date: parsed.startDate,
      end_date: parsed.endDate,
      timezone: parsed.timezone,
      ...(parsed.hostMemberId === undefined ? {} : { host_member_id: parsed.hostMemberId }),
    },
  };
}

export function buildCalvanaCreateBooking(input: z.input<typeof createBookingInput>) {
  const parsed = readInput(createBookingInput, input);
  return {
    ...routeBody(parsed),
    form_id: parsed.formId,
    calendar_id: parsed.calendarId,
    start_at: parsed.startAt,
    timezone: parsed.timezone,
    // An explicit empty object prevents Calvana inheriting this prospect's prior UTMs.
    url_params: parsed.urlParams,
    ...(parsed.channel === undefined ? {} : { channel: parsed.channel }),
    ...(parsed.prospectIp === undefined ? {} : { prospect_ip: parsed.prospectIp }),
    ...(parsed.guestEmails === undefined ? {} : { guest_emails: parsed.guestEmails }),
  };
}

export function buildCalvanaBookingChange(input: CalvanaBookingChange) {
  const parsed = readInput(bookingChange, input);
  const { operation, bookingId } = parsed;
  switch (operation) {
    case "reschedule":
      return {
        operation,
        bookingId,
        body: {
          start_at: parsed.startAt,
          ...(parsed.hostMemberId === undefined ? {} : { host_member_id: parsed.hostMemberId }),
        },
      };
    case "change_host":
      return { operation, bookingId, body: { host_member_id: parsed.hostMemberId } };
    case "cancel":
      return { operation, bookingId, body: parsed.reason === undefined ? {} : { reason: parsed.reason } };
    case "confirm":
      return { operation, bookingId };
  }
}

const routeResponse = z.object({
  object: z.literal("route"),
  result: z.string().min(1),
  calendar_id: calendarId.nullable(),
});

export function parseCalvanaRoute(
  value: unknown,
): { result: "calendar"; calendarId: string } | { result: "incomplete" | "disqualified" | "unavailable" } {
  const parsed = routeResponse.safeParse(value);
  if (!parsed.success) throw new CalvanaSchedulingResponseError();
  const { result, calendar_id: calendarId } = parsed.data;
  if (result === "calendar" && calendarId) return { result, calendarId };
  if (result === "calendar" || calendarId !== null) throw new CalvanaSchedulingResponseError();
  if (result === "incomplete" || result === "disqualified") return { result };
  return { result: "unavailable" };
}

const slot = z
  .object({ start_at: dateTime, end_at: dateTime })
  .refine(({ start_at, end_at }) => Date.parse(end_at) > Date.parse(start_at));
const availabilityResponse = z.object({
  object: z.literal("availability"),
  calendar_id: calendarId,
  timezone,
  days: z.array(z.object({ date, slots: z.array(slot) })).max(maxAvailabilityDays),
});

export function parseCalvanaAvailability(value: unknown) {
  const parsed = availabilityResponse.safeParse(value);
  if (!parsed.success) throw new CalvanaSchedulingResponseError();
  return {
    calendarId: parsed.data.calendar_id,
    timezone: parsed.data.timezone,
    days: parsed.data.days.map(({ date, slots }) => ({
      date,
      slots: slots.map(({ start_at, end_at }) => ({ startAt: start_at, endAt: end_at })),
    })),
  };
}
