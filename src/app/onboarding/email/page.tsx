import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { pageMetadata } from "~/server/branding-metadata";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { APP_TITLE } from "~/server/branding";
import { hasReadyCredentials } from "~/lib/account-readiness";
import { SignOutButton } from "~/app/_components/sign-out-button";
import { OnboardingForm } from "./onboarding-form";
import {
  PublicFormPage,
  PublicFormCard,
} from "~/app/_components/public-form-page";

export async function generateMetadata() {
  return pageMetadata("auth.onboarding.title");
}

/**
 * First-login gate for an unverified email or a required password change. Both conditions
 * must be cleared before leaving this page, matching the tutor layout. Mailbox proof and
 * password setup happen through the existing emailed recovery link; 2FA stays unchanged.
 */
export default async function OnboardingEmailPage() {
  const session = await auth();
  if (!session?.user) redirect("/signin");

  const user = await db.user.findUnique({
    where: { id: session.user.id },
    select: {
      email: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      passwordHash: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      historyAccessRevision: true,
    },
  });

  if (
    !user ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.historyAccessRevision !== (session.historyAccessRevision ?? 0)
  )
    redirect("/signin");
  if (user.suspendedAt) redirect("/suspended");

  const isElevated =
    session.role === "HEAD" ||
    session.role === "ADMIN" ||
    session.role === "COORDINATOR";
  if (hasReadyCredentials(user))
    redirect(
      isElevated || session.role === "VIEWER"
        ? "/admin"
        : session.tutorId
          ? "/dashboard"
          : "/",
    );

  const t = await getTranslations();

  return (
    <PublicFormPage
      title={t("auth.onboarding.title")}
      description={t("auth.onboarding.intro")}
      backLabel={t("common.backToMain")}
      showBack={false}
      notice={
        <p className="text-center text-sm text-slate-600">
          {t("auth.onboarding.welcome", { appTitle: APP_TITLE })}
        </p>
      }
    >
      <PublicFormCard>
        <div className="space-y-4">
          <OnboardingForm defaultEmail={user?.email ?? ""} />
          <div className="border-t border-slate-100 pt-3">
            <SignOutButton />
          </div>
        </div>
      </PublicFormCard>
    </PublicFormPage>
  );
}
