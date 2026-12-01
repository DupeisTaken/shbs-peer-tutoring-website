"use client";

import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";

/** Observe the form's existing poll without starting another request. A newly
 * restricted account must not retain instructions to submit and verify a form. */
export function SignupIntro() {
  const t = useTranslations();
  const options = api.tutee.signupOptions.useQuery(undefined, {
    enabled: false,
  });
  if (options.data?.signupRestriction?.blocked) return null;
  const signedIn = options.data?.signedInAccount;
  if (signedIn?.needsOnboarding) return null;
  if (signedIn?.ready && signedIn.hasOpenConfirmedRequest) return null;
  if (signedIn?.ready) return <p>{t("public.signedInSignup.tuteeIntro")}</p>;
  return <p>{t("survey.intro")}</p>;
}
