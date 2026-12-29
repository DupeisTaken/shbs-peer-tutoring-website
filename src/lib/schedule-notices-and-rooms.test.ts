import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  computeTimelineBounds,
  datedRoomScheduleInput,
  layoutOverlappingEvents,
  summarizeAdjacentOccupancy,
  weekRangeForDate,
  type DatedRoomEvent,
} from "./dated-room-schedule";
import {
  calendarDayDiff,
  calendarIsoWeekday,
  partitionScheduleNotices,
  selectUrgentScheduleNotice,
  summarizeSchoolCalendarOverrides,
} from "./schedule-notices";
import { addPlanningDays } from "./session-planning";

const isoDateArb = fc
  .integer({ min: 0, max: 365 * 4 })
  .map((offset) => addPlanningDays("2026-01-01", offset));

const eventArb = (roomId = "room-1") =>
  fc
    .tuple(
      fc.integer({ min: 0, max: 20 * 60 }),
      fc.integer({ min: 15, max: 180 }),
      fc.constantFrom<DatedRoomEvent["kind"]>(
        "REGULAR",
        "EXTRA",
        "RESCHEDULED",
        "PENDING_HOLD",
        "BLOCKED",
      ),
      fc.integer({ min: 1, max: 1000 }),
    )
    .map(([startMin, duration, kind, seq]) => ({
      id: `evt-${seq}-${startMin}-${duration}`,
      cohortId: kind === "BLOCKED" || kind === "PENDING_HOLD" ? null : `c-${seq}`,
      roomId,
      date: "2027-01-08",
      startMin,
      endMin: Math.min(24 * 60, startMin + duration),
      kind,
      subject: "Math",
      tutorName: "Tutor",
      tutorUsername: "tutor",
      isMine: false,
      reason: kind === "BLOCKED" ? "Exam" : null,
      projected: false,
    }));

describe("schedule-notices invariants", () => {
  it("groups contiguous closed dates into disjoint spans covering every closed day", () => {
    fc.assert(
      fc.property(
        isoDateArb,
        fc.uniqueArray(fc.integer({ min: 0, max: 20 }), {
          minLength: 1,
          maxLength: 12,
        }),
        (baseDate, offsets) => {
          const overrides = offsets.map((offset) => ({
            date: addPlanningDays(baseDate, offset),
            isSchoolDay: false,
            timetableWeekday: null,
          }));
          const grouped = summarizeSchoolCalendarOverrides(overrides, baseDate);
          const totalDays = grouped.reduce(
            (sum, item) => sum + (item.kind === "closure" ? item.dayCount : 1),
            0,
          );
          expect(totalDays).toBe(offsets.length);
          for (let i = 1; i < grouped.length; i++) {
            expect(calendarDayDiff(grouped[i - 1]!.to, grouped[i]!.from)).toBeGreaterThan(1);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("ignores inactive tombstones and normal weekday non-swap overrides", () => {
    const items = summarizeSchoolCalendarOverrides(
      [
        { date: "2027-01-04", isSchoolDay: true, timetableWeekday: null, active: true },
        { date: "2027-01-05", isSchoolDay: true, timetableWeekday: 2, active: true },
        { date: "2027-01-06", isSchoolDay: false, timetableWeekday: null, active: false },
        { date: "2027-01-09", isSchoolDay: true, timetableWeekday: 5, active: true },
      ],
      "2027-01-04",
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "timetableSwap",
      from: "2027-01-09",
      isWeekendMakeUp: true,
      effectiveTimetableWeekday: 5,
    });
  });

  it("partitions program notices strictly into upcoming (to >= today) and past (to < today)", () => {
    fc.assert(
      fc.property(
        isoDateArb,
        fc.array(
          fc.tuple(
            fc.integer({ min: -30, max: 30 }),
            fc.integer({ min: 0, max: 7 }),
            fc.constantFrom("PAUSE_REGULAR", "NOTICE"),
          ),
          { maxLength: 12 },
        ),
        (today, specs) => {
          const programDays = specs.map(([offset, span, effect], idx) => {
            const date = addPlanningDays(today, offset);
            return {
              date,
              endDate: addPlanningDays(date, span),
              reason: `Notice ${idx}`,
              schedulingEffect: effect,
            };
          });
          const { upcoming, past } = partitionScheduleNotices({
            today,
            programDays,
            schoolDays: [],
          });
          expect(upcoming.length + past.length).toBe(programDays.length);
          for (const item of upcoming) {
            expect(item.to >= today).toBe(true);
            expect(item.isActive).toBe(item.from <= today && item.to >= today);
          }
          for (const item of past) {
            expect(item.to < today).toBe(true);
          }
          // Past notices sorted newest-first
          for (let i = 1; i < past.length; i++) {
            expect(past[i - 1]!.to >= past[i]!.to).toBe(true);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("marks timetable swaps overlapping a tutoring pause with pausedByProgram", () => {
    const { upcoming } = partitionScheduleNotices({
      today: "2027-01-05",
      programDays: [
        {
          date: "2027-01-08",
          endDate: "2027-01-09",
          reason: "Exam Prep",
          schedulingEffect: "PAUSE_REGULAR",
        },
      ],
      schoolDays: [
        { date: "2027-01-08", isSchoolDay: true, timetableWeekday: 4, active: true },
        { date: "2027-01-11", isSchoolDay: true, timetableWeekday: 3, active: true },
      ],
    });
    const pausedSwap = upcoming.find((item) => item.id === "swap:2027-01-08");
    const activeSwap = upcoming.find((item) => item.id === "swap:2027-01-11");
    expect(pausedSwap?.kind).toBe("timetableSwap");
    expect(pausedSwap?.kind === "timetableSwap" && pausedSwap.pausedByProgram).toBe(true);
    expect(activeSwap?.kind === "timetableSwap" && activeSwap.pausedByProgram).toBeFalsy();
  });

  it("selects only active or <=7-day scheduling-impact notices for the urgent strip", () => {
    const { upcoming } = partitionScheduleNotices({
      today: "2026-12-29",
      programDays: [
        { date: "2026-12-30", reason: "Info only", schedulingEffect: "NOTICE" },
        { date: "2027-01-18", endDate: "2027-01-22", reason: "Finals", schedulingEffect: "PAUSE_REGULAR" },
      ],
      schoolDays: [
        { date: "2026-12-31", isSchoolDay: false, timetableWeekday: null, active: true },
        { date: "2027-01-01", isSchoolDay: false, timetableWeekday: null, active: true },
      ],
    });
    const urgent = selectUrgentScheduleNotice(upcoming, 7);
    expect(urgent?.primary.kind).toBe("closure");
    expect(urgent?.primary.from).toBe("2026-12-31");
    expect(urgent?.urgentCount).toBe(1);
    expect(urgent?.totalUpcomingCount).toBe(3);

    const distant = partitionScheduleNotices({
      today: "2026-12-20",
      programDays: [
        { date: "2027-01-18", endDate: "2027-01-22", reason: "Finals", schedulingEffect: "PAUSE_REGULAR" },
      ],
      schoolDays: [],
    });
    expect(selectUrgentScheduleNotice(distant.upcoming, 7)).toBeNull();
  });
});

describe("dated-room-schedule invariants", () => {
  it("maps every date into a 7-day Monday..Sunday range containing that date", () => {
    fc.assert(
      fc.property(isoDateArb, (date) => {
        const week = weekRangeForDate(date);
        expect(week.dates).toHaveLength(7);
        expect(calendarIsoWeekday(week.from)).toBe(1);
        expect(calendarIsoWeekday(week.to)).toBe(7);
        expect(week.dates).toContain(date);
        expect(datedRoomScheduleInput.safeParse({ from: week.from, to: week.to }).success).toBe(true);
      }),
      { numRuns: 60 },
    );
  });

  it("rejects ranges longer than 14 days or reversed dates", () => {
    expect(
      datedRoomScheduleInput.safeParse({ from: "2027-01-10", to: "2027-01-05" }).success,
    ).toBe(false);
    expect(
      datedRoomScheduleInput.safeParse({ from: "2027-01-01", to: "2027-01-15" }).success,
    ).toBe(false);
    expect(
      datedRoomScheduleInput.safeParse({ from: "2027-01-01", to: "2027-01-14" }).success,
    ).toBe(true);
  });

  it("computes non-negative gaps and exact nearest before/after events", () => {
    fc.assert(
      fc.property(
        fc.array(eventArb(), { maxLength: 10 }),
        fc.integer({ min: 60, max: 22 * 60 }),
        (events, targetStart) => {
          const targetEnd = targetStart + 45;
          const { before, after, conflicts } = summarizeAdjacentOccupancy(
            events,
            targetStart,
            targetEnd,
          );
          if (before.status === "occupied") {
            expect(before.gapMinutes).toBe(targetStart - before.event.endMin);
            expect(before.gapMinutes).toBeGreaterThanOrEqual(0);
          }
          if (after.status === "occupied") {
            expect(after.gapMinutes).toBe(after.event.startMin - targetEnd);
            expect(after.gapMinutes).toBeGreaterThanOrEqual(0);
          }
          const expectedConflicts = events.filter(
            (e) => e.startMin < e.endMin && e.startMin < targetEnd && e.endMin > targetStart,
          );
          expect(conflicts).toHaveLength(expectedConflicts.length);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("assigns non-overlapping timeline columns and covers all event bounds", () => {
    fc.assert(
      fc.property(fc.array(eventArb(), { maxLength: 12 }), (events) => {
        const placed = layoutOverlappingEvents(events);
        expect(placed).toHaveLength(events.length);
        for (const item of placed) {
          expect(item.column).toBeGreaterThanOrEqual(0);
          expect(item.column).toBeLessThan(item.columnCount);
        }
        // Events placed in the same column never overlap in time
        for (let i = 0; i < placed.length; i++) {
          for (let j = i + 1; j < placed.length; j++) {
            const a = placed[i]!;
            const b = placed[j]!;
            if (a.column === b.column) {
              const overlaps =
                a.event.startMin < b.event.endMin &&
                b.event.startMin < a.event.endMin;
              expect(overlaps).toBe(false);
            }
          }
        }
        const bounds = computeTimelineBounds(events);
        expect(bounds.startHour).toBeGreaterThanOrEqual(0);
        expect(bounds.endHour).toBeLessThanOrEqual(24);
        for (const event of events) {
          expect(bounds.startHour * 60).toBeLessThanOrEqual(event.startMin);
          expect(bounds.endHour * 60).toBeGreaterThanOrEqual(event.endMin);
        }
      }),
      { numRuns: 60 },
    );
  });
});
