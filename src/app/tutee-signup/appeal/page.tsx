import { getTranslations } from "next-intl/server";
import { pageMetadata } from "~/server/branding-metadata";
import { PublicFormPage } from "~/app/_components/public-form-page";
import { getSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";
import { SignupAppeal } from "./signup-appeal";

export async function generateMetadata() {
  return {
    ...(await pageMetadata("signupAppeal.title")),
    robots: { index: false, follow: false },
    referrer: "no-referrer" as const,
  };
}

/** This email capability is checked on the server by every read/write. The page
 * never looks up requests by contact email or exposes their submitted answers. */
export default async function SignupAppealPage() {
  const t = await getTranslations();
  const headerTitle = t("components.workspaceTitles.signupForms");
  const signedInHeader = await getSignedInWorkspaceHeader({
    href: "/",
    title: headerTitle,
  });
  return (
    <PublicFormPage
      headerTitle={headerTitle}
      header={signedInHeader ?? undefined}
      title={t("signupAppeal.title")}
      description={t("signupAppeal.help")}
      backLabel={t("survey.back")}
      backHref="/tutee"
    >
      <SignupAppeal />
    </PublicFormPage>
  );
}
