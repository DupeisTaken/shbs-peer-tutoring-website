import { TRPCError } from "@trpc/server";
import {
  canRequestSubjectDrop,
  computeSubjectDropReopenEligibleAt,
  remainingActiveSubjectCount,
} from "~/lib/subject-drop";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import {
  applyAccountProfileLockPlan,
  planAccountProfileLocks,
} from "../account-profile-lock";
import { lockUsernameNamespace } from "../auth/username-namespace";
import {
  executionPairingId,
  executionParticipantId,
  pairingEvidenceIds,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "../participant-execution";
import { getProgramTimingSettings } from "../program/timing-settings-reader";
import {
  lockSessionPlanning,
  releaseSessionLegacyParticipation,
} from "../session-planning";
import {
  applyQuarterWithdrawal,
  lockQuarterWithdrawalScope,
} from "../student-quarter-withdrawal";
import {
  releaseStudentRequestExecution,
  studentRequestExecutionAssignments,
} from "../student-request-execution";
import { expireStudentRequests, notifyRequest } from "../student-request-state";
import { currentStudentSignupPayload } from "../student-signup-answers";
import { droppedSignupSubjects } from "../student-signup-state";
import { surveyInput } from "../student-survey";
import type { DomainDb, TransactionDb } from "../transactions";
import { inTransaction, lockEntity } from "../transactions";
import { lockedRequest, notifyLegacySchedule } from "./policy";
import { consumeStudentAction, fail } from "./tickets";

export async function resolveStudentReviewWithdrawalProfileLockIds(
  tx: TransactionDb,
  reviewId: string,
): Promise<string[]> {
  if (typeof tx.studentRequestReview?.findUnique !== "function") return [];
  const review = await tx.studentRequestReview.findUnique({
    where: { id: reviewId },
    select: {
      kind: true,
      surveyId: true,
      legacyTuteeId: true,
      requestedByUserId: true,
    },
  });
  if (review?.kind !== "STUDENT_ABORT") return [];
  const resolvedProfileIds: string[] = [];
  if (review.requestedByUserId)
    resolvedProfileIds.push(review.requestedByUserId);
  const tuteeIds: string[] = [];
  if (review.legacyTuteeId) tuteeIds.push(review.legacyTuteeId);
  if (review.surveyId && typeof tx.studentSurvey?.findUnique === "function") {
    const survey = await tx.studentSurvey.findUnique({
      where: { id: review.surveyId },
      select: { tuteeId: true },
    });
    if (survey?.tuteeId) tuteeIds.push(survey.tuteeId);
  }
  if (review.requestedByUserId) {
    const [owner, retained] = await Promise.all([
      typeof tx.user?.findUnique === "function"
        ? tx.user.findUnique({
            where: { id: review.requestedByUserId },
            select: { studentId: true },
          })
        : Promise.resolve(null),
      typeof tx.studentProfileOwnership?.findMany === "function"
        ? tx.studentProfileOwnership.findMany({
            where: { userId: review.requestedByUserId },
            select: { tuteeId: true },
          })
        : Promise.resolve([]),
    ]);
    if (owner?.studentId) tuteeIds.push(owner.studentId);
    for (const row of retained) tuteeIds.push(row.tuteeId);
  }
  const uniqueTuteeIds = [...new Set(tuteeIds)];
  const resolvedTuteeIds = new Set<string>(uniqueTuteeIds);
  for (const tuteeId of uniqueTuteeIds) {
    if (typeof tx.participantConsolidation?.findUnique === "function") {
      resolvedTuteeIds.add(await executionParticipantId(tx, "TUTEE", tuteeId));
    }
  }
  const allTuteeIds = [...resolvedTuteeIds];
  if (allTuteeIds.length) {
    const [directOwners, retainedOwners] = await Promise.all([
      typeof tx.user?.findMany === "function"
        ? tx.user.findMany({
            where: { studentId: { in: allTuteeIds } },
            select: { id: true },
          })
        : Promise.resolve([]),
      typeof tx.studentProfileOwnership?.findMany === "function"
        ? tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: allTuteeIds } },
            select: { userId: true },
          })
        : Promise.resolve([]),
    ]);
    for (const row of directOwners) resolvedProfileIds.push(row.id);
    for (const row of retainedOwners) resolvedProfileIds.push(row.userId);
  }
  return [...new Set(resolvedProfileIds)].sort();
}

export async function resolveStudentReview(
  db: DomainDb,
  userId: string,
  id: string,
  approve: boolean,
  ticket: string,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    // Pre-lock target account profiles and User FOR UPDATE rows BEFORE
    // locking the acting reviewer FOR SHARE so neither STUDENT_ABORT nor
    // checkpoint capture inverts User FOR SHARE -> account-profile:* or
    // upgrades FOR SHARE -> FOR UPDATE.
    const { withAutomaticRecoveryCheckpoint, resolveCheckpointProfileLockIds } =
      await import("~/server/recovery/checkpoint");
    const preflightReview = await tx.studentRequestReview.findUnique({
      where: { id },
      select: { kind: true, surveyId: true, legacyTuteeId: true },
    });
    const withdrawalProfileIds =
      approve && preflightReview?.kind === "STUDENT_ABORT"
        ? await resolveStudentReviewWithdrawalProfileLockIds(tx, id)
        : preflightReview?.surveyId
          ? await resolveCheckpointProfileLockIds(
              tx,
              "STUDENT_WORKFLOW",
              preflightReview.surveyId,
              undefined,
              userId,
            )
          : preflightReview?.legacyTuteeId
            ? await resolveCheckpointProfileLockIds(
                tx,
                "PARTICIPANT_TUTEE",
                preflightReview.legacyTuteeId,
                undefined,
                userId,
              )
            : [];
    await applyAccountProfileLockPlan(
      tx,
      planAccountProfileLocks(withdrawalProfileIds, [userId]),
    );
    const actor = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !actor ||
      !["HEAD", "ADMIN"].includes(actor.role) ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const initial = await tx.studentRequestReview.findUnique({
      where: { id },
    });
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Student request review not found.",
      });
    }
    if (approve && initial.kind === "STUDENT_ABORT") {
      // Prelock the complete aggregate before recovery creates its tracking
      // fences. Capture and mutation share this exact authoritative scope.
      const scope = await lockQuarterWithdrawalScope(
        tx,
        { reviewId: id },
        {
          prelockedProfileIds: withdrawalProfileIds,
          prelockedProfiles: true,
        },
      );
      return withAutomaticRecoveryCheckpoint(
        tx,
        { adapter: "STUDENT_QUARTER_WITHDRAWAL", sourceId: id },
        { id: userId },
        async () => {
          await consumeStudentAction(tx, ticket, userId, "APPROVE", id);
          await applyQuarterWithdrawal(tx, scope, {
            actorId: userId,
            now: new Date(),
          });
          for (const profile of scope.manual)
            await notifyLegacySchedule(
              tx,
              profile.id,
              scope.owner!.id,
              "student_withdrawal_approved",
              undefined,
              scope.term!.id,
              { entity: "StudentRequestReview", recordId: id },
            );
          return { ok: true };
        },
        { prelockedProfiles: true },
      );
    }
    return withAutomaticRecoveryCheckpoint(
      tx,
      initial.surveyId
        ? { adapter: "STUDENT_WORKFLOW", sourceId: initial.surveyId }
        : { adapter: "PARTICIPANT_TUTEE", sourceId: initial.legacyTuteeId! },
      { id: userId },
      async () => {
        if (!initial.surveyId) {
          // Canonical order: participant checkpoint lock already holds catalogue ->
          // planned-room-schedule -> session-planning; explicitly ensure session-planning
          // precedes legacy-student:<tuteeId> before detaching membership and rooms.
          await lockSessionPlanning(tx);
          await lockEntity(tx, `legacy-student:${initial.legacyTuteeId!}`);
          const review = await tx.studentRequestReview.findUnique({
            where: { id },
          });
          if (!review) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Student request review not found.",
            });
          }
          if (review.state !== "PENDING")
            fail("This application has already been processed.");
          if (review.kind === "SUBJECT_DROP")
            fail(
              "Single-subject drop reviews apply only to self-service signup requests.",
            );
          await consumeStudentAction(
            tx,
            ticket,
            userId,
            approve ? "APPROVE" : "DENY",
            id,
          );
          const now = new Date();
          if (approve) {
            if (
              !review.pairingId ||
              (await supersededPairingIds(tx)).includes(review.pairingId) ||
              (await tx.studentRequestExecutionAssignment.count({
                where: {
                  pairingId: review.pairingId,
                  tuteeId: review.legacyTuteeId!,
                  releasedAt: null,
                },
              }))
            )
              fail(
                "This assignment now has exact request ownership. Decline this outdated review and review its current original request.",
              );
            const requester = await tx.user.findUnique({
              where: { id: review.requestedByUserId },
              select: { tutorId: true },
            });
            if (!requester?.tutorId)
              fail(
                "The tutor assignment changed. Decline this outdated application.",
              );
            await preserveHistoricalAcademics(
              tx,
              "TUTEE",
              review.legacyTuteeId!,
            );
            const detached = await tx.pairingTutee.deleteMany({
              where: {
                pairingId: review.pairingId,
                tuteeId: review.legacyTuteeId!,
                pairing: {
                  tutorId: requester.tutorId,
                  termId: review.legacyIntakeTermId!,
                  term: { active: true },
                },
              },
            });
            if (!detached.count)
              fail(
                "The tutor assignment changed. Decline this outdated application.",
              );
            await releaseSessionLegacyParticipation(
              tx,
              {
                pairingId: review.pairingId,
                tuteeId: review.legacyTuteeId!,
                sourceTuteeId: review.legacyTuteeId!,
                termId: review.legacyIntakeTermId!,
              },
              now,
            );
            await releaseDisbandedPairingReservations(tx, [review.pairingId]);
            if (
              !(await tx.pairingTutee.count({
                where: {
                  tuteeId: review.legacyTuteeId!,
                  pairingId: { notIn: await supersededPairingIds(tx) },
                  pairing: { term: { active: true } },
                },
              }))
            )
              await tx.tutee.update({
                where: { id: review.legacyTuteeId! },
                data: { status: "PENDING" },
              });
          }
          await tx.studentRequestReview.update({
            where: { id },
            data: {
              state: approve ? "APPROVED" : "DENIED",
              resolvedAt: now,
              resolvedByUserId: userId,
            },
          });
          await notifyLegacySchedule(
            tx,
            review.legacyTuteeId!,
            review.requestedByUserId,
            review.kind === "STUDENT_ABORT"
              ? approve
                ? "student_withdrawal_approved"
                : "student_withdrawal_declined"
              : approve
                ? "student_schedule_review_approved"
                : "student_schedule_review_declined",
            review.kind === "SCHEDULE_CONFLICT" ? review.pairingId : undefined,
            review.legacyIntakeTermId,
            { entity: "StudentRequestReview", recordId: id },
          );
          return { ok: true };
        }
        // studentWorkflowCheckpointAdapter.lock already acquires session-planning
        // before student-survey:<email> and signup-fields in canonical order.
        const row = await lockedRequest(tx, initial.surveyId);
        const review = await tx.studentRequestReview.findUnique({
          where: { id },
        });
        if (!review) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Student request review not found.",
          });
        }
        if (review.state !== "PENDING")
          fail("This application has already been processed.");
        await consumeStudentAction(
          tx,
          ticket,
          userId,
          approve ? "APPROVE" : "DENY",
          id,
        );
        // Every decision, including a denial, is the exact source of its notices.
        // Journal it first; subsequent domain validation rolls back this transaction.
        if (review.kind === "SUBJECT_DROP") {
          const input = surveyInput.parse(currentStudentSignupPayload(row));
          const name = input.englishName || "Tutee";
          if (approve) {
            const currentPairingId = review.pairingId
              ? await executionPairingId(tx, review.pairingId)
              : null;
            const member = (
              await studentRequestExecutionAssignments(tx, row)
            ).find((assignment) => assignment.pairingId === currentPairingId);
            if (!member)
              fail(
                "This assignment changed after the drop request was submitted. Decline this outdated application.",
              );
            const pairing = await tx.pairing.findUnique({
              where: { id: member.pairingId },
              select: {
                subject: true,
                tutor: { select: { englishName: true } },
              },
            });
            if (!pairing)
              fail(
                "This assignment changed after the drop request was submitted. Decline this outdated application.",
              );
            const choiceIds = [
              input.firstChoiceId,
              input.secondChoiceId,
            ].filter(
              (value): value is string =>
                typeof value === "string" && value.length > 0,
            );
            let subjectId = review.subjectId;
            if (!subjectId) {
              const choiceSubjects = await tx.subject.findMany({
                where: { id: { in: choiceIds } },
                select: { id: true, name: true },
              });
              subjectId =
                choiceSubjects.find((s) => s.name === pairing.subject)?.id ??
                null;
            }
            const dropped = await droppedSignupSubjects(tx, row.id, choiceIds);
            if (
              !subjectId ||
              !canRequestSubjectDrop(choiceIds, subjectId, dropped.subjectIds)
            )
              fail(
                "This is the tutee's only remaining subject. Decline this drop request and review whole-period withdrawal instead.",
              );
            const now = new Date();
            const timing = await getProgramTimingSettings(tx);
            const dropCooldownDays = timing.subjectDropCooldownDays;
            const reopenEligibleAt = computeSubjectDropReopenEligibleAt(
              now,
              dropCooldownDays,
            );
            await tx.studentRequestReview.update({
              where: { id },
              data: {
                state: "APPROVED",
                resolvedAt: now,
                resolvedByUserId: userId,
                subjectId,
                reopenEligibleAt,
              },
            });
            const relatedPairingIds = await pairingEvidenceIds(tx, [
              member.pairingId,
            ]);
            await tx.studentRequestReview.updateMany({
              where: {
                surveyId: row.id,
                pairingId: { in: relatedPairingIds },
                kind: "SCHEDULE_CONFLICT",
                state: "PENDING",
              },
              data: {
                state: "DENIED",
                resolvedAt: now,
                resolvedByUserId: userId,
              },
            });
            // If approving this drop leaves only 1 active subject, any other
            // pending SUBJECT_DROP on this survey can no longer be approved.
            if (
              remainingActiveSubjectCount(choiceIds, [
                ...dropped.subjectIds,
                subjectId,
              ]) <= 1
            ) {
              await tx.studentRequestReview.updateMany({
                where: {
                  surveyId: row.id,
                  id: { not: id },
                  kind: "SUBJECT_DROP",
                  state: "PENDING",
                },
                data: {
                  state: "DENIED",
                  resolvedAt: now,
                  resolvedByUserId: userId,
                },
              });
            }
            await notifyRequest(
              tx,
              row,
              "student_subject_drop_approved",
              {
                en: `${name} dropped ${pairing.subject} (Tutor ${pairing.tutor.englishName}). Other subjects remain active. Reopening is available after ${dropCooldownDays} days and resets matching priority.`,
                zh: `${name} 已退出 ${pairing.subject}（辅导伙伴 ${pairing.tutor.englishName}），其他科目继续有效。${dropCooldownDays} 天冷却期后可重新开启，并将重置匹配优先级。`,
              },
              member.pairingId,
              { entity: "StudentRequestReview", recordId: id },
            );
            await preserveHistoricalAcademics(tx, "TUTEE", member.tuteeId);
            await releaseStudentRequestExecution(tx, row, {
              pairingId: member.pairingId,
              unassignedStatus: "PENDING",
            });
          } else {
            await tx.studentRequestReview.update({
              where: { id },
              data: {
                state: "DENIED",
                resolvedAt: new Date(),
                resolvedByUserId: userId,
              },
            });
            const currentPairingId = review.pairingId
              ? await executionPairingId(tx, review.pairingId)
              : null;
            const pairing = currentPairingId
              ? await tx.pairing.findUnique({
                  where: { id: currentPairingId },
                  select: {
                    subject: true,
                    tutor: { select: { englishName: true } },
                  },
                })
              : null;
            await notifyRequest(
              tx,
              row,
              "student_subject_drop_declined",
              pairing
                ? {
                    en: `${name}'s request to drop ${pairing.subject} (Tutor ${pairing.tutor.englishName}) was declined. The assignment remains unchanged.`,
                    zh: `${name} 退出 ${pairing.subject}（辅导伙伴 ${pairing.tutor.englishName}）的申请未通过，分配保持不变。`,
                  }
                : undefined,
              currentPairingId,
              { entity: "StudentRequestReview", recordId: id },
            );
          }
          return { ok: true };
        }
        await tx.studentRequestReview.update({
          where: { id },
          data: {
            state: approve ? "APPROVED" : "DENIED",
            resolvedAt: new Date(),
            resolvedByUserId: userId,
          },
        });
        if (approve) {
          const requester = await tx.user.findUnique({
            where: { id: review.requestedByUserId },
            select: { tutorId: true },
          });
          const currentPairingId = review.pairingId
            ? await executionPairingId(tx, review.pairingId)
            : null;
          const member = (
            await studentRequestExecutionAssignments(tx, row)
          ).find((assignment) => assignment.pairingId === currentPairingId);
          // A successor retains the original tutor as evidence after the original
          // login loses its live pointer; unrelated request assignments survive.
          const sourceTutorId =
            currentPairingId && currentPairingId !== review.pairingId
              ? (
                  await tx.pairing.findUnique({
                    where: { id: review.pairingId! },
                    select: { tutorId: true },
                  })
                )?.tutorId
              : requester?.tutorId;
          if (
            !sourceTutorId ||
            !member ||
            !(await tx.pairingTutee.count({
              where: {
                pairingId: member.pairingId,
                tuteeId: member.tuteeId,
                pairing: {
                  tutorId: await executionParticipantId(
                    tx,
                    "TUTOR",
                    sourceTutorId,
                  ),
                  term: { active: true },
                },
              },
            }))
          )
            fail(
              "This tutor assignment changed after the application was submitted. Decline this outdated application and review the current assignment.",
            );
          await notifyRequest(
            tx,
            row,
            "student_schedule_review_approved",
            undefined,
            member.pairingId,
            { entity: "StudentRequestReview", recordId: id },
          );
          await preserveHistoricalAcademics(tx, "TUTEE", member.tuteeId);
          await releaseStudentRequestExecution(tx, row, {
            pairingId: member.pairingId,
            unassignedStatus: "PENDING",
          });
          const relatedPairingIds = await pairingEvidenceIds(tx, [
            member.pairingId,
          ]);
          await tx.studentRequestReview.updateMany({
            where: {
              surveyId: row.id,
              pairingId: { in: relatedPairingIds },
              kind: "SUBJECT_DROP",
              state: "PENDING",
            },
            data: {
              state: "DENIED",
              resolvedAt: new Date(),
              resolvedByUserId: userId,
            },
          });
        } else
          await notifyRequest(
            tx,
            row,
            review.kind === "STUDENT_ABORT"
              ? "student_withdrawal_declined"
              : "student_schedule_review_declined",
            undefined,
            review.kind === "SCHEDULE_CONFLICT" ? review.pairingId : undefined,
            { entity: "StudentRequestReview", recordId: id },
          );
        return { ok: true };
      },
      { prelockedProfiles: true },
    );
  });
}
