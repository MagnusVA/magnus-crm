"use client";

import Link from "next/link";
import { useQuery } from "convex/react";
import { ChevronRightIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { Button } from "@/components/ui/button";
import { CARD, CardHead } from "@/app/workspace/team/_components/team-ui";
import { IntegrationCardSkeleton } from "@/app/workspace/settings/_components/settings-skeleton";
import {
  ActionRow,
  FACT_FIGURE,
  Fact,
  Facts,
  NoteLine,
  StatusWord,
  type Tone,
} from "@/app/workspace/settings/_components/settings-ui";
import { FATHOM_SETTINGS_HREF } from "./closer-fathom";

/**
 * Fathom on the Integrations tab: each closer connects their own Fathom from
 * Profile, so the card counts who has, says what waits on an admin, and links
 * to Settings → Fathom. Nothing here is lime: the connecting happens on Profile.
 */
export function FathomIntegrationCard() {
  const { role } = useRole();
  return role === "tenant_admin" || role === "tenant_master" ? <FathomSummary /> : null;
}

function FathomSummary() {
  const settings = useQuery(api.fathom.closerConnections.settings, {});

  if (!settings) return <IntegrationCardSkeleton label="Loading Fathom" groups={[2]} />;

  const state: { word: string; tone: Tone } = !settings.configured
    ? { word: "Not set up", tone: "muted" }
    : settings.connectedCount > 0
      ? { word: "Connected", tone: "ok" }
      : { word: "No closers connected", tone: "muted" };
  const unmatched = settings.unmatched.length;

  return (
    <section aria-label="Fathom" className={CARD}>
      <CardHead title="Fathom">
        <StatusWord tone={state.tone}>{state.word}</StatusWord>
      </CardHead>

      <div className="border-b border-border px-4 py-2.5">
        <NoteLine>
          {settings.configured
            ? "Each closer connects their own Fathom from Profile, so Magnus reads the calls they record."
            : "Fathom isn't set up on this deployment yet. Once it is, each closer connects their own Fathom from Profile."}
        </NoteLine>
      </div>

      <Facts>
        <Fact label="Closers" tip="Active closers whose own Fathom is connected.">
          <span className={FACT_FIGURE}>{settings.connectedCount}</span> of{" "}
          <span className={FACT_FIGURE}>
            {settings.closerCount}
            {settings.capped ? "+" : ""}
          </span>{" "}
          closers connected
        </Fact>
        {settings.waitingApprovalCount > 0 ? (
          <Fact label="To approve" tip="Fathom logins that aren't the closer's Magnus email. Approve or reject them on the Fathom page.">
            <span className="text-warning-ink">
              <span className={FACT_FIGURE}>{settings.waitingApprovalCount}</span>{" "}
              {settings.waitingApprovalCount === 1 ? "login waiting" : "logins waiting"}
            </span>
          </Fact>
        ) : null}
        {settings.needsReconnectCount > 0 ? (
          <Fact label="Reconnect" tip="Closers whose Fathom stopped accepting Magnus's access. They reconnect from Profile.">
            <span className="text-warning-ink">
              <span className={FACT_FIGURE}>{settings.needsReconnectCount}</span>{" "}
              {settings.needsReconnectCount === 1 ? "closer needs to reconnect" : "closers need to reconnect"}
            </span>
          </Fact>
        ) : null}
        {unmatched > 0 ? (
          <Fact label="No meeting" tip="Recordings Magnus couldn't tie to a meeting. Match them under Operations, Recordings.">
            <span className="text-warning-ink">
              <Link href="/workspace/operations/recordings" className="underline underline-offset-2">
                <span className={FACT_FIGURE}>{unmatched}</span> {unmatched === 1 ? "recording" : "recordings"}
              </Link>
            </span>
          </Fact>
        ) : null}
      </Facts>

      <ActionRow>
        <Button asChild variant="outline" size="sm">
          <Link href={FATHOM_SETTINGS_HREF}>
            {settings.waitingApprovalCount > 0 ? "Review logins" : "Manage Fathom"}
            <ChevronRightIcon data-icon="inline-end" aria-hidden="true" />
          </Link>
        </Button>
      </ActionRow>
    </section>
  );
}
