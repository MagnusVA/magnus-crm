"use client";

import { useCalvanaTeam } from "./calvana-team";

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

interface RemoveUserDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: Id<"users">;
  userName: string;
  userIdentity?: MemberAvatarIdentity;
  onSuccess?: () => void;
}

export function RemoveUserDialog({
  open,
  onOpenChange,
  userId,
  userName,
  userIdentity,
  onSuccess,
}: RemoveUserDialogProps) {
  const router = useRouter();
  const [isRemoving, setIsRemoving] = useState(false);
  const hasHost = useCalvanaTeam().host(userId).state !== "none";
  const removeUser = useAction(api.workos.userManagement.removeUser);

  const handleRemove = async () => {
    setIsRemoving(true);
    try {
      await removeUser({ userId });
      posthog.capture("team_member_deactivated", {
        deactivated_user_id: userId,
      });
      toast.success(`${userName} has been deactivated`);
      onOpenChange(false);
      onSuccess?.();
      // Re-run server components so the team list and nav reflect the deactivation
      router.refresh();
    } catch (error) {
      reportClientError(error, { flow: "team_user_remove" });
      toast.error(
        getErrorMessage(error, "Failed to deactivate user"),
      );
    } finally {
      setIsRemoving(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Deactivate team member?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to deactivate <strong>{userName}</strong>?
            They will lose access to the workspace. Their historical data
            (meetings, payments, opportunities) will be preserved.
            {hasHost ? " Move their upcoming calls and remove them from routing in Calvana. Deactivating them here releases their host mapping in Magnus only." : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {userIdentity ? <MemberIdentity identity={userIdentity} /> : null}

        <div className="flex justify-end gap-2">
          <AlertDialogCancel disabled={isRemoving}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={handleRemove}
            disabled={isRemoving}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {isRemoving && <Spinner data-icon="inline-start" />}
            {isRemoving ? "Deactivating..." : "Deactivate"}
          </AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
