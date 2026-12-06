import type { Metadata } from "next";
import {
  PublicFormPage,
  PublicFormCard,
  PublicFormRoute,
} from "~/app/_components/public-form-page";
import { getSignedInWorkspaceHeader } from "~/app/_components/signed-in-workspace-header";
import { getTranslations } from "next-intl/server";

import { pageMetadata } from "~/server/branding-metadata";
import { ResetPasswordForm } from "./reset-password-form";

export async function generateMetadata(): Promise<Metadata> {
  return {
    ...(await pageMetadata("auth.reset.title")),
    robots: { index: false, follow: false },
    // The URL carries a password-reset capability token; never forward it as a referrer.
    referrer: "no-referrer",
  };
}

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const t = await getTranslations();
  const signedInHeader = await getSignedInWorkspaceHeader({
    href: "/reset-password",
    title: t("auth.reset.title"),
  });

  return (
    <PublicFormPage
      title={t("auth.reset.title")}
      backLabel={t("common.backToMain")}
      header={signedInHeader ?? undefined}
      footer={
        signedInHeader ? undefined : (
          <PublicFormRoute href="/signin" label={t("auth.reset.backToSignIn")} />
        )
      }
    >
      <PublicFormCard>
        {token ? (
          <ResetPasswordForm token={token} />
        ) : (
          <div className="space-y-4 text-center">
            <p className="text-slate-700">{t("auth.reset.missingToken")}</p>
            <PublicFormRoute
              href="/forgot-password"
              label={t("auth.reset.requestLink")}
            />
          </div>
        )}
      </PublicFormCard>
    </PublicFormPage>
  );
}
