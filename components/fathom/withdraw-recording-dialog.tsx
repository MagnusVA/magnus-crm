"use client";

import { useState } from "react";
import { useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { getErrorMessage } from "@/lib/errors";

/** Confirms taking a recording Magnus linked on its own off this meeting. */
export default function WithdrawRecordingDialog({
  recordingId,
  expectedRevision,
  open,
  onOpenChange,
}: {
  recordingId: Id<"callRecordings">;
  expectedRevision: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const withdraw = useMutation(api.fathom.withdraw.withdraw);
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!pending) onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Take this recording off the meeting?</AlertDialogTitle>
          <AlertDialogDescription>
            Magnus matched it on its own. It goes back to the Recordings desk,
            and Magnus won&apos;t put it on this meeting again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={async (event) => {
              event.preventDefault();
              setPending(true);
              try {
                await withdraw({ recordingId, expectedRevision });
                onOpenChange(false);
                toast.success("Recording taken off this meeting");
              } catch (error) {
                toast.error(
                  getErrorMessage(error, "Couldn't take the recording off."),
                );
              } finally {
                setPending(false);
              }
            }}
          >
            {pending ? "Saving…" : "Not this call"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
