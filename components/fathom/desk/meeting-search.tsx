"use client";

import { useEffect, useState } from "react";
import { useAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { useRole } from "@/components/auth/role-context";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { getErrorMessage } from "@/lib/errors";
import { meetingStatusConfig } from "@/lib/status-config";
import type { Choice } from "@/lib/fathom-desk";
import { recordedText } from "./desk-card";

type Booking = Pick<Choice, "meetingId" | "label" | "scheduledAt" | "status">;
type Across = FunctionReturnType<typeof api.fathom.recordings.bookingsAcrossClosers>;
type Row = Booking & Partial<Pick<Across["meetings"][number], "closerName" | "emailMatch">>;

/**
 * Any of the closer's meetings around the recording, found by name or date.
 * With `recordingId`, an admin can also search every closer's bookings, for a
 * call one closer took on another closer's booking.
 */
export default function MeetingSearch({
  meetings,
  capped,
  onPick,
  onClose,
  recordingId,
}: {
  meetings: Booking[] | undefined;
  capped: boolean;
  onPick: (meeting: Booking) => void;
  onClose: () => void;
  recordingId?: Id<"callRecordings">;
}) {
  const { role } = useRole();
  const admin = role === "tenant_admin" || role === "tenant_master";
  const [everyone, setEveryone] = useState(false);
  const loadAcross = useAction(api.fathom.recordings.bookingsAcrossClosers);
  const [across, setAcross] = useState<Across | { error: string }>();

  useEffect(() => {
    if (!everyone || !recordingId || across) return;
    let current = true;
    loadAcross({ recordingId }).then(
      (loaded) => {
        if (current) setAcross(loaded);
      },
      (error: unknown) => {
        if (current) setAcross({ error: getErrorMessage(error, "Couldn't load every closer's bookings.") });
      },
    );
    return () => {
      current = false;
    };
  }, [everyone, recordingId, across, loadAcross]);

  const failed = everyone && across && "error" in across ? across.error : null;
  const rows: Row[] | undefined = everyone ? (across && !("error" in across) ? across.meetings : undefined) : meetings;
  const cut = everyone ? Boolean(across && !("error" in across) && across.capped) : capped;

  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Find the meeting"
      description={
        everyone
          ? "Search every closer's meetings within 30 days of the recording."
          : "Search the closer's meetings within 30 days of the recording."
      }
    >
      <CommandInput placeholder={everyone ? "Search by name, closer or date…" : "Search by name or date…"} />
      {admin && recordingId ? (
        <div className="flex items-center justify-between gap-3 border-b px-3 py-2 text-[13px]">
          <span className="text-muted-foreground">
            {everyone ? "Every closer's bookings. Emails on the call come first." : "This closer's bookings."}
          </span>
          <Button variant="link" size="sm" className="h-auto px-0" onClick={() => setEveryone((on) => !on)}>
            {everyone ? "Only this closer's" : "Search every closer"}
          </Button>
        </div>
      ) : null}
      <CommandList className="max-h-[min(60vh,26rem)]">
        <CommandEmpty>
          {failed ?? (rows ? "No meeting matches within 30 days of it." : "Loading meetings…")}
        </CommandEmpty>
        {rows?.map((meeting) => (
          <CommandItem
            key={meeting.meetingId}
            value={`${meeting.label} ${meeting.closerName ?? ""} ${recordedText(meeting.scheduledAt)} ${meeting.meetingId}`}
            onSelect={() =>
              onPick({
                meetingId: meeting.meetingId,
                label: meeting.label,
                scheduledAt: meeting.scheduledAt,
                status: meeting.status,
              })
            }
          >
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium" translate="no">
                {meeting.label}
              </span>
              {meeting.closerName ? (
                <span className="block truncate text-[13px] text-muted-foreground">
                  Booked with <span translate="no">{meeting.closerName}</span>
                  {meeting.emailMatch ? " · Email on the call" : null}
                </span>
              ) : null}
            </span>
            <span className="text-[13px] text-muted-foreground">
              {meetingStatusConfig[meeting.status === "scheduled" ? "not_recorded" : meeting.status].label}
            </span>
            <span className="font-condensed text-[14px] tabular-nums">{recordedText(meeting.scheduledAt)}</span>
          </CommandItem>
        ))}
        {cut ? (
          <p className="px-3 py-2 text-[13px] text-muted-foreground">Only the nearest 100 on each side are listed.</p>
        ) : null}
      </CommandList>
    </CommandDialog>
  );
}
