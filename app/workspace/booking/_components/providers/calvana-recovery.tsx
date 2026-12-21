"use client";

import { useRef, useState } from "react";
import { useAction, useMutation, usePaginatedQuery, type PaginatedQueryItem } from "convex/react";
import type { FunctionReturnType } from "convex/server";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { NoteLine } from "@/app/workspace/settings/_components/settings-ui";

type Item = PaginatedQueryItem<typeof api.calvana.recovery.page>;
type Details = NonNullable<FunctionReturnType<typeof api.calvana.recovery.review>>;
// undefined while loading, null when the attempt no longer needs follow-up.
type Review = { item: Item; details: Details | null | undefined };

const PAGE_SIZE = 20;

/**
 * Calvana forms a prospect started and didn't finish. Contact details stay in
 * the review dialog's memory only: nothing is cached, logged or sent.
 */
export function UnfinishedForms({ now }: { now: number }) {
  const { results: items, status, loadMore } = usePaginatedQuery(
    api.calvana.recovery.page,
    {},
    { initialNumItems: PAGE_SIZE },
  );
  const fetchReview = useAction(api.calvana.recovery.review);
  const dismiss = useMutation(api.calvana.recovery.dismiss);
  const [review, setReview] = useState<Review | null>(null);
  const [confirm, setConfirm] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  // Each open gets a ticket; a result for an older ticket is thrown away.
  const ticket = useRef(0);

  const close = () => {
    ticket.current += 1;
    setReview(null);
  };

  const open = async (item: Item) => {
    const mine = ++ticket.current;
    setReview({ item, details: undefined });
    try {
      const details = await fetchReview({ id: item.id });
      if (ticket.current === mine) setReview({ item, details });
    } catch (error) {
      if (ticket.current !== mine) return;
      close();
      toast.error(getErrorMessage(error, "Calvana couldn’t be checked. Try again."));
    }
  };

  const remove = async (id: Id<"calvanaObjects">) => {
    setBusy(true);
    try {
      await dismiss({ id });
      toast.success("Dismissed in Magnus.");
      setConfirm(null);
      if (review?.item.id === id) close();
    } catch (error) {
      toast.error(getErrorMessage(error, "This form wasn’t dismissed."));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Resume link copied.");
    } catch {
      toast.error("Couldn’t copy the link.");
    }
  };

  // Hide a review whose item left the list, e.g. dismissed by another admin.
  const active = review && items.some((item) => item.id === review.item.id) ? review : null;
  const details = active?.details;
  const resumeUrl = details?.resumeUrl ?? null;

  const canLoadMore = status === "CanLoadMore";
  const loadingMore = status === "LoadingMore";

  return (
    <section aria-label="Unfinished forms" className="py-2">
      <NoteLine className="px-4 pb-1.5">
        Prospects who started a Calvana form and didn’t book. They aren’t bookings, so they don’t count in
        reports. Review rechecks Calvana without saving anything, and Magnus never contacts them for you.
      </NoteLine>
      {status === "LoadingFirstPage" ? (
        <NoteLine role="status" className="flex items-center gap-2 px-4 py-2">
          <Spinner /> Loading unfinished forms…
        </NoteLine>
      ) : items.length === 0 ? (
        <NoteLine role="status" className="px-4 py-2">
          {canLoadMore || loadingMore
            ? "Nothing to follow up among the latest attempts. Older ones may still need a look."
            : "No unfinished forms. Prospects who start a form and don’t book show up here."}
        </NoteLine>
      ) : null}
      <ul>
        {items.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
            <span className="min-w-0 flex-1 text-[13px]">
              <span className="font-medium">{item.form}</span>
              {item.calendar ? <span className="text-muted-foreground"> · {item.calendar}</span> : null}
              <span className="text-muted-foreground"> · {formatCalendlyLastRefresh(item.at, now)}</span>
            </span>
            <span className="flex gap-1.5">
              <Button variant="outline" size="sm" onClick={() => void open(item)}>
                Review
              </Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirm(item)}>
                Dismiss
              </Button>
            </span>
          </li>
        ))}
      </ul>
      {canLoadMore || loadingMore ? (
        <div className="px-4 pt-1">
          <Button variant="ghost" size="sm" disabled={loadingMore} onClick={() => loadMore(PAGE_SIZE)}>
            {loadingMore ? <Spinner /> : null}
            {loadingMore ? "Loading…" : "Load older attempts"}
          </Button>
        </div>
      ) : null}

      <Dialog open={active !== null} onOpenChange={(next) => (next ? null : close())}>
        <DialogContent className="ph-no-capture">
          <DialogHeader>
            <DialogTitle>{active?.item.form ?? "Unfinished form"}</DialogTitle>
            <DialogDescription>
              Magnus rechecked Calvana just now. These details aren’t saved, and nothing is sent to the
              prospect.
            </DialogDescription>
          </DialogHeader>
          {details === undefined ? (
            <NoteLine role="status" className="flex items-center gap-2">
              <Spinner /> Checking Calvana…
            </NoteLine>
          ) : details === null ? (
            <NoteLine role="status">
              This prospect has since booked or no longer has an unfinished form. Nothing to follow up.
            </NoteLine>
          ) : (
            <div className="grid gap-3 text-sm">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">Name</dt>
                <dd className="break-words">{details.name}</dd>
                <dt className="text-muted-foreground">Email</dt>
                <dd className="break-words">{details.email}</dd>
                <dt className="text-muted-foreground">Phone</dt>
                <dd className="break-words">{details.phone}</dd>
              </dl>
              {details.resumeUrl ? (
                <NoteLine>
                  Anyone with the resume link can finish the form as this prospect. Share it only with them.
                </NoteLine>
              ) : (
                <NoteLine tone="warning">
                  No resume link is available. Check that the Calvana key includes the <code>links:read</code>{" "}
                  scope.
                </NoteLine>
              )}
            </div>
          )}
          {resumeUrl ? (
            <DialogFooter>
              <Button size="sm" onClick={() => void copy(resumeUrl)}>
                Copy resume link
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirm !== null} onOpenChange={(next) => (next || busy ? null : setConfirm(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Dismiss in Magnus?</AlertDialogTitle>
            <AlertDialogDescription>
              This only removes it from this list in Magnus. The form stays as it is in Calvana, and nothing
              is sent to the prospect.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                if (confirm) void remove(confirm.id);
              }}
            >
              Dismiss
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
