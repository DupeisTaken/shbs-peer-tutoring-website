import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { sessionIdentity } from "~/lib/session-identity";
import { WorkspaceHeader } from "./workspace-header";
import { SectionLinks } from "./section-links";
import { UserAvatar } from "./user-avatar";
import { TRPCReactProvider } from "~/trpc/react";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";

/** Shared, small shell for participant and management workflows; APIs enforce data ownership. */
export async function WorkflowShell({
  title,
  children,
  management = false,
  width = "default",
}: {
  title: string;
  children: React.ReactNode;
  management?: boolean;
  /** Use "narrow" (max-w-3xl) for centered single-column forms such as Account Settings. */
  width?: "default" | "narrow";
}) {
  const [session, rootT, features] = await Promise.all([
    auth(),
    getTranslations(),
    getFeatures(db),
  ]);
  if (!session?.user) redirect("/signin");
  const user = await getRequestUser(session.user.id);
  if (!user || user.mergedIntoId || user.recoveryVoidedAt) redirect("/signin");
  if (user.suspendedAt) redirect("/suspended");
  if (!user.emailVerifiedAt || user.mustChangePassword)
    redirect("/onboarding/email");
  const staff = ["HEAD", "ADMIN", "COORDINATOR"].includes(user.role);
  if (management && !staff) redirect("/");
  const t = (key: string) => rootT(`workflows.${key}`);
  const common = (key: string) => rootT(`common.${key}`);
  const nav = resolveWorkspaceNavigation({
    account: user,
    crewEnabled: features.CREW,
    currentArea: null,
    labels: workspaceNavLabels(rootT),
  });
  const taskItems = [
    { href: "/my-account", label: t("settings") },
    { href: "/", label: t("home") },
    { href: staff ? "/admin/messages" : "/messages", label: t("messages") },
    ...(staff
      ? [{ href: "/admin/student-support", label: t("support") }]
      : []),
  ];
  // Messages and Tutee Support are already in SectionLinks; keep the avatar menu focused on the canonical account destination.
  const avatarItems = [
    {
      href: "/my-account",
      label: t("settings"),
      group: "account" as const,
    },
  ];
  return (
    <TRPCReactProvider identity={sessionIdentity(session)}>
      <div className="min-h-screen">
        <WorkspaceHeader
          href="/"
          title={title}
          switcherItems={nav.items}
          switcherLabels={workspaceSwitcherLabels(rootT)}
          skipLabel={common("skipToContent")}
          account={await UserAvatar({
            name: user.name ?? user.username ?? user.email,
            username: user.username,
            email: user.email,
            role: user.role,
            compactAtDesktop: true,
            items: avatarItems,
          })}
        />
        <main
          id="main-content"
          tabIndex={-1}
          className={`mx-auto ${width === "narrow" ? "max-w-3xl" : "max-w-5xl"} space-y-6 px-4 py-6 lg:px-6`}
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-slate-200/80 pb-3">
            <h1 className="page-title">{title}</h1>
            <SectionLinks label={title} items={taskItems} />
          </div>
          {children}
        </main>
      </div>
    </TRPCReactProvider>
  );
}
