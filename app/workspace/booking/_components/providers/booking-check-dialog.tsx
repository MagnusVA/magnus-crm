"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAction, useConvex, useQuery } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { Controller, useForm } from "react-hook-form";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { LABEL } from "@/app/workspace/team/_components/team-ui";
import { getErrorMessage } from "@/lib/errors";
import HeldBookingReview from "./held-booking-review";

const TRANSFER = ["transfer"] as const;
const CANCELED_ORIGINAL = ["cancel"] as const;

type Check = FunctionReturnType<typeof api.calvana.bookingCheck.lookup>;
type Target = { id: string; run: number };
type Plan = NonNullable<Check["recovery"]>;
type Person = NonNullable<Check["person"]>;
type Cancellation = NonNullable<Check["cancellation"]>;
type CanceledBeforeImport = NonNullable<Check["history"]["canceledBeforeImport"]>;
type Reconciliation = NonNullable<Check["reconciliation"]>;
type Reconciled = NonNullable<Check["history"]["reconciled"]>;
type Retirement = NonNullable<Check["retirement"]>;
type RetiredImport = NonNullable<Check["history"]["retiredImport"]>;
type InvitationAction = typeof api.calvana.legacyCalendly.checkSameTime;
type SameTimePair = FunctionArgs<InvitationAction>;
// Sent only to confirm a proposal on a Slack-qualified deal.
type QualifiedConsent = { version: "qualified-v1"; expiresAt: number };
type JoinedConsent = NonNullable<Reconciliation["joinedConsent"]>;
type JoinedTimes = NonNullable<Reconciliation["joined"]>;
const JOINED_KEYS = [
  "originalAt", "middleAt", "finalAt", "firstMovedAt", "secondMovedAt",
  "middleJoinedAt", "hostJoinedAt", "prospectJoinedAt", "recordedAt",
] as const satisfies readonly (keyof JoinedTimes)[];
const joinedComplete = (joined: Partial<JoinedTimes> | undefined): joined is JoinedTimes =>
  !!joined && JOINED_KEYS.every((key) => Number.isFinite(joined[key]));
// What one confirmed import or cancellation review returned. Once set, the
// comparison it was based on is no longer shown; only a fresh check can offer
// another attempt.
type Outcome =
  | { kind: "imported"; meetingId?: Id<"meetings"> }
  | { kind: "declined"; issue: string }
  | { kind: "unconfirmed"; detail: string }
  | { kind: "reviewed" }
  | { kind: "reviewDeclined"; issue?: string }
  | { kind: "reviewUnconfirmed"; detail: string }
  | { kind: "reconciled" }
  | { kind: "reconcileDeclined"; issue?: string }
  | { kind: "reconcileUnconfirmed"; detail: string }
  | { kind: "retired" }
  | { kind: "retireDeclined"; issue?: string }
  | { kind: "retireUnconfirmed"; detail: string };

const schema = z.object({
  id: z.string().trim()
    .min(1, "Enter a booking ID.")
    .regex(/^bkg_[A-Za-z0-9_-]{1,128}$/, "Enter the booking ID that starts with bkg_."),
});

function when(at: number | undefined, zone: string, seconds = false) {
  return at ? new Intl.DateTimeFormat("en-US", {
    timeZone: zone, dateStyle: "medium", timeStyle: seconds ? "medium" : "short",
  }).format(at) : "Time unavailable";
}

const words = (value: string | undefined) => value?.replaceAll("_", " ");
// A revision of -1 means no event carried it.
const revision = (value: number | undefined) =>
  value === undefined ? "unknown" : value < 0 ? "no event" : `revision ${value}`;
const receiptType = (type: string) => type === "booking.snapshot" ? "Schedule copy" : type;
const SAME = "Contact details, deal owner and credit stay the same. Nothing will be sent to Calvana.";
const MOVE_SAME = "Each replacement records its phone closer. Existing credit and contact details stay the same. No DM credit will be added. Nothing will be sent to Calvana.";
const JOINED_SAME = "The deal stays open with the same owner and closer. The original answers and booking credit stay intact. Each replacement gets closer credit only. Magnus adds no acquisition credit and sends nothing to Calvana.";
const HANDOFF = "The new host takes the call in Calvana. The deal owner stays the same. The call stays in admin review in Magnus until an authorized handoff.";
const effectPlan = (effect: Reconciliation["effect"]) => effect === "cancel"
  ? "Magnus will mark this call canceled, close the deal as lost and update the person’s activity history."
  : effect === "cancelOnly"
    ? "Magnus will cancel only this call. The other call stays scheduled and the deal stays open."
    : effect === "move"
      ? "Magnus will mark each earlier slot as moved and add the replacement on the same deal. The deal stays open."
      : effect === "moveAttendance"
        ? "Magnus will mark the first two slots as moved and save Calvana’s attendance for the final call. The closer still needs to record the result."
        : "Magnus will save Calvana’s attendance evidence. The closer still needs to record the result.";
const effectDone = (effect: Reconciled["effect"]) => effect === "cancel"
  ? "Call canceled · deal closed as lost"
  : effect === "cancelOnly"
    ? "Call canceled · other call kept · deal stayed open"
    : effect === "move"
      ? "Call moved · deal stayed open"
      : effect === "moveAttendance"
        ? "Call moved twice · Calvana attendance saved · deal stayed open · no CRM result added"
        : "Calvana attendance saved · no CRM result added";
// One move is the call time; two are labeled in order.
const moveLabel = (index: number, count: number) =>
  count === 1 ? "Call time" : ["First move", "Second move"][index] ?? `Move ${index + 1}`;

// Mounted while open. The ID, the answer and any request still in flight
// belong to this instance and are discarded when it closes.
export default function BookingCheckDialog({ zone, close, id, receiptId, trigger }: {
  zone: string;
  close: () => void;
  // A booking ID from a list row. Without one, the dialog asks for an exact ID.
  id?: string;
  receiptId?: Id<"calvanaReceipts">;
  trigger: React.RefObject<HTMLElement | null>;
}) {
  const [target, setTarget] = useState<Target | null>(id ? { id, run: 0 } : null);
  // True while an import is being written. The dialog can't close and no new
  // check can start until Magnus answers.
  const [busy, setBusy] = useState(false);
  const check = (next: string) => {
    if (!busy) setTarget((prev) => ({ id: next, run: (prev?.run ?? 0) + 1 }));
  };
  const hold = (event: Event) => { if (busy) event.preventDefault(); };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent
        showCloseButton={!busy}
        onEscapeKeyDown={hold}
        onInteractOutside={hold}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
        className="ph-no-capture max-h-[90dvh] max-w-[calc(100%-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl"
      >
        <DialogHeader className="pr-5">
          <DialogTitle>{id ? "Compare with Calvana" : "Check a Calvana booking"}</DialogTitle>
          <DialogDescription>
            Compare the invitation with Magnus. Nothing changes until you confirm. Times in {zone}.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 content-start gap-4 overflow-y-auto pr-1 text-sm wrap-anywhere">
          {id ? (
            <p className="text-[13px] text-muted-foreground">Booking ID · <span className="font-mono text-foreground">{id}</span></p>
          ) : <IdForm check={check} clear={() => { if (!busy) setTarget(null); }} zone={zone} busy={busy} />}
          {target && (
            <Result key={`${target.id}:${target.run}`} id={target.id} zone={zone} receiptId={receiptId}
              retry={() => check(target.id)} busy={busy} lock={setBusy} />
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={close} disabled={busy}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function IdForm({ check, clear, zone, busy }: {
  check: (id: string) => void; clear: () => void; zone: string; busy: boolean;
}) {
  const latest = useQuery(api.calvana.bookingCheck.latest, {});
  const form = useForm({ resolver: standardSchemaResolver(schema), defaultValues: { id: "" } });
  return (
    <div className="grid gap-2">
      <form className="flex flex-wrap items-start gap-2" noValidate onChange={clear}
        onSubmit={form.handleSubmit(({ id }) => check(id))}>
        <Controller name="id" control={form.control} render={({ field, fieldState }) => (
          <Field data-invalid={fieldState.invalid} className="min-w-0 flex-1 basis-56">
            <FieldLabel htmlFor="booking-check-id" className="sr-only">Booking ID</FieldLabel>
            <Input {...field} id="booking-check-id" placeholder="bkg_…" aria-invalid={fieldState.invalid}
              autoComplete="off" spellCheck={false} autoCapitalize="none" className="font-mono" disabled={busy} />
            {fieldState.error && <FieldError errors={[fieldState.error]} />}
          </Field>
        )} />
        <Button type="submit" variant="outline" disabled={busy}>Check</Button>
      </form>
      {latest?.incomplete ? (
        <p role="status" className="text-[13px] text-muted-foreground">
          Magnus couldn’t check all recent bookings. Enter the exact Calvana booking ID above.
        </p>
      ) : latest && (
        <div className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
          <Button type="button" variant="link" size="sm" className="h-auto px-0" disabled={busy}
            onClick={() => {
              form.setValue("id", latest.id, { shouldValidate: false });
              form.clearErrors();
              check(latest.id);
            }}>
            Check latest booking
          </Button>
          <span>Received {when(latest.receivedAt, zone)}</span>
        </div>
      )}
    </div>
  );
}

function Result({ id, zone, receiptId, retry, busy, lock }: {
  receiptId?: Id<"calvanaReceipts">;
  id: string; zone: string; retry: () => void; busy: boolean; lock: (busy: boolean) => void;
}) {
  const lookup = useAction(api.calvana.bookingCheck.lookup);
  const convex = useConvex();
  const [info, setInfo] = useState<Check>();
  const [error, setError] = useState("");
  // Changes already applied to the linked call, read from Magnus when Calvana can't be reached.
  const [saved, setSaved] = useState<Reconciled | null>(null);
  // An earlier import proposal already marked resolved, read from Magnus when Calvana can't be reached.
  const [retired, setRetired] = useState<RetiredImport | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => active ? lookup({
      id, reviewOriginals: true, reviewRouteGaps: true, reviewLegacyCancellation: true,
      reviewTrackedOriginals: true, reviewElapsedOriginals: true, reviewCancellations: true, reviewLinkedHistory: true,
      reviewLinkedChanges: true, reviewLinkedMoves: true, reviewLinkedCancellations: true, reviewLinkedContactAnswers: true,
      reviewHeldImport: true, reviewQualifiedImport: "qualified-v1" as const, reviewJoinedMoves: "joined-v1" as const,
      reviewReceiptId: receiptId,
    }) : undefined).then((value) => {
      if (active && value) setInfo(value);
    }, (e) => {
      if (active) setError(getErrorMessage(e, "Couldn’t check this booking. Check the Calvana connection and try again."));
    });
    return () => { active = false; };
  }, [id, lookup, receiptId]);
  useEffect(() => {
    if (!error) return;
    let active = true;
    convex.query(api.calvana.bookingCheck.linkedResult, {
      id, reviewLinkedMoves: true, reviewLinkedCancellations: true, reviewJoinedMoves: "joined-v1" as const,
    }).then((value) => {
      if (active) setSaved(value ?? null);
    }, () => undefined);
    // Read separately so either readback can show when the other fails.
    convex.query(api.calvana.bookingCheck.retiredImportResult, { id }).then((value) => {
      if (active) setRetired(value ?? null);
    }, () => undefined);
    return () => { active = false; };
  }, [convex, error, id]);

  if (error) return (
    <>
      <div role="alert" className="grid justify-items-start gap-2">
        <p>{error}</p>
        <Button variant="outline" size="sm" onClick={retry}>Try again</Button>
      </div>
      {saved && <ReconciledReadback reconciled={saved} zone={zone} />}
      {retired && <RetiredImportReadback retired={retired} zone={zone} />}
    </>
  );
  if (!info) return <p role="status" className="flex items-center gap-2"><Spinner /> Checking Calvana and Magnus…</p>;
  return <Evidence info={info} zone={zone} retry={retry} busy={busy} lock={lock} />;
}

function Evidence({ info, zone, retry, busy, lock }: {
  info: Check; zone: string; retry: () => void; busy: boolean; lock: (busy: boolean) => void;
}) {
  const { current: now, person, linked, history, cancellation } = info;
  const canceled = history.canceledBeforeImport;
  // A booking canceled before import never offers an import or import prompts.
  const canceledFirst = Boolean(cancellation || canceled);
  const recovery = canceledFirst ? undefined : info.recovery;
  const apply = useAction(api.calvana.bookingCheck.applyReviewed);
  const acknowledge = useAction(api.calvana.bookingCheck.acknowledgeCancellation);
  const reconcile = useAction(api.calvana.bookingCheck.reconcileLinked);
  // Only a linked call can take the reviewed Calvana changes.
  const reconciliation = linked ? info.reconciliation : undefined;
  const retireImport = useAction(api.calvana.bookingCheck.retireImport);
  // Only a linked call can resolve an earlier import proposal for the same booking.
  const retirement = linked ? info.retirement : undefined;
  const [outcome, setOutcome] = useState<Outcome>();
  const sameTimePair = calendlyPair(info);
  // A linked call with a held host change and no other action can take a reviewed transfer.
  const transfer = !!linked && !canceledFirst && !recovery && !reconciliation && !retirement && !history.truncated &&
    !!history.receipts?.some((receipt) => receipt.type === "booking.host_changed" && receipt.state === "held");
  // The provider ID can identify a canceled invitation even when the
  // contact conflict prevented Magnus from creating a meeting.
  const originals = history.receipts?.filter(r => r.type === "booking.created") ?? [];
  const canceledOriginal = !linked && !canceledFirst && !recovery && !history.truncated && !history.eventCheck &&
    now.status === "cancelled" && originals.length === 1 && originals[0].state === "held" &&
    history.receipts?.some(r => r.type === "booking.cancelled" && r.state === "pending") ? originals[0] : undefined;
  // One attempt per comparison. A second import or review needs a fresh check and key.
  const sent = useRef(false);

  const run = async (key: string) => {
    if (sent.current) return;
    sent.current = true;
    lock(true);
    try {
      const result = await apply({ id: info.id, key });
      setOutcome(result.imported
        ? { kind: "imported", meetingId: result.meetingId }
        : { kind: "declined", issue: result.issue || "Magnus didn’t import this booking." });
    } catch (error) {
      setOutcome({ kind: "unconfirmed", detail: error instanceof ConvexError ? getErrorMessage(error, "") : "" });
    } finally {
      lock(false);
    }
  };

  // Marks the cancellation reviewed. It never imports the booking.
  const markReviewed = async (key: string) => {
    if (sent.current) return;
    sent.current = true;
    lock(true);
    try {
      const result = await acknowledge({ id: info.id, key });
      setOutcome(result.reviewed
        ? { kind: "reviewed" }
        : { kind: "reviewDeclined", issue: result.issue });
    } catch (error) {
      setOutcome({ kind: "reviewUnconfirmed", detail: error instanceof ConvexError ? getErrorMessage(error, "") : "" });
    } finally {
      lock(false);
    }
  };

  // Applies the reviewed Calvana changes to the linked call. It never imports.
  const applyChanges = async (key: string, joinedConsent?: JoinedConsent) => {
    if (sent.current) return;
    sent.current = true;
    lock(true);
    try {
      const result = await reconcile(joinedConsent ? { id: info.id, key, joinedConsent } : { id: info.id, key });
      setOutcome(result.applied
        ? { kind: "reconciled" }
        : { kind: "reconcileDeclined", issue: result.issue });
    } catch (error) {
      setOutcome({ kind: "reconcileUnconfirmed", detail: error instanceof ConvexError ? getErrorMessage(error, "") : "" });
    } finally {
      lock(false);
    }
  };

  // Marks only the earlier import proposal resolved. It never changes the call.
  const resolveProposal = async (key: string, qualifiedConsent?: QualifiedConsent) => {
    if (sent.current) return;
    sent.current = true;
    lock(true);
    try {
      const result = await retireImport(qualifiedConsent ? { id: info.id, key, qualifiedConsent } : { id: info.id, key });
      setOutcome(result.applied
        ? { kind: "retired" }
        : { kind: "retireDeclined", issue: result.issue });
    } catch (error) {
      setOutcome({ kind: "retireUnconfirmed", detail: error instanceof ConvexError ? getErrorMessage(error, "") : "" });
    } finally {
      lock(false);
    }
  };

  if (outcome) return <Attempt outcome={outcome} id={info.id} name={person?.name} retry={retry} />;

  return (
    <>
      {info.warnings.length > 0 && (
        <ul className="grid gap-1 rounded-lg border border-warning-ink/30 p-3 text-[13px] text-warning-ink">
          {info.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
        </ul>
      )}

      <section className="grid gap-1.5" aria-labelledby="booking-check-calvana">
        <h3 id="booking-check-calvana" className={LABEL}>In Calvana now</h3>
        <p className="font-semibold">{now.name || "Name unavailable"}</p>
        <p className="text-muted-foreground">
          {[now.email, now.phone, now.instagram && `Instagram @${now.instagram}`].filter(Boolean).join(" · ") || "No contact details on this booking"}
        </p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
          <dt>Call time</dt><dd>{when(now.at, zone)} · {words(now.status) ?? "Status unavailable"}</dd>
          <dt>Attendance</dt><dd>{words(now.attendance) || "No evidence reported"}</dd>
          <dt>Calvana host</dt><dd>{now.host || "Unavailable"}</dd>
          <dt>Magnus closer</dt><dd>{now.closer || <span className="text-warning-ink">No closer mapped</span>}</dd>
          <dt>Program</dt><dd>{now.program || "No program mapped"}</dd>
          <dt>Calendar</dt><dd>{now.calendar || "Unavailable"}</dd>
          <dt>Form</dt><dd>{now.form || "No form recorded"}</dd>
          {now.bookedAt ? <><dt>Booked on</dt><dd>{when(now.bookedAt, zone)}</dd></> : null}
        </dl>
      </section>

      <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-record">
        <h3 id="booking-check-record" className={LABEL}>What Magnus received</h3>
        <p>{history.origin}</p>
        {history.origin === "Event log" && (
          <p className="text-[13px] text-muted-foreground">Magnus saw this booking in Calvana’s event log. Its original delivery method is unknown.</p>
        )}
        <p className="text-muted-foreground">
          {history.applied} applied · {history.pending} pending · {history.held} held
          {history.receipts?.some((receipt) => receipt.state === "ignored") &&
            ` · ${history.receipts.filter((receipt) => receipt.state === "ignored").length} ignored`}
        </p>
        {Math.max(history.observedRevision ?? -1, history.appliedRevision ?? -1) >= 0 && (
          <p className="text-[13px] text-muted-foreground">
            Latest received {revision(history.observedRevision)} · {history.appliedRevision === -1
              ? "No events applied" : `Latest applied ${revision(history.appliedRevision)}`}
          </p>
        )}
        {history.eventCheck && (
          <div className={`grid gap-1 rounded-lg p-3 text-[13px] leading-5 ${history.eventCheck.verified
            ? "bg-muted/60" : "border border-warning-ink/30 text-warning-ink"}`}>
            <p className="font-medium">Booking history</p>
            <p>{history.eventCheck.message}</p>
            {history.eventCheck.changes.length > 0 && (
              <ul className="list-disc pl-4">
                {history.eventCheck.changes.map((change, i) => <li key={i}>{change}</li>)}
              </ul>
            )}
            {history.eventCheck.verified && (
              <p className="text-muted-foreground">
                Calvana can omit events from its log.{canceledFirst ? "" : recovery?.original
                  ? " The call stays on hold until you confirm the import below."
                  : " This check leaves the call on hold."}
              </p>
            )}
          </div>
        )}
        {history.truncated && (
          <p className="text-[13px] text-warning-ink">Magnus couldn’t verify all the receipts for this booking. This history is incomplete.</p>
        )}
        {history.receipts && history.receipts.length > 0 && (
          <details className="text-[13px]">
            <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              Receipts ({history.receipts.length}{history.truncated ? ", incomplete" : ""})
            </summary>
            <ol className="mt-1.5 grid gap-1">
              {history.receipts.map((receipt) => (
                <li key={receipt.id} className="rounded-md bg-muted/60 px-2.5 py-1.5">
                  <span className="block font-mono break-all">{receipt.id}</span>
                  <span className="text-muted-foreground">
                    {receiptType(receipt.type)} · {revision(receipt.revision)} · {words(receipt.state)}
                    {receipt.delivery && ` · ${receipt.delivery}`}
                  </span>
                  {receipt.coveredBy && (
                    <span className="block text-muted-foreground">
                      Covered by <span className="font-mono break-all">{receipt.coveredBy}</span>
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </details>
        )}
        {history.reasons?.map((reason) => (
          <p className="text-warning-ink" key={reason}>{reason}</p>
        ))}
        {history.original && (
          <div className="rounded-lg bg-muted/60 p-3 text-[13px] leading-5">
            <p className="font-medium">Earlier proposal</p>
            <p>
              {when(history.original.at, zone)} · Host {history.original.host || "unavailable"} → Closer {history.original.closer || "unrecorded"} · {history.original.program || "Program unrecorded"}
            </p>
            <p className="text-muted-foreground">From an earlier review proposal. It may differ from the original booking.</p>
          </div>
        )}
      </section>

      <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-crm">
        <h3 id="booking-check-crm" className={LABEL}>In Magnus</h3>
        {linked ? (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
            <dt>Linked call</dt>
            <dd>
              <Link className="underline underline-offset-2" href={`/workspace/pipeline/meetings/${linked.id}`}>
                {when(linked.at, zone)} · {words(linked.status)}
              </Link>
              {!linked.sameSlot && <span className="block text-warning-ink">Invitation details differ from Calvana</span>}
            </dd>
            <dt>Closer</dt><dd>{linked.closer || "No closer"}</dd>
            <dt>Program</dt><dd>{linked.program || "No program"}</dd>
            <dt>Deal</dt><dd>{[linked.stage, linked.outcome].map(words).filter(Boolean).join(" · ")}</dd>
            <dt>Credit</dt><dd>{linked.acquisition}</dd>
            {linked.needsOutcome && (
              <><dt>Result</dt><dd>Not recorded · in the assigned closer’s queue</dd></>
            )}
            {linked.original && (
              <>
                <dt>Original call</dt>
                <dd>
                  <Link className="underline underline-offset-2" href={`/workspace/pipeline/meetings/${linked.original.id}`}>
                    {when(linked.original.at, zone)} · {words(linked.original.status)}
                  </Link>
                  <p>{linked.original.closer || "No closer"} · {linked.original.program || "No program"}</p>
                  <p>{linked.original.acquisition}</p>
                </dd>
              </>
            )}
          </dl>
        ) : canceledFirst ? (
          <p className="text-muted-foreground">No linked call in Magnus.</p>
        ) : (
          <p>Magnus couldn’t verify a linked call. Check the person’s deals and other calls before importing.</p>
        )}
        {info.previous && (
          <div className="rounded-lg border p-2.5 text-[13px]">
            <p className="font-medium">Another call for this Calvana prospect</p>
            <Link className="underline underline-offset-2" href={`/workspace/pipeline/meetings/${info.previous.id}`}>
              {when(info.previous.at, zone)} · {words(info.previous.status)}
            </Link>
            <p>Deal · {[info.previous.stage, info.previous.outcome].map(words).filter(Boolean).join(" · ")}</p>
          </div>
        )}
      </section>

      <section className="grid gap-1.5 border-t pt-3" inert={busy} aria-labelledby="booking-check-person">
        <h3 id="booking-check-person" className={LABEL}>Person in Magnus</h3>
        {person ? (
          <>
            <p className="font-medium">{person.name || (recovery && now.instagram ? "@" + now.instagram : "Name unavailable")}</p>
            {(person.email || person.phone) && <p className="text-muted-foreground">{[person.email, person.phone].filter(Boolean).join(" · ")}</p>}
            <p className="text-[13px]">Matched by {person.via}</p>
            {person.evidence.length > 0 && (
              <ul className="list-disc pl-5 text-[13px] text-muted-foreground">
                {person.evidence.map((item, i) => <li key={i}>{item}</li>)}
              </ul>
            )}
            {!person.deals.length && <p className="text-muted-foreground">No recent deals found.</p>}
            <ul className="grid gap-2">
              {person.deals.map((deal) => (
                <li key={deal.id} className="rounded-lg border p-2.5">
                  <Link className="font-medium underline underline-offset-2"
                    href={`/workspace/leads-customers/${person.id}?opportunityId=${deal.id}`}>
                    {[deal.stage, deal.outcome].map(words).filter(Boolean).join(" · ")}
                  </Link>
                  <p className="text-[13px] text-muted-foreground">
                    {words(deal.source)} · Created {when(deal.createdAt, zone)}{deal.lostAt ? ` · Lost ${when(deal.lostAt, zone)}` : ""}{deal.closer ? ` · ${deal.closer}` : ""}
                  </p>
                  {deal.calls.map((call) => (
                    <Fragment key={call.id}>
                      <Link className="block text-[13px] underline underline-offset-2"
                        href={`/workspace/pipeline/meetings/${call.id}`}>
                        {call.provider === "calvana" ? "Calvana" : call.provider === "calendly" ? "Calendly" : call.provider} · {when(call.at, zone)} · {words(call.status)}
                        {call.canceledAt ? ` · Canceled ${when(call.canceledAt, zone)}` : ""}
                        {call.id === linked?.id ? " · Linked" : call.sameTime ? " · Same time" : ""}
                      </Link>
                      {sameTimePair?.earlierId === call.id && (
                        <CalendlyInvitationCheck
                          key={JSON.stringify(sameTimePair)}
                          pair={sameTimePair} zone={zone} />
                      )}
                    </Fragment>
                  ))}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>Magnus couldn’t identify one person with confidence.{canceledFirst ? "" : " Check the contact details and existing deals before importing."}</p>
        )}
      </section>

      {canceled && <CanceledReadback canceled={canceled} zone={zone} />}
      {history.reconciled && <ReconciledReadback reconciled={history.reconciled} zone={zone} />}
      {history.retiredImport && <RetiredImportReadback retired={history.retiredImport} zone={zone} />}

      {reconciliation ? (
        <LinkedChanges info={info} plan={reconciliation} zone={zone} busy={busy} run={applyChanges} retry={retry} />
      ) : linked && info.reconciliationIssue ? (
        <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-changes">
          <h3 id="booking-check-changes" className={LABEL}>Changes to this call</h3>
          <p className="text-warning-ink">{info.reconciliationIssue}</p>
        </section>
      ) : null}

      {retirement && (
        <ImportRetirement key={retirement.key} info={info} plan={retirement} zone={zone} busy={busy} run={resolveProposal} />
      )}

      {cancellation ? (
        <CancellationReview info={info} cancellation={cancellation} zone={zone} busy={busy} run={markReviewed} />
      ) : canceledFirst ? null : recovery && person ? (
        <ImportPlan info={info} plan={recovery} person={person} zone={zone} busy={busy} run={run} />
      ) : info.recoveryIssue ? (
        <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-import">
          <h3 id="booking-check-import" className={LABEL}>Import</h3>
          <p className="text-muted-foreground">{info.recoveryIssue}</p>
        </section>
      ) : null}

      {transfer && <HeldBookingReview key={info.checkedAt} bookingId={info.id} kinds={TRANSFER} zone={zone} onBusy={lock} />}
      {canceledOriginal && <HeldBookingReview key={info.checkedAt} bookingId={info.id} receiptId={canceledOriginal.id}
        kinds={CANCELED_ORIGINAL} zone={zone} onBusy={lock} />}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
        <span>Checked {when(info.checkedAt, zone)} · <span className="font-mono">{info.id}</span></span>
        <Button variant="outline" size="sm" onClick={retry} disabled={busy}>Check again</Button>
      </div>
    </>
  );
}

// The visible list can rule out a pair. The server separately checks
// uniqueness across the person's schedule before reading Calendly.
function calendlyPair({ id, current, person, linked, history }: Check): SameTimePair | undefined {
  if (!person || !linked?.sameSlot || linked.status !== "scheduled" || current.status !== "scheduled" ||
      history.held || history.pending || history.truncated) return;
  const calls = person.deals.flatMap(deal => deal.calls);
  const sameTime = calls.filter(c => c.sameTime && c.status === "scheduled" && c.at === linked.at);
  const other = sameTime.find(c => c.id !== linked.id);
  if (sameTime.length !== 2 || !sameTime.some(c => c.id === linked.id) ||
      other?.provider !== "calendly" || other.canceledAt ||
      person.deals.some(d => d.calls.some(c => c.id === linked.id) && d.calls.some(c => c.id === other.id))) return;
  return { id, meetingId: linked.id, earlierId: other.id, leadId: person.id, at: other.at };
}

const invitationStatus = {
  active: "Calendly shows this invitation as active.",
  canceled: "Calendly shows this invitation as canceled.",
  rescheduled: "Calendly shows this invitation as rescheduled.",
  unverified: "Magnus couldn’t verify the Calendly invitation.",
};

type InvitationReason = Extract<FunctionReturnType<InvitationAction>, { status: "unverified" }>["reason"];

const invitationReason = {
  selection: "Refresh Check booking to see whether Magnus can still match these two scheduled calls.",
  calvana: "Magnus couldn’t verify the original Calvana booking and its updates. Check the booking history.",
  command: "A change to the Calvana booking is still unresolved. Check again after it settles.",
  contact: "Magnus needs a usable email on this person’s profile to check the invitation.",
  grant: "Check the Calendly connection in Booking, then try again.",
  record: "Check the earlier meeting, its deal and its assigned closer for a move or conflicting records.",
  fact: "Magnus has a cancellation or attendance update for the earlier Calendly event. Check its history.",
  receiptMissing: "Magnus couldn’t find the original Calendly delivery for this call.",
  bodyMissing: "Magnus couldn’t find the original invitation details for the Calendly delivery.",
  invitation: "Magnus couldn’t match the saved Calendly invitation to the original booking records.",
  related: "Another call in this person’s history could be a replacement. Check the other calls.",
  pendingLimit: "Magnus reached the read limit while checking outstanding Calendly updates.",
  pendingIncomplete: "Magnus couldn’t verify all outstanding Calendly invitations for possible replacements.",
  pendingConflict: "An outstanding Calendly update may refer to this invitation.",
  latest: "Magnus couldn’t confirm the most recent Calendly delivery.",
  host: "Check the earlier closer’s Calendly account and team membership.",
  hostOriginal: "The original Calendly invitation doesn’t identify a single host.",
  hostConflict: "The host on the invitation conflicts with a saved account or deal. Check the earlier call’s host.",
  hostAmbiguous: "More than one team record matches the earlier Calendly host.",
  limit: "Magnus reached a read limit while checking the earlier call’s history.",
  listing: "Calendly’s event list was incomplete or in an unexpected format.",
  event: "Magnus couldn’t read the event details Calendly returned.",
  invitee: "Magnus couldn’t read the invitee details Calendly returned.",
  access: "Calendly denied access. Check the Calendly connection in Booking.",
  quota: "Calendly’s request allowance is low. Try again later.",
  missing: "Calendly couldn’t find the exact event or invitation.",
  unavailable: "Magnus couldn’t complete the request to Calendly. Try again later.",
  notListed: "Calendly didn’t list this event as active or canceled at the scheduled time.",
  disagreement: "The invitation details didn’t agree across the records checked.",
  changed: "Booking records or the connection changed during the check. Try again.",
} satisfies Record<InvitationReason, string>;

function invitationReasonText(result: FunctionReturnType<InvitationAction>) {
  // During deploy the server may still return the previous status-only response.
  return result.status === "unverified" && Object.hasOwn(invitationReason, result.reason)
    ? invitationReason[result.reason] : null;
}

function CalendlyInvitationCheck({ pair, zone }: { pair: SameTimePair; zone: string }) {
  const check = useAction(api.calvana.legacyCalendly.checkSameTime);
  const [result, setResult] = useState<FunctionReturnType<InvitationAction> | "checking" | "failed">();
  const pending = useRef(false);
  useEffect(() => () => { pending.current = false; }, []);

  const run = async () => {
    if (pending.current) return;
    pending.current = true;
    setResult("checking");
    try {
      const response = await check(pair);
      if (pending.current) setResult(response);
    } catch {
      if (pending.current) setResult("failed");
    } finally {
      pending.current = false;
    }
  };

  const checking = result === "checking";
  const reason = typeof result === "object" ? invitationReasonText(result) : null;
  return (
    <div className="mt-1 grid justify-items-start gap-1 text-[13px]">
      <Button type="button" variant="outline" size="sm" disabled={checking} aria-busy={checking} onClick={run}>
        {checking && <Spinner />}
        {checking ? "Checking Calendly…" : "Check Calendly invitation"}
      </Button>
      <p role="status" className="text-muted-foreground empty:hidden">
        {typeof result === "object" ? (
          <>
            {invitationStatus[result.status]}
            {reason && <> {reason}</>}
            {" "}Checked {when(result.checkedAt, zone)}.
          </>
        ) : result === "failed" ? "Magnus couldn’t check Calendly. Try again." : null}
      </p>
    </div>
  );
}

// What a confirmed import will do, then a second step to confirm it.
function ImportPlan({ info, plan, person, zone, busy, run }: {
  info: Check; plan: Plan; person: Person; zone: string; busy: boolean; run: (key: string) => void;
}) {
  const [review, setReview] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const displayName = person.name || (info.current.instagram ? "@" + info.current.instagram : "this person");
  const deal = plan.dealId ? person.deals.find((d) => d.id === plan.dealId) : undefined;
  const dealHref = plan.dealId && `/workspace/leads-customers/${person.id}?opportunityId=${plan.dealId}`;
  const prior = plan.prior;
  const priorHref = prior && `/workspace/leads-customers/${person.id}?opportunityId=${prior.dealId}`;
  const leadGen = plan.target === "new" ? plan.leadGen ?? [] : [];
  const original = plan.original;
  const notes = original?.assignmentNotes ?? [];

  useEffect(() => {
    if (review) prompt.current?.focus();
  }, [review]);

  return (
    <section className="grid gap-2 border-t pt-3" aria-labelledby="booking-check-import">
      <h3 id="booking-check-import" className={LABEL}>Import this call</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Person</dt>
        <dd>
          {busy ? displayName : <Link className="font-semibold underline underline-offset-2" href={`/workspace/leads-customers/${person.id}`}>{displayName}</Link>}
        </dd>
        <dt>Deal</dt>
        <dd>
          {plan.target === "new" ? "Create a new deal in Booked" : (
            <>
              Move{" "}
              {dealHref && !busy ? (
                <Link className="underline underline-offset-2" href={dealHref}>the deal qualified in Slack</Link>
              ) : "the deal qualified in Slack"}
              {" "}to Booked
              {deal && (
                <span className="block text-[13px] text-muted-foreground">
                  Now {[deal.stage, deal.outcome].map(words).filter(Boolean).join(" · ")} · Created {when(deal.createdAt, zone)}
                </span>
              )}
            </>
          )}
        </dd>
        {prior && (
          <>
            <dt>Earlier deal</dt>
            <dd>
              {priorHref && !busy ? (
                <Link className="underline underline-offset-2" href={priorHref}>Lost {when(prior.lostAt, zone)}</Link>
              ) : `Lost ${when(prior.lostAt, zone)}`}
              {prior.providerCanceledAt ? (
                <span className="block text-[13px] text-muted-foreground">
                  Calendly confirmed cancellation on {when(prior.providerCanceledAt, zone)}. The invitation wasn’t rescheduled.
                </span>
              ) : null}
              {prior.canceledAt ? (
                <span className="block text-[13px] text-muted-foreground">
                  {prior.providerCanceledAt ? "Recorded in Magnus" : "Canceled"} {when(prior.canceledAt, zone)}
                </span>
              ) : null}
            </dd>
          </>
        )}
        {leadGen.length > 0 && (
          <>
            <dt>Credit</dt>
            <dd>{leadGen.includes("capture") && leadGen.includes("respark") ? "Lead gen capture and respark"
              : leadGen.includes("capture") ? "Lead gen capture" : "Lead gen respark"}</dd>
          </>
        )}
        <dt>Call time</dt><dd>{when(info.current.at, zone)}</dd>
        <dt>Closer</dt><dd>{info.current.closer || <span className="text-warning-ink">No closer mapped</span>}</dd>
        <dt>Program</dt><dd>{info.current.program || "No program mapped"}</dd>
        {original && (
          <>
            <dt>Revisions to apply</dt><dd>{original.revisions.join(" → ")}</dd>
            {original.copies > 0 && (
              <><dt>Schedule copies</dt><dd>{original.copies} covered by this import</dd></>
            )}
          </>
        )}
      </dl>
      {plan.reopens && (
        <p className="font-medium">
          This booking returns {displayName} to Open. Magnus previously marked this person Unresponsive automatically.
        </p>
      )}
      {original && (original.currentAssignment || notes.length > 0) && (
        <div className="grid gap-1">
          {notes.length > 0 && (
            <ul className="grid list-disc gap-0.5 pl-5">
              {notes.map((note, i) => <li key={i}>{note}</li>)}
            </ul>
          )}
          <p className="font-medium">
            {original.currentAssignment && !notes.length && "Magnus couldn’t verify the full assignment at booking time. "}
            Confirming this import approves the closer and program shown above.
          </p>
        </div>
      )}
      {original?.elapsed && (
        <p>
          Calvana reports that both people joined and the call took place. Magnus will put it in the closer’s queue as Not recorded. The closer still needs to record the result.
        </p>
      )}
      <p className="text-[13px] text-muted-foreground">
        {plan.target === "qualified" && "The deal keeps its setter credit. "}
        {prior && "The earlier deal stays closed and keeps its credit. "}
        Magnus keeps the person’s contact details unchanged. Importing this {original ? "booking" : "copy"} sends no invitation and adds no DM credit.
      </p>
      {review ? (
        <div ref={prompt} tabIndex={-1} role="group" aria-labelledby="booking-check-confirm"
          className="grid gap-2 rounded-lg border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <p id="booking-check-confirm" className="font-medium">
            Import booking <span className="font-mono">{info.id}</span> for {displayName}?
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => run(plan.key)}>
              {busy && <Spinner />}
              <TranslatableText>{busy ? "Importing…" : "Confirm import"}</TranslatableText>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              setReview(false);
              requestAnimationFrame(() => reviewButton.current?.focus());
            }}>
              Back
            </Button>
          </div>
        </div>
      ) : (
        <Button ref={reviewButton} size="sm" variant="outline" className="justify-self-start"
          onClick={() => setReview(true)}>
          Review import
        </Button>
      )}
    </section>
  );
}

// A verified cancellation that arrived before Magnus imported the booking.
// Reviewing it clears related Inbox items; it never creates a meeting.
function CancellationReview({ info, cancellation, zone, busy, run }: {
  info: Check; cancellation: Cancellation; zone: string; busy: boolean; run: (key: string) => void;
}) {
  const [review, setReview] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const prompt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (review) prompt.current?.focus();
  }, [review]);

  return (
    <section className="grid gap-2 border-t pt-3" aria-labelledby="booking-check-cancellation">
      <h3 id="booking-check-cancellation" className={LABEL}>Canceled before import</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Canceled</dt><dd>{when(cancellation.canceledAt, zone)}</dd>
      </dl>
      <p>
        Mark this cancellation as reviewed. Magnus will clear the related items from the Inbox. The deal stays Qualified and keeps its credit. No meeting will be created.
      </p>
      {review ? (
        <div ref={prompt} tabIndex={-1} role="group" aria-labelledby="booking-check-cancel-confirm"
          className="grid gap-2 rounded-lg border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <p id="booking-check-cancel-confirm" className="font-medium">
            Mark the cancellation of booking <span className="font-mono">{info.id}</span> as reviewed?
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy} onClick={() => run(cancellation.key)}>
              {busy && <Spinner />}
              <TranslatableText>{busy ? "Saving review…" : "Confirm cancellation review"}</TranslatableText>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              setReview(false);
              requestAnimationFrame(() => reviewButton.current?.focus());
            }}>
              Back
            </Button>
          </div>
        </div>
      ) : (
        <Button ref={reviewButton} size="sm" variant="outline" className="justify-self-start"
          onClick={() => setReview(true)}>
          Review cancellation
        </Button>
      )}
    </section>
  );
}

// Verified Calvana changes for a linked call, then a second step to confirm them.
function LinkedChanges({ info, plan, zone, busy, run, retry }: {
  info: Check; plan: Reconciliation; zone: string; busy: boolean;
  run: (key: string, joinedConsent?: JoinedConsent) => void; retry: () => void;
}) {
  const [review, setReview] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const prompt = useRef<HTMLDivElement>(null);
  const moves = plan.moves ?? [];
  const [expired, setExpired] = useState(false);
  const mixed = plan.effect === "moveAttendance";
  const joined = mixed && joinedComplete(plan.joined) ? plan.joined : undefined;
  const consent = mixed && plan.joinedConsent?.version === "joined-v1" && Number.isFinite(plan.joinedConsent.expiresAt)
    ? plan.joinedConsent : undefined;
  const ready = !mixed || (!!joined && !!consent && moves.length === 2 &&
    moves[0].from === joined.originalAt && moves[0].to === joined.middleAt &&
    moves[1].from === joined.middleAt && moves[1].to === joined.finalAt && moves.every(m => !m.hostChanged));
  useEffect(() => {
    if (!consent) return;
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, consent.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [consent]);

  useEffect(() => {
    if (review) prompt.current?.focus();
  }, [review]);

  return (
    <section className="grid gap-2 border-t pt-3" aria-labelledby="booking-check-changes">
      <h3 id="booking-check-changes" className={LABEL}>Changes to this call</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Revisions</dt><dd>{revision(plan.anchor)} → {revision(plan.through)}</dd>
        {mixed ? (
          consent && <><dt>Confirm by</dt><dd>{when(consent.expiresAt, zone, true)}</dd></>
        ) : plan.effect === "move" ? moves.map((move, i) => (
          <Fragment key={i}>
            <dt>{moveLabel(i, moves.length)}</dt><dd>{when(move.from, zone)} → {when(move.to, zone)}</dd>
          </Fragment>
        )) : (
          <>
            <dt>{plan.effect === "cancel" || plan.effect === "cancelOnly" ? "Canceled" : "Attendance reported"}</dt><dd>{when(plan.at, zone)}</dd>
            {plan.effect === "cancelOnly" && <><dt>Call kept</dt><dd>{when(plan.siblingAt, zone)}</dd></>}
          </>
        )}
      </dl>
      {joined && <JoinedTimeline joined={joined} zone={zone} />}
      {plan.decisions.length > 0 && (
        <ul className="grid list-disc gap-0.5 pl-5 text-[13px]">
          {plan.decisions.map((decision, i) => <li key={i}>{decision}</li>)}
        </ul>
      )}
      <p id="booking-check-changes-effect" className="font-medium">{effectPlan(plan.effect)}</p>
      {plan.effect === "move" && moves.some((move) => move.hostChanged) && <p>{HANDOFF}</p>}
      {mixed && (
        <p>The host joined the middle slot. Magnus keeps that join in the history and leaves the result blank.</p>
      )}
      <p className="text-[13px] text-muted-foreground">{mixed ? JOINED_SAME : plan.effect === "move" ? MOVE_SAME : SAME}</p>
      {(!ready || expired) && !busy ? (
        <div className="grid justify-items-start gap-2">
          <p role="status" className="text-warning-ink">
            {expired ? "This review expired. Check the booking again." : "Magnus couldn’t verify both moves and all join times."}
          </p>
          <Button size="sm" variant="outline" onClick={retry}>Check again</Button>
        </div>
      ) : review ? (
        <div ref={prompt} tabIndex={-1} role="group" aria-labelledby="booking-check-changes-confirm booking-check-changes-effect"
          className="grid gap-2 rounded-lg border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <p id="booking-check-changes-confirm" className="font-medium">
            Booking <span className="font-mono">{info.id}</span> · {revision(plan.through)}
            {consent && ` · Confirm by ${when(consent.expiresAt, zone, true)}`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !ready} onClick={() => run(plan.key, consent)}>
              {busy && <Spinner />}
              <TranslatableText>Confirm changes</TranslatableText>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              setReview(false);
              requestAnimationFrame(() => reviewButton.current?.focus());
            }}>
              Back
            </Button>
          </div>
        </div>
      ) : (
        <Button ref={reviewButton} size="sm" variant="outline" className="justify-self-start"
          disabled={busy || !ready} onClick={() => setReview(true)}>
          Review changes
        </Button>
      )}
    </section>
  );
}

// An earlier import proposal for a booking whose booking event already created
// the linked call, then a second step to mark only that proposal resolved.
function ImportRetirement({ info, plan, zone, busy, run }: {
  info: Check; plan: Retirement; zone: string; busy: boolean; run: (key: string, qualifiedConsent?: QualifiedConsent) => void;
}) {
  const [review, setReview] = useState(false);
  // A qualified deal whose names differ needs the admin to acknowledge that before confirming.
  const [namesSeen, setNamesSeen] = useState(false);
  const qualified = plan.qualified;
  const labels = plan.labels;
  const reviewButton = useRef<HTMLButtonElement>(null);
  const prompt = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (review) prompt.current?.focus();
  }, [review]);

  return (
    <section className="grid gap-2 border-t pt-3" aria-labelledby="booking-check-retire">
      <h3 id="booking-check-retire" className={LABEL}>Earlier import proposal</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Schedule copy</dt><dd>Matches {revision(plan.revision)}</dd>
        <dt>Booking events</dt><dd>Through {revision(plan.through)}</dd>
        {qualified && <>
          <dt>Calvana name</dt><dd className="wrap-anywhere">{labels?.calvana}</dd>
          <dt>Magnus name</dt><dd className="wrap-anywhere">{labels?.magnus}</dd>
          <dt>Qualified in Slack</dt><dd>{when(qualified.qualifiedAt, zone)}</dd>
          <dt>Booked</dt><dd>{when(qualified.bookedAt, zone)}</dd>
        </>}
      </dl>
      <p>
        Calvana’s booking event created this call in Magnus. An earlier schedule copy still offers to import it.
      </p>
      {qualified && (
        <p>
          Magnus verified the original Slack qualification, the booking on that deal and the setter’s credit.
          {qualified.labelsDiffer ? " The names differ. Both will stay as shown." : ""}
        </p>
      )}
      <p id="booking-check-retire-effect" className="font-medium">
        Resolving this proposal keeps its history. The call, booking credit, deal owner and Calvana stay unchanged.
      </p>
      <p className="text-[13px] text-muted-foreground">
        Magnus checked the current contact details, answers and credit. The schedule copy lacks {qualified ? "the name, " : ""}the full answers, tracking, guest list, video and confirmation. Earlier values can’t be verified.
      </p>
      {review ? (
        <div ref={prompt} tabIndex={-1} role="group" aria-labelledby="booking-check-retire-confirm booking-check-retire-effect"
          className="grid gap-2 rounded-lg border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <p id="booking-check-retire-confirm" className="font-medium">
            Resolve the earlier import proposal for booking <span className="font-mono">{info.id}</span>? The saved fields match {revision(plan.revision)}.
            {qualified && ` Confirm by ${when(qualified.expiresAt, zone)}.`}
          </p>
          {qualified?.labelsDiffer && (
            <div className="flex items-start gap-2.5">
              <Checkbox id="booking-check-retire-names" checked={namesSeen} disabled={busy}
                onCheckedChange={(value) => setNamesSeen(value === true)} />
              <label htmlFor="booking-check-retire-names">
                I’ve reviewed the different names. I’m confirming only that the booking event already created this call.
              </label>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || (!!qualified && (!labels || (qualified.labelsDiffer && !namesSeen)))}
              onClick={() => run(plan.key, qualified ? { version: qualified.version, expiresAt: qualified.expiresAt } : undefined)}>
              {busy && <Spinner />}
              <TranslatableText>{busy ? "Saving review…" : "Confirm and resolve proposal"}</TranslatableText>
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => {
              setReview(false);
              setNamesSeen(false);
              requestAnimationFrame(() => reviewButton.current?.focus());
            }}>
              Back
            </Button>
          </div>
        </div>
      ) : (
        <Button ref={reviewButton} size="sm" variant="outline" className="justify-self-start"
          disabled={busy} onClick={() => setReview(true)}>
          Review earlier proposal
        </Button>
      )}
    </section>
  );
}

// An earlier import proposal already marked resolved, read back from Magnus.
function RetiredImportReadback({ retired, zone }: { retired: RetiredImport; zone: string }) {
  return (
    <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-retired">
      <h3 id="booking-check-retired" className={LABEL}>Earlier import proposal resolved</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Schedule copy</dt><dd>Matched {revision(retired.revision)}</dd>
        <dt>Booking events</dt><dd>Through {revision(retired.through)}</dd>
        <dt>Reviewed</dt><dd>{when(retired.reviewedAt, zone)}</dd>
        {retired.qualified && <>
          <dt>Qualified in Slack</dt><dd>{when(retired.qualified.qualifiedAt, zone)}</dd>
          <dt>Booked</dt><dd>{when(retired.qualified.bookedAt, zone)}</dd>
        </>}
      </dl>
      {retired.qualified && (
        <p className="text-[13px] text-muted-foreground">
          {retired.qualified.labelsDiffer ? "The names differed at review. Both stayed unchanged. " : ""}This decision resolved only the earlier proposal.
        </p>
      )}
      <p className="text-[13px] text-muted-foreground">Its record is kept. The review didn’t change the call, its credit, the deal owner or Calvana.</p>
    </section>
  );
}

// Calvana changes already applied to the linked call, read back from Magnus.
function ReconciledReadback({ reconciled, zone }: { reconciled: Reconciled; zone: string }) {
  return (
    <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-reconciled">
      <h3 id="booking-check-reconciled" className={LABEL}>Changes applied</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Through</dt><dd>{revision(reconciled.through)}</dd>
        <dt>Reviewed</dt><dd>{when(reconciled.reviewedAt, zone)}</dd>
        <dt>Effect</dt><dd>{effectDone(reconciled.effect)}</dd>
        {reconciled.effect === "cancelOnly" && <><dt>Kept at review</dt><dd>{when(reconciled.siblingAt, zone)}</dd></>}
      </dl>
      {reconciled.effect === "moveAttendance" && (joinedComplete(reconciled.joined)
        ? <JoinedTimeline joined={reconciled.joined} zone={zone} />
        : <p className="text-muted-foreground">Magnus couldn’t show the approved times for this change.</p>)}
      {reconciled.changed && <p className="text-warning-ink">The invitation changed again. Check the latest details.</p>}
    </section>
  );
}

function JoinedTimeline({ joined, zone }: { joined: JoinedTimes; zone: string }) {
  return (
    <div className="grid gap-1.5 rounded-lg bg-muted/60 p-3 text-[13px] leading-5">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Original slot</dt><dd>{when(joined.originalAt, zone)}</dd>
        <dt>Middle slot</dt><dd>{when(joined.middleAt, zone)}</dd>
        <dt>Final slot</dt><dd>{when(joined.finalAt, zone)}</dd>
      </dl>
      <ol className="grid list-decimal gap-0.5 pl-5" aria-label="Calvana timeline">
        <li>First move · {when(joined.firstMovedAt, zone, true)}</li>
        <li>Host joined the middle slot · {when(joined.middleJoinedAt, zone, true)}</li>
        <li>Second move · {when(joined.secondMovedAt, zone, true)}</li>
        <li>Host joined the final slot · {when(joined.hostJoinedAt, zone, true)}</li>
        <li>Prospect joined the final slot · {when(joined.prospectJoinedAt, zone, true)}</li>
        <li>Calvana marked the final call conducted · {when(joined.recordedAt, zone, true)}</li>
      </ol>
    </div>
  );
}

// A cancellation already reviewed in Magnus, read back from its record.
function CanceledReadback({ canceled, zone }: { canceled: CanceledBeforeImport; zone: string }) {
  return (
    <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-canceled">
      <h3 id="booking-check-canceled" className={LABEL}>Canceled before import</h3>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Canceled</dt><dd>{when(canceled.canceledAt, zone)}</dd>
        <dt>Reviewed</dt><dd>{when(canceled.reviewedAt, zone)} · {revision(canceled.revision)}</dd>
      </dl>
      {canceled.needsReview && <p className="text-warning-ink">Another change needs review.</p>}
      {canceled.previousMatches !== undefined && <p>
        {canceled.previousMatches
          ? "The prior details on this restore match the reviewed cancellation. The restore stays on hold."
          : "Magnus couldn’t verify this change against the reviewed cancellation. It stays on hold."}
      </p>}
    </section>
  );
}

// Replaces the comparison after an import attempt or cancellation review, because the comparison
// describes Magnus before the write.
function Attempt({ outcome, id, name, retry }: {
  outcome: Outcome; id: string; name?: string; retry: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.focus(); }, []);
  const done = outcome.kind === "imported" || outcome.kind === "reviewed" || outcome.kind === "reconciled"
    || outcome.kind === "retired";
  return (
    <div ref={box} tabIndex={-1} role={done ? "status" : "alert"}
      className="grid justify-items-start gap-2 outline-none">
      {outcome.kind === "retired" ? (
        <>
          <p className="font-medium">Earlier import proposal resolved</p>
          <p>Magnus kept the proposal’s history. The call, booking credit, deal owner and Calvana stayed unchanged.</p>
          <p className="text-muted-foreground">Check the booking again to see the saved review.</p>
        </>
      ) : outcome.kind === "retireDeclined" ? (
        <>
          <p className="font-medium">Magnus didn’t resolve the earlier import proposal.</p>
          {outcome.issue && <p>{outcome.issue}</p>}
          <p className="text-muted-foreground">Check the booking again for its current status before retrying.</p>
        </>
      ) : outcome.kind === "retireUnconfirmed" ? (
        <>
          <p className="font-medium">Magnus couldn’t confirm whether the earlier import proposal was resolved.</p>
          <p>Check the booking again before retrying.</p>
          {outcome.detail && <p className="text-muted-foreground">{outcome.detail}</p>}
        </>
      ) : outcome.kind === "reconciled" ? (
        <>
          <p className="font-medium">Changes applied</p>
          <p>Check the booking again to verify the call and deal.</p>
        </>
      ) : outcome.kind === "reconcileDeclined" ? (
        <>
          <p className="font-medium">Magnus didn’t apply these changes.</p>
          {outcome.issue && <p>{outcome.issue}</p>}
          <p className="text-muted-foreground">Check the booking again to verify the call and deal.</p>
        </>
      ) : outcome.kind === "reconcileUnconfirmed" ? (
        <>
          <p className="font-medium">Magnus couldn’t confirm whether the changes were applied.</p>
          <p>Check the booking again to verify the call and deal.</p>
          {outcome.detail && <p className="text-muted-foreground">{outcome.detail}</p>}
        </>
      ) : outcome.kind === "reviewed" ? (
        <>
          <p className="font-medium">Cancellation reviewed</p>
          <p>No meeting was created. The deal and its credit stayed unchanged.</p>
        </>
      ) : outcome.kind === "reviewDeclined" ? (
        <>
          <p className="font-medium">Magnus didn’t mark this cancellation as reviewed.</p>
          {outcome.issue && <p>{outcome.issue}</p>}
          <p className="text-muted-foreground">Check the booking again before retrying.</p>
        </>
      ) : outcome.kind === "reviewUnconfirmed" ? (
        <>
          <p className="font-medium">Magnus couldn’t confirm whether the cancellation review was saved.</p>
          <p>Check the booking again before retrying.</p>
          {outcome.detail && <p className="text-muted-foreground">{outcome.detail}</p>}
        </>
      ) : outcome.kind === "imported" ? (
        <>
          <p className="font-medium">Imported booking <span className="font-mono">{id}</span>{name ? ` for ${name}` : ""}.</p>
          {outcome.meetingId ? (
            <Link className="underline underline-offset-2" href={`/workspace/pipeline/meetings/${outcome.meetingId}`}>
              Open the call
            </Link>
          ) : <p className="text-muted-foreground">Magnus didn’t return a link to the call.</p>}
        </>
      ) : outcome.kind === "declined" ? (
        <>
          <p className="font-medium">Magnus didn’t import this booking.</p>
          <p>{outcome.issue}</p>
        </>
      ) : (
        <>
          <p className="font-medium">Magnus couldn’t confirm whether the import finished.</p>
          <p>Check the booking again before you try another import.</p>
          {outcome.detail && <p className="text-muted-foreground">{outcome.detail}</p>}
        </>
      )}
      <Button variant="outline" size="sm" onClick={retry}>Check again</Button>
    </div>
  );
}
