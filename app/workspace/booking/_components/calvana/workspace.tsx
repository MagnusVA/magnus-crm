"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import { ArrowRightIcon, CircleAlertIcon } from "lucide-react";
import { CalvanaBookingDialog } from "@/components/calvana/booking-dialog";
import { Button } from "@/components/ui/button";
import { usePageTitle } from "@/hooks/use-page-title";
import { sectionHref, sectionLabel, type BookingSection } from "@/lib/booking-setup/navigation";
import { BookingSections, useBookingView } from "../booking-sections";
import { PortalPageClient } from "../portal-page-client";
import { CalvanaInbox } from "../providers/calvana-inbox";
import type { ProviderStatus } from "../providers/booking-provider-card";
import { CalvanaCoverage } from "./coverage";
import { CalvanaCatalog, CalvanaHosts } from "./catalog";
import { calvanaModel, type EditSetup, type SetupStep } from "./model";

const CalvanaSetupDialog = dynamic(() => import("../providers/calvana-setup-dialog"));

const description = {
  coverage: "See which forms each DM team can share and preview the links a closer gets.",
  inbox: "Review appointments, check booking history and recover unfinished forms.",
  "event-types": "Choose the forms your team uses and how each calendar records a program.",
  "closer-links": "Match Calvana hosts to Magnus closers and check personal and return links.",
  portal: "Manage DM access, campaign presets and recent link copies.",
};

type Props = { status: ProviderStatus; section: Exclude<BookingSection, "providers"> };

export default function CalvanaWorkspace({ section, status }: Props) {
  const { canIssue } = useBookingView();
  const conn = status.calvana;
  const model = useMemo(() => conn && calvanaModel(conn, status.people), [conn, status.people]);
  const [step, setStep] = useState<SetupStep | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const edit: EditSetup = (s, button) => {
    trigger.current = button;
    setStep(s);
  };
  const title = sectionLabel(section, "calvana");
  usePageTitle(title + " · Calvana · Booking");
  const reviews = status.held.length + status.cancellations.length +
    status.requests.filter((request) => request.state === "uncertain").length;
  const editable = section !== "inbox" && section !== "portal";
  const stepForSection = section === "closer-links" ? 2 : section === "event-types" || conn?.ready ? 0 : model?.nextStep ?? 0;
  const showReview = editable && !!conn && !!model && !conn.ready;

  return (
    <>
      <header className="overflow-hidden rounded-xl bg-board px-4 pt-3.5 text-board-foreground @lg:px-[18px]">
        <div className="dark flex min-h-[78px] flex-wrap items-center justify-between gap-3 pb-3.5">
          <div className="min-w-0 flex-[1_1_19rem]">
            <h1 className="flex flex-wrap items-center gap-2.5 text-[26px] leading-tight font-semibold tracking-tight">
              {section === "coverage" ? "Booking coverage" : title}
              <span className="rounded border border-board-line px-2 py-1 text-xs font-medium tracking-normal text-board-muted">Calvana</span>
            </h1>
            <p className="mt-1 max-w-[35rem] text-[13px] leading-5 text-board-muted">{description[section]}</p>
          </div>
          {conn && editable && (
            <div className="flex flex-wrap gap-2">
              {canIssue && section === "coverage" && <CalvanaBookingDialog />}
              <Button size="sm" variant={canIssue && section === "coverage" ? "outline" : "default"} disabled={!conn.verified} aria-haspopup="dialog" onClick={(e) => edit(stepForSection, e.currentTarget)}>
                {!conn.mappings ? "Set up Calvana" : section === "closer-links" ? "Assign hosts" : section === "event-types" ? "Edit forms" : "Edit setup"}
              </Button>
            </div>
          )}
        </div>
        <BookingSections section={section} inbox={reviews} problems={model?.selected.filter((f) => f.issue).length}>
          {conn && <span className="ml-auto hidden max-w-60 truncate text-xs text-board-muted @5xl:block">{conn.name}</span>}
        </BookingSections>
      </header>
      {conn && model ? (
        <>
          {(conn.syncError || showReview) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/30 bg-warning-surface px-4 py-2.5 text-[13px] text-warning-ink" role="status">
              <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 flex-[1_1_16rem]">
                {conn.syncError || (conn.needsRefresh ? "Refresh the Calvana catalog before editing setup." : model.missingCalendars
                  ? `${model.missingCalendars} ${model.missingCalendars === 1 ? "calendar needs" : "calendars need"} a program or a Direct assignment.`
                  : conn.issue)}
              </span>
              {conn.syncError || !conn.verified || conn.needsRefresh ? (
                <Link href={sectionHref("providers", "calvana")} className="font-semibold underline">{conn.needsRefresh ? "Refresh in Providers" : "Check connection"}</Link>
              ) : (
                <button type="button" className="inline-flex items-center gap-1 font-semibold underline underline-offset-2" onClick={(e) => edit(model.nextStep, e.currentTarget)}>
                  {["Review forms", "Assign calendars", "Assign hosts", "Review setup"][model.nextStep]}
                  <ArrowRightIcon aria-hidden className="size-3.5" />
                </button>
              )}
            </div>
          )}
          {section === "coverage" && <CalvanaCoverage status={status} model={model} edit={edit} />}
          {section === "event-types" && <CalvanaCatalog model={model} edit={edit} />}
          {section === "closer-links" && <CalvanaHosts model={model} edit={edit} people={status.people} />}
          {section === "inbox" && <CalvanaInbox status={status} />}
          {section === "portal" && <PortalPageClient calvanaStatus={status} />}
          {step !== null && (
            <CalvanaSetupDialog conn={conn} version={status.version} people={status.people}
              trigger={trigger} initialStep={step} onDone={() => setStep(null)} />
          )}
        </>
      ) : (
        <section className="rounded-xl border bg-card p-6">
          <h2 className="font-semibold">Connect Calvana to start setup</h2>
          <p className="my-2 text-sm text-muted-foreground">Verify the workspace first. You can review its forms and hosts before switching.</p>
          <Button asChild size="sm" className="mt-2"><Link href={sectionHref("providers", "calvana")}>Connect Calvana</Link></Button>
        </section>
      )}
    </>
  );
}
