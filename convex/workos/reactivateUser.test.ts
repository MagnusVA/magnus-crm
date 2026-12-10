import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import schema from "../schema";
import { convexTestModules } from "../test.setup";
import { registerComponents } from "../../tests/bookingHarness";

// Reactivating undoes a deactivation on the same user: the login is back, the
// Calendly member links again unless someone else took it, and the event log
// says who did it.

const HOST = "https://api.calendly.com/users/closer";

async function fixture(role: Doc<"users">["role"] = "closer") {
  const t = convexTest(schema, convexTestModules);
  registerComponents(t);
  const ids = await t.run(async ({ db }) => {
    const tenantId = await db.insert("tenants", {
      companyName: "Reactivation test",
      contactEmail: "owner@example.com",
      workosOrgId: "org_reactivate",
      status: "active",
      inviteExpiresAt: 0,
      createdBy: "test",
    });
    const adminId = await db.insert("users", {
      tenantId,
      workosUserId: "user_admin",
      email: "admin@example.com",
      role: "tenant_admin",
      isActive: true,
    });
    const userId = await db.insert("users", {
      tenantId,
      workosUserId: "user_closer",
      email: "closer@example.com",
      fullName: "Casey Closer",
      role,
      isActive: true,
      invitationStatus: "accepted",
      ...(role === "closer"
        ? {
            calendlyUserUri: HOST,
            calendlyMemberName: "Casey",
            personalEventTypeUri: "https://calendly.com/casey/30min",
            closerLinkInPortalAt: 1,
          }
        : {}),
    });
    const memberId = await db.insert("calendlyOrgMembers", {
      tenantId,
      calendlyUserUri: HOST,
      email: "closer@example.com",
      name: "Casey",
      matchedUserId: role === "closer" ? userId : undefined,
      lastSyncedAt: 0,
    });
    return { tenantId, adminId, userId, memberId };
  });
  await t.mutation(internal.workos.userMutations.removeUser, { userId: ids.userId });
  const read = () =>
    t.run(async ({ db }) => ({
      user: (await db.get("users", ids.userId))!,
      member: (await db.get("calendlyOrgMembers", ids.memberId))!,
      events: await db
        .query("domainEvents")
        .withIndex("by_tenantId_and_entityType_and_entityId_and_occurredAt", (q) =>
          q.eq("tenantId", ids.tenantId).eq("entityType", "user").eq("entityId", ids.userId),
        )
        .take(10),
    }));
  return { t, ...ids, read };
}

describe("reactivateUser", () => {
  it("brings a deactivated closer back with their Calendly member", async () => {
    const f = await fixture();
    expect((await f.read()).member.matchedUserId).toBeUndefined();

    const result = await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
    });

    expect(result).toEqual({ reactivated: true, calendly: "relinked" });
    const { user, member, events } = await f.read();
    expect(user).toMatchObject({
      isActive: true,
      workosUserId: "user_closer",
      invitationStatus: "accepted",
      calendlyUserUri: HOST,
      personalEventTypeUri: "https://calendly.com/casey/30min",
    });
    expect(user.deletedAt).toBeUndefined();
    // Deactivation took them out of the DM portal; an admin switches it on again.
    expect(user.closerLinkInPortalAt).toBeUndefined();
    expect(member.matchedUserId).toBe(f.userId);
    expect(events.map((event) => event.eventType)).toEqual(["user.deactivated", "user.reactivated"]);
    expect(events[1]).toMatchObject({ actorUserId: f.adminId, fromStatus: "inactive", toStatus: "active" });
  });

  it("clears the Calendly link when someone else took the member meanwhile", async () => {
    const f = await fixture();
    const otherId = await f.t.run(async ({ db }) => {
      const otherId = await db.insert("users", {
        tenantId: f.tenantId,
        workosUserId: "user_other",
        email: "other@example.com",
        role: "closer",
        isActive: true,
        calendlyUserUri: HOST,
      });
      await db.patch("calendlyOrgMembers", f.memberId, { matchedUserId: otherId });
      return otherId;
    });

    const result = await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
    });

    expect(result).toEqual({ reactivated: true, calendly: "cleared" });
    const { user, member } = await f.read();
    expect(user.isActive).toBe(true);
    expect(user.calendlyUserUri).toBeUndefined();
    expect(user.calendlyMemberName).toBeUndefined();
    expect(user.personalEventTypeUri).toBeUndefined();
    expect(member.matchedUserId).toBe(otherId);
  });

  it("clears the Calendly link when the member left the Calendly organization", async () => {
    const f = await fixture();
    await f.t.run(({ db }) => db.delete("calendlyOrgMembers", f.memberId));

    const result = await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
    });

    expect(result).toEqual({ reactivated: true, calendly: "cleared" });
    const user = await f.t.run(async ({ db }) => (await db.get("users", f.userId))!);
    expect(user.calendlyUserUri).toBeUndefined();
    expect(user.personalEventTypeUri).toBeUndefined();
  });

  it("brings someone back as a pending invitation when given one", async () => {
    const f = await fixture();

    await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
      invitation: { workosUserId: "pending:closer@example.com", workosInvitationId: "invitation_new" },
    });

    const { user, events } = await f.read();
    expect(user).toMatchObject({
      isActive: true,
      workosUserId: "pending:closer@example.com",
      invitationStatus: "pending",
      workosInvitationId: "invitation_new",
    });
    expect(events.at(-1)).toMatchObject({ eventType: "user.reactivated", toStatus: "pending" });
  });

  it("turns a lead generator's worker profile back on", async () => {
    const f = await fixture("lead_generator");
    const worker = () =>
      f.t.run(({ db }) =>
        db
          .query("leadGenWorkers")
          .withIndex("by_tenantId_and_userId", (q) => q.eq("tenantId", f.tenantId).eq("userId", f.userId))
          .unique(),
      );
    expect((await worker())?.isActive).toBe(false);

    const result = await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
    });

    expect(result).toEqual({ reactivated: true, calendly: "unchanged" });
    expect((await worker())?.isActive).toBe(true);
  });

  it("refuses while the same person has another active login", async () => {
    const f = await fixture();
    await f.t.run(async ({ db }) => {
      const teamMemberId = (await db.get("users", f.userId))!.teamMemberId;
      await db.insert("users", {
        tenantId: f.tenantId,
        workosUserId: "user_new_login",
        email: "casey.new@example.com",
        role: "closer",
        isActive: true,
        teamMemberId,
      });
    });

    await expect(
      f.t.query(internal.workos.userMutations.getReactivationBlocker, { userId: f.userId }),
    ).resolves.toMatch(/another active login/);
    await expect(
      f.t.mutation(internal.workos.userMutations.reactivateUser, { userId: f.userId, actorUserId: f.adminId }),
    ).rejects.toThrow(/another active login/);
    expect((await f.read()).user.isActive).toBe(false);
  });

  it("leaves an active user alone", async () => {
    const f = await fixture();
    await f.t.mutation(internal.workos.userMutations.reactivateUser, { userId: f.userId, actorUserId: f.adminId });

    const again = await f.t.mutation(internal.workos.userMutations.reactivateUser, {
      userId: f.userId,
      actorUserId: f.adminId,
    });

    expect(again).toEqual({ reactivated: false, calendly: "unchanged" });
    const reactivations = (await f.read()).events.filter((event) => event.eventType === "user.reactivated");
    expect(reactivations).toHaveLength(1);
  });
});
