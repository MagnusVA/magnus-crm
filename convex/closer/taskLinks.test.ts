import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guardDealIn, guardHarness } from "../../tests/dealGuardFixtures";
import { bookingPayload } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { Mappings } from "../calvana/schema";

const NOW = Date.parse("2026-12-14T15:00:00Z");
const otherHost = "https://api.calendly.com/users/other";
const calendlyUrl = "https://calendly.com/closer/call";
const returnUrl = "https://calvana.com/book/studio/return-blue";
const returnFormId = "frm_return_blue";
const unavailable = "The booking link changed or is no longer available.";
const { preview, copy } = api.closer.taskLinks;
const { select, pause, previewSwitch } = api.calvana.settings;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function fixture() {
  const h = await guardHarness();
  const { t, tenantId, programId, closerId, adminId } = h;
  const secondCloserId = await t.run(async ({ db }) => {
    const otherCloserId = await db.insert("users", {
      tenantId,
      workosUserId: "user_other_closer",
      calendlyUserUri: otherHost,
      email: "other-closer@example.com",
      role: "closer",
      isActive: true,
    });
    const otherTenantId = await db.insert("tenants", {
      companyName: "Other",
      contactEmail: "outsider@example.com",
      workosOrgId: "org_other",
      status: "active",
      inviteExpiresAt: NOW,
      createdBy: "test",
    });
    await db.insert("users", {
      tenantId: otherTenantId,
      workosUserId: "user_outsider",
      email: "outsider@example.com",
      role: "tenant_admin",
      isActive: true,
    });
    const otherProgramId = await db.insert("tenantPrograms", {
      tenantId,
      name: "Gold",
      normalizedName: "gold",
      createdByUserId: adminId,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const routes = [
      { formId: "frm_routing", calendarId: "cal_blue", purpose: "routing" },
      { formId: "frm_return_gold", calendarId: "cal_gold", purpose: "return" },
      { formId: "frm_return_other_closer", calendarId: "cal_other_closer", purpose: "return" },
      { formId: returnFormId, calendarId: "cal_blue", purpose: "return" },
    ] as const;
    const hosts = [
      { memberId: "mem_closer", userId: closerId },
      { memberId: "mem_other_closer", userId: otherCloserId },
    ];
    const calendars = [
      { calendarId: "cal_blue", programId },
      { calendarId: "cal_gold", programId: otherProgramId },
      { calendarId: "cal_other_closer", programId },
    ];
    const forms: Mappings["forms"] = routes.map(({ formId, purpose }) => ({
      formId,
      purpose,
      teamIds: [],
      shared: purpose === "routing",
    }));
    await db.insert("calvanaConnections", {
      tenantId,
      workspaceId: "wsp_test",
      name: "Studio",
      timezone: "UTC",
      key: "sealed",
      secret: "sealed",
      routeHash: "test-route",
      endpointId: "whe_test",
      generation: 1,
      connectedAt: NOW,
      checkedAt: NOW,
      verifiedAt: NOW,
      approvedAt: NOW,
      approvedBy: adminId,
      catalog: {
        members: hosts.map(({ memberId }) => ({
          id: memberId,
          name: memberId,
          email: `${memberId}@example.com`,
          active: true,
          takesCalls: true,
          pickable: true,
        })),
        calendars: calendars.map(({ calendarId }) => ({
          id: calendarId,
          name: calendarId,
          duration: 30,
          active: true,
          hosts: [calendarId === "cal_other_closer" ? "mem_other_closer" : "mem_closer"],
        })),
        forms: routes.map(({ formId, calendarId }) => ({
          id: formId,
          name: formId,
          live: true,
          calendars: [calendarId],
          updatedAt: new Date(NOW).toISOString(),
          questions: [],
          url:
            formId === returnFormId
              ? `${returnUrl}?layout=compact&UTM_SOURCE=old&utm_term=old&utm_content=old`
              : `https://calvana.com/book/studio/${formId}`,
        })),
      },
      mappings: { hosts, calendars, forms, analytics: false },
    });
    await db.insert("tenantCalendlyConnections", {
      tenantId,
      connectionStatus: "connected",
      calendlyRefreshToken: "fixture-refresh",
      lastWebhookVerifiedAt: Date.now(),
      calendlyWebhookSigningKey: "fixture-signing",
      calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
    });
    await db.insert("eventTypeConfigs", {
      tenantId,
      displayName: "Program",
      calendlyEventTypeUri: "https://api.calendly.com/event_types/program",
      bookingBaseUrl: calendlyUrl,
      calendlySchedulingUrl: calendlyUrl,
      calendlyOwnerUri: (await db.get("users", closerId))!.calendlyUserUri,
      calendlySyncStatus: "active",
      bookingProgramId: programId,
      bookingProgramMappingStatus: "mapped",
      createdAt: NOW,
    });
    return otherCloserId;
  });

  async function deal(status: "scheduled" | "no_show" | "payment_received", pending = false) {
    const { opportunityId, meetingId } = await guardDealIn(
      h,
      {
        label: status,
        status,
        source: "calendly",
        ...(pending ? { task: "scheduling_link" } : {}),
      },
      {
        meeting: status === "payment_received" ? "held" : status,
        fields: { firstBookingProgramId: programId, firstBookingProgramName: "Program" },
      },
    );
    if (!meetingId) throw new Error("Missing fixture meeting");
    return { opportunityId, meetingId };
  }

  async function removeReturnForm() {
    const conn = await t.run(({ db }) => db.query("calvanaConnections").unique());
    if (!conn?.mappings) throw new Error("Missing mapping fixture");
    const mappings = conn.mappings;
    await t.run(({ db }) => db.patch("calvanaConnections", conn._id, {
      mappings: { ...mappings, forms: mappings.forms.filter((form) => form.formId !== returnFormId) },
    }));
    return () => t.run(({ db }) => db.patch("calvanaConnections", conn._id, { mappings }));
  }

  return {
    ...h,
    secondCloserId,
    deal,
    removeReturnForm,
    switchToCalvana: () => h.admin.mutation(select, { provider: "calvana", expectedVersion: 0 }),
    otherCloser: t.withIdentity({ subject: "user_other_closer", org_id: "org_test" }),
    outsider: t.withIdentity({ subject: "user_outsider", org_id: "org_other" }),
  };
}

type Harness = Awaited<ReturnType<typeof fixture>>;

async function deliverBooking(h: Harness, payload: ReturnType<typeof bookingPayload>, tracking?: Record<string, string>) {
  const created_at = new Date(NOW + 5000).toISOString();
  const rawEventId = await h.t.mutation(internal.webhooks.calendlyMutations.persistRawEvent, {
    tenantId: h.tenantId,
    calendlyEventUri: payload.uri,
    eventType: "invitee.created",
    payload: JSON.stringify({ created_at, payload: { ...payload, created_at, tracking } }),
  });
  await h.t.mutation(internal.pipeline.processor.processRawEvent, { rawEventId: rawEventId! });
}

function expectCalvanaLink(
  value: string,
  opportunityId: Id<"opportunities">,
  medium: "follow_up" | "noshow_resched",
  reference: Id<"followUps"> | Id<"meetings">,
) {
  const url = new URL(value);
  expect(url.origin + url.pathname).toBe(returnUrl);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    layout: "compact",
    utm_source: "ptdom",
    utm_medium: medium,
    utm_campaign: opportunityId,
    utm_content: reference,
  });
}

const generates = [
  { role: "closer", kind: "follow_up", mutation: api.closer.followUpMutations.createSchedulingLinkFollowUp },
  { role: "admin", kind: "follow_up", mutation: api.admin.meetingActions.adminCreateFollowUp },
  { role: "closer", kind: "noshow_resched", mutation: api.closer.noShowActions.createNoShowRescheduleLink },
  { role: "admin", kind: "noshow_resched", mutation: api.admin.meetingActions.adminCreateRescheduleLink },
] as const;

describe("pending booking links", () => {
  it.each(generates)("issues $kind links on Calvana as $role", async ({ role, kind, mutation }) => {
    const h = await fixture();
    const version = await h.switchToCalvana();
    const noShow = kind === "noshow_resched";
    const args = await h.deal(noShow ? "no_show" : "scheduled");
    const { schedulingLinkUrl, followUpId } = await h[role].mutation(mutation, args);
    expectCalvanaLink(schedulingLinkUrl, args.opportunityId, kind, noShow ? args.meetingId : followUpId);
    expect(await h.t.run(({ db }) => db.get("followUps", followUpId))).toMatchObject({
      sourceMeetingId: args.meetingId,
      closerId: h.closerId,
      status: "pending",
      createdSource: role,
      schedulingLinkUrl,
      bookingProviderVersion: version,
      calvanaFormId: returnFormId,
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({
      url: schedulingLinkUrl,
      version,
    });
    await expect(h[role].mutation(copy, { followUpId, version })).resolves.toBe(schedulingLinkUrl);
  });

  it("keeps a disconnected tenant active but refuses new copies, including cached links", async () => {
    const h = await fixture();
    const args = await h.deal("no_show");
    const { followUpId } = await h.closer.mutation(api.closer.noShowActions.createNoShowRescheduleLink, args);
    await h.t.run(async ({ db }) => {
      const grant = await db
        .query("tenantCalendlyConnections")
        .withIndex("by_tenantId", (q) => q.eq("tenantId", h.tenantId))
        .unique();
      if (!grant) throw new Error("No Calendly grant");
      await db.patch("tenantCalendlyConnections", grant._id, { connectionStatus: "disconnected" });
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.closer.mutation(copy, { followUpId, version: 0 })).rejects.toThrow(unavailable);
    await expect(h.closer.query(api.closer.followUpQueries.getCloserTasks)).resolves.toMatchObject({
      schedulingLinks: [{ _id: followUpId, schedulingLinkUrl: null }],
    });
    const version = await h.switchToCalvana();
    await expect(h.closer.query(preview, { followUpId })).resolves.toMatchObject({ version });
    await h.removeReturnForm();
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.closer.mutation(copy, { followUpId, version })).rejects.toThrow(unavailable);
  });

  it("refreshes a pending Calendly no-show link across provider changes and pause", async () => {
    const h = await fixture();
    const args = await h.deal("no_show");
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.noShowActions.createNoShowRescheduleLink,
      args,
    );
    const linkArgs = { followUpId };
    const read = () =>
      h.t.run(async ({ db }) => ({
        task: await db.get("followUps", followUpId),
        deal: await db.get("opportunities", args.opportunityId),
        meeting: await db.get("meetings", args.meetingId),
      }));
    const before = await read();
    const list = () => h.closer.query(api.closer.followUpQueries.getCloserTasks);
    const detail = () => h.closer.query(api.closer.reminderDetail.getReminderDetail, linkArgs);
    const meetingDetail = () =>
      h.closer.query(api.closer.meetingDetail.getMeetingDetail, { meetingId: args.meetingId });
    expect(new URL(schedulingLinkUrl).searchParams.get("utm_term")).toBe(h.closerId);
    expect(await list()).toMatchObject({ schedulingLinks: [{ _id: followUpId, schedulingLinkUrl }] });
    await expect(h.closer.query(preview, linkArgs)).resolves.toEqual({ url: schedulingLinkUrl, version: 0 });

    const version = await h.switchToCalvana();
    const current = await h.closer.query(preview, linkArgs);
    if (!current) throw new Error("Calvana return link unavailable");
    expect(current.version).toBe(version);
    expectCalvanaLink(current.url, args.opportunityId, "noshow_resched", args.meetingId);
    expect((await detail())?.followUp.schedulingLinkUrl).toBe(current.url);
    expect((await meetingDetail())?.activeFollowUp?.schedulingLinkUrl).toBe(current.url);
    expect(await list()).toMatchObject({ schedulingLinks: [{ _id: followUpId, schedulingLinkUrl: null }] });
    await expect(h.closer.mutation(copy, { ...linkArgs, version: 0 })).rejects.toThrow(unavailable);
    expect(await read()).toEqual(before);
    await expect(h.closer.mutation(copy, { ...linkArgs, version })).resolves.toBe(current.url);
    const afterCopy = { ...before, task: { ...before.task, calvanaFormId: returnFormId } };
    expect(await read()).toEqual(afterCopy);

    const pausedVersion = await h.admin.mutation(pause, { paused: true, expectedVersion: version });
    await expect(h.closer.query(preview, linkArgs)).resolves.toBeNull();
    expect((await detail())?.followUp.schedulingLinkUrl).toBeUndefined();
    expect((await meetingDetail())?.activeFollowUp?.schedulingLinkUrl).toBeUndefined();
    await expect(h.closer.mutation(copy, { ...linkArgs, version: pausedVersion })).rejects.toThrow(
      unavailable,
    );

    const resumedVersion = await h.admin.mutation(pause, { paused: false, expectedVersion: pausedVersion });
    await expect(h.closer.mutation(copy, { ...linkArgs, version })).rejects.toThrow(unavailable);
    await expect(h.closer.mutation(copy, { ...linkArgs, version: resumedVersion })).resolves.toBe(
      current.url,
    );
    const calendlyVersion = await h.admin.mutation(select, {
      provider: "calendly",
      expectedVersion: resumedVersion,
    });
    await expect(h.closer.query(preview, linkArgs)).resolves.toEqual({
      url: schedulingLinkUrl,
      version: calendlyVersion,
    });
    await expect(h.closer.mutation(copy, { ...linkArgs, version: resumedVersion })).rejects.toThrow(
      unavailable,
    );
    await expect(h.admin.mutation(copy, { ...linkArgs, version: calendlyVersion })).resolves.toBe(
      schedulingLinkUrl,
    );
    expect(await read()).toEqual(afterCopy);
  });

  it("warns about a missing return form and keeps the original Calendly link after switching and resuming", async () => {
    const h = await fixture();
    const args = await h.deal("scheduled");
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp,
      args,
    );
    const restore = await h.removeReturnForm();
    const closerName = "Alex Rivera";
    await h.t.run(({ db }) => db.patch("users", h.closerId, { fullName: closerName }));

    const review = await h.admin.query(previewSwitch, { provider: "calvana" });
    expect(review.blocking).toEqual([]);
    expect(review.pending).toBe(0);
    expect(review.warnings).toEqual(expect.arrayContaining([expect.stringContaining(closerName)]));

    expect(review.warnings[0]).toContain("Use the saved Calendly link");
    const pausedVersion = await h.admin.mutation(pause, { paused: true, expectedVersion: 0 });
    const switchedVersion = await h.admin.mutation(select, {
      provider: "calvana",
      expectedVersion: pausedVersion,
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.admin.mutation(copy, { followUpId, version: switchedVersion })).rejects.toThrow(unavailable);

    const version = await h.admin.mutation(pause, { paused: false, expectedVersion: switchedVersion });
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({ url: schedulingLinkUrl, version });
    await expect(h.closer.mutation(copy, { followUpId, version: switchedVersion })).rejects.toThrow(unavailable);
    await expect(h.otherCloser.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.otherCloser.mutation(copy, { followUpId, version })).rejects.toThrow(unavailable);
    await expect(h.closer.mutation(copy, { followUpId, version })).resolves.toBe(schedulingLinkUrl);
    await expect(h.admin.mutation(copy, { followUpId, version })).resolves.toBe(schedulingLinkUrl);

    const other = await h.deal("scheduled");
    await expect(
      h.closer.mutation(api.closer.followUpMutations.createSchedulingLinkFollowUp, other),
    ).rejects.toThrow("Set up a Calvana return form");
    expect(await h.t.run(({ db }) => db.query("followUps").take(2))).toMatchObject([
      { _id: followUpId, status: "pending", schedulingLinkUrl },
    ]);

    await restore();
    const refreshed = await h.closer.query(preview, { followUpId });
    if (!refreshed) throw new Error("Calvana return link unavailable");
    expectCalvanaLink(refreshed.url, args.opportunityId, "follow_up", followUpId);
  });

  it("copies the saved Calendly no-show link after a copied Calvana form is removed", async () => {
    const h = await fixture();
    const args = await h.deal("no_show");
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.noShowActions.createNoShowRescheduleLink,
      args,
    );
    const version = await h.switchToCalvana();
    const calvana = await h.closer.mutation(copy, { followUpId, version });
    expectCalvanaLink(calvana, args.opportunityId, "noshow_resched", args.meetingId);

    await h.removeReturnForm();
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({ url: schedulingLinkUrl, version });
    await expect(h.closer.mutation(copy, { followUpId, version })).resolves.toBe(schedulingLinkUrl);
    expect(await h.t.run(({ db }) => db.get("followUps", followUpId))).toMatchObject({
      calvanaFormId: returnFormId,
      schedulingLinkUrl,
    });

    const config = await h.t.run(({ db }) => db.query("eventTypeConfigs").unique());
    if (!config) throw new Error("Missing Calendly event fixture");
    await h.t.run(({ db }) => db.patch("eventTypeConfigs", config._id, { calendlySyncStatus: "inactive" }));
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.closer.mutation(copy, { followUpId, version })).rejects.toThrow(unavailable);
  });

  it("warns and refuses a current personal page synced to another host", async () => {
    const h = await fixture();
    const { followUpId } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp, await h.deal("scheduled"),
    );
    await h.removeReturnForm();
    await h.t.run(async ({ db }) => {
      const config = (await db.query("eventTypeConfigs").unique())!;
      await db.patch("eventTypeConfigs", config._id, { calendlyOwnerUri: otherHost });
    });
    const review = await h.admin.query(previewSwitch, { provider: "calvana" });
    expect(review.warnings[0]).toContain("No link available");
    const version = await h.switchToCalvana();
    await expect(h.closer.mutation(copy, { followUpId, version })).rejects.toThrow(unavailable);
  });

  it("keeps a previous personal calendar only while the catalog verifies the same sole closer", async () => {
    const h = await fixture();
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp,
      await h.deal("scheduled"),
    );
    const configId = await h.t.run(async ({ db }) => {
      const config = (await db.query("eventTypeConfigs").unique())!;
      const closer = (await db.get("users", h.closerId))!;
      await db.patch("eventTypeConfigs", config._id, {
        calendlyOwnerUri: closer.calendlyUserUri,
        calendlySchedulingUrl: "https://calendly.com/closer/different",
        calendlySyncStatus: "active",
      });
      await db.patch("users", h.closerId, { personalEventTypeUri: "https://calendly.com/closer/new" });
      return config._id;
    });
    await h.removeReturnForm();
    const review = await h.admin.query(previewSwitch, { provider: "calvana" });
    expect(review.warnings[0]).toContain("No link available");
    const version = await h.switchToCalvana();
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await h.t.run(({ db }) => db.patch("eventTypeConfigs", configId, { calendlySchedulingUrl: calendlyUrl }));
    await expect(h.closer.mutation(copy, { followUpId, version })).resolves.toBe(schedulingLinkUrl);
    await h.t.run(({ db }) => db.patch("eventTypeConfigs", configId, { calendlyPoolingType: "round_robin" }));
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
  });

  it("accepts a delayed Calendly booking with another host when only a manual reminder is pending", async () => {
    const h = await fixture();
    const { opportunityId } = await guardDealIn(h, {
      label: "manual reminder", status: "follow_up_scheduled", source: "calendly", task: "reminder",
    });
    const email = await h.t.run(async ({ db }) => {
      const deal = (await db.get("opportunities", opportunityId))!;
      const lead = (await db.get("leads", deal.leadId))!;
      return lead.email;
    });
    const payload = bookingPayload("ordinary", email);
    payload.scheduled_event.event_memberships[0].user = otherHost;
    vi.setSystemTime(NOW + 10000);
    await h.switchToCalvana();
    await deliverBooking(h, payload);
    expect((await h.t.run(({ db }) => db.get("opportunities", opportunityId)))?.assignedCloserId).toBe(h.secondCloserId);
  });

  it.each(["other", "missing", "original"].flatMap(host =>
    ["calvana", "switchback", "original URL", "campaign only"].map(path => ({ host, path })),
  ))("checks the host of a single-use return ($host, $path)", async ({ host, path }) => {
    const h = await fixture();
    const { opportunityId } = await h.deal("scheduled");
    const deal = await h.t.run(({ db }) => db.get("opportunities", opportunityId));
    if (!deal) throw new Error("Missing follow-up deal fixture");
    const savedUrl = "https://calendly.com/d/fixture/single-use?hide_event_type_details=1";
    const followUpId = await h.t.mutation(internal.closer.followUpMutations.createFollowUpRecord, {
      tenantId: h.tenantId,
      opportunityId,
      leadId: deal.leadId,
      closerId: h.closerId,
      schedulingLinkUrl: savedUrl,
      reason: "closer_initiated",
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({ url: savedUrl, version: 0 });

    await h.removeReturnForm();
    const version = await h.switchToCalvana();
    const copied = await h.closer.mutation(copy, { followUpId, version });
    const url = new URL(copied);
    expect(url.origin + url.pathname).toBe("https://calendly.com/d/fixture/single-use");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      hide_event_type_details: "1",
      utm_source: "ptdom",
      utm_medium: "follow_up",
      utm_campaign: opportunityId,
      utm_content: followUpId,
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({ url: copied, version });
    expect((await h.t.run(({ db }) => db.get("followUps", followUpId)))?.schedulingLinkUrl).toBe(savedUrl);

    const lead = await h.t.run(({ db }) => db.get("leads", deal.leadId));
    if (path !== "calvana") await h.admin.mutation(select, { provider: "calendly", expectedVersion: version });
    const payload = bookingPayload("single-use", lead?.email);
    if (host === "other") payload.scheduled_event.event_memberships[0].user = otherHost;
    if (host === "missing") payload.scheduled_event.event_memberships = [];
    if (path === "campaign only") url.searchParams.delete("utm_content");
    await deliverBooking(h, payload, path === "original URL" ? undefined : Object.fromEntries(url.searchParams));
    expect((await h.t.run(({ db }) => db.get("opportunities", opportunityId)))?.assignedCloserId).toBe(h.closerId);
    expect((await h.t.run(({ db }) => db.get("followUps", followUpId)))?.status).toBe(host === "original" ? "booked" : "pending");
    if (host !== "original") {
      const { page } = await h.admin.query(api.pipeline.heldBookings.list, {
        paginationOpts: { cursor: null, numItems: 25 }, status: "blocked",
      });
      expect(page).toMatchObject([{ reason: "booking_target_requires_review" }]);
    }
  });

  it("does not substitute a Calendly link for a Calvana-origin task when its form is removed", async () => {
    const h = await fixture();
    const version = await h.switchToCalvana();
    const { followUpId } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp,
      await h.deal("scheduled"),
    );
    await h.removeReturnForm();
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.admin.mutation(copy, { followUpId, version })).rejects.toThrow(unavailable);
  });

  it.each(["synced", "manual"])(
    "refuses an inactive %s personal destination on switch and copy",
    async (source) => {
      const h = await fixture();
      const version = await h.switchToCalvana();
      const { followUpId } = await h.closer.mutation(
        api.closer.followUpMutations.createSchedulingLinkFollowUp,
        await h.deal("scheduled"),
      );
      const id = await h.t.run(async ({ db }) => {
        const closer = (await db.get("users", h.closerId))!;
        const program = (await db.query("eventTypeConfigs").unique())!;
        await db.patch("eventTypeConfigs", program._id, {
          calendlySchedulingUrl: "https://calendly.com/team/sales",
          bookingBaseUrl: "https://calendly.com/team/sales",
        });
        return db.insert("eventTypeConfigs", {
          tenantId: h.tenantId,
          displayName: "Personal",
          createdAt: NOW,
          calendlyOwnerUri: closer.calendlyUserUri,
          calendlyEventTypeUri: "https://api.calendly.com/event_types/individual",
          calendlySchedulingUrl:
            source === "synced" ? calendlyUrl + "/?src=personal" : "https://calendly.com/closer/new",
          bookingBaseUrl: source === "manual" ? calendlyUrl : undefined,
          calendlySyncStatus: "inactive",
        });
      });
      const change = () => h.admin.mutation(select, { provider: "calendly", expectedVersion: version });
      await expect(change()).rejects.toThrow("Set up a return link");
      await h.t.run(({ db }) => db.patch("eventTypeConfigs", id, { calendlySyncStatus: "active" }));
      const calendlyVersion = await change();
      expect((await h.closer.query(preview, { followUpId }))?.url).toContain(calendlyUrl);
      await h.t.run(({ db }) => db.patch("eventTypeConfigs", id, { calendlySyncStatus: "deleted" }));
      await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
      await expect(h.closer.mutation(copy, { followUpId, version: calendlyVersion })).rejects.toThrow(
        unavailable,
      );
    },
  );

  it("hides a saved URL from task lists when its personal event is retired", async () => {
    const h = await fixture();
    const args = await h.deal("scheduled");
    const { followUpId } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp,
      args,
    );
    await h.t.run(async ({ db }) => {
      const config = (await db.query("eventTypeConfigs").unique())!;
      await db.patch("eventTypeConfigs", config._id, { calendlySyncStatus: "inactive" });
    });
    expect(await h.closer.query(api.closer.followUpQueries.getCloserTasks)).toMatchObject({
      schedulingLinks: [{ _id: followUpId, schedulingLinkUrl: null }],
    });
    expect(await h.closer.query(preview, { followUpId })).toBeNull();
  });

  it("keeps a pre-source no-show link available while Calendly is selected and unpaused", async () => {
    const h = await fixture();
    const args = await h.deal("no_show");
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.noShowActions.createNoShowRescheduleLink,
      args,
    );
    await h.t.run(({ db }) => db.patch("followUps", followUpId, { sourceMeetingId: undefined }));
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({
      url: schedulingLinkUrl,
      version: 0,
    });
    await expect(h.closer.mutation(copy, { followUpId, version: 0 })).resolves.toBe(schedulingLinkUrl);

    await expect(h.switchToCalvana()).rejects.toThrow("source call");
    await h.t.run(({ db }) => db.patch("followUps", followUpId, { sourceMeetingId: args.meetingId }));
    const calvanaVersion = await h.switchToCalvana();
    // A legacy task without a source can still use the original URL on return to Calendly.
    await h.t.run(({ db }) => db.patch("followUps", followUpId, { sourceMeetingId: undefined }));
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.closer.mutation(copy, { followUpId, version: calvanaVersion })).rejects.toThrow(
      unavailable,
    );

    const calendlyVersion = await h.admin.mutation(select, {
      provider: "calendly",
      expectedVersion: calvanaVersion,
    });
    await expect(h.closer.query(preview, { followUpId })).resolves.toEqual({
      url: schedulingLinkUrl,
      version: calendlyVersion,
    });
    const pausedVersion = await h.admin.mutation(pause, { paused: true, expectedVersion: calendlyVersion });
    await expect(h.closer.query(preview, { followUpId })).resolves.toBeNull();
    await expect(h.closer.mutation(copy, { followUpId, version: pausedVersion })).rejects.toThrow(
      unavailable,
    );

    const resumedVersion = await h.admin.mutation(pause, { paused: false, expectedVersion: pausedVersion });
    await expect(h.closer.mutation(copy, { followUpId, version: calendlyVersion })).rejects.toThrow(
      unavailable,
    );
    await expect(h.closer.mutation(copy, { followUpId, version: resumedVersion })).resolves.toBe(
      schedulingLinkUrl,
    );
  });

  it("denies another closer, another tenant, closed tasks and closed deals", async () => {
    const h = await fixture();
    const version = await h.switchToCalvana();
    const args = await h.deal("scheduled");
    const { followUpId, schedulingLinkUrl } = await h.closer.mutation(
      api.closer.followUpMutations.createSchedulingLinkFollowUp,
      args,
    );
    const checkUnavailable = async (viewer: Harness["closer"], id: Id<"followUps">) => {
      await expect(viewer.query(preview, { followUpId: id })).resolves.toBeNull();
      await expect(viewer.mutation(copy, { followUpId: id, version })).rejects.toThrow(unavailable);
    };
    await checkUnavailable(h.otherCloser, followUpId);
    await checkUnavailable(h.outsider, followUpId);
    await expect(h.admin.query(preview, { followUpId })).resolves.toEqual({
      url: schedulingLinkUrl,
      version,
    });
    await h.closer.mutation(api.closer.linkTaskOutcomes.cancelLinkTask, { followUpId });
    await checkUnavailable(h.closer, followUpId);

    const { opportunityId } = await h.deal("payment_received", true);
    const pending = await h.t.run(({ db }) =>
      db
        .query("followUps")
        .withIndex("by_opportunityId_and_status_and_reason", (q) =>
          q.eq("opportunityId", opportunityId).eq("status", "pending"),
        )
        .unique(),
    );
    if (!pending) throw new Error("Missing pending task on the closed deal");
    await checkUnavailable(h.admin, pending._id);
  });
});
