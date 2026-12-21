"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useAction, useMutation } from "convex/react";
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
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { CARD, CardHead, Code, LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { useNow } from "@/hooks/use-now";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import {
  ActionRow,
  FACT_FIGURE,
  Fact,
  Facts,
  NoteLine,
  StatusWord,
  type Tone,
} from "../settings-ui";
import type { ProviderStatus } from "./booking-provider-card";
import { UnfinishedForms } from "./calvana-recovery";

const CalvanaSetupDialog = dynamic(() => import("./calvana-setup-dialog"));

// Calvana deletes the pending setup once the signed test arrives, or lets it
// expire after five minutes. A little slack covers clock drift.
const TEST_WINDOW_MS = 5.5 * 60_000;

// ---------------------------------------------------------------------------
// Connect with a key, then wait for the signed test delivery
// ---------------------------------------------------------------------------

export type CalvanaTest = { since: number; generation: number | undefined } | null;
export type CalvanaTestPhase = "waiting" | "verified" | "timeout" | null;

/** Where the last connection test stands, read from the live status. */
export function calvanaTestPhase(
  status: ProviderStatus | undefined,
  test: CalvanaTest,
  now: number,
): CalvanaTestPhase {
  if (!test || !status) return null;
  const conn = status.calvana;
  if (!status.pending && conn?.verified && conn.generation !== test.generation) return "verified";
  if (now - test.since > TEST_WINDOW_MS) return "timeout";
  return "waiting";
}

export function CalvanaTestLine({ phase }: { phase: CalvanaTestPhase }) {
  if (phase === "waiting") {
    return (
      <NoteLine role="status" className="flex items-center gap-2">
        <Spinner aria-hidden="true" className="text-muted-foreground" />
        <span>Waiting for Calvana’s signed test delivery. This usually takes a few seconds.</span>
      </NoteLine>
    );
  }
  if (phase === "verified") {
    return <NoteLine role="status">Calvana delivered the signed test. The connection is verified.</NoteLine>;
  }
  if (phase === "timeout") {
    return (
      <NoteLine tone="danger" role="alert">
        No signed test arrived within five minutes. Check the Magnus endpoint under Calvana’s webhook
        deliveries, then connect again.
      </NoteLine>
    );
  }
  return null;
}

/**
 * The workspace API key, typed once and sent straight to the server. It is
 * never stored in the browser, logged or shown again; the field clears as
 * soon as the request leaves.
 */
export function CalvanaKeyForm({
  status,
  onStarted,
  onCancel,
  submitLabel = "Connect and test",
  primary,
}: {
  status: ProviderStatus;
  onStarted: (test: NonNullable<CalvanaTest>) => void;
  onCancel?: () => void;
  submitLabel?: string;
  primary?: boolean;
}) {
  const connect = useAction(api.calvana.connections.connect);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const apiKey = key.trim();
    if (!apiKey) {
      setError("Paste the workspace API key.");
      return;
    }
    setKey("");
    setError(null);
    setBusy(true);
    const test = { since: Date.now(), generation: status.calvana?.generation };
    try {
      await connect({ apiKey });
      onStarted(test);
    } catch (caught) {
      setError(getErrorMessage(caught, "Calvana didn’t accept the connection. Check the key and try again."));
    } finally {
      setBusy(false);
    }
  };

  // The server refuses a second test while one is live. `pending` can lag an
  // expired test, so it only explains and never blocks the form.
  const disabled = busy || !status.configured;
  return (
    <form onSubmit={submit} className="grid gap-3 px-4 py-3" autoComplete="off">
      <Field data-invalid={error ? true : undefined} className="gap-1.5">
        <FieldLabel htmlFor="calvana-api-key" className="text-[13px] font-normal text-muted-foreground">
          Workspace API key
        </FieldLabel>
        <Input
          id="calvana-api-key"
          name="calvana-api-key"
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          placeholder="calvana_live_…"
          value={key}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby="calvana-api-key-help"
          onChange={(event) => setKey(event.target.value)}
          className="max-w-md font-mono text-[13px]"
        />
        <FieldDescription id="calvana-api-key-help" className="text-[13px] leading-[1.45]">
          In Calvana, open Settings › Developers and create a dedicated key. Magnus encrypts it on the server
          and checks the connection with a signed test webhook.
        </FieldDescription>
        <details className="text-[13px] leading-relaxed text-muted-foreground">
          <summary className="cursor-pointer text-foreground">Which permissions does Magnus need?</summary>
          <ul className="mt-1.5 grid gap-1.5">
            <li>
              For setup and sync, choose <code>members:read</code>, <code>calendars:read</code>,{" "}
              <code>forms:read</code>, <code>bookings:read</code>, <code>submissions:read</code>,{" "}
              <code>prospects:read</code>, <code>webhooks:read</code> and <code>webhooks:write</code>.
            </li>
            <li>
              For staff scheduling, add <code>availability:read</code>, <code>bookings:create</code> and{" "}
              <code>bookings:write</code>.
            </li>
            <li>
              For contact edits and notes, add <code>prospects:write</code>. Resume links need{" "}
              <code>links:read</code>. Calvana reports need <code>analytics:read</code>.
            </li>
          </ul>
        </details>
      </Field>
      {error ? (
        <NoteLine tone="danger" role="alert">
          {error}
        </NoteLine>
      ) : null}
      {status.pending && !busy ? (
        <NoteLine role="status">
          A connection test may still be running. If nothing changes within five minutes, connect again.
        </NoteLine>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant={primary ? "default" : "outline"}
          className={cn(primary && "font-semibold")}
          disabled={disabled}
        >
          {busy ? <Spinner data-icon="inline-start" /> : null}
          <TranslatableText>{busy ? "Connecting…" : submitLabel}</TranslatableText>
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

function cardState(status: ProviderStatus, phase: CalvanaTestPhase): { word: string; tone: Tone } {
  const conn = status.calvana;
  if (phase === "waiting" || status.pending) return { word: "Testing", tone: "muted" };
  if (!conn) return { word: "Not connected", tone: "muted" };
  if (conn.syncError || !conn.verified) return { word: "Needs repair", tone: "danger" };
  if (!conn.ready) return { word: "Setup needed", tone: "warning" };
  return { word: "Connected", tone: "ok" };
}

/**
 * The Calvana connection: key and signed webhook, the catalog it last read,
 * the setup that maps it onto Magnus, and deliveries held for review. Setup
 * never changes where new bookings go; the Booking provider card does that.
 */
export function CalvanaConnection({ status }: { status: ProviderStatus }) {
  const refresh = useAction(api.calvana.connections.refresh);
  const [showKey, setShowKey] = useState(false);
  const [editing, setEditing] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [test, setTest] = useState<CalvanaTest>(null);
  const now = useNow();
  const phase = calvanaTestPhase(status, test, now);
  const conn = status.calvana;
  const state = cardState(status, phase);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refresh();
      toast.success("Calvana catalog refreshed.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Calvana couldn’t be refreshed."));
    } finally {
      setRefreshing(false);
    }
  };

  const keyForm = (
    <CalvanaKeyForm
      status={status}
      primary
      submitLabel={conn ? "Replace key and test" : "Connect and test"}
      onStarted={(started) => {
        setTest(started);
        setShowKey(false);
      }}
      onCancel={() => setShowKey(false)}
    />
  );

  return (
    <section aria-label="Calvana" className={CARD}>
      <CardHead title="Calvana">
        <StatusWord tone={state.tone}>{state.word}</StatusWord>
      </CardHead>

      {!status.configured ? (
        <div className="px-4 py-3">
          <NoteLine>
            Calvana isn’t available on this deployment yet. Ask your Magnus contact to enable it.
          </NoteLine>
        </div>
      ) : !conn ? (
        <>
          <div className="border-b border-border px-4 py-3 last:border-b-0">
            <NoteLine>
              Connect your workspace, then choose the forms, programs and hosts to use.
              New bookings stay with your current provider until you switch.
            </NoteLine>
          </div>
          {phase ? (
            <div className="border-b border-border px-4 py-2.5">
              <CalvanaTestLine phase={phase} />
            </div>
          ) : null}
          {showKey || phase === "timeout" ? keyForm : null}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-4">
            <div className="grid min-w-0 flex-[1_1_16rem] gap-1">
              <h3 className="text-sm font-semibold">Forms and hosts</h3>
              {conn.mappings ? (
                <NoteLine>
                  {plural(conn.mappings.forms.length, "form")} · {plural(conn.mappings.calendars.length, "calendar")} · {plural(conn.mappings.hosts.length, "host")}
                  {conn.analytics ? " · Reports enabled" : ""}
                </NoteLine>
              ) : null}
              {conn.ready ? <NoteLine>Ready for new bookings</NoteLine> : <NoteLine tone="warning">{conn.issue}</NoteLine>}
            </div>
            <Button
              ref={editButton}
              aria-haspopup="dialog"
              size="sm"
              variant={conn.ready ? "outline" : "default"}
              onClick={() => setEditing(true)}
              disabled={!conn.verified || refreshing}
            >
              {conn.mappings ? "Edit setup" : "Set up Calvana"}
            </Button>
          </div>
          {editing && (
            <CalvanaSetupDialog
              conn={conn}
              people={status.people}
              version={status.version}
              trigger={editButton}
              onDone={() => setEditing(false)}
            />
          )}
          <h3 className={cn(LABEL, "px-4 pt-3 pb-1")}>Connection</h3>
          <Facts>
            <Fact label="Workspace">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span>{conn.name}</span>
                <Code>{conn.workspaceId}</Code>
              </span>
            </Fact>
            <Fact label="Time zone">{conn.timezone}</Fact>
            <Fact
              label="Webhook"
              tip="Calvana signs each delivery. Magnus verified this endpoint with a signed test when it connected."
            >
              {conn.verified ? (
                <span>Signed deliveries verified</span>
              ) : (
                <span className="text-warning-ink">Not verified. Connect again to test it.</span>
              )}
            </Fact>
            <Fact label="Catalog" tip="The members, calendars and forms Magnus last read from Calvana.">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className={FACT_FIGURE}>{formatCalendlyLastRefresh(conn.checkedAt, now)}</span>
                <span className="text-[13px] text-muted-foreground">
                  {plural(conn.catalog.members.length, "member")} ·{" "}
                  {plural(conn.catalog.calendars.length, "calendar")} ·{" "}
                  {plural(conn.catalog.forms.length, "form")}
                </span>
              </span>
            </Fact>
            {conn.lastSyncAt || conn.syncError ? (
              <Fact label="Last sync">
                {conn.lastSyncAt ? (
                  <span className={FACT_FIGURE}>{formatCalendlyLastRefresh(conn.lastSyncAt, now)}</span>
                ) : null}
                {conn.syncError ? (
                  <span className="block text-[13px] text-danger-ink">{conn.syncError}</span>
                ) : null}
              </Fact>
            ) : null}
          </Facts>
          {phase ? (
            <div className="border-b border-border px-4 py-2.5">
              <CalvanaTestLine phase={phase} />
            </div>
          ) : null}
          {showKey ? <div className="border-b border-border">{keyForm}</div> : null}
        </>
      )}

      {status.configured ? (
        <ActionRow>
          {conn ? (
            <>
              <Button variant="outline" size="sm" onClick={handleRefresh} disabled={refreshing}>
                {refreshing ? <Spinner data-icon="inline-start" /> : null}
                <TranslatableText>{refreshing ? "Refreshing…" : "Refresh"}</TranslatableText>
              </Button>
              {showKey ? null : (
                <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setShowKey(true)}>
                  Replace key
                </Button>
              )}
            </>
          ) : showKey || phase === "timeout" ? null : (
            <Button
              size="sm"
              onClick={() => setShowKey(true)}
              disabled={phase === "waiting"}
            >
              Connect Calvana
            </Button>
          )}
        </ActionRow>
      ) : null}
      {conn && (
        <div className="border-t empty:hidden">
          {conn.approvedAt ? <BookingRecovery status={status} now={now} /> : null}
          {status.cancellations.length > 0 ? (
            <CancellationReviews rows={status.cancellations} now={now} />
          ) : null}
          {status.held.length > 0 ? <HeldDeliveries status={status} now={now} /> : null}
          {status.selected === "calvana" ? <UnfinishedForms now={now} /> : null}
        </div>
      )}
    </section>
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

  const decide = async (id: Id<"calvanaReceipts">, decision: "retry" | "dismiss") => {
    setBusy(id);
    try {
      await review({ id, decision });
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
                </p>
              ) : null}
              <span className="block truncate font-mono text-[12px] text-muted-foreground">
                {row.subjectId}
              </span>
            </div>
            {row.waitingFor ? (
              <span className="text-xs text-muted-foreground">Check request above</span>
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
              {repair?.proposal?.program
                ? "Import this Calvana booking?"
                : "Match this appointment to Calvana?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {repair?.proposal?.program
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
              <div className="rounded-lg border p-3">
                <p className="font-medium">In Calvana · {repair.proposal.status}</p>
                {repair.proposal.program ? <p>{repair.proposal.program}</p> : null}
                <p>
                  {time(repair.proposal.after)} {repair.proposal.afterHost}
                </p>
              </div>
              <p className="text-muted-foreground">
                {repair.proposal.program
                  ? "Approve this booking from an earlier link or outside the active booking window."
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
                if (repair) void decide(repair.id, "retry");
              }}
            >
              Verify and apply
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
