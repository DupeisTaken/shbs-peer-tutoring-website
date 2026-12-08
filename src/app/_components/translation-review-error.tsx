"use client";

import { useTranslations } from "next-intl";
import { localizeAccountError } from "~/lib/account-error-message";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import { useSafeLocale } from "./use-safe-locale";

/** Missing page recovery also applies to queued decisions in Management Actions. */
export function TranslationReviewError({ message }: { message?: string }) {
  const t = useTranslations("translationEditor");
  const locale = useSafeLocale();
  if (!message) return null;
  return (
    <>
      {message === TRANSLATION_PAGE_MISSING
        ? t("pageTarget.missingRecovery")
        : localizeAccountError(message, locale)}
    </>
  );
}
