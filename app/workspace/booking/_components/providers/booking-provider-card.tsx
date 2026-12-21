"use client";

import { useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { CalendarCheck2Icon, ChevronRightIcon, PauseIcon, PlayIcon } from "lucide-react";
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
import { CARD, LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { PROVIDER_NAME } from "@/lib/booking-setup/navigation";
import type { BookingProvider as Provider } from "@/convex/calvana/schema";
import { useNow } from "@/hooks/use-now";
import { formatCalendlyLastRefresh } from "@/lib/calendly-connection-status";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { IntegrationCardSkeleton } from "@/app/workspace/settings/_components/settings-skeleton";
import { FACT_FIGURE, NoteLine } from "@/app/workspace/settings/_components/settings-ui";
import { CalendlyConnection } from "./calendly-connection";
import { CalvanaConnection } from "./booking-provider-calvana";
import type { CalendlyStatus } from "@/app/workspace/settings/_components/integrations/integration-status";

export type ProviderStatus = FunctionReturnType<typeof api.calvana.settings.status>;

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

function navigationState(status: ProviderStatus, provider: Provider) {
  if (provider === "calvana") {
    if (status.calvana?.syncError) return { text: "Needs repair", color: "text-danger-ink" };
    if (status.held.length || status.cancellations.length)
      return { text: "Review needed", color: "text-warning-ink" };
    if (status.pending) return { text: "Testing" };
  }
  const connected = provider === "calendly" ? status.calendly.connected : !!status.calvana;
  if (!connected) return { text: "Not connected" };
  return status[provider]?.ready ? { text: "Ready" } : { text: "Setup needed", color: "text-warning-ink" };
}

/** Browsing a provider is local navigation. Only the reviewed switch changes routing. */
export function BookingProviderCard({
  status,
  calendlyStatus,
  provider,
  onBrowse,
}: {
  status: ProviderStatus;
  calendlyStatus: CalendlyStatus | null | undefined;
  provider: Provider | null;
  onBrowse: (provider: Provider) => void;
}) {
  // A switch in another tab must not close an editor or discard a draft.
  const [initialProvider] = useState(status.selected ?? "calendly");
  const focused = provider ?? initialProvider;
  return (
    <div className="grid gap-3.5">
      {status.selected ? (
        <BookingRouting status={status} selected={status.selected} focused={focused} onSelected={onBrowse} />
      ) : null}
      <div className="grid items-start gap-3.5 @4xl:grid-cols-[14rem_minmax(0,1fr)]">
        <nav
          aria-label="Manage booking providers"
          className={cn(CARD, "grid grid-cols-2 divide-x @4xl:grid-cols-1 @4xl:divide-x-0 @4xl:divide-y")}
        >
          {(["calendly", "calvana"] as const).map((provider) => {
            const current = focused === provider;
            const state = navigationState(status, provider);
            return (
              <a
                key={provider}
                href={`?provider=${provider}`}
                aria-current={current ? "page" : undefined}
                className={cn(
                  "relative grid min-w-0 gap-1 px-4 py-3.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  current
                    ? "bg-primary/10 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-primary @4xl:after:inset-y-0 @4xl:after:h-auto @4xl:after:w-[3px]"
                    : "hover:bg-muted/60",
                )}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
                    return;
                  event.preventDefault();
                  onBrowse(provider);
                }}
              >
                <span className="flex items-center justify-between text-[15px] font-semibold">
                  {PROVIDER_NAME[provider]}
                  <ChevronRightIcon
                    aria-hidden
                    className={cn("hidden size-4 @4xl:block", !current && "text-muted-foreground/60")}
                  />
                </span>
                <span className={cn("text-[13px] text-muted-foreground", state.color)}>{state.text}</span>
                <span className="text-[13px] text-muted-foreground tabular-nums">
                  {upcoming(status, provider)}
                </span>
              </a>
            );
          })}
        </nav>
        <div className="min-w-0 @container">
          <SectionErrorBoundary key={focused} sectionName={PROVIDER_NAME[focused] + " connection"}>
            {focused === "calvana" ? (
              <CalvanaConnection status={status} />
            ) : calendlyStatus === undefined ? (
              <IntegrationCardSkeleton label="Loading Calendly connection" />
            ) : (
              <CalendlyConnection
                connectionStatus={calendlyStatus}
                optional={status.selected === "calvana"}
              />
            )}
          </SectionErrorBoundary>
        </div>
      </div>
    </div>
  );
}

function BookingRouting({
  status,
  selected,
  focused,
  onSelected,
}: {
  status: ProviderStatus;
  selected: Provider;
  focused: Provider;
  onSelected: (provider: Provider) => void;
}) {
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
  const current = readiness(status, selected);
  const other: Provider = selected === "calendly" ? "calvana" : "calendly";
  const { ready: otherReady, line: nextStep } = readiness(status, other);
  const otherConnected = other === "calendly" ? status.calendly.connected : !!status.calvana;

  const confirmSwitch = async () => {
    if (!preview || !reviewed) return;
    const { target } = preview;
    setBusy("select");
    try {
      await (target === "calendly" ? verifyCalendly({}) : verifyCalvana({}));
      await select({ provider: target, expectedVersion: preview.version, confirmation: review.confirmation });
      onSelected(target);
      toast.success(
        status.paused
          ? `${PROVIDER_NAME[target]} selected. New bookings are still paused.`
          : `New bookings now go to ${PROVIDER_NAME[target]}.`,
      );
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
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <CalendarCheck2Icon
            aria-hidden
            className="hidden size-5 shrink-0 text-muted-foreground @md:block"
          />
          <div>
            <div className={LABEL}>New bookings</div>
            <h2 className="mt-1 text-base font-semibold">
              {status.paused ? `Paused · ${PROVIDER_NAME[selected]}` : PROVIDER_NAME[selected]}
              {status.changedAt ? (
                <span className="ml-2 text-[13px] font-normal text-muted-foreground">
                  Updated {formatCalendlyLastRefresh(status.changedAt, now)}
                </span>
              ) : null}
            </h2>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={togglePause}
            disabled={busy !== null || (status.paused && !current.ready)}
          >
            {busy === "pause" ? (
              <Spinner data-icon="inline-start" />
            ) : status.paused ? (
              <PlayIcon aria-hidden />
            ) : (
              <PauseIcon aria-hidden />
            )}
            <TranslatableText>
              {status.paused ? "Resume new bookings" : "Pause new bookings"}
            </TranslatableText>
          </Button>
          {otherReady || (focused === other && otherConnected) ? (
            <Button
              size="sm"
              variant={focused === other && otherReady ? "default" : "outline"}
              disabled={!otherReady || busy !== null}
              onClick={() => setPreview({ target: other, version: status.version })}
            >
              Use {PROVIDER_NAME[other]} for new bookings
            </Button>
          ) : null}
        </div>
      </div>
      {focused === "calendly" && other === focused && otherConnected && !otherReady ? (
        <NoteLine tone="warning" className="border-t px-4 py-2.5">
          {nextStep}
        </NoteLine>
      ) : null}
      {status.calendly.deliveryGapAt ? (
        <div className="grid gap-2 border-t border-border px-4 py-2.5">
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
        <div className="border-t border-border px-4 py-2.5">
          <NoteLine tone="warning" role="status">
            Magnus issues no new links or bookings while paused. Existing calls, their invitations and signed
            updates keep working.
            {current.ready
              ? null
              : ` Repair ${PROVIDER_NAME[selected]} or choose a ready provider before resuming.`}
          </NoteLine>
        </div>
      ) : !current.ready ? (
        <div className="border-t border-border px-4 py-2.5">
          <NoteLine tone="danger" role="alert">
            {PROVIDER_NAME[selected]} can’t take new bookings: {current.line}
            {otherReady
              ? ` You can pause new bookings or switch to ${PROVIDER_NAME[other]}.`
              : " Pause new bookings until it’s repaired."}
          </NoteLine>
        </div>
      ) : null}

      <AlertDialog open={target !== null} onOpenChange={(open) => (open ? null : setPreview(null))}>
        <AlertDialogContent className="max-h-[90dvh] overflow-y-auto">
          {target ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>Use {PROVIDER_NAME[target]} for new bookings?</AlertDialogTitle>
                <AlertDialogDescription>
                  New portal, personal and follow-up links will use {PROVIDER_NAME[target]}.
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
                  {review.warnings?.length ? (
                    <div className="grid gap-1 rounded-lg border bg-muted/30 p-3 text-sm" role="status">
                      <p className="font-medium text-warning-ink">Missing Calvana return links</p>
                      <ul className="max-h-24 list-inside list-disc overflow-y-auto">
                        {review.warnings.map((label) => <li key={label}>{label}</li>)}
                      </ul>
                      <NoteLine>
                        You can switch now. Keep Calendly connected for existing links.
                        Set up matching return forms in Booking → Hosts &amp; links before sending new follow-ups.
                      </NoteLine>
                    </div>
                  ) : null}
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
