# Errors

[Calvana index](../index.md) · [Calvana documentation](https://app.calvana.com/docs/api/errors) · Updated November 19, 2026 · Saved 2026-12-20

Every error has the same shape and a stable code to branch on. This page lists each code the API can answer, what it means, and what to do about it.

[The problem document](#problem) · [400 Bad request](#bad-request) · [401 Unauthorized and 403 Forbidden](#credentials) · [404 Not found and 405 Method not allowed](#not-found) · [409 Conflict](#conflicts) · [410 Gone, 413, 414 and 415](#request-shape) · [422 Unprocessable](#unprocessable) · [429 and 5xx](#server) · [What to retry](#retrying)

<a id="problem"></a>

## The problem document

Every error answers with an RFC 9457 problem document, sent as `application/problem+json`:

**An error**

```http
HTTP/1.1 409 Conflict
Content-Type: application/problem+json
X-Request-Id: 6f1c2a9e-3b0d-4c51-9e2f-7d8a1b2c3d4e

{
  "type": "https://calvana.com/docs/api/errors#slot_unavailable",
  "title": "Slot unavailable",
  "status": 409,
  "code": "slot_unavailable",
  "detail": "No host on Sales Call can take 12 Nov 2026 16:00 UTC.",
  "request_id": "6f1c2a9e-3b0d-4c51-9e2f-7d8a1b2c3d4e",
  "errors": []
}
```

| Field | Meaning |
| --- | --- |
| `type` | A link to this page at the code's row. Stable. |
| `title` | A short summary of the code. Stable. |
| `status` | The HTTP status again. |
| `code` | The reason, for your code to branch on. Stable. |
| `detail` | What went wrong this time, for a person. Its wording can change, so never parse it. |
| `request_id` | The same value as the `X-Request-Id` header. Quote it when you ask us about a request. |
| `errors` | Field problems on a 400 or 422, otherwise empty. Each has a JSON Pointer into the body, or the name of a query parameter. |

**Field problems**

```text
"errors": [
  { "pointer": "/answers/2/value", "code": "missing", "detail": "Field required" },
  { "parameter": "start_after", "code": "timezone_aware", "detail": "Input should have timezone info" }
]
```

Branch on the status first, then on `code`. New codes can appear under a status that already exists, so handle a code you don't know as its status.

<a id="bad-request"></a>

## 400 Bad request

| Code | Status | What to do |
| --- | --- | --- |
| <a id="invalid_request"></a>`invalid_request`<br>Invalid request | 400 | The body or query failed validation. `errors` lists each problem. Fix those fields and send again. |
| <a id="invalid_json"></a>`invalid_json`<br>Invalid JSON | 400 | The body isn't valid JSON. Check the encoding and quoting of what you send. |
| <a id="unknown_parameter"></a>`unknown_parameter`<br>Unknown parameter | 400 | A body field or query parameter v1 doesn't know, often a typo. `errors` names it. Correct or remove it. |
| <a id="invalid_cursor"></a>`invalid_cursor`<br>Invalid cursor | 400 | The cursor was changed, or sent with other filters, another sort, another list or another workspace than the page it came from. Start again from the first page. |

<a id="credentials"></a>

## 401 Unauthorized and 403 Forbidden

| Code | Status | What to do |
| --- | --- | --- |
| <a id="missing_credentials"></a>`missing_credentials`<br>Missing credentials | 401 | No `Authorization` header. Send `Authorization: Bearer <key>`. |
| <a id="invalid_credentials"></a>`invalid_credentials`<br>Invalid credentials | 401 | The key is unknown, revoked, expired or past its roll overlap. Check that you copied all of it, or make a new one on Settings > Developers. |
| <a id="insufficient_scope"></a>`insufficient_scope`<br>Insufficient scope | 403 | The credential lacks the scope `detail` and `WWW-Authenticate` name. For a key, add the scope on Settings > Developers. For an AI assistant's tool call, the member connects the assistant again and approves that scope, and their role must allow it. A member whose role changed loses, at once, every scope the new role doesn't allow. |
| <a id="ip_not_allowed"></a>`ip_not_allowed`<br>IP address not allowed | 403 | The key's IP allowlist doesn't hold this address. Call from an allowed address, or add this one. |
| <a id="browser_not_allowed"></a>`browser_not_allowed`<br>Browser requests not allowed | 403 | The request carried an `Origin` header, so it came from a browser. Call /v1 from your server and keep the key there. |
| <a id="not_endpoint_owner"></a>`not_endpoint_owner`<br>Not the endpoint's owner | 403 | Only the key that made a webhook endpoint may change, delete, test or replay it, rotate its secret or retry its deliveries through the API. No credential may do so for an endpoint made on Settings > Developers. Use the credential that made it. On Settings > Developers an Owner or Admin can turn any endpoint off or on. |
| <a id="insecure_transport"></a>`insecure_transport`<br>HTTPS required | 403 | The request used plain HTTP. Call `https://api.calvana.com/v1`, and roll the key, which crossed the network unencrypted. `request_id` is `null`, because the load balancer answers before Calvana sees the request. |

<a id="not-found"></a>

## 404 Not found and 405 Method not allowed

| Code | Status | What to do |
| --- | --- | --- |
| <a id="resource_not_found"></a>`resource_not_found`<br>Resource not found | 404 | No such object in this workspace, or an ID with the wrong prefix. An object in another workspace is always 404. Check the ID and its prefix. For an ID you stored, treat it as deleted. |
| <a id="route_not_found"></a>`route_not_found`<br>Route not found | 404 | No such endpoint. Check the path against the reference, and drop any trailing slash. |
| <a id="method_not_allowed"></a>`method_not_allowed`<br>Method not allowed | 405 | The path has no such method. Use a method the `Allow` header lists. The reference lists the methods each path takes. |

<a id="conflicts"></a>

## 409 Conflict

| Code | Status | What to do |
| --- | --- | --- |
| <a id="booking_cancelled"></a>`booking_cancelled`<br>Booking cancelled | 409 | The booking is cancelled, so it can't change. Read it again to see where it stands. |
| <a id="call_already_started"></a>`call_already_started`<br>Call already started | 409 | The call's start time has passed, so it can't move to another time or host, and once the host or the prospect came to it, it can't be cancelled. Leave it as it is. |
| <a id="outcome_already_recorded"></a>`outcome_already_recorded`<br>Outcome already recorded | 409 | The call already has an outcome, so it can't be cancelled, moved or given another host. Read the booking's `outcome` to see what was recorded. |
| <a id="slot_unavailable"></a>`slot_unavailable`<br>Slot unavailable | 409 | No host can take that time now. Read the calendar's availability again, pick another time and send it with a new `Idempotency-Key`: the first key replays this answer. |
| <a id="host_not_pickable"></a>`host_not_pickable`<br>Host not pickable | 409 | The host lacks an integration the workspace requires, or isn't on the calendar. Pick another host, or have them connect what's missing. |
| <a id="prospect_email_taken"></a>`prospect_email_taken`<br>Prospect email taken | 409 | Another prospect in the workspace has that email. Find them with `GET /v1/prospects?email=`. |
| <a id="booking_changed"></a>`booking_changed`<br>Booking changed | 409 | The booking moved or changed host while your request ran. Read it again, then decide whether to resend, with a new `Idempotency-Key`: the first key replays this answer. |
| <a id="prospect_already_booked"></a>`prospect_already_booked`<br>Prospect already booked | 409 | The prospect has an upcoming call on this calendar, and your team booked it and didn't mark it free, or the calendar takes one live call per prospect. Reschedule that booking instead. |
| <a id="reschedule_credits_used_up"></a>`reschedule_credits_used_up`<br>Reschedule credits used up | 409 | The prospect has used the reschedule credits this calendar allows, and booking them on it again counts as one more. Raise or turn off the calendar's reschedule credits in the app, then send again with a new `Idempotency-Key`. |
| <a id="conflict"></a>`conflict`<br>Conflict | 409 | The object's state refuses the change for a reason with no code of its own. `detail` says which. Read the object again before you retry, with a new `Idempotency-Key`: the first key replays this answer. |
| <a id="booking_account_missing"></a>`booking_account_missing`<br>Team booking account missing | 409 | The workspace's team booking account isn't connected, so its live calls can't move. Ask an Owner or Admin to reconnect it on the Integrations page. Then resend with a new `Idempotency-Key`: the first key replays this answer. |
| <a id="already_member"></a>`already_member`<br>Already a member | 409 | The address belongs to an active member of the workspace. Find them with `GET /v1/members`. |
| <a id="already_invited"></a>`already_invited`<br>Already invited | 409 | An invite to the address is still waiting. Find it with `GET /v1/invites`, and revoke it with `DELETE /v1/invites/{id}` before you send a new one. |
| <a id="member_is_owner"></a>`member_is_owner`<br>Member is an Owner | 409 | Owners can't be deactivated. Change their role on Settings > Team first, then send the request again. |
| <a id="member_inactive"></a>`member_inactive`<br>Member inactive | 409 | The member was already offboarded, so they can't be deactivated or host a calendar. Send `POST /v1/invites` to bring them back as a new member. |
| <a id="bookings_need_host"></a>`bookings_need_host`<br>Bookings need a host | 409 | Nobody routing could pick can take some of the member's upcoming bookings, and `errors` lists them. Add a host for each to `booking_assignments`, or cancel them, then send again with a new `Idempotency-Key`. |
| <a id="host_held_by_team"></a>`host_held_by_team`<br>Host held by a team | 409 | The member hosts the calendar through a team the calendar is shared with. Move them out of that team in the app, or take the team off the calendar. |
| <a id="idempotency_key_in_use"></a>`idempotency_key_in_use`<br>Idempotency key in use | 409 | A request with the same `Idempotency-Key` is still running. Retry after a second with the same key. |
| <a id="endpoint_limit_reached"></a>`endpoint_limit_reached`<br>Endpoint limit reached | 409 | The workspace has 20 enabled webhook endpoints, or 200 made by Zapier keys. Delete or disable one first. |
| <a id="endpoint_owner_revoked"></a>`endpoint_owner_revoked`<br>Endpoint owner revoked | 409 | Turning the endpoint back on is refused because the key that owned it was revoked. An Owner can turn it back on from Settings > Developers, which makes the workspace its owner. Ask one to, or create a new endpoint with your own credential. |
| <a id="endpoint_disabled"></a>`endpoint_disabled`<br>Endpoint disabled | 409 | The endpoint is off, so the test event, replay or retry would send nothing, and none is queued. Turn the endpoint back on first. |

<a id="request-shape"></a>

## 410 Gone, 413, 414 and 415

| Code | Status | What to do |
| --- | --- | --- |
| <a id="version_retired"></a>`version_retired`<br>Version retired | 410 | This major version is past its sunset date. Move to the version the changelog names. |
| <a id="payload_too_large"></a>`payload_too_large`<br>Payload too large | 413 | The body is over 1 MB. Send less in one request. |
| <a id="uri_too_long"></a>`uri_too_long`<br>URI too long | 414 | The URL is over 8,000 bytes. Send fewer or shorter query values, and page through a long list. |
| <a id="unsupported_media_type"></a>`unsupported_media_type`<br>Unsupported media type | 415 | The body isn't JSON. Send it with `Content-Type: application/json`. |

<a id="unprocessable"></a>

## 422 Unprocessable

| Code | Status | What to do |
| --- | --- | --- |
| <a id="idempotency_key_reused"></a>`idempotency_key_reused`<br>Idempotency key reused | 422 | The key was used for a different request. Use a new key for each operation. |
| <a id="event_type_not_allowed"></a>`event_type_not_allowed`<br>Event type not allowed | 422 | The endpoint asks for an event type whose object the credential can't read. `detail` names the type and the scope it needs. Add that scope to the key, or ask for fewer types. `*` asks for every type the credential can read. |
| <a id="endpoint_url_refused"></a>`endpoint_url_refused`<br>Endpoint URL refused | 422 | The URL isn't HTTPS, uses a port other than 443 or 1024 to 65535, or points at a private address or a Calvana host. `detail` says which. Use an `https://` URL on an allowed port whose host resolves to a public address. |
| <a id="form_not_live"></a>`form_not_live`<br>Form not live | 422 | The form isn't live, or it is a standalone form, which books nothing. Send a routing form whose `live` is true. `GET /v1/forms?kind=routing` lists the routing forms. |
| <a id="disqualified"></a>`disqualified`<br>Disqualified | 422 | The answers disqualify the prospect, as the form would on the booking page. Treat the prospect as not qualified: the same answers get the same refusal. |
| <a id="routed_elsewhere"></a>`routed_elsewhere`<br>Routed elsewhere | 422 | The answers route to another calendar than the `calendar_id` you sent. Route the answers first, then book the calendar they reach. |
| <a id="blocked_by_spam_gate"></a>`blocked_by_spam_gate`<br>Blocked by spam gate | 422 | The workspace's block rules refused the prospect by email, phone, keyword, IP address or country. An email, phone or keyword rule also keeps a blocked submission and marks the prospect spam. If the prospect is genuine, change the Anti-spam & blocking rules in the app, then send again with a new `Idempotency-Key`. |
| <a id="outside_booking_window"></a>`outside_booking_window`<br>Outside booking window | 422 | The time is further ahead than the calendar takes calls. Pick a time from its availability. |
| <a id="member_not_allowed"></a>`member_not_allowed`<br>Member not allowed | 422 | The person's other Calvana workspaces rule out this role. Pick another role, or ask Calvana support to look at the account. |
| <a id="member_takes_no_calls"></a>`member_takes_no_calls`<br>Member takes no calls | 422 | Managers, Calendar Operators and Viewers take no calls, and nor does an Owner or Admin who is in another workspace too. Pick a closer or setter, or leave `calendar_ids` out of the invite. |
| <a id="unprocessable_content"></a>`unprocessable_content`<br>Unprocessable content | 422 | The request is well formed, but a product rule with no code of its own refused it. `detail` says which. Change the request before you send it again. |

<a id="server"></a>

## 429 and 5xx

| Code | Status | What to do |
| --- | --- | --- |
| <a id="rate_limited"></a>`rate_limited`<br>Rate limited | 429 | Over a rate limit. Wait the seconds in `Retry-After`, then send again. |
| <a id="internal_error"></a>`internal_error`<br>Internal error | 500 | A bug on our side. Retry once with the same `Idempotency-Key`, and quote `request_id` if it keeps failing. |
| <a id="upstream_failure"></a>`upstream_failure`<br>Upstream failure | 502 | Zoom, Google or another provider failed before anything was saved. Retry with the same key. |
| <a id="request_timeout"></a>`request_timeout`<br>Request timeout | 503 | A database query ran past its 5 second limit. Retry with backoff, and narrow the filters if it repeats. |
| <a id="unavailable"></a>`unavailable`<br>Unavailable | 503 | Calvana is overloaded or in maintenance, or another change got in the way and nothing was saved. Retry with backoff and the same key. |

<a id="retrying"></a>

## What to retry

| Answer | Retry |
| --- | --- |
| `409 idempotency_key_in_use` | After a second, with the same Idempotency-Key |
| `429 rate_limited` | After the seconds in `Retry-After` |
| 429 with no body | After 5 minutes. The edge refused the request before Calvana saw it. |
| `500 internal_error` | Once, with the same Idempotency-Key |
| `502 upstream_failure` | Yes, with the same Idempotency-Key. Nothing was saved. |
| `503` | With backoff, waiting 1, 2, 4 and 8 seconds and doubling up to a minute between tries. |
| Any other 4xx | No. The same request gets the same answer, so fix it first. |

A `POST` retried with the Idempotency-Key it first carried never runs twice, so always retry a write with its original key.
