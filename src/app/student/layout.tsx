import { Suspense } from "react";
import { portalAccess } from "~/lib/portal-access";
import { sessionIdentity } from "~/lib/session-identity";
import { messageDestination } from "~/lib/messaging";
import {
  resolveWorkspaceNavigation,
  workspaceNavLabels,
  workspaceSwitcherLabels,
} from "~/lib/workspace-navigation";
import { DepartureBanner } from "~/app/_components/school-departure";
import { TRPCError } from "@trpc/server";
import * as policyAcceptance from "~/server/policy-acceptance";
import { WorkspaceHeader } from "~/app/_components/workspace-header";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getLocale, getMessages, getTranslations } from "next-intl/server";
import { MergedIntlProvider } from "~/i18n/merged-intl-provider";
import { pickClientMessages } from "~/i18n/public-namespaces";
import { prepareAccountReviewClientI18nBundle } from "~/server/i18n/client-bundle";
import { CSP_NONCE_HEADER } from "~/server/security-headers";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { UserAvatar } from "~/app/_components/user-avatar";
import { getFeatures } from "~/server/program/features";
import { TRPCReactProvider } from "~/trpc/react";
import { tuteePeriodMessages } from "./period-messages";
import { TuteePersonalView } from "./personal-view";

/** Participation is independent of role. All active accounts enter; APIs scope records by ownership. */
export default async function TuteeLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user) redirect("/signin");
  const [me, t, locale, features] = await Promise.all([
    getRequestUser(session.user.id),
    getTranslations(),
    getLocale(),
    getFeatures(db),
  ]);
  if (!me || me.mergedIntoId || me.recoveryVoidedAt) redirect("/signin");
  if (me.suspendedAt) redirect("/suspended");
  if (me.mustChangePassword === true || me.emailVerifiedAt === null)
    redirect("/onboarding/email");
  if (me.role === "VIEWER") redirect("/my-account");
  // Visiting offers onboarding, never silently grants participation. The root policy gate
  // records an exact revision and refreshes this server boundary after acceptance.
  // Check access first via narrow `hasAccountPolicy` (omitting multi-10KB JSON snapshots),
  // and only load the published policy document when the inline consent gate must render.
  const access = portalAccess(me);
  const needsPolicyCheck =
    !access.departed && me.tuteeMember && Boolean(me.tutor);
  const checkAccountPolicy =
    "hasAccountPolicy" in policyAcceptance &&
    typeof policyAcceptance.hasAccountPolicy === "function"
      ? policyAcceptance.hasAccountPolicy
      : policyAcceptance.findAccountPolicy;
  const pastAcceptance = needsPolicyCheck
    ? await checkAccountPolicy(db, session.user.id, "tutee-policy")
    : null;
  const hasAccess =
    access.departed || (me.tuteeMember && (!me.tutor || !!pastAcceptance));
  const readNonce = async (): Promise<string | undefined> => {
    try {
      return (await headers()).get(CSP_NONCE_HEADER) ?? undefined;
    } catch {
      return undefined;
    }
  };
  const [policy, accountReviewBundle, nonce, messages] = await Promise.all([
    hasAccess
      ? Promise.resolve(null)
      : policyAcceptance
          .currentPolicy(db, "tutee-policy")
          .catch((error: unknown) => {
            if (
              error instanceof TRPCError &&
              error.code === "PRECONDITION_FAILED"
            )
              return null;
            throw error;
          }),
    hasAccess
      ? Promise.resolve(null)
      : prepareAccountReviewClientI18nBundle(locale),
    hasAccess ? Promise.resolve(undefined) : readNonce(),
    features.QUARTER_SYSTEM ? Promise.resolve(null) : getMessages(),
  ]);
  const nav = resolveWorkspaceNavigation({
    account: me,
    crewEnabled: features.CREW,
    currentArea: "tutee",
    labels: workspaceNavLabels(t),
  });
  const items = [
    {
      href: messageDestination(me.role),
      label: t("tuteePortal.messages"),
      group: "tools" as const,
    },
    {
      href: "/my-account",
      label: t("tuteePortal.account"),
      group: "account" as const,
    },
  ];
  const participationNotice = (
    <section className="card space-y-3 p-4 sm:p-5">
      <h1 className="page-title">{t("workflow.policyTitle")}</h1>
      <p className="muted">
        {t(policy ? "workflow.policyHistoryAccess" : "workflow.policyLoadError")}
      </p>
      <div>
        <Link href="/student" className="btn-secondary">
          {t("workflow.policyRefresh")}
        </Link>
      </div>
    </section>
  );
  const content = (
    <div className="min-h-screen">
      <WorkspaceHeader
        href="/student"
        title={t("components.workspaceTitles.tutee")}
        switcherItems={nav.items}
        switcherLabels={workspaceSwitcherLabels(t)}
        skipLabel={t("common.skipToContent")}
        account={
          <UserAvatar
            name={me.name ?? me.username ?? me.email}
            username={me.username}
            email={me.email}
            role={me.role}
            items={items}
            compactAtDesktop
          />
        }
      />
      <main id="main-content" tabIndex={-1} className="min-w-0">
        {hasAccess ? (
          children
        ) : (
          <>
            {/* eslint-disable-next-line @next/next/no-sync-scripts */}
            <script src={accountReviewBundle!.scriptUrl} nonce={nonce} />
            <MergedIntlProvider
              bundleId={accountReviewBundle!.bundleId}
              scriptUrl={accountReviewBundle!.scriptUrl}
              overrides={accountReviewBundle!.overrides}
            >
              <div className="mx-auto max-w-6xl space-y-5 px-4 py-5 sm:py-6 lg:px-6">
                <DepartureBanner />
                <Suspense fallback={participationNotice}>
                  <TuteePersonalView fallback={participationNotice} />
                </Suspense>
              </div>
            </MergedIntlProvider>
          </>
        )}
      </main>
    </div>
  );
  // Nested messages affect client workflow panels without changing global policy-gate copy.
  // Serialize only the overridden `workflow` namespace (~10 KB) instead of the full ~487 KB catalog.
  const wrapped = features.QUARTER_SYSTEM ? (
    content
  ) : (
    <MergedIntlProvider
      messages={pickClientMessages(tuteePeriodMessages(messages ?? {}, false), [
        "workflow",
      ])}
    >
      {content}
    </MergedIntlProvider>
  );
  return (
    <TRPCReactProvider identity={sessionIdentity(session)}>
      {wrapped}
    </TRPCReactProvider>
  );
}
