"use client";

import { CommandDialog, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { meetingStatusConfig } from "@/lib/status-config";
import type { Choice } from "@/lib/fathom-desk";
import { recordedText } from "./desk-card";

type Booking = Pick<Choice, "meetingId" | "label" | "scheduledAt" | "status">;

/** Any of the closer's meetings around the recording, found by name or date. */
export default function MeetingSearch({
  meetings,
  capped,
  onPick,
  onClose,
}: {
  meetings: Booking[] | undefined;
  capped: boolean;
  onPick: (meeting: Booking) => void;
  onClose: () => void;
}) {
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Find the meeting"
      description="Search the closer's meetings within 30 days of the recording."
    >
      <CommandInput placeholder="Search by name or date…" />
      <CommandList className="max-h-[min(60vh,26rem)]">
        <CommandEmpty>{meetings ? "No meeting matches within 30 days of it." : "Loading meetings…"}</CommandEmpty>
        {meetings?.map((meeting) => (
          <CommandItem
            key={meeting.meetingId}
            value={`${meeting.label} ${recordedText(meeting.scheduledAt)} ${meeting.meetingId}`}
            onSelect={() => onPick(meeting)}
          >
            <span className="min-w-0 flex-1 truncate font-medium" translate="no">
              {meeting.label}
            </span>
            <span className="text-[13px] text-muted-foreground">
              {meetingStatusConfig[meeting.status === "scheduled" ? "not_recorded" : meeting.status].label}
            </span>
            <span className="font-condensed text-[14px] tabular-nums">{recordedText(meeting.scheduledAt)}</span>
          </CommandItem>
        ))}
        {capped ? (
          <p className="px-3 py-2 text-[13px] text-muted-foreground">Only the nearest 100 on each side are listed.</p>
        ) : null}
      </CommandList>
    </CommandDialog>
  );
}
