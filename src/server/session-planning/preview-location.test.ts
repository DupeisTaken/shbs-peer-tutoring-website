import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

const mocks = vi.hoisted(() => ({
  readOverlappingCohorts: vi.fn(),
  readOverlappingHolds: vi.fn(),
  participantKeys: vi.fn(),
  createParticipantOverlapChecker: vi.fn(),
  readSessionRefreshSchedules: vi.fn(),
  requireSchoolParticipation: vi.fn(),
  requirePolicy: vi.fn(),
  supersededPairingIds: vi.fn(),
  pairingEvidenceIds: vi.fn(),
}));

vi.mock("~/server/transactions", () => ({
  inTransaction: async <T>(db: unknown, work: (tx: unknown) => Promise<T>) =>
    work(db),
  lockEntity: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./conflict-reads", () => ({
  readOverlappingCohorts: mocks.readOverlappingCohorts,
  readOverlappingHolds: mocks.readOverlappingHolds,
}));
vi.mock("./participants", () => ({
  participantKeys: mocks.participantKeys,
  participantsOverlap: vi.fn(() => false),
  createParticipantOverlapChecker: mocks.createParticipantOverlapChecker,
}));
vi.mock("./refresh-boundary", () => ({
  readSessionRefreshSchedules: mocks.readSessionRefreshSchedules,
  readSessionRequestSources: vi.fn().mockResolvedValue(new Map()),
  sessionExceedsRefresh: vi.fn(() => false),
  sessionRefreshSuppressed: vi.fn(() => false),
  sessionRequestSourceSuppressed: vi.fn(() => false),
}));
vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
}));
vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~/server/policy-acceptance", () => ({
  findAccountPolicy: vi.fn(),
  lockPolicy: vi.fn().mockResolvedValue(undefined),
  requirePolicy: mocks.requirePolicy,
}));
vi.mock("~/server/participant-execution", () => ({
  executionParticipantId: vi.fn(async (_tx: unknown, _k: string, id: string) => id),
  executionPairingId: vi.fn(async (_tx: unknown, id: string) => id),
  executionPlanTutorId: vi.fn(async (_tx: unknown, _p: string, id: string) => id),
  executionResponseActor: vi.fn(),
  executionResponseOwnerIds: vi.fn(async () => new Map()),
  executionAssignments: { parse: (v: unknown) => v },
  pairingEvidenceIds: mocks.pairingEvidenceIds,
  supersededPairingIds: mocks.supersededPairingIds,
  transferredPlanIsCurrent: vi.fn(async () => true),
}));

import { previewSessionLocation, sweepSessionPlanning } from "./index";

function makeRooms(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `room-${index + 1}`,
    name: `Room ${index + 1}`,
  }));
}

function makePreviewDb(options: {
  rooms: { id: string; name: string }[];
  cohortOccupiedRooms?: string[];
  holdOccupiedRooms?: string[];
  recurringOccupiedRooms?: string[];
  overlapParticipant?: boolean;
}) {
  const start = new Date("2026-11-02T07:00:00.000Z"); // 15:00 Asia/Shanghai
  const end = new Date("2026-11-02T07:45:00.000Z");
  const cohortRow = {
    id: "cohort-1",
    planId: "plan-1",
    version: 1,
    date: "2026-11-02",
    startMin: 900,
    endMin: 945,
    startsAt: start,
    endsAt: end,
    roomId: "room-1",
    online: false,
    status: "SCHEDULED",
    rescheduled: false,
    refreshSuppressed: false,
    sourceInvalidated: false,
    sessions: [],
    plan: {
      id: "plan-1",
      termId: "term-1",
      tutorId: "tutor-1",
      kind: "REGULAR",
      originalDate: "2026-11-02",
      timeZone: "Asia/Shanghai",
      term: {
        id: "term-1",
        active: true,
        startDate: new Date("2026-09-01T00:00:00.000Z"),
        endDate: new Date("2027-01-31T00:00:00.000Z"),
      },
      assignments: [
        { pairingId: "pair-1", subject: "Math", primary: true, tuteeIds: ["tutee-1"] },
      ],
      continuationMembers: [],
      participants: [
        {
          id: "part-1",
          cohortId: "cohort-1",
          tuteeId: "tutee-1",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          tutee: { id: "tutee-1", englishName: "Alice" },
        },
      ],
      tutor: { id: "tutor-1", englishName: "Bob", user: { id: "user-1" } },
    },
  };

  mocks.readOverlappingCohorts.mockResolvedValue(
    (options.cohortOccupiedRooms ?? []).map((roomId, idx) => ({
      id: `other-cohort-${idx}`,
      planId: `other-plan-${idx}`,
      startsAt: start,
      endsAt: end,
      roomId,
      online: false,
      plan: { tutorId: `other-tutor-${idx}` },
      participants: [{ tuteeId: `other-tutee-${idx}` }],
    })),
  );
  mocks.readOverlappingHolds.mockResolvedValue(
    (options.holdOccupiedRooms ?? []).map((roomId, idx) => ({
      id: `hold-${idx}`,
      parentRequestId: null,
      kind: "RESCHEDULE",
      currentOfferId: `offer-${idx}`,
      participantIds: [`hold-tutee-${idx}`],
      plan: { tutorId: `hold-tutor-${idx}` },
      offers: [
        {
          id: `offer-${idx}`,
          startsAt: start,
          endsAt: end,
          roomId,
          online: false,
        },
      ],
    })),
  );
  mocks.participantKeys.mockResolvedValue({
    tutors: new Map(),
    tutees: new Map(),
  });
  mocks.createParticipantOverlapChecker.mockReturnValue(() =>
    Boolean(options.overlapParticipant),
  );
  mocks.readSessionRefreshSchedules.mockResolvedValue(new Map());
  mocks.requireSchoolParticipation.mockResolvedValue(undefined);
  mocks.requirePolicy.mockResolvedValue(undefined);
  mocks.supersededPairingIds.mockResolvedValue([]);
  mocks.pairingEvidenceIds.mockResolvedValue([]);

  const db = {
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "user-1",
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        tuteeMember: false,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      }),
    },
    tutor: {
      findUnique: vi.fn().mockResolvedValue({
        id: "tutor-1",
        status: "ACTIVE",
        userId: "user-1",
      }),
    },
    sessionPlanCohort: {
      findUnique: vi.fn().mockResolvedValue(cohortRow),
    },
    sessionPlanParticipant: {
      findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-1" }]),
    },
    sessionPlanExecution: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    sessionParticipantExecution: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionPlanningRequest: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    sessionPlanAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    schoolCalendarDay: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    programCalendarDay: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    pairing: {
      findMany: vi.fn().mockResolvedValue(
        (options.recurringOccupiedRooms ?? []).map((roomId, idx) => ({
          id: `rec-${idx}`,
          tutorId: `rec-tutor-${idx}`,
          startMin: 900,
          roomId,
          tutees: [{ tuteeId: `rec-tutee-${idx}` }],
        })),
      ),
    },
    room: {
      findMany: vi.fn().mockResolvedValue(options.rooms),
      findUnique: vi.fn(),
    },
    $queryRaw: vi.fn(),
  };

  return db;
}

describe("previewSessionLocation O(1) room conflict snapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00.000Z"));
  });

  it("queries conflict tables once even when 25 rooms are scanned and first 24 are busy", async () => {
    const rooms = makeRooms(25);
    const db = makePreviewDb({
      rooms,
      cohortOccupiedRooms: rooms.slice(0, 10).map((r) => r.id),
      holdOccupiedRooms: rooms.slice(10, 18).map((r) => r.id),
      recurringOccupiedRooms: rooms.slice(18, 24).map((r) => r.id),
    });

    const result = await previewSessionLocation(
      db as never,
      { id: "user-1", tutorId: "tutor-1" },
      {
        mode: "propose",
        cohortId: "cohort-1",
        expectedVersion: 1,
        scope: "ALL",
        kind: "RESCHEDULE",
        date: "2026-11-02",
        startMin: 900,
        roomId: "room-1",
        online: false,
      },
    );

    expect(result).toEqual({
      roomId: "room-25",
      roomName: "Room 25",
      online: false,
      roomUnavailable: false,
      oddTime: false,
    });
    // O(1) DB reads regardless of room count
    expect(mocks.readOverlappingCohorts).toHaveBeenCalledTimes(1);
    expect(mocks.readOverlappingHolds).toHaveBeenCalledTimes(1);
    expect(db.pairing.findMany).toHaveBeenCalledTimes(1);
    expect(db.schoolCalendarDay.findMany).toHaveBeenCalledTimes(1);
    expect(db.room.findMany).toHaveBeenCalledTimes(1);
    expect(db.room.findUnique).not.toHaveBeenCalled();
  });

  it("returns roomUnavailable when all rooms conflict", async () => {
    const rooms = makeRooms(4);
    const db = makePreviewDb({
      rooms,
      cohortOccupiedRooms: ["room-1", "room-2"],
      holdOccupiedRooms: ["room-3"],
      recurringOccupiedRooms: ["room-4"],
    });

    const result = await previewSessionLocation(
      db as never,
      { id: "user-1", tutorId: "tutor-1" },
      {
        mode: "propose",
        cohortId: "cohort-1",
        expectedVersion: 1,
        scope: "ALL",
        kind: "RESCHEDULE",
        date: "2026-11-02",
        startMin: 900,
        roomId: "room-1",
        online: false,
      },
    );

    expect(result).toEqual({
      roomId: null,
      roomName: null,
      online: false,
      roomUnavailable: true,
      oddTime: false,
    });
    expect(mocks.readOverlappingCohorts).toHaveBeenCalledTimes(1);
  });

  it("still throws CONFLICT immediately on participant overlap before scanning rooms", async () => {
    const db = makePreviewDb({
      rooms: makeRooms(5),
      cohortOccupiedRooms: ["room-99"],
      overlapParticipant: true,
    });

    await expect(
      previewSessionLocation(
        db as never,
        { id: "user-1", tutorId: "tutor-1" },
        {
          mode: "propose",
          cohortId: "cohort-1",
          expectedVersion: 1,
          scope: "ALL",
          kind: "RESCHEDULE",
          date: "2026-11-02",
          startMin: 900,
          roomId: "room-1",
          online: false,
        },
      ),
    ).rejects.toBeInstanceOf(TRPCError);
    expect(db.room.findMany).not.toHaveBeenCalled();
  });
});

describe("sweepSessionPlanning worker fast path", () => {
  it("returns 0 with a single unlocked SQL probe when metadata is clean and no request is due", async () => {
    const db = {
      $queryRaw: vi.fn().mockResolvedValueOnce([
        { metadataClean: true, hasDueRequest: false },
      ]),
    };

    const visited = await sweepSessionPlanning(
      db as never,
      new Date("2026-11-01T00:00:00.000Z"),
      { onlyDueOrDirty: true },
    );

    expect(visited).toBe(0);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
