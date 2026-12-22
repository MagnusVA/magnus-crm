import type { MemberAvatarIdentity } from "@/app/workspace/_components/member-avatar";
import { dashboardIdentity } from "@/lib/operations-reports/dashboard-identity";

export type SalesSummaryMoney = {
  currency: string;
  paymentSalesCount: number;
  cashCollectedMinor: number;
  avgCashPerSaleMinor: number | null;
};

export type SalesPerformanceMoney = {
  currency: string;
  paymentSales: number;
  paymentRevenueMinor: number;
  avgPaymentDealMinor: number | null;
};

/**
 * The cohort close rate: of the deals whose first held call is in the range,
 * the share won now. Optional because a ClickHouse answer cached before these
 * fields existed lacks them; read it through `closeRateOfRow`.
 */
export type SalesCloseRate = {
  closeRate?: number | null;
  cohortDeals?: number;
  wonDeals?: number;
};

/**
 * Slots given up in a reschedule, counted apart from canceled (D9). Optional
 * because an answer cached before the count existed lacks it; read it as 0.
 */
export type SalesMoved = { moved?: number };

export type SalesCallsStats = SalesCloseRate & SalesMoved & {
  totalCalls: number;
  showed: number;
  canceled: number;
  noShows: number;
  resultsRecorded: number;
  pastCalls: number;
  showUpRate: number | null;
  moneyByCurrency: SalesSummaryMoney[];
};

export type SalesProgramRow = SalesCloseRate & SalesMoved & {
  programId: string | null;
  label: string;
  calls: number;
  showed: number;
  canceled: number;
  noShows: number;
  resultsRecorded: number;
  pastCalls: number;
  showUpRate: number | null;
  moneyByCurrency: SalesPerformanceMoney[];
};

export type SalesCloserRow = SalesCloseRate & SalesMoved & {
  closerId: string;
  label: string;
  avatar: MemberAvatarIdentity;
  booked: number;
  canceled: number;
  noShows: number;
  showed: number;
  resultsRecorded: number;
  pastCalls: number;
  showUpRate: number | null;
  moneyByCurrency: SalesPerformanceMoney[];
};

export type SalesTeamTotal = Omit<
  SalesCloserRow,
  "closerId" | "label" | "avatar"
>;

export type SalesDashboardView = {
  attendanceCountsPartial?: boolean;
  stats: SalesCallsStats;
  perProgram: SalesProgramRow[];
  closers: SalesCloserRow[];
  teamTotal: SalesTeamTotal;
  window: { start: number; end: number };
};

export type ReportResultRow = {
  rowKey: string;
  groupKey?: string;
  payload: Record<string, string | number | boolean | null>;
};

function numberValue(
  record: ReportResultRow["payload"],
  key: string,
  fallback = 0,
) {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(record: ReportResultRow["payload"], key: string) {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringValue(
  record: ReportResultRow["payload"],
  key: string,
  fallback: string,
) {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function currencyValue(record: ReportResultRow["payload"]) {
  return stringValue(record, "currency", "USD").toUpperCase();
}

function performanceMoney(row: ReportResultRow): SalesPerformanceMoney {
  return {
    currency: currencyValue(row.payload),
    paymentSales: numberValue(row.payload, "paymentSales"),
    paymentRevenueMinor: numberValue(row.payload, "paymentRevenueMinor"),
    avgPaymentDealMinor: nullableNumber(row.payload, "avgPaymentDealMinor"),
  };
}

function groupMoneyRows(rows: ReportResultRow[]) {
  const grouped = new Map<string, SalesPerformanceMoney[]>();
  for (const row of rows) {
    const groupKey = row.groupKey ?? stringValue(row.payload, "groupKey", "");
    if (!groupKey) continue;
    const group = grouped.get(groupKey) ?? [];
    group.push(performanceMoney(row));
    grouped.set(groupKey, group);
  }
  for (const group of grouped.values()) {
    group.sort((left, right) => left.currency.localeCompare(right.currency));
  }
  return grouped;
}

function rate(numerator: number, denominator: number) {
  return denominator > 0 ? numerator / denominator : null;
}

/** A snapshot row's cohort sums, with the rate recomputed from them. */
function closeRateFromPayload(payload: ReportResultRow["payload"]) {
  const cohortDeals = numberValue(payload, "cohortDeals");
  const wonDeals = numberValue(payload, "wonDeals");
  return { closeRate: rate(wonDeals, cohortDeals), cohortDeals, wonDeals };
}

/**
 * A row's close rate and its counts, or null when the answer predates the
 * cohort fields (show "—" then, never 0%).
 */
export function closeRateOfRow(row: SalesCloseRate) {
  if (
    typeof row.cohortDeals !== "number" ||
    typeof row.wonDeals !== "number"
  ) {
    return null;
  }
  return {
    closeRate:
      typeof row.closeRate === "number" && Number.isFinite(row.closeRate)
        ? row.closeRate
        : null,
    cohortDeals: row.cohortDeals,
    wonDeals: row.wonDeals,
  };
}

function teamTotal(closers: SalesCloserRow[]): SalesTeamTotal {
  const totals = closers.reduce(
    (result, closer) => ({
      booked: result.booked + closer.booked,
      canceled: result.canceled + closer.canceled,
      moved: result.moved + (closer.moved ?? 0),
      noShows: result.noShows + closer.noShows,
      showed: result.showed + closer.showed,
      resultsRecorded: result.resultsRecorded + closer.resultsRecorded,
      pastCalls: result.pastCalls + closer.pastCalls,
      cohortDeals: result.cohortDeals + (closer.cohortDeals ?? 0),
      wonDeals: result.wonDeals + (closer.wonDeals ?? 0),
    }),
    { booked: 0, canceled: 0, moved: 0, noShows: 0, showed: 0, resultsRecorded: 0, pastCalls: 0, cohortDeals: 0, wonDeals: 0 },
  );
  const byCurrency = new Map<
    string,
    { paymentSales: number; paymentRevenueMinor: number }
  >();
  for (const closer of closers) {
    for (const money of closer.moneyByCurrency) {
      const currency = money.currency.toUpperCase();
      const current = byCurrency.get(currency) ?? {
        paymentSales: 0,
        paymentRevenueMinor: 0,
      };
      current.paymentSales += money.paymentSales;
      current.paymentRevenueMinor += money.paymentRevenueMinor;
      byCurrency.set(currency, current);
    }
  }
  return {
    ...totals,
    showUpRate: rate(totals.showed, totals.showed + totals.noShows),
    closeRate: rate(totals.wonDeals, totals.cohortDeals),
    moneyByCurrency: [...byCurrency.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, money]) => ({
        currency,
        ...money,
        avgPaymentDealMinor: rate(
          money.paymentRevenueMinor,
          money.paymentSales,
        ),
      })),
  };
}

export function buildHistoricalSalesDashboard(args: {
  summary: ReportResultRow["payload"];
  summaryMoneyRows: ReportResultRow[];
  closerRows: ReportResultRow[];
  closerMoneyRows: ReportResultRow[];
  programRows: ReportResultRow[];
  programMoneyRows: ReportResultRow[];
}): SalesDashboardView {
  const closerMoney = groupMoneyRows(args.closerMoneyRows);
  const programMoney = groupMoneyRows(args.programMoneyRows);
  const closers = args.closerRows.map((row): SalesCloserRow => {
    const closerId = stringValue(row.payload, "closerId", row.rowKey);
    const label = stringValue(row.payload, "label", "Removed closer");
    return {
      closerId,
      label,
      avatar: dashboardIdentity(row.payload, closerId, label),
      booked: numberValue(row.payload, "booked"),
      canceled: numberValue(row.payload, "canceled"),
      moved: numberValue(row.payload, "moved"),
      noShows: numberValue(row.payload, "noShows"),
      showed: numberValue(row.payload, "showed"),
      resultsRecorded: numberValue(row.payload, "resultsRecorded"),
      pastCalls: numberValue(row.payload, "pastCalls"),
      showUpRate: rate(numberValue(row.payload, "showed"), numberValue(row.payload, "showed") + numberValue(row.payload, "noShows")),
      ...closeRateFromPayload(row.payload),
      moneyByCurrency: closerMoney.get(closerId) ?? [],
    };
  });
  const perProgram = args.programRows.map((row): SalesProgramRow => {
    const programId = row.rowKey === "none"
      ? null
      : stringValue(row.payload, "programId", row.rowKey);
    return {
      programId,
      label: stringValue(row.payload, "label", "No program"),
      calls: numberValue(row.payload, "calls", numberValue(row.payload, "booked")),
      showed: numberValue(row.payload, "showed"),
      canceled: numberValue(row.payload, "canceled"),
      moved: numberValue(row.payload, "moved"),
      noShows: numberValue(row.payload, "noShows"),
      resultsRecorded: numberValue(row.payload, "resultsRecorded"),
      pastCalls: numberValue(row.payload, "pastCalls"),
      showUpRate: rate(numberValue(row.payload, "showed"), numberValue(row.payload, "showed") + numberValue(row.payload, "noShows")),
      ...closeRateFromPayload(row.payload),
      moneyByCurrency: programMoney.get(programId ?? "none") ?? [],
    };
  });

  return {
    attendanceCountsPartial: args.summary.attendanceCountsPartial === true,
    stats: {
      totalCalls: numberValue(args.summary, "totalCalls"),
      showed: numberValue(args.summary, "showed"),
      canceled: numberValue(args.summary, "canceled"),
      moved: numberValue(args.summary, "moved"),
      noShows: numberValue(args.summary, "noShows"),
      resultsRecorded: numberValue(args.summary, "resultsRecorded"),
      pastCalls: numberValue(args.summary, "pastCalls"),
      showUpRate: rate(numberValue(args.summary, "showed"), numberValue(args.summary, "showed") + numberValue(args.summary, "noShows")),
      ...closeRateFromPayload(args.summary),
      moneyByCurrency: args.summaryMoneyRows
        .map((row) => ({
          currency: currencyValue(row.payload),
          paymentSalesCount: numberValue(row.payload, "paymentSalesCount"),
          cashCollectedMinor: numberValue(row.payload, "cashCollectedMinor"),
          avgCashPerSaleMinor: nullableNumber(
            row.payload,
            "avgCashPerSaleMinor",
          ),
        }))
        .sort((left, right) => left.currency.localeCompare(right.currency)),
    },
    perProgram,
    closers,
    teamTotal: teamTotal(closers),
    window: {
      start: numberValue(args.summary, "start"),
      end: numberValue(args.summary, "end"),
    },
  };
}

export function listSalesCurrencies(
  dashboard: SalesDashboardView | undefined,
) {
  const currencies = new Set<string>();
  for (const money of dashboard?.stats.moneyByCurrency ?? []) {
    currencies.add(money.currency.toUpperCase());
  }
  for (const row of dashboard?.closers ?? []) {
    for (const money of row.moneyByCurrency) {
      currencies.add(money.currency.toUpperCase());
    }
  }
  for (const row of dashboard?.perProgram ?? []) {
    for (const money of row.moneyByCurrency) {
      currencies.add(money.currency.toUpperCase());
    }
  }
  return [...currencies].sort((left, right) => left.localeCompare(right));
}

export function defaultSalesCurrency(currencies: string[]) {
  return currencies.includes("USD") ? "USD" : (currencies[0] ?? "USD");
}

export function performanceMoneyForCurrency(
  row: { moneyByCurrency: SalesPerformanceMoney[] },
  currency: string,
): SalesPerformanceMoney {
  return row.moneyByCurrency.find(
    (money) => money.currency.toUpperCase() === currency.toUpperCase(),
  ) ?? {
    currency: currency.toUpperCase(),
    paymentSales: 0,
    paymentRevenueMinor: 0,
    avgPaymentDealMinor: null,
  };
}

export function summaryMoneyForCurrency(
  stats: SalesCallsStats,
  currency: string,
): SalesSummaryMoney {
  return stats.moneyByCurrency.find(
    (money) => money.currency.toUpperCase() === currency.toUpperCase(),
  ) ?? {
    currency: currency.toUpperCase(),
    paymentSalesCount: 0,
    cashCollectedMinor: 0,
    avgCashPerSaleMinor: null,
  };
}

/**
 * The currency the page leads with: the one with the most payment sales,
 * never the one with the larger amount (DESIGN.md, The Main Currency Rule).
 * Ties go to USD, then alphabetical; with no sales at all, the first
 * currency listed (USD when there is none).
 */
export function mainSalesCurrency(
  stats: SalesCallsStats | undefined,
  currencies: string[],
) {
  const ranked = [...(stats?.moneyByCurrency ?? [])]
    .filter((money) => money.paymentSalesCount > 0)
    .sort(
      (left, right) =>
        right.paymentSalesCount - left.paymentSalesCount ||
        Number(right.currency === "USD") - Number(left.currency === "USD") ||
        left.currency.localeCompare(right.currency),
    );
  return ranked[0]?.currency.toUpperCase() ?? defaultSalesCurrency(currencies);
}

/** A closer with no calls, moved slots, deals to count or payments in the range. */
export function isQuietCloser(row: SalesCloserRow) {
  return (
    row.booked === 0 &&
    (row.moved ?? 0) === 0 &&
    row.pastCalls === 0 &&
    (row.cohortDeals ?? 0) === 0 &&
    row.moneyByCurrency.every((money) => money.paymentSales === 0)
  );
}
