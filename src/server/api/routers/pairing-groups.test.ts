import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { pairingEntries } from "~/lib/pairing-groups";
import * as transactions from "~/server/transactions";
import { databaseScope, auditCaptureScope, afterCommitScope } from "~/server/db-scope";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
let roomId: string;
function caller(role: Session["role"] = "TUTOR", id = "groups-user") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id },
      role,
      tutorId: "groups-tutor",
      expires: new Date(Date.now() + 60000).toISOString(),
    },
  });
}
const mine = () => caller().pairingGroups.mine();
const save = async (pairingIds = ["a", "b"], slotId: string | null = "slot-one") => {
  const state = await mine();
  return caller().pairingGroups.save({
    snapshot: state.snapshot,
    groups: [{ id: state.groups[0]?.id, pairingIds, slotId }],
  });
};
const attendance = (date = "2026-01-05") => ({
  pairingId: "a", mergePairingIds: ["b"], date: new Date(date),
  tutorStatus: "PRESENT" as const, startMin: 900, endMin: 960,
  tutees: [
    { tuteeId: "one", status: "PRESENT" as const },
    { tuteeId: "two", status: "PRESENT" as const },
  ],
  actualRoomId: roomId, comments: "Synthetic combined attendance",
  ratingPreparedness: 4, ratingParticipation: 4, ratingUnderstanding: 4,
  ratingBehavior: 4, ratingProgress: 4,
});
beforeEach(async () => {
  // This fixture owns the explicitly selected disposable local test database.
  await resetTestDatabase(db);
  await db.term.create({
    data: {
      id: "groups-term",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "Current",
      active: true,
    },
  });
  await db.tutor.createMany({
    data: [
      { id: "groups-tutor", englishName: "Synthetic tutor", status: "ACTIVE" },
      { id: "other-tutor", englishName: "Other tutor", status: "ACTIVE" },
    ],
  });
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "groups-user",
        email: "groups@example.test",
        role: "TUTOR",
        tutorId: "groups-tutor",
      },
      { emailVerifiedAt: new Date(),
        id: "other-user",
        email: "other@example.test",
        role: "TUTOR",
        tutorId: "other-tutor",
      },
      { emailVerifiedAt: new Date(), id: "groups-head", email: "head@example.test", role: "HEAD" },
    ],
  });
  await db.tutee.createMany({
    data: [
      { id: "one", englishName: "Student One", status: "ACTIVE" },
      { id: "two", englishName: "Student Two", status: "ACTIVE" },
    ],
  });
  roomId = (await db.room.create({ data: { name: "Synthetic A101" } })).id;
  await db.timeSlot.createMany({
    data: [
      {
        id: "slot-one",
        label: "Monday",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
      {
        id: "slot-two",
        label: "Tuesday",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
      },
      {
        id: "slot-three",
        label: "Wednesday",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 960,
      },
    ],
  });
  for (const [index, id] of ["a", "b", "c"].entries())
    await db.pairing.create({
      data: {
        id,
        tutorId: "groups-tutor",
        termId: "groups-term",
        subject: ["Math", "Physics", "Chemistry"][index]!,
        roomId,
        scheduleConfirmed: true,
        dayOfWeek: index + 1,
        startMin: 900,
        endMin: 960,
        timeSlotId: ["slot-one", "slot-two", "slot-three"][index],
        tutees: {
          create: [
            { tuteeId: "one" },
            { tuteeId: "two" },
          ],
        },
      },
    });
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Synthetic policy",
      body: "Synthetic tutor policy",
      version: "1",
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: "groups-user",
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Synthetic Tutor",
    },
  });
});
afterAll(async () => {
  await db.$disconnect();
});

it("persists one coherent group, common schedule and room, preserving subject memberships", async () => {
  const saved = await save();
  expect(saved.groups).toHaveLength(1);
  expect(saved.groups[0]?.pairingIds).toEqual(["a", "b"]);
  const rows = await caller().tutor.myPairings();
  const entry = pairingEntries(rows).find((e) => e.groupId)!;
  expect(entry.pairings).toHaveLength(2);
  expect(
    new Set(entry.pairings.flatMap((p) => p.tutees.map((t) => t.tuteeId))).size,
  ).toBe(2);
  expect(
    entry.pairings.every(
      (p) =>
        p.timeSlotId === "slot-one" && p.roomId === roomId && p.dayOfWeek === 1,
    ),
  ).toBe(true);
  expect((await mine()).groups).toEqual(saved.groups);
  expect(await db.session.count()).toBe(0);
  expect(
    await db.auditLog.count({
      where: { operation: "pairingGroups.save", kind: { not: "ATTEMPT" } },
    }),
  ).toBe(1);
});

it("saves before scheduling, reloads, schedules, reschedules and explicitly returns to awaiting", async () => {
  const awaiting = await save(["a", "b"], null);
  expect(await mine()).toEqual(awaiting);
  expect(awaiting.groups[0]).toMatchObject({
    slotId: null, scheduleConfirmed: false, groupStatus: "awaiting",
    groupEligibility: { eligible: true },
  });
  expect(await db.pairing.findMany({ where: { id: { in: ["a", "b"] } } }))
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "a", scheduleConfirmed: false, timeSlotId: null, roomNeedsAssignment: false }),
      expect.objectContaining({ id: "b", scheduleConfirmed: false, timeSlotId: null, roomNeedsAssignment: false }),
    ]));
  expect((await caller().tutor.workloadPreference())?.count).toBe(2);
  await caller().tutor.setPairingSlot({ pairingId: "b", slotId: "slot-one" });
  expect((await mine()).groups[0]).toMatchObject({ slotId: "slot-one", groupStatus: "scheduled" });
  await save(["a", "b"], "slot-two");
  expect((await mine()).groups[0]).toMatchObject({ slotId: "slot-two", dayOfWeek: 2 });
  await save(["a", "b"], null);
  expect((await mine()).groups[0]).toMatchObject({ slotId: null, groupStatus: "awaiting" });
  expect(await db.session.count()).toBe(0);
});

it.each(["slot-one", "slot-two"])("retains an explicitly reviewed custom/inactive time after %s", async (slotId) => {
  await save(["a", "b"], slotId);
  if (slotId === "slot-one")
    await caller().tutor.setPairingSlot({ pairingId: "a", slotId: null });
  else
    await db.timeSlot.update({ where: { id: slotId }, data: { active: false } });
  const before = await mine();
  const group = before.groups[0]!;
  expect(group).toMatchObject({ scheduleConfirmed: true, retainSchedule: true });
  const after = await caller().pairingGroups.save({
    snapshot: before.snapshot,
    groups: [{ id: group.id, pairingIds: group.pairingIds, slotId: null, retainSchedule: true }],
  });
  expect(after.groups[0]).toMatchObject({
    groupStatus: "scheduled", dayOfWeek: group.dayOfWeek,
    startMin: group.startMin, endMin: group.endMin, slotId: group.slotId,
  });
});

it("does not extend a keep-current decision to a changed group membership", async () => {
  await save();
  await caller().tutor.setPairingSlot({ pairingId: "a", slotId: null });
  const before = await mine();
  await expect(caller().pairingGroups.save({
    snapshot: before.snapshot,
    groups: [{ id: before.groups[0]!.id, pairingIds: ["a", "b", "c"], slotId: null, retainSchedule: true }],
  })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await mine()).toEqual(before);
});

it.each([null, "slot-one"])("rejects incomplete coverage before any writes with time %s", async (slotId) => {
  await db.pairingTutee.delete({ where: { pairingId_tuteeId: { pairingId: "b", tuteeId: "two" } } });
  const before = await mine();
  const notifications = await db.notification.count();
  const attempt = save(["a", "b"], slotId);
  await expect(attempt).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(attempt).rejects.toThrow("Student Two: Physics");
  expect(await mine()).toEqual(before);
  expect(await db.pairingGroup.count()).toBe(0);
  expect(await db.notification.count()).toBe(notifications);
  expect(await db.session.count()).toBe(0);
});

it("preserves a saved group after roster removal as visible repair evidence and permits explicit split", async () => {
  await save();
  await db.pairingTutee.delete({ where: { pairingId_tuteeId: { pairingId: "b", tuteeId: "two" } } });
  const broken = await mine();
  expect(broken.groups[0]).toMatchObject({
    pairingIds: ["a", "b"], groupStatus: "needsRepair",
    groupEligibility: { missing: [{ tuteeId: "two", subjects: ["Physics"] }] },
  });
  await expect(caller().tutor.setPairingSlot({ pairingId: "a", slotId: "slot-two" }))
    .rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(save()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await mine()).toEqual(broken);
  await caller().pairingGroups.save({ snapshot: broken.snapshot, groups: [] });
  expect((await mine()).groups).toEqual([]);
  expect(await db.pairing.count()).toBe(3);
});

it("flags inactive-only members rather than hiding a retained group", async () => {
  // A/B Chemistry is valid before departure; afterwards B's member is empty.
  await db.pairing.update({ where: { id: "b" }, data: { subject: "Math" } });
  await db.pairingTutee.deleteMany({ where: { OR: [
    { pairingId: "a", tuteeId: "two" }, { pairingId: "b", tuteeId: "one" },
  ] } });
  await save(["a", "b"], null);
  await db.tutee.update({ where: { id: "two" }, data: { status: "INACTIVE" } });
  const broken = await mine();
  expect(broken.groups[0]).toMatchObject({ groupStatus: "needsRepair", groupEligibility: { reason: "emptyRoster", emptyPairingIds: ["b"] } });
  expect(broken.groups[0]?.pairingIds).toEqual(["a", "b"]);
});

it.each(["supported cleanup", "retained legacy references"] as const)("records the current group roster after inactivation with %s while preserving old attendance replay", async (mode) => {
  await save();
  const original = attendance();
  await caller().tutor.submitAttendance(original);
  const history = await db.session.findMany({ include: { tutees: true }, orderBy: { id: "asc" } });
  const departing = await db.tutee.findUniqueOrThrow({ where: { id: "two" } });
  if (mode === "supported cleanup")
    await caller("HEAD", "groups-head").admin.updateTutee({
      id: departing.id, expectedUpdatedAt: departing.updatedAt,
      englishName: departing.englishName, status: "INACTIVE",
    });
  else
    await db.tutee.update({ where: { id: departing.id }, data: { status: "INACTIVE" } });
  // Supported removal deletes current links. Legacy imports can retain inactive
  // enrollment references; either way the live roster is A across both subjects.
  expect(await db.pairingTutee.count({ where: { tuteeId: "two" } }))
    .toBe(mode === "supported cleanup" ? 0 : 3);
  expect((await mine()).groups[0]).toMatchObject({
    groupStatus: "scheduled", groupEligibility: { eligible: true },
  });
  const current = await caller().tutor.myPairings();
  expect(current.filter((pairing) => pairing.groupId).every((pairing) =>
    pairing.tutees.length === 1 && pairing.tutees[0]?.tuteeId === "one",
  )).toBe(true);
  await caller().tutor.submitAttendance(original);
  expect(await db.session.findMany({ include: { tutees: true }, orderBy: { id: "asc" } })).toEqual(history);
  await caller().tutor.submitAttendance({
    ...attendance("2026-01-12"), tutees: [{ tuteeId: "one", status: "PRESENT" }],
  });
  if (mode === "supported cleanup") {
    await expect(caller().tutor.submitAttendance({
      ...attendance("2026-01-19"), tutees: [{ tuteeId: "two", status: "PRESENT" }],
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  } else {
    // When legacy enrollment references remain, submitting an inactive tutee flags
    // roster_mismatch and holds service hours at 0 pending admin review.
    const mismatched = await caller().tutor.submitAttendance({
      ...attendance("2026-01-19"), tutees: [{ tuteeId: "two", status: "PRESENT" }],
    });
    expect(mismatched.shCount).toBe(0);
    expect(
      await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: mismatched.id } }),
    ).toMatchObject({ state: "PENDING", expected: -1 });
  }
  const recorded = await db.session.findMany({
    where: { date: new Date("2026-01-12") }, include: { tutees: true },
  });
  expect(recorded).toHaveLength(2);
  expect(recorded.every((session) => session.tutees.length === 1 && session.tutees[0]?.tuteeId === "one")).toBe(true);
  expect(await db.session.findMany({
    where: { id: { in: history.map((session) => session.id) } },
    include: { tutees: true }, orderBy: { id: "asc" },
  })).toEqual(history);
});

it("applies complete coverage to a one-off attendance merge without creating a reusable group", async () => {
  await db.pairingTutee.delete({ where: { pairingId_tuteeId: { pairingId: "b", tuteeId: "two" } } });
  const flagged = await caller().tutor.submitAttendance(attendance());
  expect(flagged.shCount).toBe(0);
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: flagged.id } }),
  ).toMatchObject({ state: "PENDING", expected: -1 });
  expect(await db.pairingGroup.count()).toBe(0);
  await db.pairing.update({ where: { id: "b" }, data: { subject: "Math" } });
  const clean = await caller().tutor.submitAttendance(attendance("2026-01-12"));
  expect(clean.shCount).toBeGreaterThan(0);
  expect(await db.sessionFlag.findUnique({ where: { sessionId: clean.id } })).toBeNull();
  expect(await db.pairingGroup.count()).toBe(0);
});

it("flags merged attendance for a broken saved group at 0 hours while preserving individual attendance, history and replay", async () => {
  await save();
  const input = attendance();
  await caller().tutor.submitAttendance(input);
  const history = await db.session.findMany({ include: { tutees: true }, orderBy: { id: "asc" } });
  await db.pairingTutee.delete({ where: { pairingId_tuteeId: { pairingId: "b", tuteeId: "two" } } });
  const broken = await caller().tutor.submitAttendance(attendance("2026-01-12"));
  expect(broken.shCount).toBe(0);
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: broken.id } }),
  ).toMatchObject({ state: "PENDING", expected: -1 });
  await caller().tutor.submitAttendance(input);
  expect(await db.session.findMany({
    where: { id: { in: history.map((session) => session.id) } },
    include: { tutees: true }, orderBy: { id: "asc" },
  })).toEqual(history);
  // The invalid current plan cannot prohibit recording an actual lesson for one
  // original subject. Its full individual roster remains authoritative.
  const individual = await caller().tutor.submitAttendance({
    ...attendance("2026-01-19"), mergePairingIds: [],
  });
  expect(individual.shCount).toBeGreaterThan(0);
  expect(await db.sessionFlag.findUnique({ where: { sessionId: individual.id } })).toBeNull();
  expect(await db.session.findMany({
    where: { id: { in: history.map((session) => session.id) } },
    include: { tutees: true }, orderBy: { id: "asc" },
  })).toEqual(history);
  expect((await mine()).groups[0]?.groupStatus).toBe("needsRepair");
});

it("flags inferred attendance defaults at 0 hours if scheduling changes immediately before its planned fence", async () => {
  await db.timeSlot.create({
    data: { id: "slot-four", label: "Thursday", dayOfWeek: 4, startMin: 1020, endMin: 1080 },
  });
  const acquire = transactions.lockEntity;
  let moved = false;
  // Reproduce the ordering deterministically: attendance has read its original
  // defaults, then a legitimate schedule save wins the period/reservation fence.
  const lock = vi.spyOn(transactions, "lockEntity").mockImplementation(async (tx, key) => {
    if (key === "program:period" && !moved) {
      moved = true;
      await databaseScope.exit(() => auditCaptureScope.exit(() => afterCommitScope.exit(() =>
        caller().tutor.setPairingSlot({ pairingId: "a", slotId: "slot-four" }),
      )));
    }
    await acquire(tx, key);
  });
  const input = attendance();
  try {
    const saved = await caller().tutor.submitAttendance({
      ...input, startMin: undefined, endMin: undefined,
    });
    expect(moved).toBe(true);
    expect(saved.shCount).toBe(0);
    expect(
      await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: saved.id } }),
    ).toMatchObject({ state: "PENDING", expected: -1 });
    expect(await db.pairing.findUnique({ where: { id: "a" } })).toMatchObject({
      timeSlotId: "slot-four", startMin: 1020, endMin: 1080,
    });
  } finally {
    lock.mockRestore();
  }
});

it("adds/removes members and can split/rejoin repeatedly without losing assignments", async () => {
  await save();
  await save(["a", "b", "c"]);
  const removed = await save(["b", "c"], "slot-two");
  expect(removed.groups[0]?.pairingIds).toEqual(["b", "c"]);
  expect(await db.pairing.findUnique({ where: { id: "a" } })).toMatchObject({
    groupId: null,
    scheduleConfirmed: false,
    timeSlotId: null,
  });
  await caller().pairingGroups.save({ snapshot: removed.snapshot, groups: [] });
  expect(await db.pairingGroup.count()).toBe(0);
  expect(await db.pairing.count()).toBe(3);
  expect(await db.pairingTutee.count()).toBe(6);
  expect((await save()).groups).toHaveLength(1);
});

it("regroups after attendance without changing saved subjects, attendance, room or credited hours", async () => {
  const group = await save();
  await caller().tutor.submitAttendance({
    pairingId: "a",
    mergePairingIds: ["b"],
    date: new Date("2026-01-05"),
    tutorStatus: "PRESENT",
    startMin: 900,
    endMin: 960,
    tutees: [
      { tuteeId: "one", status: "PRESENT" },
      { tuteeId: "two", status: "PRESENT" },
    ],
    actualRoomId: roomId,
    comments: "Historical group evidence",
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
  });
  const before = await db.session.findMany({
    include: { tutees: true },
    orderBy: { id: "asc" },
  });
  expect(before).toHaveLength(2);
  expect(before.reduce((sum, s) => sum + s.shCount, 0)).toBe(3);
  await caller().pairingGroups.save({ snapshot: group.snapshot, groups: [] });
  await save(["b", "c"], "slot-two");
  expect(
    await db.session.findMany({
      include: { tutees: true },
      orderBy: { id: "asc" },
    }),
  ).toEqual(before);
});

it.each([["a"], ["a", "a"], ["a", "b", "c", "d", "e", "f", "g"]])(
  "rejects invalid group membership %j",
  async (...args) => {
    const ids = args as string[];
    await expect(save(ids)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await db.pairingGroup.count()).toBe(0);
  },
);

it("rejects one assignment in two groups", async () => {
  const state = await mine();
  await expect(
    caller().pairingGroups.save({
      snapshot: state.snapshot,
      groups: [
        { pairingIds: ["a", "b"], slotId: "slot-one" },
        { pairingIds: ["b", "c"], slotId: "slot-two" },
      ],
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("rejects another tutor’s assignment and group identity", async () => {
  await db.pairing.update({
    where: { id: "b" },
    data: { tutorId: "other-tutor" },
  });
  await expect(save()).rejects.toMatchObject({ code: "BAD_REQUEST" });
  const foreign = await db.pairingGroup.create({
    data: {
      tutorId: "other-tutor",
      termId: "groups-term",
      primaryPairingId: "b",
    },
  });
  const state = await mine();
  await expect(
    caller().pairingGroups.save({
      snapshot: state.snapshot,
      groups: [{ id: foreign.id, pairingIds: ["a", "c"], slotId: "slot-one" }],
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect((await mine()).groups).toHaveLength(0);
});

it.each(["PENDING", "OPTED_OUT", "GRADUATED", "ARCHIVED"] as const)(
  "denies %s tutor writes",
  async (status) => {
    const state = await mine();
    await db.tutor.update({ where: { id: "groups-tutor" }, data: { status } });
    await expect(
      caller().pairingGroups.save({ snapshot: state.snapshot, groups: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

it.each(["VIEWER", "ADMIN", "STUDENT", "CREW"] as const)(
  "does not grant %s a tutor identity by rank alone",
  async (role) => {
    await db.user.update({
      where: { id: "groups-user" },
      data: { role, tutorId: null },
    });
    await expect(caller(role).pairingGroups.mine()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller(role).pairingGroups.save({ snapshot: "0".repeat(64), groups: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

it.each(["revoked", "suspended", "departed"] as const)(
  "denies %s participation",
  async (state) => {
    const initial = await mine();
    if (state === "revoked")
      await db.user.update({
        where: { id: "groups-user" },
        data: { tutorAccessRevoked: true },
      });
    if (state === "suspended")
      await db.user.update({
        where: { id: "groups-user" },
        data: { suspendedAt: new Date() },
      });
    if (state === "departed")
      await db.schoolDeparture.create({
        data: { userId: "groups-user", reason: "TRANSFERRED", source: "HEAD" },
      });
    await expect(
      caller().pairingGroups.save({ snapshot: initial.snapshot, groups: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);

it.each(["roster", "schedule", "period"] as const)(
  "rejects a stale %s preview",
  async (change) => {
    const initial = await mine();
    if (change === "roster")
      await db.pairingTutee.delete({
        where: { pairingId_tuteeId: { pairingId: "a", tuteeId: "two" } },
      });
    if (change === "schedule")
      await db.pairing.update({ where: { id: "b" }, data: { startMin: 930 } });
    if (change === "period")
      await db.term.update({
        where: { id: "groups-term" },
        data: { active: false },
      });
    await expect(
      caller().pairingGroups.save({
        snapshot: initial.snapshot,
        groups: [{ pairingIds: ["a", "b"], slotId: "slot-one" }],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  },
);

it("serializes competing edits and rejects a replay of an accepted draft", async () => {
  const initial = await mine();
  const input = {
    snapshot: initial.snapshot,
    groups: [{ pairingIds: ["a", "b"], slotId: "slot-one" }],
  };
  const results = await Promise.allSettled([
    caller().pairingGroups.save(input),
    caller().pairingGroups.save(input),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(await db.pairingGroup.count()).toBe(1);
  await expect(caller().pairingGroups.save(input)).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

it("rolls back the entire group and schedule on room blackout or other booking conflicts", async () => {
  const initial = await mine();
  await db.roomUnavailability.create({
    data: { roomId, dayOfWeek: 4, startMin: 900, endMin: 960 },
  });
  await db.timeSlot.create({
    data: {
      id: "blocked-slot",
      label: "Blocked",
      dayOfWeek: 4,
      startMin: 900,
      endMin: 960,
    },
  });
  const fresh = await mine();
  await expect(
    caller().pairingGroups.save({
      snapshot: fresh.snapshot,
      groups: [{ pairingIds: ["a", "b"], slotId: "blocked-slot" }],
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await mine()).pairings).toEqual(initial.pairings);
  expect(await db.pairingGroup.count()).toBe(0);
  await expect(save(["a", "b"], "slot-three")).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await mine()).pairings).toEqual(initial.pairings);
});

it("updates every member through the existing slot control and retains the group on catalog edits", async () => {
  await save();
  await caller().tutor.setPairingSlot({ pairingId: "b", slotId: "slot-two" });
  expect((await mine()).groups[0]?.slotId).toBe("slot-two");
  expect(
    (await mine()).pairings
      .filter((p) => p.groupId)
      .every((p) => p.dayOfWeek === 2),
  ).toBe(true);
  await caller("HEAD", "groups-head").admin.updateTimeSlot({
    id: "slot-two",
    label: "Updated Tuesday",
    dayOfWeek: 2,
    startMin: 1020,
    endMin: 1080,
    active: true,
  });
  expect((await mine()).groups).toHaveLength(1);
  expect(
    (await mine()).pairings
      .filter((p) => p.groupId)
      .every((p) => p.startMin === 1020),
  ).toBe(true);
  await caller().tutor.setPairingSlot({ pairingId: "a", slotId: null });
  expect((await mine()).groups[0]?.slotId).toBeNull();
});

it("database guards prevent foreign group membership and unrelated room overlap", async () => {
  const saved = await save();
  const id = saved.groups[0]!.id;
  await expect(
    db.pairing.create({
      data: {
        id: "foreign",
        tutorId: "other-tutor",
        termId: "groups-term",
        groupId: id,
        subject: "Foreign",
        dayOfWeek: 5,
        startMin: 900,
        endMin: 960,
      },
    }),
  ).rejects.toThrow();
  await expect(
    db.pairing.update({
      where: { id: "b" },
      data: { dayOfWeek: 3, timeSlotId: "slot-three" },
    }),
  ).rejects.toThrow();
  await db.pairing.update({
    where: { id: "b" },
    data: { tutorId: "other-tutor", scheduleConfirmed: false },
  });
  expect(await db.pairing.findUnique({ where: { id: "b" } })).toMatchObject({
    groupId: null,
  });
  expect((await mine()).groups[0]).toMatchObject({ groupStatus: "needsRepair", pairingIds: ["a"] });
});

it("an independent management schedule edit releases that member without disturbing its old group", async () => {
  await save(["a", "b", "c"]);
  await db.pairing.update({
    where: { id: "b" },
    data: { dayOfWeek: 5, timeSlotId: null, startMin: 1000, endMin: 1060 },
  });
  expect(await db.pairing.findUnique({ where: { id: "b" } })).toMatchObject({
    groupId: null,
    dayOfWeek: 5,
  });
  expect((await mine()).groups[0]?.pairingIds).toEqual(["a", "c"]);
});

it("hides disbanded standalone pairings and empty groups from pairings views while retaining database history and repairable partial groups", async () => {
  await save(["a", "b"]);
  // Detaching every tutee from standalone pairing "c" disbands it while preserving its row.
  await db.pairingTutee.deleteMany({ where: { pairingId: "c" } });
  expect(await db.pairing.findUnique({ where: { id: "c" } })).not.toBeNull();
  expect(
    (await caller("HEAD", "groups-head").admin.pairings()).map((p) => p.id).sort(),
  ).toEqual(["a", "b"]);
  expect((await caller().tutor.myPairings()).map((p) => p.id).sort()).toEqual([
    "a",
    "b",
  ]);
  expect((await caller().tutor.schedule()).pairings.map((p) => p.id).sort()).toEqual([
    "a",
    "b",
  ]);
  expect((await mine()).pairings.map((p) => p.id).sort()).toEqual(["a", "b"]);

  // Emptying one member of a saved group keeps the group visible for repair until split.
  await db.pairingTutee.deleteMany({ where: { pairingId: "b" } });
  const broken = await mine();
  expect(broken.pairings.map((p) => p.id).sort()).toEqual(["a", "b"]);
  expect(
    (await caller("HEAD", "groups-head").admin.pairings()).map((p) => p.id).sort(),
  ).toEqual(["a", "b"]);

  // Splitting releases "b" as a disbanded standalone pairing and returns "a" to Awaiting schedule.
  await caller().pairingGroups.save({ snapshot: broken.snapshot, groups: [] });
  expect(
    (await caller("HEAD", "groups-head").admin.pairings()).map((p) => p.id),
  ).toEqual(["a"]);
  expect((await caller().tutor.myPairings()).map((p) => p.id)).toEqual(["a"]);
  expect((await caller().tutor.schedule()).pairings).toEqual([]);
  expect((await mine()).pairings.map((p) => p.id)).toEqual(["a"]);

  // Re-scheduling "a" restores it to the room grid; disbanding it hides it from every active view.
  await caller().tutor.setPairingSlot({ pairingId: "a", slotId: "slot-one" });
  expect((await caller().tutor.schedule()).pairings.map((p) => p.id)).toEqual([
    "a",
  ]);
  await db.pairingTutee.deleteMany({ where: { pairingId: "a" } });
  expect(await caller("HEAD", "groups-head").admin.pairings()).toEqual([]);
  expect(await caller().tutor.myPairings()).toEqual([]);
  expect((await caller().tutor.schedule()).pairings).toEqual([]);
  expect((await mine()).pairings).toEqual([]);
  expect(await db.pairing.count()).toBe(3);
});

it("releases room and tutor schedule reservations when a pairing or full group is disbanded so another pairing can reuse the room and slot", async () => {
  await save(["a", "b"], "slot-one");
  const firstTutee = await db.tutee.findUniqueOrThrow({ where: { id: "one" } });
  const secondTutee = await db.tutee.findUniqueOrThrow({ where: { id: "two" } });

  // Setting both tutees INACTIVE disbands standalone "c" and the entire saved group ("a", "b").
  await caller("HEAD", "groups-head").admin.setTuteeStatus({
    id: firstTutee.id,
    status: "INACTIVE",
    expectedUpdatedAt: firstTutee.updatedAt,
  });
  await caller("HEAD", "groups-head").admin.setTuteeStatus({
    id: secondTutee.id,
    status: "INACTIVE",
    expectedUpdatedAt: secondTutee.updatedAt,
  });

  // Rows remain in DB for history, but roomId, scheduleConfirmed, and empty PairingGroup are released.
  const rows = await db.pairing.findMany({ orderBy: { id: "asc" } });
  expect(rows).toHaveLength(3);
  expect(
    rows.every(
      (row) =>
        row.scheduleConfirmed === false &&
        row.roomId === null &&
        row.groupId === null,
    ),
  ).toBe(true);
  expect(await db.pairingGroup.count()).toBe(0);
  expect(await caller("HEAD", "groups-head").admin.pairings()).toEqual([]);

  // Another pairing can now reserve the exact same room and time slot on the same tutor without conflict.
  const freshTutee = await db.tutee.create({
    data: { id: "three", englishName: "Student Three", status: "ACTIVE" },
  });
  const reused = await db.pairing.create({
    data: {
      id: "reused-slot",
      tutorId: "groups-tutor",
      termId: "groups-term",
      subject: "Biology",
      roomId,
      roomMode: "FIXED",
      scheduleConfirmed: true,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      timeSlotId: "slot-one",
      tutees: { create: [{ tuteeId: freshTutee.id }] },
    },
  });
  expect(reused.roomId).toBe(roomId);
  expect(
    (await caller("HEAD", "groups-head").admin.pairings()).map((p) => p.id),
  ).toEqual(["reused-slot"]);
});

it.each(["split-same-subject", "multi-subject"] as const)(
  "consolidates combined %s attendance across admin, tutor history, service hours and report views without duplicate rows",
  async (mode) => {
    if (mode === "split-same-subject") {
      await db.pairing.update({ where: { id: "b" }, data: { subject: "Math" } });
      await db.pairingTutee.deleteMany({
        where: {
          OR: [
            { pairingId: "a", tuteeId: "two" },
            { pairingId: "b", tuteeId: "one" },
          ],
        },
      });
    }
    await save(["a", "b"], "slot-one");
    const submitted = await caller().tutor.submitAttendance(attendance());
    // Storage retains one Session row per pairing linked by mergeGroupId so
    // block corrections and recovery remain intact.
    expect(await db.session.count()).toBe(2);

    const expectedSubject =
      mode === "split-same-subject" ? "Math" : "Math + Physics";
    const head = caller("HEAD", "groups-head");

    const adminSessions = await head.admin.sessions({ month: "2026-01" });
    expect(adminSessions).toHaveLength(1);
    expect(adminSessions[0]).toMatchObject({
      id: submitted.id,
      shCount: submitted.shCount,
      pairing: { subject: expectedSubject },
    });
    expect(adminSessions[0]!.tutees.map((entry) => entry.tuteeId)).toEqual([
      "one",
      "two",
    ]);

    const mySessions = await caller().tutor.mySessions({ month: "2026-01" });
    expect(mySessions).toHaveLength(1);
    expect(mySessions[0]!.pairing.subject).toBe(expectedSubject);
    expect(mySessions[0]!.tutees.map((entry) => entry.tuteeId)).toEqual([
      "one",
      "two",
    ]);

    const summary = await head.admin.periodSummary({ month: "2026-01" });
    expect(
      summary.rows.find((row) => row.tutorId === "groups-tutor"),
    ).toMatchObject({
      sessions: 1,
      earned: submitted.shCount,
      total: submitted.shCount,
    });
    expect(summary.totals).toMatchObject({
      sessions: 1,
      earned: submitted.shCount,
      present: 2,
    });

    const report = await head.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
      maskPii: false,
    });
    expect(report.summary).toMatchObject({
      sessions: 1,
      attendance: { present: 2, excused: 0, unexcused: 0 },
    });
    expect(report.tutors).toMatchObject([
      { tutorId: "groups-tutor", sessions: 1, earned: submitted.shCount },
    ]);
    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]).toMatchObject({
      id: submitted.id,
      subject: expectedSubject,
      shCount: submitted.shCount,
      tutees: [
        { name: "Student One", status: "PRESENT" },
        { name: "Student Two", status: "PRESENT" },
      ],
    });

    const tutorRecords = await caller().tuteeHistory.myTutorRecords();
    expect(tutorRecords).toMatchObject([
      {
        id: "groups-tutor",
        sessionCount: 1,
        storedSessionHours: submitted.shCount,
      },
    ]);
    const tutorDetails = await caller().tuteeHistory.myTutorDetails({
      tutorId: "groups-tutor",
      page: 0,
    });
    expect(tutorDetails.counts.sessions).toBe(1);
    expect(tutorDetails.sessions).toHaveLength(1);
    expect(tutorDetails.sessions[0]).toMatchObject({
      id: submitted.id,
      shCount: submitted.shCount,
      pairing: { subject: expectedSubject },
    });

    // Block correction reader still sees every underlying row in the merge group.
    const correctionBlock = await head.corrections.attendance({
      id: submitted.id,
    });
    expect(correctionBlock).toHaveLength(2);
  },
);

it("applies the recurring schedule cutoff and materializes pre-cutover plans when rescheduling a confirmed group (#1062)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // Monday 2026-10-26 10:00 Asia/Shanghai (before Friday 22:00 cutoff) -> next Monday 2026-11-02.
    vi.setSystemTime(new Date("2026-10-26T02:00:00Z"));
    // First-time confirmation on Tuesday slot-two (unpassed Tue 2026-10-27 15:00) takes effect immediately.
    await save(["a", "b"], "slot-two");
    const confirmed = await db.pairing.findMany({
      where: { id: { in: ["a", "b"] } },
      orderBy: { id: "asc" },
    });
    expect(
      confirmed.every(
        (row) => row.scheduleConfirmed && row.scheduleEffectiveFrom === null,
      ),
    ).toBe(true);

    // Reschedule the confirmed group to free Monday slot-one -> sets cutoff to 2026-11-02
    // and materializes the kept Tue 2026-10-27 pre-cutover cohort on the old slot.
    await save(["a", "b"], "slot-one");
    const rescheduled = await db.pairing.findMany({
      where: { id: { in: ["a", "b"] } },
      orderBy: { id: "asc" },
    });
    expect(
      rescheduled.every(
        (row) =>
          row.dayOfWeek === 1 &&
          row.timeSlotId === "slot-one" &&
          row.scheduleConfirmed &&
          row.scheduleEffectiveFrom === "2026-11-02",
      ),
    ).toBe(true);

    const cohorts = await db.sessionPlanCohort.findMany({
      include: { plan: { include: { assignments: true } } },
    });
    const keptTueCohort = cohorts.find(
      (cohort) =>
        cohort.date === "2026-10-27" &&
        cohort.startMin === 900 &&
        cohort.status === "SCHEDULED",
    );
    expect(keptTueCohort).toBeDefined();
    expect(
      keptTueCohort!.plan.assignments.map((row) => row.pairingId).sort(),
    ).toEqual(["a", "b"]);
  } finally {
    vi.useRealTimers();
  }
});

it("clears roomId on dissolved or unscheduled AUTO pairings while preserving FIXED roomId (#1062)", async () => {
  await db.pairing.updateMany({
    where: { id: { in: ["a", "b"] } },
    data: { roomMode: "AUTO", roomId: null },
  });
  await save(["a", "b"], "slot-one");
  const allocated = await db.pairing.findMany({
    where: { id: { in: ["a", "b"] } },
    orderBy: { id: "asc" },
  });
  expect(allocated.every((row) => row.roomId === roomId)).toBe(true);

  // Returning the AUTO group to Awaiting schedule (slotId: null) clears roomId to null.
  await save(["a", "b"], null);
  const unscheduled = await db.pairing.findMany({
    where: { id: { in: ["a", "b"] } },
    orderBy: { id: "asc" },
  });
  expect(
    unscheduled.every(
      (row) =>
        row.groupId !== null &&
        row.scheduleConfirmed === false &&
        row.roomId === null,
    ),
  ).toBe(true);

  // Re-scheduling allocates roomId again, and dissolving the AUTO group clears roomId to null.
  await save(["a", "b"], "slot-one");
  const state = await mine();
  await caller().pairingGroups.save({
    snapshot: state.snapshot,
    groups: [],
  });
  const dissolved = await db.pairing.findMany({
    where: { id: { in: ["a", "b"] } },
    orderBy: { id: "asc" },
  });
  expect(
    dissolved.every(
      (row) =>
        row.groupId === null &&
        row.scheduleConfirmed === false &&
        row.roomId === null,
    ),
  ).toBe(true);

  // FIXED pairings retain their explicit roomId when dissolved.
  await db.pairing.updateMany({
    where: { id: { in: ["a", "b"] } },
    data: { roomMode: "FIXED", roomId },
  });
  await save(["a", "b"], "slot-one");
  const fixedState = await mine();
  await caller().pairingGroups.save({
    snapshot: fixedState.snapshot,
    groups: [],
  });
  const dissolvedFixed = await db.pairing.findMany({
    where: { id: { in: ["a", "b"] } },
    orderBy: { id: "asc" },
  });
  expect(
    dissolvedFixed.every(
      (row) =>
        row.groupId === null &&
        row.scheduleConfirmed === false &&
        row.roomId === roomId,
    ),
  ).toBe(true);
});
