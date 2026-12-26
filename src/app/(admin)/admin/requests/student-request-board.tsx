"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { useIdlePollInterval } from "~/app/_components/use-idle-poll";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import { RequestInvalidityHost } from "~/app/_components/request-invalidity";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { formatClientError } from "~/lib/client-error-message";
import {
  bySignupPriority,
  signupRequestGroup,
  type RequestTab,
} from "~/lib/signup-request-groups";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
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
  const rootT = useTranslations();
  const boardUtils = api.useUtils();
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
  const legacyReviews = api.studentWorkflow.legacyReviews.useQuery(undefined, {
    refetchInterval: boardPollInterval,
    refetchIntervalInBackground: false,
  });
  const legacyProcessed = (legacyReviews.data ?? []).filter(
    (r) => r.state !== "PENDING",
  );
  const pendingLegacy = (legacyReviews.data ?? []).filter(
    (r) => r.state === "PENDING",
  );
  const pendingLegacyIds = new Set(pendingLegacy.map((r) => r.legacyTuteeId));
  const groupedAdditional = additionalEntries.map((entry) => ({
    ...entry,
    ownReview: entry.group === "reviews",
    group: pendingLegacyIds.has(entry.sourceId ?? entry.id)
      ? ("reviews" as const)
      : entry.group === "reviews"
        ? entry.group
        : entry.invalid
          ? ("processed" as const)
          : entry.group,
  }));
  // Clearing a flag or closing the request can leave an old PENDING appeal in
  // history. Only an open, still-invalid request has an actionable appeal.
  const needsAppealReview = (row: Row) =>
    row.state === "OPEN" && row.isInvalid && row.appeal?.state === "PENDING";
  const rowGroup = (row: Row) =>
    signupRequestGroup(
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
  const queryDenied = useSessionAccessDenied(rows, tutors, legacyReviews);
  const denied = viewDenied || queryDenied;
  const pendingAppeals = (rows.data ?? []).filter(needsAppealReview);
  const verified = useSessionViewVerified();
  const arrivalSequence = useRef(0);
  const [arrival, setArrival] = useState<
    (NotificationRecordArrival & { group?: RequestTab }) | null
  >(null);
  const [targetMissing, setTargetMissing] = useState(false);
  const [tab, setTab, reconcileTab] = useSessionViewState({
    id: "requests.tab.v1",
    initialState: "matching",
    parse: viewEnum(["matching", "assigned", "reviews", "processed"]),
    scope: viewScope,
    enabled: !denied,
    // Static tab choices stay usable during reads; explicit notice reveal and
    // page-scroll restoration still wait for their complete authorized content.
  });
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
  const chooseTab = (next: RequestTab) => {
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
  const visibleRows = (rows.data ?? []).filter((row) =>
    matchesRequestQueueFilter(
      { invalid: row.isInvalid, unverified: !row.confirmedAt },
      filter,
    ),
  );
  const visibleAdditional = groupedAdditional.filter(
    (entry) =>
      // Pending decisions must remain reachable regardless of the queue filter.
      entry.group === "reviews" ||
      matchesRequestQueueFilter(
        { invalid: !!entry.invalid, unverified: !!entry.unverified },
        filter,
      ),
  );
  const groups = {
    matching: visibleRows.filter((r) => rowGroup(r) === "matching"),
    assigned: visibleRows.filter((r) => rowGroup(r) === "assigned"),
    reviews: [
      ...(rows.data ?? []).flatMap((row) =>
        row.reviews
          .filter((review) => review.state === "PENDING")
          .map((review, index) => ({
            row,
            review,
            targetId:
              index === 0 && !needsAppealReview(row)
                ? `request-survey-${row.id}`
                : undefined,
          })),
      ),
      ...pendingLegacy.map((review, index) => ({
        row: { name: review.name },
        review,
        targetId:
          !groupedAdditional.some(
            (entry) =>
              entry.ownReview &&
              (entry.sourceId ?? entry.id) === review.legacyTuteeId,
          ) &&
          review.legacyTuteeId &&
          pendingLegacy.findIndex(
            (entry) => entry.legacyTuteeId === review.legacyTuteeId,
          ) === index
            ? `request-signup-${review.legacyTuteeId}`
            : undefined,
      })),
    ],
    processed: visibleRows.filter((r) => rowGroup(r) === "processed"),
  };
  const additionalReviews = visibleAdditional.filter(
    (entry) =>
      entry.group === "reviews" &&
      (entry.ownReview || !pendingLegacyIds.has(entry.sourceId ?? entry.id)),
  );
  const counts = {
    matching:
      groups.matching.length +
      visibleAdditional.filter((entry) => entry.group === "matching").length,
    assigned:
      groups.assigned.length +
      visibleAdditional.filter((entry) => entry.group === "assigned").length,
    reviews:
      groups.reviews.length + pendingAppeals.length + additionalReviews.length,
    processed:
      groups.processed.length +
      visibleAdditional.filter((entry) => entry.group === "processed").length +
      (showLegacyProcessed ? legacyProcessed.length : 0),
  };
  if (denied) {
    const deniedError = rows.error ?? legacyReviews.error ?? tutors.error;
    return (
      <StatePanel
        kind="denied"
        title={rootT("managementRecovery.denied", {
          section: rootT("admin.requests.title"),
        })}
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
      <section className="space-y-4">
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
          items={(
            ["matching", "assigned", "reviews", "processed"] as const
          ).map((value) => ({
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
                  <SignupAppealReview key={row.id} row={row} />
                ))}
              {rows.isLoading || additionalLoading ? (
                <p>{t("loading")}</p>
              ) : tab === "reviews" ? (
                <>
                  {groups.reviews.map(({ row, review, targetId }) => (
                    <div key={review.id} id={targetId} className="scroll-mt-6">
                      <ReviewCard row={row} review={review} />
                    </div>
                  ))}
                  {bySignupPriority(additionalReviews).map((entry, index) => (
                    <div key={entry.id}>
                      {typeof entry.content === "function"
                        ? entry.content(index + 1)
                        : entry.content}
                    </div>
                  ))}
                </>
              ) : (
                bySignupPriority([
                  ...groups[tab].map((row) => ({
                    id: row.id,
                    submittedAt: row.submittedAt,
                    priorityAt: row.priorityAt,
                    content: (order: number) => (
                      <RequestCard
                        row={row}
                        order={order}
                        tutors={(tutors.data ?? []).filter(isAssignableTutor)}
                      />
                    ),
                  })),
                  ...visibleAdditional.filter((entry) => entry.group === tab),
                ]).map((entry, index) => (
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
                !visibleAdditional.some((entry) => entry.group === tab) &&
                !groups[tab].length &&
                !(tab === "reviews" && pendingAppeals.length) &&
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
