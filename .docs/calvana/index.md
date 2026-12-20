# Calvana API

[Calvana documentation](https://app.calvana.com/docs/api) · Updated November 19, 2026 · Saved 2026-12-20

Read your workspace's bookings, prospects and form answers from your own code, hear about changes through signed webhooks, and act on bookings. This page covers what v1 offers, the first ten minutes with a key, and the rules every request follows.

## Offline guide

This snapshot covers the public v1 beta. The [Magnus integration plan](../../docs/plans/calvana.html) shows how a tenant can choose Calendly or Calvana for new bookings and switch either way while keeping existing invitations with their original provider. Check the linked source pages for changes before implementing.

| Topic | Read |
| --- | --- |
| First request, IDs and coverage | [Overview below](#what-v1-covers) · [Authentication and scopes](api/authentication.md) |
| HTTP contract | [Operations](api/reference.md) · [Schemas](api/schemas.md) · [Errors](api/errors.md) |
| Analytics | [Eight reporting endpoints](api/reference.md#analytics) · [Filters and paging](api/pagination.md#analytics) · [Scope](api/authentication.md#scopes) · [Limits](api/rate-limits.md#budgets) |
| Synchronization and retries | [Pagination and syncing](api/pagination.md) · [Idempotency](api/idempotency.md) · [Rate limits](api/rate-limits.md) |
| Webhook delivery | [Events, signing and retries](api/webhooks.md) · [Example payloads](api/webhook-payloads.md) |
| Compatibility | [Versioning](api/versioning.md) · [Changelog](api/changelog.md) |
| AI clients | [Claude and MCP](api/mcp.md) |
| Workflows, Zapier and templates | [Calvana objects](reference/objects.md) · [Events](reference/events.md) |

Use the API schemas and webhook guide for direct integrations. The workflow references use different identifiers and names, such as `booking_created` for the v1 event `booking.created`.

The operation, schema and payload tables come from Calvana's [public OpenAPI document](https://api.calvana.com/v1/openapi.json). The three diagrams have been transcribed into Mermaid. Links to pages outside this snapshot open the vendor site.

### Changes to check before connecting

The 20 December 2026 snapshot contains 54 operations, 110 schemas and 24 webhook examples. The [current OpenAPI file](https://api.calvana.com/v1/openapi.json) still reports `1.0.0-beta`. Compare its contents when refreshing this guide.

| Area | What changed |
| --- | --- |
| Hosting | [Members](api/schemas.md#member) can have a custom role. Inspect `takes_calls`, host membership and `pickable` for scheduling. Read [invite restrictions](api/reference.md#create_invite) separately. |
| Duplicate bookings | [Booking creation](api/reference.md#create_booking) can reject a second call even on a calendar that accepts duplicates. See [the 409 response](api/errors.md#prospect_already_booked). |
| Attendance | [Both participants absent](api/schemas.md#outcome) is now an outcome. The [changelog](api/changelog.md) explains the silent historical update and the disconnected video account exception. Include [incremental reads](api/pagination.md#updated-after) in reconciliation. |
| Client tools | Check [MCP tools and errors](api/mcp.md#tools), [feedback](api/reference.md#send_feedback) and its [separate quota](api/rate-limits.md#budgets). |

[What v1 covers](#what-v1-covers) · [The first ten minutes](#first-ten-minutes) · [Requests and responses](#requests) · [IDs](#ids) · [What v1 leaves out](#not-in-v1) · [Getting help](#help)

<a id="what-v1-covers"></a>

## What v1 covers

Version 1 of the API lets your own code read a workspace's bookings, prospects, form submissions and calendars, hear about every change through webhooks, and act on bookings.

- **Base URL** — `https://api.calvana.com/v1`
- **Credentials** — An API key in the Authorization header, made on Settings > Developers
- **Format** — JSON in and out, snake_case keys, timestamps in UTC
- **Contract** — An OpenAPI 3.1 document at `https://api.calvana.com/v1/openapi.json`, shown on the [Reference](api/reference.md) page
- **Access** — Open beta. /v1 answers every workspace.

| Area | Operations |
| --- | --- |
| Read | Workspace, members, calendars, forms, bookings, submissions, prospects and their notes |
| Listen | The event log, webhook endpoints, deliveries and their attempts |
| Act on bookings | Cancel, reschedule, change host and confirm a booking. Update a prospect, add a note. Read a calendar's open times. |
| Book | Route a prospect's answers through a form. Book a call through a form, as the booking page does. |

### Analytics

The [changelog](api/changelog.md) and [live OpenAPI contract](https://api.calvana.com/v1/openapi.json) list eight analytics reads. Use a key with `analytics:read`. Each request consumes both [analytics and general read capacity](api/rate-limits.md#budgets).

| Question | Where to start |
| --- | --- |
| What can this workspace measure and filter? | [Options](api/reference.md#get_analytics_options) and [dimension values](api/reference.md#get_analytics_values) |
| Are more prospects booking and attending? | [Summary and trends](api/reference.md#get_analytics_summary) |
| Which hosts or lead grades account for a change? | [Breakdown](api/reference.md#get_analytics_breakdown) and [underlying calls](api/reference.md#list_analytics_calls) |
| Which weekdays and times work best? | [Heatmap](api/reference.md#get_analytics_heatmap) |
| How much of the calendar is booked? | [Capacity](api/reference.md#get_analytics_capacity) and [capacity by start time](api/reference.md#get_analytics_capacity_slots) |

The API is an open beta: every workspace has it, with nothing to turn on, and no operation needs a beta header. Shapes may still change in the beta. The promise on the [Versioning](api/versioning.md) page starts when the beta ends.

```mermaid
sequenceDiagram
    participant App as Your code
    participant API as Calvana API
    participant Hook as Your HTTPS endpoint
    App->>API: GET /v1/bookings with API key
    API-->>App: Page of bookings and next_cursor
    Note over API: Prospect books a call
    API->>Hook: Signed booking.created
    Hook-->>API: 2xx within 10 seconds
    App->>API: GET /v1/events after downtime
```

Your code reads with a key and hears about changes from webhooks. The event log covers anything a webhook missed.

<a id="first-ten-minutes"></a>

## The first ten minutes

1. In Calvana, open Settings, then Developers, and create an API key with the Read only preset. Only an Owner or Admin can. Copy the key now, because Calvana shows it once.
2. Ask for your workspace. A `200` means the key works.

**Request**

```bash
curl https://api.calvana.com/v1/workspace \
  -H "Authorization: Bearer calvana_live_..."
```

**200 OK**

```json
{
  "id": "wsp_01h8x2c4d6f8g0j2k4m6n8p0q2",
  "object": "workspace",
  "name": "Acme Sales",
  "link_name": "acme",
  "timezone": "America/New_York",
  "time_format": "12h",
  "created_at": "2025-03-04T10:15:00Z"
}
```

3. List your next five scheduled calls. `links` is `null` because the Read only preset leaves out `links:read`, the scope for the prospect's booking links.

**Request**

```bash
curl "https://api.calvana.com/v1/bookings?status=scheduled&start_after=2026-11-10T00:00:00Z&limit=5" \
  -H "Authorization: Bearer calvana_live_..."
```

**200 OK**

```json
{
  "object": "list",
  "data": [
    {
      "id": "bkg_01jc8r2s4t6v8x0z2b4d6f8h0j",
      "object": "booking",
      "status": "scheduled",
      "attendance": "upcoming",
      "outcome": null,
      "start_at": "2026-11-12T16:00:00Z",
      "end_at": "2026-11-12T16:30:00Z",
      "timezone": "America/Chicago",
      "calendar": { "id": "cal_01h9b4d6f8h0j2k4m6p8r0t2v4", "name": "Intro Call", "duration_minutes": 30 },
      "host": { "id": "mem_01h9a3c5e7g9j1k3m5n7p9r1s3", "name": "Casey Jones", "email": "casey@acme.com" },
      "setter": null,
      "booked_by": null,
      "prospect": {
        "id": "pro_01jc7q1r3s5t7v9x1z3b5d7f9h",
        "first_name": "Jane",
        "last_name": "Doe",
        "email": "jane@example.com",
        "phone": "+15551234567"
      },
      "guest_emails": [],
      "form": { "id": "frm_01h9c5e7g9j1k3m5n7q9s1t3w5", "name": "Website form" },
      "submission_id": "sub_01jc8r2s4t6v8x0z2b4d6f8h0j",
      "answers": [
        {
          "question_id": "qst_01h9c6f8h0j2k4m6n8p0r2s4t6",
          "question_text": "What is your monthly budget?",
          "type": "dropdown",
          "value": "$5k to $10k",
          "text": "$5k to $10k",
          "truncated": false
        }
      ],
      "confirmation": { "confirmed": true, "confirmed_at": "2026-11-11T09:12:40Z", "source": "sms" },
      "free": false,
      "reschedule_count": 0,
      "conferencing": { "provider": "zoom", "status": "ready" },
      "links": null,
      "channel": null,
      "url_params": { "utm_source": "youtube", "utm_campaign": "strategy-call" },
      "booked_at": "2026-11-09T18:41:07Z",
      "created_at": "2026-11-09T18:39:52Z",
      "updated_at": "2026-11-11T09:12:40Z"
    }
  ],
  "has_more": false,
  "next_cursor": null
}
```

4. On Settings > Developers, add a webhook endpoint with the URL of a request inspector you can watch, and press Send test event. The inspector shows a signed `POST` whose body has `"test": true` and made-up IDs.
5. Copy the Node or Python verifier from [Webhooks](api/webhooks.md#signing), give it the endpoint's signing secret, and check the request you captured. The verifier refuses a request signed more than 5 minutes ago, so check within 5 minutes or send another test event.

<a id="requests"></a>

## Requests and responses

- HTTPS only. A plain `http://` request gets 403 `insecure_transport` and no redirect.
- Paths have no trailing slash. `/v1/bookings/` is a 404.
- Bodies are JSON, sent with `Content-Type: application/json`, up to 1 MB.
- An unknown body field or query parameter is 400 `unknown_parameter`, so a typo fails instead of being ignored.
- A timestamp you send needs an offset or `Z`. One without is 400.
- Every field the reference lists is in every response. A missing value is `null` where the reference says nullable, and `""` or `[]` elsewhere.
- Times come back in UTC with `Z`, durations as whole minutes in `*_minutes` fields, phone numbers in E.164 and emails in lower case.
- Every response carries `X-Request-Id`. Quote it when you ask us about a request.
- Call /v1 from a server. A request with an `Origin` header, which browsers send, gets 403 `browser_not_allowed`, because a key in a web page is a leaked key.
- Don't call the app's own `/api` routes. They change on any deploy and drop the `Authorization` header.

<a id="ids"></a>

## IDs

Every ID is a type prefix and 26 characters, such as `bkg_01jc8r2s4t6v8x0z2b4d6f8h0j`. An ID with the wrong prefix is 404. Store IDs as opaque strings of up to 64 characters.

| Prefix | Object |
| --- | --- |
| `wsp_` | Workspace |
| `mem_` | Member |
| `cal_` | Calendar |
| `frm_` | Form |
| `qst_` | Question |
| `bkg_` | Booking |
| `sub_` | Submission |
| `pro_` | Prospect |
| `not_` | Note |
| `evt_` | Event |
| `whe_` | Webhook endpoint |
| `whd_` | Webhook delivery |
| `key_` | API key |
| `inv_` | Invite |
| `fbk_` | Feedback |
| `rol_` | Custom role |

A booking and the form submission that made it share their 26 characters. `sub_` is the form attempt with its answers, at every stage. `bkg_` is the call, once the prospect picks a time. `booking.submission_id` and `submission.booking_id` link them.

<a id="not-in-v1"></a>

## What v1 leaves out

> **Contract check, 20 December 2026.** The [overview](https://app.calvana.com/docs/api#not-in-v1) below predates some endpoints. The current contract includes [analytics reads](api/reference.md#analytics), [member and invite operations](api/reference.md#members) and [calendar host changes](api/reference.md#add_calendar_host). The API key inherits the creator’s permission limits. Check [the changelog](api/changelog.md) for differences between REST and MCP.

- Creating or editing forms, calendars, routing, workflows, message templates and working hours. The app's builders check these as you make them.
- Members and invites. Owners grant access in the app, where they see what they grant.
- Messages, the Hub schedule, transfers, pull-ups, analytics and billing.
- Deleting a booking or a prospect. Calvana doesn't delete either today.
- Creating a prospect on its own. A prospect comes from a form or a booking, as in the app.

<a id="help"></a>

## Getting help

Settings > Developers lists each key's requests from the last 7 days with method, path, status and request ID, which answers most "why did this fail" questions. For the rest, email [help@calvana.com](mailto:help@calvana.com) with the `X-Request-Id`.
