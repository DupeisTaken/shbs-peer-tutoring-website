import { TRPCError } from "@trpc/server";
import type { DomainDb } from "~/server/transactions";

export const schedulingNoticeRetentionMessage =
  "Scheduling notices must be retained. Suspend this account, change its memberships, or combine duplicate accounts instead of deleting it.";

export const publishedPairingDeletionMessage =
  "Cannot delete a pairing with published dated-session records. Remove or reschedule its students instead of deleting the pairing.";

export const activeRequestPairingDeletionMessage =
  "Cannot delete a pairing with active student signup assignment links. Unassign those student requests first.";

export type PairingDeletionGuardCounts = {
  sessionPlanAssignments: number;
  sessionPlanContinuationMembers: number;
  sessionPlanExecutions?: number;
  activeRequestAssignments: number;
};

export type PairingDeletionGuardBlocker =
  | "publishedSessionPlan"
  | "activeStudentRequestAssignment";

export type PairingRequestExecutionCandidate = {
  surveyId: string;
  tuteeId: string;
  sourceTuteeId: string;
  hasPairingTutee: boolean;
  pairingTermId: string;
  pairingTermActive: boolean;
  survey: {
    state: string;
    tuteeId: string | null;
    intakeTermId: string;
    confirmedAt: Date | null;
    verificationDueAt: Date | null;
  } | null;
};

/**
 * Matches `studentRequestExecutionAssignments` + `assertSignupEditPeriod` so
 * `admin.deletePairing` blocks iff an unreleased request assignment is live and
 * reachable through `studentWorkflow.headUnassign`. Detached, closed, expired,
 * or inactive-term rows are stale and can be stamped released on deletion.
 */
export function isLiveRequestExecutionAssignment(
  candidate: PairingRequestExecutionCandidate,
  now: Date = new Date(),
): boolean {
  if (!candidate.pairingTermActive || !candidate.hasPairingTutee) return false;
  const survey = candidate.survey;
  if (!survey) return false;
  if (survey.state !== "OPEN") return false;
  if (!survey.tuteeId || survey.tuteeId !== candidate.sourceTuteeId) {
    return false;
  }
  if (survey.intakeTermId !== candidate.pairingTermId) return false;
  if (
    !survey.confirmedAt &&
    survey.verificationDueAt !== null &&
    survey.verificationDueAt <= now
  ) {
    return false;
  }
  return true;
}

/**
 * Pure deletion-guard classifier for `admin.deletePairing`.
 * Published dated-session evidence (`SessionPlanAssignment`,
 * `SessionPlanContinuationMember`, or transferred `SessionPlanExecution`
 * target mapping) takes precedence over live unreleased open-signup links
 * (`StudentRequestExecutionAssignment` with `releasedAt: null`).
 */
export function pairingDeletionGuardBlocker(
  counts: PairingDeletionGuardCounts,
): PairingDeletionGuardBlocker | null {
  if (
    counts.sessionPlanAssignments > 0 ||
    counts.sessionPlanContinuationMembers > 0 ||
    (counts.sessionPlanExecutions ?? 0) > 0
  ) {
    return "publishedSessionPlan";
  }
  if (counts.activeRequestAssignments > 0) {
    return "activeStudentRequestAssignment";
  }
  return null;
}

export type StalePairingRequestAssignment = {
  surveyId: string;
  tuteeId: string;
  sourceTuteeId: string;
};

/**
 * Publication and active open-signup execution links are un-FKed scalar
 * references to `Pairing.id`. Caller must hold `lockSessionPlanning(tx)` in
 * canonical lock order so concurrent publication cannot race past this guard.
 *
 * Returns any stale/closed unreleased `StudentRequestExecutionAssignment` rows
 * so the caller can acquire `lockStudentRequestExecution` and stamp
 * `releasedAt` + increment `revision` before deleting the pairing.
 */
export async function assertNoPublishedPairingDeletion(
  database: DomainDb,
  pairingId: string,
  now: Date = new Date(),
): Promise<{ staleRequestAssignments: StalePairingRequestAssignment[] }> {
  const [
    sessionPlanAssignments,
    sessionPlanContinuationMembers,
    sessionPlanExecutions,
    unreleasedAssignments,
  ] = await Promise.all([
    database.sessionPlanAssignment.count({ where: { pairingId } }),
    database.sessionPlanContinuationMember.count({ where: { pairingId } }),
    database.sessionPlanExecution.count({
      where: {
        assignments: { array_contains: [{ targetPairingId: pairingId }] },
      },
    }),
    database.studentRequestExecutionAssignment.findMany({
      where: { pairingId, releasedAt: null },
      select: { surveyId: true, tuteeId: true, sourceTuteeId: true },
      orderBy: [{ surveyId: "asc" }, { tuteeId: "asc" }],
    }),
  ]);

  let activeRequestAssignments = 0;
  const staleRequestAssignments: StalePairingRequestAssignment[] = [];

  if (unreleasedAssignments.length > 0) {
    const surveyIds = [
      ...new Set(unreleasedAssignments.map((row) => row.surveyId)),
    ];
    const [pairing, pairingTutees, surveys] = await Promise.all([
      database.pairing.findUnique({
        where: { id: pairingId },
        select: { termId: true, term: { select: { active: true } } },
      }),
      database.pairingTutee.findMany({
        where: { pairingId },
        select: { tuteeId: true },
      }),
      database.studentSurvey.findMany({
        where: { id: { in: surveyIds } },
        select: {
          id: true,
          state: true,
          tuteeId: true,
          intakeTermId: true,
          confirmedAt: true,
          verificationDueAt: true,
        },
      }),
    ]);
    const rosteredTuteeIds = new Set(pairingTutees.map((row) => row.tuteeId));
    const surveyById = new Map(surveys.map((row) => [row.id, row]));

    for (const row of unreleasedAssignments) {
      const live =
        pairing !== null &&
        isLiveRequestExecutionAssignment(
          {
            surveyId: row.surveyId,
            tuteeId: row.tuteeId,
            sourceTuteeId: row.sourceTuteeId,
            hasPairingTutee: rosteredTuteeIds.has(row.tuteeId),
            pairingTermId: pairing.termId,
            pairingTermActive: pairing.term.active,
            survey: surveyById.get(row.surveyId) ?? null,
          },
          now,
        );
      if (live) {
        activeRequestAssignments++;
      } else {
        staleRequestAssignments.push(row);
      }
    }
  }

  const blocker = pairingDeletionGuardBlocker({
    sessionPlanAssignments,
    sessionPlanContinuationMembers,
    sessionPlanExecutions,
    activeRequestAssignments,
  });
  if (blocker === "publishedSessionPlan") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: publishedPairingDeletionMessage,
    });
  }
  if (blocker === "activeStudentRequestAssignment") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: activeRequestPairingDeletionMessage,
    });
  }
  return { staleRequestAssignments };
}

/** Publication is retained evidence even before the first attendance submission.
 * Caller context changes only guidance; all statuses and dates remain protected. */
export async function assertNoPublishedTuteeDeletion(
  database: DomainDb,
  tuteeId: string,
  operation: "delete" | "declineSignup" = "delete",
) {
  const [
    participants,
    participantExecutions,
    continuationMembers,
    tuteeExcuses,
    planningSuggestions,
  ] = await Promise.all([
    database.sessionPlanParticipant.count({ where: { tuteeId } }),
    typeof database.sessionParticipantExecution?.count === "function"
      ? database.sessionParticipantExecution.count({ where: { tuteeId } })
      : 0,
    typeof database.sessionPlanContinuationMember?.count === "function"
      ? database.sessionPlanContinuationMember.count({
          where: { OR: [{ tuteeId }, { sourceTuteeId: tuteeId }] },
        })
      : 0,
    typeof database.sessionTuteeExcuse?.count === "function"
      ? database.sessionTuteeExcuse.count({ where: { tuteeId } })
      : 0,
    typeof database.sessionPlanningSuggestion?.count === "function"
      ? database.sessionPlanningSuggestion.count({ where: { tuteeId } })
      : 0,
  ]);
  if (
    participants > 0 ||
    participantExecutions > 0 ||
    continuationMembers > 0 ||
    tuteeExcuses > 0 ||
    planningSuggestions > 0
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        operation === "declineSignup"
          ? "Cannot decline a signup with published dated-session records. Review its participation controls instead."
          : "Cannot delete a tutee with published dated-session records. Set them inactive and preserve the session history instead.",
    });
}

export async function assertNoSchedulingNoticeDeletion(
  database: DomainDb,
  userId: string,
) {
  if (
    await database.sessionNotice.count({ where: { recipientUserId: userId } })
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: schedulingNoticeRetentionMessage,
    });
}
