"use client";

import { useTranslations } from "next-intl";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { errorRecoveryKey } from "~/lib/client-error-message";
import { useSafeLocale } from "./use-safe-locale";

const errorKeys = {
  PROFILE_LATIN_NAME_REQUIRED: "latinRequired",
  PROFILE_NAME_FIELDS_REQUIRED: "nameFieldsRequired",
  PROFILE_LATIN_LEGAL_NAME_REQUIRED: "latinLegalRequired",
  PROFILE_GRADE_NOT_OFFERED: "gradeNotOffered",
  PROFILE_POLICY_CHANGED: "conflict",
  PROFILE_PROGRAM_YEAR_CHANGED: "yearChanged",
  PROFILE_NO_CURRENT_YEAR: "noCurrentYear",
} as const;

/** Share translations between inline errors and global notifications without importing tRPC. */
export function ProfilePolicyError({ message }: { message?: string }) {
  const t = useTranslations("profilePolicy");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  if (!message) return null;
  if (Object.hasOwn(errorKeys, message)) {
    return <>{t(errorKeys[message as keyof typeof errorKeys])}</>;
  }
  const fallback =
    errorRecoveryKey({ message }) === "errorRecovery.network"
      ? errorRecovery("network")
      : errorRecovery("generic");
  return <>{localizeAccountErrorOrFallback(message, locale, fallback)}</>;
}
