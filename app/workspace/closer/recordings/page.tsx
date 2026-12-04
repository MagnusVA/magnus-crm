import { Suspense } from "react";
import { RecordingsDesk } from "@/components/fathom/desk/recordings-desk";
import { RecordingsDeskSkeleton } from "@/components/fathom/desk/recordings-desk-skeleton";
import { requireRole } from "@/lib/auth";

export const instant = false;

/** A closer's own recordings waiting for them. */
export default async function CloserRecordingsPage() {
  await requireRole(["closer"]);
  return (
    <Suspense fallback={<RecordingsDeskSkeleton />}>
      <RecordingsDesk />
    </Suspense>
  );
}
