"use client";

import { CARD, CardHead, LABEL } from "@/app/workspace/team/_components/team-ui";
import { Button } from "@/components/ui/button";
import { daysLeft, type DeskGroup, type DeskRow } from "@/lib/fathom-desk";
import { cn } from "@/lib/utils";
import { recordedText } from "./desk-card";

/** Each group named by what there is to do, in the order the desk works through them. */
export const GROUPS: { group: DeskGroup; label: string }[] = [
  { group: "save_split", label: "Check the split" },
  { group: "set_times", label: "Set the times" },
  { group: "confirm_meeting", label: "Confirm the meeting" },
  { group: "find_meeting", label: "Find the meeting" },
];

function names(people: string[]) {
  return people.length > 2 ? `${people[0]} and ${people.length - 1} others` : people.join(" and ");
}

/** Everything waiting, in the order it opens. Pressing a row opens it now. */
export function DeskQueue({
  rows,
  openId,
  now,
  later,
  showCloser,
  onOpen,
}: {
  rows: DeskRow[];
  openId: string | null;
  now: number;
  later: ReadonlySet<string>;
  showCloser: boolean;
  onOpen: (row: DeskRow) => void;
}) {
  return (
    <section aria-label="Waiting recordings" className={CARD}>
      <CardHead title="Up next" />
      <ul className="max-h-[22rem] overflow-y-auto overscroll-contain @4xl:max-h-[max(20rem,calc(100dvh-24rem))]">
        {rows.map((row, index) => {
          const days = daysLeft(row, now);
          const heading = !later.has(row.recordingId) && row.group !== rows[index - 1]?.group;
          const firstLater = later.has(row.recordingId) && !later.has(rows[index - 1]?.recordingId ?? "");
          const open = row.recordingId === openId;
          return (
            <li key={row.recordingId}>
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
                <span className="truncate text-sm font-medium">
                  {row.people.length ? (
                    <>
                      <span translate="no">{names(row.people)}</span>
                      {row.linked ? null : "?"}
                    </>
                  ) : (
                    recordedText(row.recordedAt)
                  )}
                </span>
                <span className="flex items-baseline gap-1.5 text-[13px] text-muted-foreground">
                  <span className="truncate">
                    <span className="font-condensed text-[14px] tabular-nums">
                      {row.people.length ? recordedText(row.recordedAt) : `${Math.round(row.minutes)} min`}
                    </span>
                    {showCloser && row.recorder ? (
                      <>
                        {" "}
                        · <span translate="no">{row.recorder.name}</span>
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
    </section>
  );
}

export type Done = {
  id: string;
  who: string;
  what: string;
  /** "Undo" for a decision that can be put back, "Change times" for a saved split. */
  back: "undo" | "change" | null;
};

/** What this visit decided, newest first, each with its way back. */
export function DoneNow({ rows, busy, onBack }: { rows: Done[]; busy: boolean; onBack: (id: string) => void }) {
  if (rows.length === 0) return null;
  return (
    <section aria-label="Decided just now" className={CARD}>
      <CardHead title="Decided just now" meta={rows.length} />
      <ul className="max-h-64 overflow-y-auto overscroll-contain">
        {rows.map((row) => (
          <li key={row.id} className="flex items-center gap-2 border-b border-border px-4 py-1.5 last:border-b-0">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium" translate="no">
                {row.who}
              </span>
              <span className="block truncate text-[13px] text-muted-foreground">{row.what}</span>
            </span>
            {row.back ? (
              <Button size="xs" variant="ghost" disabled={busy} onClick={() => onBack(row.id)}>
                {row.back === "undo" ? "Undo" : "Change times"}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
