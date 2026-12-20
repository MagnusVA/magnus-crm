"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAction } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "sonner";
import posthog from "@/lib/posthog-browser";
import { reportClientError } from "@/lib/observability/report-client-error";
import { MemberIdentity } from "@/app/workspace/_components/member-identity";
import type { MemberAvatarIdentity } from "@/app/workspace/_components/member-avatar";
import { getErrorMessage } from "@/lib/errors";
import { useCalvanaTeam } from "./calvana-team";

interface ReactivateUserDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: Id<"users">;
  userName: string;
  roleLabel: string;
  isCloser: boolean;
  userIdentity?: MemberAvatarIdentity;
}

export function ReactivateUserDialog({
  open,
  onOpenChange,
  userId,
  userName,
  roleLabel,
  isCloser,
  userIdentity,
}: ReactivateUserDialogProps) {
  const router = useRouter();
  const [isReactivating, setIsReactivating] = useState(false);
  const reactivateUser = useAction(api.workos.userManagement.reactivateUser);
  const calvana = useCalvanaTeam();

  const handleReactivate = async () => {
    setIsReactivating(true);
    try {
      const result = await reactivateUser({ userId });
      posthog.capture("team_member_reactivated", {
        reactivated_user_id: userId,
        outcome: result.outcome,
        calendly: result.calendly,
      });
      toast.success(
        result.outcome === "invitation_sent"
          ? `${userName} is reactivated. We sent them a new invitation to sign up.`
          : `${userName} is reactivated and can sign in again.`,
      );
      if (result.calendly === "cleared" && calvana.calendlyConnected) {
        toast.warning(
          calvana.selected
            ? `Their old Calendly member is linked to someone else or no longer exists. Link one again only if ${userName} still has Calendly meetings.`
            : `Their old Calendly member is linked to someone else or no longer exists. Link ${userName} to a Calendly member again.`,
        );
      }
      onOpenChange(false);
      router.refresh();
    } catch (error) {
      reportClientError(error, { flow: "team_user_reactivate" });
      toast.error(getErrorMessage(error, "Failed to reactivate user"));
    } finally {
      setIsReactivating(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !isReactivating && onOpenChange(next)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Reactivate team member?</AlertDialogTitle>
          <AlertDialogDescription>
            <strong>{userName}</strong> gets their access back as {roleLabel}, with the same
            meetings, payments and deals. If they had signed in before, they sign in with the same
            account. If not, we send them a new invitation.
            {isCloser
              ? " Their closer link stays out of the DM portal until you switch it on, and they reconnect Fathom themselves."
              : null}
            {isCloser && calvana.selected
              ? calvana.host(userId).state === "none"
                ? " New bookings use Calvana: assign them a Calvana host in Booking → Forms and hosts."
                : " New bookings use Calvana: review their Calvana host in Booking → Forms and hosts."
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {userIdentity ? <MemberIdentity identity={userIdentity} /> : null}

        <div className="flex justify-end gap-2">
          <AlertDialogCancel disabled={isReactivating}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              // Stay open, showing progress, until WorkOS answers.
              event.preventDefault();
              void handleReactivate();
            }}
            disabled={isReactivating}
          >
            {isReactivating && <Spinner data-icon="inline-start" />}
            {isReactivating ? "Reactivating..." : "Reactivate"}
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
