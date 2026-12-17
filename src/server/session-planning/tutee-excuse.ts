import { TRPCError } from "@trpc/server";
import {
  classifyTuteeExcuseSubmission,
  countConsecutiveExcusesWithoutSession,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
  type TuteeAttendanceTimelineEvent,
} from "~/lib/tutee-excuse";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import {
  notifyAdmins,
  notifyTutors,
  notifyUsers,
} from "~/server/notifications/create";
import { requirePolicy } from "~/server/policy-acceptance";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { requireSchoolParticipation } from "~/server/school-departure";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  executionAssignments,
  executionParticipantId,
  executionPlanTutorId,
  executionSourceIds,
} from "~/server/participant-execution";
import {
  inTransaction,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockPlanningEntry } from "./index";
import { notificationTuteeRecipients } from "./notification-recipients";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "./refresh-boundary";

type Actor = { id: string; tutorId?: string | null };

async function resolveParticipantExecutionTuteeId(
  tx: TransactionDb,
  participant: { id: string; tuteeId: string },
): Promise<string> {
  const pinned = await tx.sessionParticipantExecution.findUnique({
    where: { participantId: participant.id },
    select: { tuteeId: true },
  });
  if (pinned) return pinned.tuteeId;
  return executionParticipantId(tx, "TUTEE", participant.tuteeId);
}

async function resolvePlanPairingKeys(
  tx: TransactionDb,
  planId: string,
  assignments: readonly { pairingId: string }[],
): Promise<string[]> {
  const keys = new Set<string>(assignments.map((a) => a.pairingId));
  const exec = await tx.sessionPlanExecution.findUnique({
    where: { planId },
    select: { assignments: true },
  });
  if (exec) {
    const parsed = executionAssignments.safeParse(exec.assignments);
    if (parsed.success) {
      for (const mapping of parsed.data) {
        keys.add(mapping.targetPairingId);
      }
    }
  }
  return [...keys];
}

async function assertLiveActorAccount(tx: TransactionDb, actorId: string) {
  const account = await tx.user.findUnique({ where: { id: actorId } });
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This account cannot update session absences.",
    });
  }
  await requireSchoolParticipation(tx, actorId);
  return account;
}

/**
 * Check whether a tutee has reached the configured consecutive self-excuse threshold
 * without a recorded session (either across their active-term timeline or within any
 * target pairing). If reached and not yet alerted for this excuse, stamps `adminAlertedAt`
 * and notifies admins.
 */
export async function checkAndAlertConsecutiveTuteeExcuses(
  tx: TransactionDb,
  params: {
    excuseId: string;
    tuteeId: string;
    tuteeName: string;
    termId: string;
    subjectLabel: string;
    targetPairingKeys?: readonly string[];
    targetPairingKey?: string | null;
    now: Date;
  },
): Promise<number> {
  const timing = await getProgramTimingSettings(tx);
  const threshold = timing.tuteeConsecutiveExcuseAlertThreshold;

  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tuteeIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);

  const [excuses, sessions] = await Promise.all([
    tx.sessionTuteeExcuse.findMany({
      where: {
        tuteeId: { in: tuteeIds },
        status: { in: ["EXCUSED", "APPROVED"] },
        cohort: {
          plan: { termId: params.termId },
          status: { not: "CANCELLED" },
          refreshSuppressed: false,
          sourceInvalidated: false,
          participants: {
            some: {
              tuteeId: { in: tuteeIds },
              status: "SCHEDULED",
            },
          },
        },
      },
      select: {
        id: true,
        cohortId: true,
        adminAlertedAt: true,
        cohort: {
          select: {
            planId: true,
            startsAt: true,
            plan: {
              select: {
                assignments: { select: { pairingId: true } },
              },
            },
          },
        },
      },
    }),
    tx.sessionTutee.findMany({
      where: {
        tuteeId: { in: tuteeIds },
        session: {
          tutorStatus: { not: "TUTOR_ABSENT" },
          pairing: { termId: params.termId },
        },
      },
      select: {
        status: true,
        session: {
          select: {
            id: true,
            mergeGroupId: true,
            planningCohortId: true,
            pairingId: true,
            date: true,
          },
        },
      },
    }),
  ]);

  const planIds = [...new Set(excuses.map((e) => e.cohort.planId))];
  const planExecutions = planIds.length
    ? await tx.sessionPlanExecution.findMany({
        where: { planId: { in: planIds } },
        select: { planId: true, assignments: true },
      })
    : [];
  const execTargetsByPlan = new Map<string, string[]>();
  for (const exec of planExecutions) {
    const parsed = executionAssignments.safeParse(exec.assignments);
    if (parsed.success) {
      execTargetsByPlan.set(
        exec.planId,
        parsed.data.map((m) => m.targetPairingId),
      );
    }
  }

  const timeline: TuteeAttendanceTimelineEvent[] = [];
  for (const row of excuses) {
    const pairingKeys = [
      ...new Set([
        ...row.cohort.plan.assignments.map((a) => a.pairingId),
        ...(execTargetsByPlan.get(row.cohort.planId) ?? []),
      ]),
    ];
    timeline.push({
      key: `cohort:${row.cohortId}`,
      at: row.cohort.startsAt,
      pairingKeys,
      kind: "EXCUSED_NO_RECORD",
    });
  }
  for (const row of sessions) {
    const key = row.session.planningCohortId
      ? `cohort:${row.session.planningCohortId}`
      : `block:${row.session.mergeGroupId ?? row.session.id}`;
    timeline.push({
      key,
      at: row.session.date,
      pairingKeys: [row.session.pairingId],
      kind:
        row.status === "EXCUSED_ABSENT"
          ? "EXCUSED_NO_RECORD"
          : "SESSION_RECORD",
    });
  }

  const targetKeys = [
    ...(params.targetPairingKeys ?? []),
    ...(params.targetPairingKey ? [params.targetPairingKey] : []),
  ];
  const streak = countConsecutiveExcusesWithoutSession(timeline, targetKeys);
  const currentExcuse = excuses.find((e) => e.id === params.excuseId);
  if (streak >= threshold && currentExcuse && !currentExcuse.adminAlertedAt) {
    const stamped = await tx.sessionTuteeExcuse.updateMany({
      where: { id: params.excuseId, adminAlertedAt: null },
      data: { adminAlertedAt: params.now },
    });
    if (stamped.count === 1) {
      await notifyAdmins(
        {
          ...notificationInAppEvent(
            "tutee_consecutive_excused_absences",
            undefined,
            {
              en: `${params.tuteeName} has ${streak} consecutive excused absences without a recorded session (${params.subjectLabel}).`,
              zh: `${params.tuteeName} 已连续 ${streak} 次请假且没有考勤记录（${params.subjectLabel}），请关注。`,
            },
          ),
          title: "Consecutive excused absences",
          body: `${params.tuteeName} has ${streak} consecutive excused absences without a session record.`,
          link: "/admin/tutees",
        },
        undefined,
        tx,
      );
    }
  }
  return streak;
}

/**
 * Tutee self-excuses an absence from a dated session cohort.
 * - On or before the configured advance cutoff (default: by 22:00 the day before the session): immediately EXCUSED.
 * - After the cutoff (while attendance is still unrecorded): PENDING_TUTOR for tutor review.
 */
export async function excuseTuteeSession(
  db: DomainDb,
  actor: Actor,
  input: { cohortId: string; reason: string },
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
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutee-policy"] });
    const account = await assertLiveActorAccount(tx, actor.id);
    if (!account.tuteeMember) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can excuse a scheduled session.",
      });
    }
    await requirePolicy(tx, actor.id, "tutee-policy");

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: true,
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
      });
    }
    const refreshSchedule = (await readSessionRefreshSchedules(tx)).get(
      cohort.plan.termId,
    );
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now)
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

    const owned = new Set(await ownedStudentIds(tx, actor.id));
    let matchedParticipant: (typeof cohort.participants)[number] | null = null;
    let execTuteeId: string | null = null;
    for (const participant of cohort.participants) {
      if (participant.status !== "SCHEDULED") continue;
      const resolvedId = await resolveParticipantExecutionTuteeId(
        tx,
        participant,
      );
      if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
        matchedParticipant = participant;
        execTuteeId = resolvedId;
        break;
      }
    }
    if (!matchedParticipant || !execTuteeId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You are not scheduled for this session.",
      });
    }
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
    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
    );
    if (existing?.status === "REJECTED") {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your tutor already reviewed an excuse request for this session.",
      });
    }

    // Editing a reason on an already-effective excuse (advance EXCUSED or
    // tutor APPROVED) preserves its status even if the cutoff has since passed.
    const keepEffective = existing && isEffectiveTuteeExcuse(existing.status);
    const nextStatus = keepEffective
      ? existing.status
      : classification.status;
    const nextIsLate = keepEffective
      ? existing.isLate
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

    const subjects =
      [...new Set(cohort.plan.assignments.map((a) => a.subject))].join(" + ") ||
      "Tutoring";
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

    if (isEffectiveTuteeExcuse(nextStatus)) {
      const targetPairingKeys = await resolvePlanPairingKeys(
        tx,
        cohort.planId,
        cohort.plan.assignments,
      );
      await checkAndAlertConsecutiveTuteeExcuses(tx, {
        excuseId: saved.id,
        tuteeId: execTuteeId,
        tuteeName,
        termId: cohort.plan.termId,
        subjectLabel: subjects,
        targetPairingKeys,
        now,
      });
    }

    return {
      id: saved.id,
      status: saved.status,
      isLate: saved.isLate,
      reason: saved.reason,
      submittedAt: saved.submittedAt,
    };
  });
}

/**
 * Tutee withdraws an active self-excuse before the session starts and before
 * attendance is recorded.
 */
export async function cancelTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: { cohortId: string },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutee-policy"] });
    const account = await assertLiveActorAccount(tx, actor.id);
    if (!account.tuteeMember) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can cancel an absence excuse.",
      });
    }
    await requirePolicy(tx, actor.id, "tutee-policy");

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: true,
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
      });
    }
    const refreshSchedule = (await readSessionRefreshSchedules(tx)).get(
      cohort.plan.termId,
    );
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now)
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

    const owned = new Set(await ownedStudentIds(tx, actor.id));
    let matchedParticipant: (typeof cohort.participants)[number] | null = null;
    let execTuteeId: string | null = null;
    for (const participant of cohort.participants) {
      if (participant.status !== "SCHEDULED") continue;
      const resolvedId = await resolveParticipantExecutionTuteeId(
        tx,
        participant,
      );
      if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
        matchedParticipant = participant;
        execTuteeId = resolvedId;
        break;
      }
    }
    if (!matchedParticipant || !execTuteeId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You are not scheduled for this session.",
      });
    }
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
    if (!existing || existing.status === "CANCELLED") {
      return { ok: true };
    }
    if (!isActiveTuteeExcuse(existing.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This excuse has already been decided and cannot be cancelled.",
      });
    }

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

    const subjects =
      [...new Set(cohort.plan.assignments.map((a) => a.subject))].join(" + ") ||
      "Tutoring";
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

/**
 * Tutor approves or rejects a tutee's late absence excuse (`PENDING_TUTOR`).
 * Rejecting clears the excuse so the tutor can record UNEXCUSED_ABSENT in attendance.
 */
export async function reviewTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: {
    excuseId: string;
    decision: "APPROVE" | "REJECT";
    note?: string;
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
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutor-policy"] });
    const account = await assertLiveActorAccount(tx, actor.id);

    const excuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      include: {
        tutee: true,
        cohort: {
          include: {
            plan: {
              include: {
                term: { select: { active: true } },
                assignments: true,
                tutor: true,
              },
            },
            sessions: { select: { id: true }, take: 1 },
          },
        },
      },
    });
    if (!excuse) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Excuse request not found.",
      });
    }
    const liveTutorId = await executionPlanTutorId(
      tx,
      excuse.cohort.plan.id,
      excuse.cohort.plan.tutorId,
    );
    const liveTutor = await tx.tutor.findUnique({
      where: { id: liveTutorId },
      select: { status: true },
    });
    if (
      account.tutorId !== liveTutorId ||
      account.tutorAccessRevoked ||
      liveTutor?.status !== "ACTIVE"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only the assigned active tutor can review this excuse request.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTOR", liveTutorId);
    await requirePolicy(tx, actor.id, "tutor-policy");

    const reviewRefreshSchedule = (await readSessionRefreshSchedules(tx)).get(
      excuse.cohort.plan.termId,
    );
    if (
      !excuse.cohort.plan.term.active ||
      excuse.cohort.status !== "SCHEDULED" ||
      excuse.cohort.refreshSuppressed ||
      excuse.cohort.sourceInvalidated ||
      sessionRefreshSuppressed(excuse.cohort, reviewRefreshSchedule, now)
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

    const subjects =
      [...new Set(excuse.cohort.plan.assignments.map((a) => a.subject))].join(
        " + ",
      ) || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(excuse.cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(excuse.cohort.startsAt, timeZone, "zh");
    const execTuteeId = await executionParticipantId(
      tx,
      "TUTEE",
      excuse.tuteeId,
    );
    const recipients = await notificationTuteeRecipients(tx, [
      ...new Set([excuse.tuteeId, execTuteeId]),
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

    if (nextStatus === "APPROVED") {
      const targetPairingKeys = await resolvePlanPairingKeys(
        tx,
        excuse.cohort.planId,
        excuse.cohort.plan.assignments,
      );
      await checkAndAlertConsecutiveTuteeExcuses(tx, {
        excuseId: updated.id,
        tuteeId: execTuteeId,
        tuteeName: excuse.tutee.englishName,
        termId: excuse.cohort.plan.termId,
        subjectLabel: subjects,
        targetPairingKeys,
        now,
      });
    }

    return {
      id: updated.id,
      status: updated.status,
      reviewedAt: updated.reviewedAt,
      reviewNote: updated.reviewNote,
    };
  });
}
