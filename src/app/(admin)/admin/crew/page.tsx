"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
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
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import {
  HIGH_RISK_REVIEW_DELAY_MS,
  INTERVENTION_REVIEW_DELAY_MS,
} from "~/lib/confirmation-timing";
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
  const nameFor = (name: string | null | undefined, username?: string | null) =>
    participantNameLabel(name, username, t("participantNames.unnamed"));
  const readOnly = useReadOnly();
  const review = useActionReview();
  const utils = api.useUtils();
  const queryClient = useQueryClient();

  const [reviewActive, setReviewActive] = useState(false);
  const [denied, setDenied] = useState(false);

  // Preserve historical notification links pointing to /admin/crew#application-* or #request-*.
  useEffect(() => {
    const hash = window.location.hash;
    if (/^#(application|request)-[a-zA-Z0-9_-]{1,128}$/.test(hash)) {
      window.location.replace(`/admin/crew-review${hash}`);
    }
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

  if (rosterDenied !== denied) setDenied(rosterDenied);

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
  const removeCrew = api.admin.deleteCrewMember.useMutation();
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

  const busy = review.busy || setStatus.isPending || removeCrew.isPending;

  useSessionPageScroll({
    id: "crew-v1",
    ready: roster.data !== undefined && !rosterDenied,
    enabled: !rosterDenied,
  });

  const title = t("admin.crew.rosterHeading");
  const retry = () => {
    void roster.refetch();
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
        {!rosterDenied && roster.data !== undefined && (
          <SummaryTable sortable label={title}>
            <thead>
              <tr>
                <th>{t("admin.crew.col.member")}</th>
                <th>{t("admin.crew.col.status")}</th>
                <th className="text-right">{t("admin.crew.col.patrols")}</th>
                <th className="text-right">{t("admin.crew.col.hours")}</th>
                <th className="table-actions-heading">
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
                    {formatSchoolHours(u.hours)} h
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
                          <dd>{formatSchoolHours(u.hours)} h</dd>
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
                            onClick={() =>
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
                                  }),
                                refresh: refreshReviewed,
                                approvalId: queuedApprovalId,
                                renderError: (message) => (
                                  <AcademicError message={message} />
                                ),
                                repeatAfterRefresh: true,
                              })
                            }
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
                            onClick={() =>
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
                                  }),
                                refresh: refreshReviewed,
                                approvalId: queuedApprovalId,
                                renderError: (message) => (
                                  <AcademicError message={message} />
                                ),
                                repeatAfterRefresh: true,
                              })
                            }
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
                              review.blocked(u.id + ":delete")
                            }
                            onClick={() =>
                              openReview({
                                key: u.id + ":delete",
                                title: t("admin.crew.deleteConfirm", {
                                  name: nameFor(
                                    u.canonicalName === undefined
                                      ? u.name
                                      : u.canonicalName,
                                    u.username,
                                  ),
                                }),
                                description: t("actionReview.crewDeleteHelp"),
                                confirmLabel: t("common.delete"),
                                confirmDelayMs: HIGH_RISK_REVIEW_DELAY_MS,
                                reason: {
                                  label: t("actionReview.reasonLabel"),
                                  placeholder: t(
                                    "actionReview.reasonPlaceholder",
                                  ),
                                  required: true,
                                },
                                commit: (reason) =>
                                  removeCrew.mutateAsync({
                                    userId: u.id,
                                    reason,
                                  }),
                                refresh: refreshReviewed,
                                approvalId: queuedApprovalId,
                                renderError: (message) => (
                                  <AcademicError message={message} />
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
    </div>
  );
}
