"use client";

import { useEffect, useMemo, useRef } from "react";
import { BookingSections, CalendlyLink as Link, useBookingView } from "./booking-sections";
import { sectionFromPath, sectionLabel, type BookingSection as Section } from "@/lib/booking-setup/navigation";
import { usePathname } from "next/navigation";
import { useMutation, useQuery } from "convex/react";
import { formatDistanceToNowStrict } from "date-fns";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getErrorMessage } from "@/lib/errors";
import { reportClientError } from "@/lib/observability/report-client-error";
import { cn } from "@/lib/utils";
import { buildBoard, eventTypeStatus, type Board, type Coverage } from "./booking-model";

export { BOOKING_ROOT_CLASS as BOOKING_ROOT } from "./booking-layout";

type BookingSection = Exclude<Section, "providers">;

const DESCRIPTION: Record<BookingSection, string> = {
  coverage: "Check which programs each DM team can book and preview a closer’s links.",
  inbox: "Calendly event types nobody has sorted yet. File each one under a program and lane, or set it aside as not a sales call.",
  "event-types": "Review Calendly event types, match them to programs and resolve duplicates.",
  "closer-links": "Each phone closer’s own Calendly link, which DM closers can copy from the portal with a program attached.",
  portal: "The password-protected page where DM closers copy their links, and what they did with it.",
};

const LABEL =
  "font-condensed text-[11px] leading-none font-semibold tracking-[0.14em] whitespace-nowrap text-board-muted uppercase";

/**
 * The booking setup band, rendered once by the section's layout so it stays
 * mounted while the tabs change. The title and figures follow the section
 * (concept C's band for Coverage, Event types and Link portal; concept B's
 * figures for the Inbox; closer counts for Closer links), and the tab row
 * never moves. DM teams moved to Team › Teams (/workspace/team/teams).
 *
 * It also moves a tenant onto booking coverage the first time an admin opens
 * any section (`ensureCoverage` does nothing after that).
 */
export function BookingBand() {
  const pathname = usePathname();
  const page = sectionFromPath(pathname);
  const section = page === "providers" ? "coverage" : page;
  const coverage = useQuery(api.bookingSetup.queries.getCoverage, {});
  const board = useMemo(() => (coverage ? buildBoard(coverage) : null), [coverage]);
  useEnsureCoverage(coverage?.migrated);

  const problems = board ? board.figures.noLink + board.figures.broken : 0;
  const unsorted = board?.figures.unsorted ?? 0;
  const lastSync = coverage
    ? Math.max(0, ...coverage.eventTypes.map((eventType) => eventType.lastCalendlySyncedAt ?? 0))
    : 0;

  return (
    <header className="overflow-hidden rounded-xl bg-board text-board-foreground dark:ring-1 dark:ring-board-foreground/10">
      <div className="dark flex flex-col px-4 pt-3.5 @lg:px-[18px]">
        <div className="flex min-h-[78px] flex-wrap items-end gap-x-[18px] gap-y-3 pb-3">
          <div className="min-w-0 flex-[1_1_260px]">
            <h1 className="flex flex-wrap items-center gap-2.5 text-[26px] leading-[1.1] font-semibold tracking-[-0.01em]">
              {section === "coverage" ? "Booking coverage" : sectionLabel(section, "calendly")}
              <span className="rounded border border-board-line px-2 py-1 text-xs font-medium tracking-normal text-board-muted">Calendly</span>
            </h1>
            <p className="mt-[5px] max-w-[520px] text-[13px] leading-[19px] text-board-muted @4xl:min-h-[38px]">
              {DESCRIPTION[section]}
            </p>
          </div>
          {section === "closer-links" ? (
            <CloserLinkFigures />
          ) : board && coverage ? (
            <Figures section={section} board={board} coverage={coverage} />
          ) : (
            <div className="h-[62px]" aria-hidden />
          )}
          <PortalStatus />
        </div>
        <BookingSections section={section} problems={problems} inbox={unsorted}>
          <span className="ml-auto hidden items-center gap-1.5 text-[12.5px] whitespace-nowrap text-board-muted @5xl:flex">
            {coverage ? (
              <>
                <span className="size-1.5 rounded-full bg-primary" aria-hidden />
                {lastSync
                  ? `Calendly synced ${formatDistanceToNowStrict(lastSync, { addSuffix: true })}`
                  : "Not synced with Calendly yet"}
                {" · "}
                {coverage.eventTypes.length} event types
              </>
            ) : null}
          </span>
        </BookingSections>
      </div>
    </header>
  );
}

// What each band figure counts, on hover or focus.
const FIGURE_TIP: Record<string, string> = {
  Coverage: "Team cells (each active DM team × program × Priority/Standard) that give a working link.",
  "No link": "Team cells with no link: the team uses Shared and Shared is empty there too, or the Shared cell can't book.",
  Broken: "Cells that point at an event type that can't take bookings (no booking URL, off in Calendly, or moved to another program).",
  Unsorted: "Calendly event types nobody has filed under a program or set aside yet. Sort them in the Inbox.",
  "To sort": "Event types waiting in this inbox: not filed under a program, not set aside, still active in Calendly.",
  "On a program": "Event types filed under a program. Their bookings count as sales calls for it.",
  "Not a sales call": "Event types set aside as not sales calls. Bring one back from Event types.",
  Gone: "Unsorted event types Calendly no longer offers (switched off or deleted).",
  Ready: "Active phone closers whose own Calendly link can carry a program.",
  "Needs work": "Active phone closers with no link yet, or a link that can’t carry a program.",
  "In portal": "Phone closers DM closers can pick in the link portal.",
};

function Figure({
  label,
  value,
  of,
  caption,
  tone = "default",
  meter,
  href,
}: {
  label: string;
  value: number | string;
  of?: number;
  caption?: string;
  tone?: "default" | "danger" | "warning";
  meter?: number;
  href?: string;
}) {
  const body = (
    <>
      <span className={LABEL}>{label}</span>
      <span
        className={cn(
          "mt-1.5 flex items-baseline gap-px font-condensed text-[30px] leading-[1.05] font-semibold tabular-nums",
          tone === "danger" && "text-board-danger",
          tone === "warning" && "text-warning",
        )}
      >
        {value}
        {of !== undefined ? <small className="text-[17px] font-semibold text-board-muted">/{of}</small> : null}
      </span>
      {meter !== undefined ? (
        <span className="mt-[5px] h-1 w-full overflow-hidden rounded-[2px] bg-board-foreground/12" aria-hidden>
          <i
            className={cn(
              "block h-full transition-[width] duration-700",
              meter >= 1 ? "bg-primary" : "bg-board-foreground/70",
            )}
            style={{ width: `${Math.round(meter * 100)}%` }}
          />
        </span>
      ) : caption ? (
        <span className="text-[12px] whitespace-nowrap text-board-muted">{caption}</span>
      ) : null}
    </>
  );
  const className = "flex min-w-[92px] flex-col border-l border-board-line px-4 py-0.5 text-left";
  const element = href ? (
    <Link
      href={href}
      className={cn(className, "outline-none hover:bg-board-foreground/5 focus-visible:ring-2 focus-visible:ring-ring")}
    >
      {body}
    </Link>
  ) : (
    <div tabIndex={0} className={cn(className, "cursor-help outline-none focus-visible:ring-2 focus-visible:ring-ring")}>
      {body}
    </div>
  );
  const tip = FIGURE_TIP[label];
  if (!tip) return element;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{element}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-[17rem] text-[12.5px] leading-snug">
        {tip}
      </TooltipContent>
    </Tooltip>
  );
}

function Figures({
  section,
  board,
  coverage,
}: {
  section: BookingSection;
  board: Board;
  coverage: Coverage;
}) {
  const { figures } = board;
  if (section === "inbox") {
    const counts = { sorted: 0, not_sales_call: 0, closer_link: 0, gone: 0 };
    for (const eventType of coverage.eventTypes) {
      const status = eventTypeStatus(eventType);
      if (status !== "unsorted") counts[status] += 1;
    }
    return (
      <div className="flex flex-wrap">
        <Figure
          label="To sort"
          value={figures.unsorted}
          caption="event types"
          tone={figures.unsorted ? "warning" : "default"}
        />
        <Figure label="On a program" value={counts.sorted} caption="sales calls" href="/workspace/booking/event-types" />
        <Figure
          label="Not a sales call"
          value={counts.not_sales_call}
          caption="set aside"
          href="/workspace/booking/event-types?filter=not_sales_call"
        />
        <Figure label="Gone" value={counts.gone} caption="off in Calendly" href="/workspace/booking/event-types?filter=gone" />
      </div>
    );
  }
  // Coverage, Event types and Link portal share concept C's figures.
  return (
    <div className="flex flex-wrap">
      <Figure
        label="Coverage"
        value={figures.covered}
        of={figures.cells}
        meter={figures.cells ? figures.covered / figures.cells : 0}
        href="/workspace/booking"
      />
      <Figure
        label="No link"
        value={figures.noLink}
        caption="cells"
        tone={figures.noLink ? "danger" : "default"}
        href="/workspace/booking?show=problems"
      />
      <Figure
        label="Broken"
        value={figures.broken}
        caption="cells"
        tone={figures.broken ? "danger" : "default"}
        href="/workspace/booking?show=problems"
      />
      <Figure label="Unsorted" value={figures.unsorted} caption="event types" href="/workspace/booking/inbox" />
    </div>
  );
}

/** Closer links' figures: how many active phone closers are ready and in the portal. */
function CloserLinkFigures() {
  const data = useQuery(api.bookingSetup.closerLinks.listCloserLinks, {});
  if (!data) return <div className="h-[62px]" aria-hidden />;
  const total = data.closers.length;
  const ready = data.closers.filter((closer) => closer.status === "ready").length;
  const inPortal = data.closers.filter((closer) => closer.inPortal).length;
  return (
    <div className="flex flex-wrap">
      <Figure label="Ready" value={ready} of={total} meter={total ? ready / total : 0} />
      <Figure
        label="Needs work"
        value={total - ready}
        caption="phone closers"
        tone={total - ready ? "warning" : "default"}
      />
      <Figure label="In portal" value={inPortal} caption="phone closers" />
    </div>
  );
}

function PortalStatus() {
  const { canIssue } = useBookingView();
  const portal = useQuery(api.linkPortal.configQueries.getPortalConfigForSettings, {});
  if (portal === undefined) return <div className="w-[170px]" aria-hidden />;
  const live = portal?.isEnabled === true && canIssue;
  return (
    <div className="flex flex-col items-end gap-[5px] pl-1.5">
      <Link
        href="/workspace/booking/portal"
        className="inline-flex h-8 items-center gap-2 rounded-[7px] border border-board-foreground/15 bg-board-raised px-3 text-[13px] font-medium text-board-foreground outline-none hover:bg-board-foreground/10 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className={cn("size-1.5 rounded-full", live ? "bg-primary" : "bg-board-muted")} aria-hidden />
        {!canIssue ? "Portal preview" : live ? "Portal is live" : portal ? "Portal is off" : "No portal yet"}
      </Link>
      <span className="text-[12px] whitespace-nowrap text-board-muted">
        {!canIssue ? "Calendly copies are unavailable" : live ? "Changes reach DM closers right away" : "DM closers can’t copy links"}
      </span>
    </div>
  );
}

function useEnsureCoverage(migrated: boolean | undefined) {
  const ensureCoverage = useMutation(api.bookingSetup.mutations.ensureCoverage);
  const started = useRef(false);
  useEffect(() => {
    if (migrated !== false || started.current) return;
    started.current = true;
    const run = () => {
      ensureCoverage({}).catch((error: unknown) => {
        reportClientError(error, { flow: "booking_setup_ensure_coverage" });
        toast.error(getErrorMessage(error, "Couldn't move this workspace to the new booking layout."), {
          duration: Infinity,
          action: { label: "Try again", onClick: run },
        });
      });
    };
    run();
  }, [ensureCoverage, migrated]);
}
