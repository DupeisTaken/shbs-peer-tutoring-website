import { createHash, randomUUID } from "node:crypto";
import { confirmationDelayMs } from "~/lib/confirmation-timing";
import {
  notificationList,
  notificationSchedule,
} from "~/lib/notification-facts";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import {
  requireSchoolParticipation,
  requireStudentSchoolParticipation,
} from "./school-departure";
import {
  executionParticipantId,
  executionPairingId,
  pairingEvidenceIds,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "./participant-execution";
import {
  lockSessionPlanning,
  releaseSessionLegacyParticipation,
} from "./session-planning";
import {
  admitStudentRequestExecution,
  releaseStudentRequestExecution,
  studentRequestExecutionAssignments,
  studentRequestExecutionAssignmentsBatch,
} from "./student-request-execution";
import {
  currentStudentSignupPayload,
  effectiveStudentSignupEditedAt,
} from "./student-signup-answers";
import { getSignupSettingsBundle } from "./program/signup-fields";
import { missingPhoneForStoredContact } from "~/lib/signup-contact-config";
import { isOverdueUnconfirmedSurvey } from "./live-unconfirmed-survey";
import { synchronizeStudentSignupAnswers } from "./student-signup-revisions";
import { lockCatalogue } from "./qualifications";
import { isActiveCourseSubject } from "./course-choices";
import {
  withRecoveryDeliverySource,
  type RecoveryDeliverySource,
} from "./recovery/delivery-effects";
import {
  assertRequestProcessable,
  lockStudentRequestReview,
  requestInvalidity,
} from "~/server/request-invalidity";
import { findAccountPolicy } from "./policy-acceptance";
import { enforceAssignmentQualification } from "./assignment-qualification";
import {
  applyQuarterWithdrawal,
  lockQuarterWithdrawalScope,
} from "./student-quarter-withdrawal";
import { TRPCError } from "@trpc/server";
import { approvalScope } from "./db-scope";
import { ownedStudentIds } from "./student-ownership";
import type { DomainDb, TransactionDb } from "./transactions";
import { inTransaction, lockEntity } from "./transactions";
import { lockAccountProfile } from "./account-profile-lock";
import { lockUsernameNamespace } from "./auth/username-namespace";
import {
  currentPolicy,
  lockPolicy,
  publishedPolicy,
  requirePolicy,
} from "./policy-acceptance";
import {
  applicablePolicySlugs,
  policyActionTarget,
  type PolicySlug,
} from "~/lib/policy-evidence";
import {
  materializeStudent,
  surveyInput,
  resendSurveyResult,
} from "./student-survey";
import {
  closeStudentRequest,
  expireStudentRequests,
  notifyRequest,
  studentScheduleDetail,
  stampStudentAssignment,
} from "./student-request-state";
import {
  assertSignupTuteeActive,
  droppedSignupSubjects,
} from "./student-signup-state";
import { getSignupSettings } from "./program/signup-fields";
import {
  INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  REOPEN_INSUFFICIENT_AVAILABILITY_SLOTS_ERROR,
  hasEnoughTuteeAvailabilitySlots,
} from "~/lib/student-signup";
import { recordDomainAudit } from "./audit/evidence";
import { getProgramTimingSettings } from "./program/timing-settings-reader";
import {
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  computeSubjectDropReopenEligibleAt,
  isActiveSubjectDrop,
  remainingActiveSubjectCount,
  requiresQuarterWithdrawal,
} from "~/lib/subject-drop";

function fail(message: string): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}
export const actionNames = [
  "RECALL",
  "ABORT",
  "SURVEY_ABORT",
  "SUBJECT_DROP",
  "SUBJECT_REOPEN",
  "SCHEDULE",
  "APPROVE",
  "DENY",
  "POLICY",
  "ASSIGN",
  "SIGNUP_EDIT",
  "SIGNUP_UNASSIGN",
  "SIGNUP_APPEAL",
] as const;
export type StudentAction = (typeof actionNames)[number];

// Old servers cannot consume this internal action as ordinary ABORT proof.
// The versioned ID preserves its exact-receipt contract after proof collection.
const surveyAbortProofAction = "SURVEY_ABORT_V1";
function isReceiptBoundAbortTicket(ticket: string) {
  return /^survey-abort-v1:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    ticket,
  );
}

export async function prepareStudentAction(
  db: DomainDb,
  userId: string,
  action: StudentAction,
  target: string,
) {
  const now = Date.now();
  // Bound ticket storage and make every popup opening start a fresh deliberate delay.
  await db.studentActionConfirmation.deleteMany({
    where: { userId, expiresAt: { lt: new Date(now) } },
  });
  const ticket = await db.studentActionConfirmation.create({
    data: {
      ...(action === "SURVEY_ABORT"
        ? { id: `survey-abort-v1:${randomUUID()}` }
        : {}),
      userId,
      action: action === "SURVEY_ABORT" ? surveyAbortProofAction : action,
      target,
      readyAt: new Date(now + confirmationDelayMs[action]),
      expiresAt: new Date(now + 30 * 60_000),
    },
    select: { id: true, readyAt: true, expiresAt: true },
  });
  return { ...ticket, serverNow: new Date() };
}

/** Cancelling a local review can remove only the caller's unused proof. A submitted
 * proof survives dialog handoff and is consumed atomically by the actual operation. */
export function cancelStudentAction(db: DomainDb, userId: string, id: string) {
  return db.studentActionConfirmation.deleteMany({
    where: { id, userId, usedAt: null },
  });
}

export async function consumeStudentAction(
  tx: TransactionDb,
  id: string,
  userId: string,
  action: StudentAction,
  target: string,
) {
  if (action === "SURVEY_ABORT" && !isReceiptBoundAbortTicket(id))
    fail(
      "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.",
    );
  const now = new Date();
  const claimed = await tx.studentActionConfirmation.updateMany({
    where: {
      id,
      userId,
      action: action === "SURVEY_ABORT" ? surveyAbortProofAction : action,
      target,
      readyAt: { lte: now },
      expiresAt: { gt: now },
      usedAt: null,
    },
    data: { usedAt: now },
  });
  if (!claimed.count)
    fail(
      "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.",
    );
}

async function lockedRequest(tx: TransactionDb, id: string) {
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
  await lockStudentRequestReview(tx, initial);
  await tx.$queryRaw`SELECT id FROM "Term" WHERE id = ${initial.intakeTermId} FOR SHARE`;
  const row = await tx.studentSurvey.findUniqueOrThrow({ where: { id } });
  const term = await tx.term.findUnique({ where: { id: row.intakeTermId } });
  if (!term?.active || row.state !== "OPEN")
    fail(
      "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
    );
  if (
    !row.confirmedAt &&
    row.verificationDueAt &&
    row.verificationDueAt <= new Date()
  )
    fail("The verification deadline passed. Submit a new request.");
  return row;
}

async function assertOwnedSurveyActor(
  tx: TransactionDb,
  userId: string,
  id: string,
) {
  const user = await tx.user.findUnique({ where: { id: userId } });
  if (
    !user ||
    user.role === "VIEWER" ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    !user.tuteeMember
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const initial = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !initial?.confirmedAt ||
    !initial.tuteeId ||
    !(await ownedStudentIds(tx, userId)).includes(initial.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  return initial;
}

async function ownedRequest(tx: TransactionDb, userId: string, id: string) {
  // Verify actor eligibility and survey ownership BEFORE locking or checking
  // term/state/deadline so nonexistent or foreign survey IDs never acquire
  // foreign locks or leak existence/state via NOT_FOUND / PRECONDITION_FAILED.
  const initial = await assertOwnedSurveyActor(tx, userId, id);
  await lockStudentRequestReview(tx, initial);
  await tx.$queryRaw`SELECT id FROM "Term" WHERE id = ${initial.intakeTermId} FOR SHARE`;
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !row?.confirmedAt ||
    !row.tuteeId ||
    !(await ownedStudentIds(tx, userId)).includes(row.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const term = await tx.term.findUnique({ where: { id: row.intakeTermId } });
  if (!term?.active || row.state !== "OPEN")
    fail(
      "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
    );
  await assertSignupTuteeActive(
    tx,
    row.tuteeId,
    "This request is processed or belongs to an ended quarter. It cannot be reactivated.",
  );
  await requirePolicy(tx, userId, "tutee-policy");
  return row;
}

export async function acceptStudentPolicy(
  db: DomainDb,
  userId: string,
  revision: string,
  ticket: string,
  slug: PolicySlug = "tutee-policy",
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: username-namespace -> account-profile:<userId> -> User FOR UPDATE -> policy:<slug>.
    await lockAccountProfile(tx, userId);
    await lockPolicy(tx, slug);
    const policy = await currentPolicy(tx, slug);
    if (policy.revision !== revision)
      fail("The policy changed again. Reload and read the latest version.");
    await consumeStudentAction(
      tx,
      ticket,
      userId,
      "POLICY",
      policyActionTarget(slug, revision),
    );
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (
      user.role === "VIEWER" ||
      user.suspendedAt ||
      user.mergedIntoId ||
      user.recoveryVoidedAt ||
      (slug !== "tutee-policy" &&
        (!applicablePolicySlugs(user).includes(slug) ||
          user.tutorAccessRevoked))
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    await requireSchoolParticipation(tx, userId);
    await tx.policyAcceptance.upsert({
      where: { userId_slug_revision: { userId, slug: policy.slug, revision } },
      update: {},
      create: {
        userId,
        slug: policy.slug,
        revision,
        snapshot: policy.documents,
        signature: user.name ?? user.email,
        acceptedAt: new Date(),
      },
    });
    if (slug === "tutee-policy")
      await tx.user.update({
        where: { id: userId },
        data: { tuteeMember: true, profileVersion: { increment: 1 } },
      });
    return { ok: true };
  });
}

export async function studentPolicyStatus(
  db: DomainDb,
  userId: string,
  tuteeEntry = false,
  expectedHistoryRevision?: number,
) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      studentId: true,
      tutorId: true,
      tutorAccessRevoked: true,
      tuteeMember: true,
      role: true,
      suspendedAt: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      historyAccessRevision: true,
      schoolDeparture: true,
    },
  });
  if (
    !user ||
    user.suspendedAt ||
    user.role === "VIEWER" ||
    !user.emailVerifiedAt ||
    user.mustChangePassword ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    (expectedHistoryRevision !== undefined &&
      user.historyAccessRevision !== expectedHistoryRevision) ||
    user.schoolDeparture?.reason
  )
    return null;
  // An unpublished membership must not hide another membership's published review.
  // Only publication absence is a setup state; database errors still propagate.
  const missingSlugs: PolicySlug[] = [];
  for (const slug of tuteeEntry
    ? ["tutee-policy" as const]
    : applicablePolicySlugs(user)) {
    const policy = await publishedPolicy(db, slug);
    if (!policy) {
      missingSlugs.push(slug);
      continue;
    }
    const acceptance = await findAccountPolicy(
      db,
      userId,
      policy.slug,
      policy.revision,
    );
    if (!acceptance || (tuteeEntry && !user.tuteeMember))
      return { state: "review" as const, ...policy };
  }
  if (missingSlugs.length)
    return {
      state: "setup" as const,
      missingSlugs,
      canManagePolicies: ["HEAD", "ADMIN", "COORDINATOR"].includes(user.role),
    };
  return null;
}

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

async function requestRequiresWithdrawal(
  tx: TransactionDb,
  row: {
    id: string;
    tuteeId: string | null;
    intakeTermId: string;
    firstAssignedAt: Date | null;
  },
) {
  if (requiresQuarterWithdrawal({ firstAssignedAt: row.firstAssignedAt }))
    return true;
  if ((await studentRequestExecutionAssignments(tx, row)).length > 0)
    return true;
  const approvedDrops = await tx.studentRequestReview.count({
    where: { surveyId: row.id, kind: "SUBJECT_DROP", state: "APPROVED" },
  });
  return approvedDrops > 0;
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

function studentAbortReasonHash(reason: string) {
  return createHash("sha256").update(reason.trim()).digest("hex");
}

/** Domain-separated identity binds the receipt to this actor, source, ticket and
 * exact normalized intent. Old cuid reviews never masquerade as new receipts. */
function studentAbortReviewId(
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  return `student-abort:${createHash("sha256")
    .update(JSON.stringify([userId, id, ticket, reasonHash]))
    .digest("hex")}`;
}

async function readStudentAbortReceipt(
  tx: TransactionDb,
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  const user = await tx.user.findUnique({ where: { id: userId } });
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.role === "VIEWER" ||
    !row?.tuteeId ||
    !row.confirmedAt ||
    !(await ownedStudentIds(tx, userId)).includes(row.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const review = await tx.studentRequestReview.findUnique({
    where: { id: studentAbortReviewId(userId, id, reasonHash, ticket) },
  });
  if (
    review?.surveyId === id &&
    review.kind === "STUDENT_ABORT" &&
    review.requestedByUserId === userId &&
    studentAbortReasonHash(review.reason) === reasonHash
  )
    return { status: "ACCEPTED" as const, reviewId: review.id };
  const proof = await tx.studentActionConfirmation.findUnique({
    where: { id: ticket },
  });
  const versioned = isReceiptBoundAbortTicket(ticket);
  const boundUnused =
    proof?.userId === userId &&
    proof.target === id &&
    proof.action === (versioned ? surveyAbortProofAction : "ABORT") &&
    !proof.usedAt;
  // Every accepted versioned proof commits its exact receipt. Missing or expired
  // unused proof cannot be consumed later, including after a lost retirement reply.
  if (versioned && (!proof || (boundUnused && proof.expiresAt <= new Date())))
    return { status: "NOT_ACCEPTED" as const };
  // Old consumed/deleted tickets have no durable exact-receipt contract.
  return { status: "UNCONFIRMED" as const, canRetire: boundUnused };
}

/** Read-only reconciliation never expires requests, consumes tickets or submits
 * another review. The lock waits for an already admitted same-ticket write. */
export function studentAbortReceipt(
  db: DomainDb,
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, `student-abort:${ticket}`);
    return readStudentAbortReceipt(tx, userId, id, reasonHash, ticket);
  });
}

/**
 * Batched equivalent of `studentScheduleRequestSources` for a tutor's active roster.
 * Resolves all active members' schedule-request sources in O(1) SQL queries instead
 * of ~10 queries per tutee.
 */
export async function batchStudentScheduleRequestSources(
  db: DomainDb,
  tutorId: string,
  members: readonly { pairingId: string; tuteeId: string; termId: string }[],
) {
  const result = new Map<
    string,
    {
      sources: {
        surveyId: string;
        sourceTuteeId: string;
        name: string;
        termId: string;
        termName: string;
        submittedAt: Date;
        pending: boolean;
        verified: boolean;
        verificationDueAt: Date | null;
        editedAt: Date | null;
      }[];
      legacy: boolean;
    }
  >();
  if (!members.length) return result;

  const keyOf = (pairingId: string, tuteeId: string) =>
    `${pairingId}:${tuteeId}`;
  const pairingIds = [...new Set(members.map((m) => m.pairingId))];
  const tuteeIds = [...new Set(members.map((m) => m.tuteeId))];

  const [authorizedMembers, successors, maps, directSurveys] =
    await Promise.all([
      db.pairingTutee.findMany({
        where: {
          OR: members.map((m) => ({
            pairingId: m.pairingId,
            tuteeId: m.tuteeId,
          })),
          pairing: { tutorId, term: { active: true } },
          tutee: { status: { not: "INACTIVE" } },
        },
        select: {
          pairingId: true,
          tuteeId: true,
          pairing: {
            select: { termId: true, term: { select: { name: true } } },
          },
        },
      }),
      db.pairingExecutionSuccessor.findMany({
        select: { sourcePairingId: true, targetPairingId: true },
      }),
      db.studentRequestExecutionAssignment.findMany({
        where: {
          pairingId: { in: pairingIds },
          tuteeId: { in: tuteeIds },
        },
        select: { surveyId: true, pairingId: true, tuteeId: true },
      }),
      db.studentSurvey.findMany({
        where: { tuteeId: { in: tuteeIds } },
        select: { id: true, tuteeId: true },
      }),
    ]);

  const supersededSet = new Set(successors.map((s) => s.sourcePairingId));
  const authorizedByKey = new Map(
    authorizedMembers.map((m) => [
      keyOf(m.pairingId, m.tuteeId),
      {
        termId: m.pairing.termId,
        termName: m.pairing.term?.name ?? "",
      },
    ]),
  );
  // Enforce exact parity with `studentScheduleRequestSources`: every requested
  // member must belong to `tutorId` in an active term, be non-INACTIVE, and not
  // be superseded.
  for (const member of members) {
    const k = keyOf(member.pairingId, member.tuteeId);
    if (supersededSet.has(member.pairingId) || !authorizedByKey.has(k)) {
      throw new TRPCError({ code: "FORBIDDEN" });
    }
  }
  const verifiedTermIds = [
    ...new Set([...authorizedByKey.values()].map((entry) => entry.termId)),
  ];

  const successorBySource = new Map(
    successors.map((s) => [s.sourcePairingId, s.targetPairingId]),
  );
  const resolvePairingId = (sourcePairingId: string) => {
    const seen = new Set<string>();
    let id = sourcePairingId;
    for (;;) {
      if (seen.has(id))
        throw new TRPCError({
          code: "CONFLICT",
          message: "Assignment execution needs review.",
        });
      seen.add(id);
      const next = successorBySource.get(id);
      if (!next) return id;
      id = next;
    }
  };

  const mapsByKey = new Map<string, string[]>();
  for (const mapping of maps) {
    const k = keyOf(mapping.pairingId, mapping.tuteeId);
    const list = mapsByKey.get(k);
    if (list) list.push(mapping.surveyId);
    else mapsByKey.set(k, [mapping.surveyId]);
  }
  const directByTutee = new Map<string, string>();
  for (const survey of directSurveys) {
    if (survey.tuteeId) directByTutee.set(survey.tuteeId, survey.id);
  }

  const candidateSurveyIds = new Set<string>();
  for (const member of members) {
    const mapped = mapsByKey.get(keyOf(member.pairingId, member.tuteeId)) ?? [];
    for (const id of mapped) candidateSurveyIds.add(id);
    const directId = directByTutee.get(member.tuteeId);
    if (directId) candidateSurveyIds.add(directId);
  }

  const possibleSurveys = candidateSurveyIds.size
    ? await db.studentSurvey.findMany({
        where: {
          id: { in: [...candidateSurveyIds] },
          state: "OPEN",
          intakeTermId: { in: verifiedTermIds },
        },
        include: {
          reviews: {
            where: { state: "PENDING", kind: "SCHEDULE_CONFLICT" },
            select: { pairingId: true },
          },
        },
        orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
      })
    : [];

  const assignmentsBySurvey = await studentRequestExecutionAssignmentsBatch(
    db,
    possibleSurveys,
    successors,
  );
  const surveysById = new Map(possibleSurveys.map((s) => [s.id, s]));

  for (const member of members) {
    const k = keyOf(member.pairingId, member.tuteeId);
    const authorized = authorizedByKey.get(k)!;
    const mappedIds = mapsByKey.get(k) ?? [];
    const directId = directByTutee.get(member.tuteeId);
    const memberSurveyIds = new Set<string>([
      ...mappedIds,
      ...(directId ? [directId] : []),
    ]);
    const memberSurveys = [...memberSurveyIds]
      .map((id) => surveysById.get(id))
      .filter(
        (s): s is (typeof possibleSurveys)[number] =>
          s?.intakeTermId === authorized.termId,
      )
      .sort(
        (a, b) =>
          +a.submittedAt - +b.submittedAt ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    const termName = authorized.termName;
    const sources = [];
    for (const row of memberSurveys) {
      const assignments = assignmentsBySurvey.get(row.id) ?? [];
      if (
        !assignments.some(
          (assignment) =>
            assignment.pairingId === member.pairingId &&
            assignment.tuteeId === member.tuteeId,
        )
      )
        continue;
      const payload = currentStudentSignupPayload(row);
      let pending = false;
      for (const review of row.reviews) {
        if (
          review.pairingId &&
          resolvePairingId(review.pairingId) === member.pairingId
        )
          pending = true;
      }
      sources.push({
        surveyId: row.id,
        sourceTuteeId: row.tuteeId!,
        name:
          typeof payload.englishName === "string" ? payload.englishName : "—",
        termId: row.intakeTermId,
        termName,
        submittedAt: row.submittedAt,
        pending,
        verified: !!row.confirmedAt,
        verificationDueAt: row.verificationDueAt,
        editedAt: effectiveStudentSignupEditedAt(row),
      });
    }
    result.set(k, { sources, legacy: !mappedIds.length && !directId });
  }
  return result;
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

/** The tutor may inspect only original requests owning this exact current member.
 * Survey signatures, contact details and policy evidence never leave this read. */
export async function studentScheduleRequestSources(
  db: DomainDb,
  tutorId: string,
  tuteeId: string,
  pairingId: string,
) {
  const member = await db.pairingTutee.findFirst({
    where: {
      pairingId,
      tuteeId,
      pairing: { tutorId, term: { active: true } },
      tutee: { status: { not: "INACTIVE" } },
    },
    select: { pairing: { select: { termId: true } } },
  });
  if (!member || (await supersededPairingIds(db)).includes(pairingId))
    throw new TRPCError({ code: "FORBIDDEN" });
  const maps = await db.studentRequestExecutionAssignment.findMany({
    where: { pairingId, tuteeId },
  });
  const direct = await db.studentSurvey.findUnique({
    where: { tuteeId },
    select: { id: true },
  });
  const possible = await db.studentSurvey.findMany({
    where: {
      id: {
        in: [
          ...maps.map((mapping) => mapping.surveyId),
          ...(direct ? [direct.id] : []),
        ],
      },
      state: "OPEN",
      intakeTermId: member.pairing.termId,
    },
    include: {
      reviews: {
        where: { state: "PENDING", kind: "SCHEDULE_CONFLICT" },
        select: { pairingId: true },
      },
    },
    orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
  });
  const term = await db.term.findUniqueOrThrow({
    where: { id: member.pairing.termId },
    select: { name: true },
  });
  const sources = [];
  for (const row of possible) {
    if (
      !(await studentRequestExecutionAssignments(db, row)).some(
        (assignment) =>
          assignment.pairingId === pairingId && assignment.tuteeId === tuteeId,
      )
    )
      continue;
    const payload = currentStudentSignupPayload(row);
    let pending = false;
    for (const review of row.reviews)
      if (
        review.pairingId &&
        (await executionPairingId(db, review.pairingId)) === pairingId
      )
        pending = true;
    sources.push({
      surveyId: row.id,
      sourceTuteeId: row.tuteeId!,
      name: typeof payload.englishName === "string" ? payload.englishName : "—",
      termId: row.intakeTermId,
      termName: term.name,
      submittedAt: row.submittedAt,
      pending,
      verified: !!row.confirmedAt,
      verificationDueAt: row.verificationDueAt,
      editedAt: effectiveStudentSignupEditedAt(row),
    });
  }
  // A released or closed survey never turns into a new legacy request.
  return { sources, legacy: !maps.length && !direct };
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
    for (const targetId of withdrawalProfileIds) {
      await lockEntity(tx, `account-profile:${targetId}`);
    }
    const targetSet = new Set(withdrawalProfileIds);
    const rowLockIds = [...new Set([...withdrawalProfileIds, userId])].sort();
    for (const lockUserId of rowLockIds) {
      if (targetSet.has(lockUserId)) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR SHARE`;
      }
    }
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
    const initial = await tx.studentRequestReview.findUniqueOrThrow({
      where: { id },
    });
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
          const review = await tx.studentRequestReview.findUniqueOrThrow({
            where: { id },
          });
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
        const review = await tx.studentRequestReview.findUniqueOrThrow({
          where: { id },
        });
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

async function notifyLegacySchedule(
  tx: TransactionDb,
  tuteeId: string,
  tutorUserId: string,
  event: NotificationEvent,
  pairingId?: string | null,
  termId?: string | null,
  recoverySource?: RecoveryDeliverySource,
) {
  const student = await tx.tutee.findUnique({
    where: { id: tuteeId },
    select: { englishName: true },
  });
  const { managementNotificationRecipients } =
    await import("./notifications/create");
  const managers = await managementNotificationRecipients(tx, event);
  const users = await tx.user.findMany({
    where: {
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: [
        { id: { in: managers.map((manager) => manager.id) } },
        { id: tutorUserId },
        { studentId: tuteeId },
      ],
    },
    select: { id: true, role: true, tutorId: true },
  });
  const detail = pairingId
    ? await studentScheduleDetail(
        tx,
        pairingId,
        student?.englishName ?? "—",
        event,
      )
    : undefined;
  const period =
    event.startsWith("student_withdrawal_") && termId
      ? await tx.term.findUnique({
          where: { id: termId },
          select: { name: true },
        })
      : null;
  await withRecoveryDeliverySource(
    tx,
    recoverySource ?? { entity: "Tutee", recordId: tuteeId },
    () =>
      tx.notification.createMany({
        data: users.map((user) => ({
          userId: user.id,
          ...notificationData(
            event,
            undefined,
            detail ??
              (student
                ? namedNotificationDetail(
                    event,
                    `${student.englishName}${period ? ` (${period.name})` : ""}`,
                  )
                : undefined),
          ),
          link: ["HEAD", "ADMIN"].includes(user.role)
            ? "/admin/requests"
            : user.tutorId
              ? "/dashboard"
              : "/student",
        })),
      }),
  );
}

/** Whitelist workflow data; token hashes and policy snapshots never enter management/client lists. */
export async function studentRequestRows(
  db: DomainDb,
  email?: string,
  userId?: string,
  includeStaffReview = false,
) {
  return inTransaction(
    db,
    async (tx) => {
      const term = await tx.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
      });
      if (!term) return [];
      const owned = userId ? await ownedStudentIds(tx, userId) : null;
      const [rows, subjects, profiles, slots, signupSettingsBundle] =
        await Promise.all([
          tx.studentSurvey.findMany({
            where: {
              intakeTermId: term.id,
              ...(owned ? { tuteeId: { in: owned } } : email ? { email } : {}),
            },
            orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
            include: {
              reviews: { orderBy: { createdAt: "desc" } },
              signupAppeals: { orderBy: { createdAt: "desc" } },
            },
          }),
          tx.subject.findMany({ select: { id: true, name: true } }),
          tx.tutee.findMany({
            where: {
              intakeTermId: term.id,
              ...(owned ? { id: { in: owned } } : email ? { email } : {}),
            },
            include: {
              user: { select: { username: true } },
              availabilities: { include: { slot: true } },
            },
          }),
          tx.timeSlot.findMany({
            orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
          }),
          getSignupSettingsBundle(tx),
        ]);
      const timingMeta: { subjectDropCooldownDays?: number } = {
        subjectDropCooldownDays: signupSettingsBundle.subjectDropCooldownDays,
      };
      const reviewPairingIds = [
        ...new Set(
          rows.flatMap((row) =>
            row.reviews.flatMap((r) => (r.pairingId ? [r.pairingId] : [])),
          ),
        ),
      ];
      const openRows = rows.filter((row) => row.state === "OPEN");
      const [reviewPairings, executionBySurveyId] = await Promise.all([
        reviewPairingIds.length
          ? tx.pairing.findMany({
              where: { id: { in: reviewPairingIds } },
              select: {
                id: true,
                subject: true,
                tutor: { select: { englishName: true } },
              },
            })
          : Promise.resolve([]),
        studentRequestExecutionAssignmentsBatch(tx, openRows),
      ]);
      const currentPairingIds = [
        ...new Set(
          [...executionBySurveyId.values()].flatMap((assignments) =>
            assignments.map((assignment) => assignment.pairingId),
          ),
        ),
      ];
      const currentPairings = currentPairingIds.length
        ? await tx.pairing.findMany({
            where: { id: { in: currentPairingIds } },
            include: {
              tutor: {
                select: {
                  englishName: true,
                  user: { select: { username: true } },
                },
              },
            },
          })
        : [];
      const profileById = new Map(profiles.map((p) => [p.id, p]));
      const subjectById = new Map(subjects.map((s) => [s.id, s]));
      const reviewPairingById = new Map(reviewPairings.map((p) => [p.id, p]));
      const currentPairingById = new Map(currentPairings.map((p) => [p.id, p]));

      const now = new Date();
      return rows.map((row) => {
        const input = surveyInput.parse(currentStudentSignupPayload(row));
        const profile = row.tuteeId ? profileById.get(row.tuteeId) : undefined;
        const assignments = executionBySurveyId.get(row.id) ?? [];
        const assignedPairingIds = new Set(
          assignments.map((assignment) => assignment.pairingId),
        );
        const slotIdSet = profile ? null : new Set(input.slotIds);
        return {
          id: row.id,
          serverNow: now,
          ...requestInvalidity(row, includeStaffReview),
          invalidityVersion: row.invalidityVersion,
          canAppeal:
            !!row.invalidatedAt &&
            row.state === "OPEN" &&
            !isOverdueUnconfirmedSurvey(row, now) &&
            !row.signupAppeals.some(
              (a) => a.invalidityVersion === row.invalidityVersion,
            ),
          appeal: (() => {
            // A resolved acceptance remains visible after clearing increments the flag
            // version. Reflagged requests show only their new current appeal generation.
            const a = row.invalidatedAt
              ? row.signupAppeals.find(
                  (a) => a.invalidityVersion === row.invalidityVersion,
                )
              : row.signupAppeals[0];
            return a
              ? {
                  id: a.id,
                  reason: a.reason,
                  state: a.state,
                  createdAt: a.createdAt,
                }
              : null;
          })(),
          email: row.email,
          name: input.englishName,
          // Current rendering may use a linked handle without rewriting intake evidence.
          username: profile?.user?.username ?? null,
          gradeLevel: input.gradeLevel?.trim() ? input.gradeLevel.trim() : null,
          phone: input.phone?.trim() ? input.phone.trim() : null,
          contact: input.preferredContact,
          contactMissingPhone: missingPhoneForStoredContact(
            input.preferredContact,
            input.phone,
            signupSettingsBundle.contactConfig,
          ),
          tuteeId: row.tuteeId,
          submittedAt: row.submittedAt,
          priorityAt: row.priorityAt,
          state: row.state,
          confirmedAt: row.confirmedAt,
          editedAt: effectiveStudentSignupEditedAt(row),
          currentVersion: row.currentVersion,
          firstAssignedAt: row.firstAssignedAt,
          verificationDueAt: row.verificationDueAt,
          lastLinkSentAt: row.lastLinkSentAt,
          subjects: [
            input.firstChoiceId,
            ...(input.secondChoiceId ? [input.secondChoiceId] : []),
          ].map(
            (id) =>
              subjectById.get(id) ?? {
                id,
                name: "Unavailable / 已停用",
              },
          ),
          droppedSubjects: (() => {
            const choiceIds = new Set(
              [input.firstChoiceId, input.secondChoiceId].filter(
                (value): value is string =>
                  typeof value === "string" && value.length > 0,
              ),
            );
            const seen = new Set<string>();
            const list: Array<{
              reviewId: string;
              subjectId: string;
              subjectName: string;
              droppedAt: Date;
              reopenEligibleAt: Date | null;
            }> = [];
            for (const r of row.reviews) {
              if (!isActiveSubjectDrop(r) || !r.subjectId) continue;
              if (!choiceIds.has(r.subjectId) || seen.has(r.subjectId))
                continue;
              seen.add(r.subjectId);
              const matched = subjectById.get(r.subjectId);
              const pairing = r.pairingId
                ? reviewPairingById.get(r.pairingId)
                : undefined;
              list.push({
                reviewId: r.id,
                subjectId: r.subjectId,
                subjectName:
                  matched?.name ?? pairing?.subject ?? "Unavailable / 已停用",
                droppedAt: r.resolvedAt ?? r.createdAt,
                reopenEligibleAt: r.reopenEligibleAt,
              });
            }
            return list;
          })(),
          slots: profile
            ? profile.availabilities.map((a) => a.slot)
            : slots.filter((s) => slotIdSet!.has(s.id)),
          pairings: [...assignedPairingIds]
            .map((pairingId) => currentPairingById.get(pairingId))
            .filter(
              (p): p is (typeof currentPairings)[number] => p !== undefined,
            ),
          ...timingMeta,
          reviews: row.reviews.map((r) => {
            const assignment = r.pairingId
              ? (reviewPairingById.get(r.pairingId) ?? null)
              : null;
            const subject = r.subjectId
              ? (subjectById.get(r.subjectId) ?? null)
              : null;
            return {
              id: r.id,
              kind: r.kind,
              reason: r.reason,
              state: r.state,
              createdAt: r.createdAt,
              resolvedAt: r.resolvedAt,
              pairingId: r.pairingId,
              subjectId: r.subjectId,
              subjectName: subject?.name ?? assignment?.subject ?? null,
              reopenEligibleAt: r.reopenEligibleAt,
              reopenedAt: r.reopenedAt,
              assignment,
            };
          }),
        };
      });
    },
    { isolationLevel: "RepeatableRead" },
  );
}
import {
  notificationData,
  namedNotificationDetail,
} from "./notifications/create";
import type { NotificationEvent } from "~/lib/notification-events";
