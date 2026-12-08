"use client";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE } from "~/lib/tutor-promotion";
import { localizedLegacySignupDeclineError } from "~/lib/legacy-signup-decline-error";
import { localizedPatrolCorrectionError } from "~/lib/patrol-correction-error";
import { localizedStaleRecordError } from "~/lib/stale-record-error";
import { ProfilePolicyError } from "./profile-policy-error";
import { TranslationReviewError } from "./translation-review-error";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import {
  DEFAULT_AUTO_DISMISS_MS,
  DEFAULT_ERROR_AUTO_DISMISS_MS,
  NotificationViewport,
  ToastCard,
  hasRecentSpecificSuccessToast,
  subscribeSpecificSuccessMount,
} from "./ui/top-toast";

export { NotificationViewport };

type Result = { kind: "success" | "error"; message?: string; id: number };

/** Only settled mutation results enter this live region; both saved and error popups auto-fade when done (pausing on hover/focus). */
export function SaveNotifications() {
  const t = useTranslations("saveNotifications");
  const historical = useTranslations("historicalAcademics");
  const interview = useTranslations("interviewApproval");
  const decline = useTranslations("legacySignupDecline");
  const corrections = useTranslations("corrections");
  const saveErrors = useTranslations("saveErrors");
  const [results, setResults] = useState<Result[]>([]);

  useEffect(() => {
    let sequence = 0;
    const onResult = (event: Event) => {
      const detail = (event as CustomEvent<Omit<Result, "id">>).detail;
      // Avoid stacking a generic "Changes saved" popup when a mounted form
      // already presented its own specific saved popup inside the shared viewport.
      if (detail.kind === "success" && hasRecentSpecificSuccessToast()) {
        return;
      }
      const next = {
        ...detail,
        id: ++sequence,
      };
      // Keep unresolved failures across later writes. Repeat errors collapse without losing their text.
      setResults((current) => [
        ...current.filter(
          (item) =>
            item.kind === "error" &&
            !(next.kind === "error" && item.message === next.message),
        ),
        next,
      ]);
    };
    const clearSuccess = () =>
      setResults((current) => {
        const next = current.filter((item) => item.kind === "error");
        return next.length === current.length ? current : next;
      });
    window.addEventListener("admin-save-result", onResult);
    window.addEventListener("approval-queued", clearSuccess);
    const unsubscribeSpecific = subscribeSpecificSuccessMount(clearSuccess);
    return () => {
      window.removeEventListener("admin-save-result", onResult);
      window.removeEventListener("approval-queued", clearSuccess);
      unsubscribeSpecific();
    };
  }, []);

  return results.map((result) =>
    result.kind === "error" ? (
      <ToastCard
        key={result.id}
        tone="error"
        role="alert"
        title={t("failed")}
        autoDismissMs={DEFAULT_ERROR_AUTO_DISMISS_MS}
        dismissLabel={t("dismiss")}
        onDismiss={() =>
          setResults((current) =>
            current.filter((item) => item.id !== result.id),
          )
        }
      >
        <p>
          {/* The page and global notice must describe the same recoverable conflict
              in the active language, never expose a stable server code as UI text. */}
          {localizedStaleRecordError(result.message, saveErrors) ??
            localizedPatrolCorrectionError(result.message, corrections) ??
            localizedLegacySignupDeclineError(result.message, decline) ??
            (result.message === TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE ? (
              interview("tutoringAccessRevoked")
            ) : result.message === TRANSLATION_PAGE_MISSING ? (
              <TranslationReviewError message={result.message} />
            ) : result.message?.startsWith("HISTORICAL_") &&
              historical.has(result.message) ? (
              historical(result.message)
            ) : (
              <ProfilePolicyError message={result.message} />
            ))}
        </p>
      </ToastCard>
    ) : (
      <ToastCard
        key={result.id}
        tone="success"
        role="status"
        compact
        autoDismissMs={DEFAULT_AUTO_DISMISS_MS}
        dismissLabel={t("dismiss")}
        onDismiss={() =>
          setResults((current) =>
            current.filter((item) => item.id !== result.id),
          )
        }
      >
        {t("saved")}
      </ToastCard>
    ),
  );
}
