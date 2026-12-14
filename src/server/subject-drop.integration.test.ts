import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import { Prisma } from "../../generated/prisma";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn(async () => undefined) },
  isEmailDeliveryAvailable: () => true,
}));

import { db } from "./db";
import { createCaller } from "./api/root";
import { currentPolicy } from "./policy-acceptance";
import {
  applyScheduleRejection,
  applyStudentAbort,
  applySubjectDrop,
  assignStudentRequest,
  batchStudentScheduleRequestSources,
  prepareStudentAction,
  recallStudentRequest,
  reopenDroppedSubject,
  resolveStudentReview,
  studentScheduleRequestSources,
  type StudentAction,
} from "./student-workflow";
import { editStudentSignupAnswers } from "./student-signup-state";
import { unassignStudentSignup } from "./student-signup-management";
import { consumeStudentAction } from "./student-workflow";
import { notifyRequest } from "./student-request-state";
import {
  attemptContinuationAssignment,
  reconcileTutorContinuations,
} from "./student-continuation-assignment";
import {
  applyRecoveryCheckpoint,
  captureRecoveryCheckpoint,
  inspectRecoveryCheckpoint,
} from "./recovery/checkpoint";
import { getPendingSignupSummary } from "./admin/queue-counts";
import {
  aggregateSessionBlocksSql,
  serviceHoursSummary,
} from "./service-hours-summary";
import { submitSurvey } from "./student-survey";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const NOW_PAST = new Date("2026-09-01T10:00:00.000Z");

async function readyTicket(
  action: StudentAction,
  target: string,
  userId: string,
) {
  const prepared = await prepareStudentAction(db, userId, action, target);
  await db.studentActionConfirmation.update({
    where: { id: prepared.id },
    data: { readyAt: new Date(0) },
  });
  return prepared.id;
}

function makeAdminCaller(user: { id: string; role: string; name: string; email: string }) {
  return createCaller({
    db,
    session: {
      user: { id: user.id, name: user.name, email: user.email },
      role: user.role,
      tutorId: null,
      tuteeId: null,
      expires: "2099-01-01T00:00:00.000Z",
    } as unknown as Session,
    headers: new Headers(),
  });
}

async function seedBaseFixture() {
  await resetTestDatabase(db);
  const term = await db.term.create({
    data: {
      id: "term-q1",
      name: "26-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      signupEnabled: true,
    },
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Policy",
        body: "Follow tutee rules.",
      },
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Follow tutor rules.",
      },
    ],
  });
  const [tuteePolicy, tutorPolicy] = await Promise.all([
    currentPolicy(db, "tutee-policy"),
    currentPolicy(db, "tutor-policy"),
  ]);
  await db.subject.createMany({
    data: [
      { id: "subj-math", name: "Math", active: true },
      { id: "subj-econ", name: "Econ", active: true },
      { id: "subj-phys", name: "Physics", active: true },
    ],
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: "slot-mon",
        label: "Mon 15:30-16:30",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        active: true,
      },
      {
        id: "slot-wed",
        label: "Wed 15:30-16:30",
        dayOfWeek: 3,
        startMin: 930,
        endMin: 990,
        active: true,
      },
    ],
  });
  await db.tutor.createMany({
    data: [
      { id: "tutor-math", englishName: "Alice Math", status: "ACTIVE" },
      { id: "tutor-econ", englishName: "Bob Econ", status: "ACTIVE" },
      { id: "tutor-math-2", englishName: "Carol Math", status: "ACTIVE" },
    ],
  });
  await db.tutorAvailability.createMany({
    data: [
      { tutorId: "tutor-math", slotId: "slot-mon" },
      { tutorId: "tutor-econ", slotId: "slot-wed" },
      { tutorId: "tutor-math-2", slotId: "slot-mon" },
    ],
  });
  const qualPairs = [
    ["tutor-math", "subj-math"],
    ["tutor-math", "subj-econ"],
    ["tutor-econ", "subj-econ"],
    ["tutor-math-2", "subj-math"],
  ] as const;
  await db.tutorQualification.createMany({
    data: qualPairs.map(([tutorId, subjectId]) => ({
      tutorId,
      subjectId,
      approvedById: "head-user",
      status: "APPROVED",
    })),
  });
  await db.qualificationGrant.createMany({
    data: qualPairs.map(([tutorId, subjectId]) => ({
      tutorId,
      sourceSubjectId: subjectId,
      subjectId,
    })),
  });
  await db.tutorSubjectWillingness.createMany({
    data: qualPairs.map(([tutorId, subjectId]) => ({
      tutorId,
      subjectId,
      willing: true,
    })),
  });
  await db.tutee.createMany({
    data: [
      {
        id: "tutee-sam",
        englishName: "Sam Tutee",
        email: "sam@example.test",
        gradeLevel: "10",
        preferredContact: "WeChat: sam",
        firstChoiceId: "subj-math",
        secondChoiceId: "subj-econ",
        status: "PENDING",
        intakeTermId: term.id,
        signupSource: "SELF_SERVICE",
        signatureName: "Sam Tutee",
        signedAt: NOW_PAST,
        signupSubmittedAt: NOW_PAST,
      },
      {
        id: "tutee-other",
        englishName: "Other Tutee",
        email: "other@example.test",
        gradeLevel: "11",
        preferredContact: "WeChat: other",
        firstChoiceId: "subj-math",
        status: "PENDING",
        intakeTermId: term.id,
        signupSource: "SELF_SERVICE",
        signatureName: "Other Tutee",
        signedAt: NOW_PAST,
        signupSubmittedAt: NOW_PAST,
      },
    ],
  });
  await db.tuteeAvailability.createMany({
    data: [
      { tuteeId: "tutee-sam", slotId: "slot-mon" },
      { tuteeId: "tutee-sam", slotId: "slot-wed" },
      { tuteeId: "tutee-other", slotId: "slot-mon" },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: "head-user",
        name: "Head Admin",
        email: "head@example.test",
        role: "HEAD",
        emailVerifiedAt: NOW_PAST,
      },
      {
        id: "sam-user",
        name: "Sam Tutee",
        email: "sam@example.test",
        role: "STUDENT",
        tuteeMember: true,
        studentId: "tutee-sam",
        emailVerifiedAt: NOW_PAST,
      },
      {
        id: "other-user",
        name: "Other Tutee",
        email: "other@example.test",
        role: "STUDENT",
        tuteeMember: true,
        studentId: "tutee-other",
        emailVerifiedAt: NOW_PAST,
      },
      {
        id: "tutor-math-user",
        name: "Alice Math",
        email: "alice@example.test",
        role: "TUTOR",
        tutorId: "tutor-math",
        emailVerifiedAt: NOW_PAST,
      },
      {
        id: "tutor-econ-user",
        name: "Bob Econ",
        email: "bob@example.test",
        role: "TUTOR",
        tutorId: "tutor-econ",
        emailVerifiedAt: NOW_PAST,
      },
      {
        id: "tutor-math-2-user",
        name: "Carol Math",
        email: "carol@example.test",
        role: "TUTOR",
        tutorId: "tutor-math-2",
        emailVerifiedAt: NOW_PAST,
      },
    ],
  });
  await db.studentProfileOwnership.createMany({
    data: [
      { tuteeId: "tutee-sam", userId: "sam-user" },
      { tuteeId: "tutee-other", userId: "other-user" },
    ],
  });
  await db.policyAcceptance.createMany({
    data: [
      {
        userId: "sam-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Sam Tutee",
      },
      {
        userId: "other-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Other Tutee",
      },
      {
        userId: "tutor-math-user",
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Alice Math",
      },
      {
        userId: "tutor-econ-user",
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Bob Econ",
      },
      {
        userId: "tutor-math-2-user",
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Carol Math",
      },
    ],
  });

  const payload = {
    englishName: "Sam Tutee",
    email: "sam@example.test",
    preferredContact: "WeChat: sam",
    gradeLevel: "10",
    firstChoiceId: "subj-math",
    secondChoiceId: "subj-econ",
    slotIds: ["slot-mon", "slot-wed"],
    signatureName: "Sam Tutee",
    agreed: true as const,
    policyRevision: tuteePolicy.revision,
  };
  const survey = await db.studentSurvey.create({
    data: {
      id: "survey-sam",
      email: "sam@example.test",
      intakeTermId: term.id,
      tuteeId: "tutee-sam",
      state: "OPEN",
      submittedAt: NOW_PAST,
      confirmedAt: NOW_PAST,
      payload,
      currentPayload: payload,
      currentVersion: 1,
      policyRevision: tuteePolicy.revision,
      policySnapshot: tuteePolicy.documents,
      tokenHash: `hash-sam-${randomUUID()}`,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    },
  });

  return {
    term,
    tuteePolicy,
    survey,
    headUser: {
      id: "head-user",
      role: "HEAD",
      name: "Head Admin",
      email: "head@example.test",
    },
  };
}

async function assignAndDropMath(surveyId: string) {
  await assignStudentRequest(
    db,
    surveyId,
    "head-user",
    await readyTicket("ASSIGN", surveyId, "head-user"),
    "subj-math",
    "tutor-math",
  );
  const mathPairing = await db.pairing.findFirstOrThrow({
    where: { subject: "Math", tutees: { some: { tuteeId: "tutee-sam" } } },
  });
  const drop = await applySubjectDrop(
    db,
    "sam-user",
    surveyId,
    mathPairing.id,
    "Need to focus on Econ",
    await readyTicket("SUBJECT_DROP", `${surveyId}:${mathPairing.id}`, "sam-user"),
  );
  await resolveStudentReview(
    db,
    "head-user",
    drop.reviewId,
    true,
    await readyTicket("APPROVE", drop.reviewId, "head-user"),
  );
  return { mathPairing, reviewId: drop.reviewId };
}

beforeEach(async () => {
  await seedBaseFixture();
});

afterAll(async () => {
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

describe("Issue #1219 PostgreSQL integration verification", () => {
  it("Item 1: blocks recallStudentRequest after approved SUBJECT_DROP (0 active pairings) and requires whole-period withdrawal", async () => {
    const { survey, tuteePolicy } = await seedBaseFixture();
    await assignAndDropMath(survey.id);

    // 0 active pairings remain (Choice 1 dropped, Choice 2 unassigned), yet Recall MUST fail.
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "tutee-sam" } }),
    ).toBe(0);
    await expect(
      recallStudentRequest(
        db,
        "sam-user",
        survey.id,
        await readyTicket("RECALL", survey.id, "sam-user"),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Student MUST be able to submit whole-period withdrawal (no dead-end) and approval creates quarter block.
    const abort = await applyStudentAbort(
      db,
      "sam-user",
      survey.id,
      "Leaving tutoring this quarter",
      await readyTicket("ABORT", survey.id, "sam-user"),
    );
    await resolveStudentReview(
      db,
      "head-user",
      abort.reviewId,
      true,
      await readyTicket("APPROVE", abort.reviewId, "head-user"),
    );

    expect(
      await db.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } }),
    ).toMatchObject({ state: "ABORTED" });
    expect(
      await db.studentQuarterBlock.count({
        where: { intakeTermId: survey.intakeTermId },
      }),
    ).toBeGreaterThan(0);

    // Fresh signup in the same quarter is blocked with FORBIDDEN.
    await expect(
      submitSurvey(db, {
        englishName: "Sam Tutee",
        email: "sam@example.test",
        preferredContact: "WeChat: sam",
        gradeLevel: "10",
        firstChoiceId: "subj-math",
        secondChoiceId: undefined,
        slotIds: ["slot-mon"],
        signatureName: "Sam Tutee",
        agreed: true,
        policyRevision: tuteePolicy.revision,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("Item 2: prevents clearing secondChoiceId to leave 0 active non-dropped subjects via editStudentSignupAnswers", async () => {
    const { survey } = await seedBaseFixture();
    const { reviewId } = await assignAndDropMath(survey.id);

    const baseAnswers = {
      englishName: "Sam Tutee",
      preferredContact: "WeChat: sam",
      gradeLevel: "10",
      firstChoiceId: "subj-math",
      secondChoiceId: undefined,
      slotIds: ["slot-mon", "slot-wed"],
    };

    // During cooldown: clearing Econ while Math is dropped -> rejected
    await expect(
      editStudentSignupAnswers(db, "sam-user", {
        id: survey.id,
        expectedVersion: 1,
        clientKey: randomUUID(),
        answers: baseAnswers,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Even after cooldown elapses: keeping dropped Math unchanged and clearing Econ -> still rejected!
    await db.studentRequestReview.update({
      where: { id: reviewId },
      data: { reopenEligibleAt: new Date(Date.now() - 60_000) },
    });
    await expect(
      editStudentSignupAnswers(db, "sam-user", {
        id: survey.id,
        expectedVersion: 1,
        clientKey: randomUUID(),
        answers: baseAnswers,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // After cooldown: replacing dropped Math with Physics and clearing Econ leaves 1 active subject -> succeeds & resets priority!
    const edited = await editStudentSignupAnswers(db, "sam-user", {
      id: survey.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      answers: { ...baseAnswers, firstChoiceId: "subj-phys" },
    });
    expect(edited.ok).toBe(true);
    const updatedReview = await db.studentRequestReview.findUniqueOrThrow({
      where: { id: reviewId },
    });
    const updatedSurvey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: survey.id },
    });
    expect(updatedReview.reopenedAt).toBeInstanceOf(Date);
    expect(updatedSurvey.priorityAt).toBeInstanceOf(Date);
  });

  it("Item 3: all 5 non-workflow admin & continuation assignment routes reject an actively dropped subject while permitting non-dropped subjects", async () => {
    const { survey, term, headUser } = await seedBaseFixture();
    await assignAndDropMath(survey.id);
    const caller = makeAdminCaller(headUser);

    // 1. admin.createPairing for dropped Math -> PRECONDITION_FAILED
    await expect(
      caller.admin.createPairing({
        tutorId: "tutor-math",
        timeSlotId: "slot-mon",
        subject: "Math",
        subjectId: "subj-math",
        roomMode: "NONE",
        tuteeIds: ["tutee-sam"],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 2. admin.updatePairing adding Sam to a Math pairing -> PRECONDITION_FAILED
    const existingMathPairing = await db.pairing.create({
      data: {
        tutorId: "tutor-math",
        termId: term.id,
        subject: "Math",
        timeSlotId: "slot-mon",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        roomMode: "NONE",
        scheduleConfirmed: true,
      },
    });
    await expect(
      caller.admin.updatePairing({
        id: existingMathPairing.id,
        tutorId: "tutor-math",
        timeSlotId: "slot-mon",
        subject: "Math",
        subjectId: "subj-math",
        roomMode: "NONE",
        tuteeIds: ["tutee-sam"],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 3. admin.assignTuteeToTutor for dropped Math -> PRECONDITION_FAILED
    await expect(
      caller.admin.assignTuteeToTutor({
        tuteeId: "tutee-sam",
        tutorId: "tutor-math",
        termId: term.id,
        subject: "Math",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 4. admin.assignSignup for dropped Math -> PRECONDITION_FAILED
    const tuteeRow = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-sam" },
      select: { updatedAt: true },
    });
    await expect(
      caller.admin.assignSignup({
        tuteeId: "tutee-sam",
        expectedUpdatedAt: tuteeRow.updatedAt,
        assignments: [
          { subject: "Math", subjectId: "subj-math", tutorId: "tutor-math" },
        ],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 5. attemptContinuationAssignment for dropped Math (Q1 -> Q2 continuation) -> UNASSIGNED / PARTICIPATION_UNAVAILABLE
    await db.term.update({ where: { id: term.id }, data: { active: false } });
    const termQ2 = await db.term.create({
      data: {
        id: "term-q2",
        name: "26-27 Q2",
        schoolYear: "26-27",
        quarter: "Q2",
        active: true,
      },
    });
    // Move Sam's survey and tutee into Q2 as an open survey with Math actively dropped
    await db.studentSurvey.update({
      where: { id: survey.id },
      data: { intakeTermId: termQ2.id },
    });
    await db.tutee.update({
      where: { id: "tutee-sam" },
      data: { intakeTermId: termQ2.id },
    });
    const priorQ1Pairing = await db.pairing.create({
      data: {
        id: "pair-q1-math",
        tutorId: "tutor-math",
        termId: term.id,
        subject: "Math",
        timeSlotId: "slot-mon",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        roomMode: "NONE",
        scheduleConfirmed: true,
        tutees: { create: { tuteeId: "tutee-sam" } },
      },
    });
    const contRes = await db.$transaction((tx) =>
      attemptContinuationAssignment(tx, {
        surveyId: survey.id,
        tuteeId: "tutee-sam",
        sourcePairingId: priorQ1Pairing.id,
        sourceTuteeId: "tutee-sam",
        targetTermId: termQ2.id,
        now: new Date(),
      }),
    );
    expect(contRes).toMatchObject({
      state: "UNASSIGNED",
      reason: "PARTICIPATION_UNAVAILABLE",
      targetPairingId: null,
    });

    // Assigning the NON-dropped subject (Econ) still succeeds!
    const econPairing = await caller.admin.createPairing({
      tutorId: "tutor-econ",
      timeSlotId: "slot-wed",
      subject: "Econ",
      subjectId: "subj-econ",
      roomMode: "NONE",
      tuteeIds: ["tutee-sam"],
    });
    expect(econPairing.subject).toBe("Econ");
  });

  it("Item 4: notifyRequest fails closed without pairingId; pairing succession delivers decline notice to successor tutor and cancels predecessor SCHEDULE_CONFLICT on approve", async () => {
    const { survey, term } = await seedBaseFixture();
    // Assign both Math and Econ
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-math",
      "tutor-math",
    );
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-econ",
      "tutor-econ",
    );
    const oldMathPairing = await db.pairing.findFirstOrThrow({
      where: { subject: "Math", tutorId: "tutor-math" },
    });

    // 4a. Fail-closed notifyRequest when pairingId is null: ZERO tutors notified
    await db.notification.deleteMany();
    const freshSurvey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: survey.id },
    });
    await db.$transaction((tx) =>
      notifyRequest(tx, freshSurvey, "student_subject_drop_pending", undefined, null),
    );
    const failClosedRecipients = (
      await db.notification.findMany({ select: { userId: true } })
    )
      .map((n) => n.userId)
      .sort();
    expect(failClosedRecipients).toEqual(["head-user", "sam-user"]);
    expect(failClosedRecipients).not.toContain("tutor-math-user");
    expect(failClosedRecipients).not.toContain("tutor-econ-user");

    // 4b. Submit SUBJECT_DROP on oldMathPairing, then supersede oldMathPairing -> newMathPairing (Carol)
    const dropDecline = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      oldMathPairing.id,
      "Drop before succession",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${oldMathPairing.id}`, "sam-user"),
    );
    const newMathPairing = await db.pairing.create({
      data: {
        id: "pair-math-successor",
        tutorId: "tutor-math-2",
        termId: term.id,
        subject: "Math",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        scheduleConfirmed: false,
        tutees: { create: { tuteeId: "tutee-sam" } },
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: oldMathPairing.id,
        targetPairingId: newMathPairing.id,
        receiptId: "receipt-succ-1",
        effectiveAt: new Date(),
      },
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: survey.id,
        pairingId: newMathPairing.id,
        tuteeId: "tutee-sam",
        sourceTuteeId: "tutee-sam",
      },
    });

    // Decline the drop -> MUST notify successor tutor Carol (tutor-math-2-user), NOT Bob Econ!
    await db.notification.deleteMany();
    await resolveStudentReview(
      db,
      "head-user",
      dropDecline.reviewId,
      false,
      await readyTicket("DENY", dropDecline.reviewId, "head-user"),
    );
    const declineRecipients = (
      await db.notification.findMany({ select: { userId: true } })
    )
      .map((n) => n.userId)
      .sort();
    expect(declineRecipients).toEqual([
      "head-user",
      "sam-user",
      "tutor-math-2-user",
    ]);
    expect(declineRecipients).not.toContain("tutor-econ-user");

    // 4c. Pending SCHEDULE_CONFLICT attached to predecessor oldMathPairing MUST be cancelled when SUBJECT_DROP on successor is approved!
    const preConflict = await db.studentRequestReview.create({
      data: {
        surveyId: survey.id,
        kind: "SCHEDULE_CONFLICT",
        pairingId: oldMathPairing.id,
        requestedByUserId: "tutor-math-user",
        reason: "Predecessor conflict",
        state: "PENDING",
      },
    });
    const dropApprove = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      newMathPairing.id,
      "Drop after succession",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${newMathPairing.id}`, "sam-user"),
    );
    await resolveStudentReview(
      db,
      "head-user",
      dropApprove.reviewId,
      true,
      await readyTicket("APPROVE", dropApprove.reviewId, "head-user"),
    );
    expect(
      await db.studentRequestReview.findUniqueOrThrow({
        where: { id: preConflict.id },
      }),
    ).toMatchObject({ state: "DENIED" });
  });

  it("Item 5: blocks simultaneous pending drops on both subjects and cancels pending SUBJECT_DROP across unassign, management edit, SCHEDULE_CONFLICT approve, and continuation release", async () => {
    const { survey, term } = await seedBaseFixture();
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-math",
      "tutor-math",
    );
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-econ",
      "tutor-econ",
    );
    const mathPairing = await db.pairing.findFirstOrThrow({
      where: { subject: "Math", tutees: { some: { tuteeId: "tutee-sam" } } },
    });
    const econPairing = await db.pairing.findFirstOrThrow({
      where: { subject: "Econ", tutees: { some: { tuteeId: "tutee-sam" } } },
    });

    // 5a. Simultaneous pending drops on both subjects blocked
    const drop1 = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      mathPairing.id,
      "Drop Math",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${mathPairing.id}`, "sam-user"),
    );
    await expect(
      applySubjectDrop(
        db,
        "sam-user",
        survey.id,
        econPairing.id,
        "Drop Econ too",
        await readyTicket("SUBJECT_DROP", `${survey.id}:${econPairing.id}`, "sam-user"),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 5b. unassignStudentSignup cancels pending SUBJECT_DROP on Math
    await unassignStudentSignup(db, "head-user", {
      id: survey.id,
      pairingId: mathPairing.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      signedTicket: await readyTicket(
        "SIGNUP_UNASSIGN",
        `${survey.id}:${mathPairing.id}`,
        "head-user",
      ),
    });
    expect(
      await db.studentRequestReview.findUniqueOrThrow({ where: { id: drop1.reviewId } }),
    ).toMatchObject({ state: "DENIED" });

    // 5c. Management subject removal in editStudentSignupAnswers cancels pending SUBJECT_DROP on Econ
    const drop2 = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      econPairing.id,
      "Drop Econ",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${econPairing.id}`, "sam-user"),
    );
    await editStudentSignupAnswers(
      db,
      "head-user",
      {
        id: survey.id,
        expectedVersion: 2,
        clientKey: randomUUID(),
        answers: {
          englishName: "Sam Tutee",
          preferredContact: "WeChat: sam",
          gradeLevel: "10",
          firstChoiceId: "subj-math",
          secondChoiceId: "subj-phys",
          slotIds: ["slot-mon", "slot-wed"],
        },
      },
      {
        signedTicket: await readyTicket("SIGNUP_EDIT", survey.id, "head-user"),
        releaseChangedAssignments: true,
        reason: "Replace Econ with Physics",
      },
      consumeStudentAction,
    );
    expect(
      await db.studentRequestReview.findUniqueOrThrow({ where: { id: drop2.reviewId } }),
    ).toMatchObject({ state: "DENIED" });

    // 5d. SCHEDULE_CONFLICT approval cancels pending SUBJECT_DROP on Math
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-math",
      "tutor-math",
    );
    const mathPairing2 = await db.pairing.findFirstOrThrow({
      where: {
        subject: "Math",
        tutees: { some: { tuteeId: "tutee-sam" } },
      },
      orderBy: { createdAt: "desc" },
    });
    const drop3 = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      mathPairing2.id,
      "Drop Math again",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${mathPairing2.id}`, "sam-user"),
    );
    await applyScheduleRejection(
      db,
      "tutor-math-user",
      "tutor-math",
      "tutee-sam",
      mathPairing2.id,
      "Schedule mismatch",
      await readyTicket("SCHEDULE", `${mathPairing2.id}:tutee-sam`, "tutor-math-user"),
    );
    const schedReview = await db.studentRequestReview.findFirstOrThrow({
      where: { surveyId: survey.id, kind: "SCHEDULE_CONFLICT", state: "PENDING" },
    });
    await resolveStudentReview(
      db,
      "head-user",
      schedReview.id,
      true,
      await readyTicket("APPROVE", schedReview.id, "head-user"),
    );
    expect(
      await db.studentRequestReview.findUniqueOrThrow({ where: { id: drop3.reviewId } }),
    ).toMatchObject({ state: "DENIED" });

    // 5e. reconcileTutorContinuations release cancels pending SUBJECT_DROP on the continued pairing
    await assignStudentRequest(
      db,
      survey.id,
      "head-user",
      await readyTicket("ASSIGN", survey.id, "head-user"),
      "subj-math",
      "tutor-math",
    );
    const mathPairing3 = await db.pairing.findFirstOrThrow({
      where: {
        subject: "Math",
        tutees: { some: { tuteeId: "tutee-sam" } },
      },
      orderBy: { createdAt: "desc" },
    });
    await db.pairing.update({
      where: { id: mathPairing3.id },
      data: { scheduleConfirmed: true, timeSlotId: "slot-mon" },
    });
    const drop4 = await applySubjectDrop(
      db,
      "sam-user",
      survey.id,
      mathPairing3.id,
      "Drop continued Math",
      await readyTicket("SUBJECT_DROP", `${survey.id}:${mathPairing3.id}`, "sam-user"),
    );
    await db.studentContinuationAssignment.create({
      data: {
        surveyId: survey.id,
        tuteeId: "tutee-sam",
        sourcePairingId: mathPairing.id,
        sourceTuteeId: "tutee-sam",
        targetTermId: term.id,
        tutorId: "tutor-math",
        targetPairingId: mathPairing3.id,
        status: "ASSIGNED",
        assignedAt: new Date(),
        snapshot: {
          tutorId: "tutor-math",
          subject: "Math",
          sourceGroupId: null,
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          timeSlotId: "slot-mon",
        },
      },
    });
    // Remove tutor availability so reconcileTutorContinuations releases the assignment
    await db.tutorAvailability.deleteMany({ where: { tutorId: "tutor-math" } });
    await db.$transaction((tx) => reconcileTutorContinuations(tx, "tutor-math"));
    expect(
      await db.studentRequestReview.findUniqueOrThrow({ where: { id: drop4.reviewId } }),
    ).toMatchObject({ state: "DENIED" });
  });

  it("Item 6: eliminates reopenDroppedSubject existence oracle, restores priorityAt & reopenedAt via checkpoint without split-brain, and sorts Activity intakeRows by priorityAt", async () => {
    const { survey, headUser, term, tuteePolicy } = await seedBaseFixture();

    // 6a. Nonexistent ID and foreign ID BOTH throw FORBIDDEN (never P2025) and create ZERO checkpoints
    const fakeId = "nonexistent-survey-id-999";
    await expect(
      reopenDroppedSubject(
        db,
        "sam-user",
        fakeId,
        "fake-rev",
        await readyTicket("SUBJECT_REOPEN", `${fakeId}:fake-rev`, "sam-user"),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      reopenDroppedSubject(
        db,
        "other-user",
        survey.id,
        "fake-rev",
        await readyTicket("SUBJECT_REOPEN", `${survey.id}:fake-rev`, "other-user"),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await db.recoveryCheckpoint.count({ where: { sourceId: fakeId } }),
    ).toBe(0);

    // 6b. Drop Math, pass cooldown, capture checkpoint, reopenDroppedSubject, then restore checkpoint -> reverts BOTH priorityAt and reopenedAt!
    const { reviewId } = await assignAndDropMath(survey.id);
    await db.studentRequestReview.update({
      where: { id: reviewId },
      data: { reopenEligibleAt: new Date(Date.now() - 60_000) },
    });

    const reopenRes = await reopenDroppedSubject(
      db,
      "sam-user",
      survey.id,
      reviewId,
      await readyTicket("SUBJECT_REOPEN", `${survey.id}:${reviewId}`, "sam-user"),
    );
    expect(reopenRes.ok).toBe(true);
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } }))
        .priorityAt,
    ).not.toBeNull();
    expect(
      (await db.studentRequestReview.findUniqueOrThrow({ where: { id: reviewId } }))
        .reopenedAt,
    ).not.toBeNull();

    // Inspect and apply the automatic checkpoint created by reopenDroppedSubject
    const checkpoint = await db.recoveryCheckpoint.findFirstOrThrow({
      where: { adapter: "STUDENT_WORKFLOW", sourceId: survey.id },
      orderBy: { createdAt: "desc" },
    });
    const plan = await inspectRecoveryCheckpoint(db, {
      checkpointId: checkpoint.id,
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.websiteEligible).toBe(true);

    await applyRecoveryCheckpoint(
      db,
      {
        checkpointId: checkpoint.id,
        expectedFingerprint: plan.fingerprint,
        clientKey: randomUUID(),
        reason: "Revert accidental reopen",
      },
      headUser,
    );
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } }))
        .priorityAt,
    ).toBeNull();
    expect(
      (await db.studentRequestReview.findUniqueOrThrow({ where: { id: reviewId } }))
        .reopenedAt,
    ).toBeNull();

    // 6c. inspect includes dropped.subjectIds even if the dropped subject is later deactivated
    const droppedCp = await captureRecoveryCheckpoint(
      db,
      { adapter: "STUDENT_WORKFLOW", sourceId: survey.id },
      headUser,
    );
    await db.subject.update({
      where: { id: "subj-math" },
      data: { active: false },
    });
    const droppedPlan = await inspectRecoveryCheckpoint(db, {
      checkpointId: droppedCp.checkpointId,
    });
    expect(droppedPlan.blockers).toEqual([]);
    await db.subject.update({
      where: { id: "subj-math" },
      data: { active: true },
    });

    // 6d. Activity intakeRows sort by effective priorityAt (reset priority sorts AFTER a later-submitted survey!)
    const earlierSubmitted = new Date("2026-09-01T10:00:00.000Z");
    const middleSubmitted = new Date("2026-09-05T10:00:00.000Z");
    const resetPriority = new Date("2026-09-20T10:00:00.000Z");
    await db.studentSurvey.update({
      where: { id: survey.id },
      data: { submittedAt: earlierSubmitted, priorityAt: resetPriority },
    });
    const otherPayload = {
      englishName: "Other Tutee",
      email: "other@example.test",
      preferredContact: "WeChat: other",
      gradeLevel: "11",
      firstChoiceId: "subj-math",
      slotIds: ["slot-mon"],
      signatureName: "Other Tutee",
      agreed: true as const,
      policyRevision: tuteePolicy.revision,
    };
    await db.studentSurvey.create({
      data: {
        id: "survey-other",
        email: "other@example.test",
        intakeTermId: term.id,
        tuteeId: "tutee-other",
        state: "OPEN",
        submittedAt: middleSubmitted,
        confirmedAt: middleSubmitted,
        priorityAt: null,
        payload: otherPayload,
        currentPayload: otherPayload,
        currentVersion: 1,
        policyRevision: tuteePolicy.revision,
        policySnapshot: tuteePolicy.documents,
        tokenHash: `hash-other-${randomUUID()}`,
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    });
    const pendingSummary = await getPendingSignupSummary(db, {
      includeIntakeRows: true,
    });
    expect(pendingSummary.matching.map((r) => r.id)).toEqual([
      "survey-other",
      survey.id,
    ]);
    const caller = makeAdminCaller(headUser);
    const activity = await caller.admin.activitySummary();
    expect(activity.intakeRows.map((r) => r.id)).toEqual([
      "survey-other",
      survey.id,
    ]);
  });

  it("Item 7: typed Quarter enum SQL uses index, batchStudentScheduleRequestSources matches authorization/superseded parity, and 12 subsumed indexes are dropped", async () => {
    const { survey, term } = await seedBaseFixture();

    // 7a. service-hours-summary typed Quarter[] SQL executes cleanly and uses Session_schoolYear_quarter_idx
    const pMath = await db.pairing.create({
      data: {
        id: "pair-sh-math",
        tutorId: "tutor-math",
        termId: term.id,
        subject: "Math",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        tutees: { create: { tuteeId: "tutee-sam" } },
      },
    });
    await db.session.create({
      data: {
        id: "sess-1",
        date: NOW_PAST,
        startMin: 930,
        endMin: 990,
        durationMin: 60,
        shFactor: 1,
        shCount: 1,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        pairingId: pMath.id,
        tutorId: "tutor-math",
        tutees: {
          create: { tuteeId: "tutee-sam", status: "PRESENT" },
        },
      },
    });
    const scope = { schoolYear: "26-27", quarter: { in: ["Q1", "Q2"] as ("Q1" | "Q2")[] } };
    const sqlAgg = await aggregateSessionBlocksSql(db, scope);
    expect(sqlAgg.sessionSummary.get("tutor-math")).toEqual({
      sessions: 1,
      earned: 1,
    });
    expect(sqlAgg.attendanceCounts.get("PRESENT")).toBe(1);
    expect(sqlAgg.servedCount).toBe(1);

    const summary = await serviceHoursSummary(db, scope);
    expect(summary.totals.sessions).toBe(1);
    expect(summary.totals.earned).toBe(1);
    expect(summary.totals.present).toBe(1);

    // EXPLAIN with enable_seqscan = off proves Postgres can use Session_schoolYear_quarter_idx (no quarter::text cast)
    const explainJson = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      return tx.$queryRaw<{ "QUERY PLAN": unknown }[]>(Prisma.sql`
        EXPLAIN (FORMAT JSON)
        SELECT s."tutorId", COUNT(*)::int
        FROM "Session" s
        WHERE s."schoolYear" = ${"26-27"} AND s.quarter = ANY(${["Q1", "Q2"]}::"Quarter"[])
        GROUP BY s."tutorId"
      `);
    });
    const planText = JSON.stringify(explainJson);
    expect(planText).toContain("Session_schoolYear_quarter_idx");
    expect(planText).toContain("quarter = ANY");
    expect(planText).not.toContain("(quarter)::text");

    // 7b. batchStudentScheduleRequestSources parity with studentScheduleRequestSources
    const single = await studentScheduleRequestSources(
      db,
      "tutor-math",
      "tutee-sam",
      pMath.id,
    );
    const batched = await batchStudentScheduleRequestSources(db, "tutor-math", [
      { pairingId: pMath.id, tuteeId: "tutee-sam", termId: term.id },
    ]);
    expect(batched.get(`${pMath.id}:tutee-sam`)).toEqual(single);

    // Foreign tutorId -> BOTH throw FORBIDDEN
    await expect(
      studentScheduleRequestSources(db, "tutor-econ", "tutee-sam", pMath.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      batchStudentScheduleRequestSources(db, "tutor-econ", [
        { pairingId: pMath.id, tuteeId: "tutee-sam", termId: term.id },
      ]),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // INACTIVE tutee -> BOTH throw FORBIDDEN
    await db.tutee.update({
      where: { id: "tutee-sam" },
      data: { status: "INACTIVE" },
    });
    await expect(
      studentScheduleRequestSources(db, "tutor-math", "tutee-sam", pMath.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      batchStudentScheduleRequestSources(db, "tutor-math", [
        { pairingId: pMath.id, tuteeId: "tutee-sam", termId: term.id },
      ]),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.tutee.update({
      where: { id: "tutee-sam" },
      data: { status: "ACTIVE" },
    });

    // Superseded pairing -> BOTH throw FORBIDDEN (no silent `{ sources: [], legacy: false }`)
    const pMathNext = await db.pairing.create({
      data: {
        id: "pair-sh-math-next",
        tutorId: "tutor-math",
        termId: term.id,
        subject: "Math",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: pMath.id,
        targetPairingId: pMathNext.id,
        receiptId: "receipt-batch-1",
        effectiveAt: new Date(),
      },
    });
    await expect(
      studentScheduleRequestSources(db, "tutor-math", "tutee-sam", pMath.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      batchStudentScheduleRequestSources(db, "tutor-math", [
        { pairingId: pMath.id, tuteeId: "tutee-sam", termId: term.id },
      ]),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 7c. Verify all 12 subsumed single-column indexes are absent and their subsuming composites exist
    const indexes = await db.$queryRaw<{ indexname: string }[]>`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `;
    const indexNames = new Set(indexes.map((row) => row.indexname));
    const droppedIndexes = [
      "TutorStatusRequest_state_idx",
      "RegistrationCode_usedAt_idx",
      "TuteeRemovalRequest_state_idx",
      "Pairing_termId_idx",
      "Session_actualRoomId_idx",
      "Patrol_crewUserId_idx",
      "Patrol_termId_idx",
      "SessionFlag_state_idx",
      "SessionTutee_tuteeId_idx",
      "TutorApplication_status_idx",
      "DisciplinaryCard_tuteeId_idx",
      "DisciplinaryCard_reviewStatus_idx",
    ];
    for (const idx of droppedIndexes) {
      expect(indexNames.has(idx)).toBe(false);
    }
    const subsumingComposites = [
      "TutorStatusRequest_state_createdAt_idx",
      "RegistrationCode_usedAt_expiresAt_idx",
      "TuteeRemovalRequest_state_resolvedAt_idx",
      "Pairing_termId_tutorId_idx",
      "Session_actualRoomId_date_idx",
      "Patrol_crewUserId_creditAwardedAt_idx",
      "Patrol_termId_crewUserId_idx",
      "SessionFlag_state_createdAt_idx",
      "SessionTutee_tuteeId_status_idx",
      "TutorApplication_status_invalidatedAt_createdAt_idx",
      "DisciplinaryCard_tuteeId_createdAt_id_idx",
      "DisciplinaryCard_reviewStatus_createdAt_idx",
    ];
    for (const idx of subsumingComposites) {
      expect(indexNames.has(idx)).toBe(true);
    }
    expect(survey.id).toBe("survey-sam");
  });

  it("headEditSignup stamps reopenedAt without resetting priorityAt when replacing a dropped subject so switching back never re-locks it (#1013)", async () => {
    const { survey } = await seedBaseFixture();
    const { reviewId } = await assignAndDropMath(survey.id);
    const originalPriorityAt = new Date("2026-09-01T00:00:00.000Z");
    await db.studentSurvey.update({
      where: { id: survey.id },
      data: { priorityAt: originalPriorityAt },
    });

    // Management replaces dropped Math with Physics even while inside cooldown.
    await editStudentSignupAnswers(
      db,
      "head-user",
      {
        id: survey.id,
        expectedVersion: 1,
        clientKey: randomUUID(),
        answers: {
          englishName: "Sam Tutee",
          preferredContact: "WeChat: sam",
          gradeLevel: "10",
          firstChoiceId: "subj-phys",
          secondChoiceId: "subj-econ",
          slotIds: ["slot-mon", "slot-wed"],
        },
      },
      {
        signedTicket: await readyTicket("SIGNUP_EDIT", survey.id, "head-user"),
        releaseChangedAssignments: true,
        reason: "Replace dropped Math with Physics",
      },
      consumeStudentAction,
    );

    const closedDrop = await db.studentRequestReview.findUniqueOrThrow({
      where: { id: reviewId },
    });
    expect(closedDrop.reopenedAt).toBeInstanceOf(Date);
    const updatedSurvey = await db.studentSurvey.findUniqueOrThrow({
      where: { id: survey.id },
    });
    expect(updatedSurvey.priorityAt).toEqual(originalPriorityAt);

    // Switching back to Math later must not silently re-lock Math from the old APPROVED drop.
    await editStudentSignupAnswers(
      db,
      "sam-user",
      {
        id: survey.id,
        expectedVersion: 2,
        clientKey: randomUUID(),
        answers: {
          englishName: "Sam Tutee",
          preferredContact: "WeChat: sam",
          gradeLevel: "10",
          firstChoiceId: "subj-math",
          secondChoiceId: "subj-econ",
          slotIds: ["slot-mon", "slot-wed"],
        },
      },
    );
    await expect(
      assignStudentRequest(
        db,
        survey.id,
        "head-user",
        await readyTicket("ASSIGN", survey.id, "head-user"),
        "subj-math",
        "tutor-math",
      ),
    ).resolves.toMatchObject({ ok: true });
  });
});
