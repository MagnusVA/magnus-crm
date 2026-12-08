"use client";

import { useEffect, useRef, useState } from "react";
import { CARD, CardHead, LABEL } from "@/app/workspace/team/_components/team-ui";
import { Button } from "@/components/ui/button";
import type { Id } from "@/convex/_generated/dataModel";
import { daysLeft, peopleText, type DeskGroup, type DeskRow } from "@/lib/fathom-desk";
import { cn } from "@/lib/utils";
import { recordedText } from "./desk-card";
import type { RowLabel } from "./use-row-labels";

/** Each group named by what there is to do, in the order the desk works through them. */
export const GROUPS: { group: DeskGroup; label: string }[] = [
  { group: "check_link", label: "Check the link" },
  { group: "save_split", label: "Check the split" },
  { group: "set_times", label: "Set the times" },
  { group: "confirm_meeting", label: "Confirm the meeting" },
  { group: "find_meeting", label: "Find the meeting" },
];

/**
 * What a row is called: who spoke, once that has been read, else who recorded
 * it and when. A suggested booking never names a row.
 */
export function rowName(row: DeskRow, label: RowLabel | undefined, showRecorder: boolean): string {
  if (label?.guests.length) return peopleText(label.guests, label.more);
  const when = recordedText(row.recordedAt);
  return showRecorder && row.recorder ? `${row.recorder.name} · ${when}` : when;
}

/** What else the row says: its calls, the meeting Magnus chose, or the suggestion. */
function rowDetail(row: DeskRow, label: RowLabel | undefined) {
  if (row.withdraw) return `On ${row.withdraw.meeting}'s meeting by time`;
  if (row.calls.length) return `Calls: ${peopleText(row.calls)}`;
  if (row.suggested) return `Suggested: ${row.suggested}`;
  if (label && !label.transcript) return "No transcript";
  if (label && label.guests.length === 0) return "No guest spoke";
  return null;
}

/**
 * Everything waiting, in the order it opens. Pressing a row opens it now.
 * Rows coming into view are reported, so who spoke on them is read then.
 */
export function DeskQueue({
  rows,
  openId,
  now,
  later,
  hiddenCount,
  showHidden,
  onShowHidden,
  labels,
  showCloser,
  onOpen,
  onVisible,
}: {
  rows: DeskRow[];
  openId: string | null;
  now: number;
  later: ReadonlySet<string>;
  /** Rows "Later" hides from this list. */
  hiddenCount: number;
  showHidden: boolean;
  onShowHidden: (show: boolean) => void;
  labels: ReadonlyMap<string, RowLabel>;
  showCloser: boolean;
  onOpen: (row: DeskRow) => void;
  onVisible: (ids: string[]) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const report = useRef(onVisible);
  useEffect(() => {
    report.current = onVisible;
  });
  const order = rows.map((row) => row.recordingId).join(",");
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof IntersectionObserver === "undefined") return;
    const seen = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.id;
          if (!id) continue;
          if (entry.isIntersecting) seen.add(id);
          else seen.delete(id);
        }
        report.current([...seen]);
      },
      { root: list, rootMargin: "120px 0px" },
    );
    for (const item of list.querySelectorAll<HTMLElement>("[data-id]")) observer.observe(item);
    return () => observer.disconnect();
  }, [order]);

  return (
    <section aria-label="Waiting recordings" className={CARD}>
      <CardHead title="Up next" />
      <ul
        ref={listRef}
        className="max-h-[22rem] overflow-y-auto overscroll-contain @4xl:max-h-[max(20rem,calc(100dvh-24rem))]"
      >
        {rows.map((row, index) => {
          const days = daysLeft(row, now);
          const heading = !later.has(row.recordingId) && row.group !== rows[index - 1]?.group;
          const firstLater = later.has(row.recordingId) && !later.has(rows[index - 1]?.recordingId ?? "");
          const open = row.recordingId === openId;
          const label = labels.get(row.recordingId);
          const named = Boolean(label?.guests.length);
          const detail = rowDetail(row, label);
          return (
            <li key={row.recordingId} data-id={row.recordingId}>
              {heading || firstLater ? (
                <p className={cn(LABEL, "border-b border-border bg-background px-4 py-2")}>
                  {firstLater ? "Later" : GROUPS.find((item) => item.group === row.group)?.label}
                </p>
              ) : null}
              <button
                type="button"
                aria-current={open ? "true" : undefined}
                onClick={(event) => {
                  // Focus goes back to the page, so the keys answer the recording that opened.
                  event.currentTarget.blur();
                  onOpen(row);
                }}
                className={cn(
                  "flex w-full flex-col border-b border-border px-4 py-2 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  open && "bg-muted/80 shadow-[inset_3px_0_0_var(--color-foreground)]",
                )}
              >
                <span className="truncate text-sm font-medium" translate={named ? "no" : undefined}>
                  {rowName(row, label, showCloser)}
                </span>
                <span className="flex items-baseline gap-1.5 text-[13px] text-muted-foreground">
                  <span className="truncate">
                    <span className="font-condensed text-[14px] tabular-nums">
                      {named ? recordedText(row.recordedAt) : `${Math.round(row.minutes)} min`}
                    </span>
                    {named && showCloser && row.recorder ? (
                      <>
                        {" "}
                        · <span translate="no">{row.recorder.name}</span>
                      </>
                    ) : null}
                    {detail ? (
                      <>
                        {" "}
                        · <span translate="no">{detail}</span>
                      </>
                    ) : null}
                  </span>
                  {days !== null ? (
                    <span className="ml-auto shrink-0 font-condensed text-[14px] font-semibold text-warning-ink tabular-nums">
                      {days === 0 ? "today" : `${days} d`}
                      <span className="sr-only"> until its transcript is deleted</span>
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hiddenCount > 0 || showHidden ? (
        <div className="flex items-center gap-2 border-t border-border px-4 py-1.5 text-[13px] text-muted-foreground">
          <span className="min-w-0 flex-1">
            {showHidden ? "Showing the ones you put off for later." : `${hiddenCount} put off for later.`}
          </span>
          <Button size="xs" variant="ghost" onClick={() => onShowHidden(!showHidden)}>
            {showHidden ? "Hide them" : "Show them"}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export type Done = {
  id: string;
  who: string;
  what: string;
  /** "Undo" for a decision that can be put back, "Change times" for a saved split, nothing for one that can't. */
  back: "undo" | "change" | "none";
};

/** What this visit decided, newest first, each with its way back. */
export function DoneNow({ rows, busy, onBack }: { rows: Done[]; busy: boolean; onBack: (id: string) => void }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label="Decided just now" className={CARD}>
      <CardHead title="Decided just now" meta={rows.length} />
      <ul className="max-h-64 overflow-y-auto overscroll-contain">
        {rows.map((row) => (
          <li key={row.id} className="flex min-h-10 items-center gap-2 border-b border-border px-4 py-1.5 last:border-b-0">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium" translate="no">
                {row.who}
              </span>
              <span className="block truncate text-[13px] text-muted-foreground">{row.what}</span>
            </span>
            {row.back === "none" ? null : (
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onBack(row.id)}>
                {row.back === "undo" ? "Undo" : "Change times"}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export type SetAsideRow = {
  recordingId: Id<"callRecordings">;
  recordedAt: number;
  minutes: number;
  recorder?: string;
  expectedRevision: number;
};

/**
 * Recordings the never-a-sales-call list set aside, newest first. "Reopen"
 * takes the list's decision back and puts the recording in the queue.
 * Absent when there are none.
 */
export function SetAside({
  rows,
  capped,
  showCloser,
  onReopen,
}: {
  rows: SetAsideRow[];
  capped: boolean;
  showCloser: boolean;
  onReopen: (row: SetAsideRow) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Set aside by the list" className={CARD}>
      <CardHead title="Set aside by the list" meta={capped ? `${rows.length}+` : rows.length}>
        <Button size="xs" variant="ghost" aria-expanded={open} aria-controls="desk-set-aside" onClick={() => setOpen(!open)}>
          {open ? "Hide" : "Show"}
        </Button>
      </CardHead>
      {open ? (
        <div id="desk-set-aside">
          <p className="border-b border-border px-4 py-2 text-[13px] text-muted-foreground">
            Everyone who spoke is on the list of contacts whose calls are never sales calls.
          </p>
          <ul className="max-h-64 overflow-y-auto overscroll-contain">
            {rows.map((row) => (
              <li key={row.recordingId} className="flex min-h-10 items-center gap-2 border-b border-border px-4 py-1.5 last:border-b-0">
                <span className="min-w-0 flex-1 truncate text-[13px]">
                  <span className="font-condensed text-[14px] tabular-nums">{recordedText(row.recordedAt)}</span>
                  <span className="text-muted-foreground">
                    {" "}
                    · {Math.round(row.minutes)} min
                    {showCloser && row.recorder ? (
                      <>
                        {" "}
                        · <span translate="no">{row.recorder}</span>
                      </>
                    ) : null}
                  </span>
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={working !== null}
                  onClick={async () => {
                    setWorking(row.recordingId);
                    try {
                      await onReopen(row);
                    } finally {
                      setWorking(null);
                    }
                  }}
                >
                  {working === row.recordingId ? "Reopening…" : "Reopen"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
