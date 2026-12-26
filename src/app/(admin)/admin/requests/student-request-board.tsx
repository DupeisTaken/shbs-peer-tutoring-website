"use client";
import { Button } from "~/app/_components/ui/button";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { useIdlePollInterval } from "~/app/_components/use-idle-poll";
import { WorkloadAssignmentConfirmation } from "~/app/_components/assignment-workload";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import {
  QualifiedTutorSelect,
  type AssignmentMatchingContext,
} from "~/app/_components/qualified-tutor-select";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useReadOnly } from "~/app/_components/read-only";
import { SignupSourceBadge } from "~/app/_components/signup-source-badge";
import {
  DisclosureIcon,
  FlagIcon,
  MailIcon,
  PencilIcon,
  UserIcon,
  WarningIcon,
} from "~/app/_components/icons";
import {
  ActionMenu,
  type ActionMenuItem,
} from "~/app/_components/ui/action-menu";
import { RequestContactTrigger } from "~/app/_components/request-contact-dialog";
import { RequestAccountDialog } from "~/app/_components/request-account-dialog";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";
import { useStudentRequestInvalidity } from "~/app/_components/request-invalidity-controls";
import {
  InvalidityBadge,
  InvalidityNotice,
  RequestInvalidityHost,
} from "~/app/_components/request-invalidity";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "~/app/_components/ui/dynamic-boundary";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { useFormatter, useTranslations } from "next-intl";
import {
  bySignupPriority,
  signupRequestGroup,
  signupSourceLabel,
  type RequestTab,
} from "~/lib/signup-request-groups";
import {
  SUBJECT_DROP_COOLDOWN_DAYS,
  canReopenSubjectDrop,
} from "~/lib/subject-drop";
import {
  parseServerNowMs,
  useServerBoundaryClock,
} from "~/app/_components/use-server-clock";
import { api, type RouterOutputs } from "~/trpc/react";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";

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
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import {
  RequestQueueFilter,
  REQUEST_QUEUE_FILTER_VALUES,
  matchesRequestQueueFilter,
  type RequestQueueFilterValue,
} from "./request-queue-filter";

type Row = RouterOutputs["studentWorkflow"]["adminRequests"][number];
type Tutor = {
  id: string;
  englishName: string;
  user?: { username: string | null } | null;
};
type AssignmentEntry =
  | { kind: "assigned"; pairing: Row["pairings"][number] }
  | {
      kind: "dropped";
      subject: Row["subjects"][number];
      drop: NonNullable<Row["droppedSubjects"]>[number];
    }
  | { kind: "subject"; subject: Row["subjects"][number]; assigned: boolean };
const REQUEST_TABS = ["matching", "assigned", "reviews", "processed"] as const;
const parseRequestTabParam = viewEnum(REQUEST_TABS);

function requestBoardViewFromSearch(search: string): RequestTab | null {
  const raw = new URLSearchParams(search).get("view");
  return raw ? (parseRequestTabParam(raw) ?? null) : null;
}

const createSignupEditorForm = () =>
  dynamic(
    () =>
      import("~/app/_components/student-signup-editor").then(
        (module) => module.SignupEditorForm,
      ),
    { loading: (props) => <DynamicLoadingStatus {...props} /> },
  );
const InitialSignupEditorForm = createSignupEditorForm();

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

/** Review captures the complete write when opened. Background list reads cannot
 * adopt a new expected version, and refresh recovery contains only queries. */
function SignupReviewAction({
  label,
  reviewTitle = label,
  action,
  target,
  description,
  makeIntent,
  refresh,
  requireReason = false,
  wrapLabel = false,
  onAttention,
  returnFocusFallback,
}: {
  label: string;
  /** Keep the full assignment context in review without repeating it on the row button. */
  reviewTitle?: string;
  action: "SIGNUP_UNASSIGN" | "SIGNUP_APPEAL";
  target: string;
  description: string;
  makeIntent: (
    clientKey: string,
  ) => (signedTicket: string, reason?: string) => Promise<unknown>;
  refresh: () => Promise<unknown>;
  requireReason?: boolean;
  wrapLabel?: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupEditing");
  const locale = useSafeLocale();
  const reasonId = useId();
  const [reason, setReason] = useState("");
  const [intent, setIntent] = useState<{
    commit: (ticket: string, reason?: string) => Promise<unknown>;
    target: string;
    action: "SIGNUP_UNASSIGN" | "SIGNUP_APPEAL";
  } | null>(null);
  const [working, setWorking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const admitted = useRef(false);
  useEffect(() => {
    if (needsRefresh || approvalId || error) onAttention?.();
  }, [needsRefresh, approvalId, error, onAttention]);
  const recover = async () => {
    if (admitted.current) return;
    admitted.current = true;
    setWorking(true);
    try {
      await refresh();
      setNeedsRefresh(false);
      setError(undefined);
    } catch {
      setNeedsRefresh(true);
      setError(t("refreshFailed"));
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const commit = async (ticket: string) => {
    const trimmedReason = requireReason ? reason.trim() : undefined;
    if (
      admitted.current ||
      accepted ||
      !intent ||
      (requireReason && !trimmedReason)
    )
      return;
    admitted.current = true;
    setWorking(true);
    setError(undefined);
    try {
      await intent.commit(ticket, trimmedReason);
      setAccepted(true);
      setIntent(null);
      setReason("");
      try {
        await refresh();
      } catch {
        setNeedsRefresh(true);
        setError(t("refreshFailed"));
      }
    } catch (failure) {
      const queued = queuedApprovalId(failure);
      if (queued) {
        setApprovalId(queued);
        setAccepted(true);
        setIntent(null);
      } else {
        setError(failure instanceof Error ? failure.message : t("saveFailed"));
        // Failed writes release the timed admission guard even when React batches
        // an identical error; accepted/queued writes never pass through this path.
        throw failure;
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  return (
    <div className={`space-y-2 ${wrapLabel ? "max-w-full min-w-0" : ""}`}>
      <Button
        variant="secondary"
        size="compact"
        className={
          wrapLabel
            ? "max-w-full break-words whitespace-normal lg:min-w-0 lg:whitespace-normal"
            : undefined
        }
        disabled={working || accepted}
        onClick={() => {
          setError(undefined);
          setReason("");
          const captured = makeIntent(crypto.randomUUID());
          setIntent({ commit: captured, target, action });
        }}
      >
        {label}
      </Button>
      {intent && (
        <TimedActionDialog
          action={intent.action}
          target={intent.target}
          title={reviewTitle}
          message={description}
          busy={working}
          error={error}
          canConfirm={!requireReason || reason.trim().length > 0}
          returnFocusFallback={returnFocusFallback}
          onCancel={() => {
            if (!admitted.current) {
              setIntent(null);
              setReason("");
            }
          }}
          onConfirm={commit}
        >
          {requireReason && (
            <div className="space-y-1">
              <label htmlFor={reasonId} className="label">
                {t("managedReasonLabel")}
                <FieldRequirement state="required" />
              </label>
              <textarea
                id={reasonId}
                className="input min-h-24 w-full"
                rows={3}
                required
                maxLength={1000}
                placeholder={t("managedReasonPlaceholder")}
                value={reason}
                disabled={working}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          )}
        </TimedActionDialog>
      )}
      {needsRefresh && (
        <InlineNotice
          tone="success"
          action={
            <Button disabled={working} onClick={() => void recover()}>
              {t("retryRefresh")}
            </Button>
          }
        >
          {t("savedRefresh")}
        </InlineNotice>
      )}
      {approvalId && (
        <Link
          className="link inline-flex min-h-11 items-center lg:min-h-8"
          href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
        >
          {t("queued")}
        </Link>
      )}
      {error && !intent && (
        <p role="alert" className="text-sm text-red-700">
          {localizeAccountErrorOrFallback(error, locale, t("saveFailed"))}
        </p>
      )}
    </div>
  );
}

export function SignupAssignmentRelease({
  row,
  pairing,
  proposal,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  pairing: Row["pairings"][number];
  proposal: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupAppeal");
  const utils = api.useUtils();
  const mutation = api.studentWorkflow.headUnassign.useMutation();
  return (
    <SignupReviewAction
      label={t(proposal ? "proposeUnassign" : "unassign")}
      reviewTitle={`${t(proposal ? "proposeUnassign" : "unassign")} · ${pairing.subject}`}
      wrapLabel
      onAttention={onAttention}
      returnFocusFallback={returnFocusFallback}
      action="SIGNUP_UNASSIGN"
      target={`${row.id}:${pairing.id}`}
      description={t("unassignConsequences")}
      requireReason
      makeIntent={(clientKey) => {
        const input = {
          id: row.id,
          pairingId: pairing.id,
          expectedVersion: row.currentVersion,
          clientKey,
        };
        return (signedTicket, reason) =>
          mutation.mutateAsync({ ...input, signedTicket, reason });
      }}
      refresh={() =>
        settleRefreshes([
          () => invalidateAndReport(utils.studentWorkflow.adminRequests),
          () => invalidateAndReport(utils.admin.tutees),
          () => invalidateAndReport(utils.admin.pairings),
          () => invalidateWorkloads(utils, true),
          ...(utils.admin.navQueueCounts
            ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
            : []),
          ...(utils.admin.activitySummary
            ? [() => invalidateAndReport(utils.admin.activitySummary)]
            : []),
        ])
      }
    />
  );
}

export function SignupAppealReview({
  row,
  returnFocusFallback,
}: {
  row: Row;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupAppeal");
  const utils = api.useUtils();
  const readOnly = useReadOnly();
  const account = api.account.me.useQuery().data;
  const mutation = api.studentWorkflow.resolveSignupAppeal.useMutation();
  const canReview =
    !readOnly &&
    !!account &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(account.role);
  return (
    <article
      id={`request-survey-${row.id}`}
      className="card scroll-mt-6 space-y-4 p-5"
    >
      <h3 className="font-semibold">
        <ParticipantName name={row.name} username={row.username} /> ·{" "}
        {t("staffTitle")}
      </h3>
      <p className="text-sm break-words whitespace-pre-wrap">
        {row.appeal?.reason}
      </p>
      {canReview && row.appeal && (
        <div className="flex flex-wrap gap-2">
          {[true, false].map((approve) => (
            <SignupReviewAction
              key={String(approve)}
              label={t(approve ? "approve" : "reject")}
              action="SIGNUP_APPEAL"
              target={`${row.appeal!.id}:${approve}`}
              description={t(
                approve ? "approveConsequences" : "rejectConsequences",
              )}
              returnFocusFallback={returnFocusFallback}
              makeIntent={(clientKey) => {
                const input = {
                  id: row.appeal!.id,
                  approve,
                  expectedInvalidityVersion: row.invalidityVersion,
                  clientKey,
                };
                return (signedTicket) =>
                  mutation.mutateAsync({ ...input, signedTicket });
              }}
              refresh={() =>
                settleRefreshes([
                  () =>
                    invalidateAndReport(utils.studentWorkflow.adminRequests),
                  () => invalidateAndReport(utils.admin.tutees),
                  () => invalidateAndReport(utils.admin.pairings),
                  ...(utils.admin.navQueueCounts
                    ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
                    : []),
                  ...(utils.admin.activitySummary
                    ? [() => invalidateAndReport(utils.admin.activitySummary)]
                    : []),
                ])
              }
            />
          ))}
        </div>
      )}
    </article>
  );
}
export type AdditionalRequestEntry = {
  id: string;
  /** Original source identity can differ from the list's presentation key. */
  sourceId?: string;
  submittedAt: Date;
  group: RequestTab;
  /** The board supplies the ordinal after merging, filtering and priority sorting. */
  content: ReactNode | ((order: number) => ReactNode);
  invalid?: boolean;
  unverified?: boolean;
};
type StudentRequestBoardProps = {
  additionalEntries?: AdditionalRequestEntry[];
  additionalLoading?: boolean;
  viewScope?: string;
  viewScopeLoading?: boolean;
  viewDenied?: boolean;
};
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
  const allText = useTranslations();
  const locale = useSafeLocale();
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
  const names = useTranslations("participantNames");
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
        reviews:
          reviewItems.length + appealsList.length + addReviews.length,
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
    const deniedErr = rows.error ?? legacyReviews.error ?? tutors.error;
    return (
      <StatePanel
        kind="denied"
        title={localizeAccountErrorOrFallback(
          deniedErr?.message,
          locale,
          deniedErr ? formatClientError(deniedErr, allText) : ui("loadFailed"),
        )}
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
      />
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
          <p role="alert" className="text-red-700">
            {localizeAccountErrorOrFallback(
              rows.error.message,
              locale,
              formatClientError(rows.error, allText),
            )}
          </p>
        )}
        {legacyReviews.error && (
          <p role="alert" className="text-red-700">
            {localizeAccountErrorOrFallback(
              legacyReviews.error.message,
              locale,
              formatClientError(legacyReviews.error, allText),
            )}
          </p>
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
type ResendFeedback =
  { kind: "sent" | "failed" } | { kind: "error"; message: string };

/** Staff-only header menu for self-service signup requests. Mounted strictly
 * when `!readOnly` so observer views never construct private mutation hooks. */
function SurveyStaffActionMenu({
  row,
  displayName,
  management,
  coordinator,
  onOpenAccount,
  onEditAnswers,
  onResendFeedback,
}: {
  row: Row;
  displayName: string;
  management: boolean;
  coordinator: boolean;
  onOpenAccount: () => void;
  onEditAnswers: () => void;
  onResendFeedback: (feedback: ResendFeedback | null) => void;
}) {
  const requests = useTranslations("admin.requests");
  const editing = useTranslations("signupEditing");
  const utils = api.useUtils();
  const resend = api.studentWorkflow.resend.useMutation({
    onMutate: () => onResendFeedback(null),
    onSuccess: (data) => {
      onResendFeedback({ kind: data.emailSent ? "sent" : "failed" });
      void utils.studentWorkflow.adminRequests.invalidate();
    },
    onError: (error) =>
      onResendFeedback({ kind: "error", message: error.message }),
  });
  const invalidityAction = useStudentRequestInvalidity({
    record: row,
    name: displayName,
    canFlag: row.state === "OPEN" || row.isInvalid,
    coordinator,
  });

  const menuItems: ActionMenuItem[] = [
    {
      id: "view-account",
      label: requests("viewAccount"),
      icon: <UserIcon className="h-3.5 w-3.5" />,
      opensDialog: true,
      onSelect: onOpenAccount,
    },
    ...(row.state === "OPEN" && !row.confirmedAt
      ? [
          {
            id: "resend-setup",
            label: requests("resendSetupLink"),
            icon: <MailIcon className="h-3.5 w-3.5" />,
            disabled: resend.isPending || row.isInvalid,
            onSelect: () => resend.mutate({ id: row.id }),
          },
        ]
      : []),
    ...(management
      ? [
          {
            id: "edit-answers",
            label: editing("edit"),
            icon: <PencilIcon className="h-3.5 w-3.5" />,
            opensDialog: true,
            onSelect: onEditAnswers,
          },
        ]
      : []),
    ...(invalidityAction
      ? [
          {
            id: "flag-invalid",
            label: invalidityAction.label,
            icon: <FlagIcon className="h-3.5 w-3.5" />,
            separatorBefore: true,
            opensDialog: true,
            onSelect: invalidityAction.open,
          },
        ]
      : []),
  ];

  return (
    <ActionMenu
      label={requests("actions")}
      ariaLabel={`${requests("actions")}: ${displayName}`}
      items={menuItems}
    />
  );
}

const RequestCard = memo(function RequestCard({
  row,
  tutors,
  tutorOptionLabel,
  order,
  matchingContext,
  returnFocusFallback,
  accountRole,
}: {
  row: Row;
  tutors: Tutor[];
  tutorOptionLabel: (id: string) => string;
  order: number;
  matchingContext?: AssignmentMatchingContext;
  returnFocusFallback?: () => HTMLElement | null;
  accountRole: string | undefined;
}) {
  const format = useFormatter();
  const locale = useSafeLocale();
  const t = useTranslations("workflow");
  const requests = useTranslations("admin.requests");
  const editing = useTranslations("signupEditing");
  const survey = useTranslations("survey");
  const appeals = useTranslations("signupAppeal");
  const names = useTranslations("participantNames");
  const errorRecovery = useTranslations("errorRecovery");
  const displayName = participantNameLabel(
    row.name,
    row.username,
    names("unnamed"),
  );
  const readOnly = useReadOnly();
  const missingPhone =
    !readOnly &&
    !row.phone?.trim() &&
    Boolean(
      row.contactMissingPhone ??
      contactPreferenceMissingPhone(row.contact, row.phone),
    );
  const [editRiskOpen, setEditRiskOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [resendFeedback, setResendFeedback] = useState<ResendFeedback | null>(
    null,
  );
  const detailsId = useId();
  const choicesId = useId();
  const droppedSubjects = useMemo(
    () => row.droppedSubjects ?? [],
    [row.droppedSubjects],
  );
  const dropBoundaries = useMemo(
    () =>
      droppedSubjects.flatMap((drop) => {
        if (!drop.reopenEligibleAt) return [];
        const ms = new Date(drop.reopenEligibleAt).getTime();
        return Number.isFinite(ms) ? [ms] : [];
      }),
    [droppedSubjects],
  );
  const clockNowMs = useServerBoundaryClock(
    parseServerNowMs(row.serverNow),
    dropBoundaries,
  );
  const effectiveNow = useMemo(
    () => (clockNowMs === undefined ? undefined : new Date(clockNowMs)),
    [clockNowMs],
  );
  const activeSubjects = row.subjects.filter(
    (subject) =>
      !droppedSubjects.some(
        (drop) =>
          drop.subjectId === subject.id || drop.subjectName === subject.name,
      ),
  );
  const fulfilled =
    row.state === "OPEN" &&
    activeSubjects.length > 0 &&
    activeSubjects.every((subject) =>
      row.pairings.some((pairing) => pairing.subject === subject.name),
    );
  const [collapsed, setCollapsed] = useState(fulfilled);
  const [previousFulfilled, setPreviousFulfilled] = useState(fulfilled);
  // Close only on the fulfillment transition; reopening survives background reads.
  if (previousFulfilled !== fulfilled) {
    setPreviousFulfilled(fulfilled);
    if (fulfilled) setCollapsed(true);
  }
  // Fresh write feedback must remain discoverable even after automatic collapse.
  const revealDetails = useCallback(() => setCollapsed(false), []);
  const management =
    !!accountRole && ["HEAD", "ADMIN", "COORDINATOR"].includes(accountRole);
  const statusSummary = [
    survey(row.confirmedAt ? "requestConfirmed" : "requestIncomplete"),
    row.isInvalid ? requests("statusInvalid") : null,
    row.state !== "OPEN"
      ? row.state === "INVALID_REJECTED"
        ? appeals("rejectedTitle")
        : t(`state.${row.state}`)
      : null,
    row.editedAt ? t("edited") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // Subject controllers survive assignment arrival; pairing controllers survive
  // edited choices regrouping. Keep both in one flat keyed list so neither an
  // admitted review nor an accepted write's delivery/recovery state is discarded.
  const assignmentEntries: AssignmentEntry[] =
    row.subjects.flatMap<AssignmentEntry>((subject) => {
      const pairings = row.pairings.filter(
        (pairing) => pairing.subject === subject.name,
      );
      const drop = droppedSubjects.find(
        (entry) =>
          entry.subjectId === subject.id || entry.subjectName === subject.name,
      );
      if (drop && pairings.length === 0) {
        return [{ kind: "dropped", subject, drop }];
      }
      return [
        { kind: "subject", subject, assigned: pairings.length > 0 },
        ...pairings.map((pairing) => ({ kind: "assigned" as const, pairing })),
      ];
    });
  assignmentEntries.push(
    ...row.pairings
      .filter(
        (pairing) =>
          !row.subjects.some((subject) => subject.name === pairing.subject),
      )
      .map((pairing) => ({ kind: "assigned" as const, pairing })),
  );
  return (
    <article
      id={`request-survey-${row.id}`}
      className={`card scroll-mt-6 overflow-hidden ${fulfilled ? "bg-slate-50/70" : ""}`}
    >
      <header className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 md:flex-row md:items-center md:justify-between md:gap-4 lg:py-4">
        <div className="min-w-0 flex-1">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-1">
            <Button
              variant="ghost"
              size="compact"
              className="-ms-2.5 shrink-0 px-0 lg:-ms-2 lg:min-h-8 lg:min-w-8 [&>span]:text-slate-600"
              aria-expanded={!collapsed}
              aria-controls={`${detailsId} ${choicesId}`}
              aria-label={requests(collapsed ? "expand" : "collapse")}
              onClick={() => setCollapsed((current) => !current)}
            >
              <DisclosureIcon open={!collapsed} />
            </Button>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 pt-2.5 pb-0.5 lg:min-h-8 lg:py-0">
              <span className="text-sm font-semibold text-slate-600 tabular-nums">
                #{order}
              </span>
              <h3 className="text-[15px] leading-snug font-semibold break-words text-slate-900">
                <ParticipantName name={row.name} username={row.username} />
              </h3>
              {row.gradeLevel && (
                <span className="text-sm font-normal text-slate-600">
                  · {requests("grade", { grade: row.gradeLevel })}
                </span>
              )}
              {fulfilled && (
                <span className="badge-green text-green-800">
                  {requests("fulfilled")}
                </span>
              )}
              {/* confirmedAt records final account review, not intermediate mailbox proof. */}
              <span className={row.confirmedAt ? "badge-green" : "badge-amber"}>
                {survey(
                  row.confirmedAt ? "requestConfirmed" : "requestIncomplete",
                )}
              </span>
              {row.isInvalid && <InvalidityBadge />}
              {row.priorityAt && (
                <span className="badge-amber">{t("priorityResetBadge")}</span>
              )}
              <SignupSourceBadge source="SELF_SERVICE" />
              {row.state !== "OPEN" && (
                <span className="badge-slate">
                  {row.state === "INVALID_REJECTED"
                    ? appeals("rejectedTitle")
                    : t(`state.${row.state}`)}
                </span>
              )}
              {row.editedAt && (
                <span className="badge-slate">{t("edited")}</span>
              )}
            </div>
          </div>
          <div
            id={detailsId}
            hidden={collapsed}
            className="mt-1.5 space-y-1 md:ps-[38px] lg:mt-1 lg:ps-7"
          >
            {row.priorityAt && (
              <p className="text-xs font-medium text-amber-800">
                {t("priorityReset", {
                  time: format.dateTime(new Date(row.priorityAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
            )}
            <p className="text-xs text-slate-600">
              {t("priority", {
                time: format.dateTime(new Date(row.submittedAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
            {missingPhone && (
              <p className="flex items-start gap-1.5 text-xs font-medium text-amber-800">
                <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700" />
                <span>{requests("missingPhoneHint")}</span>
              </p>
            )}
            {!row.confirmedAt && row.state === "OPEN" && !row.isInvalid && (
              <p className="pt-0.5 text-sm text-slate-600">
                {survey("incompleteHelp")}
              </p>
            )}
            {row.slots.length > 0 && (
              <div className="pt-1.5">
                <p className="mb-1 text-xs font-medium text-slate-600">
                  {t("availability")}
                </p>
                <AvailabilitySummary slots={row.slots} density="compact" />
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-0.5 md:shrink-0 md:justify-end md:pt-0">
          <RequestContactTrigger
            name={displayName}
            phone={row.phone}
            contact={row.contact}
            contactMissingPhone={row.contactMissingPhone}
            email={row.email}
            slots={row.slots}
            readOnly={readOnly}
            subjects={row.subjects.map((subject) => subject.name)}
            gradeLevel={row.gradeLevel}
            sourceLabel={t(signupSourceLabel("SELF_SERVICE"))}
            submittedAt={row.submittedAt}
            editedAt={row.editedAt}
            priorityAt={row.priorityAt}
            statusSummary={statusSummary}
            onViewAccount={readOnly ? undefined : () => setAccountOpen(true)}
            onEditAnswers={
              management && !readOnly ? () => setEditRiskOpen(true) : undefined
            }
          />
          {!readOnly && (
            <SurveyStaffActionMenu
              row={row}
              displayName={displayName}
              management={management}
              coordinator={accountRole === "COORDINATOR"}
              onOpenAccount={() => setAccountOpen(true)}
              onEditAnswers={() => setEditRiskOpen(true)}
              onResendFeedback={setResendFeedback}
            />
          )}
        </div>
      </header>
      {!readOnly &&
        row.state === "OPEN" &&
        !row.confirmedAt &&
        resendFeedback &&
        resendFeedback.kind !== "error" && (
          <p
            role="status"
            className="px-4 pb-4 text-sm text-slate-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {t(resendFeedback.kind === "sent" ? "resendSent" : "resendFailed")}
          </p>
        )}
      {!readOnly &&
        row.state === "OPEN" &&
        !row.confirmedAt &&
        resendFeedback?.kind === "error" && (
          <p
            role="alert"
            className="px-4 pb-4 text-sm text-red-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {localizeAccountErrorOrFallback(
              resendFeedback.message,
              locale,
              errorRecovery("generic"),
            )}
          </p>
        )}
      {row.isInvalid && (
        <div className="px-4 pb-4 sm:px-5 lg:ps-12 lg:pe-5">
          <InvalidityNotice />
        </div>
      )}
      {accountOpen && !readOnly && (
        <RequestAccountDialog
          name={displayName}
          surveyId={row.id}
          tuteeId={row.tuteeId ?? undefined}
          onClose={() => setAccountOpen(false)}
        />
      )}
      {editRiskOpen && (
        <CreationRiskDialog
          kind="signupEdit"
          onCancel={() => setEditRiskOpen(false)}
          onContinue={() => {
            setEditRiskOpen(false);
            setEditorOpen(true);
          }}
        />
      )}
      {editorOpen && (
        <ProfileDialog
          title={editing("headEdit")}
          size="wide"
          tone="warning"
          onClose={() => setEditorOpen(false)}
        >
          <DynamicChunkBoundary
            initialLoader={InitialSignupEditorForm}
            createLoader={createSignupEditorForm}
            render={(LoadedSignupEditorForm) => (
              <LoadedSignupEditorForm
                key={`managed:${row.id}`}
                requestId={row.id}
                managed
              />
            )}
          />
        </ProfileDialog>
      )}
      {/* Hiding mounted details preserves drafts, admitted reviews and read recovery. */}
      <div id={choicesId} hidden={collapsed}>
        {!row.confirmedAt && row.verificationDueAt && row.state === "OPEN" && (
          <div className="px-4 pb-4 sm:px-5 lg:ps-12 lg:pe-5">
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              {t("deadline", {
                time: format.dateTime(new Date(row.verificationDueAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
          </div>
        )}
        <div className="px-4 sm:px-5">
          <div className="border-t border-slate-200/80 py-4 lg:ps-7">
            {row.state === "OPEN" ? (
              <div className="divide-y divide-slate-200/75">
                {assignmentEntries.map((entry) =>
                  entry.kind === "subject" ? (
                    <Assignment
                      key={`subject:${entry.subject.id}`}
                      row={row}
                      subject={entry.subject}
                      tutors={tutors}
                      tutorOptionLabel={tutorOptionLabel}
                      assigned={entry.assigned}
                      matchingContext={matchingContext}
                      onAttention={revealDetails}
                      returnFocusFallback={returnFocusFallback}
                    />
                  ) : entry.kind === "dropped" ? (
                    (() => {
                      const cooldownEnded = canReopenSubjectDrop(
                        {
                          kind: "SUBJECT_DROP",
                          state: "APPROVED",
                          subjectId: entry.drop.subjectId,
                          reopenEligibleAt: entry.drop.reopenEligibleAt,
                          reopenedAt: null,
                        },
                        effectiveNow,
                      );
                      return (
                        <div
                          key={`dropped:${entry.subject.id}`}
                          role="group"
                          aria-label={entry.subject.name}
                          className="grid min-w-0 items-center gap-x-5 gap-y-2 py-3.5 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
                        >
                          <span className="max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900">
                            {entry.subject.name}
                          </span>
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="badge-slate">
                              {t("subjectDroppedBadge")}
                            </span>
                            {cooldownEnded ? (
                              <span className="muted text-xs">
                                {t("subjectDropCooldownEnded")}
                              </span>
                            ) : (
                              entry.drop.reopenEligibleAt && (
                                <span className="muted text-xs">
                                  {t("subjectDropLockedUntil", {
                                    date: format.dateTime(
                                      new Date(entry.drop.reopenEligibleAt),
                                      {
                                        dateStyle: "medium",
                                        timeStyle: "short",
                                      },
                                    ),
                                  })}
                                </span>
                              )
                            )}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <AssignedSubject
                      key={`pairing:${entry.pairing.id}`}
                      row={row}
                      pairing={entry.pairing}
                      canRelease={management && !readOnly}
                      proposal={
                        !["HEAD", "ADMIN"].includes(accountRole ?? "")
                      }
                      onAttention={revealDetails}
                      returnFocusFallback={returnFocusFallback}
                    />
                  ),
                )}
              </div>
            ) : (
              <p className="muted text-sm">
                {row.state === "INVALID_REJECTED"
                  ? appeals("rejected")
                  : t(row.state === "ABORTED" ? "abortFinal" : "closedFinal")}
              </p>
            )}
            {row.reviews.some((r) => r.state !== "PENDING") && (
              <details className="mt-4 border-t border-slate-100 pt-3 text-sm">
                <summary className="min-h-11 cursor-pointer py-3 text-slate-600 lg:min-h-0 lg:py-0">
                  {t("reviewHistory")}
                </summary>
                <ul className="mt-3 space-y-2">
                  {row.reviews
                    .filter((r) => r.state !== "PENDING")
                    .map((r) => (
                      <li key={r.id}>
                        {t(
                          r.kind === "STUDENT_ABORT"
                            ? "applyAbort"
                            : r.kind === "SUBJECT_DROP"
                              ? "applySubjectDrop"
                              : "scheduleReject",
                        )}
                        {r.kind === "SUBJECT_DROP" && r.subjectName
                          ? ` (${r.subjectName})`
                          : ""}{" "}
                        · {t(`reviewState.${r.state}`)}
                        <p className="muted">{r.reason}</p>
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      </div>
    </article>
  );
});
/** Assignment evidence and its existing review stay together, one row per pairing. */
function AssignedSubject({
  row,
  pairing,
  canRelease,
  proposal,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  pairing: Row["pairings"][number];
  canRelease: boolean;
  proposal: boolean;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  return (
    <div
      role="group"
      aria-label={pairing.subject}
      className="grid min-w-0 items-center gap-x-5 gap-y-2 py-3.5 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
    >
      {/* Long words must wrap inside the subject track, never over its controls. */}
      <span className="max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900">
        {pairing.subject}
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="badge-green">
          <ParticipantName
            name={pairing.tutor.englishName}
            username={pairing.tutor.user?.username}
          />
        </span>
        {canRelease && (
          <SignupAssignmentRelease
            row={row}
            pairing={pairing}
            proposal={proposal}
            onAttention={onAttention}
            returnFocusFallback={returnFocusFallback}
          />
        )}
      </div>
    </div>
  );
}

function Assignment({
  row,
  subject,
  tutors,
  tutorOptionLabel,
  assigned,
  matchingContext,
  onAttention,
  returnFocusFallback,
}: {
  row: Row;
  subject: { id: string; name: string };
  tutors: Tutor[];
  tutorOptionLabel: (id: string) => string;
  assigned: boolean;
  matchingContext?: AssignmentMatchingContext;
  onAttention?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("workflow");
  const editing = useTranslations("signupEditing");
  const names = useTranslations("participantNames");
  const validationText = useTranslations("formValidation");
  const tutorErrorId = useId();
  const {
    containerRef: assignContainerRef,
    attempted: assignAttempted,
    markAttempted: markAssignAttempted,
    resetValidation: resetAssignValidation,
  } = useFormValidation<HTMLDivElement>();
  const tuteeSlotIds = useMemo(() => row.slots.map((slot) => slot.id), [row.slots]);
  const utils = api.useUtils();
  const [tutorId, setTutorId] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const reviewSequence = useRef(0);
  const activeReview = useRef<number | null>(null);
  const [consequenceTicket, setConsequenceTicket] = useState<string | null>(
    null,
  );
  const readOnly = useReadOnly();
  const assign = api.studentWorkflow.assign.useMutation();
  const allowed = !readOnly && !row.isInvalid;
  const canWrite = useRef(allowed);
  const [previousAllowed, setPreviousAllowed] = useState(allowed);
  const activeTicket = useRef<string | null>(null);
  const admitted = useRef(false);
  const accepted = useRef(false);
  const [working, setWorking] = useState(false);
  const assignBusy = working || Boolean(assign.isPending);
  const [emailFailed, setEmailFailed] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const assignmentError = assign.error?.message;
  useEffect(() => {
    if (needsRefresh || emailFailed || approvalId || assignmentError)
      onAttention?.();
  }, [
    needsRefresh,
    emailFailed,
    approvalId,
    assignmentError,
    assigned,
    onAttention,
  ]);
  const refresh = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.studentWorkflow.adminRequests),
      () => invalidateAndReport(utils.admin.tutees),
      () => invalidateAndReport(utils.admin.pairings),
      () => invalidateWorkloads(utils, true),
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);
  if (previousAllowed !== allowed) {
    setPreviousAllowed(allowed);
    if (!allowed) {
      // Unsubmitted proof is revoked without discarding accepted-write recovery.
      setOpen(null);
      setConsequenceTicket(null);
    }
  }
  useEffect(() => {
    canWrite.current = allowed;
    if (!allowed) {
      activeReview.current = null;
      activeTicket.current = null;
    }
  }, [allowed]);
  const recover = async () => {
    if (admitted.current) return;
    admitted.current = true;
    setWorking(true);
    try {
      await refresh();
      setNeedsRefresh(false);
    } catch {
      setNeedsRefresh(true);
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const commit = async (overrideTicket?: string) => {
    if (
      !canWrite.current ||
      admitted.current ||
      accepted.current ||
      !consequenceTicket ||
      activeTicket.current !== consequenceTicket
    )
      return;
    admitted.current = true;
    setWorking(true);
    try {
      try {
        const result = await assign.mutateAsync({
          id: row.id,
          subjectId: subject.id,
          tutorId,
          ticket: consequenceTicket,
          overrideTicket,
        });
        setEmailFailed(!result.emailSent);
      } catch (failure) {
        const queued = queuedApprovalId(failure);
        if (!queued) throw failure;
        assign.reset();
        setApprovalId(queued);
      }
      // Acceptance closes the write lifecycle before reads. A failed refresh
      // offers only read recovery, never another submission of the saved intent.
      accepted.current = true;
      setOpen(null);
      activeTicket.current = null;
      setConsequenceTicket(null);
      try {
        await refresh();
        setNeedsRefresh(false);
      } catch {
        setNeedsRefresh(true);
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const approvalLink = approvalId ? (
    <Link
      className="link inline-flex min-h-11 items-center lg:min-h-8"
      href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
    >
      {editing("queued")}
    </Link>
  ) : null;
  return (
    <>
      {!assigned && (
        <div
          ref={assignContainerRef}
          role="group"
          aria-label={subject.name}
          className="grid min-w-0 gap-x-5 gap-y-0 py-4 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
        >
          {/* Share the field's four rows so the subject centers on the select,
           * independently of wrapped labels and workload guidance. The select
           * keeps its control height when a long subject makes that row taller. */}
          <span
            className={`max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900 lg:col-start-1 lg:self-center ${!readOnly && !row.isInvalid ? "mb-2 lg:row-start-2 lg:mb-0" : ""}`}
          >
            {subject.name}
          </span>
          {!readOnly && !row.isInvalid && (
            <div className="min-w-0 lg:col-start-2 lg:row-span-4 lg:row-start-1 lg:grid lg:grid-rows-subgrid">
              <QualifiedTutorSelect
                className="lg:row-span-4 lg:row-start-1 lg:grid-rows-subgrid lg:[&_select]:self-center"
                labelClassName="block text-xs font-medium text-slate-600"
                invalid={assignAttempted && !tutorId}
                errorId={assignAttempted && !tutorId ? tutorErrorId : undefined}
                matchingContext={matchingContext}
                tuteeSlotIds={tuteeSlotIds}
                actions={
                  <button
                    type="button"
                    className="btn-primary min-h-11 w-full sm:w-auto lg:min-h-10 lg:min-w-[7.5rem]"
                    disabled={assignBusy || needsRefresh}
                    onClick={() => {
                      if (assignBusy || admitted.current || needsRefresh) return;
                      if (!tutorId) {
                        markAssignAttempted();
                        return;
                      }
                      resetAssignValidation();
                      // A later explicit reassignment starts a new review only after
                      // the previous write has synchronized; background reads cannot.
                      assign.reset();
                      accepted.current = false;
                      setEmailFailed(false);
                      setApprovalId(null);
                      activeReview.current = ++reviewSequence.current;
                      setOpen(activeReview.current);
                    }}
                  >
                    {t("assign")}
                  </button>
                }
                label={t("chooseTutor", { subject: subject.name })}
                tutors={tutors}
                optionLabel={tutorOptionLabel}
                subjectId={subject.id}
                value={tutorId}
                disabled={assignBusy || needsRefresh}
                onChange={(value) => {
                  if (assignBusy || admitted.current || needsRefresh) return;
                  resetAssignValidation();
                  assign.reset();
                  setOpen(null);
                  activeReview.current = null;
                  activeTicket.current = null;
                  setConsequenceTicket(null);
                  setTutorId(value);
                }}
              />
              <FieldError id={tutorErrorId} className="lg:col-start-1">
                {assignAttempted && !tutorId
                  ? validationText("selectOption")
                  : null}
              </FieldError>
            </div>
          )}
        </div>
      )}
      {emailFailed && (
        <p role="status" className="pt-3 text-sm text-amber-800">
          {t("resendFailed")}
        </p>
      )}
      {needsRefresh && (
        <InlineNotice
          tone="success"
          action={
            <Button disabled={working} onClick={() => void recover()}>
              {editing("retryRefresh")}
            </Button>
          }
        >
          {approvalLink ?? editing("savedRefresh")}
        </InlineNotice>
      )}
      {!needsRefresh && approvalLink}
      {consequenceTicket && !readOnly && !row.isInvalid && (
        <WorkloadAssignmentConfirmation
          operation="studentWorkflow.assign"
          payload={{
            id: row.id,
            subjectId: subject.id,
            tutorId,
            ticket: consequenceTicket,
          }}
          busy={assignBusy}
          tutorId={tutorId}
          error={assign.error?.message}
          onCancel={() => {
            if (assignBusy || admitted.current) return;
            assign.reset();
            activeTicket.current = null;
            setConsequenceTicket(null);
          }}
          onConfirm={commit}
        />
      )}
      {open && !readOnly && !row.isInvalid && (
        <TimedActionDialog
          key={`${row.id}:${subject.id}:${tutorId}`}
          action="ASSIGN"
          target={row.id}
          title={t("assignTitle", {
            name: participantNameLabel(
              row.name,
              row.username,
              names("unnamed"),
            ),
          })}
          message={`${subject.name} → ${participantNameLabel(tutors.find((tu) => tu.id === tutorId)?.englishName, tutors.find((tu) => tu.id === tutorId)?.user?.username, names("unnamed"))}\n\n${t(row.confirmedAt ? "assignVerifiedConsequences" : "assignConsequences")}`}
          busy={assignBusy}
          error={assign.error?.message}
          returnFocusFallback={returnFocusFallback}
          onCancel={() => {
            if (assignBusy || admitted.current) return;
            assign.reset();
            activeReview.current = null;
            setOpen(null);
          }}
          onConfirm={(ticket) => {
            if (
              !canWrite.current ||
              activeReview.current !== open ||
              assignBusy ||
              admitted.current
            )
              return;
            assign.reset();
            activeReview.current = null;
            setOpen(null);
            activeTicket.current = ticket;
            setConsequenceTicket(ticket);
          }}
        />
      )}
    </>
  );
}
function ReviewCard({
  row,
  review,
  returnFocusFallback,
}: {
  row: Pick<Row, "name" | "subjectDropCooldownDays">;
  review: Omit<
    Row["reviews"][number],
    "subjectId" | "subjectName" | "reopenEligibleAt" | "reopenedAt"
  > & { subjectName?: string | null };
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("workflow");
  const recovery = useTranslations("managementRecovery");
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const [decision, setDecision] = useState<boolean | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const refreshInFlight = useRef(false);
  const refreshAfterResolve = async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.studentWorkflow.adminRequests),
        () => invalidateAndReport(utils.studentWorkflow.legacyReviews),
        () => invalidateAndReport(utils.admin.tutees),
        () => invalidateAndReport(utils.admin.pairings),
        ...(utils.admin.tuteeRemovalRequests
          ? [() => invalidateAndReport(utils.admin.tuteeRemovalRequests)]
          : []),
        ...(utils.admin.tuteeStats
          ? [() => invalidateAndReport(utils.admin.tuteeStats)]
          : []),
        ...(utils.admin.accounts
          ? [() => invalidateAndReport(utils.admin.accounts)]
          : []),
        ...(utils.tuteeHistory
          ? [() => invalidateAndReport(utils.tuteeHistory)]
          : []),
        () => invalidateWorkloads(utils, true),
        ...(utils.admin.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
      ]);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };
  const resolve = api.studentWorkflow.resolveReview.useMutation({
    onSuccess: async () => {
      setDecision(null);
      await refreshAfterResolve();
    },
    onError: (error) => {
      if (queuedApprovalId(error)) {
        resolve.reset();
        setDecision(null);
      }
    },
  });
  const openDecision = (approve: boolean) => {
    if (readOnly || resolve.isPending || refreshing || refreshFailed) return;
    resolve.reset();
    setDecision(approve);
  };
  const closeDecision = () => {
    if (resolve.isPending || refreshing) return;
    resolve.reset();
    setDecision(null);
  };
  return (
    <article className="card space-y-4 p-5">
      <div>
        <span className="badge-amber">{t("needsReview")}</span>
        <h3 className="mt-2 font-semibold">
          {row.name} ·{" "}
          {t(
            review.kind === "STUDENT_ABORT"
              ? "applyAbort"
              : review.kind === "SUBJECT_DROP"
                ? "applySubjectDrop"
                : "scheduleReject",
          )}
        </h3>
        {review.assignment && (
          <p className="muted mt-2 text-sm">
            {review.assignment.subject} · {review.assignment.tutor.englishName}
          </p>
        )}
      </div>
      <p className="rounded-lg bg-slate-50 p-4 text-sm whitespace-pre-wrap">
        {review.reason}
      </p>
      {!readOnly && (
        <div className="flex gap-3">
          <button
            className="btn-danger btn-sm"
            disabled={resolve.isPending || refreshing || refreshFailed}
            onClick={() => openDecision(true)}
          >
            {t("approve")}
          </button>
          <button
            className="btn-secondary btn-sm"
            disabled={resolve.isPending || refreshing || refreshFailed}
            onClick={() => openDecision(false)}
          >
            {t("deny")}
          </button>
        </div>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={() => void refreshAfterResolve()}
            >
              {recovery("retry", { section: t("needsReview") })}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: t("needsReview") })}
        </InlineNotice>
      )}
      {!readOnly && decision !== null && (
        <TimedActionDialog
          action={decision ? "APPROVE" : "DENY"}
          target={review.id}
          title={t(decision ? "approve" : "deny")}
          message={`${row.name}${review.assignment ? ` · ${review.assignment.subject} · ${review.assignment.tutor.englishName}` : review.subjectName ? ` · ${review.subjectName}` : ""}\n\n${
            !decision
              ? t("denyConsequences")
              : review.kind === "STUDENT_ABORT"
                ? t("approveAbortConsequences")
                : review.kind === "SUBJECT_DROP"
                  ? t("approveSubjectDropConsequences", {
                      days:
                        row.subjectDropCooldownDays ??
                        SUBJECT_DROP_COOLDOWN_DAYS,
                    })
                  : t("approveScheduleConsequences")
          }`}
          busy={resolve.isPending || refreshing}
          error={resolve.error?.message}
          returnFocusFallback={returnFocusFallback}
          onCancel={closeDecision}
          onConfirm={(ticket) => {
            if (readOnly || resolve.isPending || refreshing || refreshFailed)
              return;
            return resolve.mutateAsync({
              id: review.id,
              approve: decision,
              ticket,
            });
          }}
        />
      )}
    </article>
  );
}
