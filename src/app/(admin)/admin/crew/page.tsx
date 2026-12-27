"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
import { AccountDeletion } from "~/app/_components/account-deletion";
import { participantNameLabel } from "~/app/_components/participant-name";
import { useReadOnly } from "~/app/_components/read-only";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import {
  useActionReview,
  type ReviewedAction,
} from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import {
  SummaryTable,
  TableAction,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { formatSchoolHours } from "~/lib/school-hours-format";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { REFERENCE_STALE_TIME } from "~/lib/query";

/**
 * Crew roster (Members): manage active/removed crew membership status, view patrol
 * counts and service hours, and hard-delete crew-only logins (Admin/Head).
 * Legacy review deep links (`#application-*` / `#request-*`) forward to /admin/crew-review.
 */
export default function CrewPage() {
  const t = useTranslations();
  const locale = useSafeLocale();
  const nameFor = (name: string | null | undefined, username?: string | null) =>
    participantNameLabel(name, username, t("participantNames.unnamed"));
  const readOnly = useReadOnly();
  const review = useActionReview();
  const utils = api.useUtils();
  const queryClient = useQueryClient();

  const [reviewActive, setReviewActive] = useState(false);
  const [denied, setDenied] = useState(false);
  const [conflictRefreshing, setConflictRefreshing] = useState(false);
  const [conflictRefreshFailed, setConflictRefreshFailed] = useState(false);
  const conflictRefreshInFlight = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [deleteRecoveryBlocked, setDeleteRecoveryBlocked] = useState(false);

  // Preserve historical notification links pointing to /admin/crew#application-* or #request-*.
  useEffect(() => {
    const forwardLegacyHash = () => {
      const hash = window.location.hash;
      if (/^#(application|request)-[a-zA-Z0-9_-]{1,128}$/.test(hash)) {
        window.location.replace(`/admin/crew-review${hash}`);
      }
    };
    forwardLegacyHash();
    window.addEventListener("hashchange", forwardLegacyHash);
    return () => window.removeEventListener("hashchange", forwardLegacyHash);
  }, []);

  const me = api.account.me.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const canDeleteCrew =
    !readOnly && ["ADMIN", "HEAD"].includes(me.data?.role ?? "");

  const accessView = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });

  const roster = api.admin.crewRoster.useQuery(undefined, {
    enabled: !denied,
  });
  const rosterDenied = useSessionAccessDenied(accessView(roster));

  if (rosterDenied !== denied) {
    setDenied(rosterDenied);
    if (rosterDenied) setDeleteTarget(null);
  }

  const reviewRevoked = reviewActive && rosterDenied;
  const openReview = (action: ReviewedAction) => {
    if (review.blocked(action.key)) return;
    setReviewActive(true);
    review.open(action);
  };
  const revokeReview = review.revoke;
  useEffect(() => {
    if (reviewRevoked) revokeReview();
  }, [reviewRevoked, revokeReview]);

  const evicted = useRef(false);
  useEffect(() => {
    if (denied && !evicted.current) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.crewRoster, undefined, "query"),
        exact: true,
      });
    }
    evicted.current = denied;
  }, [denied, queryClient]);

  const setStatus = api.admin.setCrewStatus.useMutation();
  const refreshReviewed = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.crewRoster),
      () => invalidateAndReport(utils.admin.crewSummary),
      ...(utils.admin.accounts
        ? [() => invalidateAndReport(utils.admin.accounts)]
        : []),
      ...(utils.admin.crewRequests
        ? [() => invalidateAndReport(utils.admin.crewRequests)]
        : []),
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);

  const busy =
    review.busy ||
    setStatus.isPending ||
    deleteRecoveryBlocked ||
    conflictRefreshing;

  useSessionPageScroll({
    id: "crew-v1",
    ready: roster.data !== undefined && !rosterDenied,
    enabled: !rosterDenied,
  });

  const title = t("admin.crew.rosterHeading");
  const refreshConflict = async () => {
    if (conflictRefreshInFlight.current) return;
    conflictRefreshInFlight.current = true;
    setConflictRefreshing(true);
    try {
      await refreshReviewed();
      setConflictRefreshFailed(false);
      setStatus.reset?.();
    } catch {
      setConflictRefreshFailed(true);
    } finally {
      conflictRefreshInFlight.current = false;
      setConflictRefreshing(false);
    }
  };
  const retry = () => {
    if (
      !rosterDenied &&
      (conflictRefreshFailed || setStatus.error?.data?.code === "CONFLICT")
    ) {
      void refreshConflict();
      return;
    }
    void Promise.resolve(roster.refetch()).catch(() => undefined);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("admin.crew.title")}</h1>
        <p className="muted mt-1">{t("admin.crew.rosterSubtitle")}</p>
      </div>

      <section className="card">
        <div className="flex items-center justify-between px-5 py-4">
          <h2 className="section-title">{title}</h2>
        </div>
        <div className="px-5 pb-4 empty:hidden">
          {rosterDenied ? (
            <StatePanel
              kind="denied"
              title={t("managementRecovery.denied", { section: title })}
              action={
                <Button disabled={roster.isFetching} onClick={retry}>
                  {t("managementRecovery.retry", { section: title })}
                </Button>
              }
            />
          ) : (
            <QueryFeedback
              hasData={roster.data !== undefined}
              loading={roster.data === undefined}
              error={!!roster.error}
              retrying={roster.isFetching}
              loadingTitle={t("managementRecovery.loading", { section: title })}
              errorTitle={t(
                roster.data === undefined
                  ? "managementRecovery.loadFailed"
                  : "managementRecovery.refreshFailed",
                { section: title },
              )}
              retryLabel={t("managementRecovery.retry", { section: title })}
              onRetry={retry}
            />
          )}
          {!readOnly &&
            !rosterDenied &&
            !review.alertActive &&
            !(conflictRefreshFailed && !!roster.error) &&
            setStatus.error &&
            !queuedApprovalId(setStatus.error) &&
            setStatus.error.data?.code === "CONFLICT" && (
              <div className="mt-3">
                <InlineNotice
                  tone={conflictRefreshFailed ? "warning" : "error"}
                  announcement="alert"
                  action={
                    <Button
                      size="compact"
                      disabled={busy || roster.isFetching}
                      onClick={() => void refreshConflict()}
                    >
                      {t("actionReview.retry")}
                    </Button>
                  }
                >
                  {conflictRefreshFailed
                    ? t("managementRecovery.refreshFailed", { section: title })
                    : localizeAccountErrorOrFallback(
                        setStatus.error.message,
                        locale,
                        formatClientError(setStatus.error, (key) => t(key)),
                      )}
                </InlineNotice>
              </div>
            )}
        </div>
        {!rosterDenied && roster.data !== undefined && (
          <SummaryTable sortable label={title}>
            <thead>
              <tr>
                <th>{t("admin.crew.col.member")}</th>
                <th>{t("admin.crew.col.status")}</th>
                <th className="text-right">{t("admin.crew.col.patrols")}</th>
                <th className="text-right">{t("admin.crew.col.hours")}</th>
                <th scope="col" className="table-actions-heading">
                  {t("tablePatterns.actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {(roster.data ?? []).map((u) => (
                <tr
                  key={u.id}
                  className={
                    u.status === "ACTIVE" ? "" : "bg-slate-50 text-slate-600"
                  }
                >
                  <td>
                    <span className="font-medium text-slate-800">
                      {nameFor(
                        u.canonicalName === undefined
                          ? u.name
                          : u.canonicalName,
                        u.username,
                      )}
                    </span>
                  </td>
                  <td>
                    <span
                      className={
                        u.status === "ACTIVE"
                          ? "badge-green"
                          : u.status === "OPTED_OUT"
                            ? "badge-amber"
                            : "badge-slate"
                      }
                    >
                      {t(`admin.crew.status.${u.status}`)}
                    </span>
                  </td>
                  {/* A completed roster response has known totals, including zero. */}
                  <td className="text-right">{u.patrols}</td>
                  <td data-sort-value={u.hours} className="text-right">
                    {t("common.hoursCompact", {
                      hours: formatSchoolHours(u.hours),
                    })}
                  </td>
                  <TableActions>
                    {/* Membership context and status changes share the trailing text-link entry point. */}
                    <TableDetails
                      title={nameFor(
                        u.canonicalName === undefined
                          ? u.name
                          : u.canonicalName,
                        u.username,
                      )}
                    >
                      <p>
                        {t(
                          u.tutor
                            ? "admin.crew.alsoTutor"
                            : "admin.crew.crewOnly",
                        )}
                      </p>
                      <dl className="space-y-3">
                        <div>
                          <dt className="muted">{t("admin.crew.col.status")}</dt>
                          <dd>{t(`admin.crew.status.${u.status}`)}</dd>
                        </div>
                        <div>
                          <dt className="muted">
                            {t("admin.crew.col.patrols")}
                          </dt>
                          <dd>{u.patrols}</dd>
                        </div>
                        <div>
                          <dt className="muted">{t("admin.crew.col.hours")}</dt>
                          <dd>
                            {t("common.hoursCompact", {
                              hours: formatSchoolHours(u.hours),
                            })}
                          </dd>
                        </div>
                      </dl>
                    </TableDetails>
                    {!readOnly && (
                      <>
                        {u.status !== "ACTIVE" && (
                          <TableAction
                            disabled={
                              busy ||
                              !!roster.error ||
                              review.blocked(u.id + ":membership")
                            }
                            onClick={() => {
                              const expectedProfileVersion = u.profileVersion;
                              const expectedStatus = u.status;
                              setConflictRefreshFailed(false);
                              setStatus.reset?.();
                              openReview({
                                key: u.id + ":membership",
                                title: t("actionReview.crewEnableTitle", {
                                  name: nameFor(
                                    u.canonicalName === undefined
                                      ? u.name
                                      : u.canonicalName,
                                    u.username,
                                  ),
                                }),
                                description: t("actionReview.crewEnableHelp"),
                                confirmLabel: t("admin.crew.enable"),
                                confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                                commit: () =>
                                  setStatus.mutateAsync({
                                    userId: u.id,
                                    status: "ACTIVE",
                                    ...(typeof expectedProfileVersion ===
                                    "number"
                                      ? { expectedProfileVersion }
                                      : {}),
                                    expectedStatus,
                                  }),
                                refresh: refreshReviewed,
                                approvalId: queuedApprovalId,
                                renderError: (message) => (
                                  <AcademicError message={message} />
                                ),
                                repeatAfterRefresh: true,
                              });
                            }}
                          >
                            {t("admin.crew.enable")}
                          </TableAction>
                        )}
                        {u.status === "ACTIVE" && (
                          <TableAction
                            disabled={
                              busy ||
                              !!roster.error ||
                              review.blocked(u.id + ":membership")
                            }
                            onClick={() => {
                              const expectedProfileVersion = u.profileVersion;
                              const expectedStatus = u.status;
                              setConflictRefreshFailed(false);
                              setStatus.reset?.();
                              openReview({
                                key: u.id + ":membership",
                                title: t("actionReview.crewDisableTitle", {
                                  name: nameFor(
                                    u.canonicalName === undefined
                                      ? u.name
                                      : u.canonicalName,
                                    u.username,
                                  ),
                                }),
                                description: t("actionReview.crewDisableHelp"),
                                confirmLabel: t("admin.crew.softRemove"),
                                confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                                commit: () =>
                                  setStatus.mutateAsync({
                                    userId: u.id,
                                    status: "INACTIVE",
                                    ...(typeof expectedProfileVersion ===
                                    "number"
                                      ? { expectedProfileVersion }
                                      : {}),
                                    expectedStatus,
                                  }),
                                refresh: refreshReviewed,
                                approvalId: queuedApprovalId,
                                renderError: (message) => (
                                  <AcademicError message={message} />
                                ),
                                repeatAfterRefresh: true,
                              });
                            }}
                          >
                            {t("admin.crew.softRemove")}
                          </TableAction>
                        )}
                        {u.crewOnly && canDeleteCrew && (
                          <TableAction
                            variant="danger"
                            disabled={
                              busy ||
                              !!roster.error ||
                              deleteTarget?.id === u.id
                            }
                            onClick={() =>
                              setDeleteTarget({
                                id: u.id,
                                name: nameFor(
                                  u.canonicalName === undefined
                                    ? u.name
                                    : u.canonicalName,
                                  u.username,
                                ),
                              })
                            }
                          >
                            {t("admin.crew.delete")}
                          </TableAction>
                        )}
                      </>
                    )}
                  </TableActions>
                </tr>
              ))}
              {(roster.data ?? []).length === 0 && !roster.error && (
                <tr>
                  <td colSpan={5} className="text-slate-500">
                    {t("admin.crew.rosterEmpty")}
                  </td>
                </tr>
              )}
            </tbody>
          </SummaryTable>
        )}
      </section>

      {!readOnly && !reviewRevoked && review.dialog}
      {!readOnly && canDeleteCrew && (
        <AccountDeletion
          mode="crew"
          target={rosterDenied ? null : deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(id) =>
            setDeleteTarget((current) => (current?.id === id ? null : current))
          }
          onRecoveryChange={setDeleteRecoveryBlocked}
        />
      )}
    </div>
  );
}
