import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/rate-limit", () => ({ rateLimit: () => ({ ok: true }) }));

import { createCaller } from "./api/root";
import { db } from "./db";

const caller = (
  id: string,
  role: Session["role"] = "TUTOR",
  tutorId: string | null = null,
) =>
  createCaller({
    db,
    headers: new Headers(),
    session: { user: { id }, role, tutorId, expires: "2099-01-01" },
  });

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test") {
    throw Error("Profile completion tests require isolated shbs_shipping_test");
  }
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
  await db.term.create({
    data: {
      id: "term-current",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "26-27 Q1",
      active: true,
    },
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: "slot-mon-a",
        label: "Mon block A",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        active: true,
      },
      {
        id: "slot-wed-a",
        label: "Wed block A",
        dayOfWeek: 3,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
      {
        id: "slot-old",
        label: "Retired block",
        dayOfWeek: 5,
        startMin: 900,
        endMin: 960,
        active: false,
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

it("detects every incomplete required field on an active tutor and resolves them atomically", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-incomplete",
      englishName: "Pending Name",
      status: "ACTIVE",
      preferredAssignedBlocks: 1,
      workloadPreferenceVersion: 0,
    },
  });
  await db.user.create({
    data: {
      id: "user-tutor",
      email: "tutor@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-incomplete",
      username: null,
      firstName: null,
      lastName: null,
      name: null,
    },
  });

  const api = caller("user-tutor", "TUTOR", "tutor-incomplete");
  const initial = await api.account.profileCompletion();
  expect(initial).not.toBeNull();
  expect(initial!.complete).toBe(false);
  expect(initial!.missing).toEqual([
    "username",
    "name",
    "academics",
    "availability",
    "preferredSessions",
  ]);
  // Inspection must never auto-allocate a username behind the user's back.
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "user-tutor" } })).username,
  ).toBeNull();

  await api.account.completeRequiredProfile({
    expectedProfileVersion: initial!.profileVersion,
    expectedWorkloadVersion: initial!.tutor!.workloadPreferenceVersion,
    username: "achen28",
    name: { firstName: "Alice", lastName: "Chen" },
    academics: {
      status: "REPORTED",
      gradeLevel: 11,
      expectedSchoolYear: "26-27",
    },
    availability: { slotIds: ["slot-mon-a", "slot-old"] },
    preferredSessions: 2,
  });

  const after = await api.account.profileCompletion();
  expect(after!.complete).toBe(true);
  expect(after!.missing).toEqual([]);

  const savedUser = await db.user.findUniqueOrThrow({
    where: { id: "user-tutor" },
    include: { academicProfile: true, tutor: { include: { availabilities: true } } },
  });
  expect(savedUser.username).toBe("achen28");
  expect(savedUser.firstName).toBe("Alice");
  expect(savedUser.lastName).toBe("Chen");
  expect(savedUser.academicProfile?.gradeLevel).toBe(11);
  expect(savedUser.academicProfile?.schoolYear).toBe("26-27");
  expect(savedUser.tutor?.username).toBe("achen28");
  expect(savedUser.tutor?.preferredAssignedBlocks).toBe(2);
  expect(savedUser.tutor?.availabilities.map((a) => a.slotId)).toEqual([
    "slot-mon-a",
  ]);
});

it("rolls back the entire completion transaction on username collision or stale profile version", async () => {
  await db.user.create({
    data: {
      id: "existing-owner",
      email: "taken@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      username: "takenhandle",
      firstName: "Existing",
      name: "Existing",
    },
  });
  await db.tutor.create({
    data: {
      id: "tutor-rollback",
      englishName: "Alice",
      status: "ACTIVE",
      preferredAssignedBlocks: 1,
      workloadPreferenceVersion: 0,
    },
  });
  await db.user.create({
    data: {
      id: "user-rollback",
      email: "rollback@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-rollback",
      username: null,
      firstName: "Alice",
      name: "Alice",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });

  const api = caller("user-rollback", "TUTOR", "tutor-rollback");
  const status = await api.account.profileCompletion();
  expect(status!.missing).toEqual([
    "username",
    "availability",
    "preferredSessions",
  ]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion,
      expectedWorkloadVersion: status!.tutor!.workloadPreferenceVersion,
      username: "TakenHandle",
      availability: { slotIds: ["slot-mon-a"] },
      preferredSessions: 3,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // Nothing was partially saved.
  const unchanged = await db.tutor.findUniqueOrThrow({
    where: { id: "tutor-rollback" },
    include: { availabilities: true },
  });
  expect(unchanged.preferredAssignedBlocks).toBe(1);
  expect(unchanged.workloadPreferenceVersion).toBe(0);
  expect(unchanged.availabilities).toEqual([]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion + 99,
      expectedWorkloadVersion: status!.tutor!.workloadPreferenceVersion,
      username: "freshhandle",
      availability: { slotIds: ["slot-mon-a"] },
      preferredSessions: 3,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("refuses self-service username changes when the account already has a username", async () => {
  await db.user.create({
    data: {
      id: "user-has-handle",
      email: "handle@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: "existinghandle",
      firstName: "Sam",
      name: "Sam",
    },
  });
  const api = caller("user-has-handle", "STUDENT", null);
  const status = await api.account.profileCompletion();
  expect(status!.missing).toEqual(["academics"]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion,
      username: "hijackhandle",
      academics: {
        status: "REPORTED",
        gradeLevel: 10,
        expectedSchoolYear: "26-27",
      },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("does not prompt inactive tutors for availability/preferred sessions, and skips departed accounts", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-pending",
      englishName: "Pending Tutor",
      status: "PENDING",
    },
  });
  await db.user.create({
    data: {
      id: "user-pending",
      email: "pending@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-pending",
      username: "pendingtutor",
      firstName: "Pending",
      name: "Pending",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });
  const pendingStatus = await caller(
    "user-pending",
    "TUTOR",
    "tutor-pending",
  ).account.profileCompletion();
  expect(pendingStatus!.complete).toBe(true);
  expect(pendingStatus!.tutor).toBeNull();

  await db.user.create({
    data: {
      id: "user-departed",
      email: "departed@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: null,
      schoolDeparture: {
        create: {
          reason: "GRADUATED",
          source: "STAFF",
        },
      },
    },
  });
  expect(
    await caller("user-departed", "STUDENT", null).account.profileCompletion(),
  ).toBeNull();
});

it("prompts active tutors with a legacy null preferred session count even when workloadPreferenceVersion > 0", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-legacy-null",
      englishName: "Legacy Tutor",
      username: "legacytutor",
      status: "ACTIVE",
      preferredAssignedBlocks: null,
      workloadPreferenceVersion: 2,
      availabilities: { create: [{ slotId: "slot-mon-a" }] },
    },
  });
  await db.user.create({
    data: {
      id: "user-legacy-null",
      email: "legacy@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-legacy-null",
      username: "legacytutor",
      firstName: "Legacy",
      lastName: "Tutor",
      name: "Legacy Tutor",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });

  const api = caller("user-legacy-null", "TUTOR", "tutor-legacy-null");
  const initial = await api.account.profileCompletion();
  expect(initial!.complete).toBe(false);
  expect(initial!.missing).toEqual(["preferredSessions"]);
  expect(initial!.tutor?.preferredAssignedBlocks).toBeNull();
  expect(initial!.tutor?.workloadPreferenceVersion).toBe(2);

  await api.account.completeRequiredProfile({
    expectedProfileVersion: initial!.profileVersion,
    expectedWorkloadVersion: 2,
    preferredSessions: 0,
  });

  const after = await api.account.profileCompletion();
  expect(after!.complete).toBe(true);
  expect(after!.missing).toEqual([]);
  const saved = await db.tutor.findUniqueOrThrow({
    where: { id: "tutor-legacy-null" },
  });
  expect(saved.preferredAssignedBlocks).toBe(0);
  expect(saved.workloadPreferenceVersion).toBe(3);
});
