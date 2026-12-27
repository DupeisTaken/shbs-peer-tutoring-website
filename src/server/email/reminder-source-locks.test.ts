import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";

const events: string[] = [];

vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(async () => {
    events.push("lockUsernameNamespace");
  }),
}));

vi.mock("~/server/session-planning/source-locks", () => ({
  lockActivePlanningUsers: vi.fn(async () => {
    events.push("lockActivePlanningUsers");
  }),
  lockPlanningSources: vi.fn(async () => {
    events.push("lockPlanningSources");
  }),
}));

const mockReadCohort = vi.fn(async (_tx: unknown, cohortId: string) => {
  events.push(`readCurrentSessionReminderCohort:${cohortId}`);
  return {
    id: cohortId,
    roomId: "room-1",
    plan: { termId: "term-1" },
  };
});

vi.mock("~/server/session-planning", () => ({
  readCurrentSessionReminderCohort: (tx: unknown, cohortId: string) =>
    mockReadCohort(tx, cohortId),
}));

import {
  lockEventReminderSource,
  lockSharedReminderAccountPrefix,
  ReminderSourceBusy,
  trySharedProtocol,
} from "./reminder-source-locks";

function validContext(
  kind:
    | "tutoring_cohort"
    | "tutoring"
    | "tutoring_group"
    | "meeting"
    | "interview",
  sourceId: string,
) {
  return {
    kind,
    sourceId,
    startsAt: "2026-12-03T08:00:00.000Z",
    timeZone: "Asia/Shanghai",
    leadMinutes: 60 as const,
    fingerprint: "a".repeat(64),
    emailDetail: {
      en: "Upcoming session reminder",
      zh: "即将开始的辅导提醒",
    },
  };
}

function createMockTx(options?: {
  busyKey?: string;
  tutorId?: string | null;
}) {
  return {
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?").replace(/\s+/g, " ").trim();
        const key = values[0];
        if (sql.includes("pg_try_advisory_xact_lock_shared")) {
          events.push(`trySharedLock:${String(key)}`);
          if (options?.busyKey && key === options.busyKey) {
            return [{ locked: false }];
          }
          return [{ locked: true }];
        }
        if (sql.includes("pg_try_advisory_xact_lock")) {
          events.push(`tryLock:${String(key)}`);
          if (options?.busyKey && key === options.busyKey) {
            return [{ locked: false }];
          }
          return [{ locked: true }];
        }
        events.push(`queryRaw:${sql}:${values.map(String).join(",")}`);
        if (sql.includes('FROM "SessionPlanCohort"')) {
          return [{ id: String(key), planId: "plan-1", roomId: "room-1" }];
        }
        if (sql.includes('FROM "SessionPlan"')) {
          return [{ id: String(key), tutorId: null, termId: "term-1" }];
        }
        if (
          sql.includes('FROM "TutorMeeting"') ||
          sql.includes('FROM "TutorApplication"') ||
          sql.includes('FROM "PairingGroup"')
        ) {
          return [{ id: String(key) }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(async () => ({
        tutorId: options?.tutorId ?? null,
      })),
    },
    pairing: {
      findMany: vi.fn(async () => []),
    },
  } as unknown as TransactionDb;
}

describe("reminder-source-locks canonical lock sequence", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
  });

  it("acquires canonical shared protocol try-locks and FOR SHARE NOWAIT locks before readCurrentSessionReminderCohort", async () => {
    const tx = createMockTx({ tutorId: "tutor-7" });
    const lockedContext: { cohort?: unknown } = {};

    const ok = await lockEventReminderSource(
      tx,
      {
        userId: "user-42",
        context: validContext("tutoring_cohort", "cohort-9"),
      },
      lockedContext as Parameters<typeof lockEventReminderSource>[2],
    );

    expect(ok).toBe(true);
    expect(lockedContext.cohort).toEqual({
      id: "cohort-9",
      roomId: "room-1",
      plan: { termId: "term-1" },
    });
    expect(events).toEqual([
      "trySharedLock:program:period",
      "trySharedLock:identity:username-namespace",
      "trySharedLock:email-notifications-setting",
      `queryRaw:SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT:`,
      `queryRaw:SELECT key FROM "ProgramFeature" WHERE key IN ('MEETINGS','INTERVIEWS') ORDER BY key FOR SHARE NOWAIT:`,
      `queryRaw:SELECT id FROM "User" WHERE id=? FOR SHARE NOWAIT:user-42`,
      `queryRaw:SELECT email FROM "AccountEmail" WHERE "userId"=? ORDER BY email FOR SHARE NOWAIT:user-42`,
      `queryRaw:SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=? FOR SHARE NOWAIT:user-42`,
      `queryRaw:SELECT id FROM "Tutor" WHERE id=? FOR SHARE NOWAIT:tutor-7`,
      "lockActivePlanningUsers",
      "trySharedLock:planned-room-schedule",
      "trySharedLock:session-planning",
      `queryRaw:SELECT id, "planId", "roomId" FROM "SessionPlanCohort" WHERE id=? FOR SHARE NOWAIT:cohort-9`,
      `queryRaw:SELECT id, "tutorId", "termId" FROM "SessionPlan" WHERE id=? FOR SHARE NOWAIT:plan-1`,
      `queryRaw:SELECT "tuteeId" FROM "SessionPlanParticipant" WHERE "planId"=? ORDER BY "tuteeId" FOR SHARE NOWAIT:plan-1`,
      `queryRaw:SELECT "pairingId" FROM "SessionPlanAssignment" WHERE "planId"=? ORDER BY "pairingId" FOR SHARE NOWAIT:plan-1`,
      `queryRaw:SELECT id FROM "Term" WHERE id=? FOR SHARE NOWAIT:term-1`,
      `queryRaw:SELECT id FROM "Room" WHERE id=? FOR SHARE NOWAIT:room-1`,
      "readCurrentSessionReminderCohort:cohort-9",
    ]);

    expect(events.indexOf("trySharedLock:program:period")).toBeLessThan(
      events.indexOf("trySharedLock:identity:username-namespace"),
    );
    expect(
      events.indexOf("trySharedLock:identity:username-namespace"),
    ).toBeLessThan(
      events.indexOf(
        'queryRaw:SELECT id FROM "User" WHERE id=? FOR SHARE NOWAIT:user-42',
      ),
    );
    expect(
      events.indexOf(
        'queryRaw:SELECT id FROM "User" WHERE id=? FOR SHARE NOWAIT:user-42',
      ),
    ).toBeLessThan(events.indexOf("readCurrentSessionReminderCohort:cohort-9"));
  });

  it("defers with ReminderSourceBusy when the non-blocking shared identity:username-namespace try-lock is contested", async () => {
    const tx = createMockTx({ busyKey: "identity:username-namespace" });

    await expect(
      lockEventReminderSource(tx, {
        userId: "user-42",
        context: validContext("tutoring_cohort", "cohort-9"),
      }),
    ).rejects.toBeInstanceOf(ReminderSourceBusy);

    expect(events).toEqual([
      "trySharedLock:program:period",
      "trySharedLock:identity:username-namespace",
    ]);
  });

  it("acquires shared protocol try-locks and FOR SHARE NOWAIT locks before meeting/interview target locks", async () => {
    const tx = createMockTx();

    expect(
      await lockEventReminderSource(tx, {
        userId: "user-1",
        context: validContext("meeting", "meeting-5"),
      }),
    ).toBe(true);

    expect(events).toEqual([
      "trySharedLock:program:period",
      "trySharedLock:identity:username-namespace",
      "trySharedLock:email-notifications-setting",
      `queryRaw:SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT:`,
      `queryRaw:SELECT key FROM "ProgramFeature" WHERE key IN ('MEETINGS','INTERVIEWS') ORDER BY key FOR SHARE NOWAIT:`,
      `queryRaw:SELECT id FROM "User" WHERE id=? FOR SHARE NOWAIT:user-1`,
      `queryRaw:SELECT email FROM "AccountEmail" WHERE "userId"=? ORDER BY email FOR SHARE NOWAIT:user-1`,
      `queryRaw:SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=? FOR SHARE NOWAIT:user-1`,
      `queryRaw:SELECT id FROM "TutorMeeting" WHERE id=? FOR SHARE NOWAIT:meeting-5`,
      `queryRaw:SELECT id FROM "MeetingAttendance" WHERE "meetingId"=? ORDER BY id FOR SHARE NOWAIT:meeting-5`,
    ]);
  });

  it("acquires shared protocol try-locks and User FOR SHARE NOWAIT in canonical order for periodic reminders", async () => {
    const tx = createMockTx({ tutorId: "tutor-9" });

    await lockSharedReminderAccountPrefix(tx, "user-9", "CREW");
    await trySharedProtocol(tx, "planned-room-schedule");

    expect(events).toEqual([
      "trySharedLock:program:period",
      "trySharedLock:identity:username-namespace",
      "trySharedLock:email-notifications-setting",
      `queryRaw:SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT:`,
      `queryRaw:SELECT key FROM "ProgramFeature" WHERE key = 'CREW' FOR SHARE NOWAIT:`,
      `queryRaw:SELECT id FROM "User" WHERE id=? FOR SHARE NOWAIT:user-9`,
      `queryRaw:SELECT email FROM "AccountEmail" WHERE "userId"=? ORDER BY email FOR SHARE NOWAIT:user-9`,
      `queryRaw:SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=? FOR SHARE NOWAIT:user-9`,
      `queryRaw:SELECT id FROM "Tutor" WHERE id=? FOR SHARE NOWAIT:tutor-9`,
      "trySharedLock:planned-room-schedule",
    ]);
  });

  it("throws ReminderSourceBusy when a shared protocol try-lock is contested", async () => {
    const tx = createMockTx({ busyKey: "email-notifications-setting" });

    await expect(
      lockSharedReminderAccountPrefix(tx, "user-9", "MEETINGS_INTERVIEWS"),
    ).rejects.toBeInstanceOf(ReminderSourceBusy);

    expect(events).toEqual([
      "trySharedLock:program:period",
      "trySharedLock:identity:username-namespace",
      "trySharedLock:email-notifications-setting",
    ]);
  });
});
