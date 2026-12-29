"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { ProfileDialog } from "./profile-dialog";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueryFeedback } from "./ui/query-feedback";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import { errorRecoveryKey } from "~/lib/client-error-message";

/** The bearer URL is displayed only for this opening, never stored in navigation state. */
export function SessionCalendarSubscription({
  scopeNote,
}: {
  scopeNote?: string;
} = {}) {
  const t = useTranslations("sessionPlanning");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const id = useId();
  const [open, setOpen] = useState(false);
  const status = api.sessionPlanning.calendarStatus.useQuery(undefined, {
    enabled: open,
  });
  const rotate = api.sessionPlanning.rotateCalendar.useMutation();
  const revoke = api.sessionPlanning.revokeCalendar.useMutation();
  const [url, setUrl] = useState<string | null>(null);
  const [review, setReview] = useState<"create" | "rotate" | "revoke" | null>(
    null,
  );
  const [working, setWorking] = useState(false);
  const [savedSeq, setSavedSeq] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const admission = useRef(false);
  async function refresh() {
    try {
      await status.refetch({ throwOnError: true });
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    }
  }
  async function commit() {
    if (admission.current || !review || refreshFailed || status.error) return;
    admission.current = true;
    setWorking(true);
    setError(null);
    try {
      if (review === "create" || review === "rotate") {
        const result = await rotate.mutateAsync();
        setUrl(result.url);
      } else {
        await revoke.mutateAsync();
        setUrl(null);
      }
      setSavedSeq((value) => value + 1);
      setReview(null);
      await refresh();
    } catch (failure) {
      setError(
        localizeClientError(
          failure as LocalizableClientError,
          locale,
          errorRecoveryKey(failure as LocalizableClientError) ===
            "errorRecovery.network"
            ? errorRecovery("network")
            : t("loadFailed"),
        ),
      );
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  return (
    <>
      <Button size="compact" onClick={() => setOpen(true)}>
        {t("calendarSubscription")}
      </Button>
      {error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setError(null)}
        >
          {error}
        </StatusToast>
      )}
      {savedSeq > 0 && (
        <StatusToast
          key={`calendar-saved-${savedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedSeq(0)}
        >
          {t("calendarSaved")}
        </StatusToast>
      )}
      {open && (
        <ProfileDialog
          title={t("calendarSubscription")}
          pending={working}
          onClose={() => {
            if (!admission.current) {
              setOpen(false);
              setUrl(null);
              setReview(null);
              setError(null);
            }
          }}
        >
          <div className="space-y-4">
            <p>{t("calendarHelp")}</p>
            {scopeNote && <p className="muted text-sm">{scopeNote}</p>}
            <p className="text-sm text-amber-900">{t("calendarPrivate")}</p>
            <QueryFeedback
              hasData={!!status.data}
              loading={!status.data && !status.error}
              error={!!status.error}
              retrying={status.isFetching}
              loadingTitle={t("load")}
              errorTitle={t("loadFailed")}
              retryLabel={t("retry")}
              onRetry={() => void refresh()}
            />
            {refreshFailed && (
              <InlineNotice
                tone="warning"
                action={
                  <Button disabled={working} onClick={() => void refresh()}>
                    {t("retry")}
                  </Button>
                }
              >
                {t("savedRefreshFailed")}
              </InlineNotice>
            )}
            {url && (
              <label className="block space-y-1">
                <span id={`${id}-url-label`} className="label">
                  {t("calendarUrl")}
                </span>
                <input
                  readOnly
                  aria-labelledby={`${id}-url-label`}
                  aria-describedby={`${id}-url-help`}
                  value={url}
                  className="input"
                  onFocus={(event) => event.target.select()}
                />
                <span id={`${id}-url-help`} className="muted block text-sm">
                  {t("calendarCopyHelp")}
                </span>
              </label>
            )}
            {status.data && !status.error && (
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={working || refreshFailed || !status.data.available}
                  onClick={() =>
                    setReview(status.data.active ? "rotate" : "create")
                  }
                >
                  {t(status.data.active ? "calendarRotate" : "calendarCreate")}
                </Button>
                {status.data.active && (
                  <Button
                    disabled={working || refreshFailed}
                    onClick={() => setReview("revoke")}
                  >
                    {t("calendarRevoke")}
                  </Button>
                )}
              </div>
            )}
            {status.data && !status.data.available && (
              <p className="muted text-sm">{t("calendarUnavailable")}</p>
            )}
          </div>
          {review && (
            <Modal
              title={t(
                review === "create"
                  ? "calendarCreate"
                  : review === "rotate"
                    ? "calendarRotate"
                    : "calendarRevoke",
              )}
              busy={working}
              onClose={() => {
                if (!working) setReview(null);
              }}
              footer={
                <>
                  <Button disabled={working} onClick={() => setReview(null)}>
                    {t("cancel")}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={working || !!status.error || refreshFailed}
                    onClick={() => void commit()}
                  >
                    {t(
                      review === "revoke" ? "calendarRevoke" : "calendarCreate",
                    )}
                  </Button>
                </>
              }
            >
              <p>
                {t(
                  review === "create"
                    ? "calendarCreateHelp"
                    : review === "rotate"
                      ? "calendarRotateHelp"
                      : "calendarRevokeHelp",
                )}
              </p>
            </Modal>
          )}
        </ProfileDialog>
      )}
    </>
  );
}
