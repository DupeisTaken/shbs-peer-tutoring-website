import { afterAll, beforeEach, expect, it } from "vitest";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { queueEventReminders, validateEventReminder } from "./event-reminders";

const prefix = "reminder-integration-";
const tutorId = `${prefix}tutor`;
const userId = `${prefix}user`;
const studentId = `${prefix}student`;
const studentUserId = `${prefix}student-user`;
const termId = `${prefix}term`;
const pairingId = `${prefix}pairing`;
const groupId = `${prefix}group`;
const start = new Date("2096-10-29T07:30:00.000Z");
const now = new Date(start.getTime() - 3_600_000);
const schoolDate = "2096-10-29";

async function cleanup() {
  await db.interviewAssignment.deleteMany({
    where: { applicationId: { startsWith: prefix } },
  });
  await db.tutorApplication.deleteMany({
    where: { id: { startsWith: prefix } },
  });
  await db.sessionTutee.deleteMany({
    where: { session: { id: { startsWith: prefix } } },
  });
  await db.session.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.emailDelivery.deleteMany({
    where: { userId: { startsWith: prefix } },
  });
  await db.policyAcceptance.deleteMany({
    where: { userId: { startsWith: prefix } },
  });
  await db.pairingTutee.deleteMany({
    where: { pairingId: { startsWith: prefix } },
  });
  await db.pairing.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.pairingGroup.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.meetingAttendance.deleteMany({
    where: { meetingId: { startsWith: prefix } },
  });
  await db.tutorMeeting.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.studentProfileOwnership.deleteMany({
    where: { userId: { startsWith: prefix } },
  });
  await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.tutee.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.tutor.deleteMany({ where: { id: { startsWith: prefix } } });
  await db.scheduledProgramRefresh.deleteMany({
    where: { sourceTermId: termId },
  });
  await db.term.deleteMany({ where: { id: termId } });
  await db.schoolCalendarDay.deleteMany({ where: { date: schoolDate } });
  await db.programCalendarDay.deleteMany({ where: { date: schoolDate } });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await cleanup();
  for (const key of ["MEETINGS", "INTERVIEWS"] as const) {
    await db.programFeature.upsert({
      where: { key },
      create: { key, enabled: true },
      update: { enabled: true, pendingEnabled: null },
    });
  }
  await db.programSettings.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      emailNotificationsEnabled: true,
      timeZone: "Asia/Shanghai",
    },
    update: { emailNotificationsEnabled: true, timeZone: "Asia/Shanghai" },
  });
  await db.tutor.create({
    data: { id: tutorId, englishName: "Alice Synthetic", status: "ACTIVE" },
  });
  await db.user.create({
    data: {
      id: userId,
      email: "reminder-tutor@example.test",
      role: "TUTOR",
      tutorId,
      emailVerifiedAt: now,
      emailEventReminders: true,
    },
  });
  await db.tutee.create({
    data: { id: studentId, englishName: "Emma Synthetic", status: "ACTIVE" },
  });
  await db.user.create({
    data: {
      id: studentUserId,
      email: "reminder-student@example.test",
      role: "STUDENT",
      studentId,
      tuteeMember: true,
      emailVerifiedAt: now,
      emailEventReminders: true,
    },
  });
  await db.studentProfileOwnership.create({
    data: { userId: studentUserId, tuteeId: studentId },
  });
  await db.term.create({
    data: {
      id: termId,
      schoolYear: "96-97",
      quarter: "Q1",
      name: "Synthetic reminder term",
      active: true,
    },
  });
});
afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await cleanup();
  } finally {
    await db.$disconnect();
  }
});

async function createPairing() {
  return db.pairing.create({
    data: {
      id: pairingId,
      tutorId,
      termId,
      subject: "Mathematics",
      dayOfWeek: new Date(`${schoolDate}T12:00:00Z`).getUTCDay(),
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: studentId } },
    },
  });
}
async function queued() {
  return db.emailDelivery.findMany({
    where: { category: "reminder", userId: { in: [userId, studentUserId] } },
    orderBy: { userId: "asc" },
  });
}

it("database uniqueness deduplicates concurrent sweeps at each independent lead threshold", async () => {
  await db.tutorMeeting.create({
    data: {
      id: `${prefix}meeting`,
      title: "Synthetic meeting",
      date: start,
      termId,
    },
  });
  await Promise.all([
    queueEventReminders(db, now),
    queueEventReminders(db, now),
  ]);
  expect(await queued()).toHaveLength(1);
  await queueEventReminders(db, new Date(start.getTime() - 86_400_000));
  const rows = await queued();
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.reminderKey)).size).toBe(2);
});

it("refreshes unsent metadata at one occurrence without duplicating SENT delivery", async () => {
  const id = `${prefix}meeting`;
  await db.tutorMeeting.create({
    data: { id, title: "Original title", date: start, termId },
  });
  await queueEventReminders(db, now);
  const original = (await queued())[0]!;
  await db.tutorMeeting.update({
    where: { id },
    data: { title: "Updated title" },
  });
  expect(await validateEventReminder(db, original, now)).toBe(false);
  await queueEventReminders(db, now);
  const updated = (await queued())[0]!;
  expect(updated.id).toBe(original.id);
  expect(await validateEventReminder(db, updated, now)).toBe(true);
  await db.emailDelivery.update({
    where: { id: updated.id },
    data: { status: "SENT" },
  });
  await db.tutorMeeting.update({
    where: { id },
    data: { title: "Later title" },
  });
  await queueEventReminders(db, now);
  expect(await queued()).toHaveLength(1);
  expect((await queued())[0]!.status).toBe("SENT");
});

it("deduplicates grouped pairings and reveals tutee names only to the assigned tutor", async () => {
  await createPairing();
  await db.pairingGroup.create({
    data: { id: groupId, tutorId, termId, primaryPairingId: pairingId },
  });
  await db.pairing.update({ where: { id: pairingId }, data: { groupId } });
  await db.pairing.create({
    data: {
      id: `${prefix}second`,
      tutorId,
      termId,
      groupId,
      subject: "Physics",
      dayOfWeek: new Date(`${schoolDate}T12:00:00Z`).getUTCDay(),
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: studentId } },
    },
  });
  await queueEventReminders(db, now);
  const rows = await queued();
  expect(rows).toHaveLength(2);
  expect(
    JSON.stringify(rows.find((row) => row.userId === userId)!.context),
  ).toContain("Emma Synthetic");
  expect(
    JSON.stringify(rows.find((row) => row.userId === studentUserId)!.context),
  ).not.toContain("Emma Synthetic");
  expect(
    JSON.stringify(rows.find((row) => row.userId === studentUserId)!.context),
  ).toContain("Alice Synthetic");
  for (const row of rows)
    expect(await validateEventReminder(db, row, now)).toBe(true);
});

it.each([
  "TUTOR_ABSENT",
  "RESCHEDULED",
  "EXCUSED_ABSENT",
  "UNEXCUSED_ABSENT",
] as const)(
  "late %s evidence suppresses all recipients and both thresholds",
  async (status) => {
    await createPairing();
    await queueEventReminders(db, now);
    const rows = await queued();
    expect(rows).toHaveLength(2);
    await db.session.create({
      data: {
        id: `${prefix}session`,
        pairingId,
        tutorId,
        date: new Date(`${schoolDate}T00:00:00Z`),
        startMin: 930,
        endMin: 990,
        tutorStatus:
          status === "TUTOR_ABSENT" || status === "RESCHEDULED"
            ? status
            : "PRESENT",
        month: "2096-10",
        schoolYear: "96-97",
        quarter: "Q1",
        durationMin: 60,
        shFactor: 1,
        shCount: 0,
        tutees: {
          create: {
            tuteeId: studentId,
            status:
              status === "EXCUSED_ABSENT" || status === "UNEXCUSED_ABSENT"
                ? status
                : "PRESENT",
          },
        },
      },
    });
    for (const row of rows)
      expect(await validateEventReminder(db, row, now)).toBe(false);
    await queueEventReminders(db, new Date(start.getTime() - 86_400_000));
    expect(await queued()).toHaveLength(2);
  },
);

it.each(["holiday", "notice"] as const)(
  "rechecks %s suppression after enqueue without changing attendance",
  async (kind) => {
    await createPairing();
    await queueEventReminders(db, now);
    const row = (await queued())[0]!;
    if (kind === "holiday")
      await db.schoolCalendarDay.create({
        data: { date: schoolDate, isSchoolDay: false },
      });
    else
      await db.programCalendarDay.create({
        data: {
          date: schoolDate,
          endDate: schoolDate,
          reason: "Synthetic no tutoring",
          active: true,
        },
      });
    expect(await validateEventReminder(db, row, now)).toBe(false);
    expect(await db.session.count({ where: { pairingId } })).toBe(0);
  },
);

it("withdraws a queued reminder after excuse, opt-out or unlinking", async () => {
  const meetingId = `${prefix}meeting`;
  await db.tutorMeeting.create({
    data: { id: meetingId, title: "Synthetic meeting", date: start },
  });
  await queueEventReminders(db, now);
  const row = (await queued())[0]!;
  await db.meetingAttendance.create({
    data: { meetingId, tutorId, status: "EXCUSED_ABSENT", excusedAt: now },
  });
  expect(await validateEventReminder(db, row, now)).toBe(false);
  await db.meetingAttendance.deleteMany({ where: { meetingId } });
  await db.user.update({
    where: { id: userId },
    data: { emailEventReminders: false },
  });
  expect(await validateEventReminder(db, row, now)).toBe(false);
  await db.user.update({
    where: { id: userId },
    data: { emailEventReminders: true, tutorId: null },
  });
  expect(await validateEventReminder(db, row, now)).toBe(false);
});

it("queues interview reminders for the current panel and linked qualification applicant only", async () => {
  // Qualification history is deliberately undeletable. Roll back this fixture
  // instead of weakening its production retention trigger for test cleanup.
  const rollback = new Error("rollback interview reminder fixture");
  await expect(
    db.$transaction(async (tx) => {
      const applicantTutorId = `${prefix}applicant-tutor`;
      const applicationId = `${prefix}application`;
      const subjectId = `${prefix}subject`;
      await tx.subject.create({
        data: { id: subjectId, name: "Synthetic reminder qualification" },
      });
      await tx.tutor.create({
        data: {
          id: applicantTutorId,
          englishName: "Applicant Synthetic",
          status: "ACTIVE",
        },
      });
      await tx.user.update({
        where: { id: studentUserId },
        data: { tutorId: applicantTutorId },
      });
      await tx.tutorApplication.create({
        data: {
          id: applicationId,
          name: "Applicant Synthetic",
          email: "unlinked-application@example.test",
          type: "ADDITIONAL_SUBJECT",
          status: "INTERVIEW",
          interviewAt: start,
          requestedTutorId: applicantTutorId,
          requestedSubjectId: subjectId,
          qualificationReason: "Synthetic qualification evidence",
          interviewers: { create: { tutorId, isHead: true } },
        },
      });
      const dayBefore = new Date(start.getTime() - 1440 * 60_000);
      await queueEventReminders(tx, dayBefore);
      await queueEventReminders(tx, now);
      const rows = await tx.emailDelivery.findMany({
        where: {
          category: "reminder",
          userId: { in: [userId, studentUserId] },
        },
        orderBy: [{ userId: "asc" }, { createdAt: "asc" }],
      });
      expect(rows).toHaveLength(4);
      expect(rows.map((row) => row.recipient)).not.toContain(
        "unlinked-application@example.test",
      );
      const panelRows = rows.filter((row) => row.userId === userId);
      const applicantRows = rows.filter((row) => row.userId === studentUserId);
      expect(panelRows).toHaveLength(2);
      expect(applicantRows).toHaveLength(2);
      for (const row of panelRows) {
        expect(row.destination).toBe("/schedule#tutor-interviews");
        const lead = (row.context as { leadMinutes: number }).leadMinutes;
        const windowNow = lead === 1440 ? dayBefore : now;
        expect(await validateEventReminder(tx, row, windowNow)).toBe(true);
      }
      for (const row of applicantRows) {
        expect(row.destination).toBe("/dashboard#qualification-requests");
        const lead = (row.context as { leadMinutes: number }).leadMinutes;
        const windowNow = lead === 1440 ? dayBefore : now;
        expect(await validateEventReminder(tx, row, windowNow)).toBe(true);
        expect(
          await validateEventReminder(
            tx,
            { ...row, destination: "/schedule#tutor-interviews" },
            windowNow,
          ),
        ).toBe(false);
      }
      await tx.tutorApplication.update({
        where: { id: applicationId },
        data: {
          status: "ACCEPTED",
          qualificationDecidedById: userId,
          decidedAt: now,
          decisionComment: "Synthetic completed decision",
          qualificationSnapshot: { subjectIds: [subjectId] },
        },
      });
      for (const row of rows) {
        const lead = (row.context as { leadMinutes: number }).leadMinutes;
        expect(
          await validateEventReminder(
            tx,
            row,
            lead === 1440 ? dayBefore : now,
          ),
        ).toBe(false);
      }
      throw rollback;
    }),
  ).rejects.toBe(rollback);
});

it("suppresses unpublished standalone and grouped recurring reminders at/after ScheduledProgramRefresh executeAt while keeping earlier slots", async () => {
  await createPairing();
  const endsAt = new Date(start.getTime() + 60 * 60_000);
  const refresh = await db.scheduledProgramRefresh.create({
    data: {
      sourceTermId: termId,
      sourceSchoolYear: "96-97",
      sourceQuarter: "Q1",
      destinationSchoolYear: "96-97",
      destinationQuarter: "Q2",
      semesterMode: false,
      executeAt: new Date(endsAt.getTime() + 60_000),
      timeZone: "Asia/Shanghai",
      state: "SCHEDULED",
      expectedPreparation: {},
      authorizedById: userId,
      authorityRevision: 1,
      updatedAt: new Date(now.getTime() - 3_600_000),
    },
  });

  // Strictly before executeAt -> queued & validated.
  await queueEventReminders(db, now);
  const beforeRows = await queued();
  expect(beforeRows).toHaveLength(2);
  for (const row of beforeRows) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }

  // Move executeAt to overlap/start at session -> admission rejects and enqueue skips.
  await db.scheduledProgramRefresh.update({
    where: { id: refresh.id },
    data: { executeAt: start, updatedAt: new Date(now.getTime() - 1_800_000) },
  });
  for (const row of beforeRows) {
    expect(await validateEventReminder(db, row, now)).toBe(false);
  }
  await db.emailDelivery.deleteMany({
    where: { userId: { in: [userId, studentUserId] } },
  });
  await queueEventReminders(db, now);
  expect(await queued()).toHaveLength(0);

  // Grouped recurring occurrence is also suppressed at/after executeAt.
  await db.pairingGroup.create({
    data: { id: groupId, tutorId, termId, primaryPairingId: pairingId },
  });
  await db.pairing.update({ where: { id: pairingId }, data: { groupId } });
  await db.pairing.create({
    data: {
      id: `${prefix}second`,
      tutorId,
      termId,
      groupId,
      subject: "Physics",
      dayOfWeek: new Date(`${schoolDate}T12:00:00Z`).getUTCDay(),
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: studentId } },
    },
  });
  await queueEventReminders(db, now);
  expect(await queued()).toHaveLength(0);

  // Cancelling the scheduled refresh restores reminding.
  await db.scheduledProgramRefresh.update({
    where: { id: refresh.id },
    data: { state: "CANCELLED" },
  });
  await queueEventReminders(db, now);
  const restored = await queued();
  expect(restored).toHaveLength(2);
  for (const row of restored) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }
});

it("evaluates Term.startDate and Term.endDate as UTC calendar dates across Asia/Shanghai and America/New_York", async () => {
  // 2096-10-29 is Monday (day 1) and 2096-10-30 is Tuesday (day 2) — both regular school days.
  await db.term.update({
    where: { id: termId },
    data: {
      startDate: new Date("2096-10-30T00:00:00.000Z"),
      endDate: new Date("2096-10-30T00:00:00.000Z"),
    },
  });
  // Early morning on startDate: 2096-10-30 07:30 Asia/Shanghai = 2096-10-29T23:30:00Z (prior UTC day).
  const shanghaiEarlyStart = new Date("2096-10-29T23:30:00.000Z");
  const shanghaiEarlyNow = new Date(shanghaiEarlyStart.getTime() - 3_600_000);
  const pairing = await db.pairing.create({
    data: {
      id: pairingId,
      tutorId,
      termId,
      subject: "Mathematics",
      dayOfWeek: 2,
      startMin: 450,
      endMin: 510,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: studentId } },
    },
  });
  await queueEventReminders(db, shanghaiEarlyNow);
  const earlyRows = await queued();
  expect(earlyRows).toHaveLength(2);
  for (const row of earlyRows) {
    expect(await validateEventReminder(db, row, shanghaiEarlyNow)).toBe(true);
  }

  // Switch to America/New_York (EDT, UTC-4 on 2096-10-29 / 2096-10-30):
  // Evening BEFORE startDate: Mon 2096-10-29 21:00 EDT = 2096-10-30T01:00:00Z -> must be excluded!
  await db.emailDelivery.deleteMany({
    where: { userId: { in: [userId, studentUserId] } },
  });
  await db.programSettings.update({
    where: { id: "program" },
    data: { timeZone: "America/New_York" },
  });
  try {
    await db.pairing.update({
      where: { id: pairing.id },
      data: {
        dayOfWeek: 1,
        startMin: 1260,
        endMin: 1320,
      },
    });
    await queueEventReminders(
      db,
      new Date(Date.parse("2096-10-30T01:00:00.000Z") - 3_600_000),
    );
    expect(await queued()).toHaveLength(0);

    // Evening ON endDate: Tue 2096-10-30 21:00 EDT = 2096-10-31T01:00:00Z -> must be included!
    await db.pairing.update({
      where: { id: pairing.id },
      data: {
        dayOfWeek: 2,
        startMin: 1260,
        endMin: 1320,
      },
    });
    const nyEndNow = new Date(
      Date.parse("2096-10-31T01:00:00.000Z") - 3_600_000,
    );
    await queueEventReminders(db, nyEndNow);
    const nyRows = await queued();
    expect(nyRows).toHaveLength(2);
    for (const row of nyRows) {
      expect(await validateEventReminder(db, row, nyEndNow)).toBe(true);
    }
  } finally {
    await db.programSettings.update({
      where: { id: "program" },
      data: { timeZone: "Asia/Shanghai" },
    });
  }
});

it("suppresses single and grouped recurring reminders before Pairing.scheduleEffectiveFrom in SQL probe, queue, and validate (#1417)", async () => {
  const dayOfWeek = new Date(`${schoolDate}T12:00:00Z`).getUTCDay() || 7;
  // 1. Single pairing deferred past schoolDate (2096-10-29 -> 2096-11-05):
  const pairing = await db.pairing.create({
    data: {
      id: pairingId,
      tutorId,
      termId,
      subject: "Mathematics",
      dayOfWeek,
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: "2096-11-05",
      tutees: { create: { tuteeId: studentId } },
    },
  });
  expect(await queueEventReminders(db, now)).toBe(0);
  expect(await queued()).toHaveLength(0);

  // Move scheduleEffectiveFrom to exact schoolDate -> queues & validates!
  await db.pairing.update({
    where: { id: pairing.id },
    data: { scheduleEffectiveFrom: schoolDate },
  });
  await queueEventReminders(db, now);
  const onDateRows = await queued();
  expect(onDateRows).toHaveLength(2);
  for (const row of onDateRows) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }

  // Deferring after enqueue rejects pre-SMTP validation!
  await db.pairing.update({
    where: { id: pairing.id },
    data: { scheduleEffectiveFrom: "2096-11-05" },
  });
  for (const row of onDateRows) {
    expect(await validateEventReminder(db, row, now)).toBe(false);
  }

  // 2. Grouped pairings: one deferred member suppresses the whole group.
  await db.emailDelivery.deleteMany({ where: { userId: { startsWith: prefix } } });
  await db.pairingGroup.create({
    data: { id: groupId, tutorId, termId, primaryPairingId: pairing.id },
  });
  await db.pairing.update({
    where: { id: pairing.id },
    data: { groupId, scheduleEffectiveFrom: null },
  });
  const second = await db.pairing.create({
    data: {
      id: `${prefix}group-deferred`,
      tutorId,
      termId,
      groupId,
      subject: "Physics",
      dayOfWeek,
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: "2096-11-05",
      tutees: { create: { tuteeId: studentId } },
    },
  });
  expect(await queueEventReminders(db, now)).toBe(0);
  expect(await queued()).toHaveLength(0);

  // Updating scheduleEffectiveFrom on a grouped pairing triggers
  // enforce_pairing_group_owner (which clears groupId on independent edits),
  // so re-attach the groupId afterward just like a synchronized group edit.
  await db.pairing.update({
    where: { id: second.id },
    data: { scheduleEffectiveFrom: schoolDate },
  });
  await db.pairing.update({
    where: { id: second.id },
    data: { groupId },
  });
  await queueEventReminders(db, now);
  const groupRows = await queued();
  expect(groupRows).toHaveLength(2);
  for (const row of groupRows) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }
});

it("scopes tutee subjects and fingerprints per recipient in a multi-subject PairingGroup (#1418)", async () => {
  const dayOfWeek = new Date(`${schoolDate}T12:00:00Z`).getUTCDay() || 7;
  const peerStudentId = `${prefix}peer-student`;
  const peerUserId = `${prefix}peer-user`;
  await db.tutee.create({
    data: { id: peerStudentId, englishName: "Noah Synthetic", status: "ACTIVE" },
  });
  await db.user.create({
    data: {
      id: peerUserId,
      email: "reminder-peer@example.test",
      role: "STUDENT",
      studentId: peerStudentId,
      tuteeMember: true,
      emailVerifiedAt: now,
      emailEventReminders: true,
    },
  });
  await db.studentProfileOwnership.create({
    data: { userId: peerUserId, tuteeId: peerStudentId },
  });

  await createPairing(); // Mathematics for studentId
  await db.pairingGroup.create({
    data: { id: groupId, tutorId, termId, primaryPairingId: pairingId },
  });
  await db.pairing.update({ where: { id: pairingId }, data: { groupId } });
  const peerPairing = await db.pairing.create({
    data: {
      id: `${prefix}peer-pairing`,
      tutorId,
      termId,
      groupId,
      subject: "Physics",
      dayOfWeek,
      startMin: 930,
      endMin: 990,
      scheduleConfirmed: true,
      tutees: { create: { tuteeId: peerStudentId } },
    },
  });

  await queueEventReminders(db, now);
  const rows = await db.emailDelivery.findMany({
    where: {
      category: "reminder",
      userId: { in: [userId, studentUserId, peerUserId] },
    },
  });
  expect(rows).toHaveLength(3);

  const tutorRow = rows.find((r) => r.userId === userId)!;
  const studentRow = rows.find((r) => r.userId === studentUserId)!;
  const peerRow = rows.find((r) => r.userId === peerUserId)!;

  expect(JSON.stringify(tutorRow.context)).toContain("Mathematics / Physics");
  expect(JSON.stringify(studentRow.context)).toContain("Mathematics");
  expect(JSON.stringify(studentRow.context)).not.toContain("Physics");
  expect(JSON.stringify(peerRow.context)).toContain("Physics");
  expect(JSON.stringify(peerRow.context)).not.toContain("Mathematics");

  for (const row of rows) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }

  // Updating peer's subject invalidates Tutor & Peer, while studentRow stays valid!
  await db.pairing.update({
    where: { id: peerPairing.id },
    data: { subject: "Chemistry" },
  });
  expect(await validateEventReminder(db, tutorRow, now)).toBe(false);
  expect(await validateEventReminder(db, peerRow, now)).toBe(false);
  expect(await validateEventReminder(db, studentRow, now)).toBe(true);
});

it("enforces dual-role tutee-policy consent on recurring tutoring reminders (#1419)", async () => {
  const otherTutorId = `${prefix}dual-other-tutor`;
  await db.tutor.create({
    data: { id: otherTutorId, englishName: "Other Synthetic", status: "ACTIVE" },
  });
  // Make studentUserId a dual-role account with revoked tutor access and NO tutee-policy.
  await db.user.update({
    where: { id: studentUserId },
    data: { tutorId: otherTutorId, tutorAccessRevoked: true },
  });
  await createPairing();

  await queueEventReminders(db, now);
  const beforeRows = await queued();
  expect(beforeRows.map((r) => r.userId)).toEqual([userId]);

  // Accept tutee-policy -> studentUserId now receives the tutee reminder!
  await db.policyAcceptance.create({
    data: {
      userId: studentUserId,
      slug: "tutee-policy",
      revision: "rev-1",
      snapshot: {},
      signature: "Dual Synthetic",
      acceptedAt: now,
    },
  });
  await queueEventReminders(db, now);
  const afterRows = await queued();
  expect(afterRows.map((r) => r.userId).sort()).toEqual(
    [studentUserId, userId].sort(),
  );
  for (const row of afterRows) {
    expect(await validateEventReminder(db, row, now)).toBe(true);
  }
});
