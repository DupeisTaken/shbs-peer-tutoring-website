"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
import { EmailDetails } from "~/app/_components/email-details";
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
import { TableDetails } from "~/app/_components/ui/summary-table";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

/**
 * Crew review queue (Action Queue): review pending crew applications, monitor issued
 * registration codes awaiting redemption, and approve/deny opt-out and reentry requests.
 */
export default function CrewReviewPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const nameFor = (name: string | null | undefined, username?: string | null) =>
    participantNameLabel(name, username, t("participantNames.unnamed"));
  const readOnly = useReadOnly();
  const appsSectionRef = useRef<HTMLElement>(null);
  const reqsSectionRef = useRef<HTMLElement>(null);
  const focusInSection = useCallback(
    (ref: React.RefObject<HTMLElement | null>) => () =>
      ref.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
      ref.current?.querySelector<HTMLElement>("h2") ??
      null,
    [],
  );
  const review = useActionReview();
  const utils = api.useUtils();
  const queryClient = useQueryClient();

  type Scope = "applications" | "requests" | "codes";
  const [reviewScope, setReviewScope] = useState<Scope | null>(null);
  const [denied, setDenied] = useState<ReadonlySet<Scope>>(() => new Set());

  const applications = api.admin.crewApplications.useQuery(undefined, {
    enabled: !denied.has("applications"),
  });
  const requests = api.admin.crewRequests.useQuery(undefined, {
    enabled: !denied.has("requests"),
  });
  const issuedCodes = api.admin.crewIssuedCodes.useQuery(undefined, {
    enabled: !denied.has("codes"),
  });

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

  const applicationsDenied = useSessionAccessDenied(accessView(applications));
  const requestsDenied = useSessionAccessDenied(accessView(requests));
  const codesDenied = useSessionAccessDenied(accessView(issuedCodes));

  const sources = useMemo(
    () => ({
      applications: {
        query: applications,
        denied: applicationsDenied,
        title: t("admin.crew.applicationsHeading"),
        key: () => getQueryKey(api.admin.crewApplications, undefined, "query"),
      },
      requests: {
        query: requests,
        denied: requestsDenied,
        title: t("admin.crew.requestsHeading"),
        key: () => getQueryKey(api.admin.crewRequests, undefined, "query"),
      },
      codes: {
        query: issuedCodes,
        denied: codesDenied,
        title: t("admin.crew.issuedHeading"),
        key: () => getQueryKey(api.admin.crewIssuedCodes, undefined, "query"),
      },
    }),
    [
      applications,
      applicationsDenied,
      requests,
      requestsDenied,
      issuedCodes,
      codesDenied,
      t,
    ],
  );

  const hidden = (scope: Scope) => sources[scope].denied;
  const reviewRevoked = reviewScope !== null && hidden(reviewScope);
  const openReview = (scope: Scope, action: ReviewedAction) => {
    if (review.blocked(action.key)) return;
    setReviewScope(scope);
    review.open(action);
  };
  const revokeReview = review.revoke;
  useEffect(() => {
    if (reviewRevoked) revokeReview();
  }, [reviewRevoked, revokeReview]);

  const nextDenied = new Set<Scope>(
    (Object.keys(sources) as Scope[]).filter((scope) => sources[scope].denied),
  );
  if (
    nextDenied.size !== denied.size ||
    [...nextDenied].some((scope) => !denied.has(scope))
  )
    setDenied(nextDenied);

  const evictedScopes = useRef<ReadonlySet<Scope>>(new Set());
  useEffect(() => {
    for (const scope of denied) {
      if (!evictedScopes.current.has(scope))
        queryClient.removeQueries({
          queryKey: sources[scope].key(),
          exact: true,
        });
    }
    // Re-rendering a pending Retry must not remove the newly fetching query.
    evictedScopes.current = denied;
  }, [denied, sources, queryClient]);

  const feedback = (scope: Scope) => {
    const { query, title } = sources[scope];
    const retry = () => {
      void query.refetch();
    };
    return hidden(scope) ? (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", { section: title })}
        action={
          <Button disabled={query.isFetching} onClick={retry}>
            {t("managementRecovery.retry", { section: title })}
          </Button>
        }
      />
    ) : (
      <QueryFeedback
        hasData={query.data !== undefined}
        loading={query.data === undefined}
        error={!!query.error}
        retrying={query.isFetching}
        loadingTitle={t("managementRecovery.loading", { section: title })}
        errorTitle={t(
          query.data === undefined
            ? "managementRecovery.loadFailed"
            : "managementRecovery.refreshFailed",
          { section: title },
        )}
        retryLabel={t("managementRecovery.retry", { section: title })}
        onRetry={retry}
      />
    );
  };

  const refreshReviewed = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.crewRoster),
      () => invalidateAndReport(utils.admin.crewApplications),
      () => invalidateAndReport(utils.admin.crewRequests),
      () => invalidateAndReport(utils.admin.crewIssuedCodes),
      () => invalidateAndReport(utils.admin.crewSummary),
      ...(utils.admin.accounts
        ? [() => invalidateAndReport(utils.admin.accounts)]
        : []),
      ...(utils.admin.registrationCodes
        ? [() => invalidateAndReport(utils.admin.registrationCodes)]
        : []),
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);

  const [issuedCode, setIssuedCode] = useState<Record<string, string>>({});
  const decideApp = api.admin.decideCrewApplication.useMutation({
    onSuccess: (res, vars) => {
      if (res.code)
        setIssuedCode((m) => ({ ...m, [vars.applicationId]: res.code! }));
    },
  });
  const decideReq = api.admin.decideCrewRequest.useMutation();

  const apps = hidden("applications") ? [] : (applications.data ?? []);
  const reqs = hidden("requests") ? [] : (requests.data ?? []);
  const busy = review.busy || decideApp.isPending || decideReq.isPending;

  const [arrival, setArrival] = useState<
    | (NotificationRecordArrival & {
        scope: "applications" | "requests";
        recordId: string;
      })
    | null
  >(null);
  const arrivalSequence = useRef(0);

  useEffect(() => {
    const reveal = () => {
      const target = /^#(application|request)-([a-zA-Z0-9_-]{1,128})$/.exec(
        window.location.hash,
      );
      setArrival(
        target
          ? {
              hash: window.location.hash,
              pathname: window.location.pathname,
              sequence: ++arrivalSequence.current,
              scope: target[1] === "application" ? "applications" : "requests",
              recordId: target[2]!,
            }
          : null,
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    window.addEventListener("popstate", reveal);
    return () => {
      window.removeEventListener("hashchange", reveal);
      window.removeEventListener("popstate", reveal);
    };
  }, []);

  const scopes: Scope[] = ["applications", "requests", "codes"];
  const pageReady = scopes.every(
    (scope) => hidden(scope) || sources[scope].query.data !== undefined,
  );
  const pageAllowed = scopes.some((scope) => !hidden(scope));
  useSessionPageScroll({
    id: "crew-review-v1",
    ready: pageReady && pageAllowed,
    enabled: pageAllowed,
  });

  const arrivalSource = arrival ? sources[arrival.scope].query : null;
  useNotificationRecordReveal(
    arrival,
    !!arrival &&
      !hidden(arrival.scope) &&
      !arrivalSource?.error &&
      !arrivalSource?.isFetching &&
      !!(arrival.scope === "applications" ? apps : reqs).find(
        (row) => row.id === arrival.recordId,
      ),
    (cancelled) =>
      setArrival((current) =>
        current?.sequence === cancelled.sequence ? null : current,
      ),
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("admin.crewReview.title")}</h1>
        <p className="muted mt-1">{t("admin.crewReview.subtitle")}</p>
      </div>

      {/* Crew applications */}
      <section ref={appsSectionRef} className="card p-5">
        <h2 tabIndex={-1} className="section-title">
          {t("admin.crew.applicationsHeading")}
        </h2>
        <div className="mt-3 empty:hidden">{feedback("applications")}</div>
        {applications.data !== undefined &&
        !applications.error &&
        !hidden("applications") &&
        apps.length === 0 ? (
          <p className="muted mt-2">{t("admin.crew.applicationsEmpty")}</p>
        ) : (
          apps.length > 0 && (
            <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
              {apps.map((a) => (
                <div
                  key={a.id}
                  id={`application-${a.id}`}
                  className="flex flex-col gap-3 py-3.5 text-sm last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="font-medium text-slate-800">
                      {nameFor(a.name)}
                    </span>
                    {a.gradeLevel != null && (
                      <span className="badge-slate">
                        {t("admin.requests.grade", { grade: a.gradeLevel })}
                      </span>
                    )}
                    {a.preferredContact && a.preferredContact !== a.email && (
                      <span className="muted max-w-64 text-xs [overflow-wrap:anywhere]">
                        {a.preferredContact}
                      </span>
                    )}
                    <EmailDetails
                      contactOnly
                      email={a.email}
                      name={nameFor(a.name)}
                    />
                    {a.message && (
                      <TableDetails
                        title={`${t("admin.crew.originalApplication")} · ${nameFor(a.name)}`}
                        longReader
                      >
                        <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                          {a.message}
                        </p>
                      </TableDetails>
                    )}
                  </div>
                  {issuedCode[a.id] ? (
                    <span
                      data-code-purpose="invitation"
                      className="code-surface badge-green self-start font-mono tracking-widest sm:ms-auto sm:self-center"
                    >
                      {t("admin.crew.codeIssued", {
                        code: issuedCode[a.id]!,
                      })}
                    </span>
                  ) : (
                    !readOnly && (
                      <span className="flex flex-wrap gap-2 sm:ms-auto">
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          disabled={
                            busy ||
                            !!applications.error ||
                            review.blocked(a.id + ":application")
                          }
                          onClick={() =>
                            openReview("applications", {
                              key: a.id + ":application",
                              title:
                                t("admin.crew.accept") +
                                " · " +
                                nameFor(a.name),
                              description: t(
                                "actionReview.crewApplicationHelp",
                              ),
                              details: (
                                <div className="space-y-2">
                                  <h3 className="font-semibold">
                                    {t("admin.crew.originalApplication")}
                                  </h3>
                                  <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                                    {a.message ?? "—"}
                                  </p>
                                </div>
                              ),
                              confirmLabel: t("admin.crew.accept"),
                              confirmVariant: "primary",
                              commit: () =>
                                decideApp.mutateAsync({
                                  applicationId: a.id,
                                  action: "ACCEPT",
                                }),
                              refresh: refreshReviewed,
                              approvalId: queuedApprovalId,
                              returnFocusFallback:
                                focusInSection(appsSectionRef),
                              renderError: (message) => (
                                <AcademicError message={message} />
                              ),
                            })
                          }
                        >
                          {t("admin.crew.accept")}
                        </button>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          disabled={
                            busy ||
                            !!applications.error ||
                            review.blocked(a.id + ":application")
                          }
                          onClick={() =>
                            openReview("applications", {
                              key: a.id + ":application",
                              title:
                                t("admin.crew.reject") +
                                " · " +
                                nameFor(a.name),
                              description: t(
                                "actionReview.crewApplicationHelp",
                              ),
                              details: (
                                <div className="space-y-2">
                                  <h3 className="font-semibold">
                                    {t("admin.crew.originalApplication")}
                                  </h3>
                                  <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                                    {a.message ?? "—"}
                                  </p>
                                </div>
                              ),
                              confirmLabel: t("admin.crew.reject"),
                              commit: () =>
                                decideApp.mutateAsync({
                                  applicationId: a.id,
                                  action: "REJECT",
                                }),
                              refresh: refreshReviewed,
                              approvalId: queuedApprovalId,
                              returnFocusFallback:
                                focusInSection(appsSectionRef),
                              renderError: (message) => (
                                <AcademicError message={message} />
                              ),
                            })
                          }
                        >
                          {t("admin.crew.reject")}
                        </button>
                      </span>
                    )
                  )}
                </div>
              ))}
            </div>
          )
        )}
      </section>

      {/* Issued codes — accepted applicants awaiting registration. Revoking the code on
          /admin/registration-codes returns the application to the queue above. */}
      {feedback("codes")}
      {!hidden("codes") && (issuedCodes.data ?? []).length > 0 && (
        <section className="card p-5">
          <h2 className="section-title">{t("admin.crew.issuedHeading")}</h2>
          <p className="muted mt-1 text-xs">{t("admin.crew.issuedHint")}</p>
          <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
            {(issuedCodes.data ?? []).map((c) => (
              <div
                key={c.id}
                className="flex flex-col gap-2 py-3.5 text-sm last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="font-medium text-slate-800">{c.name}</span>
                  {/* Keep the clipped absolute code label inside its own surface. */}
                  {c.code && (
                    <span
                      data-code-purpose="invitation"
                      className="code-surface badge-green relative font-mono tracking-widest"
                    >
                      <span className="sr-only">
                        {t("admin.crew.codeIssued", { code: c.code })}
                      </span>
                      <span aria-hidden="true">{c.code}</span>
                    </span>
                  )}
                </div>
                <span className="muted text-xs sm:ms-auto">
                  {t("admin.crew.issuedExpires", {
                    date: programFormat.dateTime(new Date(c.expiresAt), {
                      dateStyle: "medium",
                    }),
                  })}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Opt-out / reentry requests */}
      <section ref={reqsSectionRef} className="card p-5">
        <h2 tabIndex={-1} className="section-title">
          {t("admin.crew.requestsHeading")}
        </h2>
        <div className="mt-3 empty:hidden">{feedback("requests")}</div>
        {requests.data !== undefined &&
        !requests.error &&
        !hidden("requests") &&
        reqs.length === 0 ? (
          <p className="muted mt-2">{t("admin.crew.requestsEmpty")}</p>
        ) : (
          reqs.length > 0 && (
            <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
              {reqs.map((r) => (
                <div
                  key={r.id}
                  id={`request-${r.id}`}
                  className="flex flex-col gap-3 py-3.5 text-sm last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <span className="font-medium text-slate-800">
                      {nameFor(
                        r.canonicalName === undefined
                          ? r.member
                          : r.canonicalName,
                        r.username,
                      )}
                    </span>
                    <span
                      className={
                        r.kind === "OPT_OUT" ? "badge-amber" : "badge-green"
                      }
                    >
                      {t(`admin.crew.reqKind.${r.kind}`)}
                    </span>
                    {r.reason && (
                      <TableDetails
                        title={`${t("admin.crew.originalRequest")} · ${nameFor(r.canonicalName === undefined ? r.member : r.canonicalName, r.username)}`}
                        longReader
                      >
                        <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                          {r.reason}
                        </p>
                      </TableDetails>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:ms-auto">
                    <span className="muted text-xs">
                      {r.approvable
                        ? t("admin.crew.cooldownDone")
                        : r.eligibleAt
                          ? t("admin.crew.cooldownUntil", {
                              date: programFormat.dateTime(
                                new Date(r.eligibleAt),
                                {
                                  dateStyle: "medium",
                                },
                              ),
                            })
                          : ""}
                    </span>
                    {!readOnly && (
                      <span className="flex gap-2">
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          disabled={
                            busy ||
                            !!requests.error ||
                            !r.approvable ||
                            review.blocked(r.id + ":request")
                          }
                          onClick={() =>
                            openReview("requests", {
                              key: r.id + ":request",
                              title:
                                t("admin.crew.approve") +
                                " · " +
                                nameFor(
                                  r.canonicalName === undefined
                                    ? r.member
                                    : r.canonicalName,
                                  r.username,
                                ),
                              description: t("actionReview.crewRequestHelp"),
                              details: (
                                <div className="space-y-2">
                                  <p>{t(`admin.crew.reqKind.${r.kind}`)}</p>
                                  <h3 className="font-semibold">
                                    {t("admin.crew.originalRequest")}
                                  </h3>
                                  <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                                    {r.reason ?? "—"}
                                  </p>
                                </div>
                              ),
                              confirmLabel: t("admin.crew.approve"),
                              confirmVariant: "primary",
                              commit: () =>
                                decideReq.mutateAsync({
                                  requestId: r.id,
                                  action: "APPROVE",
                                }),
                              refresh: refreshReviewed,
                              approvalId: queuedApprovalId,
                              returnFocusFallback:
                                focusInSection(reqsSectionRef),
                              renderError: (message) => (
                                <AcademicError message={message} />
                              ),
                            })
                          }
                        >
                          {t("admin.crew.approve")}
                        </button>
                        <button
                          type="button"
                          className="btn-danger btn-sm"
                          disabled={
                            busy ||
                            !!requests.error ||
                            review.blocked(r.id + ":request")
                          }
                          onClick={() =>
                            openReview("requests", {
                              key: r.id + ":request",
                              title:
                                t("admin.crew.deny") +
                                " · " +
                                nameFor(
                                  r.canonicalName === undefined
                                    ? r.member
                                    : r.canonicalName,
                                  r.username,
                                ),
                              description: t("actionReview.crewRequestHelp"),
                              details: (
                                <div className="space-y-2">
                                  <p>{t(`admin.crew.reqKind.${r.kind}`)}</p>
                                  <h3 className="font-semibold">
                                    {t("admin.crew.originalRequest")}
                                  </h3>
                                  <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                                    {r.reason ?? "—"}
                                  </p>
                                </div>
                              ),
                              confirmLabel: t("admin.crew.deny"),
                              commit: () =>
                                decideReq.mutateAsync({
                                  requestId: r.id,
                                  action: "DENY",
                                }),
                              refresh: refreshReviewed,
                              approvalId: queuedApprovalId,
                              returnFocusFallback:
                                focusInSection(reqsSectionRef),
                              renderError: (message) => (
                                <AcademicError message={message} />
                              ),
                            })
                          }
                        >
                          {t("admin.crew.deny")}
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )
        )}
      </section>

      {!readOnly && !reviewRevoked && review.dialog}
    </div>
  );
}
