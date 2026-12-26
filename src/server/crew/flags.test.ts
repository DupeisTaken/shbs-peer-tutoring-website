import { expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
import {
  reconsiderSessionFlag,
  syncSessionFlag,
  syncSessionFlags,
} from "./flags";
import { importedRecordKey } from "~/server/imported-records";

type Origin = { entity: string; recordId: string };
function fixture(
  origins: Origin[] = [],
  existing: {
    id: string;
    state: string;
    expected?: number;
    observed?: number;
  } | null = null,
  merged = false,
  tutorStatus: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT" = "PRESENT",
) {
  const session = {
    id: "primary",
    tutorId: "tutor",
    tutorStatus,
    date: new Date("2026-09-01T00:00:00Z"),
    startMin: 600,
    endMin: 660,
    online: false,
    actualRoomId: "room",
    mergeGroupId: merged ? "primary" : null,
  };
  type Filter = { entity: string; recordId: string | { in: string[] } };
  const findOrigins = ({ where }: { where: { OR: Filter[] } }) =>
    origins.filter((origin) =>
      where.OR.some(
        (filter) =>
          filter.entity === origin.entity &&
          (typeof filter.recordId === "string"
            ? filter.recordId === origin.recordId
            : filter.recordId.in.includes(origin.recordId)),
      ),
    );
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    session: {
      findUnique: vi.fn(async () => session),
      findMany: vi.fn(async () => [{ id: "primary" }, { id: "sibling" }]),
    },
    sessionFlag: {
      findUnique: vi.fn(async () => existing),
      update: vi.fn(async () => ({})),
      delete: vi.fn(async () => ({})),
      create: vi.fn(async () => ({})),
    },
    serviceHourAdjustment: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    sessionTutee: {
      findMany: vi.fn(async () => [
        { sessionId: "primary", tuteeId: "one" },
        { sessionId: merged ? "sibling" : "primary", tuteeId: "two" },
      ]),
    },
    programSettings: { findUnique: vi.fn(async () => ({ timeZone: "UTC" })) },
    patrolObservation: {
      findMany: vi.fn(async () => [
        {
          id: "observation",
          patrolId: "patrol",
          headcount: "ZERO",
          observedAt: new Date("2026-09-01T10:15:00Z"),
        },
      ]),
    },
    importedRecordProvenance: {
      findFirst: vi.fn(
        async (args: Parameters<typeof findOrigins>[0]) =>
          findOrigins(args)[0] ?? null,
      ),
      findMany: vi.fn(async (args: Parameters<typeof findOrigins>[0]) =>
        findOrigins(args),
      ),
    },
  };
  return { tx, db: tx as unknown as TransactionDb };
}

it("retains native crew discrepancy detection", async () => {
  const f = fixture();
  expect(await syncSessionFlag(f.db, "primary")).toEqual({ flagged: true });
  expect(f.tx.sessionFlag.create).toHaveBeenCalledExactlyOnceWith({
    data: { sessionId: "primary", tutorId: "tutor", expected: 2, observed: 0 },
  });
});

it.each(["Patrol", "PatrolObservation"])(
  "does not turn an imported %s into new native discrepancy work",
  async (entity) => {
    const f = fixture([
      { entity, recordId: entity === "Patrol" ? "patrol" : "observation" },
    ]);
    expect(await syncSessionFlag(f.db, "primary")).toEqual({ flagged: false });
    expect(f.tx.sessionFlag.create).not.toHaveBeenCalled();
    expect(f.tx.sessionFlag.update).not.toHaveBeenCalled();
  },
);

it.each(["Session", "SessionTutee", "SessionFlag", "ServiceHourAdjustment"])(
  "preserves imported %s evidence during native reconsideration",
  async (entity) => {
    const f = fixture(
      [
        {
          entity,
          recordId:
            entity === "Session"
              ? "primary"
              : entity === "SessionTutee"
                ? importedRecordKey({ sessionId: "primary", tuteeId: "one" }, [
                    "sessionId",
                    "tuteeId",
                  ])
                : entity === "SessionFlag"
                  ? "decision"
                  : "flag:decision",
        },
      ],
      { id: "decision", state: "PENALIZED" },
    );
    await reconsiderSessionFlag(f.db, "primary");
    expect(f.tx.serviceHourAdjustment.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.sessionFlag.update).not.toHaveBeenCalled();
    expect(f.tx.sessionFlag.delete).not.toHaveBeenCalled();
    expect(f.tx.patrolObservation.findMany).not.toHaveBeenCalled();
  },
);

it.each(["Session", "SessionTutee"])(
  "preserves the whole merged block when only a sibling has imported %s evidence",
  async (entity) => {
    const f = fixture(
      [
        {
          entity,
          recordId:
            entity === "Session"
              ? "sibling"
              : importedRecordKey({ sessionId: "sibling", tuteeId: "two" }, [
                  "sessionId",
                  "tuteeId",
                ]),
        },
      ],
      null,
      true,
    );
    expect(await syncSessionFlag(f.db, "primary")).toEqual({ flagged: false });
    expect(f.tx.sessionFlag.create).not.toHaveBeenCalled();
    expect(f.tx.patrolObservation.findMany).not.toHaveBeenCalled();
  },
);

it("still reconsiders native reviewed penalties when actual evidence changes", async () => {
  const f = fixture([], { id: "decision", state: "PENALIZED", expected: 2 });
  await reconsiderSessionFlag(f.db, "primary");
  expect(f.tx.serviceHourAdjustment.deleteMany).toHaveBeenCalledWith({
    where: { id: "flag:decision" },
  });
  expect(f.tx.sessionFlag.update.mock.calls).toMatchObject([
    [
      {
        where: { id: "decision" },
        data: { state: "PENDING", resolvedAt: null },
      },
    ],
  ]);
});

it("preserves submission-warning flags during crew sync and clears them when an admin corrects attendance", async () => {
  const f = fixture([], { id: "warn-flag", state: "PENDING", expected: -1 });
  expect(await syncSessionFlag(f.db, "primary")).toEqual({ flagged: true });
  expect(f.tx.sessionFlag.delete).not.toHaveBeenCalled();
  expect(f.tx.sessionFlag.update).not.toHaveBeenCalled();

  f.tx.sessionFlag.findUnique
    .mockResolvedValueOnce({ id: "warn-flag", state: "PENDING", expected: -1 })
    .mockResolvedValueOnce(null);
  await reconsiderSessionFlag(f.db, "primary");
  expect(f.tx.sessionFlag.delete).toHaveBeenCalledWith({
    where: { id: "warn-flag" },
  });

  // Also treat negative observed sentinel as a submission-warning flag consistently.
  const observedSentinel = fixture([], {
    id: "warn-observed",
    state: "PENDING",
    expected: 0,
    observed: -1,
  });
  expect(await syncSessionFlag(observedSentinel.db, "primary")).toEqual({
    flagged: true,
  });
  expect(observedSentinel.tx.sessionFlag.delete).not.toHaveBeenCalled();
  expect(observedSentinel.tx.sessionFlag.update).not.toHaveBeenCalled();

  observedSentinel.tx.sessionFlag.findUnique
    .mockResolvedValueOnce({
      id: "warn-observed",
      state: "PENDING",
      expected: 0,
      observed: -1,
    })
    .mockResolvedValueOnce(null);
  await reconsiderSessionFlag(observedSentinel.db, "primary");
  expect(observedSentinel.tx.sessionFlag.delete).toHaveBeenCalledWith({
    where: { id: "warn-observed" },
  });
});

it("never raises a crew discrepancy flag on a TUTOR_ABSENT session and clears stale pending crew flags", async () => {
  const absent = fixture([], null, false, "TUTOR_ABSENT");
  expect(await syncSessionFlag(absent.db, "primary")).toEqual({
    flagged: false,
  });
  expect(absent.tx.sessionFlag.create).not.toHaveBeenCalled();
  expect(absent.tx.patrolObservation.findMany).not.toHaveBeenCalled();

  const corrected = fixture(
    [],
    { id: "stale-crew-flag", state: "PENDING", expected: 2 },
    false,
    "TUTOR_ABSENT",
  );
  expect(await syncSessionFlag(corrected.db, "primary")).toEqual({
    flagged: false,
  });
  expect(corrected.tx.sessionFlag.delete).toHaveBeenCalledWith({
    where: { id: "stale-crew-flag" },
  });
});

it("syncSessionFlags acquires all sorted session-flag locks before reading mutable evidence and preserves sentinels, frozen rows, FOUR_PLUS, and merged-primary rules", async () => {
  const events: string[] = [];
  const created: unknown[] = [];
  const deleted: unknown[] = [];
  const updated: unknown[] = [];
  const date = new Date("2026-09-07T00:00:00.000Z");
  const observedAt = new Date("2026-09-07T08:00:00.000Z");

  const tx = {
    $executeRaw: vi.fn(async (_strings: TemplateStringsArray, key: string) => {
      events.push(`lock:${key}`);
      return 1;
    }),
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, key: string) => {
      events.push(`lock:${key}`);
      return [];
    }),
    programSettings: {
      findUnique: vi.fn(async () => ({ timeZone: "Asia/Shanghai" })),
    },
    session: {
      findMany: vi.fn(async (arg: { where: { id?: { in: string[] } } }) => {
        events.push("read:session");
        if (arg.where.id) {
          return [
            // s1: dismissed submission-warning sentinel -> must delete + create fresh ID on discrepancy
            {
              id: "s1",
              tutorId: "t1",
              tutorStatus: "PRESENT",
              online: false,
              actualRoomId: "r1",
              date,
              startMin: 950,
              endMin: 995,
              mergeGroupId: null,
            },
            // s2: frozen imported session -> must stay untouched
            {
              id: "s2",
              tutorId: "t1",
              tutorStatus: "PRESENT",
              online: false,
              actualRoomId: "r1",
              date,
              startMin: 950,
              endMin: 995,
              mergeGroupId: null,
            },
            // s3: non-primary merged sibling -> never carries a crew flag
            {
              id: "s3",
              tutorId: "t1",
              tutorStatus: "PRESENT",
              online: false,
              actualRoomId: "r1",
              date,
              startMin: 950,
              endMin: 995,
              mergeGroupId: "s4",
            },
            // s4: primary merged session with FOUR_PLUS only -> must NOT flag
            {
              id: "s4",
              tutorId: "t1",
              tutorStatus: "PRESENT",
              online: false,
              actualRoomId: "r2",
              date,
              startMin: 950,
              endMin: 995,
              mergeGroupId: "s4",
            },
            // s5: pending negative sentinel -> must stay untouched
            {
              id: "s5",
              tutorId: "t1",
              tutorStatus: "PRESENT",
              online: false,
              actualRoomId: "r1",
              date,
              startMin: 950,
              endMin: 995,
              mergeGroupId: null,
            },
          ];
        }
        return [
          { id: "s3", mergeGroupId: "s4" },
          { id: "s4", mergeGroupId: "s4" },
        ];
      }),
    },
    sessionFlag: {
      findMany: vi.fn(async (arg: { where: { sessionId?: { in: string[] } } }) => {
        events.push("read:sessionFlag");
        if (arg.where.sessionId) {
          return [
            { id: "flag-s1-old", sessionId: "s1", state: "DISMISSED", expected: -1, observed: 0 },
            { id: "flag-s5-warn", sessionId: "s5", state: "PENDING", expected: -1, observed: 0 },
          ];
        }
        return [];
      }),
      delete: vi.fn(async (arg: unknown) => {
        deleted.push(arg);
      }),
      update: vi.fn(async (arg: unknown) => {
        updated.push(arg);
      }),
      create: vi.fn(async (arg: unknown) => {
        created.push(arg);
      }),
    },
    sessionTutee: {
      findMany: vi.fn(async () => {
        events.push("read:sessionTutee");
        return [
          { sessionId: "s1", tuteeId: "stu-1", status: "PRESENT" },
          { sessionId: "s1", tuteeId: "stu-2", status: "PRESENT" },
          { sessionId: "s2", tuteeId: "stu-1", status: "PRESENT" },
          { sessionId: "s4", tuteeId: "stu-1", status: "PRESENT" },
          { sessionId: "s3", tuteeId: "stu-2", status: "PRESENT" },
          { sessionId: "s5", tuteeId: "stu-1", status: "PRESENT" },
        ];
      }),
    },
    importedRecordProvenance: {
      findMany: vi.fn(async (arg: { where: { OR: Array<{ entity: string }> } }) => {
        events.push("read:provenance");
        if (arg.where.OR.some((clause) => clause.entity === "Session")) {
          return [{ entity: "Session", recordId: "s2" }];
        }
        return [];
      }),
    },
    patrolObservation: {
      findMany: vi.fn(async () => {
        events.push("read:patrolObservation");
        return [
          { id: "obs-1", patrolId: "p-1", roomId: "r1", headcount: "ONE", observedAt },
          { id: "obs-2", patrolId: "p-1", roomId: "r2", headcount: "FOUR_PLUS", observedAt },
        ];
      }),
    },
  };
  const db = {
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as Parameters<typeof syncSessionFlags>[0];

  // Pass unsorted + duplicate IDs to verify sorted deduplicated lock acquisition FIRST.
  const results = await syncSessionFlags(db, ["s5", "s2", "s1", "s4", "s3", "s1"]);

  // First 5 events MUST be the 5 sorted locks, BEFORE any read event!
  expect(events.slice(0, 5)).toEqual([
    "lock:session-flag:s1",
    "lock:session-flag:s2",
    "lock:session-flag:s3",
    "lock:session-flag:s4",
    "lock:session-flag:s5",
  ]);
  expect(events.slice(5).every((e) => e.startsWith("read:"))).toBe(true);

  expect(results.get("s1")).toEqual({ flagged: true });
  expect(results.get("s2")).toEqual({ flagged: false });
  expect(results.get("s3")).toEqual({ flagged: false });
  expect(results.get("s4")).toEqual({ flagged: false });
  expect(results.get("s5")).toEqual({ flagged: true });

  // Dismissed sentinel replaced with fresh create (delete old + create new, never update).
  expect(deleted).toEqual([{ where: { id: "flag-s1-old" } }]);
  expect(created).toEqual([
    { data: { sessionId: "s1", tutorId: "t1", expected: 2, observed: 1 } },
  ]);
  expect(updated).toEqual([]);
});

it("syncSessionFlags respects sibling submission-credit holds and imported SessionTutee, PatrolObservation, Patrol, and ServiceHourAdjustment provenance", async () => {
  const created: unknown[] = [];
  const deleted: unknown[] = [];
  const updated: unknown[] = [];
  const date = new Date("2026-09-07T00:00:00.000Z");
  const observedAt = new Date("2026-09-07T08:00:00.000Z");

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    programSettings: {
      findUnique: vi.fn(async () => ({ timeZone: "Asia/Shanghai" })),
    },
    session: {
      findMany: vi.fn(async (arg: { where: { id?: { in: string[] } } }) => {
        if (arg.where.id) {
          return [
            // m-primary: merged primary with undercount, BUT sibling m-sib holds submission credit -> must clear existing non-sentinel flag!
            { id: "m-primary", tutorId: "t1", tutorStatus: "PRESENT", online: false, actualRoomId: "r1", date, startMin: 950, endMin: 995, mergeGroupId: "m-primary" },
            // imp-att: frozen via imported SessionTutee -> untouched
            { id: "imp-att", tutorId: "t1", tutorStatus: "PRESENT", online: false, actualRoomId: "r1", date, startMin: 950, endMin: 995, mergeGroupId: null },
            // imp-adj: frozen via imported ServiceHourAdjustment (flag:flag-imp-adj) -> untouched
            { id: "imp-adj", tutorId: "t1", tutorStatus: "PRESENT", online: false, actualRoomId: "r1", date, startMin: 950, endMin: 995, mergeGroupId: null },
            // imp-obs: only observations in r2 are imported PatrolObservation & imported Patrol -> must NOT flag!
            { id: "imp-obs", tutorId: "t1", tutorStatus: "PRESENT", online: false, actualRoomId: "r2", date, startMin: 950, endMin: 995, mergeGroupId: null },
          ];
        }
        return [
          { id: "m-primary", mergeGroupId: "m-primary" },
          { id: "m-sib", mergeGroupId: "m-primary" },
        ];
      }),
    },
    sessionFlag: {
      findMany: vi.fn(async (arg: { where: { sessionId?: { in: string[] } } }) => {
        if (arg.where.sessionId) {
          return [
            { id: "flag-m-primary", sessionId: "m-primary", state: "PENDING", expected: 2, observed: 1 },
            { id: "flag-imp-adj", sessionId: "imp-adj", state: "PENDING", expected: 2, observed: 1 },
          ];
        }
        // Sibling flag query for merged primaries: m-sib holds submission credit!
        return [
          {
            sessionId: "m-sib",
            state: "PENDING",
            expected: -1,
            observed: 0,
            session: { mergeGroupId: "m-primary" },
          },
        ];
      }),
      delete: vi.fn(async (arg: unknown) => { deleted.push(arg); }),
      update: vi.fn(async (arg: unknown) => { updated.push(arg); }),
      create: vi.fn(async (arg: unknown) => { created.push(arg); }),
    },
    sessionTutee: {
      findMany: vi.fn(async () => [
        { sessionId: "m-primary", tuteeId: "stu-1", status: "PRESENT" },
        { sessionId: "m-sib", tuteeId: "stu-2", status: "PRESENT" },
        { sessionId: "imp-att", tuteeId: "stu-1", status: "PRESENT" },
        { sessionId: "imp-att", tuteeId: "stu-2", status: "PRESENT" },
        { sessionId: "imp-adj", tuteeId: "stu-1", status: "PRESENT" },
        { sessionId: "imp-adj", tuteeId: "stu-2", status: "PRESENT" },
        { sessionId: "imp-obs", tuteeId: "stu-1", status: "PRESENT" },
        { sessionId: "imp-obs", tuteeId: "stu-2", status: "PRESENT" },
      ]),
    },
    importedRecordProvenance: {
      findMany: vi.fn(async (arg: { where: { OR: Array<{ entity: string }> } }) => {
        if (arg.where.OR.some((clause) => clause.entity === "SessionTutee")) {
          return [
            {
              entity: "SessionTutee",
              recordId: importedRecordKey(
                { sessionId: "imp-att", tuteeId: "stu-1" },
                ["sessionId", "tuteeId"],
              ),
            },
            { entity: "ServiceHourAdjustment", recordId: "flag:flag-imp-adj" },
          ];
        }
        return [
          { entity: "PatrolObservation", recordId: "obs-archived" },
          { entity: "Patrol", recordId: "patrol-archived" },
        ];
      }),
    },
    patrolObservation: {
      findMany: vi.fn(async () => [
        { id: "obs-live", patrolId: "patrol-live", roomId: "r1", headcount: "ZERO", observedAt },
        { id: "obs-archived", patrolId: "patrol-live", roomId: "r2", headcount: "ZERO", observedAt },
        { id: "obs-from-archived-patrol", patrolId: "patrol-archived", roomId: "r2", headcount: "ZERO", observedAt },
      ]),
    },
  };
  const db = {
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as Parameters<typeof syncSessionFlags>[0];

  const res = await syncSessionFlags(db, ["m-primary", "imp-att", "imp-adj", "imp-obs"]);
  expect(res.get("m-primary")).toEqual({ flagged: false });
  expect(res.get("imp-att")).toEqual({ flagged: false });
  expect(res.get("imp-adj")).toEqual({ flagged: false });
  expect(res.get("imp-obs")).toEqual({ flagged: false });
  // Only m-primary's non-sentinel flag is cleared; imp-adj's frozen flag is NOT deleted or updated, and zero flags created.
  expect(deleted).toEqual([{ where: { id: "flag-m-primary" } }]);
  expect(created).toEqual([]);
  expect(updated).toEqual([]);
});
