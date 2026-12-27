import { APPROVAL_OPERATIONS } from "./approval-policy";
import { z } from "zod";
import { reviewCollection } from "./approval-review-collections";
import { reviewInstantValue } from "./review-instant";
import {
  nextRecruitmentTargetSchema,
  nextRecruitmentRefreshEvidenceSchema,
  sameNextRecruitmentTarget,
} from "./next-recruitment";
import { isProgramTimeZone } from "./program-time";
import {
  NAME_ACCOUNT_TYPES,
  nameFieldPolicies,
  type NameAccountType,
} from "./name-field-policy";

export type ReviewRecord = Record<string, unknown>;
export type ReviewField = {
  key: string;
  requested: unknown;
  before: unknown;
  hasBefore: boolean;
  collection?: ReturnType<typeof reviewCollection>;
};
const record = (value: unknown): ReviewRecord | null =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  !(value instanceof Date)
    ? (value as ReviewRecord)
    : null;

/** Concurrency and confirmation evidence is not part of the requested business change. */
export const reviewTechnicalFields = new Set([
  "expectedUpdatedAt",
  "clientKey",
  "identityRevision",
  "expectedInvalidityVersion",
  "invalidityVersion",
  "invalidatedById",
  "expectedRevision",
  "expectedProfileVersion",
  "expectedRoomVersion",
  "expectedVersion",
  "expectedVersions",
  "expectedIds",
  "expectedPolicy",
  "expectedState",
  "expectedEnabled",
  "expectedRestricted",
  "expectedCategories",
  "expectedTimeZone",
  "expectedTermId",
  "expectedEndDate",
  "expectedFingerprint",
  "expectedTarget",
  "expectedPreparation",
  "expectedScheduleVersion",
  "expectedLevel",
  "expectedSubject",
  "expectedSubjects",
  "expectedGroup",
  "expectedAlt",
  "expectedUseCustom",
  "expectedCodes",
  "expectedAnnouncement",
  "expectedSlot",
  "expectedRoomIds",
  "expectedName",
  "expectedBlock",
  "expectedStatus",
  "expectedAuthorityRevision",
  "expectedShare",
  "ticket",
  "signedTicket",
  "overrideTicket",
  "confirmPassword",
  "passwordHash",
  "tokenHash",
  "codeHash",
  "fingerprint",
  "profileVersion",
  "createdAt",
  "updatedAt",
]);

const reviewOpening = z.preprocess(
  (value) => (typeof value === "string" ? new Date(value) : value),
  z.date().nullable(),
);
const reviewPreparation = z.object({
  version: z.number().int().positive(),
  opensAt: reviewOpening,
  timeZone: z.string().refine(isProgramTimeZone),
  target: nextRecruitmentTargetSchema,
  matchesTarget: z.boolean(),
});
const reviewDestinationWindow = z.object({
  enabled: z.boolean(),
  opensAt: reviewOpening,
  closesAt: reviewOpening,
  previewUrl: z.string().nullable(),
});
const reviewNextSnapshot = z.object({
  target: nextRecruitmentTargetSchema,
  currentName: z.string(),
  nextName: z.string(),
  timeZone: z.string().refine(isProgramTimeZone),
  preparations: z.object({
    tutor: reviewPreparation.nullable(),
    tutee: reviewPreparation.nullable(),
  }),
  refreshEvidence: z.object({
    destination: z
      .object({
        termId: z.string(),
        tutor: reviewDestinationWindow,
        tutee: reviewDestinationWindow,
      })
      .nullable(),
    // Preserve submitted feature values and revisions alongside review summaries.
    // Historical evidence must never be filled from current settings.
    stagedFeatures: nextRecruitmentRefreshEvidenceSchema.shape.stagedFeatures,
  }),
});

const reviewScheduledRefresh = z.object({
  id: z.string().min(1), version: z.number().int().positive(),
  state: z.enum(["SCHEDULED", "BLOCKED", "FAILED", "CANCELLED", "COMPLETED"]),
  executeAt: z.preprocess((value) => typeof value === "string" ? new Date(value) : value, z.date()),
  timeZone: z.string().refine(isProgramTimeZone),
  sourceTermId: z.string(), sourceSchoolYear: z.string(), sourceQuarter: z.enum(["Q1", "Q2", "Q3", "Q4"]),
  destinationSchoolYear: z.string(), destinationQuarter: z.enum(["Q1", "Q2", "Q3", "Q4"]),
  semesterMode: z.boolean(),
});

/** Deferred authorization is reviewed from captured evidence only. Strip private
 * execution authority and never replace missing history with current settings. */
export function scheduledRefreshApprovalReview(operation: string, payload: unknown, targets: unknown) {
  const fields = record(payload);
  const captured = record(targets);
  if (!fields || !captured) return null;
  if (operation === "admin.cancelRefresh") {
    const schedule = reviewScheduledRefresh.safeParse(captured.schedule);
    if (!schedule.success || fields.id !== schedule.data.id || fields.expectedVersion !== schedule.data.version) return null;
    return { kind: "cancel" as const, schedule: schedule.data };
  }
  if (operation !== "admin.scheduleRefresh") return null;
  const snapshot = reviewNextSnapshot.safeParse(captured.nextRecruitment);
  const input = z.object({ executeAt: reviewScheduledRefresh.shape.executeAt, expectedScheduleVersion: z.number().int().nonnegative(), expectedTermId: z.string(), expectedPreparation: z.object({ target: nextRecruitmentTargetSchema }) }).safeParse(payload);
  const previous = captured.schedule === null ? null : reviewScheduledRefresh.safeParse(captured.schedule);
  if (!snapshot.success || !input.success || previous && !previous.success || captured.schedule === undefined) return null;
  const schedule = previous?.success ? previous.data : null;
  if (input.data.expectedTermId !== snapshot.data.target.sourceTermId ||
    !sameNextRecruitmentTarget(input.data.expectedPreparation.target, snapshot.data.target) ||
    input.data.expectedScheduleVersion !== (schedule?.version ?? 0) ||
    schedule && schedule.sourceTermId !== snapshot.data.target.sourceTermId) return null;
  return { kind: "schedule" as const, snapshot: snapshot.data, executeAt: input.data.executeAt, previous: schedule };
}

/** Approval JSON dates are restored only for this typed evidence. Legacy requests
 * without a captured target stay visibly unavailable, never inferred from live data. */
export function nextRecruitmentApprovalReview(
  operation: string,
  payload: unknown,
  targets: unknown,
) {
  if (
    operation !== "program.prepareNextRecruitment" &&
    operation !== "admin.refresh"
  )
    return null;
  const evidence = record(targets)?.nextRecruitment;
  if (operation === "admin.refresh") {
    const snapshot = reviewNextSnapshot.safeParse(evidence);
    return snapshot.success ? { snapshot: snapshot.data } : null;
  }
  const saved = z
    .object({
      target: nextRecruitmentTargetSchema,
      currentName: z.string(),
      nextName: z.string(),
      timeZone: z.string().refine(isProgramTimeZone),
      preparation: reviewPreparation.omit({ matchesTarget: true }).nullable(),
    })
    .safeParse(evidence);
  const input = z
    .object({
      audience: z.enum(["tutor", "tutee"]),
      opensAt: reviewOpening,
      expectedTarget: nextRecruitmentTargetSchema,
    })
    .safeParse(payload);
  if (
    !saved.success ||
    !input.success ||
    !sameNextRecruitmentTarget(input.data.expectedTarget, saved.data.target)
  )
    return null;
  const preparation = saved.data.preparation;
  const preparations = {
    tutor: null,
    tutee: null,
    [input.data.audience]: preparation
      ? {
          ...preparation,
          matchesTarget: sameNextRecruitmentTarget(
            preparation.target,
            saved.data.target,
          ),
        }
      : null,
  };
  return {
    snapshot: { ...saved.data, preparations },
    audience: input.data.audience,
    proposedOpening: input.data.opensAt,
  };
}
const targetKeys = new Set([
  "id",
  "userId",
  "requestId",
  "applicationId",
  "appealId",
  "flagId",
  "sessionId",
  "patrolId",
  "postId",
  "sectionId",
  "pageId",
  "cardId",
]);
const tableAliases: Record<string, string> = {
  Room: "rooms",
  SchoolCalendarDay: "calendar",
  ProgramCalendarDay: "programCalendar",
  StudentSettings: "settings",
  HomeContent: "content",
  MessageOverride: "translation",
  PolicyDocument: "policy",
  PageLayout: "layout",
  ProgramSettings: "programSettings",
  MonthlyHoursSchedule: "monthlyHoursSchedule",
  SchoolHoursSchedule: "schoolHoursSchedule",
  Language: "languages",
  Term: "term",
};
// Only operations that write record fields directly get an automatic field comparison.
// A decision/action's input must never be mistaken for its resulting database state.
const comparable = new Set([
  "monthlyHours.save",
  "schoolHours.save",
  "admin.reorderRooms",
  "program.setNameFields",
  "program.setCalendarDay",
  "admin.updateRoom",
  "admin.updateTutor",
  "admin.correctApplicationIdentity",
  "admin.updateTutee",
  "admin.updateSubject",
  "admin.updateSubjectLevel",
  "admin.updatePairing",
  "admin.updateAccountProfile",
  "admin.updateAccountUsername",
  "admin.setUserRole",
  "admin.setUserCanTranslate",
  "program.setTimeZone",
  "program.setTimingSettings",
  "program.setPeriodEndDate",
  "program.setProfilePolicy",
  "i18n.setLanguageEnabled",
  "admin.setMemberships",
  "admin.setTuteeStatus",
  "admin.setCrewStatus",
  "admin.updateAnnouncement",
  "admin.reviewCard",
  "admin.upsertPolicy",
  "admin.saveCourseGroup",
  "student.setCalendarDay",
  "student.resetCalendarDay",
  "student.setFeedbackSettings",
  "home.updateNews",
  "home.updateSection",
  "home.updatePage",
  "home.setContent",
  "home.setLayout",
  "localization.setString",
  "corrections.correctAttendance",
  "corrections.correctPatrol",
  "admin.updateTimeSlot",
  "subjectAvailability.setWillingness",
]);

const INVALID_DATE = Symbol("InvalidDate");

function equal(a: unknown, b: unknown): boolean {
  // JSON evidence stores dates as strings. Object key order is not a change; array order is.
  if (a instanceof Date)
    a = Number.isFinite(a.getTime()) ? a.toISOString() : INVALID_DATE;
  if (b instanceof Date)
    b = Number.isFinite(b.getTime()) ? b.toISOString() : INVALID_DATE;
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((value, i) => equal(value, b[i]));
  const left = record(a),
    right = record(b);
  return (
    !!left &&
    !!right &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every(
      (key) => Object.hasOwn(right, key) && equal(left[key], right[key]),
    )
  );
}

/** Pure presentation over immutable submission evidence: no current-record lookups,
 * mutation of the payload, or guesses when an older request lacks a snapshot. */
export function approvalReview(
  operation: string,
  payload: unknown,
  targets: unknown,
) {
  const rawInput = record(payload) ?? {};
  // Fixed calendar actions expose their resulting effect without comparing a whole range to one row.
  const input =
    operation === "student.setCalendarHoliday" ||
    operation === "student.updateCalendarHoliday"
      ? { ...rawInput, isSchoolDay: false, timetableWeekday: null }
      : operation === "student.resetCalendarDay" ||
          operation === "student.resetCalendarHoliday"
        ? { ...rawInput, active: false }
        : rawInput;
  const evidence = record(targets) ?? {};
  const groups = Object.entries(evidence).flatMap(([table, value]) => {
    const rows = (Array.isArray(value) ? value : [value])
      .map((item) => record(record(item)?.record ?? item))
      .filter((item): item is ReviewRecord => !!item);
    return rows.length ? [{ table, rows }] : [];
  });
  const table = Object.hasOwn(APPROVAL_OPERATIONS, operation)
    ? APPROVAL_OPERATIONS[operation]
    : undefined;
  const aliasedTable =
    table !== undefined && Object.hasOwn(tableAliases, table)
      ? tableAliases[table]
      : undefined;
  const primaryRows =
    (table !== undefined
      ? groups.find((group) => group.table === table)?.rows
      : undefined) ??
    (aliasedTable !== undefined
      ? groups.find((group) => group.table === aliasedTable)?.rows
      : undefined) ??
    [];
  const target = Object.entries(input).find(([key]) => targetKeys.has(key));
  // Match the primary table and exact ID/compound key. Related records are context only.
  const primary = target
    ? primaryRows.find((row) => row.id === target[1])
    : primaryRows.find((row) =>
        ["key", "code", "locale", "slug", "date"].every(
          (key) => input[key] === undefined || row[key] === input[key],
        ),
      );
  const verb = operation.split(".").at(-1) ?? "";
  const kind =
    operation === "admin.deleteSubject"
      ? ("update" as const)
      : verb.startsWith("create") || verb === "issueRegistrationCode"
        ? ("create" as const)
        : verb.startsWith("delete")
          ? ("delete" as const)
          : comparable.has(operation)
            ? ("update" as const)
            : ("action" as const);
  const context: { key: string; value: unknown }[] = [];
  const changes: ReviewField[] = [];
  const unchanged: ReviewField[] = [];
  for (const [key, requested] of Object.entries(input)) {
    if (reviewTechnicalFields.has(key) || requested === undefined) continue;
    if (operation === "program.setNameFields" && key === "accountType") {
      context.push({ key, value: requested });
      continue;
    }
    if (operation === "program.setNameFields" && key === "states") {
      const accountType = input.accountType;
      const knownRole =
        typeof accountType === "string" &&
        NAME_ACCOUNT_TYPES.includes(accountType as NameAccountType);
      // An absent settings row is the recorded default, not missing legacy evidence.
      const captured = Object.hasOwn(evidence, "programSettings") || !!primary;
      const before =
        knownRole && captured
          ? nameFieldPolicies(primary?.nameFields)[
              accountType as NameAccountType
            ]
          : undefined;
      const field = {
        key,
        requested,
        before,
        hasBefore: knownRole && captured,
      };
      (field.hasBefore && equal(before, requested) ? unchanged : changes).push(
        field,
      );
      continue;
    }
    if (operation === "admin.reorderRooms" && key === "ids") {
      const captured = Array.isArray(evidence.roomOrder)
        ? evidence.roomOrder.map(record)
        : null;
      const recorded = captured?.every(
        (room) => typeof room?.id === "string" && typeof room.name === "string",
      );
      const names = recorded
        ? new Map(captured!.map((room) => [room!.id, room!.name]))
        : null;
      changes.push({
        key: "roomOrder",
        requested:
          Array.isArray(requested) && names
            ? requested.map((id: unknown) => names.get(id) ?? id)
            : requested,
        before: recorded ? captured!.map((room) => room!.name) : undefined,
        hasBefore: !!recorded,
      });
      continue;
    }
    // Academic confirmation derives its result from the current program year.
    // The legacy schoolYear input is ignored by the executor; the expected year
    // is review context, never a promised direct edit to AcademicProfile.
    if (operation === "admin.updateAccountAcademics") {
      if (key === "schoolYear") continue;
      if (key === "expectedSchoolYear") {
        context.push({ key: "expectedSchoolYear", value: requested });
        continue;
      }
    }
    if (targetKeys.has(key)) {
      context.push({ key, value: requested });
      continue;
    }
    if (
      key === "reason" &&
      (operation.startsWith("corrections.") ||
        operation === "admin.correctApplicationIdentity")
    ) {
      context.push({ key: "requestReason", value: requested });
      continue;
    }
    if (operation === "admin.setUserCanTranslate" && key === "canTranslate") {
      // The standalone grant uses the same authored capability label as the
      // membership editor, and compares only a captured boolean permission.
      const hasBefore = typeof primary?.canTranslate === "boolean";
      const field = {
        key: "translator",
        requested,
        before: primary?.canTranslate,
        hasBefore,
      };
      (hasBefore && equal(field.before, requested) ? unchanged : changes).push(
        field,
      );
      continue;
    }
    if (
      operation === "admin.setMemberships" &&
      key === "membership" &&
      record(requested)
    ) {
      // These capabilities are stored under different column names. Only derive
      // values justified by the snapshot; an active tutor identity also depends
      // on roster status, which older User evidence does not necessarily include.
      const previous: ReviewRecord = {};
      if (typeof primary?.role === "string") {
        previous.rank = ["HEAD", "ADMIN", "COORDINATOR"].includes(primary.role)
          ? primary.role
          : "NONE";
        previous.viewer = primary.role === "VIEWER";
      }
      if (typeof primary?.tuteeMember === "boolean")
        previous.tutee = primary.tuteeMember;
      if (typeof primary?.canTranslate === "boolean")
        previous.translator = primary.canTranslate;
      if (primary && Object.hasOwn(primary, "crewStatus"))
        previous.crew = primary.crewStatus !== null;
      if (primary?.tutorId === null || primary?.tutorAccessRevoked === true)
        previous.tutor = false;
      for (const [capability, value] of Object.entries(
        requested as ReviewRecord,
      )) {
        const field = {
          key: capability,
          requested: value,
          before: previous[capability],
          hasBefore: Object.hasOwn(previous, capability),
        };
        (field.hasBefore && equal(field.before, value)
          ? unchanged
          : changes
        ).push(field);
      }
      continue;
    }
    let source = primary;
    if (
      operation === "subjectAvailability.setWillingness" &&
      key === "willing"
    ) {
      const willingness = record(evidence.willingness);
      source =
        willingness &&
        willingness.tutorId === input.tutorId &&
        willingness.subjectId === input.subjectId
          ? willingness
          : undefined;
    }
    let hasBefore = kind === "update" && !!source && Object.hasOwn(source, key);
    let before = hasBefore ? source?.[key] : undefined;
    if (operation === "admin.setCrewStatus" && key === "status") {
      hasBefore = !!source && Object.hasOwn(source, "crewStatus");
      before = hasBefore ? source?.crewStatus : undefined;
    }
    if (operation === "student.setFeedbackSettings" && key === "share") {
      hasBefore = !!source && Object.hasOwn(source, "shareFeedbackWithTutors");
      before = hasBefore ? source?.shareFeedbackWithTutors : undefined;
    }
    // Collection writes keep their old values in child snapshots, not the parent.
    // Compare only the submitted columns and only children of the exact target.
    const child =
      operation === "admin.updatePairing" && key === "tuteeIds"
        ? {
            table: "Pairing.PairingTutee",
            foreignKey: "pairingId",
            identity: "tuteeId",
          }
        : operation === "corrections.correctAttendance" && key === "tutees"
          ? {
              table: "Session.SessionTutee",
              foreignKey: "sessionId",
              identity: "tuteeId",
            }
          : operation === "corrections.correctPatrol" && key === "observations"
            ? {
                table: "Patrol.PatrolObservation",
                foreignKey: "patrolId",
                identity: "id",
                dateFields: ["observedAt"],
              }
            : null;
    if (
      child &&
      Array.isArray(requested) &&
      Array.isArray(evidence[child.table])
    ) {
      // Only the versioned attendance capture establishes the complete merged
      // block. Legacy snapshots can contain just one member's students.
      const completeAttendance =
        operation === "corrections.correctAttendance" &&
        record(evidence.reviewPresentation)?.version === 1;
      const primaryId = primary?.mergeGroupId ?? primary?.id;
      const sessionIds =
        completeAttendance && primaryId
          ? new Set(
              primaryRows
                .filter(
                  (row) =>
                    row.id === primaryId || row.mergeGroupId === primaryId,
                )
                .map((row) => row.id),
            )
          : null;
      const rows = (
        groups.find((group) => group.table === child.table)?.rows ?? []
      ).filter((row) =>
        sessionIds
          ? sessionIds.has(row[child.foreignKey])
          : row[child.foreignKey] === input.id,
      );
      hasBefore = true;
      before =
        key === "tuteeIds"
          ? rows.map((row) => row.tuteeId)
          : rows.map((row) => {
              const submitted = requested
                .map(record)
                .find((item) => item?.[child.identity] === row[child.identity]);
              // Removed children still need a readable identity and their old values.
              return submitted
                ? Object.fromEntries(
                    Object.keys(submitted)
                      .filter((field) => Object.hasOwn(row, field))
                      .map((field) => [field, row[field]]),
                  )
                : row;
            });
      if (completeAttendance && Array.isArray(before)) {
        // A student may appear in several subjects of the same saved block.
        // Coalesce only identical submitted-column originals; conflicting
        // historical duplicates keep the faithful array fallback.
        const unique = new Map<unknown, unknown>();
        let consistent = true;
        for (const value of before as unknown[]) {
          const id = record(value)?.[child.identity];
          if (unique.has(id) && !equal(unique.get(id), value))
            consistent = false;
          unique.set(id, value);
        }
        if (consistent) before = [...unique.values()];
      }
    }
    const field: ReviewField = {
      key,
      requested,
      before,
      hasBefore,
      ...(child && hasBefore
        ? {
            collection: reviewCollection(
              before,
              requested,
              child.identity,
              "dateFields" in child ? child.dateFields : [],
            ),
          }
        : {}),
    };
    if (
      operation === "corrections.correctAttendance" &&
      record(evidence.reviewPresentation)?.version !== 1 &&
      field.collection &&
      (field.collection.counts.added || field.collection.counts.removed)
    ) {
      // Absence from an older partial capture cannot establish a roster change.
      // Preserve both complete captured/submitted values in the standard reader.
      field.collection = null;
    }
    const comparisonValue = (value: unknown) =>
      child && Array.isArray(value)
        ? [...(value as unknown[])].sort((left: unknown, right: unknown) =>
            String(record(left)?.[child.identity] ?? left).localeCompare(
              String(record(right)?.[child.identity] ?? right),
            ),
          )
        : /(?:At|date|Date)$/.test(key)
          ? reviewInstantValue(value)
          : value;
    (hasBefore &&
    (field.collection
      ? field.collection.rows.every((row) => row.state === "unchanged")
      : equal(comparisonValue(field.before), comparisonValue(requested)))
      ? unchanged
      : changes
    ).push(field);
  }
  const names = new Map<string, string>();
  const references = new Map<string, ReviewRecord>();
  for (const { rows } of groups)
    for (const row of rows) {
      const name = [
        row.englishName,
        row.name,
        row.title,
        record(row.payload)?.englishName,
      ].find(
        (value): value is string => typeof value === "string" && !!value.trim(),
      );
      if (typeof row.id === "string" && name) names.set(row.id, name);
      if (typeof row.id === "string") references.set(row.id, row);
    }
  // Surface the reason/type of an underlying request beside its identity, rather
  // than forcing the reviewer into the full evidence disclosure to find its intent.
  const hasContextValue = (value: unknown) =>
    value !== undefined && value !== null && value !== "";
  if (
    kind === "action" &&
    primary &&
    ["approve", "accept", "overturn", "action"].some((key) =>
      Object.hasOwn(input, key),
    )
  ) {
    if (hasContextValue(primary.kind)) {
      context.push({ key: "kind", value: primary.kind });
    }
    const reasonKeys =
      table === "StudentAppeal"
        ? (["body", "reason"] as const)
        : table === "AccountAppeal" || table === "CrewApplication"
          ? (["message", "reason"] as const)
          : (["reason", "body", "message"] as const);
    const originalReason = reasonKeys
      .map((key) => primary[key])
      .find(hasContextValue);
    if (originalReason !== undefined) {
      context.push({ key: "originalReason", value: originalReason });
    }
  }
  // Surface a disciplinary card's immutable issuance facts beside its review edit.
  if (operation === "admin.reviewCard" && primary) {
    if (hasContextValue(primary.color)) {
      context.push({ key: "color", value: primary.color });
    } else if (hasContextValue(primary.kind)) {
      context.push({ key: "kind", value: primary.kind });
    }
    if (hasContextValue(primary.source)) {
      context.push({ key: "source", value: primary.source });
    }
    const issuedAt = [primary.createdAt, primary.issuedAt].find(hasContextValue);
    if (issuedAt !== undefined) {
      context.push({ key: "createdAt", value: issuedAt });
    }
    if (hasContextValue(primary.reason)) {
      context.push({ key: "originalReason", value: primary.reason });
    }
  }
  const removed =
    kind === "delete" && primary
      ? Object.entries(primary).filter(
          ([key]) => key !== "id" && !reviewTechnicalFields.has(key),
        )
      : [];
  return {
    kind,
    context,
    changes,
    unchanged,
    groups,
    names,
    references,
    removed,
    hasRemovalSnapshot: !!primary,
  };
}
