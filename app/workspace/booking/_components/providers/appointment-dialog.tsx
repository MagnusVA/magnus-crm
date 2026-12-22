"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAction, useMutation, type PaginatedQueryItem } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { LABEL } from "@/app/workspace/team/_components/team-ui";
import { getErrorMessage } from "@/lib/errors";

const BookingCheckDialog = dynamic(() => import("./booking-check-dialog"));
const HeldBookingReview = dynamic(() => import("./held-booking-review"));
const HELD_KINDS = ["cancel", "setter", "person"] as const;

export type InboxRow = PaginatedQueryItem<typeof api.calvana.inboxQueue.list>;
type Details = FunctionReturnType<typeof api.calvana.appointmentReview.details>;
type FormHistory = FunctionReturnType<typeof api.calvana.formHistory.check>;

function appointmentTime(at: number | undefined, zone: string) {
  return at ? new Intl.DateTimeFormat("en-US", {
    timeZone: zone, dateStyle: "medium", timeStyle: "short",
  }).format(at) : "Time unavailable";
}

type OriginalInvitations = NonNullable<Details["originalInvitations"]>;
const MATCH = { same: "Same", different: "Different", unknown: "Can’t compare" };
const UNAVAILABLE = {
  calvana: "Magnus couldn’t verify the original Calvana booking and its form history.",
  candidate: "Magnus couldn’t identify a single earlier Calendly call for this phone match.",
  calendly: "Magnus couldn’t verify the earlier Calendly invitation. Original records may expire after 30 days.",
};
type UnavailableDetail = Extract<OriginalInvitations, { status: "unavailable" }>["detail"];
const UNAVAILABLE_DETAIL: Record<UnavailableDetail, string> = {
  limit: "Magnus reached the read limit for this comparison.",
  projection: "The saved Calvana booking, contact or form isn’t available for comparison.",
  creation: "Magnus couldn’t verify the original Calvana invitation.",
  selection: "Magnus couldn’t confirm Calvana was in use when this call was booked.",
  bookingHistory: "The retained booking updates don’t cover the latest Calvana revision.",
  bookingUpdate: "Magnus couldn’t verify a later booking update.",
  contactChange: "A later booking update has different contact details.",
  slotChange: "A later update changed the booking status, time or form references.",
  linked: "A meeting already refers to this booking or submission.",
  formHistory: "The form history doesn’t show the expected phone hold followed by a booked submission.",
  formUpdate: "Magnus couldn’t verify a saved form update.",
  formContact: "A form update refers to a different form or contact, or is missing a reference.",
  formRoute: "The form’s route is missing or doesn’t match the calendar.",
  formStatus: "A form update has an unexpected status or booking reference.",
  formOrder: "The form updates don’t establish when the form was abandoned relative to the booking.",
  candidate: "Magnus couldn’t isolate one person and one earlier Calendly call from the phone match.",
  event: "Magnus couldn’t trace the earlier Calendly meeting to its original deal and person.",
  record: "The earlier Calendly meeting or its linked invitation has changed or can’t be verified.",
  delivery: "Magnus couldn’t verify the original Calendly delivery. Saved invitations may expire after 30 days.",
  slot: "The original Calendly event and the earlier meeting don’t show the same scheduled call.",
  answers: "Magnus couldn’t match the saved answers to the earlier Calendly invitation.",
};

function unavailableText(value: Extract<OriginalInvitations, { status: "unavailable" }>) {
  const { detail } = value;
  return typeof detail === "string" && Object.hasOwn(UNAVAILABLE_DETAIL, detail)
    ? UNAVAILABLE_DETAIL[detail]
    : UNAVAILABLE[value.reason];
}

function InvitationComparison({ value }: { value: OriginalInvitations }) {
  return (
    <section className="grid gap-1" aria-labelledby="original-invitations">
      <h3 id="original-invitations" className={LABEL}>Original invitations</h3>
      {value.status === "unavailable" ? <p className="text-muted-foreground">{unavailableText(value)}</p> : <>
        <p className="text-sm">How the original Calvana booking compares with the earlier Calendly invitation</p>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
          <dt>Full name</dt><dd>{MATCH[value.name]}</dd>
          <dt>Contact email</dt><dd>{value.email === "username" ? "Same text before @, different domains" : MATCH[value.email]}</dd>
          <dt>Phone</dt><dd>{MATCH[value.phone]}{value.phone !== "unknown" && value.phoneSource && (value.phoneSource === "answer" ? " · Calendly form answer" : " · Calendly text reminder number")}</dd>
        </dl>
        {value.profileName !== "unknown" && <p className="text-sm">{value.profileName === "same"
          ? "The Magnus profile name matches the name on the Calendly invitation."
          : "The Magnus profile name differs from the name on the Calendly invitation."}</p>}
        {value.resumed === true && <p className="text-sm">Calvana marked this form as abandoned before it was booked.</p>}
        <p className="text-xs text-muted-foreground">Calvana uses the contact’s email. These original details exclude later changes and can’t confirm who booked on their own.</p>
      </>}
    </section>
  );
}

function Evidence({ info, zone }: { info: Details; zone: string }) {
  const duplicate = info.matches.some((person) => person.calls.some((call) => call.sameTime && !call.linked));
  return (
    <>
      <section className="grid gap-1">
        <h3 className={LABEL}>Prospect</h3>
        <p className="font-semibold">{info.name || "Name unavailable"}</p>
        <p className="text-muted-foreground">{[info.email, info.phone, info.instagram && `Instagram @${info.instagram}`].filter(Boolean).join(" · ") || "No contact details on this booking"}</p>
      </section>
      {info.contactEvidence && <section className="grid gap-1" aria-labelledby="original-form-answers">
        <h3 id="original-form-answers" className={LABEL}>Original form answers</h3>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
          <dt>Email</dt><dd>{info.contactEvidence.email ? "Matches" : "Unverified"}</dd>
          <dt>Phone</dt><dd>{info.contactEvidence.phone ? "Matches" : "Unverified"}</dd>
          <dt>Instagram</dt><dd>{info.contactEvidence.instagram ? "Matches" : "Unverified"}</dd>
        </dl>
        <p className="text-xs text-muted-foreground">“Matches” means the original form answer agrees with the booking. Missing or conflicting answers stay unverified. These checks alone can’t identify the person.</p>
        {info.contactEvidence.issues.length > 0 && <ul className="list-disc pl-5 text-xs text-warning-ink">
          {info.contactEvidence.issues.map((issue, i) => <li key={i}>{issue}</li>)}
        </ul>}
      </section>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-y py-3 [&>dt]:text-muted-foreground">
        <dt>Call time</dt><dd>{appointmentTime(info.start, zone)} · {info.status ?? "Status unavailable"}</dd>
        <dt>Form</dt><dd>{info.form || "No form recorded"}</dd>
        <dt>Calendar</dt><dd>{info.calendar || "Unavailable"}</dd>
        <dt>Calvana host</dt><dd>{info.host || "Unavailable"}</dd>
        <dt>Magnus closer</dt><dd>{info.closer || "No closer mapped"}</dd>
        <dt>Program</dt><dd>{info.program || "No program mapped"}</dd>
        <dt>Attendance</dt><dd>{info.attendance?.replaceAll("_", " ") || "No evidence reported"}</dd>
        {info.outcome && <><dt>Calvana result</dt><dd>{info.outcome.replaceAll("_", " ")}</dd></>}
        {info.bookedAt && <><dt>Booked on</dt><dd>{appointmentTime(info.bookedAt, zone)}</dd></>}
      </dl>
      <section className="grid gap-1.5">
        <h3 className={LABEL}>Possible matches in Magnus</h3>
        {info.meetingId && <Link className="font-medium underline" href={`/workspace/pipeline/meetings/${info.meetingId}`}>Open the linked call</Link>}
        {duplicate && <p className="font-medium text-warning-ink">Another call starts at this time. Check it first. Importing the same call twice can double-count it.</p>}
        {!info.matches.length && !info.meetingId && <p>No match found by contact details or Calvana prospect. Check the pipeline before importing.</p>}
        {info.matches.map((person, i) => (
          <div key={i}>
            <p className="font-medium">{person.name}</p>
            {info.contactEvidence && !!person.via?.length && <p className="text-muted-foreground">Found by {person.via.join(", ")}</p>}
            {!person.calls.length && <span className="text-muted-foreground">No calls found on recent deals</span>}
            {person.calls.map((call) => (
              <Link key={call.id} className="block underline underline-offset-2" target="_blank" rel="noopener noreferrer"
                href={`/workspace/pipeline/meetings/${call.id}`}>
                {call.provider === "calvana" ? "Calvana" : "Calendly"} · {appointmentTime(call.at, zone)} · {call.status}
                {call.linked ? " · Linked" : call.sameTime ? " · Same time" : ""}
              </Link>
            ))}
          </div>
        ))}
        {(info.partial || info.matches.length > 0) && <p className="text-xs text-muted-foreground">
          {info.partial ? "Some records are omitted. " : ""}Check recent deals for the same call. These suggestions don’t link records.
        </p>}
      </section>
      {info.originalInvitations && <InvitationComparison value={info.originalInvitations} />}
    </>
  );
}

// Read-only check of the form history behind one held booking. It runs only
// when the admin asks, and a newer request replaces any earlier response.
function FormHistoryCheck({ id, status }: { id: InboxRow["id"]; status?: string }) {
  const check = useAction(api.calvana.formHistory.check);
  const request = useRef(0);
  const [result, setResult] = useState<FormHistory>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => () => { request.current += 1; }, []);

  const run = async () => {
    const current = ++request.current;
    setLoading(true);
    setError("");
    setResult(undefined);
    try {
      const value = await check({ id });
      if (current === request.current) setResult(value);
    } catch (e) {
      if (current === request.current) setError(getErrorMessage(e, "Couldn’t check the form history. Try again."));
    } finally {
      if (current === request.current) setLoading(false);
    }
  };

  return (
    <section className="grid justify-items-start gap-1.5" aria-labelledby="form-history" aria-busy={loading}>
      <h3 id="form-history" className={LABEL}>Form history</h3>
      <p className="text-xs text-muted-foreground">{status} Check the earlier updates in Calvana without changing the booking or linking a person.</p>
      {result && <div className="grid w-full gap-1" role="status">
        <p className="font-medium"><TranslatableText>{result.summary}</TranslatableText></p>
        {result.checks.length > 0 && <dl className="grid gap-1.5">
          {result.checks.map(({ label, value }) => (
            <div key={label} className="grid gap-x-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
              <dt className="text-muted-foreground">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>}
      </div>}
      {error && <p role="alert" className="text-warning-ink">{error}</p>}
      <p role="status" className="sr-only">{loading ? "Checking form history…" : ""}</p>
      <Button variant="outline" size="sm" disabled={loading} onClick={() => void run()}>
        {loading && <Spinner />}<TranslatableText>{result || error ? "Check again" : "Check form history"}</TranslatableText>
      </Button>
    </section>
  );
}

// The dialog is mounted for one review. Contact data and any outstanding
// response belong only to that instance and are discarded when it closes.
export default function AppointmentDialog({ row, zone, version, close, match }: {
  row: InboxRow | PaginatedQueryItem<typeof api.calvana.inboxQueue.matches>;
  zone: string; version: number; close: () => void;
  match?: { confirm: () => void; busy: boolean };
}) {
  const details = useAction(api.calvana.appointmentReview.details);
  const decide = useMutation(api.calvana.inbox.review);
  const [applying, setBusy] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const busy = applying || reviewBusy || !!match?.busy;
  const [info, setInfo] = useState<Details>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [compare, setCompare] = useState(false);
  const compareButton = useRef<HTMLButtonElement>(null);
  const p = row.proposal;
  const contact = row.contactReview ?? (info?.canCheckFormHistory ? "conflict" : undefined);
  // Retry must carry the proposal the admin saw, including an unstamped
  // proposal from before the first automatic change.
  const stamp = row.proposalRosterAt;
  const setupChanged = p?.setupVersion !== version;
  const replaced = !!info && info.proposalRosterAt !== stamp;
  const outdated = !row.snapshot && !!p?.program && (setupChanged || (!!info && info.rosterAt !== stamp));
  const repair = row.snapshot && !!(info ? info.meetingId : p?.fromId);
  // A held creation with contact evidence and nothing linked can take a reviewed fix.
  const held = !match && row.type === "booking.created" && !row.snapshot && !!contact && !!info && !info.meetingId && !p;
  const label = outdated ? "Refresh details" : repair ? "Verify and repair" : p ? "Verify and import" : "Retry update";

  const apply = async () => {
    setBusy(true);
    try {
      await decide({ id: row.id, decision: "retry", setupVersion: p?.setupVersion,
        proposalRosterAt: stamp, rosterAt: info?.rosterAt });
      toast.success(outdated ? "Refreshing the proposal. Review it again before importing." : "Sent for verification. Check the Inbox for any remaining issues.");
      close();
    } catch (e) {
      toast.error(getErrorMessage(e, "Couldn’t verify the appointment."));
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => active ? details({ id: row.id }) : undefined).then((value) => {
      if (active) setInfo(value);
    }, (e) => {
      if (active) setError(getErrorMessage(e, "Couldn’t load this booking. Check the Calvana connection."));
    });
    return () => { active = false; };
  }, [attempt, details, row.id]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={!busy} className="ph-no-capture max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
        <DialogHeader className="pr-5">
          <DialogTitle>{match ? "Match this invitation?" : contact ? "Review a held booking" : repair ? "Review a change to an existing call" : p ? "Review before importing" : "Review a booking update"}</DialogTitle>
          <DialogDescription>{row.snapshot ? "Current booking in Calvana" : "Original Calvana update"} · Times in {zone}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 overflow-y-auto pr-1 wrap-anywhere">
          {row.proposal?.requiresOwner && !row.mayReview && <p className="text-warning-ink">Only the workspace owner can approve this change.</p>}
          {p?.before && <p>Previously in Magnus · {appointmentTime(p.before, zone)} · {p.beforeHost}</p>}
          {info ? <Evidence info={row.snapshot || !p?.program ? info : { ...info, closer: p.afterCloser, program: p.program }} zone={zone} /> : error ? (
            <div role="alert" className="grid justify-items-start gap-2">
              <p>{error}</p>
              <Button variant="outline" size="sm" onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Try again</Button>
            </div>
          ) : <p role="status" className="flex items-center gap-2"><Spinner /> Checking appointment and CRM matches…</p>}
          {info?.canCheckFormHistory && !match && <FormHistoryCheck key={row.id} id={row.id} status={info.formHistoryStatus} />}
          {held && !applying && <HeldBookingReview key={row.id} bookingId={row.subjectId} receiptId={row.id}
            kinds={HELD_KINDS} zone={zone} onBusy={setReviewBusy} />}
          {match ? (
            <p>Confirm that the person, time, calendar and host match the request. Magnus will process this invitation once. No new invitation will be sent.</p>
          ) : info?.canCheckFormHistory ? null : contact ? (
            <p>{contact === "phone"
              ? "The phone number matches someone in Magnus, but the email differs. The phone alone can’t confirm who booked."
              : "Magnus couldn’t verify the contact details on this update. Check the form and booking against the possible matches."}</p>
          ) : info?.reviewPerson ? (
            <p>Compare the booking history, person and deal before importing this appointment.</p>
          ) : replaced ? (
            <p className="text-warning-ink">The proposal changed. Close this window and open the appointment again.</p>
          ) : info?.stale ? (
            <p className="text-warning-ink">{info.stale}</p>
          ) : outdated && info ? (
            <p className="text-warning-ink">{setupChanged ? "Booking setup changed." : "Calendar hosts changed."} Refresh the proposal, then open it again to confirm the closer and program. Refreshing won’t import anything.</p>
          ) : (
            <div className="rounded-lg bg-muted/60 p-3">
              <h3 className="font-semibold">What changes in Magnus</h3>
              <p className="mt-1 text-[13px] leading-5">
                {repair ? "Magnus rechecks the invitation and updates the existing call. Earlier changes may be missing."
                  : row.snapshot ? "Importing can add a scheduled call, a person and a deal on their original dates. This can change past CRM totals. Calvana attendance is evidence only. The import adds no DM or campaign credit."
                  : p ? "Magnus processes the original booking and later updates. This may create a person, deal and call, and can affect booking credit and reports."
                  : "Retrying processes this update again after you fix the cause."} No invitation will be sent.
              </p>
            </div>
          )}
          <details className="text-xs text-muted-foreground"><summary className="cursor-pointer">Booking reference</summary>{row.subjectId}</details>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>Close</Button>
          {match ? <Button onClick={match.confirm} disabled={busy || !info}>
            {busy && <Spinner />}<TranslatableText>Confirm match</TranslatableText>
          </Button> : contact ? null : info?.reviewPerson && row.mayReview && !row.waitingFor ?
            <Button ref={compareButton} onClick={() => setCompare(true)}>Compare person and deal</Button> :
            row.mayReview && !row.waitingFor && !info?.stale && !replaced && <Button onClick={apply} disabled={busy || !info}>
            {busy && <Spinner />}<TranslatableText>{label}</TranslatableText>
          </Button>}
        </DialogFooter>
      </DialogContent>
      {compare && <BookingCheckDialog id={row.subjectId} zone={zone} trigger={compareButton} close={close} />}
    </Dialog>
  );
}
