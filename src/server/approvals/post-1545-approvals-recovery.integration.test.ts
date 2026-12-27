import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn(async () => undefined) },
  isEmailDeliveryAvailable: () => true,
}));

import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { notificationLockCategories } from "~/lib/notification-categories";
import { parseProgramDateTime } from "~/lib/program-time";
import { computeSessionHours } from "~/lib/service-hours";
import { formatExcuseAutoRedCardReason } from "~/lib/tutee-excuse";
import { createCaller } from "~/server/api/root";
import { ApprovalQueued, queueProposal } from "~/server/approvals";
import { lockAttendanceApproval } from "~/server/attendance-approval";
import { correctAttendance } from "~/server/corrections/attendance";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import { setFeaturesCacheEnabledForTest } from "~/server/program/features";
import { approveQualification } from "~/server/qualifications";
import {
  applyRecoveryCheckpoint,
  captureRecoveryCheckpoint,
  inspectRecoveryCheckpoint,
} from "~/server/recovery/checkpoint";
import { editStudentSignupAnswers } from "~/server/student-signup-state";
import { inTransaction } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
  tutorId: string | null = null,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

async function expectQueued(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    if (error && typeof error === "object" && "cause" in error) {
      const cause = (error as { cause?: unknown }).cause;
      if (cause instanceof ApprovalQueued) {
        return db.approvalRequest.findUniqueOrThrow({
          where: { id: cause.approvalId },
        });
      }
    }
    throw error;
  }
  expect.unreachable("Expected mutation to queue an approval request");
}

async function seedPolicyAndAccept(slug: string, userIds: readonly string[]) {
  await db.policyDocument.create({
    data: {
      slug,
      locale: "en",
      title: `Policy ${slug}`,
      body: `Rules for ${slug}.`,
    },
  });
  const policy = await currentPolicy(db, slug);
  for (const userId of userIds) {
    await db.policyAcceptance.create({
      data: {
        userId,
        slug,
        revision: policy.revision,
        snapshot: policy.documents,
        signature: "Test Signature",
      },
    });
  }
  return policy;
}

beforeEach(async () => {
  setFeaturesCacheEnabledForTest(false);
  await resetTestDatabase(db);
});

afterAll(async () => {
  setFeaturesCacheEnabledForTest(false);
  await resetTestDatabase(db);
  await db.$disconnect();
});

describe("Post-1545 approvals, attendance locks, recovery & corrections regressions", () => {
  it("APP-2: Coordinator queuing recovery.restoreCheckpoint succeeds without PG16 25006 read-only error, and inspectRecoveryCheckpoint inside a read-write tx stays writable", async () => {
    const passwordHash = hashPasswordForTest("HeadPass12345!");
    const head = await db.user.create({
      data: {
        id: "app2-head",
        name: "App2 Head",
        email: "app2-head@example.test",
        role: "HEAD",
        passwordHash,
        emailVerifiedAt: new Date(),
      },
    });
    const coord = await db.user.create({
      data: {
        id: "app2-coord",
        name: "App2 Coord",
        email: "app2-coord@example.test",
        role: "COORDINATOR",
        passwordHash,
        emailVerifiedAt: new Date(),
      },
    });
    const term = await db.term.create({
      data: {
        id: "app2-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "app2-tutee",
        englishName: "App2 Learner",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    });
    const checkpoint = await captureRecoveryCheckpoint(
      db,
      { adapter: "PARTICIPANT_TUTEE", sourceId: tutee.id },
      { id: head.id },
    );
    const plan = await inspectRecoveryCheckpoint(db, {
      checkpointId: checkpoint.checkpointId,
    });
    expect(plan.websiteEligible).toBe(true);

    // Inspecting inside an explicit read-write transaction (without databaseScope) must NOT set READ ONLY.
    const inspectedInWriteTx = await inTransaction(
      db,
      async (tx) => {
        const innerPlan = await inspectRecoveryCheckpoint(tx, {
          checkpointId: checkpoint.checkpointId,
        });
        await tx.auditLog.create({
          data: {
            userId: head.id,
            userName: head.name,
            action: "Post-inspect write inside read-write tx",
            entity: "RecoveryCheckpoint",
            entityId: checkpoint.checkpointId,
          },
        });
        return innerPlan;
      },
      { isolationLevel: "RepeatableRead" },
    );
    expect(inspectedInWriteTx.fingerprint).toBe(plan.fingerprint);

    const coordSession = makeSession(
      coord.id,
      "COORDINATOR",
      coord.name!,
      coord.email,
    );
    const queued = await expectQueued(() =>
      callerFor(coordSession).recovery.restoreCheckpoint({
        checkpointId: checkpoint.checkpointId,
        expectedFingerprint: plan.fingerprint,
        clientKey: randomUUID(),
        reason: "Coordinator proposes tutee recovery restore",
      }),
    );
    expect(queued.operation).toBe("recovery.restoreCheckpoint");
    expect(queued.state).toBe("PENDING");
  });

  it("APP-1: corrections.correctAttendance approval replay under SHBS_LOCK_DAG_ASSERT=1 pre-locks account-profile:* and succeeds when reviewer is paired with the session's tutee", async () => {
    const previousDagEnv = process.env.SHBS_LOCK_DAG_ASSERT;
    process.env.SHBS_LOCK_DAG_ASSERT = "1";
    try {
      const passwordHash = hashPasswordForTest("AdminPass12345!");
      const term = await db.term.create({
        data: {
          id: "app1-term",
          name: "26-27 Q1",
          schoolYear: "26-27",
          quarter: "Q1",
          active: true,
        },
      });
      await db.programSettings.create({
        data: { id: "program", timeZone: DEFAULT_TIME_ZONE },
      });
      const subject = await db.subject.create({
        data: { id: "app1-subj", name: "Mathematics", active: true },
      });
      const slot = await db.timeSlot.create({
        data: {
          id: "app1-slot",
          label: "Mon 15:30-16:15",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 975,
          active: true,
        },
      });
      const room = await db.room.create({
        data: { id: "app1-room", name: "Room 101" },
      });
      const tutor = await db.tutor.create({
        data: {
          id: "app1-tutor",
          englishName: "Reviewer Tutor",
          status: "ACTIVE",
        },
      });
      const tutee = await db.tutee.create({
        data: {
          id: "app1-tutee",
          englishName: "Session Learner",
          status: "ACTIVE",
          intakeTermId: term.id,
          firstChoiceId: subject.id,
        },
      });
      // The HEAD reviewer IS the tutor paired with the session's tutee!
      const reviewer = await db.user.create({
        data: {
          id: "app1-reviewer",
          name: "Reviewer Tutor",
          email: "app1-reviewer@example.test",
          role: "HEAD",
          tutorId: tutor.id,
          passwordHash,
          emailVerifiedAt: new Date(),
        },
      });
      const coord = await db.user.create({
        data: {
          id: "app1-coord",
          name: "App1 Coord",
          email: "app1-coord@example.test",
          role: "COORDINATOR",
          passwordHash,
          emailVerifiedAt: new Date(),
        },
      });
      const tuteeUser = await db.user.create({
        data: {
          id: "app1-tutee-user",
          name: "Session Learner",
          email: "app1-tutee@example.test",
          role: "STUDENT",
          studentId: tutee.id,
          tuteeMember: true,
          emailVerifiedAt: new Date(),
        },
      });
      await db.tutorProfileOwnership.create({
        data: { tutorId: tutor.id, userId: reviewer.id },
      });
      await db.studentProfileOwnership.create({
        data: { tuteeId: tutee.id, userId: tuteeUser.id },
      });
      const pairing = await db.pairing.create({
        data: {
          id: "app1-pairing",
          tutorId: tutor.id,
          termId: term.id,
          subject: subject.name,
          dayOfWeek: 1,
          startMin: 930,
          endMin: 975,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: tutee.id }] },
        },
      });
      const sessionDate = new Date("2026-01-12T00:00:00.000Z");
      const recorded = await db.session.create({
        data: {
          id: "app1-session",
          tutorId: tutor.id,
          pairingId: pairing.id,
          date: sessionDate,
          startMin: 930,
          endMin: 975,
          schoolYear: "26-27",
          quarter: "Q1",
          tutorStatus: "PRESENT",
          ...computeSessionHours({
            date: sessionDate,
            startMin: 930,
            endMin: 975,
            tutorStatus: "PRESENT",
            tuteeStatuses: ["PRESENT"],
          }),
          actualRoomId: room.id,
          timeSlotId: slot.id,
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          tutees: { create: [{ tuteeId: tutee.id, status: "PRESENT" }] },
        },
      });

      const correctionInput = {
        id: recorded.id,
        expectedUpdatedAt: recorded.updatedAt,
        reason: "Learner actually excused with notice",
        date: sessionDate,
        startMin: 0,
        endMin: 0,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments: null,
        online: false,
        actualRoomId: null,
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: tutee.id,
            status: "EXCUSED_ABSENT" as const,
            absenceReason: "Verified school conflict",
          },
        ],
      };

      // Verify lockAttendanceApproval pre-locks account-profile:* for both reviewer (paired tutor) & tutee owner.
      const observedLockKeys: string[] = [];
      await inTransaction(db, async (tx) => {
        const origExecuteRaw = tx.$executeRaw.bind(tx) as (
          ...args: unknown[]
        ) => unknown;
        const spyTx = new Proxy(tx, {
          get(target, prop) {
            if (prop === "$executeRaw") {
              return (...args: unknown[]) => {
                const first = args[0];
                if (
                  Array.isArray(first) &&
                  first.join("?").includes("pg_advisory_xact_lock") &&
                  typeof args[1] === "string"
                ) {
                  observedLockKeys.push(args[1]);
                }
                return origExecuteRaw(...args);
              };
            }
            const value: unknown = Reflect.get(target, prop);
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        });
        await lockAttendanceApproval(
          spyTx,
          "corrections.correctAttendance",
          [reviewer.id, coord.id],
          {
            value: correctionInput,
            actorId: reviewer.id,
            deferDomainLocks: true,
          },
        );
      });
      expect(observedLockKeys).toContain(`account-profile:${reviewer.id}`);
      expect(observedLockKeys).toContain(`account-profile:${tuteeUser.id}`);

      const coordSession = makeSession(
        coord.id,
        "COORDINATOR",
        coord.name!,
        coord.email,
      );
      const reviewerSession = makeSession(
        reviewer.id,
        "HEAD",
        reviewer.name!,
        reviewer.email,
        tutor.id,
      );
      const request = await expectQueued(() =>
        callerFor(coordSession).corrections.correctAttendance(correctionInput),
      );
      const decided = await callerFor(reviewerSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approved correction by paired reviewer under strict Lock-DAG",
      });
      expect(decided.state).toBe("APPROVED");

      const updatedTuteeRow = await db.sessionTutee.findUniqueOrThrow({
        where: {
          sessionId_tuteeId: { sessionId: recorded.id, tuteeId: tutee.id },
        },
      });
      expect(updatedTuteeRow.status).toBe("EXCUSED_ABSENT");
    } finally {
      if (previousDagEnv === undefined) delete process.env.SHBS_LOCK_DAG_ASSERT;
      else process.env.SHBS_LOCK_DAG_ASSERT = previousDagEnv;
    }
  });

  it("APP-3: approving interviewManagement.complete after TutorApplication deleted and admin.decideAppeal after appeal deleted both return CONFLICT (not P2025)", async () => {
    const admin = await db.user.create({
      data: {
        id: "app3-admin",
        name: "App3 Admin",
        email: "app3-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const coord = await db.user.create({
      data: {
        id: "app3-coord",
        name: "App3 Coord",
        email: "app3-coord@example.test",
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
    });
    await db.term.create({
      data: {
        id: "app3-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: { key: "INTERVIEWS", enabled: true },
      update: { enabled: true },
    });
    const panelTutor = await db.tutor.create({
      data: {
        id: "app3-panel-tutor",
        englishName: "Panel Tutor",
        status: "ACTIVE",
      },
    });
    const completedAt = new Date("2026-01-10T08:00:00.000Z");
    const app = await db.tutorApplication.create({
      data: {
        id: "app3-application",
        name: "Applicant Three",
        email: "applicant3@example.test",
        status: "INTERVIEW",
        interviewers: {
          create: [
            { tutorId: panelTutor.id, isHead: true, attended: false },
          ],
        },
      },
    });

    const coordSession = makeSession(
      coord.id,
      "COORDINATOR",
      coord.name!,
      coord.email,
    );
    const adminSession = makeSession(
      admin.id,
      "ADMIN",
      admin.name!,
      admin.email,
    );

    const interviewReq = await expectQueued(() =>
      callerFor(coordSession).interviewManagement.complete({
        applicationId: app.id,
        durationMin: 45,
        completedAt,
        attendedTutorIds: [panelTutor.id],
        reason: "Correction to recorded interview length",
        expectedUpdatedAt: app.updatedAt,
      }),
    );

    // Delete the TutorApplication before admin reviews the queued proposal.
    await db.tutorApplication.delete({ where: { id: app.id } });

    await expect(
      callerFor(adminSession).approval.decide({
        id: interviewReq.id,
        approve: true,
        note: "Approving after application deletion",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Part 2: admin.decideAppeal after the appeal / user is deleted.
    const suspendedViewer = await db.user.create({
      data: {
        id: "app3-viewer",
        name: "Suspended Viewer",
        email: "app3-viewer@example.test",
        role: "VIEWER",
        suspendedAt: new Date("2026-01-05T00:00:00.000Z"),
        refreshAuthorityRevision: 2,
        emailVerifiedAt: new Date(),
      },
    });
    const appeal = await db.accountAppeal.create({
      data: {
        id: "app3-appeal",
        userId: suspendedViewer.id,
        message: "Please review my account restriction.",
        state: "PENDING",
      },
    });

    const appealReq = await expectQueued(() =>
      callerFor(coordSession).admin.decideAppeal({
        appealId: appeal.id,
        action: "APPROVE",
        expectedAuthorityRevision: suspendedViewer.refreshAuthorityRevision,
      }),
    );

    await db.accountAppeal.delete({ where: { id: appeal.id } });

    await expect(
      callerFor(adminSession).approval.decide({
        id: appealReq.id,
        approve: true,
        note: "Approving after appeal deletion",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("APP-4: Coordinator submitting admin.updatePairing with missing id and omitted expectedRoomVersion returns NOT_FOUND (not P2025)", async () => {
    const coord = await db.user.create({
      data: {
        id: "app4-coord",
        name: "App4 Coord",
        email: "app4-coord@example.test",
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
    });
    await db.term.create({
      data: {
        id: "app4-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    const subject = await db.subject.create({
      data: { id: "app4-subj", name: "Physics", active: true },
    });
    const slot = await db.timeSlot.create({
      data: {
        id: "app4-slot",
        label: "Tue 15:30-16:15",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 975,
        active: true,
      },
    });
    const tutor = await db.tutor.create({
      data: { id: "app4-tutor", englishName: "App4 Tutor", status: "ACTIVE" },
    });

    const coordSession = makeSession(
      coord.id,
      "COORDINATOR",
      coord.name!,
      coord.email,
    );
    await expect(
      callerFor(coordSession).admin.updatePairing({
        id: "nonexistent-pairing-id",
        tutorId: tutor.id,
        timeSlotId: slot.id,
        subject: subject.name,
        subjectId: subject.id,
        tuteeIds: [],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("APP-6: queueProposal returns FORBIDDEN (not P2025) when actor user row was deleted", async () => {
    const coord = await db.user.create({
      data: {
        id: "app6-coord",
        name: "App6 Coord",
        email: "app6-coord@example.test",
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
    });
    const coordSession = makeSession(
      coord.id,
      "COORDINATOR",
      coord.name!,
      coord.email,
    );
    await db.user.delete({ where: { id: coord.id } });

    await expect(
      queueProposal(coordSession, "admin.createRoom", { name: "Room 999" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("APP-7: stale program.setNotificationLocks is rejected with CONFLICT at queue time and missing admin.deleteAnnouncement returns NOT_FOUND", async () => {
    const admin = await db.user.create({
      data: {
        id: "app7-admin",
        name: "App7 Admin",
        email: "app7-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const coord = await db.user.create({
      data: {
        id: "app7-coord",
        name: "App7 Coord",
        email: "app7-coord@example.test",
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
    });
    await db.programSettings.create({
      data: {
        id: "program",
        notificationLocks: {
          messages: { badgeLocked: false, emailLocked: true },
        },
      },
    });

    const adminSession = makeSession(
      admin.id,
      "ADMIN",
      admin.name!,
      admin.email,
    );
    await expect(
      queueProposal(adminSession, "program.setNotificationLocks", {
        categories: notificationLockCategories({
          announcements: { badgeLocked: false, emailLocked: true },
        }),
        expectedCategories: notificationLockCategories({}),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const coordSession = makeSession(
      coord.id,
      "COORDINATOR",
      coord.name!,
      coord.email,
    );
    await expect(
      callerFor(coordSession).admin.deleteAnnouncement({
        id: "missing-announcement-id",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(await db.approvalRequest.count()).toBe(0);
  });

  it("R3-01: STUDENT_WORKFLOW checkpoint restore with restored APPROVED SUBJECT_DROP and 1 availability slot passes both inspect and apply cleanly", async () => {
    const head = await db.user.create({
      data: {
        id: "r301-head",
        name: "R301 Head",
        email: "r301-head@example.test",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
    });
    const term = await db.term.create({
      data: {
        id: "r301-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
        signupEnabled: true,
      },
    });
    await db.programSettings.create({
      data: { id: "program", signupFields: {}, nameFields: {} },
    });
    await db.subject.createMany({
      data: [
        { id: "r301-math", name: "Math", active: true },
        { id: "r301-econ", name: "Econ", active: true },
        { id: "r301-phys", name: "Physics", active: true },
      ],
    });
    await db.timeSlot.createMany({
      data: [
        {
          id: "r301-slot-mon",
          label: "Mon 15:30-16:30",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 990,
          active: true,
        },
        {
          id: "r301-slot-wed",
          label: "Wed 15:30-16:30",
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          active: true,
        },
      ],
    });
    const tutee = await db.tutee.create({
      data: {
        id: "r301-tutee",
        englishName: "Sam Drop",
        email: "sam-r301@example.test",
        preferredContact: "WeChat: sam",
        firstChoiceId: "r301-math",
        secondChoiceId: "r301-econ",
        status: "PENDING",
        intakeTermId: term.id,
        signatureName: "Sam Drop",
        signedAt: new Date("2026-01-05T00:00:00.000Z"),
        availabilities: { create: [{ slotId: "r301-slot-mon" }] },
      },
    });
    const student = await db.user.create({
      data: {
        id: "r301-student",
        name: "Sam Drop",
        email: "sam-r301@example.test",
        role: "STUDENT",
        studentId: tutee.id,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
        academicProfile: {
          create: { status: "NOT_APPLICABLE", reconfirmRequired: false },
        },
      },
    });
    const policy = await seedPolicyAndAccept("tutee-policy", [student.id]);
    const initialAnswers = {
      firstName: "Sam",
      lastName: "Drop",
      englishName: "Sam Drop",
      preferredContact: "WeChat: sam",
      firstChoiceId: "r301-math",
      secondChoiceId: "r301-econ",
      slotIds: ["r301-slot-mon"],
    };
    const survey = await db.studentSurvey.create({
      data: {
        id: "r301-survey",
        email: student.email,
        intakeTermId: term.id,
        tuteeId: tutee.id,
        confirmedAt: new Date("2026-01-05T00:00:00.000Z"),
        expiresAt: new Date("2099-01-01T00:00:00.000Z"),
        tokenHash: "a".repeat(64),
        policyRevision: policy.revision,
        policySnapshot: policy.documents,
        payload: {
          ...initialAnswers,
          email: student.email,
          signatureName: "Sam Drop",
          agreed: true,
          policyRevision: policy.revision,
        },
        currentPayload: initialAnswers,
        currentVersion: 1,
      },
    });
    // Approved SUBJECT_DROP on r301-econ means only 1 active subject (r301-math), so 1 slot is valid.
    const dropReview = await db.studentRequestReview.create({
      data: {
        id: "r301-drop",
        surveyId: survey.id,
        kind: "SUBJECT_DROP",
        requestedByUserId: student.id,
        subjectId: "r301-econ",
        reason: "Dropped Econ",
        state: "APPROVED",
        resolvedAt: new Date("2026-01-06T00:00:00.000Z"),
        resolvedByUserId: head.id,
        reopenEligibleAt: new Date("2026-01-07T00:00:00.000Z"),
        reopenedAt: null,
      },
    });

    const checkpoint = await captureRecoveryCheckpoint(
      db,
      { adapter: "STUDENT_WORKFLOW", sourceId: survey.id },
      { id: head.id },
    );

    // Student edits signup to replace dropped Econ with Physics and adds a second slot.
    await editStudentSignupAnswers(db, student.id, {
      id: survey.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      answers: {
        ...initialAnswers,
        secondChoiceId: "r301-phys",
        slotIds: ["r301-slot-mon", "r301-slot-wed"],
      },
    });

    const plan = await inspectRecoveryCheckpoint(db, {
      checkpointId: checkpoint.checkpointId,
    });
    expect(plan.coverage).toBe("COMPLETE");
    expect(plan.websiteEligible).toBe(true);
    expect(plan.blockers).toEqual([]);

    const applied = await applyRecoveryCheckpoint(
      db,
      {
        checkpointId: checkpoint.checkpointId,
        expectedFingerprint: plan.fingerprint,
        clientKey: randomUUID(),
        reason: "Restore signup with approved subject drop",
      },
      { id: head.id, name: head.name },
    );
    expect(applied.replayed).toBe(false);

    const restoredTutee = await db.tutee.findUniqueOrThrow({
      where: { id: tutee.id },
      include: { availabilities: true },
    });
    expect(restoredTutee.firstChoiceId).toBe("r301-math");
    expect(restoredTutee.secondChoiceId).toBe("r301-econ");
    expect(restoredTutee.availabilities.map((a) => a.slotId)).toEqual([
      "r301-slot-mon",
    ]);

    const restoredDrop = await db.studentRequestReview.findUniqueOrThrow({
      where: { id: dropReview.id },
    });
    expect(restoredDrop.state).toBe("APPROVED");
    expect(restoredDrop.reopenedAt).toBeNull();
  });

  it("R3-02: tutorCheckpointAdapter.inspect returns blocked UNKNOWN plan instead of P2025 when a paired Tutee is hard-deleted", async () => {
    const head = await db.user.create({
      data: {
        id: "r302-head",
        name: "R302 Head",
        email: "r302-head@example.test",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
    });
    const term = await db.term.create({
      data: {
        id: "r302-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    const subject = await db.subject.create({
      data: { id: "r302-subj", name: "Biology", active: true },
    });
    const slot = await db.timeSlot.create({
      data: {
        id: "r302-slot",
        label: "Thu 15:30-16:30",
        dayOfWeek: 4,
        startMin: 930,
        endMin: 990,
        active: true,
      },
    });
    const room = await db.room.create({
      data: { id: "r302-room", name: "Room 302" },
    });
    const tutor = await db.tutor.create({
      data: { id: "r302-tutor", englishName: "R302 Tutor", status: "ACTIVE" },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "r302-tutee",
        englishName: "Deleted Learner",
        status: "ACTIVE",
        intakeTermId: term.id,
        firstChoiceId: subject.id,
      },
    });
    const tutorUser = await db.user.create({
      data: {
        id: "r302-tutor-user",
        name: "R302 Tutor",
        email: "r302-tutor@example.test",
        role: "TUTOR",
        tutorId: tutor.id,
        emailVerifiedAt: new Date(),
        academicProfile: {
          create: { status: "NOT_APPLICABLE", reconfirmRequired: false },
        },
      },
    });
    await seedPolicyAndAccept("tutor-policy", [tutorUser.id]);
    await db.$transaction((tx) =>
      approveQualification(tx, tutor.id, subject.id, head.id),
    );
    const pairing = await db.pairing.create({
      data: {
        id: "r302-pairing",
        tutorId: tutor.id,
        termId: term.id,
        subject: subject.name,
        dayOfWeek: 4,
        startMin: 930,
        endMin: 990,
        timeSlotId: slot.id,
        roomId: room.id,
        scheduleConfirmed: true,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });

    const checkpoint = await captureRecoveryCheckpoint(
      db,
      { adapter: "PARTICIPANT_TUTOR", sourceId: tutor.id },
      { id: head.id },
    );

    // Hard-delete the Tutee (cascades PairingTutee while keeping Pairing intact).
    await db.tutee.delete({ where: { id: tutee.id } });
    expect(
      await db.pairing.findUnique({ where: { id: pairing.id } }),
    ).not.toBeNull();

    const plan = await inspectRecoveryCheckpoint(db, {
      checkpointId: checkpoint.checkpointId,
    });
    expect(plan.coverage).toBe("UNKNOWN");
    expect(plan.websiteEligible).toBe(false);
    expect(plan.blockers).toContain("A captured learner was deleted.");
  });

  it("R3-08: correctAttendance releasing a held overlap (observed = -2) with deferred PENDING_TUTOR excuse does not invalidate an earlier earned auto-excuse red card when threshold increased", async () => {
    const head = await db.user.create({
      data: {
        id: "r308-head",
        name: "R308 Head",
        email: "r308-head@example.test",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
    });
    const term = await db.term.create({
      data: {
        id: "r308-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    // Start with threshold 3 (increased after earlier 2-excuse auto red card was earned).
    await db.programSettings.create({
      data: {
        id: "program",
        timeZone: DEFAULT_TIME_ZONE,
        tuteeExcusedAbsencesPerRedCard: 3,
      },
    });
    await db.programFeature.upsert({
      where: { key: "DISCIPLINE" },
      create: { key: "DISCIPLINE", enabled: true },
      update: { enabled: true },
    });
    const room = await db.room.create({
      data: { id: "r308-room", name: "Room 308" },
    });
    const slot = await db.timeSlot.create({
      data: {
        id: "r308-slot",
        label: "Tue 15:30-16:15",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 975,
        active: true,
      },
    });
    const tutor = await db.tutor.create({
      data: { id: "r308-tutor", englishName: "R308 Tutor", status: "ACTIVE" },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "r308-tutee",
        englishName: "R308 Learner",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    });
    const tuteeUser = await db.user.create({
      data: {
        id: "r308-tutee-user",
        name: "R308 Learner",
        email: "r308-tutee@example.test",
        role: "STUDENT",
        studentId: tutee.id,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
      },
    });
    const pairing = await db.pairing.create({
      data: {
        id: "r308-pairing",
        tutorId: tutor.id,
        termId: term.id,
        subject: "Chemistry",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 975,
        timeSlotId: slot.id,
        roomId: room.id,
        scheduleConfirmed: true,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });

    // Two earlier effective excused absences that earned an auto-excuse red card when threshold was 2.
    const d1 = new Date("2026-01-06T00:00:00.000Z");
    const d2 = new Date("2026-01-13T00:00:00.000Z");
    await db.session.create({
      data: {
        id: "r308-s1",
        tutorId: tutor.id,
        pairingId: pairing.id,
        date: d1,
        startMin: 0,
        endMin: 0,
        schoolYear: "26-27",
        quarter: "Q1",
        tutorStatus: "PRESENT",
        ...computeSessionHours({
          date: d1,
          startMin: 0,
          endMin: 0,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["EXCUSED_ABSENT"],
        }),
        tutees: {
          create: [
            {
              tuteeId: tutee.id,
              status: "EXCUSED_ABSENT",
              absenceReason: "Earlier excuse 1",
            },
          ],
        },
      },
    });
    const s2 = await db.session.create({
      data: {
        id: "r308-s2",
        tutorId: tutor.id,
        pairingId: pairing.id,
        date: d2,
        startMin: 0,
        endMin: 0,
        schoolYear: "26-27",
        quarter: "Q1",
        tutorStatus: "PRESENT",
        ...computeSessionHours({
          date: d2,
          startMin: 0,
          endMin: 0,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["EXCUSED_ABSENT"],
        }),
        tutees: {
          create: [
            {
              tuteeId: tutee.id,
              status: "EXCUSED_ABSENT",
              absenceReason: "Earlier excuse 2",
            },
          ],
        },
      },
    });
    const earlierAutoCard = await db.disciplinaryCard.create({
      data: {
        id: "r308-earned-auto-red",
        tuteeId: tutee.id,
        sessionId: s2.id,
        color: "RED",
        source: "AUTO",
        reviewStatus: "VALID",
        reason: formatExcuseAutoRedCardReason(2, 2),
      },
    });

    // Dated cohort #3 on 2026-01-20 with a deferred PENDING_TUTOR late excuse.
    const d3Str = "2026-01-20";
    const d3 = new Date(`${d3Str}T00:00:00.000Z`);
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: "r308:chem:2026-01-20",
        tutorId: tutor.id,
        termId: term.id,
        originalDate: d3Str,
        timeZone: DEFAULT_TIME_ZONE,
        kind: "REGULAR",
        sourceFingerprint: "fp-r308",
        assignments: {
          create: [
            {
              pairingId: pairing.id,
              subject: "Chemistry",
              tuteeIds: [tutee.id],
              primary: true,
            },
          ],
        },
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: d3Str,
        startMin: 930,
        endMin: 975,
        startsAt: parseProgramDateTime(`${d3Str}T15:30`, DEFAULT_TIME_ZONE),
        endsAt: parseProgramDateTime(`${d3Str}T16:15`, DEFAULT_TIME_ZONE),
        roomId: room.id,
        online: false,
        status: "RECORDED",
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: tutee.id,
        status: "SCHEDULED",
      },
    });
    const pendingExcuse = await db.sessionTuteeExcuse.create({
      data: {
        cohortId: cohort.id,
        tuteeId: tutee.id,
        submittedById: tuteeUser.id,
        status: "PENDING_TUTOR",
        isLate: true,
        reason: "Late overlap excuse",
      },
    });

    // Another session on the same day occupying 15:30-16:15, plus the held overlapping session.
    const otherPairing = await db.pairing.create({
      data: {
        id: "r308-other-pairing",
        tutorId: tutor.id,
        termId: term.id,
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 975,
        timeSlotId: slot.id,
        roomId: null,
        scheduleConfirmed: true,
      },
    });
    await db.session.create({
      data: {
        id: "r308-existing-overlap",
        tutorId: tutor.id,
        pairingId: otherPairing.id,
        date: d3,
        startMin: 930,
        endMin: 975,
        schoolYear: "26-27",
        quarter: "Q1",
        tutorStatus: "PRESENT",
        ...computeSessionHours({
          date: d3,
          startMin: 930,
          endMin: 975,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["PRESENT"],
        }),
        actualRoomId: room.id,
      },
    });
    const heldSession = await db.session.create({
      data: {
        id: "r308-held-session",
        tutorId: tutor.id,
        pairingId: pairing.id,
        planningCohortId: cohort.id,
        date: d3,
        startMin: 930,
        endMin: 975,
        month: "2026-01",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 45,
        shFactor: 0,
        shCount: 0,
        tutorStatus: "PRESENT",
        actualRoomId: room.id,
        tutees: {
          create: [
            {
              tuteeId: tutee.id,
              status: "EXCUSED_ABSENT",
              absenceReason: "Deferred late excuse while held",
            },
          ],
        },
        flags: {
          create: [
            {
              tutorId: tutor.id,
              expected: -1,
              observed: -2,
              state: "PENDING",
              decisionNote: "Session overlaps another saved block",
            },
          ],
        },
      },
    });

    // Correct the held session out of the overlap and mark tutee PRESENT -> releases hold & settles PENDING_TUTOR excuse.
    await correctAttendance(
      db,
      {
        id: heldSession.id,
        expectedUpdatedAt: heldSession.updatedAt,
        reason: "Moved to non-overlapping window; learner attended",
        date: d3,
        startMin: 1020,
        endMin: 1065,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: null,
        online: false,
        actualRoomId: room.id,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          {
            tuteeId: tutee.id,
            status: "PRESENT",
            absenceReason: null,
          },
        ],
      },
      { id: head.id, name: head.name },
    );

    const settledExcuse = await db.sessionTuteeExcuse.findUniqueOrThrow({
      where: { id: pendingExcuse.id },
    });
    expect(settledExcuse.status).not.toBe("PENDING_TUTOR");

    const cardAfter = await db.disciplinaryCard.findUniqueOrThrow({
      where: { id: earlierAutoCard.id },
    });
    expect(cardAfter.reviewStatus).toBe("VALID");
  });
});
