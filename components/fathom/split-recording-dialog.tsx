"use client";

import { useEffect, useId, useState } from "react";
import { useAction, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { Controller, useFieldArray, useForm, useWatch, type Control } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import {
  ACTION_FORM,
  ActionDialogFooter,
  ActionDialogHeader,
  CancelButton,
  DialogNote,
  FIELD_ERROR,
  SubmitButton,
  SubmitError,
} from "@/app/workspace/_components/action-dialog";
import { LABEL, plural } from "@/app/workspace/team/_components/team-ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getErrorMessage } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { dayTimeFormat } from "./closer-fathom";

type Detail = FunctionReturnType<typeof api.fathom.review.detail>;
type Preview = FunctionReturnType<typeof api.fathom.review.preview>;
type Meeting = { meetingId: Id<"meetings">; label: string; scheduledAt: number };
type Recording = {
  recordingId: Id<"callRecordings">;
  title: string;
  recordedAt: number;
  recordedByUserId?: Id<"users">;
  calls?: Meeting[];
  /** The state of its calls when the list showed them. */
  partsRevision?: number;
};

/** What a decision made here was, for a list that moves on to the next recording. */
export type SplitOutcome = "split" | "one" | "none";
/** A call to start the form with: who spoke when, before anyone has chosen its meeting. */
export type SplitSeed = { meetingId?: string; startMs?: number; endMs?: number; note: string };

/** Fewer words than this is noise ("hello?"), not someone on a call. */
const REAL_SPEECH_WORDS = 10;

/** Guests who start or finish speaking outside these calls. Two callers named "iPhone" are one speaker here. */
function leftOut(speakers: Detail["speakers"], calls: CallsForm["calls"]) {
  const covered = (ms: number) => calls.some((call) => parseClock(call.start)! <= ms && parseClock(call.end)! >= ms);
  return speakers.filter(
    (speaker) =>
      !speaker.staff &&
      speaker.words >= REAL_SPEECH_WORDS &&
      !(covered(speaker.firstMs) && covered(speaker.lastMs)),
  );
}

const CHANGED = "This recording changed since you opened it. Close this and open it again.";

const CLOCK = "font-condensed text-[15px] tabular-nums";
const CLOCK_HINT = "Use h:mm:ss, such as 0:42:10.";
const SCROLL = "max-h-[min(60vh,34rem)] overflow-y-auto";

/** 2530000 → "0:42:10". */
function formatClock(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/** "0:42:10" or "42:10" → 2530000; null for anything else. */
function parseClock(text: string): number | null {
  const match = /^(?:(\d{1,2}):)?([0-5]?\d):([0-5]\d)$/.exec(text.trim());
  return match ? (Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000 : null;
}

/** The recording's end: its length, or its last line when that is later. */
function lastMoment(detail: Detail): number {
  return Math.max(detail.durationMs, ...detail.speakers.map((speaker) => speaker.lastMs));
}

/** The call's range as the two time fields: its first line's time and its last line's. */
function rangeFields(call: Detail["calls"][number]) {
  if (call.proposedBy === "none" || call.startMs === undefined || call.endMs === undefined) return { start: "", end: "" };
  return { start: formatClock(call.startMs), end: formatClock(call.endMs) };
}

function rangeNote(call: Detail["calls"][number]): string {
  switch (call.proposedBy) {
    case "saved":
      return "These times are the ones saved now.";
    case "models":
      return "The three models agreed on these times.";
    case "speaker":
      return `This is when ${call.label} spoke. Widen it only to take in what the closer said to them.`;
    case "none":
      return "Set the start and end.";
  }
}

const callsSchema = (limitMs: number) =>
  z
    .object({
      calls: z.array(z.object({ meetingId: z.string(), start: z.string(), end: z.string(), note: z.string() })),
    })
    .superRefine(({ calls }, ctx) => {
      const ranges = calls.map((call) => ({ start: parseClock(call.start), end: parseClock(call.end) }));
      calls.forEach((call, index) => {
        const issue = (field: "meetingId" | "start" | "end", message: string) =>
          ctx.addIssue({ code: "custom", path: ["calls", index, field], message });
        if (!call.meetingId) issue("meetingId", "Choose a meeting.");
        else if (calls.findIndex((other) => other.meetingId === call.meetingId) < index)
          issue("meetingId", "Another call already has this meeting.");

        const { start, end } = ranges[index];
        if (start === null) issue("start", CLOCK_HINT);
        if (end === null) issue("end", CLOCK_HINT);
        else if (end > limitMs) issue("end", `The recording ends at ${formatClock(limitMs)}.`);
        // The same second is a call of one line.
        else if (start !== null && start > end) issue("end", "The end can't be before the start.");
        if (start === null) return;
        const earlier = ranges.find(
          (other, at) =>
            at !== index &&
            other.start !== null &&
            other.end !== null &&
            (other.start < start || (other.start === start && at < index)) &&
            start < other.end,
        );
        if (earlier) issue("start", `Another call runs until ${formatClock(earlier.end!)}. Start after that.`);
      });
    });
type CallsForm = z.infer<ReturnType<typeof callsSchema>>;

/**
 * Where each call starts and ends in a recording that holds several, and the
 * meeting each belongs to. Transcript lines show only in a call's Check.
 */
export default function SplitRecordingDialog({
  recording,
  open,
  onOpenChange,
  seeds,
  onSaved,
}: {
  recording: Recording;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  seeds?: SplitSeed[];
  onSaved?: (outcome: SplitOutcome) => void;
}) {
  const loadDetail = useAction(api.fathom.review.detail);
  const list = useQuery(
    api.fathom.recordings.assignmentMeetings,
    open ? { recordedAt: recording.recordedAt, userId: recording.recordedByUserId } : "skip",
  );
  const [detail, setDetail] = useState<Detail>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<"split" | "one" | "none">("split");
  const [busy, setBusy] = useState(false);
  const { recordingId } = recording;
  // What the list or card showed when this opened. The caller's copy keeps
  // updating, and a decision must be checked against what the person saw.
  const [opened] = useState({ partsRevision: recording.partsRevision, calls: recording.calls });

  useEffect(() => {
    let current = true;
    loadDetail({ recordingId }).then(
      (loaded) => {
        if (!current) return;
        // Matched or split since it was shown: its calls aren't the ones this was opened for.
        if (opened.partsRevision !== undefined && loaded.partsRevision !== opened.partsRevision)
          setLoadError(CHANGED);
        else setDetail(loaded);
      },
      (error: unknown) => {
        if (current) setLoadError(getErrorMessage(error, "Couldn't load this recording."));
      },
    );
    return () => {
      current = false;
    };
  }, [loadDetail, recordingId, attempt, opened.partsRevision]);

  // A call's own meeting stays a choice when the list leaves it out.
  const own = detail?.calls ?? opened.calls ?? [];
  const meetings: Meeting[] = [
    ...own.filter((call) => !list?.meetings.some((meeting) => meeting.meetingId === call.meetingId)),
    ...(list?.meetings ?? []),
  ];
  const close = () => onOpenChange(false);
  // The confirmation is about the calls on screen when it was opened: details
  // that load afterwards don't change what it will be checked against.
  const [confirming, setConfirming] = useState<{ revision: number | undefined; callCount: number | undefined }>();
  const confirm = (next: "one" | "none") => {
    setConfirming({
      revision: detail?.partsRevision ?? opened.partsRevision,
      callCount: detail || opened.calls ? own.length : undefined,
    });
    setView(next);
  };
  const wholeActions = (
    <div className="flex flex-wrap gap-1">
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => confirm("one")}>
        It&apos;s all one call
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => confirm("none")}>
        Not a sales call
      </Button>
    </div>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-2xl" showCloseButton={!busy}>
        <ActionDialogHeader
          title="Where does each call start and end?"
          description={`Recorded ${dayTimeFormat.format(recording.recordedAt)}. Times count from the start of the recording.`}
        />
        {view !== "split" ? (
          <WholeRecording
            recordingId={recordingId}
            expectedRevision={confirming?.revision}
            choice={view}
            meetings={meetings}
            listed={list?.meetings}
            capped={list?.capped ?? false}
            callCount={confirming?.callCount}
            busy={busy}
            onBusy={setBusy}
            onBack={() => setView("split")}
            onDone={() => {
              onSaved?.(view);
              close();
            }}
          />
        ) : null}
        {/* Kept mounted, so Back returns to the times as they were typed. */}
        <div hidden={view !== "split"}>
          {detail ? (
            <SplitForm
              recordingId={recordingId}
              detail={detail}
              meetings={meetings}
              listed={list?.meetings}
              capped={list?.capped ?? false}
              seeds={seeds}
              busy={busy}
              onBusy={setBusy}
              onCancel={close}
              onDone={() => {
                onSaved?.("split");
                close();
              }}
              aside={wholeActions}
            />
          ) : (
            <>
              {loadError ? (
                <div className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <p role="alert" className="min-w-0 flex-1 text-[13px] text-danger-ink">
                    {loadError}
                  </p>
                  {loadError === CHANGED ? null : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setLoadError(undefined);
                        setAttempt((n) => n + 1);
                      }}
                    >
                      Try again
                    </Button>
                  )}
                </div>
              ) : (
                <div role="status" aria-label="Loading the recording's calls" className="flex flex-col gap-3 px-4 py-3">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-24 w-full" />
                </div>
              )}
              <ActionDialogFooter aside={wholeActions}>
                <CancelButton onClick={close} disabled={busy} />
              </ActionDialogFooter>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The whole recording is one meeting's, or no sales call at all. */
function WholeRecording({
  recordingId,
  expectedRevision,
  choice,
  meetings,
  listed,
  capped,
  callCount,
  busy,
  onBusy,
  onBack,
  onDone,
}: {
  recordingId: Id<"callRecordings">;
  /** The calls as the dialog showed them; absent while they haven't loaded. */
  expectedRevision: number | undefined;
  choice: "one" | "none";
  meetings: Meeting[];
  listed: Meeting[] | undefined;
  capped: boolean;
  /** Undefined when the recording's calls couldn't be loaded. */
  callCount: number | undefined;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const attach = useMutation(api.fathom.recordings.attach);
  const [meetingId, setMeetingId] = useState("");
  const [error, setError] = useState<string>();
  const one = choice === "one";

  async function save() {
    onBusy(true);
    setError(undefined);
    try {
      await attach(
        one
          ? { recordingId, meetingId: meetingId as Id<"meetings">, wholeRecording: true, expectedRevision }
          : { recordingId, notASalesCall: true, expectedRevision },
      );
      toast.success(one ? "Recording assigned" : "Marked not a sales call");
      onDone();
    } catch (cause) {
      setError(getErrorMessage(cause, "Couldn't save the recording."));
    } finally {
      onBusy(false);
    }
  }

  return (
    <>
      <SubmitError>{error}</SubmitError>
      <DialogNote tone={one ? "muted" : "danger"}>
        {one
          ? "The whole recording goes to one meeting. Any other meeting it's on loses it."
          : callCount === undefined
            ? "The recording comes off every meeting it is on, with any transcript already there."
            : callCount > 0
              ? `The recording comes off ${plural(callCount, "meeting")}, with any transcript already there.`
            : "The recording stays without a meeting."}
      </DialogNote>
      {one ? (
        <div className="flex flex-col gap-1.5 px-4 py-3">
          <MeetingSelect value={meetingId} onChange={setMeetingId} meetings={meetings} label="Meeting" />
          <MeetingsNote meetings={listed} capped={capped} />
        </div>
      ) : null}
      <ActionDialogFooter>
        <CancelButton onClick={onBack} disabled={busy}>
          Back
        </CancelButton>
        <SubmitButton
          type="button"
          onClick={() => void save()}
          pending={busy}
          pendingLabel="Saving…"
          // Without the calls it showed, the decision could remove one nobody saw.
          disabled={expectedRevision === undefined || (one && !meetingId)}
          danger={!one}
        >
          {one ? "Assign recording" : "Not a sales call"}
        </SubmitButton>
      </ActionDialogFooter>
    </>
  );
}

function SplitForm({
  recordingId,
  detail,
  meetings,
  listed,
  capped,
  seeds = [],
  busy,
  onBusy,
  onCancel,
  onDone,
  aside,
}: {
  recordingId: Id<"callRecordings">;
  detail: Detail;
  meetings: Meeting[];
  listed: Meeting[] | undefined;
  capped: boolean;
  seeds?: SplitSeed[];
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onCancel: () => void;
  onDone: () => void;
  aside: React.ReactNode;
}) {
  const saveSplit = useAction(api.fathom.review.saveSplit);
  const [submitError, setSubmitError] = useState<string>();
  const form = useForm({
    resolver: standardSchemaResolver(callsSchema(lastMoment(detail))),
    defaultValues: {
      calls: [
        ...detail.calls.map((call) => ({
          meetingId: call.meetingId as string,
          ...rangeFields(call),
          note: rangeNote(call),
        })),
        ...seeds
          .filter((seed) => !detail.calls.some((call) => call.meetingId === seed.meetingId))
          .map((seed) => ({
            meetingId: seed.meetingId ?? "",
            start: seed.startMs === undefined ? "" : formatClock(seed.startMs),
            end: seed.endMs === undefined ? "" : formatClock(seed.endMs),
            note: seed.note,
          })),
      ],
    },
  });
  const { fields, append, remove } = useFieldArray({ control: form.control, name: "calls" });
  const { isSubmitted } = form.formState;
  // Who a save would leave on no meeting: said once, then the next press means it.
  const [leaving, setLeaving] = useState<string>();
  // One call's times decide another's error, so an edit checks them all again.
  const recheck = () => {
    setLeaving(undefined);
    if (isSubmitted) void form.trigger();
  };

  async function save(values: CallsForm) {
    const out = leftOut(detail.speakers, values.calls)
      .map((speaker) => speaker.name)
      .join(", ");
    if (out && out !== leaving) {
      setLeaving(out);
      return;
    }
    onBusy(true);
    setSubmitError(undefined);
    try {
      await saveSplit({
        recordingId,
        expectedRevision: detail.partsRevision,
        reviewToken: detail.reviewToken,
        calls: values.calls.map((call) => ({
          meetingId: call.meetingId as Id<"meetings">,
          startMs: parseClock(call.start)!,
          endMs: parseClock(call.end)!,
        })),
      });
      toast.success("Calls saved");
      onDone();
    } catch (error) {
      setSubmitError(getErrorMessage(error, "Couldn't save the calls."));
    } finally {
      onBusy(false);
    }
  }

  return (
    <form noValidate className={ACTION_FORM} onSubmit={form.handleSubmit(save)}>
      <SubmitError>{submitError}</SubmitError>
      <div className={SCROLL}>
        <Speakers
          speakers={detail.speakers}
          disabled={busy}
          onAdd={(speaker) => {
            const { alone } = speaker;
            append({
              meetingId: "",
              start: alone ? formatClock(speaker.firstMs) : "",
              end: alone ? formatClock(speaker.lastMs) : "",
              note: alone
                ? `This is when ${speaker.name} spoke. Choose their meeting.`
                : `${speaker.name}'s call. Others speak in between, so set its start and end.`,
            });
          }}
        />
        {fields.length === 0 ? (
          <p className="border-b px-4 py-3 text-[13px] text-muted-foreground">No calls yet. Add the first one.</p>
        ) : null}
        {fields.map((field, index) => (
          <CallFields
            key={field.id}
            control={form.control}
            index={index}
            note={field.note}
            recordingId={recordingId}
            reviewToken={detail.reviewToken}
            meetings={meetings}
            disabled={busy}
            onEdit={recheck}
            onRemove={() => {
              remove(index);
              recheck();
            }}
          />
        ))}
        <div className="flex flex-col items-start gap-1.5 px-4 py-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => append({ meetingId: "", start: "", end: "", note: "Set the start and end." })}
          >
            Add a call
          </Button>
          <MeetingsNote meetings={listed} capped={capped} />
        </div>
      </div>
      {leaving ? (
        <p role="alert" className="border-t px-4 py-2.5 text-sm text-warning-ink">
          <span translate="no">{leaving}</span> also spoke, outside these calls. Add their call, or save without it.
        </p>
      ) : null}
      <ActionDialogFooter aside={aside}>
        <CancelButton onClick={onCancel} disabled={busy} />
        <SubmitButton pending={busy} pendingLabel="Saving…" disabled={fields.length === 0}>
          {leaving ? "Save without them" : "Save"}
        </SubmitButton>
      </ActionDialogFooter>
    </form>
  );
}

function Speakers({
  speakers,
  disabled,
  onAdd,
}: {
  speakers: Detail["speakers"];
  disabled: boolean;
  /** Starts a call with the times this person spoke. */
  onAdd: (speaker: Detail["speakers"][number]) => void;
}) {
  const head = cn(LABEL, "h-7 px-4");
  return (
    <div className="border-b pt-2.5 pb-1.5">
      <p className="px-4 text-sm font-semibold">Who spoke</p>
      {speakers.length === 0 ? (
        <p className="px-4 py-1.5 text-[13px] text-muted-foreground">No one speaks in this recording&apos;s transcript.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className={head}>Name</TableHead>
              <TableHead className={head}>From–to</TableHead>
              <TableHead className={cn(head, "text-right")}>Words</TableHead>
              <TableHead className={head}>
                <span className="sr-only">Add as a call</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {speakers.map((speaker, index) => (
              <TableRow key={index} className={cn("hover:bg-transparent", speaker.staff && "text-muted-foreground")}>
                <TableCell className="px-4 py-1 whitespace-normal">
                  <span translate="no">{speaker.name}</span>
                  {speaker.staff ? " · your team" : null}
                </TableCell>
                <TableCell className={cn(CLOCK, "px-4 py-1")}>
                  {formatClock(speaker.firstMs)}–{formatClock(speaker.lastMs)}
                </TableCell>
                <TableCell className={cn(CLOCK, "px-4 py-1 text-right")}>{speaker.words.toLocaleString()}</TableCell>
                <TableCell className="px-4 py-1 text-right">
                  {speaker.staff ? null : (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={disabled}
                      aria-label={`Add ${speaker.name}'s call`}
                      onClick={() => onAdd(speaker)}
                    >
                      Add call
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/** One call: its meeting, its start and end, and the lines at each end of that range. */
function CallFields({
  control,
  index,
  note,
  recordingId,
  reviewToken,
  meetings,
  disabled,
  onEdit,
  onRemove,
}: {
  control: Control<CallsForm>;
  index: number;
  note: string;
  recordingId: Id<"callRecordings">;
  /** From the dialog's own load: preview and save must work on what it showed. */
  reviewToken: string;
  meetings: Meeting[];
  /** While the split is being saved: what is on screen is what was sent. */
  disabled: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const id = useId();
  const loadPreview = useAction(api.fathom.review.preview);
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<{ startMs: number; endMs: number; lines: Preview }>();
  const startMs = parseClock(useWatch({ control, name: `calls.${index}.start` }) ?? "");
  const endMs = parseClock(useWatch({ control, name: `calls.${index}.end` }) ?? "");
  const name = `Call ${index + 1}`;

  async function check() {
    if (startMs === null || endMs === null) return;
    setChecking(true);
    try {
      setPreview({ startMs, endMs, lines: await loadPreview({ recordingId, startMs, endMs, reviewToken }) });
    } catch (error) {
      toast.error(getErrorMessage(error, "Couldn't load these lines."));
    } finally {
      setChecking(false);
    }
  }

  return (
    <div role="group" aria-label={name} className="flex flex-col gap-2.5 border-b px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold">{name}</p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Remove ${name.toLowerCase()}`}
          disabled={disabled}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
      <Controller
        control={control}
        name={`calls.${index}.meetingId`}
        render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid || undefined} className="gap-1.5 data-[invalid=true]:text-foreground">
            <MeetingSelect
              value={field.value}
              onChange={(value) => {
                field.onChange(value);
                onEdit();
              }}
              meetings={meetings}
              label={`${name}'s meeting`}
              invalid={fieldState.invalid}
              disabled={disabled}
            />
            <FieldError className={FIELD_ERROR} errors={[fieldState.error]} />
          </Field>
        )}
      />
      <div className="grid grid-cols-2 items-start gap-3 @md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        {(["start", "end"] as const).map((edge) => (
          <Controller
            key={edge}
            control={control}
            name={`calls.${index}.${edge}`}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid || undefined} className="gap-1.5 data-[invalid=true]:text-foreground">
                <FieldLabel htmlFor={`${id}-${edge}`} className="text-[13px] font-normal text-muted-foreground">
                  {edge === "start" ? "Starts at" : "Ends at"}
                </FieldLabel>
                <Input
                  {...field}
                  id={`${id}-${edge}`}
                  onChange={(event) => {
                    field.onChange(event);
                    onEdit();
                  }}
                  placeholder="0:00:00"
                  autoComplete="off"
                  readOnly={disabled}
                  aria-invalid={fieldState.invalid || undefined}
                  className={CLOCK}
                />
                <FieldError className={FIELD_ERROR} errors={[fieldState.error]} />
              </Field>
            )}
          />
        ))}
        <Button
          type="button"
          variant="outline"
          className="col-span-2 justify-self-start @md:col-span-1 @md:mt-[26px]"
          aria-label={`Check ${name.toLowerCase()}'s first and last lines`}
          disabled={checking || disabled || startMs === null || endMs === null || startMs > endMs}
          onClick={() => void check()}
        >
          {checking ? <Spinner data-icon="inline-start" /> : null}
          Check
        </Button>
      </div>
      <p className="text-[13px] leading-[1.45] text-muted-foreground">{note}</p>
      {/* Only for the times it was read for: an edit hides it until the next check. */}
      {preview && preview.startMs === startMs && preview.endMs === endMs ? <PreviewLines lines={preview.lines} /> : null}
    </div>
  );
}

function PreviewLines({ lines }: { lines: Preview }) {
  if (lines.lineCount === 0)
    return (
      <p role="status" className="text-[13px] text-warning-ink">
        No one speaks between these times.
      </p>
    );
  return (
    <div role="status" className="flex flex-col gap-2 rounded-lg bg-muted/50 px-3 py-2.5">
      <p className="text-[13px] text-muted-foreground">
        Speaking between these times:{" "}
        <span translate="no">
          {lines.speakers.map((speaker) => `${speaker.name} (${plural(speaker.words, "word")})`).join(", ")}
        </span>
        . Anyone else&apos;s call should not be in here.
      </p>
      <PreviewGroup label={lines.last.length ? "First lines" : "All lines"} lines={lines.first} />
      {lines.last.length ? <PreviewGroup label="Last lines" lines={lines.last} /> : null}
    </div>
  );
}

function PreviewGroup({ label, lines }: { label: string; lines: Preview["first"] }) {
  return (
    <div>
      <p className={cn(LABEL, "mb-1")}>{label}</p>
      <ul className="flex flex-col gap-1 text-[13px] leading-[1.45]">
        {lines.map((line, index) => (
          <li key={index} className="break-words">
            <span className="font-condensed text-[14px] text-muted-foreground tabular-nums">{line.at}</span>{" "}
            <span className="font-medium" translate="no">
              {line.speaker}:
            </span>{" "}
            {line.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function MeetingSelect({
  value,
  onChange,
  meetings,
  label,
  invalid,
  disabled,
}: {
  value: string;
  onChange: (meetingId: string) => void;
  meetings: Meeting[];
  label: string;
  invalid?: boolean;
  disabled?: boolean;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label} aria-invalid={invalid || undefined} className="w-full">
        <SelectValue placeholder="Choose a meeting" />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {meetings.map((meeting) => (
            <SelectItem key={meeting.meetingId} value={meeting.meetingId}>
              {meeting.label} · {dayTimeFormat.format(meeting.scheduledAt)}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/** Says when there are no meetings to choose, or only some. */
function MeetingsNote({ meetings, capped }: { meetings: Meeting[] | undefined; capped: boolean }) {
  if (meetings?.length !== 0 && !capped) return null;
  return (
    <p className="text-[13px] text-muted-foreground">
      {capped
        ? "Showing the most recent meetings in this period. The list is partial."
        : "No meetings within 30 days of this recording."}
    </p>
  );
}
