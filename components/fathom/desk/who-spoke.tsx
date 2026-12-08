"use client";

import { useState } from "react";
import { clock, type DeskEvidence } from "@/lib/fathom-desk";
import { LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { cn } from "@/lib/utils";

const SHOWN = 6;
const percent = (ms: number, of: number) => `${Math.min(100, Math.max(0, (ms / Math.max(1, of)) * 100))}%`;

/**
 * Who spoke and when, drawn along the recording: one line per person, guests
 * in ink and the team in slate, over the stretch each call takes. A guest on
 * no call is amber.
 */
export function WhoSpoke({ evidence }: { evidence: DeskEvidence }) {
  const { durationMs, calls } = evidence;
  const [all, setAll] = useState(false);
  // Only once calls are linked is anyone left out of them.
  const left = new Set(calls.length ? evidence.unclaimed.map((guest) => guest.name) : []);
  const first = (speaker: DeskEvidence["speakers"][number]) => speaker.talk[0]?.startMs ?? 0;
  const speakers = [...evidence.speakers].sort((a, b) => Number(b.guest) - Number(a.guest) || first(a) - first(b));
  const ranges = calls.flatMap((call) =>
    call.startMs === undefined || call.endMs === undefined ? [] : [{ ...call, startMs: call.startMs, endMs: call.endMs }],
  );
  if (speakers.length === 0)
    return <p className="text-sm text-muted-foreground">Nobody speaks in this recording&apos;s transcript.</p>;

  return (
    <div className="grid grid-cols-[minmax(0,7.5rem)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5">
      {ranges.length ? (
        <>
          <span className={LABEL}>Calls</span>
          <div className="relative h-5">
            {ranges.map((range) => (
              <span
                key={range.meetingId}
                translate="no"
                title={`${range.label}, ${clock(range.startMs)} to ${clock(range.endMs)}`}
                className="absolute inset-y-0 truncate rounded-[4px] bg-muted px-1.5 text-[13px] leading-5 font-medium"
                style={{
                  left: percent(range.startMs, durationMs),
                  width: percent(range.endMs - range.startMs, durationMs),
                }}
              >
                {range.label}
              </span>
            ))}
          </div>
        </>
      ) : null}
      {(all ? speakers : speakers.slice(0, SHOWN)).map((speaker, index) => (
        <div key={index} className="col-span-2 grid grid-cols-subgrid items-center">
          <span
            translate="no"
            title={speaker.name}
            className={cn("truncate text-[13px]", speaker.guest ? "font-semibold" : "text-muted-foreground")}
          >
            {speaker.name}
          </span>
          <div className="relative h-3 rounded-[3px] bg-muted/50">
            {speaker.talk.map((span, at) => (
              <span
                key={at}
                aria-hidden="true"
                className={cn(
                  "absolute inset-y-0 min-w-[3px] rounded-[2px]",
                  !speaker.guest ? "bg-muted-foreground/35" : left.has(speaker.name) ? "bg-warning" : "bg-foreground",
                )}
                style={{ left: percent(span.startMs, durationMs), width: percent(span.endMs - span.startMs, durationMs) }}
              />
            ))}
            <span className="sr-only">
              {speaker.guest ? "Guest" : "Your team"}, {plural(speaker.words, "word")}, from{" "}
              {clock(speaker.talk[0]?.startMs ?? 0)} to {clock(speaker.talk[speaker.talk.length - 1]?.endMs ?? 0)}
            </span>
          </div>
        </div>
      ))}
      <span className="text-[13px] text-muted-foreground">
        {speakers.length > SHOWN ? (
          <button
            type="button"
            aria-expanded={all}
            onClick={() => setAll(!all)}
            className="inline-flex min-h-6 items-center underline decoration-foreground/40 underline-offset-2 outline-none hover:text-foreground hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {all ? "Show fewer" : `${speakers.length - SHOWN} more`}
          </button>
        ) : null}
      </span>
      <div
        aria-hidden="true"
        className="flex justify-between font-condensed text-[13px] leading-none text-muted-foreground tabular-nums"
      >
        <span>0:00</span>
        <span>{clock(durationMs / 2)}</span>
        <span>{clock(durationMs)}</span>
      </div>
    </div>
  );
}
