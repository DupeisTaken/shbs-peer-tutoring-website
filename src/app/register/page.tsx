import type { Metadata } from "next";
import {
  PublicFormPage,
  PublicFormCard,
  PublicFormRoute,
} from "~/app/_components/public-form-page";
import { getSignupPageHeader } from "~/app/_components/signup-page-header";
import { getTranslations } from "next-intl/server";

import { pageMetadata } from "~/server/branding-metadata";
import { RegisterFlow } from "./register-flow";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { auth } from "~/server/auth";
import { shouldUseSecureCookiePrefix } from "~/server/auth/pending-two-factor";
import { cookies } from "next/headers";

export async function generateMetadata(): Promise<Metadata> {
  return {
    ...(await pageMetadata("auth.register.title")),
    robots: { index: false, follow: false },
    // The URL may carry an invitation id or code; never forward it as a referrer.
    referrer: "no-referrer",
  };
}

/**
 * All invitation sources converge here. Keep the public viewer and tutee routes
 * visible so visitors without a code can find the right starting point.
 */
export default async function RegisterPage({
  searchParams,
}: { searchParams?: Promise<{ invitation?: string; code?: string }> } = {}) {
  const [t, features, params, session] = await Promise.all([
    getTranslations(),
    getFeatures(db),
    searchParams,
    auth(),
  ]);
  const signedIn = Boolean(session?.user);
  const [{ headerTitle, header }, cookieStore] = await Promise.all([
    getSignupPageHeader({ t, session }),
    params?.invitation ? cookies() : Promise.resolve(null),
  ]);
  const initialProof =
    params?.invitation && cookieStore
      ? shouldUseSecureCookiePrefix()
        ? cookieStore.get(`__Secure-invitation-${params.invitation}`)?.value
        : (cookieStore.get(`__Secure-invitation-${params.invitation}`)?.value ??
          cookieStore.get(`invitation-${params.invitation}`)?.value)
      : undefined;
  const hasVerifiedHandoff = Boolean(params?.invitation && initialProof);
  return (
    <PublicFormPage
      headerTitle={headerTitle}
      header={header}
      title={t(
        hasVerifiedHandoff
          ? "accountInvitation.setupPageTitle"
          : "accountInvitation.pageTitle",
      )}
      backLabel={t("common.backToMain")}
      footer={
        signedIn ? undefined : (
          <div className="space-y-4">
            {features.VIEWER_SIGNUP && (
              <PublicFormRoute
                href="/viewer"
                label={t("auth.signupRoutes.viewerLink")}
              >
                {t("auth.signupRoutes.viewerHelp")}
              </PublicFormRoute>
            )}
            <PublicFormRoute href="/tutee" label={t("survey.requestTutor")}>
              {t("auth.signupRoutes.tuteeHelp")}
            </PublicFormRoute>
            <div className="border-t border-slate-200 pt-4">
              <PublicFormRoute
                href="/signin"
                label={t("auth.register.backToSignIn")}
              />
            </div>
          </div>
        )
      }
    >
      <PublicFormCard>
        <RegisterFlow
          key={params?.invitation ?? "staff-key"}
          invitationId={params?.invitation}
          initialCode={params?.code?.slice(0, 12)}
          initialProof={initialProof}
          signedIn={signedIn}
          viewerSignupAvailable={features.VIEWER_SIGNUP}
        />
      </PublicFormCard>
    </PublicFormPage>
  );
}
