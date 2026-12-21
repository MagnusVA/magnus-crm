"use client";

import { useId, useState } from "react";
import { useQuery } from "convex/react";
import { FileTextIcon } from "lucide-react";
import { closersByTeam, defaultCampaign } from "@/app/dm-links/[portalSlug]/_components/link-sheet-model";
import type { PortalCampaign } from "@/app/dm-links/[portalSlug]/_components/portal-types";
import { TranslatableText } from "@/components/translatable-text";
import { Badge } from "@/components/ui/badge";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/convex/_generated/api";
import { cn } from "@/lib/utils";
import { PortalCard } from "../portal/portal-card";
import type { ProviderStatus } from "../providers/booking-provider-card";

type PreviewProps = { status: ProviderStatus; teamId?: string; closerId?: string };
type PortalForm = NonNullable<ProviderStatus["calvana"]>["portalForms"][number];

export function CalvanaPortalPreview(props: PreviewProps) {
  return <PortalSelection key={`${props.teamId ?? ""}:${props.closerId ?? ""}`} {...props} />;
}

function PortalSelection({ status, teamId, closerId }: PreviewProps) {
  const id = useId();
  const audience = useQuery(api.linkPortal.portalQueries.previewAudience, {});
  const config = useQuery(api.linkPortal.configQueries.getPortalConfigForSettings, {});
  const [selectedCloserId, setSelectedCloserId] = useState(closerId);

  const members = (audience?.dmClosers ?? []).filter((closer) => teamId === undefined || closer.teamId === teamId);
  const groups = closersByTeam(members, "");
  const closer = selectedCloserId === undefined
    ? groups[0]?.closers[0]
    : members.find((member) => member.id === selectedCloserId);
  const teamName = closer?.teamDisplayName ?? status.people.teams.find((team) => team.id === teamId)?.name;
  const forms = closer ? (status.calvana?.portalForms ?? []).filter((form) => form.teamIds.includes(closer.teamId)) : [];
  const loading = audience === undefined || config === undefined;
  const portalOff = config !== undefined && !config?.isEnabled;
  const notice = status.paused
    ? { label: "Paused", detail: "New bookings are paused." }
    : status.selected !== "calvana"
      ? { label: "Preview only", detail: "Calvana forms appear in the live portal when Calvana is active." }
      : portalOff
        ? { label: "Portal off", detail: "Turn on the link portal to make these forms available." }
        : null;

  return (
    <PortalCard
      id={id}
      title="Portal preview"
      right={notice ? <Badge variant="outline"><TranslatableText>{notice.label}</TranslatableText></Badge> : undefined}
    >
      {loading ? (
        <div role="status" aria-label="Loading the portal preview" className="space-y-3 px-4 py-3">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : (
        <>
          {notice ? (
            <p className={cn("border-b px-4 py-2 text-xs", status.paused ? "bg-warning-surface text-warning-ink" : "bg-muted/35 text-muted-foreground")}>
              <TranslatableText>{notice.detail}</TranslatableText>
            </p>
          ) : null}

          <div className="space-y-2 px-4 pt-3 pb-2.5">
            <label htmlFor={`${id}-closer`} className="block text-xs font-medium">Preview as DM</label>
            <NativeSelect
              id={`${id}-closer`}
              aria-describedby={teamName ? `${id}-team` : undefined}
              className="w-full min-w-0"
              value={closer?.id ?? ""}
              disabled={members.length === 0}
              onChange={(event) => setSelectedCloserId(event.target.value)}
            >
              {!closer ? (
                <NativeSelectOption value="" disabled>{members.length ? "Choose an active DM closer" : "No active DM closers"}</NativeSelectOption>
              ) : null}
              {groups.map((group) => (
                <NativeSelectOptGroup key={group.teamId} label={group.teamName}>
                  {group.closers.map((member) => (
                    <NativeSelectOption key={member.id} value={member.id}>{member.displayName}</NativeSelectOption>
                  ))}
                </NativeSelectOptGroup>
              ))}
            </NativeSelect>
            {teamName && <p id={`${id}-team`} className="text-xs text-muted-foreground"><TranslatableText>{teamName}</TranslatableText></p>}
          </div>

          {closer && audience ? (
            <PreviewForms
              key={closer.id}
              campaigns={audience.campaignPresets}
              forms={forms}
              paused={status.paused}
              teamName={closer.teamDisplayName}
              source={closer.teamUtmSource}
              medium={closer.utmMedium}
              issue={status.calvana?.portalForms.length ? undefined : status.calvana?.issue ?? undefined}
            />
          ) : null}
        </>
      )}
    </PortalCard>
  );
}

function PreviewForms({ campaigns, forms, paused, teamName, source, medium, issue }: {
  campaigns: PortalCampaign[];
  forms: PortalForm[];
  paused: boolean;
  teamName: string;
  source: string;
  medium: string;
  issue?: string;
}) {
  const campaignSelectId = useId();
  const [campaignId, setCampaignId] = useState<string>();
  const campaign = campaigns.find((preset) => preset.id === campaignId) ?? defaultCampaign(campaigns);
  const includesDirect = forms.some((form) => form.direct);

  return (
    <>
      <div className="space-y-2 px-4 pb-3">
        {campaign ? (
          <>
            <label htmlFor={campaignSelectId} className="block text-xs font-medium">Campaign</label>
            <NativeSelect
              id={campaignSelectId}
              className="w-full min-w-0"
              value={campaign.id}
              onChange={(event) => setCampaignId(event.target.value)}
            >
              {campaigns.map((preset) => (
                <NativeSelectOption key={preset.id} value={preset.id}>{preset.label}</NativeSelectOption>
              ))}
            </NativeSelect>
          </>
        ) : <p className="text-xs text-warning-ink">Add a campaign preset so DMs can copy links.</p>}
      </div>

      {!paused ? (
        <div className="space-y-1 border-t px-4 pt-3 pb-2 text-xs">
          <h3 className="font-semibold">Booking forms</h3>
          {includesDirect && (
            <p className="text-muted-foreground">Direct bookings leave the program unassigned until the call or sale.</p>
          )}
        </div>
      ) : null}
      {paused ? null : forms.length === 0 ? (
        <p className="px-4 pb-3 text-xs text-muted-foreground">
          <TranslatableText>{issue ?? `No booking forms for ${teamName}.`}</TranslatableText>
        </p>
      ) : (
        <ul aria-label="Booking forms" className="divide-y px-4">
          {forms.map((form) => {
            const detail = [
              form.programName === form.name ? undefined : form.programName,
              form.hostName ? `Book with ${form.hostName}` : undefined,
              form.purpose === "routing" && !form.programName && !form.direct ? "Program chosen at booking" : undefined,
            ].filter(Boolean).join(" · ");

            return (
              <li key={form.formId} className="flex gap-2.5 py-2 first:pt-0">
                <FileTextIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <h4 className="text-sm font-medium [overflow-wrap:anywhere]"><TranslatableText>{form.name}</TranslatableText></h4>
                    {form.direct && (
                      <Badge variant="muted"><TranslatableText>{form.direct === "only" ? "Direct" : "Program or Direct"}</TranslatableText></Badge>
                    )}
                  </div>
                  {detail && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]"><TranslatableText>{detail}</TranslatableText></p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {!paused && campaign && forms.length > 0 ? (
        <details className="border-t bg-muted/35 px-4 py-2 text-xs">
          <summary className="cursor-pointer rounded-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Link tracking</summary>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 font-mono text-muted-foreground" translate="no">
            <dt>utm_source</dt>
            <dd className="[overflow-wrap:anywhere]">{source}</dd>
            <dt>utm_medium</dt>
            <dd className="[overflow-wrap:anywhere]">{medium}</dd>
            <dt>utm_campaign</dt>
            <dd className="[overflow-wrap:anywhere]">{campaign.utmCampaign}</dd>
          </dl>
          {forms.some((form) => form.purpose === "personal" && form.programName) && (
            <p className="mt-2 text-muted-foreground">Personal links for a program also include its link code.</p>
          )}
        </details>
      ) : null}
    </>
  );
}
