/**
 * The meeting page's DM team and DM closer come from the meeting's own
 * booking rows, or the deal's first booking's when the meeting was never
 * resolved (docs/plans/phase-3-attribution.md §6.5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../_generated/api";
import { bookingHarness } from "../../tests/bookingHarness";
import {
  seedCreditedDeal,
  seedScenario,
  T0,
  userByWorkosId,
  type ScenarioName,
} from "../../tests/detailAttributionFixtures";
import { insertProgram } from "../../tests/enrollmentFixtures";
import { updateOpportunityMeetingRefs } from "../lib/opportunityMeetingRefs";
import { insertMeetingAggregate, insertOpportunityAggregate } from "../reporting/writeHooks";

async function meetingDetailOf(scenario: ScenarioName) {
  const h = await bookingHarness();
  const seeded = await h.t.run((ctx) => seedScenario(ctx, h.tenantId, scenario));
  const detail = await h.admin.query(api.closer.meetingDetail.getMeetingDetail, {
    meetingId: seeded.meetingId!,
  });
  return { h, seeded, detail };
}

describe("meeting detail attribution", () => {
  it("shows a booking's team and DM closer", async () => {
    const { seeded, detail } = await meetingDetailOf("team_and_dm_closer");
    expect(detail.attributionTeam?._id).toBe(seeded.teamId);
    expect(detail.dmCloser?._id).toBe(seeded.dm.dmCloserId);
    expect(detail.dmCloserIdentity).toMatchObject({
      id: seeded.dm.dmCloserId,
      name: "Dana DM",
      source: "dm_closer",
    });
  });

  it("shows a team-only booking's team and no DM closer", async () => {
    const { seeded, detail } = await meetingDetailOf("team_only");
    expect(detail.attributionTeam?._id).toBe(seeded.teamId);
    expect(detail.dmCloser).toBeNull();
    expect(detail.dmCloserIdentity).toBeNull();
  });

  it("falls back to the deal's first booking for a meeting never resolved", async () => {
    const { seeded, detail } = await meetingDetailOf("unresolved_rebook");
    expect(detail.attributionTeam?._id).toBe(seeded.teamId);
    expect(detail.dmCloser?._id).toBe(seeded.dm.dmCloserId);
  });

  it("shows no team or DM closer on an internal rebook", async () => {
    const { detail } = await meetingDetailOf("internal_rebook");
    expect(detail.attributionTeam).toBeNull();
    expect(detail.dmCloser).toBeNull();
    expect(detail.dmCloserIdentity).toBeNull();
  });
});

describe("meeting detail credit", () => {
  it("shows a rebook's own DM closer, and every row and touch of its deal", async () => {
    const h = await bookingHarness();
    const seeded = await h.t.run((ctx) => seedCreditedDeal(ctx, h.tenantId));
    const detail = await h.admin.query(api.closer.meetingDetail.getMeetingDetail, {
      meetingId: seeded.rebook.meeting._id,
    });

    expect(detail.dmCloser?._id).toBe(seeded.dirk.dmCloserId);
    expect(detail.dealAttribution.credits.map((credit) => [credit.role, credit.name])).toEqual([
      ["lead_gen", "Wendy Worker"],
      ["setter", "Sam Setter"],
      ["dm_team", "Alpha Team"],
      ["dm_team", "Alpha Team"],
      ["dm_closer", "Dana DM"],
      ["dm_closer", "Dirk DM"],
      ["closer", "closer@example.com"],
      ["closer", "closer@example.com"],
    ]);
    expect(detail.dealAttribution.firstTouch).toMatchObject({
      channel: "lead_gen", teamMemberName: "Wendy Worker",
    });
    expect(detail.dealAttribution.latestTouch).toMatchObject({
      channel: "slack", teamMemberName: "Sam Setter",
    });
  });

  it("shows the assigned closer the credit on their own meeting", async () => {
    const h = await bookingHarness();
    const seeded = await h.t.run((ctx) => seedCreditedDeal(ctx, h.tenantId));
    const detail = await h.closer.query(api.closer.meetingDetail.getMeetingDetail, {
      meetingId: seeded.first.meeting._id,
    });
    expect(detail.dmCloser?._id).toBe(seeded.dana.dmCloserId);
    expect(detail.dealAttribution.credits).toHaveLength(8);
  });
});

const SELECT_AT = T0 + 24 * 60 * 60_000 - 5 * 60_000;

async function directCall() {
  const h = await bookingHarness();
  const seeded = await h.t.run(async (ctx) => {
    const { meetingId, opportunityId, closer } = await seedScenario(
      ctx, h.tenantId, "team_and_dm_closer",
    );
    if (!meetingId) throw new Error("Missing fixture meeting");
    const bookingId = "bkg_direct";
    await ctx.db.patch("meetings", meetingId, {
      bookingProvider: "calvana",
      calvanaBookingId: bookingId,
      calendlyEventUri: undefined,
      calendlyInviteeUri: undefined,
      bookingProgramMappingStatus: "direct",
    });
    await ctx.db.patch("opportunities", opportunityId, {
      source: "calvana",
      firstBookingProgramMappingStatus: "direct",
    });
    const cursorId = await ctx.db.insert("calvanaObjects", {
      tenantId: h.tenantId,
      workspaceId: "workspace_test",
      subjectId: bookingId,
      meetingId,
      applied: 1,
      observed: 1,
    });
    await insertMeetingAggregate(ctx, meetingId);
    await insertOpportunityAggregate(ctx, opportunityId);
    await updateOpportunityMeetingRefs(ctx, opportunityId);
    return {
      meetingId,
      opportunityId,
      cursorId,
      closerId: closer._id,
      adminId: (await userByWorkosId(ctx, "user_admin"))._id,
      programId: await insertProgram(ctx, h.tenantId, "Discussed Program"),
      otherProgramId: await insertProgram(ctx, h.tenantId, "Other Program"),
    };
  });
  return {
    ...h,
    ...seeded,
    args: { meetingId: seeded.meetingId, programId: seeded.programId },
    meeting: () => h.t.run((ctx) => ctx.db.get("meetings", seeded.meetingId)),
  };
}

describe("Direct Calvana call program selection", () => {
  const assign = api.closer.meetingDetail.assignCallProgram;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(SELECT_AT);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("lets the owning closer record one choice when the call window opens", async () => {
    const h = await directCall();
    const detail = () => h.closer.query(api.closer.meetingDetail.getMeetingDetail, {
      meetingId: h.meetingId,
    });
    const before = await detail();
    await h.closer.mutation(assign, h.args);

    const callProgram = {
      id: h.programId,
      name: "Discussed Program",
      userId: h.closerId,
      selectedAt: SELECT_AT,
    };
    const after = await detail();
    expect(after.meeting).toEqual({ ...before.meeting, callProgram });
    expect(after.opportunity).toEqual(before.opportunity);
    expect(after.dealAttribution).toEqual(before.dealAttribution);
    expect(after.dmCloser).toEqual(before.dmCloser);

    vi.setSystemTime(SELECT_AT + 1_000);
    await h.admin.mutation(assign, h.args);
    await expect(h.admin.mutation(assign, { ...h.args, programId: h.otherProgramId }))
      .rejects.toThrow(/already chosen/i);
    expect((await h.meeting())?.callProgram).toEqual(callProgram);
  });

  it.each([
    { selected: true, title: "for a different program after selection" },
    { selected: false, title: "without selecting a call program" },
  ])("records a sale $title", async ({ selected }) => {
    const h = await directCall();
    if (selected) await h.admin.mutation(assign, h.args);

    const paymentId = await h.admin.mutation(api.closer.payments.logPayment, {
      meetingId: h.meetingId,
      opportunityId: h.opportunityId,
      programId: h.otherProgramId,
      paymentType: "pif",
      amount: 100,
      currency: "USD",
    });

    const { meeting, opportunity } = await h.admin.query(api.closer.meetingDetail.getMeetingDetail, {
      meetingId: h.meetingId,
    });
    expect(meeting).toMatchObject({
      status: "held",
      bookingProgramMappingStatus: "direct",
      soldProgramId: h.otherProgramId,
    });
    expect(meeting.bookingProgramId).toBeUndefined();
    expect(meeting.callProgram).toEqual(selected ? {
      id: h.programId,
      name: "Discussed Program",
      userId: h.adminId,
      selectedAt: SELECT_AT,
    } : undefined);
    expect(opportunity).toMatchObject({
      outcome: "won",
      firstBookingProgramMappingStatus: "direct",
      soldProgramId: h.otherProgramId,
    });
    const payment = await h.t.run((ctx) => ctx.db.get("paymentRecords", paymentId));
    expect(payment?.programId).toBe(h.otherProgramId);
  });

  it("requires authentication and rejects closers who own only the deal or only the invitation", async () => {
    const h = await directCall();
    await expect(h.t.mutation(assign, h.args)).rejects.toThrow("Not authenticated");
    await h.t.run(async (ctx) => {
      const hostId = await ctx.db.insert("users", {
        tenantId: h.tenantId,
        workosUserId: "user_host",
        email: "host@example.com",
        role: "closer",
        isActive: true,
      });
      await ctx.db.patch("meetings", h.meetingId, { assignedCloserId: hostId });
    });
    const host = h.t.withIdentity({ subject: "user_host", org_id: "org_test" });
    await expect(h.closer.mutation(assign, h.args)).rejects.toThrow("Not your meeting");
    await expect(host.mutation(assign, h.args)).rejects.toThrow("Not your meeting");
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });

  it("rejects cross-tenant access to the meeting and program", async () => {
    const h = await directCall();
    const programId = await h.t.run(async (ctx) => {
      const tenantId = await ctx.db.insert("tenants", {
        businessDayAppliedVersion: 0,
        companyName: "Other Company",
        contactEmail: "other-admin@example.com",
        workosOrgId: "org_other",
        status: "active",
        inviteExpiresAt: 0,
        createdBy: "test",
      });
      const adminId = await ctx.db.insert("users", {
        tenantId,
        workosUserId: "user_other_admin",
        email: "other-admin@example.com",
        role: "tenant_admin",
        isActive: true,
      });
      return await ctx.db.insert("tenantPrograms", {
        tenantId,
        name: "Other Tenant Program",
        normalizedName: "other tenant program",
        createdAt: SELECT_AT,
        createdByUserId: adminId,
        updatedAt: SELECT_AT,
      });
    });
    const foreignAdmin = h.t.withIdentity({ subject: "user_other_admin", org_id: "org_other" });
    await expect(foreignAdmin.mutation(assign, { meetingId: h.meetingId, programId }))
      .rejects.toThrow("Meeting not found");
    await expect(h.admin.mutation(assign, { meetingId: h.meetingId, programId }))
      .rejects.toThrow("Program not found");
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });

  it("keeps the selection closed before the call window, including for admins", async () => {
    const h = await directCall();
    vi.setSystemTime(SELECT_AT - 1);
    await expect(h.closer.mutation(assign, h.args)).rejects.toThrow(/before the scheduled time|during a Direct call/i);
    await expect(h.admin.mutation(assign, h.args)).rejects.toThrow(/before the scheduled time|during a Direct call/i);
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });

  it("refuses a program-mapped booking", async () => {
    const h = await directCall();
    await h.t.run((ctx) => ctx.db.patch("meetings", h.meetingId, {
      bookingProgramMappingStatus: "mapped",
      bookingProgramId: h.otherProgramId,
      bookingProgramName: "Other Program",
    }));
    await expect(h.closer.mutation(assign, h.args)).rejects.toThrow(/Direct call/i);
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });

  it("refuses a scheduled slot with an unapplied invitation change", async () => {
    const h = await directCall();
    await h.t.run((ctx) => ctx.db.patch("calvanaObjects", h.cursorId, { observed: 2 }));
    await expect(h.closer.mutation(assign, h.args)).rejects.toThrow(/review the updated invitation/i);
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });

  it("refuses an archived program", async () => {
    const h = await directCall();
    await h.t.run((ctx) => ctx.db.patch("tenantPrograms", h.programId, { archivedAt: SELECT_AT }));
    await expect(h.closer.mutation(assign, h.args)).rejects.toThrow(/archived/i);
    expect((await h.meeting())?.callProgram).toBeUndefined();
  });
});
