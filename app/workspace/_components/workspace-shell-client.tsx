"use client";

import { useMemo, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { CrmRole } from "@/convex/lib/roleMapping";
import { RoleProvider, useRole } from "@/components/auth/role-context";
import { ReviewNavBadge } from "@/app/workspace/team/_components/review/review-count";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Separator } from "@/components/ui/separator";
import {
  ChevronRightIcon,
  LogOutIcon,
} from "lucide-react";
import {
  BreadcrumbTrailProvider,
  WorkspaceBreadcrumbs,
} from "@/components/workspace-breadcrumbs";
import { CommandPaletteTrigger } from "@/components/command-palette-trigger";
import { ThemeToggle } from "@/components/theme-toggle";
import { MagnusBrand } from "@/components/magnus-brand";
import { useBusinessDay } from "@/hooks/use-business-day";
import { useKeyboardShortcut } from "@/hooks/use-keyboard-shortcut";
import { useNow } from "@/hooks/use-now";
import { businessDateForInstant, businessDayRange } from "@/lib/businessDay";
import { endedCalls } from "@/app/workspace/closer/_components/needs-outcome-card";
import { usePostHogIdentify } from "@/hooks/use-posthog-identify";
import { useSignOut } from "@/hooks/use-sign-out";
import { MemberIdentity } from "./member-identity";
import { PageAreaTransition, WORKSPACE_NAV } from "@/components/page-transitions";
import type { MemberAvatarIdentity } from "./member-avatar";
import { navForRole, REVIEW_HREF, availableReports, type NavItem } from "./workspace-nav";
import { useBookingNavigation } from "../booking/_components/booking-sections";

// Dynamic import for command palette (vercel-react-best-practices: bundle-dynamic-imports)
const CommandPalette = dynamic(
  () =>
    import("@/components/command-palette").then((m) => ({
      default: m.CommandPalette,
    })),
  { ssr: false },
);

// Active items take a lime tint and a lime icon, as in the locked direction.
const ACTIVE_NAV_CLASS =
  "data-[active=true]:bg-primary/16 data-[active=true]:text-sidebar-accent-foreground data-[active=true]:[&>svg]:text-primary";

/**
 * Sidebar nav item with a collapsible submenu (shadcn sidebar pattern:
 * Collapsible wrapping SidebarMenuItem, trigger on the parent button).
 * Forced open while the pathname is inside the section; otherwise the
 * user can toggle it freely (default closed).
 */
function CollapsibleNavItem({
  item,
  pathname,
  isAdmin,
}: {
  item: NavItem & { children: NavItem[] };
  pathname: string;
  isAdmin: boolean;
}) {
  const isSectionActive = pathname.startsWith(item.href.split("?")[0]);
  const [userOpen, setUserOpen] = useState(isSectionActive);
  const open = isSectionActive || userOpen;

  return (
    <Collapsible
      asChild
      open={open}
      onOpenChange={setUserOpen}
      className="group/collapsible"
    >
      <SidebarMenuItem>
        <CollapsibleTrigger asChild>
          <SidebarMenuButton tooltip={item.label} isActive={isSectionActive}>
            <item.icon />
            <span>{item.label}</span>
            <ChevronRightIcon className="ml-auto transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90" />
          </SidebarMenuButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <SidebarMenuSub>
            {item.children.map((child) => (
              <SidebarMenuSubItem key={child.href}>
                <SidebarMenuSubButton
                  asChild
                  isActive={child.exact ? pathname === child.href.split("?")[0] : pathname.startsWith(child.href.split("?")[0])}
                >
                  <Link href={child.href} transitionTypes={WORKSPACE_NAV}>
                    <child.icon />
                    <span>{child.label}</span>
                    {/* Team › Review: the open decisions, the same count as the band's. */}
                    {isAdmin && child.href === REVIEW_HREF ? <ReviewNavBadge /> : null}
                  </Link>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            ))}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

function homeHrefForRole(role: CrmRole, isAdmin: boolean) {
  if (isAdmin) return "/workspace";
  if (role === "lead_generator") return "/workspace/lead-gen/capture";
  return "/workspace/closer";
}

// ---------------------------------------------------------------------------
// WorkspaceShellClient
// ---------------------------------------------------------------------------

interface WorkspaceShellClientProps {
  initialRole: CrmRole;
  initialDisplayName: string;
  initialEmail: string;
  initialAvatar: MemberAvatarIdentity;
  workosUserId: string;
  workosOrgId: string;
  tenantName: string;
  billingOpsEnabled: boolean;
  children: ReactNode;
}

/**
 * Auth-dependent client shell that streams in after auth resolves.
 *
 * Renders the full sidebar structure (Sidebar + SidebarInset) inside
 * the SidebarProvider context from WorkspaceShellFrame. This replaces
 * the WorkspaceShellSkeleton when the Suspense boundary resolves.
 *
 * SidebarProvider is intentionally NOT rendered here — it lives in
 * WorkspaceShellFrame above the Suspense boundary so sidebar open/close
 * state is preserved during streaming and Activity transitions.
 *
 * @see vercel-composition-patterns: state-lift-state, architecture-compound-components
 * @see vercel-react-best-practices: rendering-activity (state preservation via Activity)
 * @see next-best-practices: rsc-boundaries (serializable props from server)
 */
export function WorkspaceShellClient({
  initialRole,
  initialDisplayName,
  initialEmail,
  initialAvatar,
  workosUserId,
  workosOrgId,
  tenantName,
  billingOpsEnabled,
  children,
}: WorkspaceShellClientProps) {
  return (
    <RoleProvider initialRole={initialRole}>
      <WorkspaceShellClientInner
        initialDisplayName={initialDisplayName}
        initialEmail={initialEmail}
        initialAvatar={initialAvatar}
        initialRole={initialRole}
        workosUserId={workosUserId}
        workosOrgId={workosOrgId}
        tenantName={tenantName}
        billingOpsEnabled={billingOpsEnabled}
      >
        {children}
      </WorkspaceShellClientInner>
    </RoleProvider>
  );
}

// ---------------------------------------------------------------------------
// Inner shell — consumes RoleProvider so nav and UI update reactively
// when the user's CRM role changes mid-session.
// (vercel-composition-patterns: state-lift-state)
// ---------------------------------------------------------------------------

/**
 * How many of the closer's calls have ended with no outcome, for the badge on
 * Today. Bounded by the business day like the Today page's Needs outcome, so
 * the query stays live and only the ended filter follows the clock.
 */
function useNeedsOutcomeCount(enabled: boolean) {
  const now = useNow();
  const { setting, loaded } = useBusinessDay();
  const businessDate = businessDateForInstant(now, setting);
  const dayEnd = useMemo(() => businessDayRange(businessDate, setting).end, [businessDate, setting]);
  const result = useQuery(
    api.closer.dashboard.getMeetingsNeedingOutcome,
    enabled && loaded ? { before: dayEnd } : "skip",
  );
  return endedCalls(result, now).length;
}

function WorkspaceShellClientInner({
  initialDisplayName,
  initialEmail,
  initialAvatar,
  initialRole,
  workosUserId,
  workosOrgId,
  tenantName,
  billingOpsEnabled,
  children,
}: Omit<WorkspaceShellClientProps, "initialRole"> & { initialRole: CrmRole }) {
  const { isAdmin, role } = useRole();
  const handleSignOut = useSignOut();
  const needsOutcomeCount = useNeedsOutcomeCount(role === "closer");
  const pathname = usePathname();
  const router = useRouter();
  const { setOpenMobile } = useSidebar();
  const displayName = initialDisplayName || initialEmail;

  // Below 1280px the sidebar is a sheet over the page: picking a link in it
  // closes it. Enter on a link fires click too.
  const closeSheetOnLink = (event: React.MouseEvent) => {
    if ((event.target as HTMLElement).closest("a[href]")) setOpenMobile(false);
  };

  const { provider, preview } = useBookingNavigation(isAdmin);
  const navItems = navForRole(role, isAdmin, billingOpsEnabled, provider, preview);
  const calvanaReports = useQuery(api.calvana.settings.analyticsStatus, isAdmin ? {} : "skip");
  const reportNavItems = availableReports(!!calvanaReports?.enabled);
  const homeHref = homeHrefForRole(role, isAdmin);

  // Identify user in PostHog with full context
  usePostHogIdentify({
    workosUserId,
    email: initialEmail,
    name: initialDisplayName,
    role: initialRole,
    workosOrgId,
    tenantName,
  });

  // TODO [Phase 6]: When WorkOS permissions become authoritative, call
  // refreshAuth() (from useAuth) after role-changing flows complete. This
  // updates the client-side session state to match the latest WorkOS
  // membership.
  //
  // Example:
  //   const { refreshAuth } = useAuth();
  //   // Pass refreshAuth to dialogs or call it from an event handler
  //   // after role mutations succeed.
  //
  // This is not needed in Phase 5 because authorization reads fresh CRM
  // role data on every server request, and the RoleProvider subscription
  // handles client-side updates via useQuery(getCurrentUser).

  // Navigation shortcuts: Cmd+1 through Cmd+4
  useKeyboardShortcut({
    key: "1",
    modifiers: ["meta"],
    handler: () => router.push(navItems[0]?.href ?? "/workspace"),
  });
  useKeyboardShortcut({
    key: "2",
    modifiers: ["meta"],
    handler: () => router.push(navItems[1]?.href ?? "/workspace"),
  });
  useKeyboardShortcut({
    key: "3",
    modifiers: ["meta"],
    handler: () => router.push(navItems[2]?.href ?? "/workspace"),
  });
  useKeyboardShortcut({
    key: "4",
    modifiers: ["meta"],
    handler: () => router.push(navItems[3]?.href ?? "/workspace"),
  });

  return (
    <>
      <Sidebar>
        <SidebarHeader className="px-3 pt-4 pb-3" onClickCapture={closeSheetOnLink}>
          <Link
            href={homeHref}
            transitionTypes={WORKSPACE_NAV}
            aria-label="Magnus workspace home"
            className="flex min-h-9 items-center gap-2 rounded-md px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
          >
            <MagnusBrand
              label="Magnus"
              size="xs"
              markVariant="lime"
              markClassName="size-6"
              textClassName="font-condensed text-[22px] font-semibold tracking-[0.01em] text-sidebar-foreground group-data-[collapsible=icon]:hidden"
            />
          </Link>
        </SidebarHeader>
        <SidebarContent onClickCapture={closeSheetOnLink}>
          {/* Sidebar nav items */}
          <SidebarGroup className="pt-0">
            <SidebarGroupContent>
              <SidebarMenu>
                {navItems.map((item) => {
                  if (item.children) {
                    return (
                      <CollapsibleNavItem
                        key={item.href}
                        item={{ ...item, children: item.children }}
                        pathname={pathname}
                        isAdmin={isAdmin}
                      />
                    );
                  }
                  const isActive = item.exact
                    ? pathname === item.href
                    : pathname.startsWith(item.activePrefix ?? item.href);
                  // The closer's Today carries the count of calls still owed an outcome.
                  const badgeCount =
                    item.href === "/workspace/closer"
                      ? needsOutcomeCount
                      : 0;
                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        asChild
                        isActive={isActive}
                        tooltip={item.label}
                        className={ACTIVE_NAV_CLASS}
                      >
                        <Link href={item.href} transitionTypes={WORKSPACE_NAV}>
                          <item.icon />
                          <span>{item.label}</span>
                          {badgeCount > 0 && (
                            <span
                              className="ml-auto inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-warning px-1.5 text-xs font-semibold tabular-nums text-primary-foreground"
                              aria-label={`${badgeCount} calls need an outcome`}
                            >
                              {badgeCount >= 100 ? "99+" : badgeCount}
                            </span>
                          )}
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>

          {/* Reports section — admin only (UI visibility; each page enforces reports:view) */}
          {isAdmin && (
            <SidebarGroup>
              <SidebarGroupLabel className="font-condensed text-[11px] font-semibold tracking-[0.14em] uppercase text-sidebar-foreground/60">Reports</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {reportNavItems.map((item) => {
                    const isActive = pathname.startsWith(item.href);
                    return (
                      <SidebarMenuItem key={item.href}>
                        <SidebarMenuButton
                          asChild
                          isActive={isActive}
                          tooltip={item.label}
                          className={ACTIVE_NAV_CLASS}
                        >
                          <Link href={item.href} transitionTypes={WORKSPACE_NAV}>
                            <item.icon />
                            <span>{item.label}</span>
                          </Link>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}
        </SidebarContent>

        {/* Sidebar footer — user info and sign out */}
        <SidebarFooter className="border-t border-sidebar-border px-3 py-3" onClickCapture={closeSheetOnLink}>
          <div className="flex items-center gap-1">
            <Link
              href="/workspace/profile"
              transitionTypes={WORKSPACE_NAV}
              aria-label="Your profile"
              className="min-w-0 flex-1 rounded-md px-1 py-1 transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:hidden"
            >
              <MemberIdentity
                identity={{
                  ...initialAvatar,
                  name: displayName,
                  email: initialEmail,
                  secondaryLabel: role.replace(/_/g, " "),
                }}
                textClassName="text-sidebar-foreground [&_p]:capitalize [&_p]:text-sidebar-foreground/65"
              />
            </Link>
            <SidebarMenu className="w-auto">
              <SidebarMenuItem>
                <SidebarMenuButton
                  onClick={handleSignOut}
                  tooltip="Sign out"
                  aria-label="Sign out"
                  className="size-8 justify-center p-0"
                >
                  <LogOutIcon />
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </div>
        </SidebarFooter>
      </Sidebar>

      <BreadcrumbTrailProvider>
        <SidebarInset>
          <header className="flex h-13 shrink-0 items-center gap-2 border-b bg-card px-4">
            <SidebarTrigger aria-label="Toggle sidebar" />
            <Separator orientation="vertical" className="h-4" />
            <WorkspaceBreadcrumbs />
            <div className="ml-auto flex items-center gap-2">
              <CommandPaletteTrigger />
              <ThemeToggle />
            </div>
          </header>
          <PageAreaTransition>
            <div
              id="main-content"
              className="page-inset flex-1 overflow-auto"
              tabIndex={-1}
            >
              {children}
            </div>
          </PageAreaTransition>
        </SidebarInset>
      </BreadcrumbTrailProvider>

      {/* Command palette — global overlay */}
      <CommandPalette billingOpsEnabled={billingOpsEnabled} />
    </>
  );
}
