import { portalAccess } from "~/lib/portal-access";
import { WorkspaceHeader } from "~/app/_components/workspace-header";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";
import { redirect } from "next/navigation";

import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { SignOutButton } from "~/app/_components/sign-out-button";
import { UserAvatar } from "~/app/_components/user-avatar";

/**
 * Gates the entire tutor section. Requires an authenticated user linked to a Tutor record.
 * Authorization is enforced here on the server (in addition to the middleware and per-procedure
 * checks) — never trust the client. Also enforces first-login onboarding and renders the
 * shared tutor top bar with the user-avatar menu.
 */
export default async function TutorLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();

  if (!session?.user) redirect("/signin");
  // Suspension precedes link/onboarding checks so every suspended tutor can reach their appeal.
  const me = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      email: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      canTranslate: true,
      crewStatus: true,
      tutorId: true,
      tutorAccessRevoked: true,
      schoolDeparture: true,
      tutor: { select: { username: true, status: true } },
    },
  });
  if (!me || me.mergedIntoId || me.recoveryVoidedAt) redirect("/signin");
  if (me.suspendedAt) redirect("/suspended");

  const liveRole = me.role;
  const isElevated =
    liveRole === "HEAD" ||
    liveRole === "ADMIN" ||
    liveRole === "COORDINATOR";

  // VIEWER can return to management without gaining elevated write permissions.
  const access = portalAccess(me);
  const canEnterManagement = access.canReadManagement;

  // Enforce live tutor link and revocation status from DB rather than trusting stale JWT claims.
  const liveTutorId =
    liveRole === "VIEWER" || me.tutorAccessRevoked ? null : me.tutorId;
  if (!liveTutorId) redirect(canEnterManagement ? "/admin" : "/");

  const t = await getTranslations();

  // Stale-session guard: verify the live tutor link still resolves to a Tutor row.
  const linkedTutor = await db.tutor.findUnique({
    where: { id: liveTutorId },
    select: { id: true, status: true },
  });
  if (!linkedTutor) {
    if (canEnterManagement) redirect("/admin");
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="card max-w-sm p-6 text-center">
          <h1 className="section-title">{t("auth.staleSession.title")}</h1>
          <p className="muted mt-2 text-sm">{t("auth.staleSession.body")}</p>
          <div className="mt-4 flex justify-center">
            <SignOutButton />
          </div>
        </div>
      </main>
    );
  }

  // Can-tutor permission gate. An ARCHIVED tutor linked to a management account means can-tutor was
  // turned off (the link is kept only to preserve the record) — so this account is NOT permitted in
  // the tutor area; send them back to their admin area. (A genuine ARCHIVED *pure* tutor isn't
  // management and keeps read-only access to their own history per the lifecycle, so it's unaffected.)
  if (
    (isElevated || liveRole === "VIEWER") &&
    linkedTutor.status === "ARCHIVED"
  )
    redirect("/admin");

  // First-login gate: confirm contact email + set a real password (auto-provisioned
  // accounts arrive on the shared default with mustChangePassword).
  if (!me.emailVerifiedAt || me.mustChangePassword)
    redirect("/onboarding/email");

  const features = await getFeatures(db);
  const nav = resolveWorkspaceNavigation({
    account: {
      role: liveRole,
      suspendedAt: me.suspendedAt ?? null,
      mergedIntoId: me.mergedIntoId ?? null,
      crewStatus: me.crewStatus ?? null,
      tutorId: liveTutorId,
      tutorAccessRevoked: me.tutorAccessRevoked,
      canTranslate: me.canTranslate ?? false,
      schoolDeparture: me.schoolDeparture ?? null,
      tutor: me.tutor ?? linkedTutor,
    },
    crewEnabled: features.CREW,
    currentArea: "tutor",
    labels: workspaceNavLabels(t),
  });
  const accountItems = [
    {
      href: isElevated ? "/admin/messages" : "/messages",
      label: t("workflows.messages"),
      group: "tools" as const,
    },
    {
      href: "/handbook",
      label: t("tutor.nav.handbook"),
      group: "tools" as const,
    },
    {
      href: "/my-account",
      label: t("components.userMenu.settings"),
      group: "account" as const,
    },
  ];

  return (
    <div className="min-h-screen">
      {/* Shared top-bar theme with the admin area: workspace selector left, global controls right. */}
      <WorkspaceHeader
        href="/dashboard"
        title={t("components.workspaceTitles.tutor")}
        switcherItems={nav.items}
        switcherLabels={workspaceSwitcherLabels(t)}
        skipLabel={t("common.skipToContent")}
        account={
          <UserAvatar
            name={session.user.name ?? me.email}
            username={me.tutor?.username}
            email={me.email}
            role={liveRole}
            items={accountItems}
            compactAtDesktop
          />
        }
      />
      {children}
    </div>
  );
}
