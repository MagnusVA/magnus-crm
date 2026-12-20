# Calvana webhook payloads

[Calvana index](../index.md) · [Operations](reference.md) · [Schemas](schemas.md) · [Webhook payloads](webhook-payloads.md)

[OpenAPI 3.1.0](https://api.calvana.com/v1/openapi.json) · Calvana `1.0.0-beta` · Saved 2026-12-20

The [webhook guide](webhooks.md) describes [verification](webhooks.md#signing), [delivery](webhooks.md#delivery) and [replay](webhooks.md#replay). These are example POST bodies from the public API reference. Acknowledge with a 2xx response within 10 seconds. Calvana ignores the response body.

| Header | Type | Meaning |
| --- | --- | --- |
| `webhook-id` | string | The event's ID, the same on every retry and every endpoint. Dedupe on it.<br>Example `evt_01kawjjw2we8bvv9mbh0as5hyd` |
| `webhook-timestamp` | string<br>pattern `^[0-9]+$` | Unix seconds when this attempt was signed. Refuse one over 5 minutes from your clock.<br>Example `1763046000` |
| `webhook-signature` | string | `v1,<base64 HMAC-SHA256>` of `{webhook-id}.{webhook-timestamp}.{body}`, keyed by the endpoint's secret. During a secret rotation it holds two, separated by a space.<br>Example `v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=` |

| Object | Event payloads |
| --- | --- |
| Booking | [`booking.created`](#booking-created) · [`booking.rescheduled`](#booking-rescheduled) · [`booking.brought_forward`](#booking-brought_forward) · [`booking.cancelled`](#booking-cancelled) · [`booking.restored`](#booking-restored) · [`booking.host_changed`](#booking-host_changed) · [`booking.confirmed`](#booking-confirmed) · [`booking.unconfirmed`](#booking-unconfirmed) · [`booking.updated`](#booking-updated) · [`booking.prospect_joined`](#booking-prospect_joined) · [`booking.host_joined`](#booking-host_joined) · [`booking.outcome_recorded`](#booking-outcome_recorded) |
| Submission | [`submission.created`](#submission-created) · [`submission.disqualified`](#submission-disqualified) · [`submission.abandoned`](#submission-abandoned) · [`submission.blocked`](#submission-blocked) · [`submission.completed`](#submission-completed) · [`submission.booked`](#submission-booked) · [`submission.deleted`](#submission-deleted) |
| Prospect | [`prospect.created`](#prospect-created) · [`prospect.updated`](#prospect-updated) |
| Note | [`note.created`](#note-created) · [`note.updated`](#note-updated) · [`note.deleted`](#note-deleted) |

<a id="booking-created"></a>

## `booking.created`

A prospect books a call, or a member places one with Book a call. Calvana posts it to each enabled endpoint subscribed to `booking.created` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` is null.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Jordan",
          "truncated": false,
          "type": "text",
          "value": "Jordan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "jordan.rivera@example.com",
          "truncated": false,
          "type": "email",
          "value": "jordan.rivera@example.com"
        }
      ],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T13:59:00.000Z",
      "end_at": "2026-11-18T14:35:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "free": false,
      "guest_emails": [],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000001",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "jordan.rivera@example.com",
        "first_name": "Jordan",
        "id": "pro_00000000000000000000000001",
        "last_name": "",
        "phone": ""
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-18T14:05:00.000Z",
      "status": "scheduled",
      "submission_id": "sub_00000000000000000000000001",
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {}
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000001",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.created",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-rescheduled"></a>

## `booking.rescheduled`

The call moves to another time: a member or API move, a prospect's reschedule, or the prospect undoing a bring-forward. Calvana posts it to each enabled endpoint subscribed to `booking.rescheduled` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `start_at`, `end_at`, `host` and `confirmation`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "api_key"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-15T15:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "alex.morgan@example.com",
        "id": "mem_00000000000000000000000002",
        "name": "Alex Morgan"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-15T15:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "end_at": "2026-11-14T09:30:00.000Z",
      "start_at": "2026-11-14T09:00:00.000Z"
    }
  },
  "id": "evt_00000000000000000000000002",
  "object": "event",
  "revision": 5,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.rescheduled",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-brought_forward"></a>

## `booking.brought_forward`

The prospect takes an earlier time, by bring-forward or a pull-up claim. Calvana posts it to each enabled endpoint subscribed to `booking.brought_forward` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `start_at`, `end_at`, `host` and `confirmation`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "UTC",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "end_at": "2026-11-15T15:30:00.000Z",
      "host": {
        "email": "alex.morgan@example.com",
        "id": "mem_00000000000000000000000002",
        "name": "Alex Morgan"
      },
      "start_at": "2026-11-15T15:00:00.000Z"
    }
  },
  "id": "evt_00000000000000000000000003",
  "object": "event",
  "revision": 6,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.brought_forward",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-cancelled"></a>

## `booking.cancelled`

A member, the prospect, a calendar decline, a connected CRM or this API cancels the call. Calvana posts it to each enabled endpoint subscribed to `booking.cancelled` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `status`, `attendance` and `outcome`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Jordan",
          "truncated": false,
          "type": "text",
          "value": "Jordan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "jordan.rivera@example.com",
          "truncated": false,
          "type": "email",
          "value": "jordan.rivera@example.com"
        }
      ],
      "attendance": "cancelled",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T13:59:00.000Z",
      "end_at": "2026-11-18T14:35:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "free": true,
      "guest_emails": [],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000001",
      "links": null,
      "object": "booking",
      "outcome": {
        "cancel_reasons": [
          "Picked another vendor"
        ],
        "recorded_at": "2026-11-12T14:05:00.000Z",
        "recorded_by": "prospect",
        "status": "cancelled"
      },
      "prospect": {
        "email": "jordan.rivera@example.com",
        "first_name": "Jordan",
        "id": "pro_00000000000000000000000001",
        "last_name": "",
        "phone": ""
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-18T14:05:00.000Z",
      "status": "cancelled",
      "submission_id": "sub_00000000000000000000000001",
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {}
    },
    "previous": {
      "attendance": "upcoming",
      "outcome": null,
      "status": "scheduled"
    }
  },
  "id": "evt_00000000000000000000000004",
  "object": "event",
  "revision": 3,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.cancelled",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-restored"></a>

## `booking.restored`

A cancel is undone, or the prospect rebooks a cancelled call. Calvana posts it to each enabled endpoint subscribed to `booking.restored` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `status`, `attendance`, `outcome`, `start_at`, `end_at`, `host` and `confirmation`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000001",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Jordan",
          "truncated": false,
          "type": "text",
          "value": "Jordan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "jordan.rivera@example.com",
          "truncated": false,
          "type": "email",
          "value": "jordan.rivera@example.com"
        }
      ],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T13:59:00.000Z",
      "end_at": "2026-11-18T14:35:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "free": false,
      "guest_emails": [],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000001",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "jordan.rivera@example.com",
        "first_name": "Jordan",
        "id": "pro_00000000000000000000000001",
        "last_name": "",
        "phone": ""
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-18T14:05:00.000Z",
      "status": "scheduled",
      "submission_id": "sub_00000000000000000000000001",
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {}
    },
    "previous": {
      "attendance": "cancelled",
      "outcome": {
        "cancel_reasons": [
          "Picked another vendor"
        ],
        "recorded_at": "2026-11-12T14:05:00.000Z",
        "recorded_by": "prospect",
        "status": "cancelled"
      },
      "status": "cancelled"
    }
  },
  "id": "evt_00000000000000000000000005",
  "object": "event",
  "revision": 4,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.restored",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-host_changed"></a>

## `booking.host_changed`

Another host takes the call at the same time: a Hub move or swap, a transfer claim, offboarding or this API. Calvana posts it to each enabled endpoint subscribed to `booking.host_changed` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old `host`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "alex.morgan@example.com",
        "id": "mem_00000000000000000000000002",
        "name": "Alex Morgan"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      }
    }
  },
  "id": "evt_00000000000000000000000006",
  "object": "event",
  "revision": 4,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.host_changed",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-confirmed"></a>

## `booking.confirmed`

The prospect confirms the call from any source, or a member or this API marks it confirmed. Confirming a confirmed call records nothing. Calvana posts it to each enabled endpoint subscribed to `booking.confirmed` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old `confirmation`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": true,
        "confirmed_at": "2026-11-12T14:05:00.000Z",
        "source": "sms"
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      }
    }
  },
  "id": "evt_00000000000000000000000007",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.confirmed",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-unconfirmed"></a>

## `booking.unconfirmed`

A member takes a confirmation back, or the prospect replies to decline. Calvana posts it to each enabled endpoint subscribed to `booking.unconfirmed` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old `confirmation`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000001",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "confirmation": {
        "confirmed": true,
        "confirmed_at": "2026-11-12T14:05:00.000Z",
        "source": "sms"
      }
    }
  },
  "id": "evt_00000000000000000000000008",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.unconfirmed",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-updated"></a>

## `booking.updated`

The call's `free`, `guest_emails` or `conferencing` changes. Calvana posts it to each enabled endpoint subscribed to `booking.updated` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `free`, `guest_emails` and `conferencing`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": null,
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "Europe/Warsaw",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "guest_emails": []
    }
  },
  "id": "evt_00000000000000000000000009",
  "object": "event",
  "revision": 3,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.updated",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-prospect_joined"></a>

## `booking.prospect_joined`

The prospect first joins the call's video meeting, on Zoom or Google Meet. Calvana posts it to each enabled endpoint subscribed to `booking.prospect_joined` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` is null.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": {
        "provider": "zoom",
        "status": "ready"
      },
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "UTC",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000010",
  "object": "event",
  "revision": 8,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.prospect_joined",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-host_joined"></a>

## `booking.host_joined`

The call's host first joins its video meeting, on Zoom or Google Meet. Calvana posts it to each enabled endpoint subscribed to `booking.host_joined` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` is null.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000001",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "upcoming",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": {
        "provider": "zoom",
        "status": "ready"
      },
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "UTC",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000011",
  "object": "event",
  "revision": 9,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.host_joined",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="booking-outcome_recorded"></a>

## `booking.outcome_recorded`

The call's outcome is written or changed, other than by a cancel. Calvana posts it to each enabled endpoint subscribed to `booking.outcome_recorded` or `*` whose owner holds `bookings:read`. Set `filters.calendar_ids` and it comes only for bookings on those calendars. `data.previous` holds the old value of each field the change altered among `attendance` and `outcome`.

**Body** · [BookingEvent](schemas.md#bookingevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000002",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [],
      "attendance": "showed",
      "booked_at": "2026-11-12T14:05:00.000Z",
      "booked_by": null,
      "calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "channel": null,
      "conferencing": {
        "provider": "zoom",
        "status": "ready"
      },
      "confirmation": {
        "confirmed": false,
        "confirmed_at": null,
        "source": null
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
      "form": null,
      "free": false,
      "guest_emails": [
        "jordan.rivera@example.com"
      ],
      "host": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      },
      "id": "bkg_00000000000000000000000002",
      "links": null,
      "object": "booking",
      "outcome": {
        "cancel_reasons": [],
        "recorded_at": "2026-11-12T14:05:00.000Z",
        "recorded_by": "host",
        "status": "showed"
      },
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000002",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": null,
      "timezone": "UTC",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      }
    },
    "previous": {
      "attendance": "upcoming",
      "outcome": null
    }
  },
  "id": "evt_00000000000000000000000012",
  "object": "event",
  "revision": 10,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.outcome_recorded",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-created"></a>

## `submission.created`

Calvana captures a prospect's first answers on a form. Calvana posts it to each enabled endpoint subscribed to `submission.created` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` is null.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "casey.nguyen@example.com",
          "truncated": false,
          "type": "email",
          "value": "casey.nguyen@example.com"
        }
      ],
      "booking_id": null,
      "channel": null,
      "completed_at": null,
      "created_at": "2026-11-12T14:05:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000002",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "casey.nguyen@example.com",
        "first_name": "",
        "id": "pro_00000000000000000000000003",
        "last_name": "",
        "phone": ""
      },
      "qualified": null,
      "resume_url": null,
      "routed_calendar": null,
      "score_percent": null,
      "setter": null,
      "status": "partial",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000013",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.created",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-disqualified"></a>

## `submission.disqualified`

The answers disqualify the prospect. Calvana posts it to each enabled endpoint subscribed to `submission.disqualified` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` is null.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Riley",
          "truncated": false,
          "type": "text",
          "value": "Riley"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "riley@example.com",
          "truncated": false,
          "type": "email",
          "value": "riley@example.com"
        }
      ],
      "booking_id": null,
      "channel": null,
      "completed_at": null,
      "created_at": "2026-11-12T14:05:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000003",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "riley@example.com",
        "first_name": "Riley",
        "id": "pro_00000000000000000000000004",
        "last_name": "",
        "phone": ""
      },
      "qualified": false,
      "resume_url": null,
      "routed_calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "score_percent": null,
      "setter": null,
      "status": "disqualified",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000014",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.disqualified",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-abandoned"></a>

## `submission.abandoned`

A partial submission has sat 5 minutes since its last answer with no booking, checked up to 24 hours after that answer. It fires once per submission, and the submission's `status` stays `partial`. Calvana posts it to each enabled endpoint subscribed to `submission.abandoned` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` is null.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": "abandoned",
    "type": "system"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Morgan",
          "truncated": false,
          "type": "text",
          "value": "Morgan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "morgan.chen@example.com",
          "truncated": false,
          "type": "email",
          "value": "morgan.chen@example.com"
        }
      ],
      "booking_id": null,
      "channel": null,
      "completed_at": "2026-11-12T14:05:00.000Z",
      "created_at": "2026-11-12T14:05:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000004",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "morgan.chen@example.com",
        "first_name": "Morgan",
        "id": "pro_00000000000000000000000005",
        "last_name": "",
        "phone": ""
      },
      "qualified": true,
      "resume_url": null,
      "routed_calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "score_percent": null,
      "setter": null,
      "status": "partial",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000015",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.abandoned",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-blocked"></a>

## `submission.blocked`

The spam gate refuses the prospect. Calvana posts it to each enabled endpoint subscribed to `submission.blocked` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` is null.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Free money",
          "truncated": false,
          "type": "text",
          "value": "Free money"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "offers@spam.example",
          "truncated": false,
          "type": "email",
          "value": "offers@spam.example"
        }
      ],
      "booking_id": null,
      "channel": null,
      "completed_at": null,
      "created_at": "2026-11-12T14:05:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000005",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "offers@spam.example",
        "first_name": "Free money",
        "id": "pro_00000000000000000000000006",
        "last_name": "",
        "phone": ""
      },
      "qualified": true,
      "resume_url": null,
      "routed_calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "score_percent": null,
      "setter": null,
      "status": "blocked",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000016",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.blocked",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-completed"></a>

## `submission.completed`

The prospect finishes the form, once per submission. A form that leads to a calendar fires it as it sends the prospect there, whether or not they book, and `status` stays `partial` until `submission.booked`. When a financial check still runs then, it fires once the check ends, so it carries the score, and always before `submission.booked`. A standalone form, which books nothing, fires it as the prospect submits, and `status` turns `completed`. Calvana posts it to each enabled endpoint subscribed to `submission.completed` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` holds the old `status` when the change altered it, and is null otherwise.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Jordan",
          "truncated": false,
          "type": "text",
          "value": "Jordan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "jordan.rivera@example.com",
          "truncated": false,
          "type": "email",
          "value": "jordan.rivera@example.com"
        }
      ],
      "booking_id": null,
      "channel": null,
      "completed_at": "2026-11-12T13:59:00.000Z",
      "created_at": "2026-11-12T13:59:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000001",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "jordan.rivera@example.com",
        "first_name": "Jordan",
        "id": "pro_00000000000000000000000001",
        "last_name": "",
        "phone": ""
      },
      "qualified": true,
      "resume_url": null,
      "routed_calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "score_percent": null,
      "setter": null,
      "status": "partial",
      "updated_at": "2026-11-12T13:59:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000017",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T13:59:00.000Z",
  "type": "submission.completed",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-booked"></a>

## `submission.booked`

The prospect picks a time. `booking.created` fires for the booking in the same change. Calvana posts it to each enabled endpoint subscribed to `submission.booked` or `*` whose owner holds `submissions:read`. Set `filters.form_ids` and it comes only for submissions to those forms. `data.previous` holds the old `status`.

**Body** · [SubmissionEvent](schemas.md#submissionevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Jordan",
          "truncated": false,
          "type": "text",
          "value": "Jordan"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "jordan.rivera@example.com",
          "truncated": false,
          "type": "email",
          "value": "jordan.rivera@example.com"
        }
      ],
      "booking_id": "bkg_00000000000000000000000001",
      "channel": null,
      "completed_at": "2026-11-12T13:59:00.000Z",
      "created_at": "2026-11-12T13:59:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000001",
      "object": "submission",
      "page_url": null,
      "prospect": {
        "email": "jordan.rivera@example.com",
        "first_name": "Jordan",
        "id": "pro_00000000000000000000000001",
        "last_name": "",
        "phone": ""
      },
      "qualified": true,
      "resume_url": null,
      "routed_calendar": {
        "duration_minutes": 30,
        "id": "cal_00000000000000000000000001",
        "name": "Discovery call"
      },
      "score_percent": null,
      "setter": null,
      "status": "booked",
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url_params": {},
      "user_agent": null
    },
    "previous": {
      "status": "partial"
    }
  },
  "id": "evt_00000000000000000000000018",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.booked",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="submission-deleted"></a>

## `submission.deleted`

The submission's form is deleted, which deletes its answers. Calvana posts it to each enabled endpoint subscribed to `submission.deleted` or `*` whose owner holds `submissions:read`. An endpoint with `filters.form_ids` set never gets it, since a deleted submission names no form. `data.previous` is null.

**Body** · [DeletedObjectEvent](schemas.md#deletedobjectevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "deleted": true,
      "id": "sub_00000000000000000000000006",
      "object": "submission"
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000019",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "submission.deleted",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="prospect-created"></a>

## `prospect.created`

A new prospect comes from a form, a booking, or the HubSpot contact sync where the workspace turned on contact creation. Calvana posts it to each enabled endpoint subscribed to `prospect.created` or `*` whose owner holds `prospects:read`. `data.previous` is null.

**Body** · [ProspectEvent](schemas.md#prospectevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "prospect"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "channel": null,
      "created_at": "2026-11-12T13:59:00.000Z",
      "email": "jordan.rivera@example.com",
      "first_name": "Jordan",
      "form_progress": null,
      "id": "pro_00000000000000000000000001",
      "last_name": "",
      "object": "prospect",
      "phone": "",
      "spam": false,
      "updated_at": "2026-11-12T13:59:00.000Z"
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000020",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T13:59:00.000Z",
  "type": "prospect.created",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="prospect-updated"></a>

## `prospect.updated`

A prospect's name, email, phone or spam mark changes. Calvana posts it to each enabled endpoint subscribed to `prospect.updated` or `*` whose owner holds `prospects:read`. `data.previous` holds the old value of each field the change altered among `first_name`, `last_name`, `email`, `phone` and `spam`.

**Body** · [ProspectEvent](schemas.md#prospectevent)

```json
{
  "actor": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "member_id": null,
    "reason": null,
    "type": "api_key"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "channel": null,
      "created_at": "2026-11-12T14:05:00.000Z",
      "email": "dana@example.com",
      "first_name": "Dana",
      "form_progress": null,
      "id": "pro_00000000000000000000000002",
      "last_name": "Kowalski",
      "object": "prospect",
      "phone": "+48601234567",
      "spam": false,
      "updated_at": "2026-11-12T14:05:00.000Z"
    },
    "previous": {
      "phone": "+48600100200"
    }
  },
  "id": "evt_00000000000000000000000021",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "prospect.updated",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="note-created"></a>

## `note.created`

A member adds a note in the app, or this API adds one. Calvana posts it to each enabled endpoint subscribed to `note.created` or `*` whose owner holds `prospects:read`. `data.previous` is null.

**Body** · [NoteEvent](schemas.md#noteevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "author": {
        "email": "casey.jones@example.com",
        "id": "mem_00000000000000000000000003",
        "name": "Casey Jones"
      },
      "content": "Wants a demo for 12 seats.",
      "created_at": "2026-11-12T14:05:00.000Z",
      "id": "not_00000000000000000000000001",
      "object": "note",
      "prospect_id": "pro_00000000000000000000000002",
      "source": "app",
      "updated_at": "2026-11-12T14:05:00.000Z"
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000022",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "note.created",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="note-updated"></a>

## `note.updated`

A member edits a note's text. Calvana posts it to each enabled endpoint subscribed to `note.updated` or `*` whose owner holds `prospects:read`. `data.previous` holds the old `content`.

**Body** · [NoteEvent](schemas.md#noteevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "author": {
        "email": "casey.jones@example.com",
        "id": "mem_00000000000000000000000003",
        "name": "Casey Jones"
      },
      "content": "Wants a demo for 15 seats.",
      "created_at": "2026-11-12T14:05:00.000Z",
      "id": "not_00000000000000000000000001",
      "object": "note",
      "prospect_id": "pro_00000000000000000000000002",
      "source": "app",
      "updated_at": "2026-11-12T14:05:00.000Z"
    },
    "previous": {
      "content": "Wants a demo for 12 seats."
    }
  },
  "id": "evt_00000000000000000000000023",
  "object": "event",
  "revision": 2,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "note.updated",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

<a id="note-deleted"></a>

## `note.deleted`

A member deletes a note. Calvana posts it to each enabled endpoint subscribed to `note.deleted` or `*` whose owner holds `prospects:read`. `data.previous` is null.

**Body** · [DeletedObjectEvent](schemas.md#deletedobjectevent)

```json
{
  "actor": {
    "api_key_id": null,
    "app": null,
    "member_id": "mem_00000000000000000000000003",
    "reason": null,
    "type": "member"
  },
  "api_version": "v1",
  "data": {
    "object": {
      "deleted": true,
      "id": "not_00000000000000000000000001",
      "object": "note"
    },
    "previous": null
  },
  "id": "evt_00000000000000000000000024",
  "object": "event",
  "revision": 3,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "note.deleted",
  "workspace_id": "wsp_00000000000000000000000001"
}
```
