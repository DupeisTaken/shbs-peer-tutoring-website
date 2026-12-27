import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "../root";
import { lockUsernameNamespace } from "~/server/auth/username";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const ADMIN_ID = "c000000000000000000r50001";
const HEAD_ID = "c000000000000000000r50002";
const COORD_ID = "c000000000000000000r50003";
const PROMOTED_USER_ID = "c000000000000000000r50004";
const TEST_PASSWORD = "Synthetic-r5-domain-lock-pw-2026!";

function makeCaller(
  userId: string,
  role: "ADMIN" | "HEAD" | "COORDINATOR" = "ADMIN",
  name = "R5 Actor",
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId, name, email: `${userId}@example.test` },
      role,
      tutorId: null,
      historyAccessRevision: 0,
      expires: "2099-01-01",
    },
  });
}

/**
 * Deterministic advisory-lock barrier helper:
 * 1. Starts a holder transaction that acquires `acquireLock(tx)`.
 * 2. Invokes `runContender()` while the holder holds the lock.
 * 3. Polls `pg_locks` until an ungranted advisory lock wait is observed (proving
 *    the contender truly blocked on the held lock rather than racing past it).
 * 4. Runs `beforeRelease(tx)` inside the holder transaction (e.g. revoking the actor
 *    or publishing a session plan) and releases the lock.
 */
async function runBehindLockBarrier<T>(options: {
  acquireLock: (
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
  ) => Promise<void>;
  beforeRelease?: (
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
  ) => Promise<void>;
  runContender: () => Promise<T>;
}): Promise<{
  observedWait: boolean;
  holderResult:
    | { status: "fulfilled" }
    | { status: "rejected"; reason: unknown };
  contenderResult:
    | { status: "fulfilled"; value: T }
    | { status: "rejected"; reason: unknown };
}> {
  let announceReady!: () => void;
  let releaseHolder!: () => void;
  const holderReady = new Promise<void>((resolve) => {
    announceReady = resolve;
  });
  const holderGate = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });

  let holderPid!: number;
  const holderPromise = db
    .$transaction(
      async (tx) => {
        const [backend] = await tx.$queryRaw<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        holderPid = backend!.pid;
        await options.acquireLock(tx);
        announceReady();
        await holderGate;
        if (options.beforeRelease) {
          await options.beforeRelease(tx);
        }
      },
      { timeout: 12_000 },
    )
    .then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => {
        announceReady();
        return { status: "rejected" as const, reason };
      },
    );

  await holderReady;

  let contenderSettled = false;
  const contenderPromise = options.runContender().then(
    (value) => {
      contenderSettled = true;
      return { status: "fulfilled" as const, value };
    },
    (reason: unknown) => {
      contenderSettled = true;
      return { status: "rejected" as const, reason };
    },
  );

  let observedWait = false;
  try {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (contenderSettled) break;
      const rows = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS(
          SELECT 1
          FROM pg_locks
          WHERE locktype = 'advisory'
            AND NOT granted
            AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `;
      if (rows[0]?.waiting) {
        observedWait = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  } finally {
    releaseHolder();
  }

  const [holderResult, contenderResult] = await Promise.all([
    holderPromise,
    contenderPromise,
  ]);
  return { observedWait, holderResult, contenderResult };
}

async function seedBaseProgram() {
  const passwordHash = hashPasswordForTest(TEST_PASSWORD);
  await db.user.createMany({
    data: [
      {
        id: ADMIN_ID,
        role: "ADMIN",
        name: "R5 Admin",
        username: "r5admin",
        email: "r5-admin@example.test",
        emailVerifiedAt: new Date(),
        passwordHash,
      },
      {
        id: HEAD_ID,
        role: "HEAD",
        name: "R5 Head",
        username: "r5head",
        email: "r5-head@example.test",
        emailVerifiedAt: new Date(),
        passwordHash,
      },
      {
        id: COORD_ID,
        role: "COORDINATOR",
        name: "R5 Coordinator",
        username: "r5coord",
        email: "r5-coord@example.test",
        emailVerifiedAt: new Date(),
        passwordHash,
      },
    ],
  });

  const activeTerm = await db.term.create({
    data: {
      name: "2026-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const historicalTerm = await db.term.create({
    data: {
      name: "2025-26 Q4",
      schoolYear: "25-26",
      quarter: "Q4",
      active: false,
    },
  });
  const room = await db.room.create({
    data: { name: "Room 301", programOrder: 0 },
  });
  const slot = await db.timeSlot.create({
    data: {
      label: "Mon 15:30-16:30",
      dayOfWeek: 1,
      startMin: 15 * 60 + 30,
      endMin: 16 * 60 + 30,
      active: true,
    },
  });
  const tutor = await db.tutor.create({
    data: { englishName: "Base Active Tutor", status: "ACTIVE" },
  });

  return { activeTerm, historicalTerm, room, slot, tutor };
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
});

// ============================================================================
// #1383 — admin.deleteTutee canonical locks & provenance guards
// ============================================================================
describe("#1383 admin.deleteTutee canonical locks & provenance guards", () => {
  it("blocks deleting a tutee with a superseded pairing and preserves its PairingTutee row", async () => {
    const { activeTerm, room, slot, tutor } = await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Superseded Learner", status: "ACTIVE" },
    });
    const sourcePairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        roomId: room.id,
        roomMode: "FIXED",
        timeSlotId: slot.id,
        subject: "Calculus",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });
    const targetPairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Calculus",
        scheduleConfirmed: false,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
      },
    });
    await db.pairingExecutionSuccessor.create({
      data: {
        sourcePairingId: sourcePairing.id,
        targetPairingId: targetPairing.id,
        receiptId: "receipt-superseded-1",
        effectiveAt: new Date("2026-09-10T00:00:00Z"),
      },
    });

    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tutee.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(
      await db.tutee.findUnique({ where: { id: tutee.id } }),
    ).not.toBeNull();
    expect(
      await db.pairingTutee.count({
        where: { pairingId: sourcePairing.id, tuteeId: tutee.id },
      }),
    ).toBe(1);
    expect(
      (await db.pairing.findUniqueOrThrow({ where: { id: sourcePairing.id } }))
        .roomId,
    ).toBe(room.id);
  });

  it("blocks deleting a tutee with an inactive-term historical pairing and preserves its PairingTutee row", async () => {
    const { historicalTerm, slot, tutor } = await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Historical Learner", status: "INACTIVE" },
    });
    const oldPairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: historicalTerm.id,
        subject: "Physics",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });

    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tutee.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(
      await db.tutee.findUnique({ where: { id: tutee.id } }),
    ).not.toBeNull();
    expect(
      await db.pairingTutee.count({
        where: { pairingId: oldPairing.id, tuteeId: tutee.id },
      }),
    ).toBe(1);
  });

  it.each(["source", "target"] as const)(
    "blocks deleting a tutee referenced by ParticipantConsolidation as %sId",
    async (side) => {
      await seedBaseProgram();
      const tuteeA = await db.tutee.create({
        data: { englishName: "Consolidated Source", status: "INACTIVE" },
      });
      const tuteeB = await db.tutee.create({
        data: { englishName: "Consolidated Target", status: "ACTIVE" },
      });
      await db.participantConsolidation.create({
        data: {
          kind: "TUTEE",
          sourceId: tuteeA.id,
          targetId: tuteeB.id,
          active: false, // Even historical/inactive consolidation provenance must be preserved.
          receiptId: "receipt-consolidation-1",
          effectiveAt: new Date("2026-09-10T00:00:00Z"),
        },
      });

      const targetDeleteId = side === "source" ? tuteeA.id : tuteeB.id;
      await expect(
        makeCaller(ADMIN_ID).admin.deleteTutee({ id: targetDeleteId }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

      expect(
        await db.tutee.findUnique({ where: { id: targetDeleteId } }),
      ).not.toBeNull();
    },
  );

  it.each(["tuteeId", "sourceTuteeId"] as const)(
    "blocks deleting a tutee with an active StudentRequestExecutionAssignment (%s)",
    async (column) => {
      const { activeTerm, slot, tutor } = await seedBaseProgram();
      const targetTutee = await db.tutee.create({
        data: { englishName: "Execution Target", status: "ACTIVE" },
      });
      const otherTutee = await db.tutee.create({
        data: { englishName: "Execution Sibling", status: "ACTIVE" },
      });
      const pairing = await db.pairing.create({
        data: {
          tutorId: tutor.id,
          termId: activeTerm.id,
          subject: "Chemistry",
          scheduleConfirmed: false,
          dayOfWeek: slot.dayOfWeek,
          startMin: slot.startMin,
          endMin: slot.endMin,
        },
      });
      await db.studentRequestExecutionAssignment.create({
        data: {
          surveyId: "survey-exec-1",
          pairingId: pairing.id,
          tuteeId: column === "tuteeId" ? targetTutee.id : otherTutee.id,
          sourceTuteeId:
            column === "sourceTuteeId" ? targetTutee.id : otherTutee.id,
          releasedAt: null,
        },
      });

      await expect(
        makeCaller(ADMIN_ID).admin.deleteTutee({ id: targetTutee.id }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      expect(
        await db.tutee.findUnique({ where: { id: targetTutee.id } }),
      ).not.toBeNull();
    },
  );

  it("blocks deleting a tutee with a released StudentRequestExecutionAssignment tombstone", async () => {
    const { activeTerm, slot, tutor } = await seedBaseProgram();
    const targetTutee = await db.tutee.create({
      data: { englishName: "Tombstone Tutee", status: "INACTIVE" },
    });
    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        subject: "Chemistry",
        scheduleConfirmed: false,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
      },
    });
    await db.studentRequestExecutionAssignment.create({
      data: {
        surveyId: "survey-exec-tombstone-1",
        pairingId: pairing.id,
        tuteeId: targetTutee.id,
        sourceTuteeId: targetTutee.id,
        releasedAt: new Date("2026-09-12T00:00:00Z"),
      },
    });

    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: targetTutee.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.tutee.findUnique({ where: { id: targetTutee.id } }),
    ).not.toBeNull();
  });

  it.each(["tuteeId", "sourceTuteeId"] as const)(
    "blocks deleting a tutee referenced by StudentContinuationAssignment (%s)",
    async (column) => {
      const { activeTerm } = await seedBaseProgram();
      const targetTutee = await db.tutee.create({
        data: { englishName: "Continuation Tutee", status: "INACTIVE" },
      });
      const otherTutee = await db.tutee.create({
        data: { englishName: "Continuation Sibling", status: "ACTIVE" },
      });
      await db.studentContinuationAssignment.create({
        data: {
          surveyId: `survey-cont-${column}`,
          sourcePairingId: `src-pairing-${column}`,
          sourceTuteeId:
            column === "sourceTuteeId" ? targetTutee.id : otherTutee.id,
          targetTermId: activeTerm.id,
          tuteeId: column === "tuteeId" ? targetTutee.id : otherTutee.id,
          status: "UNASSIGNED",
          snapshot: {
            tutorId: "t-1",
            subject: "Calculus",
            dayOfWeek: 1,
            startMin: 930,
            endMin: 990,
          },
        },
      });

      await expect(
        makeCaller(ADMIN_ID).admin.deleteTutee({ id: targetTutee.id }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect(
        await db.tutee.findUnique({ where: { id: targetTutee.id } }),
      ).not.toBeNull();
    },
  );

  it("blocks deleting a tutee with HistoricalAcademicRecord cleanly with PRECONDITION_FAILED", async () => {
    await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Academic History Learner", status: "INACTIVE" },
    });
    await db.historicalAcademicRecord.create({
      data: {
        id: "hist-acad-tutee-1",
        tuteeId: tutee.id,
        rawGrade: "10",
        schoolYear: "25-26",
        source: "LEGACY",
      },
    });

    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tutee.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(
      await db.tutee.findUnique({ where: { id: tutee.id } }),
    ).not.toBeNull();
  });

  it("blocks deleting a tutee referenced by SessionParticipantExecution, SessionPlanContinuationMember, or SessionTuteeExcuse", async () => {
    const { activeTerm, slot, tutor } = await seedBaseProgram();
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: "gen-key-1383-guards",
        tutorId: tutor.id,
        termId: activeTerm.id,
        originalDate: "2026-09-21",
        timeZone: "Asia/Shanghai",
        sourceFingerprint: "fp-1383",
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: "2026-09-21",
        startMin: slot.startMin,
        endMin: slot.startMin + 45,
        startsAt: new Date("2026-09-21T07:30:00Z"),
        endsAt: new Date("2026-09-21T08:15:00Z"),
      },
    });

    // 1. SessionParticipantExecution
    const tuteeExec = await db.tutee.create({
      data: { englishName: "Plan Execution Tutee", status: "ACTIVE" },
    });
    await db.sessionParticipantExecution.create({
      data: {
        participantId: "part-exec-1",
        tuteeId: tuteeExec.id,
        receiptId: "receipt-part-exec-1",
      },
    });
    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tuteeExec.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 2. SessionPlanContinuationMember (via sourceTuteeId)
    const tuteeCont = await db.tutee.create({
      data: { englishName: "Plan Continuation Tutee", status: "ACTIVE" },
    });
    await db.sessionPlanContinuationMember.create({
      data: {
        planId: plan.id,
        pairingId: "pairing-cont-1",
        tuteeId: "other-canonical-tutee",
        sourceTuteeId: tuteeCont.id,
        joinedAt: new Date("2026-09-20T00:00:00Z"),
        releasedAt: new Date("2026-09-20T01:00:00Z"),
      },
    });
    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tuteeCont.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 3. SessionTuteeExcuse
    const tuteeExcuse = await db.tutee.create({
      data: { englishName: "Self Excuse Tutee", status: "ACTIVE" },
    });
    await db.sessionTuteeExcuse.create({
      data: {
        cohortId: cohort.id,
        tuteeId: tuteeExcuse.id,
        submittedById: ADMIN_ID,
        status: "EXCUSED",
        reason: "Medical appointment",
      },
    });
    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tuteeExcuse.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // 4. SessionPlanningSuggestion
    const tuteeSuggestion = await db.tutee.create({
      data: { englishName: "Suggestion Tutee", status: "ACTIVE" },
    });
    await db.sessionPlanningSuggestion.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: tuteeSuggestion.id,
        actorUserId: ADMIN_ID,
        sourceVersion: 1,
        date: "2026-09-21",
        startMin: slot.startMin,
      },
    });
    await expect(
      makeCaller(ADMIN_ID).admin.deleteTutee({ id: tuteeSuggestion.id }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("serializes admin.deleteTutee behind concurrent session-plan publication (lockSessionPlanning)", async () => {
    const { activeTerm, tutor } = await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Concurrent Publish Learner", status: "ACTIVE" },
    });

    const { observedWait, holderResult, contenderResult } =
      await runBehindLockBarrier({
        acquireLock: async (tx) => {
          await lockSessionPlanning(tx);
        },
        beforeRelease: async (tx) => {
          const plan = await tx.sessionPlan.create({
            data: {
              generationKey: "gen-key-1383-concurrent",
              tutorId: tutor.id,
              termId: activeTerm.id,
              originalDate: "2026-09-28",
              timeZone: "Asia/Shanghai",
              sourceFingerprint: "fp-concurrent",
            },
          });
          await tx.sessionPlanParticipant.create({
            data: {
              planId: plan.id,
              tuteeId: tutee.id,
            },
          });
        },
        runContender: () =>
          makeCaller(ADMIN_ID).admin.deleteTutee({ id: tutee.id }),
      });

    expect(holderResult).toMatchObject({ status: "fulfilled" });
    expect(observedWait).toBe(true);
    expect(contenderResult).toMatchObject({
      status: "rejected",
      reason: { code: "BAD_REQUEST" },
    });
    expect(
      await db.tutee.findUnique({ where: { id: tutee.id } }),
    ).not.toBeNull();
  }, 15_000);

  it("rejects concurrently demoted Admin on admin.deleteTutee behind username-namespace", async () => {
    await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Protected Learner", status: "PENDING" },
    });

    const { observedWait, holderResult, contenderResult } =
      await runBehindLockBarrier({
        acquireLock: async (tx) => {
          await lockUsernameNamespace(tx);
        },
        beforeRelease: async (tx) => {
          await tx.user.update({
            where: { id: ADMIN_ID },
            data: { role: "COORDINATOR" },
          });
        },
        runContender: () =>
          makeCaller(ADMIN_ID).admin.deleteTutee({ id: tutee.id }),
      });

    expect(holderResult).toMatchObject({ status: "fulfilled" });
    expect(observedWait).toBe(true);
    expect(contenderResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
    expect(
      await db.tutee.findUnique({ where: { id: tutee.id } }),
    ).not.toBeNull();
  }, 15_000);

  it("cleanly deletes an active-term tutee, releases disbanded pairing room reservations, and writes an AuditLog", async () => {
    const { activeTerm, room, slot, tutor } = await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Clean Active Learner", status: "ACTIVE" },
    });
    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        roomId: room.id,
        roomMode: "FIXED",
        timeSlotId: slot.id,
        subject: "Biology",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });

    const deleted = await makeCaller(ADMIN_ID).admin.deleteTutee({
      id: tutee.id,
      reason: "Duplicate manual entry",
    });

    expect(deleted.id).toBe(tutee.id);
    expect(await db.tutee.findUnique({ where: { id: tutee.id } })).toBeNull();
    expect(
      await db.pairingTutee.count({ where: { pairingId: pairing.id } }),
    ).toBe(0);
    const updatedPairing = await db.pairing.findUniqueOrThrow({
      where: { id: pairing.id },
    });
    expect(updatedPairing.roomId).toBeNull();
    expect(updatedPairing.scheduleConfirmed).toBe(false);
    expect(
      await db.auditLog.count({
        where: { operation: "admin.deleteTutee", entityId: tutee.id },
      }),
    ).toBe(1);
  });
});

// ============================================================================
// #1402 — admin.decideSessionFlag canonical locks & live actor verification
// ============================================================================
describe("#1402 admin.decideSessionFlag canonical locks & live actor verification", () => {
  async function seedFlagFixture(options?: { submissionWarning?: boolean }) {
    const { activeTerm, room, slot, tutor } = await seedBaseProgram();
    const tutee = await db.tutee.create({
      data: { englishName: "Flagged Learner", status: "ACTIVE" },
    });
    const pairing = await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: activeTerm.id,
        roomId: room.id,
        timeSlotId: slot.id,
        subject: "Algebra",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: tutee.id }] },
      },
    });
    const session = await db.session.create({
      data: {
        date: new Date("2026-09-14T00:00:00Z"),
        tutorStatus: "PRESENT",
        startMin: slot.startMin,
        endMin: slot.endMin,
        month: "2026-09",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 60,
        shFactor: options?.submissionWarning ? 0 : 1,
        shCount: options?.submissionWarning ? 0 : 1,
        pairingId: pairing.id,
        timeSlotId: slot.id,
        tutorId: tutor.id,
        actualRoomId: room.id,
        tutees: {
          create: [{ tuteeId: tutee.id, status: "PRESENT" }],
        },
      },
    });
    const flag = await db.sessionFlag.create({
      data: {
        sessionId: session.id,
        tutorId: tutor.id,
        expected: options?.submissionWarning ? -1 : 2,
        observed: options?.submissionWarning ? -1 : 1,
        state: "PENDING",
        decisionNote: options?.submissionWarning
          ? "Overlapping attendance warning"
          : null,
      },
    });
    return { activeTerm, tutor, tutee, pairing, session, flag };
  }

  it.each([
    { revocation: "demoted" as const, action: "PENALIZE" as const },
    { revocation: "suspended" as const, action: "WARN" as const },
    { revocation: "merged" as const, action: "ESCALATE" as const },
    { revocation: "recoveryVoided" as const, action: "DISMISS" as const },
  ])(
    "rejects concurrently $revocation Admin with FORBIDDEN on $action without mutating flag or creating penalty",
    async ({ revocation, action }) => {
      const { flag } = await seedFlagFixture();

      const { observedWait, holderResult, contenderResult } =
        await runBehindLockBarrier({
          acquireLock: async (tx) => {
            await lockUsernameNamespace(tx);
          },
          beforeRelease: async (tx) => {
            await tx.user.update({
              where: { id: ADMIN_ID },
              data:
                revocation === "demoted"
                  ? { role: "COORDINATOR" }
                  : revocation === "suspended"
                    ? { suspendedAt: new Date() }
                    : revocation === "merged"
                      ? { mergedIntoId: HEAD_ID }
                      : { recoveryVoidedAt: new Date() },
            });
          },
          runContender: () =>
            makeCaller(ADMIN_ID).admin.decideSessionFlag({
              flagId: flag.id,
              action,
              penaltyHours: action === "PENALIZE" ? 1 : undefined,
              note: "Should fail closed",
            }),
        });

      expect(holderResult).toMatchObject({ status: "fulfilled" });
      expect(observedWait).toBe(true);
      expect(contenderResult).toMatchObject({
        status: "rejected",
        reason: { code: "FORBIDDEN" },
      });

      const persisted = await db.sessionFlag.findUniqueOrThrow({
        where: { id: flag.id },
      });
      expect(persisted.state).toBe("PENDING");
      expect(persisted.resolvedAt).toBeNull();
      expect(await db.serviceHourAdjustment.count()).toBe(0);
    },
    15_000,
  );

  it("rejects concurrently revoked Admin with FORBIDDEN on missing flagId (no existence oracle) and on submission-warning DISMISS", async () => {
    const { flag } = await seedFlagFixture({ submissionWarning: true });

    // 1. Missing flagId: revoked actor gets FORBIDDEN rather than "already resolved"
    const missingBarrier = await runBehindLockBarrier({
      acquireLock: async (tx) => {
        await lockUsernameNamespace(tx);
      },
      beforeRelease: async (tx) => {
        await tx.user.update({
          where: { id: ADMIN_ID },
          data: { suspendedAt: new Date() },
        });
      },
      runContender: () =>
        makeCaller(ADMIN_ID).admin.decideSessionFlag({
          flagId: "c00000000000000000missing",
          action: "WARN",
        }),
    });
    expect(missingBarrier.observedWait).toBe(true);
    expect(missingBarrier.contenderResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });

    // Restore actor, then verify submission-warning DISMISS rejects demotion
    await db.user.update({
      where: { id: ADMIN_ID },
      data: { suspendedAt: null },
    });
    const warningBarrier = await runBehindLockBarrier({
      acquireLock: async (tx) => {
        await lockUsernameNamespace(tx);
      },
      beforeRelease: async (tx) => {
        await tx.user.update({
          where: { id: ADMIN_ID },
          data: { role: "COORDINATOR" },
        });
      },
      runContender: () =>
        makeCaller(ADMIN_ID).admin.decideSessionFlag({
          flagId: flag.id,
          action: "DISMISS",
        }),
    });
    expect(warningBarrier.observedWait).toBe(true);
    expect(warningBarrier.contenderResult).toMatchObject({
      status: "rejected",
      reason: { code: "FORBIDDEN" },
    });
    expect(
      (await db.sessionFlag.findUniqueOrThrow({ where: { id: flag.id } }))
        .state,
    ).toBe("PENDING");
  }, 30_000);

  it("acquires program:period lock before resolving non-warning flags and records PENALIZE cleanly for active Admin", async () => {
    const { flag } = await seedFlagFixture();

    const { observedWait, holderResult, contenderResult } =
      await runBehindLockBarrier({
        acquireLock: async (tx) => {
          await lockEntity(tx, "program:period");
        },
        runContender: () =>
          makeCaller(ADMIN_ID).admin.decideSessionFlag({
            flagId: flag.id,
            action: "PENALIZE",
            penaltyHours: 0.75,
            note: "Confirmed undercount",
          }),
      });

    expect(holderResult).toMatchObject({ status: "fulfilled" });
    expect(observedWait).toBe(true);
    expect(contenderResult).toMatchObject({ status: "fulfilled" });

    const persisted = await db.sessionFlag.findUniqueOrThrow({
      where: { id: flag.id },
    });
    expect(persisted.state).toBe("PENALIZED");
    const penalty = await db.serviceHourAdjustment.findUnique({
      where: { id: `flag:${flag.id}` },
    });
    expect(penalty).not.toBeNull();
    expect(penalty?.amount).toBe(0.75);
  }, 15_000);
});

// ============================================================================
// #1403 — Application revocation canonical locks & approval replay
// ============================================================================
describe("#1403 application revocation canonical lock chain & approval replay", () => {
  async function seedAcceptedApplicationFixture(options?: {
    interviewsEnabled: boolean;
    promotedUserRole?: "TUTOR" | "HEAD";
  }) {
    const { activeTerm, historicalTerm, room, slot } = await seedBaseProgram();
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: {
        key: "INTERVIEWS",
        enabled: options?.interviewsEnabled ?? false,
      },
      update: { enabled: options?.interviewsEnabled ?? false },
    });

    // Promoted tutor whose email changed AFTER promotion so email-only lookup misses them.
    const promotedTutor = await db.tutor.create({
      data: {
        englishName: "Promoted Applicant Tutor",
        email: "renamed-after-promotion@example.test",
        status: "ACTIVE",
      },
    });
    const promotedUser = await db.user.create({
      data: {
        id: PROMOTED_USER_ID,
        role: options?.promotedUserRole ?? "TUTOR",
        name: "Promoted Applicant Tutor",
        username: "promotedapplicant",
        email: "renamed-after-promotion@example.test",
        emailVerifiedAt: new Date(),
        passwordHash: hashPasswordForTest(TEST_PASSWORD),
        tutorId: promotedTutor.id,
      },
    });

    const subject = await db.subject.create({
      data: { name: "Calculus", active: true },
    });

    const application = await db.tutorApplication.create({
      data: {
        type: "INITIAL",
        name: "Promoted Applicant Tutor",
        email: "original-application-email@example.test",
        status: "ACCEPTED",
        promotedTutorId: promotedTutor.id,
        subjectIntents: {
          create: [{ subjectId: subject.id }],
        },
      },
    });

    const strandedTutee = await db.tutee.create({
      data: { englishName: "Stranded Tutee", status: "ACTIVE" },
    });
    const activePairing = await db.pairing.create({
      data: {
        tutorId: promotedTutor.id,
        termId: activeTerm.id,
        roomId: room.id,
        roomMode: "FIXED",
        timeSlotId: slot.id,
        subject: "Calculus",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: strandedTutee.id }] },
      },
    });

    // Historical inactive-term pairing must NEVER be deleted on revocation.
    const historicalPairing = await db.pairing.create({
      data: {
        tutorId: promotedTutor.id,
        termId: historicalTerm.id,
        subject: "Calculus",
        scheduleConfirmed: true,
        dayOfWeek: slot.dayOfWeek,
        startMin: slot.startMin,
        endMin: slot.endMin,
        tutees: { create: [{ tuteeId: strandedTutee.id }] },
      },
    });

    // Three active panelist tutors with linked users (chair is ADMIN) and a
    // staff-approved qualification grant in the applicant's subject.
    const panelists = await Promise.all(
      [
        {
          englishName: "Panelist Alpha",
          role: "ADMIN" as const,
          username: "panelistalpha",
          email: "panelist-alpha@example.test",
        },
        {
          englishName: "Panelist Beta",
          role: "TUTOR" as const,
          username: "panelistbeta",
          email: "panelist-beta@example.test",
        },
        {
          englishName: "Panelist Gamma",
          role: "TUTOR" as const,
          username: "panelistgamma",
          email: "panelist-gamma@example.test",
        },
      ].map(async (spec) => {
        const t = await db.tutor.create({
          data: {
            englishName: spec.englishName,
            email: spec.email,
            status: "ACTIVE",
          },
        });
        await db.user.create({
          data: {
            role: spec.role,
            name: spec.englishName,
            username: spec.username,
            email: spec.email,
            emailVerifiedAt: new Date(),
            passwordHash: hashPasswordForTest(TEST_PASSWORD),
            tutorId: t.id,
          },
        });
        return t;
      }),
    );

    await db.tutorQualification.create({
      data: {
        tutorId: panelists[0]!.id,
        subjectId: subject.id,
        status: "APPROVED",
        approvedById: HEAD_ID,
        grants: {
          create: [{ subjectId: subject.id }],
        },
      },
    });

    return {
      activeTerm,
      historicalTerm,
      room,
      slot,
      promotedTutor,
      promotedUser,
      application,
      strandedTutee,
      activePairing,
      historicalPairing,
      panelists,
    };
  }

  it("admin.setApplicationStatus (ACCEPTED -> REJECTED) locks promoted tutor account-profile:* (even after email change) and session-planning, archives tutor, releases room, and requeues stranded tutee", async () => {
    const fx = await seedAcceptedApplicationFixture({
      interviewsEnabled: false,
    });

    // Verify barrier on promoted tutor's account-profile:* lock (which email-only resolution would miss!)
    const profileBarrier = await runBehindLockBarrier({
      acquireLock: async (tx) => {
        await lockEntity(tx, `account-profile:${fx.promotedUser.id}`);
      },
      runContender: () =>
        makeCaller(ADMIN_ID).admin.setApplicationStatus({
          id: fx.application.id,
          status: "REJECTED",
          expectedUpdatedAt: fx.application.updatedAt,
          reason: "Revoking initial grant",
        }),
    });

    expect(profileBarrier.holderResult).toMatchObject({ status: "fulfilled" });
    expect(profileBarrier.observedWait).toBe(true);
    expect(profileBarrier.contenderResult).toMatchObject({
      status: "fulfilled",
    });

    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: fx.promotedTutor.id } }))
        .status,
    ).toBe("ARCHIVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: fx.strandedTutee.id } }))
        .status,
    ).toBe("PENDING");
    expect(
      await db.pairingTutee.count({ where: { pairingId: fx.activePairing.id } }),
    ).toBe(0);
    const releasedPairing = await db.pairing.findUniqueOrThrow({
      where: { id: fx.activePairing.id },
    });
    expect(releasedPairing.roomId).toBeNull();
    expect(releasedPairing.scheduleConfirmed).toBe(false);
    // Historical inactive-term pairing link remains untouched.
    expect(
      await db.pairingTutee.count({
        where: { pairingId: fx.historicalPairing.id },
      }),
    ).toBe(1);
  }, 15_000);

  it("admin.setApplicationStatus (ACCEPTED -> REJECTED) serializes behind session-planning", async () => {
    const fx = await seedAcceptedApplicationFixture({
      interviewsEnabled: false,
    });

    const planningBarrier = await runBehindLockBarrier({
      acquireLock: async (tx) => {
        await lockSessionPlanning(tx);
      },
      runContender: () =>
        makeCaller(ADMIN_ID).admin.setApplicationStatus({
          id: fx.application.id,
          status: "REJECTED",
          expectedUpdatedAt: fx.application.updatedAt,
        }),
    });

    expect(planningBarrier.holderResult).toMatchObject({ status: "fulfilled" });
    expect(planningBarrier.observedWait).toBe(true);
    expect(planningBarrier.contenderResult).toMatchObject({
      status: "fulfilled",
    });
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: fx.promotedTutor.id } }))
        .status,
    ).toBe("ARCHIVED");
  }, 15_000);

  it("admin.assignInterviewers replacing an ACCEPTED panel locks promoted tutor account-profile:* and session-planning, archives tutor, releases room, and requeues stranded tutee", async () => {
    const fx = await seedAcceptedApplicationFixture({
      interviewsEnabled: true,
    });
    const tutorIds = fx.panelists.map((p) => p.id);

    const planningBarrier = await runBehindLockBarrier({
      acquireLock: async (tx) => {
        await lockSessionPlanning(tx);
      },
      runContender: () =>
        makeCaller(ADMIN_ID).admin.assignInterviewers({
          applicationId: fx.application.id,
          tutorIds,
          headTutorId: tutorIds[0]!,
          expectedUpdatedAt: fx.application.updatedAt,
        }),
    });

    expect(planningBarrier.holderResult).toMatchObject({ status: "fulfilled" });
    expect(planningBarrier.observedWait).toBe(true);
    expect(planningBarrier.contenderResult).toMatchObject({
      status: "fulfilled",
    });

    expect(
      (
        await db.tutorApplication.findUniqueOrThrow({
          where: { id: fx.application.id },
        })
      ).status,
    ).toBe("INTERVIEW");
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: fx.promotedTutor.id } }))
        .status,
    ).toBe("ARCHIVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: fx.strandedTutee.id } }))
        .status,
    ).toBe("PENDING");
    expect(
      (
        await db.pairing.findUniqueOrThrow({
          where: { id: fx.activePairing.id },
        })
      ).roomId,
    ).toBeNull();
  }, 15_000);

  it("approval.decide replays Coordinator proposal for admin.setApplicationStatus (ACCEPTED -> REJECTED) without deadlock or FOR SHARE -> FOR UPDATE self-upgrade even when reviewer is the promoted tutor with a changed email", async () => {
    // Make the promoted tutor's own account a HEAD reviewer so approval.decide
    // exercises BOTH changed-email promotedTutorId resolution AND actor === target overlap!
    const fx = await seedAcceptedApplicationFixture({
      interviewsEnabled: false,
      promotedUserRole: "HEAD",
    });

    await expect(
      makeCaller(
        COORD_ID,
        "COORDINATOR",
        "R5 Coordinator",
      ).admin.setApplicationStatus({
        id: fx.application.id,
        status: "REJECTED",
        expectedUpdatedAt: fx.application.updatedAt,
        reason: "Coordinator proposes revocation",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Coordinator proposal is queued for review.
    const pending = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.setApplicationStatus", state: "PENDING" },
    });

    // Head reviewer (who is ALSO the promoted tutor's user account!) approves the replay.
    await makeCaller(
      fx.promotedUser.id,
      "HEAD",
      fx.promotedUser.name ?? "Promoted Head",
    ).approval.decide({
      id: pending.id,
      approve: true,
      note: "Approved revocation replay",
    });

    expect(
      (
        await db.approvalRequest.findUniqueOrThrow({
          where: { id: pending.id },
        })
      ).state,
    ).toBe("APPROVED");
    expect(
      (
        await db.tutorApplication.findUniqueOrThrow({
          where: { id: fx.application.id },
        })
      ).status,
    ).toBe("REJECTED");
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: fx.promotedTutor.id } }))
        .status,
    ).toBe("ARCHIVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: fx.strandedTutee.id } }))
        .status,
    ).toBe("PENDING");
    expect(
      (
        await db.pairing.findUniqueOrThrow({
          where: { id: fx.activePairing.id },
        })
      ).roomId,
    ).toBeNull();
  });

  it("approval.decide replays Coordinator proposal for admin.assignInterviewers replacing an ACCEPTED panel without deadlock or self-upgrade", async () => {
    const fx = await seedAcceptedApplicationFixture({
      interviewsEnabled: true,
      promotedUserRole: "HEAD",
    });
    const tutorIds = fx.panelists.map((p) => p.id);

    await expect(
      makeCaller(
        COORD_ID,
        "COORDINATOR",
        "R5 Coordinator",
      ).admin.assignInterviewers({
        applicationId: fx.application.id,
        tutorIds,
        headTutorId: tutorIds[0]!,
        expectedUpdatedAt: fx.application.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    const pending = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "admin.assignInterviewers", state: "PENDING" },
    });

    await makeCaller(
      fx.promotedUser.id,
      "HEAD",
      fx.promotedUser.name ?? "Promoted Head",
    ).approval.decide({
      id: pending.id,
      approve: true,
      note: "Approved panel replacement replay",
    });

    expect(
      (
        await db.approvalRequest.findUniqueOrThrow({
          where: { id: pending.id },
        })
      ).state,
    ).toBe("APPROVED");
    expect(
      (
        await db.tutorApplication.findUniqueOrThrow({
          where: { id: fx.application.id },
        })
      ).status,
    ).toBe("INTERVIEW");
    expect(
      (await db.tutor.findUniqueOrThrow({ where: { id: fx.promotedTutor.id } }))
        .status,
    ).toBe("ARCHIVED");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: fx.strandedTutee.id } }))
        .status,
    ).toBe("PENDING");
    expect(
      (
        await db.pairing.findUniqueOrThrow({
          where: { id: fx.activePairing.id },
        })
      ).roomId,
    ).toBeNull();
  });
});
