"use client";

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useAction, useQuery, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { Controller, useForm, useWatch } from "react-hook-form";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { z } from "zod";
import {
  CalendarCogIcon,
  CalendarPlusIcon,
  CalendarX2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
} from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type {
  CalvanaAnswerInput,
  parseCalvanaAvailability,
  parseCalvanaRoute,
} from "@/convex/calvana/schedulingContract";
import type { Catalog } from "@/convex/calvana/schema";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { TranslatableText } from "@/components/translatable-text";
import { useNow } from "@/hooks/use-now";
import { reportClientError } from "@/lib/observability/report-client-error";

type Question = Catalog["forms"][number]["questions"][number];
type Host = { id: string; name: string };
type Booking = {
  id: string;
  hostMemberId: string;
  calendarId: string;
  startAt: number;
  confirmed: boolean;
  canEdit: boolean;
  revision: number;
  // Calvana's host list for this call's calendar is being checked. Host
  // choices wait until the check finishes.
  rosterPending?: true;
  transfer?: { fromUserId: Id<"users">; toUserId: Id<"users">; name: string; updatedAt: number };
};
type Options = {
  version: number;
  generation: number;
  rosterAt?: number;
  timezone: string;
  forms: { id: string; name: string; questions: Question[]; calendars: string[]; hostMemberId?: string }[];
  calendars: { id: string; name: string; hosts: string[] }[];
  hosts: Host[];
  booking?: Booking;
};
type Availability = ReturnType<typeof parseCalvanaAvailability>;
type Route = ReturnType<typeof parseCalvanaRoute>;
type Value = CalvanaAnswerInput["value"];
type Draft = Record<string, Value | undefined>;
type MeetingId = Id<"meetings">;
type Command =
  | {
      operation: "create";
      formId: string;
      calendarId: string;
      answers: CalvanaAnswerInput[];
      startAt: string;
      timezone: string;
      hostMemberId?: string;
    }
  | {
      operation: "reschedule";
      meetingId: MeetingId;
      revision: number;
      startAt: string;
      hostMemberId?: string;
    }
  | { operation: "change_host"; meetingId: MeetingId; revision: number; hostMemberId: string }
  | { operation: "confirm" | "cancel"; meetingId: MeetingId; revision: number };
type Loaded = { data: Availability; at: number };
type Picked = { startAt: string; at: number };
type Flow = {
  setup: Options;
  live: Options | null;
  changed: boolean;
  rosterChanged: boolean;
  restart?: () => void;
  setBusy: (busy: boolean) => void;
  close: () => void;
};

// Times older than this are fetched again before anyone can book them.
const FRESH_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/**
 * Books a Calvana call, or with `meetingId` manages that meeting's Calvana
 * booking. Renders nothing when Calvana scheduling isn't open to this user or
 * the booking can't be changed. Magnus shows each change once Calvana's
 * signed webhook arrives; this dialog never edits the meeting itself.
 */
export function CalvanaBookingDialog({ meetingId }: { meetingId?: MeetingId }) {
  const options: Options | null | undefined = useQuery(
    api.calvana.scheduling.options,
    meetingId ? { meetingId } : {},
  );
  const live = options && (meetingId === undefined || options.booking?.canEdit) ? options : null;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the dialog opened with. It stays on screen if the live options go
  // away mid-flow, for example when the change it sent has already landed.
  const [setup, setSetup] = useState<Options | null>(null);
  const [run, setRun] = useState(0);
  const shown = open ? setup : null;
  if (!live && !shown) return null;

  const changed =
    !live ||
    !shown ||
    live.version !== shown.version ||
    live.generation !== shown.generation ||
    live.booking?.revision !== shown.booking?.revision;
  const rosterChanged = !changed && live?.rosterAt !== shown?.rosterAt;
  const flow = {
    live,
    changed,
    rosterChanged,
    restart: live
      ? () => {
          setSetup(live);
          setRun((value) => value + 1);
        }
      : undefined,
    setBusy,
    close: () => setOpen(false),
  };

  return (
    <>
      {meetingId && live?.booking?.transfer ? (
        <TransferDialog
          key={live.booking.revision + "-" + live.booking.transfer.updatedAt + "-" + live.version}
          meetingId={meetingId}
          setup={live}
          transfer={live.booking.transfer}
        />
      ) : null}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (busy) return;
          if (next) setSetup(live);
          setOpen(next);
        }}
      >
        <DialogTrigger asChild>
          <Button size="sm" variant={meetingId ? "outline" : "default"}>
            {meetingId ? (
              <CalendarCogIcon data-icon="inline-start" />
            ) : (
              <CalendarPlusIcon data-icon="inline-start" />
            )}
            {meetingId ? "Manage booking" : "Book a call"}
          </Button>
        </DialogTrigger>
        <DialogContent
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
          showCloseButton={!busy}
        >
          {shown && meetingId && shown.booking ? (
            <ManageFlow key={run} {...flow} setup={shown} booking={shown.booking} meetingId={meetingId} />
          ) : shown ? (
            <CreateFlow key={run} {...flow} setup={shown} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function TransferDialog({
  meetingId,
  setup,
  transfer,
}: {
  meetingId: MeetingId;
  setup: Options;
  transfer: NonNullable<Booking["transfer"]>;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const complete = useMutation(api.calvana.scheduling.completeHandoff);
  async function send() {
    if (!setup.booking || busy) return;
    setBusy(true);
    setError("");
    try {
      await complete({
        meetingId,
        version: setup.version,
        generation: setup.generation,
        revision: setup.booking.revision,
        updatedAt: transfer.updatedAt,
        fromUserId: transfer.fromUserId,
        toUserId: transfer.toUserId,
      });
      setOpen(false);
    } catch (err) {
      setError(
        err instanceof ConvexError && typeof err.data === "string"
          ? err.data
          : "Review this deal and its host before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) {
          setError("");
          setOpen(next);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          Review deal owner
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Transfer the deal to {transfer.name}?</DialogTitle>
          <DialogDescription>
            This host differs from the deal owner. Transferring gives the host access to the deal. First move
            every live invitation to the same host and resolve open tasks. Previous booking credit stays in
            place.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <Button disabled={busy} variant="outline" onClick={() => setOpen(false)}>
            Keep current owner
          </Button>
          <Button disabled={busy} onClick={send}>
            Transfer deal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- create

function CreateFlow({ setup, live, changed, rosterChanged, restart, setBusy, close }: Flow) {
  const names = useHostNames(setup);
  const route = useAction(api.calvana.scheduling.route);
  const submit = useSubmit(setup, setBusy);
  const win = useWindow(setup);
  const cache = useRef(new Map<string, Loaded>());
  const now = useNow();
  const ids = useId();
  const [formId, setFormId] = useState(setup.forms[0]?.id);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [host, setHost] = useState("");
  const [step, setStep] = useState<"answers" | "times" | "review">("answers");
  const [routed, setRouted] = useState<{
    key: string;
    calendarId: string;
    answers: CalvanaAnswerInput[];
  } | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  // Calvana said a question on the route is unanswered. Mixed forms only
  // ask some required questions on one branch, so Calvana decides which.
  const [incomplete, setIncomplete] = useState(false);
  const [routing, setRouting] = useState(false);
  const routingNow = useRef(false);
  const [picked, setPicked] = useState<Picked | null>(null);

  const form = setup.forms.find((entry) => entry.id === formId);
  if (!form) {
    return (
      <>
        <CreateHeader />
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CalendarX2Icon />
            </EmptyMedia>
            <EmptyTitle>No booking forms are ready</EmptyTitle>
            <EmptyDescription>
              An admin can approve Calvana forms in Booking → Forms &amp; calendars.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
        <DialogFooter showCloseButton />
      </>
    );
  }

  // Keep the current draft if a different form drops out of live options.
  const formPending = !changed && !rosterChanged && !!live && !live.forms.some((entry) => entry.id === form.id);
  const choices = setup.forms.filter(
    (entry) => entry.id === form.id || changed || !live || live.forms.some((other) => other.id === entry.id),
  );

  const pinned = form.hostMemberId;
  const hostMemberId = pinned ?? (host || undefined);
  const formHosts = knownHosts(
    form.calendars.flatMap((id) => setup.calendars.find((calendar) => calendar.id === id)?.hosts ?? []),
    names,
  );
  const calendar = routed ? setup.calendars.find((entry) => entry.id === routed.calendarId) : undefined;
  const hostLabel = hostMemberId ? (names.get(hostMemberId) ?? "This form's host") : "Any available host";

  if (submit.state.phase === "done") {
    return (
      <>
        <CreateHeader />
        <Sent status={submit.state.status} sent={SENT.create} onClose={close} />
      </>
    );
  }

  if ((rosterChanged || formPending) && submit.state.phase !== "sending") {
    return (
      <>
        <CreateHeader />
        {formPending ? <PendingNotice form restart={restart} /> : <ChangedNotice roster restart={restart} />}
        <DialogFooter showCloseButton />
      </>
    );
  }

  const findTimes = async (values: Draft) => {
    if (routingNow.current) return;
    setDrafts((current) => ({ ...current, [form.id]: values }));
    const answers = toAnswers(form.questions, values);
    const key = JSON.stringify([form.id, answers, hostMemberId ?? null]);
    if (routed?.key === key) {
      setStep("times");
      return;
    }
    routingNow.current = true;
    setRouting(true);
    setRouteError(null);
    setIncomplete(false);
    try {
      const result: Route = await route({
        ...rosterStamp(setup),
        formId: form.id,
        answers,
        ...(hostMemberId ? { hostMemberId } : {}),
      });
      if (result.result !== "calendar") {
        setIncomplete(result.result === "incomplete");
        setRouteError(ROUTE_PROBLEM[result.result]);
        return;
      }
      const target = setup.calendars.find((entry) => entry.id === result.calendarId);
      if (!target || !form.calendars.includes(result.calendarId)) {
        setRouteError(
          "Calvana sent these answers to a calendar this form isn't approved for. Ask an admin to check Booking → Forms & calendars.",
        );
        return;
      }
      if (hostMemberId && !target.hosts.includes(hostMemberId)) {
        setRouteError(
          pinned
            ? `${hostLabel} doesn't take calls on ${target.name}. Ask an admin to check this form.`
            : `${hostLabel} doesn't take calls on ${target.name}. Choose another host or any available host.`,
        );
        return;
      }
      setRouted({ key, calendarId: result.calendarId, answers });
      setPicked(null);
      setStep("times");
    } catch (error) {
      reportClientError(error, { flow: "calvana_booking_route" });
      setRouteError(errorText(error, "Calvana couldn't check these answers. Try again in a moment."));
    } finally {
      routingNow.current = false;
      setRouting(false);
    }
  };

  const command: Command | null =
    routed && picked
      ? {
          operation: "create",
          formId: form.id,
          calendarId: routed.calendarId,
          answers: routed.answers,
          startAt: picked.startAt,
          timezone: win.timezone,
          ...(hostMemberId ? { hostMemberId } : {}),
        }
      : null;

  return (
    <>
      <CreateHeader step={step} />
      {changed ? <ChangedNotice restart={restart} /> : null}
      {step === "answers" ? (
        <AnswersForm
          key={form.id}
          form={form}
          draft={drafts[form.id]}
          busy={routing}
          error={routeError}
          incomplete={incomplete}
          onSubmit={findTimes}
          onCancel={close}
          before={
            <>
              {choices.length > 1 ? (
                <Field>
                  <FieldLabel htmlFor={`${ids}-form`}>Form</FieldLabel>
                  <NativeSelect
                    id={`${ids}-form`}
                    className="w-full"
                    value={form.id}
                    disabled={routing}
                    onChange={(event) => {
                      setFormId(event.target.value);
                      setHost("");
                      setRouted(null);
                      setRouteError(null);
                      setIncomplete(false);
                    }}
                  >
                    {choices.map((entry) => (
                      <NativeSelectOption key={entry.id} value={entry.id}>
                        {entry.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
              ) : (
                <p className="text-sm">
                  <span className="text-muted-foreground">Form:</span> {form.name}
                </p>
              )}
              {pinned ? (
                <p className="text-sm">
                  <span className="text-muted-foreground">Host:</span> {hostLabel}. This form always books
                  them.
                </p>
              ) : (
                <Field>
                  <FieldLabel htmlFor={`${ids}-host`}>Host</FieldLabel>
                  <NativeSelect
                    id={`${ids}-host`}
                    className="w-full"
                    value={host}
                    disabled={routing}
                    onChange={(event) => setHost(event.target.value)}
                  >
                    <NativeSelectOption value="">Any available host</NativeSelectOption>
                    {formHosts.map((entry) => (
                      <NativeSelectOption key={entry.id} value={entry.id}>
                        {entry.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {host
                      ? "Only this host's open times show."
                      : "Calvana picks whoever on the calendar is free at the time you choose."}
                  </FieldDescription>
                </Field>
              )}
            </>
          }
        />
      ) : null}
      {step === "times" && routed ? (
        <>
          <Summary
            rows={[
              ["Calendar", calendar?.name ?? "Approved calendar"],
              ["Host", hostLabel],
            ]}
          />
          <TimePicker
            setup={setup}
            target={{
              calendarId: routed.calendarId,
              formId: form.id,
              ...(hostMemberId ? { hostMemberId } : {}),
            }}
            win={win}
            zoneHint="The prospect's time zone. Times show in it, and Calvana's invitation uses it."
            cache={cache}
            onPick={(next) => {
              setPicked(next);
              submit.reset();
              setStep("review");
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setStep("answers")}>
              Back to answers
            </Button>
          </DialogFooter>
        </>
      ) : null}
      {step === "review" && command && picked ? (
        <Review
          rows={[
            ["Prospect", prospectLabel(form.questions, command.answers)],
            ["Form", form.name],
            ["Calendar", calendar?.name ?? "Approved calendar"],
            ["Host", hostMemberId ? hostLabel : "Any available host. Calvana picks who's free."],
            ["Time", when(picked.startAt, win.timezone)],
          ]}
          effect="Calvana books this time, runs the calendar's booking workflows and sends the prospect a calendar invitation."
          action="Book call"
          submit={submit}
          command={command}
          stale={now - picked.at > FRESH_MS}
          blocked={changed || rosterChanged || formPending}
          onBack={() => {
            if (submit.state.phase === "failed") cache.current.clear();
            setStep("times");
          }}
        />
      ) : null}
    </>
  );
}

function CreateHeader({ step }: { step?: "answers" | "times" | "review" }) {
  const index = step ? ["answers", "times", "review"].indexOf(step) + 1 : 0;
  return (
    <DialogHeader>
      <DialogTitle>Book a call</DialogTitle>
      <DialogDescription>
        Answer the form&apos;s questions for the prospect, pick a time, and Calvana books the call.
        {index ? <> Step {index} of 3.</> : null}
      </DialogDescription>
    </DialogHeader>
  );
}

const ROUTE_PROBLEM: Record<Exclude<Route["result"], "calendar">, string> = {
  disqualified: "This form's rules don't book a call for these answers.",
  incomplete:
    "Calvana needs another answer to pick a calendar. Answer the required question that applies to these answers, then find times again.",
  unavailable: "This form can't book these answers right now. Try another form or ask an admin to check it.",
};

// ---------------------------------------------------------------- answers

const draftValue = z.union([z.string(), z.array(z.string()), z.boolean()]).optional();

function draftSchema(questions: Question[]) {
  return z.record(z.string(), draftValue).superRefine((values, ctx) => {
    for (const question of questions) {
      const message = answerProblem(question, values[question.id]);
      if (message) ctx.addIssue({ code: "custom", path: [question.id], message });
    }
  });
}

// Calvana needs the prospect's name and email for every booking, so Magnus
// asks for them up front.
function isContact(question: Question) {
  return question.contact === "email" || question.contact === "first_name";
}

// Other required questions can sit on one branch of a routing form, such as a
// Direct closer picker. Calvana's route check decides whether these answers
// reach them, so Magnus never blocks on them itself.
function isRequired(question: Question) {
  return question.required || isContact(question);
}

function isEmpty(value: Value | undefined) {
  return (
    value === undefined ||
    value === false ||
    (Array.isArray(value) ? value.length === 0 : typeof value === "string" && !value.trim())
  );
}

function answerProblem(question: Question, value: Value | undefined): string | undefined {
  if (isEmpty(value)) return isContact(question) ? "Answer this question." : undefined;
  const text = typeof value === "string" ? value.trim() : "";
  if (question.type === "email" && !z.email().safeParse(text).success) return "Enter an email address.";
  if (text.length > (question.type === "text" || question.type === "website" ? 200 : 3_000))
    return "This answer is too long.";
  return undefined;
}

function toAnswers(questions: Question[], values: Draft): CalvanaAnswerInput[] {
  return questions.flatMap((question) => {
    const value = values[question.id];
    // An unticked checkbox the user touched is a real answer: false.
    if (value === undefined || (isEmpty(value) && value !== false)) return [];
    return [{ questionId: question.id, value: typeof value === "string" ? value.trim() : value }];
  });
}

function AnswersForm({
  form,
  draft,
  busy,
  error,
  incomplete,
  before,
  onSubmit,
  onCancel,
}: {
  form: Options["forms"][number];
  draft?: Draft;
  busy: boolean;
  error: string | null;
  incomplete: boolean;
  before: ReactNode;
  onSubmit: (values: Draft) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const schema = useMemo(() => draftSchema(form.questions), [form.questions]);
  const answers = useForm({ resolver: standardSchemaResolver(schema), defaultValues: draft ?? {} });
  const values = useWatch({ control: answers.control }) as Draft;
  // After an incomplete route, mark each required question still unanswered.
  // The one on this route is among them; Magnus can't tell which.
  const unanswered = incomplete
    ? form.questions.filter((question) => isRequired(question) && isEmpty(values[question.id]))
    : [];
  return (
    <form onSubmit={answers.handleSubmit(onSubmit)} className="flex flex-col gap-4" noValidate>
      <FieldGroup>
        {before}
        {form.questions.map((question) => (
          <Controller
            key={question.id}
            control={answers.control}
            name={question.id}
            render={({ field, fieldState }) => {
              const marked = !fieldState.error && unanswered.includes(question);
              return (
                <QuestionField
                  id={`${ids}-${question.id}`}
                  question={question}
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  invalid={fieldState.invalid || marked}
                  disabled={busy}
                  error={
                    <FieldError
                      errors={[
                        fieldState.error ??
                          (marked ? { message: "Answer this if it applies to these answers." } : undefined),
                      ]}
                    />
                  }
                />
              );
            }}
          />
        ))}
      </FieldGroup>
      {error ? (
        <Problem title="No times to show">
          {error}
          {incomplete && unanswered.length ? (
            <> Unanswered required questions are marked above.</>
          ) : null}
        </Problem>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? <Spinner data-icon="inline-start" /> : null}
          <TranslatableText>{busy ? "Checking answers…" : "Find times"}</TranslatableText>
        </Button>
      </DialogFooter>
    </form>
  );
}

function QuestionField({
  id,
  question,
  value,
  onChange,
  onBlur,
  invalid,
  disabled,
  error,
}: {
  id: string;
  question: Question;
  value: Value | undefined;
  onChange: (value: Value) => void;
  onBlur: () => void;
  invalid: boolean;
  disabled: boolean;
  error: ReactNode;
}) {
  const label = `${question.text}${isRequired(question) ? "" : " (optional)"}`;
  // A required question that isn't contact may only apply on some branches.
  const hint =
    isRequired(question) && !isContact(question) ? (
      <FieldDescription>Required when the answers lead to it. Calvana checks this when you find times.</FieldDescription>
    ) : null;
  const text = typeof value === "string" ? value : "";
  const list = Array.isArray(value) ? value : [];

  if (question.type === "checkbox") {
    return (
      <Field orientation="horizontal" data-invalid={invalid}>
        <Checkbox
          id={id}
          checked={value === true}
          onCheckedChange={(next) => onChange(next === true)}
          onBlur={onBlur}
          aria-invalid={invalid}
          disabled={disabled}
        />
        <FieldContent>
          <FieldLabel htmlFor={id} className="font-normal">
            {label}
          </FieldLabel>
          {hint}
          {error}
        </FieldContent>
      </Field>
    );
  }
  if (question.type === "multiple_choice" || question.type === "multi_select") {
    return (
      <FieldSet data-invalid={invalid}>
        <FieldLegend variant="label">{label}</FieldLegend>
        {question.type === "multiple_choice" ? (
          <RadioGroup value={text} onValueChange={onChange} disabled={disabled} aria-invalid={invalid}>
            {question.options.map((option, index) => (
              <Field key={option} orientation="horizontal">
                <RadioGroupItem id={`${id}-${index}`} value={option} />
                <FieldLabel htmlFor={`${id}-${index}`} className="font-normal">
                  {option}
                </FieldLabel>
              </Field>
            ))}
          </RadioGroup>
        ) : (
          <div className="flex flex-col gap-3">
            {question.options.map((option, index) => (
              <Field key={option} orientation="horizontal">
                <Checkbox
                  id={`${id}-${index}`}
                  checked={list.includes(option)}
                  disabled={disabled}
                  onCheckedChange={(next) =>
                    onChange(next === true ? [...list, option] : list.filter((entry) => entry !== option))
                  }
                />
                <FieldLabel htmlFor={`${id}-${index}`} className="font-normal">
                  {option}
                </FieldLabel>
              </Field>
            ))}
          </div>
        )}
        {hint}
        {error}
      </FieldSet>
    );
  }

  const common = { id, value: text, onBlur, disabled, "aria-invalid": invalid, autoComplete: "off" };
  return (
    <Field data-invalid={invalid}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {question.type === "long_text" ? (
        <Textarea {...common} maxLength={3_000} onChange={(event) => onChange(event.target.value)} />
      ) : question.type === "dropdown" ? (
        <NativeSelect {...common} className="w-full" onChange={(event) => onChange(event.target.value)}>
          <NativeSelectOption value="">Choose…</NativeSelectOption>
          {question.options.map((option) => (
            <NativeSelectOption key={option} value={option}>
              {option}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : (
        <Input
          {...common}
          type={question.type === "email" ? "email" : question.type === "phone" ? "tel" : "text"}
          inputMode={question.type === "website" ? "url" : undefined}
          maxLength={question.type === "text" || question.type === "website" ? 200 : 3_000}
          placeholder={
            question.type === "phone"
              ? "+1 415 555 0123"
              : question.type === "country"
                ? "Country"
                : undefined
          }
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {hint}
      {error}
    </Field>
  );
}

// ---------------------------------------------------------------- manage

type Change = "reschedule" | "change_host" | "confirm" | "cancel";

function ManageFlow({
  setup,
  live,
  booking,
  meetingId,
  changed,
  rosterChanged,
  restart,
  setBusy,
  close,
}: Flow & { booking: Booking; meetingId: MeetingId }) {
  const names = useHostNames(setup);
  const submit = useSubmit(setup, setBusy);
  const win = useWindow(setup);
  const cache = useRef(new Map<string, Loaded>());
  const now = useNow();
  const ids = useId();
  const [change, setChange] = useState<Change | null>(null);
  const [step, setStep] = useState<"choose" | "review">("choose");
  const calendar = setup.calendars.find((entry) => entry.id === booking.calendarId);
  const hosts = knownHosts(calendar?.hosts ?? [], names);
  const currentEligible = calendar?.hosts.includes(booking.hostMemberId) ?? false;
  const [host, setHost] = useState(currentEligible ? booking.hostMemberId : "");
  const [newHost, setNewHost] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);

  const current = names.get(booking.hostMemberId) ?? "Current host";
  const others = hosts.filter((entry) => entry.id !== booking.hostMemberId);
  const nameOf = (id: string) => (id === booking.hostMemberId ? current : (names.get(id) ?? "Another host"));
  const base = { meetingId, revision: booking.revision };
  const command: Command | null =
    change === "reschedule" && picked
      ? { operation: "reschedule", ...base, startAt: picked.startAt, hostMemberId: host }
      : change === "change_host" && newHost
        ? { operation: "change_host", ...base, hostMemberId: newHost }
        : change === "confirm" || change === "cancel"
          ? { operation: change, ...base }
          : null;
  // Read live so a check that starts mid-flow also blocks a host choice
  // already on screen.
  const pending = (live?.booking ?? booking).rosterPending === true;
  const hostBlocked = rosterChanged || pending;
  const rosterBlocked = hostBlocked && selectsHost(change);
  const canKeepHost = live?.calendars.some(
    (entry) => entry.id === booking.calendarId && entry.hosts.includes(booking.hostMemberId),
  );
  const unavailable = !changed && !canKeepHost ? (
    <p className="text-muted-foreground">
      The current host is unavailable on this calendar. Check Calvana to confirm or cancel this call.
    </p>
  ) : null;

  const header = (
    <DialogHeader>
      <DialogTitle>Manage booking</DialogTitle>
      <DialogDescription>
        Changes go to Calvana first. Magnus updates this meeting when Calvana reports the change, usually
        within a minute.
      </DialogDescription>
    </DialogHeader>
  );

  if (submit.state.phase === "done" && command) {
    return (
      <>
        {header}
        <Sent status={submit.state.status} sent={SENT[command.operation]} onClose={close} />
      </>
    );
  }

  const choose = (next: Change) => {
    setChange(next);
    setPicked(null);
    submit.reset();
    if (next === "confirm" || next === "cancel") setStep("review");
  };

  if (step === "review" && command) {
    const rows: [string, string][] =
      command.operation === "reschedule"
        ? [
            ["From", when(booking.startAt, win.timezone)],
            ["To", when(command.startAt, win.timezone)],
            [
              "Host",
              host === booking.hostMemberId ? `${current} (unchanged)` : `${current} → ${nameOf(host)}`,
            ],
          ]
        : command.operation === "change_host"
          ? [
              ["Time", `${when(booking.startAt, win.timezone)} (unchanged)`],
              ["Host", `${current} → ${nameOf(command.hostMemberId)}`],
            ]
          : [
              ["Call", when(booking.startAt, win.timezone)],
              ["Host", current],
            ];
    return (
      <>
        {header}
        {changed ? <ChangedNotice manage restart={restart} /> : null}
        {rosterBlocked && submit.state.phase !== "sending" ? (
          pending ? <PendingNotice /> : <ChangedNotice roster restart={restart} />
        ) : null}
        {!selectsHost(change) && submit.state.phase !== "sending" ? unavailable : null}
        <Review
          rows={rows}
          effect={EFFECT[command.operation]}
          action={ACTION[command.operation]}
          destructive={command.operation === "cancel"}
          submit={submit}
          command={command}
          stale={command.operation === "reschedule" && picked !== null && now - picked.at > FRESH_MS}
          blocked={changed || (selectsHost(change) ? rosterBlocked : !canKeepHost)}
          onBack={() => {
            if (submit.state.phase === "failed") cache.current.clear();
            setStep("choose");
            if (command.operation === "confirm" || command.operation === "cancel") setChange(null);
          }}
        />
      </>
    );
  }

  return (
    <>
      {header}
      {changed ? <ChangedNotice manage restart={restart} /> : null}
      {pending ? <PendingNotice /> : rosterChanged ? <ChangedNotice roster restart={restart} /> : null}
      <div className="flex flex-col gap-1.5 rounded-lg border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium">{when(booking.startAt, win.timezone)}</p>
          <Badge variant={booking.confirmed ? "secondary" : "outline"}>
            {booking.confirmed ? "Confirmed" : "Not confirmed"}
          </Badge>
        </div>
        <p className="text-muted-foreground">
          {current} · {calendar?.name ?? "Calvana calendar"}
        </p>
      </div>
      {unavailable}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Change">
        {(["reschedule", "change_host", "confirm", "cancel"] as const)
          .filter(
            (entry) =>
              (entry !== "confirm" || !booking.confirmed) && (entry !== "change_host" || others.length > 0),
          )
          .map((entry) => (
            <Button
              key={entry}
              variant={change === entry ? "secondary" : entry === "cancel" ? "destructive" : "outline"}
              aria-pressed={change === entry}
              disabled={
                changed || (selectsHost(entry) ? hostBlocked || !hosts.length : !canKeepHost)
              }
              onClick={() => choose(entry)}
            >
              {CHOICE[entry]}
            </Button>
          ))}
      </div>
      {!rosterBlocked && change === "reschedule" ? (
        <>
          <Field>
            <FieldLabel htmlFor={`${ids}-host`}>Host</FieldLabel>
            <NativeSelect
              id={`${ids}-host`}
              className="w-full"
              value={host}
              onChange={(event) => setHost(event.target.value)}
            >
              {currentEligible ? (
                <NativeSelectOption value={booking.hostMemberId}>{current} (current host)</NativeSelectOption>
              ) : (
                <NativeSelectOption value="">Choose a host…</NativeSelectOption>
              )}
              {others.map((entry) => (
                <NativeSelectOption key={entry.id} value={entry.id}>
                  {entry.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>
              {host
                ? <>Times below are this host&apos;s open times on {calendar?.name ?? "the call's calendar"}.</>
                : "Select an available host to see times."}
            </FieldDescription>
          </Field>
          {host ? (
            <TimePicker
              setup={setup}
              target={{ calendarId: booking.calendarId, meetingId, hostMemberId: host }}
              win={win}
              zoneHint="Only changes how times show here. The call keeps the prospect's own time zone."
              cache={cache}
              skip={host === booking.hostMemberId ? booking.startAt : undefined}
              onPick={(next) => {
                setPicked(next);
                submit.reset();
                setStep("review");
              }}
            />
          ) : null}
        </>
      ) : null}
      {!rosterBlocked && change === "change_host" ? (
        <Field>
          <FieldLabel htmlFor={`${ids}-new-host`}>New host</FieldLabel>
          <NativeSelect
            id={`${ids}-new-host`}
            className="w-full"
            value={newHost}
            onChange={(event) => setNewHost(event.target.value)}
          >
            <NativeSelectOption value="">Choose a host…</NativeSelectOption>
            {others.map((entry) => (
              <NativeSelectOption key={entry.id} value={entry.id}>
                {entry.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription>
            The call keeps its time. Calvana checks the new host is free then.
          </FieldDescription>
        </Field>
      ) : null}
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          Close
        </Button>
        {!rosterBlocked && change === "change_host" ? (
          <Button disabled={!newHost || changed} onClick={() => setStep("review")}>
            Continue
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function selectsHost(operation: Command["operation"] | null) {
  return operation === "create" || operation === "reschedule" || operation === "change_host";
}

const CHOICE: Record<Change, string> = {
  reschedule: "Reschedule",
  change_host: "Change host",
  confirm: "Confirm",
  cancel: "Cancel call",
};
const ACTION: Record<Command["operation"], string> = {
  create: "Book call",
  reschedule: "Move call",
  change_host: "Change host",
  confirm: "Confirm call",
  cancel: "Cancel call",
};
const EFFECT: Record<Change, string> = {
  reschedule:
    "Calvana moves the call, runs the calendar's rescheduled workflows and emails the prospect the new time.",
  change_host:
    "Calvana tells both hosts about the change. The prospect keeps the same invitation. The current deal owner keeps access until an admin transfers the deal.",
  confirm:
    "Calvana marks the call confirmed and runs the calendar's confirmed workflows. It sends the prospect no message of its own.",
  cancel:
    "Calvana cancels the call, frees the time, runs the cancelled-by-host workflows and emails the prospect a cancellation. This can't be undone.",
};
const SENT: Record<Command["operation"], string> = {
  create:
    "Calvana booked the call, ran the calendar's booking workflows and sent the prospect an invitation.",
  reschedule: "Calvana moved the call and emailed the prospect the new time.",
  change_host: "Calvana handed the call to the new host.",
  confirm: "Calvana confirmed the call.",
  cancel: "Calvana cancelled the call and emailed the prospect.",
};

// ---------------------------------------------------------------- shared

function useHostNames(setup: Options) {
  return useMemo(() => new Map(setup.hosts.map((host) => [host.id, host.name])), [setup.hosts]);
}

// Hosts Magnus can name, once each, by name. Unknown member IDs never show.
function knownHosts(ids: string[], names: Map<string, string>): Host[] {
  return [...new Set(ids)]
    .flatMap((id) => {
      const name = names.get(id);
      return name ? [{ id, name }] : [];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Use the options on screen even if the live query has already changed.
function rosterStamp(setup: Options) {
  return {
    version: setup.version,
    generation: setup.generation,
    ...(setup.rosterAt !== undefined ? { rosterAt: setup.rosterAt } : {}),
  };
}

function useWindow(setup: Options) {
  const [timezone, setTimezone] = useState(setup.timezone);
  // null is today in the chosen time zone.
  const [start, setStart] = useState<string | null>(null);
  return {
    timezone,
    start,
    setStart,
    setTimezone: (next: string) => {
      setTimezone(next);
      setStart(null);
    },
  };
}
type TimeWindow = ReturnType<typeof useWindow>;

type SubmitState =
  | { phase: "idle" | "sending" }
  | { phase: "failed"; message: string }
  | { phase: "done"; status: "sent" | "uncertain" };

function useSubmit(setup: Options, setBusy: (busy: boolean) => void) {
  const action = useAction(api.calvana.scheduling.submit);
  const [state, setState] = useState<SubmitState>({ phase: "idle" });
  const sending = useRef(false);
  // One request ID per intent: the same command retried keeps its ID, so the
  // server can't run it twice. Any other command gets a new one.
  const intent = useRef<{ input: string; requestId: string } | null>(null);
  const send = async (command: Command) => {
    if (sending.current) return;
    sending.current = true;
    const input = JSON.stringify(command);
    if (intent.current?.input !== input) intent.current = { input, requestId: crypto.randomUUID() };
    setState({ phase: "sending" });
    setBusy(true);
    try {
      const result: { status: "sent" | "uncertain"; bookingId?: string } = await action({
        ...(selectsHost(command.operation)
          ? rosterStamp(setup)
          : { version: setup.version, generation: setup.generation }),
        requestId: intent.current.requestId,
        input,
      });
      setState({ phase: "done", status: result.status });
    } catch (error) {
      reportClientError(error, { flow: "calvana_booking_submit", operation: command.operation });
      setState({
        phase: "failed",
        message: errorText(
          error,
          "Magnus couldn't finish this request. Sending the same change again won't run it twice.",
        ),
      });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return { state, send, reset: () => setState({ phase: "idle" }) };
}
type Submit = ReturnType<typeof useSubmit>;

function Review({
  rows,
  effect,
  action,
  destructive,
  submit,
  command,
  stale,
  blocked,
  onBack,
}: {
  rows: [string, string][];
  effect: string;
  action: string;
  destructive?: boolean;
  submit: Submit;
  command: Command;
  stale: boolean;
  blocked: boolean;
  onBack: () => void;
}) {
  const sending = submit.state.phase === "sending";
  return (
    <>
      <Summary rows={rows} />
      <p className="text-muted-foreground">{effect}</p>
      {stale ? (
        <Problem title="These times may have changed">
          The open times loaded over five minutes ago. Go back and pick the time again.
        </Problem>
      ) : null}
      {submit.state.phase === "failed" ? (
        <Problem title="Calvana didn't make this change">{submit.state.message}</Problem>
      ) : null}
      <DialogFooter>
        <Button variant="outline" onClick={onBack} disabled={sending}>
          Back
        </Button>
        <Button
          variant={destructive ? "destructive" : "default"}
          disabled={sending || stale || blocked}
          onClick={() => void submit.send(command)}
        >
          {sending ? <Spinner data-icon="inline-start" /> : null}
          <TranslatableText>
            {sending ? "Sending to Calvana…" : submit.state.phase === "failed" ? "Try again" : action}
          </TranslatableText>
        </Button>
      </DialogFooter>
    </>
  );
}

function Sent({
  status,
  sent,
  onClose,
}: {
  status: "sent" | "uncertain";
  sent: string;
  onClose: () => void;
}) {
  return (
    <>
      {status === "sent" ? (
        <Alert>
          <CircleCheckIcon />
          <AlertTitle>Sent to Calvana</AlertTitle>
          <AlertDescription>
            {sent} Magnus shows the change in a moment, once Calvana reports it.
          </AlertDescription>
        </Alert>
      ) : (
        <Problem title="Calvana hasn't confirmed this yet">
          The change may still go through, so don&apos;t send it again. Magnus shows it once Calvana reports
          it. If nothing changes in a few minutes, check the booking in Calvana.
        </Problem>
      )}
      <DialogFooter>
        <Button onClick={onClose}>Close</Button>
      </DialogFooter>
    </>
  );
}

function ChangedNotice({
  manage,
  roster,
  restart,
}: {
  manage?: boolean;
  roster?: boolean;
  restart?: () => void;
}) {
  return (
    <Alert>
      <CircleAlertIcon />
      <AlertTitle>
        {roster ? "Calendar hosts changed" : manage ? "This booking changed" : "Booking setup changed"}
      </AlertTitle>
      <AlertDescription>
        {!restart
          ? "This can no longer be changed here."
          : roster
            ? "Start over to choose from Calvana’s current host list."
            : manage
              ? "Calvana reported a newer version of this call. Start over to see it before you change anything."
              : "An admin changed the Calvana forms or hosts. Start over to use the current setup."}
      </AlertDescription>
      {restart ? (
        <AlertAction>
          <Button size="sm" variant="outline" onClick={restart}>
            Start over
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

function PendingNotice({ form, restart }: { form?: boolean; restart?: () => void }) {
  return (
    <Alert>
      <CircleAlertIcon />
      <AlertTitle>{form ? "This form is unavailable" : "Checking calendar hosts"}</AlertTitle>
      <AlertDescription>
        {form
          ? "Wait for the form to become available or start over with another form."
          : "Wait for Magnus to verify the host list with Calvana before rescheduling or changing the host."}
      </AlertDescription>
      {form && restart ? (
        <AlertAction>
          <Button size="sm" variant="outline" onClick={restart}>
            Start over
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <CircleAlertIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

function Summary({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg border p-3">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------- times

type Target = { calendarId: string; formId?: string; meetingId?: MeetingId; hostMemberId?: string };

function TimePicker({
  setup,
  target,
  win,
  zoneHint,
  cache,
  skip,
  onPick,
}: {
  setup: Options;
  target: Target;
  win: TimeWindow;
  zoneHint: string;
  cache: RefObject<Map<string, Loaded>>;
  skip?: number;
  onPick: (picked: Picked) => void;
}) {
  const ids = useId();
  const now = useNow();
  const availability = useAction(api.calvana.scheduling.availability);
  const zones = useMemo(() => zoneChoices(setup.timezone), [setup.timezone]);
  const [day, setDay] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<{ key: string; attempt: number; loaded?: Loaded; error?: string } | null>(
    null,
  );

  const { version, generation, rosterAt } = setup;
  const { calendarId, formId, meetingId, hostMemberId } = target;
  const { timezone } = win;
  const today = dateIn(timezone, now);
  const startDate = win.start && win.start > today ? win.start : today;
  const endDate = addDays(startDate, 6);
  const key = JSON.stringify([
    version,
    generation,
    rosterAt ?? null,
    calendarId,
    formId,
    meetingId,
    hostMemberId,
    timezone,
    startDate,
  ]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return;
      const hit = cache.current.get(key);
      if (hit && Date.now() - hit.at < FRESH_MS) {
        if (active) setLoad({ key, attempt, loaded: hit });
        return;
      }
      try {
        const data: Availability = await availability({
          version,
          generation,
          ...(rosterAt !== undefined ? { rosterAt } : {}),
          ...(meetingId ? { meetingId } : {}),
          ...(formId ? { formId } : {}),
          calendarId,
          ...(hostMemberId ? { hostMemberId } : {}),
          timezone,
          startDate,
          endDate,
        });
        if (data.calendarId !== calendarId) throw new Error("Calvana answered for another calendar.");
        const loaded = { data, at: Date.now() };
        cache.current.set(key, loaded);
        if (active) setLoad({ key, attempt, loaded });
      } catch (error) {
        reportClientError(error, { flow: "calvana_booking_availability" });
        if (active)
          setLoad({
            key,
            attempt,
            error: errorText(error, "Calvana didn't send open times. Try again in a moment."),
          });
      }
    });
    return () => {
      active = false;
    };
  }, [
    availability,
    cache,
    key,
    attempt,
    version,
    generation,
    rosterAt,
    meetingId,
    formId,
    calendarId,
    hostMemberId,
    timezone,
    startDate,
    endDate,
  ]);

  const shown = load?.key === key && load.attempt === attempt ? load : null;
  const days = (shown?.loaded?.data.days ?? []).map((entry) => ({
    date: entry.date,
    slots: entry.slots.filter((slot) => {
      const at = Date.parse(slot.startAt);
      return at > now && at !== skip;
    }),
  }));
  const open = days.filter((entry) => entry.slots.length);
  const selected = open.find((entry) => entry.date === day) ?? open[0];
  const range = `${dayLabel(startDate, { month: "short", day: "numeric" })} – ${dayLabel(endDate, { month: "short", day: "numeric" })}`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <Field className="sm:max-w-72">
          <FieldLabel htmlFor={`${ids}-zone`}>Time zone</FieldLabel>
          <NativeSelect
            id={`${ids}-zone`}
            className="w-full"
            value={timezone}
            disabled={!shown}
            onChange={(event) => win.setTimezone(event.target.value)}
          >
            <NativeSelectOptGroup label="Suggested">
              {zones.suggested.map((zone) => (
                <NativeSelectOption key={zone} value={zone}>
                  {zoneLabel(zone, setup.timezone)}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
            <NativeSelectOptGroup label="All time zones">
              {zones.all.map((zone) => (
                <NativeSelectOption key={zone} value={zone}>
                  {zone}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
          </NativeSelect>
          <FieldDescription>{zoneHint}</FieldDescription>
        </Field>
        <div className="flex items-center justify-between gap-1 sm:justify-end">
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Earlier days"
            disabled={!shown || startDate <= today}
            onClick={() => win.setStart(addDays(startDate, -7))}
          >
            <ChevronLeftIcon />
          </Button>
          <span className="min-w-32 text-center tabular-nums" aria-live="polite">
            <TranslatableText>{range}</TranslatableText>
          </span>
          <Button
            variant="outline"
            size="icon-sm"
            aria-label="Later days"
            disabled={!shown}
            onClick={() => win.setStart(addDays(startDate, 7))}
          >
            <ChevronRightIcon />
          </Button>
        </div>
      </div>

      {!shown ? (
        <div role="status" aria-label="Loading open times" className="flex flex-col gap-3">
          <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-7">
            {Array.from({ length: 7 }, (_, index) => (
              <Skeleton key={index} className="h-12" />
            ))}
          </div>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
            {Array.from({ length: 8 }, (_, index) => (
              <Skeleton key={index} className="h-8" />
            ))}
          </div>
        </div>
      ) : shown.error ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>Couldn&apos;t load open times</AlertTitle>
          <AlertDescription>{shown.error}</AlertDescription>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>
              Try again
            </Button>
          </AlertAction>
        </Alert>
      ) : !selected ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CalendarX2Icon />
            </EmptyMedia>
            <EmptyTitle>No open times</EmptyTitle>
            <EmptyDescription>
              Nothing is open {range}. Try later days{hostMemberId ? " or another host" : ""}.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-7" role="group" aria-label="Days">
            {days.map((entry) => (
              <Button
                key={entry.date}
                variant={entry.date === selected.date ? "default" : "outline"}
                aria-pressed={entry.date === selected.date}
                disabled={!entry.slots.length}
                className="h-auto flex-col gap-0 py-1.5"
                onClick={() => setDay(entry.date)}
              >
                <span className="text-xs">{dayLabel(entry.date, { weekday: "short" })}</span>
                <span className="tabular-nums">{dayLabel(entry.date, { day: "numeric" })}</span>
                <span className="text-[0.7rem] font-normal opacity-80">
                  {entry.slots.length ? `${entry.slots.length} open` : "None"}
                </span>
              </Button>
            ))}
          </div>
          <div className="flex flex-col gap-2">
            <p className="font-medium">
              {dayLabel(selected.date, { weekday: "long", month: "long", day: "numeric" })}
            </p>
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
              {selected.slots.map((slot) => (
                <Button
                  key={slot.startAt}
                  variant="outline"
                  className="tabular-nums"
                  aria-label={`Choose ${when(slot.startAt, timezone)}`}
                  onClick={() => shown.loaded && onPick({ startAt: slot.startAt, at: shown.loaded.at })}
                >
                  {clock(slot.startAt, timezone)}
                </Button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- helpers

/** The backend's own words for an expected failure, or a plain fallback. Never the raw error. */
function errorText(error: unknown, fallback: string) {
  if (!(error instanceof ConvexError)) return fallback;
  const data: unknown = error.data;
  if (typeof data === "string" && data) return data;
  if (typeof data === "object" && data !== null && "message" in data && typeof data.message === "string")
    return data.message;
  return fallback;
}

function prospectLabel(questions: Question[], answers: CalvanaAnswerInput[]) {
  const find = (contact: string) => {
    const question = questions.find((entry) => entry.contact === contact);
    const value = answers.find((answer) => answer.questionId === question?.id)?.value;
    return typeof value === "string" ? value : "";
  };
  const name = [find("first_name"), find("last_name")].filter(Boolean).join(" ");
  return [name, find("email")].filter(Boolean).join(" · ") || "From the answers";
}

function zoneChoices(workspace: string) {
  const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const suggested = [...new Set([workspace, browser].filter(Boolean))];
  return { suggested, all: Intl.supportedValuesOf("timeZone").filter((zone) => !suggested.includes(zone)) };
}

function zoneLabel(zone: string, workspace: string) {
  return `${zone} (${zone === workspace ? "team" : "your browser"})`;
}

function dateIn(timeZone: string, at: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addDays(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function dayLabel(date: string, options: Intl.DateTimeFormatOptions) {
  return new Intl.DateTimeFormat(undefined, { ...options, timeZone: "UTC" }).format(
    Date.parse(`${date}T00:00:00Z`),
  );
}

function clock(at: string, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { timeZone, hour: "numeric", minute: "2-digit" }).format(
    Date.parse(at),
  );
}

function when(at: string | number, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(typeof at === "string" ? Date.parse(at) : at);
}
