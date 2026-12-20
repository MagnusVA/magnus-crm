"use node";

import { createHash } from "node:crypto";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { action } from "../_generated/server";
import { verifyPortalSessionToken } from "./sessionToken";

function hashSessionId(jti: string) {
  return createHash("sha256").update(jti).digest("base64url");
}

export const recordCopyEvent = action({
  args: {
    portalSlug: v.string(),
    sessionToken: v.string(),
    eventTypeConfigId: v.id("eventTypeConfigs"),
    dmCloserId: v.id("dmClosers"),
    campaignPresetId: v.id("linkPortalCampaignPresets"),
  },
  handler: async (ctx, args): Promise<Id<"linkPortalCopyEvents">> => {
    const session = await verifyPortalSessionToken(args.sessionToken, args.portalSlug);

    return await ctx.runMutation(
      internal.linkPortal.copyMutations.insertCopyEvent,
      {
        tenantId: session.tenantId,
        publicSlug: args.portalSlug,
        sessionVersion: session.sessionVersion,
        sessionIdHash: hashSessionId(session.jti),
        eventTypeConfigId: args.eventTypeConfigId,
        dmCloserId: args.dmCloserId,
        campaignPresetId: args.campaignPresetId,
      },
    );
  },
});

/**
 * A closer link from the portal: the server checks the closer, the program
 * and the setter, logs the copy, and returns the link to copy.
 */
export const recordCloserLinkCopy = action({
  args: {
    portalSlug: v.string(),
    sessionToken: v.string(),
    expectedVersion: v.optional(v.number()),
    phoneCloserUserId: v.id("users"),
    programId: v.id("tenantPrograms"),
    dmCloserId: v.id("dmClosers"),
    campaignPresetId: v.id("linkPortalCampaignPresets"),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ copyEventId: Id<"linkPortalCopyEvents">; url: string }> => {
    const session = await verifyPortalSessionToken(args.sessionToken, args.portalSlug);

    return await ctx.runMutation(
      internal.linkPortal.copyMutations.insertCloserLinkCopy,
      {
        tenantId: session.tenantId,
        publicSlug: args.portalSlug,
        sessionVersion: session.sessionVersion,
        sessionIdHash: hashSessionId(session.jti),
        expectedVersion: args.expectedVersion,
        phoneCloserUserId: args.phoneCloserUserId,
        programId: args.programId,
        dmCloserId: args.dmCloserId,
        campaignPresetId: args.campaignPresetId,
      },
    );
  },
});

const issue = {
  portalSlug:v.string(),sessionToken:v.string(),dmCloserId:v.id("dmClosers"),
  campaignPresetId:v.id("linkPortalCampaignPresets"),expectedVersion:v.number(),
};

function copySession(portalSlug:string, session:Awaited<ReturnType<typeof verifyPortalSessionToken>>) {
  return {tenantId:session.tenantId,publicSlug:portalSlug,sessionVersion:session.sessionVersion,
    sessionIdHash:hashSessionId(session.jti)};
}

export const copyProgramLink = action({
  args:{...issue,eventTypeConfigId:v.id("eventTypeConfigs")},
  handler:async(ctx,{portalSlug,sessionToken,...args}):Promise<{url:string}>=>{
    const verified = await verifyPortalSessionToken(sessionToken,portalSlug);
    const session = copySession(portalSlug,verified);
    return ctx.runMutation(internal.linkPortal.copyMutations.issueProgram,{...session,...args});
  },
});

export const copyCalvanaForm = action({
  args:{...issue,formId:v.string(),requestId:v.string(),leadId:v.optional(v.id("leads"))},
  handler:async(ctx,{portalSlug,sessionToken,...args}):Promise<{url:string}>=>{
    const verified = await verifyPortalSessionToken(sessionToken,portalSlug);
    const session = copySession(portalSlug,verified);
    return ctx.runMutation(internal.linkPortal.copyMutations.issueForm,{...session,...args});
  },
});
