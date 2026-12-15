import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/rate-limit", () => ({ rateLimit: () => ({ ok: true }) }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn().mockResolvedValue(undefined) },
  isEmailDeliveryAvailable: () => true,
}));
import { db } from "./db";
import { createCaller } from "./api/root";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { currentPolicy } from "./policy-acceptance";
import { policyActionTarget } from "~/lib/policy-evidence";
import * as transactions from "./transactions";
import {
  acceptStudentPolicy,
  applyScheduleRejection,
  applyStudentAbort,
  editStudentAvailability,
  prepareStudentAction,
  recallStudentRequest,
} from "./student-workflow";
import {
  editOwnedStudentSignup,
  inspectOwnedStudentSignup,
  studentSignupAnswersInput,
} from "./student-signup-editor";
import { lockedOwnedSignup } from "./student-signup-state";
import { stageStudentSignupIntent } from "./student-signup-intents";
import { submitSignedInStudentSignup } from "./student-signup-signed-in";
import { confirmSurvey, submitSurvey, surveyInput } from "./student-survey";
import { applyLegacyStudentWithdrawal } from "./legacy-student-withdrawal";
import { emailSender } from "./email/sender";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

// eslint-disable-next-line @typescript-eslint/unbound-method
const send = vi.mocked(emailSender.send);

function callerFor(
  id: string,
  role: Session["role"] = "STUDENT",
  tutorId: string | null = null,
  historyAccessRevision?: number,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: id, email: `${id}@example.test` },
      role,
      tutorId,
      sessionVersion: 0,
      ...(historyAccessRevision !== undefined ? { historyAccessRevision } : {}),
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function readyTicket(
  userId: string,
  action: Parameters<typeof prepareStudentAction>[2],
  target: string,
) {
  const prepared = await prepareStudentAction(db, userId, action, target);
  await db.studentActionConfirmation.update({
    where: { id: prepared.id },
    data: { readyAt: new Date(0) },
  });
  return prepared.id;
}

async function seedPolicies() {
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Policy",
        body: "Tutee rules v1.",
        version: "1",
      },
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Tutor rules v1.",
        version: "1",
      },
    ],
  });
  return {
    tuteePolicy: await currentPolicy(db, "tutee-policy"),
    tutorPolicy: await currentPolicy(db, "tutor-policy"),
  };
}

async function acceptCurrent(userId: string, slug: "tutee-policy" | "tutor-policy") {
  const policy = await currentPolicy(db, slug);
  await db.policyAcceptance.upsert({
    where: { userId_slug_revision: { userId, slug, revision: policy.revision } },
    update: {},
    create: {
      userId,
      slug,
      revision: policy.revision,
      snapshot: policy.documents,
      signature: userId,
    },
  });
  return policy;
}

function spyLockOrder() {
  const keys: string[] = [];
  const original = transactions.lockEntity;
  const spy = vi
    .spyOn(transactions, "lockEntity")
    .mockImplementation(async (tx, key) => {
      keys.push(key);
      await original(tx, key);
    });
  return { keys, restore: () => spy.mockRestore() };
}

beforeEach(async () => {
  await resetTestDatabase(db);
  send.mockReset().mockResolvedValue(undefined);
  await db.term.create({
    data: {
      id: "term-1",
      name: "Autumn 2026",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  await db.subject.createMany({
    data: [
      { id: "math", name: "Mathematics", active: true },
      { id: "science", name: "Science", active: true },
    ],
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: "mon",
        label: "Monday",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
      {
        id: "tue",
        label: "Tuesday",
        dayOfWeek: 2,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
      {
        id: "wed",
        label: "Wednesday",
        dayOfWeek: 3,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
    ],
  });
  await db.user.create({
    data: {
      id: "admin-1",
      email: "admin-1@example.test",
      name: "Admin One",
      role: "ADMIN",
      emailVerifiedAt: new Date(),
    },
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("Issue #1169: student.acceptanceRecords publishedPolicy safety", () => {
  it("returns published: false cleanly when an English policy body is whitespace-only or missing", async () => {
    await db.policyDocument.create({
      data: {
        slug: "tutee-policy",
        locale: "en",
        title: "Blank Policy",
        body: "   \n\t  ",
        version: "1",
      },
    });
    const tutor = await db.tutor.create({
      data: { id: "tutor-blank", englishName: "Tutor Blank", status: "ACTIVE" },
    });
    await db.user.create({
      data: {
        id: "member-1",
        email: "member-1@example.test",
        name: "Member One",
        role: "TUTOR",
        tutorId: tutor.id,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
    });
    const records = await callerFor("admin-1", "ADMIN", null, 0).student.acceptanceRecords({
      userId: "member-1",
    });
    expect(records.current).toEqual(
      expect.arrayContaining([
        { slug: "tutee-policy", documents: [], acceptedAt: null, published: false },
        { slug: "tutor-policy", documents: [], acceptedAt: null, published: false },
      ]),
    );
  });
});

describe("Issue #1170: student.feedback, student.appeal, policyStatus, rejectSchedule, and policy fencing", () => {
  it("enforces current-revision tutee-policy on student.feedback and student.appeal for non-tutor tutees while exempting departed tutees", async () => {
    await seedPolicies();
    const tutor = await db.tutor.create({
      data: { id: "tutor-fb", englishName: "Tutor FB", status: "ACTIVE" },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "tutee-fb",
        englishName: "Student FB",
        email: "student-fb@example.test",
        status: "ACTIVE",
        intakeTermId: "term-1",
      },
    });
    await db.user.create({
      data: {
        id: "student-fb",
        email: "student-fb@example.test",
        name: "Student FB",
        role: "STUDENT",
        studentId: tutee.id,
        tuteeMember: true,
        tutorId: null,
        emailVerifiedAt: new Date(),
      },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: tutee.id, userId: "student-fb" },
    });
    const pairing = await db.pairing.create({
      data: {
        id: "pair-fb",
        tutorId: tutor.id,
        termId: "term-1",
        subject: "Mathematics",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1020,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
    const session = await db.session.create({
      data: {
        id: "sess-fb",
        pairingId: pairing.id,
        tutorId: tutor.id,
        date: new Date("2026-10-05T00:00:00Z"),
        startMin: 960,
        endMin: 1020,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 60,
        shFactor: 1,
        shCount: 1,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
    const card = await db.disciplinaryCard.create({
      data: {
        id: "card-fb",
        tuteeId: tutee.id,
        color: "YELLOW",
        reviewStatus: "VALID",
        reason: "Late arrival",
      },
    });
    const student = callerFor("student-fb", "STUDENT", null, 0);

    // Unaccepted tutee-policy blocks both feedback and appeal for non-tutor tutees.
    await expect(
      student.student.feedback({
        sessionId: session.id,
        rating: 5,
        body: "Helpful session",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      student.student.appeal({ cardId: card.id, body: "I was on time" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Accepting v1 then updating policy to v2 still rejects stale acceptance.
    await acceptCurrent("student-fb", "tutee-policy");
    await db.policyDocument.updateMany({
      where: { slug: "tutee-policy", locale: "en" },
      data: { body: "Tutee rules v2.", version: "2" },
    });
    await expect(
      student.student.feedback({
        sessionId: session.id,
        rating: 5,
        body: "Helpful session",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      student.student.appeal({ cardId: card.id, body: "I was on time" }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Accepting v2 succeeds and acquires policy:tutee-policy in canonical lock order.
    await acceptCurrent("student-fb", "tutee-policy");
    const fbLocks = spyLockOrder();
    try {
      await student.student.feedback({
        sessionId: session.id,
        rating: 5,
        body: "Helpful session",
      });
    } finally {
      fbLocks.restore();
    }
    expect(fbLocks.keys).toEqual([
      "identity:username-namespace",
      "policy:tutee-policy",
      `student-feedback:${tutee.id}:${session.id}`,
    ]);

    const appealLocks = spyLockOrder();
    try {
      await student.student.appeal({ cardId: card.id, body: "I was on time" });
    } finally {
      appealLocks.restore();
    }
    expect(appealLocks.keys).toEqual([
      "program:period",
      "identity:username-namespace",
      "policy:tutee-policy",
      `tutee:${tutee.id}`,
    ]);

    // Departed tutee remains allowed to submit feedback/appeal without accepting v3.
    await db.policyDocument.updateMany({
      where: { slug: "tutee-policy", locale: "en" },
      data: { body: "Tutee rules v3.", version: "3" },
    });
    await db.schoolDeparture.create({
      data: { userId: "student-fb", reason: "GRADUATED", source: "HEAD" },
    });
    await db.user.update({
      where: { id: "student-fb" },
      data: { tuteeMember: false },
    });
    const card2 = await db.disciplinaryCard.create({
      data: {
        id: "card-fb-2",
        tuteeId: tutee.id,
        color: "RED",
        reviewStatus: "VALID",
        reason: "Historical card",
      },
    });
    await expect(
      student.student.feedback({
        sessionId: session.id,
        rating: 4,
        body: "Updated feedback after departure",
      }),
    ).resolves.toMatchObject({ rating: 4 });
    await expect(
      student.student.appeal({ cardId: card2.id, body: "Historical appeal" }),
    ).resolves.toEqual({ ok: true });
  });

  it("passes ctx.session.historyAccessRevision into studentWorkflow.policyStatus", async () => {
    await seedPolicies();
    await db.user.create({
      data: {
        id: "hist-student",
        email: "hist-student@example.test",
        name: "History Student",
        role: "STUDENT",
        tuteeMember: true,
        emailVerifiedAt: new Date(),
        historyAccessRevision: 2,
      },
    });
    // Matching revision returns the required review.
    await expect(
      callerFor("hist-student", "STUDENT", null, 2).studentWorkflow.policyStatus(),
    ).resolves.toMatchObject({ state: "review", slug: "tutee-policy" });
    // Stale revision (1 != 2) returns null.
    await expect(
      callerFor("hist-student", "STUDENT", null, 1).studentWorkflow.policyStatus(),
    ).resolves.toBeNull();
    // Missing revision defaults to 0 (!= 2) and returns null.
    await expect(
      callerFor("hist-student", "STUDENT", null, undefined).studentWorkflow.policyStatus(),
    ).resolves.toBeNull();
  });

  it("enforces current-revision tutor-policy under policy:tutor-policy on studentWorkflow.rejectSchedule", async () => {
    await seedPolicies();
    const tutor = await db.tutor.create({
      data: { id: "tutor-rej", englishName: "Tutor Rej", status: "ACTIVE" },
    });
    await db.user.create({
      data: {
        id: "tutor-rej-user",
        email: "tutor-rej@example.test",
        name: "Tutor Rej",
        role: "TUTOR",
        tutorId: tutor.id,
        emailVerifiedAt: new Date(),
      },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "tutee-rej",
        englishName: "Tutee Rej",
        status: "ACTIVE",
        intakeTermId: "term-1",
      },
    });
    const pairing = await db.pairing.create({
      data: {
        id: "pair-rej",
        tutorId: tutor.id,
        termId: "term-1",
        subject: "Mathematics",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1020,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
    const target = `${pairing.id}:${tutee.id}`;
    const tutorCaller = callerFor("tutor-rej-user", "TUTOR", tutor.id, 0);

    // Unaccepted tutor-policy is rejected.
    await expect(
      tutorCaller.studentWorkflow.rejectSchedule({
        tuteeId: tutee.id,
        pairingId: pairing.id,
        reason: "Schedule mismatch",
        ticket: await readyTicket("tutor-rej-user", "SCHEDULE", target),
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Stale tutor-policy is rejected.
    await acceptCurrent("tutor-rej-user", "tutor-policy");
    await db.policyDocument.updateMany({
      where: { slug: "tutor-policy", locale: "en" },
      data: { body: "Tutor rules v2.", version: "2" },
    });
    await expect(
      tutorCaller.studentWorkflow.rejectSchedule({
        tuteeId: tutee.id,
        pairingId: pairing.id,
        reason: "Schedule mismatch",
        ticket: await readyTicket("tutor-rej-user", "SCHEDULE", target),
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Current tutor-policy succeeds and locks policy:tutor-policy before legacy-student.
    await acceptCurrent("tutor-rej-user", "tutor-policy");
    const locks = spyLockOrder();
    try {
      await expect(
        applyScheduleRejection(
          db,
          "tutor-rej-user",
          tutor.id,
          tutee.id,
          pairing.id,
          "Schedule mismatch",
          await readyTicket("tutor-rej-user", "SCHEDULE", target),
        ),
      ).resolves.toEqual({ ok: true });
    } finally {
      locks.restore();
    }
    expect(locks.keys).toEqual([
      "program:period",
      "identity:username-namespace",
      "policy:tutor-policy",
      `legacy-student:${tutee.id}`,
    ]);
  });
});

describe("Issue #1171: read-only inspectOwnedStudentSignup, canonical lock order, actor guards, and account-profile mutex", () => {
  async function signupFixture() {
    const { tuteePolicy } = await seedPolicies();
    const payload = surveyInput.parse({
      englishName: "Lock Student",
      email: "lock-student@example.test",
      preferredContact: "lock-student@example.test",
      firstChoiceId: "math",
      secondChoiceId: "science",
      slotIds: ["mon", "tue"],
      signatureName: "Lock Student",
      agreed: true,
      policyRevision: tuteePolicy.revision,
    });
    const tutee = await db.tutee.create({
      data: {
        id: "tutee-lock",
        englishName: "Lock Student",
        email: payload.email,
        preferredContact: payload.preferredContact,
        firstChoiceId: "math",
        secondChoiceId: "science",
        intakeTermId: "term-1",
        signupSource: "SELF_SERVICE",
        availabilities: { create: [{ slotId: "mon" }, { slotId: "tue" }] },
      },
    });
    await db.user.create({
      data: {
        id: "owner-lock",
        email: payload.email,
        name: "Lock Student",
        username: "lockstudent",
        role: "STUDENT",
        studentId: tutee.id,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: tutee.id, userId: "owner-lock" },
    });
    await acceptCurrent("owner-lock", "tutee-policy");
    const survey = await db.studentSurvey.create({
      data: {
        id: "survey-lock",
        email: payload.email,
        intakeTermId: "term-1",
        payload,
        policyRevision: tuteePolicy.revision,
        policySnapshot: tuteePolicy.documents,
        tuteeId: tutee.id,
        confirmedAt: new Date(),
        tokenHash: "c".repeat(64),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    return { tutee, survey, payload };
  }

  it("inspectOwnedStudentSignup runs in RepeatableRead with zero advisory or row locks and enforces read authorization", async () => {
    const { survey } = await signupFixture();
    const lockSpy = spyLockOrder();
    const isolations: Array<string | undefined> = [];
    const rawSql: string[] = [];
    const originalInTx = transactions.inTransaction;
    const inTxSpy = vi
      .spyOn(transactions, "inTransaction")
      .mockImplementation((client, work, options) => {
        isolations.push(options?.isolationLevel);
        return originalInTx(
          client,
          (tx) => {
            const wrapped = new Proxy(tx, {
              get(target, prop, receiver) {
                const value = Reflect.get(target, prop, receiver) as unknown;
                if (
                  (prop === "$queryRaw" || prop === "$executeRaw") &&
                  typeof value === "function"
                ) {
                  return (...args: unknown[]) => {
                    const first = args[0];
                    if (Array.isArray(first)) rawSql.push(first.join("?"));
                    return (value as (...a: unknown[]) => unknown).apply(
                      target,
                      args,
                    );
                  };
                }
                return typeof value === "function"
                  ? (value as (...a: unknown[]) => unknown).bind(target)
                  : value;
              },
            });
            return work(wrapped);
          },
          options,
        );
      });
    try {
      const ownerView = await callerFor(
        "owner-lock",
        "STUDENT",
        null,
        0,
      ).studentWorkflow.signup({ id: survey.id });
      const adminView = await callerFor(
        "admin-1",
        "ADMIN",
        null,
        0,
      ).studentWorkflow.managedSignup({ id: survey.id });
      expect(ownerView.id).toBe(survey.id);
      expect(adminView.id).toBe(survey.id);
      expect(isolations).toEqual(["RepeatableRead", "RepeatableRead"]);
      expect(lockSpy.keys).toEqual([]);
      expect(
        rawSql.filter((sql) => /FOR\s+(UPDATE|SHARE)|pg_advisory|LOCK\b/i.test(sql)),
      ).toEqual([]);
    } finally {
      inTxSpy.mockRestore();
      lockSpy.restore();
    }

    // Read-access authorization still rejects viewer/non-member/departed staff/voided,
    // while allowing a departed tutee to inspect their own historical signup.
    await db.user.create({
      data: {
        id: "viewer-lock",
        email: "viewer-lock@example.test",
        name: "Viewer Lock",
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
    });
    await expect(
      inspectOwnedStudentSignup(db, "viewer-lock", survey.id, false),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      inspectOwnedStudentSignup(db, "viewer-lock", survey.id, true),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.user.update({
      where: { id: "owner-lock" },
      data: { tuteeMember: false },
    });
    await expect(
      inspectOwnedStudentSignup(db, "owner-lock", survey.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.schoolDeparture.create({
      data: { userId: "owner-lock", reason: "GRADUATED", source: "HEAD" },
    });
    await expect(
      inspectOwnedStudentSignup(db, "owner-lock", survey.id),
    ).resolves.toMatchObject({ id: survey.id });
    // Test recoveryVoidedAt last because DB trigger forbids clearing recoveryVoidedAt once set.
    await db.user.update({
      where: { id: "owner-lock" },
      data: { recoveryVoidedAt: new Date() },
    });
    await expect(
      inspectOwnedStudentSignup(db, "owner-lock", survey.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.schoolDeparture.create({
      data: { userId: "admin-1", reason: "GRADUATED", source: "HEAD" },
    });
    await expect(
      inspectOwnedStudentSignup(db, "admin-1", survey.id, true),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("enforces canonical lock order and policy:tutee-policy fencing across editOwnedStudentSignup, editStudentAvailability, applyStudentAbort, and recallStudentRequest", async () => {
    const { survey, payload } = await signupFixture();

    const editLocks = spyLockOrder();
    try {
      await editOwnedStudentSignup(db, "owner-lock", {
        id: survey.id,
        expectedVersion: 0,
        clientKey: randomUUID(),
        answers: studentSignupAnswersInput.parse({
          ...payload,
          preferredContact: "Updated contact",
        }),
      });
    } finally {
      editLocks.restore();
    }
    const idxPeriod = editLocks.keys.indexOf("program:period");
    const idxNs = editLocks.keys.indexOf("identity:username-namespace");
    const idxProfile = editLocks.keys.indexOf("account-profile:owner-lock");
    const idxPolicy = editLocks.keys.indexOf("policy:tutee-policy");
    const idxCatalogue = editLocks.keys.indexOf("course-catalogue");
    const idxSurvey = editLocks.keys.indexOf(`student-survey:${survey.email}`);
    expect(idxPeriod).toBeGreaterThanOrEqual(0);
    expect(idxNs).toBeGreaterThan(idxPeriod);
    expect(idxProfile).toBeGreaterThan(idxNs);
    expect(idxPolicy).toBeGreaterThan(idxProfile);
    expect(idxCatalogue).toBeGreaterThan(idxPolicy);
    expect(idxSurvey).toBeGreaterThan(idxCatalogue);

    const availLocks = spyLockOrder();
    try {
      await editStudentAvailability(db, "owner-lock", survey.id, ["tue", "wed"], 1);
    } finally {
      availLocks.restore();
    }
    expect(availLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      availLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(availLocks.keys.indexOf("course-catalogue")).toBeGreaterThan(
      availLocks.keys.indexOf("policy:tutee-policy"),
    );

    const abortTicket = await readyTicket("owner-lock", "ABORT", survey.id);
    const abortLocks = spyLockOrder();
    try {
      // Unassigned request fails after acquiring locks in canonical order.
      await expect(
        applyStudentAbort(db, "owner-lock", survey.id, "Leaving", abortTicket),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    } finally {
      abortLocks.restore();
    }
    expect(abortLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      abortLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(
      abortLocks.keys.indexOf(`student-abort:${abortTicket}`),
    ).toBeGreaterThan(abortLocks.keys.indexOf("policy:tutee-policy"));

    const recallTicket = await readyTicket("owner-lock", "RECALL", survey.id);
    const recallLocks = spyLockOrder();
    try {
      await recallStudentRequest(db, "owner-lock", survey.id, recallTicket);
    } finally {
      recallLocks.restore();
    }
    expect(recallLocks.keys.indexOf("account-profile:owner-lock")).toBeGreaterThan(
      recallLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(recallLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      recallLocks.keys.indexOf("account-profile:owner-lock"),
    );
    expect(recallLocks.keys.indexOf("course-catalogue")).toBeGreaterThan(
      recallLocks.keys.indexOf("policy:tutee-policy"),
    );
  });

  it("acquires account-profile before catalogue and student-survey in confirmSurvey and policy before catalogue in submitSurvey", async () => {
    const { tuteePolicy } = await seedPolicies();
    await db.user.create({
      data: {
        id: "existing-applicant",
        email: "existing-applicant@example.test",
        name: "Existing Applicant",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
        passwordHash: "hashed-password",
      },
    });
    const submitLocks = spyLockOrder();
    try {
      await submitSurvey(
        db,
        surveyInput.parse({
          englishName: "Existing Applicant",
          email: "existing-applicant@example.test",
          preferredContact: "existing-applicant@example.test",
          firstChoiceId: "math",
          slotIds: ["mon"],
          signatureName: "Existing Applicant",
          agreed: true,
          policyRevision: tuteePolicy.revision,
        }),
      );
    } finally {
      submitLocks.restore();
    }
    expect(submitLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      submitLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(submitLocks.keys.indexOf("course-catalogue")).toBeGreaterThan(
      submitLocks.keys.indexOf("policy:tutee-policy"),
    );
    expect(
      submitLocks.keys.indexOf("student-survey:existing-applicant@example.test"),
    ).toBeGreaterThan(submitLocks.keys.indexOf("course-catalogue"));

    const token = /token=([a-f0-9]{64})/.exec(send.mock.calls.at(-1)?.[0].text ?? "")?.[1];
    expect(token).toBeTruthy();

    const confirmLocks = spyLockOrder();
    try {
      await confirmSurvey(db, token!);
    } finally {
      confirmLocks.restore();
    }
    const idxNs = confirmLocks.keys.indexOf("identity:username-namespace");
    const idxProfile = confirmLocks.keys.indexOf("account-profile:existing-applicant");
    const idxCatalogue = confirmLocks.keys.indexOf("course-catalogue");
    const idxSurvey = confirmLocks.keys.indexOf(
      "student-survey:existing-applicant@example.test",
    );
    expect(idxProfile).toBeGreaterThan(idxNs);
    expect(idxCatalogue).toBeGreaterThan(idxProfile);
    expect(idxSurvey).toBeGreaterThan(idxCatalogue);
  });

  it("acquires account-profile mutex before policy:<slug> and profileVersion increment in student.acceptPolicy and acceptStudentPolicy", async () => {
    const { tuteePolicy, tutorPolicy } = await seedPolicies();
    const tutor = await db.tutor.create({
      data: { id: "tutor-acc", englishName: "Tutor Acc", status: "ACTIVE" },
    });
    await db.user.create({
      data: {
        id: "accept-user",
        email: "accept-user@example.test",
        name: "Accept User",
        role: "TUTOR",
        tutorId: tutor.id,
        tuteeMember: false,
        emailVerifiedAt: new Date(),
      },
    });

    const tuteeTicket = await readyTicket(
      "accept-user",
      "POLICY",
      policyActionTarget("tutee-policy", tuteePolicy.revision),
    );
    const routerLocks = spyLockOrder();
    try {
      await callerFor("accept-user", "TUTOR", tutor.id, 0).student.acceptPolicy({
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        signature: "Accept User",
        ticket: tuteeTicket,
      });
    } finally {
      routerLocks.restore();
    }
    expect(routerLocks.keys).toEqual([
      "identity:username-namespace",
      "account-profile:accept-user",
      "policy:tutee-policy",
    ]);
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: "accept-user" } }))
        .profileVersion,
    ).toBe(1);

    const tutorTicket = await readyTicket(
      "accept-user",
      "POLICY",
      policyActionTarget("tutor-policy", tutorPolicy.revision),
    );
    const wfLocks = spyLockOrder();
    try {
      await acceptStudentPolicy(
        db,
        "accept-user",
        tutorPolicy.revision,
        tutorTicket,
        "tutor-policy",
      );
    } finally {
      wfLocks.restore();
    }
    expect(wfLocks.keys).toEqual([
      "identity:username-namespace",
      "account-profile:accept-user",
      "policy:tutor-policy",
    ]);
  });

  it("applyLegacyStudentWithdrawal enforces canonical locks, policy fencing, and live actor guards against Postgres", async () => {
    await seedPolicies();
    const tutee = await db.tutee.create({
      data: {
        id: "legacy-tutee",
        englishName: "Legacy Student",
        email: "legacy-student@example.test",
        status: "ACTIVE",
        intakeTermId: "term-1",
      },
    });
    await db.user.create({
      data: {
        id: "legacy-owner",
        email: "legacy-student@example.test",
        name: "Legacy Student",
        role: "STUDENT",
        studentId: tutee.id,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: tutee.id, userId: "legacy-owner" },
    });

    // Missing tutee-policy acceptance fails closed.
    await expect(
      applyLegacyStudentWithdrawal(
        db,
        "legacy-owner",
        tutee.id,
        "Leaving",
        await readyTicket("legacy-owner", "ABORT", `legacy:${tutee.id}`),
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Departed user fails closed.
    await acceptCurrent("legacy-owner", "tutee-policy");
    await db.schoolDeparture.create({
      data: { userId: "legacy-owner", reason: "TRANSFERRED", source: "HEAD" },
    });
    await expect(
      applyLegacyStudentWithdrawal(
        db,
        "legacy-owner",
        tutee.id,
        "Leaving",
        await readyTicket("legacy-owner", "ABORT", `legacy:${tutee.id}`),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.schoolDeparture.delete({ where: { userId: "legacy-owner" } });

    // Valid call acquires canonical locks and succeeds.
    const locks = spyLockOrder();
    try {
      await expect(
        applyLegacyStudentWithdrawal(
          db,
          "legacy-owner",
          tutee.id,
          "Leaving",
          await readyTicket("legacy-owner", "ABORT", `legacy:${tutee.id}`),
        ),
      ).resolves.toEqual({ ok: true });
    } finally {
      locks.restore();
    }
    expect(locks.keys).toEqual([
      "program:period",
      "identity:username-namespace",
      "policy:tutee-policy",
      `legacy-student:${tutee.id}`,
    ]);
  });

  it("lockedOwnedSignup rejects unauthorized actors with FORBIDDEN before probing survey existence (no NOT_FOUND leak)", async () => {
    await seedPolicies();
    await db.user.create({
      data: {
        id: "viewer-probe",
        email: "viewer-probe@example.test",
        name: "Viewer Probe",
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
    });
    await db.user.create({
      data: {
        id: "suspended-probe",
        email: "suspended-probe@example.test",
        name: "Suspended Probe",
        role: "STUDENT",
        tuteeMember: true,
        suspendedAt: new Date(),
        emailVerifiedAt: new Date(),
      },
    });
    for (const actorId of ["viewer-probe", "suspended-probe"]) {
      await expect(
        db.$transaction((tx) =>
          lockedOwnedSignup(tx, actorId, "missing-survey-id", false),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(
      db.$transaction((tx) =>
        lockedOwnedSignup(tx, "viewer-probe", "missing-survey-id", true),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("stageStudentSignupIntent and submitSignedInStudentSignup acquire account-profile -> policy:tutee-policy -> course-catalogue in canonical order", async () => {
    const { tuteePolicy } = await seedPolicies();
    await db.user.create({
      data: {
        id: "signed-in-applicant",
        email: "signed-in-applicant@example.test",
        name: "Signed Applicant",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
        passwordHash: "hashed-password",
      },
    });
    const signedInLocks = spyLockOrder();
    try {
      await submitSignedInStudentSignup(
        db,
        "signed-in-applicant",
        {
          expectedTermId: "term-1",
          preferredContact: "signed-in-applicant@example.test",
          firstChoiceId: "math",
          secondChoiceId: undefined,
          slotIds: ["mon"],
          signatureName: "Signed Applicant",
          agreed: true,
          policyRevision: tuteePolicy.revision,
        },
        randomUUID(),
      );
    } finally {
      signedInLocks.restore();
    }
    expect(signedInLocks.keys.indexOf("account-profile:signed-in-applicant")).toBeGreaterThan(
      signedInLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(signedInLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      signedInLocks.keys.indexOf("account-profile:signed-in-applicant"),
    );
    expect(signedInLocks.keys.indexOf("course-catalogue")).toBeGreaterThan(
      signedInLocks.keys.indexOf("policy:tutee-policy"),
    );

    await db.user.create({
      data: {
        id: "intent-applicant",
        email: "intent-applicant@example.test",
        name: "Intent Applicant",
        role: "STUDENT",
        emailVerifiedAt: new Date(),
        passwordHash: "hashed-password",
      },
    });
    const intentLocks = spyLockOrder();
    try {
      await stageStudentSignupIntent(
        db,
        surveyInput.parse({
          englishName: "Intent Applicant",
          email: "intent-applicant@example.test",
          preferredContact: "intent-applicant@example.test",
          firstChoiceId: "math",
          slotIds: ["mon"],
          signatureName: "Intent Applicant",
          agreed: true,
          policyRevision: tuteePolicy.revision,
        }),
        randomUUID(),
      );
    } finally {
      intentLocks.restore();
    }
    expect(intentLocks.keys.indexOf("account-profile:intent-applicant")).toBeGreaterThan(
      intentLocks.keys.indexOf("identity:username-namespace"),
    );
    expect(intentLocks.keys.indexOf("policy:tutee-policy")).toBeGreaterThan(
      intentLocks.keys.indexOf("account-profile:intent-applicant"),
    );
    expect(intentLocks.keys.indexOf("course-catalogue")).toBeGreaterThan(
      intentLocks.keys.indexOf("policy:tutee-policy"),
    );
  });
});
