import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../../generated/prisma";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { isPeriodIdentityApprovalOperation } from "~/server/api/routers/approval";

const ADMIN_ID = "cladmin000000000000001331";
const ROOM_ID = "clroom0000000000000001320";
const MEETING_ID = "clmeet0000000000000001331";
const TUTOR_ID = "cltutor000000000000001331";
const ADJ_ID = "cladj00000000000000001331";

type MutableState = {
  events: string[];
  onLock: ((lock: string) => void) | null;
  actor: {
    id: string;
    role: string;
    name: string;
    email: string;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    historyAccessRevision: number;
  };
  features: Record<string, boolean>;
  timeZone: string | null;
  roomRefs: {
    pairing: number;
    session: number;
    patrolObservation: number;
    sessionPlanCohort: number;
    sessionPlanningOffer: number;
    sessionPlanningSuggestion: number;
  };
  writes: {
    roomDelete: ReturnType<typeof vi.fn>;
    tutorMeetingCreate: ReturnType<typeof vi.fn>;
    tutorMeetingDelete: ReturnType<typeof vi.fn>;
    meetingAttendanceUpsert: ReturnType<typeof vi.fn>;
    adjustmentCreate: ReturnType<typeof vi.fn>;
    adjustmentDelete: ReturnType<typeof vi.fn>;
  };
};

let state: MutableState;

function makeState(): MutableState {
  return {
    events: [],
    onLock: null,
    actor: {
      id: ADMIN_ID,
      role: "ADMIN",
      name: "Lock Test Admin",
      email: "admin-locks@example.test",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 1,
    },
    features: {
      MEETINGS: true,
      SERVICE_HOURS: true,
    },
    timeZone: "America/New_York",
    roomRefs: {
      pairing: 0,
      session: 0,
      patrolObservation: 0,
      sessionPlanCohort: 0,
      sessionPlanningOffer: 0,
      sessionPlanningSuggestion: 0,
    },
    writes: {
      roomDelete: vi.fn(async () => ({ id: ROOM_ID, name: "Room 101" })),
      tutorMeetingCreate: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: MEETING_ID,
        ...data,
        term: {
          id: typeof data.termId === "string" ? data.termId : "q1",
          schoolYear: "26-27",
          quarter: "Q1",
          name: "Q1",
        },
      })),
      tutorMeetingDelete: vi.fn(async () => ({
        id: MEETING_ID,
        title: "Staff Briefing",
        date: new Date("2026-10-10T12:00:00Z"),
        termId: "q1",
      })),
      meetingAttendanceUpsert: vi.fn(async () => ({ id: "att-1" })),
      adjustmentCreate: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: ADJ_ID,
        ...data,
      })),
      adjustmentDelete: vi.fn(async () => ({
        id: ADJ_ID,
        tutorId: TUTOR_ID,
        month: "2026-10",
        type: "EXTRA",
        amount: 1,
        reason: "Manual",
      })),
    },
  };
}

function recordEvent(event: string) {
  state.events.push(event);
  state.onLock?.(event);
}

function makeDb() {
  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          recordEvent(`lock:${String(values[0])}`);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          recordEvent(`row:User:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "Room"') && sql.includes("FOR UPDATE")) {
          recordEvent(`row:Room:FOR UPDATE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "TutorMeeting"') && sql.includes("FOR SHARE")) {
          recordEvent(`row:TutorMeeting:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (
          sql.includes('FROM "ServiceHourAdjustment"') &&
          sql.includes("FOR UPDATE")
        ) {
          recordEvent(
            `row:ServiceHourAdjustment:FOR UPDATE:${String(values[0])}`,
          );
          return [{ id: values[0] }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === state.actor.id ? { ...state.actor } : null,
      ),
    },
    programFeature: {
      findMany: vi.fn(async () => {
        recordEvent("read:programFeature");
        return Object.entries(state.features).map(([key, enabled]) => ({
          key,
          enabled,
        }));
      }),
    },
    programSettings: {
      findUnique: vi.fn(async () => {
        recordEvent("read:programSettings");
        return state.timeZone ? { id: "program", timeZone: state.timeZone } : null;
      }),
    },
    term: {
      findFirst: vi.fn(async () => {
        recordEvent("read:activeTerm");
        return {
          id: "q2",
          schoolYear: "26-27",
          quarter: "Q2",
          name: "Q2",
          active: true,
        };
      }),
      findMany: vi.fn(async () => {
        recordEvent("read:terms");
        return [
          {
            id: "q1",
            schoolYear: "26-27",
            quarter: "Q1",
            name: "Q1",
            active: false,
            startDate: new Date("2026-09-01T00:00:00Z"),
            endDate: new Date("2026-10-31T00:00:00Z"),
            createdAt: new Date("2026-09-01T00:00:00Z"),
          },
          {
            id: "q2",
            schoolYear: "26-27",
            quarter: "Q2",
            name: "Q2",
            active: true,
            startDate: new Date("2026-11-01T00:00:00Z"),
            endDate: new Date("2027-01-15T00:00:00Z"),
            createdAt: new Date("2026-11-01T00:00:00Z"),
          },
        ];
      }),
    },
    room: {
      delete: state.writes.roomDelete,
    },
    pairing: {
      count: vi.fn(async () => {
        recordEvent("count:pairing");
        return state.roomRefs.pairing;
      }),
    },
    session: {
      count: vi.fn(async () => {
        recordEvent("count:session");
        return state.roomRefs.session;
      }),
    },
    patrolObservation: {
      count: vi.fn(async () => {
        recordEvent("count:patrolObservation");
        return state.roomRefs.patrolObservation;
      }),
    },
    sessionPlanCohort: {
      count: vi.fn(async () => {
        recordEvent("count:sessionPlanCohort");
        return state.roomRefs.sessionPlanCohort;
      }),
    },
    sessionPlanningOffer: {
      count: vi.fn(async () => {
        recordEvent("count:sessionPlanningOffer");
        return state.roomRefs.sessionPlanningOffer;
      }),
    },
    sessionPlanningSuggestion: {
      count: vi.fn(async () => {
        recordEvent("count:sessionPlanningSuggestion");
        return state.roomRefs.sessionPlanningSuggestion;
      }),
    },
    tutorMeeting: {
      create: state.writes.tutorMeetingCreate,
      delete: state.writes.tutorMeetingDelete,
      findUnique: vi.fn(async () => ({ id: MEETING_ID })),
    },
    meetingAttendance: {
      findMany: vi.fn(async () => []),
      upsert: state.writes.meetingAttendanceUpsert,
    },
    importedRecordProvenance: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    serviceHourAdjustment: {
      create: state.writes.adjustmentCreate,
      delete: state.writes.adjustmentDelete,
      deleteMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({
        id: ADJ_ID,
        tutorId: TUTOR_ID,
        month: "2026-10",
        type: "EXTRA",
        amount: 1,
        reason: "Manual",
      })),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === TUTOR_ID ? { id: TUTOR_ID } : null,
      ),
      count: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } }) =>
        (where?.id?.in ?? []).filter((id) => id === TUTOR_ID).length,
      ),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };
  return {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as PrismaClient;
}

function makeCaller(role: Session["role"] = "ADMIN") {
  return createCaller({
    db: makeDb(),
    headers: new Headers(),
    session: {
      user: { id: ADMIN_ID, name: "Lock Test Admin", email: "admin-locks@example.test" },
      role,
      tutorId: null,
      historyAccessRevision: 1,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

beforeEach(() => {
  state = makeState();
  vi.clearAllMocks();
});

describe("#1320 admin.deleteRoom canonical locks and reference guards", () => {
  it("acquires identity:username-namespace -> User FOR SHARE -> program:room-catalog -> planned-room-schedule -> session-planning -> Room FOR UPDATE before counting all 6 references", async () => {
    await makeCaller().admin.deleteRoom({ id: ROOM_ID });

    expect(state.events.slice(0, 6)).toEqual([
      "lock:identity:username-namespace",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      "lock:program:room-catalog",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `row:Room:FOR UPDATE:${ROOM_ID}`,
    ]);
    expect(state.events.slice(6).sort()).toEqual([
      "count:pairing",
      "count:patrolObservation",
      "count:session",
      "count:sessionPlanCohort",
      "count:sessionPlanningOffer",
      "count:sessionPlanningSuggestion",
    ]);
    expect(state.writes.roomDelete).toHaveBeenCalledTimes(1);
  });

  it.each([
    "pairing",
    "session",
    "patrolObservation",
    "sessionPlanCohort",
    "sessionPlanningOffer",
    "sessionPlanningSuggestion",
  ] as const)(
    "rejects deletion with BAD_REQUEST when %s references the room",
    async (refKey) => {
      state.roomRefs[refKey] = 1;
      await expect(
        makeCaller().admin.deleteRoom({ id: ROOM_ID }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(state.writes.roomDelete).not.toHaveBeenCalled();
    },
  );
});

describe("#1322 admin.createMeeting program time zone auto-sort", () => {
  it("reads programSettings time zone inside the locked transaction and routes boundary dates to the local-day quarter", async () => {
    // 2026-11-01T02:30:00Z is 2026-10-31 22:30 EDT (Q1 in America/New_York)
    // vs 2026-11-01 10:30 CST (Q2 in Asia/Shanghai).
    state.timeZone = "America/New_York";
    const created = await makeCaller().admin.createMeeting({
      title: "Evening Boundary Briefing",
      date: new Date("2026-11-01T02:30:00Z"),
    });
    expect(created.termId).toBe("q1");
    expect(state.events.indexOf("read:programSettings")).toBeGreaterThan(
      state.events.indexOf("lock:program:period"),
    );
  });
});

describe("#1331 canonical lock order, post-lock activeManagementActor, and post-lock SERVICE_HOURS", () => {
  it("classifies admin.deleteAdjustment as a period+identity approval operation so replay acquires program:period before username-namespace", () => {
    expect(isPeriodIdentityApprovalOperation("admin.deleteAdjustment")).toBe(
      true,
    );
  });

  const periodMutations = [
    {
      name: "admin.createMeeting",
      call: () =>
        makeCaller().admin.createMeeting({
          title: "Briefing",
          date: new Date("2026-10-15T12:00:00Z"),
        }),
      writeMock: () => state.writes.tutorMeetingCreate,
      expectedAfterActor: "read:programFeature",
      expectedDomainLock: undefined as string | undefined,
    },
    {
      name: "admin.deleteMeeting",
      call: () => makeCaller().admin.deleteMeeting({ id: MEETING_ID }),
      writeMock: () => state.writes.tutorMeetingDelete,
      expectedAfterActor: "read:programFeature",
      expectedDomainLock: `lock:meeting-record:${MEETING_ID}` as
        | string
        | undefined,
    },
    {
      name: "admin.recordMeetingAttendance",
      call: () =>
        makeCaller().admin.recordMeetingAttendance({
          meetingId: MEETING_ID,
          entries: [{ tutorId: TUTOR_ID, status: "PRESENT" }],
        }),
      writeMock: () => state.writes.meetingAttendanceUpsert,
      expectedAfterActor: "read:programFeature",
      expectedDomainLock: `lock:meeting-record:${MEETING_ID}` as
        | string
        | undefined,
    },
    {
      name: "admin.createAdjustment",
      call: () =>
        makeCaller().admin.createAdjustment({
          tutorId: TUTOR_ID,
          month: "2026-10",
          type: "EXTRA",
          amount: 1,
          reason: "Extra help",
        }),
      writeMock: () => state.writes.adjustmentCreate,
      expectedAfterActor: "read:programFeature",
      expectedDomainLock: undefined as string | undefined,
    },
    {
      name: "admin.deleteAdjustment",
      call: () => makeCaller().admin.deleteAdjustment({ id: ADJ_ID }),
      writeMock: () => state.writes.adjustmentDelete,
      expectedAfterActor: "read:programFeature",
      expectedDomainLock: `row:ServiceHourAdjustment:FOR UPDATE:${ADJ_ID}` as
        | string
        | undefined,
    },
  ] as const;

  it.each(periodMutations)(
    "$name acquires program:period -> identity:username-namespace -> User FOR SHARE before feature checks and domain locks",
    async ({ call, expectedAfterActor, expectedDomainLock }) => {
      await call();

      const periodIdx = state.events.indexOf("lock:program:period");
      const nsIdx = state.events.indexOf("lock:identity:username-namespace");
      const actorIdx = state.events.indexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
      const featureIdx = state.events.indexOf(expectedAfterActor);

      expect(periodIdx).toBe(0);
      expect(nsIdx).toBeGreaterThan(periodIdx);
      expect(actorIdx).toBeGreaterThan(nsIdx);
      expect(featureIdx).toBeGreaterThan(actorIdx);
      if (expectedDomainLock) {
        const domainIdx = state.events.indexOf(expectedDomainLock);
        expect(domainIdx).toBeGreaterThan(featureIdx);
      }
    },
  );

  it.each(periodMutations)(
    "$name rejects with FORBIDDEN when actor is suspended, demoted, merged, or recovery-voided while waiting on program:period",
    async ({ call, writeMock }) => {
      const transitions: Array<(actor: MutableState["actor"]) => void> = [
        (a) => {
          a.suspendedAt = new Date("2026-10-01T00:00:00Z");
        },
        (a) => {
          a.role = "COORDINATOR";
        },
        (a) => {
          a.mergedIntoId = "clsurviving00000000000001";
        },
        (a) => {
          a.recoveryVoidedAt = new Date("2026-10-01T00:00:00Z");
        },
      ];

      for (const mutate of transitions) {
        state = makeState();
        state.onLock = (lock) => {
          if (lock === "lock:program:period") mutate(state.actor);
        };
        await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(writeMock()).not.toHaveBeenCalled();
        // Feature flag is never even checked once the post-lock actor guard rejects.
        expect(state.events).not.toContain("read:programFeature");
      }
    },
  );

  it.each([
    {
      name: "admin.createAdjustment",
      call: () =>
        makeCaller().admin.createAdjustment({
          tutorId: TUTOR_ID,
          month: "2026-10",
          type: "EXTRA",
          amount: 1,
        }),
      writeMock: () => state.writes.adjustmentCreate,
    },
    {
      name: "admin.deleteAdjustment",
      call: () => makeCaller().admin.deleteAdjustment({ id: ADJ_ID }),
      writeMock: () => state.writes.adjustmentDelete,
    },
  ])(
    "$name blocks with FORBIDDEN when SERVICE_HOURS is disabled while waiting on program:period",
    async ({ call, writeMock }) => {
      state.onLock = (lock) => {
        if (lock === "lock:program:period") {
          state.features.SERVICE_HOURS = false;
        }
      };
      await expect(call()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "This module is currently turned off.",
      });
      expect(writeMock()).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "admin.createMeeting",
      call: () =>
        makeCaller().admin.createMeeting({
          title: "Disabled meeting",
          date: new Date("2026-10-15T12:00:00Z"),
        }),
      writeMock: () => state.writes.tutorMeetingCreate,
    },
    {
      name: "admin.deleteMeeting",
      call: () => makeCaller().admin.deleteMeeting({ id: MEETING_ID }),
      writeMock: () => state.writes.tutorMeetingDelete,
    },
    {
      name: "admin.recordMeetingAttendance",
      call: () =>
        makeCaller().admin.recordMeetingAttendance({
          meetingId: MEETING_ID,
          entries: [{ tutorId: TUTOR_ID, status: "PRESENT" }],
        }),
      writeMock: () => state.writes.meetingAttendanceUpsert,
    },
  ])(
    "$name blocks with FORBIDDEN when MEETINGS is disabled while waiting on program:period",
    async ({ call, writeMock }) => {
      state.onLock = (lock) => {
        if (lock === "lock:program:period") {
          state.features.MEETINGS = false;
        }
      };
      await expect(call()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "This module is currently turned off.",
      });
      expect(writeMock()).not.toHaveBeenCalled();
    },
  );
});
