"use client";

import { useCallback, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { useMutation } from "convex/react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, SearchIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { calendarChange, formChange, routeIssue } from "@/convex/calvana/catalog";
import type { Catalog, Mappings } from "@/convex/calvana/schema";
import { ActionDialogHeader, ACTION_DIALOG_WIDE } from "@/app/workspace/_components/action-dialog";
import { Initials, LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { TranslatableText } from "@/components/translatable-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  applyDirect,
  calendarCounts,
  calendarState,
  directEligible,
  setupLabel,
  setupScope,
  unavailableAssignments,
} from "@/lib/booking-setup/calvana-setup";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { NoteLine, StatusWord } from "@/app/workspace/settings/_components/settings-ui";
import type { ProviderStatus } from "./booking-provider-card";

type Calvana = NonNullable<ProviderStatus["calvana"]>;
type People = ProviderStatus["people"];
type Route = Mappings["forms"][number];
type Purpose = Route["purpose"];
type ApprovalReview = NonNullable<Calvana["approvalReview"]>;
type Compared = Extract<ApprovalReview, { state: "compared" }>;
/** 1-based positions in the current status catalog arrays that have a visible Review row. */
type Shown = { forms: ReadonlySet<number>; calendars: ReadonlySet<number>; hosts: ReadonlySet<number> };

const STEPS = ["Forms", "Calendars", "Hosts", "Review"] as const;
const INSTRUCTIONS = [
  "Choose the forms Magnus can use. Open a selected form to edit its purpose and team access.",
  "Choose a Magnus program for each calendar on your selected forms. A one-host calendar can be Direct, so its program is chosen on the call or sale.",
  "Choose the Magnus closer for each host. Check the name and email before accepting a match.",
  "Check each form and choose whether to share Calvana analytics with your reporting team.",
];
const ROW = "grid gap-2 px-5 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center sm:gap-x-5";

const PURPOSES: Record<Purpose, { label: string; help: string }> = {
  routing: { label: "Booking portal", help: "Calvana chooses the calendar. A form can include fixed programs and Direct calls." },
  program: { label: "One program", help: "Every booking from this form lands in one program." },
  personal: { label: "Personal link", help: "Always books one closer. Use one fixed program or only Direct calendars." },
  return: { label: "Return link", help: "For private follow-up and no-show links. Use one closer and either one fixed program or only Direct calendars." },
};

// Select value for an explicit Direct row (programId: null). An empty value means no row.
const DIRECT = "direct";
const DIRECT_LABEL = "Direct · assign later";

const EMPTY: Mappings = { hosts: [], calendars: [], forms: [], analytics: false };

function normalizedEmail(email: string) {
  return email.trim().toLowerCase();
}

// Read the clock when Review opens too. A tab can outlive the catalog it displays.
function useApprovalReview(conn: Calvana, enabled: boolean): ApprovalReview | null {
  const review = enabled ? conn.approvalReview : undefined;
  const expiry = review?.state === "compared" ? review.expiresAt : undefined;
  const subscribe = useCallback((check: () => void) => {
    if (!expiry) return () => {};
    const timer = setTimeout(check, Math.max(0, expiry - Date.now()) + 1);
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [expiry]);
  const expired = useSyncExternalStore(subscribe, () => !!expiry && Date.now() >= expiry, () => true);
  if (!review || conn.approvedAt !== undefined) return null;
  if (review.state === "compared" && (expired || conn.needsRefresh || review.checkedAt !== conn.checkedAt))
    return { state: "stale" };
  return review;
}

export default function CalvanaSetupDialog({
  conn,
  people,
  version,
  trigger,
  onDone,
  initialStep = 0,
}: {
  conn: Calvana;
  people: People;
  version: number;
  trigger: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
  initialStep?: 0 | 1 | 2 | 3;
}) {
  const save = useMutation(api.calvana.settings.saveMappings);
  const [initial] = useState(() => conn.mappings ?? EMPTY);
  const [draft, setDraft] = useState<Mappings>(initial);
  const [initialVersion] = useState(version);
  const stale = initialVersion !== version;
  const [step, setStep] = useState<number>(initialStep);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmDirect, setConfirmDirect] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { catalog } = conn;
  // Catalog refreshes can change routing without a booking settings version bump.
  const [reviewedCatalog, setReviewedCatalog] = useState(catalog);
  const forms = catalog.forms.map((form) => ({
    ...form,
    name: setupLabel(form, reviewedCatalog.forms, catalog.forms),
  }));
  const calendarLabel = (cal: Catalog["calendars"][number]) =>
    setupLabel(cal, reviewedCatalog.calendars, catalog.calendars);
  const { calendarIds, memberIds } = setupScope(catalog, draft.forms);
  const members = catalog.members.filter((m) => m.active && m.takesCalls);
  const calendars = catalog.calendars.filter((c) => c.active);
  const reviewing = step === STEPS.length - 1;
  const hostOf = (memberId: string) => draft.hosts.find((h) => h.memberId === memberId)?.userId;
  const programOf = (calendarId: string) =>
    draft.calendars.find((c) => c.calendarId === calendarId)?.programId;
  const routeOf = (formId: string) => draft.forms.find((f) => f.formId === formId);

  const setHost = (memberId: string, value: string) => {
    const userId = people.closers.find((c) => c.id === value)?.id;
    setDraft((d) => ({
      ...d,
      hosts: [...d.hosts.filter((h) => h.memberId !== memberId), ...(userId ? [{ memberId, userId }] : [])],
    }));
  };
  const setProgram = (calendarId: string, value: string) => {
    const programId = value === DIRECT ? null : people.programs.find((p) => p.id === value)?.id;
    setDraft((d) => ({
      ...d,
      calendars: [
        ...d.calendars.filter((c) => c.calendarId !== calendarId),
        ...(programId !== undefined ? [{ calendarId, programId }] : []),
      ],
    }));
  };
  const setRoute = (formId: string, route: Route | null) => {
    setDraft((d) => {
      const forms = d.forms.filter((f) => f.formId !== formId);
      return { ...d, forms: route ? [...forms, route] : forms };
    });
  };

  const hostsReady = members.filter(
    (m) =>
      memberIds.has(m.id) && m.pickable && people.closers.some((c) => c.id === hostOf(m.id) && !c.pending),
  ).length;
  const programIds = new Set<string>(people.programs.map((p) => p.id));
  const rowOf = (calendarId: string) => draft.calendars.find((c) => c.calendarId === calendarId);
  const stateOf = (cal: Catalog["calendars"][number]) => calendarState(cal, rowOf(cal.id), programIds);
  const counts = calendarCounts(calendars, draft.calendars, programIds, calendarIds);
  const assigned = counts.program + counts.direct;
  const needsSetup = new Set(
    calendars.filter((c) => calendarIds.has(c.id) && stateOf(c) === "unset").map((c) => c.id),
  );
  // Bulk Direct only offers calendars with no row at all, so it can't replace a choice.
  const eligible = calendars.filter((c) => directEligible(c, draft.calendars));
  const chosen = eligible.filter((c) => picked.has(c.id));
  const togglePick = (id: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const applyBulkDirect = () => {
    setDraft((d) => applyDirect(d, calendars, chosen.map((c) => c.id)));
    toast.success(`${plural(chosen.length, "calendar")} marked Direct in this draft.`);
    setPicked(new Set());
    setConfirmDirect(false);
  };
  const formMix = (formId: string) => {
    const form = catalog.forms.find((f) => f.id === formId);
    if (!form?.calendars.length) return null;
    const mix = calendarCounts(calendars, draft.calendars, programIds, new Set(form.calendars));
    return [
      plural(form.calendars.length, "calendar"),
      mix.direct ? `${mix.direct} Direct` : null,
      mix.unset ? `${mix.unset} need${mix.unset === 1 ? "s" : ""} setup` : null,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const { removed, repaired } = unavailableAssignments(draft, catalog, people);
  const routes = draft.forms.map((route) => {
    const previous = reviewedCatalog.forms.find((f) => f.id === route.formId);
    const current = catalog.forms.find((f) => f.id === route.formId);
    const form = current ?? previous;
    return {
      ...route,
      name: form ? setupLabel(form, reviewedCatalog.forms, catalog.forms) : "Unavailable form · " + route.formId,
      issue: routeIssue(catalog, draft, people, route),
      change: catalog !== reviewedCatalog && formChange(reviewedCatalog, catalog, route.formId),
      before: previous?.calendars,
      after: current?.calendars,
    };
  });
  const extraCalendars = draft.calendars.map((c) => c.calendarId).filter((id) => !calendarIds.has(id));
  const changes = routes.filter((route) => route.change).map(({ formId, name, issue, change, before, after }) =>
    ({ key: formId, name, issue, change, before, after }),
  );
  if (catalog !== reviewedCatalog) {
    for (const id of extraCalendars) {
      const change = calendarChange(reviewedCatalog, catalog, id);
      if (change) {
        changes.push({ key: id, name: "Calendar outside selected forms", issue: null, change, before: [id], after: [id] });
      }
    }
  }
  const changed = changes.length > 0;
  const review = useApprovalReview(conn, reviewing && !stale);
  const positions = (rows: { id: string }[]) => {
    const byId = new Map<string, number | undefined>();
    if (review?.state === "compared") {
      rows.forEach(({ id }, i) => byId.set(id, !id || byId.has(id) ? undefined : i + 1));
    }
    return byId;
  };
  const position = {
    forms: positions(catalog.forms), calendars: positions(catalog.calendars), hosts: positions(catalog.members),
  };
  const shownForms = new Set<number>();
  const shownCalendars = new Set<number>();
  const shownHosts = new Set<number>();
  if (review?.state === "compared") {
    // Only entries the Review rows below render from the current catalog get a number.
    const add = (set: Set<number>, n: number | undefined) => n !== undefined && set.add(n);
    for (const route of routes) {
      if (!changed || route.change) add(shownForms, position.forms.get(route.formId));
    }
    // During a refresh the "Now" column covers only the rows that changed.
    const visible = changed ? changes.flatMap(c => c.after ?? []) :
      [...routes.flatMap(r => r.after ?? []), ...extraCalendars];
    for (const id of visible) {
      const number = position.calendars.get(id);
      if (!number) continue;
      const calendar = catalog.calendars[number - 1];
      shownCalendars.add(number);
      for (const memberId of calendar.hosts) add(shownHosts, position.hosts.get(memberId));
    }
  }
  const shown: Shown = { forms: shownForms, calendars: shownCalendars, hosts: shownHosts };
  const ref = (kind: keyof Shown, id: string) => {
    const n = review?.state === "compared" ? position[kind].get(id) : undefined;
    return n && shown[kind].has(n) ? <span className="font-normal text-muted-foreground tabular-nums">#{n} </span> : null;
  };
  const destinations = (source: Catalog, ids?: string[]) => {
    if (!ids) return <NoteLine tone="warning">Form unavailable</NoteLine>;
    if (!ids.length) return <NoteLine tone="warning">No calendars</NoteLine>;
    return (
      <ul className="grid gap-2 text-[13px] wrap-anywhere">
        {ids.map((id) => {
          const calendar = source.calendars.find((c) => c.id === id);
          const programId = programOf(id);
          const program = people.programs.find((p) => p.id === programId);
          const current = source === catalog;
          const hosts = calendar?.hosts.map((memberId, index) => {
            const member = source.members.find((m) => m.id === memberId);
            const host = member
              ? setupLabel(member, reviewedCatalog.members, catalog.members)
              : "Unavailable host";
            const closer = people.closers.find((c) => c.id === hostOf(memberId))?.name;
            return (
              <span key={index}>
                {index > 0 && ", "}
                {current && member && ref("hosts", memberId)}
                {closer && closer === member?.name ? host : `${host} → ${closer ?? "Unassigned"}`}
              </span>
            );
          });
          return (
            <li key={id}>
              <span className="font-medium">
                {current && calendar && ref("calendars", id)}
                {calendar ? calendarLabel(calendar) : "Unavailable calendar · " + id}
                {calendar && !calendar.active && " · Disabled"}
              </span>
              <NoteLine>
                {programId === null ? DIRECT_LABEL : program ? `Program · ${program.name}` : "Needs setup"}
              </NoteLine>
              <NoteLine>Hosts · {hosts?.length ? hosts : "None"}</NoteLine>
            </li>
          );
        })}
      </ul>
    );
  };
  const needsBookingForm = !draft.forms.some((r) => r.purpose !== "return");
  const incomplete = needsBookingForm || removed.length > 0 || routes.some((route) => route.issue);
  const summaries = [
    `${routes.length} selected`,
    `${assigned} of ${calendarIds.size} set`,
    `${hostsReady} of ${memberIds.size} ready`,
    changed ? "Check changes" : incomplete ? "Needs setup" : "Ready to confirm",
  ];
  const close = () => {
    if (saving) return;
    if (confirmDirect) return setConfirmDirect(false);
    if (draft === initial) onDone();
    else setDiscard(true);
  };
  const submit = async () => {
    if (conn.pendingCalendars) return;
    setSaving(true);
    setError(null);
    try {
      await save({ expectedVersion: initialVersion, checkedAt: conn.checkedAt, mappings: draft });
      toast.success(
        incomplete ? "Mappings saved. Finish setup before using these forms." : "Calvana setup confirmed.",
      );
      onDone();
    } catch (caught) {
      setError(getErrorMessage(caught, "The setup wasn’t saved."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className={cn(
          ACTION_DIALOG_WIDE,
          "@container flex h-[min(43rem,92dvh)] max-w-[calc(100%-1rem)] flex-col sm:max-w-[51rem]",
        )}
        showCloseButton={!saving && !discard}
        onInteractOutside={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.current?.focus();
        }}
        onEscapeKeyDown={(e) => {
          if (discard) {
            e.preventDefault();
            setDiscard(false);
          }
        }}
      >
        <div className="[@media(max-height:30rem)]:sr-only">
          <ActionDialogHeader title="Set up Calvana" description={conn.name} />
        </div>
        <nav
          aria-label="Setup steps"
          className="grid grid-cols-4 border-b bg-background [@media(max-height:30rem)]:pr-11"
        >
          {STEPS.map((name, index) => (
            <button
              key={name}
              type="button"
              onClick={() => setStep(index)}
              aria-current={step === index ? "step" : undefined}
              disabled={saving || discard || confirmDirect}
              className="flex min-w-0 flex-col items-center gap-1.5 border-b-2 border-transparent px-1 py-3 text-[13px] text-muted-foreground outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current=step]:border-primary aria-[current=step]:bg-primary/10 aria-[current=step]:text-foreground @xl:flex-row @xl:gap-2.5 @xl:px-4 @xl:text-left"
            >
              <span
                aria-hidden
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full border text-xs font-semibold",
                  step === index ? "border-primary bg-primary text-primary-foreground" : "bg-card",
                )}
              >
                {index + 1}
              </span>
              <span className="grid min-w-0 gap-0.5">
                <span className="font-semibold">{name}</span>
                <span className="hidden text-xs tabular-nums @xl:block">{summaries[index]}</span>
              </span>
            </button>
          ))}
        </nav>
        {confirmDirect && (
          <div className="flex min-h-0 flex-1 flex-col" role="alert">
            <div className="border-b px-5 py-4">
              <h3 className="font-semibold">Set {plural(chosen.length, "one-host calendar")} to Direct?</h3>
              <NoteLine className="mt-1">
                These bookings will start without a program. The closer can choose one on the call or at sale.
                Your existing assignments stay in place.
              </NoteLine>
            </div>
            <ul aria-label="Selected calendars and hosts" className="min-h-0 flex-1 divide-y overflow-y-auto">
              {chosen.map((cal) => {
                const member = catalog.members.find((m) => m.id === cal.hosts[0]);
                return (
                  <li key={cal.id} className={cn(ROW, "gap-y-0.5 py-2.5 text-[13px] wrap-anywhere")}>
                    <span className="font-medium">{calendarLabel(cal)}</span>
                    <span className="text-muted-foreground">
                      {member ? setupLabel(member, reviewedCatalog.members, catalog.members) : "Unavailable host"}
                    </span>
                  </li>
                );
              })}
            </ul>
            <NoteLine className="border-t bg-muted/30 px-5 py-2">Changes stay in this draft until you confirm setup.</NoteLine>
          </div>
        )}
        <div key={step} inert={saving || discard} className={cn("min-h-0 flex-1 flex-col overflow-y-auto", confirmDirect ? "hidden" : "flex")}>
          <div
            className="flex flex-wrap items-baseline justify-between gap-1 px-5 py-3.5 [@media(max-height:30rem)]:sr-only"
            aria-live="polite"
          >
            <h3 className="font-semibold @xl:hidden">{summaries[step]}</h3>
            <NoteLine>
              {reviewing && changed
                ? "Calvana updated these forms or calendars while you were editing. Compare the assignments before continuing."
                : INSTRUCTIONS[step]}
            </NoteLine>
          </div>
          {step === 0 && (
            <SetupList
              label="forms"
              items={forms}
              render={(form) => (
                <FormRoute
                  form={form}
                  route={routeOf(form.id)}
                  teams={people.teams}
                  onChange={(route) => setRoute(form.id, route)}
                />
              )}
              empty="Publish a form in Calvana, then refresh the connection."
            />
          )}
          {step === 1 && (
            <SetupList
              label="calendars"
              items={calendars}
              required={calendarIds}
              pending={needsSetup}
              empty="There are no active calendars. Check your calendar settings in Calvana."
              toolbar={(visible) => {
                const shown = visible.filter((cal) => eligible.includes(cal));
                return (
                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t bg-muted/30 px-5 py-2 text-[13px]"
                    aria-live="polite"
                  >
                    <span className="mr-auto text-muted-foreground tabular-nums">
                      {counts.program} with a fixed program · {counts.direct} Direct ·{" "}
                      <span className={cn(counts.unset > 0 && "text-warning-ink")}>
                        {counts.unset} need{counts.unset === 1 ? "s" : ""} setup
                      </span>
                    </span>
                    {chosen.length > 0 ? (
                      <>
                        <span className="tabular-nums">{chosen.length} selected</span>
                        <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>
                          Clear
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setConfirmDirect(true)}>
                          Set Direct…
                        </Button>
                      </>
                    ) : shown.length > 0 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setPicked(new Set(shown.map((cal) => cal.id)))}
                      >
                        Select {plural(shown.length, "eligible calendar")}
                      </Button>
                    ) : null}
                  </div>
                );
              }}
              render={(cal) => {
                const id = `calvana-calendar-${cal.id}`;
                const healthy =
                  !cal.health || cal.health === "operational" || cal.health === "no_availability";
                const row = rowOf(cal.id);
                const state = stateOf(cal);
                const oneHost = cal.hosts.length === 1;
                const canPick = eligible.includes(cal);
                return (
                  <div className={ROW}>
                    <div className="flex min-w-0 items-start gap-3">
                      {eligible.length > 0 &&
                        (canPick ? (
                          <Checkbox
                            className="mt-0.5"
                            aria-label={`Select ${calendarLabel(cal)} for Direct`}
                            checked={picked.has(cal.id)}
                            disabled={confirmDirect}
                            onCheckedChange={(checked) => togglePick(cal.id, checked === true)}
                          />
                        ) : (
                          <span aria-hidden className="w-4 shrink-0" />
                        ))}
                      <label htmlFor={id} className="min-w-0">
                        <span className="block font-medium wrap-anywhere">{calendarLabel(cal)}</span>
                        <span className="block text-[13px] text-muted-foreground">
                          {cal.duration} min · {plural(cal.hosts.length, "host")}
                        </span>
                        {!healthy || !cal.hosts.length ? (
                          <span className="block text-[13px] text-warning-ink">
                            {!healthy ? cal.health?.replace(/_/g, " ") : "No hosts in Calvana"}
                          </span>
                        ) : null}
                        {row?.programId === null && !oneHost ? (
                          <span className="block text-[13px] text-warning-ink">
                            Direct needs one host. Choose a program.
                          </span>
                        ) : state === "direct" ? (
                          <span className="block text-[13px] text-muted-foreground">
                            Program chosen on the call or sale
                          </span>
                        ) : state === "unset" && calendarIds.has(cal.id) ? (
                          <span className="block text-[13px] text-warning-ink">
                            {row ? "Program unavailable. Choose another." : "Needs setup"}
                          </span>
                        ) : null}
                      </label>
                    </div>
                    <NativeSelect
                      id={id}
                      className="w-full"
                      value={row ? (row.programId ?? DIRECT) : ""}
                      onChange={(e) => setProgram(cal.id, e.target.value)}
                    >
                      <NativeSelectOption value="">Not set up</NativeSelectOption>
                      {(oneHost || row?.programId === null) && (
                        <NativeSelectOption value={DIRECT} disabled={!oneHost}>
                          {DIRECT_LABEL}
                        </NativeSelectOption>
                      )}
                      <NativeSelectOptGroup label="Program">
                        {row?.programId && !programIds.has(row.programId) && (
                          <NativeSelectOption value={row.programId} disabled>
                            Unavailable program
                          </NativeSelectOption>
                        )}
                        {people.programs.map((p) => (
                          <NativeSelectOption key={p.id} value={p.id}>
                            {p.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelectOptGroup>
                    </NativeSelect>
                  </div>
                );
              }}
            />
          )}
          {step === 2 && (
            <SetupList
              label="hosts"
              items={members}
              required={memberIds}
              empty="No active Calvana members take calls yet."
              render={(member) => {
                const userId = hostOf(member.id);
                const closer = people.closers.find((c) => c.id === userId);
                const suggestion = userId
                  ? undefined
                  : people.closers.find(
                      (c) =>
                        normalizedEmail(c.email) === normalizedEmail(member.email) &&
                        !draft.hosts.some((h) => h.userId === c.id),
                    );
                const id = `calvana-host-${member.id}`;
                return (
                  <div className={ROW}>
                    <label htmlFor={id} className="flex min-w-0 items-center gap-2.5">
                      <Initials name={member.name} />
                      <span className="min-w-0 wrap-anywhere">
                        <span className="block font-medium">{member.name}</span>
                        <span className="block text-[13px] text-muted-foreground">{member.email}</span>
                        {!member.pickable && (
                          <span className="block text-[13px] text-warning-ink">Unavailable in Calvana</span>
                        )}
                      </span>
                    </label>
                    <div className="grid min-w-0 gap-1">
                      <NativeSelect
                        id={id}
                        className="w-full"
                        value={userId ?? ""}
                        onChange={(e) => setHost(member.id, e.target.value)}
                      >
                        <NativeSelectOption value="">Choose closer</NativeSelectOption>
                        {people.closers.map((c) => {
                          const taken = c.id !== userId && draft.hosts.some((h) => h.userId === c.id);
                          return (
                            <NativeSelectOption key={c.id} value={c.id} disabled={taken}>
                              {c.name}
                              {c.pending ? " · invite pending" : ""}
                              {taken ? " · already connected" : ""}
                            </NativeSelectOption>
                          );
                        })}
                      </NativeSelect>
                      {suggestion && (
                        <button
                          type="button"
                          className="w-fit cursor-pointer text-left text-[13px] font-medium text-primary-ink underline underline-offset-2"
                          onClick={() => setHost(member.id, suggestion.id)}
                        >
                          Use {suggestion.name} · email match
                        </button>
                      )}
                      {closer?.pending && (
                        <NoteLine tone="warning">Waiting for the closer to accept the invitation.</NoteLine>
                      )}
                    </div>
                  </div>
                );
              }}
            />
          )}
          {reviewing && changed && (
            <div key={conn.checkedAt} className="min-h-0 flex-1 overflow-y-auto border-t">
              {review && <ApprovalEvidence review={review} shown={shown} timezone={conn.timezone} />}
              <div role="alert" className="divide-y">
                {changes.map(({ key, name, issue, change, before, after }) => (
                  <section key={key} className="px-5 py-4">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <h4 className="font-semibold wrap-anywhere">{ref("forms", key)}{name}</h4>
                      <StatusWord tone="warning">{change}</StatusWord>
                    </div>
                    <dl className="mt-2 grid gap-3 @xl:grid-cols-2">
                      <div>
                        <dt className={LABEL}>Before</dt>
                        <dd className="mt-1">{destinations(reviewedCatalog, before)}</dd>
                      </div>
                      <div>
                        <dt className={cn(LABEL, "text-primary-ink")}>Now</dt>
                        <dd className="mt-1">{destinations(catalog, after)}</dd>
                      </div>
                    </dl>
                    {issue && (
                      <NoteLine tone="warning" className="mt-2">
                        {issue}
                      </NoteLine>
                    )}
                  </section>
                ))}
              </div>
            </div>
          )}
          {reviewing && !changed && (
            <div className="min-h-0 flex-1 overflow-y-auto border-t">
              {removed.length > 0 && (
                <div role="alert" className="grid justify-items-start gap-2 border-b bg-warning-surface px-5 py-3 text-[13px] text-warning-ink">
                  <strong>Remove unavailable assignments before saving</strong>
                  <ul className="list-disc pl-4 wrap-anywhere">
                    {removed.map((label, index) => <li key={index}>{label}</li>)}
                  </ul>
                  <Button size="sm" variant="outline" onClick={() => {
                    setDraft(repaired);
                    setError(null);
                  }}>Remove from draft</Button>
                </div>
              )}
              {needsBookingForm && (
                <NoteLine tone="warning" className="border-b px-5 py-3">
                  Select at least one form for new bookings. Return links only rebook existing calls.
                </NoteLine>
              )}
              {review && <ApprovalEvidence review={review} shown={shown} timezone={conn.timezone} />}
              {routes.map((route) => (
                <div className="flex items-start justify-between gap-3 border-b px-5 py-3" key={route.formId}>
                  <div className="grid gap-1">
                    <h4 className="font-medium wrap-anywhere">
                      {catalog.forms.some((f) => f.id === route.formId) && ref("forms", route.formId)}
                      {route.name}
                    </h4>
                    <NoteLine>{formMix(route.formId)}</NoteLine>
                    <NoteLine>
                      {PURPOSES[route.purpose].label}
                      {route.purpose !== "return" &&
                        (route.shared
                          ? " · Shared links"
                          : " · " +
                            (people.teams
                              .filter((team) => route.teamIds.includes(team.id))
                              .map((team) => team.name)
                              .join(", ") || "No teams"))}
                    </NoteLine>
                    <details className="text-[13px]">
                      <summary className="w-fit cursor-pointer text-primary-ink">Calendars and hosts</summary>
                      <div className="mt-2">{destinations(catalog, route.after)}</div>
                    </details>
                    {route.issue && <NoteLine tone="warning">{route.issue}</NoteLine>}
                  </div>
                  <StatusWord className="mt-1" tone={route.issue ? "warning" : "ok"}>
                    {route.issue ? "Needs setup" : "Ready"}
                  </StatusWord>
                </div>
              ))}
              {extraCalendars.length > 0 && (
                <details className="border-b px-5 py-3 text-[13px]">
                  <summary className="w-fit cursor-pointer text-primary-ink">
                    {plural(extraCalendars.length, "calendar")} outside selected forms
                  </summary>
                  <div className="mt-2">{destinations(catalog, extraCalendars)}</div>
                </details>
              )}
              <label className="flex items-start gap-3 border-b px-5 py-4" htmlFor="calvana-analytics">
                <Switch
                  id="calvana-analytics"
                  checked={draft.analytics}
                  onCheckedChange={(analytics) => setDraft((d) => ({ ...d, analytics }))}
                  className="mt-0.5"
                />
                <span className="grid gap-0.5">
                  <span className="font-medium">Show Calvana analytics in Reports</span>
                  <span className="text-[13px] text-muted-foreground">
                    Includes every form and calendar in this Calvana workspace. CRM and billing totals stay
                    separate.
                  </span>
                </span>
              </label>
              <NoteLine className="px-5 py-4" tone={incomplete ? "warning" : "muted"}>
                {incomplete
                  ? "Saving replaces the current setup. Incomplete forms can block new bookings."
                  : "Confirming saves these settings. Change the provider for new bookings in Booking → Providers."}
              </NoteLine>
            </div>
          )}
        </div>
        {changed && !stale && !reviewing && !confirmDirect && (
          <NoteLine role="alert" tone="warning" className="border-t px-5 py-2">
            A form, calendar or host changed in Calvana. Check the latest assignments before saving.
          </NoteLine>
        )}
        {!!conn.pendingCalendars && !stale && (
          <NoteLine role="status" tone="warning" className="border-t px-5 py-2">
            Magnus is checking calendar hosts with Calvana. Wait for the check to finish before saving.
          </NoteLine>
        )}
        {(stale || error) && (
          <NoteLine role="alert" className="border-t px-5 py-2" tone="danger">
            {stale
              ? "Booking settings changed while you were editing. Close and reopen setup to review the latest settings."
              : error}
          </NoteLine>
        )}
        <footer className="flex flex-wrap items-center gap-2 border-t bg-background px-4 py-3">
          {confirmDirect ? (
            <>
              <Button size="sm" variant="outline" onClick={() => setConfirmDirect(false)}>
                Back to selection
              </Button>
              <Button className="ml-auto" size="sm" onClick={applyBulkDirect} disabled={!chosen.length || stale}>
                Set {chosen.length} to Direct
              </Button>
            </>
          ) : discard ? (
            <>
              <span role="alert" className="mr-auto text-[13px]">
                Discard your changes?
              </span>
              <Button size="sm" variant="outline" onClick={() => setDiscard(false)}>
                Keep editing
              </Button>
              <Button size="sm" variant="destructive" onClick={onDone}>
                Discard
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={close} disabled={saving}>
                Cancel
              </Button>
              <div className="ml-auto flex gap-2">
                {step > 0 && (
                  <Button size="sm" variant="outline" onClick={() => setStep(step - 1)} disabled={saving}>
                    Back
                  </Button>
                )}
                {changed && !stale ? (
                  <Button
                    key={reviewing ? conn.checkedAt : "review"}
                    size="sm"
                    disabled={saving}
                    onClick={() => {
                      if (reviewing) setReviewedCatalog(catalog);
                      else setStep(STEPS.length - 1);
                      setError(null);
                    }}
                  >
                    {reviewing ? "Accept changes" : "Review changes"}
                  </Button>
                ) : reviewing ? (
                  <Button size="sm" onClick={submit} disabled={saving || stale || !!conn.pendingCalendars || !routes.length || !!removed.length}>
                    {saving ? <Spinner data-icon="inline-start" /> : <CheckIcon aria-hidden />}
                    <TranslatableText>
                      {saving ? "Saving…" : incomplete ? "Save mappings" : "Confirm setup"}
                    </TranslatableText>
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => setStep(step + 1)} disabled={!routes.length && step === 0}>
                    <TranslatableText>{step === 2 ? "Review setup" : "Next"}</TranslatableText>
                    <ChevronRightIcon aria-hidden />
                  </Button>
                )}
              </div>
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}

type View = "used" | "pending" | "all";

function SetupList<T extends { id: string; name: string; email?: string }>({
  label,
  items,
  required,
  pending,
  toolbar,
  render,
  empty,
}: {
  label: "forms" | "calendars" | "hosts";
  items: T[];
  required?: Set<string>;
  /** Required items still missing a decision. Adds a "Needs setup" view. */
  pending?: ReadonlySet<string>;
  /** Rendered under the filters with the items currently shown. */
  toolbar?: (visible: T[]) => ReactNode;
  render: (item: T) => ReactNode;
  empty: string;
}) {
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>("used");
  const scoped = !!required && required.size > 0 && items.some((item) => !required.has(item.id));
  // Keep the pending view selectable after its last item is resolved.
  const pendingView = !!pending && (pending.size > 0 || view === "pending");
  const mode: View = view === "pending" && pending ? "pending" : view === "used" && scoped ? "used" : "all";
  const needle = search.trim().toLowerCase();
  const visible = items.filter(
    (item) =>
      (mode === "all" || (mode === "used" ? required?.has(item.id) : pending?.has(item.id))) &&
      (!needle || [item.name, item.email].some((value) => value?.toLowerCase().includes(needle))),
  );
  if (!items.length) return <NoteLine className="border-t px-5 py-4">{empty}</NoteLine>;
  return (
    <>
      {(items.length > 5 || scoped || pendingView) && (
        <div className="flex flex-wrap items-center gap-2 px-5 pb-3 [@media(max-height:30rem)]:py-2">
          <div className="relative min-w-0 flex-[1_1_12rem]">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              placeholder={`Search ${label}`}
              aria-label={`Search ${label}`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
          {(scoped || pendingView) && (
            <NativeSelect
              aria-label={`Show ${label}`}
              value={mode}
              onChange={(e) => {
                const next = e.target.value;
                setView(next === "pending" || next === "used" ? next : "all");
              }}
            >
              {scoped && <NativeSelectOption value="used">On selected forms ({required?.size})</NativeSelectOption>}
              {pendingView && <NativeSelectOption value="pending">Needs setup ({pending?.size})</NativeSelectOption>}
              <NativeSelectOption value="all">
                All {label} ({items.length})
              </NativeSelectOption>
            </NativeSelect>
          )}
        </div>
      )}
      {toolbar?.(visible)}
      {label !== "forms" && (
        <div className={cn(ROW, LABEL, "hidden border-y bg-muted/40 py-2 sm:grid")}>
          <span>Calvana {label === "hosts" ? "host" : "calendar"}</span>
          <span>Magnus {label === "hosts" ? "closer" : "program"}</span>
        </div>
      )}
      <div className={cn("min-h-32 flex-1 overflow-y-auto border-t", label !== "forms" && "sm:border-t-0")}>
        <ul aria-label={label} className="divide-y border-b">
          {visible.map((item) => (
            <li key={item.id}>{render(item)}</li>
          ))}
        </ul>
        {!visible.length && (
          <NoteLine role="status" className="px-5 py-4">
            {mode === "pending" && !needle
              ? `Every ${label.slice(0, -1)} on the selected forms is set up.`
              : `No matching ${label}. ${mode !== "all" ? `Try all ${label}.` : ""}`}
          </NoteLine>
        )}
      </div>
    </>
  );
}

function FormRoute({
  form,
  route,
  teams,
  onChange,
}: {
  form: Calvana["catalog"]["forms"][number];
  route: Route | undefined;
  teams: People["teams"];
  onChange: (route: Route | null) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = `calvana-form-${form.id}`;
  const textQuestions = form.questions.filter((q) => q.type === "text");
  const update = (patch: Partial<Route>) => route && onChange({ ...route, ...patch });
  return (
    <>
      <div className="flex items-center gap-3 px-5 py-3">
        <Checkbox
          id={id}
          checked={!!route}
          onCheckedChange={(checked) => {
            setExpanded(checked === true);
            onChange(
              checked === true
                ? {
                    formId: form.id,
                    teamIds: [],
                    shared: true,
                    purpose: "routing",
                  }
                : null,
            );
          }}
        />
        <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
          <span className="block font-medium wrap-anywhere">{form.name}</span>
          <span className={cn("block text-[13px]", form.live ? "text-muted-foreground" : "text-warning-ink")}>
            {form.live ? "Published" : "Not published"} · {plural(form.calendars.length, "calendar")}
          </span>
        </label>
        {route ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Configure ${form.name}`}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <span className="hidden @md:inline">{PURPOSES[route.purpose].label}</span>
            <span className="@md:hidden">Edit</span>
            <ChevronDownIcon aria-hidden className={cn(expanded && "rotate-180")} />
          </Button>
        ) : null}
      </div>
      {route && expanded ? (
        <div className="grid gap-3 border-t border-dashed bg-muted/25 px-5 py-4 @lg:pl-12">
          <div className="grid gap-1 @2xl:grid-cols-[9rem_minmax(0,17rem)_minmax(0,1fr)] @2xl:items-center @2xl:gap-x-3">
            <label htmlFor={`${id}-purpose`} className="text-[13px] text-muted-foreground">
              Used for
            </label>
            <NativeSelect
              size="sm"
              id={`${id}-purpose`}
              className="w-full"
              value={route.purpose}
              onChange={(e) => {
                const purpose = (Object.keys(PURPOSES) as Purpose[]).find((p) => p === e.target.value);
                if (purpose) update({ purpose });
              }}
            >
              {(Object.keys(PURPOSES) as Purpose[]).map((p) => (
                <NativeSelectOption key={p} value={p}>
                  {PURPOSES[p].label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <span className="text-[13px] text-muted-foreground">{PURPOSES[route.purpose].help}</span>
          </div>

          {route.purpose === "return" ? null : (
            <fieldset className="grid gap-1 @2xl:grid-cols-[9rem_minmax(0,1fr)] @2xl:gap-x-3">
              <legend className="sr-only">Teams that get this form</legend>
              <span aria-hidden="true" className="text-[13px] text-muted-foreground @2xl:pt-1">
                Teams
              </span>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={route.shared}
                    onCheckedChange={(checked) =>
                      update({ shared: checked === true, teamIds: checked === true ? [] : route.teamIds })
                    }
                  />
                  Give access to all teams that use shared links
                </label>
                {route.shared
                  ? null
                  : teams.map((team) => (
                      <label key={team.id} className="flex items-center gap-2 text-sm">
                        <Checkbox
                          checked={route.teamIds.includes(team.id)}
                          onCheckedChange={(checked) =>
                            update({
                              teamIds:
                                checked === true
                                  ? [...route.teamIds, team.id]
                                  : route.teamIds.filter((t) => t !== team.id),
                            })
                          }
                        />
                        {team.name}
                      </label>
                    ))}
              </div>
            </fieldset>
          )}

          <div className="grid gap-1 @2xl:grid-cols-[9rem_minmax(0,17rem)_minmax(0,1fr)] @2xl:items-center @2xl:gap-x-3">
            <label htmlFor={`${id}-handle`} className="text-[13px] text-muted-foreground">
              Handle question
            </label>
            <NativeSelect
              size="sm"
              id={`${id}-handle`}
              className="w-full"
              value={route.handleQuestion ?? ""}
              disabled={textQuestions.length === 0}
              onChange={(e) => update({ handleQuestion: e.target.value || undefined })}
            >
              <NativeSelectOption value="">None</NativeSelectOption>
              {textQuestions.map((q) => (
                <NativeSelectOption key={q.id} value={q.id}>
                  {q.text}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <span className="text-[13px] text-muted-foreground">
              Optional. Choose the question that asks for the prospect’s Instagram username.
            </span>
          </div>
        </div>
      ) : null}
    </>
  );
}

const ROUTES_COPY: Record<Compared["routes"], string> = {
  same: "The recorded forms, calendars and hosts match.",
  changed: "Some routes changed.",
  partial: "Some routes changed. Parts of the comparison are unavailable.",
  unknown: "Some routes couldn’t be compared.",
};
const MAPPINGS_COPY: Record<Compared["mappings"], string> = {
  same: "Saved assignments and the Reports setting match the last approval.",
  changed: "Some saved settings have changed since approval.",
  unknown: "Magnus couldn’t compare all saved settings.",
};
const ISSUE_COPY = {
  missing: "Missing from the latest catalog",
  unrecorded: "Not recorded at approval",
  ambiguous: "Couldn’t be compared",
} as const;

/** Read-only. Shows positions and counts only, never provider text or IDs. */
function ApprovalEvidence({ review, shown, timezone }: { review: ApprovalReview; shown: Shown; timezone: string }) {
  if (review.state !== "compared") {
    return (
      <section aria-label="Since the last approval" className="border-b px-5 py-3">
        <h4 className="font-medium">Since the last approval</h4>
        <NoteLine className="mt-1">
          {review.state === "stale"
            ? "Refresh the catalog to compare it with the last approval."
            : "Magnus couldn’t compare this setup with the last approval."}
        </NoteLine>
      </section>
    );
  }
  const time = (at: number) => {
    try {
      return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: timezone }).format(at);
    } catch {
      return new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
    }
  };
  // Only reference numbers that also appear on the current Review rows.
  const refs = (kind: keyof Shown, positions: (number | null)[]) => {
    const visible = positions.flatMap((p) => (p !== null && shown[kind].has(p + 1) ? [p + 1] : []));
    const hidden = positions.length - visible.length;
    return [
      ...visible.map((n) => `#${n}`),
      hidden ? `${hidden} without a visible row` : null,
    ]
      .filter(Boolean)
      .join(", ");
  };
  const name = (kind: "form" | "calendar", index: number | null) => {
    const n = index === null ? null : index + 1;
    const list = kind === "form" ? shown.forms : shown.calendars;
    return n !== null && list.has(n) ? `${kind === "form" ? "Form" : "Calendar"} #${n}` : `A ${kind} without a visible row`;
  };
  return (
    <section aria-label="Since the last approval" className="grid gap-2 border-b bg-muted/25 px-5 py-3 text-[13px]">
      <h4 className="text-sm font-medium">Since the last approval</h4>
      <NoteLine>
        This compares the saved settings and latest catalog with the last approval. Unsaved edits are excluded.
        Find numbered calendars and hosts in the current assignments below.
      </NoteLine>
      <dl className="grid gap-x-4 gap-y-1 tabular-nums @xl:grid-cols-3">
        {(
          [
            ["Approved", review.approvedAt],
            ["Prior catalog check", review.cutoff],
            ["Latest check started", review.checkedAt],
          ] as const
        ).map(([label, at]) => (
          <div key={label}>
            <dt className={LABEL}>{label}</dt>
            <dd>{time(at)}</dd>
          </div>
        ))}
      </dl>
      <NoteLine>The prior check can predate approval. It does not tell us when approval was cleared.</NoteLine>
      <NoteLine tone={review.mappings === "same" ? "muted" : "warning"}>{MAPPINGS_COPY[review.mappings]}</NoteLine>
      <NoteLine tone={review.routes === "same" ? "muted" : "warning"}>
        {ROUTES_COPY[review.routes]} {plural(review.forms, "form")} and {plural(review.calendars, "calendar")} checked.
      </NoteLine>
      {review.groups.length > 0 && (
        <ul className="grid gap-1.5">
          {review.groups.map((group, i) => {
            const child = group.kind === "form" ? "calendar" : "host";
            const kind = group.kind === "form" ? "calendars" : "hosts";
            return (
              <li key={i} className="grid gap-0.5">
                <span className="font-medium">
                  {name(group.kind, group.index)}
                  {group.issue && ` · ${ISSUE_COPY[group.issue]}`}
                  {group.disabled && " · Disabled"}
                  {group.unpublished && " · Not published now"}
                </span>
                {group.added.length > 0 && (
                  <NoteLine>
                    {plural(group.added.length, child)} added · {refs(kind, group.added)}
                  </NoteLine>
                )}
                {group.removed.length > 0 && (
                  <NoteLine>
                    {plural(group.removed.length, child)} removed · {refs(kind, group.removed)}
                  </NoteLine>
                )}
                {!!group.unresolved && (
                  <NoteLine>{plural(group.unresolved, child)} without current details</NoteLine>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {review.edits.length > 0 && (
        <div className="grid gap-0.5">
          <span className="font-medium">Form edit times</span>
          <ul className="grid gap-0.5 tabular-nums">
            {review.edits.map((edit, i) => (
              <li key={i}>
                {name("form", edit.index)} · {edit.at === null ? "Edit time unknown" : time(edit.at)}
              </li>
            ))}
          </ul>
          <NoteLine>Dates shown are later than the prior check. An edit alone doesn’t establish why approval was cleared.</NoteLine>
        </div>
      )}
      {(review.omittedGroups > 0 || review.omittedEdges > 0 || review.omittedEdits > 0) && (
        <NoteLine tone="warning">
          Additional details omitted · {plural(review.omittedGroups, "group")}, {plural(review.omittedEdges, "route")} and {plural(review.omittedEdits, "form edit time")}.
        </NoteLine>
      )}
      <NoteLine>
        The approval history lacks earlier links, publication settings, calendar status and edit times.
        Changes made and reversed between checks may be missing.
      </NoteLine>
    </section>
  );
}
