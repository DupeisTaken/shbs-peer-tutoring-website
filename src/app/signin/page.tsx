import { pageMetadata } from "~/server/branding-metadata";
import {
  PublicFormPage,
  PublicFormCard,
  PublicFormRoute,
} from "~/app/_components/public-form-page";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { SESSION_RECOVERY_COOKIE } from "~/lib/session-recovery";
import { SignInForm } from "./sign-in-form";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { returnDestination } from "~/lib/return-destination";

export async function generateMetadata() {
  return pageMetadata("auth.signinTitle");
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string; callbackUrl?: string }>;
}) {
  // An authenticated email click can continue directly; otherwise retain the same
  // validated destination through both form steps. Home is the safe fallback.
  const [session, params, t, features, cookieStore] = await Promise.all([
    auth(),
    searchParams,
    getTranslations(),
    getFeatures(db),
    cookies(),
  ]);
  const callbackUrl = returnDestination(
    params.callbackUrl,
    process.env.AUTH_URL ?? "http://localhost:3000",
  );
  if (session?.user) redirect(callbackUrl);

  const reason = params.reason;
  const passwordChanged = reason === "password-changed";
  const expired =
    reason === "session-expired" ||
    cookieStore.has(SESSION_RECOVERY_COOKIE);

  return (
    <PublicFormPage
      title={t("auth.signinTitle")}
      description={t("auth.signinSubtitle")}
      backLabel={t("common.backToMain")}
      skipLabel={t("common.skipToContent")}
      notice={
        (expired || passwordChanged) && (
          <InlineNotice tone="warning" announcement="status">
            <p className="text-center leading-6">
              {t(
                passwordChanged
                  ? "auth.passwordChangedSignIn"
                  : "auth.sessionExpired",
              )}
            </p>
          </InlineNotice>
        )
      }
      footer={
        <div className="space-y-4">
          <div className="flex flex-wrap justify-center gap-x-5">
            <PublicFormRoute href="/tutee" label={t("survey.requestTutor")} />
            <PublicFormRoute
              href="/register"
              label={t("auth.signupRoutes.invitationLink")}
            />
          </div>
          {features.VIEWER_SIGNUP && (
            <div className="border-t border-slate-200 pt-4">
              <PublicFormRoute
                href="/viewer"
                label={t("auth.signupRoutes.viewerLink")}
              >
                {t("auth.signupRoutes.viewerHelp")}
              </PublicFormRoute>
            </div>
          )}
        </div>
      }
    >
      <PublicFormCard>
        <SignInForm callbackUrl={callbackUrl} />
        <div className="mt-3 text-center">
          <PublicFormRoute
            href="/forgot-password"
            label={t("auth.forgotPassword")}
          />
        </div>
      </PublicFormCard>
    </PublicFormPage>
  );
}
