import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { resetTestDatabase } from "~/test/db-reset";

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

const adminSession = makeSession(
  "admin-mut-user",
  "ADMIN",
  "Admin Tester",
  "admin-mut@example.test",
);
const coordinatorSession = makeSession(
  "coord-mut-user",
  "COORDINATOR",
  "Coordinator Tester",
  "coord-mut@example.test",
);
const viewerSession = makeSession(
  "viewer-mut-user",
  "VIEWER",
  "Viewer Tester",
  "viewer-mut@example.test",
);
const tutorSession = makeSession(
  "tutor-mut-user",
  "TUTOR",
  "Tutor Tester",
  "tutor-mut@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: adminSession.user.id,
        name: adminSession.user.name,
        email: adminSession.user.email!,
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
      {
        id: coordinatorSession.user.id,
        name: coordinatorSession.user.name,
        email: coordinatorSession.user.email!,
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
      {
        id: viewerSession.user.id,
        name: viewerSession.user.name,
        email: viewerSession.user.email!,
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
      {
        id: tutorSession.user.id,
        name: tutorSession.user.name,
        email: tutorSession.user.email!,
        role: "TUTOR",
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("admin mutations", () => {
  it("requeueTutorTutees detaches active-term tutees, sets ACTIVE tutees to PENDING, and preserves inactive-term pairings", async () => {
    const [
      activeTerm,
      pastTerm,
      tutor,
      otherTutor,
      activeTutee,
      multiTutorTutee,
      inactiveTutee,
      pastTutee,
    ] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q2",
          name: "25-26 Q2",
          active: false,
        },
      }),
      db.tutor.create({
        data: { englishName: "Opted Out Tutor", status: "OPTED_OUT" },
      }),
      db.tutor.create({
        data: { englishName: "Surviving Active Tutor", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Active Learner", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Multi-Tutor Active Learner", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Already Inactive Learner", status: "INACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Past Term Learner", status: "ACTIVE" },
      }),
    ]);

    const [activePairing, survivingPairing, pastPairing] = await Promise.all([
      db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: activeTerm.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [
              { tuteeId: activeTutee.id },
              { tuteeId: multiTutorTutee.id },
              { tuteeId: inactiveTutee.id },
            ],
          },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: otherTutor.id,
          termId: activeTerm.id,
          subject: "Physics",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [{ tuteeId: multiTutorTutee.id }],
          },
        },
      }),
      db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: pastTerm.id,
          subject: "Algebra",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 960,
          scheduleConfirmed: true,
          tutees: {
            create: [{ tuteeId: pastTutee.id }],
          },
        },
      }),
    ]);

    // Non-elevated users are rejected; coordinators are queued for approval.
    await expect(
      callerFor(tutorSession).admin.requeueTutorTutees({ tutorId: tutor.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(coordinatorSession).admin.requeueTutorTutees({
        tutorId: tutor.id,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Only the stranded ACTIVE learner transitions ACTIVE -> PENDING (#1036);
    // the INACTIVE learner and the multi-tutor learner with a surviving eligible
    // tutor stay untouched and are not counted in `requeued`.
    const result = await callerFor(adminSession).admin.requeueTutorTutees({
      tutorId: tutor.id,
    });
    expect(result).toEqual({ ok: true, requeued: 1 });

    expect(
      await db.pairingTutee.count({ where: { pairingId: activePairing.id } }),
    ).toBe(0);
    expect(
      await db.pairingTutee.count({ where: { pairingId: survivingPairing.id } }),
    ).toBe(1);
    expect(
      await db.pairingTutee.count({ where: { pairingId: pastPairing.id } }),
    ).toBe(1);

    const [reloadedActive, reloadedMulti, reloadedInactive, reloadedPast] =
      await Promise.all([
        db.tutee.findUniqueOrThrow({ where: { id: activeTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: multiTutorTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: inactiveTutee.id } }),
        db.tutee.findUniqueOrThrow({ where: { id: pastTutee.id } }),
      ]);
    expect(reloadedActive.status).toBe("PENDING");
    expect(reloadedMulti.status).toBe("ACTIVE");
    expect(reloadedInactive.status).toBe("INACTIVE");
    expect(reloadedPast.status).toBe("ACTIVE");

    // Re-running after detachment is a clean 0-count no-op.
    await expect(
      callerFor(adminSession).admin.requeueTutorTutees({ tutorId: tutor.id }),
    ).resolves.toEqual({ ok: true, requeued: 0 });
  });

  it("deletePolicyLocale archives and removes non-default locales while blocking en removal, and policyArchives lists history newest-first", async () => {
    await db.policyDocument.createMany({
      data: [
        {
          slug: "tutee-policy",
          locale: "en",
          title: "Tutee Handbook",
          body: "English handbook body",
          version: "v1",
        },
        {
          slug: "tutee-policy",
          locale: "zh",
          title: "学生手册",
          body: "中文手册内容",
          version: "v1",
        },
      ],
    });
    await db.policyArchive.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        title: "Old Tutor Policy",
        body: "Older copy",
        version: "v0",
        archivedByName: "Earlier Admin",
        archivedAt: new Date("2025-01-01T00:00:00.000Z"),
      },
    });

    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "en",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The default language can't be removed.",
    });

    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "zh",
      }),
    ).resolves.toEqual({ ok: true });

    expect(
      await db.policyDocument.findUnique({
        where: { slug_locale: { slug: "tutee-policy", locale: "zh" } },
      }),
    ).toBeNull();

    // Missing locale is an idempotent no-op without duplicating archives.
    await expect(
      callerFor(adminSession).admin.deletePolicyLocale({
        slug: "tutee-policy",
        locale: "fr",
      }),
    ).resolves.toEqual({ ok: true });

    const archives = await callerFor(adminSession).admin.policyArchives();
    expect(archives).toHaveLength(2);
    expect(archives[0]).toMatchObject({
      slug: "tutee-policy",
      locale: "zh",
      title: "学生手册",
      body: "中文手册内容",
      version: "v1",
      archivedByName: "Admin Tester",
    });
    expect(archives[1]).toMatchObject({
      slug: "tutor-policy",
      locale: "en",
    });

    // Viewer can read policyArchives; regular tutor cannot.
    const viewerArchives = await callerFor(viewerSession).admin.policyArchives();
    expect(viewerArchives).toHaveLength(2);
    await expect(
      callerFor(tutorSession).admin.policyArchives(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("createSubjectLevel, deleteSubject, and courseGroups manage the subject catalogue", async () => {
    const standard = await callerFor(adminSession).admin.createSubjectLevel({
      name: "Standard",
      rank: 1,
    });
    expect(standard.prefix).toBe("");
    expect(standard.apScored).toBe(false);

    const ap = await callerFor(adminSession).admin.createSubjectLevel({
      name: "AP",
      rank: 2,
      apScored: true,
    });
    expect(ap.prefix).toBe("AP");
    expect(ap.apScored).toBe(true);

    const honors = await callerFor(adminSession).admin.createSubjectLevel({
      name: "Honors",
      prefix: "Hon.",
      rank: 3,
    });
    expect(honors.prefix).toBe("Hon.");

    const [groupB, groupA] = await Promise.all([
      db.courseGroup.create({ data: { name: "Physics", rank: 2 } }),
      db.courseGroup.create({ data: { name: "Mathematics", rank: 1 } }),
    ]);
    const [apMath, stdMath] = await Promise.all([
      db.subject.create({
        data: {
          name: "AP Calculus",
          baseName: "Calculus",
          groupId: groupA.id,
          levelId: ap.id,
          active: true,
        },
      }),
      db.subject.create({
        data: {
          name: "Calculus",
          baseName: "Calculus",
          groupId: groupA.id,
          levelId: standard.id,
          active: true,
        },
      }),
    ]);

    const groups = await callerFor(viewerSession).admin.courseGroups();
    expect(groups.map((g) => g.name)).toEqual(["Mathematics", "Physics"]);
    expect(groups[0]?.subjects.map((s) => s.id)).toEqual([stdMath.id, apMath.id]);
    expect(groups[1]?.id).toBe(groupB.id);

    // deleteSubject soft-archives the subject rather than deleting the row.
    const archived = await callerFor(adminSession).admin.deleteSubject({
      id: apMath.id,
    });
    expect(archived.active).toBe(false);
    const persisted = await db.subject.findUniqueOrThrow({
      where: { id: apMath.id },
    });
    expect(persisted.active).toBe(false);
  });

  it("createTimeSlot validates range ordering and creates active slots", async () => {
    await expect(
      callerFor(adminSession).admin.createTimeSlot({
        label: "Invalid Equal",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 900,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "End must be after start.",
    });

    await expect(
      callerFor(adminSession).admin.createTimeSlot({
        label: "Invalid Reversed",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 900,
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "End must be after start.",
    });

    const slot = await callerFor(adminSession).admin.createTimeSlot({
      label: "Mon Afternoon",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
    });
    expect(slot).toMatchObject({
      label: "Mon Afternoon",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      active: true,
    });
  });

  it("updateAnnouncement updates title, body, pinned, and active state", async () => {
    const created = await db.announcement.create({
      data: {
        title: "Initial Notice",
        body: "Original body",
        pinned: false,
        active: true,
        createdById: adminSession.user.id,
      },
    });

    const updated = await callerFor(adminSession).admin.updateAnnouncement({
      id: created.id,
      title: "Updated Notice",
      body: "Revised body",
      pinned: true,
      active: false,
    });
    expect(updated).toMatchObject({
      id: created.id,
      title: "Updated Notice",
      body: "Revised body",
      pinned: true,
      active: false,
    });
  });
});

describe("admin management queries & viewer masking", () => {
  it("tutorRequests returns pending requests with affected-tutee counts, approvability, and viewer masking", async () => {
    const [term, tutorOptOut, tutorReentry, tutee1, tutee2] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.tutor.create({
        data: {
          englishName: "Leaving Tutor",
          email: "leaving@example.test",
          status: "ACTIVE",
        },
      }),
      db.tutor.create({
        data: {
          englishName: "Returning Tutor",
          email: "returning@example.test",
          status: "OPTED_OUT",
        },
      }),
      db.tutee.create({ data: { englishName: "Student One" } }),
      db.tutee.create({ data: { englishName: "Student Two" } }),
    ]);

    await db.pairing.create({
      data: {
        tutorId: tutorOptOut.id,
        termId: term.id,
        subject: "Biology",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 960,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: tutee1.id }, { tuteeId: tutee2.id }],
        },
      },
    });

    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorOptOut.id,
        kind: "OPT_OUT",
        state: "PENDING",
        reason: "Heavy exam schedule",
        eligibleAt: new Date(Date.now() + 7 * 86_400_000),
        createdAt: new Date("2026-03-01T10:00:00.000Z"),
      },
    });
    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorReentry.id,
        kind: "REENTRY",
        state: "PENDING",
        reason: "Schedule cleared up",
        eligibleAt: null,
        createdAt: new Date("2026-03-02T10:00:00.000Z"),
      },
    });
    // Non-PENDING requests must be excluded.
    await db.tutorStatusRequest.create({
      data: {
        tutorId: tutorReentry.id,
        kind: "OPT_OUT",
        state: "APPROVED",
        reason: "Old approval",
      },
    });

    const staffView = await callerFor(adminSession).admin.tutorRequests();
    expect(staffView).toHaveLength(2);
    expect(staffView[0]).toMatchObject({
      kind: "OPT_OUT",
      reason: "Heavy exam schedule",
      approvable: false,
      affectedTutees: 2,
      tutor: { englishName: "Leaving Tutor", email: "leaving@example.test" },
    });
    expect(staffView[1]).toMatchObject({
      kind: "REENTRY",
      reason: "Schedule cleared up",
      approvable: true,
      affectedTutees: 0,
    });

    const viewerView = await callerFor(viewerSession).admin.tutorRequests();
    expect(viewerView).toHaveLength(2);
    expect(viewerView[0]?.reason).toBeNull();
    expect(viewerView[0]?.tutor.email).toBeNull();
    expect(viewerView[1]?.reason).toBeNull();
  });

  it("tuteeRemovalRequests splits pending opt-outs and finalized removals, finalizes due opt-outs, and masks reasons for VIEWER", async () => {
    const [term, tutor, pendingTutee, dueTutee, punishedTutee] =
      await Promise.all([
        db.term.create({
          data: {
            schoolYear: "25-26",
            quarter: "Q3",
            name: "25-26 Q3",
            active: true,
          },
        }),
        db.tutor.create({ data: { englishName: "Relay Tutor" } }),
        db.tutee.create({
          data: { englishName: "Still Waiting Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Due OptOut Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Punished Tutee", status: "INACTIVE" },
        }),
      ]);

    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: term.id,
        subject: "Chemistry",
        dayOfWeek: 4,
        startMin: 900,
        endMin: 960,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: pendingTutee.id }, { tuteeId: dueTutee.id }],
        },
      },
    });

    await db.tuteeRemovalRequest.createMany({
      data: [
        {
          tuteeId: pendingTutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          pairingId: pairing.id,
          requestedByTutorId: tutor.id,
          reason: "Switching clubs",
          eligibleAt: new Date(Date.now() + 3 * 86_400_000),
        },
        {
          tuteeId: dueTutee.id,
          kind: "VOLUNTARY",
          state: "PENDING",
          pairingId: pairing.id,
          requestedByTutorId: tutor.id,
          reason: "Cooldown elapsed",
          eligibleAt: new Date(Date.now() - 60_000),
        },
        {
          tuteeId: punishedTutee.id,
          kind: "PUNISHMENT",
          state: "APPROVED",
          reason: "Two valid red cards",
          removedPeriodKey: "25-26 Q3",
          resolvedAt: new Date("2026-03-05T00:00:00.000Z"),
        },
      ],
    });

    const staffView = await callerFor(adminSession).admin.tuteeRemovalRequests();
    expect(staffView.pendingOptOuts).toHaveLength(1);
    expect(staffView.pendingOptOuts[0]).toMatchObject({
      reason: "Switching clubs",
      tutorName: "Relay Tutor",
      subject: "Chemistry",
      tutee: { id: pendingTutee.id, englishName: "Still Waiting Tutee" },
    });

    // Both the already-approved punishment removal and the auto-finalized due opt-out appear.
    expect(staffView.finalized).toHaveLength(2);
    expect(
      staffView.finalized.some(
        (r) => r.tutee.id === dueTutee.id && r.kind === "VOLUNTARY",
      ),
    ).toBe(true);
    expect(
      staffView.finalized.some(
        (r) =>
          r.tutee.id === punishedTutee.id &&
          r.kind === "PUNISHMENT" &&
          r.reason === "Two valid red cards",
      ),
    ).toBe(true);

    const viewerView =
      await callerFor(viewerSession).admin.tuteeRemovalRequests();
    expect(viewerView.pendingOptOuts[0]?.reason).toBeNull();
    expect(viewerView.finalized.every((r) => r.reason === null)).toBe(true);
  });

  it("disciplinaryCards returns cards with relations and masks reason/reviewNote for VIEWER", async () => {
    const [tutor, tutee] = await Promise.all([
      db.tutor.create({ data: { englishName: "Card Tutor" } }),
      db.tutee.create({ data: { englishName: "Card Tutee" } }),
    ]);

    await db.disciplinaryCard.createMany({
      data: [
        {
          tuteeId: tutee.id,
          color: "YELLOW",
          source: "TUTOR",
          reason: "Arrived 20 minutes late",
          reviewStatus: "PENDING",
          issuedByTutorId: tutor.id,
        },
        {
          tuteeId: tutee.id,
          color: "RED",
          source: "AUTO",
          reason: "Unexcused absence",
          reviewStatus: "VALID",
          reviewNote: "Confirmed with attendance log",
        },
      ],
    });

    const staffCards = await callerFor(adminSession).admin.disciplinaryCards();
    expect(staffCards).toHaveLength(2);
    expect(staffCards[0]).toMatchObject({
      color: "YELLOW",
      reviewStatus: "PENDING",
      reason: "Arrived 20 minutes late",
      issuedByTutor: { englishName: "Card Tutor" },
      tutee: { id: tutee.id, englishName: "Card Tutee" },
    });
    expect(staffCards[1]).toMatchObject({
      color: "RED",
      reviewStatus: "VALID",
      reviewNote: "Confirmed with attendance log",
    });

    const viewerCards = await callerFor(viewerSession).admin.disciplinaryCards();
    expect(viewerCards).toHaveLength(2);
    expect(
      viewerCards.every((c) => c.reason === null && c.reviewNote === null),
    ).toBe(true);
  });

  it("crewApplications lists pending applications earliest-first and masks private fields for VIEWER", async () => {
    await db.crewApplication.createMany({
      data: [
        {
          name: "First Applicant",
          email: "first@example.test",
          gradeLevel: 11,
          preferredContact: "Discord",
          message: "Happy to patrol Mondays",
          status: "PENDING",
          createdAt: new Date("2026-03-01T08:00:00.000Z"),
        },
        {
          name: "Second Applicant",
          email: "second@example.test",
          gradeLevel: 10,
          preferredContact: "Email",
          message: "Available Wednesdays",
          status: "PENDING",
          createdAt: new Date("2026-03-02T08:00:00.000Z"),
        },
        {
          name: "Decided Applicant",
          email: "decided@example.test",
          status: "ACCEPTED",
        },
      ],
    });

    const staffApps = await callerFor(adminSession).admin.crewApplications();
    expect(staffApps).toHaveLength(2);
    expect(staffApps.map((a) => a.name)).toEqual([
      "First Applicant",
      "Second Applicant",
    ]);
    expect(staffApps[0]).toMatchObject({
      email: "first@example.test",
      preferredContact: "Discord",
      message: "Happy to patrol Mondays",
    });

    const viewerApps = await callerFor(viewerSession).admin.crewApplications();
    expect(viewerApps).toHaveLength(2);
    expect(viewerApps[0]).toMatchObject({
      name: "First Applicant",
      email: null,
      preferredContact: null,
      message: null,
    });
  });
});
