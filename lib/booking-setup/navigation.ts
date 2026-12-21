import type { BookingProvider } from "@/convex/calvana/schema";

export const BOOKING_PATH = "/workspace/booking";
export const PROVIDER_NAME = { calendly: "Calendly", calvana: "Calvana" } as const;
export const SECTIONS = ["coverage", "inbox", "event-types", "closer-links", "portal", "providers"] as const;
export type BookingSection = (typeof SECTIONS)[number];

export function sectionFromPath(path: string): BookingSection {
  const slug = path.split("?")[0].slice(BOOKING_PATH.length + 1).split("/")[0];
  return SECTIONS.find((key) => slug === key) ?? "coverage";
}

export function providerFromParam(value: string | null) {
  return value === "calvana" || value === "calendly" ? value : null;
}

export function bookingView(
  path: string,
  search: Pick<URLSearchParams, "get">,
  selected: BookingProvider = "calendly",
) {
  const inside = path === BOOKING_PATH || path.startsWith(BOOKING_PATH + "/");
  const key = sectionFromPath(path) === "providers" ? "provider" : "setup";
  const provider = (inside && providerFromParam(search.get(key))) || selected;
  return { provider, preview: provider !== selected };
}

export function sectionLabel(section: BookingSection, provider: BookingProvider) {
  switch (section) {
    case "coverage": return "Coverage";
    case "inbox": return "Inbox";
    case "event-types": return provider === "calvana" ? "Forms & calendars" : "Event types";
    case "closer-links": return provider === "calvana" ? "Hosts & links" : "Closer links";
    case "portal": return "Link portal";
    case "providers": return "Providers";
  }
}

export function sectionHref(section: BookingSection, preview?: BookingProvider | null) {
  const path = section === "coverage" ? BOOKING_PATH : BOOKING_PATH + "/" + section;
  if (!preview) return path;
  return path + (section === "providers" ? "?provider=" : "?setup=") + preview;
}

// Keep existing deep links to Calendly filters, sheets and cells inside a
// preview. The query parameter is a view preference only.
export function calendlyHref(href: string, preview: boolean) {
  if (!preview || !href.startsWith(BOOKING_PATH)) return href;
  const [path, query] = href.split("?");
  const params = new URLSearchParams(query);
  params.set("setup", "calendly");
  return path + "?" + params.toString();
}
