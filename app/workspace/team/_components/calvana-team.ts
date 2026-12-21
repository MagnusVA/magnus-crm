"use client";

import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { useRole } from "@/components/auth/role-context";

/** Where an admin assigns and reviews Calvana hosts (the one mapping editor). */
export const CALVANA_HOSTS_HREF = "/workspace/booking/closer-links?setup=calvana";

/** A closer's Calvana host, read from the saved mapping by member ID only. */
export type CalvanaHost =
  | { state: "none" }
  | { state: "mapped"; name: string; available: boolean; pending: boolean }
  | { state: "missing"; pending: boolean };

export interface CalvanaTeam {
  /** Settings still loading for someone allowed to read them. */
  loading: boolean;
  /** New bookings go through Calvana. */
  selected: boolean;
  /** Calendly stays connected, e.g. for meetings booked before the switch. */
  calendlyConnected: boolean;
  host: (userId: Id<"users">) => CalvanaHost;
}

/**
 * The booking provider as Team needs it. Only `settings:manage` reads the
 * provider settings; everyone else keeps the Calendly behavior unchanged.
 */
export function useCalvanaTeam(): CalvanaTeam {
  const { hasPermission } = useRole();
  const canRead = hasPermission("settings:manage");
  const status = useQuery(api.calvana.settings.status, canRead ? {} : "skip");
  const selected = status?.selected === "calvana";
  const calvana = status?.calvana;

  return {
    loading: canRead && status === undefined,
    selected,
    calendlyConnected: !selected || !!status?.calendly.connected,
    host: (userId) => {
      const pending = !!status?.people.closers.find((closer) => closer.id === userId)?.pending;
      const mapping = calvana?.mappings?.hosts.find((row) => row.userId === userId);
      if (!mapping) return { state: "none" };
      const member = calvana?.catalog.members.find((row) => row.id === mapping.memberId);
      if (!member) return { state: "missing", pending };
      return {
        state: "mapped",
        name: member.name,
        available: member.active && member.takesCalls,
        pending,
      };
    },
  };
}
