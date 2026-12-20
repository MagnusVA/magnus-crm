"use client";

import { useState, type ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { RefreshCwIcon } from "lucide-react";
import { SectionEmpty } from "@/app/workspace/closer/_components/section-state";
import { HelpTip } from "@/app/workspace/team/_components/team-ui";
import { Button } from "@/components/ui/button";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { CalvanaAnalyticsDimension, CalvanaAnalyticsMetric } from "@/convex/calvana/analyticsContract";
import { cn } from "@/lib/utils";
import {
  AXIS_PROPS,
  COLUMN_HEAD,
  FIGURE_15,
  GRID_PROPS,
  ReportCard,
  ReportNote,
  RowsSkeleton,
  SINGLE_SERIES,
  StatusWord,
  TOTAL_ROW,
  type StatusTone,
} from "../../_components/report-ui";
import { GroupHead } from "../../people/_components/report-parts";
import { formatCount } from "../../people/_components/report-format";
import {
  calvanaErrorMessage,
  useCalvanaRead,
  useCalvanaReader,
  type CalvanaResult,
  type CalvanaSelection,
} from "./use-calvana-read";

export type CalvanaFilter = NonNullable<CalvanaSelection<"summary">["filters"]>[number];

/** The band's selection, which each panel narrows to the fields its read takes. */
export type CalvanaScope = {
  timezone: string;
  /** Today in the Calvana workspace's time zone. */
  today: string;
  startDate: string;
  endDate: string;
  formIds?: string[];
  calendarIds?: string[];
  filters?: CalvanaFilter[];
  hostMemberIds?: string[];
  compare?: { compareStartDate: string; compareEndDate: string };
  hasGrade: boolean;
};

type PanelProps = { active: boolean; scope: CalvanaScope };

type Read<R> = {
  data: R | undefined;
  reloading: boolean;
  loading: boolean;
  error: string | undefined;
  fetchedAt: number | undefined;
  refresh: () => void;
};

// ─── Formatting ──────────────────────────────────────────────────────────────

const DAY = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const SHORT_DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const day = (date: string) => DAY.format(new Date(`${date}T00:00:00Z`));
const shortDay = (date: string) => SHORT_DAY.format(new Date(`${date}T00:00:00Z`));
const span = (start: string, end: string) =>
  start === end ? shortDay(start) : `${shortDay(start)} – ${shortDay(end)}`;
const percent = (value: number | null) => (value === null ? "—" : `${value.toFixed(1)}%`);

function callStart(at: string, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(new Date(at));
}

function figure(value: number | null, unit: string) {
  if (value === null) return "—";
  switch (unit) {
    case "percent":
      return percent(value);
    case "days":
      return `${value.toFixed(1)} days`;
    case "minutes":
      return `${Math.round(value)} min`;
    default:
      return formatCount(value);
  }
}

function change(value: number | null) {
  if (value === null) return "—";
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(1)}%`;
}

const DIMENSION_LABEL: Record<string, string> = { host: "Host", grade: "Grade", channel: "Channel" };
const METRIC_LABEL: Record<CalvanaAnalyticsMetric, string> = {
  show: "Show",
  conducted: "Conducted",
  confirmation: "Confirmed",
  cancellation: "Cancelled",
  reschedule: "Rescheduled",
};
const CALL_NUMBERS = {
  on_calendar: "On the calendar",
  showed: "Showed",
  no_showed: "No-shows",
  cancelled: "Cancelled",
  rescheduled: "Rescheduled",
} as const;
type CallNumber = keyof typeof CALL_NUMBERS;
const CALL_STATE: Record<
  CalvanaResult<"calls">["rows"][number]["state"],
  { label: string; tone: StatusTone }
> = {
  showed: { label: "Showed", tone: "live" },
  no_show: { label: "No-show", tone: "failed" },
  cancelled: { label: "Cancelled", tone: "done" },
  rescheduled: { label: "Moved", tone: "done" },
  scheduled: { label: "Scheduled", tone: "owed" },
  unknown: { label: "Unknown", tone: "done" },
};

/** The range fields every dated read takes. */
function range(scope: CalvanaScope) {
  return {
    timezone: scope.timezone,
    startDate: scope.startDate,
    endDate: scope.endDate,
    formIds: scope.formIds,
    calendarIds: scope.calendarIds,
  };
}

// ─── Shared pieces ───────────────────────────────────────────────────────────

const CONTROL = "h-8 w-[168px] max-w-full text-[13px]";

function Controls({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">{children}</div>;
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>;
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        const found = options.find((option) => option.value === next);
        if (found) onChange(found.value);
      }}
      disabled={disabled}
    >
      <SelectTrigger aria-label={label} className={CONTROL}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const fetchedClock = (at: number) => CLOCK.format(at);

/**
 * A ruled card for one Calvana read: the fetch time and a Refresh button in
 * the title row, the panel's controls, then the answer, its skeleton, or its
 * error with a retry. A failed refresh keeps the last answer under a note.
 */
function PanelCard<R>({
  title,
  read,
  controls,
  loadingLabel,
  children,
}: {
  title: string;
  read: Read<R>;
  controls?: ReactNode;
  loadingLabel: string;
  children: (data: R) => ReactNode;
}) {
  return (
    <ReportCard
      title={title}
      reloading={read.reloading}
      meta={
        <span className="flex items-center gap-2">
          {read.fetchedAt !== undefined ? <span>Fetched {fetchedClock(read.fetchedAt)}</span> : null}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-[13px]"
            onClick={read.refresh}
            disabled={read.loading}
            aria-label={`Refresh ${title.toLowerCase()} from Calvana`}
          >
            <RefreshCwIcon className={cn("size-3.5", read.loading && "animate-spin")} aria-hidden="true" />
            Refresh
          </Button>
        </span>
      }
    >
      {controls ? <Controls>{controls}</Controls> : null}
      {read.data === undefined ? (
        read.error ? (
          <PanelError message={read.error} onRetry={read.refresh} />
        ) : (
          <RowsSkeleton rows={6} label={loadingLabel} />
        )
      ) : (
        <>
          {read.error ? (
            <ReportNote lead="Not refreshed.">
              {read.error} Showing the last answer.{" "}
              <Button variant="link" size="sm" className="h-auto p-0 text-[13px]" onClick={read.refresh}>
                Try again
              </Button>
            </ReportNote>
          ) : null}
          {children(read.data)}
        </>
      )}
    </ReportCard>
  );
}

function PanelError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-4 text-sm">
      <p>{message}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function Th({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <th scope="col" className={cn(COLUMN_HEAD, "text-right first:pl-4 first:text-left last:pr-4", className)}>
      {children}
    </th>
  );
}

const TD = "px-2.5 py-2 text-right first:pl-4 first:text-left last:pr-4";

// ─── Summary ─────────────────────────────────────────────────────────────────

type Interval = "none" | "day" | "week" | "month";
const INTERVALS: ReadonlyArray<{ value: Interval; label: string }> = [
  { value: "none", label: "No trend" },
  { value: "day", label: "Trend by day" },
  { value: "week", label: "Trend by week" },
  { value: "month", label: "Trend by month" },
];
const FORM_NUMBERS = new Set([
  "initiated_submissions",
  "form_completion_rate",
  "complete_submissions",
  "booking_rate",
]);
const trendConfig = { value: { label: "Value", color: SINGLE_SERIES } } satisfies ChartConfig;

/** Funnel, attendance and moves over the range, with the comparison period and an optional trend. */
export function SummaryPanel({ active, scope }: PanelProps) {
  const [interval, setTrendInterval] = useState<Interval>("none");
  const [trendName, setTrendName] = useState<string | undefined>();
  const selection: CalvanaSelection<"summary"> = {
    panel: "summary",
    ...range(scope),
    ...scope.compare,
    filters: scope.filters,
    interval: interval === "none" ? undefined : interval,
  };
  const read = useCalvanaRead("summary", selection, active);

  return (
    <PanelCard
      title="Summary"
      read={read}
      loadingLabel="Loading the Calvana summary"
      controls={<Choice label="Trend" value={interval} options={INTERVALS} onChange={setTrendInterval} />}
    >
      {(data) => {
        // Calvana fills a previous period on its own, so only an explicit comparison shows one.
        const hasCompare =
          scope.compare !== undefined && data.numbers.some((entry) => entry.previousValue !== null);
        const trend =
          data.numbers.find((entry) => entry.name === trendName && entry.points) ??
          data.numbers.find((entry) => entry.points);
        const points =
          trend?.points && data.intervals
            ? data.intervals.map((period, index) => ({
                period:
                  period.hour !== null
                    ? `${String(period.hour).padStart(2, "0")}:00`
                    : span(period.startDate, period.endDate),
                value: trend.points?.[index] ?? null,
              }))
            : null;
        return (
          <>
            <ReportNote>
              {span(data.startDate, data.endDate)}
              {hasCompare ? ` compared with ${span(data.compareStartDate, data.compareEndDate)}` : ""}.
              {scope.filters ? " Host and grade don't narrow the form numbers; forms and calendars do." : ""}
            </ReportNote>
            {data.numbers.length === 0 ? (
              <SectionEmpty title="Calvana has no numbers for this selection." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] border-collapse">
                  <caption className="sr-only">Calvana summary numbers</caption>
                  <thead>
                    <tr className="border-b">
                      <Th>Number</Th>
                      <Th>Value</Th>
                      {hasCompare ? <Th>Previous</Th> : null}
                      {hasCompare ? <Th>Change</Th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {data.numbers.map((entry) => (
                      <tr key={entry.name} className="border-b last:border-b-0">
                        <th scope="row" className="py-2 pl-4 text-left font-normal">
                          <HelpTip tip={entry.description}>{entry.label}</HelpTip>
                          <p className="text-[12px] text-muted-foreground">
                            {[
                              entry.distinctProspects ? "Distinct prospects" : null,
                              FORM_NUMBERS.has(entry.name) && scope.filters
                                ? "Not narrowed by host or grade"
                                : null,
                              entry.pendingBookings
                                ? `${formatCount(entry.pendingBookings)} calls still to happen`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        </th>
                        <td className={cn(FIGURE_15, TD, entry.value === null && "text-muted-foreground")}>
                          {figure(entry.value, entry.unit)}
                        </td>
                        {hasCompare ? (
                          <td className={cn(FIGURE_15, TD, "text-muted-foreground")}>
                            {figure(entry.previousValue, entry.unit)}
                          </td>
                        ) : null}
                        {hasCompare ? (
                          <td className={cn(FIGURE_15, TD)}>{change(entry.changePercent)}</td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {trend && points ? (
              <div className="border-t">
                <Controls>
                  <Choice
                    label="Trend number"
                    value={trend.name}
                    options={data.numbers
                      .filter((entry) => entry.points)
                      .map((entry) => ({ value: entry.name, label: entry.label }))}
                    onChange={setTrendName}
                  />
                  <span className="text-[13px] text-muted-foreground">
                    {trend.distinctProspects
                      ? "The headline counts distinct prospects; the trend counts calls."
                      : "Gaps have too few calls."}
                  </span>
                </Controls>
                <div className="px-2 py-3">
                  <ChartContainer config={trendConfig} className="aspect-auto h-[220px] w-full">
                    <BarChart
                      accessibilityLayer
                      data={points}
                      margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                    >
                      <CartesianGrid {...GRID_PROPS} />
                      <XAxis dataKey="period" {...AXIS_PROPS} tickMargin={8} minTickGap={16} />
                      <YAxis width={40} {...AXIS_PROPS} />
                      <ChartTooltip content={<ChartTooltipContent />} />
                      <Bar
                        dataKey="value"
                        name={trend.label}
                        fill="var(--color-value)"
                        maxBarSize={48}
                        isAnimationActive={false}
                      />
                    </BarChart>
                  </ChartContainer>
                </div>
              </div>
            ) : null}
          </>
        );
      }}
    </PanelCard>
  );
}

// ─── Breakdown ───────────────────────────────────────────────────────────────

const NONE = "__none__";

/** Rates by one or two dimensions, with their denominators and the comparison period. */
export function BreakdownPanel({
  active,
  scope,
  dimensions,
}: PanelProps & { dimensions: ReadonlyArray<{ dimension: CalvanaAnalyticsDimension; label: string }> }) {
  const choices =
    dimensions.length > 0
      ? dimensions.map((entry) => ({ value: entry.dimension, label: entry.label }))
      : [{ value: "host" as CalvanaAnalyticsDimension, label: DIMENSION_LABEL.host }];
  const [picked, setPicked] = useState<CalvanaAnalyticsDimension | undefined>();
  const [second, setSecond] = useState<CalvanaAnalyticsDimension | typeof NONE>(NONE);
  const dimension = choices.find((entry) => entry.value === picked)?.value ?? choices[0].value;
  const secondDimension =
    second !== NONE && second !== dimension && choices.some((entry) => entry.value === second)
      ? second
      : undefined;
  const selection: CalvanaSelection<"breakdown"> = {
    panel: "breakdown",
    ...range(scope),
    ...scope.compare,
    filters: scope.filters,
    dimension,
    secondDimension,
    maxRows: 100,
  };
  const read = useCalvanaRead("breakdown", selection, active);

  return (
    <PanelCard
      title="Breakdown"
      read={read}
      loadingLabel="Loading the Calvana breakdown"
      controls={
        <>
          <Choice label="Group by" value={dimension} options={choices} onChange={setPicked} />
          <Choice<CalvanaAnalyticsDimension | typeof NONE>
            label="Then by"
            value={secondDimension ?? NONE}
            options={[
              { value: NONE, label: "No second group" },
              ...choices.filter((entry) => entry.value !== dimension),
            ]}
            onChange={setSecond}
          />
        </>
      }
    >
      {(data) => {
        const metrics = data.total.rates.map((rate) => rate.metric);
        const hasCompare =
          scope.compare !== undefined && data.total.rates.some((rate) => rate.previousPercent !== null);
        return (
          <>
            <ReportNote>
              Rates show calls out of the calls that could have. Under 10 is too few to rank. Groups can
              overlap, so use the total rather than adding rows.
              {secondDimension && hasCompare ? " Rows of two groups have no comparison." : ""}
              {data.rowsLeftOut > 0 ? ` ${formatCount(data.rowsLeftOut)} more rows left out.` : ""}
            </ReportNote>
            {data.rows.length === 0 ? (
              <SectionEmpty title="No calls in this selection." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] border-collapse">
                  <caption className="sr-only">
                    Calvana rates by {DIMENSION_LABEL[data.dimension] ?? data.dimension}
                  </caption>
                  <thead>
                    <tr className="border-b">
                      <Th>
                        {choices.find((entry) => entry.value === data.dimension)?.label ?? data.dimension}
                      </Th>
                      <Th>Calls</Th>
                      <Th>Showed</Th>
                      {metrics.map((metric) => (
                        <Th key={metric}>{METRIC_LABEL[metric]}</Th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((row) => (
                      <BreakdownRow
                        key={`${row.value}\u0000${row.secondValue ?? ""}`}
                        label={row.secondLabel ? `${row.label} · ${row.secondLabel}` : row.label}
                        counts={row}
                        metrics={metrics}
                        hasCompare={hasCompare}
                      />
                    ))}
                    <BreakdownRow
                      label="Total"
                      counts={data.total}
                      metrics={metrics}
                      hasCompare={hasCompare}
                      total
                    />
                  </tbody>
                </table>
              </div>
            )}
          </>
        );
      }}
    </PanelCard>
  );
}

function BreakdownRow({
  label,
  counts,
  metrics,
  hasCompare,
  total,
}: {
  label: string;
  counts: CalvanaResult<"breakdown">["total"];
  metrics: CalvanaAnalyticsMetric[];
  hasCompare: boolean;
  total?: boolean;
}) {
  return (
    <tr className={cn("border-b last:border-b-0", total && TOTAL_ROW)}>
      <th scope="row" className={cn("max-w-[18rem] truncate py-2 pl-4 text-left", !total && "font-normal")}>
        {label}
      </th>
      <td className={cn(FIGURE_15, TD)}>{formatCount(counts.bookings)}</td>
      <td className={cn(FIGURE_15, TD)}>{formatCount(counts.showed)}</td>
      {metrics.map((metric) => {
        const rate = counts.rates.find((entry) => entry.metric === metric);
        const few = !rate || rate.outOf < 10;
        return (
          <td key={metric} className={cn(TD, "align-top")}>
            <span className={cn(FIGURE_15, few && "text-muted-foreground")}>
              {percent(rate?.percent ?? null)}
            </span>
            <span className="block text-[12px] text-muted-foreground">
              {rate ? `${formatCount(rate.count)} of ${formatCount(rate.outOf)}` : "—"}
              {hasCompare && rate && rate.previousPercent !== null
                ? ` · was ${percent(rate.previousPercent)}`
                : ""}
            </span>
          </td>
        );
      })}
    </tr>
  );
}

// ─── Calls ───────────────────────────────────────────────────────────────────

type CallFilter = CallNumber | "all";
const CALL_FILTERS: ReadonlyArray<{ value: CallFilter; label: string }> = [
  { value: "all", label: "Every call" },
  ...(Object.keys(CALL_NUMBERS) as CallNumber[]).map((value) => ({ value, label: CALL_NUMBERS[value] })),
];
const PAGE_SIZE = 50;
const MAX_PAGES = 10;

type MoreCalls = {
  key: string;
  /** When the first page these follow was fetched: a refresh starts the list again. */
  firstFetchedAt: number | undefined;
  rows: CalvanaResult<"calls">["rows"];
  cursor: string | null;
  pages: number;
  loading: boolean;
  error?: string;
};

/** The calls behind the selection, latest first, a page at a time. Moves and repeated slots stay as Calvana lists them. */
export function CallsPanel({ active, scope }: PanelProps) {
  const [number, setNumber] = useState<CallFilter>("all");
  const run = useCalvanaReader();
  const selection: CalvanaSelection<"calls"> = {
    panel: "calls",
    ...range(scope),
    filters: scope.filters,
    number: number === "all" ? undefined : number,
    limit: PAGE_SIZE,
  };
  const key = JSON.stringify(selection);
  const read = useCalvanaRead("calls", selection, active);
  const [stored, setMore] = useState<MoreCalls | undefined>();
  // Any change of selection drops the extra pages, even on return to a cached one.
  const [storedKey, setStoredKey] = useState(key);
  if (storedKey !== key) {
    setStoredKey(key);
    setMore(undefined);
  }
  // A refresh of the first page starts the list again too.
  const more =
    stored?.key === key && stored.firstFetchedAt === read.fetchedAt && !read.loading ? stored : undefined;

  const loadMore = (cursor: string) => {
    const base = more ?? { key, firstFetchedAt: read.fetchedAt, rows: [], cursor, pages: 1, loading: false };
    const pending: MoreCalls = { ...base, loading: true, error: undefined };
    setMore(pending);
    // A page lands only on the list that asked for it, never after a reset.
    run("calls", JSON.stringify({ ...selection, cursor }))
      .then((page) =>
        setMore((current) =>
          current === pending
            ? {
                ...current,
                rows: [...current.rows, ...page.rows],
                cursor: page.nextCursor,
                pages: current.pages + 1,
                loading: false,
              }
            : current,
        ),
      )
      .catch((error: unknown) =>
        setMore((current) =>
          current === pending ? { ...current, loading: false, error: calvanaErrorMessage(error) } : current,
        ),
      );
  };

  return (
    <PanelCard
      title="Calls"
      read={read}
      loadingLabel="Loading Calvana calls"
      controls={<Choice label="Calls" value={number} options={CALL_FILTERS} onChange={setNumber} />}
    >
      {(data) => {
        const rows = more ? [...data.rows, ...more.rows] : data.rows;
        const cursor = more ? more.cursor : data.nextCursor;
        const pages = more?.pages ?? 1;
        return (
          <>
            <ReportNote>
              Same dates and filters as above, without a comparison. A booking that moved shows once at each
              time it had.
            </ReportNote>
            {rows.length === 0 ? (
              <SectionEmpty title="No calls in this selection." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] border-collapse">
                  <caption className="sr-only">Calvana calls</caption>
                  <thead>
                    <tr className="border-b">
                      <Th>Start</Th>
                      <Th className="text-left">Host</Th>
                      <Th className="text-left">Grade</Th>
                      <Th className="text-left">State</Th>
                      <Th>Earlier moves</Th>
                      <Th>Length</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, index) => (
                      <tr key={index} className="border-b last:border-b-0">
                        <td className={cn(TD, "whitespace-nowrap")}>
                          {callStart(row.startAt, scope.timezone)}
                        </td>
                        <td className={cn(TD, "max-w-[14rem] truncate text-left")}>{row.hostName}</td>
                        <td className={cn(TD, "text-left", !row.grade && "text-muted-foreground")}>
                          {row.grade ?? "—"}
                        </td>
                        <td className={cn(TD, "text-left")}>
                          <StatusWord tone={CALL_STATE[row.state].tone}>
                            {CALL_STATE[row.state].label}
                          </StatusWord>
                        </td>
                        <td className={cn(FIGURE_15, TD)}>{formatCount(row.earlierMoves)}</td>
                        <td
                          className={cn(FIGURE_15, TD, row.callMinutes === null && "text-muted-foreground")}
                        >
                          {row.callMinutes === null ? "—" : `${row.callMinutes} min`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {more?.error ? <ReportNote lead="Not loaded.">{more.error}</ReportNote> : null}
            {cursor ? (
              <div className="flex flex-wrap items-center gap-3 border-t px-4 py-2.5 text-[13px] text-muted-foreground">
                {pages < MAX_PAGES ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={more?.loading}
                    onClick={() => loadMore(cursor)}
                  >
                    {more?.loading ? "Loading…" : "Load more"}
                  </Button>
                ) : (
                  <span>
                    Showing the first {formatCount(rows.length)} calls. Narrow the dates or filters to see
                    others.
                  </span>
                )}
              </div>
            ) : null}
          </>
        );
      }}
    </PanelCard>
  );
}

// ─── Heatmap ─────────────────────────────────────────────────────────────────

type Clock = "workspace" | "prospect";
type Measure = "calls" | "show" | "slots";
const CLOCKS: ReadonlyArray<{ value: Clock; label: string }> = [
  { value: "workspace", label: "Workspace clock" },
  { value: "prospect", label: "Prospect's clock" },
];
const SLOT_SIZES = [
  { value: "60", label: "Hourly" },
  { value: "30", label: "Every 30 min" },
  { value: "15", label: "Every 15 min" },
] as const;
type SlotSize = (typeof SLOT_SIZES)[number]["value"];
const SLOT_MINUTES = { "15": 15, "30": 30, "60": 60 } as const;

/** Calls, shows and slots filled by weekday and time of day. */
export function HeatmapPanel({ active, scope }: PanelProps) {
  const [clock, setClock] = useState<Clock>("workspace");
  const [size, setSize] = useState<SlotSize>("60");
  const [picked, setMeasure] = useState<Measure>("calls");
  const measure = clock === "prospect" && picked === "slots" ? "calls" : picked;
  const selection: CalvanaSelection<"heatmap"> = {
    panel: "heatmap",
    ...range(scope),
    filters: scope.filters,
    clock,
    slotMinutes: SLOT_MINUTES[size],
  };
  const read = useCalvanaRead("heatmap", selection, active);

  return (
    <PanelCard
      title="Time of week"
      read={read}
      loadingLabel="Loading the Calvana time of week"
      controls={
        <>
          <Choice label="Clock" value={clock} options={CLOCKS} onChange={setClock} />
          <Choice label="Cell size" value={size} options={SLOT_SIZES} onChange={setSize} />
          <Choice<Measure>
            label="Measure"
            value={measure}
            onChange={setMeasure}
            options={[
              { value: "calls", label: "Calls" },
              { value: "show", label: "Show rate" },
              { value: "slots", label: "Slots filled", disabled: clock === "prospect" },
            ]}
          />
        </>
      }
    >
      {(data) => {
        const times = [...new Set(data.cells.map((cell) => cell.startTime))].sort();
        const cells = new Map(data.cells.map((cell) => [`${cell.weekday} ${cell.startTime}`, cell]));
        const valueOf = (cell: CalvanaResult<"heatmap">["cells"][number] | undefined) => {
          if (!cell) return null;
          if (measure === "show") return cell.showPercent;
          if (measure === "slots") return cell.slots ? ((cell.slotsFilled ?? 0) / cell.slots) * 100 : null;
          return cell.bookings;
        };
        const max = Math.max(0, ...data.cells.map((cell) => valueOf(cell) ?? 0));
        const show = (value: number | null) =>
          value === null ? "" : measure === "calls" ? formatCount(value) : `${Math.round(value)}%`;
        return (
          <>
            <ReportNote>
              {measure === "slots"
                ? "Slots filled out of slots that could be booked, on the workspace clock. Of the filters, only host narrows slots."
                : "Calls that have had their time, counted on the day they were to start. A move counts at each time it had."}
              {data.clock === "prospect" ? " Slot counts need the workspace clock." : ""}
            </ReportNote>
            {times.length === 0 ? (
              <SectionEmpty title="No calls in this selection." />
            ) : (
              <div className="max-h-[560px] overflow-auto">
                <table className="w-full min-w-[560px] border-collapse text-[13px]">
                  <caption className="sr-only">Calvana calls by weekday and time</caption>
                  <thead className="sticky top-0 bg-card">
                    <tr className="border-b">
                      <Th>Time</Th>
                      {WEEKDAYS.map((weekday) => (
                        <Th key={weekday} className="text-center">
                          {weekday}
                        </Th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {times.map((time) => (
                      <tr key={time}>
                        <th
                          scope="row"
                          className="py-1 pl-4 text-left font-normal text-muted-foreground tabular-nums"
                        >
                          {time}
                        </th>
                        {WEEKDAYS.map((weekday, index) => {
                          const cell = cells.get(`${index} ${time}`);
                          const value = valueOf(cell);
                          const share = value !== null && max > 0 ? value / max : 0;
                          return (
                            <td
                              key={weekday}
                              title={
                                cell
                                  ? `${weekday} ${time} · ${formatCount(cell.bookings)} calls · ${formatCount(cell.showed)} showed · ${formatCount(cell.noShows)} no-shows · ${formatCount(cell.rescheduled)} moved · ${formatCount(cell.cancelledByProspect + cell.cancelledByTeam)} cancelled${cell.slots !== null ? ` · ${formatCount(cell.slotsFilled ?? 0)} of ${formatCount(cell.slots)} slots filled` : ""}`
                                  : undefined
                              }
                              className="p-0.5 last:pr-4"
                            >
                              <div
                                className={cn(
                                  "flex h-7 items-center justify-center rounded-[4px] font-condensed font-semibold tabular-nums",
                                  share > 0.55 ? "text-background" : "text-foreground",
                                )}
                                style={{
                                  background:
                                    value === null
                                      ? "transparent"
                                      : `color-mix(in oklab, var(--chart-1) ${Math.round(8 + share * 82)}%, var(--muted))`,
                                }}
                              >
                                {show(value)}
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        );
      }}
    </PanelCard>
  );
}

// ─── Capacity ────────────────────────────────────────────────────────────────

const CAPACITY_INTERVALS: ReadonlyArray<{ value: "day" | "week" | "month"; label: string }> = [
  { value: "day", label: "By day" },
  { value: "week", label: "By week" },
  { value: "month", label: "By month" },
];
const NOT_AVAILABILITY =
  "These are seat counts, not times to offer. Check live calendar availability before offering a time.";

/** Booked against bookable seats over the range and ahead. */
export function CapacityPanel({ active, scope }: PanelProps) {
  const [interval, setGroup] = useState<"day" | "week" | "month">("week");
  const selection: CalvanaSelection<"capacity"> = {
    panel: "capacity",
    ...range(scope),
    hostMemberIds: scope.hostMemberIds,
    interval,
  };
  const read = useCalvanaRead("capacity", selection, active);

  return (
    <PanelCard
      title="Capacity"
      read={read}
      loadingLabel="Loading Calvana capacity"
      controls={<Choice label="Group" value={interval} options={CAPACITY_INTERVALS} onChange={setGroup} />}
    >
      {(data) => (
        <>
          <ReportNote lead={`Target ${data.targetPercent}% booked.`}>
            {NOT_AVAILABILITY}
            {scope.hasGrade ? " Grade doesn't narrow capacity." : ""}
          </ReportNote>
          <GroupHead>In range, up to today</GroupHead>
          <SeatsTable rows={data.intervals} target={data.targetPercent} label="Capacity in the range" />
          <GroupHead>Upcoming</GroupHead>
          <SeatsTable rows={data.upcoming} target={data.targetPercent} label="Upcoming capacity" days />
        </>
      )}
    </PanelCard>
  );
}

function SeatsTable({
  rows,
  target,
  label,
  days,
}: {
  rows: CalvanaResult<"capacity">["upcoming"];
  target: number;
  label: string;
  days?: boolean;
}) {
  if (rows.length === 0) return <SectionEmpty title="No seats in this period." />;
  return (
    <div className={cn("overflow-x-auto", days && "max-h-[420px] overflow-y-auto")}>
      <table className="w-full min-w-[520px] border-collapse">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="border-b">
            <Th>Period</Th>
            <Th>Booked</Th>
            <Th>Bookable</Th>
            <Th className="w-[40%]">Booked share</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.startDate} ${row.endDate}`} className="border-b last:border-b-0">
              <td className={cn(TD, "whitespace-nowrap")}>
                {days ? day(row.startDate) : span(row.startDate, row.endDate)}
              </td>
              <td className={cn(FIGURE_15, TD)}>{formatCount(row.booked)}</td>
              <td className={cn(FIGURE_15, TD)}>{formatCount(row.bookable)}</td>
              <td className={TD}>
                <div className="flex items-center gap-3">
                  <div
                    aria-hidden="true"
                    className="relative h-2 flex-1 overflow-hidden rounded-[3px] bg-muted"
                  >
                    <div
                      className="h-full rounded-[3px]"
                      style={{
                        width: `${Math.min(row.bookedPercent ?? 0, 100)}%`,
                        background: SINGLE_SERIES,
                      }}
                    />
                    <div
                      className="absolute inset-y-0 w-px bg-foreground/50"
                      style={{ left: `${Math.min(target, 100)}%` }}
                    />
                  </div>
                  <span
                    className={cn(
                      FIGURE_15,
                      "w-14 text-right",
                      row.bookedPercent === null && "text-muted-foreground",
                    )}
                  >
                    {percent(row.bookedPercent)}
                  </span>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Start times ─────────────────────────────────────────────────────────────

/** Seats at each start time of one day or a week. */
export function SlotsPanel({ active, scope }: PanelProps) {
  const [date, setDate] = useState<string | undefined>();
  const [days, setDays] = useState<"1" | "7">("1");
  const selection: CalvanaSelection<"capacitySlots"> = {
    panel: "capacitySlots",
    timezone: scope.timezone,
    formIds: scope.formIds,
    calendarIds: scope.calendarIds,
    hostMemberIds: scope.hostMemberIds,
    date: date ?? scope.today,
    days: days === "7" ? 7 : 1,
  };
  const read = useCalvanaRead("capacitySlots", selection, active);

  return (
    <PanelCard
      title="Start times"
      read={read}
      loadingLabel="Loading Calvana start times"
      controls={
        <>
          <Input
            type="date"
            aria-label="First day"
            value={date ?? scope.today}
            min="2011-01-01"
            onChange={(event) => {
              if (/^\d{4}-\d{2}-\d{2}$/.test(event.target.value) && event.target.value >= "2011-01-01") {
                setDate(event.target.value);
              }
            }}
            className="h-8 w-[168px] text-[13px]"
          />
          <Choice
            label="Days"
            value={days}
            options={[
              { value: "1", label: "That day" },
              { value: "7", label: "Seven days" },
            ]}
            onChange={setDays}
          />
        </>
      }
    >
      {(data) => {
        const dates = [...new Set(data.slots.map((slot) => slot.date))];
        return (
          <>
            <ReportNote>
              {`${span(data.startDate, data.endDate)} in ${data.timezone}, ${data.slotMinutes}-minute slots. The date range above doesn't apply. `}
              {NOT_AVAILABILITY}
              {scope.hasGrade ? " Grade doesn't narrow seats." : ""}
            </ReportNote>
            {dates.length === 0 ? (
              <SectionEmpty title="No seats on these days." />
            ) : (
              <div className="max-h-[560px] overflow-auto">
                {dates.map((date) => (
                  <section key={date} aria-label={day(date)}>
                    <GroupHead>{day(date)}</GroupHead>
                    <ul className="grid grid-cols-2 gap-px bg-border @md:grid-cols-4 @3xl:grid-cols-6">
                      {data.slots
                        .filter((slot) => slot.date === date)
                        .map((slot) => (
                          <li
                            key={slot.startTime}
                            className="flex items-baseline justify-between gap-2 bg-card px-4 py-2"
                          >
                            <span className="tabular-nums">{slot.startTime}</span>
                            <span
                              className={cn(
                                FIGURE_15,
                                slot.booked >= slot.bookable && "text-muted-foreground",
                              )}
                            >
                              {formatCount(slot.booked)}/{formatCount(slot.bookable)}
                            </span>
                          </li>
                        ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </>
        );
      }}
    </PanelCard>
  );
}
