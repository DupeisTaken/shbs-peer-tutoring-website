import { afterAll, beforeEach, expect, it, vi } from "vitest";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

const ACTIVE_TERM = "avail-term-active";
const PRIOR_TERM = "avail-term-prior";
const SLOT_MON = "avail-slot-mon";
const SLOT_THU = "avail-slot-thu";
const ROOM_LAB = "avail-room-lab";
const ROOM_CLASS = "avail-room-class";
const TUTOR_ID = "avail-tutor";
const TUTOR_USER = "avail-tutor-user";
const HEAD_USER = "avail-head-user";
const TUTEE_ID = "avail-tutee";

const head = () =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: HEAD_USER, name: "Synthetic Head" },
      role: "HEAD",
      tutorId: null,
      expires: "2099-01-01",
    },
  });

const tutorCaller = () =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: TUTOR_USER, name: "Synthetic Tutor" },
      role: "TUTOR",
      tutorId: TUTOR_ID,
      expires: "2099-01-01",
    },
  });

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const tables = await db.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(
    "TRUNCATE " +
      tables
        .map((row) => '"' + row.tablename.replaceAll('"', '""') + '"')
        .join(",") +
      " CASCADE",
  );
  await db.term.createMany({
    data: [
      { id: PRIOR_TERM, name: "Prior", schoolYear: "26-27", quarter: "Q1" },
      {
        id: ACTIVE_TERM,
        name: "Current",
        schoolYear: "26-27",
        quarter: "Q2",
        active: true,
      },
    ],
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: SLOT_MON,
        label: "Monday Block A",
        dayOfWeek: 1,
        startMin: 990,
        endMin: 1035,
      },
      {
        id: SLOT_THU,
        label: "Thursday Block T",
        dayOfWeek: 4,
        startMin: 970,
        endMin: 1015,
      },
    ],
  });
  await db.room.createMany({
    data: [
      { id: ROOM_LAB, name: "Chemistry Lab", programOrder: 0 },
      { id: ROOM_CLASS, name: "Room 1", programOrder: 1 },
    ],
  });
  await db.tutor.create({
    data: { id: TUTOR_ID, englishName: "Synthetic Tutor", status: "ACTIVE" },
  });
  await db.user.createMany({
    data: [
      { id: HEAD_USER, email: "head@example.test", role: "HEAD", emailVerifiedAt: new Date() },
      {
        id: TUTOR_USER,
        email: "tutor@example.test",
        role: "TUTOR",
        tutorId: TUTOR_ID,
        emailVerifiedAt: new Date(),
      },
    ],
  });
  await db.tutee.create({
    data: {
      id: TUTEE_ID,
      englishName: "Synthetic Learner",
      intakeTermId: ACTIVE_TERM,
      status: "ACTIVE",
    },
  });
  await db.programFeature.upsert({
    where: { key: "AUTO_ASSIGN_ROOMS" },
    update: { enabled: true },
    create: { key: "AUTO_ASSIGN_ROOMS", enabled: true },
  });
  for (const name of ["Chemistry", "Chemistry Lab"]) {
    const subject = await db.subject.create({ data: { name } });
    await db.tutorQualification.create({
      data: {
        tutorId: TUTOR_ID,
        subjectId: subject.id,
        approvedById: HEAD_USER,
        grants: { create: { subjectId: subject.id } },
      },
    });
  }
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Test",
      body: "Test policy",
      version: "1",
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: TUTOR_USER,
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Synthetic Tutor",
    },
  });
});

afterAll(() => db.$disconnect());

it("enforces per-room catalog time-slot allowlists and custom blocked periods together for recurring pairings", async () => {
  const updated = await head().admin.updateRoomAvailability({
    roomId: ROOM_LAB,
    restrictToAllowedSlots: true,
    allowedSlotIds: [SLOT_THU],
  });
  expect(updated.restrictToAllowedSlots).toBe(true);
  expect(updated.allowedSlots).toEqual([{ slotId: SLOT_THU }]);

  // Fixed recurring booking in a disallowed slot is rejected.
  await expect(
    head().admin.createPairing({
      tutorId: TUTOR_ID,
      tuteeIds: [TUTEE_ID],
      subject: "Chemistry",
      timeSlotId: SLOT_MON,
      roomMode: "FIXED",
      roomId: ROOM_LAB,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "That room is unavailable during the selected time.",
  });

  // Auto-allocation skips the restricted lab on Monday and chooses Room 1.
  const monPairing = await head().admin.createPairing({
    tutorId: TUTOR_ID,
    tuteeIds: [TUTEE_ID],
    subject: "Chemistry",
    timeSlotId: SLOT_MON,
    roomMode: "AUTO",
  });
  expect(monPairing.roomId).toBe(ROOM_CLASS);

  // Thursday Block T is allowed in the lab.
  const thuPairing = await head().admin.createPairing({
    tutorId: TUTOR_ID,
    tuteeIds: [TUTEE_ID],
    subject: "Chemistry Lab",
    timeSlotId: SLOT_THU,
    roomMode: "FIXED",
    roomId: ROOM_LAB,
  });
  expect(thuPairing.roomId).toBe(ROOM_LAB);

  // Removing Thursday Block T from the lab's allowed slots is rejected while
  // an active confirmed recurring pairing uses it.
  await expect(
    head().admin.updateRoomAvailability({
      roomId: ROOM_LAB,
      restrictToAllowedSlots: true,
      allowedSlotIds: [SLOT_MON],
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message:
      "That room already has a planned booking outside the selected available time slots.",
  });

  // Moving the catalog slot's clocks keeps the pairing valid because the room
  // allowlist tracks the catalog TimeSlot ID.
  await expect(
    head().admin.updateTimeSlot({
      id: SLOT_THU,
      label: "Thursday Block T",
      dayOfWeek: 4,
      startMin: 980,
      endMin: 1025,
      active: true,
      preserveHistory: true,
    }),
  ).resolves.toMatchObject({ updatedPairings: 1, updatedSessions: 0 });
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: thuPairing.id } }),
  ).toMatchObject({ roomId: ROOM_LAB, startMin: 980, endMin: 1025 });

  // Custom recurring blocked period still restricts an otherwise allowed slot.
  await head().admin.deletePairing({ id: thuPairing.id });
  await head().admin.createRoomUnavailability({
    roomId: ROOM_LAB,
    dayOfWeek: 4,
    startMin: 980,
    endMin: 1025,
    reason: "Lab prep",
  });
  await expect(
    head().admin.createPairing({
      tutorId: TUTOR_ID,
      tuteeIds: [TUTEE_ID],
      subject: "Chemistry Lab",
      timeSlotId: SLOT_THU,
      roomMode: "FIXED",
      roomId: ROOM_LAB,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "That room is unavailable during the selected time.",
  });
});

it("allows restricting room availability despite completed-period bookings and never restricts or alerts on entered attendance", async () => {
  // Completed-period booking in ROOM_LAB on Monday does not block restricting ROOM_LAB to Thursday.
  await db.pairing.create({
    data: {
      id: "avail-prior-pairing",
      termId: PRIOR_TERM,
      tutorId: TUTOR_ID,
      subject: "Chemistry",
      timeSlotId: SLOT_MON,
      dayOfWeek: 1,
      startMin: 990,
      endMin: 1035,
      scheduleConfirmed: true,
      roomMode: "FIXED",
      roomId: ROOM_LAB,
    },
  });
  await expect(
    head().admin.updateRoomAvailability({
      roomId: ROOM_LAB,
      restrictToAllowedSlots: true,
      allowedSlotIds: [SLOT_THU],
    }),
  ).resolves.toMatchObject({ restrictToAllowedSlots: true });

  await head().admin.createRoomUnavailability({
    roomId: ROOM_LAB,
    dayOfWeek: 1,
    startMin: 960,
    endMin: 1050,
    reason: "Classes",
  });

  // Active pairing held in Room 1 on Monday; tutor enters attendance reporting
  // the lesson actually took place in Chemistry Lab (which is both slot-restricted
  // and blocked on Monday). Attendance succeeds with zero blocked-room alerts.
  const activePairing = await head().admin.createPairing({
    tutorId: TUTOR_ID,
    tuteeIds: [TUTEE_ID],
    subject: "Chemistry",
    timeSlotId: SLOT_MON,
    roomMode: "FIXED",
    roomId: ROOM_CLASS,
  });

  const submitted = await tutorCaller().tutor.submitAttendance({
    pairingId: activePairing.id,
    date: new Date("2026-11-02T00:00:00Z"),
    startMin: 990,
    endMin: 1035,
    tutorStatus: "PRESENT",
    actualRoomId: ROOM_LAB,
    online: false,
    tutees: [{ tuteeId: TUTEE_ID, status: "PRESENT" }],
    ratingPreparedness: 5,
    ratingParticipation: 5,
    ratingUnderstanding: 5,
    ratingProgress: 5,
    ratingBehavior: 5,
    comments: "Completed lesson in lab.",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: submitted.id } }),
  ).toMatchObject({ actualRoomId: ROOM_LAB });

  // A second tutor can also log attendance in the same room at the same time
  // (even when another pairing is booked in ROOM_CLASS) with zero room-conflict alerts.
  const otherTutorId = "avail-tutor-2";
  const otherTutorUser = "avail-tutor-user-2";
  await db.tutor.create({
    data: { id: otherTutorId, englishName: "Second Tutor", status: "ACTIVE" },
  });
  await db.user.create({
    data: {
      id: otherTutorUser,
      email: "tutor2@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: otherTutorId,
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: otherTutorUser,
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Second Tutor",
    },
  });
  const chemSubject = await db.subject.findFirstOrThrow({
    where: { name: "Chemistry" },
  });
  await db.tutorQualification.create({
    data: {
      tutorId: otherTutorId,
      subjectId: chemSubject.id,
      approvedById: HEAD_USER,
      grants: { create: { subjectId: chemSubject.id } },
    },
  });
  const otherTutee = await db.tutee.create({
    data: {
      id: "avail-tutee-2",
      englishName: "Second Learner",
      intakeTermId: ACTIVE_TERM,
      status: "ACTIVE",
    },
  });
  const otherPairing = await head().admin.createPairing({
    tutorId: otherTutorId,
    tuteeIds: [otherTutee.id],
    subject: "Chemistry",
    timeSlotId: SLOT_MON,
    roomMode: "NONE",
  });
  const otherCaller = createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: otherTutorUser, name: "Second Tutor" },
      role: "TUTOR",
      tutorId: otherTutorId,
      expires: "2099-01-01",
    },
  });
  // Reports ROOM_CLASS (booked by activePairing at the same Mon 16:30-17:15 window).
  const secondSubmitted = await otherCaller.tutor.submitAttendance({
    pairingId: otherPairing.id,
    date: new Date("2026-11-02T00:00:00Z"),
    startMin: 990,
    endMin: 1035,
    tutorStatus: "PRESENT",
    actualRoomId: ROOM_CLASS,
    online: false,
    tutees: [{ tuteeId: otherTutee.id, status: "PRESENT" }],
    ratingPreparedness: 5,
    ratingParticipation: 5,
    ratingUnderstanding: 5,
    ratingProgress: 5,
    ratingBehavior: 5,
    comments: "Shared room session.",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: secondSubmitted.id } }),
  ).toMatchObject({ actualRoomId: ROOM_CLASS });

  expect(
    await db.notification.count({
      where: { event: "attendance_room_reported" },
    }),
  ).toBe(0);
  expect(
    await db.auditLog.count({
      where: { action: "Reported actual attendance in an allocated room" },
    }),
  ).toBe(0);
});

it("enforces room allowed-slot invariants directly in PostgreSQL triggers", async () => {
  await head().admin.updateRoomAvailability({
    roomId: ROOM_LAB,
    restrictToAllowedSlots: true,
    allowedSlotIds: [SLOT_THU],
  });

  // Direct DB insert of a confirmed pairing in a disallowed slot is rejected by enforce_pairing_room().
  await expect(
    db.pairing.create({
      data: {
        termId: ACTIVE_TERM,
        tutorId: TUTOR_ID,
        subject: "Chemistry",
        timeSlotId: SLOT_MON,
        dayOfWeek: 1,
        startMin: 990,
        endMin: 1035,
        scheduleConfirmed: true,
        roomMode: "FIXED",
        roomId: ROOM_LAB,
      },
    }),
  ).rejects.toThrow("Room already allocated at this time");

  // Direct DB delete of an allowed slot still in use by an active confirmed pairing is rejected.
  await db.pairing.create({
    data: {
      termId: ACTIVE_TERM,
      tutorId: TUTOR_ID,
      subject: "Chemistry Lab",
      timeSlotId: SLOT_THU,
      dayOfWeek: 4,
      startMin: 970,
      endMin: 1015,
      scheduleConfirmed: true,
      roomMode: "FIXED",
      roomId: ROOM_LAB,
    },
  });
  await expect(
    db.roomAllowedSlot.delete({
      where: { roomId_slotId: { roomId: ROOM_LAB, slotId: SLOT_THU } },
    }),
  ).rejects.toThrow("Room already allocated at this time");
});
