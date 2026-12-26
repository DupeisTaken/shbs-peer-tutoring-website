import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import * as roomReferences from "~/server/room-references";
import * as transactions from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

let headId: string;
let adminId: string;
let crewId: string;
let otherCrewId: string;
let tutorId: string;
let tuteeId: string;
let termId: string;
let pairingId: string;
let roomAId: string;
let roomBId: string;
const legacyRoomId = "legacy-room-c";

const caller = (id: string, role: Session["role"]) =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: `${role} User` },
      role,
      tutorId: null,
      expires: "2099-01-01",
    },
  });

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((ready) => {
    resolve = ready;
  });
  return { promise, resolve };
}

async function createMultiRoomPatrol() {
  const obs1Time = new Date("2026-09-01T01:15:00Z"); // 09:15 Asia/Shanghai
  const obs2Time = new Date("2026-09-01T01:20:00Z"); // 09:20 Asia/Shanghai
  return db.patrol.create({
    data: {
      crewUserId: crewId,
      termId,
      hours: 0.5,
      creditAwardedAt: obs1Time,
      note: "Initial patrol note",
      createdAt: obs1Time,
      observations: {
        create: [
          {
            roomId: roomAId,
            headcount: "ONE",
            observedAt: obs1Time,
          },
          {
            roomId: roomBId,
            headcount: "TWO",
            observedAt: obs2Time,
          },
        ],
      },
    },
    include: {
      observations: { orderBy: [{ observedAt: "asc" }, { id: "asc" }] },
    },
  });
}

async function patrolSnapshot(patrolId: string) {
  const [patrol, observations, appliedAudits, notifications] = await Promise.all([
    db.patrol.findUniqueOrThrow({ where: { id: patrolId } }),
    db.patrolObservation.findMany({
      where: { patrolId },
      orderBy: [{ observedAt: "asc" }, { id: "asc" }],
    }),
    // Middleware records rejected mutation attempts separately; verify no applied correction audit escaped.
    db.auditLog.count({
      where: {
        operation: "corrections.correctPatrol",
        entity: "Patrol",
        entityId: patrolId,
      },
    }),
    db.notification.count(),
  ]);
  return { patrol, observations, appliedAudits, notifications };
}

beforeEach(async () => {
  await resetTestDatabase(db);
  const now = new Date("2026-09-01T00:00:00Z");
  await db.user.createMany({
    data: [
      {
        id: "cp-head",
        email: "head@example.test",
        name: "Head User",
        role: "HEAD",
        emailVerifiedAt: now,
      },
      {
        id: "cp-admin",
        email: "admin@example.test",
        name: "Admin User",
        role: "ADMIN",
        emailVerifiedAt: now,
      },
      {
        id: "cp-crew",
        email: "crew@example.test",
        name: "Crew Member",
        role: "CREW",
        crewStatus: "ACTIVE",
        emailVerifiedAt: now,
      },
      {
        id: "cp-other-crew",
        email: "other-crew@example.test",
        name: "Other Crew",
        role: "CREW",
        crewStatus: "ACTIVE",
        emailVerifiedAt: now,
      },
    ],
  });
  headId = "cp-head";
  adminId = "cp-admin";
  crewId = "cp-crew";
  otherCrewId = "cp-other-crew";

  await db.room.createMany({
    data: [
      { id: "cp-room-a", name: "Room 101" },
      { id: "cp-room-b", name: "Room 202" },
      { id: legacyRoomId, name: "Room 303 Legacy" },
    ],
  });
  roomAId = "cp-room-a";
  roomBId = "cp-room-b";

  const [term, tutor, tutee] = await Promise.all([
    db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      },
    }),
    db.tutor.create({
      data: { englishName: "Tutor One", status: "ACTIVE" },
    }),
    db.tutee.create({
      data: { englishName: "Tutee One", status: "ACTIVE" },
    }),
  ]);
  termId = term.id;
  tutorId = tutor.id;
  tuteeId = tutee.id;

  const pairing = await db.pairing.create({
    data: {
      tutorId,
      termId,
      subject: "Math",
      scheduleConfirmed: true,
      dayOfWeek: 2,
      startMin: 540,
      endMin: 585,
      tutees: { create: { tuteeId } },
    },
  });
  pairingId = pairing.id;
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#1288 corrections.correctPatrol room uniqueness and existence validation", () => {
  it("rejects duplicate roomId entries within the same patrol without partial writes", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;
    const before = await patrolSnapshot(patrol.id);

    // Colliding both observations onto roomA
    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Duplicate room attempt",
        note: "Should not save",
        observations: [
          {
            id: obs1!.id,
            roomId: roomAId,
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: obs2!.id,
            roomId: roomAId,
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Record each room once per patrol.",
    });

    // Moving obs1 onto obs2's existing roomB while leaving obs2 on roomB
    await expect(
      caller(headId, "HEAD").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Collide with unchanged observation room",
        note: "Should not save",
        observations: [
          {
            id: obs1!.id,
            roomId: roomBId,
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: obs2!.id,
            roomId: roomBId,
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Record each room once per patrol.",
    });

    // Duplicate nonexistent roomId also hits duplicate-room validation first (matching crew.submitPatrol)
    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Duplicate nonexistent room",
        note: "Should not save",
        observations: [
          {
            id: obs1!.id,
            roomId: "nonexistent-room",
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: obs2!.id,
            roomId: "nonexistent-room",
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Record each room once per patrol.",
    });

    expect(await patrolSnapshot(patrol.id)).toEqual(before);
  });

  it("rejects nonexistent, deleted, and blank roomId values with BAD_REQUEST without partial writes", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;

    const deletedRoom = await db.room.create({
      data: { name: "Temporary Room 404" },
    });
    await db.room.delete({ where: { id: deletedRoom.id } });

    const before = await patrolSnapshot(patrol.id);

    for (const badRoomId of ["nonexistent-room-id", deletedRoom.id]) {
      await expect(
        caller(adminId, "ADMIN").corrections.correctPatrol({
          id: patrol.id,
          expectedUpdatedAt: patrol.updatedAt,
          reason: "Reassign to missing room",
          note: "Should not save",
          observations: [
            {
              id: obs1!.id,
              roomId: badRoomId,
              headcount: "ONE",
              observedAt: obs1!.observedAt,
            },
            {
              id: obs2!.id,
              roomId: roomBId,
              headcount: "TWO",
              observedAt: obs2!.observedAt,
            },
          ],
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message:
          "A selected room no longer exists. Refresh the room list and select the room used.",
      });
    }

    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Blank room id",
        note: "Should not save",
        observations: [
          {
            id: obs1!.id,
            roomId: "",
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: obs2!.id,
            roomId: roomBId,
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await patrolSnapshot(patrol.id)).toEqual(before);
  });

  it("rejects partial observation lists, duplicate observation IDs, and foreign observation IDs", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;
    const otherPatrol = await db.patrol.create({
      data: {
        crewUserId: otherCrewId,
        termId,
        hours: 0,
        observations: {
          create: {
            roomId: legacyRoomId,
            headcount: "ZERO",
            observedAt: obs1!.observedAt,
          },
        },
      },
      include: { observations: true },
    });
    const foreignObs = otherPatrol.observations[0]!;
    const before = await patrolSnapshot(patrol.id);

    // Subset omitting obs2
    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Partial observation list",
        note: null,
        observations: [
          {
            id: obs1!.id,
            roomId: roomBId,
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Include each observation exactly once.",
    });

    // Duplicate observation ID
    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Duplicate observation ID",
        note: null,
        observations: [
          {
            id: obs1!.id,
            roomId: roomAId,
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: obs1!.id,
            roomId: roomBId,
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Include each observation exactly once.",
    });

    // Foreign observation ID belonging to another patrol
    await expect(
      caller(adminId, "ADMIN").corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Foreign observation ID",
        note: null,
        observations: [
          {
            id: obs1!.id,
            roomId: roomAId,
            headcount: "ONE",
            observedAt: obs1!.observedAt,
          },
          {
            id: foreignObs.id,
            roomId: legacyRoomId,
            headcount: "TWO",
            observedAt: obs2!.observedAt,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Include each observation exactly once.",
    });

    expect(await patrolSnapshot(patrol.id)).toEqual(before);
  });

  it("allows valid room reassignment including opaque legacy room IDs and reconsiders flags in old and new rooms", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;

    // Create a session in legacyRoomId with 1 student present, and a session in roomAId
    // with 2 students present (currently flagged against obs1's ONE headcount).
    const secondTutee = await db.tutee.create({
      data: { englishName: "Tutee Two", status: "ACTIVE" },
    });
    const sessionInOldRoom = await db.session.create({
      data: {
        pairingId,
        tutorId,
        date: new Date("2026-09-01T00:00:00Z"),
        startMin: 540,
        endMin: 585,
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: roomAId,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 45,
        shFactor: 1,
        shCount: 2,
        tutees: {
          create: [
            { tuteeId, status: "PRESENT" },
            { tuteeId: secondTutee.id, status: "PRESENT" },
          ],
        },
        flags: {
          create: {
            tutorId,
            expected: 2,
            observed: 1,
            state: "PENDING",
          },
        },
      },
    });
    const sessionInNewRoom = await db.session.create({
      data: {
        pairingId,
        tutorId,
        date: new Date("2026-09-01T00:00:00Z"),
        startMin: 540,
        endMin: 585,
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: legacyRoomId,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 45,
        shFactor: 1,
        shCount: 2,
        tutees: {
          create: [
            { tuteeId, status: "PRESENT" },
            { tuteeId: secondTutee.id, status: "PRESENT" },
          ],
        },
      },
    });

    await caller(adminId, "ADMIN").corrections.correctPatrol({
      id: patrol.id,
      expectedUpdatedAt: patrol.updatedAt,
      reason: "Crew actually visited Room 303 Legacy instead of Room 101",
      note: "Updated room assignment",
      observations: [
        {
          id: obs1!.id,
          roomId: legacyRoomId,
          headcount: "ONE",
          observedAt: obs1!.observedAt,
        },
        {
          id: obs2!.id,
          roomId: roomBId,
          headcount: "TWO",
          observedAt: obs2!.observedAt,
        },
      ],
    });

    const updated = await db.patrol.findUniqueOrThrow({
      where: { id: patrol.id },
      include: {
        observations: { orderBy: [{ observedAt: "asc" }, { id: "asc" }] },
      },
    });
    expect(updated.note).toBe("Updated room assignment");
    expect(updated.observations.map((o) => ({ id: o.id, roomId: o.roomId }))).toEqual([
      { id: obs1!.id, roomId: legacyRoomId },
      { id: obs2!.id, roomId: roomBId },
    ]);

    // Old room's discrepancy flag cleared; new room's session now flagged (2 expected vs 1 observed)
    expect(
      await db.sessionFlag.findUnique({
        where: { sessionId: sessionInOldRoom.id },
      }),
    ).toBeNull();
    expect(
      await db.sessionFlag.findUnique({
        where: { sessionId: sessionInNewRoom.id },
      }),
    ).toMatchObject({ expected: 2, observed: 1, state: "PENDING" });

    // Audit log and head notification reflect the room change
    const audit = await db.auditLog.findFirstOrThrow({
      where: { operation: "corrections.correctPatrol", entityId: patrol.id },
    });
    expect(audit.action).toContain("Room 303 Legacy");
    const notice = await db.notification.findFirstOrThrow({
      where: { userId: headId, event: "record_corrected" },
    });
    expect(JSON.stringify(notice.context)).toContain("Room 101 → Room 303 Legacy");
  });

  it("allows swapping two rooms within the same patrol cleanly", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;

    await caller(headId, "HEAD").corrections.correctPatrol({
      id: patrol.id,
      expectedUpdatedAt: patrol.updatedAt,
      reason: "Crew swapped Room 101 and Room 202 entries",
      note: "Swapped rooms",
      observations: [
        {
          id: obs1!.id,
          roomId: roomBId,
          headcount: "ONE",
          observedAt: obs1!.observedAt,
        },
        {
          id: obs2!.id,
          roomId: roomAId,
          headcount: "TWO",
          observedAt: obs2!.observedAt,
        },
      ],
    });

    const updated = await db.patrol.findUniqueOrThrow({
      where: { id: patrol.id },
      include: {
        observations: { orderBy: [{ observedAt: "asc" }, { id: "asc" }] },
      },
    });
    expect(updated.note).toBe("Swapped rooms");
    expect(
      updated.observations.map((o) => ({
        id: o.id,
        roomId: o.roomId,
        headcount: o.headcount,
      })),
    ).toEqual([
      { id: obs1!.id, roomId: roomBId, headcount: "ONE" },
      { id: obs2!.id, roomId: roomAId, headcount: "TWO" },
    ]);

    const notice = await db.notification.findFirstOrThrow({
      where: { userId: headId, event: "record_corrected" },
    });
    const contextText = JSON.stringify(notice.context);
    expect(contextText).toContain("Room 101 → Room 202");
    expect(contextText).toContain("Room 202 → Room 101");
  });

  it("acquires requireExistingRooms after patrol lock in canonical order and serializes against concurrent room deletion", async () => {
    const patrol = await createMultiRoomPatrol();
    const [obs1, obs2] = patrol.observations;
    const roomC = await db.room.create({
      data: { name: "Room 404 Concurrent" },
    });

    const events: string[] = [];
    const realLockEntity = transactions.lockEntity;
    const realRequireExistingRooms = roomReferences.requireExistingRooms;
    const held = signal();
    const release = signal();

    const lockSpy = vi
      .spyOn(transactions, "lockEntity")
      .mockImplementation(async (tx, key) => {
        events.push(`lockEntity:${key}`);
        return realLockEntity(tx, key);
      });
    const roomsSpy = vi
      .spyOn(roomReferences, "requireExistingRooms")
      .mockImplementation(async (tx, roomIds) => {
        events.push(`requireExistingRooms:${roomIds.join(",")}`);
        await realRequireExistingRooms(tx, roomIds);
        held.resolve();
        await release.promise;
      });

    // Pass room IDs while admin.deleteRoom concurrently targets the reassigned CUID room.
    const correction = caller(adminId, "ADMIN").corrections.correctPatrol({
      id: patrol.id,
      expectedUpdatedAt: patrol.updatedAt,
      reason: "Move observation to Room 404 Concurrent under concurrency",
      note: "Locked room test",
      observations: [
        {
          id: obs1!.id,
          roomId: roomC.id,
          headcount: "ONE",
          observedAt: obs1!.observedAt,
        },
        {
          id: obs2!.id,
          roomId: roomBId,
          headcount: "TWO",
          observedAt: obs2!.observedAt,
        },
      ],
    });

    let deleting: Promise<unknown> | undefined;
    try {
      await held.promise;
      deleting = caller(headId, "HEAD").admin.deleteRoom({
        id: roomC.id,
      });
      await vi.waitFor(
        async () => {
          // admin.deleteRoom now acquires identity:username-namespace (advisory)
          // before Room FOR UPDATE (transactionid), so it serializes behind
          // correctPatrol on the namespace fence before reaching the room lock.
          const waiting = await db.$queryRaw<{ count: bigint }[]>`
            SELECT count(*) FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE l.locktype IN ('advisory', 'transactionid')
              AND l.granted = false
              AND a.datname = current_database()
          `;
          expect(Number(waiting[0]?.count)).toBeGreaterThan(0);
        },
        { timeout: 3000, interval: 20 },
      );

      release.resolve();
      await correction;
      // Once correctPatrol commits, PatrolObservation references roomC so deleteRoom cannot remove it.
      await expect(deleting).rejects.toThrow();
    } finally {
      release.resolve();
      await Promise.allSettled([
        correction,
        ...(deleting ? [deleting] : []),
      ]);
      lockSpy.mockRestore();
      roomsSpy.mockRestore();
    }

    // Verify canonical lock ordering: program:period -> username-namespace -> account-profile -> patrol -> requireExistingRooms
    const periodIdx = events.indexOf("lockEntity:program:period");
    const usernameIdx = events.indexOf("lockEntity:identity:username-namespace");
    const ownerIdx = events.indexOf(`lockEntity:account-profile:${crewId}`);
    const patrolIdx = events.indexOf(`lockEntity:patrol:${patrol.id}`);
    const roomsIdx = events.indexOf(
      `requireExistingRooms:${roomC.id},${roomBId}`,
    );

    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(usernameIdx).toBeGreaterThan(periodIdx);
    expect(ownerIdx).toBeGreaterThan(usernameIdx);
    expect(patrolIdx).toBeGreaterThan(ownerIdx);
    expect(roomsIdx).toBeGreaterThan(patrolIdx);

    // Room still exists and observation points to it cleanly
    expect(
      await db.room.findUnique({ where: { id: roomC.id } }),
    ).not.toBeNull();
    expect(
      await db.patrolObservation.findUniqueOrThrow({ where: { id: obs1!.id } }),
    ).toMatchObject({ roomId: roomC.id });
  });
});
