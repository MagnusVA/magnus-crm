"use client";

import { useState, type ReactNode, type Ref } from "react";
import dynamic from "next/dynamic";
import { ExternalLinkIcon } from "lucide-react";
import { KeyHint } from "@/app/workspace/booking/_components/event-types/key-hint";
import { QuietButton } from "@/app/workspace/booking/inbox/_components/inbox-card";
import { plural } from "@/app/workspace/team/_components/team-ui";
import { StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  bookingGap,
  clock,
  daysLeft,
  type DeskEvidence,
  type DeskRow,
  type NextAction,
  type Choice,
} from "@/lib/fathom-desk";
import { meetingStatusConfig } from "@/lib/status-config";
import { cn } from "@/lib/utils";
import { WhoSpoke } from "./who-spoke";

// Markdown is a large chunk: it loads when someone opens the summary.
const RecordingSummary = dynamic(() =>
  import("@/components/fathom/recording-summary").then((module) => module.RecordingSummary),
);

const recordedFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const FIGURE = "font-condensed text-[15px] leading-none tabular-nums";

const EVIDENCE = "min-w-0 px-4 @2xl/card:px-5 @3xl/card:border-r @3xl/card:border-border";

/** "Tue, Nov 24, 2:00 PM": when a recording or a booking was. */
export const recordedText = (at: number) => recordedFormat.format(at);

type DeskCardProps = {
  ref?: Ref<HTMLElement>;
  row: DeskRow;
  now: number;
  /** Admins see several closers' recordings. */
  showCloser: boolean;
  evidence: DeskEvidence | undefined;
  evidenceError: string | undefined;
  action: NextAction | null;
  choices: Choice[];
  /** The meeting they picked, when someone else is on the recording too. */
  asked: Choice | null;
  onAllOfIt: () => void;
  busy: boolean;
  error: string | undefined;
  onReload: () => void;
  onPrimary: () => void;
  onChoose: (meeting: Choice) => void;
  onSaveAnyway: () => void;
  onSetTimes: () => void;
  onSearch: () => void;
  onNotSales: () => void;
  onLater: () => void;
  onUndo: () => void;
  canUndo: boolean;
  help: ReactNode;
};

/**
 * One recording waiting for a person: what was said and by whom on the left,
 * the one question about it and its answers on the right.
 */
export function DeskCard({ ref, ...props }: DeskCardProps) {
  const { row, evidence, action } = props;
  const days = daysLeft(row, props.now);
  return (
    <article
      ref={ref}
      aria-labelledby="desk-card-title"
      className="@container/card min-w-0 overflow-hidden rounded-xl border border-border bg-card"
    >
      <header className="flex flex-wrap items-start gap-x-4 gap-y-1.5 border-b border-border px-4 py-3 @2xl/card:px-5">
        <div className="min-w-0 flex-1 basis-64">
          <h2 id="desk-card-title" tabIndex={-1} className="text-xl leading-tight font-semibold text-balance outline-none">
            {props.asked ? (
              <>
                Is all of it <span translate="no">{props.asked.label}</span>&apos;s call?
              </>
            ) : (
              title(row, evidence, action)
            )}
          </h2>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-[13px] text-muted-foreground">
            <span className={cn(FIGURE, "text-foreground")}>{recordedText(row.recordedAt)}</span>·
            <span>
              <span className={FIGURE}>{Math.round(row.minutes)}</span> min
            </span>
            {props.showCloser && row.recorder ? (
              <>
                · <span translate="no">{row.recorder.name}</span>
              </>
            ) : null}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {days !== null ? (
            <StatusWord tone="warning">
              {days === 0 ? "Transcript goes today" : `Transcript goes in ${plural(days, "day")}`}
            </StatusWord>
          ) : null}
          {evidence?.url ? (
            <Button asChild variant="outline" size="sm">
              <a href={evidence.url} target="_blank" rel="noreferrer">
                Watch
                <ExternalLinkIcon data-icon="inline-end" aria-hidden="true" />
              </a>
            </Button>
          ) : null}
        </div>
      </header>

      {/* Narrow: who spoke, the answers, then the words. Wide: the answers stand beside both. */}
      <div className="grid @3xl/card:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] @3xl/card:grid-rows-[auto_1fr]">
        <section aria-label="Who spoke" className={cn(EVIDENCE, "pt-4 pb-4 @3xl/card:pb-0")}>
          {evidence ? (
            evidence.transcript === "ready" ? (
              <WhoSpoke evidence={evidence} />
            ) : (
              <p className="text-sm text-muted-foreground">
                There&apos;s no transcript to read. {evidence.url ? "The video is still on Fathom." : null}
              </p>
            )
          ) : props.evidenceError ? (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="min-w-0 flex-1 text-sm text-danger-ink">
                {props.evidenceError}
              </p>
              <Button size="sm" variant="outline" onClick={props.onReload}>
                Try again
              </Button>
            </div>
          ) : (
            <div role="status" aria-label="Loading who spoke" className="flex flex-col gap-3">
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
              <Skeleton className="h-3 w-full" />
            </div>
          )}
        </section>
        <section
          aria-label="Decide"
          className="flex min-w-0 flex-col gap-3 border-y border-border bg-background/60 px-4 py-4 @2xl/card:px-5 @3xl/card:col-start-2 @3xl/card:row-span-2 @3xl/card:row-start-1 @3xl/card:border-y-0"
        >
          <Decision {...props} />
        </section>
        <section aria-label="What was said" className={cn(EVIDENCE, "flex flex-col gap-4 py-4")}>
          {evidence ? <Said evidence={evidence} /> : <Skeleton className="h-24 w-full" />}
        </section>
      </div>
    </article>
  );
}

function title(row: DeskRow, evidence: DeskEvidence | undefined, action: NextAction | null): ReactNode {
  if (evidence && action) {
    const name = (text: string) => <span translate="no">{text}</span>;
    if (action.kind === "save_split")
      return evidence.calls.length === 1 ? <>Is this {name(evidence.calls[0].label)}&apos;s call?</> : "Are these the right calls?";
    if (action.kind === "add_call") return "Is there another call on here?";
    if (action.kind === "assign") return <>Is this {name(action.meeting.label)}&apos;s call?</>;
  }
  const guests = evidence?.speakers.filter((speaker) => speaker.guest) ?? [];
  if (action?.kind === "choose" && guests.length === 1 && guests[0].named)
    return (
      <>
        Who is <span translate="no">{guests[0].name}</span>?
      </>
    );
  if (row.group === "save_split") return "Are these the right calls?";
  if (row.group === "set_times" || action?.kind === "set_times") return "Where does each call start and end?";
  return row.group === "confirm_meeting" ? "Which meeting is this?" : "Who was this call with?";
}

function Lines({ lines }: { lines: DeskEvidence["opening"] }) {
  return (
    <ul className="flex flex-col gap-1 text-[13px] leading-[1.45]">
      {lines.map((line, index) => (
        <li key={index} className="break-words">
          <span className="font-condensed text-[14px] text-muted-foreground tabular-nums">{line.at.replace(/^00:/, "")}</span>{" "}
          <span className="font-medium" translate="no">
            {line.speaker}:
          </span>{" "}
          {line.text}
        </li>
      ))}
    </ul>
  );
}

function Said({ evidence }: { evidence: DeskEvidence }) {
  return (
    <>
      {evidence.calls.length === 0 && evidence.opening.length ? (
        <div>
          <h3 className="mb-1.5 text-[13px] font-semibold">How it starts</h3>
          <Lines lines={evidence.opening} />
        </div>
      ) : null}
      {evidence.calls.map((call) =>
        call.first.length ? (
          <div key={call.meetingId}>
            <h3 className="mb-1.5 text-[13px] font-semibold">
              <span translate="no">{call.label}</span>&apos;s call starts and ends with
            </h3>
            <Lines lines={[...call.first, ...call.last]} />
          </div>
        ) : null,
      )}
      {evidence.summary ? <Summary markdown={evidence.summary} /> : null}
    </>
  );
}

function Summary({ markdown }: { markdown: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex min-h-6 items-center text-[13px] font-semibold underline decoration-foreground/40 underline-offset-2 outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {open ? "Hide Fathom's summary" : "Show Fathom's summary"}
      </button>
      {open ? <RecordingSummary markdown={markdown} className="mt-2 max-h-72 overflow-y-auto" /> : null}
    </div>
  );
}

const PRIMARY = "h-9 max-w-full gap-2 px-3.5 font-semibold";

function Decision(props: Omit<DeskCardProps, "ref">) {
  const { row, evidence, action, busy, choices } = props;
  const readable = evidence?.transcript === "ready";
  const split = row.group === "save_split" || (evidence?.calls.length ?? 0) > 0;
  const ready = Boolean(evidence && action);

  return (
    <>
      {evidence?.calls.length ? (
        <ul className="overflow-hidden rounded-lg border border-border bg-card">
          {evidence.calls.map((call) => (
            <li key={call.meetingId} className="border-b border-border px-3 py-2 last:border-b-0">
              <p className="flex items-baseline gap-2">
                <span className="min-w-0 truncate font-semibold" translate="no">
                  {call.label}
                </span>
                <span className={cn(FIGURE, "ml-auto shrink-0 font-semibold")}>
                  {call.startMs === undefined || call.endMs === undefined
                    ? "no times yet"
                    : `${clock(call.startMs)}–${clock(call.endMs)}`}
                </span>
              </p>
              <p className="text-[13px] text-muted-foreground">
                Booked <span className="font-condensed text-[14px] tabular-nums">{recordedText(call.scheduledAt)}</span>
                {call.agreed ? (
                  call.speakers.length ? (
                    <>
                      {" "}
                      · <span translate="no">{call.speakers.join(", ")}</span> {call.speakers.length === 1 ? "speaks" : "speak"}
                    </>
                  ) : (
                    " · no guest speaks"
                  )
                ) : (
                  " · check these times"
                )}
              </p>
            </li>
          ))}
        </ul>
      ) : null}

      {action?.kind === "add_call" && evidence ? (
        <ul className="flex flex-col gap-1 text-sm text-warning-ink">
          {evidence.unclaimed.map((guest) => (
            <li key={guest.name}>
              <span translate="no">{guest.name}</span> also spoke, from{" "}
              <span className={FIGURE}>{clock(guest.startMs)}</span> to <span className={FIGURE}>{clock(guest.endMs)}</span>, and
              isn&apos;t on any of these calls.
            </li>
          ))}
          {evidence.booked.map((booking) => (
            <li key={booking.meetingId}>
              <span translate="no">{booking.label}</span> was booked at{" "}
              <span className={FIGURE}>{recordedText(booking.scheduledAt)}</span> and has no recording.
            </li>
          ))}
        </ul>
      ) : null}

      {!split && evidence ? (
        choices.length ? (
          <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="Meetings it could be">
            {choices.map((meeting, index) => (
              <li key={meeting.meetingId} className="border-b border-border last:border-b-0">
                <ChoiceRow
                  meeting={meeting}
                  hint={index + 1}
                  recordedAt={row.recordedAt}
                  disabled={busy || !ready}
                  onChoose={() => props.onChoose(meeting)}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {row.recorder ? <span translate="no">{row.recorder.name}</span> : "This closer"} had no call around then, and
            nobody by that name within a month.
          </p>
        )
      ) : null}

      {props.asked ? (
        <div role="status" className="flex flex-col gap-2 rounded-lg border border-foreground px-3 py-2.5">
          <p className="text-sm">Someone else may be on this recording too.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="gap-2 bg-card" disabled={busy} onClick={props.onAllOfIt} aria-keyshortcuts="Y">
              <KeyHint>Y</KeyHint>
              Yes, all of it
            </Button>
            {readable ? (
              <Button size="sm" variant="outline" className="gap-2 bg-card" disabled={busy} onClick={props.onSetTimes} aria-keyshortcuts="T">
                <KeyHint>T</KeyHint>
                No, set the times
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {props.asked ? null : (
        <div className="flex flex-wrap gap-2">
          {action && action.kind !== "choose" ? (
            <Button
              size="lg"
              className={PRIMARY}
              disabled={busy}
              onClick={props.onPrimary}
              aria-keyshortcuts="Enter"
              data-desk-primary=""
            >
              {busy ? <Spinner /> : <KeyHint tone="lime">↵</KeyHint>}
              <span className="truncate">{primaryLabel(action, evidence)}</span>
            </Button>
          ) : null}
          {action?.kind === "add_call" && evidence ? (
            <Button size="lg" variant="outline" className="h-9 max-w-full bg-card px-3.5" disabled={busy} onClick={props.onSaveAnyway}>
              No, save without it
            </Button>
          ) : null}
          {!split ? (
            <Button
              size="lg"
              variant="outline"
              className="h-9 gap-2 bg-card px-3.5"
              disabled={busy || !ready}
              onClick={props.onNotSales}
              aria-keyshortcuts="N"
            >
              <KeyHint>N</KeyHint>
              Not a sales call
            </Button>
          ) : null}
        </div>
      )}
      {action && !props.asked ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">{consequence(action)}</p>
      ) : null}
      {props.error ? (
        <p role="alert" className="text-sm text-danger-ink">
          {props.error}
        </p>
      ) : null}

      <div className="-mx-2 mt-auto flex flex-wrap items-center gap-0.5 border-t border-border pt-2">
        {!split ? (
          <QuietButton hint="M" onClick={props.onSearch} disabled={busy || !ready}>
            Another meeting…
          </QuietButton>
        ) : null}
        {readable && action?.kind !== "set_times" ? (
          <QuietButton hint="T" onClick={props.onSetTimes} disabled={busy}>
            {split ? "Change the times" : "It holds several calls"}
          </QuietButton>
        ) : null}
        <QuietButton hint="S" onClick={props.onLater} disabled={busy}>
          Later
        </QuietButton>
        <span className="flex-1" />
        <QuietButton hint="U" onClick={props.onUndo} disabled={busy || !props.canUndo}>
          Undo
        </QuietButton>
        {props.help}
      </div>
    </>
  );
}

function primaryLabel(action: NextAction, evidence: DeskEvidence | undefined): string {
  switch (action.kind) {
    case "save_split":
      return `Yes, save ${plural(evidence?.calls.length ?? 0, "call")}`;
    case "add_call":
      return "Yes, add it";
    case "set_times":
      return "Set the times";
    case "assign":
      return `Yes, it's ${action.meeting.label}`;
    case "choose":
      return "";
  }
}

function consequence(action: NextAction): string {
  switch (action.kind) {
    case "save_split":
      return "Each meeting gets only its own part of the transcript.";
    case "add_call":
      return "Without it, that part of the recording goes on no meeting.";
    case "set_times":
      return "Several calls are on here, so each meeting gets only its own part.";
    case "assign":
      return "The whole recording goes on this meeting.";
    case "choose":
      return "Pick the meeting it belongs to, or say it isn't a sales call. You can undo either.";
  }
}

const STATUS_TONE = { held: "ok", scheduled: "warning", canceled: "muted", no_show: "danger" } as const;

/** One booking it could be: who, how far from the recording's start, and what speaks for or against it. */
function ChoiceRow({
  meeting,
  hint,
  recordedAt,
  disabled,
  onChoose,
}: {
  meeting: Choice;
  hint: number;
  recordedAt: number;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled || meeting.taken}
      onClick={onChoose}
      aria-keyshortcuts={String(hint)}
      className="flex w-full items-center gap-2.5 px-3 py-2 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:hover:bg-transparent"
    >
      <KeyHint>{hint}</KeyHint>
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate font-semibold", meeting.taken && "text-muted-foreground")} translate="no">
          {meeting.label}
        </span>
        <span className="block truncate text-[13px] text-muted-foreground">
          <span className="font-condensed text-[14px] tabular-nums">{recordedText(meeting.scheduledAt)}</span> ·{" "}
          {bookingGap(meeting.scheduledAt, recordedAt)}
          {meeting.likeness ? (
            <span className="font-medium text-foreground">
              {meeting.likeness === "same" ? " · name matches" : " · part of the name matches"}
            </span>
          ) : null}
        </span>
      </span>
      <StatusWord tone={meeting.taken ? "muted" : STATUS_TONE[meeting.status]}>
        {meeting.taken
          ? "Has a recording"
          : // The recording is in the past, so a booking with no result yet is one nobody recorded.
            meetingStatusConfig[meeting.status === "scheduled" ? "not_recorded" : meeting.status].label}
      </StatusWord>
    </button>
  );
}
