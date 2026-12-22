import { describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";
import type { TransactionDb } from "~/server/transactions";
import type * as RemovalModule from "~/server/discipline/removal";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

const syncPunishmentRemovalMock = vi.hoisted(() =>
  vi.fn(async () => ({ removed: false })),
);

vi.mock("~/server/discipline/removal", async (importOriginal) => {
  const actual = await importOriginal<typeof RemovalModule>();
  return {
    ...actual,
    syncPunishmentRemoval: syncPunishmentRemovalMock,
  };
});

import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { correctionsRouter } from "~/server/api/routers/corrections";
import { adminRouter } from "~/server/api/routers/admin";
import {
  MATCH_GRACE_MIN,
  patrolOverlapsSessionWindow,
  reconsiderSessionFlag,
  resolveMergedSurvivorId,
  syncSessionFlag,
} from "./flags";

const createRouterCaller = createCallerFactory(
  createTRPCRouter({
    corrections: correctionsRouter,
    admin: adminRouter,
  }),
);

const HEAD_SESSION: Session = {
  user: { id: "head-1", name: "Head Admin", email: "head@example.test" },
  role: "HEAD",
  tutorId: null,
  historyAccessRevision: 0,
  expires: "2099-01-01",
};

const HEAD_ACCOUNT = {
  id: "head-1",
  name: "Head Admin",
  username: "head",
  email: "head@example.test",
  role: "HEAD" as const,
  tutorId: null,
  tuteeId: null,
  crewStatus: "NONE" as const,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  mustChangePassword: false,
  historyAccessRevision: 0,
  tutorAccessRevoked: false,
  tuteeAccessRevoked: false,
  crewAccessRevoked: false,
  translatorAccess: false,
  observerAccess: false,
  canManageUsers: true,
  schoolDepartures: [],
  tutor: null,
  tutee: null,
};

describe("#1102 patrol corrections filter by online/date/window and preserve submission warnings", () => {
  it("patrolOverlapsSessionWindow honors room, online, non-midnight UTC date, and MATCH_GRACE_MIN", () => {
    const tz = "Asia/Shanghai"; // UTC+8
    // Session on 2026-09-01 (stored with non-midnight UTC time) from 09:00 (540) to 09:45 (585)
    const session = {
      actualRoomId: "room-101",
      online: false,
      date: new Date("2026-09-01T14:30:00Z"),
      startMin: 540,
      endMin: 585,
    };

    // 08:45 CST = 00:45 UTC (exact startMin - 15)
    expect(
      patrolOverlapsSessionWindow(
        session,
        { roomId: "room-101", observedAt: new Date("2026-09-01T00:45:00Z") },
        tz,
      ),
    ).toBe(true);
    // 08:44 CST = 00:44 UTC (1 min outside grace)
    expect(
      patrolOverlapsSessionWindow(
        session,
        { roomId: "room-101", observedAt: new Date("2026-09-01T00:44:00Z") },
        tz,
      ),
    ).toBe(false);
    // 10:00 CST = 02:00 UTC (exact endMin + 15)
    expect(
      patrolOverlapsSessionWindow(
        session,
        { roomId: "room-101", observedAt: new Date("2026-09-01T02:00:00Z") },
        tz,
      ),
    ).toBe(true);
    // 10:01 CST = 02:01 UTC (1 min outside grace)
    expect(
      patrolOverlapsSessionWindow(
        session,
        { roomId: "room-101", observedAt: new Date("2026-09-01T02:01:00Z") },
        tz,
      ),
    ).toBe(false);
    // Online session never matches
    expect(
      patrolOverlapsSessionWindow(
        { ...session, online: true },
        { roomId: "room-101", observedAt: new Date("2026-09-01T01:15:00Z") },
        tz,
      ),
    ).toBe(false);
    expect(MATCH_GRACE_MIN).toBe(15);
  });

  it("reconsiderSessionFlag with source='patrol' never deletes or resets expected<0 submission warnings or their adjustments", async () => {
    const deleteAdj = vi.fn(async () => ({ count: 1 }));
    const deleteFlag = vi.fn(async () => ({}));
    const updateFlag = vi.fn(async () => ({}));

    const tx = {
      $executeRaw: vi.fn(async () => 0),
      sessionFlag: {
        findUnique: vi.fn(async () => ({
          id: "flag-warn",
          sessionId: "sess-1",
          expected: -1,
          observed: -1,
          state: "PENALIZED",
        })),
        delete: deleteFlag,
        update: updateFlag,
      },
      session: {
        findUnique: vi.fn(async () => ({ id: "sess-1", mergeGroupId: null })),
      },
      sessionTutee: { findMany: vi.fn(async () => []) },
      importedRecordProvenance: { findFirst: vi.fn(async () => null) },
      serviceHourAdjustment: { deleteMany: deleteAdj },
    } as unknown as TransactionDb;

    await reconsiderSessionFlag(tx, "sess-1", { source: "patrol" });

    expect(deleteAdj).not.toHaveBeenCalled();
    expect(deleteFlag).not.toHaveBeenCalled();
    expect(updateFlag).not.toHaveBeenCalled();

    // Default source='attendance' DOES clear the submission warning and its adjustment.
    await reconsiderSessionFlag(tx, "sess-1");
    expect(deleteAdj).toHaveBeenCalledWith({ where: { id: "flag:flag-warn" } });
    expect(deleteFlag).toHaveBeenCalledWith({ where: { id: "flag-warn" } });
  });

  it("corrections.correctPatrol scopes query to online:false + UTC day range, skips non-overlapping & submission-warning flags", async () => {
    const patrolUpdatedAt = new Date("2026-09-01T02:00:00Z");
    const oldObsTime = new Date("2026-09-01T01:15:00Z"); // 09:15 Asia/Shanghai (555 min)
    const newObsTime = new Date("2026-09-01T01:20:00Z"); // 09:20 Asia/Shanghai (560 min)

    const sessionFindManyArgs: unknown[] = [];
    const deletedFlagIds: string[] = [];
    const updatedFlagIds: string[] = [];
    const deletedAdjIds: string[] = [];
    const auditLogs: Array<{ details?: { flagIds?: string[] } }> = [];

    const flagsBySession = new Map([
      [
        "sess-morning-crew",
        {
          id: "flag-morning-crew",
          sessionId: "sess-morning-crew",
          expected: 2,
          observed: 1,
          state: "WARNED",
        },
      ],
      [
        "sess-morning-warn",
        {
          id: "flag-morning-warn",
          sessionId: "sess-morning-warn",
          expected: -1,
          observed: -1,
          state: "PENDING",
        },
      ],
      [
        "sess-afternoon",
        {
          id: "flag-afternoon",
          sessionId: "sess-afternoon",
          expected: -1,
          observed: -1,
          state: "PENDING",
        },
      ],
    ]);

    const candidateSessions = [
      {
        id: "sess-morning-crew",
        mergeGroupId: null,
        tutorId: "tutor-1",
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: "room-101",
        // Non-midnight UTC date on 2026-09-01
        date: new Date("2026-09-01T14:30:00Z"),
        startMin: 540,
        endMin: 585,
        flags: [flagsBySession.get("sess-morning-crew")!],
      },
      {
        id: "sess-morning-warn",
        mergeGroupId: null,
        tutorId: "tutor-2",
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: "room-101",
        date: new Date("2026-09-01T00:00:00Z"),
        startMin: 540,
        endMin: 585,
        flags: [flagsBySession.get("sess-morning-warn")!],
      },
      {
        id: "sess-afternoon",
        mergeGroupId: null,
        tutorId: "tutor-3",
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: "room-101",
        date: new Date("2026-09-01T00:00:00Z"),
        startMin: 900, // 15:00 — non-overlapping!
        endMin: 945,
        flags: [flagsBySession.get("sess-afternoon")!],
      },
    ];

    const client = {
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => [{ id: "head-1" }]),
      user: {
        findUnique: vi.fn(async () => HEAD_ACCOUNT),
        findUniqueOrThrow: vi.fn(async () => ({ mergedIntoId: null })),
        findMany: vi.fn(async () => []),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({
          id: "program",
          timeZone: "Asia/Shanghai",
        })),
      },
      patrol: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "patrol-1",
          crewUserId: "crew-1",
          note: "old",
          hours: 0,
          updatedAt: patrolUpdatedAt,
          observations: [
            {
              id: "obs-1",
              patrolId: "patrol-1",
              roomId: "room-101",
              headcount: "ONE",
              observedAt: oldObsTime,
              room: { name: "101" },
            },
          ],
        })),
        update: vi.fn(async () => ({})),
      },
      patrolObservation: {
        update: vi.fn(async () => ({})),
        findMany: vi.fn(async () => [
          {
            id: "obs-1",
            patrolId: "patrol-1",
            headcount: "TWO",
            observedAt: newObsTime,
          },
        ]),
      },
      session: {
        findMany: vi.fn(async (args: unknown) => {
          sessionFindManyArgs.push(args);
          return candidateSessions;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          candidateSessions.find((s) => s.id === where.id) ?? null,
        ),
      },
      sessionFlag: {
        findUnique: vi.fn(
          async ({ where }: { where: { sessionId: string } }) =>
            flagsBySession.get(where.sessionId) ?? null,
        ),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          deletedFlagIds.push(where.id);
          return {};
        }),
        update: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id: string };
            data: Record<string, unknown>;
          }) => {
            updatedFlagIds.push(where.id);
            for (const [sid, flag] of flagsBySession) {
              if (flag.id === where.id) {
                flagsBySession.set(sid, { ...flag, ...data });
              }
            }
            return {};
          },
        ),
      },
      sessionTutee: {
        findMany: vi.fn(async () => [
          { tuteeId: "tutee-1" },
          { tuteeId: "tutee-2" },
        ]),
      },
      serviceHourAdjustment: {
        deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
          deletedAdjIds.push(where.id);
          return { count: 1 };
        }),
      },
      importedRecordProvenance: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      room: {
        findMany: vi.fn(async () => [{ id: "room-101", name: "101" }]),
      },
      notification: {
        createMany: vi.fn(async () => ({ count: 0 })),
      },
      auditLog: {
        create: vi.fn(async ({ data }: { data: { details?: { flagIds?: string[] } } }) => {
          auditLogs.push(data);
          return { id: "audit-1" };
        }),
      },
      $transaction: vi.fn(
        async <T>(work: (tx: typeof client) => Promise<T>): Promise<T> =>
          work(client),
      ),
    };

    const caller = createRouterCaller({
      db: client as unknown as typeof database,
      headers: new Headers(),
      session: HEAD_SESSION,
    }).corrections;

    await caller.correctPatrol({
      id: "patrol-1",
      expectedUpdatedAt: patrolUpdatedAt,
      note: "Updated headcount",
      reason: "Crew miscounted",
      observations: [
        {
          id: "obs-1",
          roomId: "room-101",
          headcount: "TWO",
          observedAt: newObsTime,
        },
      ],
    });

    // Query filtered online: false and [dayStart, nextDayStart) UTC range
    expect(sessionFindManyArgs[0]).toMatchObject({
      where: {
        online: false,
        OR: [
          {
            actualRoomId: "room-101",
            date: {
              gte: new Date("2026-09-01T00:00:00Z"),
              lt: new Date("2026-09-02T00:00:00Z"),
            },
          },
        ],
      },
    });

    // Crew flag on overlapping morning session was reconsidered (reset & cleared because headcount=TWO >= expected=2)
    expect(updatedFlagIds).toEqual(["flag-morning-crew"]);
    expect(deletedAdjIds).toEqual(["flag:flag-morning-crew"]);
    expect(deletedFlagIds).toEqual(["flag-morning-crew"]);

    // Submission-warning flags (both overlapping and non-overlapping afternoon) untouched!
    expect(deletedFlagIds).not.toContain("flag-morning-warn");
    expect(deletedFlagIds).not.toContain("flag-afternoon");
    expect(deletedAdjIds).not.toContain("flag:flag-morning-warn");
    expect(deletedAdjIds).not.toContain("flag:flag-afternoon");

    // Audit flagIds records only affected crew flag, not untouched submission warnings or afternoon sessions
    expect(auditLogs[0]?.details?.flagIds).toEqual(["flag-morning-crew"]);
  });
});

describe("#1103 admin.decideSessionFlag DISMISS issues withheld auto-red cards and enables crew patrol checks", () => {
  it("acquires canonical locks, creates withheld AUTO RED cards, calls syncPunishmentRemoval, and converts DISMISSED sentinel into PENDING crew flag on undercount", async () => {
    syncPunishmentRemovalMock.mockClear();
    const lockOrder: string[] = [];
    const createdCards: Array<Record<string, unknown>> = [];
    const deletedFlagIds: string[] = [];
    const createdCrewFlags: Array<Record<string, unknown>> = [];
    const flagState = {
      id: "cm00000000000000000000101",
      sessionId: "sess-1",
      state: "PENDING" as string,
      expected: -1,
      observed: -1,
      decisionNote: "Overlapping attendance warning",
      resolvedAt: null as Date | null,
      resolvedById: null as string | null,
      resolvedByName: null as string | null,
      tutorId: "tutor-1",
      tutor: { englishName: "Tutor One", user: { id: "tutor-user-1" } },
      session: {
        id: "sess-1",
        mergeGroupId: null as string | null,
        tutorId: "tutor-1",
        tutorStatus: "PRESENT" as const,
        online: false,
        actualRoomId: "room-101",
        startMin: 540,
        endMin: 585,
        schoolYear: "26-27",
        quarter: "Q1",
        month: "2026-09",
        date: new Date("2026-09-01T00:00:00Z"),
        pairing: { subject: "Math" },
      },
    };

    const client = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            strings.join("?").includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            lockOrder.push(`advisory:${values[0]}`);
          }
          return 0;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?").replace(/\s+/g, " ").trim();
          lockOrder.push(`row:${sql}:${JSON.stringify(values)}`);
          return [{ id: values[0] ?? "head-1" }];
        },
      ),
      user: {
        findUnique: vi.fn(async ({ where }: { where?: { id?: string; tuteeId?: string } }) => {
          if (where?.tuteeId === "tutee-a") return { id: "student-owner-1" };
          if (where?.tuteeId) return null;
          return HEAD_ACCOUNT;
        }),
        findUniqueOrThrow: vi.fn(async () => ({ mergedIntoId: null })),
        findMany: vi.fn(async () => [{ id: "student-owner-1" }]),
      },
      term: {
        findFirst: vi.fn(async () => ({ id: "term-1" })),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({
          id: "program",
          timeZone: "Asia/Shanghai",
        })),
      },
      programFeature: {
        findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
      },
      participantConsolidation: {
        findMany: vi.fn(async () => [
          {
            sourceId: "tutee-z",
            targetId: "tutee-a",
          },
        ]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn(async () => null),
      },
      historyRowOwnership: {
        findUnique: vi.fn(async () => null),
      },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      personPartitionReceipt: { findMany: vi.fn(async () => []) },
      personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
      personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
      studentSurvey: {
        findUnique: vi.fn(async () => null),
      },
      person: {
        findUnique: vi.fn(async () => ({
          id: "person-a",
          users: [{ id: "student-owner-1" }],
          tutors: [],
          tutees: [{ id: "tutee-a" }],
        })),
      },
      tutee: {
        findUnique: vi.fn(async () => ({
          id: "tutee-a",
          user: { id: "student-owner-1" },
        })),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          personId: "person-a",
          historyIdentityRevision: 0,
        })),
        findMany: vi.fn(async () => []),
      },
      sessionFlag: {
        findUniqueOrThrow: vi.fn(async () => ({ ...flagState })),
        findUnique: vi.fn(async () => ({ ...flagState })),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(flagState, data);
          return { count: 1 };
        }),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          deletedFlagIds.push(where.id);
          return { ...flagState };
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          createdCrewFlags.push(data);
          return { id: "flag-fresh-crew", state: "PENDING", ...data };
        }),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(flagState, data);
          return { ...flagState };
        }),
      },
      session: {
        findUnique: vi.fn(async () => ({ ...flagState.session })),
        update: vi.fn(async () => ({})),
      },
      sessionTutee: {
        findMany: vi.fn(async (args?: { where?: { status?: string } }) => {
          const all = [
            { tuteeId: "tutee-present-1", status: "PRESENT" as const },
            { tuteeId: "tutee-present-2", status: "PRESENT" as const },
            { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT" as const },
          ];
          if (args?.where?.status === "PRESENT") {
            return all.filter((row) => row.status === "PRESENT");
          }
          return all;
        }),
      },
      disciplinaryCard: {
        findMany: vi.fn(async () => []),
        createMany: vi.fn(async ({ data }: { data: Record<string, unknown>[] }) => {
          createdCards.push(...data);
          return { count: data.length };
        }),
      },
      patrolObservation: {
        findMany: vi.fn(async () => [
          {
            id: "obs-undercount",
            patrolId: "patrol-1",
            headcount: "ONE",
            observedAt: new Date("2026-09-01T01:15:00Z"), // 09:15 CST inside 09:00-09:45
          },
        ]),
      },
      importedRecordProvenance: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      room: {
        findMany: vi.fn(async () => [{ id: "room-101", name: "101" }]),
      },
      notification: {
        createMany: vi.fn(async () => ({ count: 1 })),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-1" })),
      },
      $transaction: vi.fn(
        async <T>(work: (tx: typeof client) => Promise<T>): Promise<T> =>
          work(client),
      ),
    };

    const caller = createRouterCaller({
      db: client as unknown as typeof database,
      headers: new Headers(),
      session: HEAD_SESSION,
    }).admin;

    await caller.decideSessionFlag({
      flagId: flagState.id,
      action: "DISMISS",
    });

    // Verify canonical lock ordering before syncPunishmentRemoval
    const periodIdx = lockOrder.indexOf("advisory:program:period");
    const usernameIdx = lockOrder.indexOf("advisory:identity:username-namespace");
    const profileIdx = lockOrder.indexOf("advisory:account-profile:student-owner-1");
    const catalogueIdx = lockOrder.indexOf("advisory:course-catalogue");
    const roomIdx = lockOrder.indexOf("advisory:planned-room-schedule");
    const planningIdx = lockOrder.indexOf("advisory:session-planning");
    const tuteeAIdx = lockOrder.indexOf("advisory:tutee:tutee-a");
    const tuteeZIdx = lockOrder.indexOf("advisory:tutee:tutee-z");
    const flagIdx = lockOrder.indexOf("advisory:session-flag:sess-1");

    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(usernameIdx).toBeGreaterThan(periodIdx);
    expect(profileIdx).toBeGreaterThan(usernameIdx);
    expect(catalogueIdx).toBeGreaterThan(profileIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    expect(tuteeAIdx).toBeGreaterThan(planningIdx);
    expect(tuteeZIdx).toBeGreaterThan(tuteeAIdx);
    expect(flagIdx).toBeGreaterThan(tuteeZIdx);

    // Withheld AUTO RED card issued and syncPunishmentRemoval invoked with canonical execution target ("tutee-a") and prelockedProfiles: true
    expect(createdCards).toEqual([
      {
        tuteeId: "tutee-z",
        color: "RED",
        source: "AUTO",
        reason: "Unexcused absence (auto-issued).",
        reviewStatus: "VALID",
        issuedByTutorId: "tutor-1",
        sessionId: "sess-1",
      },
    ]);
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(
      expect.anything(),
      "tutee-a",
      { prelockedProfiles: true },
    );

    // Crew patrol discrepancy (2 present vs ONE observed) replaced DISMISSED sentinel with a fresh PENDING crew flag
    expect(deletedFlagIds).toEqual([flagState.id]);
    expect(createdCrewFlags).toEqual([
      {
        sessionId: "sess-1",
        tutorId: "tutor-1",
        expected: 2,
        observed: 1,
      },
    ]);
  });

  it("keeps DISMISSED submission-warning flag intact when no crew patrol discrepancy exists, then replaces it with a fresh PENDING crew flag when a later patrol undercounts", async () => {
    const flagRow = {
      id: "flag-1",
      sessionId: "sess-1",
      state: "DISMISSED" as string,
      expected: -1,
      observed: -1,
      resolvedAt: new Date("2026-09-01T03:00:00Z") as Date | null,
      resolvedById: "head-1" as string | null,
      resolvedByName: "Head" as string | null,
      decisionNote: "Approved" as string | null,
    };
    let observations: Array<{
      id: string;
      patrolId: string;
      headcount: "ZERO" | "ONE" | "TWO" | "THREE" | "FOUR_PLUS";
      observedAt: Date;
    }> = [];

    const deleteSpy = vi.fn(async () => ({}));
    const createSpy = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "flag-2-fresh",
      state: "PENDING",
      ...data,
    }));
    const tx = {
      $executeRaw: vi.fn(async () => 0),
      session: {
        findUnique: vi.fn(async () => ({
          id: "sess-1",
          tutorId: "tutor-1",
          tutorStatus: "PRESENT",
          online: false,
          actualRoomId: "room-101",
          date: new Date("2026-09-01T00:00:00Z"),
          startMin: 540,
          endMin: 585,
          mergeGroupId: null,
        })),
      },
      sessionFlag: {
        findUnique: vi.fn(async () => ({
          id: flagRow.id,
          state: flagRow.state,
          expected: flagRow.expected,
        })),
        delete: deleteSpy,
        create: createSpy,
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(flagRow, data);
          return { ...flagRow };
        }),
      },
      sessionTutee: {
        findMany: vi.fn(async () => [{ tuteeId: "t1" }, { tuteeId: "t2" }]),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({
          id: "program",
          timeZone: "Asia/Shanghai",
        })),
      },
      patrolObservation: {
        findMany: vi.fn(async () => observations),
      },
      importedRecordProvenance: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
    } as unknown as TransactionDb;

    // No patrols yet -> DISMISSED sentinel row is preserved (not deleted)
    const first = await syncSessionFlag(tx, "sess-1");
    expect(first).toEqual({ flagged: false });
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
    expect(flagRow.state).toBe("DISMISSED");
    expect(flagRow.expected).toBe(-1);

    // Later patrol observes ZERO students -> deletes old DISMISSED sentinel and creates fresh PENDING crew flag
    observations = [
      {
        id: "obs-late",
        patrolId: "p-late",
        headcount: "ZERO",
        observedAt: new Date("2026-09-01T01:15:00Z"),
      },
    ];
    const second = await syncSessionFlag(tx, "sess-1");
    expect(second).toEqual({ flagged: true });
    expect(deleteSpy).toHaveBeenCalledWith({ where: { id: "flag-1" } });
    expect(createSpy).toHaveBeenCalledWith({
      data: {
        sessionId: "sess-1",
        tutorId: "tutor-1",
        expected: 2,
        observed: 0,
      },
    });
  });
});

describe("#1106 admin.crewRoster multi-hop merge attribution and crewSummary/crewRoster void/merge filters", () => {
  it("resolveMergedSurvivorId walks arbitrary multi-hop chains and breaks cycles safely", () => {
    const map = new Map([
      ["a", "b"],
      ["b", "c"],
      ["c", "d"],
      ["loop1", "loop2"],
      ["loop2", "loop1"],
      ["self", "self"],
    ]);
    expect(resolveMergedSurvivorId("a", map)).toBe("d");
    expect(resolveMergedSurvivorId("b", map)).toBe("d");
    expect(resolveMergedSurvivorId("d", map)).toBe("d");
    expect(resolveMergedSurvivorId("loop1", map)).toBeNull();
    expect(resolveMergedSurvivorId("self", map)).toBeNull();
  });

  it("attributes multi-hop A -> B -> C patrols to survivor C and filters merged/recovery-voided crew in crewRoster and crewSummary", async () => {
    const userFindManyArgs: unknown[] = [];
    const userCountArgs: unknown[] = [];

    const client = {
      user: {
        findUnique: vi.fn(async () => HEAD_ACCOUNT),
        findMany: vi.fn(async (args: { where?: Record<string, unknown> }) => {
          userFindManyArgs.push(args);
          if (args.where && "mergedIntoId" in args.where && args.where.mergedIntoId !== null) {
            // Retired users chain: A -> B -> C, plus a cycle X <-> Y
            return [
              { id: "user-a", mergedIntoId: "user-b" },
              { id: "user-b", mergedIntoId: "user-c" },
              { id: "cycle-x", mergedIntoId: "cycle-y" },
              { id: "cycle-y", mergedIntoId: "cycle-x" },
            ];
          }
          // Active non-merged, non-voided crew users
          return [
            {
              id: "user-c",
              name: "Survivor C",
              username: "survivorc",
              role: "CREW",
              crewStatus: "ACTIVE",
              tutor: null,
            },
          ];
        }),
        count: vi.fn(async (args: unknown) => {
          userCountArgs.push(args);
          return 1;
        }),
      },
      term: {
        findFirst: vi.fn(async () => ({
          id: "term-1",
          schoolYear: "26-27",
          quarter: "Q1",
        })),
        findMany: vi.fn(async () => [{ id: "term-1" }]),
      },
      patrol: {
        groupBy: vi.fn(async () => [
          { crewUserId: "user-a", _sum: { hours: 1.5 }, _count: { _all: 3 } },
          { crewUserId: "user-b", _sum: { hours: 0.5 }, _count: { _all: 1 } },
          { crewUserId: "user-c", _sum: { hours: 1.0 }, _count: { _all: 2 } },
          { crewUserId: "cycle-x", _sum: { hours: 2.0 }, _count: { _all: 4 } },
        ]),
        aggregate: vi.fn(async () => ({
          _sum: { hours: 3.0 },
          _count: { _all: 6 },
        })),
      },
      sessionFlag: { count: vi.fn(async () => 0) },
      crewApplication: { count: vi.fn(async () => 0) },
      crewStatusRequest: { count: vi.fn(async () => 0) },
    };

    const caller = createRouterCaller({
      db: client as unknown as typeof database,
      headers: new Headers(),
      session: HEAD_SESSION,
    }).admin;

    const roster = await caller.crewRoster();
    expect(userFindManyArgs[0]).toMatchObject({
      where: {
        crewStatus: { not: null },
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    });
    expect(roster).toEqual([
      {
        id: "user-c",
        name: "Survivor C",
        canonicalName: "Survivor C",
        username: "survivorc",
        tutor: null,
        crewOnly: true,
        status: "ACTIVE",
        patrols: 6,
        hours: 3.0,
      },
    ]);

    const summary = await caller.crewSummary();
    expect(userCountArgs[0]).toEqual({
      where: {
        crewStatus: "ACTIVE",
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    });
    expect(summary.members).toBe(1);
  });
});
