"use client";

import { useId, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ChevronDownIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { ConfirmRequest } from "@/app/workspace/pipeline/call-insights/_components/confirm-dialog";
import { detailLinkClass } from "@/app/workspace/closer/meetings/_components/detail-card";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { CARD, CardHead, LABEL, firstName, plural } from "@/app/workspace/team/_components/team-ui";
import { FACT_FIGURE, NoteLine, StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import {
  RateBar,
  RateFigure,
  SignalChip,
  connectionState,
  dayFormat,
  dayText,
  rateIsLow,
  waitingCandidate,
  whenText,
  type ChipTone,
  type ConnectionView,
} from "@/components/fathom/closer-fathom";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";

const ConfirmDialog = dynamic(() => import("@/app/workspace/pipeline/call-insights/_components/confirm-dialog"));

export type FathomCoverage = FunctionReturnType<typeof api.fathom.coverage.closers>;
type CloserRow = FathomCoverage["rows"][number];
type Miss = FunctionReturnType<typeof api.fathom.coverage.misses>["misses"][number];

const COLUMNS =
  "@3xl/closers:grid-cols-[minmax(0,1.3fr)_8.5rem_minmax(0,9.5rem)_6rem_minmax(0,1.5fr)_1.25rem]";

/** A login to approve first, then anything amber or red, then the rest; by name within each. */
function attention(row: CloserRow) {
  const connection = row.connection;
  if (waitingCandidate(connection)) return 0;
  if (
    connection?.status !== "active" ||
    connection.candidateBlockedReason ||
    connection.approvalInvalid ||
    rateIsLow(row.rate)
  )
    return 1;
  const { markedInternal7d, unmatched, failedReceipts, noResultLogged } = row.signals;
  if (markedInternal7d + unmatched + failedReceipts + noResultLogged > 0) return 2;
  return 3;
}

/** The chips that explain a closer's status or rate. */
function signalsFor(row: CloserRow): { tone: ChipTone; label: string }[] {
  const connection = row.connection;
  const chips: { tone: ChipTone; label: string }[] = [];
  if (connection?.status === "needs_reconnect") {
    chips.push({
      tone: "warn",
      label: connection.statusChangedAt
        ? `Access ended ${dayFormat.format(connection.statusChangedAt)}`
        : "Access ended",
    });
  }
  if (connection?.status === "active" && connection.candidate) {
    chips.push(
      connection.candidateBlockedReason
        ? { tone: "bad", label: "Approval refused" }
        : { tone: "warn", label: "Login waiting for approval" },
    );
  }
  if (connection?.historyImporting) chips.push({ tone: "info", label: "Importing history" });
  const { markedInternal7d, unmatched, failedReceipts, noResultLogged, otherRecorderDrops } = row.signals;
  if (failedReceipts > 0) chips.push({ tone: "bad", label: `Failed · ${failedReceipts}` });
  if (markedInternal7d > 0) chips.push({ tone: "warn", label: `Marked internal · ${markedInternal7d}` });
  if (unmatched > 0) chips.push({ tone: "warn", label: `To check · ${unmatched}` });
  if (noResultLogged > 0) chips.push({ tone: "warn", label: `No result logged · ${noResultLogged}` });
  if (connection?.approvalInvalid) chips.push({ tone: "bad", label: "Approval no longer valid" });
  else if (connection?.provenBy === "admin") chips.push({ tone: "info", label: "Approved other login" });
  if (otherRecorderDrops > 0) chips.push({ tone: "info", label: `Others' calls skipped · ${otherRecorderDrops}` });
  return chips;
}

/** The Fathom login shown under the closer's name. */
function accountLine(connection: ConnectionView | null) {
  if (connection?.status === "active" && connection.candidate) {
    return `${connection.candidate.email} · waiting for approval`;
  }
  if (connection?.accountEmail) return connection.accountEmail;
  if (connection?.status === "active") return "Login not confirmed yet";
  return "—";
}

/** A closer whose Fathom is switched on, or was and needs them back. */
const everConnected = (row: CloserRow) =>
  row.connection !== null && row.connection.status !== "disconnected" && row.connection.status !== "disconnecting";

/**
 * Who is recording: each connected closer with their status word, recording
 * rate, last recording and signals. A row opens in place: a login waiting for
 * approval, or the held calls without the closer's recording. The closers who
 * haven't connected are one line until someone opens it.
 */
export function FathomClosersCard({
  coverage,
  configured,
  now,
}: {
  coverage: FathomCoverage;
  configured: boolean;
  now: number;
}) {
  const rows = [...coverage.rows].sort((a, b) => attention(a) - attention(b) || a.name.localeCompare(b.name));
  const connected = rows.filter(everConnected);
  const others = rows.filter((row) => !everConnected(row)).sort((a, b) => a.name.localeCompare(b.name));
  // A login waiting for approval starts open; after that the admin chooses.
  const firstWaiting = rows.find((row) => waitingCandidate(row.connection))?.userId ?? null;
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  const openId = chosen === undefined ? firstWaiting : chosen;
  const [showOthers, setShowOthers] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const othersId = useId();
  const item = (row: CloserRow) => (
    <CloserRowItem
      key={row.userId}
      row={row}
      now={now}
      open={openId === row.userId}
      onToggle={() => setChosen(openId === row.userId ? null : row.userId)}
      onConfirm={setConfirm}
    />
  );

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/workspace/profile`);
      toast.success("Link copied. It opens their own Profile, where they connect Fathom.");
    } catch {
      toast.error("Couldn't copy the link.");
    }
  }

  return (
    <>
      <section aria-label="Closers" className={cn(CARD, "@container/closers")}>
        <CardHead title="Recording their calls" meta={plural(connected.length, "closer")} />
        <div className="flex flex-col gap-1 border-b border-border px-4 py-2.5 last:border-b-0">
          {!configured ? (
            <NoteLine tone="warning" role="status">
              Fathom isn&apos;t set up on this deployment yet, so closers can&apos;t connect. Rates still count recordings
              already in Magnus.
            </NoteLine>
          ) : null}
          <NoteLine>
            {connected.length
              ? "The rate is how many of a closer's held calls have their own recording. It turns amber under 80%, from 3 held calls up."
              : "No closer has connected Fathom yet."}
          </NoteLine>
          {coverage.capped ? <NoteLine>The list is partial: too many closers to read at once.</NoteLine> : null}
        </div>
        {connected.length ? (
          <>
            <div
              aria-hidden="true"
              className={cn("hidden min-h-7 items-end gap-x-3 border-b border-border px-4 pb-1 @3xl/closers:grid", COLUMNS)}
            >
              <span className={LABEL}>Closer</span>
              <span className={LABEL}>Fathom</span>
              <span className={LABEL}>Recording rate</span>
              <span className={LABEL}>Last recording</span>
              <span className={LABEL}>Signals</span>
            </div>
            <ul>{connected.map(item)}</ul>
          </>
        ) : null}
      </section>
      {others.length ? (
        <section aria-label="Closers without Fathom" className={cn(CARD, "@container/closers")}>
          <CardHead title="Not connected" meta={plural(others.length, "closer")}>
            <Button type="button" size="sm" variant="outline" onClick={() => void copyLink()}>
              Copy the link to send them
            </Button>
          </CardHead>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
            <p className="min-w-0 flex-1 basis-72 text-sm" translate="no">
              {others.map((row) => row.name).join(", ")}
            </p>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-6 px-0 text-[13px] text-foreground"
              aria-expanded={showOthers}
              aria-controls={othersId}
              onClick={() => setShowOthers(!showOthers)}
            >
              {showOthers ? "Hide their calls" : "Show their calls"}
            </Button>
          </div>
          <ul id={othersId} hidden={!showOthers} className="border-t border-border">
            {showOthers ? others.map(item) : null}
          </ul>
        </section>
      ) : null}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}

function CloserRowItem({
  row,
  now,
  open,
  onToggle,
  onConfirm,
}: {
  row: CloserRow;
  now: number;
  open: boolean;
  onToggle: () => void;
  onConfirm: (request: ConfirmRequest) => void;
}) {
  const detailId = useId();
  const state = connectionState(row.connection);
  const chips = signalsFor(row);
  const last = row.connection?.lastOwnRecordingAt;
  const chipList = (className: string) =>
    chips.length ? (
      <span className={cn("min-w-0 flex-wrap gap-1", className)}>
        {chips.map((chip) => (
          <SignalChip key={chip.label} tone={chip.tone}>
            {chip.label}
          </SignalChip>
        ))}
      </span>
    ) : null;

  return (
    <li className={cn("border-b border-border last:border-b-0", open && "bg-accent/40")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={onToggle}
        className={cn(
          "grid w-full grid-cols-[minmax(0,1fr)_auto_1.25rem] items-center gap-x-3 gap-y-1 px-4 py-2 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset @3xl/closers:min-h-11",
          COLUMNS,
        )}
      >
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-semibold" translate="no">
            {row.name}
          </span>
          <span className="truncate text-[13px] text-muted-foreground" translate="no">
            {accountLine(row.connection)}
          </span>
        </span>
        <span className="text-right @3xl/closers:text-left">
          <StatusWord tone={state.tone}>{state.word}</StatusWord>
        </span>
        <span className="hidden min-w-0 text-sm @3xl/closers:block">
          <RateFigure rate={row.rate} figureClass={FACT_FIGURE} />
          <RateBar rate={row.rate} />
        </span>
        <span className="hidden font-condensed text-[15px] font-semibold tabular-nums @3xl/closers:block">
          {last ? dayText(last, now) : <span className="text-muted-foreground">—</span>}
        </span>
        {chipList("hidden @3xl/closers:flex")}
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            "size-4 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
        <span className="col-span-2 min-w-0 text-sm @3xl/closers:hidden">
          <RateFigure rate={row.rate} figureClass={FACT_FIGURE} />
          <span className="text-[13px] text-muted-foreground">
            {" · last recording "}
            {last ? dayText(last, now) : "—"}
          </span>
        </span>
        {chipList("col-span-2 flex @3xl/closers:hidden")}
      </button>
      <div
        id={detailId}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows] duration-200 motion-reduce:transition-none",
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="border-t border-border bg-muted/30 px-4 py-3">
            {row.connection?.status === "active" && row.connection.candidate ? (
              <ApprovalPanel row={row} connection={row.connection} now={now} />
            ) : (
              <SectionErrorBoundary sectionName={`${row.name}'s missed calls`}>
                <MissesPanel row={row} open={open} now={now} onConfirm={onConfirm} />
              </SectionErrorBoundary>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}

function PanelLabel({ children }: { children: ReactNode }) {
  return <p className={cn(LABEL, "mb-2")}>{children}</p>;
}

function DetailFact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7rem_minmax(0,1fr)] items-baseline gap-3 py-1">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  );
}

/** A login waiting for the admin: what was seen, the check, and Approve or Reject. */
function ApprovalPanel({ row, connection, now }: { row: CloserRow; connection: ConnectionView; now: number }) {
  const approve = useMutation(api.fathom.closerConnections.approveCandidate);
  const reject = useMutation(api.fathom.closerConnections.rejectCandidate);
  const [busy, setBusy] = useState<null | "approve" | "reject">(null);
  const candidate = connection.candidate!;
  const blocked = connection.candidateBlockedReason;
  const first = firstName(row.name);
  const seenAt = candidate.recordingStartAt ?? candidate.seenAt;

  async function run(kind: "approve" | "reject") {
    setBusy(kind);
    try {
      if (!connection.grantId) throw new Error("This login changed since you opened it. Refresh and try again.");
      const pins = { connectionId: connection.connectionId, grantId: connection.grantId, email: candidate.email };
      if (kind === "approve") {
        await approve(pins);
        toast.success(`Approved. ${first}'s last 90 days under this login are importing.`);
      } else {
        await reject(pins);
        toast.success(`Rejected. ${first} can reconnect with the right Fathom login.`);
      }
    } catch (error) {
      toast.error(getErrorMessage(error, kind === "approve" ? "Couldn't approve the login." : "Couldn't reject the login."));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="grid gap-x-8 gap-y-4 @3xl/closers:grid-cols-2">
      <div className="min-w-0">
        <PanelLabel>Fathom login waiting for your approval</PanelLabel>
        <dl>
          <DetailFact label="Login">
            <span translate="no">{candidate.email}</span>
            {candidate.name ? <span className="text-[13px] text-muted-foreground"> · {candidate.name}</span> : null}
          </DetailFact>
          <DetailFact label="First seen">
            {candidate.callTitle ? <>&ldquo;{candidate.callTitle}&rdquo; · </> : null}
            <span className={FACT_FIGURE}>{whenText(seenAt, now)}</span>
          </DetailFact>
          <DetailFact label="Check">
            {candidate.matchedOwnMeeting
              ? `Started within 30 minutes of one of ${first}'s meetings.`
              : `None of ${first}'s meetings were within 30 minutes of it.`}
            {blocked ? null : " Not anyone's Magnus email, not another closer's login."}
          </DetailFact>
        </dl>
        {blocked ? (
          <NoteLine tone="danger" role="status" className="mt-1.5">
            Can&apos;t be approved: {blocked}
          </NoteLine>
        ) : null}
        <div className="mt-2.5 flex flex-wrap gap-2">
          {blocked ? null : (
            <Button type="button" size="sm" className="font-semibold" disabled={busy !== null} onClick={() => void run("approve")}>
              {busy === "approve" ? <Spinner data-icon="inline-start" /> : null}
              Approve
            </Button>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void run("reject")}>
            {busy === "reject" ? <Spinner data-icon="inline-start" /> : null}
            Reject
          </Button>
        </div>
        {blocked ? null : (
          <NoteLine className="mt-2.5">
            Approving imports {first}&apos;s last 90 days recorded under this login. Until then only calls recorded as{" "}
            {first}&apos;s Magnus email count, which is why the rate is provisional.
          </NoteLine>
        )}
      </div>
      <div className="min-w-0">
        <PanelLabel>Why you approve it</PanelLabel>
        <NoteLine>
          {first}&apos;s first recording came from a Fathom login that isn&apos;t their Magnus email. Until Fathom&apos;s
          own-recordings feed is verified to carry only their own calls, someone who knows the team confirms the login
          is theirs. Most closers record under their Magnus email and never need this.
        </NoteLine>
      </div>
    </div>
  );
}

const MISS_REASON: Record<Miss["reason"], string> = {
  no_recording: "No recording found",
  marked_internal: "Recorded, marked internal by Fathom",
  unmatched_recording: "Recorded, waiting in Recordings to be matched",
  unknown_older: "No recording found",
};

/** Held calls without the closer's recording, their Fathom facts, the admin's actions, and the recordings to check. */
function MissesPanel({
  row,
  open,
  now,
  onConfirm,
}: {
  row: CloserRow;
  open: boolean;
  now: number;
  onConfirm: (request: ConfirmRequest) => void;
}) {
  // Read once the row first opens, then kept, so closing doesn't flash a skeleton.
  const [wanted, setWanted] = useState(open);
  if (open && !wanted) setWanted(true);
  const misses = useQuery(api.fathom.coverage.misses, wanted ? { userId: row.userId, now } : "skip");
  const disconnect = useMutation(api.fathom.closerConnections.disconnectCloser);
  const resetAccount = useMutation(api.fathom.closerConnections.resetAccount);
  const importPast = useMutation(api.fathom.closerConnections.importPastRecordings);
  const findMatches = useMutation(api.fathom.closerConnections.findMatchesAgain);
  const [importing, setImporting] = useState(false);
  const [matching, setMatching] = useState(false);
  const connection = row.connection;
  const first = firstName(row.name);
  const missed = row.rate.held - row.rate.recorded;

  async function syncPast() {
    if (!connection?.grantId) return;
    setImporting(true);
    try {
      await importPast({ connectionId: connection.connectionId, grantId: connection.grantId });
      toast.success(`Importing ${first}'s last 90 days. Calls already in Magnus are skipped.`);
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't start the import."));
    } finally {
      setImporting(false);
    }
  }

  async function matchAgain() {
    if (!connection) return;
    setMatching(true);
    try {
      await findMatches({ connectionId: connection.connectionId });
      toast.success(`Looking again at ${first}'s recordings without a meeting.`);
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't look for matches."));
    } finally {
      setMatching(false);
    }
  }

  return (
    <div className="grid gap-x-8 gap-y-4 @3xl/closers:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <PanelLabel>
          Held calls without {first}&apos;s recording · {missed}
        </PanelLabel>
        {row.rate.held === 0 ? (
          <NoteLine>No held calls in the window.</NoteLine>
        ) : missed === 0 ? (
          <NoteLine>Every held call in the window has {first}&apos;s recording.</NoteLine>
        ) : misses === undefined ? (
          <div className="flex flex-col gap-2" role="status" aria-label="Loading missed calls">
            {Array.from({ length: Math.min(missed, 3) }, (_, index) => (
              <Skeleton key={index} className="h-4 w-full max-w-md" />
            ))}
          </div>
        ) : (
          <ul className="flex flex-col">
            {misses.misses.map((miss) => (
              <li
                key={miss.meetingId}
                className="grid gap-x-3 border-b border-border py-1.5 text-sm last:border-b-0 @2xl/closers:grid-cols-[8.5rem_minmax(0,9rem)_minmax(0,1fr)]"
              >
                <span className={FACT_FIGURE}>{whenText(miss.scheduledAt, now)}</span>
                <span className="truncate" translate="no">
                  {miss.leadName ?? "Unknown lead"}
                </span>
                <span className="text-[13px] text-muted-foreground">{MISS_REASON[miss.reason]}</span>
              </li>
            ))}
            {misses.capped ? <li className="pt-1.5 text-[13px] text-muted-foreground">More not shown.</li> : null}
          </ul>
        )}
      </div>
      <div className="min-w-0">
        <PanelLabel>{first}&apos;s Fathom</PanelLabel>
        <dl>
          <DetailFact label="Status">{statusLine(connection)}</DetailFact>
          <DetailFact label="Last sync">
            {connection?.lastSyncedAt ? (
              <span className={FACT_FIGURE}>{whenText(connection.lastSyncedAt, now)}</span>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </DetailFact>
          <DetailFact label="No meeting yet">
            <Count n={row.signals.unmatched} one="recording" many="recordings" />
            {row.signals.unmatched ? (
              <>
                {" · "}
                <Link href={`/workspace/operations/recordings?closer=${row.userId}`} className={detailLinkClass}>
                  Check them
                </Link>
              </>
            ) : null}
          </DetailFact>
          <DetailFact label="Failed">
            <Count n={row.signals.failedReceipts} one="recording" many="recordings" />
          </DetailFact>
          <DetailFact label="No result logged">
            <Count n={row.signals.noResultLogged} one="meeting" many="meetings" />
          </DetailFact>
        </dl>
        {connection && (connection.status === "active" || connection.status === "needs_reconnect") ? (
          <div className="mt-2.5 flex flex-wrap gap-2">
            {connection.status === "active" && connection.grantId ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={importing || connection.historyImporting}
                onClick={() => void syncPast()}
              >
                {importing || connection.historyImporting ? <Spinner data-icon="inline-start" /> : null}
                {connection.historyImporting ? "Importing past 90 days…" : "Sync past 90 days"}
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="outline" disabled={matching} onClick={() => void matchAgain()}>
              {matching ? <Spinner data-icon="inline-start" /> : null}
              Find matches again
            </Button>
            {connection.provenBy === "admin" && connection.accountEmail ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  onConfirm({
                    title: `Reset ${row.name}'s Fathom account?`,
                    description: `Magnus forgets the approved login ${connection.accountEmail}. Calls recorded as ${row.magnusEmail} keep coming in; a recording under another login waits for approval again.`,
                    confirmLabel: "Reset account",
                    pendingLabel: "Resetting…",
                    run: async () => {
                      if (!connection.grantId || !connection.accountEmail) {
                        throw new Error("This login changed since you opened it. Refresh and try again.");
                      }
                      await resetAccount({
                        connectionId: connection.connectionId,
                        grantId: connection.grantId,
                        email: connection.accountEmail,
                      });
                      toast.success(`${first}'s Fathom account was reset.`);
                    },
                  })
                }
              >
                Reset Fathom account
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-danger-ink hover:text-danger-ink"
              onClick={() =>
                onConfirm({
                  title: `Disconnect ${row.name}'s Fathom?`,
                  description: `Magnus stops reading ${first}'s recordings. Recordings already in Magnus stay.`,
                  note: `${first} can connect again from Profile; their last 90 days are imported again.`,
                  confirmLabel: "Disconnect",
                  pendingLabel: "Disconnecting…",
                  danger: true,
                  run: async () => {
                    await disconnect({ connectionId: connection.connectionId });
                    toast.success(`${first}'s Fathom disconnected.`);
                  },
                })
              }
            >
              Disconnect
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function statusLine(connection: ConnectionView | null) {
  switch (connection?.status) {
    case "active":
      return connection.connectedAt ? `Connected since ${dayFormat.format(connection.connectedAt)}` : "Connected";
    case "needs_reconnect":
      return connection.statusChangedAt
        ? `Access ended ${dayFormat.format(connection.statusChangedAt)}`
        : "Needs reconnect";
    case "disconnecting":
      return "Disconnecting";
    case "disconnected":
      return connection.statusChangedAt
        ? `Disconnected ${dayFormat.format(connection.statusChangedAt)}`
        : "Disconnected";
    default:
      return "Never connected";
  }
}

function Count({ n, one, many }: { n: number; one: string; many: string }) {
  return (
    <span className={n ? undefined : "text-muted-foreground"}>
      <span className={FACT_FIGURE}>{n}</span> {n === 1 ? one : many}
    </span>
  );
}
