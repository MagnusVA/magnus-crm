"use client";

import { useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";
import { SectionErrorBoundary } from "@/app/workspace/_components/section-error-boundary";
import { BandFigure, BandFigures } from "@/app/workspace/team/_components/band/band-figure";
import { CARD } from "@/app/workspace/team/_components/team-ui";
import { SETTINGS_ROOT } from "@/app/workspace/settings/_components/settings-ui";
import { SecondOpinionSettingsRow } from "@/components/second-opinion/settings-row";
import { UnmatchedRecordingList } from "@/components/fathom/unmatched-recordings";
import { useCoverageNow } from "@/components/fathom/closer-fathom";
import { usePageTitle } from "@/hooks/use-page-title";
import { FathomClosersCard, type FathomCoverage } from "./fathom-closers-card";
import { FathomPageBand } from "./fathom-page-band";
import { FathomSplitCard } from "./fathom-split-card";
import { ClosersCardSkeleton, FathomPageSkeleton } from "./fathom-page-skeleton";

type FathomSettings = FunctionReturnType<typeof api.fathom.closerConnections.settings>;

/**
 * Settings → Fathom (docs/reviews/fathom-closer-oauth.html, Screens): the
 * band totals the floor, the closers table leads, then recordings without a
 * meeting, how recordings with several calls are split, and the second
 * opinion. Each card fails in place.
 */
export function FathomPageClient() {
  usePageTitle("Fathom");
  const now = useCoverageNow();
  const settings = useQuery(api.fathom.closerConnections.settings, {});
  if (!settings) return <FathomPageSkeleton />;

  return (
    <div className={SETTINGS_ROOT}>
      <FathomPageBand
        windowLabel={
          <SectionErrorBoundary sectionName="Fathom window" fallback={<span hidden />}>
            <WindowPhrase now={now} />
          </SectionErrorBoundary>
        }
        figures={
          <SectionErrorBoundary sectionName="Fathom figures" fallback={<span hidden />}>
            <FathomFigures settings={settings} now={now} />
          </SectionErrorBoundary>
        }
      />
      <SectionErrorBoundary sectionName="Closers">
        <ClosersSection configured={settings.configured} now={now} />
      </SectionErrorBoundary>
      <div className="grid gap-3.5 @4xl:grid-cols-2 @4xl:items-start">
        <SectionErrorBoundary sectionName="Recordings without a meeting">
          <section aria-label="Recordings without a meeting" className={CARD}>
            <UnmatchedRecordingList recordings={settings.unmatched} capped={settings.capped} list="unmatched" />
          </section>
        </SectionErrorBoundary>
        <div className="flex min-w-0 flex-col gap-3.5">
          <SectionErrorBoundary sectionName="Recordings with several calls">
            <FathomSplitCard />
          </SectionErrorBoundary>
          <SectionErrorBoundary sectionName="Second opinion">
            <section aria-label="Second opinion" className={CARD}>
              <SecondOpinionSettingsRow fathomConnected={settings.connectedCount > 0} />
            </section>
          </SectionErrorBoundary>
        </div>
      </div>
    </div>
  );
}

// The band's window, its figures and the table each read the same coverage
// query (one subscription), so each fails or loads in its own place.

function useCoverage(now: number): FathomCoverage | undefined {
  return useQuery(api.fathom.coverage.closers, { now });
}

function WindowPhrase({ now }: { now: number }) {
  const coverage = useCoverage(now);
  return coverage ? <> Last 14 completed business days · {coverage.window.label}.</> : null;
}

function ClosersSection({ configured, now }: { configured: boolean; now: number }) {
  const coverage = useCoverage(now);
  if (!coverage) return <ClosersCardSkeleton />;
  return <FathomClosersCard coverage={coverage} configured={configured} now={now} />;
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** Closers connected, held calls recorded, and closers needing attention. */
function FathomFigures({ settings, now }: { settings: FathomSettings; now: number }) {
  const coverage = useCoverage(now);
  const totals = coverage?.totals;
  const percent = totals && totals.held ? Math.round((totals.recorded / totals.held) * 100) : null;
  // The same words the rows' rates carry: provisional or partial anywhere makes the total so.
  const notes = coverage
    ? [
        coverage.rows.some((row) => row.rate.provisional) ? "provisional" : null,
        coverage.capped || coverage.rows.some((row) => row.rate.partial) ? "partial" : null,
      ].filter(Boolean)
    : [];
  const noteText = notes.length ? ` · ${notes.join(" · ")}` : "";
  return (
    <BandFigures>
      <BandFigure
        label="Closers connected"
        tip="Closers whose own Fathom is connected from Profile."
        value={settings.connectedCount}
        of={settings.closerCount}
        tone={settings.waitingApprovalCount > 0 ? "warning" : "default"}
        caption={
          settings.waitingApprovalCount > 0
            ? `${plural(settings.waitingApprovalCount, "login", "logins")} waiting for your approval`
            : settings.needsReconnectCount > 0
              ? `${plural(settings.needsReconnectCount, "closer needs", "closers need")} to reconnect`
              : "connect from Profile"
        }
      />
      <BandFigure
        label="Held calls recorded"
        tip="Held meetings in the window with the closer's own recording matched to the meeting."
        value={totals ? (totals.held ? totals.recorded : "—") : "…"}
        of={totals && totals.held ? totals.held : undefined}
        caption={percent === null ? `no held calls yet${noteText}` : `${percent}% · own recording matched${noteText}`}
      />
      <BandFigure
        label="Need attention"
        tip="Closers with an amber or red status word or recording rate."
        value={totals ? totals.needAttention : "…"}
        tone={totals?.needAttention ? "warning" : "default"}
        caption="closers with an amber or red word"
      />
    </BandFigures>
  );
}
