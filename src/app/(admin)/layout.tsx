import { portalAccess } from "~/lib/portal-access";
import { sessionIdentity } from "~/lib/session-identity";
import { WorkspaceHeader } from "~/app/_components/workspace-header";
import { AdminPreferenceIdentity } from "~/app/_components/dismissible-notice";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import * as nextIntlServer from "next-intl/server";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { AdminSaveNotificationsPortal } from "~/i18n/admin-save-notifications-portal";
import { prepareAdminClientI18nBundle } from "~/server/i18n/client-bundle";
import { CSP_NONCE_HEADER } from "~/server/security-headers";
import { TRPCReactProvider } from "~/trpc/react";

import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { UserAvatar } from "~/app/_components/user-avatar";
import { NavSidebar, NavMobileRow } from "~/app/_components/admin-nav";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { AdminReadOnlyBanner } from "~/app/_components/admin-read-only-banner";
import { InlineNotice } from "~/app/_components/ui/patterns";

/**
 * Gates management reads using current account capabilities. Departure observers receive
 * the same read-only UI and API masking as standalone Viewers.
 * Server-enforced; the middleware only checks authentication, not role.
 */
export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [session, t, locale, features] = await Promise.all([
    auth(),
    nextIntlServer.getTranslations(),
    "getLocale" in nextIntlServer &&
    typeof nextIntlServer.getLocale === "function"
      ? nextIntlServer.getLocale()
      : Promise.resolve("en"),
    getFeatures(db),
  ]);

  if (!session?.user) redirect("/signin");
  const readNonce = async (): Promise<string | undefined> => {
    try {
      return (await headers()).get(CSP_NONCE_HEADER) ?? undefined;
    } catch {
      return undefined;
    }
  };
  const [me, adminI18nBundle, nonce] = await Promise.all([
    getRequestUser(session.user.id),
    prepareAdminClientI18nBundle(locale),
    readNonce(),
  ]);
  if (!me || me.mergedIntoId || me.recoveryVoidedAt) redirect("/signin");
  // A suspended viewer keeps their login but is routed to the suspension/appeal screen.
  if (me.suspendedAt) redirect("/suspended");
  // First-login gate: confirm contact email and replace any required temporary password
  // before entering management workspaces (matching TutorLayout and TuteeLayout).
  if (me.mustChangePassword === true || me.emailVerifiedAt === null)
    redirect("/onboarding/email");
  const access = portalAccess({
    ...me,
    role: me.role ?? session.role,
  });
  if (!access.canReadManagement) redirect("/");
  const readOnly = access.managementReadOnly;
  const nav = resolveWorkspaceNavigation({
    account: {
      role: me.role ?? session.role,
      suspendedAt: me.suspendedAt ?? null,
      mergedIntoId: me.mergedIntoId ?? null,
      recoveryVoidedAt: me.recoveryVoidedAt ?? null,
      crewStatus: me.crewStatus ?? null,
      tutorAccessRevoked: me.tutorAccessRevoked ?? false,
      canTranslate: me.canTranslate ?? false,
      schoolDeparture: me.schoolDeparture ?? null,
      tutor: me.tutor ?? null,
    },
    crewEnabled: features.CREW,
    currentArea: "management",
    labels: workspaceNavLabels(t),
  });
  // Staff already have Messages and Tutee Support in the sidebar; keep the avatar menu compact.
  const accountItems = [
    ...(readOnly
      ? [
          {
            href: "/messages",
            label: t("workflows.messages"),
            group: "tools" as const,
          },
          {
            href: "/student-support",
            label: t("workflows.support"),
            group: "tools" as const,
          },
        ]
      : []),
    {
      href: "/my-account",
      label: t("account.title"),
      group: "account" as const,
    },
  ];

  return (
    <TRPCReactProvider identity={sessionIdentity(session)}>
      {/* Serve the ~230 KB immutable admin catalog delta via a browser-cached external
          script instead of re-serializing it inline into every /admin/* SSR HTML document. */}
      {/* eslint-disable-next-line @next/next/no-sync-scripts */}
      <script src={adminI18nBundle.scriptUrl} nonce={nonce} />
      <MergedIntlProvider
        bundleId={adminI18nBundle.bundleId}
        scriptUrl={adminI18nBundle.scriptUrl}
        overrides={adminI18nBundle.overrides}
      >
        <AdminSaveNotificationsPortal />
        <div className="admin-shell min-h-dvh lg:flex lg:h-dvh lg:flex-col lg:overflow-hidden">
      {/* Unified top bar (all breakpoints): workspace selector left, global controls right. */}
      <WorkspaceHeader
        href="/admin"
        title={nav.managementLabel}
        switcherItems={nav.items}
        switcherLabels={workspaceSwitcherLabels(t)}
        skipLabel={t("common.skipToContent")}
        skipToId="admin-content"
        account={
          <UserAvatar
            name={
              me?.name ??
              session.user.name ??
              me?.email ??
              session.user.email ??
              session.role
            }
            username={me?.username ?? me?.tutor?.username}
            email={me?.email ?? session.user.email}
            role={session.role}
            items={accountItems}
            compactAtDesktop
          />
        }
        navigation={<NavMobileRow role={session.role} readOnly={readOnly} embedded />}
      />

      {/* The flex remainder follows the actual header height, including wrapping and zoom.
          Each desktop pane owns its scroll and vertical padding (`lg:py-6` inside panes,
          `lg:py-0` on the outer row) so scrolled content tucks seamlessly beneath the
          sticky header instead of clipping 24px below it. */}
      <div className="admin-workspace mx-auto flex w-full max-w-7xl gap-6 px-4 py-5 sm:py-6 lg:min-h-0 lg:flex-1 lg:overflow-hidden lg:px-6 lg:py-0">
        <NavSidebar role={session.role} readOnly={readOnly} />

        {/* Main content. `data-readonly` exposes the read-only VIEWER role to globals.css, which keeps
            only a thin destructive-control backstop; mutation panels are hidden per-page via
            useReadOnly(), and the server-side adminProcedure checks are the real guard. */}
        <main
          id="admin-content"
          tabIndex={0}
          className="scrollbar-hidden min-w-0 flex-1 focus-visible:outline-2 focus-visible:-outline-offset-2 lg:-mx-1.5 lg:overflow-y-auto lg:overscroll-contain lg:px-1.5 lg:py-6"
          data-readonly={readOnly ? "" : undefined}
        >
          {readOnly && (
            // Viewer's viewing pass — hidden on self-service /admin/account where the user's
            // own account controls stay interactive.
            <AdminReadOnlyBanner message={t("admin.readOnly.banner")} />
          )}
          {session.role === "COORDINATOR" && (
            <div className="mb-5">
              <InlineNotice
                tone="warning"
                action={
                  <Link
                    className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
                    href="/admin/approvals?status=all"
                  >
                    {t("approvals.myRequests")}
                  </Link>
                }
              >
                <p>{t("approvals.trainingBanner")}</p>
              </InlineNotice>
            </div>
          )}
          <ReadOnlyProvider value={readOnly}>
            <AdminPreferenceIdentity value={session.user.id}>
              {children}
            </AdminPreferenceIdentity>
          </ReadOnlyProvider>
        </main>
      </div>
    </div>
      </MergedIntlProvider>
    </TRPCReactProvider>
  );
}
