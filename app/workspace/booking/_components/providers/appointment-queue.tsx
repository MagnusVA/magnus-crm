"use client";

import { useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, usePaginatedQuery } from "convex/react";
import type { FunctionArgs } from "convex/server";
import { CheckCircle2Icon, SearchIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { getErrorMessage } from "@/lib/errors";
import type { ProviderStatus } from "./booking-provider-card";
import type { InboxRow } from "./appointment-dialog";

export const AppointmentDialog = dynamic(() => import("./appointment-dialog"));
const BookingCheckDialog = dynamic(() => import("./booking-check-dialog"));
const queue = api.calvana.inboxQueue;
type Group = FunctionArgs<typeof queue.list>["group"];
const limit = 20;

function useRows(group: Group, cutoff: number, history: boolean) {
  return usePaginatedQuery(queue.list, history === (group === "history") ? { group, cutoff } : "skip",
    { initialNumItems: 10 });
}

function kind(row: InboxRow) {
  if (row.canSkipRoster) return "Host list unverified";
  if (row.checkOnly) return "Check booking history";
  if (row.contactReview) return row.type.startsWith("booking.") ? "Booking on hold" : "Form on hold";
  if (row.waitingFor) return "Unmatched request";
  if (row.proposal?.requiresOwner) return "Owner review";
  if (row.related) return "Related activity";
  if (row.snapshot) return row.reason?.includes("changed") ? "Recheck needed" : "Missing call";
  if (row.type === "booking.created") return "New booking";
  if (row.type.startsWith("booking.")) return "Booking update";
  if (row.type.startsWith("submission.")) return "Form update";
  return "Contact update";
}

function guidance(row: InboxRow) {
  if (row.canSkipRoster) return "Magnus couldn’t verify the host list at booking time. Check the invitation before skipping it.";
  if (row.checkOnly) return "Compare this invitation with its other changes in Check booking.";
  if (row.contactReview === "phone") return "The phone number matches someone in Magnus, but the email differs.";
  if (row.contactReview) return "Magnus kept this update for review because the contact details couldn’t be verified.";
  if (row.related) return "New activity exists for this booking. Check for a linked call before importing.";
  if (row.waitingFor) return "This booking is waiting on a request that is no longer open. Check Calvana and contact support with the booking reference.";
  if (row.proposal?.requiresOwner && !row.mayReview) return "Ask the workspace owner to verify this change.";
  if (row.snapshot && row.reason?.startsWith("Untracked call.")) return "Check for an existing call in Magnus before importing.";
  if (row.reason?.startsWith("The local history changed.") || row.reason?.startsWith("The booking changed."))
    return "This review is out of date. Check booking history again for the date of this call.";
  return row.reason ?? "Check this update before retrying.";
}

type Confirmation = { rows: InboxRow[]; bulk: boolean };

export function AppointmentQueue({ status, history }: { status: ProviderStatus; history: boolean }) {
  const zone = status.calvana?.timezone ?? "UTC";
  const time = new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "short" });
  const date = (row: InboxRow) => row.proposal?.after ? time.format(row.proposal.after) : "Received " + time.format(row.receivedAt);
  // Each group has its own cursor. An unusually long group never prevents
  // the others from returning their first page.
  const [cutoff, setCutoff] = useState(status.cutoff);
  const regroup = (status.latestHistoryAt ?? 0) >= cutoff;
  const pages = [
    useRows("owner", cutoff, history), useRows("events", cutoff, history),
    useRows("recent", cutoff, history), useRows("reviewed", cutoff, history),
    useRows("unknown", cutoff, history), useRows("incomplete", cutoff, history),
    useRows("waiting", cutoff, history), useRows("history", cutoff, history),
  ];
  const active = history ? pages.slice(-1) : pages.slice(0, -1);
  const all = active.flatMap((page) => page.results);
  const loading = active.some((page) => page.status === "LoadingFirstPage");
  const loadingMore = active.some((page) => page.status === "LoadingMore");
  const more = active.filter((page) => page.status === "CanLoadMore");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [review, setReview] = useState<InboxRow | null>(null);
  const checkTrigger = useRef<HTMLButtonElement | null>(null);
  const [busy, setBusy] = useState(false);
  const decide = useMutation(api.calvana.inbox.review);
  const dismiss = useMutation(api.calvana.inbox.dismissHistory);
  const category = (row: InboxRow) => history ? row.proposal?.afterHost || "Unknown host" : kind(row);
  const options = [...new Set(all.map(category).concat(filter).filter(Boolean))].sort();
  const needle = search.trim().toLowerCase();
  const rows = all.filter((row) => {
    const p = row.proposal;
    return (!filter || category(row) === filter) && (!needle || [
      date(row), row.subjectId, row.type, kind(row), guidance(row), p?.afterHost, p?.afterCloser, p?.program, p?.calendar, p?.form,
    ].join(" ").toLowerCase().includes(needle));
  });
  const eligible = rows.filter((row) => row.canDismiss);
  const chosen = eligible.filter((row) => selected.includes(row.id));
  const checked = chosen.length > 0 && chosen.length === Math.min(limit, eligible.length);

  async function submit(choice: Confirmation) {
    setBusy(true);
    try {
      if (choice.bulk) {
        await dismiss({ ids: choice.rows.map((row) => row.id) });
        setSelected([]);
        toast.success("Selected imports dismissed in Magnus.");
      } else {
        await decide({ id: choice.rows[0].id, decision: "dismiss" });
        toast.success("Skipped in Magnus.");
      }
      setConfirm(null);
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn’t dismiss this selection."));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  }

  if (!review && !confirm && loading && !all.length) return <p className="flex items-center gap-2 p-4 text-sm" role="status"><Spinner /> Loading appointments…</p>;
  if (!review && !confirm && !all.length && !more.length && !loadingMore && !history && status.attentionCount && !regroup) return null;

  return (
    <section aria-label={history ? "Historical appointments" : "Held updates"}>
      {regroup && <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm">
        Some calls are now over 24 hours old. Refresh to move them to Historical imports.
        <Button size="sm" variant="outline" onClick={() => { setSelected([]); setCutoff(status.cutoff); }}>Refresh list</Button>
      </div>}
      {(all.length > 0 || more.length > 0 || loadingMore) && (
        <div className="grid gap-2 border-b px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-[1_1_16rem]">
              <SearchIcon className="absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden />
              <Input aria-label="Search loaded appointments" placeholder="Search host, date or booking ID" className="h-8 pl-8"
                value={search} onChange={(e) => { setSearch(e.target.value); setSelected([]); }} />
            </div>
            <NativeSelect aria-label={history ? "Filter by host" : "Filter by issue"} value={filter} onChange={(e) => { setFilter(e.target.value); setSelected([]); }}>
              <NativeSelectOption value="">{history ? "All hosts" : "All issues"}</NativeSelectOption>
              {options.map((option) => <NativeSelectOption key={option} value={option}>{option}</NativeSelectOption>)}
            </NativeSelect>
            <p className="text-xs text-muted-foreground">Search covers {all.length} loaded · {zone}</p>
          </div>
          {history && all.some((row) => row.blocked) && <p className="text-xs text-warning-ink">Resolve outstanding requests in Needs attention before dismissing several imports.</p>}
          {history && eligible.length > 0 && (
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-[13px] font-medium">
                <Checkbox checked={checked || (chosen.length > 0 ? "indeterminate" : false)}
                  onCheckedChange={() => setSelected(checked ? [] : eligible.slice(0, limit).map((row) => row.id))} />
                <TranslatableText>{chosen.length ? chosen.length + " selected" : "Select " + Math.min(eligible.length, limit) + " eligible"}</TranslatableText>
              </label>
              <Button size="sm" variant="outline" disabled={!chosen.length || busy} onClick={() => setConfirm({ rows: chosen, bulk: true })}>
                Dismiss selected
              </Button>
            </div>
          )}
        </div>
      )}
      {!rows.length && (
        <div className="flex items-start gap-3 px-4 py-7">
          {!all.length && !more.length && <CheckCircle2Icon className="mt-0.5 size-5 text-primary" aria-hidden />}
          <div>
            <h3 className="text-[15px] font-semibold">{all.length || more.length ? "No matches on these pages" : history ? "No historical imports" : "Nothing needs attention"}</h3>
            <p className="mt-1 text-[13px] text-muted-foreground">{more.length ? "Load more appointments to keep looking." : all.length ? "Try a different search or clear the filter."
              : history ? "A history check can find past Calvana bookings missing from Magnus."
              : status.historyCount ? "Past calls are available separately under Historical imports." : "Changes that need a decision will appear here."}</p>
          </div>
        </div>
      )}
      <ul className="divide-y">
        {rows.map((row) => {
          const p = row.proposal;
          const booking = row.type.startsWith("booking.") && row.subjectId.startsWith("bkg_");
          const chosenRow = chosen.includes(row);
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 data-[selected=true]:bg-primary/5" data-selected={chosenRow}>
              {history && <Checkbox aria-label={"Select " + date(row) + " with " + (p?.afterHost ?? "unknown host")} checked={chosenRow}
                disabled={!row.canDismiss || (!chosenRow && chosen.length >= limit)}
                onCheckedChange={() => setSelected(chosenRow ? selected.filter((id) => id !== row.id) : [...selected, row.id])} />}
              <div className="min-w-0 flex-[1_1_18rem] wrap-anywhere">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-sm font-semibold tabular-nums">{date(row)}</span>
                  {p?.afterHost && <span className="text-sm">{p.afterHost}</span>}
                  {(!history || row.related) && <span className="text-xs font-medium text-warning-ink">{kind(row)}</span>}
                </div>
                <p className="mt-0.5 text-[13px]">{[p?.form, p?.calendar, p?.program, p?.attendance?.replaceAll("_", " ")].filter(Boolean).join(" · ")}</p>
                {(!history || row.related) && <p className="mt-0.5 text-[13px] text-muted-foreground">{guidance(row)}</p>}
                <p className="mt-1 text-xs text-muted-foreground">{p?.status ? p.status + " · " : row.type.replace(/[._]/g, " ") + " · "}<span className="select-all font-mono text-[11px]">{row.subjectId}</span></p>
              </div>
              <div className="ml-auto flex flex-wrap gap-1.5">
                {row.checkOnly ? <Button size="sm" variant="outline" onClick={(event) => {
                  checkTrigger.current = event.currentTarget;
                  setReview(row);
                }}>Check booking</Button> : booking ? <Button size="sm" variant="outline" onClick={() => setReview(row)}>Review appointment</Button> :
                  !row.waitingFor && row.mayReview && <Button size="sm" variant="outline" disabled={busy} onClick={async () => {
                    setBusy(true);
                    try {
                      await decide({ id: row.id, decision: "retry", setupVersion: p?.setupVersion, proposalRosterAt: row.proposalRosterAt });
                      toast.success("Update queued for processing.");
                    } catch (error) {
                      toast.error(getErrorMessage(error, "Couldn’t retry this update."));
                    } finally { setBusy(false); }
                  }}>Retry</Button>}
                {(!row.checkOnly || row.canSkipRoster) && !row.contactReview && !p?.requiresOwner && !row.waitingFor && <Button size="sm" variant="ghost" disabled={busy}
                  onClick={() => setConfirm({ rows: [row], bulk: false })}>{history ? "Dismiss" : "Skip"}</Button>}
              </div>
            </li>
          );
        })}
      </ul>
      {(more.length > 0 || loadingMore) && <div className="flex justify-center border-t p-3">
        <Button size="sm" variant="outline" disabled={loadingMore} onClick={() => more.forEach((page) => page.loadMore(10))}>
          {loadingMore && <Spinner />}<TranslatableText>Load more appointments</TranslatableText>
        </Button>
      </div>}
      {review?.checkOnly
        ? <BookingCheckDialog id={review.subjectId} receiptId={review.id} zone={zone} trigger={checkTrigger} close={() => setReview(null)} />
        : review && <AppointmentDialog row={review} version={status.version} zone={zone} close={() => setReview(null)} />}
      <AlertDialog open={!!confirm} onOpenChange={(open) => { if (!open && !busy) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm?.bulk ? `Dismiss ${confirm.rows.length} historical imports?` : history ? "Dismiss this historical import?" : "Skip this update in Magnus?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {history ? "These entries will leave the Inbox. No calls or deals will be added to CRM reports." : "Magnus won’t apply this change. Later updates may need review."} Calvana appointments stay unchanged. No invitations will be sent.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className="max-h-[35dvh] divide-y overflow-auto text-[13px]">{confirm?.rows.map((row) => (
            <li key={row.id} className="py-1">{date(row)} · {row.proposal?.afterHost || row.subjectId}</li>
          ))}</ul>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={(e) => { e.preventDefault(); if (confirm) void submit(confirm); }}>
              {history ? "Dismiss" : "Skip update"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
