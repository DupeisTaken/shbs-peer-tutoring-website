import { describe, expect, it, vi } from "vitest";
import { datedRoomSchedule } from "./dated-room-schedule";
import type { DomainDb } from "~/server/transactions";

vi.mock("~/server/program/time-zone-reader", () => ({
  getProgramTimeZone: vi.fn().mockResolvedValue("Asia/Shanghai"),
}));

vi.mock("~/server/participant-execution", () => ({
  supersededPairingIds: vi.fn().mockResolvedValue([]),
  activePairingRosterWhere: () => ({}),
}));

vi.mock("~/server/session-planning/refresh-boundary", () => ({
  readSessionRefreshSchedules: vi.fn().mockResolvedValue(new Map()),
  readSessionRequestSources: vi.fn().mockResolvedValue(new Map()),
  sessionRefreshSuppressed: () => false,
  isPendingOfferHoldLive: () => true,
}));

vi.mock("~/server/session-planning/room-occupancy", () => ({
  isOrdinaryRegularCohort: (cohort: { plan: { kind?: string }; rescheduled?: boolean; date: string; planOriginalDate?: string }) =>
    cohort.plan.kind === "REGULAR" && !cohort.rescheduled,
  evaluateOrdinaryCohorts: vi.fn().mockResolvedValue(
    new Map([
      ["cohort-regular", { scheduleLive: true, roomLive: true, liveOrdinaryTuteeIds: new Set(["t1"]) }],
      ["cohort-stale", { scheduleLive: true, roomLive: false, liveOrdinaryTuteeIds: new Set(["t1"]) }],
    ]),
  ),
}));

describe("datedRoomSchedule", () => {
  it("combines live cohorts, extras, reschedules, pending holds, blocks, and prunes stale ordinary projections without leaking tutees", async () => {
    const db = {
      room: {
        findMany: vi.fn().mockResolvedValue([
          { id: "room-204", name: "Room 204" },
          { id: "room-205", name: "Room 205" },
        ]),
      },
      schoolCalendarDay: {
        findMany: vi.fn().mockResolvedValue([
          {
            date: "2027-01-08",
            isSchoolDay: true,
            timetableWeekday: 4,
            active: true,
            version: 1,
            scheduleRevision: 1,
          },
        ]),
      },
      programCalendarDay: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      roomUnavailability: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "blk-1",
            roomId: "room-204",
            dayOfWeek: 5, // Civil Friday 2027-01-08
            startMin: 12 * 60,
            endMin: 13 * 60,
            reason: "Lunch maintenance",
          },
        ]),
      },
      sessionPlanCohort: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "cohort-regular",
            planId: "plan-1",
            date: "2027-01-08",
            startMin: 14 * 60 + 45,
            endMin: 15 * 60 + 30,
            startsAt: new Date("2027-01-08T06:45:00Z"),
            endsAt: new Date("2027-01-08T07:30:00Z"),
            roomId: "room-204",
            online: false,
            rescheduled: false,
            refreshSuppressed: false,
            status: "SCHEDULED",
            plan: {
              id: "plan-1",
              kind: "REGULAR",
              termId: "term-1",
              tutorId: "tutor-other",
              originalDate: "2027-01-08",
              tutor: {
                id: "tutor-other",
                englishName: "Sam",
                username: "sam",
                user: { username: "sam" },
              },
              assignments: [{ pairingId: "p-1", subject: "Chemistry", primary: true }],
            },
            participants: [{ id: "sp-1", scheduleOverride: false }],
          },
          {
            id: "cohort-stale",
            planId: "plan-stale",
            date: "2027-01-08",
            startMin: 16 * 60,
            endMin: 16 * 60 + 45,
            startsAt: new Date("2027-01-08T08:00:00Z"),
            endsAt: new Date("2027-01-08T08:45:00Z"),
            roomId: "room-204",
            online: false,
            rescheduled: false,
            refreshSuppressed: false,
            status: "SCHEDULED",
            plan: {
              id: "plan-stale",
              kind: "REGULAR",
              termId: "term-1",
              tutorId: "tutor-other",
              originalDate: "2027-01-08",
              tutor: {
                id: "tutor-other",
                englishName: "Ghost",
                username: "ghost",
                user: { username: "ghost" },
              },
              assignments: [{ pairingId: "p-stale", subject: "Old", primary: true }],
            },
            participants: [{ id: "sp-2", scheduleOverride: false }],
          },
          {
            id: "cohort-extra",
            planId: "plan-extra",
            date: "2027-01-08",
            startMin: 15 * 60 + 30,
            endMin: 16 * 60 + 15,
            startsAt: new Date("2027-01-08T07:30:00Z"),
            endsAt: new Date("2027-01-08T08:15:00Z"),
            roomId: "room-204",
            online: false,
            rescheduled: false,
            refreshSuppressed: false,
            status: "SCHEDULED",
            plan: {
              id: "plan-extra",
              kind: "EXTRA",
              termId: "term-1",
              tutorId: "tutor-me",
              originalDate: "2027-01-08",
              tutor: {
                id: "tutor-me",
                englishName: "Alex",
                username: "alex",
                user: { username: "alex" },
              },
              assignments: [{ pairingId: "p-2", subject: "Physics", primary: true }],
            },
            participants: [{ id: "sp-3", scheduleOverride: true }],
          },
        ]),
      },
      sessionPlanningRequest: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "req-1",
            planId: "plan-req",
            cohortId: "cohort-x",
            kind: "RESCHEDULE",
            currentOfferId: "offer-1",
            plan: { termId: "term-1", tutorId: "tutor-other" },
            offers: [
              {
                id: "offer-1",
                date: "2027-01-08",
                startMin: 16 * 60 + 15,
                endMin: 17 * 60,
                roomId: "room-204",
                online: false,
                cutoffAt: new Date("2027-01-08T09:00:00Z"),
              },
            ],
          },
        ]),
      },
      sessionPlanExecution: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue({
          id: "term-1",
          startDate: new Date("2026-09-01T00:00:00Z"),
          endDate: new Date("2027-06-30T00:00:00Z"),
        }),
      },
      pairing: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlan: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as DomainDb;

    const result = await datedRoomSchedule(
      db,
      "tutor-me",
      { from: "2027-01-08", to: "2027-01-08" },
      new Date("2027-01-05T02:00:00Z"),
    );

    expect(result.days).toHaveLength(1);
    const day = result.days[0]!;
    expect(day.effectiveTimetableWeekday).toBe(4);
    expect(day.civilWeekday).toBe(5);

    const kinds = day.events.map((e) => e.kind);
    expect(kinds).toEqual(["BLOCKED", "REGULAR", "EXTRA", "PENDING_HOLD"]);

    // Stale ordinary projection is excluded
    expect(day.events.some((e) => e.subject === "Old")).toBe(false);
    // Ownership & privacy check on pending hold
    const hold = day.events.find((e) => e.kind === "PENDING_HOLD")!;
    expect(hold.subject).toBeNull();
    expect(hold.tutorName).toBeNull();
    expect(hold.isMine).toBe(false);

    const extra = day.events.find((e) => e.kind === "EXTRA")!;
    expect(extra.isMine).toBe(true);
    expect(extra.subject).toBe("Physics");
  });

  it("resolves transferred cohort tutor metadata when the recipient tutor also teaches a cohort in the same range", async () => {
    const db = {
      room: {
        findMany: vi.fn().mockResolvedValue([{ id: "room-204", name: "Room 204" }]),
      },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "cohort-transferred",
            planId: "plan-transferred",
            date: "2027-01-08",
            startMin: 15 * 60,
            endMin: 15 * 60 + 45,
            startsAt: new Date("2027-01-08T07:00:00Z"),
            endsAt: new Date("2027-01-08T07:45:00Z"),
            roomId: "room-204",
            online: false,
            rescheduled: false,
            refreshSuppressed: false,
            status: "SCHEDULED",
            plan: {
              id: "plan-transferred",
              kind: "EXTRA",
              termId: "term-1",
              tutorId: "tutor-original",
              originalDate: "2027-01-08",
              tutor: {
                id: "tutor-original",
                englishName: "Original Tutor",
                username: "orig",
                user: { username: "orig" },
              },
              assignments: [{ pairingId: "p-1", subject: "Chemistry", primary: true }],
            },
            participants: [{ id: "sp-1", scheduleOverride: true }],
          },
          {
            id: "cohort-recipient-own",
            planId: "plan-recipient",
            date: "2027-01-08",
            startMin: 16 * 60,
            endMin: 16 * 60 + 45,
            startsAt: new Date("2027-01-08T08:00:00Z"),
            endsAt: new Date("2027-01-08T08:45:00Z"),
            roomId: "room-204",
            online: false,
            rescheduled: false,
            refreshSuppressed: false,
            status: "SCHEDULED",
            plan: {
              id: "plan-recipient",
              kind: "EXTRA",
              termId: "term-1",
              tutorId: "tutor-recipient",
              originalDate: "2027-01-08",
              tutor: {
                id: "tutor-recipient",
                englishName: "Recipient Tutor",
                username: "recip",
                user: { username: "recip" },
              },
              assignments: [{ pairingId: "p-2", subject: "Physics", primary: true }],
            },
            participants: [{ id: "sp-2", scheduleOverride: true }],
          },
        ]),
      },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: {
        findMany: vi.fn().mockResolvedValue([
          {
            planId: "plan-transferred",
            tutorId: "tutor-recipient",
            assignments: [],
          },
        ]),
      },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as DomainDb;

    const result = await datedRoomSchedule(
      db,
      "tutor-recipient",
      { from: "2027-01-08", to: "2027-01-08" },
      new Date("2027-01-05T02:00:00Z"),
    );

    const transferred = result.days[0]!.events.find(
      (e) => e.cohortId === "cohort-transferred",
    )!;
    expect(transferred.isMine).toBe(true);
    expect(transferred.tutorName).toBe("Recipient Tutor");
    expect(transferred.tutorUsername).toBe("recip");
    expect(result.truncated).toBe(false);
  });

  it("normalizes projected 60-minute recurring slots to 45 minutes and filters invalidated plans out of materializedKeys", async () => {
    const sessionPlanFindMany = vi.fn().mockResolvedValue([]);
    const db = {
      room: {
        findMany: vi.fn().mockResolvedValue([{ id: "room-204", name: "Room 204" }]),
      },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      term: {
        findFirst: vi.fn().mockResolvedValue({
          id: "term-1",
          startDate: new Date("2026-09-01T00:00:00Z"),
          endDate: new Date("2027-06-30T00:00:00Z"),
        }),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-60",
            groupId: null,
            group: null,
            scheduleConfirmed: true,
            timeSlotId: "slot-1",
            subject: "Honors Precalculus",
            tutorId: "tutor-mona",
            roomId: "room-204",
            dayOfWeek: 5, // Friday 2027-01-08
            startMin: 15 * 60 + 30,
            endMin: 16 * 60 + 30, // Historical 60-min slot must normalize to 45 min
            scheduleEffectiveFrom: null,
            tutees: [{ tuteeId: "tutee-1" }],
            tutor: {
              englishName: "Mona Rossi",
              username: "mona",
              user: { username: "mona" },
            },
          },
        ]),
      },
      sessionPlan: { findMany: sessionPlanFindMany },
    } as unknown as DomainDb;

    const result = await datedRoomSchedule(
      db,
      "tutor-me",
      { from: "2027-01-08", to: "2027-01-08" },
      new Date("2027-01-05T02:00:00Z"),
    );

    const projected = result.days[0]!.events[0]!;
    expect(projected.projected).toBe(true);
    expect(projected.startMin).toBe(15 * 60 + 30);
    expect(projected.endMin).toBe(16 * 60 + 15);
    const firstCallArgs = sessionPlanFindMany.mock.calls[0]?.[0] as
      | { where?: { sourceScheduleFingerprint?: { not?: string } } }
      | undefined;
    expect(firstCallArgs?.where?.sourceScheduleFingerprint).toEqual({
      not: "invalidated",
    });
  });

  it("preserves ordinary cohorts with PENDING or SPLIT_REQUESTED negotiations and returns full room catalog when roomId narrows events", async () => {
    const cohortFindMany = vi.fn().mockResolvedValue([
      {
        id: "cohort-stale", // Mocked evaluateOrdinaryCohorts returns roomLive: false for this id
        planId: "plan-negotiating",
        date: "2027-01-08",
        startMin: 16 * 60,
        endMin: 16 * 60 + 45,
        startsAt: new Date("2027-01-08T08:00:00Z"),
        endsAt: new Date("2027-01-08T08:45:00Z"),
        roomId: "room-204",
        online: false,
        rescheduled: false,
        refreshSuppressed: false,
        status: "SCHEDULED",
        plan: {
          id: "plan-negotiating",
          kind: "REGULAR",
          termId: "term-1",
          tutorId: "tutor-other",
          originalDate: "2027-01-08",
          tutor: {
            id: "tutor-other",
            englishName: "Sam",
            username: "sam",
            user: { username: "sam" },
          },
          assignments: [{ pairingId: "p-1", subject: "Biology", primary: true }],
          _count: { requests: 1 },
        },
        participants: [{ id: "sp-1", scheduleOverride: false }],
      },
    ]);
    const roomFindMany = vi.fn().mockResolvedValue([
      { id: "room-204", name: "Room 204" },
      { id: "room-205", name: "Room 205" },
    ]);
    const db = {
      room: { findMany: roomFindMany },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: { findMany: cohortFindMany },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
    } as unknown as DomainDb;

    const result = await datedRoomSchedule(
      db,
      "tutor-me",
      { from: "2027-01-08", to: "2027-01-08", roomId: "room-204" },
      new Date("2027-01-05T02:00:00Z"),
    );

    // Full room catalog is preserved for the Week view room selector even when roomId filters events
    expect(result.rooms).toHaveLength(2);
    const roomCallArgs = roomFindMany.mock.calls[0]?.[0] as
      | { where?: unknown }
      | undefined;
    expect(roomCallArgs?.where).toBeUndefined();

    // Prisma filter counts both PENDING and SPLIT_REQUESTED negotiations
    const cohortCallArgs = cohortFindMany.mock.calls[0]?.[0] as
      | {
          include?: {
            plan?: {
              select?: {
                _count?: {
                  select?: { requests?: { where?: { status?: unknown } } };
                };
              };
            };
          };
        }
      | undefined;
    expect(
      cohortCallArgs?.include?.plan?.select?._count?.select?.requests?.where
        ?.status,
    ).toEqual({ in: ["PENDING", "SPLIT_REQUESTED"] });

    expect(result.days[0]!.events).toHaveLength(1);
    expect(result.days[0]!.events[0]!.subject).toBe("Biology");
  });
});
