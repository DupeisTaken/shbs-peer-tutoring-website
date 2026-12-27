import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { pageMetadata } from "~/server/branding-metadata";
import { CrewSignupForm } from "./crew-signup-form";
import { PublicFormPage } from "~/app/_components/public-form-page";
import { getSignupPageHeader } from "~/app/_components/signup-page-header";
import { auth } from "~/server/auth";
import { getRequestUser } from "~/server/auth/request-user";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";

export async function generateMetadata() {
  return pageMetadata("public.crewSignup.title");
}

export default async function CrewSignupPage() {
  // Crew module off -> no public crew application.
  const features = await getFeatures(db);
  if (!features.CREW) redirect("/");

  const [t, session] = await Promise.all([getTranslations(), auth()]);
  const account = session?.user?.id
    ? await getRequestUser(session.user.id)
    : null;
  if (account && !account.mergedIntoId && !account.recoveryVoidedAt) {
    if (account.suspendedAt) redirect("/suspended");
  }
  const signedIn = Boolean(
    account && !account.mergedIntoId && !account.recoveryVoidedAt,
  );
  const { headerTitle, header } = await getSignupPageHeader({ t, session });
  return (
    <PublicFormPage
      wide
      headerTitle={headerTitle}
      header={header}
      title={t("public.crewSignup.title")}
      description={
        signedIn
          ? t("public.signedInSignup.crewIntro")
          : t("public.crewSignup.intro")
      }
      backLabel={t("common.backToMain")}
    >
      <CrewSignupForm signedIn={signedIn} />

      {!signedIn && (
        <p className="muted mt-6 text-center">
          {t("public.crewSignup.alreadyMember")}{" "}
          <Link href="/signin" className="link">
            {t("public.crewSignup.signIn")}
          </Link>
        </p>
      )}
    </PublicFormPage>
  );
}
