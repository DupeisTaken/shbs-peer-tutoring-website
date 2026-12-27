"use client";

import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import Link from "next/link";
import { api } from "~/trpc/react";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { useSessionAccessDenied } from "./session-view-state";
import { useProgramWriteAdmission } from "./program-write-admission";
import { Button, Switch } from "./ui/button";
import { useSafeLocale } from "./use-safe-locale";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import type { FeatureKey } from "~/server/program/features";

/**
 * Optional-module toggles. Room automation controls new allocation while retaining
 * reservations/readers; Quarter System controls refresh granularity. Admin/Head stage them directly and Coordinators may request Admin review. Changes are staged — they take effect at the next program refresh.
 */
export function FeatureToggles() {
  const t = useTranslations();
  const locale = useSafeLocale();
  const settings = api.program.featureSettings.useQuery();
  const setPending = api.program.setFeaturePending.useMutation();
  const utils = api.useUtils();
  const denied = useSessionAccessDenied(settings);
  const admission = useProgramWriteAdmission(!!settings.data?.canEdit && !settings.error && !denied);
  const admitted = useRef(false);
  const reloadInFlight = useRef(false);
  const nextRecruitmentReadPending = useRef(false);
  const modeReadPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [pinnedFeatures, setPinnedFeatures] = useState<
    NonNullable<typeof settings.data>["features"] | null
  >(null);
  const mutationIsConflict =
    !setPending.error?.data?.approvalId &&
    setPending.error?.data?.code === "CONFLICT";
  const hasConflict = conflictError !== null || mutationIsConflict;

  // A committed staged change must only be recovered with reads. Keep switches
  // locked while cached effective/pending values might still describe the old state.
  async function reload() {
    if (reloadInFlight.current) return;
    reloadInFlight.current = true;
    setBusy(true);
    try {
      // Every staged feature advances next-period refreshEvidence; QUARTER_SYSTEM also
      // changes currentPeriod's next-period mode. Refresh live evidence without clobbering drafts.
      const relatedReads: Promise<unknown>[] = [];
      if (nextRecruitmentReadPending.current || modeReadPending.current) {
        const nextRecruitment = utils.program?.nextRecruitment;
        if (typeof nextRecruitment?.invalidate === "function") {
          relatedReads.push(
            nextRecruitment.invalidate(undefined, undefined, {
              throwOnError: true,
            }),
          );
        }
      }
      if (modeReadPending.current) {
        const currentPeriod = utils.admin?.currentPeriod;
        if (typeof currentPeriod?.invalidate === "function") {
          relatedReads.push(
            currentPeriod.invalidate(undefined, undefined, {
              throwOnError: true,
            }),
          );
        }
      }
      const [settingsResult, ...relatedResults] = await Promise.allSettled([
        settings.refetch(),
        ...relatedReads,
      ] as const);
      if (
        settingsResult.status === "rejected" ||
        !settingsResult.value.isSuccess ||
        relatedResults.some((result) => result.status === "rejected")
      )
        throw new Error("Feature settings refresh failed");
      nextRecruitmentReadPending.current = false;
      modeReadPending.current = false;
      setRefreshFailed(false);
      setConflictError(null);
      setPinnedFeatures(null);
      setPending.reset?.();
    } catch {
      setRefreshFailed(true);
    } finally {
      reloadInFlight.current = false;
      setBusy(false);
    }
  }
  async function stage(
    key: FeatureKey,
    enabled: boolean,
    expectedRevision?: number,
  ) {
    if (
      !admission.isAllowed() ||
      admitted.current ||
      busy ||
      setPending.isPending ||
      refreshFailed ||
      hasConflict ||
      !!settings.error ||
      denied ||
      settings.data?.canEdit !== true
    )
      return;
    const snapshot = settings.data.features;
    admitted.current = true;
    setBusy(true);
    setAccepted(false);
    try {
      await setPending.mutateAsync({
        key,
        enabled,
        ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
      });
      setAccepted(true);
      nextRecruitmentReadPending.current = true;
      modeReadPending.current = key === "QUARTER_SYSTEM";
      await reload();
    } catch (error) {
      // Mutation errors (including queued approval) remain owned by the mutation.
      // In particular, a queued request never changes the effective switch.
      // On optimistic-concurrency conflicts, pin the displayed snapshot and require
      // an explicit read-only refresh rather than silently adopting a newer revision.
      const failure = error as {
        message?: string;
        data?: { code?: string; approvalId?: string };
      } | null;
      if (!failure?.data?.approvalId && failure?.data?.code === "CONFLICT") {
        setPinnedFeatures(snapshot);
        setConflictError(failure.message ?? "CONFLICT");
      }
    } finally {
      admitted.current = false;
      setBusy(false);
    }
  }

  const data = settings.data;
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", {
          section: t("admin.program.features.heading"),
        })}
        action={
          <Button disabled={busy} onClick={() => void reload()}>
            {t("uiPatterns.retry")}
          </Button>
        }
      />
    );
  if (!data)
    return (
      <StatePanel
        kind={settings.error ? "error" : "loading"}
        title={
          settings.error
            ? localizeClientError(
                settings.error,
                locale,
                t("admin.program.features.readFailed"),
              )
            : t("admin.program.loading")
        }
        action={
          settings.error ? (
            <Button disabled={busy} onClick={() => void reload()}>
              {t("uiPatterns.retry")}
            </Button>
          ) : undefined
        }
      />
    );

  const features = hasConflict && pinnedFeatures ? pinnedFeatures : data.features;

  return (
    <section className="card space-y-3 p-5">
      <div>
        <h2 className="section-title">{t("admin.program.features.heading")}</h2>
        <p className="muted mt-1 text-sm">{t("admin.program.features.help")}</p>
        <p className="muted mt-2 text-sm">{t("approvals.sensitiveHelp")}</p>
      </div>
      {(refreshFailed || settings.error) && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={busy} onClick={() => void reload()}>
              {t("admin.program.features.retryRefresh")}
            </Button>
          }
        >
          {accepted
            ? t("admin.program.features.savedRefreshFailed")
            : settings.error
              ? localizeClientError(
                  settings.error,
                  locale,
                  t("admin.program.features.readFailed"),
                )
              : t("admin.program.features.readFailed")}
        </InlineNotice>
      )}
      {hasConflict && !refreshFailed && !settings.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={busy} onClick={() => void reload()}>
              {t("admin.program.features.retryRefresh")}
            </Button>
          }
        >
          {localizeAccountErrorOrFallback(
            conflictError ?? setPending.error?.message ?? "CONFLICT",
            locale,
            t("errorRecovery.conflict"),
          )}
        </InlineNotice>
      )}
      <ul className="divide-y divide-slate-100">
        {features.map((f) => {
          // `target` = the desired state (staged value if any, else the current effective value).
          const target = f.pending ?? f.enabled;
          return (
            <li key={f.key} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-44 flex-1">
                <p className="font-medium text-slate-800">
                  {t(`admin.program.features.name.${f.key}`)}
                </p>
                {f.key === "QUARTER_SYSTEM" && (
                  <p className="muted text-xs">
                    {t("admin.program.features.quarterNote")}
                  </p>
                )}
              </div>
              <span className={f.enabled ? "badge-green" : "badge-slate"}>
                {t(
                  f.enabled
                    ? "admin.program.features.on"
                    : "admin.program.features.off",
                )}
              </span>
              {f.pending !== null && (
                <span className="badge-amber">
                  {t("admin.program.features.pending", {
                    state: t(
                      f.pending
                        ? "admin.program.features.on"
                        : "admin.program.features.off",
                    ),
                  })}
                </span>
              )}
              {data.canEdit && (
                // Keep the staged-setting behavior while giving each compact switch a named touch target.
                <Switch
                  label={
                    data.canApply !== true
                      ? t("approvals.requestChange", {
                          setting: t(`admin.program.features.name.${f.key}`),
                        })
                      : t(`admin.program.features.name.${f.key}`)
                  }
                  checked={target}
                  disabled={
                    !admission.allowed ||
                    busy ||
                    setPending.isPending ||
                    refreshFailed ||
                    hasConflict ||
                    !!settings.error
                  }
                  onChange={(enabled) => void stage(f.key, enabled, f.revision)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {!data.canEdit && (
        <p className="muted text-xs">
          {t("admin.program.features.headOnly")}
        </p>
      )}
      {setPending.error?.data?.approvalId && (
        <InlineNotice tone="warning" announcement="status">
          {t("approvals.queuedBody")}{" "}
          <Link
            className="link"
            href={`/admin/approvals?request=${encodeURIComponent(setPending.error.data.approvalId)}`}
          >
            {t("approvals.viewRequest")}
          </Link>
        </InlineNotice>
      )}
      {setPending.error && !setPending.error.data?.approvalId && !hasConflict && (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {localizeClientError(
            setPending.error,
            locale,
            formatClientError(setPending.error, t),
          )}
        </p>
      )}
    </section>
  );
}
