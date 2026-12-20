"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "convex/react";
import { ChevronDownIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { SectionEmpty } from "@/app/workspace/closer/_components/section-state";
import {
  DateRangePicker,
  formatBusinessDateSpan,
  RANGE_PRESET_LABELS,
  rangePresetOptions,
  type DashboardRangeInput,
} from "@/app/workspace/_components/date-range-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useNow } from "@/hooks/use-now";
import { usePageTitle } from "@/hooks/use-page-title";
import {
  MAX_ANALYTICS_RANGE_DAYS,
  resolveDashboardRange,
  type ReportRangePreset,
} from "@/lib/analyticsRange";
import { cn } from "@/lib/utils";
import ReportsLoading from "../../loading";
import { BAND_SELECT, REPORT_PAGE, ReportBand, ReportCard } from "../../_components/report-ui";
import { formatCount } from "../../people/_components/report-format";
import {
  BreakdownPanel,
  CallsPanel,
  CapacityPanel,
  HeatmapPanel,
  SlotsPanel,
  SummaryPanel,
  type CalvanaFilter,
  type CalvanaScope,
} from "./calvana-panels";
import { useCalvanaRead, type CalvanaResult, type CalvanaSelection } from "./use-calvana-read";

// Calvana's own analytics (docs/plans/calvana.html, "The Calvana view in
// Reports"). Every figure is the vendor's, for the whole Calvana workspace,
// on Calvana calendar days, and never joins CRM totals, exports or telemetry.
// Only the visible panel reads, once per selection, and again on Refresh.

type Tab = "summary" | "breakdown" | "calls" | "heatmap" | "capacity" | "slots";
const TABS: ReadonlyArray<{ value: Tab; label: string }> = [
  { value: "summary", label: "Summary" },
  { value: "breakdown", label: "Breakdown" },
  { value: "calls", label: "Calls" },
  { value: "heatmap", label: "Time of week" },
  { value: "capacity", label: "Capacity" },
  { value: "slots", label: "Start times" },
];

const PICKER = rangePresetOptions<ReportRangePreset>(
  ["today", "this_week", "this_month", "last_month"],
  ["yesterday", "last_week", "last_90_days", "year_to_date"],
);
const RANGE_VALIDATION = { maxDays: MAX_ANALYTICS_RANGE_DAYS, minDate: "2011-01-01" };
const OPTIONS: CalvanaSelection<"options"> = { panel: "options" };
const ALL = "__all__";
const DIRECT = "direct";

type Picked = { value: string; label: string };

/** Today as a calendar date in the Calvana workspace's time zone. */
function calendarDate(at: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function shiftDate(date: string, days: number) {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

/** The same number of days just before the range, when Calvana has dates that early. */
function previousPeriod(startDate: string, endDate: string) {
  const days = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000);
  const compareEndDate = shiftDate(startDate, -1);
  const compareStartDate = shiftDate(compareEndDate, -days);
  return compareStartDate >= RANGE_VALIDATION.minDate ? { compareStartDate, compareEndDate } : undefined;
}

export function CalvanaPageClient() {
  usePageTitle("Calvana — Reports");
  const { hasPermission } = useRole();
  const allowed = hasPermission("reports:view");
  const status = useQuery(api.calvana.settings.analyticsStatus, allowed ? {} : "skip");

  if (!allowed) return <CalvanaUnavailable title="Calvana reports need report access." />;
  if (status === undefined) return <ReportsLoading />;
  if (status === null) {
    return (
      <CalvanaUnavailable title="Calvana reporting is off.">
        It needs a connected Calvana workspace with analytics turned on in the Calvana settings, after an
        owner or admin approves whole-workspace visibility. Magnus reports don&apos;t change either way.
      </CalvanaUnavailable>
    );
  }
  if (!status.enabled) {
    return (
      <CalvanaUnavailable title="Calvana reporting is off.">
        An owner or admin turns it on in the Calvana settings after approving whole-workspace visibility.
        Magnus reports don&apos;t change either way.
      </CalvanaUnavailable>
    );
  }
  return <CalvanaReport timezone={status.timezone} />;
}

function CalvanaUnavailable({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className={REPORT_PAGE}>
      <ReportBand title="Calvana" sentence="Calvana's own analytics for its workspace." />
      <ReportCard title="Calvana analytics">
        <SectionEmpty title={title}>{children}</SectionEmpty>
      </ReportCard>
    </div>
  );
}

function CalvanaReport({ timezone }: { timezone: string }) {
  const now = useNow();
  const today = calendarDate(now, timezone);
  const [range, setRange] = useState<DashboardRangeInput<ReportRangePreset>>({
    kind: "preset",
    preset: "this_month",
  });
  const [compare, setCompare] = useState(true);
  const [formId, setFormId] = useState<string | undefined>();
  const [calendarId, setCalendarId] = useState<string | undefined>();
  const [host, setHost] = useState<Picked | undefined>();
  const [grade, setGrade] = useState<Picked | undefined>();
  const [tab, setTab] = useState<Tab>("summary");
  const options = useCalvanaRead("options", OPTIONS, true);
  const choices = options.data;

  const dates = resolveDashboardRange(range, today);
  const startDate = dates.startBusinessDate;
  const endDate = dates.endBusinessDateInclusive;
  const span = formatBusinessDateSpan(startDate, endDate, today);
  const words = range.kind === "custom" ? span : `${RANGE_PRESET_LABELS[range.preset]} · ${span}`;

  const forms = choices?.forms ?? [];
  const form = forms.find((entry) => (entry.formId ?? DIRECT) === formId);
  const calendars = (form ? form.calendars : forms.flatMap((entry) => entry.calendars)).filter(
    (calendar, index, list) => list.findIndex((other) => other.calendarId === calendar.calendarId) === index,
  );
  const dimensions = choices?.dimensions ?? [];
  const hasDimension = (name: string) => dimensions.some((entry) => entry.dimension === name);

  const filters: CalvanaFilter[] = [];
  if (host) filters.push({ dimension: "host", value: host.value });
  if (grade) filters.push({ dimension: "grade", value: grade.value });
  const scope: CalvanaScope = {
    timezone,
    today,
    startDate,
    endDate,
    formIds: formId ? [formId] : undefined,
    calendarIds: calendarId ? [calendarId] : undefined,
    filters: filters.length > 0 ? filters : undefined,
    hostMemberIds: host ? [host.value] : undefined,
    compare: compare ? previousPeriod(startDate, endDate) : undefined,
    hasGrade: grade !== undefined,
  };

  return (
    <div className={REPORT_PAGE}>
      <ReportBand
        title="Calvana"
        range={words}
        sentence={
          <>
            <span className="mr-1.5 inline-flex rounded-[4px] border border-board-foreground/25 px-1.5 font-condensed text-[11px] leading-[18px] font-semibold tracking-[0.14em] text-board-foreground uppercase">
              Vendor data
            </span>
            Calvana&apos;s own figures for its whole workspace, read live. They aren&apos;t Magnus CRM
            figures.
          </>
        }
        dayLine={`Dates are Calvana calendar days in ${timezone}, not Magnus business days`}
        actions={
          <DateRangePicker<ReportRangePreset>
            tone="board"
            presets={PICKER.presets}
            morePresets={PICKER.morePresets}
            value={range}
            onChange={setRange}
            validationOptions={RANGE_VALIDATION}
            todayBusinessDate={today}
          />
        }
        filters={
          <>
            <Select
              value={formId ?? ALL}
              onValueChange={(next) => {
                const value = next === ALL ? undefined : next;
                setFormId(value);
                const nextForm = forms.find((entry) => (entry.formId ?? DIRECT) === value);
                if (nextForm && !nextForm.calendars.some((calendar) => calendar.calendarId === calendarId)) {
                  setCalendarId(undefined);
                }
              }}
              disabled={!choices}
            >
              <SelectTrigger aria-label="Form" className={cn(BAND_SELECT, "w-[184px] max-w-full")}>
                <SelectValue placeholder="Form" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All forms</SelectItem>
                {forms.map((entry) => (
                  <SelectItem key={entry.formId ?? DIRECT} value={entry.formId ?? DIRECT}>
                    {entry.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={calendarId ?? ALL}
              onValueChange={(next) => setCalendarId(next === ALL ? undefined : next)}
              disabled={!choices || calendars.length === 0}
            >
              <SelectTrigger aria-label="Calendar" className={cn(BAND_SELECT, "w-[184px] max-w-full")}>
                <SelectValue placeholder="Calendar" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All calendars</SelectItem>
                {calendars.map((calendar) => (
                  <SelectItem key={calendar.calendarId} value={calendar.calendarId}>
                    {calendar.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!choices || hasDimension("host") ? (
              <ValuePicker
                dimension="host"
                all="All hosts"
                value={host}
                onChange={setHost}
                disabled={!choices}
              />
            ) : null}
            {!choices || hasDimension("grade") ? (
              <ValuePicker
                dimension="grade"
                all="All grades"
                value={grade}
                onChange={setGrade}
                disabled={!choices}
              />
            ) : null}
            <Select
              value={compare ? "previous" : "none"}
              onValueChange={(next) => setCompare(next === "previous")}
            >
              <SelectTrigger aria-label="Compare" className={cn(BAND_SELECT, "w-[184px] max-w-full")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="previous">Vs previous period</SelectItem>
                <SelectItem value="none">No comparison</SelectItem>
              </SelectContent>
            </Select>
            {options.error ? (
              <span className="flex items-center gap-2 text-[13px] text-board-muted">
                Couldn&apos;t load Calvana&apos;s forms and filters.
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-board-foreground"
                  onClick={options.refresh}
                >
                  Try again
                </Button>
              </span>
            ) : null}
          </>
        }
      />

      <Tabs
        value={tab}
        onValueChange={(next) => setTab(TABS.find((entry) => entry.value === next)?.value ?? "summary")}
      >
        <TabsList
          variant="line"
          aria-label="Calvana report"
          className="max-w-full justify-start overflow-x-auto"
        >
          {TABS.map((entry) => (
            <TabsTrigger key={entry.value} value={entry.value} className="flex-none px-2.5">
              {entry.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent forceMount value="summary" className="mt-2 data-[state=inactive]:hidden">
          <SummaryPanel active={tab === "summary"} scope={scope} />
        </TabsContent>
        <TabsContent forceMount value="breakdown" className="mt-2 data-[state=inactive]:hidden">
          <BreakdownPanel active={tab === "breakdown"} scope={scope} dimensions={dimensions} />
        </TabsContent>
        <TabsContent forceMount value="calls" className="mt-2 data-[state=inactive]:hidden">
          <CallsPanel active={tab === "calls"} scope={scope} />
        </TabsContent>
        <TabsContent forceMount value="heatmap" className="mt-2 data-[state=inactive]:hidden">
          <HeatmapPanel active={tab === "heatmap"} scope={scope} />
        </TabsContent>
        <TabsContent forceMount value="capacity" className="mt-2 data-[state=inactive]:hidden">
          <CapacityPanel active={tab === "capacity"} scope={scope} />
        </TabsContent>
        <TabsContent forceMount value="slots" className="mt-2 data-[state=inactive]:hidden">
          <SlotsPanel active={tab === "slots"} scope={scope} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/**
 * A searchable band picker for one dimension's values (host or grade). It
 * reads Calvana's values only while open, and the search text stays in this
 * component: it's never stored or sent anywhere but Calvana.
 */
function ValuePicker({
  dimension,
  all,
  value,
  onChange,
  disabled,
}: {
  dimension: "host" | "grade";
  all: string;
  value: Picked | undefined;
  onChange: (next: Picked | undefined) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);
  const selection: CalvanaSelection<"values"> = {
    panel: "values",
    dimension,
    search: query || undefined,
    maxValues: 50,
  };
  const values = useCalvanaRead("values", selection, open);
  const answer: CalvanaResult<"values"> | undefined = values.data;
  const choose = (next: Picked | undefined) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          disabled={disabled}
          aria-label={dimension === "host" ? "Host" : "Grade"}
          className={cn(BAND_SELECT, "w-[184px] max-w-full justify-between border px-3 font-normal")}
        >
          <span className="truncate">{value?.label ?? all}</span>
          <ChevronDownIcon className="size-4 opacity-60" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-0">
        <div className="border-b p-2">
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={dimension === "host" ? "Search hosts" : "Search grades"}
            aria-label={dimension === "host" ? "Search hosts" : "Search grades"}
            maxLength={200}
            autoComplete="off"
          />
        </div>
        <div className="max-h-72 overflow-y-auto py-1" aria-busy={values.loading || undefined}>
          <PickerRow label={all} selected={value === undefined} onClick={() => choose(undefined)} />
          {values.error ? (
            <p className="flex items-center gap-2 px-3 py-2 text-[13px] text-muted-foreground">
              {values.error}
              <Button variant="link" size="sm" className="h-auto p-0" onClick={values.refresh}>
                Try again
              </Button>
            </p>
          ) : !answer ? (
            <div role="status" aria-label="Loading values" className="flex flex-col gap-2 px-3 py-2">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-32" />
            </div>
          ) : (
            <>
              {answer.values.length === 0 ? (
                <p className="px-3 py-2 text-[13px] text-muted-foreground">Nothing matches.</p>
              ) : (
                answer.values.map((entry) => (
                  <PickerRow
                    key={entry.value}
                    label={entry.label}
                    meta={[entry.group, `${formatCount(entry.bookings)} calls`].filter(Boolean).join(" · ")}
                    selected={value?.value === entry.value}
                    onClick={() => choose({ value: entry.value, label: entry.label })}
                  />
                ))
              )}
              {answer.valuesLeftOut > 0 ? (
                <p className="border-t px-3 py-2 text-[13px] text-muted-foreground">
                  {formatCount(answer.valuesLeftOut)} more. Search to find one.
                </p>
              ) : null}
            </>
          )}
        </div>
        <p className="border-t px-3 py-2 text-[12px] text-muted-foreground">
          Calls over the past year and the year ahead.
        </p>
      </PopoverContent>
    </Popover>
  );
}

function PickerRow({
  label,
  meta,
  selected,
  onClick,
}: {
  label: string;
  meta?: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={cn(
        "flex w-full flex-col items-start px-3 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted",
        selected && "font-medium",
      )}
    >
      <span className="w-full truncate">{label}</span>
      {meta ? <span className="text-[12px] text-muted-foreground">{meta}</span> : null}
    </button>
  );
}
