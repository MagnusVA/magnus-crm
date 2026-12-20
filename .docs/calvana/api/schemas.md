# Calvana API schemas

[Calvana index](../index.md) · [Operations](reference.md) · [Schemas](schemas.md) · [Webhook payloads](webhook-payloads.md)

[OpenAPI 3.1.0](https://api.calvana.com/v1/openapi.json) · Calvana `1.0.0-beta` · Saved 2026-12-20

The [API reference](https://app.calvana.com/docs/api/reference) uses these request and response models. A required field can still accept `null` where its type allows it. [Open enums](versioning.md#enums) can gain values.

| Area | Models |
| --- | --- |
| Bookings | [Booking](#booking) · [BookingList](#bookinglist) · [BookingLinks](#bookinglinks) · [BookingAssignment](#bookingassignment) · [Conferencing](#conferencing) · [Confirmation](#confirmation) · [Outcome](#outcome) · [ContactGiven](#contactgiven) · [UrlParams](#urlparams) |
| Booking changes | [CreateBookingInput](#createbookinginput) · [ChangeHostInput](#changehostinput) · [CancelBookingInput](#cancelbookinginput) · [RescheduleBookingInput](#reschedulebookinginput) |
| Calendars and availability | [Calendar](#calendar) · [CalendarList](#calendarlist) · [CalendarHealthState](#calendarhealthstate) · [CalendarSummary](#calendarsummary) · [CalendarHost](#calendarhost) · [AddCalendarHostInput](#addcalendarhostinput) · [Availability](#availability) · [AvailabilityDay](#availabilityday) · [Slot](#slot) |
| Forms and routing | [Form](#form) · [FormList](#formlist) · [FormSummary](#formsummary) · [Question](#question) · [Answer](#answer) · [AnswerInput](#answerinput) · [ContactFieldEnum](#contactfieldenum) · [RouteInput](#routeinput) · [RouteResult](#routeresult) |
| Prospects and submissions | [Prospect](#prospect) · [ProspectList](#prospectlist) · [PatchedUpdateProspectInput](#patchedupdateprospectinput) · [Submission](#submission) · [SubmissionList](#submissionlist) · [Note](#note) · [NoteList](#notelist) · [CreateNoteInput](#createnoteinput) |
| Workspace and team | [Workspace](#workspace) · [CustomRole](#customrole) · [Member](#member) · [MemberSummary](#membersummary) · [MemberList](#memberlist) · [DeactivateMemberInput](#deactivatememberinput) · [RoleEnum](#roleenum) · [TimeFormatEnum](#timeformatenum) · [Invite](#invite) · [InviteList](#invitelist) · [InviteRoleEnum](#inviteroleenum) · [CreateInviteInput](#createinviteinput) |
| Event log | [Event](#event) · [EventActor](#eventactor) · [EventData](#eventdata) · [EventList](#eventlist) · [DeletedObject](#deletedobject) |
| Event payloads | [BookingEvent](#bookingevent) · [BookingEventData](#bookingeventdata) · [SubmissionEvent](#submissionevent) · [SubmissionEventData](#submissioneventdata) · [ProspectEvent](#prospectevent) · [ProspectEventData](#prospecteventdata) · [NoteEvent](#noteevent) · [NoteEventData](#noteeventdata) · [DeletedObjectEvent](#deletedobjectevent) · [DeletedObjectEventData](#deletedobjecteventdata) |
| Webhook endpoints | [WebhookEndpoint](#webhookendpoint) · [WebhookEndpointList](#webhookendpointlist) · [WebhookEndpointWithSecret](#webhookendpointwithsecret) · [WebhookOwner](#webhookowner) · [WebhookFilters](#webhookfilters) · [ChangedByEnum](#changedbyenum) · [WebhookFiltersInput](#webhookfiltersinput) · [CreateWebhookEndpointInput](#createwebhookendpointinput) · [PatchedUpdateWebhookEndpointInput](#patchedupdatewebhookendpointinput) · [RotateSecretInput](#rotatesecretinput) · [SendTestEventInput](#sendtesteventinput) |
| Delivery and replay | [WebhookAttempt](#webhookattempt) · [WebhookAttemptList](#webhookattemptlist) · [WebhookDelivery](#webhookdelivery) · [WebhookDeliveryList](#webhookdeliverylist) · [Replay](#replay) · [ReplayInput](#replayinput) |
| Analytics filters | [AnalyticsOptions](#analyticsoptions) · [AnalyticsDefinition](#analyticsdefinition) · [AnalyticsDimension](#analyticsdimension) · [AnalyticsCalendar](#analyticscalendar) · [AnalyticsForm](#analyticsform) · [AnalyticsValues](#analyticsvalues) · [AnalyticsValue](#analyticsvalue) |
| [Analytics reports](reference.md#analytics) | [AnalyticsSummary](#analyticssummary) · [AnalyticsNumber](#analyticsnumber) · [AnalyticsInterval](#analyticsinterval) · [AnalyticsBreakdown](#analyticsbreakdown) · [AnalyticsRow](#analyticsrow) · [AnalyticsRate](#analyticsrate) · [AnalyticsCallList](#analyticscalllist) · [AnalyticsCall](#analyticscall) · [AnalyticsCancelReason](#analyticscancelreason) |
| Analytics capacity | [AnalyticsCapacity](#analyticscapacity) · [AnalyticsSeats](#analyticsseats) · [AnalyticsCapacitySlots](#analyticscapacityslots) · [AnalyticsCapacitySlot](#analyticscapacityslot) · [AnalyticsCounts](#analyticscounts) · [AnalyticsHeatmap](#analyticsheatmap) · [AnalyticsHeatmapCell](#analyticsheatmapcell) |
| Feedback | [Feedback](#feedback) · [SendFeedbackInput](#sendfeedbackinput) |
| Errors | [Problem](#problem) · [FieldError](#fielderror) |

## AddCalendarHostInput

The member to add as a host.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `member_id` | string<br>min length `1`<br>max length `20000` | Yes | The member, an ID starting `mem_`. One this workspace doesn't have answers 404. They must be active and take calls: a closer, a setter, or an Owner or Admin in no other workspace.<br>Example `"mem_01kb3s3xqf8r2t9w6vbm4n7c5d"` |

## AnalyticsBreakdown

The rates split by a dimension.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_breakdown"` | Yes | Always "analytics_breakdown". |
| `start_date` | string (`date`) | Yes | The first day counted. |
| `end_date` | string (`date`) | Yes | The last day counted. |
| `timezone` | string | Yes | The IANA time zone the days are in. |
| `compare_start_date` | string (`date`) | Yes | The first day compared with. |
| `compare_end_date` | string (`date`) | Yes | The last day compared with. |
| `dimension` | string | Yes | What the rows split by. |
| `second_dimension` | string or null | Yes | What each value is split by. Null when only by one. |
| `total` | [AnalyticsCounts](schemas.md#analyticscounts) | Yes | Every call of the range, to compare a row with the average. It also counts calls without a value. |
| `rows` | Array of [AnalyticsRow](schemas.md#analyticsrow) | Yes | In the dimension's own order, such as Monday to Sunday, or else the most calls first. |
| `rows_left_out` | integer | Yes | Rows past `max_rows`. Narrow with `filters` or raise `max_rows` to see them. |

## AnalyticsCalendar

A calendar as one form books it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `calendar_id` | string | Yes | The calendar's ID, which starts `cal_`. |
| `name` | string | Yes | The calendar's name. |
| `bookings` | integer | Yes | Its calls through this form over the last year and the year ahead. |

## AnalyticsCall

A booking at one time it had, as Analytics counts it. A booking that moved has one for each time, the earlier
ones `rescheduled`.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_call"` | Yes | Always "analytics_call". |
| `booking_id` | string | Yes | The booking's ID, which starts `bkg_`. |
| `prospect_id` | string | Yes | The prospect's ID, which starts `pro_`. |
| `prospect_name` | string or null | Yes | The prospect's name. Null without the `bookings:read` scope. |
| `start_at` | string (`date-time`) | Yes | When the call was to start, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `booked_at` | string (`date-time`) | Yes | When the booking was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `state` | Open enum (`showed`, `no_show`, `cancelled`, `rescheduled`, `scheduled`, `unknown`) | Yes | How the call counts.<br>• `showed`: the prospect showed up.<br>• `no_show`: the prospect didn't.<br>• `cancelled`: it was cancelled.<br>• `rescheduled`: it moved away from this time.<br>• `scheduled`: it hasn't happened yet.<br>• `unknown`: its time passed and nobody recorded how it went. |
| `host_member_id` | string | Yes | The host's ID, which starts `mem_`. |
| `host_name` | string | Yes | The host's name. |
| `calendar_id` | string | Yes | The calendar's ID, which starts `cal_`. |
| `form_id` | string or null | Yes | The form it was booked through. Null when outside any form. |
| `grade` | string or null | Yes | The prospect's grade, such as "A+". Null without one. |
| `phone_country` | string or null | Yes | The ISO 3166-1 country of the prospect's phone number. Null when unknown. |
| `confirmed_by` | Open enum (`prospect`, `team`) or null | Yes | Who confirmed the call. Null when nobody did.<br>• `prospect`: the prospect did.<br>• `team`: the team did. |
| `cancelled_by` | Open enum (`prospect`, `team`) or null | Yes | Who cancelled the call. Null when nobody did.<br>• `prospect`: the prospect did.<br>• `team`: the team did. |
| `cancel_reasons` | Array of string | Yes | The reasons given for cancelling. |
| `earlier_moves` | integer | Yes | How often the booking had moved before it got this time. |
| `call_minutes` | integer or null | Yes | How long the call ran, when Calvana saw it. Null otherwise. |

## AnalyticsCallList

A page of calls, the latest start first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [AnalyticsCall](schemas.md#analyticscall) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## AnalyticsCancelReason

Why calls were cancelled.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `reason` | string | Yes | The reason given, or that none was. |
| `cancelled_by` | Open enum (`prospect`, `team`) | Yes | Who cancelled.<br>• `prospect`: the prospect did.<br>• `team`: the team did. |
| `bookings` | integer | Yes | The cancelled calls that gave it. A call with two reasons counts in both. |

## AnalyticsCapacity

How full the calendars are, ahead and over a date range.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_capacity"` | Yes | Always "analytics_capacity". |
| `start_date` | string (`date`) | Yes | The first day counted. |
| `end_date` | string (`date`) | Yes | The last day counted. |
| `timezone` | string | Yes | The IANA time zone the days are in. |
| `target_percent` | integer | Yes | The booked percent Calvana suggests aiming for. |
| `upcoming` | Array of [AnalyticsSeats](schemas.md#analyticsseats) | Yes | Each day from yesterday to the end of the longest booking window, whatever the range. |
| `intervals` | Array of [AnalyticsSeats](schemas.md#analyticsseats) | Yes | The range up to today, by `interval`. Weeks count from `start_date`, and a month is the whole calendar month, or as much of it as has passed. |

## AnalyticsCapacitySlot

The seats at one start time.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `date` | string (`date`) | Yes | The day. |
| `start_time` | string | Yes | When it starts, as "HH:MM" on a 24-hour clock. |
| `bookable` | integer | Yes | The calls hosts could take then, the booked ones included. |
| `booked` | integer | Yes | The calls booked then. |

## AnalyticsCapacitySlots

How full each time of a day or a week is.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_capacity_slots"` | Yes | Always "analytics_capacity_slots". |
| `start_date` | string (`date`) | Yes | The first day counted. |
| `end_date` | string (`date`) | Yes | The last day counted. |
| `timezone` | string | Yes | The IANA time zone the days are in. |
| `slot_minutes` | integer | Yes | How long each slot is, in minutes. |
| `slots` | Array of [AnalyticsCapacitySlot](schemas.md#analyticscapacityslot) | Yes | The times with a seat, in order. |

## AnalyticsCounts

Every call of the range together.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `bookings` | integer | Yes | The calls that were on the calendar, also those later cancelled or moved. |
| `showed` | integer | Yes | The calls the prospect showed up to. |
| `rates` | Array of [AnalyticsRate](schemas.md#analyticsrate) | Yes | The rates asked for. |

## AnalyticsDefinition

What a rate or a number means.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | The name `metrics`, `numbers` or `number` takes. |
| `label` | string | Yes | Its name on the Analytics pages. |
| `description` | string | Yes | What it counts. |

## AnalyticsDimension

A way to split or filter calls.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `dimension` | string | Yes | The dimension as `dimension` and `filters` take it. |
| `label` | string | Yes | The dimension in words. The question itself for a form's question. |
| `form_id` | string or null | Yes | The one form whose calls have this dimension, an ID that starts `frm_`. Null when every call has it, and for `channel:direct`, which is for the calls outside any form. |
| `value_count` | integer | Yes | How many values it has. `GET /v1/analytics/values` lists them. |

## AnalyticsForm

A form and the calendars its calls are on.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `form_id` | string or null | Yes | The form's ID, which starts `frm_`. Null for the calls outside any form, which `form_id=direct` keeps. |
| `name` | string | Yes | The form's name. |
| `calendars` | Array of [AnalyticsCalendar](schemas.md#analyticscalendar) | Yes | The busiest first. |

## AnalyticsHeatmap

How calls did at each weekday and time of day.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_heatmap"` | Yes | Always "analytics_heatmap". |
| `start_date` | string (`date`) | Yes | The first day counted. |
| `end_date` | string (`date`) | Yes | The last day counted. |
| `timezone` | string | Yes | The IANA time zone the days are in. |
| `clock` | Open enum (`workspace`, `prospect`) | Yes | Whose clock the cells are on: `workspace` for `timezone`'s, or `prospect` for each prospect's own. |
| `slot_minutes` | integer | Yes | How many minutes of the day each cell is. |
| `cells` | Array of [AnalyticsHeatmapCell](schemas.md#analyticsheatmapcell) | Yes | The cells with calls, Monday first, then by time. |

## AnalyticsHeatmapCell

The calls that started in one stretch of one weekday.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `weekday` | integer | Yes | The day of the week, from `0` for Monday to `6` for Sunday, as `filters=weekday:` takes it. |
| `start_time` | string | Yes | When the cell starts, as "HH:MM" on a 24-hour clock. |
| `bookings` | integer | Yes | The calls that were on the calendar then and have had their time. |
| `showed` | integer | Yes | The calls the prospect showed up to. |
| `no_shows` | integer | Yes | The calls the prospect missed. |
| `show_percent` | number or null | Yes | Showed out of showed and no-shows, 0 to 100. Null without any. |
| `cancelled_by_prospect` | integer | Yes | The calls the prospect cancelled. |
| `cancelled_by_team` | integer | Yes | The calls the team cancelled. |
| `rescheduled` | integer | Yes | The calls that moved to another time. |
| `slots` | integer or null | Yes | The slots that could have been booked. Null on the prospect's clock. |
| `slots_filled` | integer or null | Yes | The calls that took one. It can pass `slots` where a host takes several calls at once. Null on the prospect's clock. |

## AnalyticsInterval

One point of every number's `points`.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `start_date` | string (`date`) | Yes | Its first day. |
| `end_date` | string (`date`) | Yes | Its last day. |
| `hour` | integer or null | Yes | The hour from 0 to 23 when the range is one day. Null otherwise. |

## AnalyticsNumber

One number of the summary, with the same number over the comparison dates.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `name` | string | Yes | The number's name, as `numbers` takes it. |
| `label` | string | Yes | Its name on the Analytics pages. |
| `description` | string | Yes | What it counts. |
| `unit` | Open enum (`count`, `percent`, `days`, `minutes`) | Yes | What `value` is in.<br>• `count`: a whole number.<br>• `percent`: from 0 to 100.<br>• `days`: days.<br>• `minutes`: minutes. |
| `value` | number or null | Yes | The number. Null when there is nothing to work it out from. |
| `previous_value` | number or null | Yes | The same over the comparison dates. Null when it has none. |
| `change_percent` | number or null | Yes | How far `value` is above or below `previous_value`, in percent of it. Null without one, and for `show_rate` and `confirmation_rate` under 20 completed calls. |
| `detail` | string or null | Yes | What is behind it in words, such as "62 / 80". Null when there is nothing to add. |
| `pending_bookings` | integer or null | Yes | Calls of the range that haven't happened yet and can still change it. Null when none can. |
| `points` | Array of (number or null), or null | Yes | The number for each of `intervals`, null where there are too few calls. Null without `interval`. |

## AnalyticsOptions

What Analytics can count, split and filter by in this workspace.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_options"` | Yes | Always "analytics_options". |
| `timezone` | string | Yes | The workspace's IANA time zone. |
| `today` | string (`date`) | Yes | Today in that time zone. |
| `first_call_at` | string (`date-time`) or null | Yes | When the workspace's first call was, in UTC. Null before it has one.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `metrics` | Array of [AnalyticsDefinition](schemas.md#analyticsdefinition) | Yes | The rates a breakdown answers. |
| `numbers` | Array of [AnalyticsDefinition](schemas.md#analyticsdefinition) | Yes | The numbers the summary answers. |
| `forms` | Array of [AnalyticsForm](schemas.md#analyticsform) | Yes | The forms with calls or calendars, the busiest first. |
| `dimensions` | Array of [AnalyticsDimension](schemas.md#analyticsdimension) | Yes | What calls can be split and filtered by. |

## AnalyticsRate

One rate and the counts it comes from.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `metric` | Open enum (`show`, `conducted`, `confirmation`, `cancellation`, `reschedule`) | Yes | Which rate.<br>• `show`: showed out of showed and no-shows.<br>• `conducted`: calls that ran out of showed and no-shows.<br>• `confirmation`: confirmed out of all calls.<br>• `cancellation`: cancelled out of all calls.<br>• `reschedule`: moved out of all calls. |
| `percent` | number or null | Yes | The rate, from 0 to 100. Null when `out_of` is 0. |
| `count` | integer | Yes | The calls that did it. |
| `out_of` | integer | Yes | The calls that could have. Under 10 is too few to rank by. |
| `previous_percent` | number or null | Yes | The rate over the comparison dates. Null when it has none, and on a row of two dimensions. |

## AnalyticsRow

The calls with one value of the dimension, or with one pair of values.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `value` | string | Yes | The value, as `filters` takes it. |
| `label` | string | Yes | The value in words. |
| `second_value` | string or null | Yes | The second dimension's value. Null without `second_dimension`. |
| `second_label` | string or null | Yes | That value in words. Null without `second_dimension`. |
| `bookings` | integer | Yes | The calls that were on the calendar, also those later cancelled or moved. |
| `showed` | integer | Yes | The calls the prospect showed up to. |
| `rates` | Array of [AnalyticsRate](schemas.md#analyticsrate) | Yes | The rates asked for. |

## AnalyticsSeats

Slots that could be booked and how many were.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `start_date` | string (`date`) | Yes | The first day. |
| `end_date` | string (`date`) | Yes | The last day. |
| `bookable` | integer | Yes | The slots hosts could take calls in, the booked ones included. |
| `booked` | integer | Yes | The slots that were booked. |
| `booked_percent` | number or null | Yes | Booked out of bookable, 0 to 100. Null when none could be booked. |

## AnalyticsSummary

The headline numbers of a date range beside the dates before it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_summary"` | Yes | Always "analytics_summary". |
| `start_date` | string (`date`) | Yes | The first day counted. |
| `end_date` | string (`date`) | Yes | The last day counted. |
| `timezone` | string | Yes | The IANA time zone the days are in. |
| `compare_start_date` | string (`date`) | Yes | The first day compared with. |
| `compare_end_date` | string (`date`) | Yes | The last day compared with. |
| `intervals` | Array of [AnalyticsInterval](schemas.md#analyticsinterval) or null | Yes | What each entry of `points` covers. Null without `interval`. |
| `numbers` | Array of [AnalyticsNumber](schemas.md#analyticsnumber) | Yes | The numbers asked for. |
| `cancel_reasons` | Array of [AnalyticsCancelReason](schemas.md#analyticscancelreason) | Yes | The 20 most common reasons calls of the range were cancelled for, per side. |

## AnalyticsValue

One value of a dimension. `<dimension>:<value>` in `filters` keeps the calls that have it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `value` | string | Yes | The value as `filters` takes it. |
| `label` | string | Yes | The value in words, such as a host's name. |
| `group` | string or null | Yes | The team a host or setter is listed under. Null for anything else. |
| `bookings` | integer | Yes | How many calls had it over the last year and the year ahead. |

## AnalyticsValues

The values of one dimension.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"analytics_values"` | Yes | Always "analytics_values". |
| `dimension` | string | Yes | The dimension asked for, as `filters` takes it. |
| `values` | Array of [AnalyticsValue](schemas.md#analyticsvalue) | Yes | The values calls had over the last year and the year ahead. Hosts and setters by team, anything else in the dimension's own order. |
| `values_left_out` | integer | Yes | Values past `max_values`. Send `search` to find one. |

## Answer

One answer on a submission or booking, shown under its question's current
text. Answers come in the form's question order.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `question_id` | string | Yes | The question's ID, which starts `qst_`. |
| `question_text` | string | Yes | The question's current text. Answers keep no copy of the text they were given under, so an edited question shows its new text. |
| `type` | Open enum (`text`, `website`, `long_text`, `email`, `phone`, `dropdown`, `multiple_choice`, `multi_select`, `checkbox`, `country`) | Yes | The question's type, which decides the shape of `value`. |
| `value` | string or Array of string or boolean or null | Yes | The answer, typed by question type. A `checkbox` answer is true or false, and a `multi_select` answer is a list of the options picked. Text, website, email, phone and country answers are strings. A `dropdown` or `multiple_choice` answer is the option picked, or a list when one was sent. |
| `text` | string | Yes | The answer as one line of text, as messages show it: a list joined with ", ", a checkbox as "Yes" or "No". |
| `truncated` | boolean | Yes | True only in an event payload whose answer was cut, at 2,000 characters or shorter to keep the payload under 256 KB. `GET /v1/submissions/{submission_id}` always has the full answer. |

## AnswerInput

One answer to one question of the form, as the booking page sends it.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `question_id` | string<br>min length `1`<br>max length `20000` | Yes | The question's ID, which starts `qst_`, from `GET /v1/forms/{form_id}`. A question of another form answers 400 with code `unknown_question`, and a second answer to one question with code `duplicate_answer`.<br>Example `"qst_01kaq7pqn1eh4r6tafm0qyjt6k"` |
| `value` | Any JSON | Yes | The answer. A string for a text, email, phone, country, dropdown or multiple choice question, a list of strings for a `multi_select` question, and true or false for a `checkbox`. Strings are trimmed. A number anywhere in it must be finite and fit in a signed 64-bit integer, else 400. |

## Availability

The times a prospect could book on a calendar, under the booking page's own
rules. It never names which hosts are free: routing picks the host when the
booking is made.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"availability"` | Yes | Always "availability". |
| `calendar_id` | string | Yes | The calendar's ID, which starts `cal_`. |
| `timezone` | string | Yes | The IANA time zone the days are cut in, as the request named it. |
| `days` | Array of [AvailabilityDay](schemas.md#availabilityday) | Yes | Each day in the range that has a time open, in date order. A day with none is left out, and a calendar switched off has none. |

## AvailabilityDay

One day's open times, the day cut in the time zone asked for.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `date` | string (`date`) | Yes | The day, as `YYYY-MM-DD` in the time zone asked for. |
| `slots` | Array of [Slot](schemas.md#slot) | Yes | The day's open times, earliest first. Never empty. |

## Booking

A call a prospect booked or a member placed. It shares its ID's UUID with
the submission it came from, if any.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The booking's ID, which starts `bkg_`. Its submission's ID, if any, has the same UUID. |
| `object` | `"booking"` | Yes | Always "booking". |
| `status` | Open enum (`scheduled`, `cancelled`) | Yes | Whether the call stands.<br>• `scheduled`: the call stands, upcoming or past.<br>• `cancelled`: the call was cancelled. |
| `attendance` | Open enum (`upcoming`, `unknown`, `no_show_both`, `conducted`, `showed`, `no_show_host`, `no_show_prospect`, `cancelled`) | Yes | What the app shows for the call. It moves with the clock, so it can change while the booking's `updated_at` stays.<br>• `upcoming`: the call hasn't ended, or the attendance check of its video meeting hasn't run yet.<br>• `unknown`: the call ended with no outcome.<br>• `no_show_both`: the attendance check of its video meeting found nobody. It is the outcome's `status` too, unless the host's video account was disconnected at the check: then no outcome is written.<br>• `conducted`, `showed`, `no_show_host`, `no_show_prospect` and `cancelled`: the outcome's `status`. |
| `outcome` | [Outcome](schemas.md#outcome) or null | Yes | How the call ended. Null until an outcome is written: a cancel, a host marking attendance, or Calvana's attendance check. |
| `start_at` | string (`date-time`) | Yes | When the call starts, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `end_at` | string (`date-time`) | Yes | When the call ends, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `timezone` | string | Yes | The IANA time zone the call was booked in, such as `America/Chicago`. The booking page sends the prospect's own. A reschedule through the API counts the booking window in it. |
| `calendar` | [CalendarSummary](schemas.md#calendarsummary) | Yes | The calendar the call is on. |
| `host` | [MemberSummary](schemas.md#membersummary) | Yes | The member who hosts the call. |
| `setter` | [MemberSummary](schemas.md#membersummary) or null | Yes | The setter credited with bringing the call in, named by a personal link or picked in Book a call. Null when none is. |
| `booked_by` | [MemberSummary](schemas.md#membersummary) or null | Yes | The member who placed the call with Book a call in the app. Null when the prospect booked, on the booking page or through `POST /v1/bookings`. |
| `prospect` | [ContactGiven](schemas.md#contactgiven) | Yes | The prospect, with the name and phone given on this booking. |
| `guest_emails` | Array of string | Yes | The email addresses of other guests invited to the call. Empty when there are none. |
| `form` | [FormSummary](schemas.md#formsummary) or null | Yes | The form the booking came through. Null when the booking has no submission, as for a call placed with Book a call without form answers. |
| `submission_id` | string or null | Yes | The ID of the submission the booking came from, which starts `sub_` and has the booking's UUID. Null when `form` is null. |
| `answers` | Array of [Answer](schemas.md#answer) | Yes | The submission's answers, in the form's question order. Empty when the booking has no submission. In an event payload a long answer may be cut: see `truncated`. |
| `confirmation` | [Confirmation](schemas.md#confirmation) | Yes | Whether the call is confirmed, when and how. |
| `free` | boolean | Yes | True when the call holds no seat, so the host's time stays open to other bookings. A member, a form rule or Auto-free can free a call, and a cancel frees it. |
| `reschedule_count` | integer | Yes | Reschedule credits the prospect has used on this call, counting their cancelled calls on the same calendar. A reschedule or host change through the API leaves it as it is. |
| `conferencing` | [Conferencing](schemas.md#conferencing) or null | Yes | The call's video meeting. Null on a cancelled call, and on a call with no meeting in a workspace that doesn't require its video provider. |
| `links` | [BookingLinks](schemas.md#bookinglinks) or null | Yes | The prospect's own links for this call. Null without the `links:read` scope. |
| `channel` | string or null | Yes | The channel link it came through, by the name `?via=` gives it on a booking link. Null when none. |
| `url_params` | Map to string | Yes | The query parameters on the address the prospect opened the form at: the booking link, or for an embedded form the page it sits on. UTMs, ad click IDs and your own keys, such as a visitor ID. Each value is what a browser decodes (`%2B` is `+`, a bare `+` is a space), trimmed at both ends. `utm_` keys are lower case; other keys keep their spelling.<br><br>The first set a submission gets stays on it and on its booking, through reschedules and cancels. A prospect who books the same calendar again with none of their own keeps their last booking's set there.<br><br>Left out, in any letter case: `via` (it is `channel`), `rep`, `setter`, the prefill keys `first_name`, `last_name`, `email`, `phone`, `phone_number` and `tel`, and the embed's own `form`, `eventId`, `type`, `preview`, `view`, `call`, `calvana_call`, `calvana_fbp`, `calvana_fbc` and `calvana_page`. Also left out: blank values, keys over 100 characters, values over 1,000 characters and every key past the 50th. `{}` when there are none.<br>Example `{"utm_campaign": "strategy-call", "utm_content": "vid-042", "utm_source": "youtube", "visitor_id": "v_8f2k1q"}` |
| `booked_at` | string (`date-time`) | Yes | When the call was first booked, in UTC. A reschedule keeps it. Read this field, not `created_at`, to know when a booking was made.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `created_at` | string (`date-time`) | Yes | When the booking's record was made, in UTC. For a booking made through a form, that is when the prospect started the form, the same as its submission's `created_at`, which can be minutes or days before `booked_at`.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When the booking last changed in a way this API shows, in UTC. `updated_after` and `sort=updated_at` read it.<br>Example `"2026-11-12T16:00:00.000Z"` |

## BookingAssignment

The host one of the leaver's upcoming bookings goes to.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `booking_id` | string<br>min length `1`<br>max length `20000` | Yes | One of the member's upcoming bookings, an ID starting `bkg_`. One this workspace doesn't have answers 404, and another of its bookings answers 400.<br>Example `"bkg_01kb3s6471eqya0b29krsr5ygf"` |
| `host_member_id` | string<br>min length `1`<br>max length `20000` | Yes | The member who takes the call, an ID starting `mem_`. They must be active and take calls, else 409 `host_not_pickable`.<br>Example `"mem_01kb3s3xqf8r2t9w6vbm4n7c5d"` |

## BookingEvent

An event whose `data.object` is a Booking, as a webhook delivery posts it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`booking.created`, `booking.rescheduled`, `booking.brought_forward`, `booking.cancelled`, `booking.restored`, `booking.host_changed`, `booking.confirmed`, `booking.unconfirmed`, `booking.updated`, `booking.prospect_joined`, `booking.host_joined`, `booking.outcome_recorded`) | Yes | What happened, such as `booking.created`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [BookingEventData](schemas.md#bookingeventdata) | Yes | The booking after the change, and the old values of what changed. |

## BookingEventData

The booking after the change, and the old values of what changed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | [Booking](schemas.md#booking) | Yes | The booking after the change, as `GET /v1/bookings/{booking_id}` answers it. Answers over 2,000 characters are cut, and a payload over 256 KB cuts them shorter or leaves the last ones out. Each cut answer has `truncated` true. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## BookingLinks

The prospect's own links for this booking. Each lets its holder act on the
call, so they come only with the `links:read` scope.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `manage_url` | string or null | Yes | The prospect's Manage Booking Portal for this call, where they join, confirm, cancel or reschedule it. |
| `confirm_url` | string or null | Yes | Opening it confirms the call, with confirmation source `link`. It is `manage_url` plus `/confirm`. |
| `join_url` | string or null | Yes | The join page the prospect enters the call from: `manage_url` plus `/join`. |
| `guest_url` | string or null | Yes | The guest view of the call, for anyone the prospect shares it with: its time, a Join button and Add to calendar. It changes nothing about the booking. |

## BookingList

A page of bookings.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Booking](schemas.md#booking) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## Calendar

A bookable call setup and its hosts. A form's routing books it; calendars
still being created in the app are never listed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The calendar's ID, which starts `cal_`. |
| `object` | `"calendar"` | Yes | Always "calendar". |
| `name` | string | Yes | The calendar's name, as the booking page shows it. |
| `description` | string | Yes | The calendar's description, as set in the app. "" when it has none. |
| `active` | boolean | Yes | The calendar's Active switch. False means prospects can't book it, and its availability has no days. |
| `duration_minutes` | integer | Yes | How long each call is, in minutes, 1 to 720. |
| `buffer_before_minutes` | integer | Yes | Minutes the host keeps free before each call, 0 to 720. A host may have an override set in the app, which this doesn't show. |
| `buffer_after_minutes` | integer | Yes | Minutes the host keeps free after each call, 0 to 720. A host may have an override set in the app, which this doesn't show. |
| `minimum_notice_minutes` | integer | Yes | The fewest minutes between booking and the call's start. 0 for none. |
| `booking_window_days` | integer | Yes | How many days ahead prospects may book, 1 to 365. With working days on, only those days count. Auto-Extend may extend the window. A calendar whose window is set in hours doesn't use it. |
| `host_assignment` | Open enum (`round_robin`, `capacity_weighted`, `priority`) | Yes | How routing picks the host among `hosts` who are free at the time booked, once no matching priority group has picked one.<br>• `round_robin`: the host whose last call on this calendar is oldest, or one who has had none.<br>• `capacity_weighted`: the host with the fewest bookings on this calendar.<br>• `priority`: by the weights the calendar's priority list gives each host. |
| `hosts` | Array of [CalendarHost](schemas.md#calendarhost) | Yes | The members who take this calendar's calls, by name. |
| `form_id` | string or null | Yes | The live form whose routing books this calendar, which starts `frm_`. Null when no live form does. |
| `health` | [CalendarHealthState](schemas.md#calendarhealthstate) or null | Yes | Calendar Health, as the app shows it. Null when no live form books the calendar. |
| `created_at` | string (`date-time`) | Yes | When the calendar was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |

## CalendarHealthState

Calendar Health, as the app shows it: whether prospects can book, and why not.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `state` | Open enum (`checking`, `operational`, `not_bookable`, `no_availability`, `degraded`, `down`) | Yes | Whether prospects can book the calendar now.<br>• `checking`: a check is under way and has no result yet.<br>• `operational`: prospects can book and nothing is wrong.<br>• `not_bookable`: something broken stops every booking.<br>• `no_availability`: no times to offer, though nothing is broken.<br>• `degraded`: times are offered, but some hosts are broken or prospects get no calendar invite.<br>• `down`: the form's booking page fails. |
| `reason` | string | Yes | The first problem found, as the app words it. "" when there is nothing to report. |

## CalendarHost

A host the calendar may give calls to, and how many calls they take at once.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `member` | [MemberSummary](schemas.md#membersummary) | Yes | The workspace member who takes this calendar's calls. |
| `cap` | integer<br>min `1`<br>max `4` | Yes | How many of this calendar's calls the host can hold at the same time, 1 to 4. |

## CalendarList

A page of calendars, oldest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Calendar](schemas.md#calendar) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## CalendarSummary

A calendar, as other objects name it. The full calendar is one GET away.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The calendar's ID, which starts `cal_`. |
| `name` | string | Yes | The calendar's name, as the booking page shows it. |
| `duration_minutes` | integer | Yes | How long each call on the calendar is, in minutes. |

## CancelBookingInput

Why the call was cancelled, kept trimmed on its outcome as a cancel reason.
Leave it out for no reason: a blank one is refused.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `reason` | string<br>min length `1`<br>max length `500` or null | No | Why the call was cancelled, 1 to 500 characters once trimmed. It becomes the outcome's only cancel reason. Leave it out for none: a blank one answers 400. |

## ChangeHostInput

Another host for the call at the same time. They must host its calendar.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `host_member_id` | string<br>min length `1`<br>max length `20000` | Yes | The new host, who must be free at the call's time. A member ID, which starts `mem_`. One this workspace doesn't have answers 404. One who isn't an active host of the booking's calendar, or lacks an integration the workspace requires, answers 409 `host_not_pickable`. The call's current host answers 400 with code `unchanged`. |

## ChangedByEnum

Whose changes a webhook endpoint gets booking events for. The list is closed.

* `any`: every booking event, whoever made the change.
* `prospect`: only the prospect's own changes, like a cancel from their manage link.
* `team`: every change the prospect didn't make, by members, API keys, the CRM and Calvana itself.

`any`, `prospect`, `team`

## Conferencing

The call's video meeting. `status` is `pending` until the meeting exists.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `provider` | Open enum (`zoom`, `google_meet`) | Yes | The video provider: `zoom` or `google_meet`. A call booked before the workspace switched provider can stay on the old one until Calvana moves its meeting, which sends `booking.updated`. |
| `status` | Open enum (`pending`, `ready`) | Yes | Whether the meeting exists.<br>• `pending`: the workspace requires its video provider and the meeting isn't made yet.<br>• `ready`: the meeting exists. |

## Confirmation

Whether the call is confirmed, when and how. `confirmed_at` and `source`
are null while it is unconfirmed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `confirmed` | boolean | Yes | True once the call is confirmed, by the prospect, a member, a connected CRM or this API. |
| `confirmed_at` | string (`date-time`) or null | Yes | When the call was confirmed, in UTC. Null while unconfirmed.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `source` | Open enum (`email`, `sms`, `imessage`, `calendar`, `portal`, `link`, `crm`, `member`, `api`) or null | Yes | How the confirmation came. Null while unconfirmed.<br>• `email`, `sms`, `imessage`: from a message sent that way.<br>• `calendar`: the prospect accepted the calendar invite.<br>• `portal`: the Confirm button on the Manage Booking Portal.<br>• `link`: a Confirm link whose message channel is unknown, such as one sent through Zapier, or `links.confirm_url`.<br>• `crm`: someone confirmed the call's copy in a connected CRM.<br>• `member`: a member confirmed it in the app.<br>• `api`: `POST /v1/bookings/{booking_id}/confirm`. |

## ContactFieldEnum

The prospect's contact detail a question's answer fills in. The list is closed.

* `none`: the answer fills in no contact detail.
* `first_name`: the prospect's first name.
* `last_name`: the prospect's last name.
* `email`: the prospect's email.

`none`, `first_name`, `last_name`, `email`

## ContactGiven

The prospect as given on this booking or submission: the first name, last
name and phone typed there, and the prospect's email.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The prospect's ID, which starts `pro_`. |
| `first_name` | string | Yes | The first name given on this booking or submission. "" when none was given. |
| `last_name` | string | Yes | The last name given on this booking or submission. "" when none was given. |
| `email` | string | Yes | The prospect's email, lower case. A booking or submission keeps no email of its own, so this is the prospect's. "" for a phone-only prospect. |
| `phone` | string | Yes | The phone given on this booking or submission, in E.164 form such as `+14155550123`. "" when none was given or it can't be read as a number. |

## CreateBookingInput

A booking through a live routing form, as the booking page makes one. Send
an Idempotency-Key: a retry that ran twice would book twice.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `form_id` | string<br>min length `1`<br>max length `20000` | Yes | The form to book through, which starts `frm_`. It must be live and a routing form, else 422 `form_not_live`. An ID this workspace doesn't have, or a form copy holding edits back, answers 404.<br>Example `"frm_01kaqzrjwwestt4e1szdqyj5gd"` |
| `answers` | Array of [AnswerInput](schemas.md#answerinput) | Yes | The prospect's answers, at most one per question. They must give the prospect's email and name, else 400 with code `contact_missing`, and reach a calendar, else 400 with code `incomplete_answers`. A value its question refuses answers 400 with code `invalid_answer`. |
| `start_at` | string (`date-time`) | Yes | The call's start, a slot from `GET /v1/calendars/{calendar_id}/availability`, RFC 3339 with `Z` or an offset. A time no host can take answers 409 `slot_unavailable`, and one past the calendar's booking window answers 422 `outside_booking_window`.<br>Example `"2026-11-24T10:00:00-05:00"` |
| `timezone` | string<br>min length `1`<br>max length `20000` | Yes | The prospect's IANA time zone, such as `America/Chicago`. The booking keeps it as `timezone`. A name that isn't an IANA zone answers 400 with code `invalid_timezone`.<br>Example `"America/Chicago"` |
| `calendar_id` | string<br>min length `1`<br>max length `20000` or null | No | The calendar you expect the answers to route to, which starts `cal_`. When they route to another, the booking is refused with 422 `routed_elsewhere`. One this workspace doesn't have answers 404. |
| `channel` | string<br>min length `1`<br>max length `20000` or null | No | The name of the workspace's channel link to credit, as `?via=` names it on a booking link. A name that isn't an active channel link answers 400 with code `unknown_channel`. |
| `url_params` | [UrlParams](schemas.md#urlparams) | No | The query parameters on your own booking page's address, decoded, each value a string (else 400). The booking keeps them as `url_params` under the booking link's rules, which drop rather than refuse: `utm_` keys are lowered, values trimmed, and Calvana's own keys, blank values and anything past a limit are left out. Left out entirely, a prospect booking the same calendar again keeps their last booking's set there.<br>Example `{"utm_content": "vid-042", "utm_source": "youtube", "visitor_id": "v_8f2k1q"}` |
| `prospect_ip` | string<br>min length `1`<br>max length `20000` or null | No | The prospect's IPv4 or IPv6 address, without a zone ID, else 400 with code `invalid_ip`. When sent, the workspace's IP and country block rules and the calendar's IP blocks apply to it, and a match answers 422 `blocked_by_spam_gate`. Left out, they don't apply, since the request comes from your server. |
| `host_member_id` | string<br>min length `1`<br>max length `20000` or null | No | A host to pin, as a personal booking link names one. A member ID, which starts `mem_`. One this workspace doesn't have answers 404, and one who isn't an active host of the calendar the answers route to answers 409 `host_not_pickable`. |
| `setter_member_id` | string<br>min length `1`<br>max length `20000` or null | No | The setter to credit, as a personal booking link names one. A member ID, which starts `mem_`. One that isn't an active member of the workspace answers 404. |
| `guest_emails` | Array of string<br>min length `1`<br>max length `254`<br>default `[]` | No | Other people to invite to the call, each address up to 254 characters. Calvana keeps the first 10 valid ones, lower case, and skips the prospect's own and any repeat. |

## CreateInviteInput

Who to invite, as what, and the calendars they host once they accept.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `email` | string (`email`)<br>max length `254` | Yes | The address to send the invite to. Calvana keeps it lower case. A member of this workspace answers 409 `already_member`, and an address with an invite nobody has accepted answers 409 `already_invited`.<br>Example `"dana@example.com"` |
| `name` | string<br>min length `0`<br>max length `100`<br>default `""` | No | The name the member gets when they accept, at most 100 characters. Left out, they type it when they sign up.<br>Example `"Dana Ito"` |
| `role` | [InviteRoleEnum](schemas.md#inviteroleenum) | Yes | The role the member gets when they accept. An Owner can't be invited through the API.<br>• `admin`: an Admin.<br>• `manager`: a Manager.<br>• `calendar_operator`: a Calendar Operator, who runs bookings and calls like a Manager but edits no calendars, forms, pages or workflows.<br>• `closer`: a Closer, who takes calls.<br>• `setter`: a Setter / SDR, who books calls from the Hub and takes calls.<br>• `viewer`: a Viewer.<br>Example `"closer"` |
| `calendar_ids` | Array of string<br>min length `1`<br>max length `20000`<br>max items `100` | No | Calendars the person becomes a host of when they accept, each ID starting `cal_`, at most 100. One this workspace doesn't have answers 404. Only a `closer`, `setter` or `admin` can host: another role with calendars answers 422 `member_takes_no_calls`.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |

## CreateNoteInput

A note on the prospect, shown in the app with source api.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `content` | string<br>min length `1`<br>max length `3000` | Yes | The note's text, trimmed, 1 to 3,000 characters. |

## CreateWebhookEndpointInput

A URL to receive the workspace's events, and which events it gets.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `url` | string<br>min length `1`<br>max length `2048`<br>pattern `^https://` | Yes | Where to post events. An https URL of up to 2,048 characters, with a public host, port 443 or 1024 to 65535, and no user name or password. One pointing at a private address or a Calvana host answers 422 `endpoint_url_refused`. A Zapier key's endpoint must be on `https://hooks.zapier.com/`. |
| `event_types` | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Yes | The event types to receive. At least one event type, or `["*"]` alone for every type the credential may read, now and later. A type it can't read answers 422 `event_type_not_allowed`, and one that isn't an event type answers 400 with code `unknown_event_type`. Repeats are dropped. |
| `description` | string<br>min length `0`<br>max length `500`<br>default `""` | No | A note on what the endpoint is for. |
| `filters` | [WebhookFiltersInput](schemas.md#webhookfiltersinput) | No | Narrows booking and submission events to some calendars and forms. Left out, the endpoint hears about all of them. |

## CustomRole

A role the workspace made itself in the app, named on a member or an
invite whose `role` is `custom`.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The custom role's ID, which starts `rol_`. |
| `name` | string | Yes | The custom role's name, unique in the workspace. |

## DeactivateMemberInput

Who takes the leaver's upcoming bookings, where routing's pick won't do.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `booking_assignments` | Array of [BookingAssignment](schemas.md#bookingassignment)<br>max items `1000` | No | A host for any of the member's upcoming bookings, at most 1,000. A booking left out goes to the host routing picks for its time, as the app suggests when you offboard someone. Name each booking at most once. |

## DeletedObject

A deleted object: its ID and type, and nothing else.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The deleted object's ID, with its type's prefix, such as `not_`. |
| `object` | string | Yes | The type the object had: `submission` or `note`. |
| `deleted` | `true` | Yes | Always true. |

## DeletedObjectEvent

An event whose `data.object` is a DeletedObject, as a webhook delivery posts it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`submission.deleted`, `note.deleted`) | Yes | What happened, such as `submission.deleted`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [DeletedObjectEventData](schemas.md#deletedobjecteventdata) | Yes | The deleted object's ID and type. `previous` is always null. |

## DeletedObjectEventData

The deleted object's ID and type. `previous` is always null.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | [DeletedObject](schemas.md#deletedobject) | Yes | The deleted object's ID and type, and nothing else. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## Event

One change to one object. The same JSON is a webhook delivery's body, and
its `id` is the `webhook-id` header, the same on every retry.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`booking.created`, `booking.rescheduled`, `booking.brought_forward`, `booking.cancelled`, `booking.restored`, `booking.host_changed`, `booking.confirmed`, `booking.unconfirmed`, `booking.updated`, `booking.prospect_joined`, `booking.host_joined`, `booking.outcome_recorded`, `submission.created`, `submission.disqualified`, `submission.abandoned`, `submission.blocked`, `submission.completed`, `submission.booked`, `submission.deleted`, `prospect.created`, `prospect.updated`, `note.created`, `note.updated`, `note.deleted`) | Yes | What happened, as `{object}.{change}`, such as `booking.cancelled`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [EventData](schemas.md#eventdata) | Yes | The object after the change, and the old values of what changed. |

## EventActor

Who made the change: a member, the prospect, Calvana itself or an API
key. All five fields are always present, and only the ID `type` names is set.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `type` | Open enum (`member`, `prospect`, `system`, `api_key`) | Yes | Who made the change.<br>• `member`: a member, in the app or through an AI assistant on the MCP server. `member_id` names them.<br>• `prospect`: the prospect.<br>• `system`: Calvana itself, with the job in `reason`. A change pulled from a connected CRM is `system` too.<br>• `api_key`: an API key. `api_key_id` names it. |
| `member_id` | string or null | Yes | The member's ID, which starts `mem_`. Set only when `type` is `member`, and always set then. |
| `api_key_id` | string or null | Yes | The API key's ID, which starts `key_` and stays the same when the key is rolled. Set only when `type` is `api_key`. |
| `app` | string or null | Yes | The name of the AI assistant a member acted through on the MCP server. Null when the member acted in the app, and for every other `type`. |
| `reason` | string or null | Yes | Why Calvana made the change, set only when `type` is `system`: `auto_free`, `attendance`, `conferencing`, `abandoned`, `offboarding`, `form_rule`, `hubspot`, `close` or `go_high_level`, and `test` on a test event. More values may come. Null for every other `type`, and for a job outside this list. |

## EventData

The object after the change, in its own shape, and the changed fields' old
values on the types that list them. A deleted object is its ID only.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | object | Yes | The object after the change, in its own schema: a Booking, Submission, Prospect or Note, as `GET` would answer it. A `*.deleted` event holds a DeletedObject instead. The `webhooks` section names the schema for each event type. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## EventList

A page of the event log, in log order. `next_cursor` is never null: at the
end it points past the last event, so a poller stores it and asks again later.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Event](schemas.md#event) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## Feedback

Feedback the Calvana team received. They read every message, and may write to the member it came from.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The feedback's ID, which starts `fbk_`. |
| `object` | `"feedback"` | Yes | Always "feedback". |
| `text` | string | Yes | The feedback as Calvana stored it, trimmed. |
| `created_at` | string (`date-time`) | Yes | When Calvana received it, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |

## FieldError

One problem with the request, under the body field or query parameter at fault. The entry of a `slot_unavailable` answer names neither, only the reason in `code`.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `pointer` | string | No | An RFC 6901 JSON Pointer to the body field at fault. Present only for a body problem.<br>Example `"/answers/0/value"` |
| `parameter` | string | No | The query parameter at fault, by name. Present only for a query string problem.<br>Example `"limit"` |
| `code` | string | Yes | What is wrong: a pydantic error type such as `missing`, a Calvana code such as `invalid_phone`, or the slot's reason on `slot_unavailable`. More values may come.<br>Example `"missing"` |
| `detail` | string | Yes | What is wrong, for a human. May change at any time. |

## Form

A booking form. A routing form books calendars; a standalone form ends on its
own thank-you page. Questions are the live version's, in the order a
prospect meets them.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The form's ID, which starts `frm_`. |
| `object` | `"form"` | Yes | Always "form". |
| `name` | string | Yes | The form's name, as the app shows it. |
| `kind` | Open enum (`routing`, `standalone`) | Yes | What the form is for.<br>• `routing`: its answers route the prospect to a calendar to book.<br>• `standalone`: it collects answers and ends on its own thank-you page, booking nothing. |
| `live` | boolean | Yes | True once the form is published, so prospects get it. False while it is still being set up. |
| `booking_link` | string | Yes | The form's booking link, `https://calvana.com/book/{workspace}/{form}`, built from the workspace's `link_name` and the form's name. Set while the form is still being set up too. |
| `questions` | Array of [Question](schemas.md#question) | Yes | The live version's questions, in the order a prospect meets them. Edits not yet live are left out. |
| `calendar_ids` | Array of string | Yes | The IDs of the calendars the form's routing can book, oldest calendar first. Each starts `cal_`. Calendars still being created are left out. |
| `created_at` | string (`date-time`) | Yes | When the form was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When the form was last saved, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |

## FormList

A page of forms, oldest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Form](schemas.md#form) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## FormSummary

A form, as other objects name it. The full form is one GET away.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The form's ID, which starts `frm_`. |
| `name` | string | Yes | The form's name, as the app shows it. |

## Invite

An emailed invitation to join the workspace. The person becomes a member
when they accept it, and the invite then leaves the list.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The invite's ID, which starts `inv_`. |
| `object` | `"invite"` | Yes | Always "invite". |
| `email` | string | Yes | The address the invite went to, lower case. |
| `name` | string | Yes | The name the member gets when they accept. "" when none was given. |
| `role` | [RoleEnum](schemas.md#roleenum) | Yes | The role the member gets when they accept. The list is closed. Only an Owner in the app can invite an `owner`.<br>• `owner`: an Owner. A workspace has one or more.<br>• `admin`: an Admin.<br>• `manager`: a Manager.<br>• `calendar_operator`: a Calendar Operator, who runs bookings and calls like a Manager but edits no calendars, forms, pages or workflows.<br>• `closer`: a Closer, who takes calls.<br>• `setter`: a Setter / SDR, who books calls from the Hub and takes calls.<br>• `viewer`: a Viewer.<br>• `custom`: a role the workspace made itself. |
| `custom_role` | [CustomRole](schemas.md#customrole) or null | Yes | The role the workspace made itself, when `role` is `custom`. Null for every other role. |
| `calendars` | Array of [CalendarSummary](schemas.md#calendarsummary) | Yes | The calendars the person becomes a host of when they accept, by name. Empty for none. |
| `expired` | boolean | Yes | True once `expires_at` has passed. An expired link no longer works: revoke the invite and send a new one. |
| `created_at` | string (`date-time`) | Yes | When the invite was sent, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `expires_at` | string (`date-time`) | Yes | When the emailed link stops working, in UTC: 7 days after it was sent.<br>Example `"2026-11-12T16:00:00.000Z"` |

## InviteList

A page of invites nobody has accepted yet, newest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Invite](schemas.md#invite) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## InviteRoleEnum

The role an invited person gets when they accept. The list is closed.

* `admin`: an Admin.
* `manager`: a Manager.
* `calendar_operator`: a Calendar Operator, who runs bookings and calls like a Manager but edits no calendars, forms, pages or workflows.
* `closer`: a Closer, who takes calls.
* `setter`: a Setter / SDR, who books calls from the Hub and takes calls.
* `viewer`: a Viewer.

`admin`, `manager`, `calendar_operator`, `closer`, `setter`, `viewer`

## Member

Anyone on the workspace. An offboarded member stays, with `active` false,
so old bookings still name them.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The member's ID, which starts `mem_`. |
| `object` | `"member"` | Yes | Always "member". |
| `name` | string | Yes | The member's name in this workspace. |
| `email` | string | Yes | The member's login email, lower case. |
| `role` | [RoleEnum](schemas.md#roleenum) | Yes | The member's role, which sets what they may do in the app. The list is closed.<br>• `owner`: an Owner. A workspace has one or more.<br>• `admin`: an Admin.<br>• `manager`: a Manager.<br>• `calendar_operator`: a Calendar Operator, who runs bookings and calls like a Manager but edits no calendars, forms, pages or workflows.<br>• `closer`: a Closer, who takes calls.<br>• `setter`: a Setter / SDR, who books calls from the Hub and takes calls.<br>• `viewer`: a Viewer.<br>• `custom`: a role the workspace made itself. |
| `custom_role` | [CustomRole](schemas.md#customrole) or null | Yes | The role the workspace made itself, when `role` is `custom`. Null for every other role. |
| `takes_calls` | boolean | Yes | True for members who host calls: closers, setters, members of a custom role that takes calls, and an Owner or Admin in no other workspace. |
| `active` | boolean | Yes | False once the member is offboarded. The member stays listed so old bookings still name them. |
| `timezone` | string | Yes | The IANA time zone of the member's working hours, such as `Europe/Warsaw`. `UTC` until they set one. |
| `job_title` | string | Yes | The job title shown on the member's card on booking pages, such as "VP of Sales". "" when unset. |
| `phone` | string | Yes | The member's phone in E.164 form, such as `+14155550123`. "" when none is set or it can't be read as a number. |
| `profile_picture_url` | string or null | Yes | The URL of the member's profile picture, a public file. Null when they have none. |
| `member_code` | string | Yes | The first 8 hex digits of the UUID behind the member's ID. A personal booking link names the member with it. |
| `pickable` | boolean | Yes | True when routing may give the member calls: they are active, take calls, and hold every integration the workspace requires. |

## MemberList

A page of members, by name.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Member](schemas.md#member) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## MemberSummary

A member, as other objects name them: a booking's host or setter, a
calendar's host. The full member is one GET away.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The member's ID, which starts `mem_`. |
| `name` | string | Yes | The member's name in this workspace. |
| `email` | string | Yes | The member's login email, lower case. |

## Note

A member's note on a prospect.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The note's ID, which starts `not_`. |
| `object` | `"note"` | Yes | Always "note". |
| `prospect_id` | string | Yes | The ID of the prospect the note is on, which starts `pro_`. |
| `content` | string | Yes | The note's text. A new note takes up to 3,000 characters; an older one may hold up to 10,000. An event payload may cut a very long note to stay under 256 KB. |
| `source` | Open enum (`app`, `api`, `portal`, `hubspot`) | Yes | Where the note was written.<br>• `app`: by a member in the app.<br>• `api`: through this API.<br>• `portal`: an older note written on the Manage Booking Portal.<br>• `hubspot`: an older note synced in from HubSpot. |
| `author` | [MemberSummary](schemas.md#membersummary) or null | Yes | The member who wrote the note. A note made through an AI assistant on the MCP server names the member the assistant acts for. Null for a note made with an API key, and for an older note synced in from HubSpot. |
| `created_at` | string (`date-time`) | Yes | When the note was written, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When the note last changed in a way this API shows, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |

## NoteEvent

An event whose `data.object` is a Note, as a webhook delivery posts it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`note.created`, `note.updated`) | Yes | What happened, such as `note.created`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [NoteEventData](schemas.md#noteeventdata) | Yes | The note after the change, and the old values of what changed. |

## NoteEventData

The note after the change, and the old values of what changed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | [Note](schemas.md#note) | Yes | The note after the change, as `GET /v1/prospects/{prospect_id}/notes` lists it. A note too long for a 256 KB payload is cut. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## NoteList

A page of a prospect's notes, newest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Note](schemas.md#note) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## Outcome

How the call ended, once it has. A host, the prospect or Calvana's
attendance check writes it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `status` | Open enum (`conducted`, `showed`, `no_show_host`, `no_show_prospect`, `no_show_both`, `cancelled`) | Yes | How the call ended.<br>• `conducted`: the prospect was in the call.<br>• `showed`: the prospect waited on the join page or in the meeting's waiting room but never got in.<br>• `no_show_host`: the prospect waited and the host never started.<br>• `no_show_prospect`: the host started and the prospect never came.<br>• `no_show_both`: neither the prospect nor the team came.<br>• `cancelled`: the call was cancelled. |
| `recorded_by` | Open enum (`host`, `prospect`, `system`) | Yes | Who wrote the outcome.<br>• `host`: a member in the app, or a credential of this API.<br>• `prospect`: the prospect, by cancelling the call or declining its calendar invite.<br>• `system`: Calvana's attendance check of the call's video meeting. |
| `recorded_at` | string (`date-time`) | Yes | When the outcome was last written, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `cancel_reasons` | Array of string | Yes | The reasons given with a cancel, as text. Empty when none was given, and for every other outcome. |

## PatchedUpdateProspectInput

Fields sent change, fields left out stay, and a body with none answers 400.
null clears a name part or the phone; the email can change but not clear.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `first_name` | string<br>min length `1`<br>max length `50` or null | No | The new first name, trimmed, up to 50 characters. null clears it. |
| `last_name` | string<br>min length `1`<br>max length `50` or null | No | The new last name, trimmed, up to 50 characters. null clears it. |
| `email` | string<br>min length `1`<br>max length `254` | No | The new email, up to 254 characters, stored lower case. An address that isn't valid, blank or null answers 400 with code `invalid_email`, since an email can change but not clear. One another prospect in the workspace has answers 409 `prospect_email_taken`. |
| `phone` | string<br>min length `1`<br>max length `40` or null | No | The new phone, up to 40 characters, stored in E.164 form. Send it with its country code, such as `+14155550123`. One Calvana can't text or call answers 400 with code `invalid_phone`. null clears it. |

## PatchedUpdateWebhookEndpointInput

The fields to change. Fields left out stay as they are, no field takes
null, and a body with none answers 400.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `url` | string<br>min length `1`<br>max length `2048`<br>pattern `^https://` | No | A new URL. The workspace's Owners get an email when it changes. An https URL of up to 2,048 characters, with a public host, port 443 or 1024 to 65535, and no user name or password. One pointing at a private address or a Calvana host answers 422 `endpoint_url_refused`. A Zapier key's endpoint must be on `https://hooks.zapier.com/`. |
| `event_types` | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | No | New event types, which replace the old list. At least one event type, or `["*"]` alone for every type the credential may read, now and later. A type it can't read answers 422 `event_type_not_allowed`, and one that isn't an event type answers 400 with code `unknown_event_type`. Repeats are dropped. |
| `description` | string<br>min length `0`<br>max length `500` | No | A new note on what the endpoint is for. "" clears it. |
| `filters` | [WebhookFiltersInput](schemas.md#webhookfiltersinput) | No | New filters, which replace all of them: a list left out of `filters` becomes empty, and `changed_by` left out becomes `any`. |
| `enabled` | boolean | No | `false` turns the endpoint off, with `disabled_reason` `manual`. `true` turns it back on, clears `disabled_reason` and `failing_since`, and replays what failed or was missed since it began failing or went off, within the 30 days events are kept. An endpoint whose owner was revoked answers 409 `endpoint_owner_revoked`, and one past the workspace's limit of enabled endpoints answers 409 `endpoint_limit_reached`. |
| `api_version` | `"v1"` | No | The major API version of the payloads to receive. Only `v1` today. |

## Problem

An RFC 9457 problem document, the body of every error answer, sent as `application/problem+json`.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `type` | string (`uri`) | Yes | The error's page in the docs, ending in its code. |
| `title` | string | Yes | The code's short name, fixed per code. |
| `status` | integer | Yes | The HTTP status code, the same as the answer's. |
| `code` | Open enum (`invalid_request`, `invalid_json`, `unknown_parameter`, `invalid_cursor`, `missing_credentials`, `invalid_credentials`, `insufficient_scope`, `ip_not_allowed`, `browser_not_allowed`, `not_endpoint_owner`, `insecure_transport`, `resource_not_found`, `route_not_found`, `method_not_allowed`, `booking_cancelled`, `call_already_started`, `outcome_already_recorded`, `slot_unavailable`, `host_not_pickable`, `prospect_email_taken`, `booking_changed`, `prospect_already_booked`, `reschedule_credits_used_up`, `conflict`, `booking_account_missing`, `already_member`, `already_invited`, `member_is_owner`, `member_inactive`, `bookings_need_host`, `host_held_by_team`, `idempotency_key_in_use`, `endpoint_limit_reached`, `endpoint_owner_revoked`, `endpoint_disabled`, `version_retired`, `payload_too_large`, `uri_too_long`, `unsupported_media_type`, `idempotency_key_reused`, `event_type_not_allowed`, `endpoint_url_refused`, `form_not_live`, `disqualified`, `routed_elsewhere`, `blocked_by_spam_gate`, `outside_booking_window`, `member_not_allowed`, `member_takes_no_calls`, `unprocessable_content`, `rate_limited`, `internal_error`, `upstream_failure`, `request_timeout`, `unavailable`) | Yes | Stable machine-readable reason. Branch on this, never on `detail`. |
| `detail` | string | Yes | For a human. May change at any time. |
| `request_id` | string or null (`uuid`) | Yes | The request's ID, the same UUID as the `X-Request-Id` header. Quote it when you report a problem. Null when the request was refused before Calvana gave it an ID. |
| `errors` | Array of [FieldError](schemas.md#fielderror) | Yes | One entry per body field or query parameter at fault. A `slot_unavailable` answer holds one entry with the slot's reason. Empty for any other error that names no field. |

## Prospect

A person who booked or answered a form, one per email in a workspace.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The prospect's ID, which starts `pro_`. |
| `object` | `"prospect"` | Yes | Always "prospect". |
| `first_name` | string | Yes | The prospect's first name. "" when unknown. |
| `last_name` | string | Yes | The prospect's last name. "" when unknown. |
| `email` | string | Yes | The prospect's email, lower case and unique in the workspace. "" for a phone-only prospect. |
| `phone` | string | Yes | The prospect's phone in E.164 form, such as `+14155550123`. "" when none is known or it can't be read as a number. |
| `spam` | boolean | Yes | True when the prospect is marked as a spam booker, as the spam gate marks one it refuses. |
| `form_progress` | Open enum (`partial`, `qualified`, `disqualified`, `booked`) or null | Yes | How far the prospect's latest attempt at a routing form got, leaving out attempts the spam gate refused. Null when they have none.<br>• `partial`: still answering, not yet qualified or disqualified.<br>• `qualified`: passed the form's qualification but hasn't booked.<br>• `disqualified`: the form disqualified them.<br>• `booked`: they booked a call. |
| `channel` | string or null | Yes | The first channel link the prospect came through, by the name `?via=` gives it on a booking link. Null when none, or when that channel link was deleted. |
| `created_at` | string (`date-time`) | Yes | When the prospect was added, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When the prospect last changed in a way this API shows, in UTC. `updated_after` and `sort=updated_at` read it.<br>Example `"2026-11-12T16:00:00.000Z"` |

## ProspectEvent

An event whose `data.object` is a Prospect, as a webhook delivery posts it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`prospect.created`, `prospect.updated`) | Yes | What happened, such as `prospect.created`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [ProspectEventData](schemas.md#prospecteventdata) | Yes | The prospect after the change, and the old values of what changed. |

## ProspectEventData

The prospect after the change, and the old values of what changed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | [Prospect](schemas.md#prospect) | Yes | The prospect after the change, as `GET /v1/prospects/{prospect_id}` answers it. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## ProspectList

A page of prospects.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Prospect](schemas.md#prospect) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## Question

One question of a form's live version.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The question's ID, which starts `qst_`. Answers name their question by it. |
| `text` | string | Yes | The question as the prospect reads it. |
| `type` | Open enum (`text`, `website`, `long_text`, `email`, `phone`, `dropdown`, `multiple_choice`, `multi_select`, `checkbox`, `country`) | Yes | The kind of answer the question takes.<br>• `text`: one line of text, up to 200 characters.<br>• `website`: a website, up to 200 characters as typed, saved with `https://` in front when it has none.<br>• `long_text`: free text, up to 3,000 characters.<br>• `email`: an email address.<br>• `phone`: a phone number.<br>• `dropdown` and `multiple_choice`: one of `options`.<br>• `multi_select`: any of `options`.<br>• `checkbox`: true or false.<br>• `country`: a country.<br><br>Any other answer takes up to 3,000 characters. |
| `required` | boolean | Yes | True when the prospect must answer it to go on. |
| `options` | Array of string | Yes | The options a `dropdown`, `multiple_choice` or `multi_select` question offers, in order. Empty for every other type. |
| `prefill_key` | string | Yes | The URL parameter that prefills this question on the booking link, as in `?{prefill_key}=Acme`. |
| `contact_field` | [ContactFieldEnum](schemas.md#contactfieldenum) | Yes | The prospect's contact detail the answer fills in, if any. The list is closed.<br>• `none`: the answer fills in no contact detail.<br>• `first_name`: the prospect's first name.<br>• `last_name`: the prospect's last name.<br>• `email`: the prospect's email. |

## Replay

How many events a replay queued for the endpoint.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"replay"` | Yes | Always "replay". |
| `endpoint_id` | string | Yes | The endpoint's ID, which starts `whe_`. |
| `events_queued` | integer | Yes | How many deliveries the replay made or started over: one for each event in the range the endpoint never got, and each whose delivery failed or was cancelled. Pending and succeeded deliveries are left alone. |

## ReplayInput

A time range of the event log to send the endpoint again.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `since` | string (`date-time`) | Yes | The start of the range, inclusive, RFC 3339 with `Z` or an offset. Events are kept 30 days, so the range reaches no further back.<br>Example `"2026-11-19T00:00:00Z"` |
| `until` | string (`date-time`) or null | No | The end of the range, exclusive. It must be later than `since`, else 400 with code `until_not_after_since`. Left out, the range runs to now. |

## RescheduleBookingInput

The call's new start; it keeps its length. A host_member_id moves it to
that host in the same change.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `start_at` | string (`date-time`) | Yes | The call's new start, RFC 3339 with `Z` or an offset. A start past the calendar's booking window, counted in the booking's `timezone`, answers 422 `outside_booking_window`. A time the host can't take answers 409 `slot_unavailable`, with the reason in `errors[0].code`. The start and host the call already has answer 400 with code `unchanged`.<br>Example `"2026-11-25T15:30:00Z"` |
| `host_member_id` | string<br>min length `1`<br>max length `20000` or null | No | A host to move the call to in the same change. A member ID, which starts `mem_`. One this workspace doesn't have answers 404. One who isn't an active host of the booking's calendar, or lacks an integration the workspace requires, answers 409 `host_not_pickable`. |

## RoleEnum

A member's role, which sets what they may do in the app. The list is closed.

* `owner`: an Owner. A workspace has one or more.
* `admin`: an Admin.
* `manager`: a Manager.
* `calendar_operator`: a Calendar Operator, who runs bookings and calls like a Manager but edits no calendars, forms, pages or workflows.
* `closer`: a Closer, who takes calls.
* `setter`: a Setter / SDR, who books calls from the Hub and takes calls.
* `viewer`: a Viewer.
* `custom`: a role the workspace made itself.

`owner`, `admin`, `manager`, `calendar_operator`, `closer`, `setter`, `viewer`, `custom`

## RotateSecretInput

How long the old signing secret keeps signing beside the new one.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `expire_previous_in` | integer<br>min `0`<br>max `604800`<br>default `86400` | No | Seconds the old secret keeps signing beside the new one, up to 604,800 (7 days). Deliveries carry both signatures until then. 0 ends the old secret at once, as for a leaked one. |

## RouteInput

Answers to walk through the form's routing. Nothing is saved.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `answers` | Array of [AnswerInput](schemas.md#answerinput) | Yes | The answers so far, at most one per question. Each is checked as at booking, so a value its question refuses answers 400 with code `invalid_answer`. |
| `host_member_id` | string<br>min length `1`<br>max length `20000` or null | No | A host to pin, as a personal booking link names one. A member ID, which starts `mem_`. One that isn't an active member of the workspace answers 404. |
| `setter_member_id` | string<br>min length `1`<br>max length `20000` or null | No | The setter to credit, as a personal booking link names one. A member ID, which starts `mem_`. One that isn't an active member of the workspace answers 404. |

## RouteResult

Where the answers lead: a calendar to show times for, disqualified, or
incomplete while a question on the way is unanswered.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"route"` | Yes | Always "route". |
| `result` | Open enum (`calendar`, `disqualified`, `finished`, `dead_end`, `incomplete`) | Yes | Where the answers lead.<br>• `calendar`: to the calendar in `calendar_id`. Show its times, then book.<br>• `disqualified`: the form's rules disqualify the prospect, so a booking would answer 422 `disqualified`.<br>• `incomplete`: a question on the way has no answer yet. Send more answers.<br>• `finished`, `dead_end`: reserved. This operation answers 422 `form_not_live` for a standalone form, and 400 `invalid_request` for answers that reach a question with no next step. |
| `calendar_id` | string or null | Yes | The calendar's ID, which starts `cal_`, when `result` is `calendar`. Null for every other result. |

## SendFeedbackInput

Feedback for the Calvana team about using Calvana through the API or an AI assistant.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `text` | string<br>min length `1`<br>max length `3000` | Yes | What happened, trimmed, 1 to 3,000 characters: what was tried, what went wrong or was missing, and what was expected. |

## SendTestEventInput

The type of made-up event to send.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `type` | string<br>min length `1`<br>max length `20000` | Yes | The event type to send a made-up example of, such as `booking.created`. One that isn't an event type answers 400 with code `unknown_event_type`.<br>Example `"booking.created"` |

## Slot

A time a prospect could book.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `start_at` | string (`date-time`) | Yes | When the call would start, in UTC. Send it as `start_at` to book or reschedule.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `end_at` | string (`date-time`) | Yes | When the call would end, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |

## Submission

One prospect's attempt at a form, at every stage. Once booked it shares its
ID's UUID with the booking.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The submission's ID, which starts `sub_`. Its booking's ID, if any, has the same UUID. |
| `object` | `"submission"` | Yes | Always "submission". |
| `form` | [FormSummary](schemas.md#formsummary) | Yes | The form the prospect answered. |
| `status` | Open enum (`partial`, `completed`, `disqualified`, `blocked`, `booked`) | Yes | Where the attempt stands.<br>• `partial`: an attempt at a routing form that hasn't booked. The prospect either left mid-form or finished it at the calendar, and only the second has `completed_at`.<br>• `completed`: an attempt at a standalone form, which books nothing.<br>• `disqualified`: the form disqualified the prospect.<br>• `blocked`: the spam gate refused the prospect.<br>• `booked`: the attempt became a booking. It stays `booked` if the call is cancelled. |
| `qualified` | boolean or null | Yes | Whether the answers pass the form's qualification. Null until the form can tell. |
| `score_percent` | integer or null | Yes | The form's score for the answers, as a whole percent from 0 to 100. Null when the form doesn't score them. |
| `prospect` | [ContactGiven](schemas.md#contactgiven) | Yes | The prospect, with the name and phone given on this submission. |
| `answers` | Array of [Answer](schemas.md#answer) | Yes | The answers given so far, in the form's question order. In an event payload a long answer may be cut: see `truncated`. |
| `routed_calendar` | [CalendarSummary](schemas.md#calendarsummary) or null | Yes | The calendar the answers lead to. Null until the answers reach one. |
| `booking_id` | string or null | Yes | The booking's ID, which starts `bkg_` and has this submission's UUID. Null unless `status` is `booked`. |
| `resume_url` | string or null | Yes | A link that takes the prospect back to the form where they left off. Null unless `status` is `partial`, and null without the `links:read` scope. |
| `setter` | [MemberSummary](schemas.md#membersummary) or null | Yes | The setter credited with bringing the prospect in. Null when none is. |
| `channel` | string or null | Yes | The channel link it came through, by the name `?via=` gives it on a booking link. Null when none. |
| `url_params` | Map to string | Yes | The query parameters on the address the prospect opened the form at: the booking link, or for an embedded form the page it sits on. UTMs, ad click IDs and your own keys, such as a visitor ID. Each value is what a browser decodes (`%2B` is `+`, a bare `+` is a space), trimmed at both ends. `utm_` keys are lower case; other keys keep their spelling.<br><br>The first set a submission gets stays on it and on its booking, through reschedules and cancels. A prospect who books the same calendar again with none of their own keeps their last booking's set there.<br><br>Left out, in any letter case: `via` (it is `channel`), `rep`, `setter`, the prefill keys `first_name`, `last_name`, `email`, `phone`, `phone_number` and `tel`, and the embed's own `form`, `eventId`, `type`, `preview`, `view`, `call`, `calvana_call`, `calvana_fbp`, `calvana_fbc` and `calvana_page`. Also left out: blank values, keys over 100 characters, values over 1,000 characters and every key past the 50th. `{}` when there are none.<br>Example `{"utm_campaign": "strategy-call", "utm_content": "vid-042", "utm_source": "youtube", "visitor_id": "v_8f2k1q"}` |
| `user_agent` | string or null | Yes | The `User-Agent` of the browser the prospect answered the form in, as Calvana first saw it on this submission. Null when Calvana didn't record one. |
| `page_url` | string or null | Yes | The page the form ran on, as Calvana first saw it on this submission: the page an embedded form sits on, otherwise the booking link's page. Scheme, host and path only, as the query can carry prefill: `url_params` has the query parameters. Null when Calvana didn't record one, as in the embed's Iframe layout, which has no script to tell the form its page. |
| `created_at` | string (`date-time`) | Yes | When the prospect started the form, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `completed_at` | string (`date-time`) or null | Yes | When the prospect finished the form, in UTC: reached the calendar on a routing form, or submitted a standalone form. A `partial` submission with `completed_at` set finished the form and didn't book, and one without it left mid-form. Null until the form is finished, and for `disqualified` and `blocked` submissions. A prospect who goes back into a finished form clears it until they finish again.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When the submission last changed in a way this API shows, in UTC. `updated_after` and `sort=updated_at` read it.<br>Example `"2026-11-12T16:00:00.000Z"` |

## SubmissionEvent

An event whose `data.object` is a Submission, as a webhook delivery posts it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The event's ID, which starts `evt_`. A delivery sends it as the `webhook-id` header, the same on every retry and every endpoint, so dedupe on it. |
| `object` | `"event"` | Yes | Always "event". |
| `type` | Open enum (`submission.created`, `submission.disqualified`, `submission.abandoned`, `submission.blocked`, `submission.completed`, `submission.booked`) | Yes | What happened, such as `submission.created`. The `webhooks` section describes each type. |
| `api_version` | `"v1"` | Yes | The major API version that sets the shape of `data.object`. Always `v1` today. |
| `timestamp` | string (`date-time`) | Yes | When Calvana recorded the change, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `revision` | integer | Yes | The object's revision after this change. It rises with every change to the object and may skip numbers. Keep the event with the highest revision per object and drop older ones. |
| `test` | boolean | Yes | True on a test event sent with `POST /v1/webhook_endpoints/{endpoint_id}/test`, whose IDs and object are made up. A test event is never in `GET /v1/events`. |
| `workspace_id` | string | Yes | The ID of the workspace the event belongs to, which starts `wsp_`. An app installed in many workspaces routes on it. |
| `actor` | [EventActor](schemas.md#eventactor) | Yes | Who made the change. |
| `data` | [SubmissionEventData](schemas.md#submissioneventdata) | Yes | The submission after the change, and the old values of what changed. |

## SubmissionEventData

The submission after the change, and the old values of what changed.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | [Submission](schemas.md#submission) | Yes | The submission after the change, as `GET /v1/submissions/{submission_id}` answers it. Answers over 2,000 characters are cut, and a payload over 256 KB cuts them shorter or leaves the last ones out. Each cut answer has `truncated` true. |
| `previous` | object or null | Yes | The old values of the fields the change altered, keyed by field name, on the event types that list them. Null on every other type. |

## SubmissionList

A page of submissions.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [Submission](schemas.md#submission) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## TimeFormatEnum

How a workspace writes times of day. The list is closed.

* `12h`: a 12-hour clock, as in 2:30 PM.
* `24h`: a 24-hour clock, as in 14:30.

`12h`, `24h`

## UrlParams

The query parameters on a booking page's address, decoded, each value a string.

Map to string

## WebhookAttempt

One POST of a delivery: the headers sent, the answer's status and first 4 KB, or the error.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"webhook_attempt"` | Yes | Always "webhook_attempt". |
| `number` | integer | Yes | The attempt's number on its delivery, from 1. Attempts after a replay or retry carry on from the last number. |
| `requested_at` | string (`date-time`) | Yes | When the attempt was sent, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `request_headers` | Map to string | Yes | The webhook headers sent, by name: `webhook-id`, `webhook-timestamp` and `webhook-signature`. |
| `duration_ms` | integer | Yes | How long the attempt took, in milliseconds, until the answer or the error. |
| `response_status` | integer or null | Yes | The HTTP status the endpoint answered. Null when no answer came: a timeout after 10 seconds, a refused address, or a TLS or connection failure. |
| `response_body` | string or null | Yes | The first 4,096 bytes of the answer's body, as UTF-8. Null for every credential but the one that made the endpoint, and for everyone on an endpoint made on the developer page, since a receiver's answer can echo its secret URL. |
| `error` | string or null | Yes | Why no answer came, up to 500 characters with the URL's path and query masked. "" when an answer came. Null for every credential but the one that made the endpoint, and for everyone on an endpoint made on the developer page, since a receiver's answer can echo its secret URL. |

## WebhookAttemptList

A delivery's attempts, in the order Calvana sent them.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [WebhookAttempt](schemas.md#webhookattempt) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## WebhookDelivery

One event on its way to one endpoint, with how its attempts went.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The delivery's ID, which starts `whd_`. |
| `object` | `"webhook_delivery"` | Yes | Always "webhook_delivery". |
| `endpoint_id` | string | Yes | The ID of the endpoint it goes to, which starts `whe_`. |
| `event_id` | string or null | Yes | The ID of the event it carries, which starts `evt_`. Null for a test event, which isn't in the event log. |
| `event_type` | string | Yes | The type of the event it carries, such as `booking.cancelled`. For a test event, the type sent. |
| `status` | Open enum (`pending`, `succeeded`, `failed`, `cancelled`) | Yes | Where the delivery stands.<br>• `pending`: waiting for its first or next attempt, or for a turned-off endpoint to come back on.<br>• `succeeded`: an attempt got a 2xx answer.<br>• `failed`: the attempts ran out, 10 over about three days, or the endpoint answered 410.<br>• `cancelled`: it won't go out, because the endpoint's owner was revoked or can't read the event now, the endpoint's API version was retired, or API access is off for the workspace. `last_error` says which. |
| `attempt_count` | integer | Yes | Attempts made since the delivery last started over. A replay starts a failed or cancelled delivery over at 0, and its earlier attempts stay listed. |
| `next_attempt_at` | string (`date-time`) or null | Yes | When the next attempt goes out, in UTC. Null once the delivery succeeded, failed or was cancelled.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `last_response_status` | integer or null | Yes | The HTTP status of the last attempt's answer. Null before the first attempt, and when the last attempt got no answer. |
| `last_error` | string or null | Yes | Why the last attempt got no answer, such as a timeout, or why the delivery was cancelled, up to 500 characters with the URL's path and query masked. "" when the last attempt got an answer. Null for every credential but the one that made the endpoint, and for everyone on an endpoint made on the developer page, since a receiver's answer can echo its secret URL. |
| `created_at` | string (`date-time`) | Yes | When the delivery was made, in UTC: when the event fanned out, a replay queued it, or a test was sent.<br>Example `"2026-11-12T16:00:00.000Z"` |

## WebhookDeliveryList

A page of an endpoint's deliveries, newest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [WebhookDelivery](schemas.md#webhookdelivery) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## WebhookEndpoint

A URL that receives a workspace's events. The URL comes back in full only to
the credential that owns the endpoint; anyone else sees it masked.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The endpoint's ID, which starts `whe_`. |
| `object` | `"webhook_endpoint"` | Yes | Always "webhook_endpoint". |
| `url` | string | Yes | The URL Calvana posts events to. The credential that made the endpoint sees it whole. Anyone else sees its scheme, host and port only, as `https://hooks.example.com/***`. |
| `description` | string | Yes | A note on what the endpoint is for. "" when none was given. |
| `event_types` | Array of string | Yes | The event types the endpoint receives, or `["*"]` for every type its owner may read, now and later. |
| `filters` | [WebhookFilters](schemas.md#webhookfilters) | Yes | The calendars and forms whose events the endpoint receives. |
| `api_version` | `"v1"` | Yes | The major API version of the payloads it receives. Always `v1` today. |
| `owner` | [WebhookOwner](schemas.md#webhookowner) | Yes | What owns the endpoint and decides what it may receive. |
| `enabled` | boolean | Yes | False while the endpoint is turned off. `disabled_reason` says why. |
| `disabled_reason` | Open enum (`manual`, `failing`, `gone`, `owner_revoked`, `version_retired`) or null | Yes | Why the endpoint is off. Null while it is on.<br>• `manual`: someone turned it off. Its deliveries wait until it is back on.<br>• `failing`: its attempts failed for 5 days, so Calvana turned it off. Its deliveries wait.<br>• `gone`: it answered 410 Gone, so Calvana turned it off. Its deliveries wait.<br>• `owner_revoked`: the key or OAuth grant that owns it was revoked. Its waiting deliveries were cancelled, and only an Owner can turn it back on, in the app.<br>• `version_retired`: its API version was retired. |
| `failing_since` | string (`date-time`) or null | Yes | When the current run of failed attempts began, in UTC. Null while attempts succeed. After 24 hours the workspace's Owners and the endpoint's creator get an email, and after 5 days Calvana turns the endpoint off.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `created_at` | string (`date-time`) | Yes | When the endpoint was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When a person or credential last changed the endpoint, in UTC. Calvana turning it off doesn't move it.<br>Example `"2026-11-12T16:00:00.000Z"` |

## WebhookEndpointList

A page of webhook endpoints, oldest first.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `object` | `"list"` | Yes | Always "list". |
| `data` | Array of [WebhookEndpoint](schemas.md#webhookendpoint) | Yes | The items on this page, in the list's order. At most `limit` of them. |
| `has_more` | boolean | Yes | True when another page follows. False on the last page. |
| `next_cursor` | string or null | Yes | An opaque string to send as `cursor` for the next page, with the same filters and sort. Null on the last page, except on `GET /v1/events`, whose last page gives one to come back with for later events. |

## WebhookEndpointWithSecret

An endpoint with its signing secret, shown only on create and after a rotation.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The endpoint's ID, which starts `whe_`. |
| `object` | `"webhook_endpoint"` | Yes | Always "webhook_endpoint". |
| `url` | string | Yes | The URL Calvana posts events to. The credential that made the endpoint sees it whole. Anyone else sees its scheme, host and port only, as `https://hooks.example.com/***`. |
| `description` | string | Yes | A note on what the endpoint is for. "" when none was given. |
| `event_types` | Array of string | Yes | The event types the endpoint receives, or `["*"]` for every type its owner may read, now and later. |
| `filters` | [WebhookFilters](schemas.md#webhookfilters) | Yes | The calendars and forms whose events the endpoint receives. |
| `api_version` | `"v1"` | Yes | The major API version of the payloads it receives. Always `v1` today. |
| `owner` | [WebhookOwner](schemas.md#webhookowner) | Yes | What owns the endpoint and decides what it may receive. |
| `enabled` | boolean | Yes | False while the endpoint is turned off. `disabled_reason` says why. |
| `disabled_reason` | Open enum (`manual`, `failing`, `gone`, `owner_revoked`, `version_retired`) or null | Yes | Why the endpoint is off. Null while it is on.<br>• `manual`: someone turned it off. Its deliveries wait until it is back on.<br>• `failing`: its attempts failed for 5 days, so Calvana turned it off. Its deliveries wait.<br>• `gone`: it answered 410 Gone, so Calvana turned it off. Its deliveries wait.<br>• `owner_revoked`: the key or OAuth grant that owns it was revoked. Its waiting deliveries were cancelled, and only an Owner can turn it back on, in the app.<br>• `version_retired`: its API version was retired. |
| `failing_since` | string (`date-time`) or null | Yes | When the current run of failed attempts began, in UTC. Null while attempts succeed. After 24 hours the workspace's Owners and the endpoint's creator get an email, and after 5 days Calvana turns the endpoint off.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `created_at` | string (`date-time`) | Yes | When the endpoint was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `updated_at` | string (`date-time`) | Yes | When a person or credential last changed the endpoint, in UTC. Calvana turning it off doesn't move it.<br>Example `"2026-11-12T16:00:00.000Z"` |
| `secret` | string | Yes | The signing secret: `whsec_` and the base64 of 32 random bytes. Calvana shows it only in this answer, so store it now. Check each delivery's `webhook-signature` with it. |

## WebhookFilters

Empty means every calendar or form. Calendar filters narrow booking events,
form filters submission events, and Changed by narrows booking events.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `calendar_ids` | Array of string | Yes | Calendar IDs, each starting `cal_`. When any are set, the endpoint gets booking events only for bookings on these calendars. Empty means every calendar. |
| `form_ids` | Array of string | Yes | Form IDs, each starting `frm_`. When any are set, the endpoint gets submission events only for submissions to these forms. Empty means every form. |
| `changed_by` | Open enum (`any`, `prospect`, `team`) | Yes | Whose changes the endpoint gets booking events for. Submission, prospect and note events ignore it.<br>• `any`: every booking event, whoever made the change.<br>• `prospect`: only the prospect's own changes, like a cancel from their manage link.<br>• `team`: every change the prospect didn't make, by members, API keys, the CRM and Calvana itself. |

## WebhookFiltersInput

Which calendars and forms an endpoint hears about, and whose booking
changes. Calendar filters narrow booking events, form filters submission
events, and an empty list means all.

Additional fields are rejected.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `calendar_ids` | Array of string<br>min length `1`<br>max length `20000` | No | Calendar IDs, each starting `cal_`. One this workspace doesn't have, or a calendar still being created, answers 404. Left out or empty, every calendar.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `form_ids` | Array of string<br>min length `1`<br>max length `20000` | No | Form IDs, each starting `frm_`. One this workspace doesn't have, or a form copy holding edits back, answers 404. Left out or empty, every form.<br>Example `["frm_01kaqzrjwwestt4e1szdqyj5gd"]` |
| `changed_by` | [ChangedByEnum](schemas.md#changedbyenum) | No | Whose changes the endpoint gets booking events for. Submission, prospect and note events ignore it. Left out, `any`. The list is closed.<br>• `any`: every booking event, whoever made the change.<br>• `prospect`: only the prospect's own changes, like a cancel from their manage link.<br>• `team`: every change the prospect didn't make, by members, API keys, the CRM and Calvana itself. |

## WebhookOwner

Whose read scopes decide what the endpoint may receive, and who may change it.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `type` | Open enum (`workspace`, `api_key`, `oauth_grant`) | Yes | What owns the endpoint.<br>• `workspace`: an Owner or Admin made it on the developer page, and only the app changes it.<br>• `api_key`: an API key made it.<br>• `oauth_grant`: an AI assistant connected with OAuth made it, acting for a member. OAuth tokens now work only at the MCP server, which has no webhook tools, so no new endpoint gets this owner. |
| `api_key_id` | string or null | Yes | The owning API key's ID, which starts `key_`, when `type` is `api_key`. Null otherwise. |
| `app` | string or null | Yes | The owning AI assistant's name when `type` is `oauth_grant`. Null otherwise, and once the assistant is deleted. |

## Workspace

The workspace a credential belongs to. `link_name` is the workspace's part
of every booking link.

| Field | Type and constraints | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | The workspace's ID, which starts `wsp_`. Webhook events name it as `workspace_id`. |
| `object` | `"workspace"` | Yes | Always "workspace". |
| `name` | string | Yes | The workspace's name, as members see it in the app. |
| `link_name` | string | Yes | The workspace's part of every booking link: its name with spaces as hyphens and A to Z in lower case, as in `https://calvana.com/book/{link_name}/{form}`. |
| `timezone` | string | Yes | The workspace's IANA time zone, such as `America/New_York`. |
| `time_format` | [TimeFormatEnum](schemas.md#timeformatenum) | Yes | How the workspace writes times of day on the dashboard, booking pages and messages.<br>• `12h`: a 12-hour clock, as in 2:30 PM.<br>• `24h`: a 24-hour clock, as in 14:30. |
| `created_at` | string (`date-time`) | Yes | When the workspace was made, in UTC.<br>Example `"2026-11-12T16:00:00.000Z"` |
