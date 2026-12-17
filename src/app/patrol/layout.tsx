import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { pageMetadata } from "~/server/branding-metadata";
import { getFeatures } from "~/server/program/features";
import { portalAccess } from "~/lib/portal-access";
import { sessionIdentity } from "~/lib/session-identity";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";
import { UserAvatar } from "~/app/_components/user-avatar";
import { WorkspaceHeader } from "~/app/_components/workspace-header";
import { TRPCReactProvider } from "~/trpc/react";

export async function generateMetadata() {
  return pageMetadata("crew.patrol.title");
}

/**
 * Gates the crew patrol portal. Requires a signed-in user flagged `isCrew` (a tutor can also be
 * crew) or an elevated role (admins/coordinators oversee the crew). Server-enforced, in addition to
 * the `crewProcedure` on every mutation.
 */
export default async function PatrolLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [session, features, t] = await Promise.all([
    auth(),
    getFeatures(db),
    getTranslations(),
  ]);
  if (!session?.user) redirect("/signin");
  // Keep appeal access available even when crew access or the entire module is disabled.
  const me = await getRequestUser(session.user.id);
  if (me?.suspendedAt) redirect("/suspended");

  // Crew module switched off program-wide -> no portal.
  if (!features.CREW) redirect("/");

  const role = me?.role ?? session.role;
  const elevated =
    role === "HEAD" || role === "ADMIN" || role === "COORDINATOR";
  const access = portalAccess({
    role,
    suspendedAt: me?.suspendedAt ?? null,
    mergedIntoId: me?.mergedIntoId ?? null,
    recoveryVoidedAt: me?.recoveryVoidedAt ?? null,
    tutorAccessRevoked: me?.tutorAccessRevoked ?? false,
    schoolDeparture: me?.schoolDeparture ?? null,
  });
  // Departed, viewer, merged, or recovery-voided accounts cannot patrol or submit Crew requests.
  if (!access.canParticipate) redirect("/");
  // Crew members (ACTIVE, OPTED_OUT for reentry, or INACTIVE read-only notice) reach the portal;
  // the page itself gates patrolling on ACTIVE. Elevated roles oversee the crew.
  const isCrew = me?.crewStatus != null;
  if (!isCrew && !elevated) redirect("/");
  const nav = resolveWorkspaceNavigation({
    account: {
      role,
      suspendedAt: me?.suspendedAt ?? null,
      mergedIntoId: me?.mergedIntoId ?? null,
      recoveryVoidedAt: me?.recoveryVoidedAt ?? null,
      crewStatus: me?.crewStatus ?? null,
      tutorAccessRevoked: me?.tutorAccessRevoked ?? false,
      canTranslate: me?.canTranslate ?? false,
      schoolDeparture: me?.schoolDeparture ?? null,
      tutor: me?.tutor ?? null,
    },
    crewEnabled: features.CREW,
    currentArea: "crew",
    labels: workspaceNavLabels(t),
  });
  const accountLabel = t(
    elevated ? "account.title" : "components.userMenu.settings",
  );
  const accountItems = [
    {
      href: elevated ? "/admin/messages" : "/messages",
      label: t("workflows.messages"),
      group: "tools" as const,
    },
    {
      href: "/my-account",
      label: accountLabel,
      group: "account" as const,
    },
  ];
  const displayName = me?.name ?? session.user.name ?? me?.email ?? role;
  const username = me?.username ?? me?.tutor?.username;

  return (
    <TRPCReactProvider identity={sessionIdentity(session)}>
      <div className="min-h-screen">
        <WorkspaceHeader
          href="/patrol"
          title={t("components.workspaceTitles.patrol")}
          switcherItems={nav.items}
          switcherLabels={workspaceSwitcherLabels(t)}
          skipLabel={t("common.skipToContent")}
          account={
            <UserAvatar
              name={displayName}
              username={username}
              email={me?.email ?? session.user.email}
              role={role}
              roleLabel={t("crew.role")}
              items={accountItems}
              compactAtDesktop
            />
          }
        />

        <main
          id="main-content"
          className="mx-auto max-w-5xl px-4 py-5 sm:py-6 lg:px-6"
        >
          {children}
        </main>
      </div>
    </TRPCReactProvider>
  );
}
