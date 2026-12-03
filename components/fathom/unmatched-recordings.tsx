"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { HelpTip, LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { getErrorMessage } from "@/lib/errors";

const AssignDialog = dynamic(() => import("./assign-recording-dialog"));
const SplitDialog = dynamic(() => import("./split-recording-dialog"));

type QueueItem = FunctionReturnType<typeof api.fathom.review.queue>["recordings"][number];
/** A review queue row, or a plain recording without a meeting (the tenant-wide admin list). */
type Recording = Pick<QueueItem, "recordingId" | "title" | "recordedAt" | "minutes" | "recordedByUserId"> &
  Partial<Pick<QueueItem, "kind" | "calls" | "suggestions" | "partsRevision">>;

const LIST_COPY = {
  to_check: {
    heading: "Recordings to check",
    tip: "Fathom recordings that need a person. Some have no meeting yet: confirm or assign it, or mark the recording not a sales call. Others hold several calls: check where each one starts and ends.",
    empty: "No recordings to check.",
  },
  unmatched: {
    heading: "Recordings without a meeting",
    tip: "Fathom recordings Magnus couldn't tie to a meeting. Assign each to its meeting, or mark it not a sales call.",
    empty: "Every recording has a meeting.",
  },
};

const recordedAtFormat = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * Fathom recordings waiting for a person: a labelled heading row, then one
 * ruled 44px row each. One without a meeting has Confirm (when Magnus suggests
 * a meeting), Assign and Not a sales call; one that holds several calls opens
 * the split dialog. Sits edge to edge in a card.
 */
export function UnmatchedRecordingList({
  recordings,
  capped = false,
  list = "to_check",
}: {
  recordings: Recording[];
  capped?: boolean;
  list?: keyof typeof LIST_COPY;
}) {
  const attach = useMutation(api.fathom.recordings.attach);
  const copy = LIST_COPY[list];
  const [selected, setSelected] = useState<Recording>();
  // Per recording: a second one started before the first finishes keeps the first disabled.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const mark = (recordingId: string, on: boolean) =>
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(recordingId);
      else next.delete(recordingId);
      return next;
    });

  async function ignore(recording: Recording) {
    mark(recording.recordingId, true);
    try {
      await attach({ recordingId: recording.recordingId, notASalesCall: true });
    } catch (error) {
      toast.error(getErrorMessage(error, "Could not ignore recording."));
    } finally {
      mark(recording.recordingId, false);
    }
  }

  async function confirm(recording: Recording, meetingId: Id<"meetings">) {
    mark(recording.recordingId, true);
    try {
      await attach({ recordingId: recording.recordingId, meetingId });
      toast.success("Recording assigned");
    } catch (error) {
      toast.error(getErrorMessage(error, "Could not assign recording."));
    } finally {
      mark(recording.recordingId, false);
    }
  }

  return (
    <div>
      <div className="flex min-h-9 items-center gap-2 border-b border-border px-4 py-1">
        <span className={LABEL}>
          <HelpTip tip={copy.tip}>{copy.heading}</HelpTip>
        </span>
        {recordings.length > 0 ? (
          <span className="font-condensed text-[13px] leading-none font-semibold text-warning-ink tabular-nums">
            {recordings.length}
            {capped ? "+" : ""}
          </span>
        ) : null}
      </div>
      {recordings.length === 0 ? (
        <p className="px-4 py-2.5 text-[13px] text-muted-foreground">{copy.empty}</p>
      ) : (
        <ul>
          {recordings.map((recording) => {
            const split = recording.kind === "split";
            const suggestion = split ? undefined : recording.suggestions?.[0];
            return (
              <li
                key={recording.recordingId}
                className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-4 py-1.5 last:border-b-0"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p className="truncate text-sm font-medium">{recording.title}</p>
                  <p className="text-[13px] text-muted-foreground">
                    <span className="font-condensed text-[14px] tabular-nums">
                      {recordedAtFormat.format(recording.recordedAt)}
                    </span>{" "}
                    · <span className="font-condensed text-[14px] tabular-nums">{Math.round(recording.minutes)}</span>{" "}
                    min
                    {split && recording.calls?.length ? ` · holds ${plural(recording.calls.length, "call")}` : null}
                    {split && !recording.calls?.length ? " · holds several calls" : null}
                  </p>
                  {suggestion ? (
                    <p className="text-[13px] text-muted-foreground">
                      Suggested: <span translate="no">{suggestion.label}</span>,{" "}
                      <span className="font-condensed text-[14px] tabular-nums">
                        {recordedAtFormat.format(suggestion.scheduledAt)}
                      </span>
                    </p>
                  ) : null}
                </div>
                {split ? (
                  <Button size="xs" variant="outline" onClick={() => setSelected(recording)}>
                    Check calls
                  </Button>
                ) : (
                  <>
                    {suggestion ? (
                      <Button
                        size="xs"
                        variant="outline"
                        className="max-w-56"
                        disabled={busy.has(recording.recordingId)}
                        onClick={() => void confirm(recording, suggestion.meetingId)}
                      >
                        <span className="truncate">Confirm {suggestion.label}</span>
                      </Button>
                    ) : null}
                    <Button size="xs" variant="outline" onClick={() => setSelected(recording)}>
                      Assign
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy.has(recording.recordingId)}
                      onClick={() => void ignore(recording)}
                    >
                      Not a sales call
                    </Button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {capped ? (
        <p className="border-t border-border px-4 py-2 text-[13px] text-muted-foreground">
          Showing a partial list. Resolve these recordings to see more.
        </p>
      ) : null}
      {selected?.kind === "split" ? (
        <SplitDialog
          recording={selected}
          open
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
        />
      ) : selected ? (
        <AssignDialog
          recording={selected}
          open
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

/** The closer's own recordings to check, under Needs outcome. Nothing when there are none. */
export function UnmatchedRecordings() {
  const result = useQuery(api.fathom.review.queue, {});
  if (!result || (!result.recordings.length && !result.capped)) return null;
  return (
    <div className="border-t border-border">
      <UnmatchedRecordingList recordings={result.recordings} capped={result.capped} />
    </div>
  );
}
