"use client";

import { Suspense, useEffect } from "react";
import { type Preloaded, usePreloadedQuery } from "convex/react";
import { useRouter, useSearchParams } from "next/navigation";
import type { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { usePageTitle } from "@/hooks/use-page-title";
import { cn } from "@/lib/utils";
import { BusinessDayCard } from "./business-day-card";
import { IntegrationsTab } from "./integrations/integrations-tab";
import { slackState } from "./integrations/integration-status";
import { LeadGenRulesCard } from "./lead-gen-rules-card";
import { ResparkSettingsCard } from "./respark-settings-card";
import { SETTINGS_TABS, SettingsBandFrame, TAB_CLASS, type SettingsTab } from "./settings-band-frame";
import { SettingsPageSkeleton } from "./settings-skeleton";
import { SETTINGS_ROOT } from "./settings-ui";

type SettingsPageClientProps = {
  preloadedSlackStatus: Preloaded<typeof api.slack.channels.getInstallationStatus>;
};

const LEAD_GEN_RULES_HASH = "#lead-gen-rules";

function tabFromParam(value: string | null): SettingsTab {
  return SETTINGS_TABS.some((tab) => tab.value === value) ? (value as SettingsTab) : "integrations";
}

/** Writes `?tab=` in place (no navigation), so a tab is linkable. */
function writeTabToUrl(tab: SettingsTab) {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", tab);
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
  const tab = tabFromParam(searchParams.get("tab"));
  const shownTab = tab === "respark" && !canManageSettings ? "integrations" : tab;

  const slackStatus = usePreloadedQuery(preloadedSlackStatus);
  const integrationsTone = slackState(slackStatus).tone;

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

  const tabs = SETTINGS_TABS.filter(({ value }) => canManageSettings || value !== "respark");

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
            {candidate.value === "integrations" && integrationsTone !== "ok" ? (
              <span
                className={cn(
                  "rounded-[4px] bg-board-foreground/8 px-[5px] py-[3px] font-condensed text-[12px] leading-none tracking-[0.02em] tabular-nums",
                  integrationsTone === "danger" ? "text-board-danger" : "text-warning",
                )}
              >
                1<span className="sr-only"> item needs attention</span>
              </span>
            ) : null}
          </a>
        ))}
      />

      {shownTab === "integrations" ? <IntegrationsTab preloadedSlackStatus={preloadedSlackStatus} /> : null}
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
