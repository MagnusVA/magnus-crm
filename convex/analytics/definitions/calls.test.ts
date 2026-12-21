import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal, api } from "../../_generated/api";
import {
  callsReportFixture,
  warehouseMonthFixture,
  from,
  identity,
  now,
  range,
  to,
} from "../../../tests/callsReportFixtures";
import { expectSameAnswer, projectWarehouseRows, expectProjectionValues } from "../../../tests/analyticsParity";
import { callsReports, callsSummarySql, CALL_COLUMNS, CALL_QUERY_NAMES, CALLS_SUMMARY_COLUMNS } from "./calls";
import { docFromRow } from "../rows";
import { peopleCloserReports } from "./people";
import type { Id } from "../../_generated/dataModel";

// Test the exported definitions before the lead wires the production registry.
vi.mock("../registry", async () => {
  const { callsReports } = await import("./calls");
  const { peopleCloserReports } = await import("./people");
  return {
    getReportDefinition: (id: string) =>
      [...callsReports, ...peopleCloserReports].find((r) => r.id === id)!,
  };
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());
describe("Calls warehouse parity", () => {
  it("finalizes a full month without live dimension caps or dimension reads", async () => {
    const f = await warehouseMonthFixture();
    const payload = await f.t.query(
      internal.analytics.results.previewFinalize,
      {
        tenantId: f.tenantId,
        reportId: "calls.summary",
        range,
        filtersJson: JSON.stringify({
          programId: null,
          closerId: null,
          callType: null,
        }),
        rowsJson: JSON.stringify({ meetings: projectWarehouseRows({ meetings: f.warehouseRows }, { meetings: CALL_COLUMNS }).meetings }),
      },
    );
    expect(JSON.parse(payload)).toMatchObject({
      partial: false,
      counts: { held: 1001 },
      mode: { standard: { held: 501 }, priority: { held: 500 } },
    });
    await f.t.run(async (ctx) => {
      const get = vi.spyOn(ctx.db, "get");
      const { warehouseCallFacts } = await import("./calls");
      const facts = await warehouseCallFacts(ctx, f.tenantId, f.warehouseRows);
      expect(facts.partial).toBe(false);
      expect(facts.facts.at(-1)).toMatchObject({
        leadName: "Warehouse person 1000",
        dealOutcome: "won",
        schedulingMode: "standard",
        closerName: "Ana",
      });
      expect(get.mock.calls.every(([table]) => table === "users")).toBe(true);
      expect(get).toHaveBeenCalledTimes(1);
    });
  });
  it("uses SQL evidence and the same builder, including historical closer filtering", async () => {
    const f = await callsReportFixture();
    expectProjectionValues(f.rows, { meetings: CALL_COLUMNS });
    for (const closerId of [null, f.ana, f.beto]) {
      await expectSameAnswer({
        t: f.t,
        identity,
        tenantId: f.tenantId,
        reportId: "calls.summary",
        live: api.reports.calls.getCallsSummary,
        liveArgs: {
          startDate: from,
          endDate: to,
          ...(closerId ? { closerId } : {}),
        },
        filters: { programId: null, closerId, callType: null },
        range,
        rows: projectWarehouseRows(f.rows, { meetings: CALL_COLUMNS }),
      });
    }
  });
  it("preserves program and call-type filters after projection", async () => {
    const f = await callsReportFixture();
    const programId = f.programId;
    expect(programId).toBeTruthy();
    for (const callType of ["new", "follow_up"] as const) {
      const answer = await expectSameAnswer({ t: f.t, identity, tenantId: f.tenantId,
        reportId: "calls.summary", live: api.reports.calls.getCallsSummary,
        liveArgs: { startDate: from, endDate: to, programId, callType },
        filters: { programId, closerId: null, callType }, range,
        rows: projectWarehouseRows(f.rows, { meetings: CALL_COLUMNS }) });
      expect(answer.counts.held).toBeGreaterThan(0);
    }
  });
  it("keeps Calvana attendance in totals and reads Calendly snapshots before deal config", async () => {
    const f = await callsReportFixture();
    const calvanaIds = [f.redistributed, f.owed, f.canceled];
    await f.t.run(async ctx => {
      await ctx.db.patch("meetings", f.hostChanged, { bookingProvider: "calendly", isExtended: false });
      await ctx.db.patch("meetings", f.rebooked, { isExtended: true });
      await ctx.db.patch("opportunities", f.won, { latestMeetingId: f.redistributed });
      for (const id of calvanaIds) {
        await ctx.db.patch("meetings", id, {
          bookingProvider: "calvana",
          ...(id === f.owed && {
            bookingProgramMappingStatus: "direct" as const,
            bookingProgramId: undefined, bookingProgramName: undefined,
          }),
          calendlyEventUri: undefined,
          calendlyInviteeUri: undefined,
        });
      }
    });
    const rows = {
      meetings: f.rows.meetings.map((row: Record<string, unknown>) => ({
        ...row,
        ...(row.id === f.owed && {
          booking_program_mapping_status: "direct", booking_program_id: null, booking_program_name: null,
        }),
        booking_provider: calvanaIds.some(id => row.id === id) ? "calvana" : "calendly",
        is_extended: row.id === f.hostChanged ? 0 : row.id === f.rebooked ? 1 : null,
      })),
    };
    expectProjectionValues(rows, { meetings: CALLS_SUMMARY_COLUMNS });
    const answer = await expectSameAnswer({
      t: f.t,
      identity,
      tenantId: f.tenantId,
      reportId: "calls.summary",
      live: api.reports.calls.getCallsSummary,
      liveArgs: { startDate: from, endDate: to },
      filters: { programId: null, closerId: null, callType: null },
      range,
      rows: projectWarehouseRows(rows, { meetings: CALLS_SUMMARY_COLUMNS }),
    });
    expect(answer.counts).toMatchObject({ due: 6, held: 4, notRecorded: 1, canceled: 1 });
    expect(answer.mode).toEqual({
      priority: { held: 1, noShow: 0, notRecorded: 0 },
      standard: { held: 2, noShow: 1, notRecorded: 0 },
    });
    expect(answer.calvana).toEqual({ slots: 3, due: 2 });
    expect(answer.owed).toContainEqual(expect.objectContaining({
      meetingId: f.owed, programName: "Direct · unassigned",
    }));
  });
  it("normalizes closer keys and excludes another tenant's user from context", async () => {
    const f = await callsReportFixture();
    await f.t.run(async ctx => {
      const tenantId = await ctx.db.insert("tenants", { companyName: "Other", contactEmail: "other@example.invalid",
        workosOrgId: "other", status: "active", inviteExpiresAt: to, createdBy: "test" });
      const foreignId = await ctx.db.insert("users", { tenantId, workosUserId: "foreign", email: "other@example.invalid", role: "closer", isActive: true });
      const users = await callsReports[0].node!.context(ctx,
        { tenantId: f.tenantId, range, filters: {} }, [f.ana, foreignId, "invalid"]);
      expect((users as { _id: string }[]).map(user => user._id)).toEqual([f.ana]);
    });
  });

});
describe("new report SQL rules", () => {
  for (const definition of [...callsReports, ...peopleCloserReports]) {
    it(`${definition.id} filters every view and binds all values`, () => {
      const filters = new Proxy({} as Record<string, string>, {
        get: (_target, key) =>
          typeof key === "string" && key !== "then"
            ? "FILTER_SENTINEL"
            : undefined,
      });
      const queries = definition.sql({
        tenantId: "TENANT_SENTINEL" as Id<"tenants">,
        filters,
        range: { ...range, fromMs: 1788242400123, toMs: 1790834400456 },
      }, { users: [], nowMs: now });
      for (const [name, query] of Object.entries(queries)) {
        const views = query.sql.match(/\banalytics\.(?!watermark\b)\w+/g) ?? [];
        const tenantFilters =
          query.sql.match(/\btenant_id\s*=\s*\{tenant_id:String\}/g) ?? [];
        expect(views.length, name).toBeGreaterThan(0);
        expect(tenantFilters.length, name).toBeGreaterThanOrEqual(views.length);
        expect(query.sql).not.toMatch(
          /convex_app\.|FILTER_SENTINEL|TENANT_SENTINEL|1788242400123|1790834400456/,
        );
        expect(query.params ?? {}).not.toHaveProperty("tenant_id");
        expect(query.params).toMatchObject({
          from_ms: 1788242400123,
          to_ms: 1790834400456,
          tz: range.timeZone,
          day_start_hour: 1,
        });
      }
    });
  }
});

describe("warehouse call rows", () => {
  it("keeps working with the current production view until the scheduling columns are synced", () => {
    const input = {tenantId: "tenant" as Id<"tenants">, filters: {}, range};
    try {
      vi.stubEnv("CLICKHOUSE_MEETING_FIELDS", undefined);
      const previous=callsReports[0].sql(input).meetings.sql;
      expect(previous).not.toMatch(/m\.(booking_provider|is_extended)/);
      expect(previous).toContain("isNull(m.calendly_event_uri)");
      expect(previous).toContain("CAST(NULL AS Nullable(Bool)) AS is_extended");
      vi.stubEnv("CLICKHOUSE_MEETING_FIELDS","1");
      expect(callsReports[0].sql(input).meetings.sql).toEqual(callsSummarySql);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("exports the exact query and meeting projections", () => {
    const definition = callsReports[0];
    expect(definition.node).toBeDefined();
    expect(Object.keys(definition.sql({ tenantId: "tenant" as Id<"tenants">, filters: {}, range }))).toEqual(CALL_QUERY_NAMES);
    expect(callsSummarySql).not.toMatch(/SELECT\s+(?:m\.)?\*/);
    for (const column of CALLS_SUMMARY_COLUMNS) expect(callsSummarySql).toContain(column);
    expect(callsSummarySql).toContain("ifNull(m.booking_provider, if(isNull(m.calendly_event_uri), 'calvana', 'calendly'))");
  });
  // Production ClickHouse returned `m.id`, `m.status` and
  // `m.rescheduled_from_meeting_id` when a joined subquery reused those names.
  it("never joins a column that shares a meeting column's name", () => {
    for (const subquery of callsSummarySql.split("LEFT ANY JOIN").slice(1)) {
      const select = /SELECT\s+([\s\S]*?)\s+FROM/.exec(subquery)![1];
      for (const column of select.split(",").map((part) => part.trim())) {
        expect(column, column).not.toMatch(/^(id|status|rescheduled_from_meeting_id)$/);
      }
    }
  });
  it("refuses a row whose column a join renamed", () => {
    expect(() => docFromRow({ "m.id": "k1", status: "held" })).toThrow("m.id");
    expect(docFromRow({ id: "k1", creation_time_ms: 5, scheduled_at_ms: 9 })).toEqual({ _id: "k1", _creationTime: 5, scheduledAt: 9 });
  });
});
