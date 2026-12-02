import {
  PublicFormPage,
  PublicFormCard,
  PublicFormRoute,
} from "~/app/_components/public-form-page";
import { getSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { pageMetadata } from "~/server/branding-metadata";
import { ViewerSignupFlow } from "./viewer-signup-flow";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { auth } from "~/server/auth";
import {
  canonicalAccountDisplayName,
  resolveSignedInSignupAccount,
  signedInWorkspaceHref,
} from "~/server/auth/signed-in-signup";

export async function generateMetadata() {
  return pageMetadata("accountInvitation.requestTitle");
}

export default async function ViewerSignupPage() {
  // Viewer registration off -> no public signup.
  const features = await getFeatures(db);
  if (!features.VIEWER_SIGNUP) redirect("/");

  const [t, session] = await Promise.all([getTranslations(), auth()]);
  const signedIn = Boolean(session?.user);
  const resolvedAccount = session?.user.id
    ? await resolveSignedInSignupAccount(db, session.user.id)
    : null;
  const signedInAccount = resolvedAccount?.ready
    ? {
        name: canonicalAccountDisplayName(resolvedAccount.user),
        email: resolvedAccount.user.email,
        workspaceHref: signedInWorkspaceHref(resolvedAccount.user),
      }
    : null;
  const headerTitle = t("components.workspaceTitles.signupForms");
  const signedInHeader = signedIn
    ? await getSignedInWorkspaceHeader({
        href: "/",
        title: headerTitle,
        session,
      })
    : null;
  return (
    <PublicFormPage
      headerTitle={headerTitle}
      header={signedInHeader ?? undefined}
      title={t("accountInvitation.requestTitle")}
      description={
        signedIn
          ? t("public.signedInSignup.viewerIntro")
          : t("accountInvitation.requestHelp")
      }
      backLabel={t("common.backToMain")}
      footer={
        <div className="space-y-4">
          <PublicFormRoute
            href="/register"
            label={t("auth.signupRoutes.invitationLink")}
          >
            {t("auth.signupRoutes.invitationHelp")}
          </PublicFormRoute>
          <PublicFormRoute href="/tutee" label={t("survey.requestTutor")}>
            {t("auth.signupRoutes.tuteeHelp")}
          </PublicFormRoute>
          {!signedIn && (
            <div className="border-t border-slate-200 pt-4">
              <p className="text-slate-600">
                {t("public.viewerSignup.alreadyHave")}
              </p>
              <PublicFormRoute
                href="/signin"
                label={t("public.viewerSignup.signIn")}
              />
            </div>
          )}
        </div>
      }
    >
      <PublicFormCard>
        <ViewerSignupFlow
          signedIn={signedIn}
          signedInAccount={signedInAccount}
        />
      </PublicFormCard>
    </PublicFormPage>
  );
}
