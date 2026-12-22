import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { currentPolicy } from "./policy-acceptance";
import { surveyInput } from "./student-survey";
import {
  studentSignupAnswersInput,
  inspectOwnedStudentSignup,
  editOwnedStudentSignup,
} from "./student-signup-editor";
import {
  applyStudentAbort,
  applySubjectDrop,
  editStudentAvailability,
  prepareStudentAction,
  recallStudentRequest,
  reopenDroppedSubject,
} from "./student-workflow";
import { appealStudentSignup } from "./student-signup-appeals";
import {
  finalizeDueOptOuts,
  syncPunishmentRemoval,
} from "./discipline/removal";
import { auditActorScope } from "./db-scope";
import * as transactions from "./transactions";
import { resetTestDatabase } from "~/test/db-reset";

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  await db.term.create({
    data: {
      id: "signup-edit-term",
      name: "Synthetic intake",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      signupClosesAt: new Date(0),
    },
  });
  await db.subject.createMany({
    data: [
      { id: "math", name: "Mathematics" },
      { id: "science", name: "Science" },
      { id: "writing", name: "Writing" },
    ],
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: "monday",
        label: "Monday",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1020,
      },
      {
        id: "tuesday",
        label: "Tuesday",
        dayOfWeek: 2,
        startMin: 960,
        endMin: 1020,
      },
    ],
  });
  await db.policyDocument.create({
    data: {
      slug: "tutee-policy",
      locale: "en",
      title: "Synthetic policy",
      body: "Original policy evidence.",
    },
  });
});
afterAll(async () => {
  await db.$disconnect();
});

async function fixture() {
  const policy = await currentPolicy(db, "tutee-policy");
  const payload = surveyInput.parse({
    englishName: "Original Request Name",
    email: "owner@example.test",
    preferredContact: "Original contact",
    firstChoiceId: "math",
    secondChoiceId: "science",
    slotIds: ["monday", "tuesday"],
    signatureName: "Original Signature",
    agreed: true,
    policyRevision: policy.revision,
  });
  const tutee = await db.tutee.create({
    data: {
      englishName: "Canonical Owner",
      email: payload.email,
      preferredContact: payload.preferredContact,
      firstChoiceId: "math",
      secondChoiceId: "science",
      intakeTermId: "signup-edit-term",
      signupSource: "SELF_SERVICE",
      availabilities: { create: [{ slotId: "monday" }, { slotId: "tuesday" }] },
    },
  });
  const user = await db.user.create({
    data: {
      id: "owner",
      email: payload.email,
      name: "Canonical Owner",
      username: "canonicalowner",
      emailVerifiedAt: new Date(),
      studentId: tutee.id,
      tuteeMember: true,
      gradeLevel: 10,
      passwordHash: "Unchanged synthetic credential",
    },
  });
  await db.studentProfileOwnership.create({
    data: { tuteeId: tutee.id, userId: user.id },
  });
  await db.policyAcceptance.create({
    data: {
      userId: user.id,
      slug: "tutee-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Original Signature",
    },
  });
  const row = await db.studentSurvey.create({
    data: {
      id: "request",
      email: payload.email,
      intakeTermId: "signup-edit-term",
      payload,
      policyRevision: policy.revision,
      policySnapshot: policy.documents,
      tuteeId: tutee.id,
      confirmedAt: new Date(),
      tokenHash: "a".repeat(64),
      expiresAt: new Date(Date.now() + 86400000),
      submittedAt: new Date("2026-10-01T00:00:00Z"),
    },
  });
  return { user, tutee, row, payload };
}
const draft = (payload: unknown) => ({
  id: "request",
  expectedVersion: 0,
  clientKey: randomUUID(),
  answers: studentSignupAnswersInput.parse(payload),
});

it("saves after intake closes, retains original priority/evidence and leaves canonical identity/credentials untouched", async () => {
  const { user, tutee, row, payload } = await fixture();
  const input = draft({
    ...payload,
    englishName: "Corrected Request Name",
    preferredContact: "New contact",
    phone: "Synthetic phone",
    gradeLevel: "11",
    secondChoiceId: "",
    slotIds: ["tuesday"],
  });
  await expect(editOwnedStudentSignup(db, user.id, input)).resolves.toEqual({
    ok: true,
    version: 1,
  });
  const saved = await db.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  expect(saved).toMatchObject({
    payload: row.payload,
    policyRevision: row.policyRevision,
    policySnapshot: row.policySnapshot,
    submittedAt: row.submittedAt,
    currentVersion: 1,
  });
  expect(await db.user.findUnique({ where: { id: user.id } })).toEqual(user);
  expect(await db.tutee.findUnique({ where: { id: tutee.id } })).toMatchObject({
    englishName: "Canonical Owner",
    secondChoiceId: null,
    preferredContact: "New contact",
  });
  expect(await inspectOwnedStudentSignup(db, user.id, row.id)).toMatchObject({
    editable: true,
    version: 1,
    answers: { englishName: "Corrected Request Name" },
    originalSignature: "Original Signature",
  });
  expect(
    (await inspectOwnedStudentSignup(db, user.id, row.id)).answers
      .secondChoiceId,
  ).toBeUndefined();
});

it("tracks editedAt only when answers diverge from the original submission", async () => {
  const { user, row, payload } = await fixture();
  // Saving unchanged answers does not mark the request edited.
  await editOwnedStudentSignup(db, user.id, draft(payload));
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .editedAt,
  ).toBeNull();
  // Editing an answer stamps editedAt.
  await editOwnedStudentSignup(db, user.id, {
    ...draft({ ...payload, preferredContact: "Updated contact" }),
    expectedVersion: 1,
  });
  const firstEdit = (
    await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })
  ).editedAt;
  expect(firstEdit).toBeInstanceOf(Date);
  // Saving the same edited answers again preserves the original edit timestamp.
  await editOwnedStudentSignup(db, user.id, {
    ...draft({ ...payload, preferredContact: "Updated contact" }),
    expectedVersion: 2,
  });
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .editedAt,
  ).toEqual(firstEdit);
  // Reverting answers back to the original submission clears editedAt.
  await editOwnedStudentSignup(db, user.id, {
    ...draft(payload),
    expectedVersion: 3,
  });
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .editedAt,
  ).toBeNull();
});

it("preserves unsplit legacy name eligibility across consecutive contact-only saves", async () => {
  const { payload } = await fixture();
  const first = draft({
    ...payload,
    preferredContact: "First contact correction",
  });
  await editOwnedStudentSignup(db, "owner", first);
  const current = await inspectOwnedStudentSignup(db, "owner", "request");
  expect(current.answers.firstName).toBeUndefined();
  expect(current.answers.englishName).toBe(payload.englishName);
  await expect(
    editOwnedStudentSignup(db, "owner", {
      ...draft(payload),
      expectedVersion: 1,
      answers: {
        ...current.answers,
        preferredContact: "Second contact correction",
      },
    }),
  ).resolves.toMatchObject({ version: 2 });
});

it("rejects another account even when it knows the exact request id or shares submitted contact text", async () => {
  const { payload } = await fixture();
  await db.user.create({
    data: {
      id: "other",
      email: "other@example.test",
      name: "Other Owner",
      tuteeMember: true,
      emailVerifiedAt: new Date(),
    },
  });
  await expect(
    inspectOwnedStudentSignup(db, "other", "request"),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    editOwnedStudentSignup(db, "other", draft(payload)),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.studentSignupRevision.count()).toBe(0);
});

it("returns the exact lost-response receipt once and rejects changed-key reuse and a stale independent draft", async () => {
  const { payload } = await fixture();
  const input = draft({ ...payload, preferredContact: "First change" });
  await editOwnedStudentSignup(db, "owner", input);
  await expect(editOwnedStudentSignup(db, "owner", input)).resolves.toEqual({
    ok: true,
    version: 1,
  });
  await expect(
    editOwnedStudentSignup(db, "owner", {
      ...input,
      answers: { ...input.answers, preferredContact: "Changed retry" },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    editOwnedStudentSignup(db, "owner", draft(payload)),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.studentSignupRevision.count()).toBe(1);
});

it("keeps an invalid flag and its review version during an ordinary edit", async () => {
  const { payload } = await fixture();
  await db.studentSurvey.update({
    where: { id: "request" },
    data: {
      invalidatedAt: new Date(),
      invalidReason: "Staff-only note",
      invalidityVersion: 3,
    },
  });
  await editOwnedStudentSignup(
    db,
    "owner",
    draft({ ...payload, preferredContact: "Corrected contact" }),
  );
  expect(
    await db.studentSurvey.findUnique({ where: { id: "request" } }),
  ).toMatchObject({ invalidReason: "Staff-only note", invalidityVersion: 3 });
});

it("rejects terminal/historical and exactly overdue unverified edits under the request lock", async () => {
  const { payload } = await fixture();
  await db.studentSurvey.update({
    where: { id: "request" },
    data: { confirmedAt: null, verificationDueAt: new Date(0) },
  });
  expect(
    (await inspectOwnedStudentSignup(db, "owner", "request")).editable,
  ).toBe(false);
  await expect(
    editOwnedStudentSignup(db, "owner", draft(payload)),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await db.studentSurvey.update({
    where: { id: "request" },
    data: { confirmedAt: new Date(), verificationDueAt: null },
  });
  await db.term.update({
    where: { id: "signup-edit-term" },
    data: { active: false },
  });
  await expect(
    editOwnedStudentSignup(db, "owner", draft(payload)),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it("retains inactive assigned choices, permits other edits, rejects dropping them and fails closed on legacy unresolved labels", async () => {
  const { payload, tutee } = await fixture();
  const tutor = await db.tutor.create({
    data: { englishName: "Synthetic Tutor", status: "ACTIVE" },
  });
  await db.pairing.create({
    data: {
      id: "pair",
      tutorId: tutor.id,
      termId: "signup-edit-term",
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      tutees: { create: { tuteeId: tutee.id } },
    },
  });
  await db.subject.update({ where: { id: "math" }, data: { active: false } });
  // No execution map exists: the original request still owns this genuine legacy member.
  expect((await inspectOwnedStudentSignup(db, "owner", "request")).assignedSubjectIds).toEqual(["math"]);
  const input = draft({
    ...payload,
    preferredContact: "Changed contact",
    secondChoiceId: "writing",
  });
  await editOwnedStudentSignup(db, "owner", input);
  await expect(
    editOwnedStudentSignup(db, "owner", {
      ...draft(payload),
      expectedVersion: 1,
      answers: { ...input.answers, firstChoiceId: "science" },
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.pairing.update({
    where: { id: "pair" },
    data: { subject: "Unresolved legacy subject" },
  });
  expect(
    (await inspectOwnedStudentSignup(db, "owner", "request"))
      .assignmentsUnresolved,
  ).toBe(true);
  await expect(
    editOwnedStudentSignup(db, "owner", {
      ...input,
      clientKey: randomUUID(),
      expectedVersion: 1,
      answers: { ...input.answers, firstChoiceId: "science" },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT", message: "SIGNUP_ASSIGNMENT_UNKNOWN" });
  await expect(
    editOwnedStudentSignup(db, "owner", {
      ...input,
      clientKey: randomUUID(),
      expectedVersion: 1,
    }),
  ).resolves.toMatchObject({ version: 2 });
  expect(await db.pairingTutee.count()).toBe(1);
});

it("enforces at least 2 distinct active availability slots when editing a 2-subject request", async () => {
  const { user, payload } = await fixture();
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, slotIds: ["monday"] }),
    ),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message:
      "Choose at least as many available time slots as requested subjects.",
  });
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, slotIds: ["monday", "monday"] }),
    ),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message:
      "Choose at least as many available time slots as requested subjects.",
  });
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, secondChoiceId: "", slotIds: ["monday"] }),
    ),
  ).resolves.toEqual({ ok: true, version: 1 });
});

it("marks deactivated-level persisted subjects inactive, preserves assigned deactivated-level choices, and rejects newly selecting deactivated-level choices (#1287)", async () => {
  const { user, payload } = await fixture();
  const inactiveLevel = await db.subjectLevel.create({
    data: {
      id: "inactive-level",
      name: "Archived Tier",
      prefix: "Archived",
      rank: 5,
      active: false,
    },
  });
  await db.subject.update({
    where: { id: "math" },
    data: { levelId: inactiveLevel.id },
  });
  await db.subject.create({
    data: {
      id: "archived-physics",
      name: "Archived Physics",
      baseName: "Physics",
      levelId: inactiveLevel.id,
      active: true,
    },
  });

  const inspected = await inspectOwnedStudentSignup(db, user.id, "request");
  expect(
    inspected.persistedSubjects.find((s) => s.id === "math")?.active,
  ).toBe(false);
  expect(
    inspected.persistedSubjects.find((s) => s.id === "science")?.active,
  ).toBe(true);

  // Assign math so it is a retained/grandfathered subject on the request.
  const tutor = await db.tutor.create({
    data: { id: "tutor-1287", englishName: "Tutor 1287", status: "ACTIVE" },
  });
  const pairing = await db.pairing.create({
    data: {
      id: "pair-1287",
      tutorId: tutor.id,
      termId: "signup-edit-term",
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      tutees: { create: { tuteeId: user.studentId! } },
    },
  });
  await db.studentRequestExecutionAssignment.create({
    data: {
      surveyId: "request",
      pairingId: pairing.id,
      tuteeId: user.studentId!,
      sourceTuteeId: user.studentId!,
    },
  });

  // Keeping the assigned deactivated-level math choice while changing second choice to active writing succeeds.
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, firstChoiceId: "math", secondChoiceId: "writing" }),
    ),
  ).resolves.toMatchObject({ ok: true, version: 1 });

  // Newly selecting another deactivated-level subject (archived-physics) is rejected.
  await expect(
    editOwnedStudentSignup(db, user.id, {
      ...draft({
        ...payload,
        firstChoiceId: "math",
        secondChoiceId: "archived-physics",
      }),
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({
    code: "BAD_REQUEST",
    message: "Choose distinct active subjects and available time slots.",
  });
});

it("inspectOwnedStudentSignup returns identical FORBIDDEN error for nonexistent and foreign survey IDs while staff management still gets NOT_FOUND (#1458)", async () => {
  await fixture();
  await db.user.createMany({
    data: [
      {
        id: "other-student",
        email: "other-student@example.test",
        name: "Other Student",
        role: "STUDENT",
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: "head-staff",
        email: "head-staff@example.test",
        name: "Head Staff",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
    ],
  });

  const captureError = async (work: () => Promise<unknown>) => {
    try {
      await work();
      return null;
    } catch (error) {
      return error as { code?: unknown; message?: unknown };
    }
  };

  const nonexistent = await captureError(() =>
    inspectOwnedStudentSignup(db, "other-student", "survey-does-not-exist"),
  );
  const foreign = await captureError(() =>
    inspectOwnedStudentSignup(db, "other-student", "request"),
  );

  expect(nonexistent).toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
  expect(foreign).toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
  expect({ code: nonexistent?.code, message: nonexistent?.message }).toEqual({
    code: foreign?.code,
    message: foreign?.message,
  });

  await expect(
    inspectOwnedStudentSignup(db, "head-staff", "survey-does-not-exist", true),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("blocks INACTIVE removed tutees from mutating OPEN surveys across editSignup, editAvailability, reopenDroppedSubject, and applyAbort while keeping reinstatement and invalidity appeal intact (#1466)", async () => {
  const { user, tutee, row, payload } = await fixture();
  await db.user.createMany({
    data: [
      {
        id: "head-1466",
        email: "head-1466@example.test",
        name: "Head 1466",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
      {
        id: "foreign-1466",
        email: "foreign-1466@example.test",
        name: "Foreign 1466",
        role: "STUDENT",
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
    ],
  });
  const tutor = await db.tutor.create({
    data: { id: "tutor-1466", englishName: "Tutor 1466", status: "ACTIVE" },
  });
  const pairing = await db.pairing.create({
    data: {
      id: "pair-1466",
      tutorId: tutor.id,
      termId: "signup-edit-term",
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      tutees: { create: { tuteeId: tutee.id } },
    },
  });
  await db.tutee.update({ where: { id: tutee.id }, data: { status: "ACTIVE" } });
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { firstAssignedAt: new Date("2026-10-02T00:00:00Z") },
  });
  const dropReview = await db.studentRequestReview.create({
    data: {
      id: "drop-1466",
      surveyId: row.id,
      kind: "SUBJECT_DROP",
      state: "APPROVED",
      subjectId: "science",
      requestedByUserId: user.id,
      reason: "Dropped earlier",
      resolvedAt: new Date("2026-10-03T00:00:00Z"),
      reopenEligibleAt: new Date("2020-01-01T00:00:00Z"),
    },
  });

  // Trigger punishment removal via syncPunishmentRemoval (2 VALID RED cards):
  // Tutee.status becomes INACTIVE while StudentSurvey remains OPEN and User.tuteeMember remains true.
  await db.disciplinaryCard.createMany({
    data: [
      { id: "card-1466-1", tuteeId: tutee.id, color: "RED", reviewStatus: "VALID", reason: "Absence 1" },
      { id: "card-1466-2", tuteeId: tutee.id, color: "RED", reviewStatus: "VALID", reason: "Absence 2" },
    ],
  });
  await auditActorScope.run(
    { id: "head-1466", name: "Head 1466", role: "HEAD" },
    () => syncPunishmentRemoval(db, tutee.id),
  );
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).status,
  ).toBe("INACTIVE");
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).state,
  ).toBe("OPEN");

  // Read inspection reflects editable: false while keeping survey inspectable.
  expect(
    (await inspectOwnedStudentSignup(db, user.id, row.id)).editable,
  ).toBe(false);

  const readyTicket = async (
    action: "SUBJECT_REOPEN" | "SURVEY_ABORT",
    target: string,
  ) => {
    const t = await prepareStudentAction(db, user.id, action, target);
    await db.studentActionConfirmation.update({
      where: { id: t.id },
      data: { readyAt: new Date(0) },
    });
    return t.id;
  };
  const reopenTicket = await readyTicket(
    "SUBJECT_REOPEN",
    `${row.id}:${dropReview.id}`,
  );
  const abortTicket = await readyTicket("SURVEY_ABORT", row.id);

  // All four student mutation paths reject the INACTIVE tutee with PRECONDITION_FAILED.
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, preferredContact: "Attempt while removed" }),
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    editStudentAvailability(db, user.id, row.id, ["tuesday"], 0),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    reopenDroppedSubject(db, user.id, row.id, dropReview.id, reopenTicket),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    applyStudentAbort(db, user.id, row.id, "Leave while removed", abortTicket),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

  // Ownership MUST still run before INACTIVE checks so foreign callers always receive uniform FORBIDDEN.
  await expect(
    editOwnedStudentSignup(db, "foreign-1466", draft(payload)),
  ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
  await expect(
    editStudentAvailability(db, "foreign-1466", row.id, ["tuesday"], 0),
  ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
  await expect(
    reopenDroppedSubject(db, "foreign-1466", row.id, dropReview.id, reopenTicket),
  ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });
  await expect(
    applyStudentAbort(db, "foreign-1466", row.id, "Probe", abortTicket),
  ).rejects.toMatchObject({ code: "FORBIDDEN", message: "FORBIDDEN" });

  // Card-correction reinstatement via syncPunishmentRemoval stays intact and restores active participation.
  await db.disciplinaryCard.updateMany({
    where: { tuteeId: tutee.id },
    data: { reviewStatus: "INVALID" },
  });
  await auditActorScope.run(
    { id: "head-1466", name: "Head 1466", role: "HEAD" },
    () => syncPunishmentRemoval(db, tutee.id),
  );
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).status,
  ).toBe("ACTIVE");
  expect(
    await db.pairingTutee.count({
      where: { pairingId: pairing.id, tuteeId: tutee.id },
    }),
  ).toBe(1);

  // Flag the survey as invalid: reopenDroppedSubject MUST be rejected with PRECONDITION_FAILED,
  // while appealOwnedSignup remains usable even if the tutee is INACTIVE.
  await db.studentSurvey.update({
    where: { id: row.id },
    data: {
      invalidatedAt: new Date("2026-10-04T00:00:00Z"),
      invalidReason: "Flagged",
      invalidityVersion: 1,
    },
  });
  await expect(
    reopenDroppedSubject(db, user.id, row.id, dropReview.id, reopenTicket),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message:
      "This request is flagged as invalid. Clear its flag before processing it.",
  });
  expect(
    (await db.studentRequestReview.findUniqueOrThrow({ where: { id: dropReview.id } }))
      .reopenedAt,
  ).toBeNull();
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).priorityAt,
  ).toBeNull();
  expect(
    await db.notification.count({ where: { event: "student_subject_reopened" } }),
  ).toBe(0);

  // Invalidity appeal (appealOwnedSignup) stays intact even when tutee is INACTIVE.
  await db.tutee.update({ where: { id: tutee.id }, data: { status: "INACTIVE" } });
  expect(
    (await inspectOwnedStudentSignup(db, user.id, row.id)).canAppeal,
  ).toBe(true);
  await expect(
    appealStudentSignup(
      db,
      {
        id: row.id,
        expectedInvalidityVersion: 1,
        reason: "My signup was genuine",
        clientKey: randomUUID(),
      },
      user.id,
    ),
  ).resolves.toMatchObject({ ok: true });

  // After clearing the invalid flag and restoring ACTIVE status, reopen and edit succeed normally.
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { invalidatedAt: null, invalidReason: null },
  });
  await db.tutee.update({ where: { id: tutee.id }, data: { status: "ACTIVE" } });
  await expect(
    reopenDroppedSubject(db, user.id, row.id, dropReview.id, reopenTicket),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    editOwnedStudentSignup(
      db,
      user.id,
      draft({ ...payload, preferredContact: "Restored contact" }),
    ),
  ).resolves.toEqual({ ok: true, version: 1 });
});

it("blocks voluntary-opt-out INACTIVE tutees across all student mutations, honors ParticipantConsolidation live targets, and preserves strict canonical lock order without post-policy profile locks (#1466, #1465)", async () => {
  const { user, tutee, row, payload } = await fixture();
  const tutor = await db.tutor.create({
    data: { id: "tutor-optout", englishName: "Tutor OptOut", status: "ACTIVE" },
  });
  const pairing = await db.pairing.create({
    data: {
      id: "pair-optout",
      tutorId: tutor.id,
      termId: "signup-edit-term",
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      tutees: { create: { tuteeId: tutee.id } },
    },
  });
  await db.tutee.update({ where: { id: tutee.id }, data: { status: "ACTIVE" } });

  // 1. Strict canonical lock order on valid editOwnedStudentSignup:
  //    studentWorkflowCheckpointAdapter.lock(..., { prelockedProfiles: true }) must NOT re-acquire
  //    account-profile:* after policy:tutee-policy, and lockedOwnedSignup must NOT re-acquire
  //    policy:tutee-policy after course-catalogue.
  const lockedKeys: string[] = [];
  const origLock = transactions.lockEntity;
  const spy = vi
    .spyOn(transactions, "lockEntity")
    .mockImplementation(async (tx, key) => {
      lockedKeys.push(key);
      await origLock(tx, key);
    });
  try {
    await expect(
      editOwnedStudentSignup(
        db,
        user.id,
        draft({ ...payload, preferredContact: "Lock order check" }),
      ),
    ).resolves.toEqual({ ok: true, version: 1 });
  } finally {
    spy.mockRestore();
  }
  const idxPolicy = lockedKeys.indexOf("policy:tutee-policy");
  const idxCatalogue = lockedKeys.indexOf("course-catalogue");
  expect(idxPolicy).toBeGreaterThanOrEqual(0);
  expect(idxCatalogue).toBeGreaterThan(idxPolicy);
  expect(
    lockedKeys
      .slice(idxPolicy + 1)
      .some((k) => k.startsWith("account-profile:")),
  ).toBe(false);
  expect(
    lockedKeys.slice(idxCatalogue + 1).includes("policy:tutee-policy"),
  ).toBe(false);

  // 2. Voluntary opt-out via finalizeDueOptOuts sets Tutee INACTIVE while survey stays OPEN.
  await db.tuteeRemovalRequest.create({
    data: {
      id: "voluntary-optout-1466",
      tuteeId: tutee.id,
      kind: "VOLUNTARY",
      state: "PENDING",
      pairingId: pairing.id,
      requestedByTutorId: tutor.id,
      reason: "Opted out",
      eligibleAt: new Date(0),
    },
  });
  expect(await finalizeDueOptOuts(db)).toBe(1);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).status,
  ).toBe("INACTIVE");

  const readyTicket = async (
    action: "RECALL" | "SUBJECT_DROP",
    target: string,
  ) => {
    const t = await prepareStudentAction(db, user.id, action, target);
    await db.studentActionConfirmation.update({
      where: { id: t.id },
      data: { readyAt: new Date(0) },
    });
    return t.id;
  };
  await expect(
    editOwnedStudentSignup(db, user.id, {
      ...draft({ ...payload, preferredContact: "After voluntary opt-out" }),
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    recallStudentRequest(
      db,
      user.id,
      row.id,
      await readyTicket("RECALL", row.id),
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    applySubjectDrop(
      db,
      user.id,
      row.id,
      pairing.id,
      "Drop after opt-out",
      await readyTicket("SUBJECT_DROP", `${row.id}:${pairing.id}`),
    ),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

  // 3. ParticipantConsolidation: superseded INACTIVE source pointing to ACTIVE live target stays editable/allowed;
  //    once the live target becomes INACTIVE, edits and availability changes are blocked.
  const canonical = await db.tutee.create({
    data: {
      id: "tutee-canonical-1466",
      englishName: "Canonical Target",
      email: payload.email,
      preferredContact: payload.preferredContact,
      firstChoiceId: "math",
      secondChoiceId: "science",
      intakeTermId: "signup-edit-term",
      signupSource: "SELF_SERVICE",
      status: "ACTIVE",
    },
  });
  await db.participantConsolidation.create({
    data: {
      kind: "TUTEE",
      sourceId: tutee.id,
      targetId: canonical.id,
      receiptId: "consolidation-1466",
      effectiveAt: new Date(),
      active: true,
    },
  });
  expect(
    (await inspectOwnedStudentSignup(db, user.id, row.id)).editable,
  ).toBe(true);
  await expect(
    editOwnedStudentSignup(db, user.id, {
      ...draft({ ...payload, preferredContact: "Editable via active target" }),
      expectedVersion: 1,
    }),
  ).resolves.toEqual({ ok: true, version: 2 });

  await db.tutee.update({
    where: { id: canonical.id },
    data: { status: "INACTIVE" },
  });
  expect(
    (await inspectOwnedStudentSignup(db, user.id, row.id)).editable,
  ).toBe(false);
  await expect(
    editOwnedStudentSignup(db, user.id, {
      ...draft({ ...payload, preferredContact: "Blocked via inactive target" }),
      expectedVersion: 2,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    editStudentAvailability(db, user.id, row.id, ["monday", "tuesday"], 2),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});
