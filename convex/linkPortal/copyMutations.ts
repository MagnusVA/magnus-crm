import { v } from "convex/values";
import { internal } from "../_generated/api";
import { sha256Hex } from "../lib/secretBox";
import { hostedLink } from "../calvana/catalog";
import { formLinks } from "../calvana/links";
import { checkNewBooking } from "../lib/bookingProvider";
import { requirePortalLead } from "./leadSession";
import { PORTAL_LINK_COPIED, recordPortalTouch } from "./portalTouches";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { buildCloserLinkUrl, closerCalendarUrl, isLinkCode } from "../lib/closerLinks";
import { isInPortal, readCloserLinkState } from "../lib/closerLinkData";
import { isActiveLogin } from "../lib/teamMembers";
import { canTeamUseEventType } from "../lib/attribution/teamEventTypeRoutes";
import { isPortalBookable } from "../lib/eventTypeBookability";
import { linkIssue } from "../lib/bookingSetup/coverage";
import {
  canTeamLinkEventType,
  isCoverageMigrated,
} from "../lib/bookingSetup/coverageData";
import { expectedError } from "../lib/observability/errors";
import { log } from "../lib/observability/log";

async function guardCopy(ctx: MutationCtx, tenant: Awaited<ReturnType<typeof getTenant>>, provider:"calendly"|"calvana", version?: number) {
  try {
    await checkNewBooking(ctx,tenant,provider,version);
  } catch {
    throw expectedError("link_portal.booking_changed","Booking settings changed. Refresh the portal.");
  }
}

function getTenant(ctx: MutationCtx, tenantId:Id<"tenants">) {
  return ctx.db.get("tenants",tenantId);
}

function tracked(base:string,source:string,medium:string,campaign:string) {
  const link = new URL(base);
  if (!["http:","https:"].includes(link.protocol) || link.username || link.password || source.trim().toLowerCase()==="ptdom") {
    throw new Error("This address is not available.");
  }
  link.searchParams.set("utm_source",source);
  link.searchParams.set("utm_medium",medium);
  link.searchParams.set("utm_campaign",campaign);
  return link;
}

// The same limits as portal notes and edits (leadMutations.ts): per DM
// closer per minute, plus a tenant-wide flood guard.
const COPY_RATE_WINDOW_MS = 60_000;
const COPY_RATE_MAX_PER_DM_CLOSER = 10;
const COPY_RATE_TENANT_FLOOD_LIMIT = 50;

/** The portal session still holds: the portal is on, at this path, at this session version. */
async function assertPortalSession(
  ctx: MutationCtx,
  args: { tenantId: Id<"tenants">; publicSlug: string; sessionVersion: number },
) {
    const config = await ctx.db
      .query("linkPortalConfigs")
      .withIndex("by_tenantId", (q) => q.eq("tenantId", args.tenantId))
      .unique();
    if (
      !config ||
      !config.isEnabled ||
      config.publicSlug !== args.publicSlug ||
      config.sessionVersion !== args.sessionVersion
    ) {
      log.warn("link_portal.session.rejected", {
        reason: !config
          ? "portal_not_found"
          : !config.isEnabled
            ? "portal_disabled"
            : config.publicSlug !== args.publicSlug
              ? "slug_rotated"
              : "session_version_stale",
        tenantId: args.tenantId,
        sessionVersion: args.sessionVersion,
      });
      throw new Error("Portal session is no longer valid.");
    }
}

/** The DM setter copying a link, their active team and the campaign. */
async function loadCopyContext(
  ctx: MutationCtx,
  args: {
    tenantId: Id<"tenants">;
    dmCloserId: Id<"dmClosers">;
    campaignPresetId: Id<"linkPortalCampaignPresets">;
  },
) {
  const [dmCloser, campaign] = await Promise.all([
    ctx.db.get("dmClosers", args.dmCloserId),
    ctx.db.get("linkPortalCampaignPresets", args.campaignPresetId),
  ]);
  if (!dmCloser || dmCloser.tenantId !== args.tenantId || !dmCloser.isActive) {
    throw new Error("DM closer is not available.");
  }
  const team = await ctx.db.get("attributionTeams", dmCloser.teamId);
  if (!team || team.tenantId !== args.tenantId || !team.isActive) {
    throw new Error("Attribution team is not available.");
  }
  if (!campaign || campaign.tenantId !== args.tenantId || !campaign.isActive) {
    throw new Error("Campaign preset is not available.");
  }
  return { dmCloser, team, campaign };
}

/** Per DM closer per minute, plus a tenant-wide flood guard. Throws when over. */
async function assertCopyRateLimit(
  ctx: MutationCtx,
  args: { tenantId: Id<"tenants">; dmCloserId: Id<"dmClosers">; sessionIdHash: string },
) {
    const now = Date.now();
    const recentCopies = await ctx.db
      .query("linkPortalCopyEvents")
      .withIndex("by_tenantId_and_copiedAt", (q) =>
        q.eq("tenantId", args.tenantId).gte("copiedAt", now - COPY_RATE_WINDOW_MS).lte("copiedAt", now),
      )
      .order("desc")
      .take(COPY_RATE_TENANT_FLOOD_LIMIT);
    const dmCloserRecentCount = recentCopies.filter((copy) => copy.dmCloserId === args.dmCloserId).length;
    if (
      dmCloserRecentCount >= COPY_RATE_MAX_PER_DM_CLOSER ||
      recentCopies.length >= COPY_RATE_TENANT_FLOOD_LIMIT
    ) {
      log.warn("link_portal.copy.rate_limited", {
        reason: recentCopies.length >= COPY_RATE_TENANT_FLOOD_LIMIT ? "tenant_flood" : "dm_closer_limit",
        tenantId: args.tenantId,
        dmCloserId: args.dmCloserId,
        sessionIdHash: args.sessionIdHash,
        dmCloserRecentCount,
        tenantRecentCount: recentCopies.length,
      });
      throw expectedError("link_portal.copy_rate_limited", "Too many links in a short time. Try again in a minute.");
    }
    return now;
}

export const insertCopyEvent = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    publicSlug: v.string(),
    sessionVersion: v.number(),
    sessionIdHash: v.string(),
    eventTypeConfigId: v.id("eventTypeConfigs"),
    dmCloserId: v.id("dmClosers"),
    campaignPresetId: v.id("linkPortalCampaignPresets"),
  },
  handler: async (ctx, args) => {
    await assertPortalSession(ctx, args);

    const [tenant, eventTypeConfig, dmCloser, campaign] = await Promise.all([
      ctx.db.get("tenants", args.tenantId),
      ctx.db.get("eventTypeConfigs", args.eventTypeConfigId),
      ctx.db.get("dmClosers", args.dmCloserId),
      ctx.db.get("linkPortalCampaignPresets", args.campaignPresetId),
    ]);
    await guardCopy(ctx,tenant,"calendly");
    const onCoverage = tenant !== null && isCoverageMigrated(tenant);

    if (
      !eventTypeConfig ||
      eventTypeConfig.tenantId !== args.tenantId ||
      // On booking coverage a cell publishes the event type; the team check
      // below decides. linkPortalEnabled is the legacy switch.
      (onCoverage
        ? linkIssue(eventTypeConfig) !== null ||
          eventTypeConfig.bookingProgramMappingStatus !== "mapped"
        : !isPortalBookable(eventTypeConfig))
    ) {
      throw new Error("Portal event type is not available.");
    }

    const bookingProgramId = eventTypeConfig.bookingProgramId;
    if (!bookingProgramId) {
      throw new Error("Portal event type is not available.");
    }

    const bookingProgram = await ctx.db.get("tenantPrograms", bookingProgramId);
    if (
      !bookingProgram ||
      bookingProgram.tenantId !== args.tenantId ||
      bookingProgram.archivedAt !== undefined
    ) {
      throw new Error("Portal event type is not available.");
    }

    if (!dmCloser || dmCloser.tenantId !== args.tenantId || !dmCloser.isActive) {
      throw new Error("DM closer is not available.");
    }

    const team = await ctx.db.get("attributionTeams", dmCloser.teamId);
    if (!team || team.tenantId !== args.tenantId || !team.isActive) {
      throw new Error("Attribution team is not available.");
    }

    const teamCanUse = onCoverage
      ? await canTeamLinkEventType(ctx, {
          tenantId: args.tenantId,
          team,
          eventTypeConfig,
        })
      : await canTeamUseEventType(ctx, {
          tenantId: args.tenantId,
          teamId: team._id,
          eventTypeConfig,
        });
    if (!teamCanUse) {
      log.warn("link_portal.copy.team_event_type_rejected", {
        tenantId: args.tenantId,
        teamId: team._id,
        eventTypeConfigId: eventTypeConfig._id,
      });
      throw new Error("Portal event type is not available for this team.");
    }

    if (!campaign || campaign.tenantId !== args.tenantId || !campaign.isActive) {
      throw new Error("Campaign preset is not available.");
    }

    const now = await assertCopyRateLimit(ctx, {
      tenantId: args.tenantId,
      dmCloserId: dmCloser._id,
      sessionIdHash: args.sessionIdHash,
    });

    return await ctx.db.insert("linkPortalCopyEvents", {
      tenantId: args.tenantId,
      sessionIdHash: args.sessionIdHash,
      eventTypeConfigId: eventTypeConfig._id,
      bookingProgramId,
      attributionTeamId: team._id,
      dmCloserId: dmCloser._id,
      campaignPresetId: campaign._id,
      utmCampaign: campaign.utmCampaign,
      copiedAt: now,
    });
  },
});

/**
 * A closer link copied in the DM portal: checks everything the link depends
 * on, logs the copy, and returns the link. The portal copies only what this
 * returns, so a closer switched off or deactivated after the page loaded
 * can't be copied from a stale page.
 */
export const insertCloserLinkCopy = internalMutation({
  args: {
    tenantId: v.id("tenants"),
    publicSlug: v.string(),
    sessionVersion: v.number(),
    sessionIdHash: v.string(),
    expectedVersion: v.optional(v.number()),
    phoneCloserUserId: v.id("users"),
    programId: v.id("tenantPrograms"),
    dmCloserId: v.id("dmClosers"),
    campaignPresetId: v.id("linkPortalCampaignPresets"),
  },
  handler: async (ctx, args) => {
    await assertPortalSession(ctx, args);
    await guardCopy(ctx,await getTenant(ctx,args.tenantId),"calendly",args.expectedVersion);
    const { dmCloser, team, campaign } = await loadCopyContext(ctx, args);

    const phoneCloser = await ctx.db.get("users", args.phoneCloserUserId);
    if (
      !phoneCloser ||
      phoneCloser.tenantId !== args.tenantId ||
      phoneCloser.role !== "closer" ||
      !isActiveLogin(phoneCloser)
    ) {
      throw expectedError("link_portal.closer_unavailable", "This closer is no longer available.");
    }
    const state = await readCloserLinkState(ctx, phoneCloser);
    const calendarUrl = state.config ? closerCalendarUrl(state.config) : undefined;
    if (!isInPortal(phoneCloser, state) || !state.config || !calendarUrl) {
      log.warn("link_portal.closer_link.rejected", {
        tenantId: args.tenantId,
        phoneCloserUserId: phoneCloser._id,
        status: state.status,
        inPortal: phoneCloser.closerLinkInPortalAt !== undefined,
      });
      throw expectedError("link_portal.closer_unavailable", "This closer is no longer available.");
    }

    const program = await ctx.db.get("tenantPrograms", args.programId);
    if (
      !program ||
      program.tenantId !== args.tenantId ||
      program.archivedAt !== undefined ||
      !program.linkCode ||
      !isLinkCode(program.linkCode)
    ) {
      throw expectedError("link_portal.program_unavailable", "This program is no longer available.");
    }

    const now = await assertCopyRateLimit(ctx, {
      tenantId: args.tenantId,
      dmCloserId: dmCloser._id,
      sessionIdHash: args.sessionIdHash,
    });

    const url = buildCloserLinkUrl({
      calendarUrl,
      teamUtmSource: team.utmSource,
      dmCloserUtmMedium: dmCloser.utmMedium,
      utmCampaign: campaign.utmCampaign,
      programLinkCode: program.linkCode,
    });
    const copyEventId = await ctx.db.insert("linkPortalCopyEvents", {
      tenantId: args.tenantId,
      sessionIdHash: args.sessionIdHash,
      eventTypeConfigId: state.config._id,
      bookingProgramId: program._id,
      attributionTeamId: team._id,
      dmCloserId: dmCloser._id,
      campaignPresetId: campaign._id,
      utmCampaign: campaign.utmCampaign,
      copiedAt: now,
      linkHostUserId: phoneCloser._id,
    });
    return { copyEventId, url };
  },
});

const issue = {
  tenantId:v.id("tenants"), publicSlug:v.string(), sessionVersion:v.number(),
  sessionIdHash:v.string(), dmCloserId:v.id("dmClosers"),
  campaignPresetId:v.id("linkPortalCampaignPresets"), expectedVersion:v.number(),
};

export const issueProgram = internalMutation({
  args:{...issue,eventTypeConfigId:v.id("eventTypeConfigs")},
  handler:async(ctx,{expectedVersion,...args}):Promise<{url:string}>=>{
    await guardCopy(ctx,await getTenant(ctx,args.tenantId),"calendly",expectedVersion);
    // The existing audit validates the portal session and exact active
    // team/program coverage inside this same transaction.
    await ctx.runMutation(internal.linkPortal.copyMutations.insertCopyEvent,args);
    const [{dmCloser,team,campaign},event] = await Promise.all([
      loadCopyContext(ctx,args),ctx.db.get("eventTypeConfigs",args.eventTypeConfigId),
    ]);
    if (!event?.bookingBaseUrl || event.tenantId!==args.tenantId) throw new Error("Booking link unavailable.");
    const url = tracked(event.bookingBaseUrl,team.utmSource,dmCloser.utmMedium,campaign.utmCampaign);
    return {url:url.toString()};
  },
});

export const issueForm = internalMutation({
  args:{...issue,formId:v.string(),requestId:v.string(),leadId:v.optional(v.id("leads"))},
  handler:async(ctx,args)=>{
    await assertPortalSession(ctx,args);
    const {tenantId,requestId,sessionIdHash,expectedVersion,leadId} = args;
    await guardCopy(ctx,await getTenant(ctx,tenantId),"calvana",expectedVersion);
    if (!/^[\w-]{12,128}$/.test(requestId)) throw new Error("Invalid copy request.");
    const {dmCloser,team,campaign} = await loadCopyContext(ctx,args);
    if (leadId) await requirePortalLead(ctx,{tenantId,leadId});
    const form = (await formLinks(ctx,tenantId)).find(f=>
      f.formId===args.formId && f.purpose!=="return" && f.teamIds.includes(team._id));
    if (!form) throw expectedError("link_portal.form_unavailable","Choose a current form for this team.");
    const base = hostedLink(form.url);
    if (!base) throw expectedError("link_portal.form_unavailable","This booking address is unavailable.");
    const url = tracked(base,team.utmSource,dmCloser.utmMedium,campaign.utmCampaign);
    if (form.purpose==="personal" && form.linkCode) url.searchParams.set("utm_content",form.linkCode);

    const urlFingerprint = await sha256Hex(url.toString());
    // A reusable campaign URL has no claim token. Count a retry once and
    // refuse to substitute an edited preset or a newly assigned program.
    const existing = await ctx.db.query("linkPortalCopyEvents")
      .withIndex("by_tenantId_and_sessionIdHash_and_requestId",q=>q.eq("tenantId",tenantId)
        .eq("sessionIdHash",sessionIdHash).eq("requestId",requestId)).unique();
    if (existing) {
      if (existing.urlFingerprint!==urlFingerprint || existing.dmCloserId!==dmCloser._id || existing.campaignPresetId!==campaign._id ||
          existing.attributionTeamId!==team._id || existing.calvanaFormId!==form.formId ||
          existing.bookingProviderVersion!==expectedVersion || existing.leadId!==leadId) {
        throw expectedError("link_portal.booking_changed","Refresh before copying this link.");
      }
    } else {
      const copiedAt = await assertCopyRateLimit(ctx,args);
      await ctx.db.insert("linkPortalCopyEvents",{
        tenantId,sessionIdHash,requestId,urlFingerprint,calvanaFormId:form.formId,calvanaFormName:form.name,
        bookingProviderVersion:expectedVersion,bookingProgramId:form.programId,
        attributionTeamId:team._id,dmCloserId:dmCloser._id,linkHostUserId:form.hostId,
        campaignPresetId:campaign._id,utmCampaign:campaign.utmCampaign,leadId,copiedAt,
      });
      if (leadId) await recordPortalTouch(ctx,{
        tenantId,leadId,dmCloser,eventType:PORTAL_LINK_COPIED,at:copiedAt,
        metadata:{formId:form.formId,programId:form.programId,campaignPresetId:campaign._id},
      });
    }
    return {url:url.toString()};
  },
});
