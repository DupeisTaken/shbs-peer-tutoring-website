"use client";

import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import dynamic from "next/dynamic";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { ProfileDialog } from "./profile-dialog";
import { Button, ChoiceButton } from "./ui/button";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "./ui/dynamic-boundary";
import { FieldError, useFormValidation } from "./ui/form-validation";
import {
  isCohortInHistoryAgenda,
  isCohortInUpcomingAgenda,
  sessionDeepLinkView,
  type ScheduleView,
  type SchedulePreviewItem,
} from "~/lib/schedule-overview";
import { Modal } from "./ui/modal";
import {
  FilterToolbar,
  ChangeReview,
  FormActions,
  InlineNotice,
  StatePanel,
} from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { SectionTabs } from "./ui/section-tabs";
import { StatusToast } from "./ui/top-toast";
import { useSessionAccessDenied } from "./session-view-state";
import { useVisibilityAwareInterval } from "./use-idle-poll";
import { useSchedulePollSync } from "./use-schedule-poll-sync";
import {
  SessionPlanTimeFields,
  type SessionPlanTime,
} from "./session-plan-time";
import { SessionCoordinateMessage } from "./session-coordinate-message";
import { SessionCalendarSubscription } from "./session-calendar-subscription";
import { programDateKey } from "~/lib/program-time";
import {
  EXTRA_SOURCE_PLAN_KIND,
  isOddSessionTime,
  PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  SESSION_REFRESH_BOUNDARY_ERROR,
} from "~/lib/session-planning";
import { CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR } from "~/lib/policy-evidence";
import {
  localizeAccountError,
  localizeAccountErrorOrFallback,
} from "~/lib/account-error-message";
import { pairingScheduleText } from "~/lib/pairing-schedule";
import { formatWeekday, minToHm } from "~/lib/time";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import {
  DEFAULT_TUTEE_EXCUSE_CUTOFF_CONFIG,
  canSelfExcuseBeforeCutoff,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import { REDS_FOR_REMOVAL } from "~/lib/discipline";
import {
  DisciplineCardIndicator,
  DisciplineSlots,
} from "./discipline-slots";
import { FieldRequirement } from "./field-requirement";
import { focusVisibleContext } from "./focus-visible-context";
import { AgendaBadge, AgendaEventCard } from "./agenda-event-card";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

const createAttendanceForm = () =>
  dynamic(
    () =>
      import("~/app/(tutor)/_components/attendance-form").then(
        (module) => module.AttendanceForm,
      ),
    { loading: (props) => <DynamicLoadingStatus {...props} /> },
  );
const InitialAttendanceForm = createAttendanceForm();

type Agenda = RouterOutputs["sessionPlanning"]["agenda"];
export type AgendaCohort = Agenda["cohorts"][number];
export type SupplementalScheduleEvent = {
  id: string;
  startsAt: Date;
  content: ReactNode;
};
export type SessionOverview = {
  canAddExtra: boolean;
  extraSourceUnavailable: boolean;
  extraClosedAfterEndDate?: string | null;
  openExtra: () => void;
  items: (SchedulePreviewItem & {
    title: string;
    detail: string;
    action: ReactNode;
  })[];
};

type PlanningRequest = Agenda["requests"][number];
type Suggestion = Agenda["suggestions"][number];
type ExtraPairingSource = NonNullable<Agenda["extraPairingSources"]>[number];
type Editor = {
  mode: "suggest" | "propose" | "alternative" | "cancel";
  cohort: AgendaCohort;
  request?: PlanningRequest;
  suggestion?: Suggestion;
  kind?: "RESCHEDULE" | "EXTRA";
  pausedOnly?: boolean;
  sourcePairingId?: string;
};

function exceptionCohort(cohort: AgendaCohort): AgendaCohort {
  return {
    ...cohort,
    tutees: (cohort.pausedTutees ?? []).map((person) => ({ ...person, excuse: null })),
  };
}

function pairingExtraSourceToCohort(source: ExtraPairingSource): AgendaCohort {
  return {
    id: `pairing:${source.primaryPairingId}`,
    planId: "",
    version: 1,
    date: source.defaultDate,
    startMin: source.defaultStartMin,
    endMin: source.defaultStartMin + 45,
    startsAt: new Date(0),
    endsAt: new Date(0),
    roomId: source.roomId,
    roomName: source.roomName,
    online: false,
    kind: EXTRA_SOURCE_PLAN_KIND,
    rescheduled: false,
    schoolClosed: false,
    unavailable: false,
    status: "CANCELLED",
    subjects: source.subjects,
    pairingIds: source.pairingIds,
    primaryPairingId: source.primaryPairingId,
    recurringSchedule: source.recurringSchedule,
    tutorId: "",
    tutorName: "",
    tutees: source.tutees.map((person) => ({ ...person, excuse: null })),
    needsAttendance: false,
    canRecordAttendance: false,
  };
}

/** The clock explains a persisted deadline. Only a server read can settle consent. */
export function SessionResponseDeadline({
  deadline,
  deliveredAt,
  cutoffAt,
  now,
  requiresExplicitAcceptance = false,
}: {
  deadline: Date | null;
  deliveredAt: Date | null;
  cutoffAt?: Date;
  now: Date;
  requiresExplicitAcceptance?: boolean;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();
  // Exception consent is required even before transport accepts its notice.
  if (!deliveredAt && !requiresExplicitAcceptance)
    return <p className="text-sm text-amber-900">{t("deliveryPending")}</p>;
  if (!deadline || requiresExplicitAcceptance)
    return (
      <p className="text-sm text-amber-900">
        {requiresExplicitAcceptance && <span className="mb-1 block font-medium">{t("requiresExplicit")}</span>}
        {t("explicitBy", {
          deadline: cutoffAt
            ? format.dateTime(cutoffAt, {
                dateStyle: "medium",
                timeStyle: "short",
              })
            : "—",
        })}
      </p>
    );
  const minutes = Math.max(
    0,
    Math.ceil((deadline.getTime() - now.getTime()) / 60_000),
  );
  return (
    <div className="space-y-1 text-sm">
      <p>
        {t("respondBy", {
          deadline: format.dateTime(deadline, {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        })}
      </p>
      <p className="muted">
        {minutes
          ? t("remaining", {
              hours: Math.floor(minutes / 60),
              minutes: minutes % 60,
            })
          : t("checking")}
      </p>
    </div>
  );
}

function cohortLabel(cohort: AgendaCohort, fallback: string) {
  // Unavailable arrangements can omit subjects; every reader still needs a label.
  return cohort.subjects.join(" + ") || fallback;
}

function isConflictError(failure: unknown): boolean {
  if (!failure || typeof failure !== "object") return false;
  const data = (failure as { data?: { code?: unknown } }).data;
  if (data?.code === "CONFLICT") return true;
  return failure instanceof Error && failure.message === "CONFLICT";
}

/** Parse a stored YYYY-MM-DD program calendar date in UTC so display never shifts days. */
function parseCalendarDate(dateKey: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const parsed = new Date(`${dateKey}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === dateKey
    ? parsed
    : null;
}

/** One owner keeps editors, accepted receipts and attendance drafts alive across agenda refreshes. */
export function SessionAgenda({
  role,
  preview = false,
  pollManaged = false,
  supplementalEvents = [],
  heading,
  view = "upcoming",
  onViewChange,
  renderOverview,
  pagination,
}: {
  role: "tutor" | "tutee";
  preview?: boolean;
  /** True when a parent workspace (e.g. `TutorSchedule`) owns the shared fingerprint poller. */
  pollManaged?: boolean;
  /** Authorized personal sources supply display only; their controllers own every action. */
  supplementalEvents?: readonly SupplementalScheduleEvent[];
  heading?: string;
  view?: ScheduleView;
  onViewChange?: (view: ScheduleView) => void;
  renderOverview?: (overview: SessionOverview) => ReactNode;
  pagination?: ReactNode;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();
  const locale = useLocale();
  const u = useTranslations("unifiedSchedule");
  const eventText = useTranslations("agendaEvents");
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
  const [decisionReview, setDecisionReview] = useState<{
    request: PlanningRequest;
    decision: "ACCEPT" | "REJECT" | "SPLIT" | "FORMALIZE_SPLIT";
    clientKey: string;
  } | null>(null);
  const [newScheduleReview, setNewScheduleReview] = useState<{
    cohort: AgendaCohort;
    move: NonNullable<AgendaCohort["newScheduleMove"]>;
    clientKey: string;
  } | null>(null);
  const [excuseEditor, setExcuseEditor] = useState<{
    cohort: AgendaCohort;
    expectedCohortVersion: number;
    expectedExcuseVersion: number | null;
    step: "summary" | "form";
    reason: string;
    attempted: boolean;
  } | null>(null);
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
  const excuseStep = excuseEditor?.step ?? null;
  const excuseSummaryFocusRef = useRef<HTMLDivElement>(null);
  const [excuseReview, setExcuseReview] = useState<{
    cohort: AgendaCohort;
    tuteeName: string;
    excuseId: string;
    expectedVersion: number;
    expectedCohortVersion: number;
    reason: string;
    decision: "APPROVE" | "REJECT";
    note: string;
  } | null>(null);
  const excuseReasonId = useId();
  const excuseReasonErrorId = useId();
  const excuseNoteId = useId();
  useEffect(() => {
    if (!excuseStep) return;
    if (excuseStep === "form") {
      document.getElementById(excuseReasonId)?.focus();
    } else {
      excuseSummaryFocusRef.current?.focus();
    }
  }, [excuseStep, excuseReasonId]);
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
  }, [agenda.data, history.data, historyDenied, role, denied, preview, onViewChange, now]);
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
      if (
        (editor.mode === "propose" || editor.mode === "cancel") &&
        !result.data.canTutorWrite
      ) {
        setEditor(null);
        clearError();
        return;
      }
      if (editor.sourcePairingId) {
        const latestSource = (result.data.extraPairingSources ?? []).find(
          (item) =>
            item.primaryPairingId === editor.sourcePairingId ||
            item.pairingIds.includes(editor.sourcePairingId!),
        );
        if (!latestSource) {
          setEditor(null);
          clearError();
          return;
        }
        setEditor({
          ...editor,
          cohort: pairingExtraSourceToCohort(latestSource),
          sourcePairingId: latestSource.primaryPairingId,
        });
        setEditorGeneration((value) => value + 1);
        clearError();
        return;
      }
      const cohort = result.data.cohorts.find(
        (item) => item.id === editor.cohort.id,
      );
      const request = editor.request
        ? result.data.requests.find((item) => item.id === editor.request!.id)
        : undefined;
      const suggestion = editor.suggestion
        ? result.data.suggestions.find(
            (item) => item.id === editor.suggestion!.id,
          )
        : undefined;
      if (editor.suggestion && !suggestion) {
        // The suggestion became obsolete (e.g. a group split bumped the cohort
        // version). Close the stale Formalize modal so the tutor sees the
        // refreshed agenda instead of retrying an impossible suggestion ID.
        setEditor(null);
        clearError();
        return;
      }
      if ((editor.request && !request) || !cohort) {
        setEditor(null);
        clearError();
        return;
      }
      if (
        editor.mode === "alternative" &&
        (request?.status !== "PENDING" ||
          !request.currentOffer?.canReject ||
          request.kind === "CANCEL" ||
          (request.scope === "ONE" && request.stage >= 3) ||
          cohort.unavailable)
      ) {
        setEditor(null);
        clearError();
        return;
      }
      if (
        editor.mode === "propose" &&
        editor.kind === "EXTRA" &&
        (result.data.extraSessionWindow?.allowed === false ||
          (!!result.data.extraSessionWindow?.endDate &&
            cohort.date > result.data.extraSessionWindow.endDate))
      ) {
        setEditor(null);
        clearError();
        return;
      }
      if (
        editor.pausedOnly &&
        (cohort.unavailable ||
          !cohort.canArrangeException ||
          !cohort.pausedTutees?.length)
      ) {
        // The tutoring pause was lifted or the exception audience disappeared.
        // Close the stale paused modal instead of reloading an empty roster.
        setEditor(null);
        clearError();
        return;
      }
      if (
        !editor.pausedOnly &&
        editor.mode !== "alternative" &&
        (cohort.unavailable ||
          cohort.status !== "SCHEDULED" ||
          !cohort.tutees.length ||
          new Date(cohort.startsAt).getTime() <= Date.now() ||
          (editor.mode === "cancel" &&
            (cohort.kind !== "EXTRA" ||
              result.data.requests.some(
                (item) =>
                  item.cohortId === cohort.id &&
                  item.kind !== "EXTRA" &&
                  (item.status === "PENDING" ||
                    item.status === "SPLIT_REQUESTED"),
              ))))
      ) {
        setEditor(null);
        clearError();
        return;
      }
      setEditor({
        ...editor,
        cohort: editor.pausedOnly ? exceptionCohort(cohort) : cohort,
        request,
        suggestion,
      });
      setEditorGeneration((value) => value + 1);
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
  async function reloadAgendaAfterConflict() {
    if (admission.current || working) return;
    admission.current = true;
    setWorking(true);
    try {
      await settleRefreshes([
        () => agenda.refetch({ throwOnError: true }).then(() => undefined),
        ...(role === "tutee" && utils?.student?.me
          ? [() => invalidateAndReport(utils.student.me)]
          : []),
        ...(role === "tutee" && utils?.sessionPlanning?.tuteeExcuseSummary
          ? [() => invalidateAndReport(utils.sessionPlanning.tuteeExcuseSummary)]
          : []),
      ]);
      clearError();
    } catch {
      /* Keep the conflict notice visible until a refresh succeeds. */
    } finally {
      admission.current = false;
      setWorking(false);
    }
  }
  async function refreshAccepted(target: "agenda" | "applied" = savedRefreshTarget) {
    setWorking(true);
    try {
      if (target === "applied") {
        await settleRefreshes([
          () => agenda.refetch({ throwOnError: true }).then(() => undefined),
          ...(onViewChange && view !== "upcoming" && !historyDenied
            ? [() => history.refetch({ throwOnError: true }).then(() => undefined)]
            : []),
          () =>
            utils?.tutor?.schedule
              ? invalidateAndReport(utils.tutor.schedule)
              : Promise.resolve(),
          () =>
            utils?.tutor?.myPairings
              ? invalidateAndReport(utils.tutor.myPairings)
              : Promise.resolve(),
          () =>
            role === "tutee" && utils?.student?.me
              ? invalidateAndReport(utils.student.me)
              : Promise.resolve(),
          () =>
            role === "tutee" && utils?.sessionPlanning?.tuteeExcuseSummary
              ? invalidateAndReport(utils.sessionPlanning.tuteeExcuseSummary)
              : Promise.resolve(),
        ]);
      } else {
        await settleRefreshes([
          () => agenda.refetch({ throwOnError: true }).then(() => undefined),
          ...(role === "tutee" && utils?.student?.me
            ? [() => invalidateAndReport(utils.student.me)]
            : []),
          ...(role === "tutee" && utils?.sessionPlanning?.tuteeExcuseSummary
            ? [() => invalidateAndReport(utils.sessionPlanning.tuteeExcuseSummary)]
            : []),
        ]);
      }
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
  const extraSessionWindow = !denied ? agenda.data?.extraSessionWindow : undefined;
  const termEndDate = extraSessionWindow?.endDate ?? null;
  const extraWindowAllowed = extraSessionWindow?.allowed ?? true;
  const extraClosedAfterEndDate =
    extraSessionWindow?.closedReason === "term_ended"
      ? extraSessionWindow.endDate
      : null;
  const pausedExtraSources = useMemo(
    () =>
      extraWindowAllowed
        ? safeCohorts
            .filter(
              (cohort) =>
                cohort.canArrangeException &&
                (!termEndDate || cohort.date <= termEndDate),
            )
            .map((cohort) => ({
              ...cohort,
              tutees: (cohort.pausedTutees ?? []).map((p) => ({
                ...p,
                excuse: null,
              })),
              tutoringPaused: true,
              pausedOnly: true,
              sourcePairingId: undefined as string | undefined,
            }))
        : [],
    [extraWindowAllowed, safeCohorts, termEndDate],
  );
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
  const pastCohorts = useMemo(
    () =>
      onViewChange && view !== "upcoming" && !historyDenied
        ? (history.data?.pages.flatMap((page) => page.cohorts) ?? [])
        : [],
    [onViewChange, view, historyDenied, history.data?.pages],
  );
  const allCohorts = useMemo(() => {
    const cohorts = agenda.data?.cohorts ?? [];
    const pastById = new Map(pastCohorts.map((row) => [row.id, row]));
    const merged = new Map<string, AgendaCohort>();
    for (const row of pastCohorts) merged.set(row.id, row);
    for (const cohort of cohorts) {
      const captured =
        cohort.status === "CANCELLED" ? pastById.get(cohort.id) : undefined;
      merged.set(
        cohort.id,
        captured
          ? {
              ...cohort,
              subjects: captured.subjects,
              tutees: captured.tutees,
            }
          : cohort,
      );
    }
    return [...merged.values()];
  }, [pastCohorts, agenda.data?.cohorts]);
  const normalExtraSources = extraWindowAllowed
    ? safeCohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
          cohort.status === "SCHEDULED" &&
          cohort.startsAt > now &&
          (!termEndDate || cohort.date <= termEndDate) &&
          !cohort.unavailable &&
          !!cohort.primaryPairingId &&
          cohort.tutees.length > 0,
      )
    : [];
  // Active pairings/groups without a future scheduled regular session covering
  // their full active roster (e.g., during a multi-week school holiday break
  // while the quarter continues, or when a regular occurrence was partially
  // cancelled) remain selectable for proposing extra sessions.
  const regularNormalExtraSources = normalExtraSources.filter(
    (cohort) => cohort.kind === "REGULAR",
  );
  const pairingExtraSources = extraWindowAllowed
    ? (!denied ? (agenda.data?.extraPairingSources ?? []) : []).filter(
        (source) =>
          !regularNormalExtraSources.some(
            (cohort) =>
              source.pairingIds.every((id) => cohort.pairingIds.includes(id)) &&
              source.tutees.every((person) =>
                cohort.tutees.some((member) => member.id === person.id),
              ),
          ),
      )
    : [];
  const extraSources = extraWindowAllowed
    ? [
        ...normalExtraSources.map((cohort) => ({
          ...cohort,
          pausedOnly: false,
          sourcePairingId: undefined as string | undefined,
        })),
        ...pairingExtraSources.map((source) => ({
          ...pairingExtraSourceToCohort(source),
          pausedOnly: false,
          sourcePairingId: source.primaryPairingId,
        })),
        ...pausedExtraSources,
      ]
    : [];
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
  const visible = onViewChange
    ? allCohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
          (view === "all" ||
            (view === "history"
              ? isCohortInHistoryAgenda(cohort, now)
              : isCohortInUpcomingAgenda(cohort, now, {
                  start: data.windowStart,
                  end: data.windowEnd,
                }))),
      )
    : data.cohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
          ((!preview && cohort.id === linkedCohortId) ||
            // Suppressed sources still support extras and retained history, but do
            // not represent a confirmed lesson or an attendance duty in this list.
            (!cohort.tutoringPaused &&
              (cohort.status === "SCHEDULED" ||
                (!preview && cohort.status === "RECORDED")) &&
              (tab === "needsAttendance"
                ? cohort.needsAttendance
                : cohort.needsAttendance ||
                  (cohort.date >= data.windowStart &&
                    cohort.date <= data.windowEnd)))),
      );
  const shown = preview ? visible.slice(0, 3) : visible;
  // Historical rows never grant write authority. An overlapping stable agenda row
  // wins by ID so an unfinished attendance draft still uses its captured source.
  const timeline = [
    ...shown.map((cohort) => ({
      id: `session:${cohort.id}`,
      startsAt: cohort.startsAt,
      cohort,
    })),
    ...(onViewChange || tab === "week"
      ? otherEvents.filter((event) => {
          if (onViewChange) return true;
          const date = programDateKey(event.startsAt, data.timeZone);
          return date >= data.windowStart && date <= data.windowEnd;
        })
      : []),
  ].sort(
    (a, b) =>
      (onViewChange && view !== "upcoming" ? -1 : 1) *
        (a.startsAt.getTime() - b.startsAt.getTime()) ||
      a.id.localeCompare(b.id),
  );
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
      ? data.suggestions.flatMap((suggestion) => {
          const cohort = data.cohorts.find(
            (item) => item.id === suggestion.cohortId,
          );
          if (!cohort || cohort.unavailable) return [];
          if (cohort.status !== "SCHEDULED" && !cohort.canArrangeException) {
            return [];
          }
          if (new Date(cohort.startsAt).getTime() <= now.getTime()) {
            return [];
          }
          if (
            typeof suggestion.sourceVersion === "number" &&
            suggestion.sourceVersion !== cohort.version
          ) {
            return [];
          }
          const pausedOnly = cohort.pausedTutees?.some(
            (person) => person.id === suggestion.tuteeId,
          );
          if (
            !pausedOnly &&
            !cohort.tutees.some((person) => person.id === suggestion.tuteeId)
          )
            return [];
          return [{ suggestion, cohort, pausedOnly }];
        })
      : [];
  const renderRequestCard = (request: (typeof data.requests)[number]) => {
    const offer = request.currentOffer;
    const response = offer?.myResponse;
    const cohort = data.cohorts.find((item) => item.id === request.cohortId);
    const canRespond =
      request.status === "PENDING" && response?.state === "PENDING";
    const canRequestSplit =
      request.status === "PENDING" &&
      request.kind !== "CANCEL" &&
      request.scope === "ALL" &&
      Boolean(offer?.canRequestSplit);
    return (
      <article
        key={request.id}
        id={`request-${request.id}`}
        tabIndex={-1}
        className="card scroll-mt-6 space-y-3 p-4 sm:p-5"
      >
        <div className="flex flex-wrap justify-between gap-2">
          <h4 className="font-semibold">
            {cohort
              ? cohortLabel(cohort, t("scheduleUnavailable"))
              : t("requests")}{" "}
            · {t(request.scope === "ALL" ? "all" : "one")}
          </h4>
          <span className="badge-slate">{t(`status.${request.status}`)}</span>
        </div>
        <p className="text-sm font-medium">
          {t(
            request.kind === "CANCEL"
              ? "cancellationRequest"
              : request.kind === "EXTRA"
                ? "extra"
                : "rescheduled",
          )}
        </p>
        <p className="muted text-sm">
          {t(
            request.kind === "CANCEL"
              ? request.status === "PENDING"
                ? "cancellationPendingHelp"
                : "cancellationHelp"
              : request.scope === "ALL"
                ? "allFlow"
                : "oneFlow",
          )}
        </p>
        {request.scope === "ONE" && request.kind !== "CANCEL" && (
          <p className="text-sm font-medium">
            {t(
              `stage.${request.stage === 1 ? "A" : request.stage === 2 ? "B" : "C"}`,
            )}
          </p>
        )}
        {offer && (
          <>
            {request.kind !== "CANCEL" && offer.schoolClosed && (
              <InlineNotice tone="warning">
                {t("schoolClosedProposal")}
              </InlineNotice>
            )}
            <p>
              {t(request.kind === "CANCEL" ? "sessionToCancel" : "proposed")}:{" "}
              {timeText(offer.startsAt, offer.endsAt)}
            </p>
            <p>
              {t("location")}: {locationText(offer)}
            </p>
            {!locationKnown(offer) && (
              <Button
                disabled={working || agenda.isFetching}
                onClick={() => void agenda.refetch()}
              >
                {t("retry")}
              </Button>
            )}
            {cohort && request.kind === "RESCHEDULE" && (
              <p className="muted text-sm">
                {t("before")}: {timeText(cohort.startsAt, cohort.endsAt)}
              </p>
            )}
            <ul className="space-y-2" aria-label={t("responses")}>
              {offer.responses.map((item) => (
                <li key={item.actorKey} className="space-y-1">
                  <p className="text-sm">
                    {item.name} ·{" "}
                    {t(
                      item.acceptedBy === "TIMEOUT"
                        ? "status.AUTO_ACCEPTED"
                        : `status.${item.state}`,
                    )}
                  </p>
                  {request.status === "PENDING" && item.state === "PENDING" && (
                    <SessionResponseDeadline
                      deadline={item.deadline}
                      deliveredAt={item.deliveredAt}
                      cutoffAt={offer.cutoffAt}
                      now={now}
                      requiresExplicitAcceptance={
                        offer.requiresExplicitAcceptance
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          </>
        )}
        {(canRespond || canRequestSplit) && offer && (
          <div className="flex flex-wrap gap-2">
            {canRespond && (
              <>
                <Button
                  disabled={blocked}
                  onClick={() => beginDecision(request, "ACCEPT")}
                >
                  {t(
                    request.kind === "CANCEL" ? "acceptCancellation" : "accept",
                  )}
                </Button>
                {offer.canReject && (
                  <Button
                    disabled={blocked || !cohort}
                    onClick={() => {
                      if (
                        request.kind === "CANCEL" ||
                        (request.scope === "ONE" && request.stage === 3)
                      )
                        beginDecision(request, "REJECT");
                      else if (cohort)
                        openEditor({
                          mode: "alternative",
                          request,
                          cohort,
                        });
                    }}
                  >
                    {t(
                      request.kind === "CANCEL"
                        ? "declineCancellation"
                        : request.scope === "ONE" && request.stage === 3
                          ? "finalReject"
                          : "alternative",
                    )}
                  </Button>
                )}
              </>
            )}
            {canRequestSplit && (
              <Button
                disabled={blocked}
                onClick={() => beginDecision(request, "SPLIT")}
              >
                {t("requestSeparate")}
              </Button>
            )}
          </div>
        )}
        {request.status === "SPLIT_REQUESTED" && (
          <>
            <p className="muted text-sm">{t("splitHelp")}</p>
            {role === "tutor" && (
              <Button
                disabled={blocked}
                onClick={() => beginDecision(request, "FORMALIZE_SPLIT")}
              >
                {t("formalizeSplit")}
              </Button>
            )}
          </>
        )}
      </article>
    );
  };
  const isFilteredEmpty =
    !timeline.length &&
    (onViewChange ? view !== "all" : tab === "needsAttendance");
  const timeText = (startsAt: Date, endsAt: Date) =>
    `${format.dateTime(startsAt, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} – ${format.dateTime(endsAt, { hour: "2-digit", minute: "2-digit" })}`;
  const exceptionScheduleText = (cohort: AgendaCohort) => {
    const parsedDate = parseCalendarDate(cohort.date);
    if (!parsedDate) {
      return cohort.recurringSchedule
        ? pairingScheduleText(
            cohort.recurringSchedule,
            t("scheduleUnavailable"),
            locale,
          )
        : t("scheduleUnavailable");
    }
    const isoDay = ((parsedDate.getUTCDay() + 6) % 7) + 1;
    // Paused exception rows target one paused dated occurrence rather than a
    // recurring weekly slot, so place the exact calendar date before its weekday.
    return (
      <time dateTime={cohort.date}>
        {`${format.dateTime(parsedDate, {
          dateStyle: "medium",
          timeZone: "UTC",
        })} · ${formatWeekday(isoDay, locale)} ${minToHm(cohort.startMin)}–${minToHm(cohort.endMin)}`}
      </time>
    );
  };
  const excuseCutoff =
    data.tuteeExcuseCutoff ?? DEFAULT_TUTEE_EXCUSE_CUTOFF_CONFIG;
  const excuseEditingExisting = Boolean(
    excuseEditor && isActiveTuteeExcuse(excuseEditor.cohort.myExcuse?.status),
  );
  const excuseOnTime = Boolean(
    excuseEditor &&
      (excuseEditingExisting
        ? isEffectiveTuteeExcuse(excuseEditor.cohort.myExcuse?.status)
        : canSelfExcuseBeforeCutoff(excuseEditor.cohort.startsAt, now, {
            ...excuseCutoff,
            timeZone: excuseEditor.cohort.timeZone ?? data.timeZone,
            sessionDate: excuseEditor.cohort.date,
          })),
  );
  const excuseCutoffTime = minToHm(excuseCutoff.cutoffMinutes);
  const excuseCutoffHelpText = (() => {
    if (excuseCutoff.cutoffDays <= 0) {
      return excuseOnTime
        ? t("excuseOnTimeBeforeStartHelp")
        : t("excuseLateAfterStartHelp");
    }
    if (excuseCutoff.cutoffDays === 1) {
      if (excuseCutoff.cutoffTimeEnabled) {
        return excuseOnTime
          ? t("excuseOnTimeDayBeforeAtTimeHelp", { time: excuseCutoffTime })
          : t("excuseLateDayBeforeAtTimeHelp", { time: excuseCutoffTime });
      }
      return excuseOnTime
        ? t("excuseOnTimeBeforeDayHelp")
        : t("excuseLateBeforeDayHelp");
    }
    if (excuseCutoff.cutoffTimeEnabled) {
      return excuseOnTime
        ? t("excuseOnTimeDaysBeforeAtTimeHelp", {
            days: excuseCutoff.cutoffDays,
            time: excuseCutoffTime,
          })
        : t("excuseLateDaysBeforeAtTimeHelp", {
            days: excuseCutoff.cutoffDays,
            time: excuseCutoffTime,
          });
    }
    return excuseOnTime
      ? t("excuseOnTimeDaysBeforeHelp", { days: excuseCutoff.cutoffDays })
      : t("excuseLateDaysBeforeHelp", { days: excuseCutoff.cutoffDays });
  })();
  const excuseSummaryData = excuseSummary.data;
  const excuseWillAwardRedCard = Boolean(
    !excuseEditingExisting && excuseSummaryData?.willAwardRedCard,
  );
  const excuseWillTriggerRemoval = Boolean(
    !excuseEditingExisting && excuseSummaryData?.willTriggerRemoval,
  );
  const excuseSessionStarted = Boolean(
    excuseEditor && excuseEditor.cohort.startsAt <= now,
  );
  const excuseCanNegotiateReschedule = Boolean(
    excuseEditor &&
      !excuseSessionStarted &&
      !excuseEditor.cohort.unavailable &&
      (excuseEditor.cohort.status === "SCHEDULED" ||
        excuseEditor.cohort.canArrangeException),
  );
  const excuseThreshold = excuseSummaryData?.excusedAbsencesPerRedCard ?? 0;
  const excuseRemainingBefore =
    excuseSummaryData?.disciplineEnabled && excuseThreshold > 0
      ? (excuseSummaryData.excusesUntilNextRedCard ?? excuseThreshold)
      : null;
  const excuseRemainingAfter =
    excuseRemainingBefore !== null
      ? Math.max(0, excuseRemainingBefore - 1)
      : null;
  function closeExcuseModal() {
    if (!working) {
      setExcuseEditor(null);
      clearError();
    }
  }
  function closeExcuseReviewModal() {
    if (!working) {
      setExcuseReview(null);
      clearError();
    }
  }
  function startExcuseRescheduleNegotiation() {
    if (!excuseEditor || blocked) return;
    const target = excuseEditor.cohort;
    setExcuseEditor(null);
    clearError();
    openEditor({
      mode: "suggest",
      cohort: target.tutoringPaused
        ? {
            ...target,
            tutees: (target.pausedTutees ?? []).map((p) => ({
              ...p,
              excuse: null,
            })),
          }
        : target,
      pausedOnly: target.tutoringPaused,
    });
  }
  function submitExcuseForm() {
    if (!excuseEditor || blocked || admission.current) return;
    const trimmed = excuseEditor.reason.trim();
    if (!trimmed) {
      clearError();
      setExcuseEditor((prev) => (prev ? { ...prev, attempted: true } : null));
      document.getElementById(excuseReasonId)?.focus();
      return;
    }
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
  }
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
              <SessionCalendarSubscription />
            </div>
          )}
        </div>
        {feedback}
        {data.notices
          .filter(
            (notice) =>
              notice.actionRequired && notice.event === "deadline_missed",
          )
          .map((notice) => {
            const context = notice.context;
            const timeZone = context.timeZone ?? data.timeZone;
            const noticeTime = (value: string) =>
              format.dateTime(new Date(value), {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone,
              });
            return (
              <InlineNotice key={notice.id} tone="warning" announcement="alert">
                <p className="font-semibold">{t("deadlineMissedTitle")}</p>
                <p className="mt-1">{t("deadlineMissedHelp")}</p>
                <div className="mt-2 space-y-1">
                  {context.subjectLabel && (
                    <p className="font-medium">{context.subjectLabel}</p>
                  )}
                  {context.originalStartsAt && (
                    <p>
                      {t("before")}:{" "}
                      <time dateTime={context.originalStartsAt}>
                        {noticeTime(context.originalStartsAt)}
                      </time>
                    </p>
                  )}
                  {context.startsAt && (
                    <p>
                      {t("proposed")}:{" "}
                      <time dateTime={context.startsAt}>
                        {noticeTime(context.startsAt)}
                      </time>
                      {context.endsAt && (
                        <>
                          {" "}
                          –{" "}
                          <time dateTime={context.endsAt}>
                            {format.dateTime(new Date(context.endsAt), {
                              hour: "2-digit",
                              minute: "2-digit",
                              timeZone,
                            })}
                          </time>
                        </>
                      )}
                    </p>
                  )}
                  <p className="text-xs">{t("zone", { timeZone })}</p>
                </div>
              </InlineNotice>
            );
          })}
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
          <section
            className="space-y-3"
            aria-labelledby="session-requests-title"
          >
            <h3
              id="session-requests-title"
              tabIndex={-1}
              className="section-title scroll-mt-6"
            >
              {t("requests")}
            </h3>
            {activeRequests.map(renderRequestCard)}
          </section>
        )}
        {!preview && usableSuggestions.length > 0 && (
          <section
            className="space-y-3"
            aria-labelledby={
              activeRequests.length > 0
                ? "session-suggestions-title"
                : "session-requests-title"
            }
          >
            <h3
              id={
                activeRequests.length > 0
                  ? "session-suggestions-title"
                  : "session-requests-title"
              }
              tabIndex={-1}
              className="section-title scroll-mt-6"
            >
              {t("suggestions")}
            </h3>
            {usableSuggestions.map(({ suggestion, cohort, pausedOnly }) => (
              <article
                key={suggestion.id}
                className="card flex flex-wrap items-center justify-between gap-3 p-4"
              >
                <p>
                  {cohortLabel(cohort, t("scheduleUnavailable"))} ·{" "}
                  {suggestion.date} ·{" "}
                  {String(Math.floor(suggestion.startMin / 60)).padStart(
                    2,
                    "0",
                  )}
                  :{String(suggestion.startMin % 60).padStart(2, "0")}
                </p>
                <Button
                  disabled={blocked}
                  onClick={() =>
                    openEditor({
                      mode: "propose",
                      cohort: pausedOnly ? exceptionCohort(cohort) : cohort,
                      pausedOnly,
                      suggestion,
                      kind: "RESCHEDULE",
                    })
                  }
                >
                  {t("formalize")}
                </Button>
              </article>
            ))}
          </section>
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
                <AgendaEventCard
                  key={cohort.id}
                  id={`session-${cohort.id}`}
                  kind={cohort.kind === "EXTRA" ? "extra" : "regular"}
                  statusTone={
                    cohort.unavailable ||
                    (role === "tutor" && cohort.needsAttendance)
                      ? "warning"
                      : cohort.status === "RECORDED"
                        ? "success"
                        : "neutral"
                  }
                  title={cohortLabel(cohort, t("scheduleUnavailable"))}
                  time={
                    <time dateTime={cohort.startsAt.toISOString()}>
                      {timeText(cohort.startsAt, cohort.endsAt)}
                    </time>
                  }
                  details={
                    <>
                      <p>
                        {role === "tutee"
                          ? cohort.tutorName
                          : (cohort.tutoringPaused ? (cohort.pausedTutees ?? []) : cohort.tutees)
                              .map((learner) => learner.name)
                              .join(", ")}
                      </p>
                      <p>
                        {cohort.online
                          ? t("online")
                          : (cohort.roomName ?? t("noRoom"))}
                      </p>
                    </>
                  }
                  badges={
                    <>
                      {cohort.tutoringPaused && (
                        <AgendaBadge tone="warning">
                          {t("tutoringPaused")}
                        </AgendaBadge>
                      )}
                      {!cohort.tutoringPaused && cohort.status === "SCHEDULED" && isRegularTutoringPaused(cohort.date, data.tutoringPauses ?? []) && (
                        <AgendaBadge>{t("exceptionScheduled")}</AgendaBadge>
                      )}
                      {cohort.needsAttendance ? (
                        <AgendaBadge
                          tone={role === "tutor" ? "warning" : "neutral"}
                        >
                          {eventText(
                            role === "tutor"
                              ? "needsAction"
                              : "awaitingAttendance",
                          )}
                        </AgendaBadge>
                      ) : (
                        !cohort.unavailable &&
                        cohort.status === "SCHEDULED" &&
                        cohort.endsAt > now && (
                          <AgendaBadge>
                            {eventText(
                              cohort.startsAt <= now
                                ? "inProgress"
                                : "upcoming",
                            )}
                          </AgendaBadge>
                        )
                      )}
                      {(role === "tutor"
                        ? cohort.allTuteesExcused
                        : isEffectiveTuteeExcuse(cohort.myExcuse?.status)) &&
                        cohort.status === "SCHEDULED" &&
                        !cohort.unavailable && (
                          <AgendaBadge tone="neutral">
                            {eventText(
                              role === "tutor" ? "allExcused" : "excused",
                            )}
                          </AgendaBadge>
                        )}
                      {role === "tutee" &&
                        cohort.status === "SCHEDULED" &&
                        !cohort.unavailable &&
                        cohort.myExcuse?.status === "PENDING_TUTOR" && (
                          <AgendaBadge tone="warning">
                            {eventText("excusePending")}
                          </AgendaBadge>
                        )}
                      {role === "tutee" &&
                        cohort.status === "SCHEDULED" &&
                        !cohort.unavailable &&
                        cohort.myExcuse?.status === "REJECTED" && (
                          <AgendaBadge tone="warning">
                            {eventText("excuseDeclined")}
                          </AgendaBadge>
                        )}
                      {role === "tutor" &&
                        cohort.status === "SCHEDULED" &&
                        !cohort.unavailable &&
                        (cohort.pendingExcuseCount ?? 0) > 0 && (
                          <AgendaBadge tone="warning">
                            {eventText("excuseReviewNeeded")}
                          </AgendaBadge>
                        )}
                      {cohort.rescheduled && (
                        <AgendaBadge>{eventText("rescheduled")}</AgendaBadge>
                      )}
                      {cohort.unavailable && (
                        <AgendaBadge tone="warning">
                          {eventText("unavailable")}
                        </AgendaBadge>
                      )}
                      {!cohort.tutoringPaused && !cohort.unavailable && cohort.status !== "SCHEDULED" && (
                        <AgendaBadge
                          tone={
                            cohort.status === "RECORDED" ? "success" : "neutral"
                          }
                        >
                          {eventText(
                            cohort.status === "RECORDED"
                              ? "completed"
                              : "cancelled",
                          )}
                        </AgendaBadge>
                      )}
                    </>
                  }
                >
                  {/* Keep action rows and every guidance notice in one vertical stack. */}
                  <div className="flex min-w-0 flex-col gap-3">
                    {role === "tutor" && cohort.needsAttendance && (
                      <p className="text-sm text-yellow-900">
                        {eventText("attendanceNeeded")}
                      </p>
                    )}
                    {role === "tutee" && cohort.myExcuse && (
                      <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">
                        <p className="font-medium text-slate-900">
                          {cohort.myExcuse.status === "PENDING_TUTOR"
                            ? t("tuteeExcusePendingTitle")
                            : cohort.myExcuse.status === "REJECTED"
                              ? t("tuteeExcuseDeclinedTitle")
                              : t("tuteeExcuseActiveTitle")}
                        </p>
                        <p className="mt-0.5 break-words text-xs">
                          {cohort.myExcuse.reason}
                        </p>
                        {cohort.myExcuse.reviewNote && (
                          <p className="muted mt-1 break-words text-xs">
                            {t("tuteeExcuseTutorNote", {
                              note: cohort.myExcuse.reviewNote,
                            })}
                          </p>
                        )}
                      </div>
                    )}
                    {role === "tutor" &&
                      cohort.tutees.some((learner) => learner.excuse) && (
                        <div className="space-y-2">
                          {cohort.tutees.map((learner) => {
                            if (!learner.excuse) return null;
                            const ex = learner.excuse;
                            return (
                              <div
                                key={ex.id}
                                className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <p className="font-medium text-slate-900">
                                    {learner.name} ·{" "}
                                    {ex.status === "PENDING_TUTOR"
                                      ? t("tuteeExcusePendingTitle")
                                      : ex.status === "REJECTED"
                                        ? t("tuteeExcuseDeclinedTitle")
                                        : t("tuteeExcuseActiveTitle")}
                                  </p>
                                  <p className="break-words text-xs text-slate-700">
                                    {ex.reason}
                                  </p>
                                </div>
                                {!preview &&
                                  data.canTutorWrite &&
                                  cohort.status === "SCHEDULED" &&
                                  ex.status === "PENDING_TUTOR" && (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <Button
                                        size="compact"
                                        disabled={blocked}
                                        onClick={() => {
                                          if (blocked) return;
                                          clearError();
                                          setExcuseReview({
                                            cohort,
                                            tuteeName: learner.name,
                                            excuseId: ex.id,
                                            expectedVersion: ex.version,
                                            expectedCohortVersion:
                                              cohort.version,
                                            reason: ex.reason,
                                            decision: "APPROVE",
                                            note: "",
                                          });
                                        }}
                                      >
                                        {t("approveExcuse")}
                                      </Button>
                                      <Button
                                        size="compact"
                                        variant="danger"
                                        disabled={blocked}
                                        onClick={() => {
                                          if (blocked) return;
                                          clearError();
                                          setExcuseReview({
                                            cohort,
                                            tuteeName: learner.name,
                                            excuseId: ex.id,
                                            expectedVersion: ex.version,
                                            expectedCohortVersion:
                                              cohort.version,
                                            reason: ex.reason,
                                            decision: "REJECT",
                                            note: "",
                                          });
                                        }}
                                      >
                                        {t("rejectExcuse")}
                                      </Button>
                                    </div>
                                  )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    {(cohort.status === "SCHEDULED" || cohort.canArrangeException) &&
                      !preview &&
                      data.cohorts.some((source) => source.id === cohort.id) && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                          {!cohort.tutoringPaused && <SessionCoordinateMessage cohortId={cohort.id} />}
                          {role === "tutor" && data.canTutorWrite && (
                            <>
                              <Button
                                size="compact"
                                disabled={
                                  blocked ||
                                  cohort.startsAt <= now ||
                                  cohort.unavailable
                                }
                                onClick={() =>
                                  openEditor({
                                    mode: "propose",
                                    cohort: cohort.tutoringPaused
                                      ? {
                                          ...cohort,
                                          tutees: (cohort.pausedTutees ?? []).map(
                                            (p) => ({ ...p, excuse: null }),
                                          ),
                                        }
                                      : cohort,
                                    pausedOnly: cohort.tutoringPaused,
                                    kind: "RESCHEDULE",
                                  })
                                }
                              >
                                {t(
                                  cohort.tutoringPaused
                                    ? "arrangeException"
                                    : "reschedule",
                                )}
                              </Button>
                              {cohort.newScheduleMove && !cohort.tutoringPaused && (
                                <Button
                                  size="compact"
                                  disabled={
                                    blocked ||
                                    pendingChange ||
                                    cohort.startsAt <= now ||
                                    cohort.newScheduleMove.startsAt <= now ||
                                    cohort.unavailable
                                  }
                                  onClick={() => {
                                    clearError();
                                    setNewScheduleReview({
                                      cohort,
                                      move: cohort.newScheduleMove!,
                                      clientKey: crypto.randomUUID(),
                                    });
                                  }}
                                >
                                  {t("useNewSlot")}
                                </Button>
                              )}
                              {cohort.canArrangeException && !cohort.tutoringPaused && (
                                <Button size="compact" disabled={blocked || cohort.startsAt <= now || cohort.unavailable}
                                  onClick={() =>
                                    openEditor({
                                      mode: "propose",
                                      cohort: exceptionCohort(cohort),
                                      kind: "RESCHEDULE",
                                      pausedOnly: true,
                                    })
                                  }>
                                  {t("arrangeException")}
                                </Button>
                              )}
                              {!onViewChange && !cohort.tutoringPaused && (
                                <Button
                                  size="compact"
                                  disabled={
                                    blocked ||
                                    !extraWindowAllowed ||
                                    (!!termEndDate && cohort.date > termEndDate) ||
                                    cohort.startsAt <= now ||
                                    cohort.unavailable
                                  }
                                  onClick={() =>
                                    openEditor({
                                      mode: "propose",
                                      cohort,
                                      kind: "EXTRA",
                                    })
                                  }
                                >
                                  {t("addExtra")}
                                </Button>
                              )}
                              {cohort.kind === "EXTRA" &&
                                !cohort.tutoringPaused && (
                                  <Button
                                    variant="danger"
                                    size="compact"
                                    disabled={
                                      blocked ||
                                      pendingChange ||
                                      cohort.startsAt <= now ||
                                      cohort.unavailable
                                    }
                                    onClick={() =>
                                      openEditor({ mode: "cancel", cohort })
                                    }
                                  >
                                    {t("cancelExtra")}
                                  </Button>
                                )}
                            </>
                          )}
                          {role === "tutee" && (
                            <>
                              <Button
                                size="compact"
                                disabled={
                                  blocked ||
                                  cohort.startsAt <= now ||
                                  cohort.unavailable
                                }
                                onClick={() =>
                                  openEditor({
                                    mode: "suggest",
                                    cohort: cohort.tutoringPaused
                                      ? {
                                          ...cohort,
                                          tutees: (cohort.pausedTutees ?? []).map(
                                            (p) => ({ ...p, excuse: null }),
                                          ),
                                        }
                                      : cohort,
                                    pausedOnly: cohort.tutoringPaused,
                                  })
                                }
                              >
                                {t("suggest")}
                              </Button>
                              {!cohort.tutoringPaused &&
                                !cohort.unavailable &&
                                cohort.status === "SCHEDULED" &&
                                cohort.myExcuse?.status !== "REJECTED" && (
                                  <Button
                                    size="compact"
                                    disabled={blocked}
                                    onClick={() => {
                                      if (blocked) return;
                                      clearError();
                                      setExcuseEditor({
                                        cohort,
                                        expectedCohortVersion: cohort.version,
                                        expectedExcuseVersion:
                                          cohort.myExcuse?.version ?? null,
                                        step: isActiveTuteeExcuse(
                                          cohort.myExcuse?.status,
                                        )
                                          ? "form"
                                          : "summary",
                                        reason: cohort.myExcuse?.reason ?? "",
                                        attempted: false,
                                      });
                                    }}
                                  >
                                    {isActiveTuteeExcuse(cohort.myExcuse?.status)
                                      ? t("editExcuse")
                                      : t("excuseAbsence")}
                                  </Button>
                                )}
                              {!cohort.tutoringPaused &&
                                !cohort.unavailable &&
                                cohort.status === "SCHEDULED" &&
                                cohort.startsAt > now &&
                                cohort.myExcuse &&
                                isActiveTuteeExcuse(cohort.myExcuse.status) && (
                                  <Button
                                    size="compact"
                                    disabled={blocked}
                                    onClick={() => {
                                      const activeExcuse = cohort.myExcuse;
                                      if (!activeExcuse) return;
                                      const expectedCohortVersion =
                                        cohort.version;
                                      const expectedExcuseVersion =
                                        activeExcuse.version;
                                      void commit(() =>
                                        cancelTuteeSessionExcuse.mutateAsync({
                                          cohortId: cohort.id,
                                          expectedCohortVersion,
                                          expectedExcuseVersion,
                                        }),
                                      );
                                    }}
                                  >
                                    {t("cancelExcuse")}
                                  </Button>
                                )}
                            </>
                          )}
                          {role === "tutor" && cohort.canRecordAttendance && (
                            <Button
                              variant="primary"
                              size="compact"
                              disabled={blocked || attendanceBusy}
                              onClick={() => openAttendance(cohort)}
                            >
                              {t("record")}
                            </Button>
                          )}
                        </div>
                      )}
                    {cohort.unavailable && (
                      <InlineNotice tone="warning">
                        {t("scheduleUnavailableHelp")}
                      </InlineNotice>
                    )}
                    {cohort.tutoringPaused && <InlineNotice tone="warning">{t("tutoringPausedHelp")}</InlineNotice>}
                    {cohort.schoolClosed &&
                      !cohort.unavailable &&
                      cohort.status === "SCHEDULED" && (
                        <InlineNotice tone="warning">
                          {t("schoolClosed")}
                        </InlineNotice>
                      )}
                  </div>
                </AgendaEventCard>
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
        {!preview &&
          data.notices.some((notice) => notice.status !== "SENT") && (
            <section className="space-y-2" aria-label={t("essentialNotices")}>
              <h3 className="section-title">{t("essentialNotices")}</h3>
              {data.notices
                .filter((notice) => notice.status !== "SENT")
                .map((notice) => (
                  <InlineNotice
                    key={notice.id}
                    tone={notice.lastError ? "warning" : "info"}
                    action={
                      notice.lastError ||
                      notice.status === "FAILED" ||
                      notice.status === "BLOCKED" ? (
                        <Button
                          disabled={blocked}
                          onClick={() =>
                            void commit(() =>
                              retryNotice.mutateAsync({ noticeId: notice.id }),
                            )
                          }
                        >
                          {t("retryDelivery")}
                        </Button>
                      ) : undefined
                    }
                  >
                    {t(notice.lastError ? "noticeFailed" : "noticePending")}
                  </InlineNotice>
                ))}
            </section>
          )}
        {!preview && historicalRequests.length > 0 && (
          <section
            className="space-y-3"
            aria-labelledby={
              activeRequests.length > 0 || usableSuggestions.length > 0
                ? "session-historical-requests-title"
                : "session-requests-title"
            }
          >
            <h3
              id={
                activeRequests.length > 0 || usableSuggestions.length > 0
                  ? "session-historical-requests-title"
                  : "session-requests-title"
              }
              tabIndex={-1}
              className="section-title scroll-mt-6"
            >
              {t(activeRequests.length > 0 ? "historicalRequests" : "requests")}
            </h3>
            {historicalRequests.map(renderRequestCard)}
          </section>
        )}
        {extraPicker && (
          <ProfileDialog
            title={t("addExtra")}
            onClose={() => setExtraPicker(false)}
          >
            <div className="space-y-3">
              <p className="muted text-sm">{u("chooseExtraHelp")}</p>
              {agendaRefreshNotice}
              {extraSources.map((cohort) => (
                <div
                  key={
                    cohort.sourcePairingId
                      ? `pairing:${cohort.sourcePairingId}`
                      : `${cohort.id}:${cohort.pausedOnly ? "paused" : "scheduled"}`
                  }
                  className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3"
                >
                  <div className="min-w-0">
                    <h3 className="font-semibold">
                      {cohortLabel(cohort, t("scheduleUnavailable"))}
                    </h3>
                    <p className="text-sm">
                      {cohort.tutees.map((person) => person.name).join(", ")}
                    </p>
                    <p className="muted text-sm">
                      {cohort.pausedOnly
                        ? exceptionScheduleText(cohort)
                        : cohort.recurringSchedule
                          ? pairingScheduleText(cohort.recurringSchedule, t("scheduleUnavailable"), locale)
                          : t("scheduleUnavailable")}
                    </p>
                  </div>
                  <Button
                    size="compact"
                    disabled={!canAddExtra}
                    onClick={() => {
                      setExtraPicker(false);
                      openEditor({
                        mode: "propose",
                        cohort,
                        kind: "EXTRA",
                        pausedOnly: cohort.pausedOnly,
                        ...(cohort.sourcePairingId
                          ? { sourcePairingId: cohort.sourcePairingId }
                          : {}),
                      });
                    }}
                  >
                    {cohort.tutoringPaused ? t("arrangeException") : u("chooseSession")}
                  </Button>
                </div>
              ))}
              {!extraSources.length && (
                <p>
                  {extraClosedAfterEndDate
                    ? u("noExtraAfterPeriodEnd", {
                        date: extraClosedAfterEndDate,
                      })
                    : u("noExtraSource")}
                </p>
              )}
            </div>
          </ProfileDialog>
        )}
        {editor && (
          <SessionPlanningEditor
            key={`${editorGeneration}:${editor.mode}:${editor.cohort.id}:${editor.cohort.version}:${editor.request?.version ?? editor.suggestion?.id ?? ""}`}
            editor={editor}
            schoolCalendarDays={data.schoolCalendarDays}
            tutoringPauses={data.tutoringPauses ?? []}
            timeZone={data.timeZone}
            termEndDate={termEndDate}
            blocked={
              blocked ||
              (editor.mode === "cancel" &&
                (!data.canTutorWrite ||
                  !data.cohorts.some(
                    (cohort) =>
                      cohort.id === editor.cohort.id &&
                      cohort.kind === "EXTRA" &&
                      cohort.status === "SCHEDULED" &&
                      cohort.startsAt > now &&
                      !cohort.unavailable,
                  ) ||
                  data.requests.some(
                    (request) =>
                      request.cohortId === editor.cohort.id &&
                      request.kind !== "EXTRA" &&
                      (request.status === "PENDING" ||
                        request.status === "SPLIT_REQUESTED"),
                  )))
            }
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
          <Modal
            title={t(
              decisionReview.decision === "ACCEPT"
                ? decisionReview.request.kind === "CANCEL"
                  ? "acceptCancellation"
                  : "accept"
                : decisionReview.decision === "REJECT"
                  ? decisionReview.request.kind === "CANCEL"
                    ? "declineCancellation"
                    : "finalReject"
                  : decisionReview.decision === "SPLIT"
                    ? "requestSeparate"
                    : "formalizeSplit",
            )}
            busy={working}
            onClose={() => {
              if (!working) {
                setDecisionReview(null);
                clearError();
              }
            }}
            footer={
              <>
                <Button
                  disabled={working}
                  onClick={() => {
                    setDecisionReview(null);
                    clearError();
                  }}
                >
                  {t("cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={blocked}
                  onClick={() =>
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
                >
                  {t(
                    decisionReview.decision === "ACCEPT"
                      ? decisionReview.request.kind === "CANCEL"
                        ? "acceptCancellation"
                        : "accept"
                      : decisionReview.decision === "REJECT"
                        ? decisionReview.request.kind === "CANCEL"
                          ? "declineCancellation"
                          : "finalReject"
                        : decisionReview.decision === "SPLIT"
                          ? "requestSeparate"
                          : "formalizeSplit",
                  )}
                </Button>
              </>
            }
          >
            {decisionReview.request.currentOffer && (
              <div className="space-y-2">
                <p>
                  {timeText(
                    decisionReview.request.currentOffer.startsAt,
                    decisionReview.request.currentOffer.endsAt,
                  )}
                </p>
                <p>
                  {t("location")}:{" "}
                  {locationText(decisionReview.request.currentOffer)}
                </p>
                {!locationKnown(decisionReview.request.currentOffer) && (
                  <Button disabled={working || agenda.isFetching} onClick={() => void agenda.refetch()}>
                    {t("retry")}
                  </Button>
                )}
                {decisionReview.request.currentOffer.requiresExplicitAcceptance && (
                  <SessionResponseDeadline
                    deadline={null}
                    deliveredAt={null}
                    cutoffAt={decisionReview.request.currentOffer.cutoffAt}
                    now={now}
                    requiresExplicitAcceptance
                  />
                )}
              </div>
            )}
            {decisionReview.request.kind === "CANCEL" && (
              <p>
                {t(decisionReview.request.scope === "ALL" ? "all" : "one")}:{" "}
                {/* Captured actors survive account combination and execution-ID remapping. */}
                {decisionReview.request.currentOffer?.responses
                  .filter((person) => person.actorKey.startsWith("tutee:"))
                  .map((person) => person.name)
                  .join(", ")}
              </p>
            )}
            <p>
              {t(
                decisionReview.decision === "SPLIT" ||
                  decisionReview.decision === "FORMALIZE_SPLIT"
                  ? "splitHelp"
                  : decisionReview.request.kind === "CANCEL"
                    ? decisionReview.decision === "REJECT"
                      ? "declineCancellationHelp"
                      : "cancellationReviewHelp"
                    : "reviewHelp",
              )}
            </p>
            {error && (
              <StatusToast
                key={`agenda-error-${errorSeq}`}
                tone="error"
                announcement="alert"
                onDismiss={clearError}
              >
                {error}
              </StatusToast>
            )}
            {agendaRefreshNotice}
          </Modal>
        )}
        {newScheduleReview && (
          <Modal
            title={t("useNewSlotTitle")}
            busy={working}
            onClose={() => {
              if (!working) {
                setNewScheduleReview(null);
                clearError();
              }
            }}
            footer={
              <>
                <Button
                  disabled={working}
                  onClick={() => {
                    setNewScheduleReview(null);
                    clearError();
                  }}
                >
                  {t("cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={blocked}
                  onClick={() =>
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
                >
                  {t("useNewSlotConfirm")}
                </Button>
              </>
            }
          >
            <p className="font-medium text-slate-900">
              {newScheduleReview.cohort.subjects.join(" + ")}
              {newScheduleReview.cohort.tutees.length
                ? ` · ${newScheduleReview.cohort.tutees.map((person) => person.name).join(", ")}`
                : ""}
            </p>
            <dl className="space-y-2 text-sm">
              <div>
                <dt className="text-xs font-medium text-slate-600">
                  {t("useNewSlotCurrent")}
                </dt>
                <dd className="text-slate-900">
                  {format.dateTime(newScheduleReview.cohort.startsAt, {
                    timeZone: data.timeZone,
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                  })}{" "}
                  {minToHm(newScheduleReview.cohort.startMin)}–
                  {minToHm(newScheduleReview.cohort.endMin)}
                  {newScheduleReview.cohort.roomName
                    ? ` · ${newScheduleReview.cohort.roomName}`
                    : ""}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-600">
                  {t("useNewSlotNext")}
                </dt>
                <dd className="font-medium text-slate-900">
                  {format.dateTime(newScheduleReview.move.startsAt, {
                    timeZone: data.timeZone,
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                  })}{" "}
                  {minToHm(newScheduleReview.move.startMin)}–
                  {minToHm(newScheduleReview.move.endMin)}
                  {newScheduleReview.move.roomName
                    ? ` · ${newScheduleReview.move.roomName}`
                    : ""}
                </dd>
              </div>
            </dl>
            <p className="text-sm text-slate-700">{t("useNewSlotHelp")}</p>
            {error && (
              <StatusToast
                key={`agenda-error-${errorSeq}`}
                tone="error"
                announcement="alert"
                onDismiss={clearError}
              >
                {error}
              </StatusToast>
            )}
            {agendaRefreshNotice}
          </Modal>
        )}
        {excuseEditor && (
          <Modal
            title={
              excuseEditingExisting ? t("editExcuse") : t("excuseAbsence")
            }
            wide
            tone={excuseWillAwardRedCard ? "warning" : "default"}
            busy={working}
            onClose={closeExcuseModal}
            footer={
              excuseEditor.step === "summary" ? (
                <>
                  <Button disabled={working} onClick={closeExcuseModal}>
                    {t("cancel")}
                  </Button>
                  <Button
                    variant={
                      excuseWillTriggerRemoval
                        ? "danger"
                        : excuseCanNegotiateReschedule
                          ? "secondary"
                          : "primary"
                    }
                    disabled={
                      blocked ||
                      !excuseSummaryData ||
                      excuseSummary.isFetching ||
                      !!excuseSummary.error
                    }
                    onClick={() => {
                      clearError();
                      setExcuseEditor((prev) =>
                        prev ? { ...prev, step: "form", attempted: false } : null,
                      );
                    }}
                  >
                    {t("continueToExcuse")}
                  </Button>
                  {excuseCanNegotiateReschedule && (
                    <Button
                      variant="primary"
                      disabled={blocked}
                      onClick={startExcuseRescheduleNegotiation}
                    >
                      {t("negotiateReschedule")}
                    </Button>
                  )}
                </>
              ) : (
                <>
                  {!excuseEditingExisting && (
                    <Button
                      disabled={working}
                      onClick={() => {
                        clearError();
                        setExcuseEditor((prev) =>
                          prev
                            ? { ...prev, step: "summary", attempted: false }
                            : null,
                        );
                      }}
                    >
                      {t("excuseBack")}
                    </Button>
                  )}
                  <Button disabled={working} onClick={closeExcuseModal}>
                    {t("cancel")}
                  </Button>
                  <Button
                    variant={excuseWillTriggerRemoval ? "danger" : "primary"}
                    disabled={blocked}
                    onClick={submitExcuseForm}
                  >
                    {t("submitExcuse")}
                  </Button>
                </>
              )
            }
          >
            <div
              ref={excuseSummaryFocusRef}
              tabIndex={-1}
              className="focus-visible:ring-accent-500 space-y-4 rounded-lg focus:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2 forced-colors:focus-visible:outline-2"
            >
              <div>
                <p className="font-medium text-slate-900">
                  {cohortLabel(excuseEditor.cohort, t("scheduleUnavailable"))}{" "}
                  · {excuseEditor.cohort.tutorName}
                </p>
                <p className="muted text-sm">
                  {timeText(
                    excuseEditor.cohort.startsAt,
                    excuseEditor.cohort.endsAt,
                  )}
                </p>
              </div>
              {error &&
                (errorIsConflict ? (
                  <InlineNotice
                    tone="error"
                    announcement="alert"
                    action={
                      <Button
                        size="compact"
                        disabled={working}
                        onClick={() => void reloadExcuseEditor()}
                      >
                        {t("reload")}
                      </Button>
                    }
                  >
                    {error}
                  </InlineNotice>
                ) : (
                  <StatusToast
                    key={`excuse-error-${errorSeq}`}
                    tone="error"
                    announcement="alert"
                    onDismiss={clearError}
                  >
                    {error}
                  </StatusToast>
                ))}
              {agendaRefreshNotice}

              {excuseEditor.step === "summary" ? (
                <>
                  {!excuseSummaryData && !excuseSummary.error && (
                    <StatePanel
                      kind="loading"
                      title={t("excuseSummaryLoading")}
                    />
                  )}
                  {excuseSummary.error && (
                    <InlineNotice
                      tone="error"
                      announcement="alert"
                      action={
                        <Button
                          size="compact"
                          disabled={excuseSummary.isFetching}
                          onClick={() => void excuseSummary.refetch()}
                        >
                          {t("retry")}
                        </Button>
                      }
                    >
                      {t("excuseSummaryLoadFailed")}
                    </InlineNotice>
                  )}
                  {excuseSummaryData && (
                    <div className="space-y-3">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3.5">
                          <p className="text-sm font-medium text-slate-700">
                            {t("excusePastCountLabel")}
                          </p>
                          <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">
                            {excuseSummaryData.pastExcusedCount}
                          </p>
                          <p
                            className={`mt-1 text-xs ${
                              excuseWillAwardRedCard
                                ? "font-medium text-red-700"
                                : "text-slate-600"
                            }`}
                          >
                            {excuseRemainingBefore !== null
                              ? t("excuseUntilNextRed", {
                                  count: excuseRemainingBefore,
                                })
                              : t("excusePastCountHelp")}
                          </p>
                        </div>

                        <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3.5">
                          <p className="text-sm font-medium text-slate-700">
                            {t("punishmentRecordLabel")}
                          </p>
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <DisciplineSlots
                              validRed={excuseSummaryData.standing.validRed}
                              validYellow={
                                excuseSummaryData.standing.validYellow
                              }
                              size="sm"
                            />
                            <span className="text-sm font-medium tabular-nums text-slate-900">
                              {t("punishmentRecordCounts", {
                                red: excuseSummaryData.standing.validRed,
                                yellow: excuseSummaryData.standing.validYellow,
                              })}
                            </span>
                          </div>
                          {excuseSummaryData.disciplineEnabled && (
                            <p className="mt-1.5 text-xs text-slate-600 tabular-nums">
                              {t("punishmentEffectiveReds", {
                                effective:
                                  excuseSummaryData.standing.effectiveReds,
                                limit: REDS_FOR_REMOVAL,
                              })}
                            </p>
                          )}
                          {excuseSummaryData.standing.pendingRed +
                            excuseSummaryData.standing.pendingYellow >
                            0 && (
                            <p className="mt-0.5 text-xs text-amber-800 tabular-nums">
                              {t("punishmentPendingCounts", {
                                red: excuseSummaryData.standing.pendingRed,
                                yellow:
                                  excuseSummaryData.standing.pendingYellow,
                              })}
                            </p>
                          )}
                        </div>
                      </div>

                      {excuseSummaryData.recentCards.length > 0 ? (
                        <div className="space-y-1.5">
                          <p className="text-xs font-medium text-slate-700">
                            {t("punishmentHistoryHeading")}
                          </p>
                          <ul className="max-h-40 divide-y divide-slate-200/70 overflow-y-auto rounded-lg border border-slate-200/80 bg-white">
                            {excuseSummaryData.recentCards.map((card) => (
                              <li
                                key={card.id}
                                className="space-y-0.5 px-3 py-2 text-xs"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="font-medium text-slate-900">
                                    <DisciplineCardIndicator
                                      color={card.color}
                                    />{" "}
                                    ·{" "}
                                    {card.reviewStatus === "PENDING"
                                      ? t("excuseCardStatusPending")
                                      : t("excuseCardStatusValid")}
                                  </span>
                                  <time
                                    className="text-slate-600 tabular-nums"
                                    dateTime={card.createdAt.toISOString()}
                                  >
                                    {format.dateTime(card.createdAt, {
                                      dateStyle: "medium",
                                      timeZone: data.timeZone,
                                    })}
                                  </time>
                                </div>
                                {card.reason && (
                                  <p className="break-words text-slate-700">
                                    {card.reason}
                                  </p>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : (
                        <p className="text-sm text-slate-600">
                          {t("punishmentRecordEmpty")}
                        </p>
                      )}

                      {excuseWillTriggerRemoval ? (
                        <InlineNotice tone="error" announcement="alert">
                          {excuseOnTime
                            ? t("excuseWillRemoveNow", {
                                threshold: excuseThreshold,
                              })
                            : t("excuseWillRemoveIfApproved", {
                                threshold: excuseThreshold,
                              })}
                        </InlineNotice>
                      ) : excuseWillAwardRedCard ? (
                        <InlineNotice tone="warning" announcement="alert">
                          {excuseOnTime
                            ? t("excuseWillAwardRedNow", {
                                threshold: excuseThreshold,
                              })
                            : excuseCanNegotiateReschedule
                              ? t("excuseWillAwardRedIfApprovedReschedule", {
                                  threshold: excuseThreshold,
                                })
                              : t("excuseWillAwardRedIfApproved", {
                                  threshold: excuseThreshold,
                                })}
                        </InlineNotice>
                      ) : excuseRemainingAfter !== null &&
                        excuseRemainingAfter > 0 ? (
                        <InlineNotice tone="info">
                          {excuseOnTime
                            ? t("excuseAfterMoreWillAwardRed", {
                                count: excuseRemainingAfter,
                              })
                            : excuseCanNegotiateReschedule
                              ? t("excuseAfterMoreWillAwardRedIfApproved", {
                                  count: excuseRemainingAfter,
                                })
                              : t("excuseAfterMoreWillAwardRedAfterStart", {
                                  count: excuseRemainingAfter,
                                })}
                        </InlineNotice>
                      ) : excuseCanNegotiateReschedule ? (
                        <InlineNotice tone="info">
                          {t("excuseRescheduleSuggestion")}
                        </InlineNotice>
                      ) : null}

                      {excuseSessionStarted && (
                        <p className="muted text-xs">
                          {t("excuseRescheduleUnavailable")}
                        </p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  {excuseWillAwardRedCard && excuseSummaryData && (
                    <InlineNotice
                      tone={excuseWillTriggerRemoval ? "error" : "warning"}
                      announcement="alert"
                    >
                      {excuseWillTriggerRemoval
                        ? excuseOnTime
                          ? t("excuseWillRemoveNow", {
                              threshold: excuseThreshold,
                            })
                          : t("excuseWillRemoveIfApproved", {
                              threshold: excuseThreshold,
                            })
                        : excuseOnTime
                          ? t("excuseWillAwardRedNow", {
                              threshold: excuseThreshold,
                            })
                          : excuseCanNegotiateReschedule
                            ? t("excuseWillAwardRedIfApprovedReschedule", {
                                threshold: excuseThreshold,
                              })
                            : t("excuseWillAwardRedIfApproved", {
                                threshold: excuseThreshold,
                              })}
                    </InlineNotice>
                  )}
                  <InlineNotice tone={excuseOnTime ? "info" : "warning"}>
                    {excuseCutoffHelpText}
                  </InlineNotice>
                  <div>
                    <label
                      className="block space-y-1"
                      htmlFor={excuseReasonId}
                    >
                      <span className="label">{t("excuseReasonLabel")}</span>
                      <textarea
                        id={excuseReasonId}
                        data-dialog-autofocus
                        disabled={working}
                        className="textarea"
                        rows={3}
                        maxLength={500}
                        aria-invalid={
                          excuseEditor.attempted && !excuseEditor.reason.trim()
                            ? true
                            : undefined
                        }
                        aria-describedby={
                          excuseEditor.attempted && !excuseEditor.reason.trim()
                            ? excuseReasonErrorId
                            : undefined
                        }
                        value={excuseEditor.reason}
                        onChange={(event) =>
                          setExcuseEditor((prev) =>
                            prev
                              ? { ...prev, reason: event.target.value }
                              : null,
                          )
                        }
                      />
                    </label>
                    <FieldError id={excuseReasonErrorId}>
                      {excuseEditor.attempted && !excuseEditor.reason.trim()
                        ? t("excuseReasonRequired")
                        : null}
                    </FieldError>
                  </div>
                </>
              )}
            </div>
          </Modal>
        )}
        {excuseReview && (
          <Modal
            title={
              excuseReview.decision === "APPROVE"
                ? t("approveExcuseTitle")
                : t("rejectExcuseTitle")
            }
            busy={working}
            onClose={closeExcuseReviewModal}
            footer={
              <>
                <Button disabled={working} onClick={closeExcuseReviewModal}>
                  {t("cancel")}
                </Button>
                <Button
                  variant={
                    excuseReview.decision === "REJECT" ? "danger" : "primary"
                  }
                  disabled={blocked || !data.canTutorWrite}
                  onClick={() => {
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
                >
                  {excuseReview.decision === "APPROVE"
                    ? t("approveExcuse")
                    : t("rejectExcuse")}
                </Button>
              </>
            }
          >
            <div className="space-y-3">
              {error &&
                (errorIsConflict ? (
                  <InlineNotice
                    tone="error"
                    announcement="alert"
                    action={
                      <Button
                        size="compact"
                        disabled={working}
                        onClick={() => void reloadExcuseReview()}
                      >
                        {t("reload")}
                      </Button>
                    }
                  >
                    {error}
                  </InlineNotice>
                ) : (
                  <StatusToast
                    key={`excuse-review-error-${errorSeq}`}
                    tone="error"
                    announcement="alert"
                    onDismiss={clearError}
                  >
                    {error}
                  </StatusToast>
                ))}
              <p className="font-medium text-slate-900">
                {excuseReview.tuteeName} ·{" "}
                {cohortLabel(excuseReview.cohort, t("scheduleUnavailable"))}
              </p>
              <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700 break-words">
                {excuseReview.reason}
              </p>
              <p className="muted text-sm">
                {excuseReview.decision === "APPROVE"
                  ? t("approveExcuseHelp")
                  : t("rejectExcuseHelp")}
              </p>
              <label className="block space-y-1" htmlFor={excuseNoteId}>
                <span className="label">
                  {t("excuseReviewNoteLabel")}{" "}
                  <FieldRequirement state="optional" />
                </span>
                <textarea
                  id={excuseNoteId}
                  disabled={working}
                  className="textarea"
                  rows={2}
                  maxLength={500}
                  value={excuseReview.note}
                  onChange={(event) =>
                    setExcuseReview((prev) =>
                      prev ? { ...prev, note: event.target.value } : null,
                    )
                  }
                />
              </label>
              {agendaRefreshNotice}
            </div>
          </Modal>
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
          <Modal
            title={t("switchTitle")}
            onClose={() => setNextAttendance(null)}
            footer={
              <>
                <Button
                  onClick={() => {
                    setNextAttendance(null);
                    setAttendanceOpen(true);
                  }}
                >
                  {t("resume")}
                </Button>
                <Button
                  disabled={attendanceBusy}
                  onClick={() => {
                    setAttendance(nextAttendance);
                    setAttendanceSaved(false);
                    setAttendanceReady(false);
                    setNextAttendance(null);
                    setAttendanceOpen(true);
                  }}
                >
                  {t("discard")}
                </Button>
              </>
            }
          >
            <p>{t("switchHelp")}</p>
          </Modal>
        )}
      </section>
    </>
  );
}

type EditorValue = SessionPlanTime & {
  scope: "ONE" | "ALL";
  tuteeId?: string;
  roomId: string | null;
  online: boolean;
  clientKey: string;
};
function SessionPlanningEditor({
  editor,
  schoolCalendarDays,
  tutoringPauses,
  timeZone,
  termEndDate,
  blocked,
  working,
  error,
  readFailed,
  retrying,
  onClearError,
  onRetry,
  onReload,
  onClose,
  onCommit,
}: {
  editor: Editor;
  schoolCalendarDays: Agenda["schoolCalendarDays"];
  tutoringPauses: NonNullable<Agenda["tutoringPauses"]>;
  timeZone: string;
  termEndDate?: string | null;
  blocked: boolean;
  working: boolean;
  error: string | null;
  readFailed: boolean;
  retrying: boolean;
  onClearError: () => void;
  onRetry: () => void;
  onReload: () => void;
  onClose: () => void;
  onCommit: (value: EditorValue) => Promise<boolean>;
}) {
  const t = useTranslations("sessionPlanning");
  const locale = useLocale();
  const format = useFormatter();
  const utils = api.useUtils();
  const scopeHelpId = useId();
  const [value, setValue] = useState<EditorValue>(() => ({
    date:
      editor.suggestion?.date ??
      editor.request?.currentOffer?.date ??
      editor.cohort.date,
    startMin:
      editor.suggestion?.startMin ??
      editor.request?.currentOffer?.startMin ??
      editor.cohort.startMin,
    scope: editor.request
      ? editor.request.scope === "ONE"
        ? "ONE"
        : "ALL"
      : editor.mode === "suggest" ||
          editor.suggestion ||
          editor.cohort.tutees.length === 1
        ? "ONE"
        : "ALL",
    tuteeId:
      editor.suggestion?.tuteeId ??
      (editor.request?.scope === "ONE"
        ? editor.request.participantIds[0]
        : editor.cohort.tutees[0]?.id),
    roomId:
      editor.suggestion?.roomId ??
      editor.request?.currentOffer?.roomId ??
      editor.cohort.roomId,
    online:
      editor.suggestion?.online ??
      editor.request?.currentOffer?.online ??
      editor.cohort.online,
    clientKey: crypto.randomUUID(),
  }));
  const [review, setReview] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewConflict, setPreviewConflict] = useState(false);
  const [roomName, setRoomName] = useState<string | null>(null);
  const [roomUnavailable, setRoomUnavailable] = useState(false);
  const [oddTimeConfirmed, setOddTimeConfirmed] = useState(false);
  const previewGuard = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function reviewProposal() {
    if (blocked || !valid || previewGuard.current) return;
    onClearError();
    // Cancellation reviews the captured commitment; it allocates no new room or time.
    if (editor.mode === "cancel") {
      setReview(true);
      return;
    }
    previewGuard.current = true;
    setPreviewing(true);
    setPreviewError(null);
    setPreviewConflict(false);
    try {
      const allocation = await utils.sessionPlanning.previewLocation.fetch(
        editor.sourcePairingId
          ? {
              ...value,
              mode: "propose",
              pairingId: editor.sourcePairingId,
              expectedTuteeIds: editor.cohort.tutees.map((person) => person.id),
              kind: "EXTRA",
            }
          : {
              ...value,
              mode: editor.mode,
              cohortId: editor.cohort.id,
              expectedVersion: editor.cohort.version,
              kind:
                editor.kind ??
                (editor.request?.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE"),
              requestId: editor.request?.id,
              requestVersion: editor.request?.version,
              offerId: editor.request?.currentOffer?.id,
              ...(editor.pausedOnly ? { pausedOnly: true } : {}),
            },
        { staleTime: 0 },
      );
      if (!mounted.current) return;
      setValue({
        ...value,
        roomId: allocation.roomId,
        clientKey:
          allocation.roomId === value.roomId
            ? value.clientKey
            : crypto.randomUUID(),
      });
      setRoomName(allocation.roomName);
      setRoomUnavailable(
        Boolean(allocation.roomUnavailable ?? (!value.online && allocation.roomId === null)),
      );
      setOddTimeConfirmed(false);
      setReview(true);
    } catch (failure) {
      if (mounted.current) {
        const isConflict =
          typeof failure === "object" &&
          failure !== null &&
          "data" in failure &&
          typeof (failure as { data?: { code?: unknown } }).data === "object" &&
          (failure as { data?: { code?: unknown } }).data?.code === "CONFLICT";
        const message =
          failure instanceof Error &&
          failure.message === SESSION_REFRESH_BOUNDARY_ERROR
            ? t("refreshBoundary")
            : failure instanceof Error &&
                (failure.message === CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR ||
                  failure.message === PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR ||
                  failure.message ===
                    "Choose a date within this program period.")
              ? localizeAccountErrorOrFallback(
                  failure.message,
                  locale,
                  t("allocationFailed"),
                )
              : t("allocationFailed");
        setPreviewError(message);
        setPreviewConflict(isConflict);
      }
    } finally {
      previewGuard.current = false;
      if (mounted.current) setPreviewing(false);
    }
  }
  const title = t(
    editor.mode === "cancel"
      ? "cancelExtra"
      : editor.mode === "suggest"
        ? "suggest"
        : editor.mode === "alternative"
          ? "alternative"
          : editor.pausedOnly
            ? "arrangeException"
            : editor.kind === "EXTRA"
              ? "addExtra"
              : "reschedule",
  );
  const isExtraFlow =
    editor.kind === "EXTRA" || editor.request?.kind === "EXTRA";
  const dateAfterTermEnd =
    editor.mode !== "cancel" &&
    !!termEndDate &&
    !!value.date &&
    value.date > termEndDate;
  const valid =
    !!value.date &&
    !dateAfterTermEnd &&
    (value.scope === "ALL" || !!value.tuteeId);
  const validationText = useTranslations("formValidation");
  const {
    formRef: proposalFormRef,
    attempted: proposalAttempted,
    markAttempted: markProposalAttempted,
    resetValidation: resetProposalValidation,
  } = useFormValidation<HTMLFormElement>();
  const learnerInvalid =
    (editor.mode === "propose" ||
      editor.mode === "cancel" ||
      editor.mode === "suggest") &&
    editor.cohort.tutees.length > 1 &&
    value.scope === "ONE" &&
    !value.tuteeId;
  const dateInvalid =
    editor.mode !== "cancel" && (!value.date || dateAfterTermEnd);
  const oddTime = editor.mode !== "cancel" && isOddSessionTime(value.startMin);
  const oddStart = minToHm(value.startMin);
  const oddEnd = minToHm((value.startMin + 45) % 1440);
  const closedDate = schoolCalendarDays.some(
    (day) => day.active && day.date === value.date && !day.isSchoolDay,
  );
  const pausedDate = isRegularTutoringPaused(value.date, tutoringPauses);
  return (
    <ProfileDialog
      title={title}
      onClose={onClose}
      pending={working || previewing}
    >
      {error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={onReload}>
              {t("reload")}
            </Button>
          }
        >
          {error}
        </InlineNotice>
      )}
      {readFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={working || retrying}
              onClick={onRetry}
            >
              {t("retry")}
            </Button>
          }
        >
          {t("refreshFailed")}
        </InlineNotice>
      )}
      {previewError &&
        (previewConflict ? (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button disabled={working} onClick={onReload}>
                {t("reload")}
              </Button>
            }
          >
            {previewError}
          </InlineNotice>
        ) : (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => setPreviewError(null)}
          >
            {previewError}
          </StatusToast>
        ))}
      <p className="text-sm">
        <span className="font-medium">
          {cohortLabel(editor.cohort, t("scheduleUnavailable"))}
        </span>
        {" · "}
        <span className="muted">{timeZone}</span>
      </p>
      {editor.mode !== "cancel" && closedDate && (
        <InlineNotice tone="warning">{t("schoolClosedProposal")}</InlineNotice>
      )}
      {editor.mode !== "cancel" && pausedDate && (
        <InlineNotice tone="warning">{t("tutoringPauseProposal")}</InlineNotice>
      )}
      {oddTime && (
        <InlineNotice tone="warning">
          {t("oddTimeWarning", { start: oddStart, end: oddEnd })}
        </InlineNotice>
      )}
      {review ? (
        <ChangeReview
          title={t("review")}
          evidence={
            <div className="space-y-2">
              {editor.mode !== "cancel" &&
                editor.kind !== "EXTRA" &&
                editor.request?.kind !== "EXTRA" && (
                  <p>
                    {t("before")}: {editor.cohort.date} ·{" "}
                    {String(Math.floor(editor.cohort.startMin / 60)).padStart(
                      2,
                      "0",
                    )}
                    :{String(editor.cohort.startMin % 60).padStart(2, "0")}
                  </p>
                )}
              {editor.mode === "cancel" ? (
                <p>
                  {t("sessionToCancel")}:{" "}
                  {format.dateTime(editor.cohort.startsAt, {
                    dateStyle: "full",
                    timeStyle: "short",
                  })}{" "}
                  –{" "}
                  {format.dateTime(editor.cohort.endsAt, {
                    timeStyle: "short",
                  })}
                </p>
              ) : (
                <p>
                  {t("proposed")}: {value.date} ·{" "}
                  {String(Math.floor(value.startMin / 60)).padStart(2, "0")}:
                  {String(value.startMin % 60).padStart(2, "0")} ·{" "}
                  {t("durationMinutes", { minutes: 45 })}
                </p>
              )}
              <p>
                {t("location")}:{" "}
                {value.online
                  ? t("online")
                  : editor.mode === "cancel"
                    ? (editor.cohort.roomName ?? t("noRoom"))
                    : (roomName ?? t("noRoom"))}
              </p>
              {editor.mode !== "cancel" && !value.online && roomUnavailable && (
                <InlineNotice tone="warning">
                  {t("roomUnavailablePrompt")}
                </InlineNotice>
              )}
              {editor.mode !== "cancel" && !value.online && !roomUnavailable && (
                <p className="muted text-sm">{t("roomReviewHelp")}</p>
              )}
              <p>
                {t(value.scope === "ALL" ? "all" : "one")}:{" "}
                {(editor.request
                  ? editor.cohort.tutees.filter((item) =>
                      editor.request!.participantIds.includes(item.id),
                    )
                  : value.scope === "ALL"
                    ? editor.cohort.tutees
                    : editor.cohort.tutees.filter(
                        (item) => item.id === value.tuteeId,
                      )
                )
                  .map((item) => item.name)
                  .join(", ")}
              </p>
              {oddTime && (
                <label className="flex min-h-11 items-center gap-2 pt-1 text-sm font-medium text-amber-950 lg:min-h-8">
                  <input
                    type="checkbox"
                    checked={oddTimeConfirmed}
                    disabled={working}
                    onChange={(event) => setOddTimeConfirmed(event.target.checked)}
                  />
                  <span>{t("oddTimeConfirm", { start: oddStart, end: oddEnd })}</span>
                </label>
              )}
            </div>
          }
          consequences={
            <div className="space-y-2">
              <p>
                {t(
                  editor.mode === "cancel"
                    ? "cancellationReviewHelp"
                    : "reviewHelp",
                )}
              </p>
              <p>
                {t(
                  editor.mode === "cancel"
                    ? pausedDate
                      ? "cancellationExplicitHelp"
                      : "cancellationAgreementHelp"
                    : editor.mode === "suggest"
                      ? "suggestionHelp"
                      : pausedDate
                        ? "explicitExceptionHelp"
                        : "agreementHelp",
                )}
              </p>
            </div>
          }
          actions={
            <>
              <Button
                disabled={working}
                onClick={() => {
                  onClearError();
                  setReview(false);
                }}
              >
                {t("back")}
              </Button>
              <Button
                variant="primary"
                disabled={blocked || !valid || (oddTime && !oddTimeConfirmed)}
                onClick={() => void onCommit(value)}
              >
                {t(
                  editor.mode === "cancel"
                    ? "sendCancellation"
                    : editor.mode === "suggest"
                      ? "sendSuggestion"
                      : "sendProposal",
                )}
              </Button>
            </>
          }
        />
      ) : (
        <form
          ref={proposalFormRef}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) {
              markProposalAttempted();
              return;
            }
            resetProposalValidation();
            void reviewProposal();
          }}
          className="space-y-4"
        >
          {(editor.mode === "propose" ||
            editor.mode === "cancel" ||
            (editor.mode === "suggest" && editor.cohort.tutees.length > 1)) && (
            <fieldset
              disabled={working || previewing || !!editor.suggestion}
              className="space-y-2"
              aria-describedby={scopeHelpId}
            >
              <legend className="label">{t("scope")}</legend>
              {editor.mode !== "suggest" && editor.cohort.tutees.length > 1 && (
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={value.scope === "ALL"}
                    onChange={(event) =>
                      setValue({
                        ...value,
                        scope: event.target.checked ? "ALL" : "ONE",
                        clientKey: crypto.randomUUID(),
                      })
                    }
                  />
                  {t("includeAll")}
                </label>
              )}
              {editor.cohort.tutees.length === 1 ? (
                <p className="text-sm">{editor.cohort.tutees[0]?.name}</p>
              ) : (
                value.scope === "ONE" && (
                  <div>
                    <label className="block space-y-1">
                      <span className="label">{t("learner")}</span>
                      <select
                        className="select"
                        value={value.tuteeId ?? ""}
                        required
                        aria-invalid={
                          proposalAttempted && learnerInvalid ? true : undefined
                        }
                        aria-describedby={
                          proposalAttempted && learnerInvalid
                            ? `${scopeHelpId}-learner-err`
                            : undefined
                        }
                        onChange={(event) =>
                          setValue({
                            ...value,
                            tuteeId: event.target.value,
                            clientKey: crypto.randomUUID(),
                          })
                        }
                      >
                        <option value="">{t("chooseLearner")}</option>
                        {editor.cohort.tutees.map((learner) => (
                          <option key={learner.id} value={learner.id}>
                            {learner.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <FieldError id={`${scopeHelpId}-learner-err`}>
                      {proposalAttempted && learnerInvalid
                        ? validationText("selectOption")
                        : null}
                    </FieldError>
                  </div>
                )
              )}
              <p id={scopeHelpId} className="muted text-sm">
                {t(value.scope === "ALL" ? "allScopeHelp" : "oneScopeHelp")}
              </p>
            </fieldset>
          )}
          {editor.mode === "cancel" ? (
            <div className="space-y-2 text-sm">
              <p>
                {t("sessionToCancel")}:{" "}
                {format.dateTime(editor.cohort.startsAt, {
                  dateStyle: "full",
                  timeStyle: "short",
                })}{" "}
                –{" "}
                {format.dateTime(editor.cohort.endsAt, { timeStyle: "short" })}
              </p>
              <p>
                {t("location")}:{" "}
                {editor.cohort.online
                  ? t("online")
                  : (editor.cohort.roomName ?? t("noRoom"))}
              </p>
              <p>{t("cancellationPendingHelp")}</p>
            </div>
          ) : (
            <>
              <SessionPlanTimeFields
                value={value}
                disabled={working || previewing}
                maxDate={termEndDate ?? undefined}
                dateInvalid={proposalAttempted && dateInvalid}
                dateErrorMessage={
                  dateAfterTermEnd && termEndDate
                    ? t("dateAfterPeriodEnd", { date: termEndDate })
                    : validationText("selectDate")
                }
                onChange={(time) =>
                  setValue({
                    ...value,
                    ...time,
                    clientKey: crypto.randomUUID(),
                  })
                }
              />
              {termEndDate && isExtraFlow && (
                <p className="muted text-sm">
                  {t("extraPeriodEndHelp", { date: termEndDate })}
                </p>
              )}
              <label className="block space-y-1">
                <span className="label">{t("location")}</span>
                <select
                  className="select"
                  disabled={working || previewing}
                  value={value.online ? "online" : "inPerson"}
                  onChange={(event) =>
                    setValue({
                      ...value,
                      online: event.target.value === "online",
                      roomId: null,
                      clientKey: crypto.randomUUID(),
                    })
                  }
                >
                  <option value="inPerson">{t("automaticRoom")}</option>
                  <option value="online">{t("online")}</option>
                </select>
              </label>
            </>
          )}
          <FormActions>
            <Button disabled={working || previewing} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={blocked || previewing}
            >
              {t(previewing ? "checkingLocation" : "review")}
            </Button>
          </FormActions>
        </form>
      )}
    </ProfileDialog>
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
