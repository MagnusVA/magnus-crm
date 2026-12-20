import { z } from "zod";

const dimension = z.custom<"host" | "grade" | "channel" | `channel:${string}`>(
  (value) =>
    typeof value === "string" && /^(?:host|grade|channel(?::(?:direct|frm_[A-Za-z0-9]{1,64}))?)$/.test(value),
);
const metric = z.enum(["show", "conducted", "confirmation", "cancellation", "reschedule"]);
const summaryNumber = z.enum([
  "show_rate",
  "no_show_rate",
  "conducted_rate",
  "team_missed",
  "confirmation_rate",
  "cancellation_rate",
  "reschedule_rate",
  "average_window",
  "rebooking_rate",
  "on_calendar",
  "new_booked",
  "showed",
  "no_showed",
  "cancelled",
  "rescheduled",
  "conducted",
  "initiated_submissions",
  "form_completion_rate",
  "complete_submissions",
  "booking_rate",
  "slots_filled",
  "unused_slots",
  "median_length",
  "runover_rate",
  "missed_runovers",
  "transfer_rate",
]);
const callNumber = z.enum(["on_calendar", "showed", "no_showed", "cancelled", "rescheduled"]);
const unit = z.enum(["count", "percent", "days", "minutes"]);
const clock = z.enum(["workspace", "prospect"]);
const interval = z.enum(["day", "week", "month"]);
const slotMinutes = z.union([z.literal(15), z.literal(30), z.literal(60)]);

export type CalvanaAnalyticsDimension = z.infer<typeof dimension>;
export type CalvanaAnalyticsMetric = z.infer<typeof metric>;
export type CalvanaAnalyticsNumber = z.infer<typeof summaryNumber>;

const date = z.iso.date();
const dateTime = z.iso.datetime({ offset: true });
const inputDate = date.refine((value) => value >= "2011-01-01");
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
const formId = z.string().regex(/^frm_[A-Za-z0-9]{1,64}$/);
const calendarId = z.string().regex(/^cal_[A-Za-z0-9]{1,64}$/);
const memberId = z.string().regex(/^mem_[A-Za-z0-9]{1,64}$/);
const search = z.string().trim().min(1).max(200);
const cursor = z.string().min(1).max(20_000);
const filters = z
  .array(
    z
      .strictObject({
        dimension,
        value: z.string().min(1).max(200),
      })
      .refine((filter) => filter.dimension !== "host" || memberId.safeParse(filter.value).success),
  )
  .max(50);

const scope = {
  timezone,
  formIds: z
    .array(z.union([formId, z.literal("direct")]))
    .max(50)
    .optional(),
  calendarIds: z.array(calendarId).max(50).optional(),
};
const range = { ...scope, startDate: inputDate, endDate: inputDate };
const compare = { compareStartDate: inputDate.optional(), compareEndDate: inputDate.optional() };
const hosts = { hostMemberIds: z.array(memberId).max(50).optional() };

function validRange(start: string, end: string): boolean {
  const year = Number(start.slice(0, 4)) + 10;
  const last = new Date(`${start}T00:00:00.000Z`);
  const month = last.getUTCMonth();
  last.setUTCFullYear(year);
  if (last.getUTCMonth() !== month) last.setUTCDate(0);
  return end >= start && Date.parse(end) <= last.getTime();
}

const inputSchema = z
  .discriminatedUnion("panel", [
    z.strictObject({ panel: z.literal("options") }),
    z.strictObject({
      panel: z.literal("values"),
      dimension,
      search: search.optional(),
      maxValues: z.int().min(1).max(500).optional(),
    }),
    z.strictObject({
      panel: z.literal("summary"),
      ...range,
      ...compare,
      filters: filters.optional(),
      interval: interval.optional(),
      numbers: z.array(summaryNumber).max(summaryNumber.options.length).optional(),
    }),
    z.strictObject({
      panel: z.literal("breakdown"),
      ...range,
      ...compare,
      filters: filters.optional(),
      dimension,
      secondDimension: dimension.optional(),
      metrics: z.array(metric).max(metric.options.length).optional(),
      maxRows: z.int().min(1).max(500).optional(),
    }),
    z.strictObject({
      panel: z.literal("calls"),
      ...range,
      filters: filters.optional(),
      number: callNumber.optional(),
      limit: z.int().min(1).max(200).optional(),
      cursor: cursor.optional(),
    }),
    z.strictObject({
      panel: z.literal("heatmap"),
      ...range,
      filters: filters.optional(),
      clock: clock.optional(),
      slotMinutes: slotMinutes.optional(),
    }),
    z.strictObject({
      panel: z.literal("capacity"),
      ...range,
      ...hosts,
      interval: interval.optional(),
    }),
    z.strictObject({
      panel: z.literal("capacitySlots"),
      ...scope,
      ...hosts,
      date: inputDate,
      days: z.union([z.literal(1), z.literal(7)]).optional(),
    }),
  ])
  .refine((input) => {
    if ("startDate" in input && !validRange(input.startDate, input.endDate)) return false;
    if (input.panel === "breakdown" && input.dimension === input.secondDimension) return false;
    if (input.panel !== "summary" && input.panel !== "breakdown") return true;
    const { compareStartDate, compareEndDate } = input;
    return (
      (compareStartDate === undefined && compareEndDate === undefined) ||
      (compareStartDate !== undefined &&
        compareEndDate !== undefined &&
        validRange(compareStartDate, compareEndDate))
    );
  });

export type CalvanaAnalyticsInput = z.infer<typeof inputSchema>;

const paths = {
  options: "/analytics/options",
  values: "/analytics/values",
  summary: "/analytics/summary",
  breakdown: "/analytics/breakdown",
  calls: "/analytics/calls",
  heatmap: "/analytics/heatmap",
  capacity: "/analytics/capacity",
  capacitySlots: "/analytics/capacity/slots",
} as const satisfies Record<CalvanaAnalyticsInput["panel"], string>;

export class CalvanaAnalyticsSelectionError extends Error {
  constructor() {
    super("The Calvana report selection is invalid.");
    this.name = "CalvanaAnalyticsSelectionError";
  }
}

export class CalvanaAnalyticsResponseError extends Error {
  constructor() {
    super("Calvana returned an unexpected report response.");
    this.name = "CalvanaAnalyticsResponseError";
  }
}

export function calvanaAnalyticsRequest(input: unknown): {
  selection: CalvanaAnalyticsInput;
  path: (typeof paths)[keyof typeof paths];
  query: URLSearchParams;
} {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new CalvanaAnalyticsSelectionError();
  const selection = parsed.data;
  const query = new URLSearchParams();

  function set(name: string, value: string | number | string[] | undefined) {
    if (Array.isArray(value)) {
      if (value.length > 0) query.set(name, value.join(","));
    } else if (value !== undefined) {
      query.set(name, String(value));
    }
  }

  if ("timezone" in selection) {
    set("timezone", selection.timezone);
    set("calendar_id", selection.calendarIds);
    set("form_id", selection.formIds);
  }
  if ("startDate" in selection) {
    set("start_date", selection.startDate);
    set("end_date", selection.endDate);
  }
  if ("filters" in selection) {
    // Escape the values for Calvana's comma-separated list, then encode the query.
    set(
      "filters",
      selection.filters?.map(
        ({ dimension, value }) => `${dimension}:${value.replaceAll("%", "%25").replaceAll(",", "%2C")}`,
      ),
    );
  }
  if (selection.panel === "summary" || selection.panel === "breakdown") {
    set("compare_start_date", selection.compareStartDate);
    set("compare_end_date", selection.compareEndDate);
  }
  if ("hostMemberIds" in selection) set("host_member_id", selection.hostMemberIds);

  switch (selection.panel) {
    case "options":
      break;
    case "values":
      set("dimension", selection.dimension);
      set("search", selection.search);
      set("max_values", selection.maxValues);
      break;
    case "summary":
      set("interval", selection.interval);
      set("numbers", selection.numbers);
      break;
    case "breakdown":
      set("dimension", selection.dimension);
      set("second_dimension", selection.secondDimension);
      set("metrics", selection.metrics);
      set("max_rows", selection.maxRows);
      break;
    case "calls":
      set("number", selection.number);
      set("limit", selection.limit);
      set("cursor", selection.cursor);
      break;
    case "heatmap":
      set("clock", selection.clock);
      set("slot_minutes", selection.slotMinutes);
      break;
    case "capacity":
      set("interval", selection.interval);
      break;
    case "capacitySlots":
      set("date", selection.date);
      set("days", selection.days);
      break;
  }
  return { selection, path: paths[selection.panel], query };
}

// Response schemas project only fields needed by the report, stripping extra vendor fields.
const count = z.int().nonnegative();
const nullableNumber = z.number().nullable();
const label = z.string();
const dateFields = { start_date: date, end_date: date };
const rangeFields = { ...dateFields, timezone: z.string() };
const comparisonFields = { compare_start_date: date, compare_end_date: date };

const definition = z.object({ name: z.string(), label, description: label });
const optionsResponse = z.object({
  object: z.literal("analytics_options"),
  timezone: z.string(),
  today: date,
  first_call_at: dateTime.nullable(),
  metrics: z.array(definition),
  numbers: z.array(definition),
  forms: z.array(
    z.object({
      form_id: formId.nullable(),
      name: label,
      calendars: z.array(z.object({ calendar_id: calendarId, name: label, bookings: count })),
    }),
  ),
  dimensions: z.array(
    z.object({
      dimension: z.string(),
      label,
      form_id: formId.nullable(),
      value_count: count,
    }),
  ),
});

const valuesResponse = z.object({
  object: z.literal("analytics_values"),
  dimension,
  values: z.array(z.object({ value: z.string(), label, group: label.nullable(), bookings: count })),
  values_left_out: count,
});

const summaryResponse = z.object({
  object: z.literal("analytics_summary"),
  ...rangeFields,
  ...comparisonFields,
  intervals: z.array(z.object({ ...dateFields, hour: z.int().min(0).max(23).nullable() })).nullable(),
  numbers: z.array(
    definition.extend({
      unit: z.string(),
      value: nullableNumber,
      previous_value: nullableNumber,
      change_percent: nullableNumber,
      pending_bookings: count.nullable(),
      points: z.array(nullableNumber).nullable(),
    }),
  ),
});

const rate = z.object({
  metric: z.string(),
  percent: nullableNumber,
  count,
  out_of: count,
  previous_percent: nullableNumber,
});
const counts = z.object({ bookings: count, showed: count, rates: z.array(rate) });
const breakdownResponse = z.object({
  object: z.literal("analytics_breakdown"),
  ...rangeFields,
  ...comparisonFields,
  dimension,
  second_dimension: dimension.nullable(),
  total: counts,
  rows: z.array(
    counts.extend({
      value: z.string(),
      label,
      second_value: z.string().nullable(),
      second_label: label.nullable(),
    }),
  ),
  rows_left_out: count,
});

const callState = z.enum(["showed", "no_show", "cancelled", "rescheduled", "scheduled", "unknown"]);
const callsResponse = z
  .object({
    object: z.literal("list"),
    data: z
      .array(
        z.object({
          object: z.literal("analytics_call"),
          start_at: dateTime,
          host_name: label,
          grade: label.nullable(),
          state: z.string(),
          earlier_moves: count,
          call_minutes: count.nullable(),
        }),
      )
      .max(200),
    has_more: z.boolean(),
    next_cursor: cursor.nullable(),
  })
  .refine((value) => value.has_more === (value.next_cursor !== null));

const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const heatmapResponse = z.object({
  object: z.literal("analytics_heatmap"),
  ...rangeFields,
  clock,
  slot_minutes: slotMinutes,
  cells: z.array(
    z.object({
      weekday: z.int().min(0).max(6),
      start_time: time,
      bookings: count,
      showed: count,
      no_shows: count,
      show_percent: nullableNumber,
      cancelled_by_prospect: count,
      cancelled_by_team: count,
      rescheduled: count,
      slots: count.nullable(),
      slots_filled: count.nullable(),
    }),
  ),
});
const seats = z.object({ ...dateFields, bookable: count, booked: count, booked_percent: nullableNumber });
const capacityResponse = z.object({
  object: z.literal("analytics_capacity"),
  ...rangeFields,
  target_percent: count,
  upcoming: z.array(seats),
  intervals: z.array(seats),
});
const capacitySlotsResponse = z.object({
  object: z.literal("analytics_capacity_slots"),
  ...rangeFields,
  slot_minutes: z.int().positive(),
  slots: z.array(z.object({ date, start_time: time, bookable: count, booked: count })),
});

function read<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new CalvanaAnalyticsResponseError();
  return parsed.data;
}

function dates(row: { start_date: string; end_date: string }) {
  return { startDate: row.start_date, endDate: row.end_date };
}

function period(row: { start_date: string; end_date: string; timezone: string }) {
  return { ...dates(row), timezone: row.timezone };
}

function comparison(row: { compare_start_date: string; compare_end_date: string }) {
  return { compareStartDate: row.compare_start_date, compareEndDate: row.compare_end_date };
}

function definitions<S extends z.ZodType<string>>(
  options: z.infer<typeof definition>[],
  schema: S,
): Array<{ name: z.output<S>; label: string; description: string }> {
  return options.flatMap((option) => {
    const name = schema.safeParse(option.name);
    return name.success ? [{ ...option, name: name.data }] : [];
  });
}

function displayCounts(row: z.infer<typeof counts>) {
  return {
    bookings: row.bookings,
    showed: row.showed,
    rates: row.rates.flatMap((rate) => {
      const name = metric.safeParse(rate.metric);
      return name.success
        ? [
            {
              metric: name.data,
              percent: rate.percent,
              count: rate.count,
              outOf: rate.out_of,
              previousPercent: rate.previous_percent,
            },
          ]
        : [];
    }),
  };
}

function displaySeats(row: z.infer<typeof seats>) {
  return { ...dates(row), bookable: row.bookable, booked: row.booked, bookedPercent: row.booked_percent };
}

export function parseCalvanaAnalyticsResult(selection: CalvanaAnalyticsInput, payload: unknown) {
  const { panel } = selection;
  switch (panel) {
    case "options": {
      const data = read(optionsResponse, payload);
      return {
        panel,
        timezone: data.timezone,
        today: data.today,
        firstCallAt: data.first_call_at,
        metrics: definitions(data.metrics, metric),
        numbers: definitions(data.numbers, summaryNumber),
        forms: data.forms.map((form) => ({
          formId: form.form_id,
          name: form.name,
          calendars: form.calendars.map((calendar) => ({
            calendarId: calendar.calendar_id,
            name: calendar.name,
            bookings: calendar.bookings,
          })),
        })),
        dimensions: data.dimensions.flatMap((entry) => {
          const parsed = dimension.safeParse(entry.dimension);
          return parsed.success
            ? [
                {
                  dimension: parsed.data,
                  label: entry.label,
                  formId: entry.form_id,
                  valueCount: entry.value_count,
                },
              ]
            : [];
        }),
      };
    }
    case "values": {
      const data = read(valuesResponse, payload);
      if (data.dimension !== selection.dimension) throw new CalvanaAnalyticsResponseError();
      return { panel, dimension: data.dimension, values: data.values, valuesLeftOut: data.values_left_out };
    }
    case "summary": {
      const data = read(summaryResponse, payload);
      return {
        panel,
        ...period(data),
        ...comparison(data),
        intervals: data.intervals?.map((point) => ({ ...dates(point), hour: point.hour })) ?? null,
        numbers: data.numbers.flatMap((entry) => {
          const name = summaryNumber.safeParse(entry.name);
          if (!name.success) return [];
          if (entry.points !== null && entry.points.length !== data.intervals?.length) {
            throw new CalvanaAnalyticsResponseError();
          }
          return [
            {
              name: name.data,
              label: entry.label,
              description: entry.description,
              unit: read(unit, entry.unit),
              value: entry.value,
              previousValue: entry.previous_value,
              changePercent: entry.change_percent,
              pendingBookings: entry.pending_bookings,
              points: entry.points,
              distinctProspects: ["showed", "no_showed", "cancelled", "rescheduled"].includes(name.data),
            },
          ];
        }),
      };
    }
    case "breakdown": {
      const data = read(breakdownResponse, payload);
      if (
        data.dimension !== selection.dimension ||
        data.second_dimension !== (selection.secondDimension ?? null)
      )
        throw new CalvanaAnalyticsResponseError();
      return {
        panel,
        ...period(data),
        ...comparison(data),
        dimension: data.dimension,
        secondDimension: data.second_dimension,
        rowsLeftOut: data.rows_left_out,
        total: displayCounts(data.total),
        rows: data.rows.map((row) => ({
          ...displayCounts(row),
          value: row.value,
          label: row.label,
          secondValue: row.second_value,
          secondLabel: row.second_label,
        })),
      };
    }
    case "calls": {
      const data = read(callsResponse, payload);
      return {
        panel,
        rows: data.data.map((row) => ({
          startAt: row.start_at,
          hostName: row.host_name,
          grade: row.grade,
          state: callState.safeParse(row.state).data ?? "unknown",
          earlierMoves: row.earlier_moves,
          callMinutes: row.call_minutes,
        })),
        hasMore: data.has_more,
        nextCursor: data.next_cursor,
      };
    }
    case "heatmap": {
      const data = read(heatmapResponse, payload);
      if (data.clock !== (selection.clock ?? "workspace")) throw new CalvanaAnalyticsResponseError();
      return {
        panel,
        ...period(data),
        clock: data.clock,
        slotMinutes: data.slot_minutes,
        cells: data.cells.map((cell) => ({
          weekday: cell.weekday,
          startTime: cell.start_time,
          bookings: cell.bookings,
          showed: cell.showed,
          noShows: cell.no_shows,
          showPercent: cell.show_percent,
          cancelledByProspect: cell.cancelled_by_prospect,
          cancelledByTeam: cell.cancelled_by_team,
          rescheduled: cell.rescheduled,
          slots: data.clock === "workspace" ? cell.slots : null,
          slotsFilled: data.clock === "workspace" ? cell.slots_filled : null,
        })),
      };
    }
    case "capacity": {
      const data = read(capacityResponse, payload);
      return {
        panel,
        ...period(data),
        targetPercent: data.target_percent,
        upcoming: data.upcoming.map(displaySeats),
        intervals: data.intervals.map(displaySeats),
      };
    }
    case "capacitySlots": {
      const data = read(capacitySlotsResponse, payload);
      return {
        panel,
        ...period(data),
        slotMinutes: data.slot_minutes,
        slots: data.slots.map((slot) => ({
          date: slot.date,
          startTime: slot.start_time,
          bookable: slot.bookable,
          booked: slot.booked,
        })),
      };
    }
  }
}

export type CalvanaAnalyticsResult = ReturnType<typeof parseCalvanaAnalyticsResult>;
