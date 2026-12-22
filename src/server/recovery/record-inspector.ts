import { Prisma, $Enums } from "../../../generated/prisma";
import type { DomainDb } from "../transactions";
import { RECORD_PRIMARY_KEYS } from "./record-catalog";

export type RecordKey = Record<string, string | number | boolean>;
export type InspectorAuthority = { userId: string } | { operator: true };
export type OmissionReason = "restricted" | "relation" | "size" | "unsupported";
export type RecordTable = {
  name: string;
  keyFields: string[];
  available: boolean;
  fields: Array<{
    name: string;
    type: string;
    readable: boolean;
    reason?: OmissionReason;
  }>;
};
export type InspectedRecord = {
  key: RecordKey;
  reference: RecordReference;
  fields: Record<string, unknown>;
  omitted: Array<{ field: string; reason: OmissionReason }>;
  evidence?: {
    kind: "RECOVERY_JOURNAL" | "RECOVERY_METADATA";
    interpretation: "RECORDED_RELATION_ONLY";
    affectedRecord: RecordReference | null;
    relatedRecords: RecordReference[];
  };
};
export type RecordReference = { table: string; key: RecordKey };
export type InspectRecoveryEvidenceInput = {
  table: string;
  key: RecordKey;
  cursor?: string;
  limit?: number;
};
export type RecoveryRecordEvidence = {
  version: 1;
  interpretation: "RECORDED_RELATION_ONLY";
  source: RecordReference;
  changes: InspectedRecord[];
  nextCursor: string | null;
};
export type InspectRecordsInput = {
  table: string;
  key?: RecordKey;
  cursor?: string;
  limit?: number;
};
export type InspectedRecords = {
  table: RecordTable;
  rows: InspectedRecord[];
  nextCursor: string | null;
};

export class RecordInspectorError extends Error {
  constructor(
    readonly code: "FORBIDDEN" | "BAD_REQUEST",
    message: string,
  ) {
    super(message);
    this.name = "RecordInspectorError";
  }
}

/** Positive, model-specific policies: schema additions never become readable by default.
 * In particular, no credential, private message, consent evidence or arbitrary JSON
 * snapshot is selected. Unsupported tables expose schema metadata, never row existence.
 */
const fieldPolicies: Record<string, string> = {
  // Identity corrections expose references and state only, never private history,
  // execution selections, receipt snapshots or arbitrary journal payloads.
  PersonPartitionReceipt: "id personId newPersonId createdAt",
  RetiredHistoryOwnership:
    "sourceUserId readerUserId state revision receiptId updatedAt",
  HistoryRowOwnership:
    "entity recordId readerUserId revision receiptId updatedAt",
  PersonHistoryCorrectionReceipt: "id personId destinationPersonId createdAt",
  ParticipantConsolidation:
    "kind sourceId targetId active revision receiptId effectiveAt",
  PairingExecutionSuccessor:
    "sourcePairingId targetPairingId revision receiptId effectiveAt",
  SessionPlanExecution: "planId tutorId revision receiptId",
  SessionParticipantExecution: "participantId tuteeId revision receiptId",
  SessionResponseExecution:
    "responseId userId profileKind profileId respondedByUserId revision receiptId",
  QualificationTransferGrant:
    "targetTutorId sourceTutorId sourceSubjectId subjectId approvedById approvedAt grantedAt active revision receiptId",
  PersonParticipationTransferReceipt: "id personId retainedUserId createdAt",
  StudentRequestExecutionAssignment:
    "surveyId pairingId tuteeId sourceTuteeId revision receiptId createdAt releasedAt",
  AuditLog:
    "id userId userName action entity entityId operation kind approvalId undone undoneAt createdAt",
  RecoveryAction: "id kind applicationId createdAt",
  RecoveryCheckpoint:
    "id actionId schemaVersion adapter adapterVersion sourceEntity sourceId capturedById captureTransactionId createdAt",
  RecoveryWorkflowDraft:
    "id actionId sourceSurveyId sourceTuteeId ownerUserId state version submittedSurveyId consumedAt createdAt",
  RecoveryDeliveryEffect:
    "id actionId eventId notificationId deliveryId createdAt",
  RecoveryDeliveryCancellation: "effectId recoveryKey disposition createdAt",
  RecoveryDeliveryCoverage: "eventId actionId version createdAt",
  RecoveryEvent: "id actionId transactionId kind createdAt",
  RecoveryTrackedEntity: "actionId entity recordId",
  RecoveryFence: "actionId revision",
  RecoveryChange:
    "id actionId eventId entity operation recordKey changedFields createdAt",
  RecoveryReceipt: "id actionId actorId channel createdAt",
  ImportedRecordProvenance: "entity recordId importedAt",
  ArchiveProvenanceReceipt: "id actorId planHash fingerprint channel createdAt",
  TutorApplication:
    "id identityRevision invalidatedAt invalidatedById invalidatedByName invalidityVersion firstName lastName preferredName alternativeNames type requestedTutorId requestedSubjectId qualificationDecidedById recalledAt recalledById interviewCompletedAt interviewDurationMin interviewSchoolYear interviewQuarter promotedTutorId name email preferredContact contactVerified status interviewAt decidedAt decidedByTutorId createdAt updatedAt",
  RegistrationCode:
    "id kind email tutorId applicationId crewApplicationId label issuedById issuedByName expiresAt emailVerifiedAt usedAt usedByUserId attempts createdAt",
  AccountInvitation:
    "id kind email expiresAt attempts verifiedAt accountId loginUsedAt completedAt completedUserId createdAt",
  ApprovalRequest:
    "id requesterId requesterName operation state reviewerId reviewerName createdAt reviewedAt",
  ViewerSignup:
    "id firstName lastName preferredName alternativeNames email name affiliation attempts verifiedAt usedAt createdAt",
  AccountAppeal: "id userId state decidedByName decidedAt createdAt",
  TutorStatusRequest:
    "id tutorId kind state eligibleAt createdAt resolvedAt resolvedById resolvedByName",
  TuteeRemovalRequest:
    "id tuteeId kind pairingId requestedByTutorId state eligibleAt removedPeriodKey createdAt resolvedAt resolvedById resolvedByName",
  CrewApplication:
    "id firstName lastName preferredName alternativeNames name email gradeLevel preferredContact status decidedByName decidedAt createdAt",
  CrewStatusRequest:
    "id userId kind state eligibleAt decidedByName decidedAt createdAt",
  ApplicationIdentityOriginal: "applicationId submittedAt",
  ApplicationIdentityCorrection:
    "id applicationId revision actorId actorName approvalId appliedUpdatedAt createdAt",
  DisciplinaryCard:
    "id tuteeId color source reviewStatus reviewedAt reviewedById issuedByTutorId sessionId excuseId createdAt updatedAt",
  Announcement:
    "id title pinned active audienceRestricted createdById createdAt",
  AnnouncementAck: "announcementId userId ackedAt",
  StudentSurvey:
    "id invalidatedAt invalidatedById invalidatedByName invalidityVersion email intakeTermId currentVersion submittedAt expiresAt confirmedAt publicSignupEmailConfirmedAt state tuteeId firstAssignedAt verificationDueAt priorityAt editedAt resolvedAt lastLinkSentAt",
  StudentSignupRevision:
    "id surveyId expectedVersion version actorUserId actorUserName createdAt",
  StudentSignupIntent:
    "id email submittedByUserId accountId surveyId expectedVersion attempts expiresAt receivedAt emailSentAt verifiedAt completedAt completedUserId resultVersion",
  StudentSignupAppeal:
    "id surveyId invalidityVersion actorUserId state createdAt resolvedAt resolvedByUserId",
  StudentSignupNotice:
    "id surveyId invalidityVersion kind recipientEmail accountId state attempts createdAt lastAttemptAt sentAt",
  TuteeRequestInvalidity:
    "tuteeId invalidatedAt invalidatedById invalidatedByName invalidityVersion",
  LegacySignupDecline:
    "tuteeId termId resolvedAt resolvedById resolvedByName expectedUpdatedAt",
  StudentRequestReview:
    "id surveyId legacyTuteeId legacyIntakeTermId kind requestedByUserId pairingId subjectId state createdAt resolvedAt resolvedByUserId reopenEligibleAt reopenedAt",
  StudentQuarterBlock:
    "id email intakeTermId surveyId legacyTuteeId userId createdAt",
  StudentProfileOwnership: "tuteeId userId revision",
  Person:
    "id revision primaryUserId resolutionState mergedIntoId createdAt updatedAt",
  PersonCombineReceipt: "id actorId personId outcome createdAt",
  TutorProfileOwnership: "tutorId userId revision",
  TuteeHistoryInvitation:
    "tuteeId email expectedUpdatedAt issuedById expiresAt createdAt setupCodeExpiresAt setupAttempts setupVerifiedAt setupUserId",
  HistoricalRecordInvitation:
    "scopeKey email recipientId issuedById expiresAt createdAt setupCodeExpiresAt setupAttempts setupVerifiedAt setupUserId claimedAt claimedUserId",
  StudentSettings: "id shareFeedbackWithTutors",
  StudentAppeal: "id studentId cardId state decidedById createdAt updatedAt",
  TranslationDraft:
    "id authorId operation state reviewedById createdAt updatedAt",
  AcademicConfirmation:
    "id userId status gradeLevel rawGrade schoolYear confirmedAt actorId source",
  HistoricalAcademicRecord:
    "id tutorId tuteeId rawGrade academicallyGraduated schoolYear source originalConfirmedAt recordedAt",
  HistoricalAcademicCorrection:
    "id recordId revision rawGrade schoolYear actorId actorName approvalId method correctedAt",
  User: "id personId studentId name firstName lastName preferredName legacyName alternativeNames profileVersion email username mergedIntoId recoveryVoidedAt role tuteeMember tutorAccessRevoked canTranslate crewStatus gradeLevel suspendedAt tutorId createdAt",
  Language: "code label sortOrder builtIn enabled createdAt",
  ProgramFeature: "key enabled pendingEnabled revision updatedByName updatedAt",
  SubjectLevel: "id name prefix rank apScored active createdAt",
  Term: "id name schoolYear quarter startDate endDate active signupEnabled signupOpensAt signupClosesAt signupOpeningStateSince signupFirstOpenedAt continuationSourceTermId continuationQuarterTransition tutorSignupEnabled tutorSignupOpensAt tutorSignupClosesAt nextRecruitmentRevision createdAt",
  NextRecruitmentPreparation:
    "sourceTermId audience sourceSchoolYear sourceQuarter destinationSchoolYear destinationQuarter semesterMode modeRevision opensAt timeZone version createdById updatedById updatedByName createdAt updatedAt",
  ScheduledProgramRefresh:
    "id sourceTermId sourceSchoolYear sourceQuarter destinationSchoolYear destinationQuarter semesterMode executeAt timeZone state version attempts blockedReason completedAt createdAt updatedAt",
  Tutor:
    "id personId historyIdentityRevision username englishName firstName lastName preferredName legacyName nameFieldsConfirmed alternativeNames email status preferredAssignedBlocks workloadPreferenceVersion gradeLevel academicallyGraduated gradeSchoolYear gradeConfirmedAt createdAt updatedAt",
  CourseGroup: "id name rank createdAt",
  Subject: "id name baseName groupId levelId active createdAt",
  TutorSubjectWillingness: "tutorId subjectId willing updatedAt",
  Tutee:
    "id personId historyIdentityRevision englishName firstName lastName preferredName legacyName alternativeNames email gradeLevel academicallyGraduated status signupSource intakeTermId signupSubmittedAt firstChoiceId secondChoiceId createdAt updatedAt",
  TimeSlot: "id label dayOfWeek startMin endMin active createdAt",
  TutorAvailability: "tutorId slotId",
  TuteeAvailability: "tuteeId slotId",
  Room: "id name programOrder patrolOrder restrictToAllowedSlots createdAt",
  RoomAllowedSlot: "roomId slotId createdAt",
  RoomUnavailability: "id roomId dayOfWeek startMin endMin createdAt",
  Pairing:
    "id tutorId termId subject dayOfWeek startMin endMin timeSlotId roomId groupId scheduleConfirmed scheduleEffectiveFrom roomVersion roomMode roomNeedsAssignment roomShortageKey createdAt",
  PairingGroup: "id tutorId termId primaryPairingId createdAt updatedAt",
  PairingTutee: "pairingId tuteeId",
  Session:
    "id pairingId tutorId planningCohortId date tutorStatus startMin endMin month schoolYear quarter durationMin shFactor shCount mergeGroupId timeSlotId actualRoomId online createdAt updatedAt",
  SessionTutee: "sessionId tuteeId status",
  TutorMeeting: "id title date termId createdAt",
  MeetingAttendance: "id meetingId tutorId status excusedAt",
  ServiceHourAdjustment:
    "id tutorId month schoolYear quarter type amount createdAt",
  Patrol: "id crewUserId termId hours creditAwardedAt createdAt updatedAt",
  PatrolCreditWindow: "crewUserId windowStart patrolId",
  PatrolObservation: "id patrolId roomId headcount observedAt",
  SessionFlag:
    "id sessionId tutorId expected observed state createdAt resolvedAt resolvedById resolvedByName",
  ApplicationSubjectIntent:
    "id applicationId subjectId taken hasApScore selfStudied",
  InterviewAssignment: "applicationId tutorId isHead attended createdAt",
  InterviewVote: "applicationId tutorId accept createdAt",
  TutorQualification: "tutorId subjectId approvedById status createdAt",
  QualificationGrant: "tutorId sourceSubjectId subjectId grantedAt",
  SchoolCalendarDay:
    "date isSchoolDay timetableWeekday active version scheduleRevision updatedAt",
  ProgramCalendarDay:
    "date endDate schedulingEffect active version updatedAt",
  ProgramSettings:
    "id timeZone captchaEnabled captchaVersion nameFieldsVersion requireLatinNames requireLatinLegalNames usePreferredNames showAlternateNames offeredGrades emailNotificationsEnabled secondaryEmailBindingEnabled tuteeSessionExcuseCutoffDays tuteeSessionExcuseCutoffTimeEnabled tuteeSessionExcuseCutoffMinutes meetingExcuseCutoffMinutes sessionResponseWindowHours cardAppealWindowSchoolDays subjectDropCooldownDays optOutCooldownDays signupVerificationWindowDays tuteeExcusedAbsencesPerRedCard timingIntervalsVersion updatedAt",
  AcademicProfile:
    "userId status gradeLevel rawGrade schoolYear confirmedAt reconfirmRequired",
  SchoolDeparture:
    "userId reason effectiveAt confirmedAt confirmedById source revision observerRevoked tutorDerived",
  MessageOverride: "id locale key value updatedByName updatedAt",
  HomeContent: "key locale value updatedByName updatedAt",
  NewsPost: "id status pinned publishedAt createdByName createdAt updatedAt",
  NewsTranslation: "id postId locale title body",
  HomeImage: "id mimeType byteSize alt createdByName createdAt",
  LandingSection:
    "id sortOrder published openByDefault mode slug createdByName createdAt updatedAt",
  LandingSectionTranslation: "id sectionId locale title body",
  CustomPage:
    "id slug published showInNav navOrder createdByName createdAt updatedAt",
};

export const RECORD_FIELD_POLICIES: Readonly<Record<string, string>> =
  fieldPolicies;

const models = Prisma.dmmf.datamodel.models;
// Prisma 7's runtime datamodel strips both primary-key flags and enum definitions.
// Generated enum exports retain Prisma's value names and declaration order.
const enumValues: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    Object.entries($Enums as Record<string, Record<string, string>>).map(
      ([name, values]) => [name, Object.values(values)],
    ),
  );
function modelFor(name: string) {
  const model = models.find((candidate) => candidate.name === name);
  if (!model) throw new RecordInspectorError("BAD_REQUEST", "Unknown table.");
  return model;
}
type Model = ReturnType<typeof modelFor>;
function primaryFields(model: Model) {
  return [...(RECORD_PRIMARY_KEYS[model.name] ?? [])];
}
function reviewedJsonField(model: Model, name: string) {
  return (
    model.name === "RecoveryChange" &&
    (name === "recordKey" || name === "changedFields")
  );
}
function metadata(model: Model): RecordTable {
  const allowed = new Set((fieldPolicies[model.name] ?? "").split(" "));
  const keyFields = primaryFields(model);
  // Even a single unsafe identity disables browsing, filtering and pagination.
  const available =
    keyFields.length > 0 && keyFields.every((key) => allowed.has(key));
  return {
    name: model.name,
    keyFields,
    available,
    fields: model.fields.map((field) => {
      const readable =
        available &&
        field.kind !== "object" &&
        (field.type !== "Json" || reviewedJsonField(model, field.name)) &&
        allowed.has(field.name);
      return {
        name: field.name,
        type: field.type,
        readable,
        ...(!readable
          ? {
              reason:
                field.kind === "object"
                  ? ("relation" as const)
                  : available
                    ? ("restricted" as const)
                    : ("unsupported" as const),
            }
          : {}),
      };
    }),
  };
}

/** The caller supplies identity, never a session role. Each request rechecks the
 * persisted account; a retired, suspended or demoted account loses access immediately.
 * Operator authority is only constructed by the trusted host CLI, never HTTP input.
 */
async function authorize(db: DomainDb, authority: InspectorAuthority) {
  if ("operator" in authority && authority.operator === true) return;
  if (!("userId" in authority))
    throw new RecordInspectorError(
      "FORBIDDEN",
      "Administrator access required.",
    );
  // SchoolDeparture retires participation, not an independently retained staff role.
  // mergedIntoId is the permanent login-retirement marker used by authentication.
  const account = await db.user.findUnique({
    where: { id: authority.userId },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !account ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(account.role)
  ) {
    throw new RecordInspectorError(
      "FORBIDDEN",
      "Administrator access required.",
    );
  }
}

export async function listRecordTables(
  db: DomainDb,
  authority: InspectorAuthority,
): Promise<RecordTable[]> {
  await authorize(db, authority);
  return models.map(metadata).sort((a, b) => a.name.localeCompare(b.name));
}

function validatedKey(
  model: Model,
  input: unknown,
): { persisted: Record<string, unknown>; key: RecordKey } {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new RecordInspectorError(
      "BAD_REQUEST",
      "An exact primary key object is required.",
    );
  const value = input as Record<string, unknown>;
  const keys = primaryFields(model);
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  )
    throw new RecordInspectorError(
      "BAD_REQUEST",
      "Supply every primary key field and no other fields.",
    );
  const persisted: Record<string, unknown> = {};
  const key: RecordKey = {};
  for (const name of keys) {
    const field = model.fields.find((candidate) => candidate.name === name)!;
    const item = value[name];
    const valid =
      field.type === "Int" || field.type === "Float"
        ? typeof item === "number" &&
          Number.isFinite(item) &&
          (field.type !== "Int" || Number.isInteger(item))
        : field.type === "Boolean"
          ? typeof item === "boolean"
          : typeof item === "string" && item.length > 0 && item.length <= 1024;
    if (!valid)
      throw new RecordInspectorError(
        "BAD_REQUEST",
        "Invalid primary key value.",
      );
    if (
      field.kind === "enum" &&
      !enumValues[field.type]?.includes(item as string)
    )
      throw new RecordInspectorError(
        "BAD_REQUEST",
        "Invalid enum primary key value.",
      );
    key[name] = item as string | number | boolean;
    if (field.type === "BigInt") {
      if (
        !/^-?(0|[1-9]\d*)$/.test(item as string) ||
        (item as string).length > 20
      )
        throw new RecordInspectorError(
          "BAD_REQUEST",
          "BigInt keys require a decimal string.",
        );
      persisted[name] = BigInt(item as string);
      if (
        (persisted[name] as bigint) < -9223372036854775808n ||
        (persisted[name] as bigint) > 9223372036854775807n
      )
        throw new RecordInspectorError(
          "BAD_REQUEST",
          "BigInt key is outside the persisted range.",
        );
    } else if (field.type === "DateTime") {
      const date = new Date(item as string);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== item)
        throw new RecordInspectorError(
          "BAD_REQUEST",
          "Date keys require an ISO timestamp.",
        );
      persisted[name] = date;
    } else persisted[name] = item;
  }
  return { persisted, key };
}

/** Journal keys contain extra foreign keys. Project only the target's reviewed
 * primary key, never a capability or an arbitrary JSON property. A record relation
 * is investigation evidence; it does not establish that an effect was caused. */
function journalProjection(result: Record<string, unknown>) {
  const target =
    typeof result.entity === "string"
      ? models.find((candidate) => candidate.name === result.entity)
      : undefined;
  if (!target || !metadata(target).available)
    return {
      recordKey: undefined,
      changedFields: undefined,
      affectedRecord: null,
    };
  let recordKey: RecordKey | undefined;
  const raw = result.recordKey;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const entries = Object.entries(raw);
    const keys = primaryFields(target);
    const knownKeys =
      entries.length > 0 &&
      entries.length <= 200 &&
      entries.every(
        ([name, value]) =>
          (name === "id" || name.endsWith("Id") || keys.includes(name)) &&
          target.fields.some(
            (field) => field.name === name && field.kind !== "object",
          ) &&
          (value === null ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value)) ||
            (typeof value === "string" && value.length <= 1024)),
      );
    if (knownKeys) {
      try {
        const candidate = Object.fromEntries(
          keys.map((key) => [key, (raw as Record<string, unknown>)[key]]),
        );
        recordKey = validatedKey(target, candidate).key;
      } catch {
        // Malformed historical evidence stays omitted; do not repair or echo it.
      }
    }
  }
  const changed = result.changedFields;
  const changedFields =
    Array.isArray(changed) &&
    changed.length <= 200 &&
    new Set(changed).size === changed.length &&
    changed.every(
      (name: unknown) =>
        typeof name === "string" &&
        /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(name) &&
        target.fields.some(
          (field) => field.name === name && field.kind !== "object",
        ),
    )
      ? (changed as string[])
      : undefined;
  return {
    recordKey,
    changedFields,
    affectedRecord: recordKey ? { table: target.name, key: recordKey } : null,
  };
}

/** Reviewed scalar identities only. In particular, polymorphic sources and
 * receipt keys never become guessed references or disclose protected targets. */
const recoveryReferenceFields: Readonly<
  Record<string, readonly (readonly [string, string])[]>
> = {
  RecoveryCheckpoint: [["actionId", "RecoveryAction"]],
  RecoveryWorkflowDraft: [["actionId", "RecoveryAction"]],
  RecoveryDeliveryEffect: [
    ["actionId", "RecoveryAction"],
    ["eventId", "RecoveryEvent"],
  ],
  RecoveryDeliveryCancellation: [["effectId", "RecoveryDeliveryEffect"]],
  RecoveryDeliveryCoverage: [
    ["actionId", "RecoveryAction"],
    ["eventId", "RecoveryEvent"],
  ],
  RecoveryEvent: [["actionId", "RecoveryAction"]],
  RecoveryTrackedEntity: [["actionId", "RecoveryAction"]],
  RecoveryFence: [["actionId", "RecoveryAction"]],
  RecoveryChange: [
    ["actionId", "RecoveryAction"],
    ["eventId", "RecoveryEvent"],
  ],
  RecoveryReceipt: [["actionId", "RecoveryAction"]],
};

function recoveryReferences(
  model: Model,
  table: RecordTable,
  result: Record<string, unknown>,
) {
  const references: RecordReference[] = [];
  for (const [name, targetName] of recoveryReferenceFields[model.name] ?? []) {
    if (!table.fields.some((field) => field.name === name && field.readable))
      continue;
    const target = modelFor(targetName);
    if (!metadata(target).available) continue;
    try {
      references.push({
        table: targetName,
        key: validatedKey(target, { id: result[name] }).key,
      });
    } catch {
      // Malformed legacy metadata cannot authorize navigation to another root.
    }
  }
  return references;
}

function projectRecord(
  model: Model,
  table: RecordTable,
  result: Record<string, unknown>,
): InspectedRecord {
  const fields: Record<string, unknown> = {};
  const omitted = table.fields
    .filter((field) => !field.readable)
    .map((field) => ({ field: field.name, reason: field.reason! }));
  const projection =
    model.name === "RecoveryChange" ? journalProjection(result) : null;
  for (const field of table.fields.filter((entry) => entry.readable)) {
    const value =
      projection && reviewedJsonField(model, field.name)
        ? projection[field.name as "recordKey" | "changedFields"]
        : result[field.name];
    if (reviewedJsonField(model, field.name) && value === undefined)
      omitted.push({ field: field.name, reason: "restricted" });
    else if (
      typeof value === "string" &&
      value.length > 32768 &&
      !table.keyFields.includes(field.name)
    )
      omitted.push({ field: field.name, reason: "size" });
    else
      fields[field.name] =
        value instanceof Date
          ? value.toISOString()
          : typeof value === "bigint"
            ? value.toString()
            : value;
  }
  const key = Object.fromEntries(
    table.keyFields.map((name) => [name, fields[name]]),
  ) as RecordKey;
  const relatedRecords = recoveryReferences(model, table, result);
  return {
    key,
    reference: { table: model.name, key },
    fields,
    omitted,
    ...(projection || relatedRecords.length
      ? {
          evidence: {
            kind: projection
              ? ("RECOVERY_JOURNAL" as const)
              : ("RECOVERY_METADATA" as const),
            interpretation: "RECORDED_RELATION_ONLY" as const,
            affectedRecord: projection?.affectedRecord ?? null,
            relatedRecords,
          },
        }
      : {}),
  };
}

/** Read only through trusted generated model/field metadata and bound Prisma values.
 * Lexicographic primary-key pagination also handles compound keys without offsets.
 * This module intentionally has no Next, env, auth, shared db or domain-runtime imports.
 */
export async function inspectRecords(
  db: DomainDb,
  authority: InspectorAuthority,
  input: InspectRecordsInput,
): Promise<InspectedRecords> {
  await authorize(db, authority);
  const model = modelFor(input.table);
  const table = metadata(model);
  if (!table.available)
    throw new RecordInspectorError(
      "FORBIDDEN",
      "This table exposes metadata only; no approved row policy is available.",
    );
  const limit = input.limit ?? 25;
  const maxLimit =
    "operator" in authority && authority.operator === true ? 100 : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    throw new RecordInspectorError(
      "BAD_REQUEST",
      `Page size must be between 1 and ${maxLimit}.`,
    );
  let where: Record<string, unknown> = {};
  if (input.key !== undefined) where = validatedKey(model, input.key).persisted;
  if (input.cursor) {
    if (input.key || input.cursor.length > 8192)
      throw new RecordInspectorError("BAD_REQUEST", "Invalid cursor.");
    let decoded: unknown;
    try {
      decoded = JSON.parse(
        Buffer.from(input.cursor, "base64url").toString("utf8"),
      );
    } catch {
      throw new RecordInspectorError("BAD_REQUEST", "Invalid cursor.");
    }
    if (
      !decoded ||
      typeof decoded !== "object" ||
      !("table" in decoded) ||
      decoded.table !== model.name ||
      !("key" in decoded)
    )
      throw new RecordInspectorError("BAD_REQUEST", "Invalid cursor.");
    const after = validatedKey(model, decoded.key).persisted;
    where = {
      OR: table.keyFields.flatMap((name, index) => {
        const field = model.fields.find(
          (candidate) => candidate.name === name,
        )!;
        let comparison: unknown = { gt: after[name] };
        // Prisma enum/boolean filters do not provide `gt`. Their finite domain
        // supplies the next values while preserving the database's enum order.
        if (field.kind === "enum") {
          const values = enumValues[field.type]!;
          const remaining = values.slice(
            values.indexOf(after[name] as string) + 1,
          );
          if (!remaining.length) return [];
          comparison = { in: remaining };
        } else if (field.type === "Boolean") {
          if (after[name] === true) return [];
          comparison = true;
        }
        return [
          {
            ...Object.fromEntries(
              table.keyFields.slice(0, index).map((key) => [key, after[key]]),
            ),
            [name]: comparison,
          },
        ];
      }),
    };
  }
  const selected = table.fields.filter((field) => field.readable);
  const delegateName = model.name[0]!.toLowerCase() + model.name.slice(1);
  const delegate = (
    db as unknown as Record<
      string,
      { findMany: (args: unknown) => Promise<Array<Record<string, unknown>>> }
    >
  )[delegateName];
  if (!delegate)
    throw new RecordInspectorError("BAD_REQUEST", "Table is unavailable.");
  const results = await delegate.findMany({
    where,
    select: Object.fromEntries(selected.map((field) => [field.name, true])),
    orderBy: table.keyFields.map((field) => ({ [field]: "asc" })),
    take: limit + 1,
  });
  const rows = results
    .slice(0, limit)
    .map((result) => projectRecord(model, table, result));
  const last = rows.at(-1);
  return {
    table,
    rows,
    nextCursor:
      results.length > limit && last
        ? Buffer.from(JSON.stringify(last.reference)).toString("base64url")
        : null,
  };
}

/** Bounded, one-hop journal navigation. Callers can follow returned action/event
 * references explicitly; this reader never claims a complete causal closure. */
export async function inspectRecoveryEvidence(
  db: DomainDb,
  authority: InspectorAuthority,
  input: InspectRecoveryEvidenceInput,
): Promise<RecoveryRecordEvidence> {
  await authorize(db, authority);
  const sourceModel = modelFor(input.table);
  if (!metadata(sourceModel).available)
    throw new RecordInspectorError(
      "FORBIDDEN",
      "This table exposes metadata only; no approved row policy is available.",
    );
  const validated = validatedKey(sourceModel, input.key);
  const source = { table: sourceModel.name, key: validated.key };
  const limit = input.limit ?? 25;
  // Both transports share a single bounded evidence-page policy.
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new RecordInspectorError(
      "BAD_REQUEST",
      "Evidence page size must be between 1 and 50.",
    );
  let where: Prisma.RecoveryChangeWhereInput =
    source.table === "RecoveryAction"
      ? { actionId: source.key.id as string }
      : source.table === "RecoveryEvent"
        ? { eventId: source.key.id as string }
        : source.table === "RecoveryChange"
          ? { id: validated.persisted.id as bigint }
          : {
              entity: source.table,
              AND: Object.entries(source.key).map(([name, value]) => ({
                recordKey: { path: [name], equals: value },
              })),
            };
  // Recovery metadata is not itself a domain journal target. Resolve only its
  // exact persisted action/event identity, never scope/answers/source JSON.
  const anchorFields =
    source.table !== "RecoveryEvent" && source.table !== "RecoveryChange"
      ? (recoveryReferenceFields[source.table] ?? []).filter(
          ([, target]) =>
            target === "RecoveryAction" || target === "RecoveryEvent",
        )
      : [];
  let anchor: Record<string, string> | null | undefined;
  if (anchorFields.length) {
    anchor = null;
    const delegateName =
      sourceModel.name[0]!.toLowerCase() + sourceModel.name.slice(1);
    const delegate = (
      db as unknown as Record<
        string,
        {
          findMany: (args: unknown) => Promise<Array<Record<string, unknown>>>;
        }
      >
    )[delegateName];
    if (!delegate)
      throw new RecordInspectorError("BAD_REQUEST", "Table is unavailable.");
    const [record] = await delegate.findMany({
      where: validated.persisted,
      select: Object.fromEntries(anchorFields.map(([name]) => [name, true])),
      take: 1,
    });
    if (record) {
      const references = recoveryReferences(
        sourceModel,
        metadata(sourceModel),
        record,
      );
      if (references.length === anchorFields.length) {
        anchor = Object.fromEntries(
          anchorFields.map(([name, target]) => [
            name,
            references.find((reference) => reference.table === target)!.key
              .id as string,
          ]),
        );
        where = {
          actionId: anchor.actionId!,
          ...(anchor.eventId ? { eventId: anchor.eventId } : {}),
        };
      }
    }
  }
  let after: bigint | undefined;
  if (input.cursor) {
    try {
      if (input.cursor.length > 8192) throw new Error();
      const cursor = JSON.parse(
        Buffer.from(input.cursor, "base64url").toString("utf8"),
      ) as {
        version?: unknown;
        source?: unknown;
        after?: unknown;
        anchor?: unknown;
      };
      if (
        cursor.version !== 1 ||
        JSON.stringify(cursor.source) !== JSON.stringify(source) ||
        JSON.stringify(cursor.anchor) !== JSON.stringify(anchor)
      )
        throw new Error();
      after = validatedKey(modelFor("RecoveryChange"), { id: cursor.after })
        .persisted.id as bigint;
    } catch {
      throw new RecordInspectorError("BAD_REQUEST", "Invalid evidence cursor.");
    }
  }
  if (anchor === null)
    return {
      version: 1,
      interpretation: "RECORDED_RELATION_ONLY",
      source,
      changes: [],
      nextCursor: null,
    };
  const model = modelFor("RecoveryChange");
  const table = metadata(model);
  const results = await db.recoveryChange.findMany({
    where: {
      AND: [where, ...(after !== undefined ? [{ id: { gt: after } }] : [])],
    },
    select: Object.fromEntries(
      table.fields
        .filter((field) => field.readable)
        .map((field) => [field.name, true]),
    ),
    orderBy: { id: "asc" },
    take: limit + 1,
  });
  const changes = results
    .slice(0, limit)
    .map((result) => projectRecord(model, table, result));
  const last = changes.at(-1);
  return {
    version: 1,
    interpretation: "RECORDED_RELATION_ONLY",
    source,
    changes,
    nextCursor:
      results.length > limit && last
        ? Buffer.from(
            JSON.stringify({ version: 1, source, anchor, after: last.key.id }),
          ).toString("base64url")
        : null,
  };
}
