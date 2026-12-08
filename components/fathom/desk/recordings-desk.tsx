"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useAction, useMutation, usePaginatedQuery, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { KeyHint } from "@/app/workspace/booking/_components/event-types/key-hint";
import { riseIn } from "@/app/workspace/booking/inbox/_components/fly-away";
import { PageBand } from "@/app/workspace/_components/page-band";
import { BandFigure, BandFigures } from "@/app/workspace/team/_components/band/band-figure";
import { CARD, plural } from "@/app/workspace/team/_components/team-ui";
import { useRole } from "@/components/auth/role-context";
import type { SplitOutcome, SplitSeed } from "@/components/fathom/split-recording-dialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useNow } from "@/hooks/use-now";
import { usePageTitle } from "@/hooks/use-page-title";
import { getErrorMessage } from "@/lib/errors";
import {
  daysLeft,
  deskOrder,
  laterKey,
  nextAction,
  parseLater,
  type DeskGroup,
  type DeskRow,
  type Choice,
  type DeskEvidence,
  type SplitHint,
} from "@/lib/fathom-desk";
import { cn } from "@/lib/utils";
import { DeskCard } from "./desk-card";
import { DeskQueue, DoneNow, GROUPS, rowName, SetAside, type Done, type SetAsideRow } from "./desk-queue";
import { DESK_ROOT, RecordingsDeskSkeleton } from "./recordings-desk-skeleton";
import { useEvidence } from "./use-evidence";
import { useRowLabels, type RowLabel } from "./use-row-labels";

const SplitDialog = dynamic(() => import("@/components/fathom/split-recording-dialog"));
const MeetingSearch = dynamic(() => import("./meeting-search"));

const PAGE = 100;
/** A key pressed for the last recording mustn't answer the next one. */
const SETTLE_MS = 400;

/** Every row of a lane: the order needs them all, so the oldest is never left on a later page. */
function useLane(lane: "split" | "unmatched") {
  const { results, status, loadMore } = usePaginatedQuery(api.fathom.desk.list, { lane }, { initialNumItems: PAGE });
  useEffect(() => {
    if (status === "CanLoadMore") loadMore(PAGE);
  }, [status, loadMore]);
  return { rows: results, loaded: status === "Exhausted" };
}

type Entry = Done & { row: DeskRow };
/** `shown`: the linked calls the card had on screen, which a decision about the whole recording takes off. */
type Editing = { row: DeskRow; seeds?: SplitSeed[]; shown?: DeskEvidence["calls"] };

/**
 * The recordings waiting for a person, one open at a time with who spoke
 * already on screen. A closer works through their own, an admin everyone's.
 */
export function RecordingsDesk() {
  usePageTitle("Recordings");
  const split = useLane("split");
  const unmatched = useLane("unmatched");
  const aside = useQuery(api.fathom.desk.setAside);
  const [ready, setReady] = useState(false);
  if (!ready && split.loaded && unmatched.loaded && aside) setReady(true);
  const rows = useMemo(() => [...split.rows, ...unmatched.rows].sort(deskOrder), [split.rows, unmatched.rows]);
  if (!ready || !aside) return <RecordingsDeskSkeleton />;
  return <Desk key={aside.viewerKey} rows={rows} aside={aside} />;
}

/** What browser storage holds, or nothing when it can't be read. */
function readLater(viewerKey: string): ReadonlySet<string> {
  try {
    return new Set(parseLater(window.localStorage.getItem(laterKey(viewerKey))));
  } catch {
    return new Set();
  }
}
function writeLater(viewerKey: string, ids: ReadonlySet<string>) {
  try {
    window.localStorage.setItem(laterKey(viewerKey), JSON.stringify([...ids]));
  } catch {
    // Private windows and full storage: "Later" lasts for this visit only.
  }
}

type Aside = { viewerKey: string; rows: SetAsideRow[]; capped: boolean };

function Desk({ rows, aside }: { rows: DeskRow[]; aside: Aside }) {
  const { isAdmin } = useRole();
  const now = useNow();
  const params = useSearchParams();
  const [tab, setTab] = useState<DeskGroup | "all">("all");

  // Decided here and still on its way out of the list, as the list last showed it.
  const [decided, setDecided] = useState<ReadonlyMap<string, number>>(new Map());
  const waiting = rows.filter((row) => decided.get(row.recordingId) !== row.partsRevision);
  const closers = closerCounts(waiting);
  // A closer with nothing left hands over to the rest, as a finished group does.
  const closer = closers.find((item) => item.userId === params.get("closer"))?.userId ?? "all";
  const mine = waiting.filter((row) => closer === "all" || row.recorder?.userId === closer);
  const count = (group: DeskGroup) => mine.filter((row) => row.group === group).length;
  // A finished group hands over to the rest.
  const shown = tab === "all" || count(tab) === 0 ? "all" : tab;

  // Put off with "Later": out of the list until shown again, remembered in this browser.
  const [later, setLaterState] = useState<ReadonlySet<string>>(() =>
    typeof window === "undefined" ? new Set() : readLater(aside.viewerKey),
  );
  const [showHidden, setShowHidden] = useState(false);
  function setLater(update: (all: ReadonlySet<string>) => ReadonlySet<string>) {
    const waitingIds = new Set<string>(rows.map((item) => item.recordingId));
    // Only rows still waiting are kept, so the stored list doesn't grow.
    const next = new Set([...update(later)].filter((id) => waitingIds.has(id)));
    setLaterState(next);
    writeLater(aside.viewerKey, next);
  }
  const listed = mine.filter((row) => shown === "all" || row.group === shown);
  const hiddenCount = listed.filter((row) => later.has(row.recordingId)).length;
  const ordered = [
    ...listed.filter((row) => !later.has(row.recordingId)),
    ...(showHidden ? listed.filter((row) => later.has(row.recordingId)) : []),
  ];
  const [openId, setOpenId] = useState<string | null>(null);
  // Put back with Undo: it opens again once the list has it.
  const [returning, setReturning] = useState<string | null>(null);
  if (returning && ordered.some((item) => item.recordingId === returning)) {
    setOpenId(returning);
    setReturning(null);
  }
  const at = Math.max(0, ordered.findIndex((row) => row.recordingId === openId));
  const row = ordered[at] ?? null;
  if (row && openId !== row.recordingId) setOpenId(row.recordingId);

  const { evidence, error: evidenceError, reload } = useEvidence(row, ordered[at + 1] ?? ordered[0] ?? null);
  const action = evidence && row ? nextAction(evidence, row) : null;

  // Who spoke on the rows in view, read as they come into view. The open one is named from its evidence.
  const [visible, setVisible] = useState<string[]>([]);
  const read = useRowLabels(visible);
  const labels = row && evidence && !read.has(row.recordingId) ? new Map(read).set(row.recordingId, labelOf(evidence)) : read;
  const nameOf = (item: DeskRow) => rowName(item, labels.get(item.recordingId), isAdmin);

  const [searching, setSearching] = useState(false);
  // A meeting picked for a recording with someone else on it too: is all of it theirs?
  // The question is about the recording as it was then: a change takes it back.
  const [asking, setAsking] = useState<{ id: string; revision: number; meeting: Choice } | null>(null);
  const asked = asking && asking.id === row?.recordingId && asking.revision === row.partsRevision ? asking.meeting : null;
  const [editing, setEditing] = useState<Editing | null>(null);
  // "Not a sales call" on a recording with calls asks first, naming what comes off.
  const [dismissing, setDismissing] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ id: string; text: string }>();
  const [done, setDone] = useState<Entry[]>([]);
  const cardRef = useRef<HTMLElement>(null);
  const shownAt = useRef(0);

  const attach = useMutation(api.fathom.recordings.attach);
  const reopen = useMutation(api.fathom.desk.reopen);
  const withdraw = useMutation(api.fathom.withdraw.withdraw);
  const saveSplit = useAction(api.fathom.review.saveSplit);

  // Every booking around it, once someone looks past the likely ones.
  const bookings = useQuery(
    api.fathom.recordings.assignmentMeetings,
    row && searching
      ? { recordedAt: row.recordedAt, ...(row.recorder ? { userId: row.recorder.userId } : {}) }
      : "skip",
  );
  const choices = evidence?.choices ?? [];

  const rowId = row?.recordingId;
  const firstShown = useRef(true);
  useEffect(() => {
    shownAt.current = performance.now();
    if (firstShown.current) {
      firstShown.current = false;
      return;
    }
    riseIn(cardRef.current);
    const heading = cardRef.current?.querySelector<HTMLElement>("#desk-card-title");
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "nearest" });
  }, [rowId]);

  function settle(decision: DeskRow, what: string, back: Done["back"]) {
    setDone((all) => [
      // Named as the card showed it, so the list keeps the label it had.
      { id: `${decision.recordingId}:${decision.partsRevision}`, who: nameOf(decision), what, back, row: decision },
      ...all,
    ]);
    setDecided((all) => new Map(all).set(decision.recordingId, decision.partsRevision));
    setLater((all) => without(all, decision.recordingId));
    setSearching(false);
    const next = ordered[at + 1] ?? ordered[at - 1];
    setOpenId(next?.recordingId ?? null);
  }

  /** Runs one decision on the open recording. It moves on only once the server has saved it. */
  async function decide(run: () => Promise<unknown>, what: string, back: Done["back"]) {
    if (!row || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await run();
      settle(row, what, back);
    } catch (cause) {
      setSearching(false);
      setError({ id: row.recordingId, text: getErrorMessage(cause, "Couldn't save that. Try again.") });
      // It may have changed since: show it as it is now.
      reload();
    } finally {
      setBusy(false);
    }
  }

  /**
   * Puts the whole recording on a meeting, once it is known to be one call or
   * the person says so. The booking's status and person go with it, as the
   * card showed them: a booking that changed since is refused.
   */
  function assign(meeting: Choice, allOfIt = false) {
    if (!row || !evidence) return;
    setSearching(false);
    if (meeting.severalCalls && !allOfIt) {
      setAsking({ id: row.recordingId, revision: row.partsRevision, meeting });
      return;
    }
    // A recording that already has calls only goes on one meeting whole.
    const whole = allOfIt || evidence.calls.length > 0;
    void decide(
      () =>
        attach({
          recordingId: row.recordingId,
          meetingId: meeting.meetingId,
          expectedRevision: evidence.partsRevision,
          expectedMeeting: { status: meeting.status, ...(meeting.leadId ? { leadId: meeting.leadId } : {}) },
          ...(whole ? { wholeRecording: true } : {}),
        }),
      `Goes on ${meeting.label}'s meeting`,
      // Undo puts back a recording that had no calls; one that had them changes from its meeting.
      evidence.calls.length ? "none" : "undo",
    );
  }

  function notSales() {
    if (!row || !evidence) return;
    if (evidence.calls.length) {
      setDismissing(true);
      return;
    }
    void decide(
      () => attach({ recordingId: row.recordingId, notASalesCall: true, expectedRevision: evidence.partsRevision }),
      "Not a sales call",
      "undo",
    );
  }

  /** Takes every call off its meeting, with what was read from them, after the person said yes. */
  function dismissCalls() {
    if (!row || !evidence) return;
    setDismissing(false);
    const count = evidence.calls.length;
    void decide(
      () => attach({ recordingId: row.recordingId, notASalesCall: true, expectedRevision: evidence.partsRevision }),
      `Not a sales call. ${count === 1 ? "Its call came" : `Its ${count} calls came`} off.`,
      "undo",
    );
  }

  /** "Not this call": takes back the meeting Magnus chose alone. */
  function withdrawLink() {
    if (!row?.withdraw) return;
    const { meeting, expectedRevision } = row.withdraw;
    void decide(
      () => withdraw({ recordingId: row.recordingId, expectedRevision }),
      `Taken off ${meeting}'s meeting`,
      "none",
    );
  }

  /** Adds the suggested booking as one more call. The card stays open: its times come next. */
  async function addSuggested(hint: SplitHint) {
    if (!row || !evidence || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await attach({ recordingId: row.recordingId, meetingId: hint.meetingId, expectedRevision: evidence.partsRevision });
      toast.success(`${hint.label}'s call is added. Check its times next.`);
    } catch (cause) {
      setError({ id: row.recordingId, text: getErrorMessage(cause, "Couldn't add that call. Try again.") });
      reload();
    } finally {
      setBusy(false);
    }
  }

  function saveCalls() {
    if (!row || !evidence) return;
    void decide(
      () =>
        saveSplit({
          recordingId: row.recordingId,
          expectedRevision: evidence.partsRevision,
          reviewToken: evidence.reviewToken,
          calls: evidence.calls.map((call) => ({
            meetingId: call.meetingId,
            startMs: call.startMs ?? 0,
            endMs: call.endMs ?? 0,
          })),
        }),
      `${plural(evidence.calls.length, "call")} saved`,
      "change",
    );
  }

  function setTimes() {
    if (!row || !evidence || evidence.transcript !== "ready") return;
    // A row for everyone the calls leave out: each gets a meeting and times, or is removed on purpose.
    const seeds: SplitSeed[] = evidence.unclaimed.map((guest) => ({
      meetingId: guest.meetingId,
      ...(guest.alone ? { startMs: guest.startMs, endMs: guest.endMs } : {}),
      note: guest.alone
        ? `This is when ${guest.name} spoke. Check the meeting.`
        : `${guest.name}'s call. Others speak in between, so set its start and end.`,
    }));
    if (asked && !seeds.some((seed) => seed.meetingId === asked.meetingId))
      seeds.push({ meetingId: asked.meetingId, note: "Set the start and end." });
    for (const booking of evidence.booked)
      if (!seeds.some((seed) => seed.meetingId === booking.meetingId))
        seeds.push({
          meetingId: booking.meetingId,
          note: `${booking.label} was booked then. Set the start and end, or remove this call.`,
        });
    setEditing({ row, seeds, shown: evidence.calls });
  }

  function primary() {
    if (!action) return;
    if (action.kind === "save_split") saveCalls();
    else if (action.kind === "assign" || action.kind === "confirm") assign(action.meeting);
    else if (action.kind === "set_times" || action.kind === "add_call") setTimes();
    else if (action.kind === "add_suggested") void addSuggested(action.hint);
    else if (action.kind === "withdraw") withdrawLink();
    else setSearching(true);
  }

  /** "Later" hides the open row, or brings a hidden one back. */
  function postpone() {
    if (!row) return;
    if (later.has(row.recordingId)) {
      setLater((all) => without(all, row.recordingId));
      return;
    }
    const next = ordered.slice(at + 1).find((item) => !later.has(item.recordingId)) ?? ordered.find((item) => item !== row && !later.has(item.recordingId));
    setLater((all) => new Set([...all, row.recordingId]));
    setOpenId(next?.recordingId ?? null);
  }

  async function takeBack(id: string | undefined) {
    const entry = done.find((item) => item.id === id);
    if (!entry || busy || entry.back === "none") return;
    if (entry.back === "change") {
      setEditing({ row: entry.row });
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await reopen({ recordingId: entry.row.recordingId, expectedRevision: entry.row.partsRevision + 1 });
      setDone((all) => all.filter((item) => item !== entry));
      setTab("all");
      setReturning(entry.row.recordingId);
    } catch (cause) {
      toast.error(getErrorMessage(cause, "Couldn't put it back."));
    } finally {
      setBusy(false);
    }
  }
  const undoable = done[0]?.back === "undo" ? done[0] : undefined;

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
    if (document.querySelector("[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']")) return;
    const key = event.key.toLowerCase();
    const handle = (run: () => void) => {
      event.preventDefault();
      run();
    };
    if (key === "?") return handle(() => setHelpOpen(true));
    if (busy) return;
    if (key === "u") return handle(() => void takeBack(undoable?.id));
    if (!row) return;
    if (key === "s") return handle(postpone);
    // Nothing is decided before who spoke is on screen, or by a key meant for the last one.
    if (!evidence || event.timeStamp - shownAt.current < SETTLE_MS) return;
    // While the card asks whose call it all is, only an answer or another meeting counts.
    if (asked && !/^[ytm1-5]$/.test(key)) return;
    if (key === "enter") {
      const control = target?.closest("button, a, [role='button'], [role='tab'], [role='combobox']");
      if (control && !control.hasAttribute("data-desk-primary")) return;
      return handle(primary);
    }
    if (key === "t") return handle(setTimes);
    if (key === "y" && asked) return handle(() => assign(asked, true));
    if (key === "n") return handle(notSales);
    // A recording whose calls can still be cut has no meetings to pick from.
    if (evidence.calls.length && evidence.transcript === "ready") return;
    if (key === "m") return handle(() => setSearching(true));
    const choice = /^[1-5]$/.test(key) ? choices[Number(key) - 1] : undefined;
    if (choice && !choice.taken) handle(() => assign(choice));
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  /** "Reopen" on a recording the list set aside: the list's decision comes off at the revision shown. */
  async function reopenAside(item: SetAsideRow) {
    try {
      await withdraw({ recordingId: item.recordingId, expectedRevision: item.expectedRevision });
      toast.success("It's back in the queue.");
    } catch (cause) {
      toast.error(getErrorMessage(cause, "Couldn't reopen it. Try again."));
    }
  }
  const setAside = <SetAside rows={aside.rows} capped={aside.capped} showCloser={isAdmin} onReopen={reopenAside} />;

  const soon = mine.filter((item) => daysLeft(item, now) !== null).length;
  const help = (
    <Popover open={helpOpen} onOpenChange={setHelpOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" className="h-7 px-2" aria-label="Keyboard shortcuts" aria-keyshortcuts="?">
          <KeyHint>?</KeyHint>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[280px] p-3">
        <p className="mb-1 text-sm font-semibold">Keyboard</p>
        <dl className="text-[13.5px]">
          {[
            ["Do what the main button says", "↵"],
            ["Pick a meeting", "1–5"],
            ["Another meeting", "M"],
            ["Not a sales call", "N"],
            ["Set the times", "T"],
            ["Later, or back in the queue", "S"],
            ["Undo the last one", "U"],
          ].map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between border-t border-border py-1 first:border-t-0">
              <dt>{label}</dt>
              <dd>
                <KeyHint>{keys}</KeyHint>
              </dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  );

  return (
    <div className={DESK_ROOT}>
      <PageBand
        title="Recordings"
        description="Calls Fathom recorded that Magnus couldn't place on its own. Answer one question about each."
        actions={
          <div className="w-full @2xl:w-auto">
            <BandFigures>
              <BandFigure
                label="To check"
                value={mine.length}
                caption={mine.length ? "oldest first" : "all done"}
              />
              {soon ? (
                <BandFigure
                  label="Going this week"
                  value={soon}
                  tone="warning"
                  caption={soon === 1 ? "transcript" : "transcripts"}
                  tip="Transcripts are deleted 90 days after the call. After that a recording can still go on a meeting, but nothing reads what was said."
                />
              ) : null}
            </BandFigures>
          </div>
        }
      >
        <div className="-mx-4 flex flex-wrap items-center gap-x-[22px] border-t border-board-line px-4 @lg:-mx-[18px] @lg:px-[18px]">
          <div
            role="group"
            aria-label="What to check"
            className="flex min-w-0 flex-1 gap-[22px] overflow-x-auto [scrollbar-width:none]"
          >
            {[{ group: "all" as const, label: "All" }, ...GROUPS].map((item) => {
              const total = item.group === "all" ? mine.length : count(item.group);
              return (
                <button
                  key={item.group}
                  type="button"
                  aria-pressed={shown === item.group}
                  disabled={total === 0}
                  onClick={() => {
                    setTab(item.group);
                    setOpenId(null);
                  }}
                  className="flex h-10 shrink-0 items-center gap-[7px] border-b-2 border-transparent font-condensed text-[13px] font-semibold tracking-[0.12em] whitespace-nowrap text-board-muted uppercase outline-none hover:text-board-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:opacity-50 aria-pressed:border-primary aria-pressed:text-board-foreground"
                >
                  {item.label}
                  <span className="tabular-nums">{total}</span>
                </button>
              );
            })}
          </div>
          {isAdmin && closers.length > 1 ? (
            <Select
              value={closer}
              onValueChange={(value) => {
                const url = new URL(window.location.href);
                if (value === "all") url.searchParams.delete("closer");
                else url.searchParams.set("closer", value);
                window.history.replaceState(null, "", url);
                setOpenId(null);
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label="Closer"
                className="my-1.5 border-board-foreground/15 bg-board-raised text-[13px] text-board-foreground dark:bg-board-raised"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectItem value="all">All closers</SelectItem>
                  {closers.map((item) => (
                    <SelectItem key={item.userId} value={item.userId}>
                      {item.name} · {item.count}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          ) : null}
        </div>
      </PageBand>

      {row ? (
        <div className="grid items-start gap-3.5 @4xl:grid-cols-[17rem_minmax(0,1fr)] @6xl:grid-cols-[19rem_minmax(0,1fr)]">
          <DeskCard
            ref={cardRef}
            key={row.recordingId}
            row={row}
            now={now}
            showCloser={isAdmin}
            evidence={evidence}
            evidenceError={evidenceError}
            action={action}
            choices={choices}
            asked={asked}
            onAllOfIt={() => asked && assign(asked, true)}
            busy={busy}
            error={error?.id === row.recordingId ? error.text : undefined}
            onReload={reload}
            onPrimary={primary}
            onChoose={assign}
            onSaveAnyway={saveCalls}
            onSetTimes={setTimes}
            onSearch={() => setSearching(true)}
            onNotSales={notSales}
            dismissing={dismissing}
            onDismissingChange={setDismissing}
            onDismiss={dismissCalls}
            onLater={postpone}
            isLater={later.has(row.recordingId)}
            onUndo={() => void takeBack(undoable?.id)}
            canUndo={undoable !== undefined}
            help={help}
          />
          <div className="flex min-w-0 flex-col gap-3.5 @4xl:order-first">
            <DeskQueue
              rows={ordered}
              openId={row.recordingId}
              now={now}
              later={later}
              hiddenCount={hiddenCount}
              showHidden={showHidden}
              onShowHidden={setShowHidden}
              labels={labels}
              showCloser={isAdmin && closer === "all" && closers.length > 1}
              onOpen={(item) => setOpenId(item.recordingId)}
              onVisible={setVisible}
            />
            <DoneNow rows={done} busy={busy} onBack={(id) => void takeBack(id)} />
            {setAside}
          </div>
        </div>
      ) : (
        <>
          <section aria-label="Recordings" className={cn(CARD, "px-5 py-6")}>
            <h2 className="text-xl font-semibold">
              {hiddenCount ? "Only the ones you put off are left." : "Every recording is checked."}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              New ones appear here when Magnus can&apos;t tell whose call they are.
            </p>
            {hiddenCount ? (
              <Button variant="outline" className="mt-4 mr-2" onClick={() => setShowHidden(true)}>
                Show the {hiddenCount} put off for later
              </Button>
            ) : null}
            {isAdmin ? (
              <Button asChild variant="outline" className="mt-4">
                <Link href="/workspace/settings/fathom">See who is recording</Link>
              </Button>
            ) : null}
          </section>
          <DoneNow rows={done} busy={busy} onBack={(id) => void takeBack(id)} />
          {setAside}
        </>
      )}

      {searching && row ? (
        <MeetingSearch
          recordingId={row.recordingId}
          meetings={bookings?.meetings}
          capped={bookings?.capped ?? false}
          onPick={(meeting) =>
            assign(
              choices.find((item) => item.meetingId === meeting.meetingId) ?? {
                ...meeting,
                taken: false,
                likeness: null,
                // Whoever was booked while it ran is someone else, and a recording with calls goes whole only on a yes.
                severalCalls:
                  (evidence?.severalCalls ?? false) ||
                  (evidence?.booked.length ?? 0) > 0 ||
                  (evidence?.calls.length ?? 0) > 0,
                secondGuest: false,
              },
            )
          }
          onClose={() => setSearching(false)}
        />
      ) : null}
      {editing ? (
        <SplitDialog
          open
          recording={{
            recordingId: editing.row.recordingId,
            title: nameOf(editing.row),
            recordedAt: editing.row.recordedAt,
            recordedByUserId: editing.row.recorder?.userId,
            ...(editing.shown ? { partsRevision: editing.row.partsRevision, calls: editing.shown } : {}),
          }}
          seeds={editing.seeds}
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          onSaved={(outcome) => {
            // Changing one already decided: the list of decisions stays as it is.
            if (editing.shown)
              settle(editing.row, OUTCOME[outcome], editing.shown.length === 0 && outcome !== "split" ? "undo" : "change");
          }}
        />
      ) : null}
    </div>
  );
}

const OUTCOME: Record<SplitOutcome, string> = {
  split: "Its calls are saved",
  one: "Goes on one meeting",
  none: "Not a sales call",
};

/** The open row's name, from the evidence already on screen. */
function labelOf(evidence: DeskEvidence): RowLabel {
  const guests = evidence.speakers
    .filter((speaker) => speaker.guest)
    .sort((a, b) => b.words - a.words)
    .map((speaker) => speaker.name);
  return { transcript: evidence.transcript === "ready", guests: guests.slice(0, 3), more: Math.max(0, guests.length - 3) };
}

function without(set: ReadonlySet<string>, id: string) {
  return new Set([...set].filter((item) => item !== id));
}

function closerCounts(rows: DeskRow[]) {
  const counts = new Map<Id<"users">, { userId: Id<"users">; name: string; count: number }>();
  for (const { recorder } of rows) {
    if (!recorder) continue;
    const entry = counts.get(recorder.userId) ?? { ...recorder, count: 0 };
    entry.count++;
    counts.set(recorder.userId, entry);
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
}
