"use client";

import { useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useMutation, usePaginatedQuery, type PaginatedQueryItem } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { ArchiveIcon, CircleAlertIcon, FilePenLineIcon } from "lucide-react";
import { AppointmentDialog, AppointmentQueue } from "./appointment-queue";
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
import { TranslatableText } from "@/components/translatable-text";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { CARD, LABEL } from "@/app/workspace/team/_components/team-ui";
import { useNow } from "@/hooks/use-now";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { NoteLine } from "@/app/workspace/settings/_components/settings-ui";
import type { ProviderStatus } from "./booking-provider-card";
import { UnfinishedForms } from "./calvana-recovery";

const queue = api.calvana.inboxQueue;
const UpcomingImportDialog = dynamic(() => import("./upcoming-import-dialog"));
const BookingCheckDialog = dynamic(() => import("./booking-check-dialog"));

export function CalvanaInbox({ status }: { status: ProviderStatus }) {
  const now = useNow();
  const [selected, setSelected] = useState("attention");
  const [importing, setImporting] = useState(false);
  const importTrigger = useRef<HTMLButtonElement>(null);
  const [checking, setChecking] = useState(false);
  const checkTrigger = useRef<HTMLButtonElement>(null);
  const zone = status.calvana?.timezone ?? "UTC";
  const tab = selected === "forms" && status.selected !== "calvana" ? "attention" : selected;
  const tabs = [
    { id: "attention", title: "Needs attention", icon: CircleAlertIcon, count: status.attentionCount, more: status.moreAttention },
    { id: "history", title: "Historical imports", icon: ArchiveIcon, count: status.historyCount, more: status.moreHistory },
    ...(status.selected === "calvana" ? [{ id: "forms", title: "Unfinished forms", icon: FilePenLineIcon, count: 0, more: false }] : []),
  ];
  return (
    <div className={CARD}>
      <div role="group" aria-label="Inbox categories" className="grid grid-cols-2 border-b bg-muted/30 @lg:flex">
        {tabs.map(({ id, title, icon: Icon, count, more }) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => setSelected(id)}
            className="flex min-h-12 flex-wrap items-center justify-center gap-1.5 border-b-2 border-transparent px-2 py-2 text-[13px] font-semibold text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset aria-pressed:border-primary aria-pressed:bg-card aria-pressed:text-foreground @max-lg:odd:last:col-span-2 @lg:px-4">
            <Icon className="hidden size-4 @lg:block" aria-hidden />
            {title}
            {(count > 0 || more) && <span className="rounded bg-foreground/7 px-1.5 text-xs leading-5 tabular-nums">{count ? count + (more ? "+" : "") : "…"}</span>}
          </button>
        ))}
      </div>
      {tab === "forms" ? (status.paused
        ? <p className="px-4 py-5 text-sm">Unfinished forms are unavailable while bookings are paused.</p>
        : <UnfinishedForms now={now} />) : (
        <>
          {tab === "attention" && status.selected === "calvana" && (
            <section className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
              <div className="max-w-2xl">
                <h2 className="text-[15px] font-semibold">Upcoming calls booked before the switch</h2>
                <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                  Check Calvana for upcoming calls missing from Magnus. Review the host and program before importing. No invitations will be sent.
                </p>
              </div>
              {status.calvana?.approvedAt && !status.calvana.needsRefresh && !status.calvana.syncError ? (
                <div className="flex flex-wrap gap-2">
                  <Button ref={checkTrigger} size="sm" variant="outline" onClick={() => setChecking(true)}>Check booking</Button>
                  <Button ref={importTrigger} size="sm" variant="outline" onClick={() => setImporting(true)}>Review upcoming calls</Button>
                </div>
              ) : (
                <Link className="text-sm font-semibold underline" href="/workspace/booking/providers?provider=calvana">
                  Check Calvana setup
                </Link>
              )}
            </section>
          )}
          <div className="border-b px-4 py-3">
            <h2 className="text-[15px] font-semibold">{tab === "history" ? "Optional imports from Calvana" : "Booking changes to review"}</h2>
            <p className="mt-1 max-w-3xl text-[13px] leading-5 text-muted-foreground">
              {tab === "history"
                ? "These calls started over 24 hours ago. Calvana listed them as scheduled, but Magnus had no matching invitation when it checked. Review the prospect and look for duplicates before importing. Dismiss calls you don’t need in Magnus."
                : "Check missing calls and updates Magnus couldn’t apply. Open an appointment to compare it with your CRM. Resolve the cause before retrying."}
            </p>
          </div>
          {tab === "attention" && <><CancellationReviews now={now} /><Requests status={status} /></>}
          <AppointmentQueue key={tab} status={status} history={tab === "history"} />
          {status.calvana?.approvedAt ? <BookingRecovery status={status} now={now} /> : (
            <p className="border-t px-4 py-3 text-sm text-muted-foreground">
              <Link href="/workspace/booking/event-types?setup=calvana" className="font-semibold underline">Confirm the forms and calendars</Link> to check booking history.
            </p>
          )}
        </>
      )}
      {importing && <UpcomingImportDialog zone={zone} trigger={importTrigger} close={() => setImporting(false)} />}
      {checking && <BookingCheckDialog zone={zone} trigger={checkTrigger} close={() => setChecking(false)} />}
    </div>
  );
}

function CancellationReviews({ now }: { now: number }) {
  const { results: rows, status, loadMore } = usePaginatedQuery(queue.cancellationPage, {}, { initialNumItems: 10 });
  const acknowledge = useMutation(api.calvana.settings.acknowledgeCancellation);
  const [busy, setBusy] = useState<string | null>(null);
  if (!rows.length && status !== "CanLoadMore") return null;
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
      {status === "CanLoadMore" && <Button variant="outline" size="sm" onClick={() => loadMore(10)}>Load more cancellations</Button>}
    </section>
  );
}

type Match = PaginatedQueryItem<typeof queue.matches>;
type Request = ProviderStatus["requests"][number];

function Matches({ row, choose }: { row: Request; choose: (receipt: Match) => void }) {
  const { results, status, loadMore } = usePaginatedQuery(queue.matches, { id: row.id }, { initialNumItems: 10 });
  return (
    <>
      {results.map((receipt, index) => (
        <Button key={receipt.id} size="sm" variant="outline" onClick={() => choose(receipt)}>
          <TranslatableText>{results.length === 1 ? "Review possible match" : `Review possible match ${index + 1}`}</TranslatableText>
        </Button>
      ))}
      {status === "CanLoadMore" && <Button size="sm" variant="outline" onClick={() => loadMore(10)}>Load more matches</Button>}
    </>
  );
}

function Requests({ status }: { status: ProviderStatus }) {
  const { stalledBefore } = status;
  const zone = status.calvana?.timezone ?? "UTC";
  const uncertain = usePaginatedQuery(queue.requests, { state: "uncertain", stalledBefore: 0 }, { initialNumItems: 10 });
  const sending = usePaginatedQuery(queue.requests, { state: "sending", stalledBefore }, { initialNumItems: 10 });
  const unresolved = [...uncertain.results, ...sending.results];
  const more = [uncertain, sending].filter((page) => page.status === "CanLoadMore");
  const resolve = useMutation(api.calvana.scheduling.resolve);
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{ row: Request; receipt?: Match } | null>(null);
  const run = async () => {
    if (!review) return;
    setBusy(true);
    try {
      const { row, receipt } = review;
      await resolve({ id: row.id, updatedAt: row.updatedAt, receiptId: receipt?.id });
      toast.success("Review recorded. No request was sent to Calvana.");
      setReview(null);
    } catch (error) {
      toast.error(getErrorMessage(error, "Check the request and try again."));
    } finally {
      setBusy(false);
    }
  };
  if (!unresolved.length && !review) return null;
  return (
    <section className="border-b px-4 py-3 text-sm">
      {unresolved.length > 0 && (
        <div>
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
                {row.start && <p className="text-xs">Call time · {new Date(row.start).toLocaleString("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "short" })} · {zone}</p>}
                {row.bookingId && <code className="text-xs">{row.bookingId}</code>}
                <div className="mt-2 flex flex-wrap gap-2">
                  {row.operation === "create" && <Matches row={row} choose={(receipt) => setReview({ row, receipt })} />}
                  <Button size="sm" variant="outline" onClick={() => setReview({ row })}>
                    Close after checking
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {more.length > 0 && <Button variant="outline" size="sm" onClick={() => more.forEach((page) => page.loadMore(10))}>Load more requests</Button>}
        </div>
      )}
      {review?.receipt ? (
        <AppointmentDialog row={review.receipt} version={status.version} zone={zone}
          close={() => setReview(null)} match={{ confirm: run, busy }} />
      ) : <AlertDialog
        open={review !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setReview(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Finish checking this request?</AlertDialogTitle>
            <AlertDialogDescription>
              Confirm that you checked the outcome in Calvana. This releases the request and lets pending updates run. It won’t send the request again.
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
      </AlertDialog>}
    </section>
  );
}

function BookingRecovery({ status, now }: { status: ProviderStatus; now: number }) {
  const reconcile = useMutation(api.calvana.sync.reconcile);
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await reconcile({ days });
      toast.success("Checking Calvana. Missing calls will appear in the Inbox.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Check the connection and try again."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="border-t bg-muted/20 px-4 py-4 text-sm">
      <h3 className={LABEL}>Check booking history</h3>
      <p className="mt-1 text-[13px] text-muted-foreground">
        Refresh attendance and find missing calls by start date. This won’t import missing calls or send invitations.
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
    </section>
  );
}
