"use client";

import { useState } from "react";
import Link from "next/link";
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
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { CARD, Code, LABEL } from "@/app/workspace/team/_components/team-ui";
import { useNow } from "@/hooks/use-now";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { NoteLine, StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import type { ProviderStatus } from "./booking-provider-card";
import { UnfinishedForms } from "./calvana-recovery";

export function CalvanaInbox({ status }: { status: ProviderStatus }) {
  const now = useNow();
  const clear = !status.held.length && !status.cancellations.length && !status.requests.length;
  return (
    <div className={CARD}>
      {clear ? (
        <div className="grid gap-1 border-b px-4 py-5">
          <h2 className="text-[15px] font-semibold">No appointments need review</h2>
          <p className="text-sm text-muted-foreground">Held bookings, cancellations and pending requests appear here.</p>
        </div>
      ) : null}
      {status.cancellations.length > 0 && <CancellationReviews rows={status.cancellations} now={now} />}
      {status.held.length > 0 && <HeldDeliveries status={status} now={now} />}
      {status.selected === "calvana" && <UnfinishedForms now={now} />}
      {status.calvana?.approvedAt ? <BookingRecovery status={status} now={now} /> : (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <Link href="/workspace/booking/event-types?setup=calvana" className="font-semibold underline">Confirm the forms and calendars</Link> to check booking history.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Held deliveries
// ---------------------------------------------------------------------------

function CancellationReviews({ rows, now }: { rows: ProviderStatus["cancellations"]; now: number }) {
  const acknowledge = useMutation(api.calvana.settings.acknowledgeCancellation);
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <section aria-labelledby="calvana-cancel-review" className="border-b border-border px-4 py-3">
      <h3 id="calvana-cancel-review" className={LABEL}>
        Cancellations to review
      </h3>
      <NoteLine>
        Calvana canceled these calls. Magnus kept the deals open to protect an existing result or a change of
        host. Check each deal with its owner before marking it reviewed.
      </NoteLine>
      {rows.map((row) => (
        <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-1 text-sm">
          <Link
            className="underline underline-offset-2"
            href={`/workspace/pipeline/meetings/${row.meetingId}`}
          >
            Review call{row.at ? ` · ${formatCalendlyLastRefresh(row.at, now)}` : ""}
          </Link>
          <Button
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onClick={async () => {
              setBusy(row.id);
              try {
                await acknowledge({ id: row.id });
              } catch (error) {
                toast.error(getErrorMessage(error, "Couldn’t mark this cancellation reviewed."));
              } finally {
                setBusy(null);
              }
            }}
          >
            Mark reviewed
          </Button>
        </div>
      ))}
    </section>
  );
}

function HeldDeliveries({ status, now }: { status: ProviderStatus; now: number }) {
  const review = useMutation(api.calvana.inbox.review);
  const [busy, setBusy] = useState<string | null>(null);
  const [skip, setSkip] = useState<ProviderStatus["held"][number] | null>(null);
  const [repair, setRepair] = useState<ProviderStatus["held"][number] | null>(null);
  const zone = status.calvana?.timezone ?? "UTC";
  const time = (at?: number) =>
    at
      ? new Intl.DateTimeFormat("en-US", {
          timeZone: zone,
          dateStyle: "medium",
          timeStyle: "short",
        }).format(at)
      : "No appointment";

  const outdated = !!repair?.proposal?.program && repair.proposal.setupVersion !== status.version;
  const decide = async (id: Id<"calvanaReceipts">, decision: "retry" | "dismiss", setupVersion?: number) => {
    setBusy(id);
    try {
      await review({ id, decision, setupVersion });
      toast.success(decision === "retry" ? "Sent back for processing." : "Skipped in Magnus.");
      setSkip(null);
      setRepair(null);
    } catch (error) {
      toast.error(getErrorMessage(error, "This delivery didn’t change."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="calvana-held" className="border-b border-border py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 px-4 pb-1">
        <h3 id="calvana-held" className={LABEL}>
          Held for review
        </h3>
        <StatusWord tone="warning">
          {status.held.length}
          {status.hasMoreHeld ? "+" : ""}
        </StatusWord>
      </div>
      <NoteLine className="px-4 pb-1.5">
        Magnus didn’t apply these Calvana changes. Fix the cause, then retry. Skipping leaves the booking
        untouched in Calvana.
      </NoteLine>
      <ul>
        {status.held.map((row) => (
          <li
            key={row.id}
            className="grid gap-1 px-4 py-2 @lg:grid-cols-[minmax(0,1fr)_auto] @lg:items-center @lg:gap-x-3"
          >
            <div className="min-w-0">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <Code>{row.type}</Code>
                <span className="text-[13px] text-muted-foreground">
                  {formatCalendlyLastRefresh(row.receivedAt, now)}
                </span>
              </span>
              <span className="block text-[13px] text-pretty">{row.reason ?? "No reason recorded."}</span>
              {row.proposal?.program ? (
                <p className="text-[13px]">
                  {time(row.proposal.after)} · {zone} · {row.proposal.afterHost} · {row.proposal.program}
                  {row.proposal.afterCloser && <span className="block wrap-anywhere">Magnus closer · {row.proposal.afterCloser}</span>}
                </p>
              ) : null}
              <span className="block truncate font-mono text-[12px] text-muted-foreground">
                {row.subjectId}
              </span>
            </div>
            {row.waitingFor ? (
              <span className="text-xs text-muted-foreground">Check the request below</span>
            ) : (
              <div className="flex gap-1.5">
                {row.proposal && !row.mayReview ? (
                  <span className="text-xs text-muted-foreground">Needs the workspace owner</span>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => (row.proposal ? setRepair(row) : void decide(row.id, "retry"))}
                  >
                    {busy === row.id ? <Spinner data-icon="inline-start" /> : null}
                    {row.proposal ? "Review appointment" : "Retry"}
                  </Button>
                )}
                {!row.proposal?.requiresOwner ? (
                  <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => setSkip(row)}>
                    Skip
                  </Button>
                ) : null}
              </div>
            )}
          </li>
        ))}
      </ul>
      <AlertDialog
        open={repair !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRepair(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {outdated ? "Refresh this appointment?" : repair?.proposal?.program
                ? "Import this Calvana booking?"
                : "Match this appointment to Calvana?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {outdated ? "Booking setup has changed. Get the latest host and program, then review them before importing." : repair?.proposal?.program
                ? "Magnus will process the original signed booking and any later updates. No invitation will be sent."
                : "Magnus will recheck the invitation before updating the CRM. No invitation will be sent. Earlier changes may be missing."}{" "}
              Times shown in {zone}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {repair?.proposal ? (
            <div className="grid gap-3 text-sm">
              {!repair.proposal.program ? (
                <div className="rounded-lg border p-3">
                  <p className="font-medium">In Magnus</p>
                  <p>
                    {time(repair.proposal.before)} {repair.proposal.beforeHost}
                  </p>
                </div>
              ) : null}
              <div className="rounded-lg border p-3 wrap-anywhere">
                <p className="font-medium">In Calvana · {repair.proposal.status}</p>
                <p>{time(repair.proposal.after)}</p>
                <p>Host · {repair.proposal.afterHost}</p>
              </div>
              {repair.proposal.program && (
                <div className="rounded-lg border p-3 wrap-anywhere">
                  <p className="font-medium">Import into Magnus</p>
                  <p>Closer · {repair.proposal.afterCloser ?? "Refresh to see the closer"}</p>
                  <p>Program · {repair.proposal.program}</p>
                </div>
              )}
              <p className="text-muted-foreground">
                {outdated ? "These are the previous details. Refreshing won’t import the booking." : repair.proposal.program
                  ? "Check the Magnus closer and program before importing this appointment."
                  : repair.proposal.status === "cancelled"
                    ? "Mark this invitation canceled in Magnus."
                    : repair.proposal.before
                      ? "Keep the earlier slot in the call history and use the verified time and host."
                      : "Import the current appointment without creating new acquisition credit."}
              </p>
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy !== null}
              onClick={(event) => {
                event.preventDefault();
                if (repair) void decide(repair.id, "retry", repair.proposal?.setupVersion);
              }}
            >
              {outdated ? "Refresh details" : "Verify and apply"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={skip !== null} onOpenChange={(open) => (open ? null : setSkip(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Skip this change in Magnus?</AlertDialogTitle>
            <AlertDialogDescription>
              Magnus won’t apply it to the CRM. The booking stays as it is in Calvana, and later changes to it
              still arrive.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy !== null}
              onClick={(event) => {
                event.preventDefault();
                if (skip) void decide(skip.id, "dismiss");
              }}
            >
              Skip
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function BookingRecovery({ status, now }: { status: ProviderStatus; now: number }) {
  const reconcile = useMutation(api.calvana.sync.reconcile);
  const resolve = useMutation(api.calvana.scheduling.resolve);
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{
    row: ProviderStatus["requests"][number];
    receipt?: ProviderStatus["held"][number];
  } | null>(null);
  const unresolved = status.requests.filter((r) => r.state === "uncertain" || now - r.updatedAt >= 300_000);
  const run = async () => {
    setBusy(true);
    try {
      if (review) {
        const { row, receipt } = review;
        await resolve({ id: row.id, updatedAt: row.updatedAt, receiptId: receipt?.id });
        toast.success("Review recorded. No request was sent to Calvana.");
        setReview(null);
      } else {
        await reconcile({ days });
        toast.success("Checking Calvana bookings. Unmatched calls will appear here for review.");
      }
    } catch (error) {
      toast.error(getErrorMessage(error, "Check the connection and try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="border-b border-border px-4 py-3 text-sm">
      <h3 className={LABEL}>Check booking history</h3>
      <p className="mt-1 text-[13px] text-muted-foreground">
        Refresh attendance and find missing calls. No invitations will be sent.
        {status.calvana?.lastScanAt
          ? " Last checked " + formatCalendlyLastRefresh(status.calvana.lastScanAt, now) + "."
          : ""}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <NativeSelect
          aria-label="Booking history"
          value={days}
          onChange={(e) => {
            const value = Number(e.target.value);
            if (value === 7 || value === 30 || value === 90) setDays(value);
          }}
        >
          {[7, 30, 90].map((d) => (
            <NativeSelectOption key={d} value={d}>
              Past {d} days
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || status.calvana?.scanning}
          onClick={() => void run()}
        >
          {status.calvana?.scanning ? "Checking…" : "Check bookings"}
        </Button>
      </div>
      {unresolved.length > 0 && (
        <div className="mt-4">
          <h3 className={LABEL}>Requests awaiting confirmation</h3>
          <p className="my-1 text-[13px] text-muted-foreground">
            Check Calvana first. The change may already have gone through.
          </p>
          <ul className="divide-y">
            {unresolved.map((row) => (
              <li className="py-2" key={row.id}>
                <p className="font-medium">
                  {row.operation.replaceAll("_", " ")} · {new Date(row.at).toLocaleString()}
                </p>
                {row.start && <p className="text-xs">Call time · {new Date(row.start).toLocaleString()}</p>}
                {row.bookingId && <code className="text-xs">{row.bookingId}</code>}
                <div className="mt-2 flex flex-wrap gap-2">
                  {status.held
                    .filter((r) => r.waitingFor === row.id)
                    .map((receipt) => (
                      <Button
                        key={receipt.id}
                        size="sm"
                        variant="outline"
                        onClick={() => setReview({ row, receipt })}
                      >
                        Match {receipt.subjectId}
                      </Button>
                    ))}
                  <Button size="sm" variant="outline" onClick={() => setReview({ row })}>
                    Close after checking
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <AlertDialog
        open={review !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setReview(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {review?.receipt ? "Match this invitation?" : "Finish checking this request?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {review?.receipt
                ? "Confirm that the person, time, calendar and host in Calvana match the request. Magnus will process that invitation once."
                : "Confirm that you checked the outcome in Calvana. This releases the request and lets pending updates run. It won’t send the request again."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                void run();
              }}
            >
              Confirm review
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
