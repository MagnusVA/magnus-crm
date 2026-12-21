import type { FunctionArgs } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bookingHarness, testLeadGenTeam } from "../../tests/bookingHarness";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { seal } from "../calvana/api";
import { readCatalog } from "../calvana/catalog";
import { issuePortalSessionToken } from "./sessionToken";

const NOW = Date.parse("2026-12-14T15:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const portalSlug = "sales-portal";
const workspaceId = "wsp_portal";
const version = 3;
const routingUrl = "https://calvana.com/book/studio/strategy";
const personalUrl = "https://calvana.com/book/studio/sam";
const calendlyUrl = "https://calendly.com/studio/strategy?hide_gdpr_banner=1";
const requestId = "the-first-copy";
const tags = { utm_source: "north", utm_medium: "maria", utm_campaign: "Winter Launch" };
const formUnavailable = { data: { code: "link_portal.form_unavailable" } };
const bookingChanged = { data: { code: "link_portal.booking_changed" } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv("LINK_PORTAL_SESSION_SECRET", "test-portal-session-secret-at-least-32-characters");
  vi.stubEnv("CALVANA_TOKEN_KEY", Buffer.alloc(32, 1).toString("base64"));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function fixture({ direct = false } = {}) {
  const h = await bookingHarness({ transactionLimits: true });
  const { t, tenantId, admin } = h;
  const programId = await admin.mutation(api.tenantPrograms.mutations.upsertProgram, {
    name: "Blue",
    linkCode: "blue-vip",
  });
  const secondProgramId = await admin.mutation(api.tenantPrograms.mutations.upsertProgram, {
    name: "Gold",
    linkCode: "gold-vip",
  });
  const destinationNames = direct ? ["blue", "gold", "direct"] : ["blue", "gold"];
  const rawCatalog: Record<string, unknown> = {
    "/members": [
      {
        id: "mem_sam",
        name: "Sam",
        email: "closer@example.com",
        active: true,
        takes_calls: true,
        pickable: true,
      },
    ],
    "/calendars": destinationNames.map((name) => ({
      id: `cal_${name}`,
      name,
      active: true,
      health: { state: "operational" },
      duration_minutes: 60,
      hosts: [{ member: { id: "mem_sam" } }],
    })),
    "/forms": [
      {
        id: "frm_strategy",
        name: "Strategy",
        calendar_ids: destinationNames.map((name) => `cal_${name}`),
        booking_link: `${routingUrl}?route=shared&UTM_SOURCE=old&utm_source=duplicate&utm_medium=old&UtM_Campaign=old&utm_term=old&utm_content=old&email=old%40example.com#details`,
      },
      {
        id: "frm_sam",
        name: "Sam's link",
        booking_link: `${personalUrl}?UtM_CoNtEnT=old`,
        calendar_ids: [direct ? "cal_direct" : "cal_blue"],
      },
      {
        id: "frm_return",
        name: "Return",
        booking_link: "https://calvana.com/book/studio/return",
        calendar_ids: ["cal_blue"],
      },
    ].map((form) => ({ ...form, live: true, questions: [], updated_at: iso(NOW) })),
  };
  const catalog = await readCatalog(async (path) => ({
    data: rawCatalog[path],
    has_more: false,
    next_cursor: null,
  }));
  const ids = await t.run(async (ctx) => {
    const { db } = ctx;
    const closer = await db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", "user_closer"))
      .unique();
    if (!closer) throw new Error("Missing fixture closer");
    await db.patch("users", closer._id, { fullName: "Sam" });
    const northId = await testLeadGenTeam(ctx, tenantId, "north");
    const southId = await testLeadGenTeam(ctx, tenantId, "south");
    await db.patch("attributionTeams", southId, { usesSharedEventTypes: false });
    const createSetter = (teamId: Id<"attributionTeams">, name: string) =>
      db.insert("dmClosers", {
        tenantId,
        teamId,
        displayName: name,
        slug: name,
        utmMedium: name,
        normalizedUtmMedium: name,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      });
    const dmCloserId = await createSetter(northId, "maria");
    const southSetterId = await createSetter(southId, "jose");
    await db.patch("tenants", tenantId, { bookingProvider: "calvana", bookingProviderVersion: version });
    const portalConfigId = await db.insert("linkPortalConfigs", {
      tenantId,
      publicSlug: portalSlug,
      isEnabled: true,
      sessionVersion: 1,
      sessionTtlSeconds: 3600,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const campaignPresetId = await db.insert("linkPortalCampaignPresets", {
      tenantId,
      slug: "winter",
      label: "Winter",
      utmCampaign: tags.utm_campaign,
      normalizedUtmCampaign: "winter launch",
      isDefault: true,
      isActive: true,
      sortOrder: 0,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const connectionId = await db.insert("calvanaConnections", {
      tenantId,
      workspaceId,
      name: "Studio",
      timezone: "UTC",
      key: "sealed",
      secret: "sealed",
      routeHash: "portal-hash",
      endpointId: "whe_portal",
      generation: 1,
      connectedAt: NOW - 1_000,
      verifiedAt: NOW,
      checkedAt: NOW,
      approvedAt: NOW,
      catalog,
      mappings: {
        hosts: [{ memberId: "mem_sam", userId: closer._id }],
        calendars: [
          { calendarId: "cal_blue", programId },
          { calendarId: "cal_gold", programId: secondProgramId },
          ...(direct ? [{ calendarId: "cal_direct", programId: null }] : []),
        ],
        forms: [
          { formId: "frm_strategy", purpose: "routing", shared: true, teamIds: [] },
          { formId: "frm_sam", purpose: "personal", shared: false, teamIds: [southId] },
          { formId: "frm_return", purpose: "return", shared: false, teamIds: [northId] },
        ],
        analytics: false,
      },
    });
    await db.insert("tenantCalendlyConnections", {
      tenantId,
      connectionStatus: "connected",
      calendlyRefreshToken: "fixture-refresh-token",
      lastWebhookVerifiedAt: Date.now(),
      calendlyWebhookSigningKey: "fixture-signing-key",
      calendlyWebhookUri: "https://api.calendly.com/webhook_subscriptions/fixture",
    });
    const eventTypeConfigId = await db.insert("eventTypeConfigs", {
      tenantId,
      displayName: "Calendly strategy",
      calendlyEventTypeUri: "https://api.calendly.com/event_types/portal",
      bookingBaseUrl: calendlyUrl,
      bookingProgramId: programId,
      bookingProgramName: "Blue",
      bookingProgramMappingStatus: "mapped",
      linkPortalEnabled: true,
      createdAt: NOW,
    });
    return {
      connectionId,
      portalConfigId,
      campaignPresetId,
      eventTypeConfigId,
      northId,
      southId,
      dmCloserId,
      southSetterId,
      closerId: closer._id,
    };
  });
  const sessionToken = await issuePortalSessionToken({
    tenantId,
    publicSlug: portalSlug,
    sessionVersion: 1,
    ttlSeconds: 3600,
  });
  const session = { portalSlug, sessionToken };
  const issue = {
    ...session,
    dmCloserId: ids.dmCloserId,
    campaignPresetId: ids.campaignPresetId,
    expectedVersion: version,
  };
  const copy = (changes: Partial<FunctionArgs<typeof api.linkPortal.copyActions.copyCalvanaForm>> = {}) =>
    t.action(api.linkPortal.copyActions.copyCalvanaForm, {
      ...issue,
      formId: "frm_strategy",
      requestId,
      ...changes,
    });
  const copyCalendly = (expectedVersion: number) =>
    t.action(api.linkPortal.copyActions.copyProgramLink, {
      ...issue,
      expectedVersion,
      eventTypeConfigId: ids.eventTypeConfigId,
    });
  const bootstrap = () => t.query(api.linkPortal.portalQueries.getPortalBootstrap, session);
  const copies = () => t.run(({ db }) => db.query("linkPortalCopyEvents").take(10));
  return { ...h, ...ids, programId, secondProgramId, bootstrap, copy, copyCalendly, copies };
}

function seedLead(ctx: MutationCtx, tenantId: Id<"tenants">) {
  return ctx.db.insert("leads", {
    tenantId,
    status: "active",
    firstSeenAt: NOW,
    updatedAt: NOW,
    lifecycleStage: "prospect",
    lifecycleStageEnteredAt: { prospect: NOW },
    disposition: "open",
  });
}

describe("DM portal Calvana links", () => {
  it("uses approved routes, checks team access, and builds reusable tracked URLs", async () => {
    const h = await fixture();
    const bootstrap = await h.bootstrap();
    expect(bootstrap).toMatchObject({
      bookingProvider: "calvana",
      bookingProviderVersion: version,
      bookablePrograms: [],
      phoneClosers: [],
      calvanaForms: [
        { formId: "frm_strategy", name: "Strategy", purpose: "routing", teamIds: [h.northId] },
        {
          formId: "frm_sam",
          purpose: "personal",
          programName: "Blue",
          hostName: "Sam",
          teamIds: [h.southId],
        },
      ],
    });
    expect(bootstrap.calvanaForms[0]).not.toHaveProperty("url");
    expect(await h.copies()).toEqual([]);
    await expect(h.copy({ dmCloserId: h.southSetterId })).rejects.toMatchObject(formUnavailable);
    await expect(h.copy({ formId: "frm_sam" })).rejects.toMatchObject(formUnavailable);
    await expect(h.copy({ formId: "frm_return" })).rejects.toMatchObject(formUnavailable);

    const routing = new URL((await h.copy()).url);
    expect(routing.origin + routing.pathname).toBe(routingUrl);
    expect(routing.hash).toBe("");
    expect([...routing.searchParams].sort()).toEqual(Object.entries({ route: "shared", ...tags }).sort());
    const personalCampaignPresetId = await h.admin.mutation(
      api.linkPortal.campaignMutations.createCampaignPreset,
      {
        label: "Personal",
        utmCampaign: "Closer Follow-up",
      },
    );
    const personal = new URL(
      (
        await h.copy({
          formId: "frm_sam",
          dmCloserId: h.southSetterId,
          requestId: "personal-copy",
          campaignPresetId: personalCampaignPresetId,
        })
      ).url,
    );
    expect(personal.origin + personal.pathname).toBe(personalUrl);
    expect([...personal.searchParams].sort()).toEqual(
      Object.entries({
        utm_source: "south",
        utm_medium: "jose",
        utm_campaign: "Closer Follow-up",
        utm_content: "blue-vip",
      }).sort(),
    );
    const [routeCopy, personalCopy] = await h.copies();
    expect(routeCopy).toMatchObject({
      attributionTeamId: h.northId,
      dmCloserId: h.dmCloserId,
      calvanaFormId: "frm_strategy",
      utmCampaign: tags.utm_campaign,
    });
    expect(routeCopy.bookingProgramId).toBeUndefined();
    expect(routeCopy.linkHostUserId).toBeUndefined();
    expect(personalCopy).toMatchObject({
      calvanaFormId: "frm_sam",
      bookingProgramId: h.programId,
      linkHostUserId: h.closerId,
      campaignPresetId: personalCampaignPresetId,
      utmCampaign: "Closer Follow-up",
    });
    expect(await h.admin.query(api.linkPortal.copyQueries.listRecentCopyEvents, {})).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventTypeName: "Strategy", bookingProgramName: "No fixed program" }),
        expect.objectContaining({ eventTypeName: "Sam's link", bookingProgramName: "Blue" }),
      ]),
    );
  });

  it("labels a Direct personal link and copies DM tracking without requiring a program code", async () => {
    const h = await fixture({ direct: true });
    const { calvanaForms } = await h.bootstrap();
    expect(calvanaForms).toMatchObject([
      { formId: "frm_strategy", purpose: "routing", direct: "mixed" },
      { formId: "frm_sam", purpose: "personal", direct: "only", hostName: "Sam" },
    ]);
    expect(calvanaForms[1].programName).toBeUndefined();

    const personal = new URL((await h.copy({ formId: "frm_sam", dmCloserId: h.southSetterId })).url);
    expect(personal.origin + personal.pathname).toBe(personalUrl);
    expect(Object.fromEntries(personal.searchParams)).toEqual({
      utm_source: "south",
      utm_medium: "jose",
      utm_campaign: tags.utm_campaign,
    });
    const copies = await h.copies();
    expect(copies).toMatchObject([
      { calvanaFormId: "frm_sam", linkHostUserId: h.closerId, dmCloserId: h.southSetterId },
    ]);
    expect(copies[0].bookingProgramId).toBeUndefined();
    expect(await h.admin.query(api.linkPortal.copyQueries.listRecentCopyEvents, {})).toMatchObject([
      { eventTypeName: "Sam's link", bookingProgramName: "No fixed program" },
    ]);
  });

  it("credits distinct prospects across fixed and Direct destinations from the same issued URL", async () => {
    const h = await fixture({ direct: true });
    const { tenantId, t } = h;
    const { url } = await h.copy();
    expect(await h.admin.query(api.linkPortal.copyQueries.listRecentCopyEvents, {})).toMatchObject([
      { eventTypeName: "Strategy", bookingProgramName: "No fixed program" },
    ]);
    const urlParams = Object.fromEntries(new URL(url).searchParams);
    for (const [offset, destination] of ["blue", "gold", "direct"].entries()) {
      const eventId = `evt_${destination}`;
      const subjectId = `bkg_${destination}`;
      const type = "booking.created";
      const start = NOW + 86_400_000 + offset * 3_600_000;
      const raw = JSON.stringify({
        id: eventId,
        object: "event",
        type,
        api_version: "v1",
        timestamp: iso(NOW),
        revision: 1,
        test: false,
        workspace_id: workspaceId,
        data: {
          object: {
            object: "booking",
            id: subjectId,
            status: "scheduled",
            booked_at: iso(NOW),
            updated_at: iso(NOW),
            start_at: iso(start),
            end_at: iso(start + 3_600_000),
            form: { id: "frm_strategy" },
            calendar: { id: `cal_${destination}` },
            host: { id: "mem_sam" },
            prospect: { id: `pro_${destination}`, email: `${destination}@example.com` },
            url_params: urlParams,
          },
        },
      });
      const scope = { tenantId, workspaceId };
      await t.mutation(internal.calvana.inbox.receive, {
        ...scope,
        generation: 1,
        eventId,
        subjectId,
        type,
        revision: 1,
        occurredAt: NOW,
        fromLog: true,
        body: await seal(scope, `event:${eventId}`, raw),
      });
      const receipt = await t.run(({ db }) =>
        db
          .query("calvanaReceipts")
          .withIndex("by_tenantId_and_eventId", (q) => q.eq("tenantId", tenantId).eq("eventId", eventId))
          .unique(),
      );
      if (!receipt) throw new Error("Missing fixture receipt");
      await t.action(internal.calvana.inbox.process, { id: receipt._id });
      expect(await t.run(({ db }) => db.get("calvanaReceipts", receipt._id))).toMatchObject({
        state: "applied",
      });
    }
    const state = await t.run(async ({ db }) => ({
      leads: await db.query("leads").take(3),
      meetings: await db.query("meetings").take(3),
      credits: await db.query("dealAttributions").take(10),
    }));
    expect(state.leads.map(({ email }) => email).sort()).toEqual([
      "blue@example.com", "direct@example.com", "gold@example.com",
    ]);
    expect(state.meetings).toMatchObject([
      {
        bookingProgramId: h.programId,
        bookingProgramMappingStatus: "mapped",
        utmParams: tags,
        attributionResolution: "mapped",
      },
      {
        bookingProgramId: h.secondProgramId,
        bookingProgramMappingStatus: "mapped",
        utmParams: tags,
        attributionResolution: "mapped",
      },
      { bookingProgramMappingStatus: "direct", utmParams: tags, attributionResolution: "mapped" },
    ]);
    expect(state.meetings[2].bookingProgramId).toBeUndefined();
    expect(state.meetings[2].bookingProgramName).toBeUndefined();
    const dmCredits = state.credits.filter(({ role }) => role === "dm_closer");
    expect(dmCredits.map(({ source }) => source)).toEqual([
      { kind: "booking_utm", dmCloserId: h.dmCloserId },
      { kind: "booking_utm", dmCloserId: h.dmCloserId },
      { kind: "booking_utm", dmCloserId: h.dmCloserId },
    ]);
    expect(new Set(dmCredits.map(({ opportunityId }) => opportunityId)).size).toBe(3);
    expect(state.credits.filter(({ role }) => role === "dm_team").map(({ teamId }) => teamId)).toEqual([
      h.northId,
      h.northId,
      h.northId,
    ]);
    expect(await h.copies()).toHaveLength(1);
  });

  it("deduplicates retry copies and their optional person touch", async () => {
    const h = await fixture();
    const leadId = await h.t.run((ctx) => seedLead(ctx, h.tenantId));
    const [first, retry] = await Promise.all([h.copy({ leadId }), h.copy({ leadId })]);
    expect(retry).toEqual(first);
    expect(first.url).not.toContain(leadId);
    expect(first.url).not.toContain(requestId);
    await expect(h.copy()).rejects.toMatchObject(bookingChanged);
    expect(await h.copies()).toMatchObject([{ leadId, requestId }]);
    const touches = await h.t.run(async ({ db }) =>
      (await db.query("domainEvents").take(5)).filter(
        ({ eventType }) => eventType === "lead.portal_link_copied",
      ),
    );
    expect(touches).toMatchObject([{ leadId }]);
    expect(await h.t.run(({ db }) => db.get("leads", leadId))).toMatchObject({ lifecycleStage: "prospect" });
    await expect(h.copy({ requestId: "another-copy" })).resolves.toEqual(first);
    expect(await h.copies()).toHaveLength(2);
  });

  it("rechecks current approval, form health, tenant ownership, and portal session on copy", async () => {
    const h = await fixture();
    const foreignLeadId = await h.t.run(async (ctx) => {
      const otherTenantId = await ctx.db.insert("tenants", {
        companyName: "Other",
        contactEmail: "other@example.com",
        workosOrgId: "org_other",
        status: "active",
        inviteExpiresAt: NOW,
        createdBy: "test",
      });
      return seedLead(ctx, otherTenantId);
    });
    await expect(h.copy({ leadId: foreignLeadId })).rejects.toThrow("Lead is not available");
    await h.copy();
    await h.t.run(({ db }) => db.patch("calvanaConnections", h.connectionId, { approvedAt: undefined }));
    expect((await h.bootstrap()).calvanaForms).toEqual([]);
    await expect(h.copy()).rejects.toMatchObject(formUnavailable);
    await h.t.run(async ({ db }) => {
      const conn = await db.get("calvanaConnections", h.connectionId);
      if (!conn) throw new Error("Missing fixture connection");
      const calendars = conn.catalog.calendars.map((calendar) =>
        calendar.id === "cal_gold" ? { ...calendar, active: false } : calendar,
      );
      await db.patch("calvanaConnections", h.connectionId, {
        approvedAt: NOW,
        catalog: { ...conn.catalog, calendars },
      });
    });
    expect((await h.bootstrap()).calvanaForms.map(({ formId }) => formId)).toEqual(["frm_sam"]);
    await expect(h.copy()).rejects.toMatchObject(formUnavailable);
    await h.t.run(({ db }) => db.patch("linkPortalConfigs", h.portalConfigId, { sessionVersion: 2 }));
    await expect(h.copy({ formId: "frm_sam", dmCloserId: h.southSetterId })).rejects.toThrow(
      "Portal session is no longer valid",
    );
    expect(await h.copies()).toMatchObject([{ calvanaFormId: "frm_strategy", requestId }]);
  });

  it("rejects stale and paused copies, then issues the legacy Calendly program link after switching", async () => {
    const h = await fixture();
    await expect(h.copyCalendly(version)).rejects.toMatchObject(bookingChanged);
    const pausedVersion = await h.admin.mutation(api.calvana.settings.pause, {
      paused: true,
      expectedVersion: version,
    });
    expect(await h.bootstrap()).toMatchObject({ newBookingsPaused: true, calvanaForms: [] });
    await expect(h.copy({ expectedVersion: pausedVersion })).rejects.toMatchObject(bookingChanged);
    const resumedVersion = await h.admin.mutation(api.calvana.settings.pause, {
      paused: false,
      expectedVersion: pausedVersion,
    });
    await expect(h.copy()).rejects.toMatchObject(bookingChanged);
    const change = { provider: "calendly" as const, expectedVersion: resumedVersion };
    await expect(h.admin.mutation(api.calvana.settings.select, change)).rejects.toThrow("Review");
    const review = await h.admin.query(api.calvana.settings.previewSwitch, { provider: "calendly" });
    expect(review.retiring.some((line) => line.includes("Gold"))).toBe(true);
    expect(review.retiring.some((line) => line.includes("Sam's link"))).toBe(true);
    const calendlyVersion = await h.admin.mutation(api.calvana.settings.select, {
      ...change,
      confirmation: review.confirmation,
    });
    expect(await h.bootstrap()).toMatchObject({
      bookingProvider: "calendly",
      calvanaForms: [],
      bookablePrograms: [{ eventTypeConfigId: h.eventTypeConfigId }],
    });
    await expect(h.copy({ expectedVersion: calendlyVersion })).rejects.toMatchObject(bookingChanged);
    await expect(h.copyCalendly(resumedVersion)).rejects.toMatchObject(bookingChanged);
    const link = new URL((await h.copyCalendly(calendlyVersion)).url);
    expect(link.origin + link.pathname).toBe("https://calendly.com/studio/strategy");
    expect(Object.fromEntries(link.searchParams)).toEqual({ hide_gdpr_banner: "1", ...tags });
    expect(await h.copies()).toMatchObject([
      { eventTypeConfigId: h.eventTypeConfigId, bookingProgramId: h.programId },
    ]);
  });
});
