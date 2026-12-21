"use client";

import { useState, type ReactNode, type RefObject } from "react";
import { useMutation } from "convex/react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, SearchIcon } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { formChange, routeIssue } from "@/convex/calvana/catalog";
import type { Catalog, Mappings } from "@/convex/calvana/schema";
import { ActionDialogHeader, ACTION_DIALOG_WIDE } from "@/app/workspace/_components/action-dialog";
import { Initials, LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { TranslatableText } from "@/components/translatable-text";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { setupLabel, setupScope } from "@/lib/booking-setup/calvana-setup";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { NoteLine, StatusWord } from "../settings-ui";
import type { ProviderStatus } from "./booking-provider-card";

type Calvana = NonNullable<ProviderStatus["calvana"]>;
type People = ProviderStatus["people"];
type Route = Mappings["forms"][number];
type Purpose = Route["purpose"];

const STEPS = ["Forms", "Calendars", "Hosts", "Review"] as const;
const INSTRUCTIONS = [
  "Choose the forms Magnus can use. Open a selected form to edit its purpose and team access.",
  "Choose a Magnus program for each calendar on your selected forms.",
  "Choose the Magnus closer for each host. Check the name and email before accepting a match.",
  "Check each form and choose whether to share Calvana analytics with your reporting team.",
];
const ROW = "grid gap-2 px-5 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center sm:gap-x-5";

const PURPOSES: Record<Purpose, { label: string; help: string }> = {
  routing: { label: "Booking portal", help: "Calvana routes each prospect to one of this form’s calendars." },
  program: { label: "One program", help: "Every booking from this form lands in one program." },
  personal: { label: "Personal link", help: "Always books the same closer, for their own link." },
  return: { label: "Return after a no-show", help: "Rebooks the same closer. Never offered in the portal." },
};

const EMPTY: Mappings = { hosts: [], calendars: [], forms: [], analytics: false };

function normalizedEmail(email: string) {
  return email.trim().toLowerCase();
}

export default function CalvanaSetupDialog({
  conn,
  people,
  version,
  trigger,
  onDone,
}: {
  conn: Calvana;
  people: People;
  version: number;
  trigger: RefObject<HTMLButtonElement | null>;
  onDone: () => void;
}) {
  const save = useMutation(api.calvana.settings.saveMappings);
  const [initial] = useState(() => conn.mappings ?? EMPTY);
  const [draft, setDraft] = useState<Mappings>(initial);
  const [initialVersion] = useState(version);
  const stale = initialVersion !== version;
  const [step, setStep] = useState(0);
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
    const programId = people.programs.find((p) => p.id === value)?.id;
    setDraft((d) => ({
      ...d,
      calendars: [
        ...d.calendars.filter((c) => c.calendarId !== calendarId),
        ...(programId ? [{ calendarId, programId }] : []),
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
  const assigned = calendars.filter(
    (c) => calendarIds.has(c.id) && people.programs.some((p) => p.id === programOf(c.id)),
  ).length;
  const routes = draft.forms.map((route) => ({
    ...route,
    name:
      forms.find((f) => f.id === route.formId)?.name ??
      reviewedCatalog.forms.find((f) => f.id === route.formId)?.name ??
      "Unavailable form",
    issue: routeIssue(catalog, draft, people, route),
    change: catalog !== reviewedCatalog && formChange(reviewedCatalog, catalog, route.formId),
  }));
  const changes = routes.filter((route) => route.change);
  const changed = changes.length > 0;
  const destinations = (source: Catalog, formId: string) => {
    const form = source.forms.find((f) => f.id === formId);
    if (!form) return <NoteLine tone="warning">Form unavailable</NoteLine>;
    if (!form.calendars.length) return <NoteLine tone="warning">No calendars</NoteLine>;
    return (
      <ul className="grid gap-2 text-[13px] wrap-anywhere">
        {form.calendars.map((id) => {
          const calendar = source.calendars.find((c) => c.id === id);
          const program = people.programs.find((p) => p.id === programOf(id));
          const hosts = calendar?.hosts.map((memberId) => {
            const member = source.members.find((m) => m.id === memberId);
            const host = member
              ? setupLabel(member, reviewedCatalog.members, catalog.members)
              : "Unavailable host";
            const closer = people.closers.find((c) => c.id === hostOf(memberId))?.name;
            return closer && closer === member?.name ? host : `${host} → ${closer ?? "Unassigned"}`;
          });
          return (
            <li key={id}>
              <span className="font-medium">
                {calendar ? calendarLabel(calendar) : "Unavailable calendar"}
              </span>
              <NoteLine>Program · {program?.name ?? "Unassigned"}</NoteLine>
              <NoteLine>Hosts · {hosts?.join(", ") || "None"}</NoteLine>
            </li>
          );
        })}
      </ul>
    );
  };
  const needsBookingForm = !draft.forms.some((r) => r.purpose !== "return");
  const incomplete = needsBookingForm || routes.some((route) => route.issue);
  const summaries = [
    `${routes.length} selected`,
    `${assigned} of ${calendarIds.size} assigned`,
    `${hostsReady} of ${memberIds.size} ready`,
    changed ? "Check changes" : incomplete ? "Needs setup" : "Ready to confirm",
  ];
  const close = () => {
    if (saving) return;
    if (draft === initial) onDone();
    else setDiscard(true);
  };
  const submit = async () => {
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
              disabled={saving || discard}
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
        <div key={step} inert={saving || discard} className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div
            className="flex flex-wrap items-baseline justify-between gap-1 px-5 py-3.5 [@media(max-height:30rem)]:sr-only"
            aria-live="polite"
          >
            <h3 className="font-semibold @xl:hidden">{summaries[step]}</h3>
            <NoteLine>
              {reviewing && changed
                ? "Calvana updated these forms while you were editing. Compare the assignments before continuing."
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
              empty="There are no active calendars. Check your calendar settings in Calvana."
              render={(cal) => {
                const id = `calvana-calendar-${cal.id}`;
                const healthy =
                  !cal.health || cal.health === "operational" || cal.health === "no_availability";
                return (
                  <div className={ROW}>
                    <label htmlFor={id} className="min-w-0">
                      <span className="block font-medium wrap-anywhere">{calendarLabel(cal)}</span>
                      <span className="block text-[13px] text-muted-foreground">
                        {cal.duration} min · {plural(cal.hosts.length, "host")}
                      </span>
                      {!healthy || !cal.hosts.length ? (
                        <span className="text-[13px] text-warning-ink">
                          {!healthy ? cal.health?.replace(/_/g, " ") : "No hosts in Calvana"}
                        </span>
                      ) : null}
                    </label>
                    <NativeSelect
                      id={id}
                      className="w-full"
                      value={programOf(cal.id) ?? ""}
                      onChange={(e) => setProgram(cal.id, e.target.value)}
                    >
                      <NativeSelectOption value="">Choose program</NativeSelectOption>
                      {people.programs.map((p) => (
                        <NativeSelectOption key={p.id} value={p.id}>
                          {p.name}
                        </NativeSelectOption>
                      ))}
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
            <div
              key={conn.checkedAt}
              className="min-h-0 flex-1 divide-y overflow-y-auto border-t"
              role="alert"
            >
              {changes.map(({ formId, name, issue, change }) => (
                <section key={formId} className="px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <h4 className="font-semibold wrap-anywhere">{name}</h4>
                    <StatusWord tone="warning">{change}</StatusWord>
                  </div>
                  <dl className="mt-2 grid gap-3 @xl:grid-cols-2">
                    <div>
                      <dt className={LABEL}>Before</dt>
                      <dd className="mt-1">{destinations(reviewedCatalog, formId)}</dd>
                    </div>
                    <div>
                      <dt className={cn(LABEL, "text-primary-ink")}>Now</dt>
                      <dd className="mt-1">{destinations(catalog, formId)}</dd>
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
          )}
          {reviewing && !changed && (
            <div className="min-h-0 flex-1 overflow-y-auto border-t">
              {needsBookingForm && (
                <NoteLine tone="warning" className="border-b px-5 py-3">
                  Select at least one form for new bookings. Return links only rebook existing calls.
                </NoteLine>
              )}
              {routes.map((route) => (
                <div className="flex items-start justify-between gap-3 border-b px-5 py-3" key={route.formId}>
                  <div className="grid gap-1">
                    <h4 className="font-medium wrap-anywhere">{route.name}</h4>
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
                      <div className="mt-2">{destinations(catalog, route.formId)}</div>
                    </details>
                    {route.issue && <NoteLine tone="warning">{route.issue}</NoteLine>}
                  </div>
                  <StatusWord className="mt-1" tone={route.issue ? "warning" : "ok"}>
                    {route.issue ? "Needs setup" : "Ready"}
                  </StatusWord>
                </div>
              ))}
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
                  : "Confirming saves these settings. Change the provider for new bookings separately in Settings → Booking."}
              </NoteLine>
            </div>
          )}
        </div>
        {changed && !stale && !reviewing && (
          <NoteLine role="alert" tone="warning" className="border-t px-5 py-2">
            A selected form or its hosts changed in Calvana. Check the latest assignments before saving.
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
          {discard ? (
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
                  <Button size="sm" onClick={submit} disabled={saving || stale || !routes.length}>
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

function SetupList<T extends { id: string; name: string; email?: string }>({
  label,
  items,
  required,
  render,
  empty,
}: {
  label: "forms" | "calendars" | "hosts";
  items: T[];
  required?: Set<string>;
  render: (item: T) => ReactNode;
  empty: string;
}) {
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const scoped = required && required.size > 0 && items.some((item) => !required.has(item.id));
  const needle = search.trim().toLowerCase();
  const visible = items.filter(
    (item) =>
      (!scoped || showAll || required.has(item.id)) &&
      (!needle || [item.name, item.email].some((value) => value?.toLowerCase().includes(needle))),
  );
  if (!items.length) return <NoteLine className="border-t px-5 py-4">{empty}</NoteLine>;
  return (
    <>
      {(items.length > 5 || scoped) && (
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
          {scoped && (
            <NativeSelect
              aria-label={`Show ${label}`}
              value={showAll ? "all" : "used"}
              onChange={(e) => setShowAll(e.target.value === "all")}
            >
              <NativeSelectOption value="used">On selected forms ({required.size})</NativeSelectOption>
              <NativeSelectOption value="all">
                All {label} ({items.length})
              </NativeSelectOption>
            </NativeSelect>
          )}
        </div>
      )}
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
            No matching {label}. {scoped && !showAll ? `Try all ${label}.` : ""}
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
                    purpose: form.calendars.length > 1 ? "routing" : "program",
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
