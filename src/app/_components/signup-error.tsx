"use client";
import { useTranslations } from "next-intl";
import { ProfilePolicyError } from "./profile-policy";

/** Stable server codes keep admission errors translated without exposing quota identities. */
export function SignupError({
  error,
}: {
  error: {
    message: string;
    data?: { retryAfterSeconds?: number | null } | null;
  };
}) {
  const t = useTranslations("signupProtection");
  const invitation = useTranslations("accountInvitation");
  const crew = useTranslations("public.crewSignup");
  const signedIn = useTranslations("public.signedInSignup");
  const invitationErrors: Record<string, string> = {
    INVITATION_INVALID: "invalid",
    INVITATION_ACCOUNT_CHANGED: "accountChanged",
    INVITATION_SIGN_IN_REQUIRED: "signInRequired",
    INVITATION_PARTICIPATION_RESTRICTED: "restricted",
    INVITATION_PASSWORD_REQUIRED: "passwordRequired",
    // Retain compatibility with outstanding staff-key endpoints while presenting
    // the same translated failure at the shared invitation entry.
    "That registration code isn't valid.": "invalid",
    "This registration code has already been used.": "invalid",
    "This registration code has expired. Ask for a new one.": "invalid",
    "Too many attempts on this code. Ask for a new one.": "invalid",
    "This code is tied to a different email address.": "invalid",
  };
  if (invitationErrors[error.message])
    return <>{invitation(invitationErrors[error.message]!)}</>;
  if (error.message === "SIGNUP_RETRY")
    return <>{t("retry", { seconds: error.data?.retryAfterSeconds ?? 60 })}</>;
  if (error.message === "SIGNUP_MAIL_FAILED") return <>{t("mailFailed")}</>;
  // Crew source authority is also rechecked from the shared invitation entry.
  if (error.message === "CREW_DISABLED") return <>{crew("disabled")}</>;
  if (error.message === "SIGNUP_CREW_INVALID")
    return <>{crew("invalidCode")}</>;
  if (error.message === "EMAIL_VERIFICATION_REQUIRED")
    return <>{signedIn("finishOnboarding")}</>;
  return <ProfilePolicyError message={error.message} />;
}
