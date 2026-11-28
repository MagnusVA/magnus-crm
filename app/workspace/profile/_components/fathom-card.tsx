"use client";

import { useEffect, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { ConfirmRequest } from "@/app/workspace/pipeline/call-insights/_components/confirm-dialog";
import { CARD, CardHead } from "@/app/workspace/team/_components/team-ui";
import { ActionRow, FACT_FIGURE, Fact, Facts, NoteLine, StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import {
  FATHOM_START_PATH,
  RateFigure,
  connectionState,
  dayFormat,
  useCoverageNow,
  whenText,
  type ConnectionView,
} from "@/components/fathom/closer-fathom";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { useRole } from "@/components/auth/role-context";
import { useNow } from "@/hooks/use-now";
import { getErrorMessage } from "@/lib/errors";

const ConfirmDialog = dynamic(() => import("@/app/workspace/pipeline/call-insights/_components/confirm-dialog"));

/** What `/callback/fathom` sends back in `?fathom=`, and what the closer reads. */
const RETURN_MESSAGES: Record<string, { tone: "success" | "info" | "error"; title: string; description?: string }> = {
  connected: { tone: "success", title: "Fathom connected.", description: "Your last 30 days are being imported." },
  cancelled: { tone: "info", title: "You cancelled in Fathom.", description: "Nothing was connected." },
  expired: { tone: "error", title: "That link expired.", description: "Click Connect Fathom again." },
  wrong_user: {
    tone: "error",
    title: "Fathom came back to a different Magnus login.",
    description: "Sign in as yourself, then connect again.",
  },
  signin_required: { tone: "error", title: "Your Magnus sign-in ended.", description: "Sign in and connect again." },
  failed: { tone: "error", title: "Fathom didn't finish connecting.", description: "Try again." },
  not_configured: { tone: "error", title: "Connecting Fathom isn't available yet." },
  disconnecting: { tone: "info", title: "Fathom is still disconnecting.", description: "Try again in a few minutes." },
  not_allowed: { tone: "error", title: "You can't connect Fathom right now.", description: "Ask an admin." },
  too_many_attempts: { tone: "error", title: "Too many tries.", description: "Wait a few minutes, then connect again." },
};

/** Reads `?fathom=<code>` once, says what happened, then drops the param from the URL. */
function useFathomReturnToast() {
  useEffect(() => {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("fathom");
    if (code === null) return;
    const message = RETURN_MESSAGES[code] ?? RETURN_MESSAGES.failed;
    // A fixed id, so a double effect run in development shows one toast.
    const options = { id: "fathom-return", description: message.description };
    if (message.tone === "success") toast.success(message.title, options);
    else if (message.tone === "error") toast.error(message.title, options);
    else toast(message.title, options);
    url.searchParams.delete("fathom");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);
}

/**
 * The closer's own Fathom on Profile (docs/reviews/fathom-closer-oauth.html,
 * Screens): one status word in the title row, dense facts, and lime only on
 * Connect or Reconnect. Closers only.
 */
export function FathomCard() {
  const { role } = useRole();
  return role === "closer" ? <CloserFathomCard /> : null;
}

function CloserFathomCard() {
  useFathomReturnToast();
  const mine = useQuery(api.fathom.closerConnections.mine, {});
  if (!mine) return null;

  if (!mine.configured) {
    return (
      <section aria-label="Fathom" className={CARD}>
        <CardHead title="Fathom" />
        <div className="px-4 py-2.5">
          <NoteLine>Connecting Fathom isn&apos;t available yet.</NoteLine>
        </div>
      </section>
    );
  }
  return <FathomCardBody connection={mine.connection} magnusEmail={mine.magnusEmail} />;
}

function FathomCardBody({ connection, magnusEmail }: { connection: ConnectionView | null; magnusEmail: string }) {
  const state = connectionState(connection);
  const now = useNow();
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const disconnectMine = useMutation(api.fathom.closerConnections.disconnectMine);
  const rejectMyCandidate = useMutation(api.fathom.closerConnections.rejectMyCandidate);
  const [rejecting, setRejecting] = useState(false);

  const askDisconnect = () =>
    setConfirm({
      title: "Disconnect your Fathom?",
      description: "Magnus stops reading your recordings. Recordings already in Magnus stay.",
      note: "You can connect again any time; your last 30 days are imported again.",
      confirmLabel: "Disconnect",
      pendingLabel: "Disconnecting…",
      danger: true,
      run: async () => {
        await disconnectMine({});
        toast.success("Fathom disconnected.");
      },
    });

  async function notMe(grantId: ConnectionView["grantId"], email: string) {
    setRejecting(true);
    try {
      if (!grantId) throw new Error("This login changed since you opened it. Refresh and try again.");
      await rejectMyCandidate({ grantId, email });
      toast.success("Got it. Reconnect with the Fathom login you record sales calls with.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't save that. Try again."));
    } finally {
      setRejecting(false);
    }
  }

  const disconnectButton = (
    <Button type="button" variant="ghost" size="sm" onClick={askDisconnect}>
      Disconnect
    </Button>
  );

  let body: ReactNode;
  if (!connection || connection.status === "disconnected") {
    body = (
      <>
        <Note>
          {connection?.statusChangedAt ? `Disconnected on ${dayFormat.format(connection.statusChangedAt)}. ` : ""}
          Magnus reads your Fathom recordings to fill in your call notes and suggested results. Connect the Fathom
          login you record sales calls with.
        </Note>
        <Facts>
          <Fact label="Magnus reads">Recordings you made. Not calls others shared with you.</Fact>
          <Fact label="You'll see">Fathom&apos;s own approval page. It may say the app isn&apos;t verified yet.</Fact>
        </Facts>
        <ActionRow>
          <span className="mr-auto text-[13px] text-muted-foreground">Takes about a minute.</span>
          <StartForm label="Connect Fathom" primary />
        </ActionRow>
      </>
    );
  } else if (connection.status === "disconnecting") {
    body = <Note>Magnus is disconnecting your Fathom. This takes a minute; then you can connect again.</Note>;
  } else if (connection.status === "needs_reconnect") {
    body = (
      <>
        <Note tone="warning">
          Fathom stopped accepting Magnus&apos;s access
          {connection.statusChangedAt ? ` on ${dayFormat.format(connection.statusChangedAt)}` : ""}. Calls you recorded
          since then aren&apos;t coming in. Reconnecting picks up your last 30 days.
        </Note>
        <Facts>
          <AccountFact connection={connection} magnusEmail={magnusEmail} />
          <LastRecordingFact connection={connection} />
          <RateFact />
        </Facts>
        <ActionRow>
          <StartForm label="Reconnect Fathom" primary />
          <span className="ml-auto">{disconnectButton}</span>
        </ActionRow>
      </>
    );
  } else if (connection.candidate) {
    const candidate = connection.candidate;
    const blocked = Boolean(connection.candidateBlockedReason);
    body = (
      <>
        <Note tone="warning">
          {blocked ? (
            <>
              Your first recording came from the Fathom login <Email>{connection.candidate.email}</Email>, which belongs
              to someone else in Magnus, so it can&apos;t be approved. Reconnect with your own Fathom login.
            </>
          ) : (
            <>
              Your first recording came from the Fathom login <Email>{connection.candidate.email}</Email>, which
              isn&apos;t your Magnus email. An admin needs to approve it before Magnus imports calls recorded under it.
              Calls recorded as <Email>{magnusEmail}</Email> keep coming in meanwhile.
            </>
          )}
        </Note>
        <Facts>
          <Fact label="Fathom account">
            <Email>{connection.candidate.email}</Email>{" "}
            <Hint>· {blocked ? "can't be approved" : "waiting for an admin"}</Hint>
          </Fact>
          <SeenFact candidate={connection.candidate} />
          <LastRecordingFact connection={connection} />
          <RateFact />
        </Facts>
        <ActionRow>
          <span className="mr-auto text-[13px] text-muted-foreground">
            Not your login? Say so and reconnect with the right one.
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={rejecting}
            onClick={() => void notMe(connection.grantId, candidate.email)}
          >
            {rejecting ? <Spinner data-icon="inline-start" /> : null}
            That&apos;s not me
          </Button>
          {blocked ? (
            <StartForm label="Reconnect Fathom" primary />
          ) : connection.provenBy !== "magnus_email" ? (
            <StartForm label="Reconnect" />
          ) : null}
          {disconnectButton}
        </ActionRow>
      </>
    );
  } else {
    const approved = connection.provenBy === "admin";
    const invalid = Boolean(connection.approvalInvalid);
    body = (
      <>
        {invalid ? (
          <Note tone="warning">
            That Fathom login is now someone else&apos;s Magnus email, so its calls no longer come in. Reconnect with
            your own Fathom login.
          </Note>
        ) : null}
        {connection.historyImporting ? <Note>Importing your last 30 days of recordings.</Note> : null}
        <Facts>
          <AccountFact connection={connection} magnusEmail={magnusEmail} />
          {connection.connectedAt ? (
            <Fact label="Connected">
              <span className={FACT_FIGURE}>{whenText(connection.connectedAt, now)}</span>
            </Fact>
          ) : null}
          <LastRecordingFact connection={connection} />
          <RateFact />
        </Facts>
        <ActionRow>
          {invalid ? (
            <>
              <StartForm label="Reconnect Fathom" primary />
              <span className="ml-auto">{disconnectButton}</span>
            </>
          ) : (
            <>
              {approved ? (
                <span className="mr-auto text-[13px] text-muted-foreground">
                  Recording with another Fathom login? Reconnect with that one.
                </span>
              ) : (
                <span className="mr-auto" />
              )}
              {connection.provenBy !== "magnus_email" ? <StartForm label="Reconnect" /> : null}
              {disconnectButton}
            </>
          )}
        </ActionRow>
      </>
    );
  }

  return (
    <section aria-label="Fathom" className={CARD}>
      <CardHead title="Fathom">
        <StatusWord tone={state.tone}>{state.word}</StatusWord>
      </CardHead>
      {body}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </section>
  );
}

/** Connect and Reconnect: a plain form POST, so it works before any script loads. */
function StartForm({ label, primary = false }: { label: string; primary?: boolean }) {
  return (
    <form method="post" action={FATHOM_START_PATH}>
      <Button type="submit" size="sm" variant={primary ? "default" : "outline"} className={primary ? "font-semibold" : undefined}>
        {label}
      </Button>
    </form>
  );
}

function Note({ tone = "muted", children }: { tone?: "muted" | "warning"; children: ReactNode }) {
  return (
    <div className="border-b border-border px-4 py-2.5">
      <NoteLine tone={tone} role={tone === "warning" ? "status" : undefined}>
        {children}
      </NoteLine>
    </div>
  );
}

function Email({ children }: { children: ReactNode }) {
  return (
    <span translate="no" className="break-all">
      {children}
    </span>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return <span className="text-[13px] text-muted-foreground">{children}</span>;
}

function AccountFact({ connection, magnusEmail }: { connection: ConnectionView; magnusEmail: string }) {
  if (!connection.accountEmail) {
    return (
      <Fact label="Fathom account" tip="Your first recording confirms which Fathom login you connected.">
        <span className="text-muted-foreground">Not confirmed yet</span>
      </Fact>
    );
  }
  const approved = connection.provenBy === "admin" && connection.accountEmail !== magnusEmail;
  return (
    <Fact label="Fathom account">
      <Email>{connection.accountEmail}</Email>
      {approved ? <Hint> · approved by an admin, not your Magnus email</Hint> : null}
    </Fact>
  );
}

function SeenFact({ candidate }: { candidate: NonNullable<ConnectionView["candidate"]> }) {
  const now = useNow();
  const at = candidate.recordingStartAt ?? candidate.seenAt;
  return (
    <Fact label="Seen on">
      {candidate.callTitle ? <>&ldquo;{candidate.callTitle}&rdquo; · </> : null}
      <span className={FACT_FIGURE}>{whenText(at, now)}</span>
    </Fact>
  );
}

function LastRecordingFact({ connection }: { connection: ConnectionView }) {
  const now = useNow();
  return (
    <Fact label="Last recording">
      {connection.lastOwnRecordingAt ? (
        <span className={FACT_FIGURE}>{whenText(connection.lastOwnRecordingAt, now)}</span>
      ) : (
        <span className="text-muted-foreground">None yet</span>
      )}
    </Fact>
  );
}

/** The closer's own recording rate, over the last 14 completed business days. */
function RateFact() {
  const now = useCoverageNow();
  const coverage = useQuery(api.fathom.coverage.mine, { now });
  return (
    <Fact
      label="Recording rate"
      tip="Held calls you recorded under your own Fathom login and Magnus matched to the meeting, over the last 14 completed business days. Provisional while your history imports or a login waits for approval."
    >
      {coverage ? (
        <span className="flex flex-wrap items-baseline gap-x-1.5">
          <RateFigure rate={coverage.rate} figureClass={FACT_FIGURE} />
          <Hint>last 14 business days</Hint>
        </span>
      ) : (
        <Skeleton className="h-4 w-32" />
      )}
    </Fact>
  );
}
