import { approveQualification } from "~/server/qualifications";
import { applyLegacyStudentWithdrawal } from "./legacy-student-withdrawal";
import { beforeEach, afterAll, describe, it, expect, vi } from "vitest";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { createHash, randomUUID } from "node:crypto";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn().mockResolvedValue(undefined) },
  isEmailDeliveryAvailable: () => true,
}));
vi.mock("~/server/rate-limit", () => ({ rateLimit: () => ({ ok: true }) }));
import { emailSender } from "~/server/email/sender";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  submitSurvey,
  confirmSurvey,
  inspectSurvey,
  pendingSurveys,
  resendSurvey,
  resendSurveyResult,
  surveyInput,
} from "./student-survey";
import { approvalScope } from "./db-scope";
import { verifyPassword } from "~/server/auth/password";
import { hashPasswordForTest } from "~/test/password-fixture";
import { createCallerFactory } from "~/server/api/trpc";
import { createCaller } from "~/server/api/root";
import { tuteeRouter } from "~/server/api/routers/tutee";
import { adminRouter } from "~/server/api/routers/admin";
import { resolveTutorLink } from "~/server/auth/tutor-link";
import { readStudentSignupRestriction } from "./student-intake-restriction";
import { ensureUserUsername } from "~/server/auth/username";
import {
  verifyAccountInvitation,
  redeemAccountInvitation,
} from "~/server/auth/account-invitations";
import {
  prepareStudentAction,
  consumeStudentAction,
  cancelStudentAction,
  actionNames,
  assignStudentRequest,
  editStudentAvailability,
  recallStudentRequest,
  applyStudentAbort,
  studentAbortReceipt as readStudentAbortReceipt,
  applyScheduleRejection,
  resolveStudentReview,
  acceptStudentPolicy,
  studentPolicyStatus,
  studentRequestRows,
} from "./student-workflow";
import { confirmationDelayMs } from "~/lib/confirmation-timing";
import {
  expireStudentRequests,
  VERIFICATION_WEEK_MS,
} from "./student-request-state";
import { studentWorkflowRouter } from "./api/routers/student-workflow";
import {
  captureRecoveryCheckpoint,
  inspectRecoveryCheckpoint,
} from "./recovery/checkpoint";

async function ready(
  action: Parameters<typeof prepareStudentAction>[2],
  target: string,
  userId = "manager",
) {
  const ticket = await prepareStudentAction(db, userId, action, target);
  await db.studentActionConfirmation.update({
    where: { id: ticket.id },
    data: { readyAt: new Date(0) },
  });
  return ticket.id;
}
async function assigned(verify = false) {
  await db.user.upsert({
    where: { id: "manager" },
    create: {
      id: "manager",
      email: "manager-assigned@example.test",
      role: "ADMIN",
      emailVerifiedAt: new Date(),
    },
    update: {},
  });
  await submitSurvey(db, input());
  if (verify) await confirmSurvey(db, lastToken(), password);
  const row = await db.studentSurvey.findFirstOrThrow();
  const tutor = await db.tutor.create({
    data: { englishName: "Tutor One", status: "ACTIVE" },
  });
  await db.$transaction((tx) =>
    approveQualification(tx, tutor.id, "survey-math", "manager"),
  );
  const tutorUser = await db.user.create({
    data: { email: "tutor@example.test", role: "TUTOR", tutorId: tutor.id },
  });
  const tutorPolicy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: tutorUser.id,
      slug: "tutor-policy",
      revision: tutorPolicy.revision,
      snapshot: tutorPolicy.documents,
      signature: "Tutor One",
    },
  });
  await assignStudentRequest(
    db,
    row.id,
    "manager",
    await ready("ASSIGN", row.id),
    "survey-math",
    tutor.id,
  );
  const survey = await db.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  const pairing = await db.pairing.findFirstOrThrow();
  return { row: survey, tutor, tutorUser, pairing };
}

async function assignedManual(signupSource: "STAFF" | "SELF_SERVICE" | "UNKNOWN") {
  // These are genuinely surveyless enrollment prerequisites. Never convert a
  // modern request by deleting its immutable execution authority or its survey.
  const student = await db.tutee.create({ data: { englishName: "Legacy Student One", email, signupSource, intakeTermId: "survey-term", firstChoiceId: "survey-math", status: "PENDING" } });
  const owner = await db.user.create({ data: { email, role: "STUDENT", studentId: student.id, tuteeMember: true, emailVerifiedAt: new Date(), passwordHash: hashPasswordForTest(password) } });
  await db.studentProfileOwnership.create({ data: { tuteeId: student.id, userId: owner.id } });
  const policy = await currentPolicy(db, "tutee-policy");
  await db.policyAcceptance.create({ data: { userId: owner.id, slug: "tutee-policy", revision: policy.revision, snapshot: policy.documents, signature: "Legacy Student One" } });
  const tutor = await db.tutor.create({ data: { englishName: "Legacy Tutor One", status: "ACTIVE" } });
  await db.user.create({ data: { email: "legacy-tutor@example.test", role: "TUTOR", tutorId: tutor.id } });
  await db.$transaction((tx) => approveQualification(tx, tutor.id, "survey-math", "manager"));
  const manager = createCallerFactory(adminRouter)({ db, headers: new Headers(), session: { user: { id: "manager" }, role: "ADMIN", tutorId: null, expires: "2099-01-01" } });
  await manager.assignTuteeToTutor({ tuteeId: student.id, tutorId: tutor.id, termId: "survey-term" });
  expect(await db.studentSurvey.count()).toBe(0);
  expect(await db.studentRequestExecutionAssignment.count()).toBe(0);
  return { row: { tuteeId: student.id }, owner };
}

// The mocked sender does not access `this`.
// eslint-disable-next-line @typescript-eslint/unbound-method
const send = vi.mocked(emailSender.send);
const email = "student@example.test";
const password = "StudentTestPassword42";
let revision: string;
const input = () =>
  surveyInput.parse({
    englishName: "Student One",
    email,
    preferredContact: email,
    firstChoiceId: "survey-math",
    slotIds: ["survey-slot"],
    signatureName: "Student One",
    agreed: true,
    policyRevision: revision,
  });
const lastToken = () => {
  const text = send.mock.calls.at(-1)?.[0].text ?? "";
  const token = /token=([a-f0-9]{64})/.exec(text)?.[1];
  if (!token) throw Error("No emailed verification token");
  return token;
};

beforeEach(async () => {
  // Shared guard permits task-owned isolated namespaces and rejects demo URLs
  // and connection-query overrides before any destructive fixture query.
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  send.mockReset().mockResolvedValue(undefined);
  await db.term.create({
    data: {
      id: "survey-term",
      name: "Survey Intake",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.subject.create({
    data: { id: "survey-math", name: "Mathematics", active: true },
  });
  await db.timeSlot.create({
    data: {
      id: "survey-slot",
      label: "After School",
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
      active: true,
    },
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Student Policy",
        body: "Attend on time and respect your tutor.",
      },
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Prepare sessions and record attendance accurately.",
      },
    ],
  });
  revision = (await currentPolicy(db, "tutee-policy")).revision;
});
afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    // Retired identity guards intentionally reject deletes; isolated fixture cleanup uses TRUNCATE.
    await db.$executeRawUnsafe('TRUNCATE "User" CASCADE');
  } finally {
    await db.$disconnect();
  }
});

describe("exact withdrawal submission receipts", () => {
  const reasonHash = (reason: string) =>
    createHash("sha256").update(reason.trim()).digest("hex");
  const studentAbortReceipt = (
    database: Parameters<typeof readStudentAbortReceipt>[0],
    userId: string,
    id: string,
    reason: string,
    ticket: string,
  ) =>
    readStudentAbortReceipt(database, userId, id, reasonHash(reason), ticket);
  async function attempt() {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    return {
      row,
      user,
      ticket: await ready("SURVEY_ABORT", row.id, user.id),
      reason: "Synthetic interrupted withdrawal",
    };
  }
  it("recovers a lost result and same-ticket retry without a second review or notification", async () => {
    const { row, user, ticket, reason } = await attempt();
    const accepted = await applyStudentAbort(
      db,
      user.id,
      row.id,
      `  ${reason}  `,
      ticket,
    );
    const notices = await db.notification.count();
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "ACCEPTED", reviewId: accepted.reviewId });
    expect(
      await applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).toEqual(accepted);
    expect(await db.studentRequestReview.findMany()).toEqual([
      expect.objectContaining({
        id: accepted.reviewId,
        reason,
        state: "PENDING",
      }),
    ]);
    expect(await db.notification.count()).toBe(notices);
    expect(await db.pairingTutee.count()).toBe(1);
    expect(await db.studentQuarterBlock.count()).toBe(0);
  });
  it("binds source, actor, ticket and reason instead of accepting another review", async () => {
    const { row, user, ticket, reason } = await attempt();
    await applyStudentAbort(db, user.id, row.id, reason, ticket);
    expect(
      await studentAbortReceipt(db, user.id, row.id, "Changed intent", ticket),
    ).toEqual({ status: "UNCONFIRMED", canRetire: false });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, "another-ticket"),
    ).toEqual({ status: "UNCONFIRMED", canRetire: false });
    const other = await db.user.create({
      data: {
        email: "unrelated-receipt@example.test",
        role: "STUDENT",
        tuteeMember: true,
      },
    });
    await expect(
      studentAbortReceipt(db, other.id, row.id, reason, ticket),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      studentAbortReceipt(db, user.id, "unrelated-request", reason, ticket),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      applyStudentAbort(db, user.id, row.id, "Changed intent", ticket),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const fresh = await ready("ABORT", row.id, user.id);
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, fresh),
    ).rejects.toThrow("already awaiting review");
    expect(await db.studentRequestReview.count()).toBe(1);
    expect(
      await db.studentActionConfirmation.findUnique({ where: { id: fresh } }),
    ).toMatchObject({ usedAt: null });
  });
  it("preserves old reviews and consumed tickets as uncertain, while accepting valid old-format tickets", async () => {
    const { row, user, reason } = await attempt();
    const ticket = await ready("ABORT", row.id, user.id);
    await db.studentActionConfirmation.update({
      where: { id: ticket },
      data: { usedAt: new Date() },
    });
    await db.studentRequestReview.create({
      data: {
        id: "old-random-review",
        surveyId: row.id,
        kind: "STUDENT_ABORT",
        requestedByUserId: user.id,
        reason,
        state: "DENIED",
      },
    });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "UNCONFIRMED", canRetire: false });
    expect((await cancelStudentAction(db, user.id, ticket)).count).toBe(0);
    const valid = await ready("ABORT", row.id, user.id);
    const accepted = await applyStudentAbort(
      db,
      user.id,
      row.id,
      reason,
      valid,
    );
    expect(accepted.reviewId).not.toBe("old-random-review");
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, valid),
    ).toEqual({ status: "ACCEPTED", reviewId: accepted.reviewId });
  });
  it("retains exact receipts after decline, proof cleanup and rollover, and permits a fresh-ticket resubmission", async () => {
    await db.user.create({
      data: {
        id: "manager",
        email: "receipt-manager@example.test",
        role: "ADMIN",
      },
    });
    const { row, user, ticket, reason } = await attempt();
    const first = await applyStudentAbort(db, user.id, row.id, reason, ticket);
    await resolveStudentReview(
      db,
      "manager",
      first.reviewId,
      false,
      await ready("DENY", first.reviewId),
    );
    expect(
      await applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).toEqual(first);
    const second = await applyStudentAbort(
      db,
      user.id,
      row.id,
      reason,
      await ready("SURVEY_ABORT", row.id, user.id),
    );
    expect(second.reviewId).not.toBe(first.reviewId);
    await resolveStudentReview(
      db,
      "manager",
      second.reviewId,
      true,
      await ready("APPROVE", second.reviewId),
    );
    await db.studentActionConfirmation.update({
      where: { id: ticket },
      data: { expiresAt: new Date(0) },
    });
    await prepareStudentAction(db, user.id, "ABORT", row.id);
    expect(
      await db.studentActionConfirmation.findUnique({ where: { id: ticket } }),
    ).toBeNull();
    await db.term.update({
      where: { id: row.intakeTermId },
      data: { active: false },
    });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "ACCEPTED", reviewId: first.reviewId });
    expect(
      await applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).toEqual(first);
    expect(await db.studentRequestReview.count()).toBe(2);
    expect(await db.pairingTutee.count()).toBe(0);
  });
  it("keeps inspection read-only and fences a rejected unused proof before a fresh attempt", async () => {
    const { row, user, reason } = await attempt();
    const early = await prepareStudentAction(
      db,
      user.id,
      "SURVEY_ABORT",
      row.id,
    );
    await db.studentActionConfirmation.update({
      where: { id: early.id },
      data: { readyAt: new Date(Date.now() + 60_000) },
    });
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, early.id),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const before = await db.studentActionConfirmation.findUniqueOrThrow({
      where: { id: early.id },
    });
    const due = await db.studentSurvey.create({
      data: {
        email: "due-receipt@example.test",
        intakeTermId: row.intakeTermId,
        payload: {},
        policyRevision: revision,
        policySnapshot: {},
        tokenHash: "synthetic-due-receipt",
        expiresAt: new Date("2099-01-01"),
        verificationDueAt: new Date(0),
      },
    });
    const notices = await db.notification.count();
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, early.id),
    ).toEqual({ status: "UNCONFIRMED", canRetire: true });
    expect(
      await db.studentActionConfirmation.findUniqueOrThrow({
        where: { id: early.id },
      }),
    ).toEqual(before);
    expect(await db.notification.count()).toBe(notices);
    expect(await db.studentRequestReview.count()).toBe(0);
    expect(
      await db.studentSurvey.findUnique({ where: { id: due.id } }),
    ).toMatchObject({ state: "OPEN" });
    expect((await cancelStudentAction(db, user.id, early.id)).count).toBe(1);
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, early.id),
    ).toEqual({ status: "NOT_ACCEPTED" });
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, early.id),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      applyStudentAbort(
        db,
        user.id,
        row.id,
        reason,
        await ready("ABORT", row.id, user.id),
      ),
    ).resolves.toMatchObject({ ok: true });
  });
  it("serializes duplicate POSTs and receipt reads without a second effect", async () => {
    const { row, user, ticket, reason } = await attempt();
    const [first, second] = await Promise.all([
      applyStudentAbort(db, user.id, row.id, reason, ticket),
      applyStudentAbort(db, user.id, row.id, reason, ticket),
      studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ]);
    expect(second).toEqual(first);
    expect(await db.studentRequestReview.count()).toBe(1);
    const notices = await db.notification.count();
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "ACCEPTED", reviewId: first.reviewId });
    expect(
      await applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).toEqual(first);
    expect(await db.notification.count()).toBe(notices);
  });
  it("arbitrates cancellation against a delayed original submission", async () => {
    const { row, user, ticket, reason } = await attempt();
    const [cancelled, submitted] = await Promise.all([
      cancelStudentAction(db, user.id, ticket),
      applyStudentAbort(db, user.id, row.id, reason, ticket).then(
        (result) => ({ accepted: result }),
        (error: unknown) => ({ error }),
      ),
    ]);
    const receipt = await studentAbortReceipt(
      db,
      user.id,
      row.id,
      reason,
      ticket,
    );
    if (cancelled.count === 1) {
      expect(submitted).toHaveProperty("error.code", "PRECONDITION_FAILED");
      expect(receipt).toEqual({ status: "NOT_ACCEPTED" });
      expect(await db.studentRequestReview.count()).toBe(0);
    } else {
      expect(submitted).toHaveProperty("accepted.ok", true);
      expect(receipt).toMatchObject({ status: "ACCEPTED" });
      expect(await db.studentRequestReview.count()).toBe(1);
    }
  });
  it("rechecks live participant access and explicit ownership on receipt reads", async () => {
    const { row, user, ticket, reason } = await attempt();
    await applyStudentAbort(db, user.id, row.id, reason, ticket);
    const actor = createCaller({
      db,
      headers: new Headers(),
      session: {
        user: { id: user.id },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    }).studentWorkflow;
    const receiptInput = { id: row.id, ticket, reasonHash: reasonHash(reason) };
    await expect(actor.abortReceipt(receiptInput)).resolves.toMatchObject({
      status: "ACCEPTED",
    });
    await db.user.update({
      where: { id: user.id },
      data: { tuteeMember: false },
    });
    await expect(actor.abortReceipt(receiptInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db.user.update({
      where: { id: user.id },
      data: { tuteeMember: true, suspendedAt: new Date() },
    });
    await expect(actor.abortReceipt(receiptInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db.user.update({
      where: { id: user.id },
      data: { suspendedAt: null, studentId: null },
    });
    // Only the isolated synthetic ownership fixture is changed to model transfer.
    await db.studentProfileOwnership.deleteMany({ where: { userId: user.id } });
    await expect(actor.abortReceipt(receiptInput)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });
  it("versions only survey proof and prevents an older ABORT consumer from accepting it", async () => {
    const { row, user, ticket, reason } = await attempt();
    expect(ticket).toMatch(/^survey-abort-v1:/);
    expect(
      await db.studentActionConfirmation.findUnique({ where: { id: ticket } }),
    ).toMatchObject({ action: "SURVEY_ABORT_V1", target: row.id });
    expect(confirmationDelayMs.SURVEY_ABORT).toBe(confirmationDelayMs.ABORT);
    const legacy = await prepareStudentAction(
      db,
      user.id,
      "ABORT",
      `legacy:${row.tuteeId}`,
    );
    expect(legacy.id).not.toMatch(/^survey-abort-v1:/);
    expect(
      await db.studentActionConfirmation.findUnique({
        where: { id: legacy.id },
      }),
    ).toMatchObject({ action: "ABORT", target: `legacy:${row.tuteeId}` });
    await expect(
      db.$transaction((tx) =>
        consumeStudentAction(tx, ticket, user.id, "ABORT", row.id),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).resolves.toMatchObject({ ok: true });
  });
  it("recovers unused versioned retirement after its reply is lost and checks without audit or domain writes", async () => {
    const { row, user, ticket, reason } = await attempt();
    await cancelStudentAction(db, user.id, ticket); // Deliberately discard its result.
    const actor = createCaller({
      db,
      headers: new Headers(),
      session: {
        user: { id: user.id },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    }).studentWorkflow;
    const before = {
      audits: await db.auditLog.count(),
      notices: await db.notification.count(),
      reviews: await db.studentRequestReview.count(),
      blocks: await db.studentQuarterBlock.count(),
    };
    for (let count = 0; count < 2; count++)
      expect(
        await actor.abortReceipt({
          id: row.id,
          ticket,
          reasonHash: reasonHash(reason),
        }),
      ).toEqual({ status: "NOT_ACCEPTED" });
    expect({
      audits: await db.auditLog.count(),
      notices: await db.notification.count(),
      reviews: await db.studentRequestReview.count(),
      blocks: await db.studentQuarterBlock.count(),
    }).toEqual(before);
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const fresh = await ready("SURVEY_ABORT", row.id, user.id);
    expect(fresh).not.toBe(ticket);
    await applyStudentAbort(db, user.id, row.id, reason, fresh);
    expect(await db.studentRequestReview.count()).toBe(1);
  });
  it("proves expired and collected unused versioned attempts unaccepted without guessing legacy absence", async () => {
    const { row, user, ticket, reason } = await attempt();
    await db.studentActionConfirmation.update({
      where: { id: ticket },
      data: { expiresAt: new Date(0) },
    });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "NOT_ACCEPTED" });
    const legacy = await ready("ABORT", row.id, user.id);
    await db.studentActionConfirmation.update({
      where: { id: legacy },
      data: { expiresAt: new Date(0) },
    });
    // Exercise the real preparation sweep; the worker uses the same expiry deletion.
    await prepareStudentAction(db, user.id, "RECALL", row.id);
    expect(
      await db.studentActionConfirmation.findUnique({ where: { id: ticket } }),
    ).toBeNull();
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "NOT_ACCEPTED" });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, legacy),
    ).toEqual({ status: "UNCONFIRMED", canRetire: false });
    expect(await db.studentRequestReview.count()).toBe(0);
  });
  it("does not accept an incomplete version marker/action pair or a consumed mismatched intent", async () => {
    const { row, user, ticket, reason } = await attempt();
    await db.studentActionConfirmation.update({
      where: { id: ticket },
      data: { action: "ABORT" },
    });
    await expect(
      applyStudentAbort(db, user.id, row.id, reason, ticket),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(
      await studentAbortReceipt(db, user.id, row.id, reason, ticket),
    ).toEqual({ status: "UNCONFIRMED", canRetire: false });
    expect(await db.studentRequestReview.count()).toBe(0);
  });
});

describe("survey-first enrollment", () => {
  it.each(["en", "zh"] as const)("retains an accountless %s mail choice through verification-link resend", async (locale) => {
    await submitSurvey(db, input(), locale);
    const row = await db.studentSurvey.findFirstOrThrow();
    expect(row.emailLocale).toBe(locale);
    const message = send.mock.lastCall![0];
    expect(message.presentation?.locale).toBe(locale);
    expect(message.subject).toBe(locale === "zh" ? "验证辅导报名邮箱" : "Verify Tutoring Signup");
    expect(message.text).toContain(locale === "zh" ? "报名尚未完成" : "signup is not complete");
    expect(message.text).toContain(locale === "zh" ? "24 小时内有效" : "expire in 24 hours");
    expect(message.text).not.toContain(locale === "zh" ? "signup is not complete" : "报名尚未完成");
    expect(message.text).toContain("/tutee/account?token=");
    await resendSurvey(db, row.email);
    expect(send.mock.lastCall![0].presentation?.locale).toBe(locale);
    expect((await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } })).emailLocale).toBe(locale);
  });
  it.each([
    ["Xiaoming Wang", undefined, "xwang"],
    ["Xiaoming Wang", "Xiaoming Wang", "xwang"],
    ["Madonna", undefined, "madonna"],
    ["José García", undefined, "jgarcia"],
  ])(
    "allocates %s once after verification, with optional spelling %s",
    async (englishName, preferredLatinName, username) => {
      await submitSurvey(db, {
        ...input(),
        englishName,
        alternativeNames: "王小明",
        preferredLatinName,
        gradeLevel: undefined,
      });
      expect(await db.user.findUnique({ where: { email } })).toBeNull();
      const token = lastToken();
      await confirmSurvey(db, token, password);
      const account = await db.user.findUniqueOrThrow({ where: { email } });
      expect(account.username).toBe(username);
      expect(account.tutorId).toBeNull();
      await expect(confirmSurvey(db, token, password)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(await ensureUserUsername(account.id)).toBe(username);
    },
  );
  it("gives concurrent same-name verified students distinct stable handles", async () => {
    await submitSurvey(db, {
      ...input(),
      email: "first@example.test",
      englishName: "Same Name",
    });
    const firstToken = lastToken();
    await submitSurvey(db, {
      ...input(),
      email: "second@example.test",
      englishName: "Same Name",
    });
    const secondToken = lastToken();
    await Promise.all([
      confirmSurvey(db, firstToken, password),
      confirmSurvey(db, secondToken, password),
    ]);
    const accounts = await db.user.findMany({ where: { role: "STUDENT" } });
    expect(new Set(accounts.map((account) => account.username))).toEqual(
      new Set(["sname", "snameb"]),
    );
  });
  it("retains an existing custom handle when a participant joins as a tutee", async () => {
    await db.user.create({
      data: {
        email,
        name: "Established Name",
        username: "customhandle",
        role: "CREW",
        emailVerifiedAt: new Date(),
        passwordHash: hashPasswordForTest(password),
      },
    });
    await submitSurvey(db, {
      ...input(),
      englishName: "Different Name",
      preferredLatinName: "Unrelated Spelling",
    });
    await confirmSurvey(db, lastToken());
    expect(await db.user.findUnique({ where: { email } })).toMatchObject({
      username: "customhandle",
      role: "CREW",
      tutorId: null,
    });
  });
  it.each([true, false])(
    "describes the submitted intake in confirmation with quarter mode %s",
    async (enabled) => {
      await db.programFeature.create({
        data: { key: "QUARTER_SYSTEM", enabled, pendingEnabled: !enabled },
      });
      await db.term.update({
        where: { id: "survey-term" },
        data: { quarter: "Q3" },
      });
      await submitSurvey(db, input());
      const token = lastToken();
      // Later active-period changes must not relabel the request as the new intake.
      await db.term.update({
        where: { id: "survey-term" },
        data: { active: false },
      });
      await db.term.create({
        data: {
          name: "Next intake",
          schoolYear: "27-28",
          quarter: "Q1",
          active: true,
        },
      });
      expect((await inspectSurvey(db, token)).period).toEqual({
        kind: enabled ? "quarter" : "semester",
        label: enabled ? "2026–27 Q3" : "2026–27 S2",
      });
    },
  );
  it("keeps a previously delivered link usable after two concurrent failed resends", async () => {
    await submitSurvey(db, input());
    const token = lastToken();
    const original = await db.studentSurvey.findFirstOrThrow();
    send.mockRejectedValue(Error("SMTP down"));
    expect(
      await Promise.all([resendSurvey(db, email), resendSurvey(db, email)]),
    ).toEqual([false, false]);
    expect(await db.studentSurvey.findFirstOrThrow()).toEqual(original);
    await expect(confirmSurvey(db, token, password)).resolves.toEqual({
      ok: true,
    });
  });
  it("cannot resurrect a request confirmed while a resend is being delivered", async () => {
    await submitSurvey(db, input());
    const originalToken = lastToken();
    send.mockImplementationOnce(async () => {
      await confirmSurvey(db, originalToken, password);
    });
    expect(await resendSurvey(db, email)).toBe(false);
    await expect(
      confirmSurvey(db, lastToken(), password),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.tutee.count()).toBe(1);
  });
  it.each(["deactivated", "deleted"])(
    "preserves an unverified request when its slot is %s",
    async (change) => {
      await submitSurvey(db, input());
      const original = await db.studentSurvey.findFirstOrThrow();
      if (change === "deleted")
        await db.timeSlot.delete({ where: { id: "survey-slot" } });
      else
        await db.timeSlot.update({
          where: { id: "survey-slot" },
          data: { active: false },
        });
      await expect(
        confirmSurvey(db, lastToken(), password),
      ).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      expect(await db.user.count()).toBe(0);
      expect(await db.studentSurvey.findFirstOrThrow()).toEqual(original);
    },
  );
  it("keeps preference rank and availability in the emailed request review", async () => {
    await db.subject.create({
      data: { id: "aaa-science", name: "Science", active: true },
    });
    await db.timeSlot.create({
      data: {
        id: "survey-slot-2",
        label: "Wednesday After School",
        dayOfWeek: 3,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
    });
    await expect(
      submitSurvey(db, {
        ...input(),
        secondChoiceId: "aaa-science",
        slotIds: ["survey-slot"],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Choose at least as many available time slots as requested subjects.",
    });
    await submitSurvey(db, {
      ...input(),
      secondChoiceId: "aaa-science",
      slotIds: ["survey-slot", "survey-slot-2"],
    });
    expect(await inspectSurvey(db, lastToken())).toMatchObject({
      subjects: ["Mathematics", "Science"],
      preferredContact: email,
      slots: [
        { id: "survey-slot", startMin: 960 },
        { id: "survey-slot-2", startMin: 960 },
      ],
    });
  });
  it("does not auto-link a public student to a legacy tutor with the same email", async () => {
    const tutor = await db.tutor.create({
      data: { englishName: "Legacy Tutor", email },
    });
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken(), password);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    expect(await resolveTutorLink(db, user.id, email)).toBeNull();
    expect(await ensureUserUsername(user.id)).toBe("sone");
    await db.user.update({
      where: { id: user.id },
      data: { tutorId: tutor.id },
    });
    expect(await resolveTutorLink(db, user.id, email)).toBe(tutor.id);
  });
  it("protects a linked login email from administrative tutee contact edits", async () => {
    await db.user.create({
      data: {
        id: "admin",
        email: "admin-fixture@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken(), password);
    const tutee = await db.tutee.findFirstOrThrow();
    const caller = createCallerFactory(adminRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: "admin" },
        role: "ADMIN",
        tutorId: null,
        expires: "2099-01-01",
      },
    });
    await expect(
      caller.updateTutee({
        id: tutee.id,
        expectedUpdatedAt: tutee.updatedAt,
        englishName: tutee.englishName,
        status: "PENDING",
        email: "changed@example.test",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller.updateTutee({
      id: tutee.id,
      expectedUpdatedAt: tutee.updatedAt,
      englishName: "Updated Name",
      status: "PENDING",
    });
    expect((await db.tutee.findFirstOrThrow()).email).toBe(email);
  });
  it("finishes a pre-created passwordless account without changing its role", async () => {
    await db.user.create({
      data: { email, role: "TUTOR", passwordHash: null },
    });
    await submitSurvey(db, input());
    expect(await inspectSurvey(db, lastToken())).toMatchObject({
      needsAccount: true,
    });
    await expect(confirmSurvey(db, lastToken())).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await confirmSurvey(db, lastToken(), password);
    const user = await db.user.findUniqueOrThrow({
      where: { email },
      omit: { passwordHash: false },
    });
    expect(user.role).toBe("TUTOR");
    expect(verifyPassword(password, user.passwordHash!)).toBe(true);
  });
  it("sends a sign-in reminder for an already-confirmed duplicate without replacing the survey", async () => {
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken(), password);
    const first = await db.studentSurvey.findFirstOrThrow();
    await submitSurvey(db, { ...input(), englishName: "Changed name" });
    expect(send.mock.calls.at(-1)?.[0].text).toContain("/signin");
    expect(send.mock.calls.at(-1)?.[0].text).not.toContain("token=");
    expect(await db.studentSurvey.findFirstOrThrow()).toEqual(first);
  });
  it("shows unverified surveys to management without creating an assignable student or account", async () => {
    await submitSurvey(db, input());
    expect(await db.user.count()).toBe(0);
    expect(await db.tutee.count()).toBe(0);
    expect(await pendingSurveys(db)).toMatchObject([
      { email, unverified: true, firstChoice: { name: "Mathematics" } },
    ]);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ category: "PROGRAM" });
    expect(send.mock.calls[0]?.[0].text).toContain("/tutee/account?token=");
    expect(send.mock.calls[0]?.[0].presentation?.action?.url).toContain(
      "/tutee/account?token=",
    );
  });
  it("requires a valid login email and explicit policy acceptance", () => {
    expect(surveyInput.safeParse({ ...input(), email: "" }).success).toBe(
      false,
    );
    expect(surveyInput.safeParse({ ...input(), agreed: false }).success).toBe(
      false,
    );
    expect(
      surveyInput.parse({ ...input(), email: " Student@Example.Test " }).email,
    ).toBe(email);
  });
  it("enforces the opening time for direct public submissions", async () => {
    await db.term.update({
      where: { id: "survey-term" },
      data: { signupOpensAt: new Date(Date.now() + 60000) },
    });
    await expect(submitSurvey(db, input())).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await db.studentSurvey.count()).toBe(0);
  });
  it.each([
    ["before opening", -1, false],
    ["at opening", 0, true],
    ["before closing", 59_999, true],
    ["at closing", 60_000, false],
    ["after closing", 60_001, false],
  ] as const)(
    "applies the same intake boundary %s to signed-in and anonymous submissions",
    async (_label, offset, allowed) => {
      const opensAt = new Date("2030-09-01T08:00:00Z");
      await db.term.update({
        where: { id: "survey-term" },
        data: {
          signupOpensAt: opensAt,
          signupClosesAt: new Date(opensAt.getTime() + 60_000),
        },
      });
      const caller = createCallerFactory(tuteeRouter);
      // Only the wall clock is frozen; database I/O and admission timers stay real.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(opensAt.getTime() + offset);
      try {
        for (const signedIn of [false, true]) {
          for (const operation of ["submitSurvey", "requestSignup"] as const) {
            // Distinct identities let both real admission paths reach the deadline
            // check without tripping the independent per-email send cooldown.
            const accountEmail = `${signedIn ? "signed-in" : "signed-out"}-${operation.toLowerCase()}@example.test`;
            const account = await db.user.create({
              data: {
                email: accountEmail,
                name: "Existing Student",
                role: "STUDENT",
                tuteeMember: true,
                emailVerifiedAt: new Date(),
              },
            });
            const api = caller({
              db,
              headers: new Headers(),
              session: signedIn
                ? {
                    user: {
                      id: account.id,
                      name: account.name,
                      email: accountEmail,
                    },
                    role: "STUDENT",
                    tutorId: null,
                    expires: "2099-01-01T00:00:00Z",
                  }
                : null,
            });
            const request = api[operation]({
              ...input(),
              expectedTermId: "survey-term",
              email: accountEmail,
              clientKey: randomUUID(),
            });
            if (allowed)
              await expect(request).resolves.toMatchObject({ ok: true });
            else
              await expect(request).rejects.toMatchObject({
                code: "PRECONDITION_FAILED",
                message:
                  "Tutee recruitment is currently closed. You can still preview the form.",
              });
          }
        }
        expect(await db.studentSurvey.count()).toBe(allowed ? 4 : 0);
        expect(await db.tutee.count()).toBe(0);
        if (!allowed) expect(send).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("rejects a signed-in stale form after dates change while preserving an earlier request and its confirmation", async () => {
    const account = await db.user.create({
      data: {
        email,
        name: "Existing Student",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
        passwordHash: hashPasswordForTest(password),
      },
    });
    const api = createCallerFactory(tuteeRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: account.id, name: account.name, email },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01T00:00:00Z",
      },
    });
    await api.signupOptions();
    // Seed the earlier request through the domain workflow so the attempted API
    // submission reaches the intake check rather than an email-send cooldown.
    await submitSurvey(db, input());
    const token = lastToken();
    const original = await db.studentSurvey.findFirstOrThrow();
    await db.term.update({
      where: { id: "survey-term" },
      data: { signupClosesAt: new Date(Date.now() - 1) },
    });
    send.mockClear();
    await expect(
      api.submitSurvey({
        ...input(),
        expectedTermId: "survey-term",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(await db.studentSurvey.findFirstOrThrow()).toEqual(original);
    expect(send).not.toHaveBeenCalled();
    // Cached clients receive an honest continuation; the earlier request remains
    // unconsumed until its emailed invitation is explicitly accepted.
    const continuation = api.confirmSurvey({ token });
    await expect(continuation).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    await expect(continuation).rejects.toThrow(
      "Account setup now uses invitations",
    );
    expect((await db.studentSurvey.findFirstOrThrow()).confirmedAt).toBeNull();
    expect(await db.tutee.count()).toBe(0);
    const invitation = await db.accountInvitation.findFirstOrThrow({
      where: { email },
    });
    const lastMail = send.mock.calls.at(-1)?.[0];
    const code =
      lastMail?.presentation?.code ??
      / is ([0-9]{6})/.exec(lastMail?.text ?? "")?.[1];
    if (!code) throw Error("Expected recipient invitation code");
    const { proof } = await verifyAccountInvitation(db, {
      invitationId: invitation.id,
      email,
      code,
    });
    await redeemAccountInvitation(
      db,
      {
        invitationId: invitation.id,
        proof,
        reviewed: true,
        firstName: "Existing",
        lastName: "Student",
      },
      account.id,
    );
    expect(await db.studentSurvey.findFirstOrThrow()).toMatchObject({
      submittedAt: original.submittedAt,
      state: "OPEN",
    });
    expect(await db.tutee.count()).toBe(1);
  });
  it("rejects stale consent and inactive subjects or slots without reserving a timestamp", async () => {
    await expect(
      submitSurvey(db, { ...input(), policyRevision: "old" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      submitSurvey(db, { ...input(), secondChoiceId: "survey-math" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db.timeSlot.update({
      where: { id: "survey-slot" },
      data: { active: false },
    });
    await expect(submitSurvey(db, input())).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await db.studentSurvey.count()).toBe(0);
  });
  it("preserves the first payload and timestamp across duplicate surveys and link resends", async () => {
    await submitSurvey(db, input());
    const first = await db.studentSurvey.findFirstOrThrow();
    const token = lastToken();
    await submitSurvey(db, { ...input(), englishName: "Changed" });
    await resendSurvey(db, email);
    const latest = await db.studentSurvey.findFirstOrThrow();
    expect(latest.submittedAt).toEqual(first.submittedAt);
    expect(latest.payload).toEqual(first.payload);
    expect(latest.tokenHash).not.toEqual(first.tokenHash);
    await expect(inspectSurvey(db, token)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await db.studentSurvey.count()).toBe(1);
  });
  it("retains a saved survey when mail delivery fails and recovers without losing priority", async () => {
    send.mockRejectedValueOnce(Error("SMTP unavailable"));
    expect(await submitSurvey(db, input())).toMatchObject({
      ok: true,
      emailSent: false,
    });
    const saved = await db.studentSurvey.findFirstOrThrow();
    expect(await resendSurvey(db, email)).toBe(true);
    expect((await db.studentSurvey.findFirstOrThrow()).submittedAt).toEqual(
      saved.submittedAt,
    );
  });
  it("inspecting the email link does not create or confirm an account", async () => {
    await submitSurvey(db, input());
    expect(await inspectSurvey(db, lastToken())).toMatchObject({
      email,
      needsAccount: true,
    });
    expect(await db.user.count()).toBe(0);
    expect((await db.studentSurvey.findFirstOrThrow()).confirmedAt).toBeNull();
  });
  it("creates a verified account and transfers the original submission time and consent", async () => {
    await submitSurvey(db, input());
    const original = await db.studentSurvey.findFirstOrThrow();
    await confirmSurvey(db, lastToken(), password);
    const user = await db.user.findUniqueOrThrow({
      where: { email },
      include: { student: true },
      omit: { passwordHash: false },
    });
    expect(user.role).toBe("STUDENT");
    expect(user.emailVerifiedAt).not.toBeNull();
    expect(verifyPassword(password, user.passwordHash!)).toBe(true);
    expect(user.student?.signupSubmittedAt).toEqual(original.submittedAt);
    expect(user.student?.signupSource).toBe("SELF_SERVICE");
    expect((await db.policyAcceptance.findFirstOrThrow()).snapshot).toEqual(
      original.policySnapshot,
    );
    expect(await pendingSurveys(db)).toEqual([]);
  });
  it("keeps first-come priority when the later student confirms first", async () => {
    await submitSurvey(db, input());
    const firstToken = lastToken();
    await submitSurvey(db, { ...input(), email: "later@example.test" });
    const secondToken = lastToken();
    await confirmSurvey(db, secondToken, password);
    await confirmSurvey(db, firstToken, password);
    const rows = await db.tutee.findMany({
      orderBy: { signupSubmittedAt: "asc" },
    });
    expect(rows.map((r) => r.email)).toEqual([email, "later@example.test"]);
  });
  it("links existing accounts without resetting their password or role", async () => {
    const user = await db.user.create({
      data: {
        email,
        role: "COORDINATOR",
        passwordHash: hashPasswordForTest(password),
        emailVerifiedAt: new Date(),
      },
      omit: { passwordHash: false },
    });
    await submitSurvey(db, input());
    expect(await inspectSurvey(db, lastToken())).toMatchObject({
      needsAccount: false,
    });
    await confirmSurvey(db, lastToken(), "IgnoredNewPassword");
    const updated = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      omit: { passwordHash: false },
    });
    expect(updated.passwordHash).toBe(user.passwordHash);
    expect(updated.role).toBe("COORDINATOR");
    expect(updated.studentId).not.toBeNull();
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: updated.studentId! } }))
        .signupSource,
    ).toBe("SELF_SERVICE");
  });
  it("rejects expired links, then permits recovery without resetting the timestamp", async () => {
    await submitSurvey(db, input());
    await db.studentSurvey.updateMany({ data: { expiresAt: new Date(0) } });
    await expect(
      confirmSurvey(db, lastToken(), password),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await resendSurvey(db, email);
    await expect(confirmSurvey(db, lastToken(), password)).resolves.toEqual({
      ok: true,
    });
  });
  it("consumes a link only once even when two confirmations race", async () => {
    await submitSurvey(db, input());
    const token = lastToken();
    const outcomes = await Promise.allSettled([
      confirmSurvey(db, token, password),
      confirmSurvey(db, token, password),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await db.user.count()).toBe(1);
    expect(await db.tutee.count()).toBe(1);
  });
  it("rejects confirmations for a ended intake before creating an account", async () => {
    await submitSurvey(db, input());
    await db.term.updateMany({ data: { active: false } });
    await expect(
      confirmSurvey(db, lastToken(), password),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.user.count()).toBe(0);
  });
  it("requires a password for a new account and preserves the token for retry", async () => {
    await submitSurvey(db, input());
    await expect(confirmSurvey(db, lastToken())).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect((await db.studentSurvey.findFirstOrThrow()).confirmedAt).toBeNull();
  });
  it("does not grant public or student callers access to management's unverified queue", async () => {
    await db.user.create({
      data: {
        id: "student",
        email: "student-fixture@example.test",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
      },
    });
    const caller = createCallerFactory(tuteeRouter);
    await expect(
      caller({ db, headers: new Headers(), session: null }).pendingSurveys(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      caller({
        db,
        headers: new Headers(),
        session: {
          user: { id: "student" },
          role: "STUDENT",
          tutorId: null,
          expires: "2099-01-01",
        },
      }).pendingSurveys(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("re-enrolls the same identity in a new intake with a fresh priority timestamp", async () => {
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken(), password);
    const first = await db.tutee.findFirstOrThrow();
    await db.term.updateMany({ data: { active: false } });
    await db.term.create({
      data: {
        id: "next-term",
        name: "Next",
        schoolYear: "26-27",
        quarter: "Q2",
        active: true,
      },
    });
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken());
    const next = await db.tutee.findFirstOrThrow({
      where: { intakeTermId: "next-term" },
    });
    expect(next.id).not.toBe(first.id);
    expect(next.intakeTermId).toBe("next-term");
    expect(next.signupSubmittedAt!.getTime()).toBeGreaterThan(
      first.signupSubmittedAt!.getTime(),
    );
    expect(await db.user.count()).toBe(1);
  });
});

describe("student request lifecycle", () => {
  beforeEach(async () => {
    // Review writers revalidate the real management actor during automatic capture.
    await db.user.create({
      data: {
        id: "manager",
        email: "manager-fixture@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
  });
  it("projects only the admitted current account's active-period restriction in workspace and existing public options reads", async () => {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    const session = {
      user: { id: user.id, email },
      role: "STUDENT" as const,
      tutorId: null,
      expires: "2099-01-01",
    };
    const caller = createCaller({ db, headers: new Headers(), session });
    const namespace = {
      displayedTermId: "a-display-namespace-is-not-an-authorized-target",
      snapshotKey: randomUUID(),
    };
    expect(await caller.studentWorkflow.signupRestriction(namespace)).toMatchObject({
      intakeTermId: "survey-term",
      blocked: false,
    });
    await db.studentQuarterBlock.create({
      data: {
        email: "older-address@example.test",
        surveyId: row.id,
        userId: user.id,
        intakeTermId: "survey-term",
      },
    });
    expect(await caller.studentWorkflow.signupRestriction(namespace)).toMatchObject({
      intakeTermId: "survey-term",
      blocked: true,
    });
    expect((await caller.tutee.signupOptions()).signupRestriction).toMatchObject(
      { blocked: true, canOpenWorkspace: true },
    );
    const anonymous = createCaller({
      db,
      headers: new Headers(),
      session: null,
    });
    expect((await anonymous.tutee.signupOptions()).signupRestriction).toBeNull();
    for (const data of [
      { role: "VIEWER" as const, tuteeMember: false },
      { role: "STUDENT" as const, tuteeMember: false },
      { tuteeMember: true, suspendedAt: new Date() },
    ]) {
      await db.user.update({ where: { id: user.id }, data });
      await expect(caller.studentWorkflow.signupRestriction(namespace)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
  });

  it("admits one concurrent consumer of the same confirmation proof", async () => {
    const ticket = await ready("RECALL", "review-target");
    const attempts = await Promise.allSettled([
      db.$transaction((tx) =>
        consumeStudentAction(tx, ticket, "manager", "RECALL", "review-target"),
      ),
      db.$transaction((tx) =>
        consumeStudentAction(tx, ticket, "manager", "RECALL", "review-target"),
      ),
    ]);
    expect(
      attempts.filter((attempt) => attempt.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = attempts.filter(
      (attempt) => attempt.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      reason: { code: "PRECONDITION_FAILED" },
    });
    expect(
      (
        await db.studentActionConfirmation.findUniqueOrThrow({
          where: { id: ticket },
        })
      ).usedAt,
    ).not.toBeNull();
  });
  it.each(actionNames)(
    "enforces the exact %s delay and unchanged ticket expiry",
    async (action) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = new Date("2030-01-01T00:00:00Z");
      vi.setSystemTime(start);
      try {
        const ticket = await prepareStudentAction(
          db,
          "manager",
          action,
          "review-target",
        );
        const wait = confirmationDelayMs[action];
        for (const instant of [
          ticket.serverNow,
          ticket.readyAt,
          ticket.expiresAt,
        ])
          expect(Number.isFinite(+instant)).toBe(true);
        expect(+ticket.readyAt - +start).toBe(wait);
        expect(+ticket.expiresAt - +start).toBe(30 * 60_000);
        vi.setSystemTime(+start + wait - 1);
        await expect(
          db.$transaction((tx) =>
            consumeStudentAction(
              tx,
              ticket.id,
              "manager",
              action,
              "review-target",
            ),
          ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        vi.setSystemTime(+start + wait);
        await expect(
          db.$transaction((tx) =>
            consumeStudentAction(
              tx,
              ticket.id,
              "manager",
              action,
              "review-target",
            ),
          ),
        ).resolves.toBeUndefined();
        await expect(
          db.$transaction((tx) =>
            consumeStudentAction(
              tx,
              ticket.id,
              "manager",
              action,
              "review-target",
            ),
          ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
        const expired = await prepareStudentAction(
          db,
          "manager",
          action,
          "expired-target",
        );
        vi.setSystemTime(expired.expiresAt);
        await expect(
          db.$transaction((tx) =>
            consumeStudentAction(
              tx,
              expired.id,
              "manager",
              action,
              "expired-target",
            ),
          ),
        ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("rejects cancelled proof, actor/action/target changes, and permits fresh reopening", async () => {
    const ticket = await ready("RECALL", "review-target");
    for (const [user, action, target] of [
      ["other", "RECALL", "review-target"],
      ["manager", "ABORT", "review-target"],
      ["manager", "RECALL", "changed-target"],
    ] as const) {
      await expect(
        db.$transaction((tx) =>
          consumeStudentAction(tx, ticket, user, action, target),
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    }
    await cancelStudentAction(db, "manager", ticket);
    await expect(
      db.$transaction((tx) =>
        consumeStudentAction(tx, ticket, "manager", "RECALL", "review-target"),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const fresh = await prepareStudentAction(
      db,
      "manager",
      "RECALL",
      "review-target",
    );
    expect(fresh.id).not.toBe(ticket);
    await expect(
      db.$transaction((tx) =>
        consumeStudentAction(
          tx,
          fresh.id,
          "manager",
          "RECALL",
          "review-target",
        ),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
  it("enforces a user-bound confirmation delay and single use", async () => {
    await submitSurvey(db, input());
    const row = await db.studentSurvey.findFirstOrThrow();
    const tutor = await db.tutor.create({
      data: { englishName: "Tutor", status: "ACTIVE" },
    });
    await db.$transaction((tx) =>
      approveQualification(tx, tutor.id, "survey-math", "manager"),
    );
    const ticket = await prepareStudentAction(db, "manager", "ASSIGN", row.id);
    await expect(
      assignStudentRequest(
        db,
        row.id,
        "manager",
        ticket.id,
        "survey-math",
        tutor.id,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.pairing.count()).toBe(0);
    await db.studentActionConfirmation.update({
      where: { id: ticket.id },
      data: { readyAt: new Date(0) },
    });
    await db.user.create({
      data: {
        id: "other-manager",
        email: "other-manager@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    await expect(
      assignStudentRequest(
        db,
        row.id,
        "other-manager",
        ticket.id,
        "survey-math",
        tutor.id,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await assignStudentRequest(
      db,
      row.id,
      "manager",
      ticket.id,
      "survey-math",
      tutor.id,
    );
    await expect(
      assignStudentRequest(
        db,
        row.id,
        "manager",
        ticket.id,
        "survey-math",
        tutor.id,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
  it("assigns unverified students, preserves priority, and does not extend the deadline on resend", async () => {
    const { row } = await assigned();
    const assignmentNotices = await db.notification.findMany({
      where: { event: "student_assignment_updated" },
    });
    expect(assignmentNotices.length).toBeGreaterThan(0);
    for (const notice of assignmentNotices) {
      expect(notice.context).toMatchObject({
        inAppDetail: {
          en: expect.stringContaining(
            "Tutee Student One is assigned to Tutor One",
          ) as unknown,
          zh: expect.stringContaining(
            "学习伙伴 Student One 已分配给辅导伙伴 Tutor One",
          ) as unknown,
        },
      });
      expect(JSON.stringify(notice.context)).toContain("awaiting confirmation");
      expect(JSON.stringify(notice.context)).not.toContain("15:30");
      expect(JSON.stringify(notice.context)).not.toContain(email);
    }
    expect(+row.verificationDueAt! - +row.firstAssignedAt!).toBe(
      VERIFICATION_WEEK_MS,
    );
    expect(row.confirmedAt).toBeNull();
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: row.tuteeId! } }))
        .signupSubmittedAt,
    ).toEqual(row.submittedAt);
    expect(send.mock.calls.at(-1)?.[0].text).toContain(
      emailDeadline({ at: row.verificationDueAt!, timeZone: await getProgramTimeZone(db) }, { en: "Verification deadline", zh: "验证截止时间" }),
    );
    await resendSurvey(db, email);
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .verificationDueAt,
    ).toEqual(row.verificationDueAt);
    await confirmSurvey(db, lastToken(), password);
    expect(await db.tutee.count()).toBe(1);
    expect(await db.pairingTutee.count()).toBe(1);
    expect(
      await expireStudentRequests(db, new Date(+row.verificationDueAt! + 1)),
    ).toBe(0);
  });
  it("expires exactly at the deadline, cannot reactivate, and requires a fresh request", async () => {
    const { row } = await assigned();
    const expiredToken = lastToken();
    expect(
      await expireStudentRequests(db, new Date(+row.verificationDueAt! - 1)),
    ).toBe(0);
    expect(await expireStudentRequests(db, row.verificationDueAt!)).toBe(1);
    expect(await expireStudentRequests(db, row.verificationDueAt!)).toBe(0);
    expect(await db.pairingTutee.count()).toBe(0);
    await expect(
      confirmSurvey(db, expiredToken, password),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      db.studentSurvey.update({
        where: { id: row.id },
        data: { state: "OPEN" },
      }),
    ).rejects.toThrow();
    await expect(
      db.tutee.update({
        where: { id: row.tuteeId! },
        data: { status: "ACTIVE" },
      }),
    ).rejects.toThrow();
    await submitSurvey(db, input());
    const fresh = await db.studentSurvey.findFirstOrThrow({
      where: { state: "OPEN" },
    });
    expect(fresh.id).not.toBe(row.id);
    expect(+fresh.submittedAt).toBeGreaterThan(+row.submittedAt);
    await confirmSurvey(db, lastToken(), password);
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .state,
    ).toBe("DISQUALIFIED");
  });
  it("edits only availability without changing original evidence, priority, or assignment", async () => {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    await db.timeSlot.create({
      data: {
        id: "other-slot",
        label: "Tuesday",
        dayOfWeek: 2,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
    });
    await editStudentAvailability(db, user.id, row.id, ["other-slot"], 0);
    const edited = await db.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(edited.payload).toEqual(row.payload);
    expect(edited.submittedAt).toEqual(row.submittedAt);
    expect(edited.editedAt).not.toBeNull();
    expect(await db.pairingTutee.count()).toBe(1);
    expect((await studentRequestRows(db))[0]?.editedAt).not.toBeNull();
    // Reverting availability back to the original slot clears editedAt.
    await editStudentAvailability(
      db,
      user.id,
      row.id,
      ["survey-slot"],
      edited.currentVersion,
    );
    const reverted = await db.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(reverted.editedAt).toBeNull();
    expect((await studentRequestRows(db))[0]?.editedAt).toBeNull();
    // Historical rows falsely stamped with editedAt despite matching original answers are hidden on read.
    await db.studentSurvey.update({
      where: { id: row.id },
      data: { editedAt: new Date("2026-10-20T00:00:00Z") },
    });
    expect((await studentRequestRows(db))[0]?.editedAt).toBeNull();
    await editStudentAvailability(
      db,
      user.id,
      row.id,
      ["other-slot"],
      reverted.currentVersion,
    );
    const caller = createCallerFactory(studentWorkflowRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: user.id },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    });
    // Omitting expectedVersion is rejected so callers cannot bypass optimistic concurrency.
    await expect(
      caller.editAvailability({
        id: row.id,
        slotIds: ["survey-slot"],
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Stale expectedVersion fails closed with CONFLICT.
    await expect(
      caller.editAvailability({
        id: row.id,
        slotIds: ["survey-slot"],
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller.editAvailability({
        id: row.id,
        slotIds: ["other-slot"],
        expectedVersion: reverted.currentVersion + 1,
        firstChoiceId: "changed",
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      editStudentAvailability(db, "intruder", row.id, ["survey-slot"], 0),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("starts the same fixed deadline in the generic admin roster editor and preserves it on edits", async () => {
    await submitSurvey(db, input());
    const row = await db.studentSurvey.findFirstOrThrow();
    const { materializeStudent } = await import("./student-survey");
    const profile = await db.$transaction((tx) => materializeStudent(tx, row));
    const tutor = await db.tutor.create({
      data: { englishName: "Roster Tutor", status: "ACTIVE" },
    });
    await db.$transaction((tx) =>
      approveQualification(tx, tutor.id, "survey-math", "manager"),
    );
    const caller = createCallerFactory(adminRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: "manager" },
        role: "ADMIN",
        tutorId: null,
        expires: "2099-01-01",
      },
    });
    const pairing = await caller.createPairing({
      tutorId: tutor.id,
      timeSlotId: "survey-slot",
      subject: "Mathematics",
      tuteeIds: [profile.id],
    });
    const stamped = await db.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(+stamped.verificationDueAt! - +stamped.firstAssignedAt!).toBe(
      VERIFICATION_WEEK_MS,
    );
    await caller.updatePairing({
      id: pairing.id,
      tutorId: tutor.id,
      timeSlotId: "survey-slot",
      subject: "Mathematics",
      tuteeIds: [profile.id],
    });
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .verificationDueAt,
    ).toEqual(stamped.verificationDueAt);
    await expireStudentRequests(db, stamped.verificationDueAt!);
    await expect(
      caller.updatePairing({
        id: pairing.id,
        tutorId: tutor.id,
        timeSlotId: "survey-slot",
        subject: "Mathematics",
        tuteeIds: [profile.id],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
  it("recalls unassigned requests to processed history and notifies management", async () => {
    const manager = await db.user.create({
      data: { email: "manager@example.test", role: "ADMIN" },
    });
    await submitSurvey(db, input());
    await confirmSurvey(db, lastToken(), password);
    const row = await db.studentSurvey.findFirstOrThrow();
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    await recallStudentRequest(
      db,
      user.id,
      row.id,
      await ready("RECALL", row.id, user.id),
    );
    expect((await studentRequestRows(db))[0]?.state).toBe("RECALLED");
    expect(
      await db.notification.count({ where: { userId: manager.id } }),
    ).toBeGreaterThan(0);
    await expect(
      recallStudentRequest(
        db,
        user.id,
        row.id,
        await ready("RECALL", row.id, user.id),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await submitSurvey(db, input());
    expect(await db.studentSurvey.count()).toBe(2);
  });
  it("rejects recall after assignment and leaves assignments intact while an abort awaits review", async () => {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    await expect(
      recallStudentRequest(
        db,
        user.id,
        row.id,
        await ready("RECALL", row.id, user.id),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await applyStudentAbort(
      db,
      user.id,
      row.id,
      "Cannot continue",
      await ready("ABORT", row.id, user.id),
    );
    expect(await db.pairingTutee.count()).toBe(1);
    const review = await db.studentRequestReview.findFirstOrThrow();
    expect(
      (await readStudentSignupRestriction(db, row.intakeTermId, user.id)).blocked,
    ).toBe(false);
    await resolveStudentReview(
      db,
      "manager",
      review.id,
      true,
      await ready("APPROVE", review.id),
    );
    expect(await db.pairingTutee.count()).toBe(0);
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .state,
    ).toBe("ABORTED");
    expect(
      (await readStudentSignupRestriction(db, row.intakeTermId, user.id)).blocked,
    ).toBe(true);
    await expect(submitSurvey(db, input())).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db.term.updateMany({ data: { active: false } });
    const nextTerm = await db.term.create({
      data: { name: "Next", schoolYear: "26-27", quarter: "Q2", active: true },
    });
    expect(
      (await readStudentSignupRestriction(db, nextTerm.id, user.id)).blocked,
    ).toBe(false);
    await expect(submitSurvey(db, input())).resolves.toMatchObject({
      ok: true,
    });
  });
  it("declining an abort leaves the student eligible and assigned", async () => {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    await applyStudentAbort(
      db,
      user.id,
      row.id,
      "Reason",
      await ready("ABORT", row.id, user.id),
    );
    const review = await db.studentRequestReview.findFirstOrThrow();
    const manual = await captureRecoveryCheckpoint(
      db,
      { adapter: "STUDENT_WORKFLOW", sourceId: row.id },
      { id: "manager" },
    );
    const beforeDecision = await db.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    await resolveStudentReview(
      db,
      "manager",
      review.id,
      false,
      await ready("DENY", review.id),
    );
    // Denial changes the review, not StudentSurvey. Both roots must capture its
    // notices from that exact decision rather than reporting an empty inventory.
    expect(
      await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }),
    ).toEqual(beforeDecision);
    const automatic = await db.recoveryCheckpoint.findFirstOrThrow({
      where: {
        adapter: "STUDENT_WORKFLOW",
        sourceId: row.id,
        id: { not: manual.checkpointId },
      },
      orderBy: { createdAt: "desc" },
    });
    const manualPlan = await inspectRecoveryCheckpoint(db, manual);
    const automaticPlan = await inspectRecoveryCheckpoint(db, {
      checkpointId: automatic.id,
    });
    expect(manualPlan.delivery.coverage).toBe("COMPLETE");
    expect(manualPlan.delivery.effects.length).toBeGreaterThan(0);
    const physical = (plan: typeof manualPlan) =>
      plan.delivery.effects
        .map(
          (effect) =>
            `${effect.notificationId ?? ""}:${effect.deliveryId ?? ""}`,
        )
        .sort();
    expect(physical(manualPlan)).toEqual(physical(automaticPlan));
    expect(await db.pairingTutee.count()).toBe(1);
    expect(await db.studentQuarterBlock.count()).toBe(0);
    expect(
      (await readStudentSignupRestriction(db, row.intakeTermId, user.id)).blocked,
    ).toBe(false);
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .state,
    ).toBe("OPEN");
  });
  it("requires a tutor-owned schedule rejection and releases only that assignment after approval", async () => {
    const { row, tutor, tutorUser, pairing } = await assigned(true);
    // A second subject must survive approval of the first subject's schedule conflict.
    const second = await db.pairing.create({
      data: {
        scheduleConfirmed: true,
        tutorId: tutor.id,
        termId: row.intakeTermId,
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 990,
        tutees: { create: { tuteeId: row.tuteeId! } },
      },
    });
    const target = pairing.id + ":" + row.tuteeId;
    await expect(
      applyScheduleRejection(
        db,
        tutorUser.id,
        "wrong-tutor",
        row.tuteeId!,
        pairing.id,
        "No common time",
        await ready("SCHEDULE", target, tutorUser.id),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await applyScheduleRejection(
      db,
      tutorUser.id,
      tutor.id,
      row.tuteeId!,
      pairing.id,
      "No common time",
      await ready("SCHEDULE", target, tutorUser.id),
    );
    expect(await db.pairingTutee.count()).toBe(2);
    const review = await db.studentRequestReview.findFirstOrThrow();
    await resolveStudentReview(
      db,
      "manager",
      review.id,
      true,
      await ready("APPROVE", review.id),
    );
    expect(await db.pairingTutee.count()).toBe(1);
    expect(
      await db.pairingTutee.count({ where: { pairingId: second.id } }),
    ).toBe(1);
    const current = await db.studentSurvey.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(current.state).toBe("OPEN");
    expect(current.submittedAt).toEqual(row.submittedAt);
    expect(current.firstAssignedAt).toEqual(row.firstAssignedAt);
    expect(await db.studentQuarterBlock.count()).toBe(0);
  });
  it.each(["STAFF", "SELF_SERVICE", "UNKNOWN"] as const)(
    "preserves %s provenance while explicit owners withdraw and staff approval blocks repeat signup",
    async (signupSource) => {
      const { row, owner } = await assignedManual(signupSource);
      const other = await db.user.create({
        data: { email: "different@example.test", role: "STUDENT" },
      });
      const target = `legacy:${row.tuteeId}`;
      await expect(
        applyLegacyStudentWithdrawal(
          db,
          other.id,
          row.tuteeId,
          "Leaving",
          await ready("ABORT", target, other.id),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await applyLegacyStudentWithdrawal(
        db,
        owner.id,
        row.tuteeId,
        "Leaving",
        await ready("ABORT", target, owner.id),
      );
      expect(await db.pairingTutee.count()).toBe(1);
      const review = await db.studentRequestReview.findFirstOrThrow();
      expect(review.kind).toBe("STUDENT_ABORT");
      expect(review.surveyId).toBeNull();
      await resolveStudentReview(
        db,
        "manager",
        review.id,
        true,
        await ready("APPROVE", review.id),
      );
      expect(await db.pairingTutee.count()).toBe(0);
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: row.tuteeId } }))
          .status,
      ).toBe("INACTIVE");
      expect(await db.studentQuarterBlock.findFirstOrThrow()).toMatchObject({
        userId: owner.id,
        legacyTuteeId: row.tuteeId,
        surveyId: null,
      });
      expect(
        (await readStudentSignupRestriction(db, "survey-term", owner.id)).blocked,
      ).toBe(true);
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: row.tuteeId } }))
          .signupSource,
      ).toBe(signupSource);
      await expect(submitSurvey(db, input())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    },
  );
  it("declining a manual student withdrawal leaves the student assigned", async () => {
    const { row, owner } = await assignedManual("STAFF");
    await applyLegacyStudentWithdrawal(
      db,
      owner.id,
      row.tuteeId,
      "Leaving",
      await ready("ABORT", `legacy:${row.tuteeId}`, owner.id),
    );
    const review = await db.studentRequestReview.findFirstOrThrow();
    await resolveStudentReview(
      db,
      "manager",
      review.id,
      false,
      await ready("DENY", review.id),
    );
    expect(await db.pairingTutee.count()).toBe(1);
    expect(await db.studentQuarterBlock.count()).toBe(0);
    expect(
      (
        await db.studentRequestReview.findUniqueOrThrow({
          where: { id: review.id },
        })
      ).state,
    ).toBe("DENIED");
  });
  it("supports schedule review for existing students without a survey and rejects duplicate or stale approvals", async () => {
    // Legacy means no original intake or execution map ever existed. Deleting a
    // modern intake cannot erase its durable authority tombstone.
    const tutor = await db.tutor.create({
      data: { englishName: "Legacy Tutor", status: "ACTIVE" },
    });
    const tutorUser = await db.user.create({
      data: {
        email: "legacy-tutor@example.test",
        role: "TUTOR",
        tutorId: tutor.id,
      },
    });
    const tutorPolicy = await currentPolicy(db, "tutor-policy");
    await db.policyAcceptance.create({
      data: {
        userId: tutorUser.id,
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Legacy Tutor",
      },
    });
    const student = await db.tutee.create({
      data: { englishName: "Legacy Student", status: "ACTIVE" },
    });
    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: "survey-term",
        subject: "Mathematics",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: { create: { tuteeId: student.id } },
      },
    });
    const row = { tuteeId: student.id, intakeTermId: "survey-term" };
    const target = `${pairing.id}:${row.tuteeId}`;
    const apply = async () =>
      applyScheduleRejection(
        db,
        tutorUser.id,
        tutor.id,
        row.tuteeId,
        pairing.id,
        "No common time",
        await ready("SCHEDULE", target, tutorUser.id),
      );
    await apply();
    await expect(apply()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    const review = await db.studentRequestReview.findFirstOrThrow();
    expect(review.surveyId).toBeNull();
    expect(review.legacyIntakeTermId).toBe(row.intakeTermId);
    await resolveStudentReview(
      db,
      "manager",
      review.id,
      true,
      await ready("APPROVE", review.id),
    );
    expect(await db.pairingTutee.count()).toBe(0);
    expect(await db.studentQuarterBlock.count()).toBe(0);
    await expect(
      resolveStudentReview(
        db,
        "manager",
        review.id,
        true,
        await ready("APPROVE", review.id),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
  it("does not revive legacy schedule authority when a mapped original intake is deleted", async () => {
    const { row, tutor, tutorUser, pairing } = await assigned(true);
    await db.studentSurvey.delete({ where: { id: row.id } });
    await expect(
      applyScheduleRejection(
        db,
        tutorUser.id,
        tutor.id,
        row.tuteeId!,
        pairing.id,
        "No common time",
        await ready("SCHEDULE", `${pairing.id}:${row.tuteeId}`, tutorUser.id),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.studentRequestReview.count()).toBe(0);
    expect(await db.pairingTutee.count()).toBe(1);
    expect(
      await db.studentRequestExecutionAssignment.count({
        where: { surveyId: row.id },
      }),
    ).toBe(1);
  });
  it("requires the latest policy on login without changing priority or assignments", async () => {
    const { row } = await assigned(true);
    const user = await db.user.findUniqueOrThrow({ where: { email } });
    expect(await studentPolicyStatus(db, user.id)).toBeNull();
    await db.policyDocument.updateMany({
      data: { body: "Updated student policy" },
    });
    const policy = await studentPolicyStatus(db, user.id);
    if (policy?.state !== "review")
      throw new Error("Expected a published policy review");
    expect(policy).not.toBeNull();
    await expect(
      editStudentAvailability(
        db,
        user.id,
        row.id,
        ["survey-slot"],
        row.currentVersion,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const ticket = await ready("POLICY", policy.revision, user.id);
    await acceptStudentPolicy(db, user.id, policy.revision, ticket);
    expect(await studentPolicyStatus(db, user.id)).toBeNull();
    expect(
      (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
        .submittedAt,
    ).toEqual(row.submittedAt);
    expect(await db.pairingTutee.count()).toBe(1);
    expect(
      await db.policyAcceptance.count({ where: { userId: user.id } }),
    ).toBe(2);
  });
  it("blocks students from management workflow data and decisions", async () => {
    await db.user.create({
      data: {
        id: "student",
        email: "student-fixture@example.test",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
      },
    });
    const caller = createCallerFactory(studentWorkflowRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: "student" },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    });
    await expect(caller.adminRequests()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.resolveReview({ id: "review", approve: true, ticket: "ticket" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

it("rejects student signup for an already retired email without creating a request", async () => {
  await db.user.create({
    data: {
      id: "surviving-student",
      email: "survivor@example.test",
      role: "STUDENT",
    },
  });
  await db.user.create({
    data: { email, role: "STUDENT", mergedIntoId: "surviving-student" },
  });
  await expect(submitSurvey(db, input())).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await db.studentSurvey.count()).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("refuses an old signup link after its passwordless account is retired", async () => {
  await db.user.create({
    data: {
      id: "surviving-student",
      email: "survivor@example.test",
      role: "STUDENT",
    },
  });
  const account = await db.user.create({
    data: { email, role: "STUDENT", passwordHash: null },
  });
  await submitSurvey(db, input());
  const token = lastToken();
  await db.user.update({
    where: { id: account.id },
    data: { mergedIntoId: "surviving-student" },
  });
  await expect(inspectSurvey(db, token)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(confirmSurvey(db, token, password)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(
    await db.user.findUniqueOrThrow({
      where: { id: account.id },
      omit: { passwordHash: false },
    }),
  ).toMatchObject({
    passwordHash: null,
    studentId: null,
    mergedIntoId: "surviving-student",
  });
  expect((await db.studentSurvey.findFirstOrThrow()).confirmedAt).toBeNull();
});

it("preserves all four name fields when staff materialize an intake before account confirmation", async () => {
  await submitSurvey(db, {
    ...input(),
    englishName: "Alexander Chen",
    firstName: "Alexander",
    lastName: "Chen",
    preferredName: "Alex",
    alternativeNames: "陈晓明",
  });
  const row = await db.studentSurvey.findFirstOrThrow();
  const { materializeStudent } = await import("./student-survey");
  const profile = await db.$transaction((tx) => materializeStudent(tx, row));
  // Current profiles use the preferred-name default; submitted evidence retains its original names.
  expect(profile.personId).toBeTruthy();
  expect(
    await db.person.findUniqueOrThrow({ where: { id: profile.personId! } }),
  ).toMatchObject({ primaryUserId: null });
  expect(
    await db.studentProfileOwnership.findUnique({
      where: { tuteeId: profile.id },
    }),
  ).toBeNull();
  expect(profile).toMatchObject({
    firstName: "Alexander",
    lastName: "Chen",
    preferredName: "Alex",
    alternativeNames: "陈晓明",
    englishName: "Alex Chen",
  });
  expect(
    (await db.studentSurvey.findUniqueOrThrow({ where: { id: row.id } }))
      .payload,
  ).toEqual(row.payload);
  expect(await db.user.findUnique({ where: { email } })).toBeNull();
});

it("blocks pre-send resend delivery when verificationDueAt <= now even if expiry sweeper is suppressed (#1013)", async () => {
  await submitSurvey(db, input());
  const row = await db.studentSurvey.findFirstOrThrow();
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { verificationDueAt: new Date(Date.now() - 60_000) },
  });
  send.mockClear();
  const publicResult = await approvalScope.run("suppressed", () =>
    resendSurvey(db, email, false),
  );
  const staffResult = await approvalScope.run("suppressed", () =>
    resendSurveyResult(db, email, false),
  );
  expect(publicResult).toBe(true);
  expect(staffResult).toEqual({ emailSent: false });
  expect(send).not.toHaveBeenCalled();
});

it("clamps expiresAt and email copy when less than 24h remain before verificationDueAt (#1013)", async () => {
  await submitSurvey(db, input());
  const row = await db.studentSurvey.findFirstOrThrow();
  const dueSoon = new Date(Date.now() + 2 * 3_600_000);
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { verificationDueAt: dueSoon },
  });
  send.mockClear();
  expect(await resendSurvey(db, email, false)).toBe(true);
  const updated = await db.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  expect(updated.expiresAt.getTime()).toBeLessThanOrEqual(dueSoon.getTime());
  const message = send.mock.lastCall![0];
  const timeZone = await getProgramTimeZone(db);
  expect(message.text).not.toContain("24 hours");
  expect(message.text).toContain(
    emailDeadline(
      { at: dueSoon, timeZone },
      { en: "Code expires", zh: "验证码有效期至" },
      "en",
    ),
  );
});

it("serializes concurrent resends so no competing code arrives dead-on-arrival (#1013)", async () => {
  await submitSurvey(db, input());
  send.mockClear();
  let releaseFirstSend!: () => void;
  const firstSendStarted = new Promise<void>((resolve) => {
    send.mockImplementationOnce(async () => {
      resolve();
      await new Promise<void>((done) => {
        releaseFirstSend = done;
      });
    });
  });
  const firstPromise = resendSurvey(db, email, false);
  await firstSendStarted;
  const secondResult = await resendSurvey(db, email, false);
  releaseFirstSend();
  const firstResult = await firstPromise;

  expect(firstResult).toBe(true);
  expect(secondResult).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  // The newest (and only) delivered token must confirm the survey cleanly.
  await expect(confirmSurvey(db, lastToken(), password)).resolves.toEqual({
    ok: true,
  });
});

it("confirmSurvey rejects confirming an unconfirmed OPEN survey whose materialized Tutee is INACTIVE without confirming or promoting a VIEWER user (#1466)", async () => {
  await submitSurvey(db, input());
  const row = await db.studentSurvey.findFirstOrThrow();
  const tutee = await db.tutee.create({
    data: {
      englishName: "Removed Unconfirmed Tutee",
      email,
      preferredContact: "Email",
      firstChoiceId: "survey-math",
      intakeTermId: row.intakeTermId,
      signupSource: "SELF_SERVICE",
      status: "INACTIVE",
    },
  });
  await db.studentSurvey.update({
    where: { id: row.id },
    data: { tuteeId: tutee.id },
  });
  const viewer = await db.user.create({
    data: {
      id: "viewer-inactive-confirm",
      email,
      name: "Viewer User",
      role: "VIEWER",
      tuteeMember: false,
      emailVerifiedAt: new Date(),
      passwordHash: "existing-hash",
    },
  });

  await expect(
    confirmSurvey(db, row.tokenHash, undefined, {
      tokenIsDigest: true,
      authenticatedUserId: viewer.id,
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
    message: "SIGNUP_EDIT_CLOSED",
  });

  const afterSurvey = await db.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  expect(afterSurvey.confirmedAt).toBeNull();
  const afterViewer = await db.user.findUniqueOrThrow({
    where: { id: viewer.id },
  });
  expect(afterViewer).toMatchObject({
    role: "VIEWER",
    studentId: null,
    tuteeMember: false,
  });
  expect(
    await db.policyAcceptance.count({ where: { userId: viewer.id } }),
  ).toBe(0);
});
import { emailDeadline } from "./email/direct-email-copy";
import { getProgramTimeZone } from "./program/time-zone-reader";
import { resetTestDatabase } from "~/test/db-reset";
