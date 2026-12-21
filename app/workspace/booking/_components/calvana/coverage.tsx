"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CheckIcon, ChevronRightIcon, CircleAlertIcon, MinusIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { sectionHref } from "@/lib/booking-setup/navigation";
import type { ProviderStatus } from "../providers/booking-provider-card";
import { PortalCard, PortalCardFoot } from "../portal/portal-card";
import { CalvanaPortalPreview } from "./portal-preview";
import type { CalvanaModel, EditSetup } from "./model";

type Props = { status: ProviderStatus; model: CalvanaModel; edit: EditSetup };

export function CalvanaCoverage({ status, model, edit }: Props) {
  const search = useSearchParams();
  const requested = search.get("team");
  const team = status.people.teams.find((t) => t.id === requested);
  const available = status.calvana?.portalForms ?? [];
  function chooseTeam(id: string) {
    const url = new URL(window.location.href);
    url.searchParams.delete("closer");
    if (team?.id === id) url.searchParams.delete("team");
    else url.searchParams.set("team", id);
    window.history.replaceState(null, "", url);
  }

  return (
    <div className="grid min-w-0 items-start gap-3.5 @[62rem]:grid-cols-[minmax(0,1fr)_300px] @[76rem]:grid-cols-[minmax(0,1fr)_326px]">
      <div className="grid min-w-0 gap-3.5">
        <PortalCard id="calvana-access" title="Team access" meta={`${model.portal.length} portal form${model.portal.length === 1 ? "" : "s"}`}
          right={<Button variant="ghost" size="sm" onClick={(e) => edit(0, e.currentTarget)}>Edit access</Button>}>
          {!model.portal.length ? (
            <div className="p-5 text-sm">
              <p className="font-semibold">Choose forms for the portal</p>
              <p className="mt-1 text-muted-foreground">Share a form across teams or choose which teams can send it. Return links stay private.</p>
            </div>
          ) : !status.people.teams.length ? (
            <p className="p-5 text-sm">Add a DM team in <Link href="/workspace/team/teams" className="font-medium underline">Team</Link> to give it access to forms.</p>
          ) : (
            <>
              <div className="max-w-full overflow-auto">
                <table className="w-full border-collapse text-left text-[13px]">
                  <caption className="sr-only">Which Calvana forms each DM team can share</caption>
                  <thead>
                    <tr className="border-b bg-muted/40">
                      <th className="sticky left-0 z-[1] min-w-36 bg-card px-4 py-3 font-medium text-muted-foreground" scope="col">DM team</th>
                      {model.portal.map((form) => (
                        <th key={form.id} className="min-w-35 max-w-56 px-3 py-3 align-top font-semibold wrap-anywhere" scope="col">
                          {form.label}
                          <span className="mt-1 block text-xs font-normal text-muted-foreground">
                            {form.calendars.length} {form.calendars.length === 1 ? "calendar" : "calendars"}
                          </span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {status.people.teams.map((row) => (
                      <tr key={row.id} className={cn("border-b last:border-0", row.id === team?.id && "bg-primary/7")}>
                        <th scope="row" className="sticky left-0 z-[1] max-w-52 bg-card p-1 font-medium">
                          <button type="button" aria-pressed={row.id === team?.id} onClick={() => chooseTeam(row.id)}
                            className="flex w-full items-center justify-between gap-1 rounded-md px-3 py-2 text-left wrap-anywhere hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-primary/12 aria-pressed:text-primary-ink">
                            {row.name}
                            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
                          </button>
                        </th>
                        {model.portal.map((form) => {
                          const allowed = form.teams.some((t) => t.id === row.id);
                          const ready = available.some((f) => f.formId === form.id && f.teamIds.includes(row.id));
                          return (
                            <td key={form.id} className="px-3 py-2">
                              {ready ? (
                                <span className="inline-flex items-center gap-1.5 font-medium text-primary-ink"><CheckIcon aria-hidden className="size-4" />Ready</span>
                              ) : allowed ? (
                                <button type="button" onClick={(e) => edit(model.nextStep, e.currentTarget)}
                                  className="inline-flex items-center gap-1.5 rounded-sm font-medium text-warning-ink hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                                  <CircleAlertIcon aria-hidden className="size-3.5" />Needs setup
                                </button>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-muted-foreground"><MinusIcon aria-hidden className="size-3" />No access</span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <PortalCardFoot className="bg-muted/25 text-muted-foreground">
                {team ? (
                  <>
                    <span className="min-w-0 flex-1 truncate">Previewing {team.name}</span>
                    <button type="button" onClick={() => chooseTeam(team.id)} className="shrink-0 font-medium text-foreground underline">Show all teams</button>
                  </>
                ) : "Select a team to preview its DM links. Ready means the form is configured for that team."}
              </PortalCardFoot>
            </>
          )}
        </PortalCard>
        <PortalCard id="calvana-destinations" title="Calendar assignments" meta="On selected forms"
          right={<Button variant="ghost" size="sm" onClick={(e) => edit(1, e.currentTarget)}>Edit</Button>}>
          <div className="grid gap-3 px-4 py-4">
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-sm"><strong className="text-xl font-semibold tabular-nums">{model.assigned}</strong> of {model.total} assigned</div>
              <Link href={sectionHref("event-types", "calvana")} className="text-[13px] font-medium text-primary-ink hover:underline">View calendars</Link>
            </div>
            {model.total > 0 && (
              <div className="flex h-2 gap-px overflow-hidden rounded-sm bg-muted" aria-hidden>
                <span style={{ flex: model.assigned - model.direct }} className="bg-primary" />
                <span style={{ flex: model.direct }} className="bg-stage-booked" />
                <span style={{ flex: model.missingCalendars }} className="bg-warning/70" />
              </div>
            )}
            <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]">
              <span className="flex items-center gap-1.5"><span className="size-2 rounded-sm bg-primary" />{model.assigned - model.direct} with a fixed program</span>
              <span className="flex items-center gap-1.5"><span className="size-2 rounded-sm bg-stage-booked" />{model.direct} Direct</span>
              <span className="flex items-center gap-1.5"><span className="size-2 rounded-sm bg-warning" />{model.missingCalendars} need{model.missingCalendars === 1 ? "s" : ""} setup</span>
            </div>
            <p className="max-w-prose text-[13px] text-muted-foreground">Direct calendars book one host. The closer can choose a program during the call or when recording a sale.</p>
          </div>
          <PortalCardFoot>
            <Link href={sectionHref("closer-links", "calvana")} className="inline-flex items-center gap-1.5 font-medium hover:underline">
              {model.requiredHosts - model.missingHosts} of {model.requiredHosts} hosts ready <ChevronRightIcon className="size-3.5" aria-hidden />
            </Link>
          </PortalCardFoot>
        </PortalCard>
      </div>
      <CalvanaPortalPreview status={status} teamId={team?.id} closerId={search.get("closer") ?? undefined} />
    </div>
  );
}
