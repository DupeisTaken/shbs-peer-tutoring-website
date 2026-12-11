"use client";
import {
  useSessionAccessDenied,
  useSessionViewState,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import {
  CREW_PANELS,
  crewPanelParser,
  type CrewPanel,
} from "~/lib/management-view-state";
import { participantNameLabel } from "~/app/_components/participant-name";
import { EmailDetails } from "~/app/_components/email-details";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatePanel } from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
import { useReadOnly } from "~/app/_components/read-only";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import {
  PatrolCorrections,
  type PatrolViewReadState,
} from "~/app/_components/patrol-corrections";
import {
  useActionReview,
  type ReviewedAction,
} from "~/app/_components/ui/action-review";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  HIGH_RISK_REVIEW_DELAY_MS,
  INTERVENTION_REVIEW_DELAY_MS,
} from "~/lib/confirmation-timing";
import {
  SummaryTable,
  TableActions,
  TableAction,
  TableDetails,
} from "~/app/_components/ui/summary-table";

/**
 * Crew admin hub: review crew applications, approve opt-out/reentry requests, manage the crew
 * roster (status + soft-remove + hard-delete crew-only logins), and edit the room patrol order.
 * Crew service hours (0.5h/patrol) are tallied separately from tutoring. VIEWER is read-only.
 */
export default function CrewPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const nameFor = (name: string | null | undefined, username?: string | null) =>
    participantNameLabel(name, username, t("participantNames.unnamed"));
  const readOnly = useReadOnly();
  const review = useActionReview();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  type Scope = "order" | "roster" | "applications" | "requests" | "codes";
  const [reviewScope, setReviewScope] = useState<Scope | null>(null);
  const [denied, setDenied] = useState<ReadonlySet<Scope>>(() => new Set());
  const me = api.account.me.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const canDeleteCrew =
    !readOnly && ["ADMIN", "HEAD"].includes(me.data?.role ?? "");
  const order = api.admin.patrolOrder.useQuery(undefined, {
    enabled: !denied.has("order"),
  });
  const roster = api.admin.crewRoster.useQuery(undefined, {
    enabled: !denied.has("roster"),
  });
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
  const orderDenied = useSessionAccessDenied(accessView(order));
  const rosterDenied = useSessionAccessDenied(accessView(roster));
  const applicationsDenied = useSessionAccessDenied(accessView(applications));
  const requestsDenied = useSessionAccessDenied(accessView(requests));
  const codesDenied = useSessionAccessDenied(accessView(issuedCodes));
  const sources = useMemo(
    () => ({
      order: {
        query: order,
        denied: orderDenied,
        title: t("admin.crew.orderHeading"),
        key: () => getQueryKey(api.admin.patrolOrder, undefined, "query"),
      },
      roster: {
        query: roster,
        denied: rosterDenied,
        title: t("admin.crew.rosterHeading"),
        key: () => getQueryKey(api.admin.crewRoster, undefined, "query"),
      },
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
      order,
      orderDenied,
      roster,
      rosterDenied,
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
  const orderDirty = useRef(false);
  const [hasOrderChanges, setHasOrderChanges] = useState(false);
  const orderAdmission = useRef(false);

  const setOrder = api.admin.setPatrolOrder.useMutation({
    onSuccess: async () => {
      await utils.admin.patrolOrder.invalidate();
      orderDirty.current = false;
      setHasOrderChanges(false);
    },
    onError: (error) => {
      if (queuedApprovalId(error)) {
        orderDirty.current = false;
        setHasOrderChanges(false);
      }
    },
    onSettled: () => {
      orderAdmission.current = false;
    },
  });
  const setOrderApprovalId = queuedApprovalId(setOrder.error);
  const setStatus = api.admin.setCrewStatus.useMutation();
  const removeCrew = api.admin.deleteCrewMember.useMutation();
  const refreshReviewed = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.crewRoster),
      () => invalidateAndReport(utils.admin.crewApplications),
      () => invalidateAndReport(utils.admin.crewRequests),
      () => invalidateAndReport(utils.admin.crewIssuedCodes),
      () => invalidateAndReport(utils.admin.crewSummary),
    ]);
  const [issuedCode, setIssuedCode] = useState<Record<string, string>>({});
  const decideApp = api.admin.decideCrewApplication.useMutation({
    onSuccess: (res, vars) => {
      if (res.code)
        setIssuedCode((m) => ({ ...m, [vars.applicationId]: res.code! }));
    },
  });
  const decideReq = api.admin.decideCrewRequest.useMutation();

  // Local, reorderable copy of the room order.
  const [rooms, setRooms] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (order.data && !orderDirty.current)
      setRooms(order.data.map((r) => ({ id: r.id, name: r.name })));
  }, [order.data]);

  const move = (i: number, dir: -1 | 1) => {
    orderDirty.current = true;
    setHasOrderChanges(true);
    setRooms((rs) => {
      const j = i + dir;
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return next;
    });
  };

  const apps = hidden("applications") ? [] : (applications.data ?? []);
  const reqs = hidden("requests") ? [] : (requests.data ?? []);
  const busy =
    review.busy ||
    setStatus.isPending ||
    removeCrew.isPending ||
    decideApp.isPending ||
    decideReq.isPending;

  // Partial denial drops a remembered panel, while an explicit visit still
  // reaches its read-only recovery. Patrol/review drafts remain mounted.
  const [patrolRead, setPatrolRead] = useState<PatrolViewReadState>({
    ready: false,
    denied: false,
    page: 0,
  });
  const availablePanels = CREW_PANELS.filter((panel) =>
    panel === "review"
      ? ["applications", "requests", "codes"].some(
          (scope) => !hidden(scope as Scope),
        )
      : !hidden(panel === "roster" ? "roster" : "order") &&
        (panel !== "patrol" || !patrolRead.denied),
  );
  const [rememberedPanel, setRememberedPanel] = useSessionViewState<CrewPanel>({
    id: "crew-panel-v1",
    initialState: availablePanels[0] ?? "review",
    parse: crewPanelParser(availablePanels),
    enabled: availablePanels.length > 0,
  });
  const [recoveryPanel, setRecoveryPanel] = useState<CrewPanel | null>(null);
  const [arrival, setArrival] = useState<
    | (NotificationRecordArrival & {
        scope: "applications" | "requests";
        recordId: string;
      })
    | null
  >(null);
  const arrivalSequence = useRef(0);
  // Source links select their review pane temporarily, preserving the ordinary
  // visit's remembered tab. Only this page's authorized reads can reveal a row.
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
  const panel = arrival ? "review" : (recoveryPanel ?? rememberedPanel);
  const setPanel = (next: CrewPanel) => {
    setArrival(null);
    if (availablePanels.includes(next)) {
      setRecoveryPanel(null);
      setRememberedPanel(next);
    } else setRecoveryPanel(next);
  };
  const panelScopes: Scope[] =
    panel === "review"
      ? ["applications", "requests", "codes"]
      : [panel === "roster" ? "roster" : "order"];
  const panelReady = panelScopes.every(
    (scope) => hidden(scope) || sources[scope].query.data !== undefined,
  );
  const panelAllowed = panelScopes.some((scope) => !hidden(scope));
  useSessionPageScroll({
    id: "crew-v1",
    scope: panel === "patrol" ? `${panel}:${patrolRead.page}` : panel,
    ready:
      panelReady && panelAllowed && (panel !== "patrol" || patrolRead.ready),
    enabled: panelAllowed && (panel !== "patrol" || !patrolRead.denied),
  });
  const arrivalSource = arrival ? sources[arrival.scope].query : null;
  useNotificationRecordReveal(
    arrival,
    !!arrival &&
      panel === "review" &&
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
        <h1 className="page-title">{t("admin.crew.title")}</h1>
        <p className="muted mt-1">{t("admin.crew.subtitle")}</p>
      </div>

      {setOrderApprovalId ? (
        <QueuedApprovalNotice approvalId={setOrderApprovalId} />
      ) : (
        setOrder.error && (
          <p role="alert" className="text-sm text-red-600">
            <AcademicError message={setOrder.error.message} />
          </p>
        )
      )}

      {/* Tab visibility retains review ownership, evidence and patrol drafts. */}
      <SectionTabs
        label={t("admin.crew.title")}
        value={panel}
        onChange={setPanel}
        items={(["review", "roster", "patrol"] as const).map((value) => ({
          value,
          label: t(`admin.crew.panels.${value}`),
        }))}
      >
        <div hidden={panel !== "review"} className="space-y-6">
          {/* Crew applications */}
          <section className="card p-5">
            <h2 className="section-title">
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
                          <span className="badge-slate">G{a.gradeLevel}</span>
                        )}
                        {a.preferredContact &&
                          a.preferredContact !== a.email && (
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
                                  commit: () =>
                                    decideApp.mutateAsync({
                                      applicationId: a.id,
                                      action: "ACCEPT",
                                    }),
                                  refresh: refreshReviewed,
                                  approvalId: queuedApprovalId,
                                  renderError: (message) => (
                                    <AcademicError message={message} />
                                  ),
                                })
                              }
                            >
                              {t("admin.crew.accept")}
                            </button>
                            <button
                              className="btn-secondary btn-sm"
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
                      <span className="font-medium text-slate-800">
                        {c.name}
                      </span>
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
          <section className="card p-5">
            <h2 className="section-title">{t("admin.crew.requestsHeading")}</h2>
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
                                  description: t(
                                    "actionReview.crewRequestHelp",
                                  ),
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
                                  commit: () =>
                                    decideReq.mutateAsync({
                                      requestId: r.id,
                                      action: "APPROVE",
                                    }),
                                  refresh: refreshReviewed,
                                  approvalId: queuedApprovalId,
                                  renderError: (message) => (
                                    <AcademicError message={message} />
                                  ),
                                })
                              }
                            >
                              {t("admin.crew.approve")}
                            </button>
                            <button
                              className="btn-secondary btn-sm"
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
                                  description: t(
                                    "actionReview.crewRequestHelp",
                                  ),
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
        </div>

        {/* Patrol history & room order */}
        <div hidden={panel !== "patrol"} className="space-y-6">
          <PatrolCorrections onViewReadState={setPatrolRead} />
          <section className="card p-5">
            <h2 className="section-title">{t("admin.crew.orderHeading")}</h2>
            <p className="muted mt-1 text-xs">{t("admin.crew.orderHelp")}</p>
            {feedback("order")}
            {!hidden("order") && order.data !== undefined && (
              <>
                <ol className="mt-3 divide-y divide-slate-100">
                  {rooms.map((room, i) => (
                    <li key={room.id} className="flex items-center gap-3 py-2">
                      <span className="w-6 text-sm font-semibold text-slate-600">
                        {i + 1}
                      </span>
                      <span className="flex-1 font-medium text-slate-800">
                        {room.name}
                      </span>
                      {!readOnly && (
                        <div className="flex gap-1">
                          <button
                            className="btn-secondary btn-sm"
                            disabled={
                              i === 0 || setOrder.isPending || !!order.error
                            }
                            onClick={() => move(i, -1)}
                            aria-label={t("admin.crew.moveUp")}
                          >
                            ↑
                          </button>
                          <button
                            className="btn-secondary btn-sm"
                            disabled={
                              i === rooms.length - 1 ||
                              setOrder.isPending ||
                              !!order.error
                            }
                            onClick={() => move(i, 1)}
                            aria-label={t("admin.crew.moveDown")}
                          >
                            ↓
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                  {rooms.length === 0 && !order.error && (
                    <li className="muted py-2">{t("admin.crew.noRooms")}</li>
                  )}
                </ol>
                {!readOnly && rooms.length > 0 && (
                  <div className="mt-3 flex items-center gap-3">
                    <button
                      className="btn-primary btn-sm"
                      disabled={
                        setOrder.isPending || !!order.error || !hasOrderChanges
                      }
                      onClick={() => {
                        if (
                          orderAdmission.current ||
                          !orderDirty.current ||
                          order.error
                        )
                          return;
                        orderAdmission.current = true;
                        setOrder.mutate({ roomIds: rooms.map((r) => r.id) });
                      }}
                    >
                      {setOrder.isPending
                        ? t("admin.crew.saving")
                        : t("admin.crew.saveOrder")}
                    </button>
                    {setOrder.isSuccess && (
                      <span className="text-sm text-green-600">
                        {t("admin.crew.saved")}
                      </span>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* Crew roster */}
        </div>
        <div hidden={panel !== "roster"}>
          <section className="card">
            <div className="flex items-center justify-between px-5 py-4">
              <h2 className="section-title">{t("admin.crew.rosterHeading")}</h2>
            </div>
            {feedback("roster")}
            {!hidden("roster") && roster.data !== undefined && (
              <SummaryTable sortable label={t("admin.crew.rosterHeading")}>
                <thead>
                  <tr>
                    <th>{t("admin.crew.col.member")}</th>
                    <th>{t("admin.crew.col.status")}</th>
                    <th className="text-right">
                      {t("admin.crew.col.patrols")}
                    </th>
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
                        u.status === "ACTIVE"
                          ? ""
                          : "bg-slate-50 text-slate-600"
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
                        {u.hours.toFixed(1)} h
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
                              <dt className="muted">
                                {t("admin.crew.col.status")}
                              </dt>
                              <dd>{t(`admin.crew.status.${u.status}`)}</dd>
                            </div>
                            <div>
                              <dt className="muted">
                                {t("admin.crew.col.patrols")}
                              </dt>
                              <dd>{u.patrols}</dd>
                            </div>
                            <div>
                              <dt className="muted">
                                {t("admin.crew.col.hours")}
                              </dt>
                              <dd>{u.hours.toFixed(1)} h</dd>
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
                                  openReview("roster", {
                                    key: u.id + ":membership",
                                    title: t("actionReview.crewEnableTitle", {
                                      name: nameFor(
                                        u.canonicalName === undefined
                                          ? u.name
                                          : u.canonicalName,
                                        u.username,
                                      ),
                                    }),
                                    description: t(
                                      "actionReview.crewEnableHelp",
                                    ),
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
                                  openReview("roster", {
                                    key: u.id + ":membership",
                                    title: t("actionReview.crewDisableTitle", {
                                      name: nameFor(
                                        u.canonicalName === undefined
                                          ? u.name
                                          : u.canonicalName,
                                        u.username,
                                      ),
                                    }),
                                    description: t(
                                      "actionReview.crewDisableHelp",
                                    ),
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
                                  openReview("roster", {
                                    key: u.id + ":delete",
                                    title: t("admin.crew.deleteConfirm", {
                                      name: nameFor(
                                        u.canonicalName === undefined
                                          ? u.name
                                          : u.canonicalName,
                                        u.username,
                                      ),
                                    }),
                                    description: t(
                                      "actionReview.crewDeleteHelp",
                                    ),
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
        </div>
      </SectionTabs>
      {!readOnly && !reviewRevoked && review.dialog}
    </div>
  );
}
