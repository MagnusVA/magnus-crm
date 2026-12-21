import type { Doc, Id } from "../convex/_generated/dataModel";

type Slot = Pick<Doc<"meetings">, "bookingProgramMappingStatus" | "bookingProgramName">;

// The label belongs on a booking read only. It is never written as a program.
export function bookedProgramLabel(meeting: Slot, fallback?: string) {
  return meeting.bookingProgramMappingStatus === "direct"
    ? "Direct · unassigned"
    : meeting.bookingProgramName ?? fallback;
}

export function callProgramLabel(
  meeting: Slot & Pick<Doc<"meetings">, "callProgram" | "soldProgramName">,
  fallback?: string,
) {
  return meeting.bookingProgramMappingStatus === "direct"
    ? meeting.callProgram?.name ?? meeting.soldProgramName ?? "Direct · unassigned"
    : bookedProgramLabel(meeting, fallback);
}

// A return on a deal can carry a different program. An intentional Direct
// selection must never silently default to that deal's first program.
export function paymentProgramId(
  meeting: Pick<Doc<"meetings">, "bookingProgramMappingStatus" | "bookingProgramId" | "callProgram">,
  fallback?: Id<"tenantPrograms">,
) {
  return meeting.bookingProgramMappingStatus === "direct"
    ? meeting.callProgram?.id
    : meeting.bookingProgramId ?? fallback;
}
