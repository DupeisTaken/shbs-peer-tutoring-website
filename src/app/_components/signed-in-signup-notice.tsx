"use client";

import Link from "next/link";
import { useTransition } from "react";
import { useTranslations } from "next-intl";
import { signOutToSignupPath } from "~/app/_actions/auth";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";

export type SignupReturnPath =
  | "/tutee-signup"
  | "/tutor-signup"
  | "/crew-signup"
  | "/viewer-signup"
  | "/register-account";

/**
 * Replaces manual email/name inputs on public signup forms when a verified account is
 * signed in, while keeping an explicit sign-out path for shared devices.
 */
export function SignedInSignupNotice({
  name,
  email,
  returnTo,
  disabled = false,
}: {
  name: string;
  email: string;
  returnTo: SignupReturnPath;
  disabled?: boolean;
}) {
  const t = useTranslations("public.signedInSignup");
  const [signingOut, startSignOut] = useTransition();
  return (
    <InlineNotice
      tone="info"
      announcement="status"
      action={
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || signingOut}
          onClick={() => {
            startSignOut(() => {
              void signOutToSignupPath(returnTo);
            });
          }}
        >
          {signingOut ? t("signingOut") : t("switchAccount")}
        </Button>
      }
    >
      <p className="min-w-0 [overflow-wrap:anywhere]">
        {t("usingAccount", { name, email })}
      </p>
    </InlineNotice>
  );
}

/** Directs logged-in accounts that have not yet finished email verification to onboarding. */
export function OnboardingRequiredNotice() {
  const t = useTranslations("public.signedInSignup");
  return (
    <InlineNotice
      tone="warning"
      announcement="status"
      action={
        <Link href="/onboarding/email" className="btn-primary">
          {t("finishOnboardingAction")}
        </Link>
      }
    >
      <p>{t("finishOnboarding")}</p>
    </InlineNotice>
  );
}
