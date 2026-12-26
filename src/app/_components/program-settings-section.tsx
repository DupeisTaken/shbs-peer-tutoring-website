"use client";

import type { ReactNode, Ref } from "react";
import { useTranslations } from "next-intl";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { Button } from "./ui/button";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { ProgramWriteAdmissionProvider } from "./program-write-admission";
import { useSafeLocale } from "./use-safe-locale";

/**
 * Shared read-state + write-admission shell for Program Settings sections.
 * Handles denied/initial-error/loading `StatePanel` views, cached-read error
 * `InlineNotice` recovery, and narrowing `ProgramWriteAdmissionProvider` when
 * access is denied or the backing query has failed.
 *
 * Each caller keeps `useSessionAccessDenied`, cache removal, draft state, and
 * post-save refresh recovery explicit.
 */
export function ProgramSettingsSection<T>({
  title,
  loadingTitle,
  data,
  error,
  isSuccess = false,
  isFetching = false,
  denied = false,
  suppressInlineError = false,
  onRetry,
  children,
}: {
  title: string;
  loadingTitle: string;
  data: T | null | undefined;
  error: ClientErrorLike | null | undefined;
  isSuccess?: boolean;
  isFetching?: boolean;
  denied?: boolean;
  suppressInlineError?: boolean;
  onRetry: () => void;
  children: (data: T) => ReactNode;
}) {
  const common = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();

  const queryErrorMessage = error
    ? localizeAccountErrorOrFallback(
        error.message,
        locale,
        formatClientError(error, (key) =>
          errorRecovery(key.replace(/^errorRecovery\./, "")),
        ),
      )
    : denied
      ? errorRecovery("forbidden")
      : common("loadFailed");

  if (denied || ((error || isSuccess) && !data)) {
    return (
      <StatePanel
        kind={denied ? "denied" : "error"}
        title={title}
        action={
          <Button disabled={isFetching} onClick={onRetry}>
            {common("retry")}
          </Button>
        }
      >
        {queryErrorMessage}
      </StatePanel>
    );
  }

  if (!data) {
    return <StatePanel kind="loading" title={loadingTitle} />;
  }

  return (
    <ProgramWriteAdmissionProvider allowed={!denied && !error}>
      <div className="space-y-3">
        {error && !suppressInlineError && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button size="compact" disabled={isFetching} onClick={onRetry}>
                {common("retry")}
              </Button>
            }
          >
            {queryErrorMessage}
          </InlineNotice>
        )}
        {children(data)}
      </div>
    </ProgramWriteAdmissionProvider>
  );
}

/**
 * Shared card header shell for Program Settings editors: card surface, heading,
 * optional description/badge, and Coordinator approval-proposal help text.
 */
export function ProgramSettingsCard({
  title,
  description,
  descriptionClassName = "muted mt-1 text-sm",
  badge,
  headingId,
  showSensitiveHelp = false,
  className = "card space-y-4 p-5",
  sectionRef,
  children,
}: {
  title: string;
  description?: ReactNode;
  descriptionClassName?: string;
  badge?: ReactNode;
  headingId?: string;
  showSensitiveHelp?: boolean;
  className?: string;
  sectionRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  const approvals = useTranslations("approvals");
  return (
    <section ref={sectionRef} className={className} aria-labelledby={headingId}>
      {badge ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 id={headingId} className="section-title">
              {title}
            </h2>
            {description && <p className={descriptionClassName}>{description}</p>}
          </div>
          {badge}
        </div>
      ) : (
        <div>
          <h2 id={headingId} className="section-title">
            {title}
          </h2>
          {description && <p className={descriptionClassName}>{description}</p>}
        </div>
      )}
      {showSensitiveHelp && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      {children}
    </section>
  );
}
