export type NotifyChannel =
  | "shbs_schedule"
  | "shbs_workers"
  | "shbs_auth_revoke"
  | "shbs_i18n"
  | "shbs_user_events";

export type NotifyEntry = {
  channel: NotifyChannel;
  payload: string;
};

export const WRITE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
  "update",
  "updateMany",
  "updateManyAndReturn",
  "upsert",
  "delete",
  "deleteMany",
]);

export const SCHEDULE_MODELS: ReadonlySet<string> = new Set([
  "sessionPlan",
  "sessionPlanAssignment",
  "sessionPlanCohort",
  "sessionPlanParticipant",
  "sessionPlanContinuationMember",
  "sessionTuteeExcuse",
  "sessionPlanningSuggestion",
  "sessionPlanningRequest",
  "sessionPlanningOffer",
  "sessionPlanningResponse",
  "sessionNotice",
  "sessionPlanExecution",
  "sessionParticipantExecution",
  "sessionResponseExecution",
  "session",
  "pairing",
  "pairingGroup",
  "pairingTutee",
  "pairingExecutionSuccessor",
  "room",
  "roomAllowedSlot",
  "roomUnavailability",
  "timeSlot",
  "schoolCalendarDay",
  "programCalendarDay",
  "scheduledProgramRefresh",
  "programSettings",
  "programFeature",
  "term",
  "tutorApplication",
  "interviewAssignment",
  "interviewVote",
  "tutorMeeting",
  "meetingAttendance",
  "approvalRequest",
  "tutor",
  "tutee",
  "studentProfileOwnership",
  "participantConsolidation",
  "schoolDeparture",
  "policyAcceptance",
]);

/**
 * Prisma camelCase models matching every PostgreSQL table guarded by
 * `public.scheduling_verify_maintenance_triggers()` (`scheduling_source_dirty`).
 * Every write on these models must wake the `session_planning` worker.
 */
export const SCHEDULING_DIRTY_SOURCE_MODELS = [
  "pairing",
  "pairingGroup",
  "pairingTutee",
  "tutor",
  "tutee",
  "user",
  "tutorProfileOwnership",
  "studentProfileOwnership",
  "term",
  "programSettings",
  "scheduledProgramRefresh",
  "programCalendarDay",
  "schoolCalendarDay",
  "schoolDeparture",
  "policyAcceptance",
  "studentContinuationPairing",
  "studentContinuationAssignment",
  "sessionPlanContinuationMember",
  "sessionPlan",
  "sessionPlanAssignment",
  "sessionPlanCohort",
  "sessionPlanParticipant",
  "sessionPlanningRequest",
  "sessionPlanningOffer",
  "sessionPlanningResponse",
  "room",
  "roomUnavailability",
  "historyRowOwnership",
  "pairingExecutionSuccessor",
  "participantConsolidation",
  "personCombineReceipt",
  "retiredHistoryOwnership",
  "sessionParticipantExecution",
  "sessionPlanExecution",
  "sessionResponseExecution",
  "studentRequestExecutionAssignment",
  "studentSurvey",
] as const;

const BASE_WORKER_ROUTES: Record<string, readonly string[]> = {
  // Operational session_planning queues/state (outside source triggers)
  sessionNotice: ["session_planning_delivery"],
  schedulingDirtyEvent: ["session_planning"],
  schedulingMaintenanceState: ["session_planning"],
  // Shared session_planning + other workers
  sessionPlanCohort: ["session_planning", "notifications"],
  programCalendarDay: ["session_planning", "notifications"],
  schoolCalendarDay: ["session_planning", "notifications"],
  scheduledProgramRefresh: ["session_planning", "scheduled_refresh"],
  pairing: ["session_planning", "notifications", "student_deadlines"],
  pairingTutee: ["session_planning", "student_deadlines"],
  term: ["session_planning", "student_deadlines", "scheduled_refresh"],
  programSettings: ["session_planning", "notifications"],
  // notifications
  emailDelivery: ["notifications"],
  notification: ["notifications"],
  notificationPreference: ["notifications"],
  tutorApplication: ["notifications"],
  tutorMeeting: ["notifications"],
  recoveryDeliveryEffect: ["notifications"],
  recoveryDeliveryCancellation: ["notifications"],
  // student_deadlines
  studentSurvey: ["student_deadlines"],
  studentSignupNotice: ["student_deadlines"],
  studentContinuationAssignment: ["student_deadlines"],
  studentActionConfirmation: ["student_deadlines"],
  tutor: ["student_deadlines"],
  tutorAvailability: ["student_deadlines"],
  participantConsolidation: ["student_deadlines"],
  pairingExecutionSuccessor: ["student_deadlines"],
  // scheduled_refresh & school_hours
  nextRecruitmentPreparation: ["scheduled_refresh"],
  programFeature: ["scheduled_refresh", "school_hours"],
  user: ["scheduled_refresh", "notifications"],
  schoolHoursSchedule: ["school_hours"],
  schoolHoursReport: ["school_hours"],
};

function buildWorkerRoutes(): Record<string, readonly string[]> {
  const routes: Record<string, readonly string[]> = { ...BASE_WORKER_ROUTES };
  for (const model of SCHEDULING_DIRTY_SOURCE_MODELS) {
    const existing = routes[model] ?? [];
    routes[model] = existing.includes("session_planning")
      ? existing
      : ["session_planning", ...existing];
  }
  return routes;
}

const WORKER_ROUTES: Record<string, readonly string[]> = buildWorkerRoutes();

const I18N_MODEL_TAGS: Record<string, string> = {
  messageOverride: "override",
  language: "language",
  programSettings: "timezone",
  programFeature: "features",
  homeContent: "home",
  newsPost: "home",
  newsTranslation: "home",
  landingSection: "home",
  landingSectionTranslation: "home",
  customPage: "home",
  pageLayout: "home",
};

const AUTH_REVOKE_MODELS = new Set([
  "user",
  "schoolDeparture",
  "retiredHistoryOwnership",
  "historyRowOwnership",
]);

/** Only User mutations touching auth/session/authority columns can revoke a live session. */
const USER_AUTH_REVOKE_FIELDS = new Set([
  "role",
  "tutorId",
  "tutorAccessRevoked",
  "tuteeMember",
  "crewStatus",
  "canTranslate",
  "sessionVersion",
  "twoFactorEnabled",
  "sessionRevokedAt",
  "suspendedAt",
  "mergedIntoId",
  "recoveryVoidedAt",
  "historyAccessRevision",
  "passwordHash",
  "mustChangePassword",
  "emailVerifiedAt",
]);

const USER_CREATE_METHODS = new Set([
  "create",
  "createMany",
  "createManyAndReturn",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shouldEmitAuthRevoke(
  modelName: string,
  method: string,
  args: unknown[],
): boolean {
  if (!AUTH_REVOKE_MODELS.has(modelName)) return false;
  if (modelName !== "user") return true;
  // New user registration never revokes an existing session.
  if (USER_CREATE_METHODS.has(method)) return false;
  if (method === "delete" || method === "deleteMany") return true;
  const first = args[0];
  if (!isPlainObject(first)) return true;
  const payload = method === "upsert" ? first.update : first.data;
  if (!isPlainObject(payload)) return true;
  return Object.keys(payload).some(
    (key) => USER_AUTH_REVOKE_FIELDS.has(key) && payload[key] !== undefined,
  );
}

/**
 * Suppress worker self-echoes on `SessionNotice` delivery-lifecycle mutations
 * (lease release, unconfigured-transport defer, admission, completion, failure
 * backoff, cancel, or block). New inserts/upserts and explicit clean requeues
 * (`status: "PENDING"` without `lastError`, e.g. `retrySessionNotice`) still wake
 * `session_planning_delivery`.
 */
function isSessionNoticeDeliveryLifecycleUpdate(
  method: string,
  args: unknown[],
): boolean {
  if (method === "delete" || method === "deleteMany") return true;
  if (
    method !== "update" &&
    method !== "updateMany" &&
    method !== "updateManyAndReturn"
  ) {
    return false;
  }
  const first = args[0];
  if (!isPlainObject(first)) return false;
  const data = first.data;
  if (!isPlainObject(data)) return false;
  if (
    data.status === "PENDING" &&
    (data.lastError === null || data.lastError === undefined)
  ) {
    return false;
  }
  return true;
}

/**
 * Suppress worker self-echoes on `EmailDelivery` delivery-lifecycle mutations
 * (lease release, backoff deferral, admission, completion, failure backoff,
 * uncertainty freeze, skip, cancel, block, or link-open timestamp).
 * New inserts/upserts and explicit clean requeues (`status: "PENDING"` without
 * `lastError`, either resetting `attempts: 0` or leaving `availableAt`
 * untouched as in settings unblock) still wake `notifications`.
 */
function isEmailDeliveryLifecycleUpdate(
  method: string,
  args: unknown[],
): boolean {
  if (method === "delete" || method === "deleteMany") return true;
  if (
    method !== "update" &&
    method !== "updateMany" &&
    method !== "updateManyAndReturn"
  ) {
    return false;
  }
  const first = args[0];
  if (!isPlainObject(first)) return false;
  const data = first.data;
  if (!isPlainObject(data)) return false;
  if (
    data.status === "PENDING" &&
    (data.lastError === null || data.lastError === undefined) &&
    (data.availableAt === undefined || data.attempts === 0)
  ) {
    return false;
  }
  return true;
}

/**
 * Suppress worker self-echoes and SSE schedule broadcasts when
 * `settleSweepCandidates` rotates only `updatedAt` on `SessionPlanningRequest`
 * for sweep fairness. Real status/offer/version changes and empty/unknown
 * payloads continue emitting `shbs_schedule` and waking `session_planning`.
 */
function isSessionPlanningRequestFairnessTouch(
  method: string,
  args: unknown[],
): boolean {
  if (
    method !== "update" &&
    method !== "updateMany" &&
    method !== "updateManyAndReturn"
  ) {
    return false;
  }
  const first = args[0];
  if (!isPlainObject(first)) return false;
  const data = first.data;
  if (!isPlainObject(data)) return false;
  const definedKeys = Object.keys(data).filter(
    (key) => data[key] !== undefined,
  );
  return (
    definedKeys.length > 0 &&
    definedKeys.every((key) => key === "updatedAt")
  );
}

/**
 * Suppress worker self-echoes when `markSessionResponseDelivered` stamps only
 * `deliveredAt` and/or `deadline` on `SessionPlanningResponse` during delivery.
 * Participant decisions and empty/unknown payloads continue waking `session_planning`.
 */
function isSessionPlanningResponseDeliveryStamp(
  method: string,
  args: unknown[],
): boolean {
  if (
    method !== "update" &&
    method !== "updateMany" &&
    method !== "updateManyAndReturn"
  ) {
    return false;
  }
  const first = args[0];
  if (!isPlainObject(first)) return false;
  const data = first.data;
  if (!isPlainObject(data)) return false;
  const definedKeys = Object.keys(data).filter(
    (key) => data[key] !== undefined,
  );
  return (
    definedKeys.length > 0 &&
    definedKeys.every((key) => key === "deliveredAt" || key === "deadline")
  );
}

function extractTargetUserId(modelName: string, args: unknown[]): string {
  const first = args[0];
  if (!first || typeof first !== "object") return "*";
  const record = first as Record<string, unknown>;
  const where = record.where as Record<string, unknown> | undefined;
  if (modelName === "user") {
    if (typeof where?.id === "string" && where.id.length > 0) return where.id;
    return "*";
  }
  if (modelName === "schoolDeparture") {
    if (typeof where?.userId === "string" && where.userId.length > 0) {
      return where.userId;
    }
    const data = record.data as Record<string, unknown> | undefined;
    if (typeof data?.userId === "string" && data.userId.length > 0) {
      return data.userId;
    }
    return "*";
  }
  return "*";
}

function extractMergedIntoUserId(
  modelName: string,
  method: string,
  args: unknown[],
): string | null {
  if (modelName !== "user") return null;
  if (
    method !== "update" &&
    method !== "updateMany" &&
    method !== "updateManyAndReturn" &&
    method !== "upsert"
  ) {
    return null;
  }
  const first = args[0];
  if (!isPlainObject(first)) return null;
  const payload = method === "upsert" ? first.update : first.data;
  if (!isPlainObject(payload)) return null;
  return typeof payload.mergedIntoId === "string" &&
    payload.mergedIntoId.length > 0
    ? payload.mergedIntoId
    : null;
}

const USER_EVENT_MODELS = new Set(["notification", "directMessage"]);
const MAX_USER_EVENT_TARGETS = 50;

function collectStringField(
  source: unknown,
  keys: readonly string[],
  out: Set<string>,
): void {
  if (out.size >= MAX_USER_EVENT_TARGETS || !source) return;
  if (Array.isArray(source)) {
    for (const item of source) {
      if (out.size >= MAX_USER_EVENT_TARGETS) break;
      collectStringField(item, keys, out);
    }
    return;
  }
  if (!isPlainObject(source)) return;
  for (const key of keys) {
    const val = source[key];
    if (typeof val === "string" && val.length > 0 && !val.includes(":")) {
      out.add(val);
      if (out.size >= MAX_USER_EVENT_TARGETS) break;
    }
  }
}

function extractUserEventEntries(
  modelName: string,
  args: unknown[],
): NotifyEntry[] {
  if (!USER_EVENT_MODELS.has(modelName)) return [];
  const first = args[0];
  if (!isPlainObject(first)) return [];
  const targets = new Set<string>();
  const topic = modelName === "notification" ? "notifications" : "messages";
  const keys =
    modelName === "notification"
      ? (["userId"] as const)
      : (["recipientId", "senderId"] as const);
  collectStringField(first.data, keys, targets);
  collectStringField(first.where, keys, targets);
  collectStringField(first.create, keys, targets);
  collectStringField(first.update, keys, targets);
  return [...targets].map((userId) => ({
    channel: "shbs_user_events" as const,
    payload: `${userId}:${topic}`,
  }));
}

/** True if mutations on this Prisma model delegate map to any PG NOTIFY channel. */
export function isNotifyTrackedModel(modelName: string): boolean {
  return (
    SCHEDULE_MODELS.has(modelName) ||
    Object.prototype.hasOwnProperty.call(WORKER_ROUTES, modelName) ||
    AUTH_REVOKE_MODELS.has(modelName) ||
    USER_EVENT_MODELS.has(modelName) ||
    Object.prototype.hasOwnProperty.call(I18N_MODEL_TAGS, modelName)
  );
}

/**
 * Map a Prisma delegate write operation to its affected PostgreSQL NOTIFY channels.
 * Pure & allocation-light so non-write reads and irrelevant models return `[]` immediately.
 */
export function notificationsForModelMutation(
  modelName: string,
  method: string,
  args: unknown[],
): NotifyEntry[] {
  if (!WRITE_METHODS.has(method)) return [];
  const entries: NotifyEntry[] = [];

  const suppressFairnessTouch =
    modelName === "sessionPlanningRequest" &&
    isSessionPlanningRequestFairnessTouch(method, args);

  if (SCHEDULE_MODELS.has(modelName) && !suppressFairnessTouch) {
    entries.push({ channel: "shbs_schedule", payload: modelName });
  }

  const workers = WORKER_ROUTES[modelName];
  if (workers) {
    for (const worker of workers) {
      if (
        worker === "notifications" &&
        modelName === "emailDelivery" &&
        isEmailDeliveryLifecycleUpdate(method, args)
      ) {
        continue;
      }
      if (
        worker === "session_planning_delivery" &&
        modelName === "sessionNotice" &&
        isSessionNoticeDeliveryLifecycleUpdate(method, args)
      ) {
        continue;
      }
      if (
        worker === "session_planning" &&
        modelName === "sessionPlanningResponse" &&
        isSessionPlanningResponseDeliveryStamp(method, args)
      ) {
        continue;
      }
      if (worker === "session_planning" && suppressFairnessTouch) {
        continue;
      }
      entries.push({ channel: "shbs_workers", payload: worker });
    }
  }

  if (shouldEmitAuthRevoke(modelName, method, args)) {
    const targetUserId = extractTargetUserId(modelName, args);
    entries.push({
      channel: "shbs_auth_revoke",
      payload: targetUserId,
    });
    // Retiring a user into `mergedIntoId` triggers `initialize_retired_history`
    // -> `revoke_changed_history_sessions` in PostgreSQL, bumping the surviving
    // user's `historyAccessRevision` and `sessionVersion` without a separate
    // Prisma User write for the survivor.
    const survivorUserId = extractMergedIntoUserId(modelName, method, args);
    if (
      survivorUserId &&
      targetUserId !== "*" &&
      survivorUserId !== targetUserId
    ) {
      entries.push({
        channel: "shbs_auth_revoke",
        payload: survivorUserId,
      });
    }
  }

  const i18nTag = I18N_MODEL_TAGS[modelName];
  if (i18nTag) {
    entries.push({ channel: "shbs_i18n", payload: i18nTag });
  }

  for (const userEntry of extractUserEventEntries(modelName, args)) {
    entries.push(userEntry);
  }

  return entries;
}
