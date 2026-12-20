# Calvana objects

[Calvana index](../index.md) · [Calvana documentation](https://app.calvana.com/docs/reference/objects) · Updated November 26, 2026 · Saved 2026-12-20

The records Calvana keeps for a sales team, with the field names Zapier payloads and message templates use. HubSpot and GoHighLevel use their own property names, listed on their pages. Every record belongs to one workspace, the Calvana account of one team.

> **For a direct API integration**, see [v1 schemas](../api/schemas.md) and [webhook event types](../api/webhooks.md#events). This page covers workflow and integration names.

[Prospect](#prospect) · [Submission](#submission) · [Booking](#booking) · [Attribution](#attribution) · [Host](#host) · [Calendar](#calendar) · [Form and answers](#form) · [Outcome](#outcome) · [Notes and messages](#notes-messages)

<a id="prospect"></a>

## Prospect

The person who books a call. A workspace has one prospect per email, or per phone for a prospect who gave no email, and the prospect holds their bookings, notes and messages.

| Field | Type | What it holds |
| --- | --- | --- |
| `prospect.id` | UUID | Calvana's id for the prospect. It never changes. |
| `prospect.first_name` | Text | First name, as typed on the form or edited later. |
| `prospect.last_name` | Text | Last name. |
| `prospect.name` | Text | First and last name together. |
| `prospect.email` | Text | The prospect's email, stored in lowercase. Unique within the workspace. |
| `prospect.phone` | Text | E.164, such as +447700900123. |

### Form progress

How far the prospect got on their latest submission. Calvana sends this only to HubSpot, as `calvana_form_progress`.

| Value | Meaning |
| --- | --- |
| `partial` | They gave some answers and haven't reached the calendar. |
| `qualified` | They reached the calendar, then left without picking a time. |
| `disqualified` | The form turned them away. |
| `booked` | They booked a call. |

<a id="submission"></a>

## Submission

One go at a booking form, saved from the moment the prospect gives their details. A submission that reaches a time becomes that booking and keeps its id. One that stops before a time stays a submission, and Calvana can send the prospect a link to finish it.

| Field | Type | What it holds |
| --- | --- | --- |
| `booking.id` | UUID | The submission's id. It stays the same if the prospect books. |
| `booking.created_at` | ISO 8601 | When the prospect gave their details. |
| `booking.resume_link` | URL | Takes the prospect back to where they stopped on the form. Null once the submission is booked. |
| `submission.completed_at` | ISO 8601 | When the prospect finished the form. Null if they left mid-form, so it tells a finished but unbooked submission from an abandoned one. |
| `submission.user_agent` | Text | The prospect's browser. Null when Calvana didn't record one. |
| `submission.page_url` | URL | The page the form ran on, scheme, host and path. For an embed it is your page. Null in the Iframe layout. |

The `submission` keys are on Zapier's form triggers and Find Submission. Webhooks and the API name them `completed_at`, `user_agent` and `page_url` on the submission.

> **Why these keys start with booking.** Calvana keeps a submission and the booking it turns into as one record, so integrations send a submission under `booking`. In a `booking_abandoned` Zap, `booking` holds the unfinished submission: its id, `created_at` and `resume_link`, with no time or call links. Calvana's own message templates use the same link as `{{booking.resume_link}}`.

<a id="booking"></a>

## Booking

One booked call. A booking belongs to one prospect, one calendar and one host.

| Field | Type | What it holds |
| --- | --- | --- |
| `booking.id` | UUID | Calvana's id for the booking. |
| `booking.created_at` | ISO 8601 | When Calvana first saved it. For a booking made from a submission, that is when the prospect gave their details. |
| `booking.start_at` | ISO 8601 | The call's start, in UTC. |
| `booking.end_at` | ISO 8601 | The call's end, in UTC. |
| `booking.timezone` | IANA zone | The zone the prospect booked in, such as Europe/London. |
| `booking.start_label` | Text | The call's start in the prospect's zone, ready for a message, such as Saturday 17th October, 11:00am EDT. 12 or 24-hour, as the workspace shows times. |
| `booking.manage_link` | URL | The prospect's page for the call, where they confirm, cancel or reschedule. |
| `booking.confirm_link` | URL | Confirms the call when opened. |
| `booking.join_link` | URL | Calvana's join page, which opens the call in Zoom or Google Meet. |

A cancelled call is still a booking. Its [outcome](#outcome) says how it ended.

<a id="attribution"></a>

## Attribution

Where the prospect came from, on a submission and the booking it becomes. Calvana keeps the first address the prospect opened the form at, so a later visit through another link changes nothing. An embedded form reads the query of the page it sits on.

| Field | Type | What it holds |
| --- | --- | --- |
| `attribution.channel` | Text | The channel link's name, the value of ?via= on the link, such as instagram. Null without one. |
| `attribution.utm_source` | Text | Also utm_medium, utm_campaign, utm_term and utm_content: the five standard UTMs, each null when the address lacked it. |
| `attribution.url_params` | Object | Every query parameter on the address, UTMs included, such as ref or affiliate_id. utm_\* keys are lowercase; other keys keep their case. Calvana's own keys are left out; the API's webhooks page lists them. {} without any. |

<a id="host"></a>

## Host

The team member a booking is on: a Closer or a Setter. Older bookings can be on an Owner, from before Owners stopped taking calls. Integrations match hosts to their own users by email.

| Field | Type | What it holds |
| --- | --- | --- |
| `host.name` | Text | The team member's name. |
| `host.email` | Text | The email they sign in to Calvana with. |

<a id="calendar"></a>

## Calendar

A bookable call setup: its length, buffers, booking window and the hosts who take its calls.

| Field | Type | What it holds |
| --- | --- | --- |
| `calendar.id` | UUID | Calvana's id for the calendar. |
| `calendar.name` | Text | Its name, such as Strategy call. |
| `calendar.duration` | Minutes | How long its calls last. |

<a id="form"></a>

## Form and answers

The booking form a prospect fills in before they pick a time. Its answers route the prospect to a calendar, or turn them away.

| Field | Type | What it holds |
| --- | --- | --- |
| `form.id` | UUID | Calvana's id for the form. |
| `form.name` | Text | The form's name. |
| `answers` | Object | Each answer keyed by its question's text, such as "Team size": "11-50". A multi-pick answer is its picks joined with commas, and a Checkbox (yes or no) answer is "true" or "false". |
| `answers_text` | Text | Every answer on its own line, as "Question: answer". |

Question types: Short text, Paragraph, Email, Phone, Dropdown, Multiple choice (one pick, or many with Allow multiple answers), Checkbox (yes or no), Country and Website. A Website answer is saved with https:// in front when the prospect left it out.

<a id="outcome"></a>

## Outcome

How a booked call ended, one per booking. Calvana works it out from who joined the call's Zoom or Google Meet meeting, a cancel, or a showed or no-show mark on the GoHighLevel appointment. Nobody picks it from a list.

| outcome.status | Label | Meaning |
| --- | --- | --- |
| `conducted` | Conducted | The prospect was in the Zoom meeting or the Google Meet call. |
| `showed` | Showed (missed by team) | The prospect came and the team wasn't there for him: the host never came, came after he left, or never admitted him from Zoom's waiting room or into a Google Meet call he was sent to. |
| `no_show_prospect` | No show (prospect) | The team was there and the prospect never came. |
| `no_show_both` | No show (prospect + team) | Neither the prospect nor the team came. |
| `cancelled` | Cancelled | The host or the prospect cancelled, or a calendar invite was declined. |

A booked call with no outcome reads Upcoming before it ends and Unknown after. One nobody joined reads No show (prospect + team) even when it has no outcome, because it ended before Calvana stored this one or while the host's Zoom was disconnected. Calls settled before these statuses may carry `no_show_host` (No show (team)), which reads as Showed (missed by team). Zapier never sends `cancelled` in `outcome.status`. A cancel arrives as a Booking Cancelled trigger instead. Zapier's `outcome.label` keeps No show for `no_show_prospect`.

<a id="notes-messages"></a>

## Notes and messages

- **Note.** Text a team member writes on a prospect, with its author. Notes can be edited and deleted.
- **Message.** An SMS, iMessage or email Calvana sends a prospect, or an SMS or iMessage reply the prospect sends back. Email replies aren't captured. Alerts Calvana sends a host are separate and never part of the prospect's messages.
