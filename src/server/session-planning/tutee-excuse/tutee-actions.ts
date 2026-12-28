import { TRPCError } from "@trpc/server";
import {
  classifyTuteeExcuseSubmission,
  filterPlanSubjectsForTutees,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import { notifyTutors } from "~/server/notifications/core";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import {
  executionPlanTutorId,
  executionSourceIds,
} from "~/server/participant-execution";
import { inTransaction, type DomainDb } from "~/server/transactions";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "../refresh-boundary";
import { isSessionPlanSourceCurrent } from "../source-currency";
import {
  type Actor,
  assertEligibleTuteeActor,
  findOwnedScheduledParticipant,
  lockExcuseMutationEntry,
  resolveCohortTuteeCandidates,
  scheduledSessionNotFound,
  staleSessionConflict,
} from "./shared";
import { maybeAwardExcuseRedCard } from "./red-cards";
import { reconcileExcuseAutoRedCardOnRevocation } from "./reconciliation";

/**
 * Tutee self-excuses an absence from a dated session cohort.
 * - On or before the configured advance cutoff (default: by 22:00 the day before the session): immediately EXCUSED.
 * - After the cutoff (while attendance is still unrecorded): PENDING_TUTOR for tutor review.
 * - Reaching a multiple of `tuteeExcusedAbsencesPerRedCard` (default 3) automatically awards
 *   a VALID RED DisciplinaryCard and runs `syncPunishmentRemoval`.
 */
export async function excuseTuteeSession(
  db: DomainDb,
  actor: Actor,
  input: {
    cohortId: string;
    reason: string;
    expectedCohortVersion: number;
    expectedExcuseVersion: number | null;
  },
  now = new Date(),
) {
  const reason = input.reason.trim();
  if (!reason || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Enter a brief reason for your absence.",
    });
  }

  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.cohortId`, and return uniform NOT_FOUND for both
    // nonexistent and foreign sessions so unauthorized tutees never acquire
    // advisory/profile/co-tutee locks or enumerate cohort IDs.
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can excuse a scheduled session.",
    );
    await resolveCohortTuteeCandidates(tx, actor.id, input.cohortId);

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can excuse a scheduled session.",
    );

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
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
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) scheduledSessionNotFound();

    const matched = await findOwnedScheduledParticipant(
      tx,
      actor.id,
      cohort.participants,
    );
    if (!matched) scheduledSessionNotFound();
    const { participant: matchedParticipant, execTuteeId } = matched;
    const liveTutee =
      execTuteeId === matchedParticipant.tuteeId
        ? matchedParticipant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can excuse a scheduled session.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTEE", execTuteeId);

    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
    );
    if (cohort.version !== input.expectedCohortVersion) {
      staleSessionConflict();
    }
    if (input.expectedExcuseVersion === null) {
      if (existing && existing.status !== "CANCELLED") {
        staleSessionConflict();
      }
    } else if (
      !existing ||
      existing.status === "CANCELLED" ||
      existing.version !== input.expectedExcuseVersion
    ) {
      staleSessionConflict();
    }

    const refreshSchedules = await readSessionRefreshSchedules(tx);
    const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }

    const timing = await getProgramTimingSettings(tx);
    const classification = classifyTuteeExcuseSubmission(
      cohort.startsAt,
      now,
      {
        cutoffDays: timing.tuteeSessionExcuseCutoffDays,
        cutoffTimeEnabled: timing.tuteeSessionExcuseCutoffTimeEnabled,
        cutoffMinutes: timing.tuteeSessionExcuseCutoffMinutes,
        timeZone: cohort.plan.timeZone,
        sessionDate: cohort.date,
      },
    );
    if (existing?.status === "REJECTED") {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your tutor already reviewed an excuse request for this session.",
      });
    }

    // Editing a reason on an already-active excuse (EXCUSED, APPROVED, or PENDING_TUTOR)
    // preserves its existing status so cutoff changes never silently reclassify an edit.
    const keepActiveStatus = Boolean(
      existing && isActiveTuteeExcuse(existing.status),
    );
    const keepEffective = Boolean(
      existing && isEffectiveTuteeExcuse(existing.status),
    );
    const nextStatus = keepActiveStatus
      ? existing!.status
      : classification.status;
    const nextIsLate = keepActiveStatus
      ? existing!.isLate
      : classification.isLate;
    const clearStaleReview = existing?.status === "CANCELLED";

    const saved = existing
      ? await tx.sessionTuteeExcuse.update({
          where: { id: existing.id },
          data: {
            submittedById: actor.id,
            status: nextStatus,
            isLate: nextIsLate,
            reason,
            submittedAt: now,
            cancelledAt: null,
            ...(clearStaleReview
              ? { reviewedAt: null, reviewedById: null, reviewNote: null }
              : {}),
            version: { increment: 1 },
          },
        })
      : await tx.sessionTuteeExcuse.create({
          data: {
            cohortId: cohort.id,
            tuteeId: matchedParticipant.tuteeId,
            submittedById: actor.id,
            status: nextStatus,
            isLate: nextIsLate,
            reason,
            submittedAt: now,
          },
        });

    // Bump cohort version so any tutor holding an open AttendanceForm snapshot
    // reloads the latest excuse state instead of silently overwriting it.
    await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { version: { increment: 1 } },
    });

    const subjectTuteeIds = [
      ...new Set([
        matchedParticipant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        subjectTuteeIds,
        cohort.plan.continuationMembers,
        cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(cohort.startsAt, timeZone, "zh");
    const tuteeName = liveTutee.englishName;
    const liveTutorId = await executionPlanTutorId(
      tx,
      cohort.plan.id,
      cohort.plan.tutorId,
    );

    if (nextStatus === "PENDING_TUTOR") {
      await notifyTutors(
        [liveTutorId],
        {
          ...notificationInAppEvent("tutee_late_excuse_requested", undefined, {
            en: `${tuteeName} submitted a late absence excuse for ${subjects} on ${whenEn}. Review it to approve or mark unexcused in attendance.`,
            zh: `${tuteeName} 提交了 ${whenZh} ${subjects} 辅导的逾期请假申请。请审核批准，或在考勤中拒绝并记为无故缺席。`,
          }),
          title: "Late tutee excuse awaiting review",
          body: `${tuteeName} requested a late excuse for ${subjects}.`,
          link: `/schedule#session-${cohort.id}`,
        },
        tx,
      );
    } else {
      await notifyTutors(
        [liveTutorId],
        {
          ...notificationInAppEvent("tutee_session_excused", undefined, {
            en: `${tuteeName} excused their absence for ${subjects} on ${whenEn}.`,
            zh: `${tuteeName} 已请假缺席 ${whenZh} 的 ${subjects} 辅导。`,
          }),
          title: "Tutee excused absence",
          body: `${tuteeName} will miss ${subjects}.`,
          link: `/schedule#session-${cohort.id}`,
        },
        tx,
      );
    }

    let redCardAwarded = false;
    let removedByDiscipline = false;
    if (!keepEffective && isEffectiveTuteeExcuse(nextStatus)) {
      const cardOutcome = await maybeAwardExcuseRedCard(tx, {
        excuseId: saved.id,
        cohortId: cohort.id,
        tuteeId: execTuteeId,
        subjectLabel: subjects,
        now,
        refreshSchedules,
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: saved.id,
      version: saved.version,
      status: saved.status,
      isLate: saved.isLate,
      reason: saved.reason,
      submittedAt: saved.submittedAt,
      redCardAwarded,
      removedByDiscipline,
    };
  });
}

/**
 * Tutee withdraws an active self-excuse before the session starts and before
 * attendance is recorded. If the cancelled excuse had triggered an automatic
 * red card (or pushes effective excuses below the threshold), system-invalidates it.
 */
export async function cancelTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: {
    cohortId: string;
    expectedCohortVersion: number;
    expectedExcuseVersion: number;
  },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.cohortId`, and return uniform NOT_FOUND for both
    // nonexistent and foreign sessions so unauthorized tutees never acquire
    // advisory/profile/co-tutee locks or enumerate cohort IDs.
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can cancel an absence excuse.",
    );
    await resolveCohortTuteeCandidates(tx, actor.id, input.cohortId);

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can cancel an absence excuse.",
    );

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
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
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) scheduledSessionNotFound();

    const matched = await findOwnedScheduledParticipant(
      tx,
      actor.id,
      cohort.participants,
    );
    if (!matched) scheduledSessionNotFound();
    const { participant: matchedParticipant, execTuteeId } = matched;
    const liveTutee =
      execTuteeId === matchedParticipant.tuteeId
        ? matchedParticipant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can cancel an absence excuse.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTEE", execTuteeId);

    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
    );
    if (
      cohort.version !== input.expectedCohortVersion ||
      !existing ||
      existing.status === "CANCELLED" ||
      existing.version !== input.expectedExcuseVersion
    ) {
      staleSessionConflict();
    }

    const refreshSchedules = await readSessionRefreshSchedules(tx);
    const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }
    if (now.getTime() >= cohort.startsAt.getTime()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "An excuse cannot be cancelled after the session has started.",
      });
    }
    if (!isActiveTuteeExcuse(existing.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This excuse has already been decided and cannot be cancelled.",
      });
    }

    const wasEffective = isEffectiveTuteeExcuse(existing.status);
    await tx.sessionTuteeExcuse.update({
      where: { id: existing.id },
      data: {
        status: "CANCELLED",
        cancelledAt: now,
        version: { increment: 1 },
      },
    });
    await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { version: { increment: 1 } },
    });

    if (wasEffective) {
      await reconcileExcuseAutoRedCardOnRevocation(tx, {
        tuteeId: execTuteeId,
        revokedExcuseId: existing.id,
        reason: "Excuse cancelled before session.",
        now,
        refreshSchedules,
      });
    }

    const subjectTuteeIds = [
      ...new Set([
        matchedParticipant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        subjectTuteeIds,
        cohort.plan.continuationMembers,
        cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(cohort.startsAt, timeZone, "zh");
    const liveTutorId = await executionPlanTutorId(
      tx,
      cohort.plan.id,
      cohort.plan.tutorId,
    );

    await notifyTutors(
      [liveTutorId],
      {
        ...notificationInAppEvent("tutee_excuse_cancelled", undefined, {
          en: `${liveTutee.englishName} cancelled their absence excuse for ${subjects} on ${whenEn}.`,
          zh: `${liveTutee.englishName} 已取消 ${whenZh} ${subjects} 辅导的请假。`,
        }),
        title: "Tutee excuse cancelled",
        body: `${liveTutee.englishName} cancelled their excuse for ${subjects}.`,
        link: `/schedule#session-${cohort.id}`,
      },
      tx,
    );

    return { ok: true };
  });
}
