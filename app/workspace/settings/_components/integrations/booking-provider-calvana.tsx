"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useAction, useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { routeIssue } from "@/convex/calvana/catalog";
import type { Mappings } from "@/convex/calvana/schema";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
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
  FormFooter,
  NoteLine,
  StatusWord,
  type Tone,
} from "../settings-ui";
import type { ProviderStatus } from "./booking-provider-card";
import { UnfinishedForms } from "./calvana-recovery";

type Calvana = NonNullable<ProviderStatus["calvana"]>;
type People = ProviderStatus["people"];
type Route = Mappings["forms"][number];
type Purpose = Route["purpose"];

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
      <CardHead title="Calvana" meta={conn ? conn.name : undefined}>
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
              Connect a Calvana workspace to prepare it. Setup doesn’t change where new bookings go; choose
              that in Booking provider once Calvana is ready.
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
            <Fact label="Setup">
              {conn.ready ? (
                <span>Ready for new bookings{conn.analytics ? " · analytics shared" : ""}</span>
              ) : (
                <span className="text-warning-ink">{conn.issue}</span>
              )}
            </Fact>
          </Facts>
          {phase ? (
            <div className="border-b border-border px-4 py-2.5">
              <CalvanaTestLine phase={phase} />
            </div>
          ) : null}
          {showKey ? <div className="border-b border-border">{keyForm}</div> : null}
          {editing ? (
            <CalvanaSetup
              key={conn.approvedAt ?? 0}
              conn={conn}
              people={status.people}
              version={status.version}
              onDone={() => setEditing(false)}
            />
          ) : null}
          {conn.approvedAt ? <BookingRecovery status={status} now={now} /> : null}
          {status.cancellations.length > 0 ? (
            <CancellationReviews rows={status.cancellations} now={now} />
          ) : null}
          {status.held.length > 0 ? <HeldDeliveries status={status} now={now} /> : null}
          {status.selected === "calvana" ? <UnfinishedForms now={now} /> : null}
        </>
      )}

      {status.configured ? (
        <ActionRow>
          {conn ? (
            <>
              {editing ? null : (
                <Button
                  size="sm"
                  variant={conn.ready ? "outline" : "default"}
                  className={cn(!conn.ready && "font-semibold")}
                  onClick={() => setEditing(true)}
                  disabled={!conn.verified}
                >
                  {conn.mappings ? "Edit setup" : "Set up Calvana"}
                </Button>
              )}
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
              variant="outline"
              size="sm"
              onClick={() => setShowKey(true)}
              disabled={phase === "waiting"}
            >
              Connect Calvana
            </Button>
          )}
        </ActionRow>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Setup: hosts, calendars, forms and analytics
// ---------------------------------------------------------------------------

const PURPOSES: Record<Purpose, { label: string; help: string }> = {
  routing: { label: "Booking portal", help: "Calvana routes each prospect to one of this form’s calendars." },
  program: { label: "One program", help: "Every booking from this form lands in one program." },
  personal: { label: "Personal link", help: "Always books the same closer, for their own link." },
  return: { label: "Return after a no-show", help: "Rebooks the same closer. Never offered in the portal." },
};

const EMPTY: Mappings = { hosts: [], calendars: [], forms: [], analytics: false };

function normalizedEmail(email: string) {
  return email.trim().toLowerCase();
}

function Section({ title, meta, children }: { title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-b border-border py-2">
      <div className="flex flex-wrap items-baseline gap-x-2 px-4 pb-1">
        <h3 className={LABEL}>{title}</h3>
        {meta ? <span className="text-[13px] text-muted-foreground">{meta}</span> : null}
      </div>
      {children}
    </section>
  );
}

const ROW =
  "grid gap-1.5 px-4 py-2 @lg:grid-cols-[minmax(0,13rem)_minmax(0,17rem)_minmax(0,1fr)] @lg:items-center @lg:gap-x-3";

function CalvanaSetup({
  conn,
  people,
  version,
  onDone,
}: {
  conn: Calvana;
  people: People;
  version: number;
  onDone: () => void;
}) {
  const save = useMutation(api.calvana.settings.saveMappings);
  const [draft, setDraft] = useState<Mappings>(() => conn.mappings ?? EMPTY);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { catalog } = conn;

  const members = catalog.members.filter((m) => m.active && m.takesCalls);
  const calendars = catalog.calendars.filter((c) => c.active);
  const hostOf = (memberId: string) => draft.hosts.find((h) => h.memberId === memberId)?.userId;
  const programOf = (calendarId: string) =>
    draft.calendars.find((c) => c.calendarId === calendarId)?.programId;
  const routeOf = (formId: string) => draft.forms.find((f) => f.formId === formId);

  const setHost = (memberId: string, value: string) => {
    const userId = people.closers.find((c) => c.id === value)?.id;
    setDraft((d) => ({
      ...d,
      hosts: [...d.hosts.filter((h) => h.memberId !== memberId), ...(userId ? [{ memberId, userId }] : [])],
    }));
  };
  const setProgram = (calendarId: string, value: string) => {
    const programId = people.programs.find((p) => p.id === value)?.id;
    setDraft((d) => ({
      ...d,
      calendars: [
        ...d.calendars.filter((c) => c.calendarId !== calendarId),
        ...(programId ? [{ calendarId, programId }] : []),
      ],
    }));
  };
  const setRoute = (formId: string, route: Route | null) => {
    setDraft((d) => {
      const forms = d.forms.filter((f) => f.formId !== formId);
      return { ...d, forms: route ? [...forms, route] : forms };
    });
  };

  const usedMembers = members.filter((m) =>
    catalog.forms.some(
      (f) =>
        routeOf(f.id) &&
        f.calendars.some((id) => catalog.calendars.find((c) => c.id === id)?.hosts.includes(m.id)),
    ),
  );
  const hostsReady = usedMembers.filter((m) => hostOf(m.id)).length;
  const formsUsed = draft.forms.length;
  const issues = draft.forms.map((route) => routeIssue(catalog, draft, people, route)).filter(Boolean);

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await save({ expectedVersion: version, checkedAt: conn.checkedAt, mappings: draft });
      toast.success("Calvana setup confirmed.");
      onDone();
    } catch (caught) {
      setError(getErrorMessage(caught, "The setup wasn’t saved."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-b border-border bg-background/40">
      <div className="border-b border-border px-4 py-2.5">
        <NoteLine>
          Connect each Calvana host to their closer, each calendar to a program and choose what each form is
          for. Magnus only books through forms you use here.
        </NoteLine>
      </div>

      <Section
        title="Hosts"
        meta={
          usedMembers.length ? `${hostsReady} of ${usedMembers.length} on used forms connected` : undefined
        }
      >
        {members.length === 0 ? (
          <NoteLine className="px-4 py-1.5">No Calvana members take calls yet.</NoteLine>
        ) : (
          members.map((member) => {
            const userId = hostOf(member.id);
            const closer = people.closers.find((c) => c.id === userId);
            const suggestion = userId
              ? undefined
              : people.closers.find(
                  (c) =>
                    normalizedEmail(c.email) === normalizedEmail(member.email) &&
                    !draft.hosts.some((h) => h.userId === c.id),
                );
            const id = `calvana-host-${member.id}`;
            return (
              <div key={member.id} className={ROW}>
                <label htmlFor={id} className="min-w-0">
                  <span className="block truncate text-sm font-medium">{member.name}</span>
                  <span className="block truncate text-[13px] text-muted-foreground">{member.email}</span>
                </label>
                <NativeSelect
                  size="sm"
                  id={id}
                  className="w-full"
                  value={userId ?? ""}
                  onChange={(e) => setHost(member.id, e.target.value)}
                >
                  <NativeSelectOption value="">Not connected</NativeSelectOption>
                  {people.closers.map((c) => {
                    const taken = c.id !== userId && draft.hosts.some((h) => h.userId === c.id);
                    return (
                      <NativeSelectOption key={c.id} value={c.id} disabled={taken}>
                        {c.name}
                        {c.pending ? " · invite pending" : ""}
                        {taken ? " · already connected" : ""}
                      </NativeSelectOption>
                    );
                  })}
                </NativeSelect>
                <div className="min-w-0 text-[13px]">
                  {suggestion ? (
                    <span className="flex flex-wrap items-center gap-x-2">
                      <span className="text-muted-foreground">Same email as {suggestion.name}</span>
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto p-0"
                        onClick={() => setHost(member.id, suggestion.id)}
                      >
                        Use
                      </Button>
                    </span>
                  ) : closer?.pending ? (
                    <span className="text-warning-ink">
                      Can’t take bookings until the invite is accepted.
                    </span>
                  ) : !member.pickable ? (
                    <span className="text-warning-ink">Not open for new bookings in Calvana.</span>
                  ) : !userId && usedMembers.includes(member) ? (
                    <span className="text-warning-ink">Hosts a calendar on a used form.</span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </Section>

      <Section title="Calendars" meta={`${draft.calendars.length} of ${calendars.length} have a program`}>
        {calendars.length === 0 ? (
          <NoteLine className="px-4 py-1.5">No active calendars in Calvana yet.</NoteLine>
        ) : (
          calendars.map((cal) => {
            const id = `calvana-calendar-${cal.id}`;
            const healthy = !cal.health || cal.health === "operational" || cal.health === "no_availability";
            return (
              <div key={cal.id} className={ROW}>
                <label htmlFor={id} className="min-w-0">
                  <span className="block truncate text-sm font-medium">{cal.name}</span>
                  <span className="block text-[13px] text-muted-foreground">
                    {cal.duration} min · {plural(cal.hosts.length, "host")}
                  </span>
                </label>
                <NativeSelect
                  size="sm"
                  id={id}
                  className="w-full"
                  value={programOf(cal.id) ?? ""}
                  onChange={(e) => setProgram(cal.id, e.target.value)}
                >
                  <NativeSelectOption value="">No program</NativeSelectOption>
                  {people.programs.map((p) => (
                    <NativeSelectOption key={p.id} value={p.id}>
                      {p.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <div className="text-[13px]">
                  {!healthy ? (
                    <span className="text-warning-ink">
                      Calendar health: {cal.health?.replace(/_/g, " ")}
                    </span>
                  ) : cal.hosts.length === 0 ? (
                    <span className="text-warning-ink">No hosts in Calvana.</span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
      </Section>

      <Section title="Forms" meta={`${formsUsed} of ${catalog.forms.length} used`}>
        {catalog.forms.length === 0 ? (
          <NoteLine className="px-4 py-1.5">
            No forms in Calvana yet. Build and publish one there first.
          </NoteLine>
        ) : (
          catalog.forms.map((form) => (
            <FormRoute
              key={form.id}
              form={form}
              route={routeOf(form.id)}
              issue={(route) => routeIssue(catalog, draft, people, route)}
              teams={people.teams}
              onChange={(route) => setRoute(form.id, route)}
            />
          ))
        )}
      </Section>

      <Section title="Analytics">
        <div className="flex items-start gap-3 px-4 py-2">
          <Switch
            id="calvana-analytics"
            checked={draft.analytics}
            onCheckedChange={(analytics) => setDraft((d) => ({ ...d, analytics }))}
            className="mt-0.5"
          />
          <label htmlFor="calvana-analytics" className="grid gap-0.5">
            <span className="text-sm font-medium">Show Calvana analytics in Reports</span>
            <span className="text-[13px] leading-[1.45] text-muted-foreground">
              Covers the whole Calvana workspace, every form and calendar, not only the ones used here.
              Reports keeps these figures apart from CRM and billing totals.
            </span>
          </label>
        </div>
      </Section>

      {error ? (
        <div className="border-b border-border px-4 py-2.5">
          <NoteLine tone="danger" role="alert">
            {error}
          </NoteLine>
        </div>
      ) : null}
      <FormFooter
        aside={
          issues.length
            ? `${plural(issues.length, "form")} not ready yet. You can still save and finish in Calvana.`
            : "Confirming pins this catalog. Changes in Calvana need a refresh and another confirmation."
        }
      >
        <Button variant="ghost" size="sm" onClick={onDone} disabled={saving}>
          Cancel
        </Button>
        <Button size="sm" className="font-semibold" onClick={submit} disabled={saving || formsUsed === 0}>
          {saving ? <Spinner data-icon="inline-start" /> : null}
          <TranslatableText>{saving ? "Saving…" : "Confirm setup"}</TranslatableText>
        </Button>
      </FormFooter>
    </div>
  );
}

function FormRoute({
  form,
  route,
  issue,
  teams,
  onChange,
}: {
  form: Calvana["catalog"]["forms"][number];
  route: Route | undefined;
  issue: (route: Route) => string | null;
  teams: People["teams"];
  onChange: (route: Route | null) => void;
}) {
  const id = `calvana-form-${form.id}`;
  const problem = route ? issue(route) : null;
  const textQuestions = form.questions.filter((q) => q.type === "text");
  const update = (patch: Partial<Route>) => route && onChange({ ...route, ...patch });

  return (
    <div className="border-t border-border/60 first:border-t-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
        <Checkbox
          id={id}
          checked={!!route}
          onCheckedChange={(checked) =>
            onChange(
              checked === true
                ? {
                    formId: form.id,
                    teamIds: [],
                    shared: true,
                    purpose: form.calendars.length > 1 ? "routing" : "program",
                  }
                : null,
            )
          }
        />
        <label htmlFor={id} className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{form.name}</span>
          <span className="block text-[13px] text-muted-foreground">
            {form.live ? "Published" : "Not published"} · {plural(form.calendars.length, "calendar")}
          </span>
        </label>
        {route ? (
          <StatusWord tone={problem ? "warning" : "ok"}>{problem ? "Not ready" : "Ready"}</StatusWord>
        ) : (
          <StatusWord tone="muted">Not used</StatusWord>
        )}
      </div>
      {route ? (
        <div className="grid gap-2.5 px-4 pb-3 @lg:pl-11">
          {problem ? <NoteLine tone="warning">{problem}</NoteLine> : null}
          <div className="grid gap-1 @lg:grid-cols-[9rem_minmax(0,17rem)_minmax(0,1fr)] @lg:items-center @lg:gap-x-3">
            <label htmlFor={`${id}-purpose`} className="text-[13px] text-muted-foreground">
              Used for
            </label>
            <NativeSelect
              size="sm"
              id={`${id}-purpose`}
              className="w-full"
              value={route.purpose}
              onChange={(e) => {
                const purpose = (Object.keys(PURPOSES) as Purpose[]).find((p) => p === e.target.value);
                if (purpose) update({ purpose });
              }}
            >
              {(Object.keys(PURPOSES) as Purpose[]).map((p) => (
                <NativeSelectOption key={p} value={p}>
                  {PURPOSES[p].label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <span className="text-[13px] text-muted-foreground">{PURPOSES[route.purpose].help}</span>
          </div>

          {route.purpose === "return" ? null : (
            <fieldset className="grid gap-1 @lg:grid-cols-[9rem_minmax(0,1fr)] @lg:gap-x-3">
              <legend className="sr-only">Teams that get this form</legend>
              <span aria-hidden="true" className="text-[13px] text-muted-foreground @lg:pt-1">
                Teams
              </span>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={route.shared}
                    onCheckedChange={(checked) =>
                      update({ shared: checked === true, teamIds: checked === true ? [] : route.teamIds })
                    }
                  />
                  Shared with teams on shared links
                </label>
                {route.shared
                  ? null
                  : teams.map((team) => (
                      <label key={team.id} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={route.teamIds.includes(team.id)}
                          onCheckedChange={(checked) =>
                            update({
                              teamIds:
                                checked === true
                                  ? [...route.teamIds, team.id]
                                  : route.teamIds.filter((t) => t !== team.id),
                            })
                          }
                        />
                        {team.name}
                      </label>
                    ))}
              </div>
            </fieldset>
          )}

          <div className="grid gap-1 @lg:grid-cols-[9rem_minmax(0,17rem)_minmax(0,1fr)] @lg:items-center @lg:gap-x-3">
            <label htmlFor={`${id}-handle`} className="text-[13px] text-muted-foreground">
              Handle question
            </label>
            <NativeSelect
              size="sm"
              id={`${id}-handle`}
              className="w-full"
              value={route.handleQuestion ?? ""}
              disabled={textQuestions.length === 0}
              onChange={(e) => update({ handleQuestion: e.target.value || undefined })}
            >
              <NativeSelectOption value="">None</NativeSelectOption>
              {textQuestions.map((q) => (
                <NativeSelectOption key={q.id} value={q.id}>
                  {q.text}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <span className="text-[13px] text-muted-foreground">
              Optional. The text question where prospects type the DM handle that sent them.
            </span>
          </div>
        </div>
      ) : null}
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
