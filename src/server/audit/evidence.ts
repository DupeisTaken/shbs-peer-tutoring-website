import { TRPCError } from "@trpc/server";
import { Prisma, type PrismaClient } from "../../../generated/prisma";
import { humanizeOperation, actionKind } from "~/lib/approval-policy";
import { SIGNUP_FIELDS } from "~/lib/signup-fields";
import { tuteeContactConfig } from "~/lib/signup-contact-config";
import { nameFieldPolicies } from "~/lib/name-field-policy";
import { notificationLockCategories } from "~/lib/notification-categories";
import { RECORD_PRIMARY_KEYS } from "~/server/recovery/record-catalog";
import {
  approvalScope,
  auditActorScope,
  auditCaptureScope,
  afterCommitScope,
  databaseScope,
  scopedDatabase,
  type AuditActor,
  flushCommittedEffects,
} from "~/server/db-scope";
import {
  inTransaction,
  isDatabaseContentionError,
  safeErrorMeta,
  serializationConflictError,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { retryUsernameSnapshot } from "~/server/auth/username-snapshot";

type Row = Record<string, unknown>;
// Deliberately positive: adding a password/token/body field to a model cannot expose it.
const safeFields = new Set([
  "roomMode",
  "roomNeedsAssignment",
  "roomVersion",
  "programOrder",
  // Numeric patrol ranks are nonprivate Room evidence, including submitted writes.
  // Keep missing legacy ranks absent; never reconstruct them from today's rooms.
  "patrolOrder",
  "preferredAssignedBlocks",
  "workloadPreferenceVersion",
  "version",
  "currentVersion",
  "nameFieldsVersion",
  "tuteeSessionExcuseCutoffHours",
  "tuteeSessionExcuseCutoffDays",
  "tuteeSessionExcuseCutoffTimeEnabled",
  "tuteeSessionExcuseCutoffMinutes",
  "meetingExcuseCutoffMinutes",
  "sessionResponseWindowHours",
  "cardAppealWindowSchoolDays",
  "subjectDropCooldownDays",
  "optOutCooldownDays",
  "signupVerificationWindowDays",
  "tuteeConsecutiveExcuseAlertThreshold",
  "tuteeExcusedAbsencesPerRedCard",
  "excuseId",
  "timingIntervalsVersion",
  "invalidatedAt",
  "invalidatedById",
  "invalidatedByName",
  "invalidityVersion",
  // Application correction revisions are public audit evidence, never receipt secrets.
  "identityRevision",
  "id",
  "role",
  "status",
  "state",
  "kind",
  "color",
  "reviewStatus",
  "active",
  "willing",
  "enabled",
  "name",
  "username",
  "englishName",
  "chineseName",
  "grade",
  "classYear",
  "firstName",
  "lastName",
  "preferredName",
  "alternativeNames",
  "gradeLevel",
  "rawGrade",
  "tuteeMember",
  "canTutor",
  "canTranslate",
  "crewStatus",
  "tutorAccessRevoked",
  "suspendedAt",
  "schoolDeparture",
  "createdAt",
  "updatedAt",
  "resolvedAt",
  "reviewedAt",
  "confirmedAt",
  "verificationDueAt",
  "firstAssignedAt",
  "eligibleAt",
  "usedAt",
  "expiresAt",
  "revokedAt",
  "resolvedById",
  "reviewedById",
  "requestedById",
  "userId",
  "tutorId",
  "tuteeId",
  "pairingId",
  "groupId",
  "primaryPairingId",
  "termId",
  "surveyId",
  "subjectId",
  "levelId",
  "applicationId",
  "removedPeriodKey",
  "schoolYear",
  "quarter",
  "dayOfWeek",
  "startMin",
  "endMin",
  "scheduleConfirmed",
  "scheduleEffectiveFrom",
  "tutorSignupOpen",
  "tuteeSignupOpen",
  "tutorSignupAccepting",
  "tuteeSignupAccepting",
  "tutorSignupOpensAt",
  "tutorSignupClosesAt",
  "tuteeSignupOpensAt",
  "tuteeSignupClosesAt",
  "signupEnabled",
  "signupOpeningStateSince",
  "signupFirstOpenedAt",
  "continuationSourceTermId",
  "continuationQuarterTransition",
  "signupOpensAt",
  "signupClosesAt",
  "tutorSignupEnabled",
  "pendingEnabled",
  "feature",
  "startDate",
  "endDate",
  "schedulingEffect",
  "isSchoolDay",
  "timetableWeekday",
  "scheduleRevision",
  "requireLatinNames",
  "requireLatinLegalNames",
  "usePreferredNames",
  "showAlternateNames",
  "captchaVersion",
  "academicallyGraduated",
  "reconfirmRequired",
  "usedByUserId",
  "issuedById",
  "crewApplicationId",
  "attempts",
  "consumedAt",
  "purpose",
  "twoFactorEnabled",
  "mustChangePassword",
  "sessionVersion",
  "verifiedAt",
  "emailVerifiedAt",
  "captchaEnabled",
  "emailNotificationsEnabled",
  "secondaryEmailBindingEnabled",
  "shareFeedbackWithTutors",
  "timeZone",
  "count",
  "points",
  "amount",
  "undone",
  "undoneAt",
  "attendanceConfirmed",
  "valid",
  "sessionId",
  "roomId",
  "actualRoomId",
  "timeSlotId",
  "meetingId",
  "primarySessionId",
  "mergeGroupId",
  "patrolId",
  "crewUserId",
  "observationId",
  "flagId",
  "adjustmentId",
  "assignmentId",
  "interviewerTutorId",
  "requestedTutorId",
  "requestedSubjectId",
  "promotedTutorId",
  "qualificationDecidedById",
  "recalledById",
  "createdById",
  "assignedById",
  "fromUserId",
  "toUserId",
  "batchId",
  "courseGroupId",
  "requestedByTutorId",
  "date",
  "month",
  "tutorStatus",
  "durationMin",
  "shFactor",
  "shCount",
  "hours",
  "online",
  "headcount",
  "creditAwardedAt",
  "windowStart",
  "observedAt",
  "expected",
  "observed",
  "excusedAt",
  "type",
  "interviewCompletedAt",
  "interviewDurationMin",
  "interviewSchoolYear",
  "interviewQuarter",
  "recalledAt",
  "ratingPreparedness",
  "ratingParticipation",
  "ratingUnderstanding",
  "ratingBehavior",
  "ratingProgress",
  "subject",
  "label",
  "title",
  "sortOrder",
  "builtIn",
  "slug",
  "languageCode",
  "emailLocale",
  "locale",
  "pinned",
]);
const contactModels = new Set(["User", "Tutor", "Tutee", "AccountEmail"]);
const contactFields = new Set(["email", "phone", "preferredContact"]);
// Decision explanations belong to specific review records, never every field named
// reason/note. Participant appeals, messages and credential payloads stay private.
const decisionFields = new Map<string, ReadonlySet<string>>([
  ["ProgramCalendarDay", new Set(["reason"])],
  ["SchoolCalendarDay", new Set(["note"])],
  ["TutorApplication", new Set(["invalidReason"])],
  ["StudentSurvey", new Set(["invalidReason"])],
  ["TuteeRequestInvalidity", new Set(["invalidReason"])],
  ["ApprovalRequest", new Set(["reviewNote"])],
  [
    "CrewApplication",
    new Set(["decisionComment", "decidedByName", "decidedAt"]),
  ],
  ["DisciplinaryCard", new Set(["reason", "reviewNote"])],
  ["SessionFlag", new Set(["decisionNote"])],
  ["MeetingAttendance", new Set(["reason"])],
  ["ServiceHourAdjustment", new Set(["reason"])],
  ["StudentAppeal", new Set(["decision"])],
  ["MessageModeration", new Set(["reason"])],
  ["AcademicConfirmation", new Set(["reason"])],
  ["HistoricalAcademicCorrection", new Set(["reason", "evidence"])],
  ["RoomUnavailability", new Set(["reason"])],
]);
const modelEvidence = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name.charAt(0).toLowerCase() + model.name.slice(1),
    {
      name: model.name,
      // Prisma 7 strips primaryKey/isId from runtime DMMF. Share the explicit
      // schema-drift-tested catalog; identities are lookup data, not disclosure policy.
      identityFields: RECORD_PRIMARY_KEYS[model.name] ?? [],
      select: Object.fromEntries(
        model.fields
          .filter(
            (field) =>
              (RECORD_PRIMARY_KEYS[model.name]?.includes(field.name) ??
                false) ||
              (safeFields.has(field.name) &&
                (field.kind === "scalar" || field.kind === "enum") &&
                field.type !== "Json" &&
                !field.isList) ||
              (model.name === "ProgramSettings" &&
                [
                  "signupFields",
                  "offeredGrades",
                  "nameFields",
                  "notificationLocks",
                ].includes(field.name)) ||
              (contactModels.has(model.name) &&
                contactFields.has(field.name)) ||
              (decisionFields.get(model.name)?.has(field.name) ?? false) ||
              (model.name === "ProgramFeature" && field.name === "key") ||
              (model.name === "Language" && field.name === "code"),
          )
          .map((field) => [field.name, true]),
      ),
    },
  ]),
);

export const AUDIT_SAFE_FIELDS: ReadonlySet<string> = safeFields;

/** Non-private fields that `safeAuditSnapshot` can emit for each Prisma model. */
export function auditProjectedEntityFields(): ReadonlyMap<
  string,
  ReadonlySet<string>
> {
  return new Map(
    Prisma.dmmf.datamodel.models.map((model) => [
      model.name,
      new Set(
        model.fields
          .filter(
            (field) =>
              (safeFields.has(field.name) &&
                (field.kind === "scalar" || field.kind === "enum") &&
                field.type !== "Json" &&
                !field.isList) ||
              (model.name === "ProgramSettings" &&
                [
                  "signupFields",
                  "offeredGrades",
                  "nameFields",
                  "notificationLocks",
                ].includes(field.name)) ||
              (contactModels.has(model.name) &&
                contactFields.has(field.name)) ||
              (decisionFields.get(model.name)?.has(field.name) ?? false),
          )
          .map((field) => field.name),
      ),
    ]),
  );
}

/** Evidence contains approved domain scalars only; nested payloads are never copied. */
export function safeAuditSnapshot(
  value: unknown,
  entity?: string,
): Prisma.InputJsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Row;
  return Object.fromEntries(
    Object.entries(value as Row).flatMap<
      [string, Prisma.InputJsonValue | null]
    >(([key, item]) => {
      if (entity === "ProgramSettings" && key === "nameFields")
        return [[key, nameFieldPolicies(item)]];
      if (entity === "ProgramSettings" && key === "notificationLocks")
        // Policy evidence contains only known categories and boolean channel locks.
        return [
          [
            key,
            Object.fromEntries(
              notificationLockCategories(item).map(
                ({ category, badgeLocked, emailLocked }) => [
                  category,
                  { badgeLocked, emailLocked },
                ],
              ),
            ),
          ],
        ];
      if (key === "offeredGrades" && Array.isArray(item)) {
        const grades: unknown[] = item;
        return [
          [
            key,
            grades.filter(
              (grade): grade is number =>
                typeof grade === "number" && Number.isInteger(grade),
            ),
          ],
        ];
      }
      if (
        key === "signupFields" &&
        item &&
        typeof item === "object" &&
        !Array.isArray(item)
      ) {
        const fields = item as Row;
        const projectedForms = Object.fromEntries(
          (["tutor", "tutee"] as const).flatMap((form) => {
            const stored = fields[form];
            if (!stored || typeof stored !== "object" || Array.isArray(stored))
              return [];
            return [
              [
                form,
                Object.fromEntries(
                  SIGNUP_FIELDS[form].flatMap((field) => {
                    const state = (stored as Row)[field.key];
                    return typeof state === "string" &&
                      ["hidden", "optional", "required"].includes(state)
                      ? [[field.key, state]]
                      : [];
                  }),
                ),
              ],
            ];
          }),
        );
        return [
          [
            key,
            Object.hasOwn(fields, "tuteeContact")
              ? { ...projectedForms, tuteeContact: tuteeContactConfig(fields) }
              : projectedForms,
          ],
        ];
      }
      // Established account/roster contacts are reviewable by authorized audit staff.
      // Challenge recipients and registration bindings remain outside this allowance.
      const decisionField = entity && decisionFields.get(entity)?.has(key);
      // This shared column also contains a participant's self-excuse. Only a record
      // explicitly marked as management attendance carries its free-text evidence.
      if (
        entity === "MeetingAttendance" &&
        key === "reason" &&
        record.excusedAt !== null
      )
        return [];
      if (
        !safeFields.has(key) &&
        !(entity && contactModels.has(entity) && contactFields.has(key)) &&
        !decisionField
      )
        return [];
      if (item instanceof Date) return [[key, item.toISOString()]];
      if (
        item === null ||
        typeof item === "string" ||
        typeof item === "boolean" ||
        (typeof item === "number" && Number.isFinite(item))
      )
        return [[key, item]];
      return [];
    }),
  );
}

export async function recordDomainAudit(
  client: TransactionDb,
  args: {
    operation: string;
    entity: string;
    entityId?: string;
    action: string;
    before?: unknown;
    after?: unknown;
    reason?: string;
    originalActionId?: string;
    effects?: Prisma.InputJsonValue;
    system?: boolean;
    outcome?: string;
  },
) {
  const initiatingActor = auditActorScope.getStore();
  const actor = args.system ? undefined : initiatingActor;
  await client.auditLog.create({
    data: {
      userId: actor?.id ?? null,
      userName: actor?.name ?? "System",
      action: args.action,
      entity: args.entity,
      entityId: args.entityId,
      operation: args.operation,
      approvalId: approvalScope.getStore(),
      details: {
        evidenceVersion: 1,
        actorRole: actor?.role ?? "SYSTEM",
        outcome: args.outcome ?? "APPLIED",
        before: safeAuditSnapshot(args.before, args.entity),
        after: safeAuditSnapshot(args.after, args.entity),
        ...(args.reason ? { reason: args.reason } : {}),
        ...(args.originalActionId
          ? { originalActionId: args.originalActionId }
          : {}),
        ...(args.effects ? { effects: args.effects } : {}),
        ...(args.system && initiatingActor
          ? {
              initiatingActorId: initiatingActor.id,
              initiatingActorRole: initiatingActor.role,
            }
          : {}),
      },
    },
  });
}

/** Errors are recorded independently after rollback; exception messages may contain secrets. */
const recordedAttempts = new WeakSet<object>();
export function auditAttemptRecorded(error: unknown) {
  return !!error && typeof error === "object" && recordedAttempts.has(error);
}
export async function recordAuditAttempt(
  client: DomainDb,
  actor: AuditActor,
  operation: string,
  error: unknown,
) {
  if (auditAttemptRecorded(error)) return;
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "INTERNAL_SERVER_ERROR";
  const outcome = ["FORBIDDEN", "UNAUTHORIZED"].includes(code)
    ? "DENIED"
    : "FAILED";
  await databaseScope.exit(() =>
    client.auditLog.create({
      data: {
        userId: actor.id,
        userName: actor.name,
        operation,
        action: `${outcome === "DENIED" ? "Denied" : "Failed"}: ${humanizeOperation(operation)}`,
        entity: operation.split(".")[0]!,
        kind: "ATTEMPT",
        approvalId: approvalScope.getStore(),
        details: {
          evidenceVersion: 1,
          actorRole: actor.role,
          outcome,
          errorCode: code,
          applied: false,
        },
      },
    }),
  );
  if (error && typeof error === "object") recordedAttempts.add(error);
}

function scalarPrimaryKeyValue(value: unknown): unknown {
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    value instanceof Date
  ) {
    return value;
  }
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "set" in value
  ) {
    return scalarPrimaryKeyValue((value as Row).set);
  }
  return undefined;
}

function resolvePrimaryKeyLookup(
  identityFields: readonly string[],
  row: unknown,
  prior: unknown,
  submitted: unknown,
): Row | undefined {
  const rowObj =
    row && typeof row === "object" && !Array.isArray(row) ? (row as Row) : null;
  const priorObj =
    prior && typeof prior === "object" && !Array.isArray(prior)
      ? (prior as Row)
      : null;
  const submittedObj =
    submitted && typeof submitted === "object" && !Array.isArray(submitted)
      ? (submitted as Row)
      : null;
  if (!identityFields.length) {
    const id =
      scalarPrimaryKeyValue(rowObj?.id) ??
      scalarPrimaryKeyValue(submittedObj?.id) ??
      scalarPrimaryKeyValue(priorObj?.id);
    return id !== undefined ? { id } : undefined;
  }
  const resolved: Array<[string, unknown]> = [];
  for (const field of identityFields) {
    const value =
      scalarPrimaryKeyValue(rowObj?.[field]) ??
      scalarPrimaryKeyValue(submittedObj?.[field]) ??
      scalarPrimaryKeyValue(priorObj?.[field]);
    if (value === undefined) return undefined;
    resolved.push([field, value]);
  }
  if (identityFields.length === 1) {
    return { [resolved[0]![0]]: resolved[0]![1] };
  }
  return { [identityFields.join("_")]: Object.fromEntries(resolved) };
}

function rowIdentityToken(
  row: unknown,
  identityFields: readonly string[],
): string | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const obj = row as Row;
  if (!identityFields.length) {
    const id = scalarPrimaryKeyValue(obj.id);
    return id !== undefined
      ? JSON.stringify([id instanceof Date ? id.toISOString() : id])
      : null;
  }
  const values: unknown[] = [];
  for (const field of identityFields) {
    const val = scalarPrimaryKeyValue(obj[field]);
    if (val === undefined) return null;
    values.push(val instanceof Date ? val.toISOString() : val);
  }
  return JSON.stringify(values);
}

function identitySortValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  return "";
}

function compareIdentityTokens(
  left: unknown,
  right: unknown,
  identityFields: readonly string[],
): number {
  const l =
    left && typeof left === "object" && !Array.isArray(left)
      ? (left as Row)
      : null;
  const r =
    right && typeof right === "object" && !Array.isArray(right)
      ? (right as Row)
      : null;
  for (const field of identityFields) {
    const ls = identitySortValue(l?.[field]);
    const rs = identitySortValue(r?.[field]);
    if (ls < rs) return -1;
    if (ls > rs) return 1;
  }
  return 0;
}

const writes = new Set([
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
const independentlyAudited = new Set([
  // Snapshot/outbox generation owns its coherent transaction and aggregate audit.
  "monthlyHours",
  "schoolHours",
  // Recovery owns its Serializable graph recheck, compensation and receipt.
  // Wrapping it in the default ReadCommitted transaction would weaken that fence.
  "recovery",
  "approval",
  "recordTransfer",
  "historicalAcademics",
  "tutorHistory",
]);
// Specific mutations that own their own transaction isolation boundary:
// - `tutee.submitSignedInSurvey` runs Serializable recovery-draft adoption (with atomic
//   domain `recordAudit`) followed by a post-commit RepeatableRead draft receipt lookup.
// - `tutee.signedInSignupReceipt` is a read-only receipt lookup (ReadCommitted intent
//   lookup followed by RepeatableRead draft read), omitting spurious NO_CHANGE audit rows
//   on success while keeping ATTEMPT audit logging on failures.
// Kept operation-scoped so other `tutee.*` mutations retain default runAuditedMutation wrapping.
const independentlyAuditedOperations = new Set([
  "tutee.submitSignedInSurvey",
  "tutee.signedInSignupReceipt",
]);
// Credential rejection intentionally commits guessing counters, and a consumed proof
// stays consumed even if a subsequent password conflict occurs. Preserve those boundaries.
const credentialOperations = new Set([
  "account.requestSecondaryEmail",
  "account.confirmSecondaryEmail",
  "account.manageSecondaryEmail",
  "account.requestEmailChange",
  "account.confirmEmailChange",
  "account.requestPasswordChangeCode",
  "account.requestSecurityStepUpCode",
  // The tutor Settings page uses these aliases of the same credential helpers.
  "tutor.requestPasswordChangeCode",
  "tutor.changePassword",
  "account.changePassword",
  "account.setTwoFactorEnabled",
]);
// These operations classify applied-state reversal from the current record. SSI
// keeps the authorization read valid until commit if another writer changes it.
const dynamicAuthorityOperations = new Set([
  "interviewManagement.complete",
  "admin.recordMeetingAttendance",
  "admin.deleteMeeting",
  "admin.setTuteeStatus",
  "admin.assignTuteeToTutor",
  "home.updateNews",
  "admin.updateAnnouncement",
  "admin.reviewCard",
]);
// Time-slot changes instead use the attendance schedule/target barriers before
// authority reads. ReadCommitted observes attendance committed while awaiting the
// barrier; an earlier Serializable snapshot could hide that newly applied state.
class ResolverFailed extends Error {
  constructor(readonly result: unknown) {
    const inner =
      result && typeof result === "object" && "error" in result
        ? (result as { error?: unknown }).error
        : undefined;
    // Only expose cause to retryUsernameSnapshot when tRPC wrapped an unmapped
    // error as INTERNAL_SERVER_ERROR (or a non-TRPCError). Deliberate domain
    // TRPCErrors (e.g., CONFLICT from interviewManagement.complete) must never
    // be retried automatically.
    const retryableCause =
      !(inner instanceof TRPCError) || inner.code === "INTERNAL_SERVER_ERROR"
        ? inner
        : undefined;
    super("Mutation rejected", { cause: retryableCause });
  }
}

/** Wrap exactly once. Existing approval locks/transactions compose via databaseScope; SMTP
 * effects wait for commit. Explicit transaction owners retain their isolation/retry contracts. */
export async function runAuditedMutation<T extends { ok: boolean }>(
  client: DomainDb,
  actor: AuditActor,
  operation: string,
  work: (client: PrismaClient) => Promise<T>,
): Promise<T> {
  const credentialOwned = credentialOperations.has(operation);
  const owned =
    credentialOwned ||
    independentlyAudited.has(operation.split(".")[0]!) ||
    independentlyAuditedOperations.has(operation);
  const currentTransaction = databaseScope.getStore();
  const changes: Prisma.InputJsonObject[] = [];
  const queue = {
    database: client,
    effects: [] as Array<() => Promise<void>>,
    committed: false,
    onFailure: async () => {
      // A durable change remains successful even when its external delivery fails.
      await client.auditLog.create({
        data: {
          userId: actor.id,
          userName: actor.name,
          entity: "EmailDelivery",
          operation,
          action: "Email delivery failed after committed change",
          details: {
            evidenceVersion: 1,
            actorRole: actor.role,
            outcome: "DELIVERY_FAILED",
            changeApplied: true,
          },
        },
      });
    },
  };
  const cache = new WeakMap<object, object>();
  const capture = {
    delegate(name: string, delegate: object) {
      const cached = cache.get(delegate);
      if (cached) return cached;
      const proxy = new Proxy(delegate, {
        get(target, key) {
          const method = Reflect.get(target, key) as unknown;
          if (typeof method !== "function") return method;
          const invoke = (...args: unknown[]): unknown =>
            Reflect.apply(method, target, args) as unknown;
          if (name === "auditLog" && key === "create")
            return (input: { data: Row }) => {
              const details = input.data.details;
              return invoke({
                ...input,
                data: {
                  ...input.data,
                  userName:
                    input.data.userName ??
                    (input.data.userId === actor.id
                      ? (actor.name ?? null)
                      : null),
                  operation: input.data.operation ?? operation,
                  approvalId: input.data.approvalId ?? approvalScope.getStore(),
                  details: {
                    evidenceVersion: 1,
                    actorRole:
                      input.data.userId == null ? "SYSTEM" : actor.role,
                    ...(!details
                      ? {
                          detailAvailability:
                            "Before/after details were not captured by this writer",
                        }
                      : {}),
                    outcome: "APPLIED",
                    ...(details && typeof details === "object" ? details : {}),
                  },
                },
              });
            };
          if (
            (owned && !credentialOwned) ||
            name === "auditLog" ||
            !writes.has(String(key))
          )
            return invoke;
          return (input: Row = {}) => {
            // Prisma's batch transaction form accepts lazy promises. Start interception on
            // consumption too, so constructing [deleteMany(), createMany()] retains ordering.
            let pending: Promise<unknown> | undefined;
            const run = () =>
              (pending ??= (async () => {
                if (credentialOwned && !databaseScope.getStore()) {
                  // Standalone proof consumption/counter writes get their own atomic evidence,
                  // while existing helper transactions remain the owner of grouped writes.
                  return inTransaction(client, (tx) =>
                    databaseScope.run(tx, async () => {
                      const scoped = scopedDatabase(tx as PrismaClient);
                      const inner = Reflect.get(scoped, name) as object;
                      return Reflect.apply(
                        Reflect.get(inner, key) as (
                          ...args: unknown[]
                        ) => unknown,
                        inner,
                        [input],
                      );
                    }),
                  );
                }
                const finder = Reflect.get(target, "findMany") as
                  ((args: Row) => Promise<unknown[]>) | undefined;
                const unique = Reflect.get(target, "findUnique") as
                  ((args: Row) => Promise<unknown>) | undefined;
                const model = modelEvidence.get(name);
                const selection =
                  model && Object.keys(model.select).length
                    ? { select: model.select }
                    : {};
                const many = String(key).includes("Many");
                const bulkOrderBy = model?.identityFields.length
                  ? model.identityFields.map((field) => ({
                      [field]: "asc" as const,
                    }))
                  : undefined;
                // Compound unique selectors are valid for findUnique, never findMany.
                const prior =
                  input.where && !many && unique
                    ? await unique.call(target, {
                        where: input.where,
                        ...selection,
                      })
                    : null;
                // Bulk evidence is complete, not a sample: every affected safe record must
                // remain reviewable even when catalogue/refresh writes exceed fifty rows.
                // Order deterministically by primary key so MVCC tuple movement cannot
                // misalign positional before/after pairs.
                const before =
                  many && !String(key).startsWith("create") && finder
                    ? await finder.call(target, {
                        where: input.where ?? {},
                        ...selection,
                        ...(bulkOrderBy ? { orderBy: bulkOrderBy } : {}),
                      })
                    : prior
                      ? [prior]
                      : [];
                const result: unknown = await invoke(input);
                const rows: unknown[] = Array.isArray(result)
                  ? result
                  : result && typeof result === "object" && !("count" in result)
                    ? [result]
                    : [];
                const affectedCount =
                  result &&
                  typeof result === "object" &&
                  "count" in result &&
                  typeof result.count === "number"
                    ? result.count
                    : Array.isArray(result)
                      ? result.length
                      : rows.length || 1;
                // Zero-row bulk writes did not mutate any database rows; do not record a
                // spurious change entry that would turn NO_CHANGE into APPLIED.
                if (many && affectedCount === 0) {
                  return result;
                }
                const submittedPayload =
                  String(key) === "upsert"
                    ? prior
                      ? input.update
                      : input.create
                    : input.data;
                const ids = before.flatMap((row) =>
                  row &&
                  typeof row === "object" &&
                  "id" in row &&
                  typeof row.id === "string"
                    ? [row.id]
                    : [],
                );
                const identities = before.flatMap((row) => {
                  if (
                    !row ||
                    typeof row !== "object" ||
                    !model?.identityFields.length
                  )
                    return [];
                  const fields = model.identityFields.map(
                    (field) => [field, (row as Row)[field]] as const,
                  );
                  return fields.every(([, value]) => value != null)
                    ? [Object.fromEntries(fields)]
                    : [];
                });
                // Prefer re-querying single-row updates/creates/upserts by resolved primary
                // key so optimistic-lock predicates (e.g. updatedAt) or mutated unique keys
                // (e.g. email) in input.where never cause the post-write lookup to miss.
                const pkLookup = !many
                  ? resolvePrimaryKeyLookup(
                      model?.identityFields ?? [],
                      rows[0],
                      prior,
                      submittedPayload,
                    )
                  : undefined;
                const lookup = pkLookup ?? input.where;
                let post =
                  !many && !String(key).startsWith("delete") && unique && lookup
                    ? await unique.call(target, {
                        where: lookup,
                        ...selection,
                      })
                    : null;
                if (
                  !post &&
                  !many &&
                  !String(key).startsWith("delete") &&
                  unique &&
                  pkLookup &&
                  input.where
                ) {
                  post = await unique.call(target, {
                    where: input.where,
                    ...selection,
                  });
                }
                let orderedRows = rows;
                if (many && rows.length > 1 && model?.identityFields.length) {
                  if (before.length > 0) {
                    const beforeRank = new Map<string, number>();
                    before.forEach((row, index) => {
                      const token = rowIdentityToken(row, model.identityFields);
                      if (token !== null) beforeRank.set(token, index);
                    });
                    orderedRows = [...rows].sort((left, right) => {
                      const lt = rowIdentityToken(left, model.identityFields);
                      const rt = rowIdentityToken(right, model.identityFields);
                      const lr = lt !== null ? beforeRank.get(lt) : undefined;
                      const rr = rt !== null ? beforeRank.get(rt) : undefined;
                      if (lr !== undefined && rr !== undefined) return lr - rr;
                      if (lr !== undefined) return -1;
                      if (rr !== undefined) return 1;
                      return compareIdentityTokens(
                        left,
                        right,
                        model.identityFields,
                      );
                    });
                  } else {
                    orderedRows = [...rows].sort((left, right) =>
                      compareIdentityTokens(left, right, model.identityFields),
                    );
                  }
                }
                const after = String(key).startsWith("delete")
                  ? []
                  : post
                    ? [post]
                    : orderedRows.length
                      ? orderedRows
                      : (ids.length || identities.length) && finder
                        ? await finder.call(target, {
                            where: ids.length
                              ? { id: { in: ids } }
                              : { OR: identities },
                            ...selection,
                            ...(bulkOrderBy ? { orderBy: bulkOrderBy } : {}),
                          })
                        : [];
                const snapshot = (row: unknown) =>
                  safeAuditSnapshot(
                    row && typeof row === "object"
                      ? {
                          ...row,
                          ...(name === "programFeature"
                            ? { feature: (row as Row).key }
                            : {}),
                          ...(name === "language"
                            ? { languageCode: (row as Row).code }
                            : {}),
                        }
                      : row,
                    model?.name,
                  );
                const change: Prisma.InputJsonObject = {
                  entity: model?.name ?? name,
                  write: String(key),
                  before: before.map(snapshot),
                  after: after.map(snapshot),
                  affectedCount,
                  submittedSafeFields: (Array.isArray(submittedPayload)
                    ? submittedPayload
                    : [submittedPayload]
                  ).map(snapshot),
                  ...(before.length === 0 && after.length === 0
                    ? {
                        detailAvailability: "No safe record snapshot available",
                      }
                    : {}),
                };
                changes.push(change);
                if (credentialOwned) {
                  const audit = (databaseScope.getStore() ?? client).auditLog;
                  await audit.create({
                    data: {
                      userId: actor.id,
                      userName: actor.name,
                      operation,
                      entity: model?.name ?? name,
                      action: `Recorded account security state: ${humanizeOperation(operation)}`,
                      details: {
                        evidenceVersion: 1,
                        actorRole: actor.role,
                        outcome: "AUTH_STATE_RECORDED",
                        change,
                      },
                    },
                  });
                }
                return result;
              })());
            return {
              then: (
                resolve: (value: unknown) => unknown,
                reject: (error: unknown) => unknown,
              ) => run().then(resolve, reject),
              catch: (reject: (error: unknown) => unknown) =>
                run().catch(reject),
              finally: (callback: () => void) => run().finally(callback),
              [Symbol.toStringTag]: "PrismaPromise",
            };
          };
        },
      });
      cache.set(delegate, proxy);
      return proxy;
    },
  };
  const execute = async (tx: TransactionDb) =>
    databaseScope.run(tx, () =>
      auditActorScope.run(actor, () =>
        auditCaptureScope.run(capture, async () => {
          const result = await work(scopedDatabase(tx as PrismaClient));
          if (!result.ok) throw new ResolverFailed(result);
          if (!owned)
            await tx.auditLog.create({
              data: {
                userId: actor.id,
                userName: actor.name,
                operation,
                kind: actionKind(operation),
                action: humanizeOperation(operation),
                entity: operation.split(".")[0]!,
                approvalId: approvalScope.getStore(),
                details: {
                  evidenceVersion: 1,
                  actorRole: actor.role,
                  outcome: changes.length ? "APPLIED" : "NO_CHANGE",
                  changes,
                },
              },
            });
          return result;
        }),
      ),
    );
  let result: T;
  try {
    if (owned) {
      const runOwned = () =>
        auditActorScope.run(actor, () =>
          auditCaptureScope.run(capture, () =>
            work(scopedDatabase(client as PrismaClient)),
          ),
        );
      // Credential mail has existing cleanup-on-failure semantics after its own commit.
      // Do not defer it beyond that cleanup boundary.
      result =
        currentTransaction || credentialOwned
          ? await runOwned()
          : await afterCommitScope.run(queue, runOwned);
      if (!result.ok) throw new ResolverFailed(result);
    } else if (currentTransaction) result = await execute(currentTransaction);
    else
      result = await retryUsernameSnapshot(() => {
        changes.length = 0;
        queue.effects.length = 0;
        queue.committed = false;
        return afterCommitScope.run(queue, () =>
          inTransaction(
            client,
            execute,
            dynamicAuthorityOperations.has(operation)
              ? { isolationLevel: "Serializable" }
              : undefined,
          ),
        );
      });
  } catch (error) {
    // Normalize outer-boundary PostgreSQL contention errors (SSI P2034/40001,
    // username-snapshot conflicts, deadlocks 40P01, and lock timeouts 55P03)
    // to HTTP 409 CONFLICT so they never leak as HTTP 500. Inside a nested
    // approval replay (`currentTransaction` set), preserve the raw error for the outer owner.
    let normalizedError: unknown = error;
    let normalizedResolverResult: T | null = null;
    if (!currentTransaction) {
      if (error instanceof ResolverFailed) {
        const inner = (error.result as { error?: unknown }).error;
        const isUnmappedInternalContention =
          inner instanceof TRPCError &&
          inner.code === "INTERNAL_SERVER_ERROR" &&
          isDatabaseContentionError(inner.cause);
        if (
          isUnmappedInternalContention ||
          (!(inner instanceof TRPCError) && isDatabaseContentionError(inner))
        ) {
          const conflict = serializationConflictError(
            inner instanceof TRPCError ? inner.cause : inner,
            "This record changed while your request was being processed. Reload and try again.",
          );
          normalizedError = conflict;
          normalizedResolverResult = {
            ...(error.result as Record<string, unknown>),
            error: conflict,
          } as unknown as T;
        }
      } else if (
        !(error instanceof TRPCError) &&
        isDatabaseContentionError(error)
      ) {
        normalizedError = serializationConflictError(
          error,
          "This record changed while your request was being processed. Reload and try again.",
        );
      }
    }
    // A replay failure belongs to the outer approval attempt, never its rolled-back replay.
    if (!currentTransaction) {
      const failure = normalizedResolverResult
        ? normalizedError
        : error instanceof ResolverFailed
          ? (error.result as { error?: unknown }).error
          : normalizedError;
      try {
        await recordAuditAttempt(client, actor, operation, failure);
      } catch (auditError) {
        console.error(
          "[audit] Failed to record audit attempt",
          safeErrorMeta(auditError),
        );
      }
    }
    if (normalizedResolverResult) return normalizedResolverResult;
    if (error instanceof ResolverFailed) return error.result as T;
    throw normalizedError;
  }
  // Result-producing effects settle the resolver's exact receipt before tRPC
  // serializes it; an already-computed primitive cannot report deferred SMTP.
  await afterCommitScope.run(queue, flushCommittedEffects);
  return result;
}
