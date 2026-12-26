"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { useIdlePollInterval } from "~/app/_components/use-idle-poll";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import { RequestInvalidityHost } from "~/app/_components/request-invalidity";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { formatClientError } from "~/lib/client-error-message";
import {
  bySignupPriority,
  signupRequestGroup,
  type RequestTab,
} from "~/lib/signup-request-groups";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { useReadOnly } from "~/app/_components/read-only";
import { participantNameLabel } from "~/app/_components/participant-name";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
  useSessionViewVerified,
} from "~/app/_components/session-view-state";
import { requestBoardTarget } from "~/lib/request-notification-destination";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import { viewEnum } from "~/lib/session-view-state";
import {
  RequestQueueFilter,
  REQUEST_QUEUE_FILTER_VALUES,
  matchesRequestQueueFilter,
  type RequestQueueFilterValue,
} from "./request-queue-filter";
import {
  SignupAppealReview,
  SignupAssignmentRelease,
} from "./signup-review-actions";
import { RequestCard } from "./request-card";
import { ReviewCard } from "./request-review-card";
import type {
  AdditionalRequestEntry,
  Row,
  StudentRequestBoardProps,
} from "./board-types";

export type { AdditionalRequestEntry };
export { SignupAppealReview, SignupAssignmentRelease };

const REQUEST_TABS = ["matching", "assigned", "reviews", "processed"] as const;
const parseRequestTabParam = viewEnum(REQUEST_TABS);

function requestBoardViewFromSearch(search: string): RequestTab | null {
  const raw = new URLSearchParams(search).get("view");
  return raw ? (parseRequestTabParam(raw) ?? null) : null;
}

// Clearing a flag or closing the request can leave an old PENDING appeal in
// history. Only an open, still-invalid request has an actionable appeal.
function needsAppealReview(row: Row) {
  return (
    row.state === "OPEN" && row.isInvalid && row.appeal?.state === "PENDING"
  );
}

function rowGroup(row: Row): RequestTab {
  return signupRequestGroup(
    row.state,
    row.subjects.map((subject) => subject.name),
    row.pairings.map((pairing) => pairing.subject),
    {
      invalid: row.isInvalid,
      droppedSubjects: (row.droppedSubjects ?? []).map(
        (drop) => drop.subjectName,
      ),
      needsReview:
        needsAppealReview(row) ||
        row.reviews.some((review) => review.state === "PENDING"),
    },
  );
}

export function StudentRequestBoard(props: StudentRequestBoardProps) {
  const account = api.account.me.useQuery().data;
  const pathname = usePathname();
  const [boundary, setBoundary] = useState({
    accountId: account?.id,
    accountSeen: !!account?.id,
    pathname,
    revision: 0,
  });
  if (boundary.accountId !== account?.id || boundary.pathname !== pathname) {
    // The server session-identity provider already owns the initial login. Its
    // first account read must not erase a click; later account/route changes must
    // still dispose private drafts and reviews, including account disappearance.
    const firstAccount =
      !boundary.accountSeen && !!account?.id && boundary.pathname === pathname;
    setBoundary({
      accountId: account?.id,
      accountSeen: boundary.accountSeen || !!account?.id,
      pathname,
      revision: boundary.revision + (firstAccount ? 0 : 1),
    });
  }
  return <StudentRequestBoardView key={boundary.revision} {...props} />;
}

function StudentRequestBoardView({
  additionalEntries = [],
  additionalLoading = false,
  viewScope = "",
  viewScopeLoading = false,
  viewDenied = false,
}: StudentRequestBoardProps) {
  const t = useTranslations("workflow");
  const ui = useTranslations("uiPatterns");
  const rootT = useTranslations();
  const names = useTranslations("participantNames");
  const readOnly = useReadOnly();
  const boardRef = useRef<HTMLElement>(null);
  const queueFocusFallback = useCallback(
    () =>
      boardRef.current?.querySelector<HTMLElement>(
        'article button:not(:disabled), [role="tab"][aria-selected="true"]',
      ) ?? null,
    [],
  );
  const boardUtils = api.useUtils();
  const matchingContextQuery = api.admin.assignmentMatchingContext?.useQuery(
    undefined,
    { enabled: !readOnly && !viewDenied },
  );
  const boardPollInterval = useIdlePollInterval({
    enabled: !viewDenied,
    activeIntervalMs: 60_000,
    onResume: () => {
      void boardUtils.studentWorkflow.adminRequests.invalidate();
      void boardUtils.studentWorkflow.legacyReviews.invalidate();
    },
  });
  const rows = api.studentWorkflow.adminRequests.useQuery(undefined, {
    refetchInterval: boardPollInterval,
    refetchIntervalInBackground: false,
  });
  const tutors = api.admin.tutors.useQuery();
  const account = api.account.me.useQuery();
  const legacyReviews = api.studentWorkflow.legacyReviews.useQuery(undefined, {
    refetchInterval: boardPollInterval,
    refetchIntervalInBackground: false,
  });
  const assignableTutors = useMemo(
    () => (tutors.data ?? []).filter(isAssignableTutor),
    [tutors.data],
  );
  const tutorOptionLabel = useMemo(() => {
    const unnamed = names("unnamed");
    const byId = new Map<string, string>();
    for (const tutor of assignableTutors) {
      byId.set(
        tutor.id,
        participantNameLabel(tutor.englishName, tutor.user?.username, unnamed),
      );
    }
    return (id: string) => byId.get(id) ?? unnamed;
  }, [assignableTutors, names]);
  const legacyReviewRows = legacyReviews.data;
  const { legacyProcessed, pendingLegacy, pendingLegacyIds } = useMemo(() => {
    const processed: NonNullable<typeof legacyReviewRows> = [];
    const pending: NonNullable<typeof legacyReviewRows> = [];
    const pendingIds = new Set<string | null>();
    for (const review of legacyReviewRows ?? []) {
      if (review.state === "PENDING") {
        pending.push(review);
        pendingIds.add(review.legacyTuteeId);
      } else {
        processed.push(review);
      }
    }
    return {
      legacyProcessed: processed,
      pendingLegacy: pending,
      pendingLegacyIds: pendingIds,
    };
  }, [legacyReviewRows]);
  const groupedAdditional = useMemo(
    () =>
      additionalEntries.map((entry) => ({
        ...entry,
        ownReview: entry.group === "reviews",
        group: pendingLegacyIds.has(entry.sourceId ?? entry.id)
          ? ("reviews" as const)
          : entry.group === "reviews"
            ? entry.group
            : entry.invalid
              ? ("processed" as const)
              : entry.group,
      })),
    [additionalEntries, pendingLegacyIds],
  );
  const queryDenied = useSessionAccessDenied(rows, tutors, legacyReviews);
  const denied = viewDenied || queryDenied;
  const verified = useSessionViewVerified();
  const arrivalSequence = useRef(0);
  const [arrival, setArrival] = useState<
    (NotificationRecordArrival & { group?: RequestTab }) | null
  >(null);
  const [targetMissing, setTargetMissing] = useState(false);
  const [tab, setTab, reconcileTab] = useSessionViewState({
    id: "requests.tab.v1",
    initialState: "matching",
    parse: viewEnum(REQUEST_TABS),
    scope: viewScope,
    enabled: !denied,
    // Static tab choices stay usable during reads; explicit notice reveal and
    // page-scroll restoration still wait for their complete authorized content.
  });
  const [urlSearch, setUrlSearch] = useState(() =>
    typeof window !== "undefined" ? window.location.search : "",
  );
  const [consumedViewArrival, setConsumedViewArrival] = useState("");
  useEffect(() => {
    const syncSearch = () => {
      const nextSearch = window.location.search;
      setUrlSearch(nextSearch);
      setConsumedViewArrival("");
    };
    syncSearch();
    window.addEventListener("popstate", syncSearch);
    return () => window.removeEventListener("popstate", syncSearch);
  }, []);
  const [initialPeriod, setInitialPeriod] = useState({
    pending: viewScopeLoading,
    scope: viewScope,
    choice: null as RequestTab | null,
  });
  if (initialPeriod.pending) {
    if (!viewScopeLoading) {
      // Transfer only a manual tab click from the initial unresolved period.
      // Saved views, filters and notification targets keep their own scope rules.
      setInitialPeriod({ pending: false, scope: viewScope, choice: null });
      if (!denied && initialPeriod.choice) reconcileTab(initialPeriod.choice);
    } else if (
      initialPeriod.scope !== viewScope ||
      (denied && initialPeriod.choice)
    ) {
      setInitialPeriod({ pending: true, scope: viewScope, choice: null });
    }
  }
  const explicitView = requestBoardViewFromSearch(urlSearch);
  const explicitViewKey = explicitView
    ? `${urlSearch}|${viewScope}|${verified}`
    : "";
  const hasHashTarget =
    typeof window !== "undefined" && !!requestBoardTarget(window.location.hash);
  if (
    explicitView &&
    explicitViewKey &&
    consumedViewArrival !== explicitViewKey &&
    !denied &&
    !initialPeriod.pending &&
    !hasHashTarget
  ) {
    setConsumedViewArrival(explicitViewKey);
    reconcileTab(explicitView);
  }
  const chooseTab = (next: RequestTab) => {
    if (explicitViewKey) setConsumedViewArrival(explicitViewKey);
    setTab(next);
    if (!denied && initialPeriod.pending && viewScopeLoading)
      setInitialPeriod({ ...initialPeriod, choice: next });
  };
  const [filter, setFilter, reconcileFilter] =
    useSessionViewState<RequestQueueFilterValue>({
      id: "requests.filter.v1",
      initialState: "open",
      parse: viewEnum(REQUEST_QUEUE_FILTER_VALUES),
      scope: viewScope,
      enabled: !denied,
    });
  useEffect(() => {
    const reveal = () => {
      const hash = window.location.hash;
      setTargetMissing(false);
      setArrival(
        verified &&
          !denied &&
          !initialPeriod.pending &&
          requestBoardTarget(hash)
          ? {
              hash,
              pathname: window.location.pathname,
              sequence: ++arrivalSequence.current,
            }
          : null,
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [verified, denied, initialPeriod.pending]);
  const [noticeScope, setNoticeScope] = useState(viewScope);
  if (noticeScope !== viewScope) {
    // A pending arrival belongs to its original period, never a later read scope.
    // Keep the board mounted so accepted-write recovery is not discarded.
    setNoticeScope(viewScope);
    setArrival(null);
    setTargetMissing(false);
  }
  if (
    noticeScope === viewScope &&
    verified &&
    !denied &&
    arrival &&
    !arrival.group &&
    !additionalLoading &&
    rows.data &&
    legacyReviews.data &&
    !rows.isFetching
  ) {
    const target = requestBoardTarget(arrival.hash);
    const row =
      target?.kind === "survey"
        ? rows.data.find((entry) => entry.id === target.id)
        : null;
    const legacy =
      target?.kind === "signup"
        ? groupedAdditional.find(
            (entry) => (entry.sourceId ?? entry.id) === target.id,
          )
        : null;
    const group = row
      ? rowGroup(row)
      : (legacy?.group ??
        (target?.kind === "signup" && pendingLegacyIds.has(target.id)
          ? "reviews"
          : undefined));
    setTargetMissing(!group);
    if (group) {
      // Reconcile authorized presentation before committing children. The shared
      // hook persists after commit, so bare returns retain these choices without
      // storage writes during render. Consume this arrival once; later manual
      // choices and background reads must not replay its filter selection.
      reconcileTab(group);
      reconcileFilter("all");
      setArrival({ ...arrival, group });
    } else setArrival(null);
  }
  useNotificationRecordReveal(
    arrival,
    !denied && !!arrival?.group && tab === arrival.group && filter === "all",
    (cancelled) =>
      setArrival((current) =>
        current?.sequence === cancelled.sequence ? null : current,
      ),
  );
  useSessionPageScroll({
    id: "requests",
    scope: JSON.stringify([viewScope, tab, filter]),
    ready:
      !additionalLoading &&
      !!rows.data &&
      !!tutors.data &&
      !!legacyReviews.data,
    enabled: !denied,
  });
  const showLegacyProcessed = filter === "open" || filter === "all";
  const {
    pendingAppeals,
    groups,
    additionalByTab,
    additionalReviews,
    counts,
  } = useMemo(() => {
    const appealsList: Row[] = [];
    const matching: Row[] = [];
    const assigned: Row[] = [];
    const processed: Row[] = [];
    const reviewItems: Array<{
      row: Row | { name: string };
      review:
        | Row["reviews"][number]
        | NonNullable<typeof legacyReviewRows>[number];
      targetId: string | undefined;
    }> = [];
    for (const row of rows.data ?? []) {
      const hasAppeal = needsAppealReview(row);
      if (hasAppeal) appealsList.push(row);
      let pendingReviewIdx = 0;
      for (const review of row.reviews) {
        if (review.state === "PENDING") {
          reviewItems.push({
            row,
            review,
            targetId:
              pendingReviewIdx === 0 && !hasAppeal
                ? `request-survey-${row.id}`
                : undefined,
          });
          pendingReviewIdx++;
        }
      }
      if (
        matchesRequestQueueFilter(
          { invalid: row.isInvalid, unverified: !row.confirmedAt },
          filter,
        )
      ) {
        const group = rowGroup(row);
        if (group === "matching") matching.push(row);
        else if (group === "assigned") assigned.push(row);
        else if (group === "processed") processed.push(row);
      }
    }
    const ownReviewLegacyIds = new Set<string>();
    const addByTab: Record<
      "matching" | "assigned" | "processed",
      typeof groupedAdditional
    > = {
      matching: [],
      assigned: [],
      processed: [],
    };
    const addReviews: typeof groupedAdditional = [];
    for (const entry of groupedAdditional) {
      if (entry.ownReview) ownReviewLegacyIds.add(entry.sourceId ?? entry.id);
      if (entry.group === "reviews") {
        if (
          entry.ownReview ||
          !pendingLegacyIds.has(entry.sourceId ?? entry.id)
        ) {
          addReviews.push(entry);
        }
      } else if (
        matchesRequestQueueFilter(
          { invalid: !!entry.invalid, unverified: !!entry.unverified },
          filter,
        )
      ) {
        addByTab[entry.group].push(entry);
      }
    }
    const seenLegacyTuteeIds = new Set<string>();
    for (const review of pendingLegacy) {
      const legacyId = review.legacyTuteeId;
      const isFirstLegacyTarget =
        Boolean(legacyId) &&
        !ownReviewLegacyIds.has(legacyId!) &&
        !seenLegacyTuteeIds.has(legacyId!);
      if (legacyId) seenLegacyTuteeIds.add(legacyId);
      reviewItems.push({
        row: { name: review.name },
        review,
        targetId: isFirstLegacyTarget
          ? `request-signup-${legacyId}`
          : undefined,
      });
    }
    return {
      pendingAppeals: appealsList,
      groups: {
        matching,
        assigned,
        reviews: reviewItems,
        processed,
      },
      additionalByTab: addByTab,
      additionalReviews: addReviews,
      counts: {
        matching: matching.length + addByTab.matching.length,
        assigned: assigned.length + addByTab.assigned.length,
        reviews: reviewItems.length + appealsList.length + addReviews.length,
        processed:
          processed.length +
          addByTab.processed.length +
          (showLegacyProcessed ? legacyProcessed.length : 0),
      },
    };
  }, [
    rows.data,
    filter,
    groupedAdditional,
    pendingLegacy,
    pendingLegacyIds,
    showLegacyProcessed,
    legacyProcessed.length,
  ]);
  const accountRole = account.data?.role;
  const sortedAdditionalReviews = useMemo(
    () => bySignupPriority(additionalReviews),
    [additionalReviews],
  );
  const activeTabEntries = useMemo(() => {
    if (tab === "reviews") return [];
    return bySignupPriority([
      ...groups[tab].map((row) => ({
        id: row.id,
        submittedAt: row.submittedAt,
        priorityAt: row.priorityAt,
        content: (order: number) => (
          <RequestCard
            row={row}
            order={order}
            tutors={assignableTutors}
            tutorOptionLabel={tutorOptionLabel}
            matchingContext={readOnly ? undefined : matchingContextQuery}
            returnFocusFallback={queueFocusFallback}
            accountRole={accountRole}
          />
        ),
      })),
      ...additionalByTab[tab],
    ]);
  }, [
    tab,
    groups,
    additionalByTab,
    assignableTutors,
    tutorOptionLabel,
    readOnly,
    matchingContextQuery,
    queueFocusFallback,
    accountRole,
  ]);
  const retryBoardReads = () => {
    if (rows.error || rows.data === undefined) void rows.refetch?.();
    if (legacyReviews.error || legacyReviews.data === undefined)
      void legacyReviews.refetch?.();
    if (tutors.error || tutors.data === undefined) void tutors.refetch?.();
  };
  if (denied) {
    const deniedError = rows.error ?? legacyReviews.error ?? tutors.error;
    return (
      <StatePanel
        kind="denied"
        title={rootT("managementRecovery.denied", {
          section: rootT("admin.requests.title"),
        })}
        action={
          <Button
            size="compact"
            disabled={
              Boolean(rows.isFetching) ||
              Boolean(legacyReviews.isFetching) ||
              Boolean(tutors.isFetching)
            }
            onClick={retryBoardReads}
          >
            {ui("retry")}
          </Button>
        }
      >
        {deniedError
          ? formatClientError(deniedError, (key) => rootT(key))
          : undefined}
      </StatePanel>
    );
  }
  return (
    <RequestInvalidityHost>
      {targetMissing && (
        <InlineNotice tone="info">{t("noticeTargetMissing")}</InlineNotice>
      )}
      <section ref={boardRef} className="space-y-4">
        <DisclosureSection title={t("boardGuide")} lifetime="lazy">
          <p className="muted max-w-3xl text-sm">{t("boardHelp")}</p>
        </DisclosureSection>
        {rows.error && (
          <InlineNotice tone="error" announcement="alert">
            <p>{formatClientError(rows.error, (key) => rootT(key))}</p>
          </InlineNotice>
        )}
        {legacyReviews.error && (
          <InlineNotice tone="error" announcement="alert">
            <p>{formatClientError(legacyReviews.error, (key) => rootT(key))}</p>
          </InlineNotice>
        )}
        {/* Counts and priority remain feature-owned; shared tabs supply manual keyboard activation. */}
        <SectionTabs
          label={t("navigation")}
          items={REQUEST_TABS.map((value) => ({
            value,
            label: `${t(value)} ${counts[value]}`,
          }))}
          value={tab}
          onChange={chooseTab}
        >
          {/* The queue owns spacing between its filters and every results state. */}
          <div className="space-y-4">
            {tab !== "reviews" && (
              <RequestQueueFilter value={filter} onChange={setFilter} />
            )}
            <div className="space-y-4">
              {tab === "reviews" &&
                pendingAppeals.map((row) => (
                  <SignupAppealReview
                    key={row.id}
                    row={row}
                    returnFocusFallback={queueFocusFallback}
                  />
                ))}
              {rows.isLoading || additionalLoading ? (
                <p>{t("loading")}</p>
              ) : tab === "reviews" ? (
                <>
                  {groups.reviews.map(({ row, review, targetId }) => (
                    <div key={review.id} id={targetId} className="scroll-mt-6">
                      <ReviewCard
                        row={row}
                        review={review}
                        returnFocusFallback={queueFocusFallback}
                      />
                    </div>
                  ))}
                  {sortedAdditionalReviews.map((entry, index) => (
                    <div key={entry.id}>
                      {typeof entry.content === "function"
                        ? entry.content(index + 1)
                        : entry.content}
                    </div>
                  ))}
                </>
              ) : (
                activeTabEntries.map((entry, index) => (
                  <div key={entry.id}>
                    {typeof entry.content === "function"
                      ? entry.content(index + 1)
                      : entry.content}
                  </div>
                ))
              )}
              {tab === "processed" &&
                showLegacyProcessed &&
                legacyProcessed.map((r) => (
                  <article key={r.id} className="card space-y-2 p-5">
                    <h3 className="font-semibold">
                      {r.name} ·{" "}
                      {t(
                        r.kind === "STUDENT_ABORT"
                          ? "applyAbort"
                          : r.kind === "SUBJECT_DROP"
                            ? "applySubjectDrop"
                            : "scheduleReject",
                      )}
                    </h3>
                    <span className="badge-slate">
                      {t(`reviewState.${r.state}`)}
                    </span>
                    <p className="muted text-sm">{r.reason}</p>
                  </article>
                ))}
              {!rows.isLoading &&
                !additionalLoading &&
                !rows.error &&
                !legacyReviews.error &&
                (tab === "reviews"
                  ? !additionalReviews.length &&
                    !groups.reviews.length &&
                    !pendingAppeals.length
                  : !additionalByTab[tab].length && !groups[tab].length) &&
                !(
                  tab === "processed" &&
                  showLegacyProcessed &&
                  legacyProcessed.length
                ) && (
                  <p className="muted rounded-xl border border-dashed border-slate-200 p-8 text-center">
                    {t("emptySection")}
                  </p>
                )}
            </div>
          </div>
        </SectionTabs>
      </section>
    </RequestInvalidityHost>
  );
}
