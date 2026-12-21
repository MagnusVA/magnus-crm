"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useRole } from "@/components/auth/role-context";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { firstName } from "../team-ui";
import { RecentReassignments } from "../recent-reassignments";
import { CALVANA_HOSTS_HREF, useCalvanaTeam, type CalvanaHost } from "../calvana-team";
import { CardSection, RecordRow, RuledBlock } from "./card-ui";
import type { DirectoryMember } from "./member-model";

const CalendlyLinkDialog = dynamic(() => import("../calendly-link-dialog").then((module) => ({ default: module.CalendlyLinkDialog })));
const MarkUnavailableDialog = dynamic(() =>
  import("../mark-unavailable-dialog").then((module) => ({ default: module.MarkUnavailableDialog })),
);

type Open = null | "calendly" | "unavailable";

/** The host row's two lines. Hosts are assigned in Booking, never by email. */
function hostCopy(host: CalvanaHost, first: string) {
  if (host.state === "none") {
    return { primary: "Not assigned", warn: true, assign: true, secondary: `New bookings can’t reach ${first} until an admin assigns a host` };
  }
  if (host.state === "missing") {
    return { primary: "No longer in Calvana", warn: true, assign: true, secondary: "Refresh Calvana in Booking and assign a current member" };
  }
  if (host.pending) {
    return { primary: host.name, warn: false, assign: false, secondary: `Reserved. Takes bookings once ${first} accepts the invite` };
  }
  if (!host.available) {
    return { primary: host.name, warn: true, assign: false, secondary: "Inactive or not taking calls in Calvana" };
  }
  return { primary: host.name, warn: false, assign: false, secondary: `New bookings for this host land on ${first}` };
}

/**
 * A phone closer's Calendly side: the Calendly member their round-robin
 * bookings land on, their personal link (read-only here; set in Booking ›
 * Closer links), marking them unavailable (which leads to redistributing
 * their calls), and recent reassignments. The old Team page's rules: actions
 * only while the login is active; availability needs its permission.
 * With Calvana selected, the host comes from the mapping in Booking › Forms and
 * hosts (read-only here), and the Calendly rows stay only while Calendly is
 * connected for earlier meetings.
 */
export function PhoneCloserSection({ member }: { member: DirectoryMember }) {
  const login = member.login!;
  const { hasPermission, isAdmin } = useRole();
  const users = useQuery(api.users.queries.listTeamMembers, {});
  const user = users?.find((row) => row._id === login.userId);
  const [open, setOpen] = useState<Open>(null);
  const first = firstName(member.name);
  const active = login.isActive && !login.removed;
  const name = user ? user.fullName || user.email : member.name;
  const calvana = useCalvanaTeam();
  const host = calvana.selected ? hostCopy(calvana.host(login.userId), first) : null;

  return (
    <CardSection
      title="Phone closer"
      meta={active ? (calvana.selected ? "Takes Calvana bookings" : "Takes Calendly bookings") : "Login deactivated"}
    >
      <div className="flex flex-col gap-3.5">
        <RuledBlock>
          {user === undefined || calvana.loading ? (
            <div role="status" aria-label="Loading booking details" className="flex flex-col gap-2 p-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (
            <>
              {host ? (
                <RecordRow
                  label="Calvana host"
                  tip="The Calvana member whose new bookings land on this closer. Admins assign hosts in Booking › Hosts & links. An email match only suggests a closer."
                  primary={<span className={host.warn ? "font-medium text-warning-ink" : "font-medium"}>{host.primary}</span>}
                  secondary={host.secondary}
                  actions={
                    active && isAdmin ? (
                      <Button asChild variant="outline" size="sm">
                        <Link href={CALVANA_HOSTS_HREF}>{host.assign ? "Assign in Booking" : "Review in Booking"}</Link>
                      </Button>
                    ) : null
                  }
                />
              ) : null}
              {calvana.calendlyConnected ? (
                <>
                  <RecordRow
                    label="Calendly member"
                    tip={
                      calvana.selected
                        ? "The Calendly account their earlier Calendly bookings landed on. New bookings use Calvana."
                        : "The Calendly account their bookings land on. Round-robin bookings for this member are assigned to them."
                    }
                    primary={
                      user.calendlyUserUri ? (
                        <span className="font-medium">{user.calendlyMemberName ?? "Linked"}</span>
                      ) : (
                        <span className={calvana.selected ? "font-medium text-muted-foreground" : "font-medium text-warning-ink"}>Not linked</span>
                      )
                    }
                    secondary={
                      calvana.selected
                        ? "Only for meetings booked through Calendly"
                        : user.calendlyUserUri
                          ? `Round-robin bookings land on ${first}`
                          : `Bookings can’t reach ${first} until this is linked`
                    }
                    actions={
                      active ? (
                        <Button variant="outline" size="sm" onClick={() => setOpen("calendly")}>
                          {user.calendlyUserUri ? "Re-link" : "Link Calendly"}
                        </Button>
                      ) : null
                    }
                  />
                  <RecordRow
                    label="Personal link"
                    tip={
                      calvana.selected
                        ? "Their own Calendly booking page, for meetings still on Calendly. New bookings use Calvana."
                        : "Their own Calendly booking page. DM closers copy it from the link portal, and follow-up and no-show reschedule links send leads here."
                    }
                    primary={
                      user.personalEventTypeUri ? (
                        <span className="font-mono text-[13px] tracking-[-0.01em] break-all" translate="no">
                          {user.personalEventTypeUri.replace(/^https?:\/\//, "")}
                        </span>
                      ) : (
                        <span className={calvana.selected ? "font-medium text-muted-foreground" : "font-medium text-warning-ink"}>No link yet</span>
                      )
                    }
                    secondary={
                      isAdmin ? (
                        <Link href="/workspace/booking/closer-links?setup=calendly" className="underline underline-offset-2 hover:text-foreground">
                          Manage in Booking → Closer links
                        </Link>
                      ) : (
                        "Set in Booking → Closer links"
                      )
                    }
                  />
                </>
              ) : null}
              <RecordRow
                label="Availability"
                tip="Mark them unavailable for a day or some hours when they're out; you then choose who takes their calls."
                primary={active ? "Takes calls" : "Deactivated"}
                secondary={active ? "Mark a day or some hours off, then redistribute their calls" : undefined}
                actions={
                  active && hasPermission("team:manage-availability") ? (
                    <Button variant="outline" size="sm" onClick={() => setOpen("unavailable")}>
                      Mark unavailable
                    </Button>
                  ) : null
                }
              />
            </>
          )}
        </RuledBlock>
        <RecentReassignments closerId={login.userId} />
      </div>

      {user && open === "calendly" ? (
        <CalendlyLinkDialog
          open
          onOpenChange={(next) => !next && setOpen(null)}
          userId={user._id}
          userName={name}
          userIdentity={user.avatar}
        />
      ) : null}
      {user && open === "unavailable" ? (
        <MarkUnavailableDialog
          open
          onOpenChange={(next) => !next && setOpen(null)}
          userId={user._id}
          userName={name}
          userIdentity={user.avatar}
        />
      ) : null}
    </CardSection>
  );
}
