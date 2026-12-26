import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import type * as RoomBookingsModule from "~/server/room-bookings";
import type * as SessionPlanningModule from "~/server/session-planning";

const audit = vi.hoisted(() => ({ fail: false }));
const restoreMocks = vi.hoisted(() => ({
  sourceParticipationError: null as ((tutorId: string) => Error | null) | null,
  tutorScheduleError: null as ((pairingId: string) => Error | null) | null,
  plannedRoomError: null as ((pairingId: string) => Error | null) | null,
  weeklyError: null as ((pairingId: string) => Error | null) | null,
  seenExcludeIds: [] as string[][],
}));
vi.mock("~/server/recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: async (
    _tx: unknown,
    _source: unknown,
    _actor: unknown,
    work: () => Promise<unknown>,
  ) => work(),
}));
vi.mock("~/server/recovery/checkpoint-context", () => ({
  withAutomaticRecoveryCheckpoint: async (
    _tx: unknown,
    _source: unknown,
    _actor: unknown,
    work: () => Promise<unknown>,
  ) => work(),
}));
vi.mock("~/server/audit/evidence", () => ({
  recordDomainAudit: async () => {
    if (audit.fail) throw new Error("Synthetic audit failure");
  },
}));
vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: async (
    _tx: unknown,
    _kind: string,
    tutorId: string,
  ) => {
    const err = restoreMocks.sourceParticipationError?.(tutorId);
    if (err) throw err;
    return { sourceUserIds: [] };
  },
}));
vi.mock("~/server/tutor-scheduling", () => ({
  assertTutorScheduleAvailable: async (
    _tx: unknown,
    input: { id?: string; excludePairingIds?: string[] },
  ) => {
    if (input.excludePairingIds)
      restoreMocks.seenExcludeIds.push(input.excludePairingIds);
    const err = input.id ? restoreMocks.tutorScheduleError?.(input.id) : null;
    if (err) throw err;
  },
}));
vi.mock("~/server/room-bookings", async (importOriginal) => {
  const actual = await importOriginal<typeof RoomBookingsModule>();
  return {
    ...actual,
    assertPlannedRoomAvailable: async (
      _tx: unknown,
      input: { id?: string },
    ) => {
      const err = input.id ? restoreMocks.plannedRoomError?.(input.id) : null;
      if (err) throw err;
    },
  };
});
const sessionPlanningMocks = vi.hoisted(() => ({
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
}));

vi.mock("~/server/session-planning", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionPlanningModule>();
  return {
    ...actual,
    invalidateSessionPlansForPairings:
      sessionPlanningMocks.invalidateSessionPlansForPairings,
    assertSessionPlanningWeeklyAvailable: async (
      _tx: unknown,
      input: { id?: string },
    ) => {
      const err = input.id ? restoreMocks.weeklyError?.(input.id) : null;
      if (err) throw err;
    },
  };
});

import {
  finalizeDueOptOuts,
  finalizeRemoval,
  isCombinedGroupRestorationEligible,
  restorationPairings,
} from "./removal";

type Notice = { userId: string; event: string; link: string; context: unknown };
type State = {
  status: string;
  request: {
    id: string;
    tuteeId: string;
    state: string;
    pairingId: string;
    requestedByTutorId: string;
  };
  links: Array<{
    pairingId: string;
    pairing: { tutor: { user: { id: string } | null } };
  }>;
  notices: Notice[];
};

/** Only checkpoint bookkeeping is mocked; the writer, source wrapper and audience
 * query execute against a rollback-capable, database-free transaction adapter. */
function fixture(role: "ADMIN" | "HEAD", overlap = true, raceClaim = false) {
  const users = [
    {
      id: "dual",
      role,
      suspendedAt: null as Date | null,
      mergedIntoId: null as string | null,
    },
    {
      id: "manager",
      role: role === "ADMIN" ? "HEAD" : "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
    },
    {
      id: "suspended",
      role: "ADMIN",
      suspendedAt: new Date(),
      mergedIntoId: null,
    },
    { id: "merged", role: "HEAD", suspendedAt: null, mergedIntoId: "manager" },
  ];
  const state: State = {
    status: "ACTIVE",
    request: {
      id: "removal",
      tuteeId: "learner",
      state: "PENDING",
      pairingId: "p1",
      requestedByTutorId: "tutor",
    },
    links: ["tutor", "tutor", overlap ? "dual" : "second-tutor", null].map(
      (id, i) => ({
        pairingId: `p${i + 1}`,
        pairing: { tutor: { user: id ? { id } : null } },
      }),
    ),
    notices: [],
  };
  const query = vi.fn(
    async (_query: TemplateStringsArray, ..._values: unknown[]) => [],
  );
  const managers = vi.fn(async () =>
    users.filter((user) => !user.suspendedAt && !user.mergedIntoId),
  );
  const insert = vi.fn();
  function client(current: State) {
    return {
      $queryRaw: query,
      $executeRaw: vi.fn().mockResolvedValue(0),
      term: { findFirst: async () => null },
      pairingExecutionSuccessor: { findMany: async () => [] },
      pairing: {
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
      },
      pairingGroup: { deleteMany: async () => ({ count: 0 }) },
      user: { findMany: managers },
      tutee: {
        findUniqueOrThrow: async () => ({
          id: "learner",
          englishName: "Synthetic Learner",
          status: current.status,
        }),
        update: async ({ data }: { data: { status: string } }) => {
          current.status = data.status;
        },
      },
      pairingTutee: {
        findFirst: async () => ({ tuteeId: "learner" }),
        findMany: async () => current.links,
        deleteMany: async () => {
          current.links = [];
          return { count: 4 };
        },
      },
      tuteeRemovalRequest: {
        findMany: async () =>
          current.request.state === "PENDING" ? [current.request] : [],
        findUnique: async () => ({ ...current.request }),
        update: async ({ data }: { data: { state: string } }) =>
          Object.assign(current.request, data),
        updateMany: async ({
          where,
          data,
        }: {
          where: { id?: string; tuteeId?: string; state?: string };
          data: { state: string };
        }) => {
          if (raceClaim && current.request.state === "PENDING") {
            current.request.state = "RECALLED";
            return { count: 0 };
          }
          if (
            (where.id && where.id !== current.request.id) ||
            (where.tuteeId && where.tuteeId !== current.request.tuteeId) ||
            (where.state && where.state !== current.request.state)
          ) {
            return { count: 0 };
          }
          Object.assign(current.request, data);
          return { count: 1 };
        },
      },
      notification: {
        createMany: async ({ data }: { data: Notice[] }) => {
          insert(data);
          current.notices.push(...data);
          return { count: data.length };
        },
      },
    };
  }
  const db = {
    $transaction: async (work: (tx: TransactionDb) => Promise<unknown>) => {
      const draft = structuredClone(state);
      const result = await work(client(draft) as unknown as TransactionDb);
      Object.assign(state, draft);
      return result;
    },
  } as unknown as DomainDb;
  return { db, state, users, managers, query, insert };
}

beforeEach(() => {
  audit.fail = false;
});

describe("removal notification audience", () => {
  it.each(["ADMIN", "HEAD"] as const)(
    "sends one management copy to an affected %s tutor",
    async (role) => {
      const f = fixture(role);
      expect(await finalizeDueOptOuts(f.db)).toBe(1);
      expect(f.state.notices.map(({ userId, link }) => [userId, link])).toEqual(
        [
          ["tutor", "/dashboard"],
          ["dual", "/admin/tutee-requests"],
          ["manager", "/admin/tutee-requests"],
        ],
      );
      expect(
        f.state.notices.every((notice) => notice.event === "tutee_removed"),
      ).toBe(true);
      expect(
        new Set(f.state.notices.map((notice) => JSON.stringify(notice.context)))
          .size,
      ).toBe(1);
      expect(f.insert).toHaveBeenCalledOnce();
      // One source scope encloses the complete recipient union and restores it once.
      expect(
        f.query.mock.calls.filter(([sql]) =>
          sql.join("").includes("set_config"),
        ),
      ).toHaveLength(2);
      expect(await finalizeDueOptOuts(f.db)).toBe(0);
      expect(f.state.notices).toHaveLength(3);
    },
  );

  it("preserves disjoint audiences and deduplicates multiple affected pairings", async () => {
    const f = fixture("ADMIN", false);
    await finalizeDueOptOuts(f.db);
    expect(f.state.notices).toHaveLength(4);
    expect(new Set(f.state.notices.map((notice) => notice.userId)).size).toBe(
      4,
    );
    expect(
      f.state.notices.find((notice) => notice.userId === "second-tutor")?.link,
    ).toBe("/dashboard");
  });

  it.each(["suspended", "merged"] as const)(
    "does not give a %s manager the management destination",
    async (restriction) => {
      const f = fixture("ADMIN");
      if (restriction === "suspended") f.users[0]!.suspendedAt = new Date();
      else f.users[0]!.mergedIntoId = "manager";
      await finalizeDueOptOuts(f.db);
      expect(
        f.state.notices.find((notice) => notice.userId === "dual")?.link,
      ).toBe("/dashboard");
      expect(
        f.state.notices.some((notice) =>
          ["suspended", "merged"].includes(notice.userId),
        ),
      ).toBe(false);
      expect(f.managers).toHaveBeenCalledWith({
        where: {
          role: { in: ["ADMIN", "HEAD"] },
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
        select: { id: true, role: true },
      });
    },
  );

  it("rolls back roster state and every notice when the removal transaction fails", async () => {
    const f = fixture("HEAD");
    audit.fail = true;
    await expect(finalizeDueOptOuts(f.db)).rejects.toThrow(
      "Synthetic audit failure",
    );
    expect(f.state.status).toBe("ACTIVE");
    expect(f.state.request.state).toBe("PENDING");
    expect(f.state.links).toHaveLength(4);
    expect(f.state.notices).toEqual([]);
  });

  it("does not overwrite a recalled removal or detach pairings when the request is no longer PENDING", async () => {
    // Simulate a concurrent tutor recall committing after the initial due scan
    // but before finalizeRemoval claims the request conditionally.
    const f = fixture("HEAD", true, true);
    expect(await finalizeDueOptOuts(f.db)).toBe(0);
    expect(f.state.request.state).toBe("RECALLED");
    expect(f.state.status).toBe("ACTIVE");
    expect(f.state.links).toHaveLength(4);
    expect(f.state.notices).toEqual([]);
  });

  it("#1137 acquires planned-room-schedule before tutee lock and releases disbanded pairing reservations on finalizeRemoval", async () => {
    const locks: string[] = [];
    const releasedUpdates: Array<{
      where: { id: { in: string[] } };
      data: Record<string, unknown>;
    }> = [];
    const remainingTuteesByPairing: Record<string, { tuteeId: string }[]> = {
      p1: [],
      p2: [{ tuteeId: "peer-active" }],
    };
    const db = {
      $transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(tx),
      tuteeRemovalRequest: {
        findMany: async () => [{ id: "rem-opt", tuteeId: "learner" }],
      },
    };
    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            strings.join("?").includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            locks.push(values[0]);
          }
          return 0;
        },
      ),
      $queryRaw: vi.fn(async () => []),
      term: { findFirst: async () => null },
      pairingExecutionSuccessor: { findMany: async () => [] },
      tuteeRemovalRequest: {
        findMany: async () => [{ id: "rem-opt", tuteeId: "learner" }],
        findUnique: async () => ({
          id: "rem-opt",
          tuteeId: "learner",
          state: "PENDING",
          pairingId: "p1",
          requestedByTutorId: "tutor-1",
        }),
        updateMany: async () => ({ count: 1 }),
      },
      tutee: {
        findUniqueOrThrow: async () => ({
          id: "learner",
          englishName: "Learner",
          status: "ACTIVE",
        }),
        update: async () => ({}),
      },
      pairingTutee: {
        findFirst: async () => ({ tuteeId: "learner" }),
        findMany: async () => [
          { pairingId: "p1", pairing: { tutor: { user: null } } },
          { pairingId: "p2", pairing: { tutor: { user: null } } },
        ],
        deleteMany: async () => ({ count: 2 }),
      },
      pairing: {
        findMany: async () => [
          {
            id: "p1",
            groupId: null,
            scheduleConfirmed: true,
            roomId: "room-101",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            tutees: remainingTuteesByPairing.p1,
          },
          {
            id: "p2",
            groupId: null,
            scheduleConfirmed: true,
            roomId: "room-102",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            tutees: remainingTuteesByPairing.p2,
          },
        ],
        updateMany: vi.fn(
          async (args: {
            where: { id: { in: string[] } };
            data: Record<string, unknown>;
          }) => {
            releasedUpdates.push(args);
            return { count: args.where.id.in.length };
          },
        ),
      },
      pairingGroup: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      user: { findMany: async () => [] },
      notification: { createMany: async () => ({ count: 0 }) },
    };

    sessionPlanningMocks.invalidateSessionPlansForPairings.mockClear();
    expect(await finalizeDueOptOuts(db as unknown as DomainDb)).toBe(1);

    const roomLockIdx = locks.indexOf("planned-room-schedule");
    const planningLockIdx = locks.indexOf("session-planning");
    const tuteeLockIdx = locks.indexOf("tutee:learner");
    expect(roomLockIdx).toBeGreaterThanOrEqual(0);
    expect(planningLockIdx).toBeGreaterThan(roomLockIdx);
    expect(tuteeLockIdx).toBeGreaterThan(planningLockIdx);
    expect(
      sessionPlanningMocks.invalidateSessionPlansForPairings,
    ).toHaveBeenCalledWith(tx, ["p1", "p2"], expect.any(Date), {
      prelockedUsers: true,
    });

    // Only p1 (now empty) released its room/schedule reservation; p2 still has peer-active.
    expect(releasedUpdates).toHaveLength(1);
    expect(releasedUpdates[0]!.where.id.in).toEqual(["p1"]);
    expect(releasedUpdates[0]!.data).toMatchObject({
      groupId: null,
      scheduleConfirmed: false,
      roomId: null,
      roomNeedsAssignment: false,
      roomShortageKey: null,
    });
  });

  it("#1384 finalizeRemoval preserves excuse red cards for PUNISHMENT removal while invalidating future session plans", async () => {
    sessionPlanningMocks.invalidateSessionPlansForPairings.mockClear();
    const tx = {
      term: { findFirst: async () => null },
      pairingExecutionSuccessor: { findMany: async () => [] },
      tuteeRemovalRequest: {
        updateMany: async () => ({ count: 1 }),
      },
      tutee: {
        findUniqueOrThrow: async () => ({
          id: "learner-punish",
          englishName: "Punished Learner",
          status: "ACTIVE",
        }),
        update: async () => ({}),
      },
      pairingTutee: {
        findMany: async () => [
          { pairingId: "p-1", pairing: { tutor: { user: null } } },
        ],
        deleteMany: async () => ({ count: 1 }),
      },
      pairing: {
        findMany: async () => [],
        updateMany: async () => ({ count: 0 }),
      },
      pairingGroup: { deleteMany: async () => ({ count: 0 }) },
      user: { findMany: async () => [] },
      notification: { createMany: async () => ({ count: 0 }) },
      auditLog: { create: async () => ({}) },
    } as unknown as Parameters<typeof finalizeRemoval>[0];

    await expect(
      finalizeRemoval(tx, "learner-punish", "req-punish", {
        kind: "PUNISHMENT",
      }),
    ).resolves.toBe(true);

    expect(
      sessionPlanningMocks.invalidateSessionPlansForPairings,
    ).toHaveBeenCalledWith(tx, ["p-1"], expect.any(Date), {
      prelockedUsers: true,
      preserveExcuseCardsForTuteeIds: ["learner-punish"],
    });
  });
});

describe("#1104 atomic combined PairingGroup restoration in restorationPairings", () => {
  beforeEach(() => {
    restoreMocks.sourceParticipationError = null;
    restoreMocks.tutorScheduleError = null;
    restoreMocks.plannedRoomError = null;
    restoreMocks.weeklyError = null;
    restoreMocks.seenExcludeIds = [];
  });

  function makePairingRow(overrides: {
    id: string;
    groupId: string | null;
    subject: string;
    tutorId?: string;
    dayOfWeek?: number;
    startMin?: number;
    endMin?: number;
    roomId?: string | null;
    scheduleConfirmed?: boolean;
    tutees?: { tuteeId: string }[];
  }) {
    return {
      id: overrides.id,
      groupId: overrides.groupId,
      tutorId: overrides.tutorId ?? "tutor-1",
      termId: "term-1",
      subject: overrides.subject,
      scheduleConfirmed: overrides.scheduleConfirmed ?? true,
      dayOfWeek: overrides.dayOfWeek ?? 1,
      startMin: overrides.startMin ?? 540,
      endMin: overrides.endMin ?? 585,
      roomId: overrides.roomId !== undefined ? overrides.roomId : "room-1",
      timeSlotId: "slot-1",
      group: overrides.groupId ? { primaryPairingId: "p1" } : null,
      tutor: { id: overrides.tutorId ?? "tutor-1", status: "ACTIVE", user: null },
      tutees: overrides.tutees ?? [],
    };
  }

  function makeRestorationTx(params: {
    candidates: ReturnType<typeof makePairingRow>[];
    liveGroupMembers: ReturnType<typeof makePairingRow>[];
    existing?: ReturnType<typeof makePairingRow>[];
    supersededIds?: string[];
  }): TransactionDb {
    let findManyCall = 0;
    return {
      $executeRaw: vi.fn(async () => 0),
      pairingExecutionSuccessor: {
        findMany: vi.fn(async () =>
          (params.supersededIds ?? []).map((sourcePairingId) => ({
            sourcePairingId,
          })),
        ),
      },
      pairing: {
        findMany: vi.fn(async () => {
          findManyCall += 1;
          if (findManyCall === 1) return params.candidates;
          if (findManyCall === 2) return params.existing ?? [];
          return params.liveGroupMembers;
        }),
      },
    } as unknown as TransactionDb;
  }

  it("(a) skips an entire combined group atomically when one member fails individual eligibility while still restoring unrelated standalone pairings", async () => {
    const p1 = makePairingRow({
      id: "p1",
      groupId: "g1",
      subject: "Math",
      tutees: [{ tuteeId: "peer-1" }],
    });
    const p2 = makePairingRow({
      id: "p2",
      groupId: "g1",
      subject: "Physics",
      tutees: [{ tuteeId: "peer-1" }],
    });
    const solo = makePairingRow({
      id: "s1",
      groupId: null,
      subject: "English",
      dayOfWeek: 3,
      startMin: 600,
      endMin: 645,
      roomId: "room-2",
    });

    restoreMocks.tutorScheduleError = (id) =>
      id === "p2" ? new TRPCError({ code: "CONFLICT", message: "Busy" }) : null;

    const tx = makeRestorationTx({
      candidates: [p1, p2, solo],
      liveGroupMembers: [p1, p2],
    });

    const restored = await restorationPairings(tx, "tutee-1", [
      "p1",
      "p2",
      "s1",
    ]);
    expect(restored.map((row) => row.id)).toEqual(["s1"]);
  });

  it("(b) skips a combined group atomically when a third subject joined the group while the tutee was removed", async () => {
    const p1 = makePairingRow({
      id: "p1",
      groupId: "g1",
      subject: "Math",
      tutees: [{ tuteeId: "peer-1" }],
    });
    const p2 = makePairingRow({
      id: "p2",
      groupId: "g1",
      subject: "Physics",
      tutees: [{ tuteeId: "peer-1" }],
    });
    const p3 = makePairingRow({
      id: "p3",
      groupId: "g1",
      subject: "Chemistry",
      tutees: [{ tuteeId: "peer-1" }],
    });

    const tx = makeRestorationTx({
      candidates: [p1, p2],
      liveGroupMembers: [p1, p2, p3],
    });

    const restored = await restorationPairings(tx, "tutee-1", ["p1", "p2"]);
    expect(restored).toEqual([]);
  });

  it("(c) restores all members of an eligible combined group atomically without false intra-group conflicts", async () => {
    const p1 = makePairingRow({
      id: "p1",
      groupId: "g1",
      subject: "Math",
      tutees: [{ tuteeId: "peer-1" }],
    });
    const p2 = makePairingRow({
      id: "p2",
      groupId: "g1",
      subject: "Physics",
      tutees: [{ tuteeId: "peer-1" }],
    });

    const tx = makeRestorationTx({
      candidates: [p1, p2],
      liveGroupMembers: [p1, p2],
    });

    const restored = await restorationPairings(tx, "tutee-1", ["p1", "p2"]);
    expect(restored.map((row) => row.id)).toEqual(["p1", "p2"]);
    expect(restoreMocks.seenExcludeIds).toEqual([
      ["p1", "p2"],
      ["p2", "p1"],
    ]);
  });

  it("rejects schedule-drifted combined groups via isCombinedGroupRestorationEligible", () => {
    const p1 = makePairingRow({
      id: "p1",
      groupId: "g1",
      subject: "Math",
      startMin: 540,
      endMin: 585,
      tutees: [{ tuteeId: "peer-1" }],
    });
    const p2Drifted = makePairingRow({
      id: "p2",
      groupId: "g1",
      subject: "Physics",
      startMin: 600,
      endMin: 645,
      tutees: [{ tuteeId: "peer-1" }],
    });
    expect(
      isCombinedGroupRestorationEligible({
        tuteeId: "tutee-1",
        requestedPairingIds: new Set(["p1", "p2"]),
        eligibleCandidateIds: new Set(["p1", "p2"]),
        liveMembers: [p1, p2Drifted],
      }),
    ).toBe(false);
  });
});
