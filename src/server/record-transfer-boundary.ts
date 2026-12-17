import { z } from "zod";
import { PATROL_CREDIT_INTERVAL_MS } from "~/server/crew/patrol-credit";
import { USERNAME_MAX_LENGTH } from "~/lib/username";

const terminalStates: Record<
  string,
  { field: string; values: readonly string[] }
> = {
  TutorApplication: {
    field: "status",
    values: ["ACCEPTED", "REJECTED", "RECALLED"],
  },
  CrewApplication: { field: "status", values: ["ACCEPTED", "REJECTED"] },
  TutorQualification: { field: "status", values: ["APPROVED", "REJECTED"] },
  TutorStatusRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED"],
  },
  TuteeRemovalRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  },
  CrewStatusRequest: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED"],
  },
  StudentRequestReview: {
    field: "state",
    values: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
  },
  StudentSignupAppeal: { field: "state", values: ["ACCEPTED", "REJECTED"] },
  StudentAppeal: { field: "state", values: ["UPHELD", "REJECTED"] },
  SessionFlag: {
    field: "state",
    values: ["DISMISSED", "WARNED", "PENALIZED", "ESCALATED"],
  },
  StudentSurvey: {
    field: "state",
    values: ["RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"],
  },
  DisciplinaryCard: { field: "reviewStatus", values: ["VALID", "INVALID"] },
};

const importedEmailSchema = z.string().email().max(254);

/** Strict canonical handle rule: 1–64 lowercase ASCII letters/digits, no whitespace or punctuation. */
export function isCanonicalImportedUsername(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= USERNAME_MAX_LENGTH &&
    /^[a-z0-9]+$/.test(value)
  );
}

/** Trim, lowercase, and validate an imported email address; returns null when blank or malformed. */
export function normalizeImportedEmail(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || !importedEmailSchema.safeParse(trimmed).success) return null;
  return trimmed;
}

/** Earliest 20-minute UTC bucket reachable by a live recent patrol submission (`observedAt >= now - 20m`).
 * Any imported patrol timestamp strictly before this boundary is outside both the rolling
 * 20-minute cooldown (`eligiblePatrolCredit`) and every live credit-window bucket. */
export function oldestLivePatrolBucketMs(now = new Date()): number {
  return (
    Math.floor(
      (now.getTime() - PATROL_CREDIT_INTERVAL_MS) / PATROL_CREDIT_INTERVAL_MS,
    ) * PATROL_CREDIT_INTERVAL_MS
  );
}

function timestamp(value: unknown) {
  if (value instanceof Date) return value.getTime();
  return typeof value === "string" || typeof value === "number"
    ? new Date(value).getTime()
    : Number.NaN;
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

export const HISTORICAL_TUTOR_STATUSES = new Set([
  "GRADUATED",
  "OPTED_OUT",
  "ARCHIVED",
  "TRANSFERRED",
]);

export function isHistoricalTutorStatus(status: string): boolean {
  return HISTORICAL_TUTOR_STATUSES.has(status);
}

export type HistoricalUserTargetState = {
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | string | null;
  crewStatus: string | null;
  schoolDepartureReason: string | null;
  tutorStatus: string | null;
  studentStatus: string | null;
};

/** Whether a User account is a live active participant (not merged, voided, or departed)
 * in any role (ACTIVE/PENDING tutor or student, or ACTIVE crew). */
export function isActiveParticipantUser(
  user: HistoricalUserTargetState | null | undefined,
): boolean {
  if (
    !user ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.schoolDepartureReason
  ) {
    return false;
  }
  return (
    (user.tutorStatus != null && !isHistoricalTutorStatus(user.tutorStatus)) ||
    (user.studentStatus != null && user.studentStatus !== "INACTIVE") ||
    user.crewStatus === "ACTIVE"
  );
}

/** Whether a User account is a live active crew member (not merged, voided, or departed). */
export function isActiveCrewUser(
  user:
    | Pick<
        HistoricalUserTargetState,
        | "mergedIntoId"
        | "recoveryVoidedAt"
        | "crewStatus"
        | "schoolDepartureReason"
      >
    | null
    | undefined,
): boolean {
  return Boolean(
    user &&
      !user.mergedIntoId &&
      !user.recoveryVoidedAt &&
      !user.schoolDepartureReason &&
      user.crewStatus === "ACTIVE",
  );
}

/** Target-boundary guard for LegacySignupDecline archive imports. */
export function legacySignupDeclineTargetError(target: {
  tuteeStatus: string | null;
  termExists: boolean;
  termActive: boolean;
  intakeTermActive: boolean;
  surveyCount: number;
  activePairingCount: number;
}): string | null {
  if (
    target.tuteeStatus !== "INACTIVE" ||
    !target.termExists ||
    target.termActive ||
    target.intakeTermActive ||
    target.surveyCount > 0 ||
    target.activePairingCount > 0
  ) {
    return "Legacy decline history requires an inactive legacy profile, an inactive decision term and no active assignments.";
  }
  return null;
}

/** Target-boundary guard for TutorStatusRequest archive imports. */
export function tutorStatusRequestTargetError(target: {
  tutorStatus: string | null;
}): string | null {
  if (
    target.tutorStatus !== null &&
    !isHistoricalTutorStatus(target.tutorStatus)
  ) {
    return "Historical tutor status requests require an inactive tutor. Use the tutor status workflow for current tutors.";
  }
  return null;
}

/** Target-boundary guard for CrewStatusRequest archive imports. */
export function crewStatusRequestTargetError(
  user:
    | Pick<
        HistoricalUserTargetState,
        | "mergedIntoId"
        | "recoveryVoidedAt"
        | "crewStatus"
        | "schoolDepartureReason"
      >
    | null
    | undefined,
): string | null {
  if (isActiveCrewUser(user)) {
    return "Historical crew status requests require an inactive, departed, or retired crew member. Use the crew status workflow for active crew members.";
  }
  return null;
}

/** Target-boundary guard for HistoricalAcademicRecord archive imports. */
export function historicalAcademicRecordTargetError(target: {
  schoolYear: unknown;
  activeTermSchoolYear: string | null;
  tutorStatus?: string | null;
  tuteeStatus?: string | null;
  tuteeIntakeTermActive?: boolean;
  linkedUsers?: readonly (HistoricalUserTargetState | null | undefined)[];
}): string | null {
  if (
    target.activeTermSchoolYear !== null &&
    typeof target.schoolYear === "string" &&
    target.schoolYear === target.activeTermSchoolYear
  ) {
    return "Historical academic records cannot target the active school year. Use the academic workflow for current standing.";
  }
  if (
    target.tutorStatus != null &&
    !isHistoricalTutorStatus(target.tutorStatus)
  ) {
    return "Historical academic records require an inactive tutor. Use the academic workflow for current participants.";
  }
  if (target.tuteeStatus != null && target.tuteeStatus !== "INACTIVE") {
    return "Historical academic records require an inactive tutee. Use the academic workflow for current participants.";
  }
  if (target.tuteeIntakeTermActive) {
    return "Historical academic records require a tutee from an inactive intake term. Use the academic workflow for current participants.";
  }
  if (target.linkedUsers?.some((user) => isActiveParticipantUser(user))) {
    return "Historical academic records require an inactive, departed, or retired account. Use the academic workflow for current participants.";
  }
  return null;
}

/** Archive admission is separate from normal creation defaults. Run only for
 * new IDs: an identical export/reimport must not reclassify current native work. */
export function historicalImportError(
  table: string,
  row: Record<string, unknown>,
  now = new Date(),
): string | null {
  if (table === "Tutor" && !isHistoricalTutorStatus(String(row.status)))
    return "Historical tutors require an explicit inactive status (GRADUATED, OPTED_OUT, ARCHIVED or TRANSFERRED). Use the tutor workflow for current participation.";
  if (table === "Tutee" && row.status !== "INACTIVE")
    return "Historical tutees require status=INACTIVE. Use the signup or roster workflow for current participation.";
  const terminal = Object.hasOwn(terminalStates, table)
    ? terminalStates[table]
    : undefined;
  if (terminal && !terminal.values.includes(String(row[terminal.field])))
    return `Historical ${table} records require an explicit completed ${terminal.field} (${terminal.values.join(", ")}). Use the current workflow for pending work.`;
  if (table === "TutorMeeting" && timestamp(row.date) > now.getTime())
    return "Historical meetings must be in the past. Create upcoming meetings in Meetings so obligations and reminders are intentional.";
  if (
    table === "MeetingAttendance" &&
    row.excusedAt != null &&
    (!Number.isFinite(timestamp(row.excusedAt)) ||
      timestamp(row.excusedAt) > now.getTime())
  )
    return "Historical meeting excuse timestamps must be in the past.";
  const patrolCutoff = oldestLivePatrolBucketMs(now);
  if (table === "Patrol") {
    const createdMs =
      row.createdAt == null ? Number.NaN : timestamp(row.createdAt);
    if (!Number.isFinite(createdMs) || createdMs >= patrolCutoff)
      return "Historical patrols require an explicit createdAt outside the active 20-minute patrol credit cooldown window. Submit current observations through Patrol.";
    if (row.creditAwardedAt != null) {
      const awardedMs = timestamp(row.creditAwardedAt);
      if (!Number.isFinite(awardedMs) || awardedMs >= patrolCutoff)
        return "Historical patrol creditAwardedAt timestamps must be outside the active 20-minute patrol credit cooldown window. Submit current observations through Patrol.";
    }
  }
  if (table === "PatrolObservation") {
    const observedMs =
      row.observedAt == null ? Number.NaN : timestamp(row.observedAt);
    if (!Number.isFinite(observedMs) || observedMs >= patrolCutoff)
      return "Historical patrol observations require an explicit observedAt outside the active 20-minute patrol credit cooldown window. Submit current observations through Patrol.";
  }
  if (table === "PatrolCreditWindow") {
    const windowMs =
      row.windowStart == null ? Number.NaN : timestamp(row.windowStart);
    if (!Number.isFinite(windowMs) || windowMs >= patrolCutoff)
      return "Historical patrol credit windows must be strictly before the active 20-minute patrol credit cooldown window.";
  }
  if (table === "Announcement" && row.active !== false)
    return "Historical announcements require active=false. Publish current announcements through Announcements.";
  if (
    table === "AnnouncementAck" &&
    row.ackedAt != null &&
    (!Number.isFinite(timestamp(row.ackedAt)) ||
      timestamp(row.ackedAt) > now.getTime())
  )
    return "Historical announcement acknowledgement timestamps must be in the past.";
  if (table === "SchoolCalendarDay") {
    const todayUtc = now.toISOString().slice(0, 10);
    if (!isValidIsoDate(row.date) || row.date >= todayUtc)
      return "Historical school calendar days must be valid dates strictly in the past. Manage current and upcoming overrides in School Calendar.";
    if (
      row.updatedAt != null &&
      (!Number.isFinite(timestamp(row.updatedAt)) ||
        timestamp(row.updatedAt) > now.getTime())
    )
      return "Historical school calendar timestamps must be in the past.";
  }
  if (table === "AcademicProfile") {
    if (
      row.confirmedAt != null &&
      (!Number.isFinite(timestamp(row.confirmedAt)) ||
        timestamp(row.confirmedAt) > now.getTime())
    )
      return "Historical academic profiles must have past confirmation timestamps. Use the academic workflow for current confirmation.";
    if (
      !["GRADUATED", "NOT_APPLICABLE"].includes(String(row.status)) &&
      row.reconfirmRequired !== true
    )
      return "Historical academic profiles require reconfirmRequired=true unless status is GRADUATED or NOT_APPLICABLE. Use the academic workflow for current standing.";
  }
  if (
    table === "AcademicConfirmation" &&
    row.confirmedAt != null &&
    (!Number.isFinite(timestamp(row.confirmedAt)) ||
      timestamp(row.confirmedAt) > now.getTime())
  )
    return "Historical academic confirmations must have past confirmation timestamps. Use the academic workflow for current confirmation.";
  if (table === "RoomUnavailability") {
    return "Historical RoomUnavailability records must be managed in Rooms because room blocks govern live recurring scheduling.";
  }
  if (table === "PolicyAcceptance") {
    if (
      row.acceptedAt == null ||
      !Number.isFinite(timestamp(row.acceptedAt)) ||
      timestamp(row.acceptedAt) > now.getTime()
    )
      return "Historical PolicyAcceptance records require a past acceptedAt timestamp. Record current policy consent through the participation workflow.";
  }
  if (
    table === "StudentSignupRevision" &&
    ["createdAt", "policyAcceptedAt"].some(
      (field) =>
        row[field] != null &&
        (!Number.isFinite(timestamp(row[field])) ||
          timestamp(row[field]) > now.getTime()),
    )
  )
    return "Historical signup revision timestamps must be in the past.";
  return null;
}

/** Full CSV archive row boundary check, adding live reference-configuration guards
 * (`Term`, `TimeSlot`, `Subject`, `SubjectLevel`, `RoomAllowedSlot`) without altering
 * operator provenance's `CURRENT_REFERENCE_CONFIGURATION` classification. */
export function recordTransferImportError(
  table: string,
  row: Record<string, unknown>,
  now = new Date(),
): string | null {
  if (table === "RoomAllowedSlot") {
    return "Historical RoomAllowedSlot records must be managed in Rooms because allowed room slots govern live recurring scheduling.";
  }
  if (table === "Term" && row.active === true)
    return "Imported terms must be inactive (active=false).";
  if (
    (table === "TimeSlot" || table === "Subject" || table === "SubjectLevel") &&
    row.active !== false
  )
    return `Historical ${table} records require active=false. Manage current catalog entries through program settings.`;
  return historicalImportError(table, row, now);
}
