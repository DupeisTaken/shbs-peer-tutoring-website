import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { resolveTermForMeetingDate } from "~/lib/meeting-quarter";
import { createCaller } from "~/server/api/root";
import { ApprovalQueued } from "~/server/approvals";
import { lockUsernameNamespace } from "~/server/auth/username";
import { db } from "~/server/db";
import { resolveMeetingTermId } from "~/server/meeting-periods";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const ADMIN_ID = "cladmin000000000000002331";
const HEAD_ID = "clhead0000000000000002331";
const COORD_ID = "clcoord000000000000002331";
const CREW_ID = "clcrew0000000000000002331";
const TUTOR_ID = "cltutor000000000000002331";
const TUTEE_ID = "cltutee000000000000002331";
const ROOM_ID = "clroom0000000000000002320";
const MEETING_ID = "clmeet0000000000000002331";

function callerFor(
  id: string,
  role: Session["role"],
  name = `${role} Actor`,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name, email: `${id}@example.test` },
      role,
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

async function waitForBlockedBy(blockerPid: number) {
  await vi.waitUntil(
    async () => {
      const [row] = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE ${blockerPid} = ANY(pg_blocking_pids(pid))
        ) AS waiting`;
      return row?.waiting;
    },
    { timeout: 5000, interval: 10 },
  );
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  await db.term.createMany({
    data: [
      {
        id: "q1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "2026-27 Q1",
        active: false,
        startDate: new Date("2026-09-01T00:00:00Z"),
        endDate: new Date("2026-10-31T00:00:00Z"),
        createdAt: new Date("2026-09-01T00:00:00Z"),
      },
      {
        id: "q2",
        schoolYear: "26-27",
        quarter: "Q2",
        name: "2026-27 Q2",
        active: true,
        startDate: new Date("2026-11-01T00:00:00Z"),
        endDate: new Date("2027-01-15T00:00:00Z"),
        createdAt: new Date("2026-11-01T00:00:00Z"),
      },
    ],
  });
  await db.tutor.create({
    data: {
      id: TUTOR_ID,
      englishName: "Regression Tutor",
      status: "ACTIVE",
    },
  });
  await db.tutee.create({
    data: {
      id: TUTEE_ID,
      englishName: "Regression Tutee",
      status: "ACTIVE",
    },
  });
  await db.user.createMany({
    data: [
      {
        id: ADMIN_ID,
        name: "Regression Admin",
        email: "admin@r4-rooms.example.test",
        emailVerifiedAt: new Date(),
        role: "ADMIN",
      },
      {
        id: HEAD_ID,
        name: "Regression Head",
        email: "head@r4-rooms.example.test",
        emailVerifiedAt: new Date(),
        role: "HEAD",
      },
      {
        id: COORD_ID,
        name: "Regression Coordinator",
        email: "coord@r4-rooms.example.test",
        emailVerifiedAt: new Date(),
        role: "COORDINATOR",
      },
      {
        id: CREW_ID,
        name: "Regression Crew",
        email: "crew@r4-rooms.example.test",
        emailVerifiedAt: new Date(),
        role: "CREW",
        crewStatus: "ACTIVE",
      },
    ],
  });
  await db.room.create({
    data: {
      id: ROOM_ID,
      name: "Room 305",
    },
  });
  await db.tutorMeeting.create({
    data: {
      id: MEETING_ID,
      title: "Seeded Meeting",
      date: new Date("2026-11-10T10:00:00Z"),
      termId: "q2",
    },
  });
});

afterAll(() => db.$disconnect());

describe("#1320 admin.deleteRoom PatrolObservation and dated-session reference guards", () => {
  async function createSessionPlan() {
    return db.sessionPlan.create({
      data: {
        generationKey: `gen-${Date.now()}-${Math.random()}`,
        tutorId: TUTOR_ID,
        termId: "q2",
        originalDate: "2026-11-12",
        timeZone: "Asia/Shanghai",
        sourceFingerprint: "fp-1",
      },
    });
  }

  it("rejects deleting a room referenced by PatrolObservation with BAD_REQUEST instead of 500 P2003", async () => {
    const patrol = await db.patrol.create({
      data: {
        crewUserId: CREW_ID,
        termId: "q2",
      },
    });
    const observation = await db.patrolObservation.create({
      data: {
        patrolId: patrol.id,
        roomId: ROOM_ID,
        headcount: "TWO",
      },
    });

    await expect(
      callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({ id: ROOM_ID }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).not.toBeNull();
    expect(
      await db.patrolObservation.findUnique({ where: { id: observation.id } }),
    ).toMatchObject({ roomId: ROOM_ID });
  });

  it("rejects deleting a room referenced by SessionPlanCohort with BAD_REQUEST", async () => {
    const plan = await createSessionPlan();
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: "2026-11-12",
        startMin: 600,
        endMin: 645,
        startsAt: new Date("2026-11-12T02:00:00Z"),
        endsAt: new Date("2026-11-12T02:45:00Z"),
        roomId: ROOM_ID,
      },
    });

    await expect(
      callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({ id: ROOM_ID }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).not.toBeNull();
    expect(
      await db.sessionPlanCohort.findUnique({ where: { id: cohort.id } }),
    ).toMatchObject({ roomId: ROOM_ID });
  });

  it("rejects deleting a room referenced by SessionPlanningOffer with BAD_REQUEST", async () => {
    const plan = await createSessionPlan();
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: "2026-11-12",
        startMin: 600,
        endMin: 645,
        startsAt: new Date("2026-11-12T02:00:00Z"),
        endsAt: new Date("2026-11-12T02:45:00Z"),
        roomId: null,
        online: true,
      },
    });
    const request = await db.sessionPlanningRequest.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        kind: "RESCHEDULE",
        scope: "ALL",
        participantIds: [TUTEE_ID],
      },
    });
    const offer = await db.sessionPlanningOffer.create({
      data: {
        requestId: request.id,
        sequence: 1,
        authorKey: `tutor:${TUTOR_ID}`,
        date: "2026-11-13",
        startMin: 600,
        endMin: 645,
        startsAt: new Date("2026-11-13T02:00:00Z"),
        endsAt: new Date("2026-11-13T02:45:00Z"),
        roomId: ROOM_ID,
        cutoffAt: new Date("2026-11-12T12:00:00Z"),
      },
    });

    await expect(
      callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({ id: ROOM_ID }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).not.toBeNull();
    expect(
      await db.sessionPlanningOffer.findUnique({ where: { id: offer.id } }),
    ).toMatchObject({ roomId: ROOM_ID });
  });

  it("rejects deleting a room referenced by SessionPlanningSuggestion with BAD_REQUEST", async () => {
    const plan = await createSessionPlan();
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        date: "2026-11-12",
        startMin: 600,
        endMin: 645,
        startsAt: new Date("2026-11-12T02:00:00Z"),
        endsAt: new Date("2026-11-12T02:45:00Z"),
        roomId: null,
        online: true,
      },
    });
    const suggestion = await db.sessionPlanningSuggestion.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: TUTEE_ID,
        actorUserId: ADMIN_ID,
        sourceVersion: 1,
        date: "2026-11-14",
        startMin: 600,
        roomId: ROOM_ID,
      },
    });

    await expect(
      callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({ id: ROOM_ID }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).not.toBeNull();
    expect(
      await db.sessionPlanningSuggestion.findUnique({
        where: { id: suggestion.id },
      }),
    ).toMatchObject({ roomId: ROOM_ID });
  });

  it("serializes against a concurrent session-planning writer and rejects deletion once a cohort claims the room", async () => {
    const plan = await createSessionPlan();
    let releasePlanner!: () => void;
    let signalPlanner!: (pid: number) => void;
    const release = new Promise<void>((resolve) => {
      releasePlanner = resolve;
    });
    const ready = new Promise<number>((resolve) => {
      signalPlanner = resolve;
    });

    const planner = db.$transaction(
      async (tx) => {
        await lockSessionPlanning(tx);
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid`;
        const cohort = await tx.sessionPlanCohort.create({
          data: {
            planId: plan.id,
            date: "2026-11-15",
            startMin: 600,
            endMin: 645,
            startsAt: new Date("2026-11-15T02:00:00Z"),
            endsAt: new Date("2026-11-15T02:45:00Z"),
            roomId: ROOM_ID,
          },
        });
        signalPlanner(backend!.pid);
        await release;
        return cohort;
      },
      { timeout: 15000 },
    );

    const plannerPid = await Promise.race([
      ready,
      planner.then(() => {
        throw new Error("Planner ended before barrier");
      }),
    ]);

    const deleting = callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({
      id: ROOM_ID,
    });
    const settled = Promise.allSettled([planner, deleting]);
    try {
      await waitForBlockedBy(plannerPid);
    } finally {
      releasePlanner();
      await settled;
    }

    const [planned, deleted] = await settled;
    expect(planned.status).toBe("fulfilled");
    expect(deleted.status).toBe("rejected");
    expect(deleted).toMatchObject({ reason: { code: "BAD_REQUEST" } });
    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).not.toBeNull();
  }, 20000);

  it("allows deleting an unreferenced room (cascading its RoomUnavailability)", async () => {
    await db.roomUnavailability.create({
      data: {
        roomId: ROOM_ID,
        dayOfWeek: 1,
        startMin: 540,
        endMin: 600,
      },
    });

    const deleted = await callerFor(ADMIN_ID, "ADMIN").admin.deleteRoom({
      id: ROOM_ID,
    });
    expect(deleted.id).toBe(ROOM_ID);
    expect(await db.room.findUnique({ where: { id: ROOM_ID } })).toBeNull();
  });
});

describe("#1322 admin.createMeeting respects configured program time zone at quarter boundaries", () => {
  it.each([
    {
      timeZone: "America/New_York",
      // 2026-11-01T02:30:00Z is 2026-10-31 22:30 EDT (Q1) in New York,
      // but 2026-11-01 10:30 CST (Q2) in Asia/Shanghai.
      boundaryIso: "2026-11-01T02:30:00Z",
      expectedTermId: "q1",
      shanghaiTermId: "q2",
    },
    {
      timeZone: "UTC",
      // 2026-10-31T20:00:00Z is 2026-10-31 20:00 UTC (Q1),
      // but 2026-11-01 04:00 CST (Q2) in Asia/Shanghai.
      boundaryIso: "2026-10-31T20:00:00Z",
      expectedTermId: "q1",
      shanghaiTermId: "q2",
    },
  ])(
    "assigns the same boundary quarter as resolveTermForMeetingDate under $timeZone",
    async ({ timeZone, boundaryIso, expectedTermId, shanghaiTermId }) => {
      await db.programSettings.upsert({
        where: { id: "program" },
        create: { id: "program", timeZone },
        update: { timeZone },
      });

      const boundaryDate = new Date(boundaryIso);
      const terms = await db.term.findMany({
        orderBy: [{ schoolYear: "asc" }, { quarter: "asc" }],
      });
      const uiPreview = resolveTermForMeetingDate(boundaryDate, terms, {
        timeZone,
      });
      expect(uiPreview?.id).toBe(expectedTermId);
      expect(
        resolveTermForMeetingDate(boundaryDate, terms, {
          timeZone: "Asia/Shanghai",
        })?.id,
      ).toBe(shanghaiTermId);

      // Direct helper with timeZone omitted reads programSettings.timeZone.
      expect(await resolveMeetingTermId(db, boundaryDate)).toBe(expectedTermId);
      // Explicit timeZone override still works when supplied.
      expect(
        await resolveMeetingTermId(db, boundaryDate, "Asia/Shanghai"),
      ).toBe(shanghaiTermId);

      // Mutation auto-sorts to match the UI preview under the configured program time zone.
      const created = await callerFor(ADMIN_ID, "ADMIN").admin.createMeeting({
        title: `Boundary meeting (${timeZone})`,
        date: boundaryDate,
      });
      expect(created.termId).toBe(expectedTermId);
      expect(created.term?.id).toBe(expectedTermId);
    },
  );
});

describe("#1331 concurrent staff revocation and SERVICE_HOURS disablement under program:period", () => {
  it.each([
    {
      name: "admin.createMeeting",
      expectedCode: "FORBIDDEN" as const,
      run: () =>
        callerFor(ADMIN_ID, "ADMIN").admin.createMeeting({
          title: "Should be blocked",
          date: new Date("2026-11-15T12:00:00Z"),
        }),
      assertUnchanged: async () => {
        expect(await db.tutorMeeting.count()).toBe(1);
      },
    },
    {
      name: "admin.deleteMeeting",
      // dynamicAuthorityOperations wraps deleteMeeting in Serializable isolation with
      // retryUsernameSnapshot, so the fresh retry sees the committed revocation and returns FORBIDDEN.
      expectedCode: "FORBIDDEN" as const,
      run: () =>
        callerFor(ADMIN_ID, "ADMIN").admin.deleteMeeting({ id: MEETING_ID }),
      assertUnchanged: async () => {
        expect(
          await db.tutorMeeting.findUnique({ where: { id: MEETING_ID } }),
        ).not.toBeNull();
      },
    },
    {
      name: "admin.recordMeetingAttendance",
      // dynamicAuthorityOperations wraps recordMeetingAttendance in Serializable isolation with
      // retryUsernameSnapshot, so the fresh retry sees the committed revocation and returns FORBIDDEN.
      expectedCode: "FORBIDDEN" as const,
      run: () =>
        callerFor(ADMIN_ID, "ADMIN").admin.recordMeetingAttendance({
          meetingId: MEETING_ID,
          entries: [{ tutorId: TUTOR_ID, status: "PRESENT" }],
        }),
      assertUnchanged: async () => {
        expect(await db.meetingAttendance.count()).toBe(0);
      },
    },
    {
      name: "admin.createAdjustment",
      expectedCode: "FORBIDDEN" as const,
      run: () =>
        callerFor(ADMIN_ID, "ADMIN").admin.createAdjustment({
          tutorId: TUTOR_ID,
          month: "2026-11",
          type: "EXTRA",
          amount: 1.5,
          reason: "Blocked adjustment",
        }),
      assertUnchanged: async () => {
        expect(await db.serviceHourAdjustment.count()).toBe(0);
      },
    },
  ])(
    "$name blocks when the admin is concurrently demoted/suspended while waiting on program:period",
    async ({ expectedCode, run, assertUnchanged }) => {
      let releaseBarrier!: () => void;
      let signalBarrier!: (pid: number) => void;
      const release = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      const ready = new Promise<number>((resolve) => {
        signalBarrier = resolve;
      });

      const revoker = db.$transaction(
        async (tx) => {
          await lockEntity(tx, "program:period");
          await lockUsernameNamespace(tx);
          const [backend] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid`;
          signalBarrier(backend!.pid);
          await release;
          await tx.user.update({
            where: { id: ADMIN_ID },
            data: { role: "COORDINATOR", suspendedAt: new Date() },
          });
        },
        { timeout: 15000 },
      );

      const blockerPid = await Promise.race([
        ready,
        revoker.then(() => {
          throw new Error("Barrier ended early");
        }),
      ]);

      const mutation = run();
      const settled = Promise.allSettled([revoker, mutation]);
      try {
        await waitForBlockedBy(blockerPid);
      } finally {
        releaseBarrier();
        await settled;
      }

      const [revoked, result] = await settled;
      expect(revoked.status).toBe("fulfilled");
      expect(result.status).toBe("rejected");
      expect(result).toMatchObject({ reason: { code: expectedCode } });
      await assertUnchanged();
    },
    20000,
  );

  it.each(["createAdjustment", "deleteAdjustment"] as const)(
    "admin.%s fences SERVICE_HOURS under program:period and rejects concurrent refresh disablement",
    async (op) => {
      const existing =
        op === "deleteAdjustment"
          ? await db.serviceHourAdjustment.create({
              data: {
                tutorId: TUTOR_ID,
                month: "2026-11",
                type: "EXTRA",
                amount: 2,
                schoolYear: "26-27",
                quarter: "Q2",
              },
            })
          : null;

      let releaseRefresh!: () => void;
      let signalRefresh!: (pid: number) => void;
      const release = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      const ready = new Promise<number>((resolve) => {
        signalRefresh = resolve;
      });

      const refreshTx = db.$transaction(
        async (tx) => {
          await lockEntity(tx, "program:period");
          const [backend] = await tx.$queryRaw<{ pid: number }[]>`
            SELECT pg_backend_pid() AS pid`;
          signalRefresh(backend!.pid);
          await release;
          await tx.programFeature.upsert({
            where: { key: "SERVICE_HOURS" },
            create: { key: "SERVICE_HOURS", enabled: false },
            update: { enabled: false, pendingEnabled: null },
          });
        },
        { timeout: 15000 },
      );

      const blockerPid = await Promise.race([
        ready,
        refreshTx.then(() => {
          throw new Error("Refresh barrier ended early");
        }),
      ]);

      const mutation =
        op === "createAdjustment"
          ? callerFor(ADMIN_ID, "ADMIN").admin.createAdjustment({
              tutorId: TUTOR_ID,
              month: "2026-11",
              type: "EXTRA",
              amount: 1,
            })
          : callerFor(ADMIN_ID, "ADMIN").admin.deleteAdjustment({
              id: existing!.id,
            });

      const settled = Promise.allSettled([refreshTx, mutation]);
      try {
        await waitForBlockedBy(blockerPid);
      } finally {
        releaseRefresh();
        await settled;
      }

      const [refreshed, result] = await settled;
      expect(refreshed.status).toBe("fulfilled");
      expect(result.status).toBe("rejected");
      expect(result).toMatchObject({
        reason: {
          code: "FORBIDDEN",
          message: "This module is currently turned off.",
        },
      });
      if (op === "createAdjustment") {
        expect(await db.serviceHourAdjustment.count()).toBe(0);
      } else {
        expect(
          await db.serviceHourAdjustment.findUnique({
            where: { id: existing!.id },
          }),
        ).not.toBeNull();
      }
    },
    20000,
  );

  it("approval replay for admin.deleteAdjustment acquires program:period in canonical order and respects concurrent SERVICE_HOURS disablement", async () => {
    const existing = await db.serviceHourAdjustment.create({
      data: {
        tutorId: TUTOR_ID,
        month: "2026-11",
        type: "EXTRA",
        amount: 1,
        schoolYear: "26-27",
        quarter: "Q2",
      },
    });
    let approvalId: string | undefined;
    try {
      await callerFor(COORD_ID, "COORDINATOR").admin.deleteAdjustment({
        id: existing.id,
      });
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause;
      expect(cause).toBeInstanceOf(ApprovalQueued);
      approvalId = (cause as ApprovalQueued).approvalId;
    }
    expect(approvalId).toBeDefined();

    // Mirror applyProgramRefresh (program:period -> lockUsernameNamespace -> ProgramFeature update)
    // while approval.decide (Serializable + retryUsernameSnapshot) waits on program:period.
    let releaseRefresh!: () => void;
    let signalRefresh!: (pid: number) => void;
    const release = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const ready = new Promise<number>((resolve) => {
      signalRefresh = resolve;
    });
    const refreshTx = db.$transaction(
      async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const [backend] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid`;
        signalRefresh(backend!.pid);
        await release;
        await tx.programFeature.upsert({
          where: { key: "SERVICE_HOURS" },
          create: { key: "SERVICE_HOURS", enabled: false },
          update: { enabled: false, pendingEnabled: null },
        });
      },
      { timeout: 15000 },
    );
    const blockerPid = await Promise.race([
      ready,
      refreshTx.then(() => {
        throw new Error("Refresh barrier ended early");
      }),
    ]);

    const deciding = callerFor(HEAD_ID, "HEAD").approval.decide({
      id: approvalId!,
      approve: true,
      note: "Approve adjustment deletion",
    });
    const settled = Promise.allSettled([refreshTx, deciding]);
    try {
      await waitForBlockedBy(blockerPid);
    } finally {
      releaseRefresh();
      await settled;
    }

    const [refreshed, decided] = await settled;
    expect(refreshed.status).toBe("fulfilled");
    expect(decided.status).toBe("rejected");
    expect(decided).toMatchObject({
      reason: { code: "CONFLICT" },
    });
    expect(
      await db.serviceHourAdjustment.findUnique({ where: { id: existing.id } }),
    ).not.toBeNull();
    expect(
      await db.approvalRequest.findUniqueOrThrow({ where: { id: approvalId! } }),
    ).toMatchObject({ state: "PENDING" });
  }, 20000);

  it("approval replay for admin.deleteAdjustment succeeds cleanly when SERVICE_HOURS remains enabled", async () => {
    const existing = await db.serviceHourAdjustment.create({
      data: {
        tutorId: TUTOR_ID,
        month: "2026-11",
        type: "EXTRA",
        amount: 1,
        schoolYear: "26-27",
        quarter: "Q2",
      },
    });
    let approvalId: string | undefined;
    try {
      await callerFor(COORD_ID, "COORDINATOR").admin.deleteAdjustment({
        id: existing.id,
      });
    } catch (error) {
      const cause = (error as { cause?: unknown }).cause;
      expect(cause).toBeInstanceOf(ApprovalQueued);
      approvalId = (cause as ApprovalQueued).approvalId;
    }
    expect(approvalId).toBeDefined();

    await callerFor(HEAD_ID, "HEAD").approval.decide({
      id: approvalId!,
      approve: true,
      note: "Approve valid adjustment deletion",
    });

    expect(
      await db.serviceHourAdjustment.findUnique({ where: { id: existing.id } }),
    ).toBeNull();
  });
});
