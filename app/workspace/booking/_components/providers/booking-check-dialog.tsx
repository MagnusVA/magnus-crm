"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useAction, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { Controller, useForm } from "react-hook-form";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { LABEL } from "@/app/workspace/team/_components/team-ui";
import { getErrorMessage } from "@/lib/errors";

type Check = FunctionReturnType<typeof api.calvana.bookingCheck.lookup>;
type Target = { id: string; run: number };

const schema = z.object({
  id: z.string().trim()
    .min(1, "Enter a booking ID.")
    .regex(/^bkg_[A-Za-z0-9_-]{1,128}$/, "Enter the booking ID that starts with bkg_."),
});

function when(at: number | undefined, zone: string) {
  return at ? new Intl.DateTimeFormat("en-US", {
    timeZone: zone, dateStyle: "medium", timeStyle: "short",
  }).format(at) : "Time unavailable";
}

const words = (value: string | undefined) => value?.replaceAll("_", " ");

// Mounted while open. The ID, the answer and any request still in flight
// belong to this instance and are discarded when it closes.
export default function BookingCheckDialog({ zone, close, id, trigger }: {
  zone: string;
  close: () => void;
  // A booking ID from a list row. Without one, the dialog asks for an exact ID.
  id?: string;
  trigger: React.RefObject<HTMLElement | null>;
}) {
  const [target, setTarget] = useState<Target | null>(id ? { id, run: 0 } : null);
  const check = (next: string) => setTarget((prev) => ({ id: next, run: (prev?.run ?? 0) + 1 }));

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
        className="ph-no-capture max-h-[90dvh] max-w-[calc(100%-1rem)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl"
      >
        <DialogHeader className="pr-5">
          <DialogTitle>{id ? "Compare with Calvana" : "Check a Calvana booking"}</DialogTitle>
          <DialogDescription>
            Compare the invitation with the CRM. This check saves nothing and contacts no one. Times in {zone}.
          </DialogDescription>
        </DialogHeader>

        <div className="grid min-h-0 content-start gap-4 overflow-y-auto pr-1 text-sm wrap-anywhere">
          {id ? (
            <p className="text-[13px] text-muted-foreground">Booking ID · <span className="font-mono text-foreground">{id}</span></p>
          ) : <IdForm check={check} clear={() => setTarget(null)} zone={zone} />}
          {target && (
            <Result key={`${target.id}:${target.run}`} id={target.id} zone={zone}
              retry={() => check(target.id)} />
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={close}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function IdForm({ check, clear, zone }: { check: (id: string) => void; clear: () => void; zone: string }) {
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
              autoComplete="off" spellCheck={false} autoCapitalize="none" className="font-mono" />
            {fieldState.error && <FieldError errors={[fieldState.error]} />}
          </Field>
        )} />
        <Button type="submit" variant="outline">Check</Button>
      </form>
      {latest?.incomplete ? (
        <p role="status" className="text-[13px] text-muted-foreground">
          Magnus couldn’t check all recent bookings. Enter the exact Calvana booking ID above.
        </p>
      ) : latest && (
        <div className="flex flex-wrap items-center gap-x-2 text-[13px] text-muted-foreground">
          <Button type="button" variant="link" size="sm" className="h-auto px-0"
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

function Result({ id, zone, retry }: { id: string; zone: string; retry: () => void }) {
  const lookup = useAction(api.calvana.bookingCheck.lookup);
  const [info, setInfo] = useState<Check>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => active ? lookup({ id }) : undefined).then((value) => {
      if (active && value) setInfo(value);
    }, (e) => {
      if (active) setError(getErrorMessage(e, "Couldn’t check this booking. Check the Calvana connection and try again."));
    });
    return () => { active = false; };
  }, [id, lookup]);

  if (error) return (
    <div role="alert" className="grid justify-items-start gap-2">
      <p>{error}</p>
      <Button variant="outline" size="sm" onClick={retry}>Try again</Button>
    </div>
  );
  if (!info) return <p role="status" className="flex items-center gap-2"><Spinner /> Checking Calvana and Magnus…</p>;
  return <Evidence info={info} zone={zone} retry={retry} />;
}

function Evidence({ info, zone, retry }: { info: Check; zone: string; retry: () => void }) {
  const { current: now, history, person, linked } = info;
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
        <p className="text-muted-foreground">
          {history.applied} applied · {history.pending} pending · {history.held} held
        </p>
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

      <section className="grid gap-1.5 border-t pt-3" aria-labelledby="booking-check-person">
        <h3 id="booking-check-person" className={LABEL}>Person in Magnus</h3>
        {person ? (
          <>
            <p className="font-medium">{person.name || "Name unavailable"}</p>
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
                    {words(deal.source)} · Created {when(deal.createdAt, zone)}{deal.closer ? ` · ${deal.closer}` : ""}
                  </p>
                  {deal.calls.map((call) => (
                    <Link key={call.id} className="block text-[13px] underline underline-offset-2"
                      href={`/workspace/pipeline/meetings/${call.id}`}>
                      {call.provider === "calvana" ? "Calvana" : call.provider === "calendly" ? "Calendly" : call.provider} · {when(call.at, zone)} · {words(call.status)}
                      {call.id === linked?.id ? " · Linked" : call.sameTime ? " · Same time" : ""}
                    </Link>
                  ))}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>Magnus couldn’t identify one person with confidence. Check the contact details and existing deals before importing.</p>
        )}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
        <span>Checked {when(info.checkedAt, zone)} · <span className="font-mono">{info.id}</span></span>
        <Button variant="outline" size="sm" onClick={retry}>Check again</Button>
      </div>
    </>
  );
}
