"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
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
} from "@/app/workspace/settings/_components/settings-ui";
import type { ProviderStatus } from "./booking-provider-card";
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

/** Credential and webhook management. Routing edits live with the forms. */
export function CalvanaConnection({ status }: { status: ProviderStatus }) {
  const refresh = useAction(api.calvana.connections.refresh);
  const [showKey, setShowKey] = useState(false);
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
              <h3 className="text-sm font-semibold">Forms &amp; calendars</h3>
              {conn.mappings ? (
                <NoteLine>
                  {plural(conn.mappings.forms.length, "form")} · {plural(conn.mappings.calendars.length, "calendar")} · {plural(conn.mappings.hosts.length, "host")}
                  {conn.analytics ? " · Reports enabled" : ""}
                </NoteLine>
              ) : null}
              {conn.ready ? <NoteLine>Ready for new bookings</NoteLine> : <NoteLine tone="warning">{conn.issue}</NoteLine>}
            </div>
            <Button asChild size="sm" variant={conn.ready ? "outline" : "default"}>
              <Link href="/workspace/booking/event-types?setup=calvana">
                {conn.mappings ? "Manage forms" : "Set up forms"}
              </Link>
            </Button>
          </div>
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
            {conn.pendingCalendars ? (
              <Fact label="Host check">
                <span role="status" className="text-warning-ink">
                  Waiting for Calvana to verify hosts on {plural(conn.pendingCalendars, "calendar")}.
                </span>
              </Fact>
            ) : null}
            {conn.rosterAt !== undefined ? (
              <Fact label="Hosts updated" tip="Magnus updated calendar hosts automatically. Your saved assignments stayed the same.">
                <span className={FACT_FIGURE}>{formatCalendlyLastRefresh(conn.rosterAt, now)}</span>
              </Fact>
            ) : null}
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
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-sm">
          <span>{status.attentionCount || status.moreAttention
            ? (status.moreAttention ? (status.attentionCount ? status.attentionCount + "+ items" : "Check Inbox") : plural(status.attentionCount, "item")) + " for review"
            : "Booking history and recovery"}</span>
          <Button asChild variant="outline" size="sm">
            <Link href="/workspace/booking/inbox?setup=calvana">Open inbox</Link>
          </Button>
        </div>
      )}
    </section>
  );
}
