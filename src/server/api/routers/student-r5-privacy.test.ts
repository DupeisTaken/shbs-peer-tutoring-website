import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn().mockResolvedValue(undefined) },
  isEmailDeliveryAvailable: () => false,
}));

import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  cancelTuteeSessionExcuse,
  excuseTuteeSession,
  reviewTuteeSessionExcuse,
} from "~/server/session-planning/tutee-excuse";
import { createCaller } from "../root";

const passwordHash = hashPasswordForTest("Synthetic-r5-privacy-739!");
const verifiedAt = new Date("2026-09-01T00:00:00Z");

async function callerFor(userId: string) {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: user.id, name: user.name, email: user.email },
      role: user.role,
      tutorId: user.tutorId,
      historyAccessRevision: user.historyAccessRevision,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function seedPolicyAcceptance(
  userId: string,
  slug: "tutee-policy" | "tutor-policy",
) {
  const doc = await db.policyDocument.findFirst({ where: { slug } });
  if (!doc) {
    await db.policyDocument.create({
      data: {
        slug,
        locale: "en",
        title: `Synthetic ${slug}`,
        body: `Synthetic ${slug} body`,
      },
    });
  }
  const current = await currentPolicy(db, slug);
  await db.policyAcceptance.upsert({
    where: {
      userId_slug_revision: { userId, slug, revision: current.revision },
    },
    update: {},
    create: {
      userId,
      slug,
      revision: current.revision,
      signature: "Synthetic Signature",
      snapshot: current.documents,
    },
  });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("Issue #1367 — tutee excuse subject isolation & post-transfer tutor attribution", () => {
  async function seedMultiSubjectCohortFixture() {
    await db.term.create({
      data: {
        id: "term-r5",
        name: "R5 Synthetic Term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
        signupClosesAt: new Date(0),
      },
    });
    await db.programFeature.upsert({
      where: { key: "DISCIPLINE" },
      update: { enabled: true },
      create: { key: "DISCIPLINE", enabled: true },
    });
    await db.tutor.createMany({
      data: [
        { id: "tutor-orig", englishName: "Original Tutor", status: "ACTIVE" },
        { id: "tutor-exec", englishName: "Executing Tutor", status: "ACTIVE" },
      ],
    });
    await db.tutee.createMany({
      data: [
        {
          id: "tutee-a",
          englishName: "Alice Tutee",
          status: "ACTIVE",
          intakeTermId: "term-r5",
        },
        {
          id: "tutee-b",
          englishName: "Bob Tutee",
          status: "ACTIVE",
          intakeTermId: "term-r5",
        },
        {
          id: "tutee-c",
          englishName: "Carol Continuation",
          status: "ACTIVE",
          intakeTermId: "term-r5",
        },
      ],
    });
    await db.user.createMany({
      data: [
        {
          id: "user-tutor-orig",
          email: "tutor-orig@example.test",
          name: "Original Tutor",
          role: "TUTOR",
          tutorId: "tutor-orig",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-tutor-exec",
          email: "tutor-exec@example.test",
          name: "Executing Tutor",
          role: "TUTOR",
          tutorId: "tutor-exec",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-tutee-a",
          email: "tutee-a@example.test",
          name: "Alice Tutee",
          role: "STUDENT",
          studentId: "tutee-a",
          tuteeMember: true,
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-tutee-b",
          email: "tutee-b@example.test",
          name: "Bob Tutee",
          role: "STUDENT",
          studentId: "tutee-b",
          tuteeMember: true,
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-tutee-c",
          email: "tutee-c@example.test",
          name: "Carol Continuation",
          role: "STUDENT",
          studentId: "tutee-c",
          tuteeMember: true,
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
      ],
    });
    await db.studentProfileOwnership.createMany({
      data: [
        { userId: "user-tutee-a", tuteeId: "tutee-a" },
        { userId: "user-tutee-b", tuteeId: "tutee-b" },
        { userId: "user-tutee-c", tuteeId: "tutee-c" },
      ],
    });
    await seedPolicyAcceptance("user-tutor-orig", "tutor-policy");
    await seedPolicyAcceptance("user-tutor-exec", "tutor-policy");
    await seedPolicyAcceptance("user-tutee-a", "tutee-policy");
    await seedPolicyAcceptance("user-tutee-b", "tutee-policy");
    await seedPolicyAcceptance("user-tutee-c", "tutee-policy");

    await db.pairing.createMany({
      data: [
        {
          id: "pair-math",
          subject: "Mathematics",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-orig",
          termId: "term-r5",
        },
        {
          id: "pair-phys",
          subject: "Physics",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-orig",
          termId: "term-r5",
        },
        {
          id: "pair-chem",
          subject: "Chemistry",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-orig",
          termId: "term-r5",
        },
        {
          id: "pair-bio",
          subject: "Biology",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-orig",
          termId: "term-r5",
        },
      ],
    });
    await db.pairingGroup.create({
      data: {
        id: "group-r5",
        tutorId: "tutor-orig",
        termId: "term-r5",
        primaryPairingId: "pair-math",
      },
    });
    await db.pairing.updateMany({
      where: { id: { in: ["pair-math", "pair-phys", "pair-chem", "pair-bio"] } },
      data: { groupId: "group-r5" },
    });
    await db.pairingTutee.createMany({
      data: [
        { pairingId: "pair-math", tuteeId: "tutee-a" },
        { pairingId: "pair-phys", tuteeId: "tutee-b" },
        { pairingId: "pair-chem", tuteeId: "tutee-b" },
        { pairingId: "pair-chem", tuteeId: "tutee-c" },
        { pairingId: "pair-bio", tuteeId: "tutee-b" },
      ],
    });

    const createGroupCohort = async (
      planId: string,
      cohortId: string,
      date: string,
      startsAt: Date,
      endsAt: Date,
    ) => {
      await db.sessionPlan.create({
        data: {
          id: planId,
          generationKey: `gen-${planId}`,
          tutorId: "tutor-orig",
          termId: "term-r5",
          originalDate: date,
          timeZone: "Asia/Shanghai",
          sourceFingerprint: `fp-${planId}`,
          assignments: {
            create: [
              {
                pairingId: "pair-math",
                subject: "Mathematics",
                tuteeIds: ["tutee-a"],
                primary: true,
              },
              {
                pairingId: "pair-phys",
                subject: "Physics",
                tuteeIds: ["tutee-b"],
                primary: false,
              },
              {
                pairingId: "pair-chem",
                subject: "Chemistry",
                tuteeIds: ["tutee-b"],
                primary: false,
              },
              {
                pairingId: "pair-bio",
                subject: "Biology",
                tuteeIds: ["tutee-a", "tutee-b"],
                primary: false,
              },
            ],
          },
          continuationMembers: {
            create: [
              // Carol joined Chemistry as an active continuation member
              {
                pairingId: "pair-chem",
                tuteeId: "tutee-c",
                assignmentId: `${planId}-assign-c-chem`,
                joinedAt: new Date("2026-10-01T00:00:00Z"),
                releasedAt: null,
              },
              // Alice was explicitly released from Biology
              {
                pairingId: "pair-bio",
                tuteeId: "tutee-a",
                sourceTuteeId: "tutee-a",
                joinedAt: new Date("2026-10-01T00:00:00Z"),
                releasedAt: new Date("2026-10-05T00:00:00Z"),
              },
            ],
          },
        },
      });
      await db.sessionPlanCohort.create({
        data: {
          id: cohortId,
          planId,
          date,
          startMin: 930,
          endMin: 975,
          startsAt,
          endsAt,
          status: "SCHEDULED",
        },
      });
      await db.sessionPlanParticipant.createMany({
        data: [
          {
            id: `${cohortId}-p-a`,
            planId,
            cohortId,
            tuteeId: "tutee-a",
            status: "SCHEDULED",
          },
          {
            id: `${cohortId}-p-b`,
            planId,
            cohortId,
            tuteeId: "tutee-b",
            status: "SCHEDULED",
          },
          {
            id: `${cohortId}-p-c`,
            planId,
            cohortId,
            tuteeId: "tutee-c",
            status: "SCHEDULED",
          },
        ],
      });
    };

    // Cohort 1 (main multi-subject group cohort)
    await createGroupCohort(
      "plan-group-1",
      "cohort-group-1",
      "2026-10-22",
      new Date("2026-10-22T15:30:00+08:00"),
      new Date("2026-10-22T16:15:00+08:00"),
    );
    // Cohort 2 (for testing rejection notification isolation)
    await createGroupCohort(
      "plan-group-2",
      "cohort-group-2",
      "2026-10-29",
      new Date("2026-10-29T15:30:00+08:00"),
      new Date("2026-10-29T16:15:00+08:00"),
    );
  }

  it("scopes excuse notifications (red card, approved, rejected, tutor notices) and student.me.selfExcuses to only the student's own subjects (incl. active continuationMembers)", async () => {
    await seedMultiSubjectCohortFixture();

    // Seed 2 prior effective excused absences for Alice so her 3rd excuse auto-issues a red card
    await db.session.createMany({
      data: [
        {
          id: "prior-sess-1",
          date: new Date("2026-10-08T00:00:00Z"),
          tutorStatus: "PRESENT",
          startMin: 930,
          endMin: 990,
          month: "2026-10",
          schoolYear: "26-27",
          quarter: "Q1",
          durationMin: 60,
          shFactor: 1,
          shCount: 1,
          pairingId: "pair-math",
          tutorId: "tutor-orig",
        },
        {
          id: "prior-sess-2",
          date: new Date("2026-10-15T00:00:00Z"),
          tutorStatus: "PRESENT",
          startMin: 930,
          endMin: 990,
          month: "2026-10",
          schoolYear: "26-27",
          quarter: "Q1",
          durationMin: 60,
          shFactor: 1,
          shCount: 1,
          pairingId: "pair-math",
          tutorId: "tutor-orig",
        },
      ],
    });
    await db.sessionTutee.createMany({
      data: [
        {
          sessionId: "prior-sess-1",
          tuteeId: "tutee-a",
          status: "EXCUSED_ABSENT",
        },
        {
          sessionId: "prior-sess-2",
          tuteeId: "tutee-a",
          status: "EXCUSED_ABSENT",
        },
      ],
    });

    const cohortVersion = async (cohortId: string) =>
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: cohortId },
          select: { version: true },
        })
      ).version;

    // 1. Alice submits an advance excuse on cohort-group-1 (crosses 3-excuse auto red card threshold)
    const advanceNow = new Date("2026-10-20T12:00:00+08:00");
    const aliceResult = await excuseTuteeSession(
      db,
      { id: "user-tutee-a" },
      {
        cohortId: "cohort-group-1",
        reason: "Medical appointment",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: null,
      },
      advanceNow,
    );
    expect(aliceResult.status).toBe("EXCUSED");
    expect(aliceResult.redCardAwarded).toBe(true);

    // Verify Alice's tutee_excuse_red_card notification contains ONLY Mathematics
    const aliceNotices = await db.notification.findMany({
      where: { userId: "user-tutee-a", event: "tutee_excuse_red_card" },
    });
    expect(aliceNotices).toHaveLength(1);
    const redCardSerialized = JSON.stringify(aliceNotices[0]);
    expect(redCardSerialized).toContain("Mathematics");
    expect(redCardSerialized).not.toContain("Physics");
    expect(redCardSerialized).not.toContain("Chemistry");
    expect(redCardSerialized).not.toContain("Biology");

    // Verify Tutor's tutee_session_excused notification for Alice also names ONLY Mathematics
    const tutorAliceNotices = await db.notification.findMany({
      where: { userId: "user-tutor-orig", event: "tutee_session_excused" },
    });
    expect(tutorAliceNotices).toHaveLength(1);
    const tutorAliceSerialized = JSON.stringify(tutorAliceNotices[0]);
    expect(tutorAliceSerialized).toContain("Mathematics");
    expect(tutorAliceSerialized).not.toContain("Physics");
    expect(tutorAliceSerialized).not.toContain("Chemistry");
    expect(tutorAliceSerialized).not.toContain("Biology");

    // Verify student.me.selfExcuses for Alice contains ONLY ["Mathematics"]
    const aliceCaller = await callerFor("user-tutee-a");
    const aliceMe = await aliceCaller.student.me({ page: 0 });
    expect(aliceMe.selfExcuses).toHaveLength(1);
    expect(aliceMe.selfExcuses[0]!.subjects).toEqual(["Mathematics"]);
    expect(aliceMe.selfExcuses[0]!.tutorName).toBe("Original Tutor");

    // 2. Carol (active continuation member on Chemistry) submits a late excuse on cohort-group-1 -> Tutor APPROVES
    const lateNow1 = new Date("2026-10-22T10:00:00+08:00");
    const carolApproveReq = await excuseTuteeSession(
      db,
      { id: "user-tutee-c" },
      {
        cohortId: "cohort-group-1",
        reason: "Sudden fever",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: null,
      },
      lateNow1,
    );
    expect(carolApproveReq.status).toBe("PENDING_TUTOR");

    await reviewTuteeSessionExcuse(
      db,
      { id: "user-tutor-orig", tutorId: "tutor-orig" },
      {
        excuseId: carolApproveReq.id,
        decision: "APPROVE",
        expectedVersion: carolApproveReq.version,
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
      },
      lateNow1,
    );

    const carolApprovedNotices = await db.notification.findMany({
      where: { userId: "user-tutee-c", event: "tutee_excuse_approved" },
    });
    expect(carolApprovedNotices).toHaveLength(1);
    const approvedSerialized = JSON.stringify(carolApprovedNotices[0]);
    expect(approvedSerialized).toContain("Chemistry");
    expect(approvedSerialized).not.toContain("Mathematics");
    expect(approvedSerialized).not.toContain("Physics");
    expect(approvedSerialized).not.toContain("Biology");

    // 3. Carol submits a late excuse on cohort-group-2 -> Tutor REJECTS
    const lateNow2 = new Date("2026-10-29T10:00:00+08:00");
    const carolRejectReq = await excuseTuteeSession(
      db,
      { id: "user-tutee-c" },
      {
        cohortId: "cohort-group-2",
        reason: "Missed bus",
        expectedCohortVersion: await cohortVersion("cohort-group-2"),
        expectedExcuseVersion: null,
      },
      lateNow2,
    );
    expect(carolRejectReq.status).toBe("PENDING_TUTOR");

    await reviewTuteeSessionExcuse(
      db,
      { id: "user-tutor-orig", tutorId: "tutor-orig" },
      {
        excuseId: carolRejectReq.id,
        decision: "REJECT",
        note: "Too late",
        expectedVersion: carolRejectReq.version,
        expectedCohortVersion: await cohortVersion("cohort-group-2"),
      },
      lateNow2,
    );

    const carolRejectedNotices = await db.notification.findMany({
      where: { userId: "user-tutee-c", event: "tutee_excuse_rejected" },
    });
    expect(carolRejectedNotices).toHaveLength(1);
    const rejectedSerialized = JSON.stringify(carolRejectedNotices[0]);
    expect(rejectedSerialized).toContain("Chemistry");
    expect(rejectedSerialized).not.toContain("Mathematics");
    expect(rejectedSerialized).not.toContain("Physics");
    expect(rejectedSerialized).not.toContain("Biology");

    // Verify student.me.selfExcuses for Carol returns ONLY ["Chemistry"]
    const carolCaller = await callerFor("user-tutee-c");
    const carolMe = await carolCaller.student.me({ page: 0 });
    expect(carolMe.selfExcuses).toHaveLength(2);
    for (const excuse of carolMe.selfExcuses) {
      expect(excuse.subjects).toEqual(["Chemistry"]);
    }

    // 4. Bob submits advance excuse and cancels -> Tutor's cancel notice excludes Mathematics
    const bobExcuse = await excuseTuteeSession(
      db,
      { id: "user-tutee-b" },
      {
        cohortId: "cohort-group-1",
        reason: "Family event",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: null,
      },
      advanceNow,
    );
    await cancelTuteeSessionExcuse(
      db,
      { id: "user-tutee-b" },
      {
        cohortId: "cohort-group-1",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: bobExcuse.version,
      },
      advanceNow,
    );
    const cancelNotices = await db.notification.findMany({
      where: { userId: "user-tutor-orig", event: "tutee_excuse_cancelled" },
    });
    expect(cancelNotices).toHaveLength(1);
    const cancelSerialized = JSON.stringify(cancelNotices[0]);
    expect(cancelSerialized).toContain("Physics");
    expect(cancelSerialized).toContain("Chemistry");
    expect(cancelSerialized).toContain("Biology");
    expect(cancelSerialized).not.toContain("Mathematics");
  });

  it("resolves post-transfer executing tutor via SessionPlanExecution and respects SessionParticipantExecution ownership in student.me.selfExcuses", async () => {
    await seedMultiSubjectCohortFixture();

    // Also transfer cohort-group-1 participant for tutee-a to a new canonical tutee profile owned by a target user
    await db.tutee.create({
      data: {
        id: "tutee-a-target",
        englishName: "Alice Transferred",
        status: "ACTIVE",
        intakeTermId: "term-r5",
      },
    });
    await db.user.create({
      data: {
        id: "user-tutee-a-target",
        email: "tutee-a-target@example.test",
        name: "Alice Transferred",
        role: "STUDENT",
        studentId: "tutee-a-target",
        tuteeMember: true,
        emailVerifiedAt: verifiedAt,
        passwordHash,
      },
    });
    await db.studentProfileOwnership.create({
      data: { userId: "user-tutee-a-target", tuteeId: "tutee-a-target" },
    });
    await seedPolicyAcceptance("user-tutee-a-target", "tutee-policy");

    // Seed transferred target pairings owned by tutor-exec so transferredPlanIsCurrent passes
    await db.pairing.createMany({
      data: [
        {
          id: "pair-math-exec",
          subject: "Mathematics",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-exec",
          termId: "term-r5",
        },
        {
          id: "pair-phys-exec",
          subject: "Physics",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-exec",
          termId: "term-r5",
        },
        {
          id: "pair-chem-exec",
          subject: "Chemistry",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-exec",
          termId: "term-r5",
        },
        {
          id: "pair-bio-exec",
          subject: "Biology",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          tutorId: "tutor-exec",
          termId: "term-r5",
        },
      ],
    });
    await db.pairingGroup.create({
      data: {
        id: "group-r5-exec",
        tutorId: "tutor-exec",
        termId: "term-r5",
        primaryPairingId: "pair-math-exec",
      },
    });
    await db.pairing.updateMany({
      where: {
        id: {
          in: [
            "pair-math-exec",
            "pair-phys-exec",
            "pair-chem-exec",
            "pair-bio-exec",
          ],
        },
      },
      data: { groupId: "group-r5-exec" },
    });
    await db.pairingTutee.createMany({
      data: [
        { pairingId: "pair-math-exec", tuteeId: "tutee-a-target" },
        { pairingId: "pair-phys-exec", tuteeId: "tutee-b" },
        { pairingId: "pair-chem-exec", tuteeId: "tutee-b" },
        { pairingId: "pair-chem-exec", tuteeId: "tutee-c" },
        { pairingId: "pair-bio-exec", tuteeId: "tutee-b" },
      ],
    });

    // Transfer plan-group-1 from tutor-orig to tutor-exec via SessionPlanExecution
    await db.sessionPlanExecution.create({
      data: {
        planId: "plan-group-1",
        tutorId: "tutor-exec",
        receiptId: "rcpt-transfer-1",
        assignments: [
          { sourcePairingId: "pair-math", targetPairingId: "pair-math-exec" },
          { sourcePairingId: "pair-phys", targetPairingId: "pair-phys-exec" },
          { sourcePairingId: "pair-chem", targetPairingId: "pair-chem-exec" },
          { sourcePairingId: "pair-bio", targetPairingId: "pair-bio-exec" },
        ],
      },
    });
    await db.sessionParticipantExecution.create({
      data: {
        participantId: "cohort-group-1-p-a",
        tuteeId: "tutee-a-target",
        receiptId: "rcpt-transfer-1",
      },
    });

    const cohortVersion = async (cohortId: string) =>
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: cohortId },
          select: { version: true },
        })
      ).version;

    // Target user excuses the transferred session
    const advanceNow = new Date("2026-10-20T12:00:00+08:00");
    await excuseTuteeSession(
      db,
      { id: "user-tutee-a-target" },
      {
        cohortId: "cohort-group-1",
        reason: "Transferred excuse",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: null,
      },
      advanceNow,
    );

    // Target user's student.me shows the executing tutor name (NOT stale pre-transfer Original Tutor) and ONLY Mathematics
    const targetCaller = await callerFor("user-tutee-a-target");
    const targetMe = await targetCaller.student.me({ page: 0 });
    expect(targetMe.selfExcuses).toHaveLength(1);
    expect(targetMe.selfExcuses[0]!.tutorName).toBe("Executing Tutor");
    expect(targetMe.selfExcuses[0]!.subjects).toEqual(["Mathematics"]);

    // Superseded original owner must NOT see the transferred-away excuse
    const originalCaller = await callerFor("user-tutee-a");
    const originalMe = await originalCaller.student.me({ page: 0 });
    expect(originalMe.selfExcuses).toHaveLength(0);

    // Non-participant-transferred tutee (Carol) on the same transferred plan also sees Executing Tutor
    await excuseTuteeSession(
      db,
      { id: "user-tutee-c" },
      {
        cohortId: "cohort-group-1",
        reason: "Carol excuse",
        expectedCohortVersion: await cohortVersion("cohort-group-1"),
        expectedExcuseVersion: null,
      },
      advanceNow,
    );
    const carolCaller = await callerFor("user-tutee-c");
    const carolMe = await carolCaller.student.me({ page: 0 });
    expect(carolMe.selfExcuses).toHaveLength(1);
    expect(carolMe.selfExcuses[0]!.tutorName).toBe("Executing Tutor");
    expect(carolMe.selfExcuses[0]!.subjects).toEqual(["Chemistry"]);
  });
});

describe("Issue #1369 — student.feedbackList & student.feedbackListPage tutor access gates", () => {
  async function seedFeedbackFixture(shareFeedbackWithTutors = true) {
    await db.term.create({
      data: {
        id: "term-fb",
        name: "Feedback Term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
        signupClosesAt: new Date(0),
      },
    });
    await db.studentSettings.upsert({
      where: { id: "program" },
      update: { shareFeedbackWithTutors },
      create: { id: "program", shareFeedbackWithTutors },
    });
    await db.tutor.createMany({
      data: [
        { id: "tutor-fb", englishName: "Tutor One", status: "ACTIVE" },
        {
          id: "tutor-fb-viewer",
          englishName: "Viewer Linked Tutor",
          status: "ACTIVE",
        },
      ],
    });
    await db.tutee.create({
      data: {
        id: "tutee-fb",
        englishName: "Private Tutee",
        status: "ACTIVE",
        intakeTermId: "term-fb",
      },
    });
    await db.user.createMany({
      data: [
        {
          id: "user-tutor-fb",
          email: "tutor-fb@example.test",
          name: "Tutor One",
          role: "TUTOR",
          tutorId: "tutor-fb",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-head-fb",
          email: "head-fb@example.test",
          name: "Head Staff",
          role: "HEAD",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-admin-fb",
          email: "admin-fb@example.test",
          name: "Admin Staff",
          role: "ADMIN",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-coord-fb",
          email: "coord-fb@example.test",
          name: "Coord Staff",
          role: "COORDINATOR",
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
        {
          id: "user-viewer-fb",
          email: "viewer-fb@example.test",
          name: "Viewer Observer",
          role: "VIEWER",
          tutorId: "tutor-fb-viewer",
          tutorAccessRevoked: true,
          emailVerifiedAt: verifiedAt,
          passwordHash,
        },
      ],
    });
    await db.pairing.create({
      data: {
        id: "pair-fb",
        subject: "Calculus",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 990,
        tutorId: "tutor-fb",
        termId: "term-fb",
      },
    });
    await db.session.create({
      data: {
        id: "sess-fb",
        date: new Date("2026-10-12T00:00:00Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 990,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 60,
        shFactor: 1,
        shCount: 1,
        pairingId: "pair-fb",
        tutorId: "tutor-fb",
      },
    });
    await db.studentFeedback.create({
      data: {
        id: "fb-1",
        studentId: "tutee-fb",
        sessionId: "sess-fb",
        rating: 4,
        body: "Confidential tutee feedback note",
      },
    });
  }

  it("allows active non-departed tutors when sharing is enabled, and denies when sharing is disabled", async () => {
    await seedFeedbackFixture(true);
    const tutorCaller = await callerFor("user-tutor-fb");

    const list = await tutorCaller.student.feedbackList({ page: 0 });
    expect(list).toHaveLength(1);
    expect(list[0]!.body).toBe("Confidential tutee feedback note");
    expect(list[0]!.studentName).toBe("Private Tutee");

    const page = await tutorCaller.student.feedbackListPage({ page: 0 });
    expect(page.rows).toHaveLength(1);
    expect(page.more).toBe(false);

    await db.studentSettings.update({
      where: { id: "program" },
      data: { shareFeedbackWithTutors: false },
    });
    await expect(
      tutorCaller.student.feedbackList({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      tutorCaller.student.feedbackListPage({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("blocks departed tutors (both observer-retained and observer-revoked) while restoring access after a cleared departure", async () => {
    await seedFeedbackFixture(true);
    const tutorCaller = await callerFor("user-tutor-fb");

    // Departed with observer access still active
    await db.schoolDeparture.create({
      data: {
        userId: "user-tutor-fb",
        reason: "GRADUATED",
        source: "MANUAL",
        observerRevoked: false,
      },
    });
    await expect(
      tutorCaller.student.feedbackList({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      tutorCaller.student.feedbackListPage({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Departed with observer access revoked
    await db.schoolDeparture.update({
      where: { userId: "user-tutor-fb" },
      data: { observerRevoked: true },
    });
    await expect(
      tutorCaller.student.feedbackList({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      tutorCaller.student.feedbackListPage({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Returned (departure reason cleared to null) -> active tutor regains access
    await db.schoolDeparture.update({
      where: { userId: "user-tutor-fb" },
      data: { reason: null, observerRevoked: false },
    });
    const restored = await tutorCaller.student.feedbackListPage({ page: 0 });
    expect(restored.rows).toHaveLength(1);
    expect(restored.rows[0]!.body).toBe("Confidential tutee feedback note");
  });

  it.each([
    "OPTED_OUT",
    "GRADUATED",
    "TRANSFERRED",
    "ARCHIVED",
    "PENDING",
  ] as const)(
    "blocks inactive tutor (%s) from reading private StudentFeedback even when sharing is enabled",
    async (status) => {
      await seedFeedbackFixture(true);
      await db.tutor.update({
        where: { id: "tutor-fb" },
        data: { status },
      });
      const tutorCaller = await callerFor("user-tutor-fb");

      await expect(
        tutorCaller.student.feedbackList({ page: 0 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        tutorCaller.student.feedbackListPage({ page: 0 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it("blocks revoked tutors and VIEWERs, while preserving full access for HEAD, ADMIN, and COORDINATOR staff", async () => {
    await seedFeedbackFixture(true);

    // Revoked tutor
    await db.user.update({
      where: { id: "user-tutor-fb" },
      data: { tutorAccessRevoked: true },
    });
    const revokedCaller = await callerFor("user-tutor-fb");
    await expect(
      revokedCaller.student.feedbackList({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      revokedCaller.student.feedbackListPage({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // VIEWER (even with tutorId linked)
    const viewerCaller = await callerFor("user-viewer-fb");
    await expect(
      viewerCaller.student.feedbackList({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      viewerCaller.student.feedbackListPage({ page: 0 }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Staff (HEAD, ADMIN, COORDINATOR) retain full access even when sharing with tutors is disabled
    await db.studentSettings.update({
      where: { id: "program" },
      data: { shareFeedbackWithTutors: false },
    });
    for (const staffId of ["user-head-fb", "user-admin-fb", "user-coord-fb"]) {
      const staffCaller = await callerFor(staffId);
      const list = await staffCaller.student.feedbackList({ page: 0 });
      expect(list).toHaveLength(1);
      expect(list[0]!.body).toBe("Confidential tutee feedback note");
      const page = await staffCaller.student.feedbackListPage({ page: 0 });
      expect(page.rows).toHaveLength(1);
    }
  });
});
