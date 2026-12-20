# API reference

[Calvana index](../index.md) · [Calvana documentation](https://app.calvana.com/docs/api/reference) · Updated November 19, 2026 · Saved 2026-12-20

Every v1 operation with its parameters, fields, responses and errors, rendered from the OpenAPI document the API serves.

<a id="using"></a>

## Using the reference

This page renders the OpenAPI 3.1 document the API serves at `https://api.calvana.com/v1/openapi.json`, which takes no key. Each operation shows the scope it needs, its parameters and body, every response with its fields, and samples in curl, Node and Python.

- Generate a typed client from the document with openapi-typescript, openapi-generator or any OpenAPI tool. Calvana has no official SDK yet.
- An enum marked `x-calvana-open-enum` can gain values inside v1, so handle values you don't know ([open and closed enums](versioning.md#enums)).
- The page has no button to send a request, because /v1 refuses requests from browsers. Try a request with curl or from your server.
- Every error is a problem document with a stable `code`, listed on the [Errors](errors.md) page with what to do about each.

## Operation index

[OpenAPI 3.1.0](https://api.calvana.com/v1/openapi.json) · Calvana `1.0.0-beta` · Saved 2026-12-20

The online reference generates client samples interactively. This snapshot groups operations by resource, preserves the published JSON examples and provides one shared set of curl, Node.js and Python examples. The [schemas](schemas.md) list field types and constraints. See [webhook payloads](webhook-payloads.md) for the events Calvana sends to you.

**Base URL** · `https://api.calvana.com/v1` · [Authentication](authentication.md) · [Shared response headers and errors](#responses) · [Request examples](#examples)

| Resource | Operation | Endpoint | Scope |
| --- | --- | --- | --- |
| Workspace | [Get the workspace](#get_workspace) | `GET /workspace` | Any key |
| Members | [List invites](#list_invites) | `GET /invites` | `members:read` |
| Members | [Invite a member](#create_invite) | `POST /invites` | `members:write` |
| Members | [Get an invite](#get_invite) | `GET /invites/{invite_id}` | `members:read` |
| Members | [Revoke an invite](#revoke_invite) | `DELETE /invites/{invite_id}` | `members:write` |
| Members | [List members](#list_members) | `GET /members` | `members:read` |
| Members | [Get a member](#get_member) | `GET /members/{member_id}` | `members:read` |
| Members | [Deactivate a member](#deactivate_member) | `POST /members/{member_id}/deactivate` | `members:write` |
| Calendars | [List calendars](#list_calendars) | `GET /calendars` | `calendars:read` |
| Calendars | [Get a calendar](#get_calendar) | `GET /calendars/{calendar_id}` | `calendars:read` |
| Calendars | [List a calendar's open times](#get_calendar_availability) | `GET /calendars/{calendar_id}/availability` | `availability:read` |
| Calendars | [Add a calendar host](#add_calendar_host) | `POST /calendars/{calendar_id}/hosts` | `calendars:write` |
| Calendars | [Remove a calendar host](#remove_calendar_host) | `DELETE /calendars/{calendar_id}/hosts/{member_id}` | `calendars:write` |
| Forms | [List forms](#list_forms) | `GET /forms` | `forms:read` |
| Forms | [Get a form](#get_form) | `GET /forms/{form_id}` | `forms:read` |
| Forms | [Route answers through a form](#route_form_answers) | `POST /forms/{form_id}/route` | `availability:read` |
| Bookings | [List bookings](#list_bookings) | `GET /bookings` | `bookings:read` |
| Bookings | [Book a call through a form](#create_booking) | `POST /bookings` | `bookings:create` |
| Bookings | [Get a booking](#get_booking) | `GET /bookings/{booking_id}` | `bookings:read` |
| Bookings | [Cancel a booking](#cancel_booking) | `POST /bookings/{booking_id}/cancel` | `bookings:write` |
| Bookings | [Change a booking's host](#change_booking_host) | `POST /bookings/{booking_id}/change_host` | `bookings:write` |
| Bookings | [Confirm a booking](#confirm_booking) | `POST /bookings/{booking_id}/confirm` | `bookings:write` |
| Bookings | [Reschedule a booking](#reschedule_booking) | `POST /bookings/{booking_id}/reschedule` | `bookings:write` |
| Submissions | [List submissions](#list_submissions) | `GET /submissions` | `submissions:read` |
| Submissions | [Get a submission](#get_submission) | `GET /submissions/{submission_id}` | `submissions:read` |
| Prospects | [List prospects](#list_prospects) | `GET /prospects` | `prospects:read` |
| Prospects | [Get a prospect](#get_prospect) | `GET /prospects/{prospect_id}` | `prospects:read` |
| Prospects | [Update a prospect](#update_prospect) | `PATCH /prospects/{prospect_id}` | `prospects:write` |
| Prospects | [List a prospect's notes](#list_prospect_notes) | `GET /prospects/{prospect_id}/notes` | `prospects:read` |
| Prospects | [Add a note to a prospect](#create_prospect_note) | `POST /prospects/{prospect_id}/notes` | `prospects:write` |
| Analytics | [Split the rates by a dimension](#get_analytics_breakdown) | `GET /analytics/breakdown` | `analytics:read` |
| Analytics | [List the calls behind a number](#list_analytics_calls) | `GET /analytics/calls` | `analytics:read` |
| Analytics | [Get how full the calendars are](#get_analytics_capacity) | `GET /analytics/capacity` | `analytics:read` |
| Analytics | [Get how full each time of a day is](#get_analytics_capacity_slots) | `GET /analytics/capacity/slots` | `analytics:read` |
| Analytics | [Get the calls by weekday and time](#get_analytics_heatmap) | `GET /analytics/heatmap` | `analytics:read` |
| Analytics | [List what Analytics can count](#get_analytics_options) | `GET /analytics/options` | `analytics:read` |
| Analytics | [Get the headline numbers](#get_analytics_summary) | `GET /analytics/summary` | `analytics:read` |
| Analytics | [List a dimension's values](#get_analytics_values) | `GET /analytics/values` | `analytics:read` |
| Events | [List events](#list_events) | `GET /events` | Any key |
| Events | [Get an event](#get_event) | `GET /events/{event_id}` | Any key |
| Webhook endpoints | [Get a webhook delivery](#get_webhook_delivery) | `GET /webhook_deliveries/{delivery_id}` | `webhooks:read` |
| Webhook endpoints | [List a delivery's attempts](#list_webhook_attempts) | `GET /webhook_deliveries/{delivery_id}/attempts` | `webhooks:read` |
| Webhook endpoints | [Retry a webhook delivery](#retry_webhook_delivery) | `POST /webhook_deliveries/{delivery_id}/retry` | `webhooks:write` |
| Webhook endpoints | [List webhook endpoints](#list_webhook_endpoints) | `GET /webhook_endpoints` | `webhooks:read` |
| Webhook endpoints | [Create a webhook endpoint](#create_webhook_endpoint) | `POST /webhook_endpoints` | `webhooks:write` |
| Webhook endpoints | [Get a webhook endpoint](#get_webhook_endpoint) | `GET /webhook_endpoints/{endpoint_id}` | `webhooks:read` |
| Webhook endpoints | [Update a webhook endpoint](#update_webhook_endpoint) | `PATCH /webhook_endpoints/{endpoint_id}` | `webhooks:write` |
| Webhook endpoints | [Delete a webhook endpoint](#delete_webhook_endpoint) | `DELETE /webhook_endpoints/{endpoint_id}` | `webhooks:write` |
| Webhook endpoints | [List an endpoint's deliveries](#list_webhook_deliveries) | `GET /webhook_endpoints/{endpoint_id}/deliveries` | `webhooks:read` |
| Webhook endpoints | [Replay events to an endpoint](#replay_webhook_events) | `POST /webhook_endpoints/{endpoint_id}/replay` | `webhooks:write` |
| Webhook endpoints | [Rotate an endpoint's signing secret](#rotate_webhook_endpoint_secret) | `POST /webhook_endpoints/{endpoint_id}/rotate_secret` | `webhooks:write` |
| Webhook endpoints | [Send a test event](#send_test_event) | `POST /webhook_endpoints/{endpoint_id}/test` | `webhooks:write` |
| Feedback | [Send feedback](#send_feedback) | `POST /feedback` | Any key |
| Meta | [Get this OpenAPI document](#get_openapi) | `GET /openapi.json` | Public |

## Examples

These three local examples make the same read-only request. Supply a workspace key through `CALVANA_API_KEY` on the server. The operation sections below give the method, path, parameters, JSON body and response for each call. Replace example identifiers and times with your own values. For changes, check [idempotency](idempotency.md) before retrying.

```bash
curl --fail-with-body "https://api.calvana.com/v1/workspace" \
  -H "Authorization: Bearer $CALVANA_API_KEY"
```

```js
// Node.js, in an ES module
const response = await fetch("https://api.calvana.com/v1/workspace", {
  headers: { Authorization: `Bearer ${process.env.CALVANA_API_KEY}` },
});
if (!response.ok) throw new Error(`HTTP ${response.status}`);
console.log(await response.json());
```

```python
import json
import os
from urllib.request import Request, urlopen

request = Request("https://api.calvana.com/v1/workspace", headers={
    "Authorization": "Bearer " + os.environ["CALVANA_API_KEY"],
})
with urlopen(request, timeout=10) as response:
    print(json.load(response))
```

## Responses

The Calvana API, version 1. It reads and changes a workspace's members, calendars, forms, bookings, submissions and prospects, and sends webhooks when they change. The guides at [the local index](../index.md) explain each topic.

- Send `Authorization: Bearer <key>` with an API key from Settings > Developers. Each operation that needs a scope names it in `x-calvana-scope`.
- Bodies are JSON with snake_case names, at most 1 MB, sent as `application/json`. Every field a schema lists is in every answer, and its description says when it can be null.
- Timestamps are RFC 3339 in UTC, with `Z` and exactly three fractional digits: `2026-11-12T16:00:00.000Z`. Time zones are IANA names.
- IDs carry a type prefix, such as `bkg_` for a booking. Store them as opaque strings of up to 64 characters.
- Errors are RFC 9457 problem documents with a stable `code`. Each operation lists, under each status, the codes it can answer, with one example each. Three codes belong to no operation: `insecure_transport` for plain HTTP, `route_not_found` for a path no route matches, and `method_not_allowed` for a method a path lacks.
- Lists page with a cursor. Send `limit`, from 1 to 200 with a default of 50, then pass `next_cursor` as `cursor` while `has_more` is true. Each list names these in `x-calvana-pagination`.
- Every POST and PATCH takes an `Idempotency-Key`. A retry with the same key and request answers the first response again for 24 hours. GET and DELETE ignore the header.
- All of v1 is an open beta, as the `-beta` in its version says, so shapes may change. A `Calvana-Beta` header is ignored.
- An enum marked `x-calvana-open-enum: true` can gain values inside v1. Treat a value you don't know as "other". Every other enum is closed.
- Every answer carries `X-Request-Id`, which a problem document repeats as `request_id`. Each response lists the rate limit headers it carries. A 429 adds `Retry-After`, and so does a 503 when Calvana knows how long to wait.
- `HEAD` works wherever `GET` does: the same status and headers, with no body. No path has `OPTIONS`, so it answers 405 after the path's browser and credential checks. A 405 carries `Allow` with the path's methods.

| Response header | Type | Meaning |
| --- | --- | --- |
| `X-Request-Id` | string (`uuid`) | The request's ID. Errors repeat it as `request_id`. |
| `RateLimit` | string | The counter closest to running out: its name, `r` the requests left and `t` the seconds until it resets (draft-ietf-httpapi-ratelimit-headers).<br>Example `"api_read_minute";r=212;t=37` |
| `RateLimit-Policy` | string | Every counter this request counted against, comma-separated: its name, `q` the requests it allows and `w` its window in seconds.<br>Example `"api_read_minute";q=300;w=60, "api_read_workspace_minute";q=1200;w=60, "api_read_workspace_hour";q=30000;w=3600` |
| `Retry-After` | integer<br>min `1` | Whole seconds to wait before retrying. |
| `Idempotent-Replayed` | boolean | `true` when the answer is a stored replay of an earlier POST or PATCH with the same `Idempotency-Key`. |
| `Deprecation` | string | When the operation was deprecated, as `@` and Unix seconds (RFC 9745).<br>Example `@1772323200` |
| `Sunset` | string | When the operation stops answering, as an HTTP date (RFC 8594).<br>Example `Wed, 01 Sep 2027 00:00:00 GMT` |
| `Link` | string | The page naming the replacement, with rel="deprecation".<br>Example `<https://calvana.com/docs/api/changelog>; rel="deprecation"` |
| `WWW-Authenticate` | string | Bearer challenge for 401 and 403. |

The operation tables link each problem code to the [error guide](errors.md). Error bodies use the [Problem](schemas.md#problem) schema.

| HTTP | Meaning | Response headers listed by the API |
| --- | --- | --- |
| 400 | The request is malformed: an unknown or invalid parameter or field, a body that isn't JSON, or a cursor this list didn't give out. `errors` points at each problem. | `X-Request-Id`, `Idempotent-Replayed`, `RateLimit`, `RateLimit-Policy` |
| 401 | No credential was sent, or the key or token is unknown, revoked or expired. | `X-Request-Id`, `WWW-Authenticate` |
| 403 | The credential may not make this request. `code` says why, and the examples list every reason this operation can give. | `X-Request-Id`, `WWW-Authenticate`, `RateLimit`, `RateLimit-Policy` |
| 404 | No such object in this workspace. | `X-Request-Id`, `Idempotent-Replayed`, `RateLimit`, `RateLimit-Policy` |
| 409 | The object's state refuses the change, or a request with the same `Idempotency-Key` is still running. | `X-Request-Id`, `Idempotent-Replayed`, `RateLimit`, `RateLimit-Policy` |
| 413 | The body is over 1 MB. | `X-Request-Id`, `RateLimit`, `RateLimit-Policy` |
| 414 | The URL is over 8,000 bytes. | `X-Request-Id`, `RateLimit`, `RateLimit-Policy` |
| 415 | The body isn't `application/json`. | `X-Request-Id`, `RateLimit`, `RateLimit-Policy` |
| 422 | The request is well formed, but a rule refuses it. `code` names the rule. | `X-Request-Id`, `Idempotent-Replayed`, `RateLimit`, `RateLimit-Policy` |
| 429 | A rate limit counter is full. Wait `Retry-After` seconds, then retry. | `X-Request-Id`, `Retry-After`, `RateLimit`, `RateLimit-Policy` |
| 500 | A bug on Calvana's side. The body holds no detail of it. Quote `request_id` when you report it. | `X-Request-Id`, `RateLimit`, `RateLimit-Policy` |
| 502 | A provider call the change needed failed. Retry with the same Idempotency-Key. | `X-Request-Id`, `RateLimit`, `RateLimit-Policy` |
| 503 | Calvana is briefly unavailable, or a database statement ran over 5 seconds. Retry with backoff, after `Retry-After` seconds when the answer gives it. | `X-Request-Id`, `Retry-After`, `RateLimit`, `RateLimit-Policy` |

<details>
<summary>Problem document examples by error code</summary>

**`invalid_request`**

```json
{
  "type": "https://calvana.com/docs/api/errors#invalid_request",
  "title": "Invalid request",
  "status": 400,
  "code": "invalid_request",
  "detail": "limit: Input should be less than or equal to 200",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": [
    {
      "parameter": "limit",
      "code": "less_than_equal",
      "detail": "Input should be less than or equal to 200"
    }
  ]
}
```

**`invalid_json`**

```json
{
  "type": "https://calvana.com/docs/api/errors#invalid_json",
  "title": "Invalid JSON",
  "status": 400,
  "code": "invalid_json",
  "detail": "The body isn't valid JSON: Expecting ',' delimiter: line 1 column 12.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`unknown_parameter`**

```json
{
  "type": "https://calvana.com/docs/api/errors#unknown_parameter",
  "title": "Unknown parameter",
  "status": 400,
  "code": "unknown_parameter",
  "detail": "Unknown field: colour",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": [
    {
      "pointer": "/colour",
      "code": "extra_forbidden",
      "detail": "Extra inputs are not permitted"
    }
  ]
}
```

**`invalid_cursor`**

```json
{
  "type": "https://calvana.com/docs/api/errors#invalid_cursor",
  "title": "Invalid cursor",
  "status": 400,
  "code": "invalid_cursor",
  "detail": "That cursor isn't one this list gave out.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`missing_credentials`**

```json
{
  "type": "https://calvana.com/docs/api/errors#missing_credentials",
  "title": "Missing credentials",
  "status": 401,
  "code": "missing_credentials",
  "detail": "Send Authorization: Bearer <key>.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`invalid_credentials`**

```json
{
  "type": "https://calvana.com/docs/api/errors#invalid_credentials",
  "title": "Invalid credentials",
  "status": 401,
  "code": "invalid_credentials",
  "detail": "The key is unknown, revoked or expired.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`insufficient_scope`**

```json
{
  "type": "https://calvana.com/docs/api/errors#insufficient_scope",
  "title": "Insufficient scope",
  "status": 403,
  "code": "insufficient_scope",
  "detail": "This key lacks the bookings:read scope.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`ip_not_allowed`**

```json
{
  "type": "https://calvana.com/docs/api/errors#ip_not_allowed",
  "title": "IP address not allowed",
  "status": 403,
  "code": "ip_not_allowed",
  "detail": "This key only works from the addresses its allowlist names.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`browser_not_allowed`**

```json
{
  "type": "https://calvana.com/docs/api/errors#browser_not_allowed",
  "title": "Browser requests not allowed",
  "status": 403,
  "code": "browser_not_allowed",
  "detail": "Call /v1 from a server. A key in a web page is a leaked key.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`not_endpoint_owner`**

```json
{
  "type": "https://calvana.com/docs/api/errors#not_endpoint_owner",
  "title": "Not the endpoint's owner",
  "status": 403,
  "code": "not_endpoint_owner",
  "detail": "Only the credential that made this endpoint may change it, or an Owner in the app.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`resource_not_found`**

```json
{
  "type": "https://calvana.com/docs/api/errors#resource_not_found",
  "title": "Resource not found",
  "status": 404,
  "code": "resource_not_found",
  "detail": "No such object in this workspace.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`booking_cancelled`**

```json
{
  "type": "https://calvana.com/docs/api/errors#booking_cancelled",
  "title": "Booking cancelled",
  "status": 409,
  "code": "booking_cancelled",
  "detail": "This call is cancelled.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`call_already_started`**

```json
{
  "type": "https://calvana.com/docs/api/errors#call_already_started",
  "title": "Call already started",
  "status": 409,
  "code": "call_already_started",
  "detail": "Cannot move a booking that already happened",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`outcome_already_recorded`**

```json
{
  "type": "https://calvana.com/docs/api/errors#outcome_already_recorded",
  "title": "Outcome already recorded",
  "status": 409,
  "code": "outcome_already_recorded",
  "detail": "This call already has an outcome.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`slot_unavailable`**

```json
{
  "type": "https://calvana.com/docs/api/errors#slot_unavailable",
  "title": "Slot unavailable",
  "status": 409,
  "code": "slot_unavailable",
  "detail": "Outside working hours.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": [
    {
      "code": "off_hours",
      "detail": "Outside working hours."
    }
  ]
}
```

**`host_not_pickable`**

```json
{
  "type": "https://calvana.com/docs/api/errors#host_not_pickable",
  "title": "Host not pickable",
  "status": 409,
  "code": "host_not_pickable",
  "detail": "Dana Ito doesn't host this calendar.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`prospect_email_taken`**

```json
{
  "type": "https://calvana.com/docs/api/errors#prospect_email_taken",
  "title": "Prospect email taken",
  "status": 409,
  "code": "prospect_email_taken",
  "detail": "Another prospect in this workspace has dana@example.com.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`booking_changed`**

```json
{
  "type": "https://calvana.com/docs/api/errors#booking_changed",
  "title": "Booking changed",
  "status": 409,
  "code": "booking_changed",
  "detail": "Booking changed, please retry",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`prospect_already_booked`**

```json
{
  "type": "https://calvana.com/docs/api/errors#prospect_already_booked",
  "title": "Prospect already booked",
  "status": 409,
  "code": "prospect_already_booked",
  "detail": "You already have an upcoming call.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`reschedule_credits_used_up`**

```json
{
  "type": "https://calvana.com/docs/api/errors#reschedule_credits_used_up",
  "title": "Reschedule credits used up",
  "status": 409,
  "code": "reschedule_credits_used_up",
  "detail": "The prospect has used up their reschedule credits on this calendar.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`conflict`**

```json
{
  "type": "https://calvana.com/docs/api/errors#conflict",
  "title": "Conflict",
  "status": 409,
  "code": "conflict",
  "detail": "This call has no time to move.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`booking_account_missing`**

```json
{
  "type": "https://calvana.com/docs/api/errors#booking_account_missing",
  "title": "Team booking account missing",
  "status": 409,
  "code": "booking_account_missing",
  "detail": "The team booking account isn't connected. Connect it in Settings > Integrations > Team booking account.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`already_member`**

```json
{
  "type": "https://calvana.com/docs/api/errors#already_member",
  "title": "Already a member",
  "status": 409,
  "code": "already_member",
  "detail": "Already a member of this workspace.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`already_invited`**

```json
{
  "type": "https://calvana.com/docs/api/errors#already_invited",
  "title": "Already invited",
  "status": 409,
  "code": "already_invited",
  "detail": "This email already has an invite. Resend or revoke it instead.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`member_is_owner`**

```json
{
  "type": "https://calvana.com/docs/api/errors#member_is_owner",
  "title": "Member is an Owner",
  "status": 409,
  "code": "member_is_owner",
  "detail": "An Owner can't be deactivated. Change their role in the app first.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`member_inactive`**

```json
{
  "type": "https://calvana.com/docs/api/errors#member_inactive",
  "title": "Member inactive",
  "status": 409,
  "code": "member_inactive",
  "detail": "Dana Ito is already deactivated.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`bookings_need_host`**

```json
{
  "type": "https://calvana.com/docs/api/errors#bookings_need_host",
  "title": "Bookings need a host",
  "status": 409,
  "code": "bookings_need_host",
  "detail": "2 of Dana Ito's upcoming bookings have no host who can take them.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": [
    {
      "pointer": "/booking_assignments",
      "code": "no_host",
      "detail": "bkg_01kb3s6471eqya0b29krsr5ygf at 2026-11-12T16:00:00.000Z"
    },
    {
      "pointer": "/booking_assignments",
      "code": "no_host",
      "detail": "bkg_01kb3s7m2q4v8x0c3d5f7h9k1n at 2026-11-13T10:30:00.000Z"
    }
  ]
}
```

**`host_held_by_team`**

```json
{
  "type": "https://calvana.com/docs/api/errors#host_held_by_team",
  "title": "Host held by a team",
  "status": 409,
  "code": "host_held_by_team",
  "detail": "Take Dana Ito out of Enterprise team first.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`idempotency_key_in_use`**

```json
{
  "type": "https://calvana.com/docs/api/errors#idempotency_key_in_use",
  "title": "Idempotency key in use",
  "status": 409,
  "code": "idempotency_key_in_use",
  "detail": "A request with this Idempotency-Key is still running. Retry in a second.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`endpoint_limit_reached`**

```json
{
  "type": "https://calvana.com/docs/api/errors#endpoint_limit_reached",
  "title": "Endpoint limit reached",
  "status": 409,
  "code": "endpoint_limit_reached",
  "detail": "This workspace has 20 enabled endpoints of this kind.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`endpoint_owner_revoked`**

```json
{
  "type": "https://calvana.com/docs/api/errors#endpoint_owner_revoked",
  "title": "Endpoint owner revoked",
  "status": 409,
  "code": "endpoint_owner_revoked",
  "detail": "Its owner was revoked. An Owner can turn it back on from the developer page.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`endpoint_disabled`**

```json
{
  "type": "https://calvana.com/docs/api/errors#endpoint_disabled",
  "title": "Endpoint disabled",
  "status": 409,
  "code": "endpoint_disabled",
  "detail": "The endpoint is off, so nothing is sent to it. Turn it on first.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`payload_too_large`**

```json
{
  "type": "https://calvana.com/docs/api/errors#payload_too_large",
  "title": "Payload too large",
  "status": 413,
  "code": "payload_too_large",
  "detail": "A /v1 body is at most 1 MB.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`uri_too_long`**

```json
{
  "type": "https://calvana.com/docs/api/errors#uri_too_long",
  "title": "URI too long",
  "status": 414,
  "code": "uri_too_long",
  "detail": "A /v1 URL is at most 8,000 bytes. This one is 9,214.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`unsupported_media_type`**

```json
{
  "type": "https://calvana.com/docs/api/errors#unsupported_media_type",
  "title": "Unsupported media type",
  "status": 415,
  "code": "unsupported_media_type",
  "detail": "Send the body as application/json.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`idempotency_key_reused`**

```json
{
  "type": "https://calvana.com/docs/api/errors#idempotency_key_reused",
  "title": "Idempotency key reused",
  "status": 422,
  "code": "idempotency_key_reused",
  "detail": "This Idempotency-Key came with a different request. Send a new key for a new request.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`event_type_not_allowed`**

```json
{
  "type": "https://calvana.com/docs/api/errors#event_type_not_allowed",
  "title": "Event type not allowed",
  "status": 422,
  "code": "event_type_not_allowed",
  "detail": "prospect.created needs the prospects:read scope.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`endpoint_url_refused`**

```json
{
  "type": "https://calvana.com/docs/api/errors#endpoint_url_refused",
  "title": "Endpoint URL refused",
  "status": 422,
  "code": "endpoint_url_refused",
  "detail": "The URL points at a private or reserved address.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`form_not_live`**

```json
{
  "type": "https://calvana.com/docs/api/errors#form_not_live",
  "title": "Form not live",
  "status": 422,
  "code": "form_not_live",
  "detail": "That form isn't live, or it's a standalone form that books nothing.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`disqualified`**

```json
{
  "type": "https://calvana.com/docs/api/errors#disqualified",
  "title": "Disqualified",
  "status": 422,
  "code": "disqualified",
  "detail": "These answers disqualify the prospect.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`routed_elsewhere`**

```json
{
  "type": "https://calvana.com/docs/api/errors#routed_elsewhere",
  "title": "Routed elsewhere",
  "status": 422,
  "code": "routed_elsewhere",
  "detail": "These answers route to a different calendar.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`blocked_by_spam_gate`**

```json
{
  "type": "https://calvana.com/docs/api/errors#blocked_by_spam_gate",
  "title": "Blocked by spam gate",
  "status": 422,
  "code": "blocked_by_spam_gate",
  "detail": "A block rule refuses the prospect's IP address or country.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`outside_booking_window`**

```json
{
  "type": "https://calvana.com/docs/api/errors#outside_booking_window",
  "title": "Outside booking window",
  "status": 422,
  "code": "outside_booking_window",
  "detail": "That time is past the calendar's booking window.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`member_not_allowed`**

```json
{
  "type": "https://calvana.com/docs/api/errors#member_not_allowed",
  "title": "Member not allowed",
  "status": 422,
  "code": "member_not_allowed",
  "detail": "Not allowed for this member. Contact support for more info.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`member_takes_no_calls`**

```json
{
  "type": "https://calvana.com/docs/api/errors#member_takes_no_calls",
  "title": "Member takes no calls",
  "status": 422,
  "code": "member_takes_no_calls",
  "detail": "Managers, Calendar Operators and Viewers don't take calls.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`rate_limited`**

```json
{
  "type": "https://calvana.com/docs/api/errors#rate_limited",
  "title": "Rate limited",
  "status": 429,
  "code": "rate_limited",
  "detail": "Over the api_read_minute limit. Retry in 37 s.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`internal_error`**

```json
{
  "type": "https://calvana.com/docs/api/errors#internal_error",
  "title": "Internal error",
  "status": 500,
  "code": "internal_error",
  "detail": "Something went wrong on our side. Quote the request ID.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`upstream_failure`**

```json
{
  "type": "https://calvana.com/docs/api/errors#upstream_failure",
  "title": "Upstream failure",
  "status": 502,
  "code": "upstream_failure",
  "detail": "A provider Calvana calls failed. Retry with the same Idempotency-Key.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`request_timeout`**

```json
{
  "type": "https://calvana.com/docs/api/errors#request_timeout",
  "title": "Request timeout",
  "status": 503,
  "code": "request_timeout",
  "detail": "The request took too long. Retry, or ask for less at once.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

**`unavailable`**

```json
{
  "type": "https://calvana.com/docs/api/errors#unavailable",
  "title": "Unavailable",
  "status": 503,
  "code": "unavailable",
  "detail": "Calvana is briefly unavailable. Retry in 5 s.",
  "request_id": "0b9a4c1e-6f2d-4b8a-9c3e-5d7f1a2b3c4d",
  "errors": []
}
```

</details>

## Workspace

The workspace the credential belongs to, with its name, link name, time zone and time format. Any credential can read it.

<a id="get_workspace"></a>

### Get the workspace

`GET /workspace` · `get_workspace` · Any key

Returns the workspace the API key belongs to, with its name, link name, time zone and time format. It needs no scope, so any key can call it, for example to label a connection or to check that a key works.

**200** · [Workspace](schemas.md#workspace)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "created_at": "2026-11-12T14:05:00.000Z",
  "id": "wsp_00000000000000000000000001",
  "link_name": "northwind-sales",
  "name": "Northwind Sales",
  "object": "workspace",
  "time_format": "12h",
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Members

The people in the workspace, with their role and whether they take calls. A member's ID names a host or a setter elsewhere in the API.

<a id="list_invites"></a>

### List invites

`GET /invites` · `list_invites` · `members:read`

Returns the invites nobody has accepted yet, newest first, expired ones included. An accepted invite leaves the list, and the person is in `GET /v1/members`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |

**200** · [InviteList](schemas.md#invitelist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "calendars": [
        {
          "duration_minutes": 30,
          "id": "cal_00000000000000000000000001",
          "name": "Discovery call"
        },
        {
          "duration_minutes": 45,
          "id": "cal_00000000000000000000000002",
          "name": "Product demo"
        }
      ],
      "created_at": "2026-11-12T14:05:00.000Z",
      "custom_role": null,
      "email": "jordan.rivera@example.com",
      "expired": false,
      "expires_at": "2026-11-19T14:05:00.000Z",
      "id": "inv_00000000000000000000000001",
      "name": "Jordan Rivera",
      "object": "invite",
      "role": "closer"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="create_invite"></a>

### Invite a member

`POST /invites` · `create_invite` · `members:write`

Emails `email` a link to join the workspace as `role`, as inviting someone on Settings > Team does, and answers 201 with the invite. The person becomes a member when they accept, and becomes a host of each calendar in `calendar_ids` then. The link works for 7 days. Someone who was offboarded can be invited again, and comes back as a new member with a new ID.

Inviting adds no seat. A seat is billed when the person accepts.

- 400 `invalid_request` when `role` has permissions the member who made the key doesn't have.
- 409 `already_member` when the address belongs to an active member of this workspace.
- 409 `already_invited` when an invite to the address is still waiting. Revoke it to send a new one.
- 422 `member_not_allowed` when a rule about the person's other workspaces refuses the role.
- 422 `member_takes_no_calls` for `calendar_ids` with a role that takes no calls.
- 429 `rate_limited` past 100 invites an hour per workspace, or 3 an hour to one address.
- 502 `upstream_failure` when the email couldn't be sent. Nothing is saved, so retry.

It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [CreateInviteInput](schemas.md#createinviteinput)

<details>
<summary>Request examples</summary>

**Invite a closer who hosts two calendars once they join**

```json
{
  "email": "jordan.rivera@example.com",
  "name": "Jordan Rivera",
  "role": "closer",
  "calendar_ids": [
    "cal_00000000000000000000000001",
    "cal_00000000000000000000000002"
  ]
}
```

**Invite a viewer, who hosts nothing**

```json
{
  "email": "morgan.lee@example.com",
  "role": "viewer"
}
```

</details>

**201** · [Invite](schemas.md#invite)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>201 response example</summary>

```json
{
  "calendars": [
    {
      "duration_minutes": 30,
      "id": "cal_00000000000000000000000001",
      "name": "Discovery call"
    },
    {
      "duration_minutes": 45,
      "id": "cal_00000000000000000000000002",
      "name": "Product demo"
    }
  ],
  "created_at": "2026-11-12T14:05:00.000Z",
  "custom_role": null,
  "email": "jordan.rivera@example.com",
  "expired": false,
  "expires_at": "2026-11-19T14:05:00.000Z",
  "id": "inv_00000000000000000000000001",
  "name": "Jordan Rivera",
  "object": "invite",
  "role": "closer"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`already_member`](errors.md#already_member), [`already_invited`](errors.md#already_invited), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`member_not_allowed`](errors.md#member_not_allowed), [`member_takes_no_calls`](errors.md#member_takes_no_calls) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 502 | [`upstream_failure`](errors.md#upstream_failure) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_invite"></a>

### Get an invite

`GET /invites/{invite_id}` · `get_invite` · `members:read`

Returns one invite nobody has accepted yet. An accepted or revoked invite answers 404.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `invite_id` | path | Yes | string | The invite's ID. It starts `inv_`, as in `inv_01kb3s9e5r7t2w4y6a8c0e2g4j`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. So does an invite someone accepted or that was revoked. |

**200** · [Invite](schemas.md#invite)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "calendars": [
    {
      "duration_minutes": 30,
      "id": "cal_00000000000000000000000001",
      "name": "Discovery call"
    },
    {
      "duration_minutes": 45,
      "id": "cal_00000000000000000000000002",
      "name": "Product demo"
    }
  ],
  "created_at": "2026-11-12T14:05:00.000Z",
  "custom_role": null,
  "email": "jordan.rivera@example.com",
  "expired": false,
  "expires_at": "2026-11-19T14:05:00.000Z",
  "id": "inv_00000000000000000000000001",
  "name": "Jordan Rivera",
  "object": "invite",
  "role": "closer"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="revoke_invite"></a>

### Revoke an invite

`DELETE /invites/{invite_id}` · `revoke_invite` · `members:write`

Revokes an invite nobody has accepted, so its emailed link stops working, and answers 204 with no body. The invite no longer hosts its calendars, and a live calendar it was the only host of turns off. An accepted invite, or a second revoke, answers 404. An invite whose role has permissions the member who made the key doesn't have answers 403 `insufficient_scope`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `invite_id` | path | Yes | string | The invite's ID. It starts `inv_`, as in `inv_01kb3s9e5r7t2w4y6a8c0e2g4j`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. So does an invite someone accepted or that was revoked. |

**204** · No body

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_members"></a>

### List members

`GET /members` · `list_members` · `members:read`

Returns the workspace's members, sorted by name. Filter by `role`, by `takes_calls` for the members who host calls, or by `active`. Offboarded members are listed too unless `active=true`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `active` | query | No | boolean | `true` for active members, `false` for offboarded ones. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `role` | query | No | Array of `owner`, `admin`, `manager`, `calendar_operator`, `closer`, `setter`, `viewer`, `custom`<br>min items `1` | Only members with this role, or any of several comma-separated, such as `closer,setter`. |
| `takes_calls` | query | No | boolean | `true` for members who host calls (closers, setters, and Owners and Admins in no other workspace), and `false` for the rest. |

**200** · [MemberList](schemas.md#memberlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "active": true,
      "custom_role": null,
      "email": "casey.jones@example.com",
      "id": "mem_00000000000000000000000001",
      "job_title": "Head of sales",
      "member_code": "a1b2c3d4",
      "name": "Casey Jones",
      "object": "member",
      "phone": "",
      "pickable": true,
      "profile_picture_url": null,
      "role": "owner",
      "takes_calls": true,
      "timezone": "UTC"
    },
    {
      "active": true,
      "custom_role": null,
      "email": "sam.lee@example.com",
      "id": "mem_00000000000000000000000002",
      "job_title": "Account executive",
      "member_code": "a1b2c3d4",
      "name": "Sam Lee",
      "object": "member",
      "phone": "",
      "pickable": true,
      "profile_picture_url": null,
      "role": "closer",
      "takes_calls": true,
      "timezone": "UTC"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_member"></a>

### Get a member

`GET /members/{member_id}` · `get_member` · `members:read`

Returns one member of the workspace, active or offboarded, with their role, time zone and contact details.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `member_id` | path | Yes | string | The member's ID. It starts `mem_`, as in `mem_01j7swaysafnq8y4x9rkgbdmjr`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [Member](schemas.md#member)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "active": true,
  "custom_role": null,
  "email": "casey.jones@example.com",
  "id": "mem_00000000000000000000000001",
  "job_title": "Head of sales",
  "member_code": "a1b2c3d4",
  "name": "Casey Jones",
  "object": "member",
  "phone": "",
  "pickable": true,
  "profile_picture_url": null,
  "role": "owner",
  "takes_calls": true,
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="deactivate_member"></a>

### Deactivate a member

`POST /members/{member_id}/deactivate` · `deactivate_member` · `members:write`

Offboards the member as Settings > Team does, and answers 202 with the member. A job finishes the work within seconds, and `active` turns false when it has.

- Each upcoming booking moves to another host: the one `booking_assignments` names, else the one routing picks for its time. When some booking has no host who can take it, nothing changes and the answer is 409 `bookings_need_host`, with one `errors` entry per booking. Name a host for each, or cancel them first.
- Every API key the member made is revoked, and every assistant they connected is disconnected, at once. A webhook endpoint one of them made turns off. When the key making this request is theirs, it is revoked too, once this answer is sent.
- The member leaves every calendar, team and routing rule they were in, and their seat stops being billed.
- Past bookings keep naming them, and they stay in `GET /v1/members` with `active` false.

- 403 `insufficient_scope` when the member has permissions the member who made the key doesn't have.
- 409 `member_is_owner` for an Owner. Change their role in the app first.
- 409 `member_inactive` for a member already offboarded.
- 409 `host_not_pickable` when an assigned host is inactive or takes no calls.

It records `booking.host_changed` for each booking it moves, and the new host is told as for a host change in the app. Calvana sends the prospect nothing.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `member_id` | path | Yes | string | The member's ID. It starts `mem_`, as in `mem_01j7swaysafnq8y4x9rkgbdmjr`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [DeactivateMemberInput](schemas.md#deactivatememberinput)

<details>
<summary>Request examples</summary>

**Offboard, naming the host for a booking**

```json
{
  "booking_assignments": [
    {
      "booking_id": "bkg_00000000000000000000000001",
      "host_member_id": "mem_00000000000000000000000002"
    }
  ]
}
```

**Offboard, letting routing pick a host for each upcoming booking**

```json
{}
```

</details>

**202** · [Member](schemas.md#member)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>202 response example</summary>

```json
{
  "active": true,
  "custom_role": null,
  "email": "sam.lee@example.com",
  "id": "mem_00000000000000000000000001",
  "job_title": "Account executive",
  "member_code": "a1b2c3d4",
  "name": "Sam Lee",
  "object": "member",
  "phone": "",
  "pickable": true,
  "profile_picture_url": null,
  "role": "closer",
  "takes_calls": true,
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`host_not_pickable`](errors.md#host_not_pickable), [`member_is_owner`](errors.md#member_is_owner), [`member_inactive`](errors.md#member_inactive), [`bookings_need_host`](errors.md#bookings_need_host), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Calendars

A calendar is a bookable kind of call, with its length, buffers, notice, booking window and hosts. Its availability lists the times a prospect could book on it.

<a id="list_calendars"></a>

### List calendars

`GET /calendars` · `list_calendars` · `calendars:read`

Returns the workspace's calendars, oldest first, each with its hosts and booking rules. Filter by `active` to leave out calendars prospects can't book. A draft calendar still being set up is never listed.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `active` | query | No | boolean | `true` for calendars switched on, `false` for those switched off. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |

**200** · [CalendarList](schemas.md#calendarlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "active": true,
      "booking_window_days": 60,
      "buffer_after_minutes": 0,
      "buffer_before_minutes": 0,
      "created_at": "2026-11-12T14:05:00.000Z",
      "description": "Test Description",
      "duration_minutes": 30,
      "form_id": "frm_00000000000000000000000001",
      "health": {
        "reason": "",
        "state": "checking"
      },
      "host_assignment": "round_robin",
      "hosts": [
        {
          "cap": 1,
          "member": {
            "email": "sam.lee@example.com",
            "id": "mem_00000000000000000000000001",
            "name": "Sam Lee"
          }
        }
      ],
      "id": "cal_00000000000000000000000001",
      "minimum_notice_minutes": 240,
      "name": "Discovery call",
      "object": "calendar"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_calendar"></a>

### Get a calendar

`GET /calendars/{calendar_id}` · `get_calendar` · `calendars:read`

Returns one calendar with its hosts and booking rules. A draft calendar still being set up answers 404 `resource_not_found`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | path | Yes | string | The calendar's ID. It starts `cal_`, as in `cal_01jbby10dmfgqt7n84x6vf2z18`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. A draft calendar answers 404 too. |

**200** · [Calendar](schemas.md#calendar)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "active": true,
  "booking_window_days": 60,
  "buffer_after_minutes": 0,
  "buffer_before_minutes": 0,
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "Test Description",
  "duration_minutes": 30,
  "form_id": null,
  "health": null,
  "host_assignment": "round_robin",
  "hosts": [
    {
      "cap": 1,
      "member": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Sam Lee"
      }
    }
  ],
  "id": "cal_00000000000000000000000001",
  "minimum_notice_minutes": 240,
  "name": "Discovery call",
  "object": "calendar"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_calendar_availability"></a>

### List a calendar's open times

`GET /calendars/{calendar_id}/availability` · `get_calendar_availability` · `availability:read`

Returns the times a prospect could book on the calendar from `start_date` to `end_date`, grouped into days in `timezone`. It applies the booking page's own rules: working hours, blocks, buffers, minimum notice, a free seat and the booking window. Send `host_member_id` for one host's times, as a personal link offers them. Each call also counts against the `api_availability` rate limit.

- The range covers at most 14 days, so `end_date` is at most 13 days after `start_date`. A longer or backwards range answers 400 with `errors[0].code` `date_range`.
- A `timezone` that isn't an IANA name answers 400 with `errors[0].code` `invalid_timezone`.
- A `start_date` already past answers from today.
- Days come in date order and each day's slots in time order. A slot sits under the date its start falls on in `timezone`, and a day with no open slot is left out.
- A calendar whose Active switch is off answers no days. A draft calendar answers 404.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | path | Yes | string | The calendar's ID. It starts `cal_`, as in `cal_01jbby10dmfgqt7n84x6vf2z18`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. A draft calendar answers 404 too. |
| `end_date` | query | Yes | string (`date`) | The last day to answer, as `YYYY-MM-DD` in `timezone`. It is on or after `start_date` and at most 13 days after it, else 400 with code `date_range`.<br>Example `2026-11-27` |
| `host_member_id` | query | No | string<br>min length `1`<br>max length `20000` | Only this member's times, as their personal booking link offers them. A member ID, which starts `mem_`. One this workspace doesn't have answers 404.<br>Example `mem_01kb8mcxbafja9k7twxmnmzvkd` |
| `start_date` | query | Yes | string (`date`) | The first day to answer, as `YYYY-MM-DD` in `timezone`. A day already past answers from today.<br>Example `2026-11-23` |
| `timezone` | query | Yes | string<br>min length `1`<br>max length `20000` | The IANA time zone the days are cut in, else 400 with code `invalid_timezone`.<br>Example `America/New_York` |

**200** · [Availability](schemas.md#availability)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "calendar_id": "cal_00000000000000000000000001",
  "days": [
    {
      "date": "2026-11-15",
      "slots": [
        {
          "end_at": "2026-11-15T09:30:00.000Z",
          "start_at": "2026-11-15T09:00:00.000Z"
        },
        {
          "end_at": "2026-11-15T10:00:00.000Z",
          "start_at": "2026-11-15T09:30:00.000Z"
        },
        {
          "end_at": "2026-11-15T10:30:00.000Z",
          "start_at": "2026-11-15T10:00:00.000Z"
        },
        {
          "end_at": "2026-11-15T11:00:00.000Z",
          "start_at": "2026-11-15T10:30:00.000Z"
        }
      ]
    }
  ],
  "object": "availability",
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="add_calendar_host"></a>

### Add a calendar host

`POST /calendars/{calendar_id}/hosts` · `add_calendar_host` · `calendars:write`

Makes the member a host of the calendar, as adding them to it on Settings > Team does, and answers the calendar. They take one call at a time on it; change that in the calendar's settings. A member who already hosts it changes nothing. Routing may give them calls once they also hold every integration the workspace requires: `pickable` on the member says so.

- 422 `member_takes_no_calls` for a Manager, Calendar Operator or Viewer, or an Owner or Admin in another workspace too.
- 409 `member_inactive` for an offboarded member.
- 404 `resource_not_found` for an archived calendar.

It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | path | Yes | string | The calendar's ID. It starts `cal_`, as in `cal_01jbby10dmfgqt7n84x6vf2z18`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. A draft calendar answers 404 too. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [AddCalendarHostInput](schemas.md#addcalendarhostinput)

<details>
<summary>Request examples</summary>

**Make a member a host of the calendar**

```json
{
  "member_id": "mem_00000000000000000000000002"
}
```

</details>

**200** · [Calendar](schemas.md#calendar)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "active": true,
  "booking_window_days": 60,
  "buffer_after_minutes": 0,
  "buffer_before_minutes": 0,
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "Test Description",
  "duration_minutes": 30,
  "form_id": null,
  "health": null,
  "host_assignment": "round_robin",
  "hosts": [
    {
      "cap": 1,
      "member": {
        "email": "alex.morgan@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Alex Morgan"
      }
    },
    {
      "cap": 1,
      "member": {
        "email": "newcomer@x.com",
        "id": "mem_00000000000000000000000002",
        "name": "Riley Chen"
      }
    },
    {
      "cap": 1,
      "member": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000003",
        "name": "Sam Lee"
      }
    }
  ],
  "id": "cal_00000000000000000000000001",
  "minimum_notice_minutes": 240,
  "name": "Discovery call",
  "object": "calendar"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`member_inactive`](errors.md#member_inactive), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`member_takes_no_calls`](errors.md#member_takes_no_calls) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="remove_calendar_host"></a>

### Remove a calendar host

`DELETE /calendars/{calendar_id}/hosts/{member_id}` · `remove_calendar_host` · `calendars:write`

Takes the member off the calendar's hosts, as removing them from it on Settings > Team does, and answers the calendar. Their upcoming calls on it stay with them; move them with `POST /v1/bookings/{id}/change_host`. A live calendar left with no hosts turns off.

- 404 `resource_not_found` when the member doesn't host the calendar, or for an archived calendar.
- 409 `host_held_by_team` when the member hosts it through a team the calendar is shared with. Take them out of the team in the app.

It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | path | Yes | string | The calendar's ID. It starts `cal_`, as in `cal_01jbby10dmfgqt7n84x6vf2z18`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. A draft calendar answers 404 too. |
| `member_id` | path | Yes | string | The member's ID. It starts `mem_`, as in `mem_01j7swaysafnq8y4x9rkgbdmjr`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [Calendar](schemas.md#calendar)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "active": true,
  "booking_window_days": 60,
  "buffer_after_minutes": 0,
  "buffer_before_minutes": 0,
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "Test Description",
  "duration_minutes": 30,
  "form_id": null,
  "health": null,
  "host_assignment": "round_robin",
  "hosts": [
    {
      "cap": 1,
      "member": {
        "email": "alex.morgan@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Alex Morgan"
      }
    },
    {
      "cap": 1,
      "member": {
        "email": "sam.lee@example.com",
        "id": "mem_00000000000000000000000002",
        "name": "Sam Lee"
      }
    }
  ],
  "id": "cal_00000000000000000000000001",
  "minimum_notice_minutes": 240,
  "name": "Discovery call",
  "object": "calendar"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`host_held_by_team`](errors.md#host_held_by_team) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Forms

Booking forms and the questions prospects answer. A routing form leads its answers to a calendar, and a standalone form books nothing.

<a id="list_forms"></a>

### List forms

`GET /forms` · `list_forms` · `forms:read`

Returns the workspace's forms, oldest first, each with its live questions. Filter by `live`, or by `kind`: a `routing` form leads to a calendar, and a `standalone` form books nothing. The copy of a form that holds unpublished edits is never listed.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `kind` | query | No | Array of `routing`, `standalone`<br>min items `1` | Only forms of this kind, or of either, comma-separated. `routing` forms lead to a booking, `standalone` forms only collect answers. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `live` | query | No | boolean | `true` for live forms, `false` for those still being set up. |

**200** · [FormList](schemas.md#formlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "booking_link": "http://localhost:3000/book/northwind-sales/inbound",
      "calendar_ids": [
        "cal_00000000000000000000000001"
      ],
      "created_at": "2026-11-12T14:05:00.000Z",
      "id": "frm_00000000000000000000000001",
      "kind": "routing",
      "live": true,
      "name": "Inbound",
      "object": "form",
      "questions": [
        {
          "contact_field": "first_name",
          "id": "qst_00000000000000000000000001",
          "options": [],
          "prefill_key": "first-name",
          "required": true,
          "text": "First name",
          "type": "text"
        },
        {
          "contact_field": "email",
          "id": "qst_00000000000000000000000002",
          "options": [],
          "prefill_key": "email-2",
          "required": true,
          "text": "Email",
          "type": "email"
        }
      ],
      "updated_at": "2026-11-12T14:05:00.000Z"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_form"></a>

### Get a form

`GET /forms/{form_id}` · `get_form` · `forms:read`

Returns one form with its live questions and their `qst_` IDs, which routing and booking through the form take. The copy of a form that holds unpublished edits answers 404 `resource_not_found`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `form_id` | path | Yes | string | The form's ID. It starts `frm_`, as in `frm_01jbbxyekbfdc93h77y855tf31`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. So does the copy of a form that holds unpublished edits. |

**200** · [Form](schemas.md#form)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "booking_link": "http://localhost:3000/book/northwind-sales/inbound",
  "calendar_ids": [
    "cal_00000000000000000000000001"
  ],
  "created_at": "2026-11-12T14:05:00.000Z",
  "id": "frm_00000000000000000000000001",
  "kind": "routing",
  "live": true,
  "name": "Inbound",
  "object": "form",
  "questions": [
    {
      "contact_field": "first_name",
      "id": "qst_00000000000000000000000001",
      "options": [],
      "prefill_key": "first-name",
      "required": true,
      "text": "First name",
      "type": "text"
    },
    {
      "contact_field": "email",
      "id": "qst_00000000000000000000000002",
      "options": [],
      "prefill_key": "email-2",
      "required": true,
      "text": "Email",
      "type": "email"
    }
  ],
  "updated_at": "2026-11-12T14:05:00.000Z"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="route_form_answers"></a>

### Route answers through a form

`POST /forms/{form_id}/route` · `route_form_answers` · `availability:read`

Walks the answers through the form's routing and returns where they lead, saving nothing. `result` is `calendar` with the `calendar_id` to book on, `disqualified`, or `incomplete` while a question on the way is unanswered. A custom booking page can call it to show the right calendar's times before the prospect picks one.

- Each answer is checked as at booking. A value its question refuses, or a first or last name holding a link, answers 400 with `errors[0].pointer` `/answers/{i}/value` and code `invalid_answer`.
- A `question_id` of another form answers 400 with code `unknown_question`, and a second answer to one question with code `duplicate_answer`. Answers that reach a question with no next step answer 400 `invalid_request`.
- Disqualify rules apply wherever the walk ends. The spam gate and the paid email and phone checks don't run, so routing spends no credit.
- `host_member_id` and `setter_member_id` must name active members of the workspace, else 404.
- A form that isn't live, or a standalone form, answers 422 `form_not_live`. The copy of a form that holds unpublished edits answers 404.

It records no event and saves no prospect, submission or booking. It counts against the `api_availability` rate limit as well as `api_read`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `form_id` | path | Yes | string | The form's ID. It starts `frm_`, as in `frm_01jbbxyekbfdc93h77y855tf31`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. So does the copy of a form that holds unpublished edits. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [RouteInput](schemas.md#routeinput)

<details>
<summary>Request examples</summary>

**Find the calendar a prospect's answers lead to**

```json
{
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "value": "Dana"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "value": "dana@example.com"
    }
  ]
}
```

**Route as a host's personal link does**

```json
{
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "value": "Dana"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "value": "dana@example.com"
    }
  ],
  "host_member_id": "mem_00000000000000000000000001"
}
```

</details>

**200** · [RouteResult](schemas.md#routeresult)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "calendar_id": "cal_00000000000000000000000001",
  "object": "route",
  "result": "calendar"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`form_not_live`](errors.md#form_not_live) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Bookings

A booking is one scheduled call between a prospect and a host. Read bookings, book a prospect through a form, and cancel, reschedule, change the host of or confirm a call.

<a id="list_bookings"></a>

### List bookings

`GET /bookings` · `list_bookings` · `bookings:read`

Returns the workspace's booked calls, earliest call first unless `sort` says otherwise. Cancelled calls are listed too unless `status` leaves them out. Each ID filter takes one ID or several, comma-separated. An ID from another workspace, a draft calendar or the copy of a form that holds unpublished edits answers 404 `resource_not_found`, never an empty list. For a sync, page with `sort=updated_at` and `updated_after`. Each booking's `links` is null without the `links:read` scope.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only bookings on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have, or a calendar still being created, answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `created_after` | query | No | string (`date-time`) | Only bookings whose `created_at` is after this time, exclusive, compared to the millisecond. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only bookings made through this form, or any of several, comma-separated. A form ID starts `frm_`. An ID this workspace doesn't have, or a form copy holding edits back, answers 404.<br>Example `["frm_01kaqzrjwwestt4e1szdqyj5gd"]` |
| `host_member_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only bookings this member hosts, or any of several hosts, comma-separated. A member ID starts `mem_`. An ID this workspace doesn't have answers 404.<br>Example `["mem_01kb8mcxbafja9k7twxmnmzvkd"]` |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `prospect_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only this prospect's bookings, or those of several prospects, comma-separated. A prospect ID starts `pro_`. An ID this workspace doesn't have answers 404.<br>Example `["pro_01kba791apfj4rsjc0q95y7c7k"]` |
| `sort` | query | No | `start_at`, `-start_at`, `-created_at`, `updated_at`<br>default `start_at` | The order of the list.<br>• `start_at`: earliest call first.<br>• `-start_at`: latest call first.<br>• `-created_at`: newest booking first.<br>• `updated_at`: least recently changed first. |
| `start_after` | query | No | string (`date-time`) | Only calls that start after this time, exclusive, compared to the millisecond. RFC 3339 with `Z` or an offset. |
| `start_before` | query | No | string (`date-time`) | Only calls that start before this time, exclusive. RFC 3339 with `Z` or an offset. |
| `status` | query | No | Array of `scheduled`, `cancelled`<br>min items `1` | `scheduled` leaves cancelled bookings out and `cancelled` keeps only those. Both, comma-separated, keep every booking, as leaving it out does. |
| `updated_after` | query | No | string (`date-time`) | Only bookings whose `updated_at` is after this time, exclusive. To sync, sort by `updated_at`, ask from 5 minutes before the last `updated_at` you saw, and dedupe on `id`. |

**200** · [BookingList](schemas.md#bookinglist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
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
      "id": "bkg_00000000000000000000000001",
      "links": null,
      "object": "booking",
      "outcome": null,
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000001",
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
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="create_booking"></a>

### Book a call through a form

`POST /bookings` · `create_booking` · `bookings:create`

Books a prospect through a live routing form, as the booking page does, and answers 201 with the booking. The answers walk the form's routing, disqualify rules and the spam gate apply, and the slot is checked under the booking page's rules with the same host locks. The credential stands in for the booking session and Turnstile. An `Idempotency-Key` is required.

Take `start_at` and `timezone` from the calendar's availability. `calendar_id` is an optional check: answers that route to another calendar answer 422 `routed_elsewhere`. When `prospect_ip` is sent, the workspace's IP and country block rules and the calendar's reschedule IP block apply to it. Without it they don't run, since the request comes from your server.

- 400 `invalid_request` for an answer its question refuses, the email deliverability and phone checks included, with `errors[0].pointer` `/answers/{i}/value`. Two answers to one question are `duplicate_answer`, answers without the prospect's email and a first or last name are `contact_missing`, and answers that stop before a calendar are `incomplete_answers`. A `timezone` that isn't an IANA name is `invalid_timezone` at `/timezone`, and a `prospect_ip` that isn't an IPv4 or IPv6 address is `invalid_ip` at `/prospect_ip`.
- 422 `disqualified` when the answers disqualify the prospect, and 422 `outside_booking_window` for a start past the calendar's booking window.
- 422 `blocked_by_spam_gate`. A refusal by the email, phone or keyword rules keeps what the booking page keeps: a submission with status `blocked`, the prospect marked `spam`, and the events `submission.blocked` and `prospect.created` or, for a known prospect, `prospect.updated`. A refusal by an IP or country rule keeps nothing.
- 409 `slot_unavailable` when no host can take the time, with the reason in `errors[0].code`, such as `off_hours`, `hard_block`, `over_cap`, `buffer`, `notice` or `slot_start`. A routed calendar that is switched off, archived or a draft gives `calendar_off`.
- 409 `host_not_pickable` when `host_member_id` names someone who doesn't host the routed calendar, `prospect_already_booked` when the prospect has an upcoming call on the calendar that the team booked and didn't mark free, or any with the calendar refusing duplicate bookings, and `reschedule_credits_used_up`.
- 422 `form_not_live` for a form that isn't live or isn't a routing form. The copy of a form that holds unpublished edits, or a draft `calendar_id`, answers 404.

It records `booking.created` and `submission.booked`, and `prospect.created` for a new prospect or `prospect.updated` when the answers fill in contact details a known prospect lacked. `booking.updated` follows once the call's video meeting exists. The prospect hears as from the booking page: the calendar's booking workflows run, and each guest gets an invitation.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `Idempotency-Key` | header | Yes | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | Required here, since a retried booking that ran twice would book twice. A unique string you choose per booking, such as a UUID. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [CreateBookingInput](schemas.md#createbookinginput)

<details>
<summary>Request examples</summary>

**Book a slot with the form's answers**

```json
{
  "form_id": "frm_00000000000000000000000001",
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "value": "Dana"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "value": "dana@example.com"
    }
  ],
  "start_at": "2026-11-16T15:00:00Z",
  "timezone": "Europe/Warsaw"
}
```

**Book naming the host, a setter, a channel link, a guest and your page's UTMs**

```json
{
  "form_id": "frm_00000000000000000000000001",
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "value": "Jordan"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "value": "jordan.rivera@example.com"
    }
  ],
  "start_at": "2026-11-18T16:00:00Z",
  "timezone": "America/New_York",
  "calendar_id": "cal_00000000000000000000000001",
  "channel": "linkedin",
  "prospect_ip": "203.0.113.24",
  "host_member_id": "mem_00000000000000000000000001",
  "setter_member_id": "mem_00000000000000000000000002",
  "guest_emails": [
    "sam.rivera@example.com"
  ],
  "url_params": {
    "utm_source": "youtube",
    "utm_content": "vid-042",
    "visitor_id": "v_3m9p2x"
  }
}
```

</details>

**201** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>201 response example</summary>

```json
{
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "question_text": "First name",
      "text": "Dana",
      "truncated": false,
      "type": "text",
      "value": "Dana"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "question_text": "Email",
      "text": "dana@example.com",
      "truncated": false,
      "type": "email",
      "value": "dana@example.com"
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
  "created_at": "2026-11-12T14:05:00.000Z",
  "end_at": "2026-11-16T15:30:00.000Z",
  "form": {
    "id": "frm_00000000000000000000000001",
    "name": "Inbound"
  },
  "free": false,
  "guest_emails": [],
  "host": {
    "email": "alex.morgan@example.com",
    "id": "mem_00000000000000000000000001",
    "name": "Alex Morgan"
  },
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": null,
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
    "last_name": "",
    "phone": ""
  },
  "reschedule_count": 0,
  "setter": null,
  "start_at": "2026-11-16T15:00:00.000Z",
  "status": "scheduled",
  "submission_id": "sub_00000000000000000000000001",
  "timezone": "Europe/Warsaw",
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url_params": {
    "utm_campaign": "q4-founders",
    "utm_medium": "paid_social",
    "utm_source": "linkedin",
    "visitor_id": "v_8f2k1q"
  }
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`slot_unavailable`](errors.md#slot_unavailable), [`host_not_pickable`](errors.md#host_not_pickable), [`prospect_already_booked`](errors.md#prospect_already_booked), [`reschedule_credits_used_up`](errors.md#reschedule_credits_used_up), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`form_not_live`](errors.md#form_not_live), [`disqualified`](errors.md#disqualified), [`routed_elsewhere`](errors.md#routed_elsewhere), [`blocked_by_spam_gate`](errors.md#blocked_by_spam_gate), [`outside_booking_window`](errors.md#outside_booking_window) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_booking"></a>

### Get a booking

`GET /bookings/{booking_id}` · `get_booking` · `bookings:read`

Returns one booked call with its prospect, host, answers, confirmation, outcome and attendance. `links` holds the prospect's own booking links, and is null without the `links:read` scope.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `booking_id` | path | Yes | string | The booking's ID. It starts `bkg_`, as in `bkg_01jejf2b3yfmx9pgbe1y52rq8q`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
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
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": null,
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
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
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="cancel_booking"></a>

### Cancel a booking

`POST /bookings/{booking_id}/cancel` · `cancel_booking` · `bookings:write`

Cancels the call as a host does in the app, and answers the booking as it now is. The call's seat frees up. An optional `reason` is kept, trimmed, as the outcome's cancel reason, and must be 1 to 500 characters once trimmed. A call already cancelled answers 409 `booking_cancelled`, and one with another outcome answers 409 `outcome_already_recorded`. A call that has started answers 409 `call_already_started` once the host or the prospect came to it. One nobody came to still cancels, during the call or after it, until the prospect rebooks it.

It records `booking.cancelled`. The prospect is told as for a host's cancel in the app: the workflows on the Cancelled by host trigger run, and each guest gets a cancellation email.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `booking_id` | path | Yes | string | The booking's ID. It starts `bkg_`, as in `bkg_01jejf2b3yfmx9pgbe1y52rq8q`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [CancelBookingInput](schemas.md#cancelbookinginput)

<details>
<summary>Request examples</summary>

**Cancel with a reason, kept on the outcome**

```json
{
  "reason": "Moved to next quarter"
}
```

**Cancel without a reason**

```json
{}
```

</details>

**200** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "answers": [],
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
  "created_at": "2026-11-12T14:05:00.000Z",
  "end_at": "2026-11-17T14:30:00.000Z",
  "form": null,
  "free": true,
  "guest_emails": [],
  "host": {
    "email": "alex.morgan@example.com",
    "id": "mem_00000000000000000000000001",
    "name": "Alex Morgan"
  },
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": {
    "cancel_reasons": [
      "Moved to next quarter"
    ],
    "recorded_at": "2026-11-12T14:05:00.000Z",
    "recorded_by": "host",
    "status": "cancelled"
  },
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
    "last_name": "Kowalski",
    "phone": "+48600100200"
  },
  "reschedule_count": 0,
  "setter": null,
  "start_at": "2026-11-17T14:00:00.000Z",
  "status": "cancelled",
  "submission_id": null,
  "timezone": "Europe/Warsaw",
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url_params": {
    "utm_campaign": "q4-founders",
    "utm_medium": "paid_social",
    "utm_source": "linkedin",
    "visitor_id": "v_8f2k1q"
  }
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`booking_cancelled`](errors.md#booking_cancelled), [`call_already_started`](errors.md#call_already_started), [`outcome_already_recorded`](errors.md#outcome_already_recorded), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="change_booking_host"></a>

### Change a booking's host

`POST /bookings/{booking_id}/change_host` · `change_booking_host` · `bookings:write`

Hands the call to another host at the same time, as a host move in the Hub does, and answers the booking as it now is. The new host must be an active host of the booking's calendar, hold every integration the workspace requires, and be free then under the member policy: their working hours, blocks, a free seat and buffers apply. The time stays, so the calendar's start times, minimum notice and booking window don't.

- 409 `slot_unavailable` when the new host isn't free then, with the reason in `errors[0].code`, such as `over_cap` or `buffer`.
- 400 `invalid_request` with `errors[0].code` `unchanged` when `host_member_id` names the current host.
- 409 `host_not_pickable` when the host isn't an active host of the calendar, or lacks an integration the workspace requires. `detail` then names every missing integration. A move whose own host lacks one answers the same.
- 409 `booking_account_missing` while the team booking account isn't connected. It is checked before the host, so fixing the host never leads to it.
- 409 `booking_cancelled`, `outcome_already_recorded` or `call_already_started` for a call that can't move, and 409 `booking_changed` when another change to the call got there first.
- 404 `resource_not_found` when `host_member_id` names nobody in the workspace.

It records `booking.host_changed`. Calvana sends the prospect nothing. The old and new hosts are told, and the new host gets the assignment email.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `booking_id` | path | Yes | string | The booking's ID. It starts `bkg_`, as in `bkg_01jejf2b3yfmx9pgbe1y52rq8q`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [ChangeHostInput](schemas.md#changehostinput)

<details>
<summary>Request examples</summary>

**Hand the call to another host at the same time**

```json
{
  "host_member_id": "mem_00000000000000000000000001"
}
```

</details>

**200** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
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
    "source": "api"
  },
  "created_at": "2026-11-12T14:05:00.000Z",
  "end_at": "2026-11-14T09:30:00.000Z",
  "form": null,
  "free": false,
  "guest_emails": [],
  "host": {
    "email": "alex.morgan@example.com",
    "id": "mem_00000000000000000000000001",
    "name": "Alex Morgan"
  },
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": null,
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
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
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`booking_cancelled`](errors.md#booking_cancelled), [`call_already_started`](errors.md#call_already_started), [`outcome_already_recorded`](errors.md#outcome_already_recorded), [`slot_unavailable`](errors.md#slot_unavailable), [`host_not_pickable`](errors.md#host_not_pickable), [`booking_changed`](errors.md#booking_changed), [`conflict`](errors.md#conflict), [`booking_account_missing`](errors.md#booking_account_missing), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="confirm_booking"></a>

### Confirm a booking

`POST /bookings/{booking_id}/confirm` · `confirm_booking` · `bookings:write`

Marks the call confirmed, with `confirmation.source` `api`, and answers the booking as it now is. It takes no body. The first confirmation wins: on a call already confirmed it keeps the source and time, changes nothing and records nothing. A cancelled call answers 409 `booking_cancelled`.

It records `booking.confirmed`. Calvana sends the prospect no message of its own, and the workflows on the confirmed trigger run.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `booking_id` | path | Yes | string | The booking's ID. It starts `bkg_`, as in `bkg_01jejf2b3yfmx9pgbe1y52rq8q`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**200** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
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
    "source": "api"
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
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": null,
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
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
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`booking_cancelled`](errors.md#booking_cancelled), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="reschedule_booking"></a>

### Reschedule a booking

`POST /bookings/{booking_id}/reschedule` · `reschedule_booking` · `bookings:write`

Moves the call to a new `start_at`, keeping its length, and answers the booking as it now is. Send `host_member_id` to hand it to another host in the same change. A move spends none of the prospect's reschedule credits, so `reschedule_count` stays as it was.

The move runs under the member policy, as when a member moves a call in the Hub.

- Working hours, blocks, a free seat, buffers, the calendar's start times, required integrations and the booking window apply. Minimum notice and slot holds don't.
- The booking window counts in the booking's own time zone.
- A `start_at` equal to the call's own start, with a new `host_member_id`, is a host change: only the new host's hours, blocks, seats and buffers apply.

- 409 `slot_unavailable` when the host can't take the new time, with the reason in `errors[0].code`, such as `past`, `closed_day`, `hard_block`, `off_hours`, `other_event`, `over_cap`, `buffer` or `slot_start`.
- 422 `outside_booking_window` for a start past the calendar's booking window.
- 400 `invalid_request` with `errors[0].code` `unchanged` when the call already has that time and host.
- 409 `host_not_pickable` when the host isn't an active host of the calendar, or lacks an integration the workspace requires. `detail` then names every missing integration. A move whose own host lacks one answers the same.
- 409 `booking_account_missing` while the team booking account isn't connected. It is checked before the host, so fixing the host never leads to it.
- 409 `booking_cancelled`, `outcome_already_recorded` or `call_already_started` for a call that can't move, and 409 `booking_changed` when another change to the call got there first.
- 404 `resource_not_found` when `host_member_id` names nobody in the workspace.

It records `booking.rescheduled`, with the old `start_at`, `end_at` and `host` in `data.previous`. The prospect is told as for a move in the app: the workflows on the rescheduled trigger run, and each guest gets an email with the new time.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `booking_id` | path | Yes | string | The booking's ID. It starts `bkg_`, as in `bkg_01jejf2b3yfmx9pgbe1y52rq8q`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [RescheduleBookingInput](schemas.md#reschedulebookinginput)

<details>
<summary>Request examples</summary>

**Move the call, keeping its host**

```json
{
  "start_at": "2026-11-17T14:00:00Z"
}
```

**Move the call to another host's slot**

```json
{
  "start_at": "2026-11-19T13:00:00Z",
  "host_member_id": "mem_00000000000000000000000001"
}
```

</details>

**200** · [Booking](schemas.md#booking)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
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
  "end_at": "2026-11-17T14:30:00.000Z",
  "form": null,
  "free": false,
  "guest_emails": [],
  "host": {
    "email": "alex.morgan@example.com",
    "id": "mem_00000000000000000000000001",
    "name": "Alex Morgan"
  },
  "id": "bkg_00000000000000000000000001",
  "links": null,
  "object": "booking",
  "outcome": null,
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
    "last_name": "Kowalski",
    "phone": "+48600100200"
  },
  "reschedule_count": 0,
  "setter": null,
  "start_at": "2026-11-17T14:00:00.000Z",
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
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`booking_cancelled`](errors.md#booking_cancelled), [`call_already_started`](errors.md#call_already_started), [`outcome_already_recorded`](errors.md#outcome_already_recorded), [`slot_unavailable`](errors.md#slot_unavailable), [`host_not_pickable`](errors.md#host_not_pickable), [`booking_changed`](errors.md#booking_changed), [`conflict`](errors.md#conflict), [`booking_account_missing`](errors.md#booking_account_missing), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`outside_booking_window`](errors.md#outside_booking_window) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Submissions

A submission is one prospect's attempt at a form, from the first answer Calvana captures to its ending: completed, disqualified, blocked or booked.

<a id="list_submissions"></a>

### List submissions

`GET /submissions` · `list_submissions` · `submissions:read`

Returns every form attempt in the workspace, from a `partial` one still being answered to its ending, newest first unless `sort` says otherwise. Filter by `form_id`, `prospect_id` or `status`. An ID from another workspace, or the copy of a form that holds unpublished edits, answers 404 `resource_not_found`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `created_after` | query | No | string (`date-time`) | Only submissions whose `created_at` is after this time, exclusive, compared to the millisecond. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only submissions to this form, or to any of several, comma-separated. A form ID starts `frm_`. An ID this workspace doesn't have, or a form copy holding edits back, answers 404.<br>Example `["frm_01kaqzrjwwestt4e1szdqyj5gd"]` |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `prospect_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only this prospect's submissions, or those of several prospects, comma-separated. A prospect ID starts `pro_`. An ID this workspace doesn't have answers 404.<br>Example `["pro_01kba791apfj4rsjc0q95y7c7k"]` |
| `sort` | query | No | `-created_at`, `updated_at`<br>default `-created_at` | The order of the list.<br>• `-created_at`: newest submission first.<br>• `updated_at`: least recently changed first. |
| `status` | query | No | Array of `partial`, `completed`, `disqualified`, `blocked`, `booked`<br>min items `1` | Only submissions with this `status`, or any of several, comma-separated. |
| `updated_after` | query | No | string (`date-time`) | Only submissions whose `updated_at` is after this time, exclusive. To sync, sort by `updated_at`, ask from 5 minutes before the last `updated_at` you saw, and dedupe on `id`. |

**200** · [SubmissionList](schemas.md#submissionlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "answers": [
        {
          "question_id": "qst_00000000000000000000000001",
          "question_text": "First name",
          "text": "Dana",
          "truncated": false,
          "type": "text",
          "value": "Dana"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "dana@example.com",
          "truncated": false,
          "type": "email",
          "value": "dana@example.com"
        }
      ],
      "booking_id": "bkg_00000000000000000000000001",
      "channel": null,
      "completed_at": "2026-11-12T14:05:00.000Z",
      "created_at": "2026-11-12T14:05:00.000Z",
      "form": {
        "id": "frm_00000000000000000000000001",
        "name": "Inbound"
      },
      "id": "sub_00000000000000000000000001",
      "object": "submission",
      "page_url": "https://www.northwind.example/book-a-demo",
      "prospect": {
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000001",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "qualified": null,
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
      "url_params": {
        "utm_campaign": "q4-founders",
        "utm_medium": "paid_social",
        "utm_source": "linkedin",
        "visitor_id": "v_8f2k1q"
      },
      "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_submission"></a>

### Get a submission

`GET /submissions/{submission_id}` · `get_submission` · `submissions:read`

Returns one submission with its answers. Each answer shows under its question's current text, since an answer doesn't keep the text it was given under.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `submission_id` | path | Yes | string | The submission's ID. It starts `sub_`, as in `sub_01jejewv1hfabrwbfmp6kw0qb3`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [Submission](schemas.md#submission)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "answers": [
    {
      "question_id": "qst_00000000000000000000000001",
      "question_text": "First name",
      "text": "Dana",
      "truncated": false,
      "type": "text",
      "value": "Dana"
    },
    {
      "question_id": "qst_00000000000000000000000002",
      "question_text": "Email",
      "text": "dana@example.com",
      "truncated": false,
      "type": "email",
      "value": "dana@example.com"
    }
  ],
  "booking_id": "bkg_00000000000000000000000001",
  "channel": null,
  "completed_at": "2026-11-12T14:05:00.000Z",
  "created_at": "2026-11-12T14:05:00.000Z",
  "form": {
    "id": "frm_00000000000000000000000001",
    "name": "Inbound"
  },
  "id": "sub_00000000000000000000000001",
  "object": "submission",
  "page_url": "https://www.northwind.example/book-a-demo",
  "prospect": {
    "email": "dana@example.com",
    "first_name": "Dana",
    "id": "pro_00000000000000000000000001",
    "last_name": "Kowalski",
    "phone": "+48600100200"
  },
  "qualified": null,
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
  "url_params": {
    "utm_campaign": "q4-founders",
    "utm_medium": "paid_social",
    "utm_source": "linkedin",
    "visitor_id": "v_8f2k1q"
  },
  "user_agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Prospects

The people who answer forms and book calls, with their contact details and notes. A prospect comes from a form or a booking, so no operation creates one on its own.

<a id="list_prospects"></a>

### List prospects

`GET /prospects` · `list_prospects` · `prospects:read`

Returns the workspace's prospects, newest first unless `sort` says otherwise. `email` matches one address exactly, in any case, and `phone` matches one number exactly, so either finds one person. Send `phone` with its country code, as in `+14155550123`. One Calvana can't read as a number answers 400 with `errors[0].code` `invalid_phone`.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `created_after` | query | No | string (`date-time`) | Only prospects whose `created_at` is after this time, exclusive, compared to the millisecond. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `email` | query | No | string<br>min length `1`<br>max length `20000` | Only the prospect with this email. Case doesn't matter.<br>Example `dana@example.com` |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `phone` | query | No | string<br>min length `1`<br>max length `20000` | Only prospects with this phone. Send it in E.164 form, such as `+14155550123`. One that can't be read as a number answers 400 with code `invalid_phone`.<br>Example `+14155550123` |
| `sort` | query | No | `-created_at`, `updated_at`<br>default `-created_at` | The order of the list.<br>• `-created_at`: newest prospect first.<br>• `updated_at`: least recently changed first. |
| `updated_after` | query | No | string (`date-time`) | Only prospects whose `updated_at` is after this time, exclusive. To sync, sort by `updated_at`, ask from 5 minutes before the last `updated_at` you saw, and dedupe on `id`. |

**200** · [ProspectList](schemas.md#prospectlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "channel": null,
      "created_at": "2026-11-12T14:05:00.000Z",
      "email": "dana@example.com",
      "first_name": "Dana",
      "form_progress": "booked",
      "id": "pro_00000000000000000000000001",
      "last_name": "Kowalski",
      "object": "prospect",
      "phone": "+48600100200",
      "spam": false,
      "updated_at": "2026-11-12T14:05:00.000Z"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_prospect"></a>

### Get a prospect

`GET /prospects/{prospect_id}` · `get_prospect` · `prospects:read`

Returns one prospect with their contact details, spam mark and latest form progress.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `prospect_id` | path | Yes | string | The prospect's ID. It starts `pro_`, as in `pro_01jejf1wejfj2bbrsakxpgs3gm`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [Prospect](schemas.md#prospect)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "channel": null,
  "created_at": "2026-11-12T14:05:00.000Z",
  "email": "dana@example.com",
  "first_name": "Dana",
  "form_progress": null,
  "id": "pro_00000000000000000000000001",
  "last_name": "Kowalski",
  "object": "prospect",
  "phone": "+48600100200",
  "spam": false,
  "updated_at": "2026-11-12T14:05:00.000Z"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="update_prospect"></a>

### Update a prospect

`PATCH /prospects/{prospect_id}` · `update_prospect` · `prospects:write`

Changes a prospect's `first_name`, `last_name`, `email` or `phone`, and answers the prospect as it now is. Fields left out stay as they are, and a refused request changes none of the fields sent.

- An empty body, or `{}`, answers 400 `invalid_request`. Send at least one field.
- An `email` that isn't a valid address, blank or null included, answers 400 with `errors[0].code` `invalid_email`. A prospect's email can change but not clear. Calvana stores it in lower case.
- A `phone` Calvana can't text or call answers 400 with `errors[0].code` `invalid_phone`. Send it with its country code. A blank or null `phone` clears it.
- An email another prospect in the workspace has answers 409 `prospect_email_taken`.

It records `prospect.updated` when a field changes, with the old values in `data.previous`. The prospect isn't told. A linked HubSpot, GoHighLevel or Close contact gets one update, as from an edit in the app.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `prospect_id` | path | Yes | string | The prospect's ID. It starts `pro_`, as in `pro_01jejf1wejfj2bbrsakxpgs3gm`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [PatchedUpdateProspectInput](schemas.md#patchedupdateprospectinput)

<details>
<summary>Request examples</summary>

**Change one field**

```json
{
  "phone": "+48 601 234 567"
}
```

**Change several fields at once**

```json
{
  "last_name": "Nowak",
  "email": "dana.nowak@example.com"
}
```

</details>

**200** · [Prospect](schemas.md#prospect)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "channel": null,
  "created_at": "2026-11-12T14:05:00.000Z",
  "email": "dana@example.com",
  "first_name": "Dana",
  "form_progress": "booked",
  "id": "pro_00000000000000000000000001",
  "last_name": "Kowalski",
  "object": "prospect",
  "phone": "+48601234567",
  "spam": false,
  "updated_at": "2026-11-12T14:05:00.000Z"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`prospect_email_taken`](errors.md#prospect_email_taken), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_prospect_notes"></a>

### List a prospect's notes

`GET /prospects/{prospect_id}/notes` · `list_prospect_notes` · `prospects:read`

Returns the prospect's notes, newest first. `source` says where each came from, such as `app` for a member's note in the app and `api` for one added through this API.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `prospect_id` | path | Yes | string | The prospect's ID. It starts `pro_`, as in `pro_01jejf1wejfj2bbrsakxpgs3gm`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [NoteList](schemas.md#notelist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "author": {
        "email": "casey.jones@example.com",
        "id": "mem_00000000000000000000000001",
        "name": "Casey Jones"
      },
      "content": "Wants a demo for 12 seats.",
      "created_at": "2026-11-12T14:05:00.000Z",
      "id": "not_00000000000000000000000001",
      "object": "note",
      "prospect_id": "pro_00000000000000000000000001",
      "source": "app",
      "updated_at": "2026-11-12T14:05:00.000Z"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="create_prospect_note"></a>

### Add a note to a prospect

`POST /prospects/{prospect_id}/notes` · `create_prospect_note` · `prospects:write`

Adds a note to the prospect and answers it with 201. It shows in the app beside members' notes, with `source` `api`. A note made with an API key has no `author`, and one made through an AI assistant on the MCP server names the member the assistant acts for. `content` is trimmed and holds 1 to 10,000 characters.

It records `note.created`. The prospect isn't told.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `prospect_id` | path | Yes | string | The prospect's ID. It starts `pro_`, as in `pro_01jejf1wejfj2bbrsakxpgs3gm`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [CreateNoteInput](schemas.md#createnoteinput)

<details>
<summary>Request examples</summary>

**Add a note**

```json
{
  "content": "Wants a demo for 12 seats."
}
```

</details>

**201** · [Note](schemas.md#note)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>201 response example</summary>

```json
{
  "author": null,
  "content": "Wants a demo for 12 seats.",
  "created_at": "2026-11-12T14:05:00.000Z",
  "id": "not_00000000000000000000000001",
  "object": "note",
  "prospect_id": "pro_00000000000000000000000001",
  "source": "api",
  "updated_at": "2026-11-12T14:05:00.000Z"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Analytics

All eight operations use `GET` and [`analytics:read`](authentication.md#scopes). They share the [read and analytics budgets](rate-limits.md#budgets). See [filters and paging](pagination.md#analytics) for cursor and truncation rules.

1. Discover the available metrics and dimensions with [options](#get_analytics_options). Look up [values](#get_analytics_values) for a dimension such as `host`.
2. Request a [summary](#get_analytics_summary) or [breakdown](#get_analytics_breakdown) for an inclusive date range in one IANA time zone. Use [calls](#list_analytics_calls) to inspect the scheduled slots behind a call count.
3. Check [heatmaps](#get_analytics_heatmap), [capacity](#get_analytics_capacity) and [capacity by start time](#get_analytics_capacity_slots) for staffing decisions. Use [live availability](#get_calendar_availability) when offering a time to a prospect.

**Example requests for a seven-day report**

```http
GET /v1/analytics/options
GET /v1/analytics/values?dimension=host
GET /v1/analytics/summary?start_date=2026-12-01&end_date=2026-12-07&timezone=America%2FTegucigalpa&interval=day
GET /v1/analytics/breakdown?dimension=host&start_date=2026-12-01&end_date=2026-12-07&timezone=America%2FTegucigalpa
GET /v1/analytics/calls?number=no_showed&start_date=2026-12-01&end_date=2026-12-07&timezone=America%2FTegucigalpa
GET /v1/analytics/heatmap?clock=workspace&start_date=2026-12-01&end_date=2026-12-07&timezone=America%2FTegucigalpa
GET /v1/analytics/capacity?start_date=2026-12-01&end_date=2026-12-07&timezone=America%2FTegucigalpa
GET /v1/analytics/capacity/slots?date=2026-12-01&days=7&timezone=America%2FTegucigalpa
```

### Analytics counting rules

The [metric definitions](#get_analytics_options) determine how to interpret a total. Check the unit and filters before comparing reports.

| Measure | Unit and scope |
| --- | --- |
| `new_booked` | Bookings made during the selected dates, including later cancellations. Moving a call adds no new booking. |
| `on_calendar` | Calls due during the selected dates. Each time the booking occupied counts, including earlier slots marked rescheduled. |
| `showed`, `no_showed`, `cancelled`, `rescheduled` | Summary totals count distinct prospects. Trend points count calls. One person missing two calls contributes one to the no-show headline and two calls to the trend. |
| Form funnel | Form starts, submissions and conversion rates respond to `form_id` and `calendar_id`. Dimension filters such as host or grade leave these figures unchanged. |
| Slot utilization | Among dimension filters, only host narrows the slot measures. Heatmap slot counts are null on the prospect clock. |

Use the [rate denominators](schemas.md#analyticsrate) returned by Calvana. A missing percentage is different from 0%. A moved booking contributes one row per slot, and an answer with multiple selections can appear in several groups. Use the supplied totals instead of summing overlapping rows.

<a id="get_analytics_breakdown"></a>

### Split the rates by a dimension

`GET /analytics/breakdown` · `get_analytics_breakdown` · `analytics:read`

Returns the show, conducted, confirmation, cancellation and reschedule rates for each value of a dimension, such as each host or each grade, with the counts behind them. Add `second_dimension` for each pair, such as each grade of each host. A call with several answers to a question counts in each. Each call counts on the day it was to start, and a booking that moved counts once at each time it had, the earlier ones as rescheduled.

- Without dates it counts the last 28 days, today included. The answer repeats the dates and time zone it used.
- An unknown dimension or value answers 400, and a form, calendar, member or question from another workspace 404 `resource_not_found`.
- Each call also counts against the `api_analytics` rate limit.
- Without comparison dates it compares with the same number of days just before the range.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `clock` | query | No | `workspace`, `prospect`<br>default `workspace` | Whose clock the `hour` dimension reads: `timezone`'s, or each prospect's own. |
| `compare_end_date` | query | No | string (`date`) | The last day to compare with. |
| `compare_start_date` | query | No | string (`date`) | The first day to compare with. The same number of days just before `start_date` when both comparison dates are left out. |
| `dimension` | query | Yes | string<br>min length `1`<br>max length `20000` | What to split by, such as `host`. `GET /v1/analytics/options` lists them. |
| `end_date` | query | No | string (`date`) | The last day to count, itself included, at most 10 years after `start_date`. Today in `timezone` when left out. |
| `filters` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls with these values, each as `dimension:value`, such as `grade:A,host:mem_...`. `GET /v1/analytics/options` lists the dimensions and `GET /v1/analytics/values` their values. Several values of one dimension keep calls with any of them, and calls must match every dimension named. Percent-encode a comma or percent sign inside a value once more. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls booked through this form, or through any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for calls booked outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `max_rows` | query | No | integer<br>min `1`<br>max `500`<br>default `100` | The most rows to answer. `rows_left_out` counts the rest. |
| `metrics` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only these rates, such as `show,cancellation`. `GET /v1/analytics/options` lists them. All of them when left out. |
| `second_dimension` | query | No | string<br>min length `1`<br>max length `20000` | Split every value by this dimension too, one row per pair that has calls. |
| `start_date` | query | No | string (`date`) | The first day to count, as `YYYY-MM-DD` in `timezone`, from 2011 on. 27 days before `end_date` when left out. |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone days, weekdays and hours are read in. The workspace's own when left out. |

**200** · [AnalyticsBreakdown](schemas.md#analyticsbreakdown)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "compare_end_date": "2026-11-05",
  "compare_start_date": "2026-10-30",
  "dimension": "host",
  "end_date": "2026-11-12",
  "object": "analytics_breakdown",
  "rows": [
    {
      "bookings": 2,
      "label": "Alex Morgan",
      "rates": [
        {
          "count": 1,
          "metric": "show",
          "out_of": 2,
          "percent": 50.0,
          "previous_percent": 0.0
        },
        {
          "count": 1,
          "metric": "conducted",
          "out_of": 2,
          "percent": 50.0,
          "previous_percent": 0.0
        },
        {
          "count": 0,
          "metric": "confirmation",
          "out_of": 2,
          "percent": 0.0,
          "previous_percent": 0.0
        },
        {
          "count": 0,
          "metric": "cancellation",
          "out_of": 2,
          "percent": 0.0,
          "previous_percent": 0.0
        },
        {
          "count": 0,
          "metric": "reschedule",
          "out_of": 2,
          "percent": 0.0,
          "previous_percent": 0.0
        }
      ],
      "second_label": null,
      "second_value": null,
      "showed": 1,
      "value": "mem_00000000000000000000000001"
    },
    {
      "bookings": 2,
      "label": "Sam Lee",
      "rates": [
        {
          "count": 1,
          "metric": "show",
          "out_of": 1,
          "percent": 100.0,
          "previous_percent": 100.0
        },
        {
          "count": 1,
          "metric": "conducted",
          "out_of": 1,
          "percent": 100.0,
          "previous_percent": 100.0
        },
        {
          "count": 0,
          "metric": "confirmation",
          "out_of": 2,
          "percent": 0.0,
          "previous_percent": 0.0
        },
        {
          "count": 1,
          "metric": "cancellation",
          "out_of": 2,
          "percent": 50.0,
          "previous_percent": 0.0
        },
        {
          "count": 0,
          "metric": "reschedule",
          "out_of": 2,
          "percent": 0.0,
          "previous_percent": 0.0
        }
      ],
      "second_label": null,
      "second_value": null,
      "showed": 1,
      "value": "mem_00000000000000000000000002"
    }
  ],
  "rows_left_out": 0,
  "second_dimension": null,
  "start_date": "2026-11-06",
  "timezone": "UTC",
  "total": {
    "bookings": 4,
    "rates": [
      {
        "count": 2,
        "metric": "show",
        "out_of": 3,
        "percent": 66.67,
        "previous_percent": 50.0
      },
      {
        "count": 2,
        "metric": "conducted",
        "out_of": 3,
        "percent": 66.67,
        "previous_percent": 50.0
      },
      {
        "count": 0,
        "metric": "confirmation",
        "out_of": 4,
        "percent": 0.0,
        "previous_percent": 0.0
      },
      {
        "count": 1,
        "metric": "cancellation",
        "out_of": 4,
        "percent": 25.0,
        "previous_percent": 0.0
      },
      {
        "count": 0,
        "metric": "reschedule",
        "out_of": 4,
        "percent": 0.0,
        "previous_percent": 0.0
      }
    ],
    "showed": 2
  }
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_analytics_calls"></a>

### List the calls behind a number

`GET /analytics/calls` · `list_analytics_calls` · `analytics:read`

Returns the calls Analytics counts in a date range, the latest start first. Send `number` for the calls one number of the summary counts, and `filters` for the calls of one row of a breakdown. `GET /v1/bookings/{booking_id}` has the rest of a booking. `prospect_name` is null without the `bookings:read` scope. Each call counts on the day it was to start, and a booking that moved counts once at each time it had, the earlier ones as rescheduled.

- Without dates it counts the last 28 days, today included. The answer repeats the dates and time zone it used.
- An unknown dimension or value answers 400, and a form, calendar, member or question from another workspace 404 `resource_not_found`.
- Each call also counts against the `api_analytics` rate limit.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `end_date` | query | No | string (`date`) | The last day to count, itself included, at most 10 years after `start_date`. Today in `timezone` when left out. |
| `filters` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls with these values, each as `dimension:value`, such as `grade:A,host:mem_...`. `GET /v1/analytics/options` lists the dimensions and `GET /v1/analytics/values` their values. Several values of one dimension keep calls with any of them, and calls must match every dimension named. Percent-encode a comma or percent sign inside a value once more. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls booked through this form, or through any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for calls booked outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `number` | query | No | string<br>min length `1`<br>max length `20000` | Only the calls this number of the summary counts, such as `no_showed`. A number that counts something else, such as slots, answers 400. Every call of the range when left out. |
| `start_date` | query | No | string (`date`) | The first day to count, as `YYYY-MM-DD` in `timezone`, from 2011 on. 27 days before `end_date` when left out. |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone days, weekdays and hours are read in. The workspace's own when left out. |

**200** · [AnalyticsCallList](schemas.md#analyticscalllist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "booked_at": "2026-11-08T15:00:00.000Z",
      "booking_id": "bkg_00000000000000000000000001",
      "calendar_id": "cal_00000000000000000000000001",
      "call_minutes": null,
      "cancel_reasons": [],
      "cancelled_by": null,
      "confirmed_by": null,
      "earlier_moves": 0,
      "form_id": "frm_00000000000000000000000001",
      "grade": "B",
      "host_member_id": "mem_00000000000000000000000001",
      "host_name": "Alex Morgan",
      "object": "analytics_call",
      "phone_country": "PL",
      "prospect_id": "pro_00000000000000000000000001",
      "prospect_name": "Dana Kowalski 5",
      "start_at": "2026-11-10T15:00:00.000Z",
      "state": "no_show"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_capacity"></a>

### Get how full the calendars are

`GET /analytics/capacity` · `get_analytics_capacity` · `analytics:read`

Returns how many slots hosts could take calls in and how many were booked: for each day still open to booking, and over a date range. Bookable leaves out blocks, time off and time a daily cap closes.

- Without dates it counts the last 28 days, today included. The answer repeats the dates and time zone it used.
- An unknown dimension or value answers 400, and a form, calendar, member or question from another workspace 404 `resource_not_found`.
- Each call also counts against the `api_analytics` rate limit.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `end_date` | query | No | string (`date`) | The last day to count, itself included, at most 10 years after `start_date`. Today in `timezone` when left out. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls booked through this form, or through any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for calls booked outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `host_member_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only this member's time and calls, or any of several members', comma-separated. A member ID starts `mem_`. An ID this workspace doesn't have answers 404.<br>Example `["mem_01kb8mcxbafja9k7twxmnmzvkd"]` |
| `interval` | query | No | `day`, `week`, `month`<br>default `day` | How long each entry of `intervals` is. |
| `start_date` | query | No | string (`date`) | The first day to count, as `YYYY-MM-DD` in `timezone`, from 2011 on. 27 days before `end_date` when left out. |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone days, weekdays and hours are read in. The workspace's own when left out. |

**200** · [AnalyticsCapacity](schemas.md#analyticscapacity)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "end_date": "2026-11-12",
  "intervals": [
    {
      "bookable": 658,
      "booked": 3,
      "booked_percent": 0.46,
      "end_date": "2026-11-12",
      "start_date": "2026-11-06"
    }
  ],
  "object": "analytics_capacity",
  "start_date": "2026-11-06",
  "target_percent": 80,
  "timezone": "UTC",
  "upcoming": [
    {
      "bookable": 94,
      "booked": 0,
      "booked_percent": 0.0,
      "end_date": "2026-11-11",
      "start_date": "2026-11-11"
    },
    {
      "bookable": 94,
      "booked": 0,
      "booked_percent": 0.0,
      "end_date": "2026-11-12",
      "start_date": "2026-11-12"
    },
    {
      "bookable": 94,
      "booked": 1,
      "booked_percent": 1.06,
      "end_date": "2026-11-13",
      "start_date": "2026-11-13"
    },
    {
      "bookable": 94,
      "booked": 0,
      "booked_percent": 0.0,
      "end_date": "2026-11-14",
      "start_date": "2026-11-14"
    },
    {
      "bookable": 94,
      "booked": 0,
      "booked_percent": 0.0,
      "end_date": "2026-11-15",
      "start_date": "2026-11-15"
    }
  ]
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_capacity_slots"></a>

### Get how full each time of a day is

`GET /analytics/capacity/slots` · `get_analytics_capacity_slots` · `analytics:read`

Returns, for a day or the week that starts on it, how many calls hosts could take at each start time and how many are booked. `GET /v1/calendars/{calendar_id}/availability` is the one to book from: it keeps to the calendar's notice too. Each call also counts against the `api_analytics` rate limit.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only this calendar, or any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `date` | query | No | string (`date`) | The day, as `YYYY-MM-DD` in `timezone`. Today if left out. |
| `days` | query | No | `1`, `7`<br>default `1` | How many days: `1` for that day alone, `7` for the week that starts on it. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only the calendars this form books, or any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for bookings outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `host_member_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only this member's time and calls, or any of several members', comma-separated. A member ID starts `mem_`. An ID this workspace doesn't have answers 404.<br>Example `["mem_01kb8mcxbafja9k7twxmnmzvkd"]` |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone of the day. The workspace's own when left out. |

**200** · [AnalyticsCapacitySlots](schemas.md#analyticscapacityslots)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "end_date": "2026-11-13",
  "object": "analytics_capacity_slots",
  "slot_minutes": 60,
  "slots": [
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "00:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "01:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "02:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "03:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "04:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "05:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "06:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "07:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "08:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "09:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "10:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "11:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "12:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "13:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "14:00"
    },
    {
      "bookable": 4,
      "booked": 1,
      "date": "2026-11-13",
      "start_time": "15:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "16:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "17:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "18:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "19:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "20:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "21:00"
    },
    {
      "bookable": 4,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "22:00"
    },
    {
      "bookable": 2,
      "booked": 0,
      "date": "2026-11-13",
      "start_time": "23:00"
    }
  ],
  "start_date": "2026-11-13",
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_heatmap"></a>

### Get the calls by weekday and time

`GET /analytics/heatmap` · `get_analytics_heatmap` · `analytics:read`

Returns how the calls of a date range did at each weekday and time of day, with how many slots could be booked then and how many were. It counts calls that have had their time. Only a `host` filter narrows the slots, since an empty slot has no grade or country. Each call counts on the day it was to start, and a booking that moved counts once at each time it had, the earlier ones as rescheduled.

- Without dates it counts the last 28 days, today included. The answer repeats the dates and time zone it used.
- An unknown dimension or value answers 400, and a form, calendar, member or question from another workspace 404 `resource_not_found`.
- Each call also counts against the `api_analytics` rate limit.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `clock` | query | No | `workspace`, `prospect`<br>default `workspace` | Whose clock the cells are on: `timezone`'s, or each prospect's own. Slots are counted only on the workspace's. |
| `end_date` | query | No | string (`date`) | The last day to count, itself included, at most 10 years after `start_date`. Today in `timezone` when left out. |
| `filters` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls with these values, each as `dimension:value`, such as `grade:A,host:mem_...`. `GET /v1/analytics/options` lists the dimensions and `GET /v1/analytics/values` their values. Several values of one dimension keep calls with any of them, and calls must match every dimension named. Percent-encode a comma or percent sign inside a value once more. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls booked through this form, or through any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for calls booked outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `slot_minutes` | query | No | `15`, `30`, `60`<br>default `60` | How many minutes of the day each cell is. |
| `start_date` | query | No | string (`date`) | The first day to count, as `YYYY-MM-DD` in `timezone`, from 2011 on. 27 days before `end_date` when left out. |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone days, weekdays and hours are read in. The workspace's own when left out. |

**200** · [AnalyticsHeatmap](schemas.md#analyticsheatmap)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "cells": [
    {
      "bookings": 1,
      "cancelled_by_prospect": 0,
      "cancelled_by_team": 0,
      "no_shows": 0,
      "rescheduled": 0,
      "show_percent": 100.0,
      "showed": 1,
      "slots": 2,
      "slots_filled": 1,
      "start_time": "16:00",
      "weekday": 0
    },
    {
      "bookings": 1,
      "cancelled_by_prospect": 0,
      "cancelled_by_team": 0,
      "no_shows": 1,
      "rescheduled": 0,
      "show_percent": 0.0,
      "showed": 0,
      "slots": 2,
      "slots_filled": 1,
      "start_time": "15:00",
      "weekday": 1
    }
  ],
  "clock": "workspace",
  "end_date": "2026-11-12",
  "object": "analytics_heatmap",
  "slot_minutes": 60,
  "start_date": "2026-11-06",
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_options"></a>

### List what Analytics can count

`GET /analytics/options` · `get_analytics_options` · `analytics:read`

Returns the numbers and rates Analytics knows with what each one means, the forms and calendars with calls, and every dimension calls can be split and filtered by. A dimension is a property of a call, such as its host, the prospect's grade, the channel of a form or the answer to one of its questions. Read it first: the other Analytics endpoints take the names listed here, and `GET /v1/analytics/values` lists a dimension's values. Each call also counts against the `api_analytics` rate limit.

**200** · [AnalyticsOptions](schemas.md#analyticsoptions)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "dimensions": [
    {
      "dimension": "host",
      "form_id": null,
      "label": "Host",
      "value_count": 2
    },
    {
      "dimension": "setter",
      "form_id": null,
      "label": "Setter / SDR",
      "value_count": 1
    },
    {
      "dimension": "grade",
      "form_id": null,
      "label": "Grade",
      "value_count": 3
    },
    {
      "dimension": "country",
      "form_id": null,
      "label": "Country",
      "value_count": 1
    },
    {
      "dimension": "window",
      "form_id": null,
      "label": "Booking window",
      "value_count": 1
    },
    {
      "dimension": "reschedules",
      "form_id": null,
      "label": "Reschedule count",
      "value_count": 1
    },
    {
      "dimension": "confirmation",
      "form_id": null,
      "label": "Confirmation",
      "value_count": 1
    },
    {
      "dimension": "weekday",
      "form_id": null,
      "label": "Day of week",
      "value_count": 4
    },
    {
      "dimension": "hour",
      "form_id": null,
      "label": "Hour of day",
      "value_count": 24
    },
    {
      "dimension": "question:qst_00000000000000000000000001",
      "form_id": "frm_00000000000000000000000001",
      "label": "How many reps do you have?",
      "value_count": 2
    }
  ],
  "first_call_at": "2026-11-03T15:00:00.000Z",
  "forms": [
    {
      "calendars": [
        {
          "bookings": 7,
          "calendar_id": "cal_00000000000000000000000001",
          "name": "Discovery call"
        }
      ],
      "form_id": "frm_00000000000000000000000001",
      "name": "Inbound"
    }
  ],
  "metrics": [
    {
      "description": "Calls the prospect showed up to, out of those and the no-shows. Cancelled and moved calls don't count.",
      "label": "Show rate",
      "name": "show"
    },
    {
      "description": "Calls where the prospect and the host both joined, out of the calls showed and the no-shows. It is below the show rate when hosts missed calls.",
      "label": "Conducted rate",
      "name": "conducted"
    },
    {
      "description": "Calls the prospect or the team confirmed, out of all calls, cancelled and moved ones included.",
      "label": "Confirmation rate",
      "name": "confirmation"
    },
    {
      "description": "Calls the prospect or the team cancelled, out of all calls.",
      "label": "Cancellation rate",
      "name": "cancellation"
    },
    {
      "description": "Calls that moved to another time, out of all calls.",
      "label": "Reschedule rate",
      "name": "reschedule"
    }
  ],
  "numbers": [
    {
      "description": "Calls the prospect showed up to, out of those and the no-shows. Cancelled and moved calls don't count.",
      "label": "Show rate",
      "name": "show_rate"
    },
    {
      "description": "Calls the prospect missed, out of those and the calls they showed up to.",
      "label": "No-show rate",
      "name": "no_show_rate"
    },
    {
      "description": "Calls where the prospect and the host both joined, out of the calls showed and the no-shows. It is below the show rate when hosts missed calls.",
      "label": "Conducted rate",
      "name": "conducted_rate"
    },
    {
      "description": "Calls the prospect showed up to and the host didn't join.",
      "label": "Team missed calls",
      "name": "team_missed"
    },
    {
      "description": "Calls the prospect or the team confirmed, out of all calls, cancelled and moved ones included.",
      "label": "Confirmation rate",
      "name": "confirmation_rate"
    },
    {
      "description": "Calls the prospect or the team cancelled, out of all calls.",
      "label": "Cancellation rate",
      "name": "cancellation_rate"
    },
    {
      "description": "Calls that moved to another time, out of all calls.",
      "label": "Reschedule rate",
      "name": "reschedule_rate"
    },
    {
      "description": "The average number of days from when a call got its time to its start.",
      "label": "Average booking window",
      "name": "average_window"
    },
    {
      "description": "Calls beyond each prospect's first in the range, out of all calls: moved calls, calls booked again after a no-show or a cancellation, and follow-ups.",
      "label": "Rebooking rate",
      "name": "rebooking_rate"
    },
    {
      "description": "Calls due in the range, also those later cancelled or moved. A call counts at each time it had, so a booking that moved counts more than once.",
      "label": "Calls on calendar",
      "name": "on_calendar"
    },
    {
      "description": "Bookings made in the range, whenever their call is, also those later cancelled. Moving a booking makes no new one.",
      "label": "New booked calls",
      "name": "new_booked"
    },
    {
      "description": "Different prospects who showed up to a call in the range. `points` count their calls.",
      "label": "Calls showed",
      "name": "showed"
    },
    {
      "description": "Different prospects who missed a call in the range. `points` count their calls.",
      "label": "Calls no showed",
      "name": "no_showed"
    },
    {
      "description": "Different prospects with a cancelled call in the range. `points` count their calls.",
      "label": "Calls cancelled",
      "name": "cancelled"
    },
    {
      "description": "Different prospects who had a call in the range that moved. `points` count their calls.",
      "label": "Calls rescheduled",
      "name": "rescheduled"
    },
    {
      "description": "Calls where the prospect and the host both joined.",
      "label": "Calls conducted",
      "name": "conducted"
    },
    {
      "description": "Forms started in the range. Counts forms, so only `form_id` and `calendar_id` narrow it, not `filters`.",
      "label": "Initiated submissions",
      "name": "initiated_submissions"
    },
    {
      "description": "Forms submitted in the range, out of the forms started in it. Counts forms, so only `form_id` and `calendar_id` narrow it, not `filters`.",
      "label": "Form completion rate",
      "name": "form_completion_rate"
    },
    {
      "description": "Forms submitted in the range. Counts forms, so only `form_id` and `calendar_id` narrow it, not `filters`.",
      "label": "Complete submissions",
      "name": "complete_submissions"
    },
    {
      "description": "Forms submitted in the range that booked a call, out of the forms started in it. Counts forms, so only `form_id` and `calendar_id` narrow it, not `filters`.",
      "label": "Booking rate",
      "name": "booking_rate"
    },
    {
      "description": "Slots booked, out of the slots hosts could take calls in. Counts slots, so only a `host` filter narrows it, not the others.",
      "label": "Slots filled",
      "name": "slots_filled"
    },
    {
      "description": "Slots hosts could have taken calls in that nobody booked. Counts slots, so only a `host` filter narrows it, not the others.",
      "label": "Unused slots",
      "name": "unused_slots"
    },
    {
      "description": "Half of the conducted calls ran shorter than this. Only calls whose length Calvana saw count.",
      "label": "Median call length",
      "name": "median_length"
    },
    {
      "description": "Calls that ran past the end of their slot, out of the calls whose length Calvana saw.",
      "label": "Runover rate",
      "name": "runover_rate"
    },
    {
      "description": "Calls the prospect missed while the host was still in the call before.",
      "label": "Missed runovers",
      "name": "missed_runovers"
    },
    {
      "description": "Calls handed to another host as they began, out of the calls that weren't cancelled or moved.",
      "label": "Transfer rate",
      "name": "transfer_rate"
    }
  ],
  "object": "analytics_options",
  "timezone": "UTC",
  "today": "2026-11-12"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_summary"></a>

### Get the headline numbers

`GET /analytics/summary` · `get_analytics_summary` · `analytics:read`

Returns the headline numbers of a date range, each beside the same number over the dates before: how many calls there were and how they ended, the show, confirmation, cancellation and reschedule rates, the form funnel, how full the calendars were, and how calls ran. Name some with `numbers`, or get them all. Send `interval` for a trend. Each call counts on the day it was to start, and a booking that moved counts once at each time it had, the earlier ones as rescheduled.

- Without dates it counts the last 28 days, today included. The answer repeats the dates and time zone it used.
- An unknown dimension or value answers 400, and a form, calendar, member or question from another workspace 404 `resource_not_found`.
- Each call also counts against the `api_analytics` rate limit.
- Without comparison dates it compares with the same number of days just before the range.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `calendar_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls on this calendar, or on any of several, comma-separated. A calendar ID starts `cal_`. An ID this workspace doesn't have answers 404.<br>Example `["cal_01kb3s6471eqya0b29krsr5ygf"]` |
| `compare_end_date` | query | No | string (`date`) | The last day to compare with. |
| `compare_start_date` | query | No | string (`date`) | The first day to compare with. The same number of days just before `start_date` when both comparison dates are left out. |
| `end_date` | query | No | string (`date`) | The last day to count, itself included, at most 10 years after `start_date`. Today in `timezone` when left out. |
| `filters` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls with these values, each as `dimension:value`, such as `grade:A,host:mem_...`. `GET /v1/analytics/options` lists the dimensions and `GET /v1/analytics/values` their values. Several values of one dimension keep calls with any of them, and calls must match every dimension named. Percent-encode a comma or percent sign inside a value once more. |
| `form_id` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only calls booked through this form, or through any of several, comma-separated. A form ID starts `frm_`, and `direct` stands for calls booked outside any form. An ID this workspace doesn't have answers 404.<br>Example `["frm_01kb3rmmz5fqfakdj6gavy4kvd"]` |
| `interval` | query | No | `day`, `week`, `month` | Also answer each number per `day`, `week` or `month` of the range. Weeks count from `start_date`. A range of one day answers per hour instead. |
| `numbers` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only these numbers, in this order, such as `show_rate,cancelled`. `GET /v1/analytics/options` lists them. Every number when left out. |
| `start_date` | query | No | string (`date`) | The first day to count, as `YYYY-MM-DD` in `timezone`, from 2011 on. 27 days before `end_date` when left out. |
| `timezone` | query | No | string<br>min length `1`<br>max length `20000` | The IANA time zone days, weekdays and hours are read in. The workspace's own when left out. |

**200** · [AnalyticsSummary](schemas.md#analyticssummary)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "cancel_reasons": [
    {
      "bookings": 1,
      "cancelled_by": "prospect",
      "reason": "Budget isn't approved yet"
    }
  ],
  "compare_end_date": "2026-11-05",
  "compare_start_date": "2026-10-30",
  "end_date": "2026-11-12",
  "intervals": [
    {
      "end_date": "2026-11-06",
      "hour": null,
      "start_date": "2026-11-06"
    },
    {
      "end_date": "2026-11-07",
      "hour": null,
      "start_date": "2026-11-07"
    },
    {
      "end_date": "2026-11-08",
      "hour": null,
      "start_date": "2026-11-08"
    },
    {
      "end_date": "2026-11-09",
      "hour": null,
      "start_date": "2026-11-09"
    },
    {
      "end_date": "2026-11-10",
      "hour": null,
      "start_date": "2026-11-10"
    },
    {
      "end_date": "2026-11-11",
      "hour": null,
      "start_date": "2026-11-11"
    },
    {
      "end_date": "2026-11-12",
      "hour": null,
      "start_date": "2026-11-12"
    }
  ],
  "numbers": [
    {
      "change_percent": null,
      "description": "Calls the prospect showed up to, out of those and the no-shows. Cancelled and moved calls don't count.",
      "detail": "2 / 3",
      "label": "Show rate",
      "name": "show_rate",
      "pending_bookings": 0,
      "points": [
        null,
        null,
        null,
        null,
        null,
        null,
        null
      ],
      "previous_value": 50.0,
      "unit": "percent",
      "value": 66.67
    },
    {
      "change_percent": -33.33,
      "description": "Calls the prospect missed, out of those and the calls they showed up to.",
      "detail": "1 no-shows of 3",
      "label": "No-show rate",
      "name": "no_show_rate",
      "pending_bookings": 0,
      "points": [
        null,
        null,
        null,
        0.0,
        100.0,
        null,
        null
      ],
      "previous_value": 50.0,
      "unit": "percent",
      "value": 33.33
    },
    {
      "change_percent": 150.0,
      "description": "Bookings made in the range, whenever their call is, also those later cancelled. Moving a booking makes no new one.",
      "detail": "By booking date · reschedules excluded",
      "label": "New booked calls",
      "name": "new_booked",
      "pending_bookings": null,
      "points": [
        0.0,
        2.0,
        1.0,
        1.0,
        0.0,
        1.0,
        0.0
      ],
      "previous_value": 2.0,
      "unit": "count",
      "value": 5.0
    },
    {
      "change_percent": null,
      "description": "Different prospects with a cancelled call in the range. `points` count their calls.",
      "detail": "1 call",
      "label": "Calls cancelled",
      "name": "cancelled",
      "pending_bookings": 0,
      "points": [
        0.0,
        0.0,
        0.0,
        0.0,
        0.0,
        1.0,
        0.0
      ],
      "previous_value": 0.0,
      "unit": "count",
      "value": 1.0
    },
    {
      "change_percent": 0.0,
      "description": "The average number of days from when a call got its time to its start.",
      "detail": "Booking made → call",
      "label": "Average booking window",
      "name": "average_window",
      "pending_bookings": 0,
      "points": [
        null,
        null,
        null,
        2.0,
        2.0,
        2.0,
        null
      ],
      "previous_value": 2.0,
      "unit": "days",
      "value": 2.0
    }
  ],
  "object": "analytics_summary",
  "start_date": "2026-11-06",
  "timezone": "UTC"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_analytics_values"></a>

### List a dimension's values

`GET /analytics/values` · `get_analytics_values` · `analytics:read`

Returns the values calls had in a dimension, such as each host or each answer to a question, as `filters` takes them. Send `search` to find one by name. An unknown dimension answers 400, and a form or question from another workspace 404 `resource_not_found`. Each call also counts against the `api_analytics` rate limit.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `dimension` | query | Yes | string<br>min length `1`<br>max length `20000` | The dimension, such as `host`. `GET /v1/analytics/options` lists them. |
| `max_values` | query | No | integer<br>min `1`<br>max `500`<br>default `100` | The most values to answer. `values_left_out` counts the rest. |
| `search` | query | No | string<br>min length `1`<br>max length `20000` | Only values whose label contains this, such as a name. |

**200** · [AnalyticsValues](schemas.md#analyticsvalues)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "dimension": "host",
  "object": "analytics_values",
  "values": [
    {
      "bookings": 3,
      "group": null,
      "label": "Alex Morgan",
      "value": "mem_00000000000000000000000001"
    },
    {
      "bookings": 4,
      "group": null,
      "label": "Sam Lee",
      "value": "mem_00000000000000000000000002"
    }
  ],
  "values_left_out": 0
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Events

The log of changes that webhooks deliver, kept 30 days. Each event names one object, what changed and who changed it.

<a id="list_events"></a>

### List events

`GET /events` · `list_events` · Any key

Returns the events of the last 30 days, oldest first, each as its webhook delivers it. It needs no scope, and shows only events about objects the credential may read: booking events with `bookings:read`, submission events with `submissions:read`, and prospect and note events with `prospects:read`. Without `links:read`, a booking's `links` and a submission's `resume_url` are null.

The last page still gives a `next_cursor`, so you can come back with it for events that arrive later. A page can hold fewer than `limit` events, since an event Calvana can't render now is left out. A cursor from before a restore of the log answers 400 `invalid_cursor`. `object_id` takes a full prefixed ID, such as `bkg_...`, and one whose prefix names no object type with events answers 404.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `created_after` | query | No | string (`date-time`) | Only events whose `timestamp` is after this time, exclusive, compared to the millisecond. |
| `created_before` | query | No | string (`date-time`) | Only events whose `timestamp` is before this time, exclusive. |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `object_id` | query | No | string<br>min length `1`<br>max length `20000` | Only events about this object: a booking (`bkg_`), submission (`sub_`), prospect (`pro_`) or note (`not_`) ID. A booking and its submission share a UUID but not their events, so `bkg_X` and `sub_X` select different ones. Any other prefix answers 404.<br>Example `bkg_01kb8sxbn1ebzsnh1wy5trp7yc` |
| `type` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only events of this type, or of any of several, comma-separated, such as `booking.created,booking.cancelled`. A value that isn't an event type answers 400 with code `unknown_event_type`. |

**200** · [EventList](schemas.md#eventlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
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
              "text": "Dana",
              "truncated": false,
              "type": "text",
              "value": "Dana"
            },
            {
              "question_id": "qst_00000000000000000000000002",
              "question_text": "Email",
              "text": "dana@example.com",
              "truncated": false,
              "type": "email",
              "value": "dana@example.com"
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
            "confirmed": true,
            "confirmed_at": "2026-11-12T14:05:00.000Z",
            "source": "sms"
          },
          "created_at": "2026-11-12T14:05:00.000Z",
          "end_at": "2026-11-14T09:30:00.000Z",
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
            "email": "dana@example.com",
            "first_name": "Dana",
            "id": "pro_00000000000000000000000001",
            "last_name": "Kowalski",
            "phone": "+48600100200"
          },
          "reschedule_count": 0,
          "setter": null,
          "start_at": "2026-11-14T09:00:00.000Z",
          "status": "scheduled",
          "submission_id": "sub_00000000000000000000000001",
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
      "id": "evt_00000000000000000000000001",
      "object": "event",
      "revision": 1,
      "test": false,
      "timestamp": "2026-11-12T14:05:00.000Z",
      "type": "booking.confirmed",
      "workspace_id": "wsp_00000000000000000000000001"
    }
  ],
  "has_more": false,
  "next_cursor": "gAAAAABq9ceMA84X7t1IfF3GadKu7otU3LC8T-84wMtbO9vCFt_GoxA1Eus2JwR1eQKmn4bVexDJExWHbuV3b16YxEXIQZ8XKO-l8t9k9lW3_r9pg0pBn3mnwztXly52WTLqjieB9m9ghz6GwXuO9mCdoY_2jrfw6i_WslmDBSG7pA24lSw6PN87r78IiCotEBMwk6G4Qz9QVjuTwUrNBbeQKOsdEnmQJw",
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_event"></a>

### Get an event

`GET /events/{event_id}` · `get_event` · Any key

Returns one event of the last 30 days, as its webhook delivers it. It needs no scope. An event about an object the credential can't read answers 404 `resource_not_found`, as does one Calvana can't render now.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `event_id` | path | Yes | string | The event's ID. It starts `evt_`, as in `evt_01jejf2b40fwct5sjvhme3z7g7`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. So does an event over 30 days old, or one about an object the credential can't read. |

**200** · [Event](schemas.md#event)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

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
          "text": "Dana",
          "truncated": false,
          "type": "text",
          "value": "Dana"
        },
        {
          "question_id": "qst_00000000000000000000000002",
          "question_text": "Email",
          "text": "dana@example.com",
          "truncated": false,
          "type": "email",
          "value": "dana@example.com"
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
        "confirmed": true,
        "confirmed_at": "2026-11-12T14:05:00.000Z",
        "source": "sms"
      },
      "created_at": "2026-11-12T14:05:00.000Z",
      "end_at": "2026-11-14T09:30:00.000Z",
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
        "email": "dana@example.com",
        "first_name": "Dana",
        "id": "pro_00000000000000000000000001",
        "last_name": "Kowalski",
        "phone": "+48600100200"
      },
      "reschedule_count": 0,
      "setter": null,
      "start_at": "2026-11-14T09:00:00.000Z",
      "status": "scheduled",
      "submission_id": "sub_00000000000000000000000001",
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
  "id": "evt_00000000000000000000000001",
  "object": "event",
  "revision": 1,
  "test": false,
  "timestamp": "2026-11-12T14:05:00.000Z",
  "type": "booking.confirmed",
  "workspace_id": "wsp_00000000000000000000000001"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Webhook endpoints

URLs Calvana posts events to, each signed with the endpoint's secret, and the deliveries and attempts made to them. Only the credential that made an endpoint can change it.

<a id="get_webhook_delivery"></a>

### Get a webhook delivery

`GET /webhook_deliveries/{delivery_id}` · `get_webhook_delivery` · `webhooks:read`

Returns one delivery of an event to an endpoint, with its status, attempt count and next attempt. `last_error` shows only to the credential that made the endpoint, and is null for any other.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `delivery_id` | path | Yes | string | The webhook delivery's ID. It starts `whd_`, as in `whd_01jejw43mzf9grtdxjrkkfg2gs`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [WebhookDelivery](schemas.md#webhookdelivery)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "attempt_count": 1,
  "created_at": "2026-11-12T14:05:00.000Z",
  "endpoint_id": "whe_00000000000000000000000001",
  "event_id": null,
  "event_type": "booking.created",
  "id": "whd_00000000000000000000000001",
  "last_error": "",
  "last_response_status": 200,
  "next_attempt_at": null,
  "object": "webhook_delivery",
  "status": "succeeded"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_webhook_attempts"></a>

### List a delivery's attempts

`GET /webhook_deliveries/{delivery_id}/attempts` · `list_webhook_attempts` · `webhooks:read`

Returns each POST of the delivery, in the order Calvana sent them. Every credential that can read the endpoint sees each attempt's `response_status`. The answer's `response_body` and the `error` show only to the credential that made the endpoint, and are null for any other.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `delivery_id` | path | Yes | string | The webhook delivery's ID. It starts `whd_`, as in `whd_01jejw43mzf9grtdxjrkkfg2gs`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |

**200** · [WebhookAttemptList](schemas.md#webhookattemptlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "duration_ms": 182,
      "error": "",
      "number": 1,
      "object": "webhook_attempt",
      "request_headers": {
        "webhook-id": "evt_00000000000000000000000001",
        "webhook-signature": "v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4=",
        "webhook-timestamp": "1794492300"
      },
      "requested_at": "2026-11-12T14:05:00.000Z",
      "response_body": "ok",
      "response_status": 200
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="retry_webhook_delivery"></a>

### Retry a webhook delivery

`POST /webhook_deliveries/{delivery_id}/retry` · `retry_webhook_delivery` · `webhooks:write`

Sends the delivery again now, even one that succeeded, and answers 202 with it. Only the credential that made the endpoint can retry it, else 403 `not_endpoint_owner`. An endpoint that is off answers 409 `endpoint_disabled`. A delivery with 32,767 attempts, the most one can hold, answers 409 `conflict`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `delivery_id` | path | Yes | string | The webhook delivery's ID. It starts `whd_`, as in `whd_01jejw43mzf9grtdxjrkkfg2gs`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**202** · [WebhookDelivery](schemas.md#webhookdelivery)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>202 response example</summary>

```json
{
  "attempt_count": 1,
  "created_at": "2026-11-12T14:05:00.000Z",
  "endpoint_id": "whe_00000000000000000000000001",
  "event_id": null,
  "event_type": "booking.created",
  "id": "whd_00000000000000000000000001",
  "last_error": "",
  "last_response_status": 200,
  "next_attempt_at": "2026-11-12T14:05:00.000Z",
  "object": "webhook_delivery",
  "status": "pending"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`conflict`](errors.md#conflict), [`idempotency_key_in_use`](errors.md#idempotency_key_in_use), [`endpoint_disabled`](errors.md#endpoint_disabled) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_webhook_endpoints"></a>

### List webhook endpoints

`GET /webhook_endpoints` · `list_webhook_endpoints` · `webhooks:read`

Returns every webhook endpoint in the workspace, oldest first, those other credentials made included. Signing secrets are left out.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |

**200** · [WebhookEndpointList](schemas.md#webhookendpointlist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "api_version": "v1",
      "created_at": "2026-11-12T14:05:00.000Z",
      "description": "CRM sync",
      "disabled_reason": null,
      "enabled": true,
      "event_types": [
        "booking.created",
        "booking.cancelled"
      ],
      "failing_since": null,
      "filters": {
        "calendar_ids": [],
        "changed_by": "any",
        "form_ids": []
      },
      "id": "whe_00000000000000000000000001",
      "object": "webhook_endpoint",
      "owner": {
        "api_key_id": "key_00000000000000000000000001",
        "app": null,
        "type": "api_key"
      },
      "updated_at": "2026-11-12T14:05:00.000Z",
      "url": "https://hooks.example.com/calvana"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="create_webhook_endpoint"></a>

### Create a webhook endpoint

`POST /webhook_endpoints` · `create_webhook_endpoint` · `webhooks:write`

Creates an endpoint that receives the events in `event_types`, and answers 201 with it and its signing secret, which only this answer and a rotation show. `*` alone subscribes to every type the credential may read, now and later. The credential that creates an endpoint owns it: only it can change, test, replay, rotate or delete the endpoint, apart from an Owner in the app.

- Each event type needs the read scope of its object, else 422 `event_type_not_allowed`.
- The URL must be https on port 443 or 1024 to 65535, with no user name or password. Its host must be a public name or address and not a Calvana host, else 422 `endpoint_url_refused`. Calvana checks the address again at every send. A Zapier key's endpoint must be an `https://hooks.zapier.com/` URL.
- `filters.calendar_ids` and `filters.form_ids` limit deliveries to those calendars and forms. An ID from another workspace, a draft calendar or the copy of a form that holds unpublished edits answers 404.
- Each kind of endpoint counts against its own cap of enabled endpoints per workspace: 20 for standard endpoints and 200 for Zapier endpoints, which a Zapier key makes one per Zap. Past it a create answers 409 `endpoint_limit_reached`.

It records no event. The workspace's Owners get an email naming the new URL, unless a Zapier key made it.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [CreateWebhookEndpointInput](schemas.md#createwebhookendpointinput)

<details>
<summary>Request examples</summary>

**Receive the event types you name**

```json
{
  "url": "https://hooks.example.com/calvana",
  "event_types": [
    "booking.created",
    "booking.cancelled"
  ],
  "description": "CRM sync"
}
```

**Receive every type you may read, booking events from one calendar only**

```json
{
  "url": "https://hooks.example.com/calvana/discovery-calls",
  "event_types": [
    "*"
  ],
  "description": "Discovery calls to the data warehouse",
  "filters": {
    "calendar_ids": [
      "cal_00000000000000000000000001"
    ]
  }
}
```

</details>

**201** · [WebhookEndpointWithSecret](schemas.md#webhookendpointwithsecret)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>201 response example</summary>

```json
{
  "api_version": "v1",
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "CRM sync",
  "disabled_reason": null,
  "enabled": true,
  "event_types": [
    "booking.created",
    "booking.cancelled"
  ],
  "failing_since": null,
  "filters": {
    "calendar_ids": [],
    "changed_by": "any",
    "form_ids": []
  },
  "id": "whe_00000000000000000000000001",
  "object": "webhook_endpoint",
  "owner": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "type": "api_key"
  },
  "secret": "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url": "https://hooks.example.com/calvana"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use), [`endpoint_limit_reached`](errors.md#endpoint_limit_reached) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`event_type_not_allowed`](errors.md#event_type_not_allowed), [`endpoint_url_refused`](errors.md#endpoint_url_refused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="get_webhook_endpoint"></a>

### Get a webhook endpoint

`GET /webhook_endpoints/{endpoint_id}` · `get_webhook_endpoint` · `webhooks:read`

Returns one webhook endpoint of the workspace, whichever credential made it, without its signing secret.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**200** · [WebhookEndpoint](schemas.md#webhookendpoint)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "api_version": "v1",
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "CRM sync",
  "disabled_reason": null,
  "enabled": true,
  "event_types": [
    "booking.created",
    "booking.cancelled"
  ],
  "failing_since": null,
  "filters": {
    "calendar_ids": [],
    "changed_by": "any",
    "form_ids": []
  },
  "id": "whe_00000000000000000000000001",
  "object": "webhook_endpoint",
  "owner": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "type": "api_key"
  },
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url": "https://hooks.example.com/calvana"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="update_webhook_endpoint"></a>

### Update a webhook endpoint

`PATCH /webhook_endpoints/{endpoint_id}` · `update_webhook_endpoint` · `webhooks:write`

Changes the fields sent, leaves the rest as they are, and answers the endpoint without its secret. An empty body, or `{}`, answers 400 `invalid_request`. Only the credential that made the endpoint can change it, else 403 `not_endpoint_owner`.

- A new `url`, `event_types` or `filters` is checked as on create.
- `enabled: false` turns the endpoint off with `disabled_reason` `manual`.
- `enabled: true` turns it back on and clears why it was off. It then replays what the endpoint missed: the deliveries that failed since it began failing and the events it missed while off, within the 30 days events are kept. Turning it on counts against the enabled endpoint limit, as on create.
- An endpoint turned off because its owner was revoked answers 409 `endpoint_owner_revoked`. Only an Owner can turn it back on, in the app.

It records no event. A new `url` emails the workspace's Owners.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [PatchedUpdateWebhookEndpointInput](schemas.md#patchedupdatewebhookendpointinput)

<details>
<summary>Request examples</summary>

**Change one field**

```json
{
  "description": "CRM sync, EU team"
}
```

**Move the endpoint and change its types**

```json
{
  "url": "https://hooks.example.com/calvana/v2",
  "event_types": [
    "booking.created",
    "booking.rescheduled",
    "booking.cancelled"
  ]
}
```

**Turn the endpoint off without deleting it**

```json
{
  "enabled": false
}
```

</details>

**200** · [WebhookEndpoint](schemas.md#webhookendpoint)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "api_version": "v1",
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "CRM sync, EU team",
  "disabled_reason": null,
  "enabled": true,
  "event_types": [
    "booking.created",
    "booking.cancelled"
  ],
  "failing_since": null,
  "filters": {
    "calendar_ids": [],
    "changed_by": "any",
    "form_ids": []
  },
  "id": "whe_00000000000000000000000001",
  "object": "webhook_endpoint",
  "owner": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "type": "api_key"
  },
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url": "https://hooks.example.com/calvana"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use), [`endpoint_limit_reached`](errors.md#endpoint_limit_reached), [`endpoint_owner_revoked`](errors.md#endpoint_owner_revoked) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused), [`event_type_not_allowed`](errors.md#event_type_not_allowed), [`endpoint_url_refused`](errors.md#endpoint_url_refused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="delete_webhook_endpoint"></a>

### Delete a webhook endpoint

`DELETE /webhook_endpoints/{endpoint_id}` · `delete_webhook_endpoint` · `webhooks:write`

Deletes the endpoint with its deliveries and their attempts, so nothing more is sent to it, and answers 204 with no body. A second delete answers 404. Only the credential that made the endpoint can delete it, else 403 `not_endpoint_owner`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |

**204** · No body

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="list_webhook_deliveries"></a>

### List an endpoint's deliveries

`GET /webhook_endpoints/{endpoint_id}/deliveries` · `list_webhook_deliveries` · `webhooks:read`

Returns the endpoint's deliveries, newest first, test deliveries included. Filter by `status` or `event_type`. Each delivery's `last_error` shows only to the credential that made the endpoint, and is null for any other.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `cursor` | query | No | string<br>min length `1`<br>max length `20000` | `next_cursor` of the page before, with the same filters. |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `event_type` | query | No | Array of string<br>min length `1`<br>max length `20000`<br>min items `1` | Only deliveries of this event type, or any of several, comma-separated. Test deliveries of the type are included. |
| `limit` | query | No | integer<br>min `1`<br>max `200`<br>default `50` | Items per page, 1 to 200. |
| `status` | query | No | Array of `pending`, `succeeded`, `failed`, `cancelled`<br>min items `1` | Only deliveries with this `status`, or any of several, comma-separated. |

**200** · [WebhookDeliveryList](schemas.md#webhookdeliverylist)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

<details>
<summary>200 response example</summary>

```json
{
  "data": [
    {
      "attempt_count": 1,
      "created_at": "2026-11-12T14:05:00.000Z",
      "endpoint_id": "whe_00000000000000000000000001",
      "event_id": null,
      "event_type": "booking.created",
      "id": "whd_00000000000000000000000001",
      "last_error": "",
      "last_response_status": 200,
      "next_attempt_at": null,
      "object": "webhook_delivery",
      "status": "succeeded"
    }
  ],
  "has_more": false,
  "next_cursor": null,
  "object": "list"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`unknown_parameter`](errors.md#unknown_parameter), [`invalid_cursor`](errors.md#invalid_cursor) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="replay_webhook_events"></a>

### Replay events to an endpoint

`POST /webhook_endpoints/{endpoint_id}/replay` · `replay_webhook_events` · `webhooks:write`

Sends again the events from `since` up to `until`, or up to now, that the endpoint would receive today. It makes a delivery for each event the endpoint never got, and restarts each delivery that failed or was cancelled. A delivery that succeeded or is pending is left alone. It answers 202 with `events_queued`, the number of deliveries made or restarted. Events older than 30 days are gone. An endpoint that is off answers 409 `endpoint_disabled`. Only the credential that made the endpoint can replay to it, else 403 `not_endpoint_owner`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [ReplayInput](schemas.md#replayinput)

<details>
<summary>Request examples</summary>

**Send again every matching event since a time**

```json
{
  "since": "2026-11-11T14:00:00Z"
}
```

**Send again the matching events between two times**

```json
{
  "since": "2026-11-10T14:00:00Z",
  "until": "2026-11-11T14:00:00Z"
}
```

</details>

**202** · [Replay](schemas.md#replay)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>202 response example</summary>

```json
{
  "endpoint_id": "whe_00000000000000000000000001",
  "events_queued": 1,
  "object": "replay"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use), [`endpoint_disabled`](errors.md#endpoint_disabled) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="rotate_webhook_endpoint_secret"></a>

### Rotate an endpoint's signing secret

`POST /webhook_endpoints/{endpoint_id}/rotate_secret` · `rotate_webhook_endpoint_secret` · `webhooks:write`

Gives the endpoint a new signing secret and answers the endpoint with it. Until the old secret expires, each delivery carries two signatures, one per secret, so a receiver can switch without a gap. `expire_previous_in` sets that overlap in seconds. It defaults to 86,400, which is 24 hours, and goes up to 604,800, which is 7 days. Send 0 after a leak to stop the old secret at once. Only the credential that made the endpoint can rotate it, else 403 `not_endpoint_owner`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [RotateSecretInput](schemas.md#rotatesecretinput)

<details>
<summary>Request examples</summary>

**Rotate and keep the old secret signing for an hour**

```json
{
  "expire_previous_in": 3600
}
```

**Rotate after a leak and stop the old secret at once**

```json
{
  "expire_previous_in": 0
}
```

</details>

**200** · [WebhookEndpointWithSecret](schemas.md#webhookendpointwithsecret)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>200 response example</summary>

```json
{
  "api_version": "v1",
  "created_at": "2026-11-12T14:05:00.000Z",
  "description": "CRM sync, EU team",
  "disabled_reason": null,
  "enabled": true,
  "event_types": [
    "booking.created",
    "booking.cancelled"
  ],
  "failing_since": null,
  "filters": {
    "calendar_ids": [],
    "changed_by": "any",
    "form_ids": []
  },
  "id": "whe_00000000000000000000000001",
  "object": "webhook_endpoint",
  "owner": {
    "api_key_id": "key_00000000000000000000000001",
    "app": null,
    "type": "api_key"
  },
  "secret": "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  "updated_at": "2026-11-12T14:05:00.000Z",
  "url": "https://hooks.example.com/calvana"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

<a id="send_test_event"></a>

### Send a test event

`POST /webhook_endpoints/{endpoint_id}/test` · `send_test_event` · `webhooks:write`

Sends a made-up event of the `type` named to the endpoint now, marked `test: true`, and answers 202 with the delivery. Poll the delivery to see how it went. A test event isn't in the event log. An endpoint that is off answers 409 `endpoint_disabled`. Only the credential that made the endpoint can test it, else 403 `not_endpoint_owner`. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `endpoint_id` | path | Yes | string | The webhook endpoint's ID. It starts `whe_`, as in `whe_01jehbgq8wfr2bda9zfm62x2t5`. A malformed ID, or one from another workspace, answers 404 `resource_not_found`. |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [SendTestEventInput](schemas.md#sendtesteventinput)

<details>
<summary>Request examples</summary>

**Send a made-up booking.created event**

```json
{
  "type": "booking.created"
}
```

</details>

**202** · [WebhookDelivery](schemas.md#webhookdelivery)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>202 response example</summary>

```json
{
  "attempt_count": 0,
  "created_at": "2026-11-12T14:05:00.000Z",
  "endpoint_id": "whe_00000000000000000000000001",
  "event_id": null,
  "event_type": "booking.created",
  "id": "whd_00000000000000000000000001",
  "last_error": "",
  "last_response_status": null,
  "next_attempt_at": "2026-11-12T14:05:00.000Z",
  "object": "webhook_delivery",
  "status": "pending"
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`insufficient_scope`](errors.md#insufficient_scope), [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed), [`not_endpoint_owner`](errors.md#not_endpoint_owner) |
| 404 | [`resource_not_found`](errors.md#resource_not_found) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use), [`endpoint_disabled`](errors.md#endpoint_disabled) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Feedback

Tell the Calvana team about something missing, confusing, failing or slow in the API or the MCP server. Any credential can send it.

<a id="send_feedback"></a>

### Send feedback

`POST /feedback` · `send_feedback` · Any key

Tells the Calvana team about something missing, confusing, failing or slow in the API or the MCP server, and answers the stored feedback with 201. The team reads every message. It is kept with the workspace, the member who made the key or connected the assistant, and the key's or assistant's name. `text` is trimmed and holds 1 to 3,000 characters.

It needs no scope, so any key can call it. Beside `api_write`, a key sends at most 10 an hour and a workspace 50 a day. It records no event.

| Parameter | In | Required | Type and constraints | Description |
| --- | --- | --- | --- | --- |
| `Idempotency-Key` | header | No | string<br>min length `1`<br>max length `255`<br>pattern `^[\x20-\x7e]{1,255}$` | A unique string you choose per change, such as a UUID, so a retry can't run it twice. The same key and request answer the first response again for 24 hours, marked `Idempotent-Replayed: true`. The same key with another request answers 422 `idempotency_key_reused`, and one still running answers 409 `idempotency_key_in_use`. Printable ASCII, 1 to 255 characters.<br>Example `5d1f6a52-3c1e-4e1a-9a4b-2f0e8c7d9b13` |

**Required JSON body** · [SendFeedbackInput](schemas.md#sendfeedbackinput)

<details>
<summary>Request examples</summary>

**Tell the Calvana team about something missing**

```json
{
  "text": "There's no way to list bookings by host. We fetch the whole week and filter it ourselves."
}
```

</details>

**201** · [Feedback](schemas.md#feedback)

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`, `Idempotent-Replayed`.

<details>
<summary>201 response example</summary>

```json
{
  "created_at": "2026-11-12T14:05:00.000Z",
  "id": "fbk_00000000000000000000000001",
  "object": "feedback",
  "text": "There's no way to list bookings by host. We fetch the whole week and filter it ourselves."
}
```

</details>

| HTTP | Problem codes |
| --- | --- |
| 400 | [`invalid_request`](errors.md#invalid_request), [`invalid_json`](errors.md#invalid_json), [`unknown_parameter`](errors.md#unknown_parameter) |
| 401 | [`missing_credentials`](errors.md#missing_credentials), [`invalid_credentials`](errors.md#invalid_credentials) |
| 403 | [`ip_not_allowed`](errors.md#ip_not_allowed), [`browser_not_allowed`](errors.md#browser_not_allowed) |
| 409 | [`idempotency_key_in_use`](errors.md#idempotency_key_in_use) |
| 413 | [`payload_too_large`](errors.md#payload_too_large) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 415 | [`unsupported_media_type`](errors.md#unsupported_media_type) |
| 422 | [`idempotency_key_reused`](errors.md#idempotency_key_reused) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`request_timeout`](errors.md#request_timeout), [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)

## Meta

This OpenAPI document, which takes no credential.

<a id="get_openapi"></a>

### Get this OpenAPI document

`GET /openapi.json` · `get_openapi` · Public

Returns this OpenAPI 3.1 document, the contract of /v1. It takes no credential, answers browsers with `Access-Control-Allow-Origin: *`, and lets caches keep it 5 minutes. Requests count per IP address, 60 a minute, and any query parameter answers 400 `unknown_parameter`.

**200** · object

Headers include `X-Request-Id`, `RateLimit`, `RateLimit-Policy`.

| HTTP | Problem codes |
| --- | --- |
| 400 | [`unknown_parameter`](errors.md#unknown_parameter) |
| 414 | [`uri_too_long`](errors.md#uri_too_long) |
| 429 | [`rate_limited`](errors.md#rate_limited) |
| 500 | [`internal_error`](errors.md#internal_error) |
| 503 | [`unavailable`](errors.md#unavailable) |

[Operation index](#operation-index)
