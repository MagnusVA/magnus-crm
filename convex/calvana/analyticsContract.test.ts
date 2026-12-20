import { describe, expect, test } from "vitest";
import {
  CalvanaAnalyticsResponseError,
  CalvanaAnalyticsSelectionError,
  calvanaAnalyticsRequest,
  parseCalvanaAnalyticsResult,
  type CalvanaAnalyticsInput,
} from "./analyticsContract";

const range = { startDate: "2026-11-06", endDate: "2026-11-12", timezone: "UTC" };
const vendorRange = { start_date: range.startDate, end_date: range.endDate, timezone: range.timezone };
const compare = { compare_start_date: "2026-10-30", compare_end_date: "2026-11-05" };
const calendar = "cal_00000000000000000000000001";
const form = "frm_00000000000000000000000001";
const host = "mem_00000000000000000000000001";

describe("Calvana analytics requests", () => {
  test("maps exactly eight selections to Calvana analytics reads", () => {
    const examples: [CalvanaAnalyticsInput, string][] = [
      [{ panel: "options" }, "options"],
      [{ panel: "values", dimension: "host" }, "values?dimension=host"],
      [
        { panel: "summary", ...range, interval: "day" },
        "summary?timezone=UTC&start_date=2026-11-06&end_date=2026-11-12&interval=day",
      ],
      [
        { panel: "breakdown", ...range, dimension: "host" },
        "breakdown?timezone=UTC&start_date=2026-11-06&end_date=2026-11-12&dimension=host",
      ],
      [
        { panel: "calls", ...range, number: "no_showed" },
        "calls?timezone=UTC&start_date=2026-11-06&end_date=2026-11-12&number=no_showed",
      ],
      [
        { panel: "heatmap", ...range, clock: "workspace" },
        "heatmap?timezone=UTC&start_date=2026-11-06&end_date=2026-11-12&clock=workspace",
      ],
      [{ panel: "capacity", ...range }, "capacity?timezone=UTC&start_date=2026-11-06&end_date=2026-11-12"],
      [
        { panel: "capacitySlots", date: range.startDate, days: 7, timezone: "UTC" },
        "capacity/slots?timezone=UTC&date=2026-11-06&days=7",
      ],
    ];
    for (const [input, expected] of examples) {
      const { path, query } = calvanaAnalyticsRequest(input);
      expect(path + (query.size ? `?${query}` : "")).toBe(`/analytics/${expected}`);
    }
  });

  test("encodes multiple values with Calvana's extra escaping for comma and percent", () => {
    const { query } = calvanaAnalyticsRequest({
      panel: "summary",
      ...range,
      timezone: "America/Tegucigalpa",
      compareStartDate: compare.compare_start_date,
      compareEndDate: compare.compare_end_date,
      formIds: [form, "direct"],
      calendarIds: [calendar],
      filters: [
        { dimension: "grade", value: "A+" },
        { dimension: "grade", value: "B" },
        { dimension: `channel:${form}`, value: "IG, 50% off" },
        { dimension: "host", value: host },
      ],
      numbers: ["new_booked", "show_rate"],
    });
    expect(Object.fromEntries(query)).toEqual({
      timezone: "America/Tegucigalpa",
      form_id: `${form},direct`,
      calendar_id: calendar,
      start_date: range.startDate,
      end_date: range.endDate,
      compare_start_date: compare.compare_start_date,
      compare_end_date: compare.compare_end_date,
      filters: `grade:A+,grade:B,channel:${form}:IG%2C 50%25 off,host:${host}`,
      numbers: "new_booked,show_rate",
    });
    expect(query.toString()).toContain("IG%252C+50%2525+off");
    expect(query.toString()).toContain("grade%3AA%2B");
  });

  test("uses the dedicated host parameter on both capacity reads", () => {
    for (const selection of [
      { panel: "capacity", ...range, interval: "week" },
      { panel: "capacitySlots", date: range.startDate, timezone: range.timezone, days: 1 },
    ]) {
      const { query } = calvanaAnalyticsRequest({ ...selection, hostMemberIds: [host] });
      expect(query.get("host_member_id")).toBe(host);
      expect(query.has("filters")).toBe(false);
    }
    const { query } = calvanaAnalyticsRequest({
      panel: "values",
      dimension: "grade",
      search: " A+ ",
      maxValues: 500,
    });
    expect(Object.fromEntries(query)).toEqual({ dimension: "grade", search: "A+", max_values: "500" });
  });

  test.each([
    { panel: "/bookings" },
    { panel: "options", timezone: "UTC" },
    { panel: "values", dimension: "question:qst_1", search: "private" },
    { panel: "values", dimension: "channel:question:qst_1" },
    { panel: "values", dimension: "grade", maxValues: 501 },
    { panel: "summary", ...range, compareStartDate: "2026-10-30" },
    { panel: "summary", ...range, timezone: "+01:00" },
    { panel: "summary", ...range, timezone: "Mars/Olympus" },
    { panel: "summary", ...range, startDate: "2026-02-30" },
    { panel: "summary", ...range, startDate: "2026-11-13" },
    { panel: "summary", ...range, startDate: "2011-01-01" },
    { panel: "summary", ...range, numbers: ["custom_metric"] },
    { panel: "summary", ...range, filters: [{ dimension: "question:qst_1", value: "answer" }] },
    { panel: "summary", ...range, calendarIds: ["cal_a,cal_b"] },
    { panel: "breakdown", ...range, dimension: "question:qst_1" },
    { panel: "breakdown", ...range, dimension: "host", secondDimension: "question:qst_1" },
    { panel: "breakdown", ...range, dimension: "host", secondDimension: "host" },
    { panel: "breakdown", ...range, dimension: "host", metrics: ["made_up"] },
    { panel: "calls", ...range, number: "slots_filled" },
    { panel: "calls", ...range, clock: "workspace" },
    { panel: "calls", ...range, secondDimension: "grade" },
    { panel: "calls", ...range, compareStartDate: "2026-10-30", compareEndDate: "2026-11-05" },
    { panel: "calls", ...range, limit: 201 },
    { panel: "heatmap", ...range, slotMinutes: 5 },
    { panel: "capacity", ...range, filters: [{ dimension: "grade", value: "A" }] },
    { panel: "capacitySlots", date: range.startDate, timezone: "UTC", days: 8 },
  ])("rejects unsupported selections before fetching (%j)", (input) => {
    expect(() => calvanaAnalyticsRequest(input)).toThrow(CalvanaAnalyticsSelectionError);
  });
});

describe("Calvana analytics display responses", () => {
  test("discovers built-in choices and drops custom questions from the vendor options", () => {
    const result = parseCalvanaAnalyticsResult(
      { panel: "options" },
      {
        object: "analytics_options",
        today: "2026-11-12",
        timezone: "UTC",
        first_call_at: "2026-11-03T15:00:00.000Z",
        metrics: [
          { name: "show", label: "Show rate", description: "Showed out of showed and no-shows." },
          { name: "future_rate", label: "Future rate", description: "Unsupported." },
        ],
        numbers: [
          { name: "show_rate", label: "Show rate", description: "Showed out of showed and no-shows." },
        ],
        forms: [
          {
            form_id: form,
            name: "Inbound",
            calendars: [{ calendar_id: calendar, name: "Discovery call", bookings: 7, link: "private link" }],
          },
        ],
        dimensions: [
          { dimension: "host", label: "Host", form_id: null, value_count: 2 },
          { dimension: `channel:${form}`, label: "Channel", form_id: form, value_count: 1 },
          { dimension: "setter", label: "Setter / SDR", form_id: null, value_count: 1 },
          { dimension: "question:qst_1", label: "How many reps do you have?", form_id: form, value_count: 2 },
        ],
      },
    );
    if (result.panel !== "options") throw new Error("Expected options");
    expect(result.dimensions).toEqual([
      { dimension: "host", label: "Host", formId: null, valueCount: 2 },
      { dimension: `channel:${form}`, label: "Channel", formId: form, valueCount: 1 },
    ]);
    expect(result.metrics.map((metric) => metric.name)).toEqual(["show"]);
    expect(result.forms[0].calendars).toEqual([
      { calendarId: calendar, name: "Discovery call", bookings: 7 },
    ]);
  });

  test("returns only values for the requested dimension and preserves truncation", () => {
    const selected = { panel: "values", dimension: "host" } as const;
    const payload = {
      object: "analytics_values",
      dimension: "host",
      values: [{ value: host, label: "Alex Morgan", group: null, bookings: 3, answer: "private" }],
      values_left_out: 2,
    };
    expect(parseCalvanaAnalyticsResult(selected, payload)).toEqual({
      ...selected,
      values: [{ value: host, label: "Alex Morgan", group: null, bookings: 3 }],
      valuesLeftOut: 2,
    });
    expect(() => parseCalvanaAnalyticsResult(selected, { ...payload, dimension: "question:qst_1" })).toThrow(
      CalvanaAnalyticsResponseError,
    );
  });

  test("preserves separate prospect headlines and call trends, including missing and zero", () => {
    const result = parseCalvanaAnalyticsResult(
      { panel: "summary", ...range, interval: "day" },
      {
        object: "analytics_summary",
        ...vendorRange,
        ...compare,
        intervals: [
          { start_date: "2026-11-06", end_date: "2026-11-06", hour: null },
          { start_date: "2026-11-07", end_date: "2026-11-07", hour: null },
          { start_date: "2026-11-08", end_date: "2026-11-08", hour: null },
        ],
        numbers: [
          {
            name: "no_showed",
            label: "Calls no showed",
            description: "Headlines count different prospects.",
            unit: "count",
            value: 1,
            previous_value: 0,
            change_percent: null,
            pending_bookings: 1,
            points: [2, 0, null],
            detail: "private detail",
          },
          {
            name: "show_rate",
            label: "Show rate",
            description: "Showed out of showed and no-shows.",
            unit: "percent",
            value: 66.67,
            previous_value: 50,
            change_percent: null,
            pending_bookings: 0,
            points: [null, null, null],
          },
        ],
        cancel_reasons: [{ reason: "private reason", cancelled_by: "prospect", bookings: 1 }],
      },
    );
    if (result.panel !== "summary") throw new Error("Expected summary");
    expect(result.compareStartDate).toBe("2026-10-30");
    expect(result.intervals?.map((point) => point.startDate)).toEqual([
      "2026-11-06",
      "2026-11-07",
      "2026-11-08",
    ]);
    expect(result.numbers).toMatchObject([
      { name: "no_showed", value: 1, distinctProspects: true, pendingBookings: 1, points: [2, 0, null] },
      {
        name: "show_rate",
        value: 66.67,
        distinctProspects: false,
        pendingBookings: 0,
        points: [null, null, null],
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  test("uses supplied breakdown totals and denominators without summing grouped rows", () => {
    const selection = { panel: "breakdown", ...range, dimension: "host", secondDimension: "grade" } as const;
    const total = {
      bookings: 4,
      showed: 2,
      rates: [{ metric: "show", count: 2, out_of: 3, percent: 66.67, previous_percent: 50 }],
    };
    const payload = {
      object: "analytics_breakdown",
      ...vendorRange,
      ...compare,
      dimension: "host",
      second_dimension: "grade",
      rows_left_out: 3,
      total,
      rows: [
        {
          value: host,
          label: "Alex Morgan",
          second_value: "A",
          second_label: "A",
          bookings: 2,
          showed: 1,
          rates: [{ metric: "show", count: 1, out_of: 2, percent: 50, previous_percent: null }],
        },
      ],
    };
    expect(parseCalvanaAnalyticsResult(selection, payload)).toMatchObject({
      panel: "breakdown",
      total: {
        bookings: 4,
        showed: 2,
        rates: [{ metric: "show", outOf: 3, percent: 66.67, previousPercent: 50 }],
      },
      rows: [
        {
          bookings: 2,
          value: host,
          secondLabel: "A",
          rates: [{ count: 1, outOf: 2, previousPercent: null }],
        },
      ],
      rowsLeftOut: 3,
    });
    expect(() =>
      parseCalvanaAnalyticsResult(selection, { ...payload, second_dimension: "question:qst_1" }),
    ).toThrow(CalvanaAnalyticsResponseError);
  });

  test("keeps moved calls across cursor pages while removing personal and booking fields", () => {
    const selection = {
      panel: "calls",
      ...range,
      number: "on_calendar",
      filters: [{ dimension: "host", value: host }],
      limit: 2,
    } satisfies CalvanaAnalyticsInput;
    const call = {
      object: "analytics_call",
      booking_id: "bkg_private",
      prospect_id: "pro_private",
      prospect_name: "Private Name",
      cancel_reasons: ["private reason"],
      guest_link: "private link",
      booked_at: "2026-11-08T15:00:00.000Z",
      start_at: "2026-11-10T15:00:00.000Z",
      host_member_id: host,
      host_name: "Alex Morgan",
      calendar_id: calendar,
      form_id: form,
      phone_country: "PL",
      earlier_moves: 1,
      call_minutes: null,
      grade: "B",
      state: "no_show",
    };
    const result = parseCalvanaAnalyticsResult(selection, {
      object: "list",
      data: [call, { ...call, start_at: "2026-11-09T15:00:00.000Z", state: "rescheduled", earlier_moves: 0 }],
      has_more: true,
      next_cursor: "opaque+/=",
    });
    if (result.panel !== "calls") throw new Error("Expected calls");
    expect(result).toEqual({
      panel: "calls",
      hasMore: true,
      nextCursor: "opaque+/=",
      rows: [
        {
          startAt: call.start_at,
          hostName: "Alex Morgan",
          grade: "B",
          state: "no_show",
          earlierMoves: 1,
          callMinutes: null,
        },
        {
          startAt: "2026-11-09T15:00:00.000Z",
          hostName: "Alex Morgan",
          grade: "B",
          state: "rescheduled",
          earlierMoves: 0,
          callMinutes: null,
        },
      ],
    });
    const firstPage = Object.fromEntries(calvanaAnalyticsRequest(selection).query);
    const nextPage = Object.fromEntries(
      calvanaAnalyticsRequest({ ...selection, cursor: result.nextCursor }).query,
    );
    expect(nextPage).toEqual({ ...firstPage, cursor: "opaque+/=" });
  });

  test("keeps the prospect-clock heatmap slots unavailable and preserves zero show rates", () => {
    const selection = { panel: "heatmap", ...range, clock: "prospect" } as const;
    const payload = {
      object: "analytics_heatmap",
      ...vendorRange,
      clock: "prospect",
      slot_minutes: 60,
      cells: [
        {
          weekday: 1,
          start_time: "15:00",
          bookings: 1,
          showed: 0,
          no_shows: 1,
          show_percent: 0,
          cancelled_by_prospect: 0,
          cancelled_by_team: 0,
          rescheduled: 0,
          slots: 2,
          slots_filled: 1,
        },
      ],
    };
    const result = parseCalvanaAnalyticsResult(selection, payload);
    expect(result).toMatchObject({
      panel: "heatmap",
      clock: "prospect",
      slotMinutes: 60,
      cells: [{ weekday: 1, startTime: "15:00", showPercent: 0, slots: null, slotsFilled: null }],
    });
    expect(() => parseCalvanaAnalyticsResult(selection, { ...payload, clock: "workspace" })).toThrow(
      CalvanaAnalyticsResponseError,
    );
  });

  test("projects capacity history, upcoming seats and start times separately", () => {
    const seats = { ...vendorRange, bookable: 658, booked: 3, booked_percent: 0.46 };
    expect(
      parseCalvanaAnalyticsResult(
        { panel: "capacity", ...range, interval: "week" },
        {
          object: "analytics_capacity",
          ...vendorRange,
          target_percent: 80,
          intervals: [seats],
          upcoming: [
            { start_date: "2026-11-11", end_date: "2026-11-11", bookable: 94, booked: 0, booked_percent: 0 },
          ],
        },
      ),
    ).toEqual({
      panel: "capacity",
      ...range,
      targetPercent: 80,
      intervals: [
        { startDate: range.startDate, endDate: range.endDate, bookable: 658, booked: 3, bookedPercent: 0.46 },
      ],
      upcoming: [
        { startDate: "2026-11-11", endDate: "2026-11-11", bookable: 94, booked: 0, bookedPercent: 0 },
      ],
    });
    expect(
      parseCalvanaAnalyticsResult(
        { panel: "capacitySlots", date: "2026-11-13", timezone: "UTC" },
        {
          object: "analytics_capacity_slots",
          start_date: "2026-11-13",
          end_date: "2026-11-13",
          timezone: "UTC",
          slot_minutes: 60,
          slots: [{ date: "2026-11-13", start_time: "00:00", bookable: 4, booked: 0 }],
        },
      ),
    ).toMatchObject({
      panel: "capacitySlots",
      slotMinutes: 60,
      slots: [{ date: "2026-11-13", startTime: "00:00", bookable: 4, booked: 0 }],
    });
  });
});
