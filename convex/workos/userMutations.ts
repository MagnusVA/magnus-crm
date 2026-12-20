import { v } from "convex/values";
import { internal } from "../_generated/api";
import {
  internalMutation,
  internalQuery,
  mutation,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import {
  canonicalizeWorkosUserId,
  getCanonicalIdentityWorkosUserId,
  getRawWorkosUserId,
} from "../lib/workosUserId";
import { getIdentityOrgId } from "../lib/identity";
import { emitDomainEvent } from "../lib/domainEvents";
import { log } from "../lib/observability/log";
import { ensureUserTeamMember, isActiveLogin, memberLogins } from "../lib/teamMembers";
import { expectedError } from "../lib/observability/errors";
import { getCalvana } from "../lib/bookingProvider";
import { disconnectFathomIfNotCloser } from "../fathom/grantLifecycle";

const crmRoleValidator = v.union(
  v.literal("tenant_master"),
  v.literal("tenant_admin"),
  v.literal("closer"),
  v.literal("lead_generator"),
);

async function unlinkCalendlyMemberForUser(
  ctx: MutationCtx,
  user: Pick<Doc<"users">, "_id" | "tenantId" | "calendlyUserUri">,
): Promise<Id<"calendlyOrgMembers"> | null> {
  if (!user.calendlyUserUri) return null;

  const member = await ctx.db
    .query("calendlyOrgMembers")
    .withIndex("by_tenantId_and_calendlyUserUri", (q) =>
      q.eq("tenantId", user.tenantId).eq("calendlyUserUri", user.calendlyUserUri!),
    )
    .unique();

  if (member?.matchedUserId === user._id) {
    await ctx.db.patch("calendlyOrgMembers", member._id, { matchedUserId: undefined });
    return member._id;
  }
  return null;
}

// Every user mutation ends here: the user's team member, then the lead gen
// worker profile, which shares it.
async function syncLeadGenWorkerProfile(ctx: MutationCtx, userId: Doc<"users">["_id"]) {
  await ensureUserTeamMember(ctx, userId);
  await ctx.runMutation(internal.leadGen.workers.syncWorkerProfileForUser, {
    userId,
  });
}

/**
 * Create a fully-provisioned CRM user record and link a Calendly org member.
 *
 * Called by the inviteUser action AFTER WorkOS user + membership + invitation
 * are already created. This ensures the CRM record exists before the user
 * ever signs up.
 *
 * Idempotent: if a user with this workosUserId already exists, returns
 * the existing user's ID without creating a duplicate.
 *
 * @deprecated Use createInvitedUser for new invitation flow. Kept for
 * backwards compatibility with any in-flight invitations.
 */
export const createUserWithCalendlyLink = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    workosUserId: v.string(),
    email: v.string(),
    fullName: v.optional(v.string()),
    role: crmRoleValidator,
    calendlyUserUri: v.optional(v.string()),
    calendlyMemberId: v.optional(v.id("calendlyOrgMembers")),
  },
  handler: async (ctx, args) => {
    const {
      tenantId, workosUserId, email, fullName, role,
      calendlyUserUri, calendlyMemberId,
    } = args;
    const calendlyMember = calendlyMemberId
      ? await ctx.db.get("calendlyOrgMembers", calendlyMemberId)
      : null;
    const resolvedCalendlyUserUri =
      calendlyUserUri ?? calendlyMember?.calendlyUserUri;
    const resolvedCalendlyMemberName = calendlyMember?.name;
    const shouldClearCalendly = role !== "closer";
    if (calendlyMemberId && shouldClearCalendly) {
      throw new Error("Only closers can be linked to Calendly members");
    }
    const canonicalWorkosUserId = canonicalizeWorkosUserId(workosUserId);
    const legacyRawWorkosUserId = getRawWorkosUserId(workosUserId);

    // Idempotency: if user already exists, return existing ID
    let existing = await ctx.db
      .query("users")
      .withIndex("by_workosUserId", (q) => q.eq("workosUserId", canonicalWorkosUserId))
      .unique();
    if (!existing && legacyRawWorkosUserId !== canonicalWorkosUserId) {
      existing = await ctx.db
        .query("users")
        .withIndex("by_workosUserId", (q) => q.eq("workosUserId", legacyRawWorkosUserId))
        .unique();
    }
    if (existing) {
      const wasInactive = existing.isActive === false;
      const roleChanged = existing.role !== role;
      if (shouldClearCalendly) {
        await unlinkCalendlyMemberForUser(ctx, existing);
      }
      await ctx.db.patch("users", existing._id, {
        tenantId,
        workosUserId: canonicalWorkosUserId,
        email,
        fullName: fullName ?? existing.fullName,
        role,
        calendlyUserUri: shouldClearCalendly
          ? undefined
          : (resolvedCalendlyUserUri ?? existing.calendlyUserUri),
        calendlyMemberName:
          shouldClearCalendly
            ? undefined
            : (resolvedCalendlyMemberName ?? existing.calendlyMemberName),
        personalEventTypeUri: shouldClearCalendly
          ? undefined
          : existing.personalEventTypeUri,
        deletedAt: undefined,
        isActive: true,
      });

      if (wasInactive) {
        await emitDomainEvent(ctx, {
          tenantId,
          entityType: "user",
          entityId: existing._id,
          eventType: "user.reactivated",
          source: "system",
          toStatus: "active",
        });
      } else if (roleChanged) {
        await emitDomainEvent(ctx, {
          tenantId,
          entityType: "user",
          entityId: existing._id,
          eventType: "user.role_changed",
          source: "system",
          fromStatus: existing.role,
          toStatus: role,
        });
      }

      if (calendlyMemberId) {
        await ctx.db.patch("calendlyOrgMembers", calendlyMemberId, {
          matchedUserId: existing._id,
        });
      }

      await syncLeadGenWorkerProfile(ctx, existing._id);
      log.info("workos.user.provision_reused", {
        tenantId,
        userId: existing._id,
        role,
        reactivated: wasInactive,
        roleChanged,
        calendlyMemberId,
        calendlyCleared: shouldClearCalendly,
        source: "create_user_with_calendly_link",
      });
      return existing._id;
    }

    // Insert CRM user record
    const userId = await ctx.db.insert("users", {
      tenantId,
      workosUserId: canonicalWorkosUserId,
      email,
      fullName,
      role,
      calendlyUserUri: shouldClearCalendly ? undefined : resolvedCalendlyUserUri,
      calendlyMemberName: shouldClearCalendly
        ? undefined
        : resolvedCalendlyMemberName,
      isActive: true,
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "user",
      entityId: userId,
      eventType: "user.created",
      source: "system",
      toStatus: role,
    });

    // Link the Calendly org member to this user (if selected during invite)
    if (calendlyMemberId) {
      await ctx.db.patch("calendlyOrgMembers", calendlyMemberId, {
        matchedUserId: userId,
      });
      log.info("user.calendly_member.linked", {
        tenantId,
        userId,
        calendlyMemberId,
        source: "create_user_with_calendly_link",
      });
    }

    await syncLeadGenWorkerProfile(ctx, userId);
    return userId;
  },
});

/**
 * Create a CRM user record for an invited team member.
 *
 * Called by the inviteUser action. The workosUserId is a placeholder
 * ("pending:<email>") because the real WorkOS user doesn't exist yet —
 * it will be created when the invitee signs up via the WorkOS invitation.
 *
 * The Calendly org member link is established immediately so the member
 * is "reserved" and can't be claimed by another invite.
 *
 * Idempotent: if a user with this email already exists in this tenant,
 * returns the existing user's ID.
 */
export const createInvitedUser = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    workosUserId: v.string(),
    email: v.string(),
    fullName: v.optional(v.string()),
    role: crmRoleValidator,
    calendlyUserUri: v.optional(v.string()),
    calendlyMemberId: v.optional(v.id("calendlyOrgMembers")),
    invitationStatus: v.union(v.literal("pending"), v.literal("accepted")),
    workosInvitationId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const {
      tenantId, workosUserId, email, fullName, role,
      calendlyUserUri, calendlyMemberId,
      invitationStatus, workosInvitationId,
    } = args;
    const calendlyMember = calendlyMemberId
      ? await ctx.db.get("calendlyOrgMembers", calendlyMemberId)
      : null;
    const resolvedCalendlyUserUri =
      calendlyUserUri ?? calendlyMember?.calendlyUserUri;
    const resolvedCalendlyMemberName = calendlyMember?.name;
    const shouldClearCalendly = role !== "closer";
    if (calendlyMemberId && shouldClearCalendly) {
      throw new Error("Only closers can be linked to Calendly members");
    }

    // Idempotency: check by email + tenant (not workosUserId, since it's a placeholder)
    const existing = await ctx.db
      .query("users")
      .withIndex("by_tenantId_and_email", (q) =>
        q.eq("tenantId", tenantId).eq("email", email),
      )
      .unique();

    if (existing) {
      const wasInactive = existing.isActive === false;
      const roleChanged = existing.role !== role;
      if (shouldClearCalendly) {
        await unlinkCalendlyMemberForUser(ctx, existing);
      }
      await ctx.db.patch("users", existing._id, {
        workosUserId,
        fullName: fullName ?? existing.fullName,
        role,
        calendlyUserUri: shouldClearCalendly
          ? undefined
          : (resolvedCalendlyUserUri ?? existing.calendlyUserUri),
        calendlyMemberName:
          shouldClearCalendly
            ? undefined
            : (resolvedCalendlyMemberName ?? existing.calendlyMemberName),
        personalEventTypeUri: shouldClearCalendly
          ? undefined
          : existing.personalEventTypeUri,
        invitationStatus,
        workosInvitationId,
        deletedAt: undefined,
        isActive: true,
      });

      if (wasInactive) {
        await emitDomainEvent(ctx, {
          tenantId,
          entityType: "user",
          entityId: existing._id,
          eventType: "user.reactivated",
          source: "system",
          toStatus: "active",
        });
      } else if (roleChanged) {
        await emitDomainEvent(ctx, {
          tenantId,
          entityType: "user",
          entityId: existing._id,
          eventType: "user.role_changed",
          source: "system",
          fromStatus: existing.role,
          toStatus: role,
        });
      }

      if (calendlyMemberId) {
        await ctx.db.patch("calendlyOrgMembers", calendlyMemberId, { matchedUserId: existing._id });
      }

      await syncLeadGenWorkerProfile(ctx, existing._id);
      log.info("workos.user.provision_reused", {
        tenantId,
        userId: existing._id,
        role,
        invitationStatus,
        reactivated: wasInactive,
        roleChanged,
        calendlyMemberId,
        calendlyCleared: shouldClearCalendly,
        source: "invite",
      });
      return existing._id;
    }

    // Insert new CRM user record with placeholder workosUserId
    const userId = await ctx.db.insert("users", {
      tenantId,
      workosUserId,
      email,
      fullName,
      role,
      calendlyUserUri: shouldClearCalendly ? undefined : resolvedCalendlyUserUri,
      calendlyMemberName: shouldClearCalendly
        ? undefined
        : resolvedCalendlyMemberName,
      invitationStatus,
      workosInvitationId,
      isActive: true,
    });
    await emitDomainEvent(ctx, {
      tenantId,
      entityType: "user",
      entityId: userId,
      eventType: "user.created",
      source: "admin",
      toStatus: invitationStatus,
    });

    // Link the Calendly org member to this user (if selected during invite)
    if (calendlyMemberId) {
      await ctx.db.patch("calendlyOrgMembers", calendlyMemberId, { matchedUserId: userId });
      log.info("user.calendly_member.linked", {
        tenantId,
        userId,
        calendlyMemberId,
        source: "invite",
      });
    }

    await syncLeadGenWorkerProfile(ctx, userId);
    return userId;
  },
});

export const claimInvitedAccountByEmail = internalMutation({
  args: {
    workosUserId: v.string(),
    orgId: v.string(),
    email: v.string(),
    fullName: v.optional(v.string()),
    profilePictureUrl: v.optional(v.string()),
    profilePictureSyncedAt: v.optional(v.number()),
  },
  handler: async (
    ctx,
    {
      workosUserId,
      orgId,
      email,
      fullName,
      profilePictureUrl,
      profilePictureSyncedAt,
    },
  ) => {
    const normalizedEmail = email.trim().toLowerCase();

    const tenant = await ctx.db
      .query("tenants")
      .withIndex("by_workosOrgId", (q) => q.eq("workosOrgId", orgId))
      .unique();

    if (!tenant) {
      log.warn("workos.user.invite_claim_skipped", {
        reason: "tenant_not_found",
        workosOrgId: orgId,
      });
      return null;
    }

    const pendingUser = await ctx.db
      .query("users")
      .withIndex("by_tenantId_and_email", (q) =>
        q.eq("tenantId", tenant._id).eq("email", normalizedEmail),
      )
      .unique();

    if (!pendingUser) {
      log.info("workos.user.invite_claim_skipped", {
        reason: "no_invited_user",
        tenantId: tenant._id,
      });
      return null;
    }

    if (pendingUser.invitationStatus !== "pending") {
      const alreadyClaimedByCaller = pendingUser.workosUserId === workosUserId;
      log.info("workos.user.invite_claim_skipped", {
        reason: alreadyClaimedByCaller ? "already_claimed" : "not_pending",
        tenantId: tenant._id,
        userId: pendingUser._id,
        invitationStatus: pendingUser.invitationStatus,
      });
      if (alreadyClaimedByCaller) {
        await syncLeadGenWorkerProfile(ctx, pendingUser._id);
        return pendingUser;
      }
      return null;
    }

    await ctx.db.patch("users", pendingUser._id, {
      workosUserId,
      invitationStatus: "accepted",
      fullName: pendingUser.fullName ?? fullName,
      profilePictureUrl,
      profilePictureSyncedAt,
      isActive: true,
      deletedAt: undefined,
    });

    await syncLeadGenWorkerProfile(ctx, pendingUser._id);

    const claimed = await ctx.db.get("users", pendingUser._id);
    log.info("workos.user.invite_claimed", {
      tenantId: tenant._id,
      userId: pendingUser._id,
      role: pendingUser.role,
      hasCalendlyLink: Boolean(pendingUser.calendlyUserUri),
    });

    return claimed;
  },
});

/**
 * Claim a pending invited-user CRM record after completing sign-up.
 *
 * Called from the workspace layout when getCurrentUser returns null for
 * an authenticated user. This happens when an invited user completes
 * sign-up and their JWT contains a real workosUserId, but the CRM
 * record still has a placeholder "pending:<email>".
 *
 * Flow:
 * 1. Extract real workosUserId and orgId from the authenticated identity
 * 2. Find the tenant by orgId
 * 3. Look up the pending CRM user by email + tenantId
 * 4. Patch the real workosUserId and mark as "accepted"
 * 5. Return the user record so the workspace can render immediately
 *
 * Returns null if no pending record is found (genuine "not provisioned" state).
 */
// eslint-disable-next-line @convex-dev/require-access-control -- returns null when signed out; claims only the caller's invite
export const claimInvitedAccount = mutation({
  args: {},
  handler: async (ctx): Promise<Doc<"users"> | null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      log.warn("workos.user.invite_claim_skipped", { reason: "not_authenticated" });
      return null;
    }

    const workosUserId = getCanonicalIdentityWorkosUserId(identity);
    if (!workosUserId) {
      log.warn("workos.user.invite_claim_skipped", { reason: "missing_workos_user_id" });
      return null;
    }

    const orgId = getIdentityOrgId(identity);
    if (!orgId) {
      log.warn("workos.user.invite_claim_skipped", { reason: "missing_org_id" });
      return null;
    }

    const email = identity.email;
    if (!email || typeof email !== "string") {
      log.warn("workos.user.invite_claim_skipped", { reason: "missing_email" });
      return null;
    }

    return await ctx.runMutation(
      internal.workos.userMutations.claimInvitedAccountByEmail,
      {
        workosUserId,
        orgId,
        email,
        fullName: typeof identity.name === "string" ? identity.name : undefined,
      },
    );
  },
});

export const normalizeStoredWorkosUserIds = internalMutation({
  args: {},
  handler: async (ctx) => {
    const startedAt = Date.now();
    const updatedUsers: Array<{
      userId: string;
      from: string;
      to: string;
    }> = [];

    for await (const user of ctx.db.query("users")) {
      const canonicalWorkosUserId = canonicalizeWorkosUserId(user.workosUserId);
      if (canonicalWorkosUserId === user.workosUserId) {
        continue;
      }

      await ctx.db.patch("users", user._id, {
        workosUserId: canonicalWorkosUserId,
      });
      updatedUsers.push({
        userId: user._id,
        from: user.workosUserId,
        to: canonicalWorkosUserId,
      });
    }

    log.info("workos.user.ids_normalized", {
      updatedCount: updatedUsers.length,
      durationMs: Date.now() - startedAt,
    });

    return {
      updatedCount: updatedUsers.length,
      updatedUsers,
    };
  },
});

/**
 * Update a CRM user's role.
 * Called by updateUserRole action after updating WorkOS membership.
 */
export const updateRole = internalMutation({
  args: {
    userId: v.id("users"),
    role: crmRoleValidator,
  },
  handler: async (ctx, { userId, role }) => {
    const existing = await ctx.db.get("users", userId);
    if (!existing) {
      throw new Error("User not found");
    }
    // The member a change away from closer unlinks, so the role's Undo can link it again.
    const unlinkedCalendlyMemberId = role !== "closer" ? await unlinkCalendlyMemberForUser(ctx, existing) : null;
    await ctx.db.patch("users", userId, {
      role,
      calendlyUserUri: role !== "closer" ? undefined : existing.calendlyUserUri,
      calendlyMemberName:
        role !== "closer" ? undefined : existing.calendlyMemberName,
      personalEventTypeUri:
        role !== "closer" ? undefined : existing.personalEventTypeUri,
      closerLinkInPortalAt:
        role !== "closer" ? undefined : existing.closerLinkInPortalAt,
    });
    if (existing.role !== role) {
      if (existing.role === "closer") await releaseCalvanaHost(ctx, existing);
      await emitDomainEvent(ctx, {
        tenantId: existing.tenantId,
        entityType: "user",
        entityId: userId,
        eventType: "user.role_changed",
        source: "admin",
        fromStatus: existing.role,
        toStatus: role,
      });
    }
    await syncLeadGenWorkerProfile(ctx, userId);
    await disconnectFathomIfNotCloser(ctx, userId);
    return { unlinkedCalendlyMemberId };
  },
});

/**
 * Update a CRM user's role AND their stored WorkOS invitation ID.
 * Called by updateUserRole when re-sending a pending invitation with a new role.
 */
export const updateRoleAndInvitation = internalMutation({
  args: {
    userId: v.id("users"),
    role: crmRoleValidator,
    workosInvitationId: v.string(),
  },
  handler: async (ctx, { userId, role, workosInvitationId }) => {
    const existing = await ctx.db.get("users", userId);
    if (!existing) {
      throw new Error("User not found");
    }
    // The member a change away from closer unlinks, so the role's Undo can link it again.
    const unlinkedCalendlyMemberId = role !== "closer" ? await unlinkCalendlyMemberForUser(ctx, existing) : null;
    await ctx.db.patch("users", userId, {
      role,
      workosInvitationId,
      calendlyUserUri: role !== "closer" ? undefined : existing.calendlyUserUri,
      calendlyMemberName:
        role !== "closer" ? undefined : existing.calendlyMemberName,
      personalEventTypeUri:
        role !== "closer" ? undefined : existing.personalEventTypeUri,
      closerLinkInPortalAt:
        role !== "closer" ? undefined : existing.closerLinkInPortalAt,
    });
    if (existing.role !== role) {
      if (existing.role === "closer") await releaseCalvanaHost(ctx, existing);
      await emitDomainEvent(ctx, {
        tenantId: existing.tenantId,
        entityType: "user",
        entityId: userId,
        eventType: "user.role_changed",
        source: "admin",
        fromStatus: existing.role,
        toStatus: role,
      });
    }
    await syncLeadGenWorkerProfile(ctx, userId);
    await disconnectFathomIfNotCloser(ctx, userId);
    return { unlinkedCalendlyMemberId };
  },
});

/** The invitation's historical host stays on each meeting. Reinstating
 * access must not silently reactivate an old or reserved external identity. */
async function releaseCalvanaHost(ctx:MutationCtx, user: Doc<"users">) {
  const conn=await getCalvana(ctx,user.tenantId);
  if (!conn?.mappings?.hosts.some(h=>h.userId===user._id)) return;
  const tenant=await ctx.db.get("tenants",user.tenantId);
  if (!tenant) throw new Error("Workspace not found");
  const mappings={...conn.mappings,hosts:conn.mappings.hosts.filter(h=>h.userId!==user._id)};
  await ctx.db.patch("calvanaConnections",conn._id,{mappings});
  await ctx.db.patch("tenants",tenant._id,{bookingProviderVersion:(tenant.bookingProviderVersion ?? 0)+1});
  await emitDomainEvent(ctx,{tenantId:tenant._id,entityType:"user",entityId:user._id,
    eventType:"user.calvana_host_unlinked",source:"system"});
}

/**
 * Remove a CRM user and unlink their Calendly org member.
 * Called by removeUser action after removing WorkOS membership.
 */
export const removeUser = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get("users", userId);
    if (!user) {
      log.warn("workos.user.remove_skipped", { reason: "user_not_found", userId });
      return;
    }
    if (user.isActive === false) {
      log.info("workos.user.remove_skipped", {
        reason: "already_deactivated",
        tenantId: user.tenantId,
        userId,
      });
      return;
    }

    const now = Date.now();

    await releaseCalvanaHost(ctx, user);
    // Unlink Calendly org member (if linked)
    if (user.calendlyUserUri) {
      const member = await ctx.db
        .query("calendlyOrgMembers")
        .withIndex("by_tenantId_and_calendlyUserUri", (q) =>
          q.eq("tenantId", user.tenantId).eq("calendlyUserUri", user.calendlyUserUri!)
        )
        .unique();
      if (member) {
        await ctx.db.patch("calendlyOrgMembers", member._id, { matchedUserId: undefined });
        log.info("user.calendly_member.unlinked", {
          tenantId: user.tenantId,
          userId,
          previousMemberId: member._id,
          reason: "user_deactivated",
        });
      }
    }

    await ctx.db.patch("users", userId, {
      deletedAt: now,
      isActive: false,
      // Out of the DM portal for good: a reactivated closer needs an admin to
      // switch their closer link on again.
      closerLinkInPortalAt: undefined,
    });
    await emitDomainEvent(ctx, {
      tenantId: user.tenantId,
      entityType: "user",
      entityId: userId,
      eventType: "user.deactivated",
      source: "admin",
      fromStatus: user.role,
      toStatus: "inactive",
      occurredAt: now,
    });
    await syncLeadGenWorkerProfile(ctx, userId);
    await disconnectFathomIfNotCloser(ctx, userId);
  },
});

const ANOTHER_ACTIVE_LOGIN =
  "This person already has another active login. Deactivate that one before reactivating this one.";

// A human holds one active login (see mergeTeamMembers); a removed login
// joined into someone who has one can't come back alongside it.
async function hasAnotherActiveLogin(ctx: QueryCtx | MutationCtx, user: Doc<"users">) {
  if (!user.teamMemberId) return false;
  const logins = await memberLogins(ctx, user.tenantId, user.teamMemberId);
  return logins.some((login) => login._id !== user._id && isActiveLogin(login));
}

/** Why reactivateUser can't bring this user back, checked before WorkOS. */
export const getReactivationBlocker = internalQuery({
  args: { userId: v.id("users") },
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get("users", userId);
    if (!user) return null;
    return (await hasAnotherActiveLogin(ctx, user)) ? ANOTHER_ACTIVE_LOGIN : null;
  },
});

/**
 * Give a deactivated CRM user their access back, after the reactivateUser
 * action restored their WorkOS membership or sent a new invitation.
 *
 * Undoes removeUser on the same row, so their meetings, deals and payments
 * come back with them. A closer gets their Calendly member back unless
 * someone else was linked to it meanwhile or it's gone; then the link is
 * cleared for an admin to choose again. The DM portal link stays off (see removeUser), and a
 * Fathom connection is the closer's to reconnect.
 */
export const reactivateUser = internalMutation({
  args: {
    userId: v.id("users"),
    actorUserId: v.id("users"),
    // Set when they never signed up, or their WorkOS account is gone: they
    // come back as a pending invitation for the claim flow to finish.
    invitation: v.optional(
      v.object({
        workosUserId: v.string(),
        workosInvitationId: v.string(),
      }),
    ),
  },
  handler: async (ctx, { userId, actorUserId, invitation }) => {
    const user = await ctx.db.get("users", userId);
    if (!user) {
      throw new Error("User not found");
    }
    if (isActiveLogin(user)) {
      log.info("workos.user.reactivate_skipped", {
        reason: "already_active",
        tenantId: user.tenantId,
        userId,
      });
      return { reactivated: false, calendly: "unchanged" as const };
    }
    if (await hasAnotherActiveLogin(ctx, user)) {
      throw expectedError("team.reactivate_conflict", ANOTHER_ACTIVE_LOGIN);
    }

    let calendly: "unchanged" | "relinked" | "cleared" = "unchanged";
    let calendlyFields: Partial<Doc<"users">> = {};
    if (user.role === "closer" && user.calendlyUserUri) {
      const member = await ctx.db
        .query("calendlyOrgMembers")
        .withIndex("by_tenantId_and_calendlyUserUri", (q) =>
          q.eq("tenantId", user.tenantId).eq("calendlyUserUri", user.calendlyUserUri!),
        )
        .unique();
      if (member && (member.matchedUserId === undefined || member.matchedUserId === userId)) {
        await ctx.db.patch("calendlyOrgMembers", member._id, { matchedUserId: userId });
        calendly = "relinked";
        log.info("user.calendly_member.linked", {
          tenantId: user.tenantId,
          userId,
          calendlyMemberId: member._id,
          source: "reactivate",
        });
      } else {
        // Someone else took this Calendly member while they were away, or
        // it left the Calendly organization.
        calendlyFields = {
          calendlyUserUri: undefined,
          calendlyMemberName: undefined,
          personalEventTypeUri: undefined,
        };
        calendly = "cleared";
      }
    }

    await ctx.db.patch("users", userId, {
      ...calendlyFields,
      ...(invitation
        ? {
            workosUserId: invitation.workosUserId,
            invitationStatus: "pending" as const,
            workosInvitationId: invitation.workosInvitationId,
          }
        : {}),
      isActive: true,
      deletedAt: undefined,
    });
    await emitDomainEvent(ctx, {
      tenantId: user.tenantId,
      entityType: "user",
      entityId: userId,
      eventType: "user.reactivated",
      source: "admin",
      actorUserId,
      fromStatus: "inactive",
      toStatus: invitation ? "pending" : "active",
    });
    await syncLeadGenWorkerProfile(ctx, userId);
    log.info("workos.user.reactivated", {
      tenantId: user.tenantId,
      userId,
      role: user.role,
      pendingInvitation: Boolean(invitation),
      calendly,
    });
    return { reactivated: true, calendly };
  },
});
