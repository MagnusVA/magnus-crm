"use client";

import { useEffect, useRef, useState } from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";

// A pending scheduling-link task's link is never read from the task itself:
// the booking settings may have switched or paused since it was issued, so
// every reveal reads `taskLinks.preview` and every copy asks `taskLinks.copy`
// for the link again, refused when the version this tab shows is stale.

export const TASK_LINK_UNAVAILABLE =
  "This link can’t be sent right now. New bookings may be paused, or the closer has no booking page for this deal’s program. An admin can check Settings → Integrations.";

/**
 * Writes the text to the clipboard. The ClipboardItem takes the pending
 * text, so Safari keeps the click's permission while the server answers.
 */
async function writeClipboard(text: Promise<string>) {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
    blob.catch(() => {});
    try {
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      return;
    } catch {
      // Fall through: rethrows the server's refusal, or tries writeText.
    }
  }
  const value = await text;
  await navigator.clipboard.writeText(value);
}

/**
 * Copies a pending task's current link. Without the version the tab shows,
 * it reads the current one first (a task row that shows no link). Toasts the
 * result and returns whether the link reached the clipboard.
 */
export function useCopyTaskLink() {
  const convex = useConvex();
  const issue = useMutation(api.closer.taskLinks.copy);
  return async (followUpId: Id<"followUps">, version?: number) => {
    let refused = false;
    const url = (async () => {
      try {
        const current =
          version ?? (await convex.query(api.closer.taskLinks.preview, { followUpId }))?.version;
        if (current === undefined) throw new Error(TASK_LINK_UNAVAILABLE);
        return await issue({ followUpId, version: current });
      } catch (error) {
        refused = true;
        throw error;
      }
    })();
    try {
      await writeClipboard(url);
      toast.success("Scheduling link copied");
      return true;
    } catch (error) {
      toast.error(
        refused
          ? getErrorMessage(error, "Couldn’t get the link. Refresh and try again.")
          : "Couldn’t copy the link. Select it and copy it instead.",
      );
      return false;
    }
  };
}

/**
 * A pending task's current link, kept live: undefined while loading, null
 * when it can't be sent. `copied` clears when the link changes.
 */
export function useTaskLink(followUpId: Id<"followUps"> | null) {
  const link = useQuery(api.closer.taskLinks.preview, followUpId ? { followUpId } : "skip");
  const copyTaskLink = useCopyTaskLink();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const key = followUpId && link ? `${followUpId}:${link.version}:${link.url}` : null;
  const copy = async () => {
    if (!followUpId || !link || !key) return false;
    const ok = await copyTaskLink(followUpId, link.version);
    if (ok) {
      setCopiedKey(key);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopiedKey(null), 2000);
    }
    return ok;
  };
  return { link, copied: key !== null && copiedKey === key, copy };
}

/** Why a pending task shows no link. */
export function TaskLinkUnavailable({ className }: { className?: string }) {
  return (
    <p role="status" className={cn("text-[0.8125rem] text-pretty text-muted-foreground", className)}>
      {TASK_LINK_UNAVAILABLE}
    </p>
  );
}

/** A pending task's link in a read-only field with Copy, or why it has none. */
export function TaskLinkField({
  followUpId,
  label = "Scheduling link",
  onCopied,
  className,
}: {
  followUpId: Id<"followUps">;
  label?: string;
  onCopied?: () => void;
  className?: string;
}) {
  const { link, copied, copy } = useTaskLink(followUpId);
  if (link === undefined) {
    return <Skeleton role="status" aria-label="Loading the link" className={cn("h-9", className)} />;
  }
  if (link === null) return <TaskLinkUnavailable className={className} />;
  return (
    <InputGroup className={className}>
      <InputGroupInput
        value={link.url}
        readOnly
        onFocus={(event) => event.currentTarget.select()}
        className="font-mono text-xs"
        aria-label={label}
      />
      <InputGroupAddon align="inline-end">
        <Button
          variant="ghost"
          size="sm"
          onClick={async () => {
            if (await copy()) onCopied?.();
          }}
          aria-label={copied ? "Link copied" : `Copy ${label.toLowerCase()}`}
        >
          {copied ? (
            <CheckIcon data-icon="inline-start" className="text-primary-ink" />
          ) : (
            <CopyIcon data-icon="inline-start" />
          )}
          {copied ? "Copied" : "Copy"}
        </Button>
      </InputGroupAddon>
    </InputGroup>
  );
}
