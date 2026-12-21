import type { MemberAvatarIdentity } from "@/app/workspace/_components/member-avatar";
import type { Id } from "@/convex/_generated/dataModel";
import type {
	BookingLinkCopyResult,
	CalvanaFormCopyInput,
	CloserLinkCopyInput,
	PortalLeadNoteInput,
	PortalLeadNoteResult,
	PortalLeadNotesResult,
	PortalLeadProfileInput,
	PortalLeadProfileResult,
	PortalLeadSearchResult,
	PortalUnlockState,
	ProgramLinkCopyInput,
} from "../actions";
import type { BookableProgramEventType } from "./group-bookable-programs";

/** What `linkPortal.portalQueries.getPortalBootstrap` returns for a live session. */
export type PortalBootstrap = {
	tenantName: string;
	bookingProvider: "calendly" | "calvana";
	bookingProviderVersion: number;
	newBookingsPaused: boolean;
	campaignPresets: Array<{
		id: Id<"linkPortalCampaignPresets">;
		label: string;
		utmCampaign: string;
		isDefault: boolean;
	}>;
	dmClosers: Array<PortalCloser>;
	bookablePrograms: Array<BookableProgramEventType>;
	calvanaForms: Array<PortalCalvanaForm>;
	/** Closer links: phone closers whose personal link an admin put in the portal. */
	phoneClosers: Array<PortalPhoneCloser>;
	/** Closer links: the programs a closer link can be for. */
	closerLinkPrograms: Array<PortalProgram>;
};

export type PortalCalvanaForm = {
	formId: string;
	name: string;
	purpose: "routing" | "program" | "personal" | "return";
	teamIds: Id<"attributionTeams">[];
	programName?: string;
	hostName?: string;
	direct?: "only" | "mixed";
};

export type PortalProgram = { id: Id<"tenantPrograms">; name: string };

export type PortalPhoneCloser = {
	id: Id<"users">;
	displayName: string;
	identity: MemberAvatarIdentity;
};

export type PortalCloser = {
	id: Id<"dmClosers">;
	displayName: string;
	identity: MemberAvatarIdentity;
	utmMedium: string;
	teamId: Id<"attributionTeams">;
	teamDisplayName: string;
	teamUtmSource: string;
};

export type PortalCampaign = PortalBootstrap["campaignPresets"][number];

/** What the page knows about the session from the cookie (display only; the bootstrap verified it). */
export type PortalSessionInfo = {
	/** When the session ends, in ms. */
	expiresAt: number | null;
	/** The portal's session length, in seconds. */
	ttlSeconds: number | null;
	/** A session cookie was there but no longer works (expired, rotated, or the portal is off). */
	ended: boolean;
};

/** The server actions the page hands to the client. */
export type PortalActions = {
	unlockPortal: (
		portalSlug: string,
		prevState: PortalUnlockState,
		formData: FormData,
	) => Promise<PortalUnlockState>;
	logoutPortal: (portalSlug: string, formData: FormData) => Promise<void>;
	copyProgramLink: (
		portalSlug: string,
		input: ProgramLinkCopyInput,
	) => Promise<BookingLinkCopyResult>;
	recordCloserLinkCopy: (
		portalSlug: string,
		input: CloserLinkCopyInput,
	) => Promise<BookingLinkCopyResult>;
	copyCalvanaForm: (
		portalSlug: string,
		input: CalvanaFormCopyInput,
	) => Promise<BookingLinkCopyResult>;
	searchPortalLeads: (
		portalSlug: string,
		searchTerm: string,
	) => Promise<PortalLeadSearchResult>;
	updatePortalLeadProfile: (
		portalSlug: string,
		input: PortalLeadProfileInput,
	) => Promise<PortalLeadProfileResult>;
	addPortalLeadNote: (
		portalSlug: string,
		input: PortalLeadNoteInput,
	) => Promise<PortalLeadNoteResult>;
	listPortalLeadNotes: (
		portalSlug: string,
		leadId: string,
	) => Promise<PortalLeadNotesResult>;
};
