# Events

[Calvana index](../index.md) · [Calvana documentation](https://app.calvana.com/docs/reference/events) · Updated November 26, 2026 · Saved 2026-12-20

An event is a moment Calvana reports to other systems, such as a prospect booking a call or the call's meeting showing how it ended. These events drive Calvana's own workflows, and most are Zapier triggers too.

> **For a direct API integration**, see [v1 schemas](../api/schemas.md) and [webhook event types](../api/webhooks.md#events). This page covers workflow and integration names.

[Along a booking](#lifecycle) · [Every event](#events) · [Where each event goes](#destinations)

<a id="lifecycle"></a>

## Along a booking

Most events follow one prospect from the form to the end of their call. Each arrow below is a step, and the key beside it is the event Calvana reports when the step happens.

```mermaid
flowchart TD
    Open[Form opened] --> Details[Email or phone given]
    Details -->|prospect_disqualified| Disqualified[Turned away]
    Details -->|booking_abandoned| Abandoned[Left without booking]
    Details -->|booking_created| Booked
    Booked -->|booking_confirmed| Confirmed
    Booked -.-> Call[In the call]
    Confirmed --> Call
    Call -->|outcome_marked| Ended
    Booked & Confirmed -->|booking_rescheduled_by_host or booking_rescheduled_by_prospect| Moved[Booked at a new time]
    Booked & Confirmed -->|booking_cancelled_by_host or booking_cancelled_by_prospect or booking_cancelled| Cancelled
    Call --- Join[rep_joined_call and prospect_joined_call]
```

A prospect's path through Calvana. Confirming is optional, so the dashed line takes a booked call straight to the call. A call can be moved or cancelled while it is booked or confirmed.

<a id="events"></a>

## Every event

Each event carries the prospect, host, calendar, form, booking and answers as they are when it fires. The [Calvana objects](objects.md) page lists their fields.

| Key | Name in Calvana | When it fires |
| --- | --- | --- |
| `booking_created` | New booking created | A prospect books a call. |
| `booking_confirmed` | Booking confirmed | A prospect confirms they will attend. |
| `booking_rescheduled_by_host` | Rescheduled by host | A host moves a booked call to another time. |
| `booking_rescheduled_by_prospect` | Rescheduled or brought forward by prospect | A prospect moves their booked call, later or earlier, or undoes a bring-forward. Carries the move, rescheduled or brought forward. |
| `booking_cancelled_by_host` | Cancelled by host | A host cancels a booked call. |
| `booking_cancelled_by_prospect` | Cancelled by prospect | A prospect cancels their booked call. |
| `booking_cancelled` | Cancelled | A host or the prospect cancels a booked call, next to the event of whoever cancelled. Workflows only, not in Zapier. |
| `rep_joined_call` | Rep joined call | The host joins the call. |
| `prospect_joined_call` | Prospect joined call | The prospect joins the call. |
| `call_started` | Call started | The host and the prospect are both in the call, once per call time. Workflows only, not in Zapier. |
| `marked_as_free` | Marked as free | A call goes from not free to free: a form rule at booking, a team member, Auto-free, or an undone Mark busy. A cancel doesn't count. Workflows only, not in Zapier. |
| `outcome_marked` | Outcome marked | Calvana settles how a call ended from who joined its Zoom or Google Meet meeting, or from a showed or no-show mark on the GoHighLevel appointment. Carries the outcome. |
| `prospect_disqualified` | Disqualified | A form turns a prospect away instead of offering a call. |
| `booking_abandoned` | Abandoned booking | A prospect gives their details on a form, then leaves without booking. Carries the resume link. |

<a id="destinations"></a>

## Where each event goes

Zapier receives every event but booking_cancelled, call_started and marked_as_free as its own trigger. HubSpot and GoHighLevel don't receive events. They sync the booking or form change behind each one, and the table shows what that change does there. A host change or an un-cancel also updates them, with no event. Any event can start a Calvana workflow, and a workflow step can post to Slack. The built-in Slack alerts are off until you switch them on.

| Event | HubSpot | GoHighLevel | Built-in Slack alert |
| --- | --- | --- | --- |
| `booking_created` | Contact and meeting | Contact, appointment, Booked stage | New booking alert |
| `booking_confirmed` | Nothing | Nothing | None |
| `booking_rescheduled_by_host`<br>`booking_rescheduled_by_prospect` | Meeting updated | Appointment moved | Rescheduled alert, on every move |
| `booking_cancelled_by_host`<br>`booking_cancelled_by_prospect`<br>`booking_cancelled` | Meeting outcome Canceled | Appointment cancelled, Cancelled stage | Cancelled alert on booking_cancelled |
| `rep_joined_call`<br>`prospect_joined_call`<br>`call_started` | Nothing | Nothing | None |
| `marked_as_free` | Nothing | Nothing | None |
| `outcome_marked` | Meeting outcome | Appointment status (none when the team missed it), the outcome's stage | None |
| `prospect_disqualified` | Form progress Disqualified | Disqualified stage | None |
| `booking_abandoned` | Form progress Partial or Qualified | Didn't book stage | None |

The last two rows reach a CRM only while its "No booking" or "Prospects who didn't book" switch is on. Stages are the ones you map in GoHighLevel's Sync tab.
