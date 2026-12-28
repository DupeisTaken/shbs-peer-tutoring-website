import { TRPCError } from "@trpc/server";
import { filterPlanSubjectsForTutees } from "~/lib/tutee-excuse";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import { notifyUsers } from "~/server/notifications/core";
import { requirePolicy } from "~/server/policy-acceptance";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  participantSourceRestrictions,
  requireParticipantSourceParticipation,
} from "~/server/participant-source-restrictions";
import {
  executionParticipantId,
  executionPlanTutorId,
  executionSourceIds,
} from "~/server/participant-execution";
import {
  inTransaction,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { notificationTuteeRecipients } from "../notification-recipients";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "../refresh-boundary";
import { isSessionPlanSourceCurrent } from "../source-currency";
import {
  type Actor,
  assertLiveActorAccount,
  excuseNotFound,
  lockExcuseMutationEntry,
  resolveParticipantExecutionTuteeId,
  staleSessionConflict,
} from "./shared";
import { maybeAwardExcuseRedCard } from "./red-cards";

async function assertEligibleActiveTutor(tx: TransactionDb, actorId: string) {
  const account = await assertLiveActorAccount(tx, actorId);
  if (!account.tutorId || account.tutorAccessRevoked) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  const callerTutor = await tx.tutor.findUnique({
    where: { id: account.tutorId },
    select: { status: true },
  });
  if (callerTutor?.status !== "ACTIVE") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  await requireParticipantSourceParticipation(tx, "TUTOR", account.tutorId);
  await requirePolicy(tx, actorId, "tutor-policy");
  return account as typeof account & { tutorId: string };
}

/**
 * Resolve the live `SCHEDULED` participant on `cohortId` matching `excuseTuteeId`
 * directly or across consolidated/pinned execution aliases.
 */
async function resolveReviewScheduledParticipant(
  tx: TransactionDb,
  cohortId: string,
  excuseTuteeId: string,
) {
  const canonicalId = await executionParticipantId(tx, "TUTEE", excuseTuteeId);
  const sourceIds = new Set(
    await executionSourceIds(tx, "TUTEE", canonicalId),
  );
  sourceIds.add(excuseTuteeId);
  sourceIds.add(canonicalId);

  const participants =
    typeof tx.sessionPlanParticipant?.findMany === "function"
      ? await tx.sessionPlanParticipant.findMany({
          where: { cohortId, status: "SCHEDULED" },
          include: { tutee: true },
        })
      : [];

  const exact = participants.find((p) => p.tuteeId === excuseTuteeId);
  if (exact) {
    const execTuteeId = await resolveParticipantExecutionTuteeId(tx, exact);
    return { participant: exact, execTuteeId };
  }
  for (const participant of participants) {
    const execTuteeId = await resolveParticipantExecutionTuteeId(
      tx,
      participant,
    );
    if (sourceIds.has(participant.tuteeId) || sourceIds.has(execTuteeId)) {
      return { participant, execTuteeId };
    }
  }
  return null;
}

/**
 * Tutor approves or rejects a tutee's late absence excuse (`PENDING_TUTOR`).
 * Approving evaluates the auto red-card threshold; rejecting clears the excuse so
 * the tutor can record UNEXCUSED_ABSENT in attendance.
 */
export async function reviewTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: {
    excuseId: string;
    decision: "APPROVE" | "REJECT";
    note?: string;
    expectedVersion: number;
    expectedCohortVersion: number;
  },
  now = new Date(),
) {
  if (!actor.tutorId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  const note = input.note?.trim() ? input.note.trim() : null;

  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.excuseId`, and return a uniform NOT_FOUND for both
    // nonexistent and foreign excuses so unauthorized tutors never acquire
    // target/co-tutee exclusive locks or learn whether an excuse ID exists.
    const preAccount = await assertEligibleActiveTutor(tx, actor.id);
    const preExcuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      select: {
        id: true,
        cohort: {
          select: {
            plan: { select: { id: true, tutorId: true } },
          },
        },
      },
    });
    if (!preExcuse) excuseNotFound();
    const preLiveTutorId = await executionPlanTutorId(
      tx,
      preExcuse.cohort.plan.id,
      preExcuse.cohort.plan.tutorId,
    );
    if (preLiveTutorId !== preAccount.tutorId) excuseNotFound();

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      async () => {
        const lockedAccount = await tx.user.findUnique({
          where: { id: actor.id },
          select: { tutorId: true, tutorAccessRevoked: true },
        });
        if (!lockedAccount?.tutorId || lockedAccount.tutorAccessRevoked) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Active tutor access is required.",
          });
        }
        const candidateExcuse = await tx.sessionTuteeExcuse.findUnique({
          where: { id: input.excuseId },
          select: {
            cohortId: true,
            tuteeId: true,
            cohort: {
              select: {
                plan: { select: { id: true, tutorId: true } },
              },
            },
          },
        });
        if (!candidateExcuse) excuseNotFound();
        const candidateTutorId = await executionPlanTutorId(
          tx,
          candidateExcuse.cohort.plan.id,
          candidateExcuse.cohort.plan.tutorId,
        );
        if (candidateTutorId !== lockedAccount.tutorId) excuseNotFound();

        const ids = new Set<string>([candidateExcuse.tuteeId]);
        const matched = await resolveReviewScheduledParticipant(
          tx,
          candidateExcuse.cohortId,
          candidateExcuse.tuteeId,
        );
        if (matched) {
          ids.add(matched.participant.tuteeId);
          ids.add(matched.execTuteeId);
        }
        return [...ids].sort();
      },
      "tutor-policy",
    );

    // Post-lock re-verification eliminates TOCTOU races on tutor/plan transfer
    // and caller eligibility before inspecting versions or mutating state.
    const account = await assertEligibleActiveTutor(tx, actor.id);

    const excuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      include: {
        tutee: true,
        cohort: {
          include: {
            plan: {
              include: {
                term: { select: { active: true } },
                assignments: {
                  orderBy: [
                    { primary: "desc" },
                    { subject: "asc" },
                    { pairingId: "asc" },
                  ],
                },
                continuationMembers: {
                  select: { pairingId: true, tuteeId: true, releasedAt: true },
                },
                tutor: true,
              },
            },
            sessions: { select: { id: true }, take: 1 },
          },
        },
      },
    });
    if (!excuse) excuseNotFound();
    const liveTutorId = await executionPlanTutorId(
      tx,
      excuse.cohort.plan.id,
      excuse.cohort.plan.tutorId,
    );
    if (account.tutorId !== liveTutorId) excuseNotFound();

    if (
      excuse.version !== input.expectedVersion ||
      excuse.cohort.version !== input.expectedCohortVersion
    ) {
      staleSessionConflict();
    }

    const reviewRefreshSchedules = await readSessionRefreshSchedules(tx);
    const reviewRefreshSchedule = reviewRefreshSchedules.get(
      excuse.cohort.plan.termId,
    );
    if (
      !excuse.cohort.plan.term.active ||
      excuse.cohort.status !== "SCHEDULED" ||
      excuse.cohort.refreshSuppressed ||
      excuse.cohort.sourceInvalidated ||
      sessionRefreshSuppressed(excuse.cohort, reviewRefreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, excuse.cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (excuse.cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }
    if (excuse.status !== "PENDING_TUTOR") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This excuse request is no longer pending review.",
      });
    }

    // Verify live scheduled participation, active tutee status, and source
    // participation before mutating the excuse or awarding disciplinary cards.
    const matchedReviewParticipant = await resolveReviewScheduledParticipant(
      tx,
      excuse.cohortId,
      excuse.tuteeId,
    );
    if (!matchedReviewParticipant) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer scheduled for this session.",
      });
    }
    const execTuteeId = matchedReviewParticipant.execTuteeId;
    const liveTutee =
      execTuteeId === matchedReviewParticipant.participant.tuteeId
        ? matchedReviewParticipant.participant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer active in the program.",
      });
    }
    const tuteeRestrictions = await participantSourceRestrictions(
      tx,
      "TUTEE",
      execTuteeId,
    );
    if (tuteeRestrictions.blockers.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer eligible for this session.",
      });
    }

    const nextStatus =
      input.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    const updated = await tx.sessionTuteeExcuse.update({
      where: { id: excuse.id },
      data: {
        status: nextStatus,
        reviewedAt: now,
        reviewedById: actor.id,
        reviewNote: note,
        version: { increment: 1 },
      },
    });
    await tx.sessionPlanCohort.update({
      where: { id: excuse.cohortId },
      data: { version: { increment: 1 } },
    });

    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(excuse.cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(excuse.cohort.startsAt, timeZone, "zh");
    const subjectTuteeIds = [
      ...new Set([
        excuse.tuteeId,
        matchedReviewParticipant.participant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        excuse.cohort.plan.assignments,
        subjectTuteeIds,
        excuse.cohort.plan.continuationMembers,
        excuse.cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const recipients = await notificationTuteeRecipients(tx, [
      ...new Set([
        excuse.tuteeId,
        matchedReviewParticipant.participant.tuteeId,
        execTuteeId,
      ]),
    ]);
    const recipientUserIds = [...new Set(recipients.map((r) => r.user.id))];

    if (recipientUserIds.length > 0) {
      const event =
        nextStatus === "APPROVED"
          ? "tutee_excuse_approved"
          : "tutee_excuse_rejected";
      await notifyUsers(
        recipientUserIds,
        {
          ...notificationInAppEvent(event, undefined, {
            en:
              nextStatus === "APPROVED"
                ? `Your late absence excuse for ${subjects} on ${whenEn} was approved.`
                : `Your late absence excuse for ${subjects} on ${whenEn} was declined by your tutor.`,
            zh:
              nextStatus === "APPROVED"
                ? `你提交的 ${whenZh} ${subjects} 辅导逾期请假已获辅导伙伴批准。`
                : `你提交的 ${whenZh} ${subjects} 辅导逾期请假未被辅导伙伴批准。`,
          }),
          title:
            nextStatus === "APPROVED"
              ? "Absence excuse approved"
              : "Absence excuse declined",
          body:
            nextStatus === "APPROVED"
              ? `Your late excuse for ${subjects} was approved.`
              : `Your late excuse for ${subjects} was declined.`,
          link: `/student?view=schedule#session-${excuse.cohort.id}`,
        },
        tx,
      );
    }

    let redCardAwarded = false;
    let removedByDiscipline = false;
    if (nextStatus === "APPROVED") {
      const cardOutcome = await maybeAwardExcuseRedCard(tx, {
        excuseId: updated.id,
        cohortId: excuse.cohortId,
        tuteeId: execTuteeId,
        subjectLabel: subjects,
        now,
        refreshSchedules: reviewRefreshSchedules,
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: updated.id,
      version: updated.version,
      status: updated.status,
      reviewedAt: updated.reviewedAt,
      reviewNote: updated.reviewNote,
      redCardAwarded,
      removedByDiscipline,
    };
  });
}
