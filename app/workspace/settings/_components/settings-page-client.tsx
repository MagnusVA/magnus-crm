"use client";

import { Suspense, useEffect } from "react";
import { type Preloaded, usePreloadedQuery, useQuery } from "convex/react";
import { useRouter, useSearchParams } from "next/navigation";
import { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { usePageTitle } from "@/hooks/use-page-title";
import { useNow } from "@/hooks/use-now";
import { cn } from "@/lib/utils";
import { BusinessDayCard } from "./business-day-card";
import { BookingProviderCard, type Provider } from "./integrations/booking-provider-card";
import { IntegrationsTab } from "./integrations/integrations-tab";
import { calendlyState, slackState } from "./integrations/integration-status";
import { LeadGenRulesCard } from "./lead-gen-rules-card";
import { ResparkSettingsCard } from "./respark-settings-card";
import { SETTINGS_TABS, SettingsBandFrame, TAB_CLASS, type SettingsTab } from "./settings-band-frame";
import { IntegrationCardSkeleton, SettingsPageSkeleton } from "./settings-skeleton";
import { SETTINGS_ROOT } from "./settings-ui";

type SettingsPageClientProps = {
  preloadedSlackStatus: Preloaded<typeof api.slack.channels.getInstallationStatus>;
};

const LEAD_GEN_RULES_HASH = "#lead-gen-rules";

// Preserve the old Calendly settings link.
function tabFromParam(value: string | null): SettingsTab {
  if (value === "calendly") return "booking";
  return SETTINGS_TABS.some((tab) => tab.value === value) ? (value as SettingsTab) : "integrations";
}

/** Writes `?tab=` in place (no navigation), so a tab is linkable. */
function writeTabToUrl(tab: SettingsTab, provider?: Provider) {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", tab);
  if (provider) url.searchParams.set("provider", provider);
  else url.searchParams.delete("provider");
  // The lead gen rules anchor only belongs to its tab.
  if (tab !== "lead-gen" && url.hash === LEAD_GEN_RULES_HASH) url.hash = "";
  window.history.replaceState(null, "", url);
}

export function SettingsPageClient({ preloadedSlackStatus }: SettingsPageClientProps) {
  return (
    <Suspense fallback={<SettingsPageSkeleton />}>
      <SettingsContent preloadedSlackStatus={preloadedSlackStatus} />
    </Suspense>
  );
}

function SettingsContent({ preloadedSlackStatus }: SettingsPageClientProps) {
  usePageTitle("Settings");
  const router = useRouter();
  const searchParams = useSearchParams();
  const { isAdmin, hasPermission } = useRole();
  const canManageSettings = hasPermission("settings:manage");
  const tabParam = searchParams.get("tab");
  const tab = tabFromParam(tabParam);
  const provider = tabParam === "calendly" ? "calendly" : searchParams.get("provider");
  const shownTab = (tab === "respark" || tab === "booking") && !canManageSettings ? "integrations" : tab;

  const calendlyStatus = useQuery(api.calendly.oauthQueries.getConnectionStatus, isAdmin ? {} : "skip");
  const slackStatus = usePreloadedQuery(preloadedSlackStatus);
  const now = useNow();
  const booking = useQuery(api.calvana.settings.status, canManageSettings ? {} : "skip");
  const alerts = {
    integrations: slackState(slackStatus).tone,
    booking:
      booking?.held.length ||
      booking?.cancellations.length ||
      booking?.calvana?.syncError ||
      booking?.calendly.deliveryGapAt ||
      booking?.paused
        ? "warning"
        : booking?.selected === "calvana"
          ? booking.calvana?.ready
            ? "ok"
            : "warning"
          : calendlyStatus
            ? calendlyState(calendlyStatus, now).tone
            : "ok",
  } as const;

  useEffect(() => {
    if (!isAdmin) {
      router.replace("/workspace/closer");
    }
  }, [isAdmin, router]);

  // /workspace/settings#lead-gen-rules (where the old Lead Gen settings' Rules
  // tab redirects) opens the Lead gen tab and scrolls to the rules.
  useEffect(() => {
    const openFromHash = () => {
      if (window.location.hash !== LEAD_GEN_RULES_HASH) return;
      writeTabToUrl("lead-gen");
      requestAnimationFrame(() =>
        document.getElementById("lead-gen-rules")?.scrollIntoView({ block: "start" }),
      );
    };
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, []);

  if (!isAdmin) {
    return <SettingsPageSkeleton />;
  }

  const tabs = SETTINGS_TABS.filter(
    ({ value }) => canManageSettings || (value !== "respark" && value !== "booking"),
  );

  return (
    <div className={SETTINGS_ROOT}>
      <SettingsBandFrame
        tabs={tabs.map((candidate) => (
          <a
            key={candidate.value}
            href={`?tab=${candidate.value}`}
            aria-current={candidate.value === shownTab ? "page" : undefined}
            className={TAB_CLASS}
            onClick={(event) => {
              // Let a modified click open the tab in a new window.
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
                return;
              event.preventDefault();
              if (candidate.value !== shownTab) writeTabToUrl(candidate.value);
            }}
          >
            {candidate.label}
            {(candidate.value === "integrations" || candidate.value === "booking") &&
            alerts[candidate.value] !== "ok" ? (
              <span
                className={cn(
                  "rounded-[4px] bg-board-foreground/8 px-[5px] py-[3px] font-condensed text-[12px] leading-none tracking-[0.02em] tabular-nums",
                  alerts[candidate.value] === "danger" ? "text-board-danger" : "text-warning",
                )}
              >
                1<span className="sr-only"> item needs attention</span>
              </span>
            ) : null}
          </a>
        ))}
      />

      {shownTab === "integrations" ? <IntegrationsTab preloadedSlackStatus={preloadedSlackStatus} /> : null}
      {shownTab === "booking" ? (
        <SectionErrorBoundary sectionName="Booking provider">
          {booking ? (
            <BookingProviderCard
              status={booking}
              calendlyStatus={calendlyStatus}
              provider={provider === "calendly" || provider === "calvana" ? provider : null}
              onBrowse={(next) => writeTabToUrl("booking", next)}
            />
          ) : (
            <IntegrationCardSkeleton label="Loading booking provider" />
          )}
        </SectionErrorBoundary>
      ) : null}
      {shownTab === "business-day" ? (
        <SectionErrorBoundary sectionName="business day">
          <BusinessDayCard />
        </SectionErrorBoundary>
      ) : null}
      {shownTab === "lead-gen" ? (
        <SectionErrorBoundary sectionName="lead gen capture rules">
          <LeadGenRulesCard />
        </SectionErrorBoundary>
      ) : null}
      {shownTab === "respark" ? (
        <SectionErrorBoundary sectionName="respark settings">
          <ResparkSettingsCard />
        </SectionErrorBoundary>
      ) : null}
    </div>
  );
}
