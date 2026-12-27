"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { api } from "~/trpc/react";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import {
  FormActions,
  InlineNotice,
  StatePanel,
} from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";
import type { ClientErrorLike } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { trpcQueryKey } from "~/lib/trpc-query-key";

type AccountsQueryLike = ReturnType<typeof api.admin.accounts.useQuery>;

/** Mounted unconditionally in UsersPage so appeal admission, acceptedAppeals,
 * authorityRevision validation, and denial cleanup survive directory revocation.
 * Reads, snapshot retention, and UI output are gated separately on authority. */
export function AccountAppealsSection({
  canReadAppeals,
  accounts,
  localizeError,
  nameFor,
}: {
  canReadAppeals: boolean;
  accounts: AccountsQueryLike;
  localizeError: (err: ClientErrorLike) => string;
  nameFor: (name: string | null | undefined, username?: string | null) => string;
}) {
  const t = useTranslations();
  const format = useFormatter();
  const utils = api.useUtils();
  const queryClient = useQueryClient();

  const [appealDenial, setAppealDenial] = useState(false);
  const appeals = api.admin.appeals.useQuery(undefined, {
    enabled: canReadAppeals && !appealDenial,
  });
  const [appealReview, setAppealReview] = useState<
    NonNullable<typeof appeals.data>[number] | null
  >(null);
  const [acceptedAppeals, setAcceptedAppeals] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [appealRefreshing, setAppealRefreshing] = useState(false);
  const [appealRefreshFailed, setAppealRefreshFailed] = useState(false);
  const [appealReloadFailed, setAppealReloadFailed] = useState(false);
  const [appealReceipt, setAppealReceipt] = useState<{
    action: "APPROVE" | "DENY";
    accessRestored: boolean;
  } | null>(null);
  const appealAdmission = useRef(false);
  const appealRefreshInFlight = useRef(false);
  const appealReviewGeneration = useRef(0);

  const refreshAppeals = async () => {
    if (appealRefreshInFlight.current) return;
    appealRefreshInFlight.current = true;
    setAppealRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.admin.accounts),
        () => invalidateAndReport(utils.admin.appeals),
        ...(utils.admin.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
      ]);
      setAppealRefreshFailed(false);
      setAppealReview(null);
    } catch {
      setAppealRefreshFailed(true);
    } finally {
      appealRefreshInFlight.current = false;
      setAppealRefreshing(false);
    }
  };

  const decideAppeal = api.admin.decideAppeal.useMutation({
    onSuccess: async (result, input) => {
      // One account-wide decision can resolve historical duplicate rows. Retain
      // every accepted ID while stale cached siblings survive a failed refresh.
      setAcceptedAppeals(
        (previous) =>
          new Set([...previous, input.appealId, ...result.coResolvedAppealIds]),
      );
      setAppealReceipt({
        action: input.action,
        accessRestored: result.accessRestored,
      });
      await refreshAppeals();
    },
    onSettled: () => {
      appealAdmission.current = false;
    },
  });

  const decideAppealApprovalId = queuedApprovalId(decideAppeal.error);
  const appealAccessDenied = [
    appeals.error?.data?.code,
    accounts.error?.data?.code,
    decideAppeal.error?.data?.code,
  ].some((code) => code === "FORBIDDEN" || code === "UNAUTHORIZED");

  const appealDenied = useSessionAccessDenied(
    {
      ...appeals,
      denialKey: "account-appeal-reviews",
      queryKey: trpcQueryKey(api.admin.appeals, ["admin", "appeals"]),
    },
    {
      ...accounts,
      denialKey: "account-appeal-directory",
      queryKey: trpcQueryKey(api.admin.accounts, ["admin", "accounts"]),
    },
    {
      error: decideAppeal.error,
      isSuccess: !decideAppeal.error,
      isFetching: appealRefreshing,
    },
  );
  if (appealDenial !== appealDenied) setAppealDenial(appealDenied);

  useEffect(() => {
    if (!canReadAppeals || appealDenied) appealReviewGeneration.current += 1;
    if (appealAccessDenied) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.appeals, undefined, "query"),
        exact: true,
      });
    }
  }, [appealAccessDenied, appealDenied, canReadAppeals, queryClient]);

  // Losing authority releases the private snapshot. A later read must not
  // resurrect it; recovery starts with a fresh explicit row selection.
  if (appealReview !== null && (!canReadAppeals || appealDenied))
    setAppealReview(null);

  const readAppealReview = async (adopt = false) => {
    if (
      appealAdmission.current ||
      decideAppeal.isPending ||
      appealRefreshInFlight.current
    )
      return;
    appealRefreshInFlight.current = true;
    const generation = appealReviewGeneration.current;
    const reviewId = appealReview?.id;
    setAppealRefreshing(true);
    try {
      const [directory, pending] = await Promise.allSettled([
        accounts.refetch({ throwOnError: true, cancelRefetch: true }),
        appeals.refetch({ throwOnError: true, cancelRefetch: true }),
      ] as const);
      if (
        directory.status !== "fulfilled" ||
        !directory.value.isSuccess ||
        !directory.value.data ||
        pending.status !== "fulfilled" ||
        !pending.value.isSuccess ||
        !pending.value.data
      )
        throw new Error("Appeal review refresh failed");
      if (adopt && generation === appealReviewGeneration.current)
        setAppealReview(
          pending.value.data.find((row) => row.id === reviewId) ?? null,
        );
      setAppealReloadFailed(false);
      if (adopt || appealDenied) decideAppeal.reset();
    } catch {
      setAppealReloadFailed(true);
    } finally {
      appealRefreshInFlight.current = false;
      setAppealRefreshing(false);
    }
  };

  const appealReviewId = appealReview?.id ?? null;
  const latestAppeal = useMemo(
    () =>
      appealReviewId
        ? appeals.data?.find((row) => row.id === appealReviewId)
        : undefined,
    [appeals.data, appealReviewId],
  );

  if (!canReadAppeals) return null;

  const hasReviewVersion =
    !!appealReview?.restriction &&
    Number.isSafeInteger(appealReview.restriction.authorityRevision) &&
    appealReview.restriction.authorityRevision >= 0;
  const appealReviewChanged =
    !!appealReview &&
    (!hasReviewVersion ||
      !latestAppeal ||
      latestAppeal.restriction?.authorityRevision !==
        appealReview.restriction.authorityRevision);
  const appealReadsBusy =
    appeals.isFetching || accounts.isFetching || appealRefreshing;
  const appealReadBlocked = appealReadsBusy || decideAppeal.isPending;
  const appealDecisionNeedsReload = [
    "CONFLICT",
    "PRECONDITION_FAILED",
    "BAD_REQUEST",
  ].includes(decideAppeal.error?.data?.code ?? "");
  const appealReceiptMessage =
    appealReceipt?.action === "DENY"
      ? "admin.users.appeals.deniedReceipt"
      : appealReceipt?.accessRestored
        ? "admin.users.appeals.accessRestored"
        : "admin.users.appeals.closedActive";

  return (
    <>
      {/* Pending reinstatement appeals from suspended viewers. */}
      {appealDenied ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.users.appeals.heading"),
          })}
          action={
            <Button
              disabled={appealReadBlocked}
              onClick={() => void readAppealReview()}
            >
              {t("managementRecovery.retry", {
                section: t("admin.users.appeals.heading"),
              })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={appeals.data !== undefined}
          loading={appeals.data === undefined}
          error={
            (!!appeals.error || appealReloadFailed) && !appealRefreshFailed
          }
          retrying={appealReadBlocked}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.users.appeals.heading"),
          })}
          errorTitle={t(
            appeals.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.users.appeals.heading") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.users.appeals.heading"),
          })}
          onRetry={() => void readAppealReview()}
        />
      )}
      {!appealDenied && (appeals.data ?? []).length > 0 && (
        <section className="card p-5">
          <h2 className="section-title">
            {t("admin.users.appeals.heading")}
          </h2>
          <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
            {(appeals.data ?? []).map((a) => (
              <div
                key={a.id}
                className="flex flex-col gap-2 py-3.5 text-sm last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="font-medium text-slate-800">
                    {nameFor(a.name)}
                  </span>
                  {a.affiliation && (
                    <span className="muted text-xs">{a.affiliation}</span>
                  )}
                </div>
                <button
                  type="button"
                  className="table-action-link self-start sm:ms-auto sm:self-center"
                  disabled={
                    appealReadBlocked ||
                    !!appeals.error ||
                    !!accounts.error ||
                    appealReloadFailed ||
                    acceptedAppeals.has(a.id)
                  }
                  onClick={() => {
                    if (
                      appealAdmission.current ||
                      appealRefreshInFlight.current ||
                      appealReadBlocked ||
                      appeals.error ||
                      accounts.error ||
                      appealReloadFailed ||
                      acceptedAppeals.has(a.id)
                    )
                      return;
                    decideAppeal.reset();
                    setAppealReceipt(null);
                    appealReviewGeneration.current += 1;
                    setAppealReview({
                      ...a,
                      restriction: a.restriction && { ...a.restriction },
                    });
                  }}
                >
                  {t("admin.users.appeals.review")}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
      {!appealDenied && appealReceipt && !appealReview && (
        <StatusToast tone="success" announcement="status">
          {t(appealReceiptMessage)}
        </StatusToast>
      )}
      {!appealDenied && appealReview && (
        <ProfileDialog
          title={`${t("admin.users.appeals.review")} · ${nameFor(appealReview.name)}`}
          pending={decideAppeal.isPending || appealRefreshing}
          onClose={() => {
            appealReviewGeneration.current += 1;
            setAppealReview(null);
          }}
        >
          <div className="space-y-4">
            {appealReview.affiliation && (
              <p className="muted">{appealReview.affiliation}</p>
            )}
            {appealReceipt && (
              <StatusToast tone="success" announcement="status">
                {t(appealReceiptMessage)}
              </StatusToast>
            )}
            <section
              aria-label={t("admin.users.appeals.restrictionHeading")}
              className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-4"
            >
              <h3 className="font-semibold">
                {t("admin.users.appeals.restrictionHeading")}
              </h3>
              {hasReviewVersion ? (
                <>
                  <p className="font-medium">
                    {t(
                      appealReview.restriction.suspendedAt
                        ? "admin.users.appeals.restricted"
                        : "admin.users.appeals.active",
                    )}
                  </p>
                  {appealReview.restriction.suspendedAt && (
                    <p className="text-sm">
                      {t("admin.users.appeals.restrictedAt", {
                        date: format.dateTime(
                          new Date(appealReview.restriction.suspendedAt),
                          { dateStyle: "medium", timeStyle: "short" },
                        ),
                      })}
                    </p>
                  )}
                  <p className="text-sm [overflow-wrap:anywhere] whitespace-pre-wrap">
                    {appealReview.restriction.reason ??
                      t("admin.users.appeals.noReason")}
                  </p>
                  <p className="text-sm">
                    {t(
                      appealReview.restriction.suspendedAt
                        ? "admin.users.appeals.coResolveHelp"
                        : "admin.users.appeals.activeHelp",
                    )}
                  </p>
                </>
              ) : (
                <p>{t("admin.users.appeals.reviewUnavailable")}</p>
              )}
              <Button
                disabled={
                  appealReadBlocked ||
                  appealRefreshFailed ||
                  acceptedAppeals.has(appealReview.id)
                }
                onClick={() => void readAppealReview(true)}
              >
                {t("admin.users.appeals.reloadReview")}
              </Button>
            </section>
            <section aria-label={t("admin.users.appeals.message")}>
              <h3 className="font-semibold">
                {t("admin.users.appeals.message")}
              </h3>
              <p className="muted mt-1 text-xs">
                {t("admin.users.appeals.submittedAt", {
                  date: format.dateTime(new Date(appealReview.createdAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
              <p className="mt-2 [overflow-wrap:anywhere] whitespace-pre-wrap">
                {appealReview.message}
              </p>
            </section>
            {appealReviewChanged && !acceptedAppeals.has(appealReview.id) && (
              <InlineNotice tone="warning" announcement="alert">
                {t("admin.users.appeals.reviewChanged")}
              </InlineNotice>
            )}
            {appealReadsBusy &&
              !appeals.error &&
              !accounts.error &&
              !appealRefreshFailed && (
                <p role="status" className="text-sm">
                  {t("managementRecovery.loading", {
                    section: t("admin.users.appeals.heading"),
                  })}
                </p>
              )}
            {(!!appeals.error || !!accounts.error || appealReloadFailed) &&
              !appealRefreshFailed && (
                <InlineNotice
                  tone="error"
                  announcement="alert"
                  action={
                    <Button
                      disabled={appealReadBlocked}
                      onClick={() => void readAppealReview()}
                    >
                      {t("uiPatterns.retry")}
                    </Button>
                  }
                >
                  {t("admin.users.appeals.reviewUnavailable")}
                </InlineNotice>
              )}
            {/* Decisions stay beside complete original evidence, within the
                existing server-authorized mutation and its pending lifetime. */}
            <FormActions>
              {(appealReview.restriction?.suspendedAt
                ? (["APPROVE", "DENY"] as const)
                : (["APPROVE"] as const)
              ).map((action) => (
                <Button
                  key={action}
                  variant={action === "APPROVE" ? "primary" : "secondary"}
                  disabled={
                    appealReadBlocked ||
                    appealReviewChanged ||
                    appealDecisionNeedsReload ||
                    appealReloadFailed ||
                    appealRefreshFailed ||
                    acceptedAppeals.has(appealReview.id) ||
                    !!appeals.error ||
                    !!accounts.error
                  }
                  onClick={() => {
                    if (
                      appealAdmission.current ||
                      appealRefreshInFlight.current ||
                      appealReadBlocked ||
                      appealReviewChanged ||
                      appealDecisionNeedsReload ||
                      appealReloadFailed ||
                      acceptedAppeals.has(appealReview.id) ||
                      appealRefreshFailed ||
                      appeals.error ||
                      accounts.error
                    )
                      return;
                    appealAdmission.current = true;
                    decideAppeal.mutate({
                      appealId: appealReview.id,
                      action,
                      expectedAuthorityRevision:
                        appealReview.restriction.authorityRevision,
                    });
                  }}
                >
                  {t(
                    action === "APPROVE"
                      ? appealReview.restriction?.suspendedAt
                        ? "admin.users.appeals.approve"
                        : "admin.users.appeals.approveClose"
                      : "admin.users.appeals.deny",
                  )}
                </Button>
              ))}
            </FormActions>
            {decideAppealApprovalId ? (
              <QueuedApprovalNotice approvalId={decideAppealApprovalId} />
            ) : (
              decideAppeal.error && (
                <p role="alert" className="text-sm text-red-700">
                  {localizeError(decideAppeal.error)}
                </p>
              )
            )}
            {appealRefreshFailed && (
              <InlineNotice
                tone="warning"
                announcement="alert"
                action={
                  <Button
                    disabled={appealReadBlocked}
                    onClick={() => {
                      if (!appealAdmission.current && !decideAppeal.isPending)
                        void refreshAppeals();
                    }}
                  >
                    {t("managementRecovery.retry", {
                      section: t("admin.users.appeals.heading"),
                    })}
                  </Button>
                }
              >
                {t("admin.users.appeals.refreshFailed")}
              </InlineNotice>
            )}
          </div>
        </ProfileDialog>
      )}
      {!appealDenied && !appealReview && appealRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              disabled={appealReadBlocked}
              onClick={() => {
                if (!appealAdmission.current && !decideAppeal.isPending)
                  void refreshAppeals();
              }}
            >
              {t("managementRecovery.retry", {
                section: t("admin.users.appeals.heading"),
              })}
            </Button>
          }
        >
          {t("admin.users.appeals.refreshFailed")}
        </InlineNotice>
      )}
    </>
  );
}
