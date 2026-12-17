import { autoAbsenceCardTuteeIds } from "~/lib/attendance-submission";
import type {
  SessionTutorStatus,
  TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  planParticipantUserLocks,
  type PlannedUserRowLock,
} from "~/server/corrections/card";

export interface AttendanceSubmissionDisciplineLockPlan {
  /** Whether discipline pre-locks (account-profile, course-catalogue, tutee scope) are required. */
  needsDisciplinePrelock: boolean;
  /** Sorted deduplicated raw tutee IDs eligible for auto-issued RED absence cards. */
  candidateAutoRedTuteeIds: string[];
  /** Sorted deduplicated execution tutee IDs to pass to syncPunishmentRemoval(..., { prelockedProfiles: true }). */
  syncExecutionTuteeIds: string[];
  /** Sorted deduplicated tutee IDs (raw + consolidated execution + active-pairing co-tutees) to pre-lock for survey/tutee:*. */
  scopeTuteeIds: string[];
  /** Sorted deduplicated User IDs requiring account-profile:<id> advisory locks. */
  profileLockUserIds: string[];
  /** Sorted deduplicated User row locks (FOR UPDATE for target owners, FOR SHARE for distinct submitting tutor). */
  userRowLocks: PlannedUserRowLock[];
}

function isReadonlyMap(
  map: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): map is ReadonlyMap<string, string> {
  return map instanceof Map;
}

function resolveExecutionId(
  rawId: string,
  map?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  if (!map) return rawId;
  if (isReadonlyMap(map)) return map.get(rawId) ?? rawId;
  return map[rawId] ?? rawId;
}

/**
 * Pure canonical lock planner for `tutor.submitAttendance` when unexcused absences
 * can auto-issue RED cards and trigger `syncPunishmentRemoval(..., { prelockedProfiles: true })`.
 *
 * Guarantees:
 * - Zero discipline pre-locks when `DISCIPLINE` is off, tutor is absent, or no tutee is unexcused absent.
 * - Deterministic permutation-invariant ascending lock order for profiles, `User` rows,
 *   tutee request-review/`tutee:*` scope, and `syncPunishmentRemoval` execution tutee IDs.
 * - `User FOR UPDATE` dominates `FOR SHARE` when the submitting tutor is also an active-pairing owner
 *   (preventing `FOR SHARE -> FOR UPDATE` lock upgrades).
 */
export function planAttendanceSubmissionDisciplineLocks(params: {
  actorUserId: string;
  disciplineEnabled: boolean;
  tutorStatus: SessionTutorStatus;
  tutees: readonly { tuteeId: string; status: TuteeAttendanceStatus }[];
  executionIdByRawTuteeId?:
    | ReadonlyMap<string, string>
    | Readonly<Record<string, string>>;
  activePairingCoTuteeIds?: readonly string[];
  ownerUserIds?: readonly string[];
  /** Optional EXCUSED_ABSENT cohort tutee IDs that could trigger inline late-excuse auto red cards. */
  excusedAutoRedTuteeIds?: readonly string[];
}): AttendanceSubmissionDisciplineLockPlan {
  const unexcusedAutoRed = params.disciplineEnabled
    ? autoAbsenceCardTuteeIds({
        tutorStatus: params.tutorStatus,
        tutees: params.tutees,
        overlappingReviewHold: false,
      })
    : [];
  const candidateAutoRedTuteeIds = [
    ...new Set([
      ...unexcusedAutoRed,
      ...(params.disciplineEnabled && params.tutorStatus !== "TUTOR_ABSENT"
        ? (params.excusedAutoRedTuteeIds ?? [])
        : []),
    ]),
  ].sort();

  if (candidateAutoRedTuteeIds.length === 0) {
    return {
      needsDisciplinePrelock: false,
      candidateAutoRedTuteeIds: [],
      syncExecutionTuteeIds: [],
      scopeTuteeIds: [],
      profileLockUserIds: [],
      userRowLocks: [{ userId: params.actorUserId, mode: "SHARE" }],
    };
  }

  const syncExecutionTuteeIds = [
    ...new Set(
      candidateAutoRedTuteeIds.map((rawId) =>
        resolveExecutionId(rawId, params.executionIdByRawTuteeId),
      ),
    ),
  ].sort();

  const userPlan = planParticipantUserLocks({
    actorId: params.actorUserId,
    rawTuteeIds: candidateAutoRedTuteeIds,
    executionTuteeIds: syncExecutionTuteeIds,
    ownerIds: params.ownerUserIds ?? [],
  });

  const scopeTuteeIds = [
    ...new Set([
      ...userPlan.tuteeIds,
      ...(params.activePairingCoTuteeIds ?? []),
    ]),
  ].sort();

  return {
    needsDisciplinePrelock: true,
    candidateAutoRedTuteeIds,
    syncExecutionTuteeIds,
    scopeTuteeIds,
    profileLockUserIds: userPlan.profileLockUserIds,
    userRowLocks: userPlan.userRowLocks,
  };
}
