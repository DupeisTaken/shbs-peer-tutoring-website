"use client";
import { useRef, useState, type ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { Button } from "./ui/button";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { ProgramSchoolHoursPreview } from "./school-hours-preview";
import { SectionTabs } from "./ui/section-tabs";
import { ProgramNotificationLocks } from "./program-notification-locks";
import { hasActiveEmailDeliveryWork } from "~/lib/idle-poll";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSafeLocale } from "./use-safe-locale";
import { useUserActivityState } from "./use-idle-poll";
import { useProgramWriteAdmission } from "./program-write-admission";
import { UncertainEmailReviewModal } from "./uncertain-email-review-modal";

/** Independent immediate controls share query invalidation, never a combined toggle. */
export function ProgramEmailSettings({
  deliveryQuota,
}: { deliveryQuota?: ReactNode } = {}) {
  const t = useTranslations("programEmail");
  const locks = useTranslations("notificationLocks");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const [panel, setPanel] = useState<"delivery" | "requirements">("delivery");
  const [requirementsOpened, setRequirementsOpened] = useState(false);
  const approvals = useTranslations("approvals");
  const utils = api.useUtils();
  const settings = api.program.emailNotificationSettings.useQuery();
  const save = api.program.setEmailNotifications.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.program.emailNotificationSettings.invalidate(),
        utils.account.emailSettings.invalidate(),
      ]);
    },
  });
  const binding = api.program.setSecondaryEmailBinding.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.program.emailNotificationSettings.invalidate(),
        utils.account.emailSettings.invalidate(),
      ]);
    },
  });
  const data = settings.data;
  const admission = useProgramWriteAdmission(!!data?.canEdit && !settings.error);
  const deliveryAccessDenied =
    settings.error?.data?.code === "FORBIDDEN" ||
    settings.error?.data?.code === "UNAUTHORIZED";
  return (
    <section className="card space-y-3 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="section-title">{t("title")}</h2>
          <p className="muted mt-1 text-sm">{t("help")}</p>
        </div>
        {data && (
          <span
            className={`shrink-0 whitespace-nowrap ${data.enabled ? "badge-green" : "badge-slate"}`}
          >
            {t(data.enabled ? "on" : "off")}
          </span>
        )}
      </div>
      <SectionTabs
        label={t("title")}
        value={panel}
        onChange={(value) => {
          setPanel(value);
          if (value === "requirements") setRequirementsOpened(true);
        }}
        items={[
          { value: "delivery", label: locks("deliveryTab") },
          { value: "requirements", label: locks("requiredTab") },
        ]}
      >
        <div hidden={panel !== "delivery"} className="space-y-3">
          {data?.canEdit && data.canApply === false && (
            <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
          )}
          {data && (
            <EmailDeliveryStatus
              canResend={data.canApply === true}
              settingsReady={!settings.error}
              onAccessDenied={() => void settings.refetch()}
            />
          )}
          {!deliveryAccessDenied && deliveryQuota}
          {data && <ProgramSchoolHoursPreview denied={deliveryAccessDenied} />}
          {!data && !settings.error && (
            <StatePanel kind="loading" title={t("loading")} />
          )}
          {data?.canEdit && (
            <label className="flex items-center gap-3 rounded-lg border border-slate-200 p-3 text-sm font-medium">
              <input
                type="checkbox"
                checked={data.enabled}
                disabled={
                  !admission.allowed ||
                  save.isPending ||
                  (!data.enabled && !data.deliveryAvailable)
                }
                onChange={(e) => {
                  if (
                    !admission.isAllowed() ||
                    save.isPending ||
                    (!data.enabled && !data.deliveryAvailable)
                  )
                    return;
                  save.mutate({
                    enabled: e.target.checked,
                    expectedEnabled: data.enabled,
                  });
                }}
                className="accent-accent-600 h-4 w-4"
              />
              {data.canApply === false
                ? approvals("requestChange", { setting: t("enable") })
                : t("enable")}
            </label>
          )}
          <p className="muted text-xs">{t("essential")}</p>
          <div className="space-y-3 border-t border-slate-100 pt-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-slate-900">
                  {t("bindingTitle")}
                </h3>
                <p className="muted mt-1 text-sm">{t("bindingHelp")}</p>
              </div>
              {data && (
                <span
                  className={`shrink-0 whitespace-nowrap ${
                    data.secondaryEmailBindingEnabled
                      ? "badge-green"
                      : "badge-slate"
                  }`}
                >
                  {t(data.secondaryEmailBindingEnabled ? "on" : "off")}
                </span>
              )}
            </div>
            {data?.canEdit && (
              <label className="flex min-h-11 items-center gap-3 rounded-lg border border-slate-200 p-3 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={data.secondaryEmailBindingEnabled}
                  disabled={!admission.allowed || binding.isPending}
                  onChange={(e) => {
                    if (!admission.isAllowed() || binding.isPending) return;
                    binding.mutate({
                      enabled: e.target.checked,
                      expectedEnabled: data.secondaryEmailBindingEnabled,
                    });
                  }}
                  className="accent-accent-600 h-4 w-4 shrink-0"
                />
                {data.canApply === false
                  ? approvals("requestChange", { setting: t("bindingEnable") })
                  : t("bindingEnable")}
              </label>
            )}
          </div>
          {data && !data.deliveryAvailable && (
            <p className="text-sm text-amber-800">{t("unavailable")}</p>
          )}
          {(save.error?.data?.approvalId ??
            binding.error?.data?.approvalId) && (
            <StatusToast tone="warning" announcement="status">
              {approvals("queuedBody")}
            </StatusToast>
          )}
          {(save.isSuccess || binding.isSuccess) &&
            !save.error?.data?.approvalId &&
            !binding.error?.data?.approvalId && (
              <StatusToast tone="success" announcement="status">
                {t("saved")}
              </StatusToast>
            )}
          {settings.error && (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={settings.isFetching}
                  onClick={() => void settings.refetch()}
                >
                  {t("retrySettings")}
                </Button>
              }
            >
              {t("settingsFailed")}
            </InlineNotice>
          )}
          {(() => {
            const mutationError =
              (save.error?.data?.approvalId ? null : save.error) ??
              (binding.error?.data?.approvalId ? null : binding.error);
            if (!mutationError) return null;
            return (
              <StatusToast tone="error" announcement="alert">
                {localizeClientError(
                  mutationError,
                  locale,
                  formatClientError(mutationError, (key) =>
                    errorRecovery(key.replace(/^errorRecovery\./, "")),
                  ),
                )}
              </StatusToast>
            );
          })()}
        </div>
        {/* Retain requirements drafts, pending writes and read recovery across tabs. */}
        {requirementsOpened && (
          <div hidden={panel !== "requirements"}>
            <ProgramNotificationLocks />
          </div>
        )}
      </SectionTabs>
    </section>
  );
}

/** Reads never replay a resend. An accepted batch stays locked until its status read succeeds. */
function EmailDeliveryStatus({
  canResend,
  settingsReady,
  onAccessDenied,
}: {
  canResend: boolean;
  settingsReady: boolean;
  onAccessDenied?: () => void;
}) {
  const t = useTranslations("programEmail");
  const format = useFormatter();
  const refreshInFlight = useRef(false);
  const resendInFlight = useRef(false);
  const recoveryRequired = useRef(false);
  const refreshButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [resendFailed, setResendFailed] = useState(false);
  const [queued, setQueued] = useState<number | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewedNotice, setReviewedNotice] = useState<{
    id: number;
    count: number;
  } | null>(null);
  if (!canResend && reviewOpen) setReviewOpen(false);
  const resend = api.program.resendStuckEmails.useMutation();
  const { idle, hidden } = useUserActivityState();
  const status = api.program.emailDeliveryStatus.useQuery(undefined, {
    // Poll only while retrying deliveries are actively in flight on an active visible tab;
    // idle or healthy tabs make 0 background requests (manual Refresh & focus still update).
    refetchInterval: (current) =>
      !idle && !hidden && hasActiveEmailDeliveryWork(current.state.data)
        ? 60_000
        : false,
    refetchIntervalInBackground: false,
    retry: false,
  });
  const readStatus = async (): Promise<boolean> => {
    try {
      const result = await status.refetch();
      if (!result.isSuccess || !result.data)
        throw new Error("Status read failed");
      setReadFailed(false);
      recoveryRequired.current = false;
      setNeedsRefresh(false);
      return true;
    } catch {
      // A failed synchronization cannot turn an accepted batch into a failed write.
      setReadFailed(true);
      return false;
    }
  };
  const refresh = async () => {
    if (refreshInFlight.current || resendInFlight.current || status.isFetching)
      return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await readStatus();
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };
  const admission = useProgramWriteAdmission(
    canResend && settingsReady && !!status.data && !status.error && !readFailed,
  );
  const stuck = (status.data?.retrying ?? 0) + (status.data?.failed ?? 0);
  const statusFailed = !!status.error || readFailed;
  const queueStuck = async () => {
    if (
      !canResend ||
      !admission.isAllowed() ||
      !settingsReady ||
      statusFailed ||
      status.isFetching ||
      stuck === 0 ||
      refreshInFlight.current ||
      resendInFlight.current ||
      recoveryRequired.current
    )
      return;
    resendInFlight.current = true;
    setBusy(true);
    setResendFailed(false);
    setQueued(null);
    try {
      const result = await resend.mutateAsync();
      setQueued(result.queued);
      recoveryRequired.current = true;
      setNeedsRefresh(true);
      await readStatus();
    } catch {
      setResendFailed(true);
    } finally {
      resendInFlight.current = false;
      setBusy(false);
    }
  };
  return (
    <section
      className="space-y-3 rounded-lg border border-slate-200 p-3"
      aria-labelledby="email-delivery-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3
          id="email-delivery-title"
          className="text-sm font-semibold text-slate-900"
        >
          {t("deliveryTitle")}
        </h3>
        <Button
          ref={refreshButtonRef}
          size="compact"
          disabled={status.isFetching || refreshing || busy}
          onClick={() => void refresh()}
        >
          {t(status.isFetching || refreshing ? "checking" : "refreshStatus")}
        </Button>
      </div>
      <p className="muted text-xs">{t("deliveryHelp")}</p>
      {!status.data && !statusFailed && (
        <StatePanel kind="loading" title={t("checking")} />
      )}
      {statusFailed && (
        <InlineNotice tone="error" announcement="alert">
          {t(
            needsRefresh
              ? "resendRefreshFailed"
              : status.data
                ? "statusStale"
                : "statusFailed",
          )}
        </InlineNotice>
      )}
      {status.data && (
        <>
          <div className="space-y-2" aria-live="polite">
            {status.data.channels.map((channel) => (
              <InlineNotice
                key={channel.category}
                tone={
                  statusFailed
                    ? "info"
                    : channel.state === "READY"
                      ? "success"
                      : "warning"
                }
              >
                <p className="font-semibold">
                  {t(`channel.${channel.category}`)}
                </p>
                <p>{t(`transport.${channel.state}`)}</p>
                <p className="mt-1 text-xs">
                  {t("checkedAt", {
                    time: format.dateTime(channel.checkedAt, {
                      dateStyle: "short",
                      timeStyle: "medium",
                    }),
                  })}
                </p>
              </InlineNotice>
            ))}
          </div>
          {status.data.retrying > 0 && (
            <InlineNotice tone="warning" announcement="status">
              {t("retrying", { count: status.data.retrying })}
            </InlineNotice>
          )}
          {status.data.failed > 0 && (
            <InlineNotice tone="warning" announcement="status">
              {t("failed", { count: status.data.failed })}
            </InlineNotice>
          )}
          {(status.data.uncertain ?? 0) > 0 && (
            <InlineNotice
              tone="warning"
              announcement="status"
              action={
                canResend ? (
                  <Button
                    size="compact"
                    disabled={
                      statusFailed || status.isFetching || refreshing || busy
                    }
                    onClick={() => setReviewOpen(true)}
                  >
                    {t("reviewUncertain")}
                  </Button>
                ) : undefined
              }
            >
              {t("uncertain", { count: status.data.uncertain })}
            </InlineNotice>
          )}
        </>
      )}
      {reviewOpen && canResend && (
        <UncertainEmailReviewModal
          canReview={canResend}
          onClose={() => setReviewOpen(false)}
          onStatusRefresh={readStatus}
          onAccessDenied={onAccessDenied}
          returnFocusFallback={() => refreshButtonRef.current}
          onReviewedNotice={(count) =>
            setReviewedNotice((prev) => ({
              id: (prev?.id ?? 0) + 1,
              count,
            }))
          }
        />
      )}
      {/* Resending applies immediately; proposal authority does not permit it. */}
      {canResend && (
        <div className="space-y-2 border-t border-slate-200 pt-3">
          <Button
            size="compact"
            disabled={
              !admission.allowed ||
              statusFailed ||
              status.isFetching ||
              refreshing ||
              busy ||
              resend.isPending ||
              needsRefresh ||
              stuck === 0
            }
            onClick={() => void queueStuck()}
          >
            {t(busy ? "resending" : "resendStuck")}
          </Button>
          <p className="muted text-xs">{t("resendHelp")}</p>
        </div>
      )}
      {queued !== null && (
        <StatusToast tone="success" announcement="status">
          {queued === 0
            ? t("resendNone")
            : t("resendQueued", { count: queued })}
        </StatusToast>
      )}
      {reviewedNotice !== null && (
        <StatusToast
          key={reviewedNotice.id}
          tone="success"
          announcement="status"
        >
          {reviewedNotice.count === 0
            ? t("uncertainReviewedNone")
            : t("uncertainReviewedCount", { count: reviewedNotice.count })}
        </StatusToast>
      )}
      {resendFailed && (
        <StatusToast tone="error" announcement="alert">
          {t("resendFailed")}
        </StatusToast>
      )}
    </section>
  );
}
