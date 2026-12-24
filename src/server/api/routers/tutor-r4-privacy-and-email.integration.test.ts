import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type * as EmailSenderModule from "~/server/email/sender";

const mocks = vi.hoisted(() => ({
  emailSend: vi.fn(),
  isEmailDeliveryAvailable: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", async (importOriginal) => {
  const actual = await importOriginal<typeof EmailSenderModule>();
  return {
    ...actual,
    emailSender: {
      send: async (message: Parameters<typeof actual.emailSender.send>[0]) => {
        const { deferUntilCommit } = await import("~/server/db-scope");
        if (
          deferUntilCommit(() =>
            mocks.emailSend(message) as Promise<void>,
          )
        ) {
          return;
        }
        await mocks.emailSend(message);
      },
    },
    isEmailDeliveryAvailable: mocks.isEmailDeliveryAvailable,
  };
});

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { databaseScope } from "~/server/db-scope";
import { EmailDeliveryError } from "~/server/email/sender";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

function callerFor(
  userId: string,
  role: Session["role"],
  tutorId: string | null,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId, name: `User ${userId}` },
      role,
      tutorId,
      historyAccessRevision: 0,
      expires: "2099-01-01",
    },
  });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  vi.clearAllMocks();
  mocks.emailSend.mockResolvedValue(undefined);
  mocks.isEmailDeliveryAvailable.mockReturnValue(true);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("Round-4 tutor router PostgreSQL integration (#1267, #1291, #1292, #1314)", () => {
  it("#1292: myTuteeDiscipline excludes removed (INACTIVE) tutees in single & combined groups, superseded pairings, and inactive/departed tutors", async () => {
    const term = await db.term.create({
      data: {
        id: "term-1",
        schoolYear: "2026-27",
        quarter: "Q1",
        name: "2026-27 Q1",
        active: true,
      },
    });
    await db.tutor.createMany({
      data: [
        { id: "tutor-active", englishName: "Active Tutor", status: "ACTIVE" },
        { id: "tutor-opted-out", englishName: "Opted Out Tutor", status: "OPTED_OUT" },
        { id: "tutor-departed", englishName: "Departed Tutor", status: "ACTIVE" },
        { id: "tutor-successor", englishName: "Successor Tutor", status: "ACTIVE" },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: "u-active",
          name: "Active Tutor",
          email: "active@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "tutor-active",
        },
        {
          id: "u-opted-out",
          name: "Opted Out Tutor",
          email: "optedout@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "tutor-opted-out",
        },
        {
          id: "u-departed",
          name: "Departed Tutor",
          email: "departed@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "tutor-departed",
        },
      ],
    });
    await db.schoolDeparture.create({
      data: {
        userId: "u-departed",
        reason: "GRADUATED",
        source: "ADMIN",
      },
    });
    await db.tutee.createMany({
      data: [
        {
          id: "tutee-active",
          englishName: "Active Learner",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
        {
          id: "tutee-removed-single",
          englishName: "Removed Single Learner",
          status: "INACTIVE",
          intakeTermId: term.id,
        },
        {
          id: "tutee-removed-group",
          englishName: "Removed Group Learner",
          status: "INACTIVE",
          intakeTermId: term.id,
        },
        {
          id: "tutee-superseded",
          englishName: "Superseded Learner",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
      ],
    });

    // 1. Single pairing with only an INACTIVE tutee (disbanded)
    await db.pairing.create({
      data: {
        id: "pairing-disbanded",
        tutorId: "tutor-active",
        termId: term.id,
        subject: "Physics",
        dayOfWeek: 1,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        tutees: { create: { tuteeId: "tutee-removed-single" } },
      },
    });

    // 2. Combined group pairing containing both an ACTIVE and an INACTIVE tutee
    const groupPrimary = await db.pairing.create({
      data: {
        id: "pairing-group-a",
        tutorId: "tutor-active",
        termId: term.id,
        subject: "Math",
        dayOfWeek: 2,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        tutees: {
          create: [
            { tuteeId: "tutee-active" },
            { tuteeId: "tutee-removed-group" },
          ],
        },
      },
    });
    const group = await db.pairingGroup.create({
      data: {
        id: "pg-1",
        tutorId: "tutor-active",
        termId: term.id,
        primaryPairingId: groupPrimary.id,
      },
    });
    await db.pairing.update({
      where: { id: groupPrimary.id },
      data: { groupId: group.id },
    });
    await db.pairing.create({
      data: {
        id: "pairing-group-b",
        groupId: group.id,
        tutorId: "tutor-active",
        termId: term.id,
        subject: "Chemistry",
        dayOfWeek: 2,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: "tutee-removed-group" }],
        },
      },
    });

    // 3. Superseded pairing on tutor-active pointing to successor pairing
    await db.pairing.create({
      data: {
        id: "pairing-old",
        tutorId: "tutor-active",
        termId: term.id,
        subject: "History",
        dayOfWeek: 3,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        tutees: { create: { tuteeId: "tutee-superseded" } },
      },
    });
    await db.pairing.create({
      data: {
        id: "pairing-new",
        tutorId: "tutor-successor",
        termId: term.id,
        subject: "History",
        dayOfWeek: 3,
        startMin: 540,
        endMin: 585,
        scheduleConfirmed: true,
        tutees: { create: { tuteeId: "tutee-superseded" } },
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: "pairing-old",
        targetPairingId: "pairing-new",
        receiptId: "receipt-1",
        effectiveAt: new Date(),
      },
    });

    // 4. Pairings for opted-out and departed tutors with active tutee
    await db.pairing.createMany({
      data: [
        {
          id: "pairing-opted-out",
          tutorId: "tutor-opted-out",
          termId: term.id,
          subject: "Biology",
          dayOfWeek: 4,
          startMin: 540,
          endMin: 585,
          scheduleConfirmed: true,
        },
        {
          id: "pairing-departed",
          tutorId: "tutor-departed",
          termId: term.id,
          subject: "Economics",
          dayOfWeek: 5,
          startMin: 540,
          endMin: 585,
          scheduleConfirmed: true,
        },
      ],
    });
    await db.pairingTutee.createMany({
      data: [
        { pairingId: "pairing-opted-out", tuteeId: "tutee-active" },
        { pairingId: "pairing-departed", tuteeId: "tutee-active" },
      ],
    });

    // Live disciplinary cards for all tutees
    await db.disciplinaryCard.createMany({
      data: [
        { tuteeId: "tutee-active", color: "YELLOW", reviewStatus: "VALID" },
        { tuteeId: "tutee-removed-single", color: "RED", reviewStatus: "VALID" },
        { tuteeId: "tutee-removed-group", color: "RED", reviewStatus: "VALID" },
        { tuteeId: "tutee-superseded", color: "RED", reviewStatus: "VALID" },
      ],
    });

    const activeRows = await callerFor(
      "u-active",
      "TUTOR",
      "tutor-active",
    ).tutor.myTuteeDiscipline();
    expect(activeRows.map((r) => r.tuteeId)).toEqual(["tutee-active"]);
    expect(activeRows[0]?.validYellow).toBe(1);

    expect(
      await callerFor(
        "u-opted-out",
        "TUTOR",
        "tutor-opted-out",
      ).tutor.myTuteeDiscipline(),
    ).toEqual([]);
    expect(
      await callerFor(
        "u-departed",
        "TUTOR",
        "tutor-departed",
      ).tutor.myTuteeDiscipline(),
    ).toEqual([]);
  });

  it("#1291: myInterviews masks private applicant/panel data and gates canChair against real PostgreSQL", async () => {
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: { key: "INTERVIEWS", enabled: true },
      update: { enabled: true },
    });
    const subject = await db.subject.create({
      data: { id: "subj-math", name: "Calculus" },
    });
    await db.tutor.createMany({
      data: [
        { id: "t-active-chair", englishName: "Active Chair", status: "ACTIVE" },
        { id: "t-inactive-chair", englishName: "Inactive Chair", status: "GRADUATED" },
        { id: "t-departed-chair", englishName: "Departed Chair", status: "ACTIVE" },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: "u-active-chair",
          name: "Active Chair",
          email: "activechair@example.test",
          emailVerifiedAt: new Date(),
          role: "HEAD",
          tutorId: "t-active-chair",
        },
        {
          id: "u-inactive-chair",
          name: "Inactive Chair",
          email: "inactivechair@example.test",
          emailVerifiedAt: new Date(),
          role: "HEAD",
          tutorId: "t-inactive-chair",
        },
        {
          id: "u-departed-chair",
          name: "Departed Chair",
          email: "departedchair@example.test",
          emailVerifiedAt: new Date(),
          role: "ADMIN",
          tutorId: "t-departed-chair",
        },
      ],
    });
    await db.schoolDeparture.create({
      data: { userId: "u-departed-chair", reason: "GRADUATED", source: "ADMIN" },
    });

    const openApp = await db.tutorApplication.create({
      data: {
        id: "app-open",
        name: "Open Applicant",
        email: "open@example.test",
        status: "INTERVIEW",
        type: "INITIAL",
        qualificationReason: "Open qualification note",
        subjectIntents: {
          create: { subjectId: subject.id, taken: true, grade: "A" },
        },
        interviewers: {
          create: [
            { tutorId: "t-active-chair", isHead: true },
            { tutorId: "t-inactive-chair", isHead: true },
            { tutorId: "t-departed-chair", isHead: true },
          ],
        },
        votes: {
          create: [
            { tutorId: "t-active-chair", accept: true, comment: "Chair secret comment" },
            { tutorId: "t-inactive-chair", accept: true, comment: "Inactive own comment" },
            { tutorId: "t-departed-chair", accept: false, comment: "Departed own comment" },
          ],
        },
      },
    });
    const closedApp = await db.tutorApplication.create({
      data: {
        id: "app-closed",
        name: "Closed Applicant",
        email: "closed@example.test",
        status: "ACCEPTED",
        type: "INITIAL",
        decisionComment: "Approved by chair",
        decidedAt: new Date(),
        interviewers: {
          create: [{ tutorId: "t-active-chair", isHead: true }],
        },
      },
    });
    const invalidApp = await db.tutorApplication.create({
      data: {
        id: "app-invalid",
        name: "Invalid Applicant",
        email: "invalid@example.test",
        status: "INTERVIEW",
        type: "INITIAL",
        invalidatedAt: new Date(),
        qualificationReason: "Invalid note",
        subjectIntents: {
          create: { subjectId: subject.id, taken: true, grade: "B+" },
        },
        interviewers: {
          create: [{ tutorId: "t-active-chair", isHead: true }],
        },
      },
    });

    const activeRows = await callerFor(
      "u-active-chair",
      "HEAD",
      "t-active-chair",
    ).tutor.myInterviews();
    expect(activeRows.find((r) => r.id === openApp.id)).toMatchObject({
      canChair: true,
      email: "open@example.test",
      qualificationReason: "Open qualification note",
      subjectIntents: [expect.objectContaining({ grade: "A" })],
    });
    expect(activeRows.find((r) => r.id === closedApp.id)).toMatchObject({
      email: null,
      decisionComment: "Approved by chair",
    });
    expect(activeRows.find((r) => r.id === invalidApp.id)).toMatchObject({
      isInvalid: true,
      email: null,
      qualificationReason: null,
      subjectIntents: [expect.objectContaining({ grade: null })],
    });

    const inactiveRows = await callerFor(
      "u-inactive-chair",
      "HEAD",
      "t-inactive-chair",
    ).tutor.myInterviews();
    expect(inactiveRows[0]).toMatchObject({
      canChair: false,
      email: null,
      qualificationReason: null,
      decisionComment: null,
      subjectIntents: [expect.objectContaining({ grade: null })],
      myVote: { accept: true, comment: "Inactive own comment" },
    });
    expect(
      inactiveRows[0]?.votes.find((v) => v.tutorId === "t-active-chair")?.comment,
    ).toBeNull();

    const departedRows = await callerFor(
      "u-departed-chair",
      "ADMIN",
      "t-departed-chair",
    ).tutor.myInterviews();
    expect(departedRows[0]).toMatchObject({
      canChair: false,
      email: null,
      qualificationReason: null,
      decisionComment: null,
      myVote: { accept: false, comment: "Departed own comment" },
    });
    expect(
      departedRows[0]?.votes.find((v) => v.tutorId === "t-active-chair")?.comment,
    ).toBeNull();
  });

  it("#1314: recallTuteeRemoval blocks departed and inactive tutors while permitting active tutors", async () => {
    const term = await db.term.create({
      data: {
        id: "term-1",
        schoolYear: "2026-27",
        quarter: "Q1",
        name: "2026-27 Q1",
        active: true,
      },
    });
    await db.tutor.createMany({
      data: [
        { id: "t-active", englishName: "Active Tutor", status: "ACTIVE" },
        { id: "t-inactive", englishName: "Inactive Tutor", status: "OPTED_OUT" },
        { id: "t-departed", englishName: "Departed Tutor", status: "ACTIVE" },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: "u-active",
          name: "Active Tutor",
          email: "active@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "t-active",
        },
        {
          id: "u-inactive",
          name: "Inactive Tutor",
          email: "inactive@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "t-inactive",
        },
        {
          id: "u-departed",
          name: "Departed Tutor",
          email: "departed@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "t-departed",
        },
      ],
    });
    await db.schoolDeparture.create({
      data: { userId: "u-departed", reason: "TRANSFERRED", source: "ADMIN" },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "tutee-1",
        englishName: "Student One",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    });
    await db.pairing.create({
      data: {
        id: "p-1",
        tutorId: "t-active",
        termId: term.id,
        subject: "Math",
        dayOfWeek: 1,
        startMin: 540,
        endMin: 585,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
    const eligibleAt = new Date(Date.now() + 7 * 86_400_000);
    await db.tuteeRemovalRequest.createMany({
      data: [
        {
          id: "cm00000000000000000000011",
          tuteeId: tutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          requestedByTutorId: "t-active",
          eligibleAt,
        },
        {
          id: "cm00000000000000000000012",
          tuteeId: tutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          requestedByTutorId: "t-inactive",
          eligibleAt,
        },
        {
          id: "cm00000000000000000000013",
          tuteeId: tutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          requestedByTutorId: "t-departed",
          eligibleAt,
        },
      ],
    });

    await expect(
      callerFor("u-departed", "TUTOR", "t-departed").tutor.recallTuteeRemoval({
        requestId: "cm00000000000000000000013",
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("School departure") as string,
    });
    await expect(
      callerFor("u-inactive", "TUTOR", "t-inactive").tutor.recallTuteeRemoval({
        requestId: "cm00000000000000000000012",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Requests belonging to departed/inactive tutors remain untouched.
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: "cm00000000000000000000013" },
        })
      ).state,
    ).toBe("PENDING");
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: "cm00000000000000000000012" },
        })
      ).state,
    ).toBe("PENDING");

    // Active participating tutor recalls cleanly.
    await expect(
      callerFor("u-active", "TUTOR", "t-active").tutor.recallTuteeRemoval({
        requestId: "cm00000000000000000000011",
      }),
    ).resolves.toEqual({ ok: true });
    expect(
      (
        await db.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: "cm00000000000000000000011" },
        })
      ).state,
    ).toBe("RECALLED");
  });

  it("#1267: setInterviewTime respects ProgramSettings.emailNotificationsEnabled and handles post-commit SMTP errors cleanly in real PostgreSQL", async () => {
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: { key: "INTERVIEWS", enabled: true },
      update: { enabled: true },
    });
    await db.policyDocument.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        version: "v1",
        title: "Tutor Policy",
        body: "Policy body",
      },
    });
    await db.tutor.createMany({
      data: [
        { id: "t-chair", englishName: "Chair Tutor", status: "ACTIVE" },
        { id: "t-panel", englishName: "Panel Tutor", status: "ACTIVE" },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: "u-chair",
          name: "Chair Tutor",
          email: "chair@example.test",
          emailVerifiedAt: new Date(),
          role: "HEAD",
          tutorId: "t-chair",
        },
        {
          id: "u-panel",
          name: "Panel Tutor",
          email: "panel@example.test",
          emailVerifiedAt: new Date(),
          role: "TUTOR",
          tutorId: "t-panel",
        },
      ],
    });
    const policy = await currentPolicy(db, "tutor-policy");
    await db.policyAcceptance.create({
      data: {
        userId: "u-chair",
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: { documents: policy.documents },
        signature: "Chair Tutor",
      },
    });
    const app = await db.tutorApplication.create({
      data: {
        id: "app-mail",
        name: "Candidate Mail",
        email: "candidate@example.test",
        status: "INTERVIEW",
        type: "INITIAL",
        interviewers: {
          create: [
            { tutorId: "t-chair", isHead: true },
            { tutorId: "t-panel", isHead: false },
          ],
        },
      },
    });

    // 1. emailNotificationsEnabled = false suppresses outbound email but notifies panel once
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: false },
      update: { emailNotificationsEnabled: false },
    });
    const t1 = new Date("2026-06-01T10:00:00Z");
    await callerFor("u-chair", "HEAD", "t-chair").tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt: t1,
    });
    expect(mocks.emailSend).not.toHaveBeenCalled();
    expect(
      await db.notification.count({ where: { userId: "u-panel" } }),
    ).toBe(1);

    // 2. emailNotificationsEnabled = true delivers post-commit outside databaseScope
    await db.programSettings.update({
      where: { id: "program" },
      data: { emailNotificationsEnabled: true },
    });
    let sawDbScope = true;
    mocks.emailSend.mockImplementationOnce(async () => {
      sawDbScope = Boolean(databaseScope.getStore());
    });
    const t2 = new Date("2026-06-02T10:00:00Z");
    const savedT2 = await callerFor(
      "u-chair",
      "HEAD",
      "t-chair",
    ).tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt: t2,
    });
    expect(mocks.emailSend).toHaveBeenCalledTimes(1);
    expect(sawDbScope).toBe(false);
    expect(
      await db.notification.count({ where: { userId: "u-panel" } }),
    ).toBe(2);

    // 2b. #1487: Re-saving the unchanged instant t2 is a no-op (no version bump, no duplicate panelist notice or candidate email)
    const repeatedT2 = await callerFor(
      "u-chair",
      "HEAD",
      "t-chair",
    ).tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt: new Date(t2.getTime()),
      expectedUpdatedAt: savedT2.updatedAt,
    });
    expect(repeatedT2.updatedAt).toEqual(savedT2.updatedAt);
    expect(mocks.emailSend).toHaveBeenCalledTimes(1);
    expect(
      await db.notification.count({ where: { userId: "u-panel" } }),
    ).toBe(2);

    // 3. Post-commit SMTP failure does NOT roll back or write a DELIVERY_FAILED audit entry
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.emailSend.mockRejectedValueOnce(new EmailDeliveryError("SMTP timeout"));
    try {
      const t3 = new Date("2026-06-03T10:00:00Z");
      await callerFor("u-chair", "HEAD", "t-chair").tutor.setInterviewTime({
        applicationId: app.id,
        interviewAt: t3,
      });
      expect(
        (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
          .interviewAt,
      ).toEqual(t3);
      expect(
        await db.notification.count({ where: { userId: "u-panel" } }),
      ).toBe(3);
      expect(
        await db.auditLog.count({ where: { entity: "EmailDelivery" } }),
      ).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
