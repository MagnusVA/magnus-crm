import { Suspense } from "react";
import { RecordingsDesk } from "@/components/fathom/desk/recordings-desk";
import { RecordingsDeskSkeleton } from "@/components/fathom/desk/recordings-desk-skeleton";
import { requireRole } from "@/lib/auth";

export const instant = false;

/** Every closer's recordings waiting for a person. */
export default async function OperationsRecordingsPage() {
  await requireRole(["tenant_master", "tenant_admin"]);
  return (
    <Suspense fallback={<RecordingsDeskSkeleton />}>
      <RecordingsDesk />
    </Suspense>
  );
}
