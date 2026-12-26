"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { InlineNotice } from "~/app/_components/ui/patterns";
import {
  OnboardingRequiredNotice,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";

export function TutorSignupSuccessView({
  signedIn,
  name,
  email,
}: {
  signedIn: boolean;
  name: string;
  email: string;
}) {
  const t = useTranslations();

  if (signedIn) {
    return (
      <div className="card p-8 text-center">
        <h2 className="text-xl font-semibold text-slate-900">
          {t("public.tutorSignup.successTitle")}
        </h2>
        <p className="muted mt-2">
          {t("public.signedInSignup.tutorSuccessBody", { name, email })}
        </p>
        <p className="muted mt-4">{t("public.applicationRetryNotice")}</p>
      </div>
    );
  }

  return (
    <div className="card p-8 text-center">
      <h2 className="text-xl font-semibold text-slate-900">
        {t("public.tutorSignup.successTitle")}
      </h2>
      <p className="muted mt-2">
        {t("public.tutorSignup.successBody", { name, email })}
      </p>
      <p className="muted mt-4">{t("public.applicationRetryNotice")}</p>
      <p className="muted mt-4">
        {t("public.tutorSignup.journey.registerHelp")}
      </p>
      <Link
        href="/register"
        className="btn-secondary mt-4 min-h-11 lg:min-h-10"
      >
        {t("public.tutorSignup.haveCode")}
      </Link>
    </div>
  );
}

export function TutorSignupGateView({
  kind,
  onRetry,
  account,
}: {
  kind:
    | "loadError"
    | "loading"
    | "needsOnboarding"
    | "alreadyActive"
    | "revoked"
    | "pendingApplication";
  onRetry?: () => void;
  account?: { name: string; email: string } | null;
}) {
  const t = useTranslations();

  if (kind === "loadError") {
    return (
      <section className="card space-y-4 p-6">
        <p role="alert">{t("public.tutorSignup.loadFailed")}</p>
        <button type="button" className="btn-secondary" onClick={onRetry}>
          {t("survey.retry")}
        </button>
      </section>
    );
  }

  if (kind === "loading") {
    return (
      <p role="status" className="card p-6">
        {t("workflows.loading")}
      </p>
    );
  }

  if (kind === "needsOnboarding") {
    return <OnboardingRequiredNotice />;
  }

  if (kind === "alreadyActive") {
    return (
      <InlineNotice
        tone="info"
        announcement="status"
        action={
          <Link href="/dashboard" className="btn-primary">
            {t("public.signedInSignup.openTutorDashboard")}
          </Link>
        }
      >
        <p>{t("public.signedInSignup.tutorAlreadyActive")}</p>
      </InlineNotice>
    );
  }

  if (kind === "revoked") {
    return (
      <InlineNotice tone="warning" announcement="status">
        <p>{t("public.signedInSignup.tutorRevoked")}</p>
      </InlineNotice>
    );
  }

  return (
    <div className="space-y-4">
      {account && (
        <SignedInSignupNotice
          name={account.name}
          email={account.email}
          returnTo="/tutor-signup"
        />
      )}
      <InlineNotice tone="info" announcement="status">
        <p>{t("public.signedInSignup.tutorPendingApplication")}</p>
      </InlineNotice>
    </div>
  );
}
