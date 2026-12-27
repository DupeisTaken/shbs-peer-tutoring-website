"use client";

import { useTranslations } from "next-intl";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { errorRecoveryKey } from "~/lib/client-error-message";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import { useSafeLocale } from "./use-safe-locale";

/** Missing page recovery also applies to queued decisions in Management Actions. */
export function TranslationReviewError({ message }: { message?: string }) {
  const t = useTranslations("translationEditor");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  if (!message) return null;
  if (message === TRANSLATION_PAGE_MISSING) {
    return <>{t("pageTarget.missingRecovery")}</>;
  }
  const fallback =
    errorRecoveryKey({ message }) === "errorRecovery.network"
      ? errorRecovery("network")
      : errorRecovery("generic");
  return <>{localizeAccountErrorOrFallback(message, locale, fallback)}</>;
}
