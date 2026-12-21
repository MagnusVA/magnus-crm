import { timeoutSignal } from "../lib/timeoutSignal";

const BASE_URL = "https://api.calvana.com/v1";
const TIMEOUT_MS = 8_000;

// Keep error metadata safe to log. An unknown code still carries its HTTP status.
const ERROR_CODES = new Set([
  "already_invited",
  "already_member",
  "blocked_by_spam_gate",
  "booking_account_missing",
  "booking_cancelled",
  "booking_changed",
  "bookings_need_host",
  "browser_not_allowed",
  "call_already_started",
  "conflict",
  "disqualified",
  "endpoint_disabled",
  "endpoint_limit_reached",
  "endpoint_owner_revoked",
  "endpoint_url_refused",
  "event_type_not_allowed",
  "form_not_live",
  "host_held_by_team",
  "host_not_pickable",
  "idempotency_key_in_use",
  "idempotency_key_reused",
  "insecure_transport",
  "insufficient_scope",
  "internal_error",
  "invalid_credentials",
  "invalid_cursor",
  "invalid_json",
  "invalid_request",
  "invalid_response",
  "ip_not_allowed",
  "member_inactive",
  "member_is_owner",
  "member_not_allowed",
  "member_takes_no_calls",
  "method_not_allowed",
  "missing_credentials",
  "network_error",
  "not_endpoint_owner",
  "outcome_already_recorded",
  "outside_booking_window",
  "payload_too_large",
  "prospect_already_booked",
  "prospect_email_taken",
  "rate_limited",
  "request_timeout",
  "reschedule_credits_used_up",
  "resource_not_found",
  "route_not_found",
  "routed_elsewhere",
  "slot_unavailable",
  "unavailable",
  "unknown_parameter",
  "unprocessable_content",
  "unsupported_media_type",
  "upstream_failure",
  "uri_too_long",
  "version_retired",
]);

export class CalvanaError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;

  /** Status 0 means the request had no HTTP response. */
  constructor(status: number, code: string, retryAfterMs?: number) {
    const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0;
    const safeCode = ERROR_CODES.has(code) ? code : safeStatus === 429 ? "rate_limited" : "http_error";
    const reason = safeStatus ? `HTTP ${safeStatus}, ${safeCode}` : safeCode;
    super(`Calvana request failed (${reason})`);
    this.name = "CalvanaError";
    this.status = safeStatus;
    this.code = safeCode;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CalvanaResponseTooLarge extends CalvanaError {
  constructor(status: number) {
    super(status, "invalid_response");
  }
}

type RateLimit = { remaining: number; resetAfterMs: number };

type RequestOptions = {
  method?: "GET" | "POST" | "DELETE" | "PATCH";
  query?: URLSearchParams | Record<string, string | number | boolean | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  maxResponseBytes?: number;
  onRateLimit?: (limit: RateLimit) => void | Promise<void>;
};

function requestUrl(path: string, query: RequestOptions["query"]): string {
  if (
    !/^\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new CalvanaError(0, "invalid_request");
  }
  const url = new URL(BASE_URL + path);
  if (query instanceof URLSearchParams) {
    url.search = query.toString();
  } else if (query) {
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
  }
  return url.toString();
}

function retryDelay(headers: Headers): number | undefined {
  const value = headers.get("Retry-After");
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1_000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return Math.max(0, time - Date.now());
  }
}

async function observeRateLimit(headers: Headers, observe: RequestOptions["onRateLimit"]) {
  if (!observe) return;
  const match = headers.get("RateLimit")?.match(/^"[a-z0-9_]+";\s*r=(\d+);\s*t=(\d+)$/);
  if (!match) return;
  const remaining = Number(match[1]);
  const resetAfterMs = Number(match[2]) * 1_000;
  if (!Number.isSafeInteger(remaining) || !Number.isSafeInteger(resetAfterMs)) return;
  try {
    await observe({ remaining, resetAfterMs });
  } catch {
    // A failed observer must not turn a completed provider write into a retry.
  }
}

async function readBoundedJson(response: Response, remainingBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing Calvana response body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(json + decoder.decode());
      remainingBytes -= value.byteLength;
      if (remainingBytes < 0) throw new CalvanaResponseTooLarge(response.status);
      json += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    // A stalled or failed cancellation must not block handling the response.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Sends exactly one request to a v1 path, e.g. /bookings or /workspace. */
export async function calvanaRequest(
  key: string,
  path: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const { method = "GET", body, idempotencyKey, maxResponseBytes, onRateLimit } = options;
  const url = requestUrl(path, options.query);
  if (!key) throw new CalvanaError(0, "missing_credentials");
  if (!/^[!-~]+$/.test(key)) throw new CalvanaError(0, "invalid_credentials");
  if (body !== undefined && method === "GET") throw new CalvanaError(0, "invalid_request");
  if (maxResponseBytes !== undefined && (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 0)) {
    throw new CalvanaError(0, "invalid_request");
  }

  const headers = new Headers({
    Accept: "application/json, application/problem+json",
    Authorization: `Bearer ${key}`,
  });
  if (idempotencyKey !== undefined) {
    if (!/^[ -~]{1,255}$/.test(idempotencyKey) || idempotencyKey.trim() !== idempotencyKey) {
      throw new CalvanaError(0, "invalid_request");
    }
    headers.set("Idempotency-Key", idempotencyKey);
  }

  let jsonBody: string | undefined;
  if (body !== undefined) {
    try {
      jsonBody = JSON.stringify(body);
    } catch {
      throw new CalvanaError(0, "invalid_request");
    }
    if (jsonBody === undefined) throw new CalvanaError(0, "invalid_request");
    headers.set("Content-Type", "application/json");
  }

  const signal = timeoutSignal(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { method, headers, body: jsonBody, redirect: "error", signal });
  } catch {
    throw new CalvanaError(0, signal?.aborted ? "request_timeout" : "network_error");
  }

  let payload: unknown = null;
  let successBodyError: CalvanaError | undefined;
  if (response.status !== 204) {
    try {
      payload = maxResponseBytes === undefined
        ? await response.json()
        : await readBoundedJson(response, maxResponseBytes);
    } catch (error) {
      if (response.ok) {
        if (signal?.aborted) {
          successBodyError = new CalvanaError(0, "request_timeout");
        } else {
          successBodyError = error instanceof CalvanaResponseTooLarge
            ? error
            : new CalvanaError(response.status, "invalid_response");
        }
      }
    }
  }

  if (!successBodyError || maxResponseBytes !== undefined) {
    await observeRateLimit(response.headers, onRateLimit);
  }
  if (successBodyError) throw successBodyError;
  if (response.ok) return payload;

  const code = payload && typeof payload === "object" && "code" in payload ? payload.code : undefined;
  throw new CalvanaError(
    response.status,
    typeof code === "string" ? code : "http_error",
    retryDelay(response.headers),
  );
}
