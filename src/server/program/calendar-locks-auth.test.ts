import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const events: string[] = [];
const ensureWindowCalls: Array<{
  now: Date;
  options: { force?: boolean; prelockedUsers?: boolean } | undefined;
}> = [];

vi.mock("~/server/transactions", () => ({
  inTransaction: vi.fn(
    async (db: TransactionDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db),
  ),
  lockEntity: vi.fn(async (_tx: TransactionDb, key: string) => {
    events.push(`lockEntity:${key}`);
  }),
}));

vi.mock("~/server/session-planning", () => ({
  lockPlanningEntry: vi.fn(
    async (_tx: TransactionDb, actorIds: readonly string[] = []) => {
      events.push("lockEntity:program:period");
      events.push("lockUsernameNamespace");
      events.push(`lockActivePlanningUsers:[${[...actorIds].sort().join(",")}]`);
      events.push("lockPlannedRoomSchedule");
      events.push("lockEntity:session-planning");
    },
  ),
  lockSessionPlanning: vi.fn(async () => {
    events.push("lockPlannedRoomSchedule");
    events.push("lockEntity:session-planning");
  }),
  ensureSessionPlanningWindow: vi.fn(
    async (
      _tx: TransactionDb,
      now: Date,
      options?: { force?: boolean; prelockedUsers?: boolean },
    ) => {
      events.push(
        `ensureSessionPlanningWindow:prelockedUsers=${Boolean(options?.prelockedUsers)}`,
      );
      ensureWindowCalls.push({ now, options });
      return {
        start: "2026-11-02",
        end: "2026-11-15",
        prepareEnd: "2026-11-15",
        timeZone: "Asia/Shanghai",
        unavailable: 0,
        normalized: 0,
      };
    },
  ),
}));

vi.mock("~/server/school-calendar-notifications", () => ({
  notifySchoolCalendarChange: vi.fn(async () => {
    events.push("notifySchoolCalendarChange");
  }),
}));

vi.mock("./calendar-policy-history", () => ({
  assertCalendarPolicyHistoryIntegrity: vi.fn(async () => {
    events.push("assertCalendarPolicyHistoryIntegrity");
  }),
}));

import {
  lockSchoolCalendarHoliday,
  lockSchoolCalendarHolidayReset,
  lockSchoolCalendarHolidayUpdate,
  resetSchoolCalendar,
  resetSchoolCalendarHoliday,
  saveSchoolCalendar,
  saveSchoolCalendarHoliday,
  updateSchoolCalendarHoliday,
} from "./school-calendar";
import { removeProgramCalendar, saveProgramCalendar } from "./calendar";

type ActorRow = {
  role: "HEAD" | "ADMIN" | "COORDINATOR" | "TUTOR" | "VIEWER";
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
} | null;

function createMockDb(actor: ActorRow) {
  const schoolDays = new Map<
    string,
    {
      date: string;
      isSchoolDay: boolean;
      timetableWeekday: number | null;
      note: string;
      active: boolean;
      version: number;
      scheduleRevision: number;
    }
  >();
  const programDays = new Map<
    string,
    {
      date: string;
      endDate: string;
      reason: string;
      schedulingEffect: "NOTICE" | "PAUSE_REGULAR";
      active: boolean;
      version: number;
    }
  >();
  let writes = 0;

  const db = {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        events.push(`user.findUnique:${where.id}`);
        return actor;
      }),
    },
    schoolCalendarDay: {
      findUnique: vi.fn(async ({ where }: { where: { date: string } }) => {
        events.push(`schoolCalendarDay.findUnique:${where.date}`);
        return schoolDays.get(where.date) ?? null;
      }),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { date: { gte?: string; lte?: string; in?: string[] } };
        }) => {
          events.push("schoolCalendarDay.findMany");
          return [...schoolDays.values()]
            .filter((row) => {
              if (where.date.in) return where.date.in.includes(row.date);
              return (
                (!where.date.gte || row.date >= where.date.gte) &&
                (!where.date.lte || row.date <= where.date.lte)
              );
            })
            .sort((a, b) => a.date.localeCompare(b.date));
        },
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { date: string };
          create: {
            date: string;
            isSchoolDay: boolean;
            timetableWeekday: number | null;
            note: string;
          };
          update: {
            isSchoolDay: boolean;
            timetableWeekday: number | null;
            note: string;
          };
        }) => {
          writes += 1;
          const prev = schoolDays.get(where.date);
          const saved = prev
            ? {
                ...prev,
                ...update,
                active: true,
                version: prev.version + 1,
                scheduleRevision: prev.scheduleRevision + 1,
              }
            : {
                ...create,
                active: true,
                version: 1,
                scheduleRevision: 1,
              };
          schoolDays.set(where.date, saved);
          return saved;
        },
      ),
      update: vi.fn(
        async ({
          where,
        }: {
          where: { date: string };
          data: { active: boolean };
        }) => {
          writes += 1;
          const prev = schoolDays.get(where.date)!;
          const saved = {
            ...prev,
            active: false,
            version: prev.version + 1,
            scheduleRevision: prev.scheduleRevision + 1,
          };
          schoolDays.set(where.date, saved);
          return saved;
        },
      ),
    },
    auditLog: {
      create: vi.fn(async () => {
        writes += 1;
        return { id: "audit-1" };
      }),
    },
    programCalendarDay: {
      findUnique: vi.fn(async ({ where }: { where: { date: string } }) => {
        return programDays.get(where.date) ?? null;
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { date: string };
          create: {
            date: string;
            endDate: string;
            reason: string;
            schedulingEffect: "NOTICE" | "PAUSE_REGULAR";
          };
          update: {
            endDate: string;
            reason: string;
            schedulingEffect: "NOTICE" | "PAUSE_REGULAR";
          };
        }) => {
          writes += 1;
          const prev = programDays.get(where.date);
          const saved = prev
            ? { ...prev, ...update, active: true, version: prev.version + 1 }
            : { ...create, active: true, version: 1 };
          programDays.set(where.date, saved);
          return saved;
        },
      ),
      update: vi.fn(async ({ where }: { where: { date: string } }) => {
        writes += 1;
        const prev = programDays.get(where.date)!;
        const saved = { ...prev, active: false, version: prev.version + 1 };
        programDays.set(where.date, saved);
        return saved;
      }),
    },
    programCalendarPolicyRevision: {
      findFirstOrThrow: vi.fn(async () => ({
        id: 1,
        effectiveAt: new Date("2026-11-01T00:00:00Z"),
      })),
    },
  };

  return {
    db: db as unknown as DomainDb,
    schoolDays,
    programDays,
    getWrites: () => writes,
  };
}

const LIVE_ADMIN: ActorRow = {
  role: "ADMIN",
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
};

const INVALID_ACTORS: Array<[string, ActorRow]> = [
  ["missing user", null],
  ["demoted COORDINATOR", { ...LIVE_ADMIN, role: "COORDINATOR" }],
  ["demoted TUTOR", { ...LIVE_ADMIN, role: "TUTOR" }],
  ["demoted VIEWER", { ...LIVE_ADMIN, role: "VIEWER" }],
  ["suspended admin", { ...LIVE_ADMIN, suspendedAt: new Date("2026-10-01T00:00:00Z") }],
  ["merged admin", { ...LIVE_ADMIN, mergedIntoId: "other-user" }],
  ["recovery-voided admin", { ...LIVE_ADMIN, recoveryVoidedAt: new Date("2026-10-01T00:00:00Z") }],
];

function expectCanonicalOrder(expectedDateLocks: string[], actorId?: string) {
  const expectedPrefix = [
    "lockEntity:program:period",
    "lockUsernameNamespace",
    `lockActivePlanningUsers:[${actorId ?? ""}]`,
    "lockPlannedRoomSchedule",
    "lockEntity:session-planning",
  ];
  expect(events.slice(0, expectedPrefix.length)).toEqual(expectedPrefix);
  for (const dateLock of expectedDateLocks) {
    const idx = events.indexOf(dateLock);
    expect(idx).toBeGreaterThan(events.indexOf("lockEntity:session-planning"));
  }
  const planningIdx = events.indexOf(
    "ensureSessionPlanningWindow:prelockedUsers=true",
  );
  expect(planningIdx).toBeGreaterThan(
    events.indexOf("lockEntity:session-planning"),
  );
  expect(ensureWindowCalls).toHaveLength(1);
  expect(ensureWindowCalls[0]?.options).toEqual({ prelockedUsers: true });
}

beforeEach(() => {
  events.length = 0;
  ensureWindowCalls.length = 0;
});

describe("canonical lock ordering for school-calendar.ts and program/calendar.ts (#1101, #1139)", () => {
  it("saveSchoolCalendar locks in canonical order and passes prelockedUsers: true", async () => {
    const { db } = createMockDb(LIVE_ADMIN);
    await saveSchoolCalendar(
      db,
      {
        date: "2026-11-04",
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Holiday",
        expectedVersion: 0,
      },
      "admin-1",
    );
    expectCanonicalOrder(["lockEntity:school-calendar:2026-11-04"], "admin-1");
    expect(events.indexOf("user.findUnique:admin-1")).toBeGreaterThan(
      events.indexOf("lockEntity:school-calendar:2026-11-04"),
    );
  });

  it("saveSchoolCalendarHoliday locks in canonical order and passes prelockedUsers: true", async () => {
    const { db } = createMockDb(LIVE_ADMIN);
    await saveSchoolCalendarHoliday(
      db,
      {
        from: "2026-11-04",
        to: "2026-11-05",
        note: "Break",
        expectedVersions: [
          { date: "2026-11-04", version: 0 },
          { date: "2026-11-05", version: 0 },
        ],
      },
      "admin-1",
    );
    expectCanonicalOrder(
      [
        "lockEntity:school-calendar:2026-11-04",
        "lockEntity:school-calendar:2026-11-05",
      ],
      "admin-1",
    );
  });

  it("updateSchoolCalendarHoliday locks in canonical order and passes prelockedUsers: true", async () => {
    const { db, schoolDays } = createMockDb(LIVE_ADMIN);
    schoolDays.set("2026-11-04", {
      date: "2026-11-04",
      isSchoolDay: false,
      timetableWeekday: null,
      note: "Break",
      active: true,
      version: 1,
      scheduleRevision: 1,
    });
    await updateSchoolCalendarHoliday(
      db,
      {
        originalFrom: "2026-11-04",
        originalTo: "2026-11-04",
        from: "2026-11-05",
        to: "2026-11-05",
        note: "Moved break",
        expectedVersions: [
          { date: "2026-11-04", version: 1 },
          { date: "2026-11-05", version: 0 },
        ],
      },
      "admin-1",
    );
    expectCanonicalOrder(
      [
        "lockEntity:school-calendar:2026-11-04",
        "lockEntity:school-calendar:2026-11-05",
      ],
      "admin-1",
    );
  });

  it("resetSchoolCalendarHoliday locks in canonical order and passes prelockedUsers: true", async () => {
    const { db, schoolDays } = createMockDb(LIVE_ADMIN);
    schoolDays.set("2026-11-04", {
      date: "2026-11-04",
      isSchoolDay: false,
      timetableWeekday: null,
      note: "Break",
      active: true,
      version: 1,
      scheduleRevision: 1,
    });
    await resetSchoolCalendarHoliday(
      db,
      {
        from: "2026-11-04",
        to: "2026-11-04",
        expectedVersions: [{ date: "2026-11-04", version: 1 }],
      },
      "admin-1",
    );
    expectCanonicalOrder(["lockEntity:school-calendar:2026-11-04"], "admin-1");
  });

  it("resetSchoolCalendar locks in canonical order and passes prelockedUsers: true", async () => {
    const { db, schoolDays } = createMockDb(LIVE_ADMIN);
    schoolDays.set("2026-11-04", {
      date: "2026-11-04",
      isSchoolDay: false,
      timetableWeekday: null,
      note: "Break",
      active: true,
      version: 1,
      scheduleRevision: 1,
    });
    await resetSchoolCalendar(
      db,
      { date: "2026-11-04", expectedVersion: 1 },
      "admin-1",
    );
    expectCanonicalOrder(["lockEntity:school-calendar:2026-11-04"], "admin-1");
  });

  it("saveProgramCalendar locks in canonical order and passes prelockedUsers: true", async () => {
    const { db } = createMockDb(LIVE_ADMIN);
    await saveProgramCalendar(
      db,
      {
        date: "2026-11-04",
        endDate: "2026-11-05",
        reason: "Exam week",
        schedulingEffect: "PAUSE_REGULAR",
        expectedVersion: 0,
      },
      "admin-1",
    );
    expectCanonicalOrder(["lockEntity:program-calendar:2026-11-04"], "admin-1");
    expect(events.indexOf("user.findUnique:admin-1")).toBeGreaterThan(
      events.indexOf("lockEntity:program-calendar:2026-11-04"),
    );
  });

  it("removeProgramCalendar locks in canonical order and passes prelockedUsers: true", async () => {
    const { db, programDays } = createMockDb(LIVE_ADMIN);
    programDays.set("2026-11-04", {
      date: "2026-11-04",
      endDate: "2026-11-05",
      reason: "Exam week",
      schedulingEffect: "PAUSE_REGULAR",
      active: true,
      version: 1,
    });
    await removeProgramCalendar(
      db,
      { date: "2026-11-04", expectedVersion: 1 },
      "admin-1",
    );
    expectCanonicalOrder(["lockEntity:program-calendar:2026-11-04"], "admin-1");
  });
});

describe("post-lock live ADMIN/HEAD actor verification (#1139)", () => {
  it.each(INVALID_ACTORS)(
    "rejects %s across all five school-calendar mutations and both program-calendar mutations with zero writes",
    async (_label, actor) => {
      const { db, schoolDays, programDays, getWrites } = createMockDb(actor);
      schoolDays.set("2026-11-04", {
        date: "2026-11-04",
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Break",
        active: true,
        version: 1,
        scheduleRevision: 1,
      });
      programDays.set("2026-11-04", {
        date: "2026-11-04",
        endDate: "2026-11-04",
        reason: "Pause",
        schedulingEffect: "PAUSE_REGULAR",
        active: true,
        version: 1,
      });

      await expect(
        saveSchoolCalendar(
          db,
          {
            date: "2026-11-04",
            isSchoolDay: false,
            timetableWeekday: null,
            note: "Break",
            expectedVersion: 1,
          },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        saveSchoolCalendarHoliday(
          db,
          {
            from: "2026-11-06",
            to: "2026-11-06",
            note: "Break",
            expectedVersions: [{ date: "2026-11-06", version: 0 }],
          },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        updateSchoolCalendarHoliday(
          db,
          {
            originalFrom: "2026-11-04",
            originalTo: "2026-11-04",
            from: "2026-11-05",
            to: "2026-11-05",
            note: "Break",
            expectedVersions: [
              { date: "2026-11-04", version: 1 },
              { date: "2026-11-05", version: 0 },
            ],
          },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        resetSchoolCalendarHoliday(
          db,
          {
            from: "2026-11-04",
            to: "2026-11-04",
            expectedVersions: [{ date: "2026-11-04", version: 1 }],
          },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        resetSchoolCalendar(
          db,
          { date: "2026-11-04", expectedVersion: 1 },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        saveProgramCalendar(
          db,
          {
            date: "2026-11-06",
            endDate: "2026-11-06",
            reason: "Pause",
            schedulingEffect: "PAUSE_REGULAR",
            expectedVersion: 0,
          },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        removeProgramCalendar(
          db,
          { date: "2026-11-04", expectedVersion: 1 },
          "actor-x",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(getWrites()).toBe(0);
      expect(ensureWindowCalls).toHaveLength(0);
      // Actor authority check runs BEFORE reading calendar rows so rejected actors
      // receive FORBIDDEN even when expectedVersion is stale (no CONFLICT leak).
      expect(events.some((e) => e.startsWith("schoolCalendarDay."))).toBe(false);
    },
  );

  it("allows approvals/Coordinator holiday lock helpers without actorId to skip direct admin check", async () => {
    const { db, schoolDays } = createMockDb(null);
    schoolDays.set("2026-11-04", {
      date: "2026-11-04",
      isSchoolDay: false,
      timetableWeekday: null,
      note: "Break",
      active: true,
      version: 1,
      scheduleRevision: 1,
    });
    const tx: TransactionDb = db;
    await lockSchoolCalendarHoliday(tx, {
      from: "2026-11-05",
      to: "2026-11-05",
      note: "Break",
      expectedVersions: [{ date: "2026-11-05", version: 0 }],
    });
    await lockSchoolCalendarHolidayUpdate(tx, {
      originalFrom: "2026-11-04",
      originalTo: "2026-11-04",
      from: "2026-11-04",
      to: "2026-11-04",
      note: "Updated",
      expectedVersions: [{ date: "2026-11-04", version: 1 }],
    });
    await lockSchoolCalendarHolidayReset(tx, {
      from: "2026-11-04",
      to: "2026-11-04",
      expectedVersions: [{ date: "2026-11-04", version: 1 }],
    });
    expect(events.some((e) => e.startsWith("user.findUnique:"))).toBe(false);
  });
});
