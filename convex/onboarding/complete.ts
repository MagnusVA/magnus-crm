import { v } from "convex/values";
import { mutation } from "../_generated/server";
import { Id } from "../_generated/dataModel";
import { getIdentityOrgId } from "../lib/identity";
import {
  log,
  logRequestContext,
  reportError,
} from "../lib/observability/log";
import { rejectRequest } from "../lib/observability/errors";
import { validateRequiredString } from "../lib/validation";
import {
  getCanonicalIdentityWorkosUserId,
  getRawWorkosUserId,
  getWorkosUserIdCandidates,
} from "../lib/workosUserId";
import { requireIdentity } from "../requireIdentity";
import { internal } from "../_generated/api";
import { sha256Hex } from "../lib/secretBox";
import { ensureUserTeamMember } from "../lib/teamMembers";

export const redeemInviteAndCreateUser = mutation({
  args: {
    workosOrgId: v.string(),
    inviteToken: v.optional(v.string()),
  },
  handler: async (ctx, { workosOrgId, inviteToken }) => {
    const orgIdValidation = validateRequiredString(workosOrgId, {
      fieldName: "WorkOS organization ID",
    });
    if (!orgIdValidation.valid) {
      throw new Error(orgIdValidation.error);
    }

    const normalizedWorkosOrgId = workosOrgId.trim();
    const identity = await requireIdentity(ctx);

    const workosUserId = getCanonicalIdentityWorkosUserId(identity) ?? "";
    const userIdValidation = validateRequiredString(workosUserId, {
      fieldName: "WorkOS user ID",
    });
    if (!userIdValidation.valid) {
      throw new Error(userIdValidation.error);
    }

    const identityOrgId = getIdentityOrgId(identity);
    if (!identityOrgId || identityOrgId !== normalizedWorkosOrgId) {
      throw rejectRequest("auth.organization_mismatch", "Not authorized", {
        flow: "onboarding",
        identityOrgId,
      });
    }

    const tenant = await ctx.db
      .query("tenants")
      .withIndex("by_workosOrgId", (q) => q.eq("workosOrgId", identityOrgId))
      .unique();

    if (!tenant) {
      throw new Error("No tenant found for this organization");
    }

    if (tenant.status === "invite_expired" ||
        (tenant.status === "pending_signup" && Date.now() > tenant.inviteExpiresAt)) {
      throw new Error("This invitation has expired. Request a new invite.");
    }
    if (tenant.status === "suspended") throw new Error("This workspace is suspended.");

    let existingUser = null;
    for (const candidateWorkosUserId of getWorkosUserIdCandidates(workosUserId)) {
      existingUser = await ctx.db
        .query("users")
        .withIndex("by_workosUserId", (q) => q.eq("workosUserId", candidateWorkosUserId))
        .unique();
      if (existingUser) {
        break;
      }
    }

    // React can retry redemption after the original invite has expired. Only
    // the same active owner may resume an already-claimed setup.
    if (tenant.status !== "pending_signup" || tenant.inviteRedeemedAt !== undefined || tenant.tenantOwnerId) {
      if (!existingUser || existingUser.tenantId !== tenant._id || !existingUser.isActive ||
          existingUser.deletedAt || existingUser._id !== tenant.tenantOwnerId || existingUser.role !== "tenant_master") {
        throw new Error("Only the workspace owner can resume this setup.");
      }
      return { tenantId: tenant._id, companyName: tenant.companyName, alreadyRedeemed: true, status: tenant.status };
    }

    // A WorkOS access token can omit email. In that case require possession
    // of the original invitation, including across the sign-up redirect.
    const matchesInvite = identity.email
      ? identity.email.trim().toLowerCase() === tenant.contactEmail.trim().toLowerCase()
      : !!inviteToken && inviteToken.length <= 4096 && await sha256Hex(inviteToken) === tenant.inviteTokenHash;
    if (!matchesInvite) {
      throw new Error("Sign in with the invited email to claim this workspace.");
    }
    let userId: Id<"users">;

    if (!existingUser) {
      userId = await ctx.db.insert("users", {
        tenantId: tenant._id,
        workosUserId,
        email: identity.email ?? tenant.contactEmail,
        fullName: identity.name ?? undefined,
        role: "tenant_master",
        isActive: true,
      });
      await ensureUserTeamMember(ctx, userId);
    } else {
      userId = existingUser._id;
      const userPatch: {
        deletedAt?: undefined;
        isActive?: boolean;
        teamMemberId?: undefined;
        tenantId?: Id<"tenants">;
        workosUserId?: string;
      } = {};
      if (existingUser.tenantId !== tenant._id) {
        // User exists in a different tenant — update to current tenant
        userPatch.tenantId = tenant._id;
        // A team member belongs to one tenant, so the user gets a new one.
        userPatch.teamMemberId = undefined;
        reportError(
          "onboarding.user_tenant_reassigned",
          new Error("Existing user moved to another tenant during onboarding"),
          {
            severity: "warning",
            fingerprint: "onboarding.user_tenant_reassigned",
            fromTenantId: existingUser.tenantId,
            toTenantId: tenant._id,
            userId: existingUser._id,
          },
        );
      }
      if (existingUser.workosUserId !== workosUserId) {
        userPatch.workosUserId = workosUserId;
      }
      if (existingUser.isActive === false) {
        userPatch.isActive = true;
        userPatch.deletedAt = undefined;
      }
      if (Object.keys(userPatch).length > 0) {
        await ctx.db.patch("users", existingUser._id, userPatch);
      }
      await ensureUserTeamMember(ctx, userId);
    }

    logRequestContext({
      distinctId: getRawWorkosUserId(workosUserId),
      tenantId: tenant._id,
      workosOrgId: identityOrgId,
      userId,
      role: existingUser?.role ?? "tenant_master",
    });

    await ctx.db.patch("tenants", tenant._id, {
      tenantOwnerId: userId,
      inviteRedeemedAt: Date.now(),
      status: "pending_calendly",
    });
    await ctx.scheduler.runAfter(0, internal.workos.roles.assignRoleToMembership, {
      workosUserId,
      organizationId: tenant.workosOrgId,
      roleSlug: "owner",
    });

    log.info("onboarding.invite_redeemed", {
      tenantId: tenant._id,
      userId,
      userCreated: !existingUser,
      alreadyRedeemed: false,
      status: "pending_calendly" as const,
      roleAssignmentScheduled: true,
    });
    return {
      tenantId: tenant._id,
      companyName: tenant.companyName,
      alreadyRedeemed: false,
      status: "pending_calendly" as const,
    };
  },
});
