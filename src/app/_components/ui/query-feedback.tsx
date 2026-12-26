"use client";

import type { ReactNode, Ref } from "react";
import * as nextIntl from "next-intl";
import {
  isEnglishErrorLocale,
  localizeAccountError,
  localizeClientError,
} from "~/lib/account-error-message";
import { errorRecoveryKey } from "~/lib/client-error-message";
import { Button } from "./button";
import { InlineNotice, StatePanel } from "./patterns";

const NETWORK_ERROR_TITLES: Record<string, string> = {
  en: "Could not reach the server. Check your connection and try again.",
  zh: "无法连接到服务器，请检查网络连接后重试。",
  es: "No se pudo conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.",
  fr: "Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.",
  de: "Der Server konnte nicht erreicht werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.",
  ja: "サーバーに接続できませんでした。接続を確認してからもう一度お試しください。",
  ko: "서버에 연결할 수 없습니다. 연결 상태를 확인한 후 다시 시도하세요.",
  el: "Δεν ήταν δυνατή η σύνδεση με τον διακομιστή. Ελέγξτε τη σύνδεσή σας και προσπαθήστε ξανά.",
};

const readLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

type OptionalTranslator = {
  (key: string): string;
  has?: (key: string) => boolean;
};

const readErrorRecoveryTranslations: () => OptionalTranslator | null = (() => {
  try {
    return typeof nextIntl.useTranslations === "function"
      ? () => nextIntl.useTranslations("errorRecovery")
      : () => null;
  } catch {
    return () => null;
  }
})();

function useSafeLocale(): string {
  try {
    return readLocale();
  } catch {
    return "en";
  }
}

function useSafeNetworkErrorCopy(locale: string): string {
  try {
    const t = readErrorRecoveryTranslations();
    if (t && (typeof t.has !== "function" || t.has("network"))) {
      const value = t("network");
      if (value && value !== "network" && value !== "errorRecovery.network") {
        return value;
      }
    }
  } catch {
    // Provider-less tests fall back to NETWORK_ERROR_TITLES.
  }
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return NETWORK_ERROR_TITLES[primary] ?? NETWORK_ERROR_TITLES.en!;
}

function localizeQueryErrorTitle(
  errorTitle: string,
  locale: string,
  networkFallback: string,
): string {
  const mapped = localizeAccountError(errorTitle, locale);
  if (mapped !== errorTitle) return mapped;
  if (
    !isEnglishErrorLocale(locale) &&
    (errorRecoveryKey({ message: errorTitle }) === "errorRecovery.network" ||
      /^offline$/i.test(errorTitle.trim()))
  ) {
    return networkFallback;
  }
  return errorTitle;
}

export type QueryFeedbackProps = {
  /** Presence, not record count. An empty array is a completed read. */
  hasData: boolean;
  /** Include the caller's initial pending/unknown state, not just active fetching. */
  loading: boolean;
  error: boolean;
  retrying?: boolean;
  loadingTitle: string;
  errorTitle: string;
  retryLabel: string;
  errorDetail?: ReactNode;
  onRetry: () => void;
  /** Expose only the existing read-only control to its feature owner. */
  retryRef?: Ref<HTMLButtonElement>;
  /** Heading or text element for the initial loading/error StatePanel (defaults to h3 for section cards). */
  headingAs?: "h2" | "h3" | "p";
};

/** Read feedback only. The feature owns query execution, empty/denied states,
 * safe cached content and drafts; this component never mounts or hides them. */
export function QueryFeedback({
  hasData,
  loading,
  error,
  retrying = false,
  loadingTitle,
  errorTitle,
  retryLabel,
  errorDetail,
  onRetry,
  retryRef,
  headingAs = "h3",
}: QueryFeedbackProps) {
  const locale = useSafeLocale();
  const networkCopy = useSafeNetworkErrorCopy(locale);
  if (error) {
    const localizedTitle = localizeQueryErrorTitle(
      errorTitle,
      locale,
      networkCopy,
    );
    const resolvedDetail =
      typeof errorDetail === "string"
        ? localizeClientError(errorDetail, locale, "") || undefined
        : errorDetail;
    const localizedDetail =
      typeof resolvedDetail === "string" &&
      resolvedDetail.trim() === localizedTitle.trim()
        ? undefined
        : resolvedDetail;
    const retry = (
      <Button
        ref={retryRef}
        size="compact"
        disabled={retrying}
        onClick={onRetry}
      >
        {retryLabel}
      </Button>
    );
    return hasData ? (
      <InlineNotice tone="error" announcement="alert" action={retry}>
        <p className="font-medium">{localizedTitle}</p>
        {localizedDetail && <div className="mt-1">{localizedDetail}</div>}
      </InlineNotice>
    ) : (
      <StatePanel
        kind="error"
        as={headingAs}
        title={localizedTitle}
        action={retry}
      >
        {localizedDetail}
      </StatePanel>
    );
  }
  if (!hasData && loading)
    return <StatePanel kind="loading" as={headingAs} title={loadingTitle} />;
  return null;
}
