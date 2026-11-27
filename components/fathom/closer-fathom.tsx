"use client";

import type { ReactNode } from "react";
import type { FunctionReturnType } from "convex/server";
import type { api } from "@/convex/_generated/api";
import type { Tone } from "@/app/workspace/settings/_components/settings-ui";
import { useNow } from "@/hooks/use-now";
import { cn } from "@/lib/utils";

// The pieces the Profile card, Settings → Fathom and the Integrations card
// share for per-closer Fathom (docs/reviews/fathom-closer-oauth.html).

export type FathomMine = FunctionReturnType<typeof api.fathom.closerConnections.mine>;
export type ConnectionView = NonNullable<FathomMine["connection"]>;
export type RateView = FunctionReturnType<typeof api.fathom.coverage.mine>["rate"];

export const FATHOM_SETTINGS_HREF = "/workspace/settings/fathom";
/** The connect route; Reconnect posts to the same one. */
export const FATHOM_START_PATH = "/api/fathom/start";

const FIVE_MINUTES = 5 * 60_000;

/**
 * The `now` the recording rate queries take: rounded down to 5 minutes so the
 * query stays cached, re-read every few minutes so the window rolls over.
 */
export function useCoverageNow(): number {
  const now = useNow(3 * 60_000);
  return Math.floor(now / FIVE_MINUTES) * FIVE_MINUTES;
}

export const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
export const dayTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

/** "Today · 11:42 AM", "Yesterday · 3:10 PM", else "Nov 20 · 3:10 PM". */
export function whenText(at: number, now: number): string {
  if (sameDay(at, now)) return `Today · ${timeFormat.format(at)}`;
  if (sameDay(at, now - 86_400_000)) return `Yesterday · ${timeFormat.format(at)}`;
  return `${dayFormat.format(at)} · ${timeFormat.format(at)}`;
}

/** "Today", "Yesterday", else "Nov 20": the table's short form. */
export function dayText(at: number, now: number): string {
  if (sameDay(at, now)) return "Today";
  if (sameDay(at, now - 86_400_000)) return "Yesterday";
  return dayFormat.format(at);
}

/** Whether the closer's connection is switched on (connected, or connected and waiting on a login). */
export function isConnected(connection: ConnectionView | null): connection is ConnectionView {
  return connection?.status === "active";
}

/** A login waiting for an admin's approval that the admin can still approve. */
export function waitingCandidate(connection: ConnectionView | null) {
  return connection?.status === "active" && connection.candidate && !connection.candidateBlockedReason
    ? connection.candidate
    : null;
}

/** One status word for a closer's Fathom. Not connected is owed: amber. */
export function connectionState(connection: ConnectionView | null): { word: string; tone: Tone } {
  switch (connection?.status) {
    case "active":
      return { word: "Connected", tone: "ok" };
    case "needs_reconnect":
      return { word: "Needs reconnect", tone: "warning" };
    case "disconnecting":
      return { word: "Disconnecting", tone: "muted" };
    default:
      return { word: "Not connected", tone: "warning" };
  }
}

/** Amber under 80% once there are at least 3 held calls, unless the number is provisional or partial. */
export function rateIsLow(rate: RateView) {
  return !rate.provisional && !rate.partial && rate.held >= 3 && rate.recorded / rate.held < 0.8;
}

function ratePercent(rate: RateView) {
  return rate.held ? Math.round((rate.recorded / rate.held) * 100) : 0;
}

/** "11 of 12 · 92%", "—" with no held calls; provisional and partial said in words. */
export function RateFigure({ rate, figureClass }: { rate: RateView; figureClass: string }) {
  const notes = [rate.provisional ? "provisional" : null, rate.partial ? "partial" : null].filter(Boolean);
  if (!rate.held) {
    return (
      <span>
        <span className={cn(figureClass, "text-muted-foreground")}>—</span>{" "}
        <span className="text-[13px] text-muted-foreground">
          no held calls{notes.length ? ` · ${notes.join(" · ")}` : ""}
        </span>
      </span>
    );
  }
  return (
    <span className={cn(rateIsLow(rate) && "text-warning-ink")}>
      <span className={figureClass}>
        {rate.recorded} of {rate.held} · {ratePercent(rate)}%
      </span>
      {notes.length ? <span className="text-[13px] text-muted-foreground"> · {notes.join(" · ")}</span> : null}
    </span>
  );
}

/** The rate's thin bar under the figure in the closers table. */
export function RateBar({ rate }: { rate: RateView }) {
  if (!rate.held) return null;
  return (
    <span className="mt-1 block h-1 w-full max-w-28 overflow-hidden rounded-full bg-muted" aria-hidden="true">
      <span
        className={cn(
          "block h-full rounded-full",
          rate.provisional ? "bg-muted-foreground/50" : rateIsLow(rate) ? "bg-warning" : "bg-foreground",
        )}
        style={{ width: `${ratePercent(rate)}%` }}
      />
    </span>
  );
}

export type ChipTone = "warn" | "bad" | "info";

const CHIP_TONE: Record<ChipTone, string> = {
  warn: "bg-warning-surface text-warning-ink",
  bad: "bg-destructive/10 text-danger-ink",
  info: "border border-border bg-card text-muted-foreground",
};

/** A condensed signal chip: what explains a closer's rate or status. */
export function SignalChip({ tone, children }: { tone: ChipTone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 max-w-full items-center truncate rounded-[4px] px-1.5 font-condensed text-[11px] font-bold tracking-[0.1em] whitespace-nowrap uppercase",
        CHIP_TONE[tone],
      )}
    >
      {children}
    </span>
  );
}
