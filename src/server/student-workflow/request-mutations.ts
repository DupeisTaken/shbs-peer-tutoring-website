import { TRPCError } from "@trpc/server";
import {
  notificationList,
  notificationSchedule,
} from "~/lib/notification-facts";
import {
  INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  REOPEN_INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  hasEnoughTuteeAvailabilitySlots,
} from "~/lib/student-signup";
import {
  canReopenSubjectDrop,
  canRequestSubjectDrop,
} from "~/lib/subject-drop";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { assertRequestProcessable } from "~/server/request-invalidity-core";
import { enforceAssignmentQualification } from "../assignment-qualification";
import { recordDomainAudit } from "../audit/evidence";
import { lockUsernameNamespace } from "../auth/username-namespace";
import { isActiveCourseSubject } from "../course-choices";
import { approvalScope } from "../db-scope";
import {
  executionPairingId,
  executionParticipantId,
  supersededPairingIds,
} from "../participant-execution";
import { lockPolicy, requirePolicy } from "../policy-acceptance";
import { getSignupSettings } from "../program/signup-fields";
import { lockCatalogue } from "../qualifications";
import {
  requireSchoolParticipation,
  requireStudentSchoolParticipation,
} from "../school-departure";
import {
  admitStudentRequestExecution,
  studentRequestExecutionAssignments,
} from "../student-request-execution";
import {
  closeStudentRequest,
  expireStudentRequests,
  notifyRequest,
  stampStudentAssignment,
} from "../student-request-state";
import { currentStudentSignupPayload } from "../student-signup-answers";
import { synchronizeStudentSignupAnswers } from "../student-signup-revisions";
import { droppedSignupSubjects } from "../student-signup-state";
import {
  materializeStudent,
  resendSurveyResult,
  surveyInput,
} from "../student-survey";
import type { DomainDb } from "../transactions";
import { inTransaction, lockEntity } from "../transactions";
import {
  assertOwnedSurveyActor,
  lockedRequest,
  notifyLegacySchedule,
  ownedRequest,
  requestRequiresWithdrawal,
  studentScheduleRequestSources,
} from "./policy";
import {
  consumeStudentAction,
  fail,
  isReceiptBoundAbortTicket,
  readStudentAbortReceipt,
  studentAbortReasonHash,
  studentAbortReviewId,
} from "./tickets";

export async function assignStudentRequest(
  db: DomainDb,
  id: string,
  userId: string,
  ticket: string,
  subjectId: string,
  tutorId: string,
  overrideTicket?: string,
) {
  await expireStudentRequests(db);
  const result = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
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
    await enforceAssignmentQualification(tx, userId, "studentWorkflow.assign", {
      id,
      ticket,
      subjectId,
      tutorId,
      overrideTicket,
    });
    const row = await lockedRequest(tx, id);
    assertRequestProcessable(row);
    await consumeStudentAction(tx, ticket, userId, "ASSIGN", id);
    const input = surveyInput.parse(currentStudentSignupPayload(row));
    if (![input.firstChoiceId, input.secondChoiceId].includes(subjectId))
      fail("Choose a subject requested in this survey.");
    const dropped = await droppedSignupSubjects(tx, row.id, [
      input.firstChoiceId,
      input.secondChoiceId,
    ]);
    if (dropped.subjectIds.includes(subjectId))
      fail(
        "This subject was dropped by the tutee and is locked until reopened.",
      );
    const subject = await tx.subject.findUnique({
      where: { id: subjectId },
      include: { level: true },
    });
    const tutor = await tx.tutor.findUnique({ where: { id: tutorId } });
    if (!isActiveCourseSubject(subject) || tutor?.status !== "ACTIVE")
      fail("Choose an active subject and tutor.");
    const source = await materializeStudent(tx, row);
    await requireStudentSchoolParticipation(tx, source.id);
    const student = await tx.tutee.findUniqueOrThrow({
      where: { id: await executionParticipantId(tx, "TUTEE", source.id) },
    });
    await requireStudentSchoolParticipation(tx, student.id);
    await preserveHistoricalAcademics(tx, "TUTEE", student.id);
    const existing = await tx.pairingTutee.findFirst({
      where: {
        tuteeId: student.id,
        pairingId: { notIn: await supersededPairingIds(tx) },
        pairing: { termId: row.intakeTermId, subject: subject.name },
      },
    });
    if (existing) fail("This subject is already assigned. Refresh the page.");
    const pairing = await tx.pairing.create({
      data: {
        tutorId,
        termId: row.intakeTermId,
        subject: subject.name,
        scheduleConfirmed: false,
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
      },
    });
    await admitStudentRequestExecution(
      tx,
      { ...row, tuteeId: source.id },
      pairing.id,
      student.id,
    );
    await tx.pairingTutee.create({
      data: { pairingId: pairing.id, tuteeId: student.id },
    });
    await tx.tutee.update({
      where: { id: student.id },
      data: { status: "ACTIVE" },
    });
    await stampStudentAssignment(tx, source.id);
    await notifyRequest(
      tx,
      { ...row, tuteeId: source.id },
      "student_assignment_updated",
      {
        en: `Tutee ${student.englishName} is assigned to ${tutor.englishName} for ${subject.name}. The weekly schedule is awaiting confirmation.`,
        zh: `学习伙伴 ${student.englishName} 已分配给辅导伙伴 ${tutor.englishName}，科目为 ${subject.name}。每周辅导时间待确认。`,
      },
      undefined,
      { entity: "Tutee", recordId: student.id },
    );
    return { email: row.email, needsVerification: !row.confirmedAt };
  });
  // The durable assignment/deadline survive SMTP failure. Management can retry explicitly.
  if (result.needsVerification && !approvalScope.getStore()) {
    const delivery = await resendSurveyResult(db, result.email, false);
    // Keep the receipt identity: the outer audit owner settles it after commit.
    return Object.assign(delivery, { ok: true });
  }
  // Approval's decision owner sends after its encompassing transaction commits.
  return { ok: true, emailSent: result.needsVerification ? null : true };
}

export async function editStudentAvailability(
  db: DomainDb,
  userId: string,
  id: string,
  slotIds: string[],
  expectedVersion: number,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await lockPolicy(tx, "tutee-policy");
    await lockCatalogue(tx);
    const row = await ownedRequest(tx, userId, id);
    await requireSchoolParticipation(tx, userId);
    await lockEntity(tx, "signup-fields");
    const ids = [...new Set(slotIds)];
    await tx.$queryRaw`SELECT id FROM "TimeSlot" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR SHARE`;
    if (
      !ids.length ||
      (await tx.timeSlot.count({
        where: { id: { in: ids }, active: true },
      })) !== ids.length
    )
      fail("Choose active availability slots.");
    if (row.currentVersion !== expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This changed since you loaded it — refresh and try again.",
      });
    const signupFields = (await getSignupSettings(tx)).tutee;
    const currentAnswers = surveyInput.parse(currentStudentSignupPayload(row));
    const dropped = await droppedSignupSubjects(tx, row.id, [
      currentAnswers.firstChoiceId,
      currentAnswers.secondChoiceId,
    ]);
    if (
      !hasEnoughTuteeAvailabilitySlots(
        ids,
        [currentAnswers.firstChoiceId, currentAnswers.secondChoiceId],
        {
          availabilityRequired: signupFields.availability === "required",
          droppedSubjectIds: dropped.subjectIds,
        },
      )
    )
      fail(INSUFFICIENT_AVAILABILITY_SLOTS_ERROR);
    const old = await tx.tuteeAvailability.findMany({
      where: { tuteeId: row.tuteeId! },
    });
    if (old.length === ids.length && old.every((s) => ids.includes(s.slotId)))
      return { ok: true, currentVersion: row.currentVersion };
    await tx.tuteeAvailability.deleteMany({ where: { tuteeId: row.tuteeId! } });
    await tx.tuteeAvailability.createMany({
      data: ids.map((slotId) => ({ tuteeId: row.tuteeId!, slotId })),
    });
    // Original survey evidence stays untouched; synchronizeStudentSignupAnswers updates currentPayload, currentVersion and editedAt.
    await synchronizeStudentSignupAnswers(tx, row, userId, { slotIds: ids });
    const updatedSurvey = await tx.studentSurvey.findUnique({
      where: { id: row.id },
      select: { currentVersion: true },
    });
    const slots = await tx.timeSlot.findMany({
      where: {
        id: { in: [...new Set([...ids, ...old.map((slot) => slot.slotId)])] },
      },
    });
    const added = slots.filter(
      (slot) =>
        ids.includes(slot.id) &&
        !old.some((previous) => previous.slotId === slot.id),
    );
    const removed = slots.filter((slot) => !ids.includes(slot.id));
    const student = await tx.tutee.findUnique({
      where: { id: row.tuteeId! },
      select: { englishName: true },
    });
    await notifyRequest(tx, row, "student_availability_updated", {
      en: `${student?.englishName ?? "Tutee"} updated availability. Added: ${notificationList(added.map((slot) => notificationSchedule(slot, "en"))) || "none"}. Removed: ${notificationList(removed.map((slot) => notificationSchedule(slot, "en"))) || "none"}.`,
      zh: `${student?.englishName ?? "学习伙伴"}更新了可用时间。新增：${notificationList(added.map((slot) => notificationSchedule(slot, "zh"))) || "无"}。移除：${notificationList(removed.map((slot) => notificationSchedule(slot, "zh"))) || "无"}。`,
    });
    return {
      ok: true,
      currentVersion: updatedSurvey?.currentVersion ?? row.currentVersion,
    };
  });
}

export async function recallStudentRequest(
  db: DomainDb,
  userId: string,
  id: string,
  ticket: string,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    // Verify actor eligibility and survey ownership BEFORE resolving/acquiring
    // checkpoint profile locks so unauthorized or cross-user probes never lock
    // foreign account-profile:* / User rows or leak existence via P2025.
    await assertOwnedSurveyActor(tx, userId, id);
    await requireSchoolParticipation(tx, userId);
    const {
      withAutomaticRecoveryCheckpoint,
      resolveCheckpointProfileLockIds,
      lockCheckpointActorAndProfiles,
    } = await import("~/server/recovery/checkpoint");
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const targetOwnerIds = await resolveCheckpointProfileLockIds(
      tx,
      "STUDENT_WORKFLOW",
      id,
      undefined,
      userId,
    );
    await lockCheckpointActorAndProfiles(tx, userId, targetOwnerIds);
    await lockPolicy(tx, "tutee-policy");
    // Re-verify under locks before checkpoint capture so concurrent demotion
    // or ownership transfer fails uniformly with FORBIDDEN instead of P2025.
    await assertOwnedSurveyActor(tx, userId, id);
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "STUDENT_WORKFLOW", sourceId: id },
      { id: userId },
      async () => {
        // studentWorkflowCheckpointAdapter.lock already acquires session-planning
        // before student-survey:<email> and signup-fields in canonical order.
        const row = await ownedRequest(tx, userId, id);
        await requireSchoolParticipation(tx, userId);
        await consumeStudentAction(tx, ticket, userId, "RECALL", id);
        if (await requestRequiresWithdrawal(tx, row))
          fail(
            "You have a tutor assignment. Apply to leave this quarter instead.",
          );
        await closeStudentRequest(tx, row, "RECALLED");
        return { ok: true };
      },
      { prelockedProfiles: true },
    );
  });
}

export async function applyStudentAbort(
  db: DomainDb,
  userId: string,
  id: string,
  reason: string,
  ticket: string,
) {
  const reasonHash = studentAbortReasonHash(reason);
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    // Acquire program:period -> username-namespace -> User FOR SHARE before the
    // ticket lock so abort writes share canonical ordering without a pre-lock tx.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await lockPolicy(tx, "tutee-policy");
    await lockEntity(tx, `student-abort:${ticket}`);
    const receipt = await readStudentAbortReceipt(
      tx,
      userId,
      id,
      reasonHash,
      ticket,
    );
    // The existing review is the receipt, even after a later decision or rollover.
    // An ordinary transport retry can only return this exact accepted operation.
    if (receipt.status === "ACCEPTED")
      return { ok: true, reviewId: receipt.reviewId };
    const row = await ownedRequest(tx, userId, id);
    await requireSchoolParticipation(tx, userId);
    await consumeStudentAction(
      tx,
      ticket,
      userId,
      isReceiptBoundAbortTicket(ticket) ? "SURVEY_ABORT" : "ABORT",
      id,
    );
    if (!(await requestRequiresWithdrawal(tx, row)))
      fail("This request is unassigned. Use recall instead.");
    if (
      await tx.studentRequestReview.count({
        where: { surveyId: id, kind: "STUDENT_ABORT", state: "PENDING" },
      })
    )
      fail("Your application is already awaiting review.");
    const review = await tx.studentRequestReview.create({
      data: {
        id: studentAbortReviewId(userId, id, reasonHash, ticket),
        surveyId: id,
        kind: "STUDENT_ABORT",
        requestedByUserId: userId,
        reason: reason.trim(),
      },
    });
    await notifyRequest(
      tx,
      row,
      "student_withdrawal_pending",
      undefined,
      undefined,
      { entity: "StudentRequestReview", recordId: review.id },
    );
    return { ok: true, reviewId: review.id };
  });
}

/**
 * Request to drop a single assigned subject while keeping participation in another subject.
 * Requires staff review. Upon approval, the dropped subject stays locked on signup answers
 * for SUBJECT_DROP_COOLDOWN_DAYS; reopening after cooldown resets queue priority.
 */
export async function applySubjectDrop(
  db: DomainDb,
  userId: string,
  id: string,
  pairingId: string,
  reason: string,
  ticket: string,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await lockPolicy(tx, "tutee-policy");
    await lockCatalogue(tx);
    const row = await ownedRequest(tx, userId, id);
    await requireSchoolParticipation(tx, userId);
    await consumeStudentAction(
      tx,
      ticket,
      userId,
      "SUBJECT_DROP",
      `${id}:${pairingId}`,
    );
    const assignments = await studentRequestExecutionAssignments(tx, row);
    const member = assignments.find(
      (assignment) => assignment.pairingId === pairingId,
    );
    if (!member) fail("That subject assignment is no longer active.");
    const pairing = await tx.pairing.findUnique({
      where: { id: pairingId },
      select: {
        id: true,
        subject: true,
        tutor: { select: { englishName: true } },
      },
    });
    if (!pairing) fail("That subject assignment is no longer active.");
    const input = surveyInput.parse(currentStudentSignupPayload(row));
    const choiceIds = [input.firstChoiceId, input.secondChoiceId].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const choiceSubjects = await tx.subject.findMany({
      where: { id: { in: choiceIds } },
      select: { id: true, name: true },
    });
    const matchedSubject = choiceSubjects.find(
      (subject) => subject.name === pairing.subject,
    );
    if (!matchedSubject)
      fail(
        "That assignment does not match one of your current requested subjects.",
      );
    if (
      await tx.studentRequestReview.count({
        where: { surveyId: id, kind: "STUDENT_ABORT", state: "PENDING" },
      })
    )
      fail("A whole-period withdrawal request is already awaiting review.");
    const pendingSubjectDrops = await tx.studentRequestReview.findMany({
      where: {
        surveyId: id,
        kind: "SUBJECT_DROP",
        state: "PENDING",
      },
      select: { id: true, pairingId: true, subjectId: true },
    });
    const pendingDropSubjectIds: string[] = [];
    for (const pendingReview of pendingSubjectDrops) {
      const pendingCurrentPairingId = pendingReview.pairingId
        ? await executionPairingId(tx, pendingReview.pairingId)
        : null;
      if (
        pendingReview.pairingId === pairingId ||
        pendingCurrentPairingId === pairingId ||
        pendingReview.subjectId === matchedSubject.id
      )
        fail("A drop request for this subject is already awaiting review.");
      if (pendingReview.subjectId) {
        pendingDropSubjectIds.push(pendingReview.subjectId);
      } else if (pendingCurrentPairingId) {
        const pendingPairing = await tx.pairing.findUnique({
          where: { id: pendingCurrentPairingId },
          select: { subject: true },
        });
        const pendingSubject = pendingPairing
          ? choiceSubjects.find((s) => s.name === pendingPairing.subject)
          : undefined;
        if (pendingSubject) pendingDropSubjectIds.push(pendingSubject.id);
      }
    }
    const dropped = await droppedSignupSubjects(tx, row.id, choiceIds);
    if (
      !canRequestSubjectDrop(choiceIds, matchedSubject.id, dropped.subjectIds)
    )
      fail(
        "This is your only remaining subject. Use whole-period withdrawal instead.",
      );
    if (
      !canRequestSubjectDrop(choiceIds, matchedSubject.id, [
        ...dropped.subjectIds,
        ...pendingDropSubjectIds,
      ])
    )
      fail(
        "Another subject drop request is already awaiting review. Wait for a decision or apply to leave this quarter instead.",
      );
    const review = await tx.studentRequestReview.create({
      data: {
        surveyId: id,
        kind: "SUBJECT_DROP",
        pairingId,
        subjectId: matchedSubject.id,
        requestedByUserId: userId,
        reason: reason.trim(),
      },
    });
    const name = input.englishName || "Tutee";
    await notifyRequest(
      tx,
      row,
      "student_subject_drop_pending",
      {
        en: `${name} requested to drop ${pairing.subject} (Tutor ${pairing.tutor.englishName}) while keeping other subjects. Participation continues until management approves.`,
        zh: `${name} 申请退出 ${pairing.subject}（辅导伙伴 ${pairing.tutor.englishName}），保留其他科目。管理审批前辅导继续有效。`,
      },
      pairingId,
      { entity: "StudentRequestReview", recordId: review.id },
    );
    return { ok: true, reviewId: review.id };
  });
}

/**
 * Reopen a previously dropped subject after its cooldown has elapsed.
 * Unlocks the subject for matching and resets effective queue priority to `now`
 * while preserving original immutable `submittedAt` evidence.
 */
export async function reopenDroppedSubject(
  db: DomainDb,
  userId: string,
  id: string,
  reviewId: string,
  ticket: string,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    // Enforce actor eligibility and survey ownership BEFORE resolving or
    // acquiring foreign account-profile:* / User FOR UPDATE locks.
    await assertOwnedSurveyActor(tx, userId, id);
    await requireSchoolParticipation(tx, userId);
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const {
      withAutomaticRecoveryCheckpoint,
      resolveCheckpointProfileLockIds,
      lockCheckpointActorAndProfiles,
    } = await import("~/server/recovery/checkpoint");
    const prelockedIds = await resolveCheckpointProfileLockIds(
      tx,
      "STUDENT_WORKFLOW",
      id,
      undefined,
      userId,
    );
    await lockCheckpointActorAndProfiles(tx, userId, prelockedIds);
    await lockPolicy(tx, "tutee-policy");
    // Re-verify actor eligibility and survey ownership under locks BEFORE
    // entering checkpoint capture so concurrent changes fail with FORBIDDEN
    // instead of leaking existence via raw P2025.
    await assertOwnedSurveyActor(tx, userId, id);
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "STUDENT_WORKFLOW", sourceId: id },
      { id: userId },
      async () => {
        const row = await ownedRequest(tx, userId, id);
        await requireSchoolParticipation(tx, userId);
        assertRequestProcessable(row);
        await consumeStudentAction(
          tx,
          ticket,
          userId,
          "SUBJECT_REOPEN",
          `${id}:${reviewId}`,
        );
        const review = await tx.studentRequestReview.findUnique({
          where: { id: reviewId },
        });
        if (
          review?.surveyId !== id ||
          review.kind !== "SUBJECT_DROP" ||
          review.state !== "APPROVED" ||
          !review.subjectId
        )
          fail("No dropped subject record was found to reopen.");
        if (review.reopenedAt) fail("This subject has already been reopened.");
        const now = new Date();
        if (!canReopenSubjectDrop(review, now))
          fail(
            "This subject cannot be reopened until the cooldown period ends.",
          );
        if (
          await tx.studentRequestReview.count({
            where: { surveyId: id, kind: "STUDENT_ABORT", state: "PENDING" },
          })
        )
          fail(
            "Cannot reopen a subject while a whole-period withdrawal is pending.",
          );
        const input = surveyInput.parse(currentStudentSignupPayload(row));
        if (
          ![input.firstChoiceId, input.secondChoiceId].includes(
            review.subjectId,
          )
        )
          fail("This subject is no longer on your current signup request.");
        const subject = await tx.subject.findUnique({
          where: { id: review.subjectId },
          select: {
            id: true,
            name: true,
            active: true,
            level: { select: { active: true } },
          },
        });
        if (!isActiveCourseSubject(subject))
          fail("This subject is no longer active in the current program.");
        const assignments = await studentRequestExecutionAssignments(tx, row);
        const currentPairings = assignments.length
          ? await tx.pairing.findMany({
              where: { id: { in: assignments.map((a) => a.pairingId) } },
              select: { subject: true },
            })
          : [];
        if (currentPairings.some((pairing) => pairing.subject === subject.name))
          fail("This subject is already assigned.");
        const signupFields = (await getSignupSettings(tx)).tutee;
        if (signupFields.availability === "required") {
          const dropped = await droppedSignupSubjects(tx, row.id, [
            input.firstChoiceId,
            input.secondChoiceId,
          ]);
          const remainingDroppedAfterReopen = dropped.subjectIds.filter(
            (subjectId) => subjectId !== review.subjectId,
          );
          const activeSlotIds = row.tuteeId
            ? (
                await tx.tuteeAvailability.findMany({
                  where: { tuteeId: row.tuteeId, slot: { active: true } },
                  select: { slotId: true },
                })
              ).map((entry) => entry.slotId)
            : (
                await tx.timeSlot.findMany({
                  where: { id: { in: input.slotIds }, active: true },
                  select: { id: true },
                })
              ).map((slot) => slot.id);
          if (
            !hasEnoughTuteeAvailabilitySlots(
              activeSlotIds,
              [input.firstChoiceId, input.secondChoiceId],
              {
                availabilityRequired: true,
                droppedSubjectIds: remainingDroppedAfterReopen,
              },
            )
          )
            fail(REOPEN_INSUFFICIENT_AVAILABILITY_SLOTS_ERROR);
        }
        const claimed = await tx.studentRequestReview.updateMany({
          where: {
            id: reviewId,
            surveyId: id,
            kind: "SUBJECT_DROP",
            state: "APPROVED",
            reopenedAt: null,
          },
          data: { reopenedAt: now },
        });
        if (claimed.count !== 1)
          throw new TRPCError({
            code: "CONFLICT",
            message: "This subject was already reopened.",
          });
        await tx.studentSurvey.update({
          where: { id },
          data: { priorityAt: now },
        });
        await recordDomainAudit(tx, {
          operation: "studentWorkflow.reopenDroppedSubject",
          entity: "StudentSurvey",
          entityId: id,
          action: "Reopened dropped subject and reset queue priority",
          before: { priorityAt: row.priorityAt, reviewId, reopenedAt: null },
          after: { priorityAt: now, reviewId, reopenedAt: now },
          effects: {
            subjectId: subject.id,
            priorityReset: true,
          },
        });
        const name = input.englishName || "Tutee";
        await notifyRequest(
          tx,
          row,
          "student_subject_reopened",
          {
            en: `${name} reopened ${subject.name} for matching after the cooldown. Matching priority was reset to now.`,
            zh: `${name} 在冷却期后重新开启了 ${subject.name} 的匹配，匹配优先级已重置为当前时间。`,
          },
          undefined,
          { entity: "StudentRequestReview", recordId: reviewId },
        );
        return { ok: true, priorityAt: now };
      },
      { prelockedProfiles: true },
    );
  });
}

export async function applyScheduleRejection(
  db: DomainDb,
  userId: string,
  tutorId: string,
  tuteeId: string,
  pairingId: string,
  reason: string,
  ticket: string,
  surveyId?: string,
) {
  await expireStudentRequests(db);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    const actor = await tx.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        tutorId: true,
        tutorAccessRevoked: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        schoolDeparture: { select: { reason: true } },
        tutor: { select: { status: true } },
      },
    });
    if (
      !actor ||
      actor.role === "VIEWER" ||
      actor.tutorId !== tutorId ||
      actor.tutorAccessRevoked ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      actor.schoolDeparture?.reason ||
      actor.tutor?.status !== "ACTIVE"
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    await lockPolicy(tx, "tutor-policy");
    await requirePolicy(tx, userId, "tutor-policy");
    const choices = await studentScheduleRequestSources(
      tx,
      tutorId,
      tuteeId,
      pairingId,
    );
    if (!surveyId && choices.sources.length > 1)
      fail("Select the original request for this shared assignment.");
    const selected = surveyId
      ? choices.sources.find((source) => source.surveyId === surveyId)
      : choices.sources[0];
    if (surveyId && !selected) throw new TRPCError({ code: "FORBIDDEN" });
    if (!selected && !choices.legacy)
      fail("No open original request owns this assignment.");
    if (!selected) {
      await lockEntity(tx, `legacy-student:${tuteeId}`);
      await consumeStudentAction(
        tx,
        ticket,
        userId,
        "SCHEDULE",
        `${pairingId}:${tuteeId}`,
      );
      const link = await tx.pairingTutee.findFirst({
        where: {
          pairingId,
          tuteeId,
          tutee: { status: { not: "INACTIVE" } },
          pairing: { tutorId, term: { active: true } },
        },
        select: { pairing: { select: { termId: true } } },
      });
      if (!link) throw new TRPCError({ code: "FORBIDDEN" });
      if (
        await tx.studentRequestReview.count({
          where: { legacyTuteeId: tuteeId, pairingId, state: "PENDING" },
        })
      )
        fail("A schedule review is already pending.");
      const review = await tx.studentRequestReview.create({
        data: {
          legacyTuteeId: tuteeId,
          legacyIntakeTermId: link.pairing.termId,
          kind: "SCHEDULE_CONFLICT",
          requestedByUserId: userId,
          pairingId,
          reason,
        },
      });
      await notifyLegacySchedule(
        tx,
        tuteeId,
        userId,
        "student_schedule_review_pending",
        pairingId,
        undefined,
        { entity: "StudentRequestReview", recordId: review.id },
      );
      return { ok: true };
    }
    const row = await lockedRequest(tx, selected.surveyId);
    await consumeStudentAction(
      tx,
      ticket,
      userId,
      "SCHEDULE",
      `${pairingId}:${tuteeId}${surveyId ? `:${surveyId}` : ""}`,
    );
    if (
      !(await studentRequestExecutionAssignments(tx, row)).some(
        (assignment) =>
          assignment.pairingId === pairingId && assignment.tuteeId === tuteeId,
      )
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "This assignment changed. Reload the request and try again.",
      });
    if (selected.pending) fail("A schedule review is already pending.");
    if (
      await tx.studentRequestReview.count({
        where: {
          surveyId: row.id,
          pairingId,
          kind: "SCHEDULE_CONFLICT",
          state: "PENDING",
        },
      })
    )
      fail("A schedule review is already pending.");
    const review = await tx.studentRequestReview.create({
      data: {
        surveyId: row.id,
        kind: "SCHEDULE_CONFLICT",
        pairingId,
        requestedByUserId: userId,
        reason,
      },
    });
    await notifyRequest(
      tx,
      row,
      "student_schedule_review_pending",
      undefined,
      pairingId,
      { entity: "StudentRequestReview", recordId: review.id },
    );
    return { ok: true };
  });
}
