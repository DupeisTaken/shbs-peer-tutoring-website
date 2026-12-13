import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { sessionIdentity } from "~/lib/session-identity";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";
import { PublicHeader } from "~/app/_components/public-header";
import { UserAvatar } from "~/app/_components/user-avatar";
import { WorkspaceHeader } from "~/app/_components/workspace-header";

export default async function HelpLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const [session, t, features] = await Promise.all([
    auth(),
    getTranslations(),
    getFeatures(db),
  ]);

  const me = session?.user ? await getRequestUser(session.user.id) : null;

  if (me && !me.suspendedAt && !me.mergedIntoId) {
    const staff = ["HEAD", "ADMIN", "COORDINATOR"].includes(me.role);
    const elevated = staff || me.role === "VIEWER";
    const canTutor =
      !me.tutorAccessRevoked &&
      !!me.tutor &&
      (!elevated || me.tutor.status !== "ARCHIVED");

    const nav = resolveWorkspaceNavigation({
      account: me,
      crewEnabled: features.CREW,
      currentArea: "help",
      labels: workspaceNavLabels(t),
    });

    const accountItems = [
      {
        href: staff ? "/admin/messages" : "/messages",
        label: t("workflows.messages"),
        group: "tools" as const,
      },
      ...(staff
        ? [
            {
              href: "/admin/student-support",
              label: t("workflows.support"),
              group: "tools" as const,
            },
          ]
        : me.role === "VIEWER"
          ? [
              {
                href: "/student-support",
                label: t("workflows.support"),
                group: "tools" as const,
              },
            ]
          : []),
      ...(canTutor
        ? [
            {
              href: "/handbook",
              label: t("tutor.nav.handbook"),
              group: "tools" as const,
            },
          ]
        : []),
      {
        href: "/my-account",
        label: t(elevated ? "account.title" : "components.userMenu.settings"),
        group: "account" as const,
      },
    ];

    const displayName = me.name ?? me.username ?? me.email;
    const username = me.username ?? me.tutor?.username;

    return (
      <div className="min-h-screen">
        <WorkspaceHeader
          href="/help"
          title={t("helpNav.title")}
          switcherItems={nav.items}
          switcherLabels={workspaceSwitcherLabels(t)}
          skipLabel={t("common.skipToContent")}
          sessionIdentity={sessionIdentity(session)}
          account={
            <UserAvatar
              name={displayName}
              username={username}
              email={me.email}
              role={me.role}
              items={accountItems}
              compactAtDesktop
            />
          }
        />
        {children}
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      <PublicHeader
        href="/"
        showBack
        title={t("helpNav.title")}
        linkTitle={t("common.backToMain")}
        skipLabel={t("common.skipToContent")}
      />
      {children}
    </div>
  );
}
