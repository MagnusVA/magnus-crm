"use client";

import dynamic from "next/dynamic";
import { CalvanaBookingDialog } from "@/components/calvana/booking-dialog";
import { SecondOpinionCard } from "@/components/second-opinion/meeting-card";
import { WhatTheySaidCard } from "@/components/call-insights/what-they-said-card";
import { CallNotesCard } from "./call-notes-card";

import { useState } from "react";
import { useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { format } from "date-fns";
import { ShuffleIcon } from "lucide-react";
import type { Doc, Id } from "@/convex/_generated/dataModel";
import { ProgramSelect } from "@/app/workspace/closer/_components/program-select";
import { callProgramLabel } from "@/lib/meeting-program";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogTitle, DialogHeader, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { useBreadcrumbTrail } from "@/hooks/use-breadcrumbs";
import { useNow } from "@/hooks/use-now";
import { useOutcomeEligibility } from "@/hooks/use-outcome-eligibility";
import { formatCurrency } from "@/lib/format-currency";
import { isAwaitingOutcome, isDealWon } from "@/lib/deal-controls";
import { CallStrip } from "./call-strip";
import { DealCard } from "./deal-card";
import { DealWonCard } from "./deal-won-card";
import { LocalTime } from "./local-time";
import { RecordingCard } from "@/components/fathom/recording-card";
import { MeetingComments } from "./meeting-comments";
import { OutcomeSection } from "./outcome-section";
import { PaymentLinksPanel } from "./payment-links-panel";
import { PersonCard } from "./person-card";
import { PotentialDuplicateBanner } from "./potential-duplicate-banner";
import { PrepCard } from "./prep-card";
import { RescheduleChainBanner } from "./reschedule-chain-banner";
import type { MeetingDetail, MeetingDetailMode } from "./meeting-detail-types";

const CalvanaContactDialog = dynamic(() =>
  import("@/components/calvana/contact-dialog").then(m => m.CalvanaContactDialog),
);

type MeetingDetailViewProps = {
  detail: MeetingDetail;
  mode: MeetingDetailMode;
  viewerRole: Doc<"users">["role"];
  onStatusChanged?: () => Promise<void>;
};

/** "Booked via Calendly · Intro call · Rescheduled". */
function bookedViaLine(detail: MeetingDetail): string {
  const { meeting, eventTypeName } = detail;
  const calvana = meeting.bookingProvider === "calvana";
  const parts = [calvana ? "Booked via Calvana" : "Booked via Calendly"];
  if (eventTypeName && !calvana) parts.push(eventTypeName);
  if (meeting.rescheduledFromMeetingId) parts.push("Rescheduled");
  else if (meeting.callClassification === "follow_up") parts.push("Follow-up call");
  return parts.join(" · ");
}

/** The amount paid on a won deal, when every payment is in one currency. */
function paidValue(detail: MeetingDetail): string | null {
  const { opportunity, payments } = detail;
  if (!isDealWon(opportunity) || payments.length === 0) return null;
  const currency = payments[0].currency;
  if (payments.some((payment) => payment.currency !== currency)) return null;
  const total = payments.reduce((sum, payment) => sum + payment.amount, 0);
  return formatCurrency(total, currency);
}

/**
 * The meeting page, shared by the closer's page and the admin twin: the call
 * as a board row, the outcome question, prep and comments on the left, and
 * the deal, the person and the recording on the right. The page is a
 * container: below 56rem (a half-screen window, a zoomed-in browser) the
 * right column moves under the left. `mode` picks which mutations the
 * outcome actions call.
 */
export function MeetingDetailView({
  detail,
  mode,
  viewerRole,
  onStatusChanged,
}: MeetingDetailViewProps) {
  const now = useNow();
  const eligible = useOutcomeEligibility(detail.meeting);
  const [showPayments, setShowPayments] = useState(false);
  const {
    meeting,
    opportunity,
    lead,
    potentialDuplicate,
    reassignmentInfo,
    rescheduledFromMeeting,
    paymentLinks,
    payments,
    activeFollowUp,
  } = detail;
  const meetingDetailBasePath =
    mode === "admin" ? "/workspace/pipeline/meetings" : "/workspace/closer/meetings";
  useBreadcrumbTrail([
    mode === "admin"
      ? { label: "Pipeline", href: "/workspace/pipeline" }
      : { label: "Today", href: "/workspace/closer" },
    {
      label: `${lead?.fullName ?? meeting.leadName ?? "Unknown person"} · ${format(meeting.scheduledAt, "MMM d")} call`,
      href: `${meetingDetailBasePath}/${meeting._id}`,
    },
  ]);

  // Before the outcome window opens, prep comes first.
  const beforeCall =
    meeting.status === "scheduled" &&
    isAwaitingOutcome(opportunity) &&
    activeFollowUp === null &&
    viewerRole === "closer" &&
    !eligible;
  const dealWon = isDealWon(opportunity) && payments.length > 0;

  const outcome = (
    <OutcomeSection
      mode={mode}
      viewerRole={viewerRole}
      detail={detail}
      eligible={eligible}
      onStatusChanged={onStatusChanged}
      onShowPayments={() => setShowPayments(true)}
    />
  );
  const prep = <PrepCard leadId={lead._id} answers={detail.bookingAnswers} />;

  return (
    <div className="@container flex flex-col gap-3.5 short:gap-3">
      <CallStrip
        meeting={meeting}
        now={now}
        leadName={lead.fullName ?? lead.email ?? "Unknown person"}
        bookedVia={bookedViaLine(detail)}
        programName={callProgramLabel(meeting, opportunity.firstBookingProgramName) ?? null}
        programValue={paidValue(detail)}
      />

      {meeting.bookingProvider === "calvana" ? (
        <section className="flex flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm">
          <div className="min-w-0 flex-1">
            <p className="font-medium">Calvana · {meeting.calvanaConfirmed ? "Confirmed" : "Unconfirmed"}</p>
            {meeting.calvanaFree ? (
              <p className="text-amber-700 dark:text-amber-300">This time is open to other bookings. Check for overlapping calls.</p>
            ) : null}
            <p className="text-muted-foreground">
              {meeting.calvanaEvidence?.outcome || meeting.calvanaEvidence?.attendance
                ? "Attendance reported by Calvana · " +
                  [meeting.calvanaEvidence.attendance, meeting.calvanaEvidence.outcome]
                    .filter(Boolean).join(" · ").replaceAll("_", " ") + ". Record the result in Magnus."
                : "Use your calendar invitation to join as host."}
            </p>
          </div>
          {meeting.bookingProgramMappingStatus === "direct" && (
            <DirectProgram
              key={meeting._id}
              meeting={meeting}
              canChoose={eligible && isAwaitingOutcome(opportunity)}
              onSaved={onStatusChanged}
            />
          )}
          {meeting.calvanaProspectId ? <CalvanaContactDialog meetingId={meeting._id} /> : null}
          <CalvanaBookingDialog meetingId={meeting._id} />
        </section>
      ) : null}

      {eligible && opportunity.stage==="closed" && (opportunity.outcome==="won" || opportunity.outcome==="lost") ? (
        <AttendanceOnly key={meeting._id + opportunity.outcome} meeting={meeting} outcome={opportunity.outcome} />
      ) : null}

      {potentialDuplicate ? (
        <PotentialDuplicateBanner
          duplicateLead={potentialDuplicate}
          currentLeadName={lead.fullName}
          opportunityId={opportunity._id}
          currentLeadId={lead._id}
        />
      ) : null}

      {reassignmentInfo ? (
        <Alert className="py-2">
          <ShuffleIcon className="size-4" aria-hidden />
          <AlertDescription>
            Reassigned from{" "}
            <span className="font-medium text-foreground">
              {reassignmentInfo.reassignedFromCloserName}
            </span>{" "}
            on <LocalTime at={reassignmentInfo.reassignedAt} pattern="MMM d, h:mm a" />:{" "}
            {reassignmentInfo.reason}
          </AlertDescription>
        </Alert>
      ) : null}

      {rescheduledFromMeeting ? (
        <RescheduleChainBanner
          rescheduledFromMeeting={rescheduledFromMeeting}
          meetingDetailBasePath={meetingDetailBasePath}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-3.5 @4xl:grid-cols-[minmax(0,1fr)_20rem] @4xl:gap-x-5 @6xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-w-0 flex-col gap-3.5">
          {beforeCall ? (
            <>
              {prep}
              {outcome}
            </>
          ) : (
            <>
              {outcome}
              {prep}
            </>
          )}
          {paymentLinks && paymentLinks.length > 0 ? (
            <PaymentLinksPanel paymentLinks={paymentLinks} />
          ) : null}
          <WhatTheySaidCard meetingId={meeting._id} />
          <SecondOpinionCard meetingId={meeting._id} />
          <CallNotesCard opportunityId={opportunity._id} />
          <MeetingComments meetingId={meeting._id} />
        </div>

        <div className="flex min-w-0 flex-col gap-3.5">
          <DealCard detail={detail} />
          <PersonCard detail={detail} />
          <RecordingCard
            meetingId={meeting._id}
            initialLink={meeting.fathomLink ?? ""}
            savedAt={meeting.fathomLinkSavedAt}
          />
        </div>
      </div>

      {dealWon ? (
        <Dialog open={showPayments} onOpenChange={setShowPayments}>
          <DialogContent className="max-h-[80vh] max-w-lg overflow-y-auto p-0">
            <DialogTitle className="sr-only">Payment details</DialogTitle>
            <DealWonCard payments={payments} />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

function DirectProgram({ meeting, canChoose, onSaved }: {
  meeting: Doc<"meetings">;
  canChoose: boolean;
  onSaved?: () => Promise<void>;
}) {
  const assign = useMutation(api.closer.meetingDetail.assignCallProgram);
  const [open, setOpen] = useState(false);
  const [programId, setProgramId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  if (meeting.callProgram) {
    return <span className="text-sm wrap-anywhere">Discussed · {meeting.callProgram.name}</span>;
  }
  if (!canChoose || meeting.soldProgramId) return null;

  async function save() {
    if (!programId || busy) return;
    setBusy(true);
    try {
      await assign({ meetingId: meeting._id, programId: programId as Id<"tenantPrograms"> });
      setOpen(false);
      await onSaved?.();
    } catch (err) {
      setError(err instanceof ConvexError && typeof err.data === "string"
        ? err.data : "Couldn’t save the program. Refresh the call and check that it’s still current.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => {
        setError("");
        setProgramId(undefined);
        setOpen(true);
      }}>Choose call program</Button>
      <Dialog open={open} onOpenChange={(value) => { if (!busy) setOpen(value); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Which program did you discuss?</DialogTitle>
            <DialogDescription>
              This saves your choice on this Direct call. You can also leave it unassigned and choose a program at the sale.
            </DialogDescription>
          </DialogHeader>
          <ProgramSelect className="w-full" value={programId ?? ""} onChange={setProgramId} disabled={busy} />
          <p className="text-sm text-muted-foreground">You can save this choice once. You’ll confirm the sold program separately when recording payment.</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
            <Button disabled={!programId || busy} onClick={save}>Save call program</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function AttendanceOnly({meeting,outcome}:{meeting:Doc<"meetings">;outcome:"won"|"lost"}) {
  const record=useMutation(api.closer.meetingActions.recordAttendance);
  const [choice,setChoice]=useState<"held"|"no_show"|null>(null);
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  async function submit() {
    if (!choice || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await record({meetingId:meeting._id,scheduledAt:meeting.scheduledAt,status:choice,expectedOutcome:outcome});
      setChoice(null);
    } catch {setFailed(true);}
    finally {setBusy(false);}
  }
  return (
    <section className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-4">
      <div className="grow text-sm">
        <p className="font-medium">Record attendance only</p>
        <p className="text-muted-foreground">The deal stays {outcome}. Any payments stay on their original call.</p>
      </div>
      <Button size="sm" variant="outline" onClick={()=>setChoice("no_show")}>No-show</Button>
      <Button size="sm" onClick={()=>setChoice("held")}>Call held</Button>
      <Dialog open={choice!==null} onOpenChange={open=>{if(!busy && !open){setChoice(null);setFailed(false);}}}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{choice==="held" ? "Mark this call as held?" : "Mark this call as a no-show?"}</DialogTitle>
            <DialogDescription>Only attendance for this invitation will change. The deal stays {outcome}.</DialogDescription>
          </DialogHeader>
          {failed ? <p role="alert" className="text-sm text-destructive">Unable to save. Refresh and check the call and deal before trying again.</p> : null}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={()=>{setChoice(null);setFailed(false);}}>Cancel</Button>
            <Button disabled={busy} onClick={submit}>Save attendance</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
