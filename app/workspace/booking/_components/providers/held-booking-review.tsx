"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAction } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { TranslatableText } from "@/components/translatable-text";
import { LABEL } from "@/app/workspace/team/_components/team-ui";
import { getErrorMessage } from "@/lib/errors";

type Checked = FunctionReturnType<typeof api.calvana.heldReview.check>;
type Plan = Extract<Checked, { plan: unknown }>["plan"];
type Kind = Plan["kind"];
type Confirmed = FunctionReturnType<typeof api.calvana.heldReview.confirm>;
type State =
  | { step: "idle" }
  | { step: "checking" }
  | { step: "issue"; issue: string }
  | { step: "preview"; plan: Plan }
  | { step: "confirming"; plan: Plan }
  | { step: "done"; result: Confirmed }
  | { step: "unconfirmed"; detail: string };

const TITLE: Record<Kind, string> = {
  cancel: "Canceled before import",
  setter: "Booked after a setter’s partial form",
  person: "Confirm who booked this call",
  transfer: "Host changed on the linked call",
};

function when(at: number | undefined, zone: string) {
  return at ? new Intl.DateTimeFormat("en-US", { timeZone: zone, dateStyle: "medium", timeStyle: "short" }).format(at)
    : "Time unavailable";
}

function Consequence({ plan, zone }: { plan: Plan; zone: string }) {
  const notes: string[] = [];
  if (plan.kind === "cancel") {
    notes.push("Calvana canceled this booking before it started. Confirm to close the review without matching a person, creating a call or changing a deal.");
  } else if (plan.kind === "setter") {
    notes.push(`The setter started this form. The completed booking belongs to the prospect${plan.person ? `, ${plan.person}` : ""}.`,
      "The earlier form activity stays with its original person. The call keeps its booking date and campaign details.");
  } else if (plan.kind === "person") {
    notes.push(`Magnus links this call to ${plan.person ?? "the existing person"}. Their email, phone and handles stay unchanged.`);
  } else {
    notes.push("Magnus assigns this call to the host shown in Calvana. The original closer keeps booking credit.");
  }
  if (plan.kind === "setter" || plan.kind === "person") {
    notes.push("Magnus checked both open booking queues again. No earlier waiting invitation matched this contact.");
    notes.push(plan.newDeal ? "This call starts a new deal, separate from earlier deals." : "This call joins the person’s existing deal.");
  }
  if (plan.outsidePool) notes.push("A host on this invitation is outside the current calendar pool. Magnus verified the assignment with Calvana. The pool stays unchanged.");
  if (plan.handoff) notes.push("Moving the deal to the working closer is a separate handoff after this step.");
  if (plan.attendance) notes.push("Calvana attendance is saved as evidence. It doesn’t set a CRM result.");
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 [&>dt]:text-muted-foreground">
        <dt>Appointment</dt><dd>{when(plan.at, zone)}</dd>
        {plan.priorAt !== undefined && <><dt>Earlier call</dt><dd>{when(plan.priorAt, zone)}</dd></>}
        {plan.program && <><dt>Program</dt><dd>{plan.program}</dd></>}
        {plan.closer && <><dt>Working closer</dt><dd>{plan.closer}</dd></>}
        {plan.originalCloser && <><dt>Booking credit</dt><dd>{plan.originalCloser}</dd></>}
        <dt>Verified through</dt><dd>Revision {plan.through}</dd>
      </dl>
      <ul className="grid list-disc gap-1 pl-5 text-[13px] leading-5">
        {notes.map((note) => <li key={note}>{note}</li>)}
      </ul>
      <p className="text-xs text-muted-foreground">This changes Magnus only. No invitation will be sent.</p>
    </>
  );
}

// Checks one held booking only when the admin asks, then confirms the exact
// previewed plan once. A newer check or unmount discards any earlier answer.
export default function HeldBookingReview({ bookingId, receiptId, kinds, zone, onBusy }: {
  bookingId: string;
  receiptId?: Id<"calvanaReceipts">;
  kinds: readonly Kind[];
  zone: string;
  onBusy: (busy: boolean) => void;
}) {
  const check = useAction(api.calvana.heldReview.check);
  const confirm = useAction(api.calvana.heldReview.confirm);
  const request = useRef(0);
  const sent = useRef(false);
  const checking = useRef(false);
  const result = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<State>({ step: "idle" });
  const [expired, setExpired] = useState(false);
  const [samePerson, setSamePerson] = useState(false);
  const plan = state.step === "preview" || state.step === "confirming" ? state.plan : undefined;
  const busy = state.step === "checking" || state.step === "confirming";
  const args = receiptId ? { bookingId, receiptId } : { bookingId };

  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => { onBusy(busy); }, [busy, onBusy]);
  useEffect(() => () => onBusy(false), [onBusy]);
  useEffect(() => {
    if (!plan) return;
    const left = plan.expiresAt - Date.now();
    const timer = setTimeout(() => setExpired(true), Math.max(0, left));
    return () => clearTimeout(timer);
  }, [plan]);
  useEffect(() => {
    if (state.step === "issue" || state.step === "done" || state.step === "unconfirmed") result.current?.focus();
  }, [state.step]);

  const run = async () => {
    if (busy || checking.current) return;
    checking.current = true;
    const current = ++request.current;
    sent.current = false;
    setExpired(false);
    setSamePerson(false);
    setState({ step: "checking" });
    try {
      const value = await check(args);
      if (current !== request.current) return;
      setState("issue" in value ? { step: "issue", issue: value.issue }
        : kinds.includes(value.plan.kind) ? { step: "preview", plan: value.plan }
        : { step: "issue", issue: "This booking needs a different review." });
    } catch (e) {
      if (current === request.current) setState({ step: "issue", issue: getErrorMessage(e, "Couldn’t check this booking. Try again.") });
    } finally {
      checking.current = false;
    }
  };

  const apply = async () => {
    if (!plan || checking.current || sent.current || expired || Date.now() >= plan.expiresAt) return;
    if (plan.kind === "person" && !samePerson) return;
    sent.current = true;
    const current = request.current;
    setState({ step: "confirming", plan });
    try {
      const value = await confirm({ ...args, key: plan.key, expiresAt: plan.expiresAt });
      if (current === request.current) setState({ step: "done", result: value });
    } catch (e) {
      if (current === request.current)
        setState({ step: "unconfirmed", detail: e instanceof ConvexError ? getErrorMessage(e, "") : "" });
    }
  };

  return (
    <section className="grid justify-items-start gap-2 border-t pt-3" aria-labelledby="held-booking-review" aria-busy={busy}>
      <h3 id="held-booking-review" className={LABEL}>{plan ? TITLE[plan.kind] : "Held booking review"}</h3>
      <p role="status" className="sr-only">
        {state.step === "checking" ? "Checking the booking in Calvana…" : state.step === "confirming" ? "Applying the reviewed change…" : ""}
      </p>
      {state.step === "idle" && <p className="text-xs text-muted-foreground">Compare this booking with Calvana. You can review the changes before confirming.</p>}
      {plan && <div className="grid w-full gap-2">
        <Consequence plan={plan} zone={zone} />
        {plan.kind === "person" && (
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={samePerson} disabled={busy || expired} className="mt-0.5"
              onCheckedChange={(value) => setSamePerson(value === true)} />
            <span>Same person for this call as the earlier call on {when(plan.priorAt, zone)}</span>
          </label>
        )}
        {expired && <p role="alert" className="text-warning-ink">This preview expired. Check again before confirming.</p>}
      </div>}
      {(state.step === "issue" || state.step === "done" || state.step === "unconfirmed") && (
        <div ref={result} tabIndex={-1} role={state.step === "done" && state.result.applied ? "status" : "alert"}
          className="grid gap-1 outline-none">
          {state.step === "issue" ? <p className="text-warning-ink">{state.issue}</p>
            : state.step === "unconfirmed" ? <p className="text-warning-ink">
              Magnus couldn’t confirm whether the change was saved.{state.detail ? ` ${state.detail}` : ""} Check again before trying another change.
            </p>
            : state.result.applied ? <>
              <p className="font-medium">Change saved</p>
              {state.result.meetingId && <Link className="underline underline-offset-2" href={`/workspace/pipeline/meetings/${state.result.meetingId}`}>Open the call</Link>}
            </>
            : <p className="text-warning-ink">{state.result.issue}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {plan && !expired && <Button size="sm" disabled={busy || (plan.kind === "person" && !samePerson)} onClick={() => void apply()}>
          {state.step === "confirming" && <Spinner />}
          <TranslatableText>{state.step === "confirming" ? "Saving…" : "Confirm this change"}</TranslatableText>
        </Button>}
        {!(state.step === "done" && state.result.applied) && <Button size="sm" variant="outline" disabled={busy} onClick={() => void run()}>
          {state.step === "checking" && <Spinner />}
          <TranslatableText>{state.step === "idle" ? "Check held booking" : "Check again"}</TranslatableText>
        </Button>}
      </div>
    </section>
  );
}
