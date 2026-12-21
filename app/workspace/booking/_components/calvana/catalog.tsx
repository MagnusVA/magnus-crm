"use client";

import { useState } from "react";
import { useQuery } from "convex/react";
import { ChevronDownIcon, MoreHorizontalIcon, PlusIcon, SearchIcon } from "lucide-react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import { PortalCard, PortalRow, RowText } from "../portal/portal-card";
import { ArchiveProgramDialog, ProgramFormDialog, useRestoreProgram } from "../program-form-dialog";
import { ProgramLinkCodesCard } from "../closer-links/program-link-codes-card";
import type { ProviderStatus } from "../providers/booking-provider-card";
import { PURPOSE, type CalvanaModel, type EditSetup } from "./model";

type Props = { model: CalvanaModel; edit: EditSetup };
const split = "grid min-w-0 items-start gap-3.5 @[62rem]:grid-cols-[minmax(0,1fr)_310px]";
const muted = "text-[13px] leading-5 text-muted-foreground";
const empty = "px-4 py-5 text-sm text-muted-foreground";
const title = "text-sm font-medium wrap-anywhere";

function Search({ value, setValue, label }: { value: string; setValue: (value: string) => void; label: string }) {
  return (
    <div className="relative min-w-0 flex-[1_1_12rem]">
      <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input type="search" placeholder={label} aria-label={label} value={value}
        className="h-8 pl-8 text-sm" onChange={(e) => setValue(e.target.value)} />
    </div>
  );
}

function Programs({ model }: Pick<Props, "model">) {
  const programs = useQuery(api.tenantPrograms.queries.listPrograms, { includeArchived: true });
  const active = programs?.filter((p) => p.archivedAt === undefined);
  const archived = programs?.filter((p) => p.archivedAt !== undefined) ?? [];
  const restore = useRestoreProgram();
  const [editing, setEditing] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<string | null>(null);
  const selected = programs?.find((p) => p._id === editing);
  return (
    <PortalCard title="Programs" right={
      <Button variant="outline" size="sm" onClick={() => setEditing("new")}><PlusIcon aria-hidden />New program</Button>
    }>
      {!active?.length ? <p className={empty}>{programs ? "Create a program to assign it to a calendar." : "Loading programs…"}</p> : (
        <ul>
          {active.map((p) => {
            const count = model.calendars.filter((c) => c.active && c.program?.id === p._id).length;
            return (
              <li key={p._id} className="border-b last:border-b-0">
                <PortalRow>
                  <RowText title={<span className="wrap-anywhere">{p.name}</span>} detail={`${count} active calendar${count === 1 ? "" : "s"}`} />
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button size="icon-sm" variant="ghost" aria-label={`Manage ${p.name}`}>
                        <MoreHorizontalIcon aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => setEditing(p._id)}>Edit program</DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" disabled={active.length === 1}
                        onSelect={() => setArchiving(p._id)}>Archive program</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </PortalRow>
              </li>
            );
          })}
        </ul>
      )}
      {archived.length > 0 && (
        <details className="border-t text-[13px]">
          <summary className="cursor-pointer px-4 py-3 text-muted-foreground">Archived programs ({archived.length})</summary>
          {archived.map((p) => (
            <PortalRow key={p._id} className="bg-muted/25">
              <RowText title={<span className="wrap-anywhere">{p.name}</span>} />
              <Button variant="link" size="sm" aria-label={`Restore ${p.name}`} onClick={() => void restore(p)}>Restore</Button>
            </PortalRow>
          ))}
        </details>
      )}
      <ArchiveProgramDialog program={active?.find((p) => p._id === archiving) ?? null} onDone={() => setArchiving(null)} />
      {editing && (selected || editing === "new") && (
        <ProgramFormDialog open onOpenChange={(open) => { if (!open) setEditing(null); }} program={selected} />
      )}
    </PortalCard>
  );
}

function FormList({ model, edit }: Props) {
  const [query, setQuery] = useState("");
  const forms = model.forms.filter((f) => f.label.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <PortalCard id="calvana-forms" title="Forms" meta={`${model.selected.length} of ${model.forms.length} selected`}
      right={<Button size="sm" variant="ghost" onClick={(e) => edit(0, e.currentTarget)}>Team access</Button>}>
      {model.forms.length > 5 && <div className="border-b px-4 py-2"><Search value={query} setValue={setQuery} label="Search forms" /></div>}
      {!forms.length && <p className={empty}>{query ? "No matching forms." : "Publish a form in Calvana, then refresh the connection."}</p>}
      {forms.map((f) => (
        <details key={f.id} className="group border-b last:border-0">
          <summary className="flex cursor-pointer list-none items-center gap-2.5 px-4 py-3 hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <ChevronDownIcon aria-hidden className="size-4 shrink-0 -rotate-90 text-muted-foreground group-open:rotate-0" />
            <span className="min-w-0 flex-1">
              <span className={cn("block", title)}>{f.label}</span>
              <span className={cn("block", muted)}>
                {f.route ? PURPOSE[f.route.purpose] : f.live ? "Published" : "Unpublished"} · {f.calendars.length} {f.calendars.length === 1 ? "calendar" : "calendars"}
                {f.direct > 0 && ` · ${f.direct} Direct`}
              </span>
            </span>
            <span className={cn("text-[13px] font-medium", !f.route ? "text-muted-foreground" : f.issue ? "text-warning-ink" : "text-primary-ink")}>
              {!f.route ? "Not used" : f.missing ? `${f.missing} to assign` : f.issue ? "Needs setup" : "Ready"}
            </span>
          </summary>
          <div className="grid gap-2 border-t bg-muted/25 px-4 py-3 text-[13px]">
            {f.route && <p className="wrap-anywhere">{f.route.purpose === "return" ? "Private return link" :
              f.teams.length ? `Shared with ${f.teams.map((team) => team.name).join(", ")}` : "No teams have access."}</p>}
            {f.issue && <p className="text-warning-ink">{f.issue}</p>}
            <ul className="divide-y">
              {f.destinations.map((cal) => (
                <li key={cal.id} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
                  <span className="min-w-0 wrap-anywhere">{cal.label}</span>
                  <span className="font-medium">{cal.state === "direct" ? "Direct" : cal.program?.name ?? "Needs setup"}</span>
                </li>
              ))}
            </ul>
          </div>
        </details>
      ))}
    </PortalCard>
  );
}

export function CalvanaCatalog({ model, edit }: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("selected");
  const text = query.trim().toLowerCase();
  const calendars = model.calendars.filter((cal) => {
    if (filter === "selected" && !cal.included) return false;
    if (filter === "unset" && !(cal.included && (cal.state === "unset" || !cal.active))) return false;
    if ((filter === "program" || filter === "direct") && cal.state !== filter) return false;
    return [cal.label, cal.program?.name, cal.hostsLabel].some((value) => value?.toLowerCase().includes(text));
  });
  return (
    <div className={split}>
      <div className="grid min-w-0 gap-3.5">
        <FormList model={model} edit={edit} />
        <PortalCard id="calvana-calendars" title="Calendars" meta={`${model.assigned} of ${model.total} assigned`}
          right={<Button size="sm" variant="outline" onClick={(e) => edit(1, e.currentTarget)}>Edit assignments</Button>}>
          <div className="flex flex-wrap gap-2 border-b px-4 py-2.5">
            <Search label="Search calendars, programs or hosts" value={query} setValue={setQuery} />
            <NativeSelect aria-label="Filter calendars" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <NativeSelectOption value="selected">On selected forms</NativeSelectOption>
              <NativeSelectOption value="unset">Needs setup ({model.missingCalendars})</NativeSelectOption>
              <NativeSelectOption value="direct">Direct</NativeSelectOption>
              <NativeSelectOption value="program">Fixed program</NativeSelectOption>
              <NativeSelectOption value="all">All calendars</NativeSelectOption>
            </NativeSelect>
          </div>
          {!calendars.length && <p className={empty}>{!model.total && filter === "selected" ? "Select a form to see its calendars." : "No matching calendars."}</p>}
          {calendars.map((cal) => (
            <div key={cal.id} className="grid gap-1 border-b px-4 py-3 last:border-0 @2xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] @2xl:gap-4">
              <div>
                <div className={title}>{cal.label}</div>
                <div className={cn(muted, "wrap-anywhere")}>
                  {cal.duration} min · {cal.hosts.length === 1 ? cal.hostsLabel : `${cal.hosts.length} hosts`}
                  {cal.active && !cal.included && " · Outside selected forms"}
                </div>
              </div>
              <div className="self-center">
                {!cal.active ? <span className={muted}>Inactive</span> : cal.state === "direct" ? (
                  <><p className={title}>Direct</p><p className={muted}>Assign at call or sale</p></>
                ) : cal.program ? <p className={title}>{cal.program.name}</p> : (
                  <span className={cn("text-[13px]", cal.included ? "font-medium text-warning-ink" : "text-muted-foreground")}>{cal.included ? "Needs setup" : "Not assigned"}</span>
                )}
              </div>
            </div>
          ))}
        </PortalCard>
      </div>
      <Programs model={model} />
    </div>
  );
}

export function CalvanaHosts({ model, edit, people }: Props & { people: ProviderStatus["people"] }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("selected");
  const hosts = model.hostRows.filter((h) =>
    (filter === "all" || (h.included && (filter === "selected" || !h.ready))) &&
    [h.name, h.closer?.name, h.member?.email].some((value) => value?.toLowerCase().includes(query.trim().toLowerCase()))
  );
  return (
    <div className={split}>
      <PortalCard title="Hosts" meta={`${model.requiredHosts - model.missingHosts} of ${model.requiredHosts} ready`}
        right={<Button variant="ghost" size="sm" onClick={(e) => edit(0, e.currentTarget)}>Edit link types</Button>}>
        <div className="flex flex-wrap gap-2 border-b px-4 py-2.5">
          <Search value={query} setValue={setQuery} label="Search hosts or closers" />
          <NativeSelect aria-label="Filter hosts" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <NativeSelectOption value="selected">On selected forms</NativeSelectOption>
            <NativeSelectOption value="missing">Needs setup ({model.missingHosts})</NativeSelectOption>
            <NativeSelectOption value="all">All hosts</NativeSelectOption>
          </NativeSelect>
        </div>
        <p className="border-b bg-muted/25 px-4 py-2 text-[13px] text-muted-foreground">A Direct calendar can be part of a shared form. Personal and return links need a dedicated form that always books the same host.</p>
        {!hosts.length && <p className={empty}>No matching hosts.</p>}
        {hosts.map((h) => (
          <div key={h.id} className="grid gap-2 border-b px-4 py-3 last:border-0 @2xl:grid-cols-2 @2xl:gap-4">
            <div>
              <p className={title}>{h.name}</p>
              <p className={cn(muted, "wrap-anywhere", !h.ready && "text-warning-ink")}>
                {!h.member?.active || !h.member.pickable || !h.member.takesCalls ? "Unavailable in Calvana" :
                  !h.closer ? "No closer assigned" : h.closer.pending ? `${h.closer.name} · Invite pending` : `Closer · ${h.closer.name}`}
              </p>
            </div>
            <div>
              <p className="text-[13px] font-medium">
                {h.destinations.length} {h.destinations.length === 1 ? "calendar" : "calendars"} · {h.destinations.filter((c) => c.state === "direct").length} Direct
              </p>
              {h.dedicated.length ? h.dedicated.map((f) => (
                <p key={f.id} className={cn(muted, "wrap-anywhere", f.issue && "text-warning-ink")}>
                  {f.route?.purpose === "personal" ? "Personal" : "Return"} · {f.label}{f.issue ? " · Needs setup" : ""}
                </p>
              )) : <p className={muted}>No dedicated links</p>}
            </div>
          </div>
        ))}
      </PortalCard>
      <div className="grid min-w-0 gap-2">
        <ProgramLinkCodesCard programs={people.programs.map((p) => ({ programId: p.id, name: p.name, linkCode: p.linkCode ?? null }))} />
        <p className={cn(muted, "px-1")}>Codes apply to personal links for a fixed program. Direct calls don’t use a program code.</p>
      </div>
    </div>
  );
}
