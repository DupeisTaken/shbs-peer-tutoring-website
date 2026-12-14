import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy, policyLockKey } from "~/server/policy-acceptance";
import {
  CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
  TUTOR_REENTRY_POLICY_REQUIRED_ERROR,
} from "~/lib/policy-evidence";
import { PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR } from "~/lib/session-planning";
import {
  ensureSessionPlanningWindow,
  previewSessionLocation,
  proposeSession,
  refreshTutorSessionPlanning,
  respondSession,
  sessionAttendanceContext,
  suggestSessionTime,
  sweepSessionPlanning,
} from "~/server/session-planning";
import { approveQualification } from "~/server/qualifications";
import { decideMembership } from "~/server/membership";
import * as transactions from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const NOW = new Date("2026-10-26T00:00:00Z");

const TUTOR_ID = "ctutor0000000000000001170";
const PENDING_TUTOR_ID = "ctutor0000000000000001171";
const PANEL_A_TUTOR_ID = "ctutor0000000000000001172";
const PANEL_B_TUTOR_ID = "ctutor0000000000000001173";
const TUTEE_ID = "ctutee0000000000000001170";
const PAIRING_A_ID = "cpairing00000000000001170";
const PAIRING_B_ID = "cpairing00000000000001171";
const MEETING_ID = "cmeeting00000000000001170";

function makeCaller(
  id: string,
  role: Session["role"],
  tutorId: string | null,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: `Synthetic ${id}`, email: `${id}@example.test` },
      role,
      tutorId,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

const tutorCaller = () => makeCaller("tutor-user", "ADMIN", TUTOR_ID);
const pendingTutorCaller = () =>
  makeCaller("pending-tutor-user", "TUTOR", PENDING_TUTOR_ID);
const headCaller = () => makeCaller("head-user", "HEAD", null);

async function publishPolicy(
  slug: "tutor-policy" | "tutee-policy",
  body: string,
  version = "1",
) {
  await db.policyDocument.upsert({
    where: { slug_locale: { slug, locale: "en" } },
    create: { slug, locale: "en", title: `${slug} v${version}`, body, version },
    update: { title: `${slug} v${version}`, body, version },
  });
  return currentPolicy(db, slug);
}

async function acceptCurrentPolicy(
  userId: string,
  slug: "tutor-policy" | "tutee-policy",
) {
  const policy = await currentPolicy(db, slug);
  await db.policyAcceptance.upsert({
    where: {
      userId_slug_revision: { userId, slug, revision: policy.revision },
    },
    create: {
      userId,
      slug,
      revision: policy.revision,
      snapshot: policy.documents,
      signature: `Signed ${userId}`,
    },
    update: {},
  });
  return policy;
}

let roomId: string;

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.programSettings.create({
    data: { id: "program", timeZone: "Asia/Shanghai" },
  });
  await db.programFeature.createMany({
    data: [
      { key: "MEETINGS", enabled: true },
      { key: "INTERVIEWS", enabled: true },
      { key: "DISCIPLINE", enabled: true },
    ],
  });
  await db.term.create({
    data: {
      id: "term-1170",
      name: "2026-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      startDate: new Date("2026-10-01T00:00:00Z"),
      endDate: new Date("2026-12-01T00:00:00Z"),
    },
  });
  await db.tutor.createMany({
    data: [
      { id: TUTOR_ID, englishName: "Active Tutor", status: "ACTIVE" },
      { id: PENDING_TUTOR_ID, englishName: "Pending Tutor", status: "PENDING" },
      { id: PANEL_A_TUTOR_ID, englishName: "Panel A", status: "ACTIVE" },
      { id: PANEL_B_TUTOR_ID, englishName: "Panel B", status: "ACTIVE" },
    ],
  });
  await db.tutee.create({
    data: { id: TUTEE_ID, englishName: "Non-Tutor Tutee", status: "ACTIVE" },
  });
  await db.user.createMany({
    data: [
      {
        id: "head-user",
        email: "head@example.test",
        role: "HEAD",
        emailVerifiedAt: NOW,
      },
      {
        id: "tutor-user",
        email: "tutor@example.test",
        role: "ADMIN",
        tutorId: TUTOR_ID,
        emailVerifiedAt: NOW,
      },
      {
        id: "pending-tutor-user",
        email: "pending-tutor@example.test",
        role: "TUTOR",
        tutorId: PENDING_TUTOR_ID,
        emailVerifiedAt: NOW,
      },
      {
        id: "panel-a-user",
        email: "panel-a@example.test",
        role: "TUTOR",
        tutorId: PANEL_A_TUTOR_ID,
        emailVerifiedAt: NOW,
      },
      {
        id: "panel-b-user",
        email: "panel-b@example.test",
        role: "TUTOR",
        tutorId: PANEL_B_TUTOR_ID,
        emailVerifiedAt: NOW,
      },
      {
        id: "tutee-user",
        email: "tutee@example.test",
        role: "STUDENT",
        studentId: TUTEE_ID,
        tuteeMember: true,
        tutorId: null,
        emailVerifiedAt: NOW,
      },
    ],
  });
  await db.academicProfile.create({
    data: {
      userId: "pending-tutor-user",
      status: "REPORTED",
      gradeLevel: 11,
      schoolYear: "26-27",
      confirmedAt: NOW,
      reconfirmRequired: false,
    },
  });
  roomId = (await db.room.create({ data: { name: "Room 1170" } })).id;
  await db.timeSlot.createMany({
    data: [
      {
        id: "slot-mon",
        label: "Monday 15:00",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
      },
      {
        id: "slot-tue",
        label: "Tuesday 15:00",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
      },
    ],
  });
  await db.courseGroup.createMany({
    data: [
      { id: "grp-math", name: "Math", rank: 0 },
      { id: "grp-phys", name: "Physics", rank: 1 },
    ],
  });
  await db.subjectLevel.create({
    data: { id: "lvl-std", name: "Standard", prefix: "", rank: 0 },
  });
  await db.subject.createMany({
    data: [
      {
        id: "subj-math",
        name: "Math",
        baseName: "Math",
        groupId: "grp-math",
        levelId: "lvl-std",
      },
      {
        id: "subj-phys",
        name: "Physics",
        baseName: "Physics",
        groupId: "grp-phys",
        levelId: "lvl-std",
      },
    ],
  });
  await db.$transaction(async (tx) => {
    await approveQualification(tx, TUTOR_ID, "subj-math", "head-user");
    await approveQualification(tx, PANEL_A_TUTOR_ID, "subj-math", "head-user");
  });
  await db.pairing.create({
    data: {
      id: PAIRING_A_ID,
      tutorId: TUTOR_ID,
      termId: "term-1170",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      timeSlotId: "slot-mon",
      scheduleConfirmed: true,
      roomId,
      roomMode: "FIXED",
      tutees: { create: [{ tuteeId: TUTEE_ID }] },
    },
  });
  await db.pairing.create({
    data: {
      id: PAIRING_B_ID,
      tutorId: TUTOR_ID,
      termId: "term-1170",
      subject: "Physics",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 945,
      timeSlotId: "slot-tue",
      scheduleConfirmed: true,
      roomId,
      roomMode: "FIXED",
      tutees: { create: [{ tuteeId: TUTEE_ID }] },
    },
  });
  await db.tutorMeeting.create({
    data: {
      id: MEETING_ID,
      title: "Policy Gate Meeting",
      date: new Date(Date.now() + 3 * 60 * 60 * 1000),
      termId: "term-1170",
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("Issue #1170: session-planning current-revision tutee & tutor policy enforcement", () => {
  it("enforces current-revision tutee-policy for non-tutor tutees in studentOwner (suggest, propose, respond, preview)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await publishPolicy("tutee-policy", "Tutee policy v1", "1");
    await acceptCurrentPolicy("tutor-user", "tutor-policy");
    await ensureSessionPlanningWindow(db, NOW);
    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-02", plan: { tutorId: TUTOR_ID } },
    });

    // Non-tutor tutee has NOT accepted tutee-policy -> blocked on suggest, propose, and preview.
    await expect(
      suggestSessionTime(
        db,
        { id: "tutee-user" },
        {
          cohortId: cohort.id,
          expectedVersion: cohort.version,
          clientKey: randomUUID(),
          date: "2026-11-03",
          startMin: 960,
          online: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    await expect(
      proposeSession(
        db,
        { id: "tutor-user", tutorId: TUTOR_ID },
        {
          cohortId: cohort.id,
          expectedVersion: cohort.version,
          clientKey: randomUUID(),
          scope: "ONE",
          kind: "RESCHEDULE",
          tuteeId: TUTEE_ID,
          date: "2026-11-03",
          startMin: 960,
          online: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
    });

    await expect(
      previewSessionLocation(
        db,
        { id: "tutee-user" },
        {
          mode: "suggest",
          cohortId: cohort.id,
          expectedVersion: cohort.version,
          scope: "ONE",
          kind: "RESCHEDULE",
          date: "2026-11-03",
          startMin: 960,
          online: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    // Non-tutor tutee accepts v1 -> suggest and propose succeed.
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    const proposal = await proposeSession(
      db,
      { id: "tutor-user", tutorId: TUTOR_ID },
      {
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: TUTEE_ID,
        date: "2026-11-03",
        startMin: 960,
        online: true,
      },
    );
    const req = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: proposal.id },
    });

    // Policy updated to v2 -> tutee's v1 acceptance is now STALE -> respond fails with PRECONDITION_FAILED.
    await publishPolicy("tutee-policy", "Tutee policy v2", "2");
    await expect(
      respondSession(
        db,
        { id: "tutee-user" },
        {
          requestId: req.id,
          offerId: req.currentOfferId!,
          expectedVersion: req.version,
          clientKey: randomUUID(),
          decision: "ACCEPT",
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    // Tutee accepts v2 -> respond succeeds.
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    await expect(
      respondSession(
        db,
        { id: "tutee-user" },
        {
          requestId: req.id,
          offerId: req.currentOfferId!,
          expectedVersion: req.version,
          clientKey: randomUUID(),
          decision: "ACCEPT",
        },
      ),
    ).resolves.toEqual({ id: req.id });
  });

  it("enforces current-revision tutor-policy on session-planning tutor mutations and keeps read-only paths lock-free", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await publishPolicy("tutee-policy", "Tutee policy v1", "1");
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    await ensureSessionPlanningWindow(db, NOW);
    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-02", plan: { tutorId: TUTOR_ID } },
    });

    // Without tutor-policy acceptance, refreshSchedule and proposeSession fail with the self-directed policy error.
    await expect(
      refreshTutorSessionPlanning(db, { id: "tutor-user", tutorId: TUTOR_ID }, NOW),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });
    await expect(
      proposeSession(
        db,
        { id: "tutor-user", tutorId: TUTOR_ID },
        {
          cohortId: cohort.id,
          expectedVersion: cohort.version,
          clientKey: randomUUID(),
          scope: "ONE",
          kind: "RESCHEDULE",
          tuteeId: TUTEE_ID,
          date: "2026-11-03",
          startMin: 960,
          online: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    // Accept v1, verify read-only previewSessionLocation and sessionAttendanceContext(..., lock=false) succeed without locking.
    await acceptCurrentPolicy("tutor-user", "tutor-policy");
    await expect(
      refreshTutorSessionPlanning(db, { id: "tutor-user", tutorId: TUTOR_ID }, NOW),
    ).resolves.toMatchObject({ refreshedAt: NOW });
    await expect(
      previewSessionLocation(
        db,
        { id: "tutor-user", tutorId: TUTOR_ID },
        {
          mode: "propose",
          cohortId: cohort.id,
          expectedVersion: cohort.version,
          scope: "ONE",
          kind: "RESCHEDULE",
          tuteeId: TUTEE_ID,
          date: "2026-11-03",
          startMin: 960,
          online: true,
        },
      ),
    ).resolves.toMatchObject({ online: true });

    const todayCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-26", plan: { tutorId: TUTOR_ID } },
    });
    await expect(
      sessionAttendanceContext(
        db,
        { id: "tutor-user", tutorId: TUTOR_ID },
        todayCohort.id,
        todayCohort.version,
        new Date("2026-10-26T09:00:00Z"),
        false,
      ),
    ).resolves.toMatchObject({ cohortId: todayCohort.id });

    // Publish v2 -> stale v1 acceptance is rejected.
    await publishPolicy("tutor-policy", "Tutor policy v2", "2");
    await expect(
      refreshTutorSessionPlanning(db, { id: "tutor-user", tutorId: TUTOR_ID }, NOW),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("Issue #1170: active-tutor participation mutations require current tutor-policy", () => {
  it("gates all active-tutor participation mutations on current-revision tutor-policy while keeping reads and opt-out/recall open", async () => {
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");

    // Seed an interview application with tutor-user as Admin chair + panel-a & panel-b.
    const app = await db.tutorApplication.create({
      data: {
        name: "Alice Candidate",
        email: "applicant-1170@example.test",
        status: "INTERVIEW",
        subjectIntents: { create: { subjectId: "subj-math" } },
        interviewers: {
          create: [
            { tutorId: TUTOR_ID, isHead: true },
            { tutorId: PANEL_A_TUTOR_ID },
            { tutorId: PANEL_B_TUTOR_ID },
          ],
        },
        votes: {
          create: [
            { tutorId: PANEL_A_TUTOR_ID, accept: true, comment: "ok" },
            { tutorId: PANEL_B_TUTOR_ID, accept: true, comment: "ok" },
          ],
        },
      },
    });

    const groupsBefore = await tutorCaller().pairingGroups.mine();

    // 1. All participation mutations MUST fail with PRECONDITION_FAILED before accepting tutor-policy.
    await expect(
      tutorCaller().tutor.submitAttendance({
        pairingId: PAIRING_A_ID,
        date: new Date("2026-10-19T00:00:00Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: TUTEE_ID, status: "PRESENT" }],
        comments: "Session completed",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      pendingTutorCaller().tutor.activateAccount({ available: true }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.setAvailability({ slotIds: ["slot-mon"] }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.setPairingSlot({
        pairingId: PAIRING_A_ID,
        slotId: "slot-mon",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.setWorkloadPreference({
        preferredMaximum: 2,
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.requestTuteeRemoval({
        pairingId: PAIRING_A_ID,
        tuteeId: TUTEE_ID,
        reason: "Tutee asked to leave",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.excuseMeeting({
        meetingId: MEETING_ID,
        reason: "Class conflict",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.cancelMeetingExcuse({ meetingId: MEETING_ID }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.setInterviewTime({
        applicationId: app.id,
        interviewAt: new Date("2026-11-05T07:00:00Z"),
        expectedUpdatedAt: app.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.castInterviewVote({
        applicationId: app.id,
        accept: true,
        comment: "Strong",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().tutor.decideInterview({
        applicationId: app.id,
        accept: true,
        comment: "Approved",
        expectedUpdatedAt: app.updatedAt,
        completion: {
          completedAt: new Date("2026-10-25T04:00:00Z"),
          durationMin: 30,
          attendedTutorIds: [TUTOR_ID, PANEL_A_TUTOR_ID],
        },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().pairingGroups.save({
        snapshot: groupsBefore.snapshot,
        groups: [
          { pairingIds: [PAIRING_A_ID, PAIRING_B_ID], slotId: "slot-mon" },
        ],
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().subjectAvailability.setMine({
        subjectId: "subj-math",
        willing: true,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().qualificationApplication.submit({
        subjectId: "subj-phys",
        reason: "Completed AP Physics",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // 2. Read-only activeTutorProcedure queries & staff setWillingness STILL work without tutor-policy!
    await expect(
      tutorCaller().personalSchedule.interviews({ view: "upcoming" }),
    ).resolves.toHaveProperty("appointments");
    await expect(
      tutorCaller().personalSchedule.meetings({ view: "upcoming" }),
    ).resolves.toHaveProperty("appointments");
    await expect(
      tutorCaller().tutor.checkAttendanceWarnings({
        pairingId: PAIRING_A_ID,
        date: new Date("2026-10-19T00:00:00Z"),
        tuteeIds: [TUTEE_ID],
      }),
    ).resolves.toHaveProperty("warnings");
    await expect(
      headCaller().subjectAvailability.setWillingness({
        tutorId: TUTOR_ID,
        subjectId: "subj-math",
        willing: true,
      }),
    ).resolves.toMatchObject({ tutorId: TUTOR_ID, willing: true });

    // 3. Opt-out via activateAccount({ available: false }) succeeds WITHOUT accepting tutor-policy!
    await expect(
      pendingTutorCaller().tutor.activateAccount({ available: false }),
    ).resolves.toEqual({ ok: true, status: "OPTED_OUT" });

    // Reset pending tutor to PENDING, accept v1 -> activateAccount({ available: true }) succeeds!
    await db.tutor.update({
      where: { id: PENDING_TUTOR_ID },
      data: { status: "PENDING" },
    });
    await acceptCurrentPolicy("pending-tutor-user", "tutor-policy");
    await expect(
      pendingTutorCaller().tutor.activateAccount({ available: true }),
    ).resolves.toEqual({ ok: true, status: "ACTIVE" });

    // 4. After accepting v1, all active-tutor participation mutations succeed!
    await acceptCurrentPolicy("tutor-user", "tutor-policy");

    await expect(
      tutorCaller().tutor.setWorkloadPreference({
        preferredMaximum: 2,
        expectedVersion: 0,
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      tutorCaller().tutor.setAvailability({ slotIds: ["slot-mon"] }),
    ).resolves.toMatchObject({ ok: true, count: 1 });
    await expect(
      tutorCaller().tutor.setPairingSlot({
        pairingId: PAIRING_A_ID,
        slotId: "slot-mon",
      }),
    ).resolves.toMatchObject({ id: PAIRING_A_ID });
    await expect(
      tutorCaller().subjectAvailability.setMine({
        subjectId: "subj-math",
        willing: false,
      }),
    ).resolves.toMatchObject({ willing: false });
    const qualReq = await tutorCaller().qualificationApplication.submit({
      subjectId: "subj-phys",
      reason: "Completed AP Physics",
    });
    expect(qualReq.id).toBeTruthy();
    await expect(
      tutorCaller().tutor.excuseMeeting({
        meetingId: MEETING_ID,
        reason: "Class conflict",
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      tutorCaller().tutor.cancelMeetingExcuse({ meetingId: MEETING_ID }),
    ).resolves.toEqual({ ok: true });
    const freshGroups = await tutorCaller().pairingGroups.mine();
    await expect(
      tutorCaller().pairingGroups.save({
        snapshot: freshGroups.snapshot,
        groups: [
          { pairingIds: [PAIRING_A_ID, PAIRING_B_ID], slotId: "slot-mon" },
        ],
      }),
    ).resolves.toHaveProperty("groups");
    await expect(
      tutorCaller().tutor.requestTuteeRemoval({
        pairingId: PAIRING_A_ID,
        tuteeId: TUTEE_ID,
        reason: "Tutee asked to leave",
      }),
    ).resolves.toMatchObject({ ok: true });
    const updatedApp = await tutorCaller().tutor.setInterviewTime({
      applicationId: app.id,
      interviewAt: new Date("2026-11-05T07:00:00Z"),
      expectedUpdatedAt: app.updatedAt,
    });
    await expect(
      tutorCaller().tutor.castInterviewVote({
        applicationId: app.id,
        accept: true,
        comment: "Strong",
      }),
    ).resolves.toMatchObject({ accept: true });
    await expect(
      tutorCaller().tutor.decideInterview({
        applicationId: app.id,
        accept: true,
        comment: "Approved",
        expectedUpdatedAt: updatedApp.updatedAt,
        completion: {
          completedAt: new Date("2026-10-25T04:00:00Z"),
          durationMin: 30,
          attendedTutorIds: [TUTOR_ID, PANEL_A_TUTOR_ID],
        },
      }),
    ).resolves.toEqual({ ok: true });

    // 5. Publish v2 -> v1 acceptance is now STALE: participation mutations fail, while recall & requestOptOut still succeed!
    await publishPolicy("tutor-policy", "Tutor policy v2", "2");

    await expect(
      tutorCaller().tutor.setWorkloadPreference({
        preferredMaximum: 3,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      tutorCaller().subjectAvailability.setMine({
        subjectId: "subj-math",
        willing: true,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Withdrawal/recall actions stay usable without accepting the new policy revision!
    const qualRow = await db.tutorApplication.findUniqueOrThrow({
      where: { id: qualReq.id },
      select: { updatedAt: true },
    });
    await expect(
      tutorCaller().qualificationApplication.recall({
        id: qualReq.id,
        expectedUpdatedAt: qualRow.updatedAt,
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      tutorCaller().tutor.requestOptOut({ reason: "Leaving after policy update" }),
    ).resolves.toMatchObject({ ok: true });
  });
});

describe("Issue #1170: canonical policy:<slug> lock ordering and fencing", () => {
  it("acquires policy:tutor-policy in canonical lock order across tutor participation mutations and keeps read-only paths lock-free", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await publishPolicy("tutee-policy", "Tutee policy v1", "1");
    await acceptCurrentPolicy("tutor-user", "tutor-policy");
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    await ensureSessionPlanningWindow(db, NOW);
    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-02", plan: { tutorId: TUTOR_ID } },
    });

    const acquired: string[] = [];
    const realLockEntity = transactions.lockEntity;
    vi.spyOn(transactions, "lockEntity").mockImplementation(async (tx, key) => {
      acquired.push(key);
      return realLockEntity(tx, key);
    });

    // 1. Read-only previewSessionLocation and sessionAttendanceContext(..., lock=false) acquire ZERO advisory locks.
    await previewSessionLocation(
      db,
      { id: "tutor-user", tutorId: TUTOR_ID },
      {
        mode: "propose",
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: TUTEE_ID,
        date: "2026-11-03",
        startMin: 960,
        online: true,
      },
    );
    const todayCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-26", plan: { tutorId: TUTOR_ID } },
    });
    await sessionAttendanceContext(
      db,
      { id: "tutor-user", tutorId: TUTOR_ID },
      todayCohort.id,
      todayCohort.version,
      new Date("2026-10-26T09:00:00Z"),
      false,
    );
    expect(acquired).toEqual([]);

    // 2. proposeSession acquires period -> username-namespace -> policy:tutee-policy -> policy:tutor-policy -> planned-room-schedule -> session-planning.
    acquired.length = 0;
    await proposeSession(
      db,
      { id: "tutor-user", tutorId: TUTOR_ID },
      {
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: TUTEE_ID,
        date: "2026-11-03",
        startMin: 960,
        online: true,
      },
    );
    const tuteePolicyIdx = acquired.indexOf(policyLockKey("tutee-policy"));
    const tutorPolicyIdx = acquired.indexOf(policyLockKey("tutor-policy"));
    const planningIdx = acquired.indexOf("session-planning");
    const periodIdx = acquired.indexOf("program:period");
    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(tuteePolicyIdx).toBeGreaterThan(periodIdx);
    expect(tutorPolicyIdx).toBeGreaterThan(tuteePolicyIdx);
    expect(planningIdx).toBeGreaterThan(tutorPolicyIdx);

    // 3. tutor.setAvailability acquires period -> account-profile -> policy:tutor-policy -> course-catalogue -> session-planning.
    acquired.length = 0;
    await tutorCaller().tutor.setAvailability({ slotIds: ["slot-mon"] });
    const availPeriod = acquired.indexOf("program:period");
    const availProfile = acquired.indexOf("account-profile:tutor-user");
    const availPolicy = acquired.indexOf(policyLockKey("tutor-policy"));
    const availCatalogue = acquired.indexOf("course-catalogue");
    const availPlanning = acquired.indexOf("session-planning");
    expect(availPeriod).toBeGreaterThanOrEqual(0);
    expect(availProfile).toBeGreaterThan(availPeriod);
    expect(availPolicy).toBeGreaterThan(availProfile);
    expect(availCatalogue).toBeGreaterThan(availPolicy);
    expect(availPlanning).toBeGreaterThan(availCatalogue);

    // 4. tutor.setWorkloadPreference acquires account-profile -> policy:tutor-policy.
    acquired.length = 0;
    await tutorCaller().tutor.setWorkloadPreference({
      preferredMaximum: 2,
      expectedVersion: 0,
    });
    expect(acquired.indexOf(policyLockKey("tutor-policy"))).toBeGreaterThan(
      acquired.indexOf("account-profile:tutor-user"),
    );

    // 5. qualificationApplication.submit acquires policy:tutor-policy before course-catalogue and qualification-request.
    acquired.length = 0;
    await tutorCaller().qualificationApplication.submit({
      subjectId: "subj-phys",
      reason: "Completed AP Physics",
    });
    const qualPolicy = acquired.indexOf(policyLockKey("tutor-policy"));
    const qualCatalogue = acquired.indexOf("course-catalogue");
    const qualReq = acquired.indexOf(`qualification-request:${TUTOR_ID}`);
    expect(qualPolicy).toBeGreaterThanOrEqual(0);
    expect(qualCatalogue).toBeGreaterThan(qualPolicy);
    expect(qualReq).toBeGreaterThan(qualCatalogue);

    // 6. subjectAvailability.setMine acquires policy:tutor-policy before subject-willingness.
    acquired.length = 0;
    await tutorCaller().subjectAvailability.setMine({
      subjectId: "subj-math",
      willing: false,
    });
    expect(
      acquired.indexOf(`subject-willingness:${TUTOR_ID}:subj-math`),
    ).toBeGreaterThan(acquired.indexOf(policyLockKey("tutor-policy")));
  });

  it("evaluates requirePolicy AFTER acquiring policy:<slug> so a policy update committed before lock grant rejects stale acceptance", async () => {
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await acceptCurrentPolicy("tutor-user", "tutor-policy");

    const realLockEntity = transactions.lockEntity;
    let bumped = false;
    vi.spyOn(transactions, "lockEntity").mockImplementation(async (tx, key) => {
      await realLockEntity(tx, key);
      if (key === policyLockKey("tutor-policy") && !bumped) {
        bumped = true;
        // Simulate an admin policy update that completed right before this tx was granted policy:tutor-policy.
        await tx.policyDocument.update({
          where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
          data: { body: "Tutor policy v2 updated before lock grant", version: "2" },
        });
      }
    });

    await expect(
      tutorCaller().tutor.setWorkloadPreference({
        preferredMaximum: 3,
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(bumped).toBe(true);
    const tutor = await db.tutor.findUniqueOrThrow({
      where: { id: TUTOR_ID },
      select: { workloadPreferenceVersion: true },
    });
    expect(tutor.workloadPreferenceVersion).toBe(0);
  });

  it("sweepSessionPlanning and affirmativePauseParticipants preserve pending requests and agreed pause exceptions when tutee-policy is updated", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await publishPolicy("tutee-policy", "Tutee policy v1", "1");
    await acceptCurrentPolicy("tutor-user", "tutor-policy");
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    await ensureSessionPlanningWindow(db, NOW);

    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-02", plan: { tutorId: TUTOR_ID } },
    });
    // 1. Open a pending request under v1, then publish tutee-policy v2.
    const pendingProposal = await proposeSession(
      db,
      { id: "tutor-user", tutorId: TUTOR_ID },
      {
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: TUTEE_ID,
        date: "2026-11-03",
        startMin: 960,
        online: true,
      },
    );
    await publishPolicy("tutee-policy", "Tutee policy v2", "2");
    await sweepSessionPlanning(db, NOW);
    // Background sweep must NOT close the pending request as STALE on policy update.
    expect(
      (
        await db.sessionPlanningRequest.findUniqueOrThrow({
          where: { id: pendingProposal.id },
        })
      ).status,
    ).toBe("PENDING");

    // 2. Accept under v2 to form an agreed reschedule on a paused date, then publish v3.
    await acceptCurrentPolicy("tutee-user", "tutee-policy");
    const req = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: pendingProposal.id },
    });
    await respondSession(
      db,
      { id: "tutee-user" },
      {
        requestId: req.id,
        offerId: req.currentOfferId!,
        expectedVersion: req.version,
        clientKey: randomUUID(),
        decision: "ACCEPT",
      },
    );
    const moved = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-03", plan: { tutorId: TUTOR_ID } },
    });
    const pause = await db.programCalendarDay.create({
      data: {
        date: "2026-11-03",
        endDate: "2026-11-03",
        reason: "Synthetic holiday pause",
        schedulingEffect: "PAUSE_REGULAR",
      },
    });
    await db.programCalendarPolicyRevision.create({
      data: {
        date: pause.date,
        endDate: pause.endDate,
        schedulingEffect: pause.schedulingEffect,
        active: true,
        version: pause.version,
        effectiveAt: NOW,
      },
    });
    await publishPolicy("tutee-policy", "Tutee policy v3", "3");
    // Agreed pause exception must remain valid for attendance even after tutee-policy v3.
    await expect(
      sessionAttendanceContext(
        db,
        { id: "tutor-user", tutorId: TUTOR_ID },
        moved.id,
        moved.version,
        new Date("2026-11-03T10:00:00Z"),
        false,
      ),
    ).resolves.toMatchObject({ cohortId: moved.id });
  });

  it("tutor.activateAccount rechecks live user revocation after lockAccountProfile", async () => {
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await acceptCurrentPolicy("pending-tutor-user", "tutor-policy");

    const realLockEntity = transactions.lockEntity;
    let revoked = false;
    vi.spyOn(transactions, "lockEntity").mockImplementation(async (tx, key) => {
      await realLockEntity(tx, key);
      if (key === "account-profile:pending-tutor-user" && !revoked) {
        revoked = true;
        await tx.user.update({
          where: { id: "pending-tutor-user" },
          data: { tutorAccessRevoked: true },
        });
      }
    });

    await expect(
      pendingTutorCaller().tutor.activateAccount({ available: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(revoked).toBe(true);
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: PENDING_TUTOR_ID } }))
        .status,
    ).toBe("PENDING");
  });

  it("closes tutor-policy bypass in account.completeRequiredProfile for already-complete active tutors", async () => {
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    // Give tutor-user a complete required profile (username, name, academics, availability, workload)
    // WITHOUT accepting tutor-policy.
    await db.user.update({
      where: { id: "tutor-user" },
      data: {
        username: "completetutor",
        firstName: "Complete",
        lastName: "Tutor",
        name: "Complete Tutor",
      },
    });
    await db.academicProfile.create({
      data: {
        userId: "tutor-user",
        status: "REPORTED",
        gradeLevel: 11,
        schoolYear: "26-27",
        confirmedAt: NOW,
        reconfirmRequired: false,
      },
    });
    await db.tutorAvailability.create({
      data: { tutorId: TUTOR_ID, slotId: "slot-mon" },
    });
    await db.tutor.update({
      where: { id: TUTOR_ID },
      data: { preferredAssignedBlocks: 2, workloadPreferenceVersion: 1 },
    });

    const userBefore = await db.user.findUniqueOrThrow({
      where: { id: "tutor-user" },
      select: { profileVersion: true },
    });

    await expect(
      tutorCaller().account.completeRequiredProfile({
        expectedProfileVersion: userBefore.profileVersion,
        availability: { slotIds: ["slot-tue"] },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    await expect(
      tutorCaller().account.completeRequiredProfile({
        expectedProfileVersion: userBefore.profileVersion,
        expectedWorkloadVersion: 1,
        preferredSessions: 4,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Once tutor-policy is accepted, the canonical-lock-order update succeeds.
    await acceptCurrentPolicy("tutor-user", "tutor-policy");
    await expect(
      tutorCaller().account.completeRequiredProfile({
        expectedProfileVersion: userBefore.profileVersion,
        expectedWorkloadVersion: 1,
        availability: { slotIds: ["slot-tue"] },
        preferredSessions: 3,
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("gates tutor REENTRY request and approval on current tutor-policy revision", async () => {
    await publishPolicy("tutor-policy", "Tutor policy v1", "1");
    await db.tutor.update({
      where: { id: PENDING_TUTOR_ID },
      data: { status: "OPTED_OUT" },
    });

    // Without tutor-policy acceptance, requestReentry fails with PRECONDITION_FAILED.
    await expect(
      pendingTutorCaller().tutor.requestReentry({ reason: "Returning" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    // Accept v1 -> requestReentry succeeds.
    await acceptCurrentPolicy("pending-tutor-user", "tutor-policy");
    const req = await pendingTutorCaller().tutor.requestReentry({
      reason: "Returning",
    });

    // Publish v2 before admin approves -> decideMembership rejects stale consent with tutor-specific message.
    await publishPolicy("tutor-policy", "Tutor policy v2", "2");
    await expect(
      decideMembership(db, "tutor", req.id, true, { id: "head-user" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: TUTOR_REENTRY_POLICY_REQUIRED_ERROR,
    });
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: PENDING_TUTOR_ID } }))
        .status,
    ).toBe("OPTED_OUT");

    // Accept v2 -> decideMembership approves reentry cleanly.
    await acceptCurrentPolicy("pending-tutor-user", "tutor-policy");
    await expect(
      decideMembership(db, "tutor", req.id, true, { id: "head-user" }),
    ).resolves.toEqual({ ok: true });
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: PENDING_TUTOR_ID } }))
        .status,
    ).toBe("ACTIVE");
  });
});
