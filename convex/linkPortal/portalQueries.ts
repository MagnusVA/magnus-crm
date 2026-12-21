import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery, query, type QueryCtx } from "../_generated/server";
import {
	buildPortalEventTypeRouting,
	listTeamProgramEventTypesForTenant,
} from "../lib/attribution/teamEventTypeRoutes";
import { isPortalBookable } from "../lib/eventTypeBookability";
import { linkIssue, linkableEventTypeIdsForTeam } from "../lib/bookingSetup/coverage";
import {
	isCoverageMigrated,
	listSharedRoutes,
	teamUsesShared,
} from "../lib/bookingSetup/coverageData";
import { log } from "../lib/observability/log";
import { isInPortal, listActivePhoneClosers, readCloserLinkState } from "../lib/closerLinkData";
import { publicDmCloserIdentity, publicPhoneCloserIdentity } from "../lib/memberIdentity";
import { portalForms } from "../calvana/links";
import { calendlyDisconnected, requireBookingAdmin, selectedProvider } from "../lib/bookingProvider";
import { verifyPortalSessionToken } from "./sessionToken";

/**
 * The portal page's data for a session: the tenant, its campaigns, its DM
 * closers and the programs they can book.
 */
async function loadPortalBootstrap(
	ctx: QueryCtx,
	{
		tenantId,
		publicSlug,
		sessionVersion,
	}: { tenantId: Id<"tenants">; publicSlug: string; sessionVersion: number },
) {
	const config = await ctx.db
		.query("linkPortalConfigs")
		.withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
		.unique();
	if (
		!config ||
		!config.isEnabled ||
		config.publicSlug !== publicSlug ||
		config.sessionVersion !== sessionVersion
	) {
		log.warn("link_portal.session.rejected", {
			reason: !config
				? "portal_not_found"
				: !config.isEnabled
					? "portal_disabled"
					: config.publicSlug !== publicSlug
						? "slug_rotated"
						: "session_version_stale",
			tenantId,
			sessionVersion,
		});
		throw new Error("Portal session is no longer valid.");
	}

	const tenant = await ctx.db.get("tenants", tenantId);
	if (!tenant || tenant.status !== "active") {
		throw new Error("Portal session is no longer valid.");
	}

	const provider = selectedProvider(tenant);
	const paused = !!tenant.newBookingsPaused || (provider === "calendly" && await calendlyDisconnected(ctx, tenantId));
	return {
		...await portalOptions(ctx, tenant, provider === "calendly" && !paused),
		tenantName: tenant.companyName,
		bookingProvider: provider,
		bookingProviderVersion: tenant.bookingProviderVersion ?? 0,
		newBookingsPaused: paused,
		calvanaForms: provider === "calvana" && !paused ? await portalForms(ctx, tenantId) : [],
	};
}

// The admin preview must show exactly the active DMs and campaign presets
// a signed portal session would see, including the same bounds and ordering.
export const previewAudience = query({
	args: {},
	handler: async (ctx) => {
		const { tenant } = await requireBookingAdmin(ctx);
		const { dmClosers, campaignPresets } = await portalOptions(ctx, tenant, false);
		return { dmClosers, campaignPresets };
	},
});

// The switch preview and the signed portal must agree on actual team routes,
// including legacy coverage, disabled event types and named closer links.
export async function portalOptions(ctx: QueryCtx, tenant: Doc<"tenants">, calendly: boolean) {
	const tenantId = tenant._id;
	const migrated = isCoverageMigrated(tenant);
	const [teams, closers, campaignPresets, eventTypeConfigs, teamRoutes, sharedRoutes, activePrograms] =
		await Promise.all([
			ctx.db
				.query("attributionTeams")
				.withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
				.take(200),
			ctx.db
				.query("dmClosers")
				.withIndex("by_tenantId_and_teamId", (q) => q.eq("tenantId", tenantId))
				.take(300),
			ctx.db
				.query("linkPortalCampaignPresets")
				.withIndex("by_tenantId_and_isActive", (q) =>
					q.eq("tenantId", tenantId).eq("isActive", true),
				)
				.take(100),
			calendly ? ctx.db
				.query("eventTypeConfigs")
				.withIndex("by_tenantId", (q) => q.eq("tenantId", tenantId))
				.take(500) : [],
			calendly ? listTeamProgramEventTypesForTenant(ctx, tenantId) : [],
			calendly && migrated ? listSharedRoutes(ctx, tenantId) : Promise.resolve([]),
			// Coverage and closer links both read the active programs.
			calendly ? ctx.db
				.query("tenantPrograms")
				.withIndex("by_tenantId_and_archivedAt", (q) =>
					q.eq("tenantId", tenantId).eq("archivedAt", undefined),
				)
				.take(200) : [],
		]);
	const phoneClosers = calendly ? await loadPortalPhoneClosers(ctx, tenantId) : [];

	const activeTeamById = new Map(
		teams.filter((team) => team.isActive).map((team) => [team._id, team]),
	);
	// Event type id -> the active teams whose DM closers get it.
	const teamIdsByEventType = new Map<string, Array<(typeof teams)[number]["_id"]>>();
	const addTeam = (eventTypeConfigId: string, teamId: (typeof teams)[number]["_id"]) => {
		const list = teamIdsByEventType.get(eventTypeConfigId) ?? [];
		list.push(teamId);
		teamIdsByEventType.set(eventTypeConfigId, list);
	};
	let bookable: Doc<"eventTypeConfigs">[];
	if (!calendly) {
		bookable = [];
	} else if (migrated) {
		// Booking coverage: a cell publishes its event type.
		const eventTypesById = new Map(eventTypeConfigs.map((config) => [config._id as string, config]));
		for (const team of activeTeamById.values()) {
			const linkable = linkableEventTypeIdsForTeam({
				usesShared: teamUsesShared(team),
				teamRoutes: teamRoutes.filter((route) => route.teamId === team._id),
				sharedRoutes,
				eventTypesById,
			});
			for (const eventTypeConfigId of linkable) addTeam(eventTypeConfigId, team._id);
		}
		// Archived programs keep their cells, but their links can't be copied.
		const activeProgramIds = new Set<string>(activePrograms.map((program) => program._id));
		bookable = eventTypeConfigs.filter(
			(config) =>
				linkIssue(config) === null &&
				teamIdsByEventType.has(config._id) &&
				config.bookingProgramId !== undefined &&
				activeProgramIds.has(config.bookingProgramId),
		);
	} else {
		// Legacy rule: a team with routes sees only its routed event types;
		// a team without routes sees the ones no team is routed to.
		const routing = buildPortalEventTypeRouting(teamRoutes);
		bookable = eventTypeConfigs.filter((config) => isPortalBookable(config));
		for (const config of bookable) {
			const teamIds = routing.isShared(config._id)
				? [...activeTeamById.keys()].filter((teamId) => !routing.routedTeamIds.has(teamId))
				: routing.teamsForEventType(config);
			for (const teamId of teamIds) addTeam(config._id, teamId);
		}
	}

	return {
		campaignPresets: campaignPresets
			.sort((left, right) => left.sortOrder - right.sortOrder)
			.map((campaign) => ({
				id: campaign._id,
				label: campaign.label,
				utmCampaign: campaign.utmCampaign,
				isDefault: campaign.isDefault,
			})),
		dmClosers: closers
			.filter((closer) => closer.isActive && activeTeamById.has(closer.teamId))
			.map((closer) => {
				const team = activeTeamById.get(closer.teamId);
				if (!team) {
					throw new Error("Portal bootstrap failed.");
				}

				return {
					id: closer._id,
					displayName: closer.displayName,
					identity: publicDmCloserIdentity(closer),
					utmMedium: closer.utmMedium,
					teamId: team._id,
					teamDisplayName: team.displayName,
					teamUtmSource: team.utmSource,
				};
			}),
		bookablePrograms: (calendly ? bookable : [])
			.filter((config) => config.bookingProgramId !== undefined)
			.map((config) => ({
				eventTypeConfigId: config._id,
				eventTypeDisplayName: config.displayName,
				bookingProgramId: config.bookingProgramId!,
				bookingProgramName: config.bookingProgramName ?? config.displayName,
				isExtended: config.isExtended === true,
				// Active teams whose DM closers get this event type.
				teamIds: teamIdsByEventType.get(config._id) ?? [],
			})),
		// Closer links: phone closers an admin put in the portal whose link is
		// Ready, and the programs with a link code. The link itself is built
		// on the server at copy time.
		phoneClosers,
		closerLinkPrograms: (calendly ? activePrograms : [])
			.filter((program) => program.linkCode !== undefined)
			.sort((left, right) => left.name.localeCompare(right.name))
			.map((program) => ({ id: program._id, name: program.name })),
	};
}

async function loadPortalPhoneClosers(ctx: QueryCtx, tenantId: Id<"tenants">) {
	const closers = (await listActivePhoneClosers(ctx, tenantId)).filter(
		(user) => user.closerLinkInPortalAt !== undefined,
	);
	const rows = await Promise.all(
		closers.map(async (user) => {
			const state = await readCloserLinkState(ctx, user);
			if (!isInPortal(user, state)) return null;
			const displayName = user.fullName?.trim() || user.calendlyMemberName?.trim() || "Closer";
			return {
				id: user._id,
				displayName,
				identity: publicPhoneCloserIdentity(user._id, displayName),
			};
		}),
	);
	return rows
		.filter((row): row is NonNullable<typeof row> => row !== null)
		.sort((left, right) => left.displayName.localeCompare(right.displayName));
}

export const getPortalBootstrapForSession = internalQuery({
	args: {
		tenantId: v.id("tenants"),
		publicSlug: v.string(),
		sessionVersion: v.number(),
	},
	handler: async (ctx, args) => await loadPortalBootstrap(ctx, args),
});

/**
 * The portal page's data, for the server render of `/dm-links/[portalSlug]`.
 * A query, not a Node action: actions took 210 ms at the median and 1.7 s at
 * the 95th percentile, queries about 37 ms. The tenant comes from the signed
 * session token, never from the caller.
 */
export const getPortalBootstrap = query({
	args: {
		portalSlug: v.string(),
		sessionToken: v.string(),
	},
	handler: async (ctx, { portalSlug, sessionToken }) => {
		const session = await verifyPortalSessionToken(sessionToken, portalSlug);
		const tenantId = ctx.db.normalizeId("tenants", session.tenantId);
		if (!tenantId) {
			throw new Error("Invalid portal session.");
		}
		return await loadPortalBootstrap(ctx, {
			tenantId,
			publicSlug: portalSlug,
			sessionVersion: session.sessionVersion,
		});
	},
});
