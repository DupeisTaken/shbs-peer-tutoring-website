export { assignmentRoster } from "~/lib/session-planning";
export type { AttendanceSubmissionWarning } from "~/lib/session-planning";
export {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "./refresh-boundary";

// Layer 5 — Primitives & pure scheduling calculations
export {
  expectedAssignmentRoster,
  lockSessionPlanning,
  lockPlanningEntry,
} from "./core";
export {
  resolvePlanningTimetableDay,
  cohortTimetableWeekdayMatchesPlan,
  isAutoPublicationWindowEligible,
} from "./schedule-calc";
export { resolveSessionNoticeSubjectLabel } from "./recipients";

// Layer 4 — Source currency & validation
export {
  isSessionPlanSourceCurrent,
  filterCurrentSessionPlanIds,
} from "./source-currency";
export { assertSessionPlanningWeeklyAvailable } from "./validation";

// Layer 3 — Request settlement & invalidation
export { markSessionResponseDelivered } from "./request-settlement";
export {
  invalidateSessionPlansForPairings,
  reconcilePendingRequestsAfterTermEnd,
} from "./invalidation";

// Layer 2 — Orchestrators
export { previewProgramCalendarImpact } from "./reconciliation";
export {
  readCurrentSessionReminderCohort,
  sessionAttendanceContext,
  markSessionCohortRecorded,
  syncContinuationPlanMembership,
  releaseSessionRequestParticipation,
  releaseSessionLegacyParticipation,
  materializePreCutoverPlansForPairings,
  applyNewSessionSchedule,
} from "./lifecycle";
export {
  type SessionLocationPreview,
  previewSessionLocation,
  suggestSessionTime,
  proposeSessionCancellation,
  proposeSession,
  respondSession,
  requestSeparateSession,
  formalizeSeparateSessions,
} from "./negotiation-actions";

// Layer 1 — Entrypoints & agenda readers
export {
  type SessionAgendaHistoryInput,
  readSessionAgendaHistory,
  isFormalizableSuggestion,
  readSessionAgenda,
} from "./agenda";
export {
  ensureSessionPlanningWindow,
  refreshTutorSessionPlanning,
  sweepSessionPlanning,
} from "./window-and-sweep";
