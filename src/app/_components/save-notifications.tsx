"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE } from "~/lib/tutor-promotion";
import { localizedLegacySignupDeclineError } from "~/lib/legacy-signup-decline-error";
import { localizedPatrolCorrectionError } from "~/lib/patrol-correction-error";
import { localizedStaleRecordError } from "~/lib/stale-record-error";
import { errorRecoveryKey } from "~/lib/client-error-message";
import {
  localizeAccountError,
  localizeClientError,
} from "~/lib/account-error-message";
import { ProfilePolicyError } from "./profile-policy-error";
import { TranslationReviewError } from "./translation-review-error";
import { useSafeLocale } from "./use-safe-locale";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import {
  DEFAULT_AUTO_DISMISS_MS,
  DEFAULT_ERROR_AUTO_DISMISS_MS,
  NotificationViewport,
  ToastCard,
  hasMatchingSpecificErrorToast,
  hasRecentSpecificSuccessToast,
  normalizeErrorToastIdentity,
  specificErrorIdentitiesMatch,
  subscribeSpecificErrorMount,
  subscribeSpecificSuccessMount,
  type SpecificErrorIdentity,
} from "./ui/top-toast";

export { NotificationViewport };

type Result = {
  kind: "success" | "error";
  message?: string;
  errorKey?: string;
  id: number;
};

function globalErrorsCollapse(existing: Result, incoming: Result): boolean {
  if (existing.kind !== "error" || incoming.kind !== "error") return false;
  const existingKey = normalizeErrorToastIdentity(existing.errorKey);
  const incomingKey = normalizeErrorToastIdentity(incoming.errorKey);
  if (existingKey && incomingKey) {
    return existingKey === incomingKey;
  }
  return existing.message === incoming.message;
}

const PROFILE_POLICY_ERROR_KEYS = {
  PROFILE_LATIN_NAME_REQUIRED: "latinRequired",
  PROFILE_NAME_FIELDS_REQUIRED: "nameFieldsRequired",
  PROFILE_LATIN_LEGAL_NAME_REQUIRED: "latinLegalRequired",
  PROFILE_GRADE_NOT_OFFERED: "gradeNotOffered",
  PROFILE_POLICY_CHANGED: "conflict",
  PROFILE_PROGRAM_YEAR_CHANGED: "yearChanged",
  PROFILE_NO_CURRENT_YEAR: "noCurrentYear",
} as const;

/** Only settled mutation results enter this live region; both saved and error popups auto-fade when done (pausing on hover/focus). */
export function SaveNotifications({
  portalTarget = null,
}: {
  /** Optional portal container; keeping the owner mounted while changing this
   * target preserves active error/save state across viewport replacement. */
  portalTarget?: Element | null;
} = {}) {
  const t = useTranslations("saveNotifications");
  const academics = useTranslations("academics");
  const applicationIdentity = useTranslations("applicationIdentity");
  const captcha = useTranslations("captcha");
  const historical = useTranslations("historicalAcademics");
  const tuteeHistory = useTranslations("tuteeHistory");
  const interview = useTranslations("interviewApproval");
  const decline = useTranslations("legacySignupDecline");
  const corrections = useTranslations("corrections");
  const nextRecruitment = useTranslations("nextRecruitment");
  const scheduledRefresh = useTranslations("scheduledRefresh");
  const accountInvitation = useTranslations("accountInvitation");
  const signupProtection = useTranslations("signupProtection");
  const crewSignup = useTranslations("public.crewSignup");
  const signedInSignup = useTranslations("public.signedInSignup");
  const saveErrors = useTranslations("saveErrors");
  const errorRecovery = useTranslations("errorRecovery");
  const translationEditor = useTranslations("translationEditor");
  const profilePolicy = useTranslations("profilePolicy");
  const locale = useSafeLocale();
  const [results, setResults] = useState<Result[]>([]);

  const resolveSpecificErrorText = (
    message: string | undefined,
  ): string | null => {
    if (!message) return null;
    const stale = localizedStaleRecordError(message, saveErrors);
    if (stale) return stale;
    const patrol = localizedPatrolCorrectionError(message, corrections);
    if (patrol) return patrol;
    const legacyDecline = localizedLegacySignupDeclineError(message, decline);
    if (legacyDecline) return legacyDecline;
    if (message === TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE) {
      return interview("tutoringAccessRevoked");
    }
    if (message === TRANSLATION_PAGE_MISSING) {
      return translationEditor.has("pageTarget.missingRecovery")
        ? translationEditor("pageTarget.missingRecovery")
        : null;
    }
    if (message === "ACADEMIC_CONFIRMATION_REQUIRED") {
      return academics("confirmationRequired");
    }
    if (message === "ACADEMIC_SHARED_EDITOR_REQUIRED") {
      return academics("useSharedEditor");
    }
    if (message === "CAPTCHA_CHANGED") {
      return captcha("changed");
    }
    if (message === "CAPTCHA_CONFIG") {
      return captcha("notReady");
    }
    if (message === "CAPTCHA_UNAVAILABLE") {
      return captcha("unavailable");
    }
    if (message === "CAPTCHA_REQUIRED") {
      return captcha("required");
    }
    if (message === "CAPTCHA_REJECTED") {
      return captcha("rejected");
    }
    if (message === "SIGNUP_MAIL_FAILED") {
      return signupProtection("mailFailed");
    }
    if (message === "CREW_DISABLED") {
      return crewSignup("disabled");
    }
    if (message === "SIGNUP_CREW_INVALID") {
      return crewSignup("invalidCode");
    }
    if (message === "EMAIL_VERIFICATION_REQUIRED") {
      return signedInSignup("finishOnboarding");
    }
    const invitationKey =
      message === "INVITATION_INVALID"
        ? "invalid"
        : message === "INVITATION_ACCOUNT_CHANGED"
          ? "accountChanged"
          : message === "INVITATION_SIGN_IN_REQUIRED"
            ? "signInRequired"
            : message === "INVITATION_PARTICIPATION_RESTRICTED"
              ? "restricted"
              : message === "INVITATION_PASSWORD_REQUIRED"
                ? "passwordRequired"
                : null;
    if (invitationKey) {
      return accountInvitation(invitationKey);
    }
    if (message.startsWith("HISTORICAL_") && historical.has(message)) {
      return historical(message);
    }
    if (message.startsWith("HISTORY_") && tuteeHistory.has(message)) {
      return tuteeHistory(message);
    }
    if (message.startsWith("APPLICATION_IDENTITY_")) {
      if (applicationIdentity.has(`errors.${message}`)) {
        return applicationIdentity(`errors.${message}`);
      }
      if (applicationIdentity.has(`ineligible.${message}`)) {
        return applicationIdentity(`ineligible.${message}`);
      }
    }
    if (
      message.startsWith("NEXT_RECRUITMENT_") &&
      nextRecruitment.has(`errors.${message}`)
    ) {
      return nextRecruitment(`errors.${message}`);
    }
    if (
      message.startsWith("SCHEDULED_REFRESH_") &&
      scheduledRefresh.has(`errors.${message}`)
    ) {
      return scheduledRefresh(`errors.${message}`);
    }
    if (errorRecoveryKey({ message }) === "errorRecovery.network") {
      return errorRecovery("network");
    }
    if (message.startsWith("PROFILE_")) {
      if (Object.hasOwn(PROFILE_POLICY_ERROR_KEYS, message)) {
        const key =
          PROFILE_POLICY_ERROR_KEYS[
            message as keyof typeof PROFILE_POLICY_ERROR_KEYS
          ];
        return profilePolicy.has(key) ? profilePolicy(key) : null;
      }
      return localizeAccountError(message, locale);
    }
    const genericFallback = errorRecovery("generic");
    const localized = localizeClientError(message, locale, genericFallback);
    return localized === genericFallback ? null : localized;
  };

  const resolveErrorIdentity = (
    message: string | undefined,
    errorKey?: string,
  ): SpecificErrorIdentity => {
    const messages: string[] = [];
    if (message) messages.push(message);
    const localized = resolveSpecificErrorText(message);
    if (localized) messages.push(localized);
    return { key: errorKey ?? null, messages };
  };

  const resolveErrorIdentityRef = useRef(resolveErrorIdentity);
  useLayoutEffect(() => {
    resolveErrorIdentityRef.current = resolveErrorIdentity;
  });

  const resolveErrorMessage = (message: string | undefined) => {
    if (!message) return null;
    if (message === TRANSLATION_PAGE_MISSING) {
      return <TranslationReviewError message={message} />;
    }
    if (message.startsWith("PROFILE_")) {
      return <ProfilePolicyError message={message} />;
    }
    return (
      resolveSpecificErrorText(message) ??
      localizeClientError(message, locale, errorRecovery("generic"))
    );
  };

  useEffect(() => {
    let sequence = 0;
    const onResult = (event: Event) => {
      const detail = (event as CustomEvent<Omit<Result, "id">>).detail;
      // Avoid stacking a generic "Changes saved" or matching error popup when
      // a mounted form already presented its own specific popup for the same
      // failure inside the shared viewport.
      if (detail.kind === "success" && hasRecentSpecificSuccessToast()) {
        return;
      }
      if (
        detail.kind === "error" &&
        hasMatchingSpecificErrorToast(
          resolveErrorIdentityRef.current(detail.message, detail.errorKey),
        )
      ) {
        return;
      }
      const next = {
        ...detail,
        id: ++sequence,
      };
      // Keep unresolved failures across later writes. Repeat errors collapse
      // only when they share the same explicit key (or unkeyed identical text).
      setResults((current) => [
        ...current.filter(
          (item) =>
            item.kind === "error" && !globalErrorsCollapse(item, next),
        ),
        next,
      ]);
    };
    const clearSuccess = () =>
      setResults((current) => {
        const next = current.filter((item) => item.kind === "error");
        return next.length === current.length ? current : next;
      });
    const clearMatchingError = (mountedIdentity: SpecificErrorIdentity) =>
      setResults((current) => {
        const next = current.filter((item) => {
          if (item.kind !== "error") return true;
          const itemIdentity = resolveErrorIdentityRef.current(
            item.message,
            item.errorKey,
          );
          return !specificErrorIdentitiesMatch(itemIdentity, mountedIdentity);
        });
        return next.length === current.length ? current : next;
      });
    window.addEventListener("admin-save-result", onResult);
    window.addEventListener("approval-queued", clearSuccess);
    const unsubscribeSpecificSuccess =
      subscribeSpecificSuccessMount(clearSuccess);
    const unsubscribeSpecificError =
      subscribeSpecificErrorMount(clearMatchingError);
    return () => {
      window.removeEventListener("admin-save-result", onResult);
      window.removeEventListener("approval-queued", clearSuccess);
      unsubscribeSpecificSuccess();
      unsubscribeSpecificError();
    };
  }, []);

  const cards = results.map((result) =>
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
          {resolveErrorMessage(result.message)}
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
  return portalTarget ? createPortal(cards, portalTarget) : cards;
}
