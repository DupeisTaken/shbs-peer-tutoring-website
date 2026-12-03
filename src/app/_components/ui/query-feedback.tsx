"use client";

import type { ReactNode, Ref } from "react";
import * as nextIntl from "next-intl";
import {
  localizeAccountError,
  localizeAccountErrorOrFallback,
} from "~/lib/account-error-message";
import { Button } from "./button";
import { InlineNotice, StatePanel } from "./patterns";

const readLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

function useSafeLocale(): string {
  try {
    return readLocale();
  } catch {
    return "en";
  }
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
  if (error) {
    const localizedTitle = localizeAccountError(errorTitle, locale);
    const resolvedDetail =
      typeof errorDetail === "string"
        ? localizeAccountErrorOrFallback(errorDetail, locale, "") || undefined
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
