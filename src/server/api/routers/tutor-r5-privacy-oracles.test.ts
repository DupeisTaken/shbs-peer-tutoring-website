import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

// These destructive fixtures use only the isolated loopback shbs_shipping_test database.
assertIsolatedTestDatabase(process.env.DATABASE_URL);

const INACTIVE_STATUSES = [
  "OPTED_OUT",
  "GRADUATED",
  "TRANSFERRED",
  "ARCHIVED",
  "PENDING",
] as const;

type InactiveStatus = (typeof INACTIVE_STATUSES)[number];

function makeCaller(
  userId: string,
  tutorId: string,
  role: Session["role"] = "TUTOR",
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id: userId,
        name: `User ${userId}`,
        email: `${userId}@example.test`,
      },
      role,
      tutorId,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function seedTutorAccount(params: {
  id: string;
  tutorId: string;
  role?: Session["role"];
  status?: "ACTIVE" | InactiveStatus;
  departed?: { reason: string; observerRevoked?: boolean };
  acceptTutorPolicy?: boolean;
}) {
  const {
    id,
    tutorId,
    role = "TUTOR",
    status = "ACTIVE",
    departed,
    acceptTutorPolicy = false,
  } = params;
  await db.tutor.create({
    data: {
      id: tutorId,
      englishName: `Synthetic ${tutorId}`,
      status,
    },
  });
  await db.user.create({
    data: {
      id,
      email: `${id}@example.test`,
      name: `Synthetic ${id}`,
      role,
      tutorId,
      tutorAccessRevoked: role === "VIEWER",
      emailVerifiedAt: new Date(),
    },
  });
  if (departed) {
    await db.schoolDeparture.create({
      data: {
        userId: id,
        reason: departed.reason,
        source: "MANUAL",
        observerRevoked: departed.observerRevoked ?? false,
      },
    });
  }
  if (acceptTutorPolicy) {
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
      create: {
        slug: "tutor-policy",
        locale: "en",
        title: "Synthetic tutor policy",
        body: "Synthetic tutor policy body",
        version: "1",
      },
      update: {},
    });
    const policy = await currentPolicy(db, "tutor-policy");
    await db.policyAcceptance.create({
      data: {
        userId: id,
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: policy.documents,
        signature: `Synthetic ${id}`,
      },
    });
  }
}

beforeEach(async () => {
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#1368 tutor.castInterviewVote uniform FORBIDDEN for non-panelists", () => {
  it("returns identical FORBIDDEN across nonexistent, invalidated, closed, and active applications for non-panelist tutors", async () => {
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: { key: "INTERVIEWS", enabled: true },
      update: { enabled: true },
    });

    await seedTutorAccount({
      id: "panelist-user",
      tutorId: "ctutor1368panelist0000001",
      acceptTutorPolicy: true,
    });
    await seedTutorAccount({
      id: "outsider-with-policy",
      tutorId: "ctutor1368outsider0000001",
      acceptTutorPolicy: true,
    });
    await seedTutorAccount({
      id: "outsider-no-policy",
      tutorId: "ctutor1368outsider0000002",
      acceptTutorPolicy: false,
    });

    const activeApp = await db.tutorApplication.create({
      data: {
        name: "Active Candidate",
        email: "active@example.test",
        status: "INTERVIEW",
        interviewers: {
          create: { tutorId: "ctutor1368panelist0000001", isHead: false },
        },
      },
    });
    const invalidatedApp = await db.tutorApplication.create({
      data: {
        name: "Invalidated Candidate",
        email: "invalidated@example.test",
        status: "INTERVIEW",
        invalidatedAt: new Date("2026-05-01T00:00:00Z"),
        invalidReason: "Duplicate submission",
        interviewers: {
          create: { tutorId: "ctutor1368panelist0000001", isHead: false },
        },
      },
    });
    const closedAcceptedApp = await db.tutorApplication.create({
      data: {
        name: "Accepted Candidate",
        email: "accepted@example.test",
        status: "ACCEPTED",
        interviewers: {
          create: { tutorId: "ctutor1368panelist0000001", isHead: false },
        },
      },
    });
    const closedRejectedApp = await db.tutorApplication.create({
      data: {
        name: "Rejected Candidate",
        email: "rejected@example.test",
        status: "REJECTED",
        interviewers: {
          create: { tutorId: "ctutor1368panelist0000001", isHead: false },
        },
      },
    });
    const qualSubject = await db.subject.create({
      data: { name: "Synthetic Qualification Subject" },
    });
    const recalledApp = await db.tutorApplication.create({
      data: {
        type: "ADDITIONAL_SUBJECT",
        name: "Recalled Candidate",
        email: "recalled@example.test",
        status: "RECALLED",
        recalledAt: new Date("2026-05-01T00:00:00Z"),
        recalledById: "panelist-user",
        requestedTutorId: "ctutor1368panelist0000001",
        requestedSubjectId: qualSubject.id,
        qualificationReason: "Requesting additional subject qualification",
        interviewers: {
          create: { tutorId: "ctutor1368panelist0000001", isHead: false },
        },
      },
    });
    const pendingApp = await db.tutorApplication.create({
      data: {
        name: "Pending Candidate",
        email: "pending@example.test",
        status: "PENDING",
      },
    });

    const targetIds = [
      "nonexistent-application-id",
      invalidatedApp.id,
      closedAcceptedApp.id,
      closedRejectedApp.id,
      recalledApp.id,
      pendingApp.id,
      activeApp.id,
    ];

    for (const outsider of [
      makeCaller("outsider-with-policy", "ctutor1368outsider0000001"),
      makeCaller("outsider-no-policy", "ctutor1368outsider0000002"),
    ]) {
      const results = [];
      for (const applicationId of targetIds) {
        const error = await outsider.tutor
          .castInterviewVote({ applicationId, accept: true })
          .catch((err: unknown) => err);
        results.push(error);
      }
      for (const err of results) {
        expect(err).toMatchObject({
          code: "FORBIDDEN",
          message: "You are not on this interview panel.",
        });
      }
    }

    // Panelist happy path and status/invalidity errors remain intact.
    const panelist = makeCaller("panelist-user", "ctutor1368panelist0000001");
    await expect(
      panelist.tutor.castInterviewVote({
        applicationId: activeApp.id,
        accept: true,
        comment: "Strong communication",
      }),
    ).resolves.toMatchObject({
      applicationId: activeApp.id,
      tutorId: "ctutor1368panelist0000001",
      accept: true,
      comment: "Strong communication",
    });

    await expect(
      panelist.tutor.castInterviewVote({
        applicationId: closedAcceptedApp.id,
        accept: true,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This interview is closed.",
    });

    await expect(
      panelist.tutor.castInterviewVote({
        applicationId: invalidatedApp.id,
        accept: true,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });

    // Disabled INTERVIEWS feature still rejects before panel checks.
    await db.programFeature.update({
      where: { key: "INTERVIEWS" },
      data: { enabled: false },
    });
    await expect(
      panelist.tutor.castInterviewVote({
        applicationId: activeApp.id,
        accept: false,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("#1369 tutor.schedule active participation gate", () => {
  async function seedScheduleWorld() {
    const term = await db.term.create({
      data: {
        name: "2026-27 Q1",
        schoolYear: "2026-27",
        quarter: "Q1",
        active: true,
      },
    });
    const room = await db.room.create({
      data: { name: "Room 204" },
    });
    const slot = await db.timeSlot.create({
      data: {
        label: "Mon Lunch",
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        active: true,
      },
    });
    await db.roomUnavailability.create({
      data: {
        roomId: room.id,
        dayOfWeek: 2,
        startMin: 720,
        endMin: 765,
        reason: "Confidential faculty intervention meeting",
      },
    });
    const peerTutor = await db.tutor.create({
      data: {
        id: "ctutor1369peer00000000001",
        englishName: "Peer Tutor",
        status: "ACTIVE",
      },
    });
    const tutee = await db.tutee.create({
      data: { englishName: "Active Student", status: "ACTIVE" },
    });
    await db.pairing.create({
      data: {
        tutorId: peerTutor.id,
        termId: term.id,
        roomId: room.id,
        timeSlotId: slot.id,
        subject: "AP Calculus",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
  }

  it("allows active non-departed tutors and rejects departed (including observerRevoked), VIEWER, and inactive tutors", async () => {
    await seedScheduleWorld();

    await seedTutorAccount({
      id: "active-tutor-user",
      tutorId: "ctutor1369active000000001",
    });
    await seedTutorAccount({
      id: "departed-observer-user",
      tutorId: "ctutor1369departed0000001",
      status: "ACTIVE",
      departed: { reason: "GRADUATED", observerRevoked: false },
    });
    await seedTutorAccount({
      id: "departed-revoked-user",
      tutorId: "ctutor1369departed0000002",
      status: "ACTIVE",
      departed: { reason: "TRANSFERRED", observerRevoked: true },
    });
    await seedTutorAccount({
      id: "departed-admin-user",
      tutorId: "ctutor1369departed0000003",
      role: "ADMIN",
      status: "ACTIVE",
      departed: { reason: "GRADUATED", observerRevoked: false },
    });
    await seedTutorAccount({
      id: "viewer-tutor-user",
      tutorId: "ctutor1369viewer000000001",
      role: "VIEWER",
      status: "ACTIVE",
    });

    const activeSchedule = await makeCaller(
      "active-tutor-user",
      "ctutor1369active000000001",
    ).tutor.schedule();
    expect(activeSchedule.myTutorId).toBe("ctutor1369active000000001");
    expect(activeSchedule.rooms).toHaveLength(1);
    expect(activeSchedule.pairings).toHaveLength(1);
    expect(activeSchedule.blocks).toEqual([
      expect.objectContaining({
        reason: "Confidential faculty intervention meeting",
      }),
    ]);

    for (const [userId, tutorId, role] of [
      ["departed-observer-user", "ctutor1369departed0000001", "TUTOR"],
      ["departed-revoked-user", "ctutor1369departed0000002", "TUTOR"],
      ["departed-admin-user", "ctutor1369departed0000003", "ADMIN"],
      ["viewer-tutor-user", "ctutor1369viewer000000001", "VIEWER"],
    ] as const) {
      await expect(
        makeCaller(userId, tutorId, role).tutor.schedule(),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    for (const status of INACTIVE_STATUSES) {
      const suffix = status.toLowerCase();
      const userId = `inactive-${suffix}-user`;
      const tutorId = `ctutor1369${suffix.slice(0, 8)}000001`;
      await seedTutorAccount({ id: userId, tutorId, status });
      await expect(
        makeCaller(userId, tutorId).tutor.schedule(),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });
});

describe("#1399 tutor.myAnnouncements and tutor.acknowledgeAnnouncement active participation gate", () => {
  it("returns [] and rejects acknowledgeAnnouncement with FORBIDDEN for departed and inactive tutors while preserving active tutor behavior", async () => {
    await seedTutorAccount({
      id: "active-ann-user",
      tutorId: "ctutor1399active000000001",
      acceptTutorPolicy: true,
    });
    await seedTutorAccount({
      id: "departed-ann-user",
      tutorId: "ctutor1399departed0000001",
      status: "ACTIVE",
      departed: { reason: "GRADUATED", observerRevoked: false },
    });
    await seedTutorAccount({
      id: "departed-revoked-ann-user",
      tutorId: "ctutor1399departed0000002",
      status: "ACTIVE",
      departed: { reason: "TRANSFERRED", observerRevoked: true },
    });
    await seedTutorAccount({
      id: "viewer-ann-user",
      tutorId: "ctutor1399viewer000000001",
      role: "VIEWER",
      status: "ACTIVE",
    });

    const inactiveTutors: Array<{ userId: string; tutorId: string }> = [];
    for (const status of INACTIVE_STATUSES) {
      const suffix = status.toLowerCase();
      const userId = `inactive-ann-${suffix}`;
      const tutorId = `ctutor1399${suffix.slice(0, 8)}000001`;
      await seedTutorAccount({ id: userId, tutorId, status });
      inactiveTutors.push({ userId, tutorId });
    }

    const allTutorIds = [
      "ctutor1399active000000001",
      "ctutor1399departed0000001",
      "ctutor1399departed0000002",
      "ctutor1399viewer000000001",
      ...inactiveTutors.map((t) => t.tutorId),
    ];

    const unrestricted = await db.announcement.create({
      data: {
        title: "Broadcast Notice",
        body: "Active tutor broadcast body",
        active: true,
        audienceRestricted: false,
      },
    });
    const targeted = await db.announcement.create({
      data: {
        title: "Targeted Notice",
        body: "Restricted tutor broadcast body",
        active: true,
        audienceRestricted: true,
        recipientTutorIds: allTutorIds,
      },
    });
    const privateOther = await db.announcement.create({
      data: {
        title: "Other Only Notice",
        body: "Not for active-ann-user",
        active: true,
        audienceRestricted: true,
        recipientTutorIds: ["ctutor1399departed0000001"],
      },
    });

    // Active non-departed tutor sees eligible announcements and can acknowledge them.
    const activeCaller = makeCaller(
      "active-ann-user",
      "ctutor1399active000000001",
    );
    const activeList = await activeCaller.tutor.myAnnouncements();
    expect(activeList.map((a) => a.id).sort()).toEqual(
      [unrestricted.id, targeted.id].sort(),
    );
    expect(activeList.every((a) => a.acked === false)).toBe(true);

    await expect(
      activeCaller.tutor.acknowledgeAnnouncement({
        announcementId: targeted.id,
      }),
    ).resolves.toEqual({ ok: true });
    const afterAck = await activeCaller.tutor.myAnnouncements();
    expect(afterAck.find((a) => a.id === targeted.id)?.acked).toBe(true);

    // Active tutor still cannot acknowledge announcements outside their recipient scope.
    await expect(
      activeCaller.tutor.acknowledgeAnnouncement({
        announcementId: privateOther.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Departed and inactive non-VIEWER tutors receive [] on myAnnouncements and FORBIDDEN on ack.
    const blockedActors: Array<{
      userId: string;
      tutorId: string;
      role?: Session["role"];
    }> = [
      {
        userId: "departed-ann-user",
        tutorId: "ctutor1399departed0000001",
      },
      {
        userId: "departed-revoked-ann-user",
        tutorId: "ctutor1399departed0000002",
      },
      ...inactiveTutors,
    ];

    for (const actor of blockedActors) {
      const caller = makeCaller(actor.userId, actor.tutorId, actor.role);
      expect(await caller.tutor.myAnnouncements()).toEqual([]);
      await expect(
        caller.tutor.acknowledgeAnnouncement({
          announcementId: unrestricted.id,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller.tutor.acknowledgeAnnouncement({ announcementId: targeted.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    // VIEWER loses tutorId in protectedProcedure, so tutorProcedure rejects with FORBIDDEN.
    const viewerCaller = makeCaller(
      "viewer-ann-user",
      "ctutor1399viewer000000001",
      "VIEWER",
    );
    await expect(viewerCaller.tutor.myAnnouncements()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      viewerCaller.tutor.acknowledgeAnnouncement({
        announcementId: unrestricted.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      viewerCaller.tutor.acknowledgeAnnouncement({
        announcementId: targeted.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Only the active tutor created an acknowledgement row.
    const acks = await db.announcementAck.findMany();
    expect(acks).toEqual([
      expect.objectContaining({
        announcementId: targeted.id,
        userId: "active-ann-user",
      }),
    ]);
  });
});

describe("#1400 tutor.myMeetings active participation gate", () => {
  it("returns [] for departed and inactive tutors while returning upcoming meetings and accurate canExcuse for active tutors", async () => {
    const term = await db.term.create({
      data: {
        name: "2026-27 Q1",
        schoolYear: "2026-27",
        quarter: "Q1",
        active: true,
      },
    });
    await db.programFeature.upsert({
      where: { key: "MEETINGS" },
      create: { key: "MEETINGS", enabled: true },
      update: { enabled: true },
    });

    const soonMeeting = await db.tutorMeeting.create({
      data: {
        title: "Imminent Tutor Meeting",
        date: new Date(Date.now() + 10 * 60_000),
        termId: term.id,
      },
    });
    const laterMeeting = await db.tutorMeeting.create({
      data: {
        title: "Upcoming Staff Briefing",
        date: new Date(Date.now() + 180 * 60_000),
        termId: term.id,
      },
    });

    await seedTutorAccount({
      id: "active-meeting-user",
      tutorId: "ctutor1400active000000001",
    });
    await seedTutorAccount({
      id: "departed-meeting-user",
      tutorId: "ctutor1400departed0000001",
      status: "ACTIVE",
      departed: { reason: "GRADUATED", observerRevoked: false },
    });
    await seedTutorAccount({
      id: "departed-revoked-meeting-user",
      tutorId: "ctutor1400departed0000002",
      status: "ACTIVE",
      departed: { reason: "TRANSFERRED", observerRevoked: true },
    });
    await seedTutorAccount({
      id: "viewer-meeting-user",
      tutorId: "ctutor1400viewer000000001",
      role: "VIEWER",
      status: "ACTIVE",
    });

    const activeMeetings = await makeCaller(
      "active-meeting-user",
      "ctutor1400active000000001",
    ).tutor.myMeetings();
    expect(activeMeetings).toHaveLength(2);
    expect(activeMeetings.find((m) => m.id === soonMeeting.id)).toMatchObject({
      title: "Imminent Tutor Meeting",
      canExcuse: false,
    });
    expect(activeMeetings.find((m) => m.id === laterMeeting.id)).toMatchObject({
      title: "Upcoming Staff Briefing",
      canExcuse: true,
    });

    for (const [userId, tutorId, role] of [
      ["departed-meeting-user", "ctutor1400departed0000001", "TUTOR"],
      ["departed-revoked-meeting-user", "ctutor1400departed0000002", "TUTOR"],
    ] as const) {
      expect(
        await makeCaller(userId, tutorId, role).tutor.myMeetings(),
      ).toEqual([]);
    }

    // VIEWER loses tutorId in protectedProcedure, so tutorProcedure rejects with FORBIDDEN.
    await expect(
      makeCaller(
        "viewer-meeting-user",
        "ctutor1400viewer000000001",
        "VIEWER",
      ).tutor.myMeetings(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    for (const status of INACTIVE_STATUSES) {
      const suffix = status.toLowerCase();
      const userId = `inactive-meeting-${suffix}`;
      const tutorId = `ctutor1400${suffix.slice(0, 8)}000001`;
      await seedTutorAccount({ id: userId, tutorId, status });
      expect(await makeCaller(userId, tutorId).tutor.myMeetings()).toEqual([]);
    }

    // Feature gate still rejects when MEETINGS is disabled.
    await db.programFeature.update({
      where: { key: "MEETINGS" },
      data: { enabled: false },
    });
    await expect(
      makeCaller("active-meeting-user", "ctutor1400active000000001").tutor.myMeetings(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("blocks upcoming meetings and canExcuse in tutor.meetingRecords / tutor.meetingPeriods for departed and inactive tutors while preserving own historical records", async () => {
    const activeTerm = await db.term.create({
      data: {
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    const priorTerm = await db.term.create({
      data: {
        name: "25-26 Q4",
        schoolYear: "25-26",
        quarter: "Q4",
        active: false,
      },
    });
    await db.programFeature.upsert({
      where: { key: "MEETINGS" },
      create: { key: "MEETINGS", enabled: true },
      update: { enabled: true },
    });
    await db.programFeature.upsert({
      where: { key: "QUARTER_SYSTEM" },
      create: { key: "QUARTER_SYSTEM", enabled: true },
      update: { enabled: true },
    });

    await seedTutorAccount({
      id: "active-records-user",
      tutorId: "ctutor1400recact000000001",
    });
    await seedTutorAccount({
      id: "departed-records-user",
      tutorId: "ctutor1400recdep000000001",
      status: "ACTIVE",
      departed: { reason: "GRADUATED", observerRevoked: false },
    });
    await seedTutorAccount({
      id: "departed-revoked-records-user",
      tutorId: "ctutor1400recdep000000002",
      status: "ACTIVE",
      departed: { reason: "TRANSFERRED", observerRevoked: true },
    });
    await seedTutorAccount({
      id: "opted-out-records-user",
      tutorId: "ctutor1400recopt000000001",
      status: "OPTED_OUT",
    });

    const currentUpcoming = await db.tutorMeeting.create({
      data: {
        title: "Current Term Upcoming Meeting",
        date: new Date(Date.now() + 180 * 60_000),
        termId: activeTerm.id,
      },
    });
    const outsideUpcoming = await db.tutorMeeting.create({
      data: {
        title: "Outside Term Upcoming Meeting",
        date: new Date(Date.now() + 240 * 60_000),
        termId: priorTerm.id,
      },
    });
    const currentOwnPast = await db.tutorMeeting.create({
      data: {
        title: "Current Term Own Past Meeting",
        date: new Date(Date.now() - 24 * 60 * 60_000),
        termId: activeTerm.id,
        attendances: {
          create: {
            tutorId: "ctutor1400recdep000000001",
            status: "PRESENT",
          },
        },
      },
    });
    const currentOwnExcusedFuture = await db.tutorMeeting.create({
      data: {
        title: "Pre-Departure Self-Excused Future Meeting",
        date: new Date(Date.now() + 300 * 60_000),
        termId: activeTerm.id,
        attendances: {
          create: {
            tutorId: "ctutor1400recdep000000001",
            status: "EXCUSED_ABSENT",
            reason: "Prior conflict",
            excusedAt: new Date(Date.now() - 60 * 60_000),
          },
        },
      },
    });
    const priorOwnHistorical = await db.tutorMeeting.create({
      data: {
        title: "Prior Term Own Historical Meeting",
        date: new Date(Date.now() - 7 * 24 * 60 * 60_000),
        termId: priorTerm.id,
        attendances: {
          createMany: {
            data: [
              { tutorId: "ctutor1400recdep000000001", status: "PRESENT" },
              { tutorId: "ctutor1400recopt000000001", status: "PRESENT" },
            ],
          },
        },
      },
    });
    await db.tutorMeeting.create({
      data: {
        title: "Prior Term Other Tutor Meeting",
        date: new Date(Date.now() - 6 * 24 * 60 * 60_000),
        termId: priorTerm.id,
      },
    });

    // Active non-departed tutor sees upcoming current/outside meetings and canExcuse: true.
    const activeCaller = makeCaller(
      "active-records-user",
      "ctutor1400recact000000001",
    );
    const activeCatalog = await activeCaller.tutor.meetingPeriods();
    expect(activeCatalog.outsideUpcoming).toBe(1);
    const activeCurrent = await activeCaller.tutor.meetingRecords({
      period: "current",
    });
    expect(activeCurrent.find((m) => m.id === currentUpcoming.id)).toMatchObject({
      canExcuse: true,
    });
    const activeOutside = await activeCaller.tutor.meetingRecords({
      period: "upcomingOutside",
    });
    expect(activeOutside.map((m) => m.id)).toEqual([outsideUpcoming.id]);
    expect(activeOutside[0]?.canExcuse).toBe(true);

    // Departed tutor (with own historical + prior excused rows) cannot see unrecorded upcoming
    // meetings, gets outsideUpcoming=0 and [] on upcomingOutside, and always gets canExcuse: false.
    const departedCaller = makeCaller(
      "departed-records-user",
      "ctutor1400recdep000000001",
    );
    const departedCatalog = await departedCaller.tutor.meetingPeriods();
    expect(departedCatalog.outsideUpcoming).toBe(0);
    expect(departedCatalog.history).toEqual([
      expect.objectContaining({ key: "25-26:Q4", count: 1 }),
    ]);
    expect(
      await departedCaller.tutor.meetingRecords({ period: "upcomingOutside" }),
    ).toEqual([]);
    const departedCurrent = await departedCaller.tutor.meetingRecords({
      period: "current",
    });
    expect(departedCurrent.map((m) => m.id).sort()).toEqual(
      [currentOwnPast.id, currentOwnExcusedFuture.id].sort(),
    );
    expect(departedCurrent.every((m) => m.canExcuse === false)).toBe(true);
    const departedHistory = await departedCaller.tutor.meetingRecords({
      period: "25-26:Q4",
    });
    expect(departedHistory.map((m) => m.id)).toEqual([priorOwnHistorical.id]);
    expect(departedHistory[0]).toMatchObject({
      status: "PRESENT",
      canExcuse: false,
    });

    // Departed observerRevoked tutor with no own records sees nothing across periods/records.
    const revokedCaller = makeCaller(
      "departed-revoked-records-user",
      "ctutor1400recdep000000002",
    );
    const revokedCatalog = await revokedCaller.tutor.meetingPeriods();
    expect(revokedCatalog.outsideUpcoming).toBe(0);
    expect(revokedCatalog.history).toEqual([]);
    expect(
      await revokedCaller.tutor.meetingRecords({ period: "current" }),
    ).toEqual([]);
    expect(
      await revokedCaller.tutor.meetingRecords({ period: "upcomingOutside" }),
    ).toEqual([]);
    expect(
      await revokedCaller.tutor.meetingRecords({ period: "25-26:Q4" }),
    ).toEqual([]);

    // Inactive (OPTED_OUT) tutor retains own historical attendance only; upcoming hidden.
    const optedOutCaller = makeCaller(
      "opted-out-records-user",
      "ctutor1400recopt000000001",
    );
    const optedOutCatalog = await optedOutCaller.tutor.meetingPeriods();
    expect(optedOutCatalog.outsideUpcoming).toBe(0);
    expect(optedOutCatalog.history).toEqual([
      expect.objectContaining({ key: "25-26:Q4", count: 1 }),
    ]);
    expect(
      await optedOutCaller.tutor.meetingRecords({ period: "current" }),
    ).toEqual([]);
    expect(
      await optedOutCaller.tutor.meetingRecords({ period: "upcomingOutside" }),
    ).toEqual([]);
    expect(
      (await optedOutCaller.tutor.meetingRecords({ period: "25-26:Q4" })).map(
        (m) => ({ id: m.id, status: m.status, canExcuse: m.canExcuse }),
      ),
    ).toEqual([
      { id: priorOwnHistorical.id, status: "PRESENT", canExcuse: false },
    ]);
  });
});

describe("#1367 tutor.submitAttendance inline excuse review notifications", () => {
  it("notifies each excused/declined tutee with ONLY their own subjects (including active continuationMembers, excluding sibling and released subjects)", async () => {
    const term = await db.term.create({
      data: {
        name: "2026-27 Q1",
        schoolYear: "2026-27",
        quarter: "Q1",
        active: true,
      },
    });
    const room = await db.room.create({ data: { name: "Room 305" } });
    const tutorId = "ctutor1367group0000000001";
    await seedTutorAccount({
      id: "tutor-1367-user",
      tutorId,
      acceptTutorPolicy: true,
    });

    const tuteeA = await db.tutee.create({
      data: { id: "ctutee1367a00000000000001", englishName: "Alice A", status: "ACTIVE" },
    });
    const tuteeB = await db.tutee.create({
      data: { id: "ctutee1367b00000000000002", englishName: "Bob B", status: "ACTIVE" },
    });
    const tuteeC = await db.tutee.create({
      data: { id: "ctutee1367c00000000000003", englishName: "Carol C", status: "ACTIVE" },
    });

    await db.user.createMany({
      data: [
        {
          id: "student-a-user",
          email: "student-a@example.test",
          name: "Alice A",
          role: "STUDENT",
          studentId: tuteeA.id,
          tuteeMember: true,
          emailVerifiedAt: new Date(),
        },
        {
          id: "student-b-user",
          email: "student-b@example.test",
          name: "Bob B",
          role: "STUDENT",
          studentId: tuteeB.id,
          tuteeMember: true,
          emailVerifiedAt: new Date(),
        },
        {
          id: "student-c-user",
          email: "student-c@example.test",
          name: "Carol C",
          role: "STUDENT",
          studentId: tuteeC.id,
          tuteeMember: true,
          emailVerifiedAt: new Date(),
        },
      ],
    });

    const group = await db.pairingGroup.create({
      data: {
        id: "cgroup1367000000000000001",
        tutorId,
        termId: term.id,
        primaryPairingId: "cpair1367physics000000001",
      },
    });
    const pairingPhysics = await db.pairing.create({
      data: {
        id: "cpair1367physics000000001",
        tutorId,
        termId: term.id,
        groupId: group.id,
        roomId: room.id,
        subject: "AP Physics",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        tutees: { create: { tuteeId: tuteeA.id } },
      },
    });
    const pairingHistory = await db.pairing.create({
      data: {
        id: "cpair1367history000000002",
        tutorId,
        termId: term.id,
        groupId: group.id,
        roomId: room.id,
        subject: "World History",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        tutees: { create: { tuteeId: tuteeB.id } },
      },
    });
    const pairingChem = await db.pairing.create({
      data: {
        id: "cpair1367chem000000000003",
        tutorId,
        termId: term.id,
        groupId: group.id,
        roomId: room.id,
        subject: "AP Chemistry",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        tutees: {
          createMany: {
            data: [{ tuteeId: tuteeC.id }, { tuteeId: tuteeA.id }],
          },
        },
      },
    });
    const pairingFrench = await db.pairing.create({
      data: {
        id: "cpair1367french0000000004",
        tutorId,
        termId: term.id,
        groupId: group.id,
        roomId: room.id,
        subject: "French Literature",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 720,
        endMin: 765,
        tutees: { create: { tuteeId: tuteeC.id } },
      },
    });

    const sessionDateKey = "2026-01-12";
    const startsAt = new Date("2026-01-12T04:00:00Z");
    const endsAt = new Date("2026-01-12T04:45:00Z");
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: "r5-1367-multi-subject-cohort",
        tutorId,
        termId: term.id,
        originalDate: sessionDateKey,
        timeZone: "Asia/Shanghai",
        kind: "REGULAR",
        sourceFingerprint: "fp-1367",
        assignments: {
          create: [
            {
              pairingId: pairingPhysics.id,
              subject: "AP Physics",
              tuteeIds: [tuteeA.id],
              primary: true,
            },
            {
              pairingId: pairingHistory.id,
              subject: "World History",
              tuteeIds: [tuteeB.id],
              primary: false,
            },
            {
              pairingId: pairingChem.id,
              subject: "AP Chemistry",
              tuteeIds: [tuteeC.id],
              primary: false,
            },
            {
              pairingId: pairingFrench.id,
              subject: "French Literature",
              tuteeIds: [tuteeA.id, tuteeC.id],
              primary: false,
            },
          ],
        },
        continuationMembers: {
          create: [
            {
              pairingId: pairingChem.id,
              tuteeId: tuteeA.id,
              assignmentId: "assign-1367-chem-a",
              joinedAt: new Date("2026-01-01T00:00:00Z"),
              releasedAt: null,
            },
            {
              pairingId: pairingFrench.id,
              tuteeId: tuteeA.id,
              sourceTuteeId: tuteeA.id,
              joinedAt: new Date("2026-01-01T00:00:00Z"),
              releasedAt: new Date("2026-01-05T00:00:00Z"),
            },
          ],
        },
      },
    });

    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: sessionDateKey,
        startMin: 720,
        endMin: 765,
        startsAt,
        endsAt,
        roomId: room.id,
        status: "SCHEDULED",
        version: 1,
        participants: {
          create: [
            { planId: plan.id, tuteeId: tuteeA.id, status: "SCHEDULED" },
            { planId: plan.id, tuteeId: tuteeB.id, status: "SCHEDULED" },
            { planId: plan.id, tuteeId: tuteeC.id, status: "SCHEDULED" },
          ],
        },
      },
    });

    await db.sessionTuteeExcuse.createMany({
      data: [
        {
          cohortId: cohort.id,
          tuteeId: tuteeA.id,
          submittedById: "student-a-user",
          status: "PENDING_TUTOR",
          isLate: true,
          reason: "Clinic visit",
        },
        {
          cohortId: cohort.id,
          tuteeId: tuteeB.id,
          submittedById: "student-b-user",
          status: "PENDING_TUTOR",
          isLate: true,
          reason: "Overslept",
        },
      ],
    });

    await makeCaller("tutor-1367-user", tutorId).tutor.submitAttendance({
      pairingId: pairingPhysics.id,
      cohortId: cohort.id,
      expectedCohortVersion: 1,
      date: new Date("2026-01-12T00:00:00Z"),
      tutorStatus: "PRESENT",
      startMin: 720,
      endMin: 765,
      actualRoomId: room.id,
      online: false,
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
      comments: "Group session completed",
      tutees: [
        { tuteeId: tuteeA.id, status: "EXCUSED_ABSENT" },
        { tuteeId: tuteeB.id, status: "UNEXCUSED_ABSENT" },
        { tuteeId: tuteeC.id, status: "PRESENT" },
      ],
    });

    const studentANotifs = await db.notification.findMany({
      where: { userId: "student-a-user" },
    });
    expect(studentANotifs).toHaveLength(1);
    const aText = JSON.stringify(studentANotifs[0]);
    expect(aText).toContain("AP Physics + AP Chemistry");
    expect(aText).not.toContain("World History");
    expect(aText).not.toContain("French Literature");

    const studentBNotifs = await db.notification.findMany({
      where: { userId: "student-b-user" },
    });
    expect(studentBNotifs).toHaveLength(1);
    const bText = JSON.stringify(studentBNotifs[0]);
    expect(bText).toContain("World History");
    expect(bText).not.toContain("AP Physics");
    expect(bText).not.toContain("AP Chemistry");
    expect(bText).not.toContain("French Literature");
  });
});

