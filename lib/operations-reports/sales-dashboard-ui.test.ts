// @vitest-environment node
import { createElement } from "react";
import { getFunctionName } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ATTENDANCE_COUNTS_PARTIAL_HELP, ResultsRecorded } from "@/app/workspace/_components/results-recorded";
import { TooltipProvider } from "@/components/ui/tooltip";

const fixture = vi.hoisted(() => ({ partial: false, rebuilding: false, loaded: true, requiresSnapshot: true, queries: vi.fn(), meetingRows: [] as unknown[] }));

vi.mock("@/hooks/use-business-day", () => ({
  useBusinessDay: () => ({ setting: { timeZone: "America/Tegucigalpa", dayStartHour: 1 }, rebuilding: fixture.rebuilding, loaded: fixture.loaded, version: 0 }),
}));

vi.mock("@/app/workspace/_components/dashboard-date-utils", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/app/workspace/_components/dashboard-date-utils")>(),
  requiresOperationsReportSnapshot: () => fixture.requiresSnapshot,
}));

vi.mock("convex-helpers/react", () => ({
  usePaginatedQuery: () => ({
    results: [],
    status: "Exhausted",
    loadMore: () => undefined,
  }),
}));
// A tenant whose Operations pages still read Convex (useAnalyticsSource).
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
// The Operations health banner reads through convex-helpers' cached useQuery;
// route it to the convex/react mock below.
vi.mock("convex-helpers/react/cache/hooks", async () => ({
  useQuery: (await import("convex/react")).useQuery,
}));
vi.mock("convex/react", () => ({
  useQuery: (reference: Parameters<typeof getFunctionName>[0], args: unknown) => {
    fixture.queries(getFunctionName(reference), args);
    return getFunctionName(reference) === "tenants:getCurrentTenant" ? { analyticsReports: [] } : undefined;
  },
  useMutation: () => async () => ({ started: false }),
  usePaginatedQuery: () => ({
    results: fixture.meetingRows,
    status: "Exhausted",
    loadMore: () => undefined,
  }),
}));
vi.mock("@/app/workspace/_components/use-dashboard-range", () => ({
  useDashboardRange: () => ({
    range: { kind: "preset", preset: "this_month" },
    queryRange: { kind: "preset", preset: "this_month" },
    rangeLabel: "This month",
    setRange: () => undefined,
  }),
}));
vi.mock("@/app/workspace/_components/dashboard-date-range-filter", () => ({
  DashboardDateRangeFilter: () => null,
}));
vi.mock("@/app/workspace/operations/_components/operations-report-export-menu", () => ({
  OperationsReportExportMenu: () => null,
}));
vi.mock("@/app/workspace/operations/_components/report-job-status", () => ({
  OperationsReportJobStatus: () => null,
}));
vi.mock("@/app/workspace/operations/_components/use-operations-report-job", () => ({
  useOperationsDashboardReport: () => ({
    jobId: "job",
    job: { status: "ready" },
    summary: {
      generatedAt: 1,
      payload: {
        attendanceCountsPartial: fixture.partial,
        totalCalls: 4,
        showed: 3,
        canceled: 0,
        noShows: 1,
        showUpRate: 0.75,
        resultsRecorded: 4,
        pastCalls: 6,
        cohortDeals: 4,
        wonDeals: 1,
        closeRate: 0.25,
        start: 100,
        end: 200,
      },
    },
  }),
  useAllOperationsReportRows: ({ section }: { section: string }) => ({
    rows: section === "sales_summary_money"
      ? [{
          rowKey: "HNL",
          payload: {
            currency: "HNL",
            paymentSalesCount: 1,
            cashCollectedMinor: 250000,
            avgCashPerSaleMinor: 250000,
          },
        }]
      : section === "sales_closer"
        ? [{ rowKey: "closer", payload: {
            label: "Closer", booked: 6, showed: 3, noShows: 1,
            resultsRecorded: 4, pastCalls: 6, attendanceCountsPartial: fixture.partial,
            cohortDeals: 4, wonDeals: 1, closeRate: 0.25,
          } }]
        : [],
    isLoading: false,
    error: null,
  }),
}));

import { SalesCallsPageClient } from "@/app/workspace/operations/sales-calls/_components/sales-calls-page-client";
import { PhoneClosersCard } from "@/app/workspace/operations/sales-calls/_components/phone-closers-card";
import { ProgramsCard } from "@/app/workspace/operations/sales-calls/_components/programs-card";
import { SalesFigures } from "@/app/workspace/operations/sales-calls/_components/sales-figures";
import { MeetingsCard } from "@/app/workspace/operations/sales-calls/_components/meetings-card";
import { isQuietCloser } from "@/app/workspace/operations/sales-calls/_components/sales-calls-data";

describe("Sales Calls historical UI", () => {
  it.each([
    { loaded: false, rebuilding: false },
    { loaded: true, rebuilding: true },
    { loaded: true, rebuilding: false },
  ])("gates live bucket subscriptions with loaded=$loaded and rebuilding=$rebuilding", ({ loaded, rebuilding }) => {
    fixture.loaded = loaded;
    fixture.rebuilding = rebuilding;
    fixture.requiresSnapshot = false;
    fixture.queries.mockClear();
    try {
      renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SalesCallsPageClient)));
      expect(fixture.queries).toHaveBeenCalledWith(
        "operations/salesCallsDashboard:getSalesCallsDashboard",
        loaded && !rebuilding ? expect.objectContaining({ range: expect.any(Object) }) : "skip",
      );
    } finally {
      fixture.loaded = true;
      fixture.rebuilding = false;
      fixture.requiresSnapshot = true;
    }
  });

  it("replaces stale snapshot totals with the rebuilding notice", () => {
    fixture.rebuilding = true;
    try {
      const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SalesCallsPageClient)));
      expect(html).toContain("Day totals are being rebuilt after a business day change.");
      expect(html).not.toContain("Headline figures");
      expect(html).not.toContain("4 of 6 past calls have a result");
    } finally {
      fixture.rebuilding = false;
    }
  });

  it.each([true, false, undefined])("qualifies the results line only when partial is %s", (attendanceCountsPartial) => {
    const html = renderToStaticMarkup(createElement(ResultsRecorded, {
      resultsRecorded: 4, pastCalls: 6, attendanceCountsPartial,
    }));
    expect(html).toContain(`4 of 6 past calls have a result${attendanceCountsPartial ? " (partial)" : ""}`);
    expect(html.includes("(partial)")).toBe(attendanceCountsPartial === true);
    expect(html.includes(ATTENDANCE_COUNTS_PARTIAL_HELP)).toBe(attendanceCountsPartial === true);
  });

  it.each([true, false])("renders a saved snapshot qualifier when partial is %s", (partial) => {
    fixture.partial = partial;
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SalesCallsPageClient)));
    // The band's show rate, then the closer row and the total, each once in
    // the table and once in the phone list's open rows, retain the snapshot
    // flag; the phone list's short line says it too.
    expect(html.match(/past calls have a result/g)).toHaveLength(5);
    expect(html.match(/\(partial\)/g) ?? []).toHaveLength(partial ? 5 : 0);
    expect(html.match(/counts partial/g) ?? []).toHaveLength(partial ? 2 : 0);
    expect(html.includes(ATTENDANCE_COUNTS_PARTIAL_HELP)).toBe(partial);
    fixture.partial = false;
  });

  it("keeps the figures, closers, programs, meetings and their definitions", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(SalesCallsPageClient),
      ),
    );
    expect(html).toContain("Calls");
    expect(html).toContain("4 of 6 past calls have a result");
    // Cash without deposits is Final cash (D7), never "Cash collected".
    expect(html).toContain("Final cash");
    expect(html).not.toContain("Cash collected");
    // Canceled and moved slots are counted apart (D9), with the dictionary's words.
    expect(html).toContain("0 canceled · 0 moved · 1 no-show");
    expect(html).toContain("A slot given up because the call was rescheduled.");
    expect(html).toContain("Average sale");
    expect(html).toContain("Programs");
    expect(html).toContain("Phone closers");
    expect(html).toContain("Meetings");
    expect(html).toContain("How these are counted");
    // The one currency leads the band and sets the tables' money.
    expect(html).toContain("Ranked by revenue in HNL");
    expect(html).not.toContain("Historical sales-call summary");
  });

  it("shows one currency-independent close rate with its deal counts", () => {
    const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(SalesCallsPageClient)));
    expect(html).toContain("Close rate");
    expect(html).not.toContain("Payment close rate");
    // The band, then the closer row and the total in the table and in the phone list.
    expect(html.match(/1 of 4 deals won/g)).toHaveLength(5);
    expect(html.match(/25%/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("renders — for close rates an answer cached before them lacks", () => {
    const stats = {
      totalCalls: 4, showed: 3, canceled: 0, noShows: 1, resultsRecorded: 4, pastCalls: 6,
      showUpRate: 0.75, moneyByCurrency: [],
    };
    const closer = {
      closerId: "closer", label: "Closer",
      avatar: { id: "closer", name: "Closer", source: "crm_user" as const },
      booked: 6, canceled: 0, noShows: 1, showed: 3, resultsRecorded: 4, pastCalls: 6, showUpRate: 0.75,
      moneyByCurrency: [],
    };
    const program = {
      programId: null, label: "No program", calls: 4, showed: 3, canceled: 0, noShows: 1,
      resultsRecorded: 4, pastCalls: 6, showUpRate: 0.75, moneyByCurrency: [],
    };
    const html = renderToStaticMarkup(createElement(TooltipProvider, null,
      createElement(SalesFigures, { stats, mainCurrency: "USD" }),
      createElement(PhoneClosersCard, { rows: [closer], teamTotal: closer, currency: "USD", unattributedMinor: 0, rangePhrase: "today" }),
      createElement(ProgramsCard, { data: [program], currency: "USD", rangePhrase: "today" }),
    ));
    expect(html).toContain("Close rate");
    expect(html).not.toMatch(/(^|[^\d.])0(\.0)?%/);
    expect(html).not.toContain("deals won");
    expect(html).not.toContain("NaN");
  });

  it.each([
    { moved: true, label: "Moved" },
    { moved: false, label: "Canceled" },
  ])("labels a canceled meeting row $label when moved is $moved", ({ moved, label }) => {
    fixture.meetingRows = [{
      meetingId: "meeting", leadName: "Lead", assignedCloser: { id: "closer", name: "Closer", source: "crm_user" }, scheduledAt: 0, durationMinutes: 30,
      meetingStatus: "canceled", moved, leadId: null, opportunityId: "opportunity",
    }];
    try {
      const html = renderToStaticMarkup(createElement(MeetingsCard, {
        window: { start: 0, end: 1 }, closerOptions: [], rangePhrase: "today",
      }));
      expect(html).toContain(`>${label}</span>`);
      expect(html).not.toContain(moved ? ">Canceled</span>" : ">Moved</span>");
    } finally {
      fixture.meetingRows = [];
    }
  });

  it("keeps a closer with only moved slots active, and old rows without moved quiet", () => {
    const quiet = {
      closerId: "closer", label: "Closer",
      avatar: { id: "closer", name: "Closer", source: "crm_user" as const },
      booked: 0, canceled: 0, noShows: 0, showed: 0, resultsRecorded: 0, pastCalls: 0, showUpRate: null,
      moneyByCurrency: [],
    };
    expect(isQuietCloser({ ...quiet, moved: 1 })).toBe(false);
    expect(isQuietCloser({ ...quiet, moved: 0 })).toBe(true);
    expect(isQuietCloser(quiet)).toBe(true);
  });
});
