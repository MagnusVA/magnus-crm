import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bookingHarness } from "../../tests/bookingHarness";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { seal } from "./api";

const DAY = "2026-12-19";
const NOW = Date.parse(`${DAY}T12:00:00Z`);
const WORKSPACE = "wsp_reporting";
const OTHER_WORKSPACE = "wsp_other";
const KEY = "fixture_reporting_key";
const OTHER_KEY = "fixture_other_key";
const FORM = "frm_strategy";
const CALENDAR = "cal_strategy";
const HOST = "mem_closer";
const { read } = api.calvana.analytics;
const fetchStub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const options = { panel: "options" };
const calls = {
  panel: "calls",
  startDate: DAY,
  endDate: DAY,
  timezone: "UTC",
  number: "on_calendar",
  filters: [{ dimension: "host", value: HOST }],
};
const mappings = { hosts: [], calendars: [], forms: [] };

beforeEach(() => {
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 4).toString("base64"));
  vi.stubGlobal("fetch", fetchStub.mockReset().mockRejectedValue(new Error("Unexpected provider request")));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function request(selection: object) {
  return { input: JSON.stringify(selection) };
}

function optionsResponse() {
  return Response.json({
    object: "analytics_options",
    timezone: "UTC",
    today: DAY,
    first_call_at: null,
    metrics: [],
    numbers: [],
    forms: [
      {
        form_id: FORM,
        name: "Strategy",
        calendars: [{ calendar_id: CALENDAR, name: "Sales", bookings: 2 }],
      },
    ],
    dimensions: [
      { dimension: "host", label: "Host", form_id: null, value_count: 1 },
      { dimension: "question:qst_contact", label: "Prospect contact details", form_id: FORM, value_count: 1 },
    ],
  });
}

async function fixture(analytics = true) {
  const { t, tenantId, admin, closer } = await bookingHarness({ transactionLimits: true });

  async function connect(tenantId: Id<"tenants">, workspaceId: string, token: string, enabled: boolean) {
    const scope = { tenantId, workspaceId };
    const key = await seal(scope, "key", token);
    return t.run(({ db }) =>
      db.insert("calvanaConnections", {
        ...scope,
        name: "Fixture",
        timezone: "UTC",
        key,
        secret: "unused",
        endpointId: `whe_${workspaceId}`,
        routeHash: workspaceId,
        generation: 1,
        connectedAt: NOW,
        verifiedAt: NOW,
        checkedAt: NOW,
        catalog: { members: [], calendars: [], forms: [] },
        mappings: { ...mappings, analytics: enabled },
      }),
    );
  }

  const connId = await connect(tenantId, WORKSPACE, KEY, analytics);
  const connectOther = async () => {
    const otherTenantId = await t.run(async ({ db }) => {
      const newTenantId = await db.insert("tenants", {
        companyName: "Other",
        contactEmail: "other@example.com",
        createdBy: "test",
        workosOrgId: "org_other",
        status: "active",
        inviteExpiresAt: NOW,
      });
      await db.insert("users", {
        tenantId: newTenantId,
        workosUserId: "user_other_admin",
        email: "other@example.com",
        role: "tenant_admin",
        isActive: true,
      });
      return newTenantId;
    });
    await connect(otherTenantId, OTHER_WORKSPACE, OTHER_KEY, true);
    return t.withIdentity({ subject: "user_other_admin", org_id: "org_other" });
  };

  return { t, admin, closer, connId, connectOther };
}

it("requires reports access and the caller’s own workspace opt-in", async () => {
  const { t, admin, closer, connId, connectOther } = await fixture(false);
  const otherAdmin = await connectOther();
  const mismatched = t.withIdentity({ subject: "user_admin", org_id: "org_other" });
  const query = request(options);

  await expect(t.action(read, query)).rejects.toThrow("Not authenticated");
  await expect(closer.action(read, query)).rejects.toThrow("Insufficient permissions");
  await expect(mismatched.action(read, query)).rejects.toThrow("Organization mismatch");
  await expect(admin.action(read, query)).rejects.toThrow("Enable workspace analytics");
  expect(fetchStub).not.toHaveBeenCalled();

  await t.run(({ db }) =>
    db.patch("calvanaConnections", connId, { mappings: { ...mappings, analytics: true } }),
  );
  fetchStub.mockResolvedValueOnce(optionsResponse()).mockResolvedValueOnce(optionsResponse());
  const expected = {
    panel: "options",
    timezone: "UTC",
    today: DAY,
    firstCallAt: null,
    metrics: [],
    numbers: [],
    forms: [
      { formId: FORM, name: "Strategy", calendars: [{ calendarId: CALENDAR, name: "Sales", bookings: 2 }] },
    ],
    dimensions: [{ dimension: "host", label: "Host", formId: null, valueCount: 1 }],
  };
  await expect(admin.action(read, query)).resolves.toEqual(expected);
  await expect(otherAdmin.action(read, query)).resolves.toEqual(expected);
  expect(
    fetchStub.mock.calls.map(([url, init]) => [
      url,
      init.method,
      new Headers(init.headers).get("Authorization"),
    ]),
  ).toEqual([
    ["https://api.calvana.com/v1/analytics/options", "GET", `Bearer ${KEY}`],
    ["https://api.calvana.com/v1/analytics/options", "GET", `Bearer ${OTHER_KEY}`],
  ]);
});

it("blocks workspace overrides and custom-question filters before fetching", async () => {
  const { admin } = await fixture();
  for (const selection of [
    { ...options, workspaceId: OTHER_WORKSPACE },
    { ...calls, filters: [{ dimension: "question:qst_contact", value: "private@example.com" }] },
    { panel: "values", dimension: "question:qst_contact" },
  ]) {
    await expect(admin.action(read, request(selection))).rejects.toThrow(
      "Choose a valid Calvana date range and filters",
    );
  }
  expect(fetchStub).not.toHaveBeenCalled();
});

it("returns only the display fields from a calls page", async () => {
  const { admin } = await fixture();
  const startAt = `${DAY}T15:00:00Z`;
  fetchStub.mockResolvedValueOnce(
    Response.json({
      object: "list",
      has_more: true,
      next_cursor: "cursor+/=",
      data: [
        {
          object: "analytics_call",
          start_at: startAt,
          host_name: "Example Host",
          grade: "A",
          state: "showed",
          earlier_moves: 1,
          call_minutes: 30,
          booking_id: "bkg_private",
          prospect_id: "pro_private",
          prospect_name: "Example Prospect",
          prospect_email: "private@example.com",
          cancel_reasons: ["Private note"],
          answers: [{ question_id: "qst_contact", value: "Private answer" }],
          guest_link: "https://example.com/private",
        },
      ],
    }),
  );

  await expect(admin.action(read, request(calls))).resolves.toEqual({
    panel: "calls",
    hasMore: true,
    nextCursor: "cursor+/=",
    rows: [
      { startAt, hostName: "Example Host", grade: "A", state: "showed", earlierMoves: 1, callMinutes: 30 },
    ],
  });
  expect(fetchStub).toHaveBeenCalledTimes(1);
  const [url, init] = fetchStub.mock.calls[0];
  expect(init.method).toBe("GET");
  expect(new URL(url).pathname).toBe("/v1/analytics/calls");
  expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
    timezone: "UTC",
    start_date: DAY,
    end_date: DAY,
    filters: `host:${HOST}`,
    number: "on_calendar",
  });
});

it.each([
  { change: "workspace binding", patch: { workspaceId: OTHER_WORKSPACE } },
  { change: "opt-in", patch: { mappings: { ...mappings, analytics: false } } },
])("discards an in-flight analytics response after $change changes", async ({ patch }) => {
  const { t, admin, connId } = await fixture();
  fetchStub.mockImplementationOnce(async () => {
    await t.run(({ db }) => db.patch("calvanaConnections", connId, patch));
    return optionsResponse();
  });

  await expect(admin.action(read, request(options))).rejects.toThrow("Report access changed");
  expect(fetchStub).toHaveBeenCalledTimes(1);
});
