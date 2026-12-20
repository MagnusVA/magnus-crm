import type { Id } from "@/convex/_generated/dataModel";
import {
	eventTypesForTeam,
	groupBookablePrograms,
	type BookableProgramEventType,
	type SchedulingMode,
} from "./group-bookable-programs";
import type { PortalCampaign, PortalCloser } from "./portal-types";

export type LinkTile = {
	/** `programId|mode|eventTypeConfigId`, stable across campaigns. */
	key: string;
	mode: SchedulingMode;
	eventTypeConfigId: Id<"eventTypeConfigs">;
	/**
	 * Set when a program has more than one event type in this mode for the
	 * team, so the closer can tell the tiles apart.
	 */
	eventTypeHint: string | null;
};

export type LinkSheetProgram = {
	programId: Id<"tenantPrograms">;
	programName: string;
	tiles: LinkTile[];
};

const MODE_ORDER: SchedulingMode[] = ["normal", "extended"];

function modeOf(eventType: BookableProgramEventType): SchedulingMode {
	return eventType.isExtended ? "extended" : "normal";
}

/**
 * Calendly programs available to the closer's team, with Priority and
 * Standard event types ordered separately. The server builds the link on copy.
 */
export function buildLinkSheet(
	eventTypes: BookableProgramEventType[],
	closer: Pick<PortalCloser, "teamId">,
): LinkSheetProgram[] {
	return groupBookablePrograms(eventTypesForTeam(eventTypes, closer))
		.map((program) => {
			const tiles = MODE_ORDER.flatMap((mode) => {
				const inMode = program.eventTypes
					.filter((eventType) => modeOf(eventType) === mode)
					.sort((left, right) =>
						left.eventTypeDisplayName.localeCompare(right.eventTypeDisplayName),
					);
				return inMode.map(
					(eventType): LinkTile => ({
						key: `${program.bookingProgramId}|${mode}|${eventType.eventTypeConfigId}`,
						mode,
						eventTypeConfigId: eventType.eventTypeConfigId,
						eventTypeHint:
							inMode.length > 1 ? eventType.eventTypeDisplayName : null,
					}),
				);
			});
			return {
				programId: program.bookingProgramId,
				programName: program.bookingProgramName,
				tiles,
			};
		})
		.filter((program) => program.tiles.length > 0);
}

export function defaultCampaign(campaigns: PortalCampaign[]) {
	return campaigns.find((campaign) => campaign.isDefault) ?? campaigns[0] ?? null;
}

export function firstName(name: string) {
	return name.trim().split(/\s+/)[0] ?? name;
}

/** Teams in the order they first appear, each with its closers sorted by name. */
export function closersByTeam(closers: PortalCloser[], search: string) {
	const query = search.trim().toLowerCase();
	const teams = new Map<string, { teamId: string; teamName: string; closers: PortalCloser[] }>();
	for (const closer of closers) {
		if (query && !closer.displayName.toLowerCase().includes(query)) continue;
		const team = teams.get(closer.teamId) ?? {
			teamId: closer.teamId,
			teamName: closer.teamDisplayName,
			closers: [],
		};
		team.closers.push(closer);
		teams.set(closer.teamId, team);
	}
	return [...teams.values()]
		.sort((left, right) => left.teamName.localeCompare(right.teamName))
		.map((team) => ({
			...team,
			closers: [...team.closers].sort((left, right) =>
				left.displayName.localeCompare(right.displayName),
			),
		}));
}
