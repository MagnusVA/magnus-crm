"use client";

import { useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { CARD, CardHead, plural } from "@/app/workspace/team/_components/team-ui";
import { useNow } from "@/hooks/use-now";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { ActionRow, FACT_FIGURE, Fact, Facts, NoteLine, StatusWord } from "../settings-ui";

export type ProviderStatus = FunctionReturnType<typeof api.calvana.settings.status>;
export type Provider = "calendly" | "calvana";

export const PROVIDER_NAME: Record<Provider, string> = { calendly: "Calendly", calvana: "Calvana" };

function readiness(status: ProviderStatus, provider: Provider): { ready: boolean; line: string } {
  if (provider === "calendly") {
    const { connected, ready, links } = status.calendly;
    if (!connected) return { ready: false, line: "Not connected" };
    if (!ready) return { ready: false, line: "Link a closer and set up a program link first." };
    return { ready: true, line: `Connected · ${plural(links, "program link")}` };
  }
  const calvana = status.calvana;
  if (!calvana)
    return { ready: false, line: status.pending ? "Waiting for the signed test" : "Not connected" };
  if (!calvana.ready) return { ready: false, line: calvana.issue ?? "Finish the Calvana setup." };
  return { ready: true, line: `Connected · ${calvana.name}` };
}

function upcoming(status: ProviderStatus, provider: Provider) {
  const count = status.upcoming[provider];
  return `${count}${status.upcoming.more ? "+" : ""} upcoming ${count === 1 && !status.upcoming.more ? "call" : "calls"}`;
}

/**
 * Where Magnus sends new bookings: one choice for the whole workspace, with
 * both connections and their upcoming calls beside it. Existing calls stay on
 * the provider that booked them, so switching never moves an invitation.
 */
export function BookingProviderCard({ status }: { status: ProviderStatus }) {
  const verifyCalendly = useAction(api.calendly.healthCheck.verifyForSwitch);
  const verifyCalvana = useAction(api.calvana.connections.refresh);
  const reviewGap = useMutation(api.calvana.settings.reviewCalendlyGap);
  const select = useMutation(api.calvana.settings.select);
  const pause = useMutation(api.calvana.settings.pause);
  // The version the admin previewed; a change by anyone else since then
  // makes the server refuse the switch instead of applying a stale preview.
  const [preview, setPreview] = useState<{ target: Provider; version: number; confirmed?: string } | null>(
    null,
  );
  const target = preview?.target ?? null;
  const review = useQuery(api.calvana.settings.previewSwitch, target ? { provider: target } : "skip");
  const reviewed =
    !!review &&
    !review.blocking.length &&
    (!review.confirmation || review.confirmation.key === preview?.confirmed);
  const [busy, setBusy] = useState<"select" | "pause" | "review" | null>(null);
  const now = useNow();
  const selected = status.selected;

  if (!selected) {
    return (
      <section aria-label="Booking provider" className={CARD}>
        <CardHead title="Booking provider" />
        <div className="px-4 py-3">
          <NoteLine>Finish connecting a scheduler to choose where new bookings go.</NoteLine>
        </div>
      </section>
    );
  }

  const current = readiness(status, selected);
  const other: Provider = selected === "calendly" ? "calvana" : "calendly";
  const otherReady = readiness(status, other).ready;

  const confirmSwitch = async () => {
    if (!preview || !reviewed) return;
    const { target } = preview;
    setBusy("select");
    try {
      await (target === "calendly" ? verifyCalendly({}) : verifyCalvana({}));
      await select({ provider: target, expectedVersion: preview.version, confirmation: review.confirmation });
      toast.success(`New bookings now go to ${PROVIDER_NAME[target]}.`);
      setPreview(null);
    } catch (error) {
      toast.error(getErrorMessage(error, "Booking settings didn’t change."));
    } finally {
      setBusy(null);
    }
  };

  const clearGap = async (detectedAt: number) => {
    setBusy("review");
    try {
      await verifyCalendly({});
      await reviewGap({ detectedAt });
      toast.success("Calendly invitation review complete.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Check the Calendly connection and try again."));
    } finally {
      setBusy(null);
    }
  };

  const togglePause = async () => {
    setBusy("pause");
    try {
      if (status.paused) await (selected === "calendly" ? verifyCalendly({}) : verifyCalvana({}));
      await pause({ paused: !status.paused, expectedVersion: status.version });
      toast.success(status.paused ? "New bookings resumed." : "New bookings paused.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Booking settings didn’t change."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Booking provider" className={CARD}>
      <CardHead title="Booking provider" meta="Where Magnus sends new bookings">
        <StatusWord tone={status.paused ? "warning" : current.ready ? "ok" : "danger"}>
          {status.paused ? "Paused" : current.ready ? PROVIDER_NAME[selected] : "Needs repair"}
        </StatusWord>
      </CardHead>

      <ul aria-label="New bookings go to" className="border-b border-border py-1">
        {(["calendly", "calvana"] as const).map((provider) => {
          const state = readiness(status, provider);
          const isSelected = provider === selected;
          return (
            <li
              key={provider}
              aria-current={isSelected ? "true" : undefined}
              className="grid min-h-11 grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-1.5 @lg:grid-cols-[1.25rem_7rem_minmax(0,1fr)_auto]"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "flex size-4 items-center justify-center rounded-full border",
                  isSelected ? "border-foreground" : "border-border",
                )}
              >
                {isSelected ? <span className="size-2 rounded-full bg-foreground" /> : null}
              </span>
              <span className="text-sm font-medium">{PROVIDER_NAME[provider]}</span>
              <span
                className={cn(
                  "col-start-2 col-end-4 row-start-2 min-w-0 text-[13px] @lg:col-start-3 @lg:col-end-4 @lg:row-start-1",
                  state.ready ? "text-muted-foreground" : "text-warning-ink",
                )}
              >
                {state.line} · {upcoming(status, provider)}
              </span>
              <span className="col-start-3 row-start-1 justify-self-end @lg:col-start-4">
                {isSelected ? (
                  <StatusWord tone="muted">New bookings</StatusWord>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!state.ready || busy !== null}
                    aria-label={`Use ${PROVIDER_NAME[provider]} for new bookings`}
                    onClick={() => setPreview({ target: provider, version: status.version })}
                  >
                    Use {PROVIDER_NAME[provider]}
                  </Button>
                )}
              </span>
            </li>
          );
        })}
      </ul>

      <Facts>
        <Fact
          label="Existing calls"
          tip="A call stays with the provider that booked it. Its invitation, host, reminders and history don't move when you switch."
        >
          Stay on their original provider and invitation
        </Fact>
        {status.changedAt ? (
          <Fact label="Last change">
            <span className={FACT_FIGURE}>{formatCalendlyLastRefresh(status.changedAt, now)}</span>
          </Fact>
        ) : null}
      </Facts>

      {status.calendly.deliveryGapAt ? (
        <div className="grid gap-2 border-b border-border px-4 py-2.5">
          <NoteLine tone="warning" role="alert">
            Calendly may have missed updates. The issue was detected{" "}
            {formatCalendlyLastRefresh(status.calendly.deliveryGapAt, now)}. Restoring the connection only
            resumes new deliveries. Compare outstanding Calendly invitations with Magnus and resolve any
            missing bookings, time changes or cancellations.
          </NoteLine>
          <Button
            size="sm"
            variant="outline"
            className="justify-self-start"
            disabled={!!busy || !status.calendly.connected}
            onClick={() => void clearGap(status.calendly.deliveryGapAt!)}
          >
            {busy === "review" ? <Spinner data-icon="inline-start" /> : null}I checked the invitations
          </Button>
        </div>
      ) : null}
      {status.paused ? (
        <div className="border-b border-border px-4 py-2.5">
          <NoteLine tone="warning" role="status">
            Magnus issues no new links or bookings while paused. Existing calls, their invitations and signed
            updates keep working.
            {current.ready
              ? null
              : ` Repair ${PROVIDER_NAME[selected]} or choose a ready provider before resuming.`}
          </NoteLine>
        </div>
      ) : !current.ready ? (
        <div className="border-b border-border px-4 py-2.5">
          <NoteLine tone="danger" role="alert">
            {PROVIDER_NAME[selected]} can’t take new bookings: {current.line}
            {otherReady
              ? ` You can pause new bookings or switch to ${PROVIDER_NAME[other]}.`
              : " Pause new bookings until it’s repaired."}
          </NoteLine>
        </div>
      ) : null}

      <ActionRow>
        <Button
          variant="outline"
          size="sm"
          onClick={togglePause}
          disabled={busy !== null || (status.paused && !current.ready)}
        >
          {busy === "pause" ? <Spinner data-icon="inline-start" /> : null}
          <TranslatableText>{status.paused ? "Resume new bookings" : "Pause new bookings"}</TranslatableText>
        </Button>
      </ActionRow>

      <AlertDialog open={target !== null} onOpenChange={(open) => (open ? null : setPreview(null))}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          {target ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Use {PROVIDER_NAME[target]} for new bookings?</AlertDialogTitle>
                <AlertDialogDescription>
                  Portal, personal and follow-up links Magnus issues from now on come from{" "}
                  {PROVIDER_NAME[target]}.
                  {status.paused ? " New bookings stay paused until you resume them." : null}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <dl className="grid gap-1.5 text-sm">
                {(["calendly", "calvana"] as const).map((provider) => (
                  <div key={provider} className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted-foreground">Upcoming on {PROVIDER_NAME[provider]}</dt>
                    <dd className={FACT_FIGURE}>
                      {status.upcoming[provider]}
                      {status.upcoming.more ? "+" : ""}
                    </dd>
                  </div>
                ))}
              </dl>
              <NoteLine>
                These calls keep their original invitations, hosts and history. Prospects can still move or
                cancel them from the invitation they already have.
              </NoteLine>
              {!review ? (
                <NoteLine role="status">Checking open tasks and portal links…</NoteLine>
              ) : review.blocking.length ? (
                <div className="grid gap-1" role="alert">
                  {review.blocking.map((line) => (
                    <NoteLine key={line} tone="danger">
                      {line}
                    </NoteLine>
                  ))}
                </div>
              ) : (
                <>
                  {review.pending > 0 ? (
                    <NoteLine>
                      {plural(review.pending, "pending return link")} can switch with the same closer.
                    </NoteLine>
                  ) : null}
                  {review.retiring.length ? (
                    <div className="grid gap-1 text-sm">
                      <p>These portal options won’t be offered on {PROVIDER_NAME[target]}.</p>
                      <ul className="max-h-28 list-inside list-disc overflow-y-auto text-[13px] text-muted-foreground">
                        {review.retiring.map((line) => (
                          <li key={line}>{line}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {review.busy.length ? (
                    <NoteLine>
                      Check existing invitation times in {PROVIDER_NAME[target]} for {review.busy.join(", ")}.
                      Each shared host’s calendar should show those times as busy.
                    </NoteLine>
                  ) : null}
                  {review.confirmation ? (
                    <label className="flex items-start gap-2 text-sm">
                      <Checkbox
                        className="mt-0.5"
                        checked={reviewed}
                        onCheckedChange={(checked) =>
                          setPreview(
                            (old) =>
                              old && {
                                ...old,
                                confirmed: checked === true ? review.confirmation?.key : undefined,
                              },
                          )
                        }
                      />
                      <span>
                        {review.busy.length ? "I verified the busy times." : ""}{" "}
                        {review.retiring.length ? "I accept the portal link changes." : ""}
                      </span>
                    </label>
                  ) : null}
                </>
              )}
              <NoteLine tone="warning">
                Links you published yourself on websites, campaigns, templates or embeds still open{" "}
                {PROVIDER_NAME[target === "calendly" ? "calvana" : "calendly"]} pages. Replace them after
                switching. Magnus keeps bookings that still arrive from old pages and holds unexpected ones
                for review.
              </NoteLine>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={busy === "select"}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={busy === "select" || !reviewed}
                  onClick={(event) => {
                    event.preventDefault();
                    void confirmSwitch();
                  }}
                >
                  {busy === "select" ? <Spinner data-icon="inline-start" /> : null}
                  <TranslatableText>{`Use ${PROVIDER_NAME[target]}`}</TranslatableText>
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
