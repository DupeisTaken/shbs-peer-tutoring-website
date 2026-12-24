import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SchoolCalendarOverride } from "~/lib/school-calendar";
import type { TutoringPauseRange } from "~/lib/tutoring-policy";
import * as programTime from "~/lib/program-time";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import type { TransactionDb } from "~/server/transactions";
import {
  assertDatedRoomBlackoutAvailable,
  baselineCalendarWeekday,
  datedUnavailableRooms,
  evaluateOrdinaryCohorts,
  timetableWeekdayMatchesPlan,
} from "./room-occupancy";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";

vi.mock("~/server/program/time-zone-reader", () => ({
  getProgramTimeZone: vi.fn().mockResolvedValue("Asia/Shanghai"),
}));

beforeEach(() => {
  vi.mocked(getProgramTimeZone).mockResolvedValue("Asia/Shanghai");
});
afterEach(() => vi.restoreAllMocks());

const now = new Date("2026-10-26T00:00:00Z");
const schedule = {
  termId: "term",
  dayOfWeek: 1,
  startMin: 900,
  endMin: 945,
};
const booking = (roomId = "room", date = "2026-11-02") => ({
  id: "source-cohort",
  roomId,
  date,
  startMin: 900,
  endMin: 945,
  startsAt: new Date(`${date}T07:00:00Z`),
  endsAt: new Date(`${date}T07:45:00Z`),
  refreshSuppressed: false,
  participants: [{ id: "participant" }],
  plan: { termId: "term", originalDate: date, assignments: [] as { pairingId: string }[] },
});
const offer = (id: string, startMin = 900) => ({
  id,
  roomId: "room",
  date: "2026-11-02",
  startMin,
  endMin: startMin + 45,
  startsAt: new Date(new Date("2026-11-02T07:00:00Z").getTime() + (startMin - 900) * 60_000),
  endsAt: new Date(new Date("2026-11-02T07:45:00Z").getTime() + (startMin - 900) * 60_000),
  cutoffAt: new Date("2026-11-02T07:00:00Z"),
});
type Request = {
  currentOfferId: string | null;
  offers: ReturnType<typeof offer>[];
};

function fixture({
  calendar = [],
  tutoringPauses = [],
  cohorts = [],
  requests = [],
  successors = [],
  term = { startDate: null, endDate: null },
  refreshSchedules = [],
}: {
  calendar?: SchoolCalendarOverride[];
  tutoringPauses?: TutoringPauseRange[];
  cohorts?: ReturnType<typeof booking>[];
  requests?: Request[];
  successors?: { sourcePairingId: string; targetPairingId: string }[];
  term?: { startDate: Date | null; endDate: Date | null };
  refreshSchedules?: { sourceTermId: string; state: string; executeAt: Date; version: number; updatedAt: Date }[];
} = {}) {
  const raw = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    schoolCalendarDay: { findMany: vi.fn().mockResolvedValue(calendar) },
    programCalendarDay: { findMany: vi.fn().mockResolvedValue(tutoringPauses) },
    term: { findUniqueOrThrow: vi.fn().mockResolvedValue(term) },
    scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue(refreshSchedules) },
    sessionPlanCohort: { findMany: vi.fn().mockResolvedValue(cohorts) },
    sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue(requests.map((row) => ({ ...row, cohortId: "source-cohort", plan: { termId: "term" } }))) },
    pairingExecutionSuccessor: { findMany: vi.fn(async ({ where }: { where?: { targetPairingId: { in: string[] } } }) =>
      successors.filter(row => !where || where.targetPairingId.in.includes(row.targetPairingId))) },
  };
  return { raw, db: raw as unknown as TransactionDb };
}

describe("dated recurring room availability", () => {
  it("releases an offer before cutoff when its unreconciled source is beyond cutoff in weekly and blackout readers", async () => {
    const source = booking();
    const cutoff = { sourceTermId: "term", state: "SCHEDULED", executeAt: new Date("2026-11-02T06:45:00Z"), version: 1, updatedAt: now };
    const { db } = fixture({ cohorts: [source], requests: [{ currentOfferId: "current", offers: [offer("current", 840)] }], refreshSchedules: [cutoff] });
    const targetSchedule = { ...schedule, startMin: 840, endMin: 885 };
    expect(await datedUnavailableRooms(db, targetSchedule, ["room"], now)).toEqual(new Set());
    await expect(assertDatedRoomBlackoutAvailable(db, { roomId: "room", dayOfWeek: 1, startMin: 840, endMin: 885 }, now)).resolves.toBeUndefined();
    cutoff.state = "CANCELLED";
    expect(await datedUnavailableRooms(db, targetSchedule, ["room"], now)).toEqual(new Set(["room"]));
    source.refreshSuppressed = true;
    expect(await datedUnavailableRooms(db, targetSchedule, ["room"], now)).toEqual(new Set());
    await expect(assertDatedRoomBlackoutAvailable(db, { roomId: "room", dayOfWeek: 1, startMin: 840, endMin: 885 }, now)).resolves.toBeUndefined();
  });
  it("releases post-refresh dated rooms and pending holds before maintenance but preserves exact-end and started bookings", async () => {
    const cutoff = { sourceTermId: "term", state: "SCHEDULED", executeAt: new Date("2026-11-02T07:44:59Z"), version: 1, updatedAt: now };
    const { db } = fixture({ cohorts: [booking()], requests: [{ currentOfferId: "current", offers: [offer("current")] }], refreshSchedules: [cutoff] });
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(new Set());
    await expect(assertDatedRoomBlackoutAvailable(db, { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 }, now)).resolves.toBeUndefined();
    cutoff.executeAt = new Date("2026-11-02T07:45:00Z");
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(new Set(["room"]));
    cutoff.executeAt = new Date("2026-11-02T07:44:59Z");
    cutoff.updatedAt = new Date("2026-11-02T07:00:00Z");
    await expect(assertDatedRoomBlackoutAvailable(db, { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 }, new Date("2026-11-02T07:00:00Z"))).rejects.toThrow("agreed dated session");
  });
  it("ignores paused weekly defaults while explicit dated bookings still prohibit physical blackouts", async () => {
    const { db } = fixture({
      cohorts: [booking()],
      tutoringPauses: [{ date: "2026-11-02", endDate: "2026-11-02", schedulingEffect: "PAUSE_REGULAR" }],
    });
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(new Set());
    await expect(assertDatedRoomBlackoutAvailable(db, { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 }, now)).rejects.toThrow("agreed dated session");
  });
  it("uses mapped weekdays, reset defaults and inclusive calendar term bounds", async () => {
    const dates = [
      "2026-11-07",
      "2026-11-02",
      "2026-11-09",
      "2026-10-26",
      "2026-11-16",
      "2026-11-23",
    ];
    const { db } = fixture({
      calendar: [
        { date: "2026-11-07", isSchoolDay: true, timetableWeekday: 1 },
        {
          date: "2026-11-02",
          isSchoolDay: false,
          active: false,
          scheduleRevision: 4,
        },
        { date: "2026-11-09", isSchoolDay: false },
      ],
      cohorts: dates.map((date) => booking(date, date)),
      term: {
        startDate: new Date("2026-11-02T00:00:00Z"),
        endDate: new Date("2026-11-16T00:00:00Z"),
      },
    });
    const bounds = vi.spyOn(programTime, "storedCalendarDateKey");
    expect(await datedUnavailableRooms(db, schedule, dates, now)).toEqual(
      new Set(["2026-11-07", "2026-11-02", "2026-11-16"]),
    );
    expect(bounds).toHaveBeenCalledTimes(2);
  });

  it.each(["America/New_York", "Asia/Shanghai"])(
    "matches room occupancy to the inclusive calendar dates in %s",
    async (timeZone) => {
      vi.mocked(getProgramTimeZone).mockResolvedValue(timeZone);
      const dates = ["2026-10-27", "2026-10-28", "2026-10-30", "2026-11-02"];
      const term: { startDate: Date | null; endDate: Date | null } = {
        startDate: new Date("2026-10-28T00:00:00Z"),
        endDate: new Date("2026-10-30T00:00:00Z"),
      };
      const { db } = fixture({
        calendar: dates.map((date) => ({ date, isSchoolDay: true, timetableWeekday: 1 })),
        cohorts: dates.map((date) => booking(date, date)),
        term,
      });
      expect(await datedUnavailableRooms(db, schedule, dates, now)).toEqual(
        new Set(["2026-10-28", "2026-10-30"]),
      );

      term.startDate = null;
      term.endDate = null;
      expect(await datedUnavailableRooms(db, schedule, dates, now)).toEqual(new Set(dates));
    },
  );

  it("reads changed calendar and term facts in a new operation", async () => {
    const day: SchoolCalendarOverride = { date: "2026-11-02", isSchoolDay: true };
    const term = { startDate: null, endDate: new Date("2026-11-03T00:00:00Z") };
    const { db } = fixture({ calendar: [day], term, cohorts: [booking()] });
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(
      new Set(["room"]),
    );
    day.isSchoolDay = false;
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(
      new Set(),
    );
    day.isSchoolDay = true;
    term.endDate = new Date("2026-11-01T00:00:00Z");
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(
      new Set(),
    );
  });

  it("preserves own-unit exclusions, strict adjacency and only current pending offers", async () => {
    const own = booking("own");
    own.plan.assignments = [{ pairingId: "selected" }, { pairingId: "sibling" }];
    const moved = booking("moved");
    moved.plan.originalDate = "2026-10-26";
    moved.plan.assignments = [{ pairingId: "selected" }];
    const adjacent = { ...booking("adjacent"), startMin: 945, endMin: 990 };
    const { db } = fixture({
      cohorts: [own, moved, adjacent, { ...booking("empty"), participants: [] }],
      requests: [
        {
          currentOfferId: "current",
          offers: [offer("obsolete"), offer("current", 945)],
        },
      ],
    });
    expect(
      await datedUnavailableRooms(
        db,
        { ...schedule, excludePairingId: "selected" },
        ["own", "moved", "adjacent", "empty", "room"],
        now,
      ),
    ).toEqual(new Set(["moved"]));
    const { db: held } = fixture({
      requests: [
        {
          currentOfferId: "current",
          offers: [offer("obsolete", 945), offer("current")],
        },
      ],
    });
    expect(await datedUnavailableRooms(held, schedule, ["room"], now)).toEqual(
      new Set(["room"]),
    );
  });

  it("excludes transitive transfer predecessors while retaining unrelated and moved reservations", async () => {
    const original = booking("original-room");
    original.plan.assignments = [{ pairingId: "original" }];
    const moved = booking("moved-room");
    moved.plan.originalDate = "2026-10-26";
    moved.plan.assignments = [{ pairingId: "original" }];
    const unrelated = booking("unrelated-room");
    unrelated.plan.assignments = [{ pairingId: "unrelated" }];
    const { db } = fixture({
      cohorts: [original, moved, unrelated],
      successors: [
        { sourcePairingId: "original", targetPairingId: "intermediate" },
        { sourcePairingId: "intermediate", targetPairingId: "current" },
        { sourcePairingId: "unrelated", targetPairingId: "another-current" },
      ],
    });
    expect(await datedUnavailableRooms(db, { ...schedule, excludePairingId: "current" },
      ["original-room", "moved-room", "unrelated-room"], now)).toEqual(new Set(["moved-room", "unrelated-room"]));
  });

  it("retains lazy term-boundary errors when no reservation reaches that comparison", async () => {
    const { db, raw } = fixture({
      term: { startDate: new Date(NaN), endDate: new Date(NaN) },
      cohorts: [{ ...booking(), startMin: 945, endMin: 990 }],
    });
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(
      new Set(),
    );
    raw.sessionPlanCohort.findMany.mockResolvedValue([booking()]);
    await expect(
      datedUnavailableRooms(db, schedule, ["room"], now),
    ).rejects.toThrow(RangeError);
  });

  it("matches 60-minute weekly schedules against their own 45-minute planned cohorts", async () => {
    const own = booking("own");
    own.plan.assignments = [{ pairingId: "selected" }, { pairingId: "sibling" }];
    const { db } = fixture({ cohorts: [own] });
    expect(
      await datedUnavailableRooms(
        db,
        { ...schedule, endMin: 960, excludePairingId: "selected" },
        ["own"],
        now,
      ),
    ).toEqual(new Set());
  });

  it("ignores stale ordinary REGULAR room cohorts while preserving live and agreed dated room holds", async () => {
    const staleMoved = {
      ...booking("stale-moved"),
      id: "cohort-stale-moved",
      planId: "plan-stale-moved",
      rescheduled: false,
      participants: [{ id: "p1", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-a",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "moved-pairing" }],
      },
    };
    const staleRoomChanged = {
      ...booking("stale-room"),
      id: "cohort-stale-room",
      planId: "plan-stale-room",
      rescheduled: false,
      participants: [{ id: "p2", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-b",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "room-changed-pairing" }],
      },
    };
    const liveOrdinary = {
      ...booking("live-ordinary"),
      id: "cohort-live-ordinary",
      planId: "plan-live-ordinary",
      rescheduled: false,
      participants: [{ id: "p3", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-c",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "live-pairing" }],
      },
    };
    const explicitOverride = {
      ...booking("explicit-override"),
      id: "cohort-explicit-override",
      planId: "plan-explicit-override",
      rescheduled: false,
      participants: [{ id: "p4", scheduleOverride: true }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-a",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "moved-pairing" }],
      },
    };
    const { raw, db } = fixture({
      cohorts: [staleMoved, staleRoomChanged, liveOrdinary, explicitOverride],
    });
    const extended = Object.assign(raw, {
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "moved-pairing",
            tutorId: "tutor-a",
            termId: "term",
            groupId: null,
            scheduleConfirmed: true,
            dayOfWeek: 2,
            startMin: 900,
            roomId: "stale-moved",
            term: { active: true },
            tutor: { status: "ACTIVE" },
            tutees: [{ tuteeId: "t1" }],
          },
          {
            id: "room-changed-pairing",
            tutorId: "tutor-b",
            termId: "term",
            groupId: null,
            scheduleConfirmed: true,
            dayOfWeek: 1,
            startMin: 900,
            roomId: "different-room",
            term: { active: true },
            tutor: { status: "ACTIVE" },
            tutees: [{ tuteeId: "t2" }],
          },
          {
            id: "live-pairing",
            tutorId: "tutor-c",
            termId: "term",
            groupId: null,
            scheduleConfirmed: true,
            dayOfWeek: 1,
            startMin: 900,
            roomId: "live-ordinary",
            term: { active: true },
            tutor: { status: "ACTIVE" },
            tutees: [{ tuteeId: "t3" }],
          },
        ]),
      },
    });
    expect(
      await datedUnavailableRooms(
        extended as unknown as TransactionDb,
        schedule,
        ["stale-moved", "stale-room", "live-ordinary", "explicit-override"],
        now,
      ),
    ).toEqual(new Set(["live-ordinary", "explicit-override"]));
    expect(db).toBeDefined();
  });

  it("ignores stale ordinary cohorts after an individual pairing joins a group or a group gains a member", async () => {
    const staleCombinedIndividual = {
      ...booking("stale-indiv-combined"),
      id: "cohort-stale-indiv",
      planId: "plan-stale-indiv",
      rescheduled: false,
      participants: [{ id: "p1", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-a",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "indiv-now-grouped" }],
      },
    };
    const staleExpandedGroup = {
      ...booking("stale-expanded-group"),
      id: "cohort-stale-group",
      planId: "plan-stale-group",
      rescheduled: false,
      participants: [{ id: "p2", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-b",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "group-p1" }, { pairingId: "group-p2" }],
      },
    };
    const { raw } = fixture({
      cohorts: [staleCombinedIndividual, staleExpandedGroup],
    });
    const extended = Object.assign(raw, {
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: "indiv-now-grouped",
              tutorId: "tutor-a",
              termId: "term",
              groupId: "group-new",
              scheduleConfirmed: true,
              dayOfWeek: 1,
              startMin: 900,
              roomId: "stale-indiv-combined",
              term: { active: true },
              tutor: { status: "ACTIVE" },
              tutees: [{ tuteeId: "t1" }],
            },
            {
              id: "group-p1",
              tutorId: "tutor-b",
              termId: "term",
              groupId: "group-expanded",
              scheduleConfirmed: true,
              dayOfWeek: 1,
              startMin: 900,
              roomId: "stale-expanded-group",
              term: { active: true },
              tutor: { status: "ACTIVE" },
              tutees: [{ tuteeId: "t2" }],
            },
            {
              id: "group-p2",
              tutorId: "tutor-b",
              termId: "term",
              groupId: "group-expanded",
              scheduleConfirmed: true,
              dayOfWeek: 1,
              startMin: 900,
              roomId: "stale-expanded-group",
              term: { active: true },
              tutor: { status: "ACTIVE" },
              tutees: [{ tuteeId: "t2" }],
            },
          ])
          .mockResolvedValueOnce([
            { id: "group-p1", groupId: "group-expanded" },
            { id: "group-p2", groupId: "group-expanded" },
            { id: "group-p3", groupId: "group-expanded" },
          ]),
      },
    });
    expect(
      await datedUnavailableRooms(
        extended as unknown as TransactionDb,
        schedule,
        ["stale-indiv-combined", "stale-expanded-group"],
        now,
      ),
    ).toEqual(new Set());
  });

  it("ignores active-period dated room bookings when validating an inactive historical period", async () => {
    const { db } = fixture({
      term: { active: false, startDate: null, endDate: null } as unknown as {
        startDate: Date | null;
        endDate: Date | null;
      },
      cohorts: [booking("room")],
    });
    expect(await datedUnavailableRooms(db, schedule, ["room"], now)).toEqual(
      new Set(),
    );
  });

  it("excludes unswept expired offers (cutoffAt <= now, offer.startsAt <= now, source.startsAt <= now) and CANCEL requests from live room holds (#1009)", async () => {
    const expiredCutoff = { ...offer("expired-cutoff"), cutoffAt: now };
    const { db: dbExpiredCutoff } = fixture({
      requests: [{ currentOfferId: "expired-cutoff", offers: [expiredCutoff] }],
    });
    expect(
      await datedUnavailableRooms(dbExpiredCutoff, schedule, ["room"], now),
    ).toEqual(new Set());
    await expect(
      assertDatedRoomBlackoutAvailable(
        dbExpiredCutoff,
        { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 },
        now,
      ),
    ).resolves.toBeUndefined();

    const expiredOfferStart = {
      ...offer("expired-offer-start"),
      startsAt: now,
      cutoffAt: new Date("2026-11-02T07:00:00Z"),
    };
    const { db: dbExpiredStart } = fixture({
      requests: [
        { currentOfferId: "expired-offer-start", offers: [expiredOfferStart] },
      ],
    });
    expect(
      await datedUnavailableRooms(dbExpiredStart, schedule, ["room"], now),
    ).toEqual(new Set());
    await expect(
      assertDatedRoomBlackoutAvailable(
        dbExpiredStart,
        { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 },
        now,
      ),
    ).resolves.toBeUndefined();

    const startedSource = {
      ...booking("other-room", "2026-11-03"),
      id: "source-cohort",
      roomId: null as unknown as string,
      startsAt: now,
    };
    const { db: dbStartedSource } = fixture({
      cohorts: [startedSource],
      requests: [{ currentOfferId: "live-offer", offers: [offer("live-offer")] }],
    });
    expect(
      await datedUnavailableRooms(dbStartedSource, schedule, ["room"], now),
    ).toEqual(new Set());
    await expect(
      assertDatedRoomBlackoutAvailable(
        dbStartedSource,
        { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 },
        now,
      ),
    ).resolves.toBeUndefined();

    const { db: dbCancel, raw: rawCancel } = fixture();
    rawCancel.sessionPlanningRequest.findMany.mockResolvedValue([
      {
        cohortId: "source-cohort",
        kind: "CANCEL",
        plan: { termId: "term" },
        currentOfferId: "cancel-offer",
        offers: [offer("cancel-offer")],
      },
    ]);
    expect(await datedUnavailableRooms(dbCancel, schedule, ["room"], now)).toEqual(
      new Set(),
    );
    await expect(
      assertDatedRoomBlackoutAvailable(
        dbCancel,
        { roomId: "room", dayOfWeek: 1, startMin: 900, endMin: 945 },
        now,
      ),
    ).resolves.toBeUndefined();
  });

  it.each(["cohorts", "requests"] as const)(
    "keeps the 5001-row %s guard and exact query caps",
    async (collection) => {
      const { db, raw } = fixture();
      if (collection === "cohorts") {
        raw.sessionPlanCohort.findMany.mockResolvedValue(
          Array.from({ length: 5001 }, () => booking()),
        );
      } else {
        raw.sessionPlanningRequest.findMany.mockResolvedValue(
          Array.from({ length: 5001 }, () => ({ currentOfferId: null, offers: [] })),
        );
      }
      await expect(
        datedUnavailableRooms(db, schedule, ["room"], now),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "Too many dated room bookings to safely review this change.",
      });
      expect(raw.sessionPlanCohort.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5001 }),
      );
      expect(raw.sessionPlanningRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5001 }),
      );
    },
  );
});

describe("dated physical blackout guard", () => {
  const afternoonBlackout = {
    roomId: "room",
    dayOfWeek: 1,
    startMin: 785,
    endMin: 985,
  };

  function ordinaryBlackoutFixture() {
    const cohort = {
      ...booking(),
      planId: "ordinary-plan",
      startMin: 975,
      endMin: 1020,
      startsAt: new Date("2026-11-02T08:15:00Z"),
      endsAt: new Date("2026-11-02T09:00:00Z"),
      rescheduled: false,
      participants: [{ id: "participant", scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "synthetic-tutor",
        originalDate: "2026-11-02",
        assignments: [{ pairingId: "ordinary-pairing" }],
        _count: { requests: 0 },
      },
    };
    const pairing = {
      id: "ordinary-pairing",
      tutorId: "synthetic-tutor",
      termId: "term",
      groupId: null,
      scheduleConfirmed: true,
      dayOfWeek: 1,
      startMin: 990,
      roomId: "room",
      term: { active: true },
      tutor: { status: "ACTIVE" },
      tutees: [{ tuteeId: "synthetic-learner" }],
    };
    const { raw, db } = fixture({ cohorts: [cohort] });
    const extended = Object.assign(raw, {
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany: vi.fn().mockResolvedValue([pairing]) },
    });
    return { db, raw: extended, cohort, pairing };
  }

  it("releases an obsolete ordinary time after the source moved but keeps a live ordinary booking", async () => {
    const { db, raw, pairing } = ordinaryBlackoutFixture();
    await expect(
      assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
    ).resolves.toBeUndefined();

    pairing.startMin = 975;
    await expect(
      assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
    ).rejects.toThrow("agreed dated session");
    expect(raw.sessionPlanCohort.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          plan: {
            include: {
              assignments: true,
              _count: {
                select: {
                  requests: {
                    where: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
                  },
                },
              },
            },
          },
          participants: {
            where: { status: "SCHEDULED" },
            select: { id: true, scheduleOverride: true },
          },
        },
      }),
    );
  });

  it("releases an ordinary projection of a room the live source no longer occupies", async () => {
    const { db, pairing } = ordinaryBlackoutFixture();
    pairing.startMin = 975;
    pairing.roomId = "new-room";
    await expect(
      assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
    ).resolves.toBeUndefined();
  });

  it.each(["extra", "rescheduled", "moved", "override", "started"] as const)(
    "preserves a %s dated commitment even when its ordinary source changed",
    async (kind) => {
      const { db, cohort } = ordinaryBlackoutFixture();
      if (kind === "extra") cohort.plan.kind = "EXTRA";
      if (kind === "rescheduled") cohort.rescheduled = true;
      if (kind === "moved") {
        cohort.date = "2026-11-09";
        cohort.startsAt = new Date("2026-11-09T08:15:00Z");
        cohort.endsAt = new Date("2026-11-09T09:00:00Z");
      }
      if (kind === "override") {
        cohort.participants.push({ id: "agreed-participant", scheduleOverride: true });
      }
      await expect(
        assertDatedRoomBlackoutAvailable(
          db,
          afternoonBlackout,
          kind === "started" ? cohort.startsAt : now,
        ),
      ).rejects.toThrow("agreed dated session");
    },
  );

  it("preserves a pending offer after its ordinary publication's source time changes", async () => {
    const { db, raw } = ordinaryBlackoutFixture();
    raw.sessionPlanningRequest.findMany.mockResolvedValue([
      {
        cohortId: "source-cohort",
        plan: { termId: "term" },
        currentOfferId: "current",
        offers: [offer("current", 975)],
      },
    ]);
    await expect(
      assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
    ).rejects.toThrow("agreed dated session");
  });

  it.each(["PENDING", "SPLIT_REQUESTED"])(
    "preserves the original lesson deferred by a %s negotiation outside the blackout or room",
    async () => {
      const { db, raw, cohort } = ordinaryBlackoutFixture();
      // The independent source-plan count sees an open negotiation even when
      // its offer uses another room and the room-filtered read returns no hold.
      cohort.plan._count.requests = 1;
      raw.sessionPlanningRequest.findMany.mockResolvedValue([]);
      await expect(
        assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
      ).rejects.toThrow("agreed dated session");

      // Even an offer in this room outside school hours leaves the original
      // lesson scheduled until the negotiation settles and reconciliation runs.
      raw.sessionPlanningRequest.findMany.mockResolvedValue([
        {
          cohortId: "source-cohort",
          plan: { termId: "term" },
          currentOfferId: "evening-offer",
          offers: [offer("evening-offer", 1090)],
        },
      ]);
      await expect(
        assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
      ).rejects.toThrow("agreed dated session");
      expect(raw.pairing.findMany).not.toHaveBeenCalled();
      expect(raw.sessionPlanCohort.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            plan: {
              include: {
                assignments: true,
                _count: {
                  select: {
                    requests: {
                      where: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
                    },
                  },
                },
              },
            },
            participants: {
              where: { status: "SCHEDULED" },
              select: { id: true, scheduleOverride: true },
            },
          },
        }),
      );
    },
  );

  it.each(["cohorts", "requests"] as const)(
    "retains the bounded %s read before ordinary source filtering",
    async (collection) => {
      const { db, raw } = ordinaryBlackoutFixture();
      if (collection === "cohorts") {
        raw.sessionPlanCohort.findMany.mockResolvedValue(
          Array.from({ length: 5001 }, () => booking()),
        );
      } else {
        raw.sessionPlanningRequest.findMany.mockResolvedValue(
          Array.from({ length: 5001 }, () => ({ currentOfferId: null, offers: [] })),
        );
      }
      await expect(
        assertDatedRoomBlackoutAvailable(db, afternoonBlackout, now),
      ).rejects.toThrow("Too many dated reservations");
      expect(raw.sessionPlanCohort.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5001 }),
      );
      expect(raw.sessionPlanningRequest.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5001 }),
      );
      expect(raw.pairing.findMany).not.toHaveBeenCalled();
    },
  );

  it("keeps civil weekdays and holiday extras independent of school calendar mappings", async () => {
    const { db, raw } = fixture({
      calendar: [{ date: "2026-11-07", isSchoolDay: false }],
      cohorts: [booking("room", "2026-11-07")],
    });
    await expect(
      assertDatedRoomBlackoutAvailable(
        db,
        { roomId: "room", dayOfWeek: 6, startMin: 900, endMin: 945 },
        now,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      assertDatedRoomBlackoutAvailable(
        db,
        { roomId: "room", dayOfWeek: 6, startMin: 945, endMin: 990 },
        now,
      ),
    ).resolves.toBeUndefined();
    expect(raw.schoolCalendarDay.findMany).not.toHaveBeenCalled();
  });

  it("suppresses kept pre-cutover ordinary cohorts and releases occupancy when a timetable-swap override changes the weekday (#1082)", async () => {
    // 2026-11-04 is a Wednesday (ISO weekday 3). The pairing was edited after
    // cutoff to Friday (dayOfWeek: 5) starting next Monday (2026-11-09), so
    // 2026-11-04 is a kept pre-cutover session originally on Wednesday (3).
    expect(baselineCalendarWeekday("2026-11-04")).toBe(3);
    expect(timetableWeekdayMatchesPlan(3, "2026-11-04", 5, true)).toBe(true);
    expect(timetableWeekdayMatchesPlan(5, "2026-11-04", 5, true)).toBe(false);
    expect(timetableWeekdayMatchesPlan(5, "2026-11-13", 5, false)).toBe(true);
    expect(timetableWeekdayMatchesPlan(null, "2026-11-04", 5, true)).toBe(false);

    const preCutoverCohort = {
      id: "pre-cutover-wed",
      planId: "plan-wed",
      date: "2026-11-04",
      startMin: 900,
      roomId: "room-wed",
      rescheduled: false,
      participants: [{ scheduleOverride: false }],
      plan: {
        kind: "REGULAR",
        termId: "term",
        tutorId: "tutor-a",
        originalDate: "2026-11-04",
        assignments: [{ pairingId: "edited-pairing" }],
      },
    };
    const mockTx = {
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      pairingExecutionSuccessor: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "edited-pairing",
            tutorId: "tutor-a",
            termId: "term",
            groupId: null,
            scheduleConfirmed: true,
            scheduleEffectiveFrom: "2026-11-09",
            dayOfWeek: 5,
            startMin: 960,
            roomId: "room-fri",
            term: { active: true },
            tutor: { status: "ACTIVE" },
            tutees: [{ tuteeId: "tutee-1" }],
          },
        ]),
      },
    } as unknown as TransactionDb;

    // Without a timetable-swap override, Wednesday runs Wednesday's timetable -> kept pre-cutover cohort is live.
    const normalResult = await evaluateOrdinaryCohorts(
      mockTx,
      [preCutoverCohort],
      createSchoolCalendarSnapshot([]),
      new Set(),
    );
    expect(normalResult.get("pre-cutover-wed")).toEqual({
      scheduleLive: true,
      roomLive: true,
      liveOrdinaryTuteeIds: new Set(["tutee-1"]),
    });

    // With a timetable-swap override (Wednesday follows Friday's timetable = 5),
    // the kept Wednesday pre-cutover session must be suppressed and release both room & participant occupancy.
    const swappedResult = await evaluateOrdinaryCohorts(
      mockTx,
      [preCutoverCohort],
      createSchoolCalendarSnapshot([
        { date: "2026-11-04", isSchoolDay: true, timetableWeekday: 5 },
      ]),
      new Set(),
    );
    expect(swappedResult.get("pre-cutover-wed")).toEqual({
      scheduleLive: false,
      roomLive: false,
      liveOrdinaryTuteeIds: new Set(),
    });
  });
});
