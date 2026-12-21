import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CalvanaError, CalvanaResponseTooLarge, calvanaRequest } from "./client";

const KEY = "test_key";
const fetchStub = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchStub.mockReset();
  vi.stubGlobal("fetch", fetchStub);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("calvanaRequest", () => {
  it("uses a fixed v1 origin, encodes query values, and returns direct JSON", async () => {
    const data = { object: "list", data: [{ id: "mem_example" }], has_more: false };
    fetchStub.mockResolvedValueOnce(Response.json(data));

    const result = await calvanaRequest(KEY, "/members", {
      query: { email: "a+b@example.com", limit: 0, active: false, cursor: undefined },
    });

    expect(result).toEqual(data);
    const [target, request] = fetchStub.mock.calls[0];
    const url = new URL(String(target));
    expect(url.origin + url.pathname).toBe("https://api.calvana.com/v1/members");
    expect(Array.from(url.searchParams.entries())).toEqual([
      ["email", "a+b@example.com"],
      ["limit", "0"],
      ["active", "false"],
    ]);
    expect(request).toMatchObject({ method: "GET", redirect: "error" });
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(request?.headers).get("Authorization")).toBe(`Bearer ${KEY}`);
  });

  it("preserves repeated query filters", async () => {
    fetchStub.mockResolvedValueOnce(Response.json({}));
    const query = new URLSearchParams([
      ["calendar_ids", "cal_a"],
      ["calendar_ids", "cal_b"],
    ]);

    await calvanaRequest(KEY, "/analytics/summary", { query });

    const url = new URL(String(fetchStub.mock.calls[0][0]));
    expect(url.searchParams.getAll("calendar_ids")).toEqual(["cal_a", "cal_b"]);
  });

  it("sends JSON with the original idempotency key and returns null for a 204", async () => {
    const booking = { id: "bkg_example" };
    fetchStub.mockResolvedValueOnce(Response.json(booking, { status: 201 }));
    fetchStub.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const body = { calendar_id: "cal_example", prospect_id: "prp_example" };

    await expect(
      calvanaRequest(KEY, "/bookings", {
        method: "POST",
        body,
        idempotencyKey: "command-id",
      }),
    ).resolves.toEqual(booking);
    await expect(
      calvanaRequest(KEY, "/webhook_endpoints/whe_example", {
        method: "DELETE",
      }),
    ).resolves.toBeNull();

    const request = fetchStub.mock.calls[0][1];
    expect(request).toMatchObject({ method: "POST", body: JSON.stringify(body) });
    const headers = new Headers(request?.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Idempotency-Key")).toBe("command-id");
  });

  it.each([
    "https://wrong.example/bookings",
    "//wrong.example/bookings",
    "/../bookings",
    "/forms/./bookings",
    "/bookings/%2e%2e",
    "/bookings%2fother",
    "/bookings\\other",
    "/bookings?secret=private",
    "/bookings#private",
    "/bookings\n",
    "/bookings/",
  ])("rejects unsafe paths before sending a request (%j)", async (path) => {
    await expect(calvanaRequest(KEY, path)).rejects.toMatchObject({
      status: 0,
      code: "invalid_request",
    });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("does not retry rejected requests or expose response details", async () => {
    const personalDetail = "person@example.com";
    fetchStub.mockResolvedValueOnce(
      Response.json(
        {
          code: "slot_unavailable",
          detail: `Request for ${personalDetail} authenticated with ${KEY}`,
          status: 200,
        },
        { status: 409 },
      ),
    );

    const error = await calvanaRequest(KEY, "/bookings/example/cancel", {
      method: "POST",
      idempotencyKey: "command-1",
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(CalvanaError);
    expect(error).toMatchObject({ status: 409, code: "slot_unavailable" });
    expect(String(error) + JSON.stringify(error)).not.toContain(personalDetail);
    expect(String(error) + JSON.stringify(error)).not.toContain(KEY);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("redacts unknown provider codes and network errors", async () => {
    fetchStub.mockResolvedValueOnce(Response.json({ code: KEY }, { status: 403 }));
    fetchStub.mockRejectedValueOnce(new Error(`HTTP error containing ${KEY}`));

    const httpError = await calvanaRequest(KEY, "/workspace").catch((error: unknown) => error);
    const networkError = await calvanaRequest(KEY, "/workspace").catch((error: unknown) => error);

    expect(httpError).toMatchObject({ status: 403, code: "http_error" });
    expect(networkError).toMatchObject({ status: 0, code: "network_error" });
    for (const error of [httpError, networkError]) {
      expect(String(error) + JSON.stringify(error)).not.toContain(KEY);
    }
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("classifies a request that exceeds its timeout without retrying", async () => {
    const signal = AbortSignal.abort();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    fetchStub.mockRejectedValueOnce(signal.reason);

    await expect(calvanaRequest(KEY, "/workspace")).rejects.toMatchObject({
      status: 0,
      code: "request_timeout",
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(8_000);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid idempotency key without exposing it", async () => {
    const error = await calvanaRequest(KEY, "/bookings", {
      method: "POST",
      body: {},
      idempotencyKey: `command\n${KEY}`,
    }).catch((error: unknown) => error);

    expect(error).toMatchObject({ status: 0, code: "invalid_request" });
    expect(String(error) + JSON.stringify(error)).not.toContain(KEY);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("keeps the Retry-After on a bare 429", async () => {
    fetchStub.mockResolvedValueOnce(
      new Response(null, {
        status: 429,
        headers: { "Retry-After": "300" },
      }),
    );

    await expect(calvanaRequest(KEY, "/workspace")).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterMs: 300_000,
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("reads the Retry-After date on an outage", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 20));
    fetchStub.mockResolvedValueOnce(
      new Response(null, {
        status: 503,
        headers: { "Retry-After": "Sun, 20 Dec 2026 00:00:02 GMT" },
      }),
    );

    await expect(calvanaRequest(KEY, "/workspace")).rejects.toMatchObject({
      status: 503,
      retryAfterMs: 2_000,
    });
  });

  it("observes numeric rate limits without treating observer failures as provider failures", async () => {
    fetchStub.mockResolvedValueOnce(
      Response.json(
        { id: "bkg_example" },
        {
          status: 201,
          headers: { RateLimit: '"api_book_minute";r=2;t=37' },
        },
      ),
    );
    const onRateLimit = vi.fn().mockRejectedValue(new Error("Observer unavailable"));

    await expect(
      calvanaRequest(KEY, "/bookings", {
        method: "POST",
        body: {},
        idempotencyKey: "command-1",
        onRateLimit,
      }),
    ).resolves.toEqual({ id: "bkg_example" });
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith({ remaining: 2, resetAfterMs: 37_000 });
  });

  it.each([undefined, 256])("rejects invalid success JSON with a safe error at limit %s", async (maxResponseBytes) => {
    fetchStub.mockResolvedValueOnce(new Response(`HTML containing ${KEY}`));
    const error = await calvanaRequest(KEY, "/workspace", { maxResponseBytes }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(CalvanaError);
    expect(error).not.toBeInstanceOf(CalvanaResponseTooLarge);
    expect(error).toMatchObject({ status: 200, code: "invalid_response" });
    expect(String(error)).not.toContain(KEY);
  });

  it("decodes split UTF-8 at the exact byte limit without sending the option to Calvana", async () => {
    const payload = { name: "José" };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const split = bytes.indexOf(0xc3) + 1;
    fetchStub.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    })));

    await expect(calvanaRequest(KEY, "/forms/form_example", { maxResponseBytes: bytes.byteLength }))
      .resolves.toEqual(payload);

    const [target, request] = fetchStub.mock.calls[0];
    expect(target).toBe("https://api.calvana.com/v1/forms/form_example");
    expect(request?.method).toBe("GET");
    expect(request).not.toHaveProperty("maxResponseBytes");
    expect(new Headers(request?.headers).has("Max-Response-Bytes")).toBe(false);
  });

  it.each([
    { status: 200, code: "invalid_response", retryAfterMs: undefined },
    { status: 403, code: "http_error", retryAfterMs: undefined },
    { status: 429, code: "rate_limited", retryAfterMs: 12_000 },
  ])("cancels an oversized HTTP $status body and observes its rate limit", async ({ status, code, retryAfterMs }) => {
    const privateDetail = "José@example.com";
    const bytes = new TextEncoder().encode(JSON.stringify({ code: "insufficient_scope", detail: privateDetail }));
    const readyChunks = [bytes.subarray(0, 8), bytes.subarray(8)];
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      const chunk = readyChunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    });
    const cancel = vi.fn().mockRejectedValue(new Error(privateDetail));
    const headers = new Headers({ RateLimit: '"api_read_minute";r=0;t=9' });
    if (retryAfterMs) headers.set("Retry-After", "12");
    fetchStub.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ pull, cancel }, {
      highWaterMark: 0,
    }), { status, headers }));

    const onRateLimit = vi.fn();
    const error = await calvanaRequest(KEY, "/workspace", {
      maxResponseBytes: bytes.byteLength - 1,
      onRateLimit,
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(CalvanaError);
    expect(error instanceof CalvanaResponseTooLarge).toBe(status === 200);
    expect(error).toMatchObject({ status, code, retryAfterMs });
    expect(String(error) + JSON.stringify(error)).not.toContain(privateDetail);
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith({ remaining: 0, resetAfterMs: 9_000 });
    expect(pull).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("classifies an oversized success body as a timeout when the request has aborted", async () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    fetchStub.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        timeout.abort();
        controller.enqueue(new TextEncoder().encode("{}"));
      },
    }, { highWaterMark: 0 })));

    await expect(calvanaRequest(KEY, "/workspace", { maxResponseBytes: 1 })).rejects.toMatchObject({
      status: 0,
      code: "request_timeout",
    });
  });

  it("preserves scope denial for an in-bounds problem document", async () => {
    fetchStub.mockResolvedValueOnce(Response.json({ code: "insufficient_scope", detail: KEY }, {
      status: 403,
      headers: { RateLimit: '"api_read_minute";r=1;t=10' },
    }));

    const onRateLimit = vi.fn();
    const error = await calvanaRequest(KEY, "/workspace", { maxResponseBytes: 256, onRateLimit })
      .catch((error: unknown) => error);

    expect(error).toMatchObject({ status: 403, code: "insufficient_scope" });
    expect(String(error) + JSON.stringify(error)).not.toContain(KEY);
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith({ remaining: 1, resetAfterMs: 10_000 });
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
