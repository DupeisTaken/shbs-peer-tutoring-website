"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { ProfileDialog } from "./profile-dialog";
import { Button, ChoiceButton } from "./ui/button";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "./ui/dynamic-boundary";
import {
  sessionDeepLinkView,
  type ScheduleView,
} from "~/lib/schedule-overview";
import { FilterToolbar, InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { SectionTabs } from "./ui/section-tabs";
import { StatusToast } from "./ui/top-toast";
import { useSessionAccessDenied } from "./session-view-state";
import { useVisibilityAwareInterval } from "./use-idle-poll";
import { useSchedulePollSync } from "./use-schedule-poll-sync";
import { SessionCalendarSubscription } from "./session-calendar-subscription";
import {
  EXTRA_SOURCE_PLAN_KIND,
  SESSION_REFRESH_BOUNDARY_ERROR,
} from "~/lib/session-planning";
import {
  localizeAccountError,
  localizeAccountErrorOrFallback,
} from "~/lib/account-error-message";
import {
  DEFAULT_TUTEE_EXCUSE_CUTOFF_CONFIG,
  isActiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import { focusVisibleContext } from "./focus-visible-context";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  buildAgendaTimeline,
  buildExtraSources,
  cohortLabel,
  exceptionCohort,
  isCancelEditorBlocked,
  isConflictError,
  mergeAgendaCohorts,
  resolveReloadedEditor,
  type AgendaCohort,
  type DecisionReviewState,
  type Editor,
  type ExcuseEditorState,
  type ExcuseReviewState,
  type NewScheduleReviewState,
  type PlanningRequest,
  type SessionOverview,
  type SupplementalScheduleEvent,
} from "./session-agenda/types";
import { SessionPlanningEditor } from "./session-agenda/planning-editor";
import {
  ExcuseEditorModal,
  ExcuseReviewModal,
} from "./session-agenda/excuse-modals";
import {
  DecisionReviewModal,
  ExtraPickerModal,
  NewScheduleReviewModal,
  SwitchAttendanceModal,
} from "./session-agenda/review-modals";
import { SessionCard } from "./session-agenda/session-card";
import {
  DeadlineMissedNotices,
  EssentialNoticesSection,
  getUsableSuggestions,
  PlanningRequestsSection,
  SuggestionsSection,
} from "./session-agenda/requests-section";

const createAttendanceForm = () =>
  dynamic(
    () =>
      import("~/app/(tutor)/_components/attendance-form").then(
        (module) => module.AttendanceForm,
      ),
    { loading: (props) => <DynamicLoadingStatus {...props} /> },
  );
const InitialAttendanceForm = createAttendanceForm();

export type {
  AgendaCohort,
  SupplementalScheduleEvent,
  SessionOverview,
} from "./session-agenda/types";
export { SessionResponseDeadline } from "./session-agenda/response-deadline";

/** One owner keeps editors, accepted receipts and attendance drafts alive across agenda refreshes. */
export function SessionAgenda({
  role, preview = false, pollManaged = false, supplementalEvents = [],
  heading, calendarScopeNote, view = "upcoming", onViewChange, renderOverview, pagination,
}: {
  role: "tutor" | "tutee";
  preview?: boolean;
  /** True when a parent workspace (e.g. `TutorSchedule`) owns the shared fingerprint poller. */
  pollManaged?: boolean;
  /** Authorized personal sources supply display only; their controllers own every action. */
  supplementalEvents?: readonly SupplementalScheduleEvent[];
  heading?: string;
  calendarScopeNote?: string;
  view?: ScheduleView;
  onViewChange?: (view: ScheduleView) => void;
  renderOverview?: (overview: SessionOverview) => ReactNode;
  pagination?: ReactNode;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();
  const locale = useLocale();
  const u = useTranslations("unifiedSchedule");
  const [extraPicker, setExtraPicker] = useState(false);
  const agenda = api.sessionPlanning.agenda.useQuery(
    {
      role,
      ...(role === "tutor" ? { includeRecurringSchedule: true } : {}),
      compactNotices: true,
      activeCalendarOnly: true,
    },
    { refetchInterval: false },
  );
  const agendaDenied = useSessionAccessDenied(agenda);
  const history = api.sessionPlanning.history.useInfiniteQuery(
    { role, view: view === "all" ? "all" : "history", limit: 20 },
    {
      enabled: !!onViewChange && view !== "upcoming" && !agendaDenied,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
  );
  const historyDenied = useSessionAccessDenied(history);
  const denied = agendaDenied || historyDenied;
  useSchedulePollSync({
    role,
    includeRecurringSchedule: role === "tutor",
    enabled: !pollManaged && !denied,
    suppressAgenda: denied,
  });
  const [now, setNow] = useState(() => new Date());
  const [tab, setTab] = useState<"week" | "needsAttendance">("week");
  const [linkedCohortId, setLinkedCohortId] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [attendance, setAttendance] = useState<AgendaCohort | null>(null);
  const [attendanceOpen, setAttendanceOpen] = useState(false);
  const [attendanceSaved, setAttendanceSaved] = useState(false);
  const [attendanceReady, setAttendanceReady] = useState(false);
  const [attendanceHost, setAttendanceHost] = useState<HTMLDivElement | null>(
    null,
  );
  const [attendanceGeneration, setAttendanceGeneration] = useState(0);
  const [nextAttendance, setNextAttendance] = useState<AgendaCohort | null>(
    null,
  );
  const [attendanceBusy, setAttendanceBusy] = useState(false);
  const handleAttendanceReady = useCallback(() => {
    setAttendanceReady(true);
  }, []);
  const closeAttendanceDialog = useCallback(() => {
    if (attendanceBusy) return;
    setAttendanceOpen(false);
    if (attendanceSaved || !attendanceReady) {
      // Completed attendance or a still-loading/failed chunk is not an unfinished
      // draft; clear it so opening another session does not prompt to discard it
      // and late chunk resolution cannot open or steal focus.
      setAttendance(null);
      setAttendanceSaved(false);
      setAttendanceReady(false);
    }
  }, [attendanceBusy, attendanceReady, attendanceSaved]);
  const [receipt, setReceipt] = useState<
    "saved" | "savedRefreshFailed" | "refreshed" | "refreshedRefreshFailed" | null
  >(null);
  const [receiptSeq, setReceiptSeq] = useState(0);
  const [cancellationReceipt, setCancellationReceipt] = useState(false);
  const [excuseCardNotice, setExcuseCardNotice] = useState<
    "redCard" | "removed" | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const [errorIsConflict, setErrorIsConflict] = useState(false);
  const [errorSeq, setErrorSeq] = useState(0);
  const [working, setWorking] = useState(false);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [decisionReview, setDecisionReview] =
    useState<DecisionReviewState | null>(null);
  const [newScheduleReview, setNewScheduleReview] =
    useState<NewScheduleReviewState | null>(null);
  const [excuseEditor, setExcuseEditor] = useState<ExcuseEditorState | null>(
    null,
  );
  // Keep excuseSummary owned here so the same observer powers display and atomic conflict reload.
  const excuseSummary = api.sessionPlanning.tuteeExcuseSummary.useQuery(
    { cohortId: excuseEditor?.cohort.id },
    {
      enabled:
        role === "tutee" &&
        excuseEditor !== null &&
        !isActiveTuteeExcuse(excuseEditor.cohort.myExcuse?.status) &&
        !denied,
      staleTime: 0,
    },
  );
  const [excuseReview, setExcuseReview] = useState<ExcuseReviewState | null>(
    null,
  );
  const [savedRefreshTarget, setSavedRefreshTarget] = useState<
    "agenda" | "applied"
  >("agenda");
  const admission = useRef(false);
  const arrivedHash = useRef<string | null>(null);
  const utils = api.useUtils();
  const propose = api.sessionPlanning.propose.useMutation();
  const proposeCancellation =
    api.sessionPlanning.proposeCancellation.useMutation();
  const applyNewSchedule = api.sessionPlanning.applyNewSchedule.useMutation();
  const suggest = api.sessionPlanning.suggest.useMutation();
  const respond = api.sessionPlanning.respond.useMutation();
  const split = api.sessionPlanning.requestSplit.useMutation();
  const formalizeSplit = api.sessionPlanning.formalizeSplit.useMutation();
  const retryNotice = api.sessionPlanning.retryNotice.useMutation();
  const refreshSchedule = api.sessionPlanning.refreshSchedule.useMutation();
  const excuseTuteeSession =
    api.sessionPlanning.excuseTuteeSession.useMutation();
  const cancelTuteeSessionExcuse =
    api.sessionPlanning.cancelTuteeSessionExcuse.useMutation();
  const reviewTuteeSessionExcuse =
    api.sessionPlanning.reviewTuteeSessionExcuse.useMutation();
  useVisibilityAwareInterval(() => setNow(new Date()), 30_000, true);
  useEffect(() => {
    if (denied) return;
    let frame: number | undefined;
    const arrive = (force = false) => {
      const hash = window.location.hash;
      if (
        (!force && arrivedHash.current === hash) ||
        document.querySelector("dialog[open]")
      )
        return;
      if (hash === "#attendance" && role === "tutor") {
        setLinkedCohortId(null);
        onViewChange?.("upcoming");
        setTab("needsAttendance");
      } else if (hash === "#session-requests-title" && agenda.data && !preview) {
        setLinkedCohortId(null);
      } else if (hash.startsWith("#session-") && agenda.data) {
        const cohort =
          agenda.data.cohorts.find(
            (row) =>
              row.kind !== EXTRA_SOURCE_PLAN_KIND &&
              `#session-${row.id}` === hash,
          ) ??
          (!historyDenied
            ? history.data?.pages
                .flatMap((page) => page.cohorts)
                .find((row) => `#session-${row.id}` === hash)
            : undefined);
        if (!cohort) return;
        // A saved link must still reveal cancellation evidence, early-recorded
        // attendance or out-of-window commitments by switching to the view that
        // renders the target card (or pinning the linked cohort in standalone
        // mounts without onViewChange).
        if (!onViewChange && !preview) {
          setLinkedCohortId(cohort.id);
        }
        onViewChange?.(
          sessionDeepLinkView(cohort, now, {
            start: agenda.data.windowStart,
            end: agenda.data.windowEnd,
          }),
        );
        if (role === "tutor") {
          const outOfWindow =
            cohort.date < agenda.data.windowStart ||
            cohort.date > agenda.data.windowEnd;
          setTab(
            outOfWindow && (onViewChange || cohort.needsAttendance)
              ? "needsAttendance"
              : "week",
          );
        }
      } else if (hash.startsWith("#request-") && agenda.data && !preview) {
        setLinkedCohortId(null);
        const request = agenda.data.requests.find(
          (row) => `#request-${row.id}` === hash,
        );
        if (!request) return;
      } else {
        setLinkedCohortId(null);
        return;
      }
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (
          window.location.hash !== hash ||
          document.querySelector("dialog[open]")
        )
          return;
        const target = document.getElementById(hash.slice(1));
        if (target) {
          focusVisibleContext(target);
          arrivedHash.current = hash;
        }
      });
    };
    arrive();
    const changed = () => arrive(true);
    window.addEventListener("hashchange", changed);
    return () => {
      window.removeEventListener("hashchange", changed);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [
    agenda.data,
    history.data,
    historyDenied,
    role,
    denied,
    preview,
    onViewChange,
    now,
  ]);
  const blocked =
    denied ||
    !!agenda.error ||
    !agenda.data ||
    working ||
    receipt === "savedRefreshFailed" ||
    receipt === "refreshedRefreshFailed";
  function clearError() {
    setError(null);
    setErrorIsConflict(false);
  }
  function openEditor(next: Editor) {
    clearError();
    setEditor(next);
  }
  function formatActionError(failure: unknown, fallback: string) {
    const conflictFallback = localizeAccountError("CONFLICT", locale);
    const effectiveFallback =
      isConflictError(failure) && conflictFallback !== "CONFLICT"
        ? conflictFallback
        : fallback;
    if (!(failure instanceof Error)) return effectiveFallback;
    if (failure.message === SESSION_REFRESH_BOUNDARY_ERROR) {
      return t("refreshBoundary");
    }
    if (failure.message === t("refreshFailed")) {
      return failure.message;
    }
    return localizeAccountErrorOrFallback(
      failure.message,
      locale,
      effectiveFallback,
    );
  }
  function beginDecision(
    request: PlanningRequest,
    decision: "ACCEPT" | "REJECT" | "SPLIT" | "FORMALIZE_SPLIT",
  ) {
    if (blocked) return;
    clearError();
    setDecisionReview({ request, decision, clientKey: crypto.randomUUID() });
  }
  async function reloadEditor() {
    try {
      const result = await agenda.refetch({ throwOnError: true });
      if (!result.data || !editor) return;
      const next = resolveReloadedEditor(editor, result.data);
      setEditor(next);
      if (next) setEditorGeneration((value) => value + 1);
      clearError();
    } catch {
      /* A failed read preserves the captured editor and its version. */
    }
  }
  async function reloadExcuseEditor() {
    if (admission.current || working || !excuseEditor) return;
    const targetCohortId = excuseEditor.cohort.id;
    admission.current = true;
    setWorking(true);
    try {
      const result = await agenda.refetch({ throwOnError: true });
      if (!result.data) return;
      const latest = result.data.cohorts.find(
        (item) => item.id === targetCohortId,
      );
      const canStillExcuse = Boolean(
        latest &&
          !latest.tutoringPaused &&
          !latest.unavailable &&
          latest.status === "SCHEDULED" &&
          latest.myExcuse?.status !== "REJECTED",
      );
      if (!latest || !canStillExcuse) {
        setExcuseEditor(null);
        clearError();
        return;
      }
      const editingLatest = isActiveTuteeExcuse(latest.myExcuse?.status);
      if (!editingLatest) {
        await excuseSummary.refetch({ throwOnError: true });
      }
      setExcuseEditor({
        cohort: latest,
        expectedCohortVersion: latest.version,
        expectedExcuseVersion: latest.myExcuse?.version ?? null,
        step: editingLatest ? "form" : "summary",
        reason: latest.myExcuse?.reason ?? "",
        attempted: false,
      });
      clearError();
    } catch {
      /* A failed read preserves the captured excuse draft and its versions. */
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  async function reloadExcuseReview() {
    if (admission.current || working || !excuseReview) return;
    const targetCohortId = excuseReview.cohort.id;
    const targetExcuseId = excuseReview.excuseId;
    const decision = excuseReview.decision;
    admission.current = true;
    setWorking(true);
    try {
      const result = await agenda.refetch({ throwOnError: true });
      if (!result.data) return;
      const latestCohort = result.data.cohorts.find(
        (item) => item.id === targetCohortId,
      );
      const latestLearner = latestCohort?.tutees.find(
        (person) => person.excuse?.id === targetExcuseId,
      );
      const latestExcuse = latestLearner?.excuse ?? null;
      if (
        !result.data.canTutorWrite ||
        latestCohort?.status !== "SCHEDULED" ||
        !latestLearner ||
        latestExcuse?.status !== "PENDING_TUTOR"
      ) {
        setExcuseReview(null);
        clearError();
        return;
      }
      setExcuseReview({
        cohort: latestCohort,
        tuteeName: latestLearner.name,
        excuseId: latestExcuse.id,
        expectedVersion: latestExcuse.version,
        expectedCohortVersion: latestCohort.version,
        reason: latestExcuse.reason,
        decision,
        note: "",
      });
      clearError();
    } catch {
      /* A failed read preserves the captured review draft and its versions. */
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  const tuteeRefreshTasks = () => [
    ...(role === "tutee" && utils?.student?.me
      ? [() => invalidateAndReport(utils.student.me)]
      : []),
    ...(role === "tutee" && utils?.sessionPlanning?.tuteeExcuseSummary
      ? [() => invalidateAndReport(utils.sessionPlanning.tuteeExcuseSummary)]
      : []),
  ];
  async function reloadAgendaAfterConflict() {
    if (admission.current || working) return;
    admission.current = true;
    setWorking(true);
    try {
      await settleRefreshes([
        () => agenda.refetch({ throwOnError: true }).then(() => undefined),
        ...tuteeRefreshTasks(),
      ]);
      clearError();
    } catch {
      /* Keep the conflict notice visible until a refresh succeeds. */
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  async function refreshAccepted(
    target: "agenda" | "applied" = savedRefreshTarget,
  ) {
    setWorking(true);
    try {
      const appliedTasks =
        target === "applied"
          ? [
              ...(onViewChange && view !== "upcoming" && !historyDenied
                ? [
                    () =>
                      history
                        .refetch({ throwOnError: true })
                        .then(() => undefined),
                  ]
                : []),
              () =>
                utils?.tutor?.schedule
                  ? invalidateAndReport(utils.tutor.schedule)
                  : Promise.resolve(),
              () => (utils?.tutor?.datedRoomSchedule ? invalidateAndReport(utils.tutor.datedRoomSchedule) : Promise.resolve()),
              () =>
                utils?.tutor?.myPairings
                  ? invalidateAndReport(utils.tutor.myPairings)
                  : Promise.resolve(),
            ]
          : [];
      await settleRefreshes([
        () => agenda.refetch({ throwOnError: true }).then(() => undefined),
        ...appliedTasks,
        ...tuteeRefreshTasks(),
      ]);
      setReceipt("saved");
    } catch {
      setReceipt("savedRefreshFailed");
    } finally {
      setWorking(false);
    }
  }
  async function refreshScheduleQueries() {
    setWorking(true);
    try {
      await settleRefreshes([
        () => agenda.refetch({ throwOnError: true }).then(() => undefined),
        ...(onViewChange && view !== "upcoming" && !historyDenied
          ? [() => history.refetch({ throwOnError: true }).then(() => undefined)]
          : []),
        () =>
          utils?.tutor?.myPairings
            ? invalidateAndReport(utils.tutor.myPairings)
            : Promise.resolve(),
        () =>
          utils?.pairingGroups?.mine
            ? invalidateAndReport(utils.pairingGroups.mine)
            : Promise.resolve(),
        () =>
          utils?.tutor?.schedule
            ? invalidateAndReport(utils.tutor.schedule)
            : Promise.resolve(),
        () => (utils?.tutor?.datedRoomSchedule ? invalidateAndReport(utils.tutor.datedRoomSchedule) : Promise.resolve()),
      ]);
      setReceipt("refreshed");
    } catch {
      setReceipt("refreshedRefreshFailed");
    } finally {
      setWorking(false);
    }
  }
  async function runScheduleRefresh() {
    if (
      admission.current ||
      blocked ||
      role !== "tutor" ||
      !agenda.data?.canTutorWrite
    )
      return;
    admission.current = true;
    setWorking(true);
    clearError();
    setReceipt(null);
    setCancellationReceipt(false);
    setExcuseCardNotice(null);
    try {
      await refreshSchedule.mutateAsync();
      setReceipt("refreshed");
      setReceiptSeq((value) => value + 1);
      await refreshScheduleQueries();
    } catch (failure) {
      setErrorSeq((value) => value + 1);
      setErrorIsConflict(isConflictError(failure));
      setError(formatActionError(failure, t("refreshSchedulingFailed")));
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  async function commit(
    action: () => Promise<unknown>,
    cancellationRequest = false,
    refreshTarget: "agenda" | "applied" = "agenda",
  ) {
    if (admission.current || blocked) return false;
    admission.current = true;
    setWorking(true);
    clearError();
    setReceipt(null);
    setExcuseCardNotice(null);
    try {
      const outcome = await action();
      // Clear the accepted editor before recovery. A refresh failure cannot replay it.
      setEditor(null);
      setDecisionReview(null);
      setNewScheduleReview(null);
      setExcuseEditor(null);
      setExcuseReview(null);
      setCancellationReceipt(cancellationRequest);
      let effectiveRefreshTarget = refreshTarget;
      if (
        outcome &&
        typeof outcome === "object" &&
        "redCardAwarded" in outcome &&
        outcome.redCardAwarded === true
      ) {
        const removed =
          "removedByDiscipline" in outcome &&
          outcome.removedByDiscipline === true;
        if (role === "tutee") {
          setExcuseCardNotice(removed ? "removed" : "redCard");
        }
        if (removed) {
          effectiveRefreshTarget = "applied";
        }
      }
      setSavedRefreshTarget(effectiveRefreshTarget);
      setReceipt("saved");
      setReceiptSeq((value) => value + 1);
      await refreshAccepted(effectiveRefreshTarget);
      return true;
    } catch (failure) {
      setErrorSeq((value) => value + 1);
      setErrorIsConflict(isConflictError(failure));
      setError(formatActionError(failure, t("loadFailed")));
      return false;
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  function openAttendance(cohort: AgendaCohort) {
    if (blocked || attendanceBusy || !cohort.canRecordAttendance) return;
    if (
      attendance &&
      !attendanceSaved &&
      attendanceReady &&
      attendance.id !== cohort.id
    ) {
      setNextAttendance(cohort);
      return;
    }
    if (
      attendance &&
      !attendanceSaved &&
      attendanceReady &&
      attendance.id === cohort.id
    ) {
      // Preserve the captured cohort snapshot when resuming the same unfinished
      // draft so the dialog title stays consistent with AttendanceForm's snapshot.
      setAttendanceOpen(true);
      return;
    }
    setAttendanceSaved(false);
    setAttendanceReady(false);
    setAttendance(cohort);
    setAttendanceOpen(true);
  }
  async function reloadAttendance() {
    if (attendanceBusy || !attendance) return;
    try {
      const result = await agenda.refetch({ throwOnError: true });
      const latest = result.data?.cohorts.find(
        (item) => item.id === attendance.id,
      );
      if (latest?.canRecordAttendance) {
        setAttendance(latest);
        setAttendanceSaved(false);
        setAttendanceReady(false);
        setAttendanceGeneration((value) => value + 1);
      }
    } catch {
      /* Retain the draft until an explicit reload completes successfully. */
    }
  }
  const feedback = (
    <QueryFeedback
      hasData={!!agenda.data}
      loading={!agenda.data && !agenda.error}
      error={!!agenda.error}
      retrying={agenda.isFetching}
      loadingTitle={t("load")}
      errorTitle={t(agenda.data ? "refreshFailed" : "loadFailed")}
      retryLabel={t("retry")}
      onRetry={() => void agenda.refetch()}
    />
  );
  const safeCohorts = useMemo(
    () => (!denied ? (agenda.data?.cohorts ?? []) : []),
    [denied, agenda.data?.cohorts],
  );
  const extraSessionWindow = !denied
    ? agenda.data?.extraSessionWindow
    : undefined;
  const termEndDate = extraSessionWindow?.endDate ?? null;
  const extraWindowAllowed = extraSessionWindow?.allowed ?? true;
  const extraClosedAfterEndDate =
    extraSessionWindow?.closedReason === "term_ended"
      ? extraSessionWindow.endDate
      : null;
  const sortedOtherEvents = useMemo(() => {
    if (role !== "tutor" || preview) return [];
    return [...supplementalEvents].sort(
      (a, b) =>
        a.startsAt.getTime() - b.startsAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  }, [role, preview, supplementalEvents]);
  const roomsById = useMemo(
    () => new Map((agenda.data?.rooms ?? []).map((room) => [room.id, room])),
    [agenda.data?.rooms],
  );
  // Keep inactive cached history pages out of Upcoming so a previously loaded
  // overdue session cannot stay visible after attendance is recorded.
  const pastCohorts = useMemo(
    () =>
      onViewChange && view !== "upcoming" && !historyDenied
        ? (history.data?.pages.flatMap((page) => page.cohorts) ?? [])
        : [],
    [onViewChange, view, historyDenied, history.data?.pages],
  );
  const allCohorts = useMemo(
    () => mergeAgendaCohorts(agenda.data?.cohorts ?? [], pastCohorts),
    [agenda.data?.cohorts, pastCohorts],
  );
  const extraSources = useMemo(
    () =>
      buildExtraSources({
        cohorts: safeCohorts,
        extraPairingSources: !denied
          ? (agenda.data?.extraPairingSources ?? [])
          : [],
        extraWindowAllowed,
        termEndDate,
        now,
      }),
    [
      safeCohorts,
      denied,
      agenda.data?.extraPairingSources,
      extraWindowAllowed,
      termEndDate,
      now,
    ],
  );
  const canAddExtra =
    role === "tutor" &&
    !!agenda.data?.canTutorWrite &&
    !blocked &&
    extraSources.length > 0;
  const overviewItems: SessionOverview["items"] = safeCohorts
    .filter(
      (cohort) =>
        !cohort.tutoringPaused &&
        cohort.status === "SCHEDULED" &&
        (cohort.needsAttendance || cohort.endsAt > now),
    )
    .map((cohort) => ({
      id: `session:${cohort.id}`,
      startsAt: cohort.startsAt,
      sortAt: cohort.endsAt,
      needsAction: cohort.needsAttendance,
      title: cohortLabel(cohort, t("scheduleUnavailable")),
      detail: cohort.needsAttendance ? t("needsAttendance") : t("regular"),
      action:
        cohort.needsAttendance && cohort.canRecordAttendance ? (
          <Button
            size="compact"
            disabled={blocked || attendanceBusy}
            onClick={() => openAttendance(cohort)}
          >
            {t("record")}
          </Button>
        ) : (
          <a
            className="link inline-flex min-h-11 items-center lg:min-h-8"
            href={`#session-${cohort.id}`}
          >
            {u("viewEvent")}
          </a>
        ),
    }));
  for (const request of !denied ? (agenda.data?.requests ?? []) : []) {
    const offer = request.currentOffer;
    if (
      request.status === "SPLIT_REQUESTED" ||
      offer?.myResponse?.state === "PENDING"
    ) {
      overviewItems.push({
        id: `request:${request.id}`,
        startsAt: offer?.startsAt ?? null,
        sortAt: offer?.startsAt ?? now,
        needsAction: true,
        title: t("requests"),
        detail: t(`status.${request.status}`),
        action: (
          <a
            className="link inline-flex min-h-11 items-center lg:min-h-8"
            href={`#request-${request.id}`}
          >
            {u("viewEvent")}
          </a>
        ),
      });
    }
  }
  const overview = renderOverview?.({
    canAddExtra,
    extraSourceUnavailable:
      !!agenda.data && !denied && !agenda.error && !extraSources.length,
    extraClosedAfterEndDate,
    openExtra: () => setExtraPicker(true),
    items: overviewItems,
  });
  const otherEvents = sortedOtherEvents;
  const filters = onViewChange && (
    <FilterToolbar label={u("eventFilters")} summary={u("filterHelp")}>
      {(["upcoming", "history", "all"] as const).map((option) => (
        <ChoiceButton
          key={option}
          selected={view === option}
          onClick={() => onViewChange(option)}
        >
          {u(`filter.${option}`)}
        </ChoiceButton>
      ))}
    </FilterToolbar>
  );
  const independentEvents = (
    <div className="space-y-3">
      {sortedOtherEvents.map((event) => (
        <Fragment key={event.id}>{event.content}</Fragment>
      ))}
    </div>
  );
  if (denied)
    return (
      <>
        {overview}
        <section id="sessions" className="space-y-4">
          <h2 className="section-title">{heading ?? t("title")}</h2>
          <StatePanel
            kind="denied"
            title={t("denied")}
            action={
              <Button
                disabled={agenda.isFetching}
                onClick={() => {
                  void agenda.refetch();
                  if (historyDenied) void history.refetch();
                }}
              >
                {t("retry")}
              </Button>
            }
          />
          {filters}
          {independentEvents}
          {pagination}
        </section>
      </>
    );
  if (!agenda.data)
    return (
      <>
        {overview}
        <section id="sessions" className="space-y-4">
          <h2 className="section-title">{heading ?? t("title")}</h2>
          {feedback}
          {filters}
          {independentEvents}
          {pagination}
        </section>
      </>
    );
  const data = agenda.data;
  const locationKnown = (offer: { online: boolean; roomId: string | null }) =>
    offer.online || offer.roomId === null || roomsById.has(offer.roomId);
  const locationText = (offer: { online: boolean; roomId: string | null }) =>
    offer.online
      ? t("online")
      : offer.roomId === null
        ? t("noRoom")
        : (roomsById.get(offer.roomId)?.name ?? t("locationUnavailable"));
  const timeline = buildAgendaTimeline({
    data,
    allCohorts,
    otherEvents,
    unifiedView: !!onViewChange,
    view,
    preview,
    linkedCohortId,
    tab,
    now,
  });
  const activeRequests = data.requests.filter(
    (request) =>
      request.status === "PENDING" || request.status === "SPLIT_REQUESTED",
  );
  const historicalRequests = data.requests.filter(
    (request) =>
      request.status !== "PENDING" && request.status !== "SPLIT_REQUESTED",
  );
  const usableSuggestions =
    !preview && role === "tutor" && data.canTutorWrite
      ? getUsableSuggestions(data.suggestions, data.cohorts, now)
      : [];
  const isFilteredEmpty =
    !timeline.length &&
    (onViewChange ? view !== "all" : tab === "needsAttendance");
  const timeText = (startsAt: Date, endsAt: Date) =>
    `${format.dateTime(startsAt, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} – ${format.dateTime(endsAt, { hour: "2-digit", minute: "2-digit" })}`;
  const excuseCutoff =
    data.tuteeExcuseCutoff ?? DEFAULT_TUTEE_EXCUSE_CUTOFF_CONFIG;
  const agendaRefreshNotice = agenda.error ? (
    <InlineNotice
      tone="error"
      announcement="alert"
      action={
        <Button
          size="compact"
          disabled={working || agenda.isFetching}
          onClick={() => void agenda.refetch()}
        >
          {t("retry")}
        </Button>
      }
    >
      {t("refreshFailed")}
    </InlineNotice>
  ) : null;

  return (
    <>
      {overview}
      <section
        id="sessions"
        tabIndex={-1}
        className="scroll-mt-6 space-y-4"
        aria-labelledby="session-agenda-title"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="session-agenda-title" className="section-title">
              {heading ?? t("title")}
            </h2>
            <p className="muted mt-1 text-sm">
              {onViewChange && view !== "upcoming"
                ? u("historyScope")
                : t("help", { timeZone: data.timeZone })}
            </p>
          </div>
          {preview ? (
            <a
              className="link inline-flex min-h-11 items-center"
              href="/student?view=schedule#sessions"
            >
              {t("viewSessions")}
            </a>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {role === "tutor" && data.canTutorWrite && (
                <Button
                  size="compact"
                  disabled={blocked || agenda.isFetching}
                  onClick={() => void runScheduleRefresh()}
                >
                  {t("refreshScheduling")}
                </Button>
              )}
              <SessionCalendarSubscription scopeNote={calendarScopeNote} />
            </div>
          )}
        </div>
        {feedback}
        <DeadlineMissedNotices
          notices={data.notices}
          defaultTimeZone={data.timeZone}
        />
        {(receipt === "saved" || receipt === "refreshed") && (
          <StatusToast
            key={`agenda-receipt-${receiptSeq}`}
            tone={
              excuseCardNotice === "removed"
                ? "error"
                : excuseCardNotice === "redCard"
                  ? "warning"
                  : "success"
            }
            announcement={excuseCardNotice ? "alert" : "status"}
            autoDismiss={excuseCardNotice ? false : undefined}
            onDismiss={() => {
              setReceipt(null);
              setExcuseCardNotice(null);
            }}
          >
            {excuseCardNotice === "removed"
              ? t("excuseSavedWithRemoval")
              : excuseCardNotice === "redCard"
                ? t("excuseSavedWithRedCard")
                : t(cancellationReceipt ? "cancellationRequested" : receipt)}
          </StatusToast>
        )}
        {(receipt === "savedRefreshFailed" ||
          receipt === "refreshedRefreshFailed") && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                disabled={working}
                onClick={() =>
                  void (receipt === "refreshedRefreshFailed"
                    ? refreshScheduleQueries()
                    : refreshAccepted())
                }
              >
                {t("retry")}
              </Button>
            }
          >
            {t(
              cancellationReceipt
                ? "cancellationRequestedRefreshFailed"
                : receipt,
            )}
          </InlineNotice>
        )}
        {error &&
          !editor &&
          !decisionReview &&
          !newScheduleReview &&
          !excuseEditor &&
          !excuseReview &&
          (errorIsConflict ? (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={working || agenda.isFetching}
                  onClick={() => void reloadAgendaAfterConflict()}
                >
                  {t("retry")}
                </Button>
              }
            >
              {error}
            </InlineNotice>
          ) : (
            <StatusToast
              key={`agenda-error-${errorSeq}`}
              tone="error"
              announcement="alert"
              onDismiss={clearError}
            >
              {error}
            </StatusToast>
          ))}
        {!preview && activeRequests.length > 0 && (
          <PlanningRequestsSection
            headingId="session-requests-title"
            heading={t("requests")}
            requests={activeRequests}
            cohorts={data.cohorts}
            role={role}
            now={now}
            blocked={blocked}
            working={working}
            fetching={agenda.isFetching}
            timeText={timeText}
            locationText={locationText}
            locationKnown={locationKnown}
            onRefetch={() => void agenda.refetch()}
            onBeginDecision={beginDecision}
            onOpenEditor={openEditor}
          />
        )}
        {!preview && usableSuggestions.length > 0 && (
          <SuggestionsSection
            headingId={
              activeRequests.length > 0
                ? "session-suggestions-title"
                : "session-requests-title"
            }
            usableSuggestions={usableSuggestions}
            suggestions={data.suggestions}
            cohorts={data.cohorts}
            now={now}
            blocked={blocked}
            onOpenEditor={openEditor}
          />
        )}
        {filters}
        <AgendaTabs
          unified={!!onViewChange}
          label={t("title")}
          value={tab}
          onChange={(next) => {
            setLinkedCohortId(null);
            setTab(next);
          }}
          items={[
            { value: "week", label: t("week") },
            ...(role === "tutor"
              ? [
                  {
                    value: "needsAttendance" as const,
                    label: t("needsAttendance"),
                  },
                ]
              : []),
          ]}
        >
          {!timeline.length && (
            <StatePanel
              kind="empty"
              title={t(isFilteredEmpty ? "emptyFiltered" : "empty")}
              action={
                isFilteredEmpty ? (
                  <Button
                    size="compact"
                    onClick={() => {
                      if (onViewChange) onViewChange("all");
                      else setTab("week");
                    }}
                  >
                    {t("showAllSessions")}
                  </Button>
                ) : undefined
              }
            />
          )}
          <div className="space-y-3">
            {timeline.map((entry) => {
              if ("content" in entry)
                return <Fragment key={entry.id}>{entry.content}</Fragment>;
              const cohort = entry.cohort;
              const pendingChange = data.requests.some(
                (request) =>
                  request.cohortId === cohort.id &&
                  request.kind !== "EXTRA" &&
                  (request.status === "PENDING" ||
                    request.status === "SPLIT_REQUESTED"),
              );
              return (
                <SessionCard
                  key={cohort.id}
                  cohort={cohort}
                  role={role}
                  preview={preview}
                  unifiedView={!!onViewChange}
                  canTutorWrite={data.canTutorWrite}
                  isSourceCohort={data.cohorts.some(
                    (source) => source.id === cohort.id,
                  )}
                  pendingChange={pendingChange}
                  tutoringPauses={data.tutoringPauses ?? []}
                  extraWindowAllowed={extraWindowAllowed}
                  termEndDate={termEndDate}
                  now={now}
                  blocked={blocked}
                  attendanceBusy={attendanceBusy}
                  timeText={timeText}
                  onOpenEditor={openEditor}
                  onOpenNewScheduleReview={(next) => {
                    clearError();
                    setNewScheduleReview(next);
                  }}
                  onOpenExcuseEditor={(next) => {
                    clearError();
                    setExcuseEditor(next);
                  }}
                  onCancelExcuse={(
                    cohortId,
                    expectedCohortVersion,
                    expectedExcuseVersion,
                  ) =>
                    void commit(() =>
                      cancelTuteeSessionExcuse.mutateAsync({
                        cohortId,
                        expectedCohortVersion,
                        expectedExcuseVersion,
                      }),
                    )
                  }
                  onOpenExcuseReview={(next) => {
                    clearError();
                    setExcuseReview(next);
                  }}
                  onOpenAttendance={openAttendance}
                />
              );
            })}
          </div>
        </AgendaTabs>
        {pagination}
        {onViewChange && view !== "upcoming" && (
          <div className="space-y-2">
            <QueryFeedback
              hasData={!!history.data && !historyDenied}
              loading={history.isLoading}
              error={!!history.error || historyDenied}
              retrying={history.isFetching}
              loadingTitle={u("loadingHistory")}
              errorTitle={u(historyDenied ? "denied" : "historyFailed")}
              retryLabel={t("retry")}
              onRetry={() => void history.refetch()}
            />
            {history.hasNextPage && !historyDenied && (
              <Button
                size="compact"
                disabled={history.isFetching}
                onClick={() => void history.fetchNextPage()}
              >
                {u("moreSessions")}
              </Button>
            )}
            <p className="muted text-xs">{u("historyScope")}</p>
          </div>
        )}
        {data.attendanceBacklogHasMore && (
          <InlineNotice tone="info">{u("moreAttendance")}</InlineNotice>
        )}
        <p className="muted text-xs">{t("publication")}</p>
        {!preview && (
          <EssentialNoticesSection
            notices={data.notices}
            blocked={blocked}
            onRetryDelivery={(noticeId) =>
              void commit(() => retryNotice.mutateAsync({ noticeId }))
            }
          />
        )}
        {!preview && historicalRequests.length > 0 && (
          <PlanningRequestsSection
            headingId={
              activeRequests.length > 0 || usableSuggestions.length > 0
                ? "session-historical-requests-title"
                : "session-requests-title"
            }
            heading={t(
              activeRequests.length > 0 ? "historicalRequests" : "requests",
            )}
            requests={historicalRequests}
            cohorts={data.cohorts}
            role={role}
            now={now}
            blocked={blocked}
            working={working}
            fetching={agenda.isFetching}
            timeText={timeText}
            locationText={locationText}
            locationKnown={locationKnown}
            onRefetch={() => void agenda.refetch()}
            onBeginDecision={beginDecision}
            onOpenEditor={openEditor}
          />
        )}
        {extraPicker && (
          <ExtraPickerModal
            extraSources={extraSources}
            canAddExtra={canAddExtra}
            extraClosedAfterEndDate={extraClosedAfterEndDate}
            agendaRefreshNotice={agendaRefreshNotice}
            onClose={() => setExtraPicker(false)}
            onChoose={openEditor}
          />
        )}
        {editor && (
          <SessionPlanningEditor
            key={`${editorGeneration}:${editor.mode}:${editor.cohort.id}:${editor.cohort.version}:${editor.request?.version ?? editor.suggestion?.id ?? ""}`}
            editor={editor}
            schoolCalendarDays={data.schoolCalendarDays}
            tutoringPauses={data.tutoringPauses ?? []}
            timeZone={data.timeZone}
            termEndDate={termEndDate}
            blocked={blocked || isCancelEditorBlocked(editor, data, now)}
            working={working}
            error={error}
            readFailed={!!agenda.error}
            retrying={agenda.isFetching}
            onClearError={clearError}
            onRetry={() => void agenda.refetch()}
            onReload={() => void reloadEditor()}
            onClose={() => {
              if (!working) {
                setEditor(null);
                clearError();
              }
            }}
            onCommit={(value) =>
              commit(() => {
                if (editor.mode === "cancel")
                  return proposeCancellation.mutateAsync({
                    cohortId: editor.cohort.id,
                    expectedVersion: editor.cohort.version,
                    clientKey: value.clientKey,
                    scope: value.scope,
                    tuteeId: value.scope === "ONE" ? value.tuteeId : undefined,
                  });
                if (editor.sourcePairingId)
                  return propose.mutateAsync({
                    pairingId: editor.sourcePairingId,
                    expectedTuteeIds: editor.cohort.tutees.map(
                      (person) => person.id,
                    ),
                    date: value.date,
                    startMin: value.startMin,
                    roomId: value.online ? null : value.roomId,
                    online: value.online,
                    clientKey: value.clientKey,
                    scope: value.scope,
                    tuteeId: value.scope === "ONE" ? value.tuteeId : undefined,
                    kind: "EXTRA",
                  });
                const common = {
                  cohortId: editor.cohort.id,
                  expectedVersion: editor.cohort.version,
                  date: value.date,
                  startMin: value.startMin,
                  roomId: value.online ? null : value.roomId,
                  online: value.online,
                  clientKey: value.clientKey,
                  ...(editor.pausedOnly ? { pausedOnly: true } : {}),
                };
                if (editor.mode === "suggest")
                  return suggest.mutateAsync({
                    ...common,
                    ...(value.tuteeId ? { tuteeId: value.tuteeId } : {}),
                  });
                if (
                  editor.mode === "alternative" &&
                  editor.request?.currentOffer
                )
                  return respond.mutateAsync({
                    requestId: editor.request.id,
                    offerId: editor.request.currentOffer.id,
                    expectedVersion: editor.request.version,
                    decision: "REJECT",
                    alternative: {
                      date: value.date,
                      startMin: value.startMin,
                      roomId: value.online ? null : value.roomId,
                      online: value.online,
                    },
                    clientKey: value.clientKey,
                  });
                return propose.mutateAsync({
                  ...common,
                  scope: value.scope,
                  tuteeId: value.scope === "ONE" ? value.tuteeId : undefined,
                  kind: editor.kind ?? "RESCHEDULE",
                  // Agreement carries forward only when the reviewed allocation
                  // still exactly matches the learner's original suggestion.
                  suggestionId:
                    editor.suggestion?.date === value.date &&
                    editor.suggestion.startMin === value.startMin &&
                    editor.suggestion.online === value.online &&
                    editor.suggestion.roomId === value.roomId
                      ? editor.suggestion.id
                      : undefined,
                });
              }, editor.mode === "cancel")
            }
          />
        )}
        {decisionReview && (
          <DecisionReviewModal
            decisionReview={decisionReview}
            now={now}
            working={working}
            blocked={blocked}
            fetching={agenda.isFetching}
            error={error}
            errorSeq={errorSeq}
            onClearError={clearError}
            agendaRefreshNotice={agendaRefreshNotice}
            timeText={timeText}
            locationText={locationText}
            locationKnown={locationKnown}
            onRefetch={() => void agenda.refetch()}
            onClose={() => {
              if (!working) {
                setDecisionReview(null);
                clearError();
              }
            }}
            onConfirm={() =>
              void commit(() => {
                const request = decisionReview.request;
                const common = {
                  requestId: request.id,
                  expectedVersion: request.version,
                  clientKey: decisionReview.clientKey,
                };
                if (decisionReview.decision === "SPLIT")
                  return split.mutateAsync(common);
                if (decisionReview.decision === "FORMALIZE_SPLIT")
                  return formalizeSplit.mutateAsync(common);
                if (!request.currentOffer)
                  throw new Error(t("refreshFailed"));
                return respond.mutateAsync({
                  ...common,
                  offerId: request.currentOffer.id,
                  decision: decisionReview.decision,
                });
              })
            }
          />
        )}
        {newScheduleReview && (
          <NewScheduleReviewModal
            newScheduleReview={newScheduleReview}
            timeZone={data.timeZone}
            working={working}
            blocked={blocked}
            error={error}
            errorSeq={errorSeq}
            onClearError={clearError}
            agendaRefreshNotice={agendaRefreshNotice}
            onClose={() => {
              if (!working) {
                setNewScheduleReview(null);
                clearError();
              }
            }}
            onConfirm={() =>
              void commit(
                () =>
                  applyNewSchedule.mutateAsync({
                    cohortId: newScheduleReview.cohort.id,
                    expectedVersion: newScheduleReview.cohort.version,
                    clientKey: newScheduleReview.clientKey,
                  }),
                false,
                "applied",
              )
            }
          />
        )}
        {excuseEditor && (
          <ExcuseEditorModal
            excuseEditor={excuseEditor}
            setExcuseEditor={setExcuseEditor}
            excuseSummary={excuseSummary}
            excuseCutoff={excuseCutoff}
            timeZone={data.timeZone}
            now={now}
            working={working}
            blocked={blocked}
            error={error}
            errorIsConflict={errorIsConflict}
            errorSeq={errorSeq}
            onClearError={clearError}
            agendaRefreshNotice={agendaRefreshNotice}
            timeText={timeText}
            onReload={() => void reloadExcuseEditor()}
            onClose={() => {
              if (!working) {
                setExcuseEditor(null);
                clearError();
              }
            }}
            onNegotiateReschedule={() => {
              if (!excuseEditor || blocked) return;
              const target = excuseEditor.cohort;
              setExcuseEditor(null);
              clearError();
              openEditor({
                mode: "suggest",
                cohort: target.tutoringPaused
                  ? exceptionCohort(target)
                  : target,
                pausedOnly: target.tutoringPaused,
              });
            }}
            onSubmit={(trimmed) => {
              if (!excuseEditor || blocked || admission.current) return;
              const { cohort, expectedCohortVersion, expectedExcuseVersion } =
                excuseEditor;
              void commit(() =>
                excuseTuteeSession.mutateAsync({
                  cohortId: cohort.id,
                  reason: trimmed,
                  expectedCohortVersion,
                  expectedExcuseVersion,
                }),
              );
            }}
          />
        )}
        {excuseReview && (
          <ExcuseReviewModal
            excuseReview={excuseReview}
            setExcuseReview={setExcuseReview}
            canTutorWrite={data.canTutorWrite}
            working={working}
            blocked={blocked}
            error={error}
            errorIsConflict={errorIsConflict}
            errorSeq={errorSeq}
            onClearError={clearError}
            agendaRefreshNotice={agendaRefreshNotice}
            onReload={() => void reloadExcuseReview()}
            onClose={() => {
              if (!working) {
                setExcuseReview(null);
                clearError();
              }
            }}
            onSubmit={() => {
              if (
                !excuseReview ||
                blocked ||
                !data.canTutorWrite ||
                admission.current
              )
                return;
              const {
                excuseId,
                decision,
                note,
                expectedVersion,
                expectedCohortVersion,
              } = excuseReview;
              void commit(() =>
                reviewTuteeSessionExcuse.mutateAsync({
                  excuseId,
                  decision,
                  note: note.trim() || undefined,
                  expectedVersion,
                  expectedCohortVersion,
                }),
              );
            }}
          />
        )}
        {attendance && attendanceOpen && (
          <ProfileDialog
            size="default"
            title={t("attendanceTitle", {
              subjects: attendance.subjects.join(" + "),
            })}
            pending={attendanceBusy}
            onClose={closeAttendanceDialog}
          >
            <div ref={setAttendanceHost} />
          </ProfileDialog>
        )}
        {attendance &&
          (() => {
            const nextOverdueCohort = data.cohorts.find(
              (cohort) =>
                cohort.id !== attendance.id &&
                cohort.canRecordAttendance &&
                cohort.needsAttendance &&
                !cohort.unavailable &&
                !cohort.tutoringPaused &&
                cohort.status === "SCHEDULED",
            );
            return (
              <DynamicChunkBoundary
                initialLoader={InitialAttendanceForm}
                createLoader={createAttendanceForm}
                portalTarget={attendanceOpen ? attendanceHost : null}
                requirePortal
                render={(LoadedAttendanceForm) => (
                  <LoadedAttendanceForm
                    key={`${attendanceGeneration}:${attendance.id}`}
                    occurrence={attendance}
                    open={attendanceOpen}
                    portalTarget={attendanceOpen ? attendanceHost : null}
                    readBlocked={blocked}
                    hasNextOverdue={Boolean(nextOverdueCohort)}
                    onOpenNextOverdue={
                      nextOverdueCohort
                        ? () => {
                            if (blocked || attendanceBusy) return;
                            setAttendanceSaved(false);
                            setAttendanceReady(false);
                            setAttendanceGeneration(
                              (generation) => generation + 1,
                            );
                            setAttendance(nextOverdueCohort);
                            setAttendanceOpen(true);
                          }
                        : undefined
                    }
                    onReady={handleAttendanceReady}
                    onClose={closeAttendanceDialog}
                    onSaved={() => setAttendanceSaved(true)}
                    onBusyChange={setAttendanceBusy}
                    onRetry={() => void agenda.refetch()}
                    onReload={() => void reloadAttendance()}
                  />
                )}
              />
            );
          })()}
        {nextAttendance && (
          <SwitchAttendanceModal
            attendanceBusy={attendanceBusy}
            onClose={() => setNextAttendance(null)}
            onResume={() => {
              setNextAttendance(null);
              setAttendanceOpen(true);
            }}
            onDiscard={() => {
              setAttendance(nextAttendance);
              setAttendanceSaved(false);
              setAttendanceReady(false);
              setNextAttendance(null);
              setAttendanceOpen(true);
            }}
          />
        )}
      </section>
    </>
  );
}

function AgendaTabs(
  props: React.ComponentProps<
    typeof SectionTabs<"week" | "needsAttendance">
  > & { unified: boolean },
) {
  const { unified, ...tabs } = props;
  return unified ? <div>{props.children}</div> : <SectionTabs {...tabs} />;
}
