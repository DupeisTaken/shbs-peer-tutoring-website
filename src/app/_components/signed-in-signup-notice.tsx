"use client";

import Link from "next/link";
import { useId, useTransition } from "react";
import { useTranslations } from "next-intl";
import { signOutToSignupPath } from "~/app/_actions/auth";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { ConfiguredPersonNameFields } from "~/app/_components/person-name-fields";
import type { NameAccountType } from "~/lib/name-field-policy";
import { nameDraft } from "~/lib/person-name";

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

/**
 * Shows a signed-in account's canonical identity in the signup form boxes, keeping
 * configured Required/Optional labels visible while locking values to the account.
 */
export function SignedInPrefilledNameFields({
  accountType,
  account,
}: {
  accountType: NameAccountType;
  account: {
    name: string;
    firstName?: string | null;
    lastName?: string | null;
    preferredName?: string | null;
    alternativeNames?: string | null;
    legacyName?: string | null;
  };
}) {
  const t = useTranslations();
  const fallbackId = useId();
  const hasStructuredName = [
    account.firstName,
    account.lastName,
    account.preferredName,
    account.alternativeNames,
  ].some((part) => Boolean(part?.trim()));
  if (hasStructuredName) {
    return (
      <ConfiguredPersonNameFields
        accountType={accountType}
        value={nameDraft(account)}
        onChange={() => undefined}
        readOnly
      />
    );
  }
  return (
    <div className="min-w-0 space-y-1">
      <label className="label" htmlFor={fallbackId}>
        {t("signupFields.labels.name")}
        <FieldRequirement state="required" />
      </label>
      <input
        id={fallbackId}
        name="name"
        className="input min-h-11 w-full lg:min-h-10"
        value={account.name}
        readOnly
        required
      />
    </div>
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
