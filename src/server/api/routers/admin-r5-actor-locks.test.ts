import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { executeUndoAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const ADMIN_ID = "c000000000000000000013721";
const HEAD_ID = "c000000000000000000013722";
const TUTEE_USER_ID = "c000000000000000000013723";
const PASSWORD = "Synthetic-r5-actor-lock-1372!";

type RevocationKind = "demoted" | "suspended" | "merged" | "recoveryVoided";

const REVOCATIONS: readonly RevocationKind[] = [
  "demoted",
  "suspended",
  "merged",
  "recoveryVoided",
];

function callerFor(id: string, role: Session["role"] = "ADMIN") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id,
        name: role === "HEAD" ? "Head Actor" : "Admin Actor",
        email: `${id}@example.test`,
      },
      role,
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function runUnderActorRevocationBarrier<T>(args: {
  actorId: string;
  survivorId: string;
  revocation: RevocationKind;
  barrierLock?: "username-namespace" | "program:period";
  invoke: () => Promise<T>;
}) {
  let announce!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  let writerPid!: number;
  const writer = db
    .$transaction(
      async (tx) => {
        const [backend] = await tx.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        writerPid = backend!.pid;
        if (args.barrierLock === "program:period") {
          await lockEntity(tx, "program:period");
        }
        await lockUsernameNamespace(tx);
        announce();
        await gate;
        await tx.user.update({
          where: { id: args.actorId },
          data:
            args.revocation === "demoted"
              ? { role: "COORDINATOR" }
              : args.revocation === "suspended"
                ? { suspendedAt: new Date("2026-06-01T00:00:00Z") }
                : args.revocation === "merged"
                  ? { mergedIntoId: args.survivorId }
                  : { recoveryVoidedAt: new Date("2026-06-01T00:00:00Z") },
        });
      },
      { timeout: 12_000 },
    )
    .then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => {
        announce();
        return { status: "rejected" as const, reason };
      },
    );

  await ready;

  let actionSettled = false;
  const action = args.invoke().then(
    (value) => {
      actionSettled = true;
      return { status: "fulfilled" as const, value };
    },
    (reason: unknown) => {
      actionSettled = true;
      return { status: "rejected" as const, reason };
    },
  );

  let observed = false;
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (actionSettled) break;
      const rows = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS(
          SELECT 1
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND NOT granted
            AND ${writerPid}::int = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
      if (rows[0]?.waiting) {
        observed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release();
  }

  const writerResult = await writer;
  const actionResult = await action;
  return { observed, writerResult, actionResult };
}

async function seedProgramFixtures() {
  const passwordHash = hashPasswordForTest(PASSWORD);
  await db.user.createMany({
    data: [
      {
        id: ADMIN_ID,
        role: "ADMIN",
        name: "Admin Actor",
        email: `${ADMIN_ID}@example.test`,
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        passwordHash,
      },
      {
        id: HEAD_ID,
        role: "HEAD",
        name: "Head Actor",
        email: `${HEAD_ID}@example.test`,
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        passwordHash,
      },
      {
        id: TUTEE_USER_ID,
        role: "STUDENT",
        name: "Student Owner",
        email: `${TUTEE_USER_ID}@example.test`,
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        passwordHash,
      },
    ],
  });

  const [term, group, level, roomA, roomB, slotA, slotB] = await Promise.all([
    db.term.create({
      data: {
        name: "2026-2027 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    }),
    db.courseGroup.create({
      data: { name: "Mathematics" },
    }),
    db.subjectLevel.create({
      data: { name: "Regular", prefix: "", rank: 0 },
    }),
    db.room.create({ data: { name: "Room 101", programOrder: 0 } }),
    db.room.create({ data: { name: "Room 102", programOrder: 1 } }),
    db.timeSlot.create({
      data: { label: "Mon 15:30", dayOfWeek: 1, startMin: 930, endMin: 990 },
    }),
    db.timeSlot.create({
      data: { label: "Tue 15:30", dayOfWeek: 2, startMin: 930, endMin: 990 },
    }),
  ]);

  const subject = await db.subject.create({
    data: {
      name: "Mathematics",
      baseName: "Mathematics",
      groupId: group.id,
      levelId: level.id,
      active: true,
    },
  });

  const [tutor, pendingTutee, activeTutee] = await Promise.all([
    db.tutor.create({
      data: {
        englishName: "Ada Tutor",
        email: "ada.tutor@example.test",
        status: "ACTIVE",
      },
    }),
    db.tutee.create({
      data: {
        englishName: "Grace Pending",
        email: "grace.pending@example.test",
        status: "PENDING",
        firstChoiceId: subject.id,
        intakeTermId: term.id,
      },
    }),
    db.tutee.create({
      data: {
        englishName: "Alan Active",
        email: "alan.active@example.test",
        status: "ACTIVE",
        firstChoiceId: subject.id,
        intakeTermId: term.id,
      },
    }),
  ]);

  await db.user.update({
    where: { id: TUTEE_USER_ID },
    data: { studentId: activeTutee.id },
  });

  await db.tutorQualification.create({
    data: {
      tutorId: tutor.id,
      subjectId: subject.id,
      approvedById: HEAD_ID,
    },
  });

  const pairing = await db.pairing.create({
    data: {
      termId: term.id,
      tutorId: tutor.id,
      timeSlotId: slotA.id,
      roomId: roomA.id,
      roomMode: "FIXED",
      subject: subject.name,
      scheduleConfirmed: true,
      dayOfWeek: slotA.dayOfWeek,
      startMin: slotA.startMin,
      endMin: slotA.endMin,
      tutees: { create: [{ tuteeId: activeTutee.id }] },
    },
  });

  const blackout = await db.roomUnavailability.create({
    data: {
      roomId: roomA.id,
      dayOfWeek: 3,
      startMin: 600,
      endMin: 660,
      reason: "Faculty meeting",
    },
  });

  return {
    term,
    group,
    level,
    subject,
    roomA,
    roomB,
    slotA,
    slotB,
    tutor,
    pendingTutee,
    activeTutee,
    pairing,
    blackout,
  };
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
}, 10_000);

describe("#1372 admin.undoAudit, assignTuteeToTutor, assignSignup actor lock verification", () => {
  it.each(REVOCATIONS)(
    "rejects admin.undoAudit (subject.restore) with FORBIDDEN when actor is %s while waiting on username-namespace",
    async (revocation) => {
      const fx = await seedProgramFixtures();
      const restoredSubjectId = "c000000000000000000099901";
      const audit = await db.auditLog.create({
        data: {
          userId: HEAD_ID,
          userName: "Head Actor",
          entity: "Subject",
          entityId: restoredSubjectId,
          operation: "admin.deleteSubject",
          action: "Deleted subject",
          undoData: {
            kind: "subject.restore",
            payload: {
              id: restoredSubjectId,
              name: "Restored Physics",
              baseName: "Restored Physics",
              groupId: fx.group.id,
              levelId: fx.level.id,
              active: true,
            },
          },
        },
      });

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock: "username-namespace",
          invoke: () =>
            executeUndoAudit(db, audit.id, {
              id: ADMIN_ID,
              name: "Admin Actor",
              role: "ADMIN",
            }),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        await db.subject.findUnique({ where: { id: restoredSubjectId } }),
      ).toBeNull();
      expect(
        await db.auditLog.findUniqueOrThrow({ where: { id: audit.id } }),
      ).toMatchObject({ undone: false, undoneAt: null });
    },
    15_000,
  );

  it.each(["demoted", "suspended", "recoveryVoided"] as const)(
    "rejects admin.undoAudit (announcement.restore) with FORBIDDEN when actor is %s while waiting on username-namespace",
    async (revocation) => {
      await seedProgramFixtures();
      const restoredAnnId = "c000000000000000000099902";
      const audit = await db.auditLog.create({
        data: {
          userId: HEAD_ID,
          userName: "Head Actor",
          entity: "Announcement",
          entityId: restoredAnnId,
          operation: "admin.deleteAnnouncement",
          action: "Deleted announcement",
          undoData: {
            kind: "announcement.restore",
            payload: {
              id: restoredAnnId,
              title: "Restored Notice",
              body: "Important update",
              pinned: false,
              active: true,
              createdById: HEAD_ID,
              audienceRestricted: false,
              recipientTutorIds: [],
              acks: [],
            },
          },
        },
      });

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock: "username-namespace",
          invoke: () =>
            executeUndoAudit(db, audit.id, {
              id: ADMIN_ID,
              name: "Admin Actor",
              role: "ADMIN",
            }),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        await db.announcement.findUnique({ where: { id: restoredAnnId } }),
      ).toBeNull();
      expect(
        await db.auditLog.findUniqueOrThrow({ where: { id: audit.id } }),
      ).toMatchObject({ undone: false, undoneAt: null });
    },
    15_000,
  );

  it("rejects admin.undoAudit (card.review, application.status, tutee.status) on concurrent actor revocation and allows overlapping actor=owner without self-upgrade deadlock", async () => {
    const fx = await seedProgramFixtures();

    // 1. card.review rejected when actor is suspended during lock wait
    const card = await db.disciplinaryCard.create({
      data: {
        tuteeId: fx.activeTutee.id,
        color: "YELLOW",
        reason: "Late arrival",
        reviewStatus: "VALID",
        reviewedById: HEAD_ID,
        reviewedAt: new Date("2026-03-01T00:00:00Z"),
      },
    });
    const cardAudit = await db.auditLog.create({
      data: {
        userId: HEAD_ID,
        userName: "Head Actor",
        entity: "DisciplinaryCard",
        entityId: card.id,
        operation: "admin.reviewCard",
        action: "Reviewed card",
        undoData: {
          kind: "card.review",
          payload: {
            id: card.id,
            reviewStatus: "PENDING",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            expectedUpdatedAt: card.updatedAt.toISOString(),
          },
        },
      },
    });

    const cardRace = await runUnderActorRevocationBarrier({
      actorId: ADMIN_ID,
      survivorId: HEAD_ID,
      revocation: "suspended",
      barrierLock: "program:period",
      invoke: () =>
        executeUndoAudit(db, cardAudit.id, {
          id: ADMIN_ID,
          name: "Admin Actor",
          role: "ADMIN",
        }),
    });
    expect(cardRace.writerResult).toMatchObject({ status: "fulfilled" });
    expect(cardRace.observed).toBe(true);
    expect(cardRace.actionResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
    expect(
      (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card.id } }))
        .reviewStatus,
    ).toBe("VALID");
    expect(
      (await db.auditLog.findUniqueOrThrow({ where: { id: cardAudit.id } }))
        .undone,
    ).toBe(false);

    // Restore ADMIN_ID and link activeTutee directly to HEAD_ID to verify overlapping actor === owner
    // succeeds cleanly in real PostgreSQL (no FOR SHARE -> FOR UPDATE self-upgrade).
    await db.user.update({
      where: { id: TUTEE_USER_ID },
      data: { studentId: null },
    });
    await db.user.update({
      where: { id: HEAD_ID },
      data: { studentId: fx.activeTutee.id },
    });
    const overlapUndone = await executeUndoAudit(db, cardAudit.id, {
      id: HEAD_ID,
      name: "Head Actor",
      role: "HEAD",
    });
    expect(overlapUndone.undone).toBe(true);
    expect(
      (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: card.id } }))
        .reviewStatus,
    ).toBe("PENDING");

    // 2. application.status rejected when actor is merged during lock wait
    await db.user.update({
      where: { id: ADMIN_ID },
      data: { suspendedAt: null },
    });
    const app = await db.tutorApplication.create({
      data: {
        name: "Applicant One",
        email: "applicant1@example.test",
        type: "INITIAL",
        status: "REJECTED",
      },
    });
    const appAudit = await db.auditLog.create({
      data: {
        userId: HEAD_ID,
        userName: "Head Actor",
        entity: "TutorApplication",
        entityId: app.id,
        operation: "admin.setApplicationStatus",
        action: "Rejected application",
        undoData: {
          kind: "application.status",
          payload: {
            id: app.id,
            status: "PENDING",
            expectedUpdatedAt: app.updatedAt.toISOString(),
          },
        },
      },
    });
    const appRace = await runUnderActorRevocationBarrier({
      actorId: ADMIN_ID,
      survivorId: HEAD_ID,
      revocation: "merged",
      barrierLock: "program:period",
      invoke: () =>
        executeUndoAudit(db, appAudit.id, {
          id: ADMIN_ID,
          name: "Admin Actor",
          role: "ADMIN",
        }),
    });
    expect(appRace.writerResult).toMatchObject({ status: "fulfilled" });
    expect(appRace.observed).toBe(true);
    expect(appRace.actionResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id: app.id } }))
        .status,
    ).toBe("REJECTED");

    // 3. tutee.status rejected when actor is demoted during lock wait
    const freshAdminId = "c000000000000000000013729";
    await db.user.create({
      data: {
        id: freshAdminId,
        role: "ADMIN",
        name: "Admin Actor 2",
        email: `${freshAdminId}@example.test`,
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        passwordHash: hashPasswordForTest(PASSWORD),
      },
    });
    const tuteeAudit = await db.auditLog.create({
      data: {
        userId: HEAD_ID,
        userName: "Head Actor",
        entity: "Tutee",
        entityId: fx.activeTutee.id,
        operation: "admin.setTuteeStatus",
        action: "Activated tutee",
        undoData: {
          kind: "tutee.status",
          payload: {
            id: fx.activeTutee.id,
            status: "INACTIVE",
            expectedUpdatedAt: fx.activeTutee.updatedAt.toISOString(),
          },
        },
      },
    });
    const tuteeRace = await runUnderActorRevocationBarrier({
      actorId: freshAdminId,
      survivorId: HEAD_ID,
      revocation: "demoted",
      barrierLock: "program:period",
      invoke: () =>
        executeUndoAudit(db, tuteeAudit.id, {
          id: freshAdminId,
          name: "Admin Actor 2",
          role: "ADMIN",
        }),
    });
    expect(tuteeRace.writerResult).toMatchObject({ status: "fulfilled" });
    expect(tuteeRace.observed).toBe(true);
    expect(tuteeRace.actionResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
    expect(
      (
        await db.tutee.findUniqueOrThrow({
          where: { id: fx.activeTutee.id },
        })
      ).status,
    ).toBe("ACTIVE");
  }, 40_000);

  it.each(REVOCATIONS)(
    "rejects admin.assignTuteeToTutor with FORBIDDEN (ReadCommitted) and CONFLICT (Serializable SSI) when actor is %s during lock wait",
    async (revocation) => {
      const fx = await seedProgramFixtures();
      const beforePairings = await db.pairing.count();

      // 1. Inside a ReadCommitted transaction scope (e.g. composed tx), post-lock
      // activeManagementActor rejects the revoked actor directly with FORBIDDEN.
      const readCommitted = await runUnderActorRevocationBarrier({
        actorId: ADMIN_ID,
        survivorId: HEAD_ID,
        revocation,
        barrierLock: "program:period",
        invoke: () =>
          db.$transaction(
            (tx) =>
              databaseScope.run(tx, () =>
                callerFor(ADMIN_ID).admin.assignTuteeToTutor({
                  tuteeId: fx.pendingTutee.id,
                  tutorId: fx.tutor.id,
                  termId: fx.term.id,
                  subject: fx.subject.name,
                  expectedUpdatedAt: fx.pendingTutee.updatedAt,
                }),
              ),
            { timeout: 12_000 },
          ),
      });

      expect(readCommitted.writerResult).toMatchObject({ status: "fulfilled" });
      expect(readCommitted.observed).toBe(true);
      expect(readCommitted.actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(await db.pairing.count()).toBe(beforePairings);
      expect(
        (
          await db.tutee.findUniqueOrThrow({
            where: { id: fx.pendingTutee.id },
          })
        ).status,
      ).toBe("PENDING");

      // Use a fresh active Admin account (retired/voided users are immutable by DB trigger)
      // to verify direct Serializable runAuditedMutation also rejects cleanly.
      const serialAdminId = "c000000000000000000013728";
      await db.user.create({
        data: {
          id: serialAdminId,
          role: "ADMIN",
          name: "Admin Serial Actor",
          email: `${serialAdminId}@example.test`,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          passwordHash: hashPasswordForTest(PASSWORD),
        },
      });
      const serializable = await runUnderActorRevocationBarrier({
        actorId: serialAdminId,
        survivorId: HEAD_ID,
        revocation,
        barrierLock: "program:period",
        invoke: () =>
          callerFor(serialAdminId).admin.assignTuteeToTutor({
            tuteeId: fx.pendingTutee.id,
            tutorId: fx.tutor.id,
            termId: fx.term.id,
            subject: fx.subject.name,
            expectedUpdatedAt: fx.pendingTutee.updatedAt,
          }),
      });

      expect(serializable.writerResult).toMatchObject({ status: "fulfilled" });
      expect(serializable.observed).toBe(true);
      const expectedSerialCode =
        revocation === "merged" || revocation === "recoveryVoided"
          ? "UNAUTHORIZED"
          : "FORBIDDEN";
      expect(serializable.actionResult).toMatchObject({
        status: "rejected",
        reason: { code: expectedSerialCode },
      });
      expect(await db.pairing.count()).toBe(beforePairings);
      expect(
        (
          await db.tutee.findUniqueOrThrow({
            where: { id: fx.pendingTutee.id },
          })
        ).status,
      ).toBe("PENDING");
    },
    30_000,
  );

  it.each(REVOCATIONS)(
    "rejects admin.assignSignup with FORBIDDEN when actor is %s during lock wait",
    async (revocation) => {
      const fx = await seedProgramFixtures();
      const beforePairings = await db.pairing.count();

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock: "program:period",
          invoke: () =>
            callerFor(ADMIN_ID).admin.assignSignup({
              tuteeId: fx.pendingTutee.id,
              expectedUpdatedAt: fx.pendingTutee.updatedAt,
              assignments: [
                {
                  subject: fx.subject.name,
                  subjectId: fx.subject.id,
                  tutorId: fx.tutor.id,
                },
              ],
            }),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(await db.pairing.count()).toBe(beforePairings);
      expect(
        (
          await db.tutee.findUniqueOrThrow({
            where: { id: fx.pendingTutee.id },
          })
        ).status,
      ).toBe("PENDING");
    },
    15_000,
  );
});

describe("#1395 admin.deletePairing and all 11 room/availability/blackout actor lock verification", () => {
  it.each(REVOCATIONS)(
    "rejects admin.deletePairing with FORBIDDEN when actor is %s during lock wait",
    async (revocation) => {
      const fx = await seedProgramFixtures();

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock: "program:period",
          invoke: () =>
            callerFor(ADMIN_ID).admin.deletePairing({ id: fx.pairing.id }),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      expect(
        await db.pairing.findUnique({ where: { id: fx.pairing.id } }),
      ).not.toBeNull();
    },
    15_000,
  );

  it.each([
    {
      name: "admin.createRoom",
      revocation: "demoted" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) => {
        void fx;
        return callerFor(ADMIN_ID).admin.createRoom({ name: "Room 999" });
      },
      verifyUnchanged: async () => {
        expect(
          await db.room.findFirst({ where: { name: "Room 999" } }),
        ).toBeNull();
      },
    },
    {
      name: "admin.reorderRooms",
      revocation: "suspended" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.reorderRooms({
          ids: [fx.roomB.id, fx.roomA.id],
          expectedIds: [fx.roomA.id, fx.roomB.id],
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (await db.room.findUniqueOrThrow({ where: { id: fx.roomA.id } }))
            .programOrder,
        ).toBe(0);
      },
    },
    {
      name: "admin.updateRoom",
      revocation: "merged" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.updateRoom({
          id: fx.roomB.id,
          name: "Renamed 102",
          expectedName: "Room 102",
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (await db.room.findUniqueOrThrow({ where: { id: fx.roomB.id } }))
            .name,
        ).toBe("Room 102");
      },
    },
    {
      name: "admin.deleteRoom",
      revocation: "recoveryVoided" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.deleteRoom({ id: fx.roomB.id }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.room.findUnique({ where: { id: fx.roomB.id } }),
        ).not.toBeNull();
      },
    },
    {
      name: "admin.updateRoomAvailability",
      revocation: "demoted" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.updateRoomAvailability({
          roomId: fx.roomB.id,
          restrictToAllowedSlots: true,
          allowedSlotIds: [fx.slotA.id],
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (await db.room.findUniqueOrThrow({ where: { id: fx.roomB.id } }))
            .restrictToAllowedSlots,
        ).toBe(false);
        expect(
          await db.roomAllowedSlot.count({ where: { roomId: fx.roomB.id } }),
        ).toBe(0);
      },
    },
    {
      name: "admin.createRoomUnavailability",
      revocation: "suspended" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.createRoomUnavailability({
          roomId: fx.roomB.id,
          dayOfWeek: 4,
          startMin: 600,
          endMin: 660,
          reason: "Exam",
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.roomUnavailability.count({ where: { roomId: fx.roomB.id } }),
        ).toBe(0);
      },
    },
    {
      name: "admin.updateRoomUnavailability",
      revocation: "merged" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.updateRoomUnavailability({
          id: fx.blackout.id,
          dayOfWeek: 4,
          startMin: 700,
          endMin: 760,
          reason: "Updated meeting",
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (
            await db.roomUnavailability.findUniqueOrThrow({
              where: { id: fx.blackout.id },
            })
          ).reason,
        ).toBe("Faculty meeting");
      },
    },
    {
      name: "admin.deleteRoomUnavailability",
      revocation: "recoveryVoided" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.deleteRoomUnavailability({
          id: fx.blackout.id,
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.roomUnavailability.findUnique({
            where: { id: fx.blackout.id },
          }),
        ).not.toBeNull();
      },
    },
    {
      name: "admin.batchCreateRoomUnavailabilities",
      revocation: "demoted" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.batchCreateRoomUnavailabilities({
          roomIds: [fx.roomB.id],
          daysOfWeek: [4, 5],
          startMin: 600,
          endMin: 660,
          reason: "Batch blackout",
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.roomUnavailability.count({ where: { roomId: fx.roomB.id } }),
        ).toBe(0);
      },
    },
    {
      name: "admin.batchUpdateRoomUnavailabilities",
      revocation: "suspended" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.batchUpdateRoomUnavailabilities({
          ids: [fx.blackout.id],
          roomIds: [fx.roomB.id],
          daysOfWeek: [5],
          startMin: 600,
          endMin: 660,
          reason: "Moved blackout",
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.roomUnavailability.findUnique({
            where: { id: fx.blackout.id },
          }),
        ).not.toBeNull();
        expect(
          await db.roomUnavailability.count({ where: { roomId: fx.roomB.id } }),
        ).toBe(0);
      },
    },
    {
      name: "admin.batchDeleteRoomUnavailabilities",
      revocation: "recoveryVoided" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.batchDeleteRoomUnavailabilities({
          ids: [fx.blackout.id],
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.roomUnavailability.findUnique({
            where: { id: fx.blackout.id },
          }),
        ).not.toBeNull();
      },
    },
  ])(
    "rejects $name with FORBIDDEN when actor is $revocation while waiting on username-namespace",
    async ({ revocation, run, verifyUnchanged }) => {
      const fx = await seedProgramFixtures();

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier<unknown>({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock: "username-namespace",
          invoke: () => run(fx),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });
      await verifyUnchanged(fx);
    },
    15_000,
  );
});

describe("#1405 admin.createPairing, updatePairing, createTimeSlot, updateTimeSlot, deleteTimeSlot actor lock verification", () => {
  it.each([
    {
      name: "admin.createPairing",
      revocation: "demoted" as const,
      barrierLock: "program:period" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.createPairing({
          tutorId: fx.tutor.id,
          timeSlotId: fx.slotB.id,
          roomId: fx.roomB.id,
          roomMode: "FIXED",
          subject: fx.subject.name,
          subjectId: fx.subject.id,
          tuteeIds: [fx.pendingTutee.id],
        }),
      verifyUnchanged: async () => {
        expect(await db.pairing.count()).toBe(1);
      },
    },
    {
      name: "admin.updatePairing",
      revocation: "suspended" as const,
      barrierLock: "program:period" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.updatePairing({
          id: fx.pairing.id,
          tutorId: fx.tutor.id,
          timeSlotId: fx.slotB.id,
          roomId: fx.roomB.id,
          roomMode: "FIXED",
          subject: fx.subject.name,
          subjectId: fx.subject.id,
          tuteeIds: [fx.activeTutee.id],
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (await db.pairing.findUniqueOrThrow({ where: { id: fx.pairing.id } }))
            .timeSlotId,
        ).toBe(fx.slotA.id);
      },
    },
    {
      name: "admin.createTimeSlot",
      revocation: "merged" as const,
      barrierLock: "username-namespace" as const,
      run: async () =>
        callerFor(ADMIN_ID).admin.createTimeSlot({
          label: "Wed 15:30",
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
        }),
      verifyUnchanged: async () => {
        expect(
          await db.timeSlot.findFirst({ where: { label: "Wed 15:30" } }),
        ).toBeNull();
      },
    },
    {
      name: "admin.updateTimeSlot",
      revocation: "recoveryVoided" as const,
      barrierLock: "program:period" as const,
      expectedCode: "CONFLICT" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.updateTimeSlot({
          id: fx.slotB.id,
          label: "Tue 16:00",
          dayOfWeek: 2,
          startMin: 960,
          endMin: 1020,
          active: true,
        }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          (await db.timeSlot.findUniqueOrThrow({ where: { id: fx.slotB.id } }))
            .label,
        ).toBe("Tue 15:30");
      },
    },
    {
      name: "admin.deleteTimeSlot",
      revocation: "demoted" as const,
      barrierLock: "program:period" as const,
      run: async (fx: Awaited<ReturnType<typeof seedProgramFixtures>>) =>
        callerFor(ADMIN_ID).admin.deleteTimeSlot({ id: fx.slotB.id }),
      verifyUnchanged: async (
        fx: Awaited<ReturnType<typeof seedProgramFixtures>>,
      ) => {
        expect(
          await db.timeSlot.findUnique({ where: { id: fx.slotB.id } }),
        ).not.toBeNull();
      },
    },
  ])(
    "rejects $name when actor is $revocation during lock wait",
    async ({ revocation, barrierLock, run, verifyUnchanged, ...rest }) => {
      const fx = await seedProgramFixtures();
      const expectedCode =
        "expectedCode" in rest ? rest.expectedCode : ("FORBIDDEN" as const);

      const { observed, writerResult, actionResult } =
        await runUnderActorRevocationBarrier<unknown>({
          actorId: ADMIN_ID,
          survivorId: HEAD_ID,
          revocation,
          barrierLock,
          invoke: () => run(fx),
        });

      expect(writerResult).toMatchObject({ status: "fulfilled" });
      expect(observed).toBe(true);
      expect(actionResult).toMatchObject({
        status: "rejected",
        reason: { code: expectedCode },
      });
      await verifyUnchanged(fx);
    },
    15_000,
  );
});
