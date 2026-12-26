"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { AcademicError } from "~/app/_components/academic-error";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { SigninAccess } from "../signup/signin-access";

export function InvitationCompletionPanel({
  completedKind,
  academicConfirmationRequired,
  sessionEstablishing,
  loginFailed,
  nextHref,
  postSaveSignInUrl,
}: {
  completedKind: string | undefined;
  academicConfirmationRequired: boolean;
  sessionEstablishing: boolean;
  loginFailed: boolean;
  nextHref: string;
  postSaveSignInUrl: string;
}) {
  const t = useTranslations("accountInvitation");
  return (
    <section className="space-y-4" aria-live="polite">
      <p>{t("saved")}</p>
      {academicConfirmationRequired && (
        <InlineNotice tone="warning" announcement="status">
          <AcademicError message="ACADEMIC_CONFIRMATION_REQUIRED" selfService />
        </InlineNotice>
      )}
      <p className="muted text-sm">
        {t(completedKind === "HISTORY" ? "historyNext" : "nextHelp")}
      </p>
      {!sessionEstablishing && loginFailed && (
        <InlineNotice tone="warning" announcement="alert">
          <p>{t("savedLoginFailed")}</p>
        </InlineNotice>
      )}
      {sessionEstablishing ? (
        <Button type="button" variant="primary" className="w-full" disabled>
          {t("continue")}
        </Button>
      ) : (
        <Link
          className="btn-primary w-full text-center"
          prefetch={false}
          href={loginFailed ? postSaveSignInUrl : nextHref}
        >
          {t(loginFailed ? "signIn" : "continue")}
        </Link>
      )}
      {completedKind === "TUTEE" && (
        <SigninAccess signedIn={!sessionEstablishing && !loginFailed} />
      )}
    </section>
  );
}
