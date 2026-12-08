"use client";

import { useState, type ReactNode, type Ref } from "react";
import dynamic from "next/dynamic";
import { ExternalLinkIcon } from "lucide-react";
import { KeyHint } from "@/app/workspace/booking/_components/event-types/key-hint";
import { QuietButton } from "@/app/workspace/booking/inbox/_components/inbox-card";
import { LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  bookingGap,
  clock,
  daysLeft,
  peopleText,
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
  /** "Not a sales call" on a recording with calls: the question naming what comes off. */
  dismissing: boolean;
  onDismissingChange: (open: boolean) => void;
  onDismiss: () => void;
  onLater: () => void;
  /** It is hidden by "Later": the button brings it back. */
  isLater: boolean;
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
              props.asked.secondGuest ? (
                "One call with several people?"
              ) : (
                <>
                  Is all of it <span translate="no">{props.asked.label}</span>&apos;s call?
                </>
              )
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
  const name = (text: string) => <span translate="no">{text}</span>;
  if (row.withdraw) return <>Was this {name(row.withdraw.meeting)}&apos;s call?</>;
  if (evidence && action) {
    if (action.kind === "add_suggested") return <>Is there a call with {name(action.hint.label)} on here?</>;
    if (action.kind === "confirm") return <>Is this {name(action.meeting.label)}&apos;s call?</>;
    if (evidence.calls.length && evidence.transcript !== "ready") return "Which meeting is this recording?";
    if (action.kind === "save_split")
      return evidence.calls.length === 1 ? <>Is this {name(evidence.calls[0].label)}&apos;s call?</> : "Are these the right calls?";
    if (action.kind === "add_call") return "Is there another call on here?";
    if (action.kind === "assign") return <>Is this {name(action.meeting.label)}&apos;s call?</>;
  }
  const guests = evidence?.speakers.filter((speaker) => speaker.guest) ?? [];
  if (action?.kind === "find" && guests.length === 1 && guests[0].named)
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

const CONFLICT_TEXT: Record<NonNullable<DeskEvidence["confirm"]>["conflicts"][number], string> = {
  taken: "This booking already has another recording.",
  refused: "Someone took this booking off this recording before.",
  several: "Someone else may be on this recording too.",
  other_name: "The name on the call isn't the booked name.",
  other_booking: "Another booking at that time was canceled or missed.",
};

/** The caller and the booking side by side, so a person confirms what time alone suggests. */
function ConfirmPair({ confirm, recordedAt }: { confirm: NonNullable<DeskEvidence["confirm"]>; recordedAt: number }) {
  const conflicts = confirm.conflicts.map((item) =>
    item === "several" && confirm.secondGuest ? "Someone else spoke too, and nothing ties them to this booking." : CONFLICT_TEXT[item],
  );
  return (
    <div className="flex flex-col gap-2">
      <dl className="grid overflow-hidden rounded-lg border border-border bg-card @sm/card:grid-cols-2">
        <div className="min-w-0 border-b border-border px-3 py-2 @sm/card:border-r @sm/card:border-b-0">
          <dt className={LABEL}>On the call</dt>
          <dd className="mt-1">
            {confirm.caller ? (
              <>
                <span className="block truncate font-semibold" translate="no">
                  {confirm.caller.name}
                </span>
                <span className="block text-[13px] text-muted-foreground">
                  From <span className={FIGURE}>{clock(confirm.caller.firstMs)}</span> · {plural(confirm.caller.words, "word")}
                  {confirm.guests > 1 ? ` · ${plural(confirm.guests - 1, "other guest")}` : null}
                </span>
              </>
            ) : (
              <span className="block text-sm text-muted-foreground">No guest spoke</span>
            )}
          </dd>
        </div>
        <div className="min-w-0 px-3 py-2">
          <dt className={LABEL}>Booked then</dt>
          <dd className="mt-1">
            <span className="flex items-baseline gap-2">
              <span className="min-w-0 truncate font-semibold" translate="no">
                {confirm.label}
              </span>
              <span className="ml-auto shrink-0">
                <StatusWord tone={STATUS_TONE[confirm.status]}>
                  {meetingStatusConfig[confirm.status === "scheduled" ? "not_recorded" : confirm.status].label}
                </StatusWord>
              </span>
            </span>
            <span className="block text-[13px] text-muted-foreground">
              <span className={FIGURE}>{recordedText(confirm.scheduledAt)}</span> · {bookingGap(confirm.scheduledAt, recordedAt)}
            </span>
          </dd>
        </div>
      </dl>
      {conflicts.length ? (
        <ul className="flex flex-col gap-0.5 text-[13px] text-warning-ink" aria-label="Before you confirm">
          {conflicts.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Decision(props: Omit<DeskCardProps, "ref">) {
  const { row, evidence, action, busy, choices } = props;
  const readable = evidence?.transcript === "ready";
  const calls = evidence?.calls ?? [];
  // Its calls are on their meetings and their times can still be checked.
  const split = row.group === "save_split" || (calls.length > 0 && readable);
  const ready = Boolean(evidence && action);
  const confirm = evidence && calls.length === 0 ? evidence.confirm : undefined;

  return (
    <>
      {row.withdraw ? (
        <p className="text-sm">
          Magnus put the whole recording on <span translate="no">{row.withdraw.meeting}</span>&apos;s meeting on its own.
          Check who spoke before you keep it.
        </p>
      ) : null}

      {calls.length ? (
        <ul className="overflow-hidden rounded-lg border border-border bg-card" aria-label="Its calls">
          {calls.map((call) => (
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
                {!readable ? (
                  " · no transcript to check"
                ) : call.agreed ? (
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

      {action?.kind === "add_suggested" ? (
        <p className="text-sm">
          <span translate="no">{action.hint.speaker}</span> spoke and is on none of these calls. The name is like{" "}
          <span translate="no">{action.hint.label}</span>&apos;s, booked at{" "}
          <span className={FIGURE}>{recordedText(action.hint.scheduledAt)}</span>.
        </p>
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

      {confirm ? <ConfirmPair confirm={confirm} recordedAt={row.recordedAt} /> : null}

      {!split && !row.withdraw && evidence ? (
        choices.length ? (
          <div>
            {confirm ? <p className={cn(LABEL, "mb-1.5")}>Or another booking</p> : null}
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
          </div>
        ) : confirm ? null : (
          <p className="text-sm text-muted-foreground">
            {row.recorder ? <span translate="no">{row.recorder.name}</span> : "This closer"} had no call around then, and
            nobody by that name within a month.
          </p>
        )
      ) : null}

      {props.asked ? (
        <div role="status" className="flex flex-col gap-2 rounded-lg border border-foreground px-3 py-2.5">
          <p className="text-sm">
            {props.asked.secondGuest ? (
              <>
                Another guest spoke, and nothing ties them to <span translate="no">{props.asked.label}</span>&apos;s booking.
                Was it one call with all of them?
              </>
            ) : (
              "Someone else may be on this recording too."
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" className="gap-2 bg-card" disabled={busy} onClick={props.onAllOfIt} aria-keyshortcuts="Y">
              <KeyHint>Y</KeyHint>
              {props.asked.secondGuest ? "Yes, one call" : "Yes, all of it"}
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
          <Button
            size="lg"
            className={PRIMARY}
            disabled={busy || !action}
            onClick={props.onPrimary}
            aria-keyshortcuts="Enter"
            data-desk-primary=""
          >
            {busy ? <Spinner /> : <KeyHint tone="lime">↵</KeyHint>}
            <span className="truncate">{action ? primaryLabel(action, evidence) : "Loading…"}</span>
          </Button>
          {action?.kind === "add_call" && evidence ? (
            <Button size="lg" variant="outline" className="h-9 max-w-full bg-card px-3.5" disabled={busy} onClick={props.onSaveAnyway}>
              No, save without it
            </Button>
          ) : null}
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
        </div>
      )}
      {action && !props.asked ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">{consequence(action, evidence)}</p>
      ) : null}
      {props.error ? (
        <p role="alert" className="text-sm text-danger-ink">
          {props.error}
        </p>
      ) : null}

      <div className="-mx-2 mt-auto flex flex-wrap items-center gap-0.5 border-t border-border pt-2">
        {!split && action?.kind !== "find" ? (
          <QuietButton hint="M" onClick={props.onSearch} disabled={busy || !ready}>
            Another meeting…
          </QuietButton>
        ) : null}
        {readable && action?.kind !== "set_times" ? (
          <QuietButton hint="T" onClick={props.onSetTimes} disabled={busy}>
            {split ? "Change the times" : "It holds several calls"}
          </QuietButton>
        ) : null}
        <QuietButton hint="S" onClick={props.onLater} disabled={busy} pressed={props.isLater}>
          {props.isLater ? "Back in the queue" : "Later"}
        </QuietButton>
        <span className="flex-1" />
        <QuietButton hint="U" onClick={props.onUndo} disabled={busy || !props.canUndo}>
          Undo
        </QuietButton>
        {props.help}
      </div>

      <AlertDialog open={props.dismissing} onOpenChange={props.onDismissingChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Not a sales call?</AlertDialogTitle>
            <AlertDialogDescription>
              {calls.length === 1 ? "Its call comes off " : `Its ${calls.length} calls come off `}
              <span translate="no">{peopleText(calls.map((call) => `${call.label}'s meeting`))}</span>, and what Magnus read
              from {calls.length === 1 ? "it" : "them"} is withdrawn. You can undo this.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={props.onDismiss}>
              {calls.length === 1 ? "Take it off" : "Take them off"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function primaryLabel(action: NextAction, evidence: DeskEvidence | undefined): string {
  switch (action.kind) {
    case "save_split":
      return `Yes, save ${plural(evidence?.calls.length ?? 0, "call")}`;
    case "add_call":
      return "Yes, add it";
    case "add_suggested":
      return `Add ${action.hint.label}'s call`;
    case "set_times":
      return "Set the times";
    case "assign":
      return `Yes, it's ${action.meeting.label}`;
    case "confirm":
      return "Confirm";
    case "withdraw":
      return "Not this call";
    case "find":
      return "Find the meeting";
  }
}

function consequence(action: NextAction, evidence: DeskEvidence | undefined): string {
  switch (action.kind) {
    case "save_split":
      return "Each meeting gets only its own part of the transcript.";
    case "add_call":
      return "Without it, that part of the recording goes on no meeting.";
    case "add_suggested":
      return "It becomes one more call on this recording. You check its times next.";
    case "set_times":
      return "Several calls are on here, so each meeting gets only its own part.";
    case "assign":
      return "The whole recording goes on this meeting.";
    case "confirm":
      return "Only the time points to this booking. The whole recording goes on it once you confirm.";
    case "withdraw":
      return "It comes off that meeting and waits here for the right one.";
    case "find":
      return evidence?.calls.length
        ? "There is no transcript to split it, so it can only go whole on one meeting."
        : "Pick the meeting it belongs to, or say it isn't a sales call. You can undo either.";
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
