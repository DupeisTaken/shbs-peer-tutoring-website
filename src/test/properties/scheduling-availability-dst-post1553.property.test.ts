import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  classifyAndSortAssignmentTutors,
  formatTutorWorkloadCompact,
} from "~/lib/tutor-assignment-options";
import {
  getMeetingAutoExemption,
  resolveTermForMeetingDate,
  type MeetingTermWindow,
} from "~/lib/meeting-quarter";
import {
  earliestFutureRecruitmentOpening,
  effectiveNextRecruitmentOpening,
} from "~/lib/next-recruitment";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import {
  MAX_COMBINED_ASSIGNMENTS,
  resolveCombineAddition,
  resolveCombineRemoval,
  type CombineSelectableEntry,
} from "~/lib/pairing-group-selection";
import {
  crossesSemester,
  crossesYear,
  getPeriodDisplay,
  isSchoolYear,
  nextPeriod,
  nextSchoolYear,
  prevSchoolYear,
  QUARTERS,
  quarterSemester,
  schoolYearForDate,
  type Period,
  type Quarter,
} from "~/lib/period";
import {
  isValidDateKey,
  parseTermDateKey,
  termDateKey,
} from "~/lib/period-end-date";
import { personalScheduleWindow } from "~/lib/personal-schedule";
import {
  plannedIntervalsOverlap,
  type PlannedInterval,
} from "~/lib/planned-scheduling";
import {
  isProgramTimeZone,
  parseProgramDateTime,
  programDateKey,
  programDateTimeInput,
  programDayEnd,
  programDayStart,
  programMinuteOfDay,
  programWallClock,
} from "~/lib/program-time";
import {
  programTimeZoneInputLabel,
  programTimeZoneLabel,
} from "~/lib/program-time-zone-label";
import { programTimeZoneOptions } from "~/lib/program-time-zone-options";
import {
  DAY_MS,
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  HOUR_MS,
  meetingExcuseCutoffMs,
  optOutCooldownMs,
  parseCutoffTimeInput,
  sessionResponseWindowMs,
  signupVerificationWindowMs,
} from "~/lib/program-timing";
import {
  recruitmentStatus,
  recruitmentWindow,
  type RecruitmentWindow,
} from "~/lib/recruitment";
import { resolveRecruitmentNoticeWindow } from "~/lib/recruitment-notice-window";
import { roomBlockReview } from "~/lib/room-block-review";
import {
  blockOverlapsSlot,
  buildSharedBlockCounts,
  formatCompactWeekdaySpans,
  formatMergedTimeSpans,
  groupRoomBlocksByDay,
  groupRoomBlocksByReason,
  summarizeSharedRoomRules,
  type RoomBlockSummaryInput,
} from "~/lib/room-schedule-summary";
import {
  upcomingPreview,
  type SchedulePreviewItem,
} from "~/lib/schedule-overview";
import {
  consolidateSessionBlocks,
  type SessionBlockRow,
} from "~/lib/session-blocks";
import {
  renderSessionCalendar,
  type SessionCalendarEvent,
} from "~/lib/session-calendar";
import {
  addPlanningDays,
  assignmentRoster,
  eligibleExtraPairingDefaultDate,
  extraSessionWindowStatus,
  PLANNED_SESSION_MINUTES,
  plannedWindow,
} from "~/lib/session-planning";
import { isSignupWindowOpen, signupCountdown } from "~/lib/signup-window";
import { hmToMin, minToHm } from "~/lib/time";
import {
  filterPlanSubjectsForTutees,
  resolveLocalWallClockToUtc,
} from "~/lib/tutee-excuse";
import {
  interviewReminderDestination,
  REMINDER_LATE_MS,
  reminderIsDue,
  reminderKey,
  resolveReminderOccurrence,
  type EventReminderAccount,
  type PreloadedReminderCohort,
} from "~/server/email/event-reminder-occurrences";
import {
  addCivilDays,
  computeNextWeeklyWakeMs,
  currentWeeklyWindow,
  isoWeekdayOfDateKey,
  isWeeklyReminderDue,
  type WeeklyReminderSchedule,
} from "~/server/email/weekly-window";
import { tutoringPauseNoticeRange } from "~/server/session-planning/pause-policy";
import {
  continuationPublication,
  latestContinuationPublications,
  regularPublicationRevision,
} from "~/server/session-planning/schedule-calc";
import type { DomainDb } from "~/server/transactions";
import {
  boundedDateArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  PROP_RUNS,
  prototypeKeyArb,
  safeIdArb,
  schoolYearArb,
} from "./helpers";

const EXTREME_DST_ZONES = [
  "UTC",
  "Asia/Shanghai",
  "America/New_York",
  "Europe/London",
  "Asia/Kolkata",
  "Asia/Kathmandu",
  "Pacific/Chatham",
  "America/Santiago",
  "America/Havana",
  "Africa/Cairo",
  "Australia/Lord_Howe",
  "Antarctica/Troll",
] as const;

const extremeDstZoneArb = fc.constantFrom(...EXTREME_DST_ZONES);
const quarterArb: fc.Arbitrary<Quarter> = fc.constantFrom(...QUARTERS);
const weekdayArb = fc.integer({ min: 1, max: 7 });

const IMPOSSIBLE_GREGORIAN_DATES = [
  "2025-02-29",
  "2026-02-29",
  "2027-02-29",
  "2100-02-29",
  "2024-02-30",
  "2026-02-31",
  "2026-04-31",
  "2026-06-31",
  "2026-09-31",
  "2026-11-31",
  "2026-00-15",
  "2026-13-01",
  "2026-01-00",
  "2026-01-32",
] as const;

const impossibleDateArb = fc.constantFrom(...IMPOSSIBLE_GREGORIAN_DATES);

const DAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const formatShortDay = (d: number) => DAY_NAMES[d] ?? "";

// ============================================================================
// 1. DST Transitions, Extreme Offsets & Wall-Clock Algebra
// ============================================================================
describe("1. DST transitions, extreme offsets & wall-clock algebra", () => {
  it("programWallClock agrees component-by-component with programDateTimeInput, programDateKey & programMinuteOfDay across extreme zones, leap days & year-end", () => {
    const boundaryInstantsArb = fc.oneof(
      boundedDateArb,
      fc.constantFrom(
        new Date("2024-02-29T00:00:00.000Z"),
        new Date("2024-02-29T23:59:59.999Z"),
        new Date("2025-12-31T23:59:59.999Z"),
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-03-08T06:59:59.999Z"),
        new Date("2026-03-08T07:00:00.000Z"),
        new Date("2026-11-01T05:30:00.123Z"),
        new Date("2026-09-26T14:00:00.000Z"), // Chatham spring-forward
        new Date("2026-10-03T15:30:00.000Z"), // Lord Howe 30-min spring-forward
        new Date("2026-03-29T01:00:00.000Z"), // Antarctica/Troll 120-min spring-forward
        new Date("2028-02-29T12:34:56.789Z"),
      ),
    );

    fc.assert(
      fc.property(boundaryInstantsArb, extremeDstZoneArb, (instant, timeZone) => {
        const wall = programWallClock(instant, timeZone);
        const input = programDateTimeInput(instant, timeZone);
        expect(wall.dateKey).toBe(programDateKey(instant, timeZone));
        expect(wall.dateKey).toBe(input.slice(0, 10));
        expect(wall.minuteOfDay).toBe(programMinuteOfDay(instant, timeZone));
        expect(wall.minuteOfDay).toBeGreaterThanOrEqual(0);
        expect(wall.minuteOfDay).toBeLessThanOrEqual(1439);
        expect(wall.second).toBeGreaterThanOrEqual(0);
        expect(wall.second).toBeLessThanOrEqual(59);
        expect(wall.millisecond).toBe(instant.getUTCMilliseconds());
        expect(minToHm(wall.minuteOfDay)).toBe(input.slice(11, 16));
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rejects spring-forward skipped and fall-back repeated wall times strictly in parseProgramDateTime while resolveLocalWallClockToUtc resolves them monotonically", () => {
    const springSkippedCases: readonly {
      timeZone: string;
      dateKey: string;
      startMin: number;
      endMin: number;
    }[] = [
      { timeZone: "America/New_York", dateKey: "2026-03-08", startMin: 120, endMin: 179 },
      { timeZone: "Europe/London", dateKey: "2026-03-29", startMin: 60, endMin: 119 },
      { timeZone: "Pacific/Chatham", dateKey: "2026-09-27", startMin: 165, endMin: 224 },
      { timeZone: "Australia/Lord_Howe", dateKey: "2026-10-04", startMin: 120, endMin: 149 },
      { timeZone: "Antarctica/Troll", dateKey: "2026-03-29", startMin: 60, endMin: 179 },
      { timeZone: "America/Havana", dateKey: "2026-03-08", startMin: 0, endMin: 59 },
      { timeZone: "America/Santiago", dateKey: "2026-09-06", startMin: 0, endMin: 59 },
      { timeZone: "Africa/Cairo", dateKey: "2026-04-24", startMin: 0, endMin: 59 },
      { timeZone: "America/Godthab", dateKey: "2026-03-28", startMin: 1380, endMin: 1439 },
    ];

    const fallRepeatedCases: readonly {
      timeZone: string;
      dateKey: string;
      startMin: number;
      endMin: number;
    }[] = [
      { timeZone: "America/New_York", dateKey: "2026-11-01", startMin: 60, endMin: 119 },
      { timeZone: "Europe/London", dateKey: "2026-10-25", startMin: 60, endMin: 119 },
      { timeZone: "Pacific/Chatham", dateKey: "2026-04-05", startMin: 165, endMin: 224 },
      { timeZone: "Australia/Lord_Howe", dateKey: "2026-04-05", startMin: 90, endMin: 119 },
      { timeZone: "Antarctica/Troll", dateKey: "2026-10-25", startMin: 60, endMin: 179 },
      { timeZone: "America/Havana", dateKey: "2026-11-01", startMin: 0, endMin: 59 },
      { timeZone: "America/Santiago", dateKey: "2026-04-04", startMin: 1380, endMin: 1439 },
      { timeZone: "Africa/Cairo", dateKey: "2026-10-29", startMin: 1380, endMin: 1439 },
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...springSkippedCases),
        fc.integer({ min: 0, max: 500 }),
        (spec, rawOffset) => {
          const minute = spec.startMin + (rawOffset % (spec.endMin - spec.startMin + 1));
          const input = `${spec.dateKey}T${minToHm(minute)}`;
          expect(() => parseProgramDateTime(input, spec.timeZone)).toThrow("does not exist");
          expect(programTimeZoneInputLabel(input, spec.timeZone)).toBe(
            spec.timeZone.replaceAll("_", " ").replaceAll("/", " / "),
          );
          const resolved = resolveLocalWallClockToUtc(spec.dateKey, minute, spec.timeZone);
          expect(Number.isFinite(resolved.getTime())).toBe(true);
          if (minute < spec.endMin) {
            const nextResolved = resolveLocalWallClockToUtc(
              spec.dateKey,
              minute + 1,
              spec.timeZone,
            );
            expect(nextResolved.getTime() - resolved.getTime()).toBe(60_000);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...fallRepeatedCases),
        fc.integer({ min: 0, max: 500 }),
        (spec, rawOffset) => {
          const minute = spec.startMin + (rawOffset % (spec.endMin - spec.startMin + 1));
          const input = `${spec.dateKey}T${minToHm(minute)}`;
          expect(() => parseProgramDateTime(input, spec.timeZone)).toThrow("twice");
          expect(programTimeZoneInputLabel(input, spec.timeZone)).toBe(
            spec.timeZone.replaceAll("_", " ").replaceAll("/", " / "),
          );
          // Fall-back resolves to the post-transition (later) UTC instant matching the wall clock.
          const resolved = resolveLocalWallClockToUtc(spec.dateKey, minute, spec.timeZone);
          expect(programDateTimeInput(resolved, spec.timeZone)).toBe(input);
          // Shifting back by the DST delta must yield an earlier instant displaying the same or earlier wall clock
          // while shifting forward by 1 minute advances cleanly without repeating.
          const after = new Date(resolved.getTime() + 60_000);
          expect(programDateTimeInput(after, spec.timeZone)).not.toBe(input);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("partitions local days contiguously across midnight-DST zones, leap days, and Troll/Lord Howe shifts, rejecting impossible Gregorian dates", () => {
    const midnightDstDatesArb = fc.constantFrom(
      { timeZone: "America/Havana", dateKey: "2026-03-07" },
      { timeZone: "America/Havana", dateKey: "2026-03-08" },
      { timeZone: "America/Havana", dateKey: "2026-10-31" },
      { timeZone: "America/Havana", dateKey: "2026-11-01" },
      { timeZone: "America/Santiago", dateKey: "2026-04-04" },
      { timeZone: "America/Santiago", dateKey: "2026-09-05" },
      { timeZone: "America/Santiago", dateKey: "2026-09-06" },
      { timeZone: "Africa/Cairo", dateKey: "2026-04-23" },
      { timeZone: "Africa/Cairo", dateKey: "2026-04-24" },
      { timeZone: "Africa/Cairo", dateKey: "2026-10-29" },
      { timeZone: "Atlantic/Azores", dateKey: "2026-03-29" },
      { timeZone: "Atlantic/Azores", dateKey: "2026-10-25" },
      { timeZone: "Antarctica/Troll", dateKey: "2026-03-29" },
      { timeZone: "Antarctica/Troll", dateKey: "2026-10-25" },
      { timeZone: "Australia/Lord_Howe", dateKey: "2026-04-05" },
      { timeZone: "Australia/Lord_Howe", dateKey: "2026-10-04" },
      { timeZone: "Pacific/Chatham", dateKey: "2024-02-29" },
      { timeZone: "Pacific/Chatham", dateKey: "2028-02-29" },
    );

    fc.assert(
      fc.property(midnightDstDatesArb, ({ timeZone, dateKey }) => {
        const start = programDayStart(dateKey, timeZone);
        const end = programDayEnd(dateKey, timeZone);
        const nextDay = addPlanningDays(dateKey, 1);
        const prevDay = addPlanningDays(dateKey, -1);
        const nextStart = programDayStart(nextDay, timeZone);

        expect(end.getTime() + 1).toBe(nextStart.getTime());
        expect(programDateKey(start, timeZone)).toBe(dateKey);
        expect(programDateKey(end, timeZone)).toBe(dateKey);
        expect(programDateKey(new Date(start.getTime() - 1), timeZone)).toBe(prevDay);
        expect(programDateKey(nextStart, timeZone)).toBe(nextDay);
        // Valid local day length across all IANA zones is between 22h and 26h.
        const durationHours = (nextStart.getTime() - start.getTime()) / 3_600_000;
        expect(durationHours).toBeGreaterThanOrEqual(22);
        expect(durationHours).toBeLessThanOrEqual(26);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(impossibleDateArb, ianaTimeZoneArb, (badDate, timeZone) => {
        expect(() => programDayStart(badDate, timeZone)).toThrow();
        expect(() => programDayEnd(badDate, timeZone)).toThrow();
        expect(() => parseProgramDateTime(`${badDate}T12:00`, timeZone)).toThrow();
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("programTimeZoneLabel formats seasonal offsets cleanly without mutating instants and programTimeZoneOptions preserves sorted unique valid zones", () => {
    fc.assert(
      fc.property(
        extremeDstZoneArb,
        boundedDateArb,
        fc.constantFrom("en", "zh"),
        (timeZone, instant, locale) => {
          const originalMs = instant.getTime();
          const label = programTimeZoneLabel(timeZone, instant, locale);
          expect(instant.getTime()).toBe(originalMs);
          expect(label).toContain(
            timeZone.replaceAll("_", " ").replaceAll("/", " / "),
          );
          expect(label).toMatch(/\(GMT[+-]\d{2}:\d{2}\)$/);
          expect(label).not.toContain("· GMT");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const withAlias = programTimeZoneOptions("Asia/Calcutta");
    expect(withAlias).toContain("UTC");
    expect(withAlias).toContain("Asia/Calcutta");
    expect(new Set(withAlias).size).toBe(withAlias.length);
    expect(withAlias.every(isProgramTimeZone)).toBe(true);
    expect([...withAlias].sort()).toEqual(withAlias);
    expect(programTimeZoneOptions("Invalid/Zone")).not.toContain("Invalid/Zone");
  });
});

// ============================================================================
// 2. Extra-Session Eligibility & Planned Window DST Soundness
// ============================================================================
describe("2. Extra-session eligibility & plannedWindow DST soundness (post-#1553 fix)", () => {
  it("eligibleExtraPairingDefaultDate returns today on a term-ending day iff a valid future 45-min plannedWindow actually exists on today (including 23:15-DST zones)", () => {
    const lateDstCasesArb = fc.constantFrom(
      { timeZone: "America/Santiago", today: "2026-04-04" },
      { timeZone: "America/Santiago", today: "2026-09-05" },
      { timeZone: "Africa/Cairo", today: "2026-10-29" },
      { timeZone: "America/Godthab", today: "2026-03-28" },
      { timeZone: "America/Godthab", today: "2026-10-24" },
      { timeZone: "America/Scoresbysund", today: "2026-03-28" },
      { timeZone: "Asia/Beirut", today: "2026-10-24" },
      { timeZone: "America/Havana", today: "2026-03-07" },
      { timeZone: "America/Havana", today: "2026-10-31" },
      { timeZone: "Australia/Lord_Howe", today: "2026-10-04" },
      { timeZone: "Pacific/Chatham", today: "2026-09-27" },
    );

    // Explicit regression pin for the 23:15-DST bug where startMin=1395 throws and
    // the latest valid 45-minute window on `today` is 22:14–22:59 (startMin=1334).
    for (const [timeZone, today, at2213Utc, at2214Utc, at2230Utc] of [
      [
        "America/Santiago",
        "2026-04-04",
        "2026-04-05T01:13:00.000Z",
        "2026-04-05T01:14:00.000Z",
        "2026-04-05T01:30:00.000Z",
      ],
      [
        "Africa/Cairo",
        "2026-10-29",
        "2026-10-29T19:13:00.000Z",
        "2026-10-29T19:14:00.000Z",
        "2026-10-29T19:30:00.000Z",
      ],
      [
        "America/Godthab",
        "2026-03-28",
        "2026-03-29T00:13:00.000Z",
        "2026-03-29T00:14:00.000Z",
        "2026-03-29T00:30:00.000Z",
      ],
    ] as const) {
      expect(
        extraSessionWindowStatus({
          today,
          termStartDate: null,
          termEndDate: today,
          refreshExecuteAt: null,
          now: new Date(at2213Utc),
          timeZone,
        }),
      ).toEqual({ allowed: true, defaultDate: today, closedReason: null });
      for (const pastUtc of [at2214Utc, at2230Utc]) {
        expect(
          extraSessionWindowStatus({
            today,
            termStartDate: null,
            termEndDate: today,
            refreshExecuteAt: null,
            now: new Date(pastUtc),
            timeZone,
          }),
        ).toEqual({ allowed: false, defaultDate: null, closedReason: "term_ended" });
      }
    }

    fc.assert(
      fc.property(
        lateDstCasesArb,
        fc.integer({ min: 1300, max: 1499 }),
        ({ timeZone, today }, offsetMin) => {
          const dayStartMs = programDayStart(today, timeZone).getTime();
          const dayEndMs = programDayEnd(today, timeZone).getTime();
          const nowMs = Math.min(dayEndMs, dayStartMs + offsetMin * 60_000);
          const now = new Date(nowMs);
          if (programDateKey(now, timeZone) !== today) return;

          const result = eligibleExtraPairingDefaultDate({
            today,
            termStartDate: null,
            termEndDate: today,
            refreshExecuteAt: null,
            now,
            timeZone,
          });

          // Ground-truth oracle: does any valid 45-min plannedWindow on `today` start strictly after `now`?
          let hasValidFutureWindowToday = false;
          for (let startMin = 1395; startMin >= 1200; startMin--) {
            try {
              const win = plannedWindow(
                { date: today, startMin, online: true },
                timeZone,
              );
              if (win.startsAt.getTime() > nowMs) {
                hasValidFutureWindowToday = true;
              }
              break;
            } catch {
              // keep scanning backward for the latest valid 45-min window
            }
          }

          expect(result === today).toBe(hasValidFutureWindowToday);
          expect(result === null).toBe(!hasValidFutureWindowToday);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("plannedWindow enforces exact 45 elapsed minutes across half-hour (Lord Howe) and 2-hour (Troll) DST boundaries", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          { timeZone: "Australia/Lord_Howe", date: "2026-10-04" },
          { timeZone: "Australia/Lord_Howe", date: "2026-04-05" },
          { timeZone: "Antarctica/Troll", date: "2026-03-29" },
          { timeZone: "Antarctica/Troll", date: "2026-10-25" },
          { timeZone: "Pacific/Chatham", date: "2026-09-27" },
          { timeZone: "Pacific/Chatham", date: "2026-04-05" },
        ),
        fc.integer({ min: 0, max: 1395 }),
        ({ timeZone, date }, startMin) => {
          let result: ReturnType<typeof plannedWindow> | null = null;
          try {
            result = plannedWindow({ date, startMin, online: false }, timeZone);
          } catch {
            result = null;
          }
          if (result) {
            expect(result.endMin - result.startMin).toBe(PLANNED_SESSION_MINUTES);
            expect(result.endsAt.getTime() - result.startsAt.getTime()).toBe(
              PLANNED_SESSION_MINUTES * 60_000,
            );
            expect(programDateKey(result.startsAt, timeZone)).toBe(date);
            expect(programMinuteOfDay(result.startsAt, timeZone)).toBe(startMin);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 3. Half-Open Interval Overlap, Room Schedule Summaries & Review Guards
// ============================================================================
describe("3. Interval overlap, room schedule summaries & review guards (post-#1553 fixes)", () => {
  it("plannedIntervalsOverlap and blockOverlapsSlot agree everywhere, are symmetric, and reject zero-length, inverted, and touching intervals", () => {
    const anyIntervalArb: fc.Arbitrary<PlannedInterval> = fc.record({
      dayOfWeek: weekdayArb,
      startMin: fc.integer({ min: -60, max: 1500 }),
      endMin: fc.integer({ min: -60, max: 1500 }),
    });

    // Direct regression pins for zero-length & inverted intervals nested inside [600, 660).
    const base = { dayOfWeek: 1, startMin: 600, endMin: 660 };
    const zeroNested = { dayOfWeek: 1, startMin: 630, endMin: 630 };
    const invertedNested = { dayOfWeek: 1, startMin: 640, endMin: 620 };
    expect(plannedIntervalsOverlap(base, zeroNested)).toBe(false);
    expect(plannedIntervalsOverlap(zeroNested, base)).toBe(false);
    expect(plannedIntervalsOverlap(base, invertedNested)).toBe(false);
    expect(plannedIntervalsOverlap(invertedNested, base)).toBe(false);
    expect(blockOverlapsSlot(base, zeroNested)).toBe(false);
    expect(blockOverlapsSlot(zeroNested, base)).toBe(false);
    expect(blockOverlapsSlot(base, invertedNested)).toBe(false);
    expect(blockOverlapsSlot(invertedNested, base)).toBe(false);

    fc.assert(
      fc.property(anyIntervalArb, anyIntervalArb, (a, b) => {
        const expected =
          a.dayOfWeek === b.dayOfWeek &&
          Math.max(a.startMin, b.startMin) < Math.min(a.endMin, b.endMin);
        expect(plannedIntervalsOverlap(a, b)).toBe(expected);
        expect(plannedIntervalsOverlap(b, a)).toBe(expected);
        expect(blockOverlapsSlot(a, b)).toBe(expected);
        expect(blockOverlapsSlot(b, a)).toBe(expected);
        if (a.startMin >= a.endMin || b.startMin >= b.endMin) {
          expect(expected).toBe(false);
        }
        if (a.endMin === b.startMin || b.endMin === a.startMin) {
          expect(expected).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("groupRoomBlocksByReason isolates '__none__' and prototype keys from null reasons and is strictly permutation-invariant", () => {
    const adversarialReasonArb = fc.oneof(
      fc.constant(null),
      fc.constant(""),
      fc.constant("   "),
      fc.constant("__none__"),
      fc.constant(" __none__ "),
      prototypeKeyArb,
      fc.constantFrom("Exam", "Exam::r1", "A,B", "Staff Meeting"),
    );

    const blockArb: fc.Arbitrary<RoomBlockSummaryInput> = fc.record({
      id: safeIdArb(2, 10),
      dayOfWeek: weekdayArb,
      startMin: fc.integer({ min: 0, max: 1380 }),
      endMin: fc.integer({ min: 15, max: 60 }),
      reason: adversarialReasonArb,
    }).map((b) => ({ ...b, endMin: Math.min(1440, b.startMin + b.endMin) }));

    fc.assert(
      fc.property(
        fc.uniqueArray(blockArb, {
          minLength: 0,
          maxLength: 14,
          selector: (b) => b.id,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 16, maxLength: 16 }),
        (blocks, permKeys) => {
          const sharedCounts = buildSharedBlockCounts([
            { id: "r1", unavailabilities: blocks },
            { id: "r2", unavailabilities: blocks.slice(0, Math.ceil(blocks.length / 2)) },
          ]);
          const grouped = groupRoomBlocksByReason(blocks, sharedCounts);
          const permuted = groupRoomBlocksByReason(
            permuteWithKeys(blocks, permKeys),
            sharedCounts,
          );

          expect(permuted).toEqual(grouped);
          // Total block conservation
          expect(grouped.reduce((sum, g) => sum + g.blocks.length, 0)).toBe(blocks.length);
          // Distinct keys, no prototype property collisions, and exact reason segregation
          const keys = new Set(grouped.map((g) => g.key));
          expect(keys.size).toBe(grouped.length);
          const probeObj: Record<string, boolean> = {};
          for (const g of grouped) {
            expect(probeObj[g.key]).toBeUndefined();
            for (const b of g.blocks) {
              const normalized = (b.reason ?? "").trim() || null;
              expect(g.reason).toBe(normalized);
            }
          }

          // groupRoomBlocksByDay conservation & permutation invariance
          const byDay = groupRoomBlocksByDay(blocks);
          const byDayPerm = groupRoomBlocksByDay(permuteWithKeys(blocks, permKeys));
          expect(byDayPerm).toEqual(byDay);
          expect(byDay.reduce((sum, d) => sum + d.blocks.length, 0)).toBe(blocks.length);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("summarizeSharedRoomRules prevents delimiter/sentinel key collisions and is deterministic under block permutation", () => {
    const adversarialRoomIdArb = fc.constantFrom("a", "b", "a,b", "b,c", "c", "r::1");
    const adversarialReasonArb = fc.constantFrom<string | null>(
      null,
      "__none__",
      "Exam",
      "Exam::a,b",
      "Exam::a",
      "toString",
    );

    const periodSpecArb = fc.record({
      dayOfWeek: weekdayArb,
      startMin: fc.constantFrom(480, 600, 720, 900),
      duration: fc.constantFrom(45, 60),
      reason: adversarialReasonArb,
      roomMask: fc.integer({ min: 0, max: 15 }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(adversarialRoomIdArb, { minLength: 2, maxLength: 4 }),
        fc.array(periodSpecArb, { minLength: 1, maxLength: 12 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 16, maxLength: 16 }),
        (roomIds, specs, permKeys) => {
          const rooms = roomIds.map((id, rIdx) => {
            const unavailabilities: RoomBlockSummaryInput[] = [];
            for (const [sIdx, spec] of specs.entries()) {
              if ((spec.roomMask & (1 << rIdx)) !== 0) {
                unavailabilities.push({
                  id: `blk_${rIdx}_${sIdx}`,
                  dayOfWeek: spec.dayOfWeek,
                  startMin: spec.startMin,
                  endMin: spec.startMin + spec.duration,
                  reason: spec.reason,
                });
              }
            }
            return { id, name: `Room ${id}`, unavailabilities };
          });

          const rules = summarizeSharedRoomRules(rooms);
          const permutedRooms = rooms.map((room) => ({
            ...room,
            unavailabilities: permuteWithKeys(room.unavailabilities, permKeys),
          }));
          const rulesPerm = summarizeSharedRoomRules(permutedRooms);

          // Permutation of blocks within rooms must produce strictly identical rules, spans & blockIds
          expect(rulesPerm).toEqual(rules);

          // Collision-freedom invariants: unique rule keys, unique periods per rule,
          // exact period-to-span conservation, unique blockIds, and >= roomIds.length blocks per period.
          expect(new Set(rules.map((r) => r.key)).size).toBe(rules.length);
          for (const rule of rules) {
            expect(rule.roomIds.length).toBeGreaterThanOrEqual(2);
            const periodKeys = rule.periods.map(
              (p) => `${p.dayOfWeek}:${p.startMin}:${p.endMin}`,
            );
            expect(new Set(periodKeys).size).toBe(periodKeys.length);
            const spanDayTotal = rule.spans.reduce(
              (sum, span) => sum + span.daysOfWeek.length,
              0,
            );
            expect(spanDayTotal).toBe(rule.periods.length);
            expect(new Set(rule.blockIds).size).toBe(rule.blockIds.length);
            expect(rule.blockIds.length).toBeGreaterThanOrEqual(
              rule.periods.length * rule.roomIds.length,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("formatMergedTimeSpans is permutation-invariant on same-(day,startMin) spans and formatCompactWeekdaySpans rejects non-integers", () => {
    expect(formatCompactWeekdaySpans([1, 1.5, 2, 3, 3.9, 0, 8, NaN], formatShortDay)).toBe(
      "Mon–Wed",
    );

    const periodArb = fc.record({
      dayOfWeek: weekdayArb,
      startMin: fc.constantFrom(480, 540, 600, 900),
      endMin: fc.constantFrom(540, 600, 660, 960),
    }).filter((p) => p.endMin > p.startMin);

    fc.assert(
      fc.property(
        fc.array(periodArb, { minLength: 0, maxLength: 14 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 16, maxLength: 16 }),
        (periods, permKeys) => {
          const formatted = formatMergedTimeSpans(periods, formatShortDay);
          const permuted = formatMergedTimeSpans(
            permuteWithKeys(periods, permKeys),
            formatShortDay,
          );
          const doubled = formatMergedTimeSpans(
            [...periods, ...periods],
            formatShortDay,
          );
          expect(permuted).toBe(formatted);
          expect(doubled).toBe(formatted);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("roomBlockReview never fabricates room names or before-periods via undefined === undefined matching", () => {
    // Direct regressions for id-less evidence rows & missing payload IDs
    expect(
      roomBlockReview(
        "admin.deleteRoomUnavailability",
        { id: "missing" },
        {
          roomBlockContext: { name: "Unrelated Context Room" },
          Room: [{ name: "Unrelated Room Row" }],
        },
      ),
    ).toEqual({
      kind: "delete",
      roomName: null,
      before: null,
      after: null,
    });

    expect(
      roomBlockReview(
        "admin.updateRoomUnavailability",
        { dayOfWeek: 1, startMin: 60, endMin: 120 },
        {
          RoomUnavailability: [
            { dayOfWeek: 2, startMin: 120, endMin: 180, roomId: "r1" },
          ],
          Room: [{ id: "r1", name: "Room 1" }],
        },
      ),
    ).toEqual({
      kind: "update",
      roomName: null,
      before: null,
      after: { dayOfWeek: 1, startMin: 60, endMin: 120, reason: null },
    });

    fc.assert(
      fc.property(
        fc.constantFrom(
          "admin.createRoomUnavailability",
          "admin.updateRoomUnavailability",
          "admin.deleteRoomUnavailability",
        ),
        fc.constantFrom("", null, undefined),
        safeIdArb(3, 12),
        (operation, badId, roomName) => {
          const payload =
            operation === "admin.createRoomUnavailability"
              ? { roomId: badId, dayOfWeek: 1, startMin: 60, endMin: 120 }
              : { id: badId, dayOfWeek: 1, startMin: 60, endMin: 120 };
          const result = roomBlockReview(operation, payload, {
            roomBlockContext: { id: badId, name: roomName },
            Room: [{ id: badId, name: roomName }],
            RoomUnavailability: [
              { id: badId, roomId: badId, dayOfWeek: 3, startMin: 180, endMin: 240 },
            ],
          });
          expect(result).not.toBeNull();
          expect(result!.roomName).toBeNull();
          expect(result!.before).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 4. Weekly Reminder Windows Across Midnight & DST (weekly-window.ts)
// ============================================================================
describe("4. Weekly reminder windows across midnight & DST (post-#1553 fix)", () => {
  it("addCivilDays and isoWeekdayOfDateKey obey group & calendar invariants including leap years", () => {
    expect(addCivilDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addCivilDays("2024-02-29", 1)).toBe("2024-03-01");
    expect(addCivilDays("2025-02-28", 1)).toBe("2025-03-01");

    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.integer({ min: -400, max: 400 }),
        fc.integer({ min: -50, max: 50 }),
        (dateKey, delta, weeks) => {
          const shifted = addCivilDays(dateKey, delta);
          expect(addCivilDays(shifted, -delta)).toBe(dateKey);
          expect(isoWeekdayOfDateKey(addCivilDays(dateKey, weeks * 7))).toBe(
            isoWeekdayOfDateKey(dateKey),
          );
          const expectedWeekday =
            ((isoWeekdayOfDateKey(dateKey) - 1 + ((delta % 7) + 7)) % 7) + 1;
          expect(isoWeekdayOfDateKey(shifted)).toBe(expectedWeekday);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("currentWeeklyWindow, isWeeklyReminderDue, and computeNextWeeklyWakeMs obey exact duality across midnight crossings & DST", () => {
    // Direct regression pin: Sunday 23:30 + 60m window remains active at Monday 00:15.
    const midnightSchedule: WeeklyReminderSchedule = {
      weekday: 7,
      localTime: "23:30",
      windowMs: 60 * 60_000,
    };
    const monday0015 = new Date("2026-12-21T00:15:00.000Z");
    const win = currentWeeklyWindow(monday0015, "UTC", midnightSchedule);
    expect(win).toEqual({
      dateKey: "2026-12-20",
      scheduledAt: new Date("2026-12-20T23:30:00.000Z"),
      windowEnd: new Date("2026-12-21T00:30:00.000Z"),
      timeZone: "UTC",
    });
    expect(computeNextWeeklyWakeMs(monday0015.getTime(), "UTC", midnightSchedule)).toBe(
      monday0015.getTime(),
    );

    const safeScheduleArb: fc.Arbitrary<WeeklyReminderSchedule> = fc.record({
      weekday: weekdayArb,
      localTime: fc.constantFrom("00:00", "08:30", "12:00", "16:00", "22:30", "23:30", "23:55"),
      windowMs: fc.constantFrom(
        15 * 60_000,
        60 * 60_000,
        3 * 3_600_000,
        26 * 3_600_000,
      ),
    });

    const safeWeeklyZoneArb = fc.constantFrom(
      "UTC",
      "Asia/Shanghai",
      "America/New_York",
      "Europe/London",
      "Asia/Kolkata",
      "Pacific/Chatham",
    );

    fc.assert(
      fc.property(
        safeScheduleArb,
        safeWeeklyZoneArb,
        boundedDateArb,
        (schedule, timeZone, now) => {
          const active = currentWeeklyWindow(now, timeZone, schedule);
          const nextWake = computeNextWeeklyWakeMs(now.getTime(), timeZone, schedule);

          expect(nextWake).not.toBeNull();
          if (active) {
            expect(nextWake).toBe(now.getTime());
            expect(isoWeekdayOfDateKey(active.dateKey)).toBe(schedule.weekday);
            expect(active.timeZone).toBe(timeZone);
            expect(active.windowEnd.getTime() - active.scheduledAt.getTime()).toBe(
              schedule.windowMs,
            );
            expect(isWeeklyReminderDue(active.scheduledAt, now, schedule.windowMs)).toBe(
              true,
            );
            expect(
              isWeeklyReminderDue(active.scheduledAt, active.windowEnd, schedule.windowMs),
            ).toBe(false);
          } else {
            expect(nextWake!).toBeGreaterThan(now.getTime());
            const wakeWindow = currentWeeklyWindow(
              new Date(nextWake!),
              timeZone,
              schedule,
            );
            expect(wakeWindow).not.toBeNull();
            expect(wakeWindow!.scheduledAt.getTime()).toBe(nextWake);
            expect(
              currentWeeklyWindow(new Date(nextWake! - 1), timeZone, schedule),
            ).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Non-positive/non-finite windowMs & invalid weekday always return null/false.
    fc.assert(
      fc.property(
        fc.constantFrom(0, -1, -3_600_000, Number.NaN, Number.POSITIVE_INFINITY),
        fc.constantFrom(0, 8, -1, 1.5, Number.NaN),
        boundedDateArb,
        (badWindowMs, badWeekday, now) => {
          expect(
            currentWeeklyWindow(now, "UTC", {
              weekday: 7,
              localTime: "16:00",
              windowMs: badWindowMs,
            }),
          ).toBeNull();
          expect(
            computeNextWeeklyWakeMs(now.getTime(), "UTC", {
              weekday: 7,
              localTime: "16:00",
              windowMs: badWindowMs,
            }),
          ).toBeNull();
          expect(isWeeklyReminderDue(now, now, badWindowMs)).toBe(false);
          expect(
            currentWeeklyWindow(now, "UTC", {
              weekday: badWeekday,
              localTime: "16:00",
              windowMs: 3_600_000,
            }),
          ).toBeNull();
          expect(
            computeNextWeeklyWakeMs(now.getTime(), "UTC", {
              weekday: badWeekday,
              localTime: "16:00",
              windowMs: 3_600_000,
            }),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 5. Academic Periods, Term Date Keys, Timing, Recruitment & Signup Windows
// ============================================================================
describe("5. Academic periods, term date keys, timing, recruitment & signup windows", () => {
  it("termDateKey rejects impossible Gregorian dates (never rolls over to next month) and round-trips valid dates", () => {
    fc.assert(
      fc.property(
        impossibleDateArb,
        fc.constantFrom("", "T00:00:00.000Z", "T12:30:00Z", " 00:00:00"),
        (badDate, suffix) => {
          expect(isValidDateKey(badDate)).toBe(false);
          expect(termDateKey(`${badDate}${suffix}`)).toBeNull();
          expect(termDateKey(`  ${badDate}${suffix}  `)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(termDateKey(new Date("invalid"))).toBeNull();
    expect(termDateKey("not-a-date")).toBeNull();
    expect(termDateKey(null)).toBeNull();
    expect(termDateKey(undefined)).toBeNull();

    fc.assert(
      fc.property(isoDateKeyArb, (dateKey) => {
        expect(isValidDateKey(dateKey)).toBe(true);
        const utcDate = parseTermDateKey(dateKey);
        expect(termDateKey(utcDate)).toBe(dateKey);
        expect(termDateKey(dateKey)).toBe(dateKey);
        expect(termDateKey(`  ${dateKey}  `)).toBe(dateKey);
        expect(termDateKey(`${dateKey}T00:00:00.000Z`)).toBe(dateKey);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("period.ts obeys quarter/semester cycle laws, school-year invertibility, display non-mutation, and August school-year pivot", () => {
    fc.assert(
      fc.property(schoolYearArb, quarterArb, (schoolYear, quarter) => {
        expect(isSchoolYear(schoolYear)).toBe(true);
        expect(prevSchoolYear(nextSchoolYear(schoolYear))).toBe(schoolYear);
        expect(nextSchoolYear(prevSchoolYear(schoolYear))).toBe(schoolYear);

        const p: Period = { schoolYear, quarter };
        // 4 quarterly steps advance exactly one school year and return to the same quarter
        let qCursor = p;
        for (let i = 0; i < 4; i++) {
          const step = nextPeriod(qCursor, false);
          if (crossesYear(qCursor, step)) {
            expect(crossesSemester(qCursor, step)).toBe(true);
          }
          qCursor = step;
        }
        expect(qCursor).toEqual({
          schoolYear: nextSchoolYear(schoolYear),
          quarter,
        });

        // 2 semester-mode steps advance to nextSchoolYear Q1 from S1, or skip to Q3 from S2
        const s1 = nextPeriod(p, true);
        expect(crossesSemester(p, s1)).toBe(true);
        expect(s1.quarter).toBe(quarterSemester(quarter) === "S1" ? "Q3" : "Q1");

        // getPeriodDisplay never mutates input
        const snap = { ...p };
        const qDisp = getPeriodDisplay(p, true);
        const sDisp = getPeriodDisplay(p, false);
        expect(p).toEqual(snap);
        expect(qDisp.kind).toBe("quarter");
        expect(sDisp.kind).toBe("semester");
        expect(qDisp.label).toContain(quarter);
        expect(sDisp.label).toContain(quarterSemester(quarter));
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // August 1 pivot in schoolYearForDate
    fc.assert(
      fc.property(fc.integer({ min: 2005, max: 2090 }), (year) => {
        const jul31 = new Date(year, 6, 31, 12, 0, 0);
        const aug1 = new Date(year, 7, 1, 12, 0, 0);
        expect(nextSchoolYear(schoolYearForDate(jul31))).toBe(
          schoolYearForDate(aug1),
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("program-timing cutoff parser forms an exact bijection on 0..1439 and timing ms helpers scale linearly", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 1439 }), (minute) => {
        const hhmm = minToHm(minute);
        expect(parseCutoffTimeInput(hhmm)).toBe(minute);
        expect(parseCutoffTimeInput(`  ${hhmm}  `)).toBe(minute);
        expect(hmToMin(hhmm)).toBe(minute);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    for (const bad of ["24:00", "25:00", "9:00", "09:60", "-01:00", "12:5", "", "abc"]) {
      expect(parseCutoffTimeInput(bad)).toBeNull();
    }

    expect(meetingExcuseCutoffMs()).toBe(
      DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes * 60_000,
    );
    expect(sessionResponseWindowMs()).toBe(
      DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours * HOUR_MS,
    );
    expect(signupVerificationWindowMs()).toBe(
      DEFAULT_PROGRAM_TIMING_SETTINGS.signupVerificationWindowDays * DAY_MS,
    );
    expect(optOutCooldownMs()).toBe(
      DEFAULT_PROGRAM_TIMING_SETTINGS.optOutCooldownDays * DAY_MS,
    );
  });

  it("signupCountdown always yields finite non-negative integer parts and agrees with isSignupWindowOpen", () => {
    // Regression pins for NaN propagation on invalid dates
    expect(signupCountdown("not-a-date", new Date("2026-09-01T00:00:00Z"))).toEqual({
      days: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
    });
    expect(signupCountdown(new Date(Number.NaN), Date.now())).toEqual({
      days: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
    });
    expect(isSignupWindowOpen("not-a-date", Date.now())).toBe(false);
    expect(isSignupWindowOpen(null, Date.now())).toBe(true);

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -10_000_000, max: 10_000_000 }),
        (now, deltaMs) => {
          const opensAt = new Date(now.getTime() + deltaMs);
          const open = isSignupWindowOpen(opensAt, now);
          const parts = signupCountdown(opensAt, now);

          expect(open).toBe(deltaMs <= 0);
          for (const field of [parts.days, parts.hours, parts.minutes, parts.seconds]) {
            expect(Number.isInteger(field)).toBe(true);
            expect(field).toBeGreaterThanOrEqual(0);
            expect(Object.is(field, -0)).toBe(false);
          }
          expect(parts.hours).toBeLessThanOrEqual(23);
          expect(parts.minutes).toBeLessThanOrEqual(59);
          expect(parts.seconds).toBeLessThanOrEqual(59);

          const reconstructed =
            parts.days * 86_400 +
            parts.hours * 3_600 +
            parts.minutes * 60 +
            parts.seconds;
          if (open) {
            expect(reconstructed).toBe(0);
          } else {
            expect(reconstructed).toBe(Math.ceil(deltaMs / 1_000));
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("next-recruitment opening precedence, recruitment-notice-window deduplication, and recruitmentStatus inverted-window dominance", () => {
    const optDateArb = fc.option(boundedDateArb, { nil: null });
    const optPrepArb = fc.option(fc.record({ opensAt: optDateArb }), { nil: null });

    fc.assert(
      fc.property(
        optPrepArb,
        optPrepArb,
        fc.option(
          fc.record({
            tutor: fc.record({ opensAt: optDateArb }),
            tutee: fc.record({ opensAt: optDateArb }),
          }),
          { nil: null },
        ),
        boundedDateArb,
        (tutorPrep, tuteePrep, destination, now) => {
          const source = {
            preparations: { tutor: tutorPrep, tutee: tuteePrep },
            destination,
          };
          const effTutor = effectiveNextRecruitmentOpening(source, "tutor");
          const effTutee = effectiveNextRecruitmentOpening(source, "tutee");

          // Explicit preparation (including reviewed null clear) always overrides destination
          expect(effTutor?.getTime() ?? null).toBe(
            tutorPrep
              ? (tutorPrep.opensAt?.getTime() ?? null)
              : (destination?.tutor.opensAt?.getTime() ?? null),
          );
          expect(effTutee?.getTime() ?? null).toBe(
            tuteePrep
              ? (tuteePrep.opensAt?.getTime() ?? null)
              : (destination?.tutee.opensAt?.getTime() ?? null),
          );

          const futureOpenings = [effTutor, effTutee]
            .filter((d): d is Date => d !== null && d.getTime() > now.getTime())
            .map((d) => d.getTime());
          const earliest = earliestFutureRecruitmentOpening(source, now);
          if (futureOpenings.length === 0) {
            expect(earliest).toBeNull();
          } else {
            expect(earliest?.getTime()).toBe(Math.min(...futureOpenings));
          }
          expect(earliestFutureRecruitmentOpening(source, Number.NaN)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // recruitment-notice-window & recruitmentStatus
    fc.assert(
      fc.property(
        fc.boolean(),
        optDateArb,
        optDateArb,
        fc.option(safeIdArb(4, 16), { nil: null }),
        boundedDateArb,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("currentOpen", "currentScheduled", "currentPaused", "currentEnded"),
        (enabled, opensAt, closesAt, previewUrl, now, hasNext, verified, viewState) => {
          const win: RecruitmentWindow = { enabled, opensAt, closesAt, previewUrl };
          const status = recruitmentStatus(win, now.getTime());
          if (!enabled) {
            expect(status).toBe("paused");
          } else if (closesAt && now.getTime() >= closesAt.getTime()) {
            // closesAt dominates opensAt even on inverted or zero-width windows
            expect(status).toBe("ended");
          } else if (opensAt && now.getTime() < opensAt.getTime()) {
            expect(status).toBe("scheduled");
          } else {
            expect(status).toBe("open");
          }
          if (opensAt && closesAt && closesAt.getTime() <= opensAt.getTime()) {
            expect(status).not.toBe("open");
          }

          // recruitmentWindow defaults null term to paused
          expect(recruitmentStatus(recruitmentWindow(null, "tutor"), now.getTime())).toBe(
            "paused",
          );

          const snapshot = { ...win };
          const resolved = resolveRecruitmentNoticeWindow({
            signupView: {
              next: hasNext,
              state: viewState as NonNullable<Parameters<typeof resolveRecruitmentNoticeWindow>[0]["signupView"]>["state"],
            },
            recruitment: win,
            verified,
          });
          expect(win).toEqual(snapshot); // never mutates
          if (hasNext) {
            expect(resolved).toBeUndefined();
          } else if (viewState === "currentScheduled" && verified) {
            expect(resolved).toEqual({
              ...win,
              opensAt: null,
              previewUrl: null,
            });
          } else {
            expect(resolved).toBe(win);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveTermForMeetingDate is permutation-invariant across all time zones and getMeetingAutoExemption enforces exact account-creation boundaries", () => {
    const termArb: fc.Arbitrary<MeetingTermWindow> = fc
      .tuple(
        fc.integer({ min: 0, max: 5 }),
        quarterArb,
        fc.boolean(),
        fc.option(fc.integer({ min: 0, max: 300 }), { nil: null }),
        fc.option(fc.integer({ min: 10, max: 90 }), { nil: null }),
        fc.integer({ min: 0, max: 300 }),
      )
      .map(([yrOffset, quarter, active, startOff, span, createdOff]) => {
        const sy = `${String(24 + yrOffset).padStart(2, "0")}-${String(25 + yrOffset).padStart(2, "0")}`;
        const startDate =
          startOff === null
            ? null
            : parseTermDateKey(addPlanningDays("2025-09-01", startOff));
        const endDate =
          startDate && span !== null
            ? parseTermDateKey(addPlanningDays("2025-09-01", startOff! + span))
            : null;
        return {
          id: `term_${sy}_${quarter}`,
          schoolYear: sy,
          quarter,
          name: `${sy} ${quarter}`,
          active,
          startDate,
          endDate,
          createdAt: parseTermDateKey(addPlanningDays("2025-08-01", createdOff)),
        };
      });

    fc.assert(
      fc.property(
        fc.array(termArb, { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        boundedDateArb,
        ianaTimeZoneArb,
        (rawTerms, permKeys, meetingDate, timeZone) => {
          // Ensure at most one active term and unique IDs
          const terms = rawTerms.map((t, i) => ({
            ...t,
            id: `t_${i}`,
            active: i === 0 ? t.active : false,
          }));
          const a = resolveTermForMeetingDate(meetingDate, terms, { timeZone });
          const b = resolveTermForMeetingDate(
            meetingDate,
            permuteWithKeys(terms, permKeys),
            { timeZone },
          );
          expect(b?.id).toBe(a?.id);
          expect(a).not.toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Exact account-creation boundary for getMeetingAutoExemption
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -10_000, max: 10_000 }),
        (meetingDate, deltaMs) => {
          const boundary = new Date(meetingDate.getTime() + deltaMs);
          expect(
            getMeetingAutoExemption(
              { status: "ACTIVE", user: { createdAt: boundary } },
              meetingDate,
              meetingDate,
            ),
          ).toBe(deltaMs > 0 ? "no_account_at_meeting" : null);
          expect(
            getMeetingAutoExemption(
              { status: "ACTIVE", user: null },
              meetingDate,
              boundary,
            ),
          ).toBe(deltaMs >= 0 ? "no_account_at_meeting" : null);
          expect(
            getMeetingAutoExemption(
              { status: "INACTIVE", user: { createdAt: boundary } },
              meetingDate,
              boundary,
            ),
          ).toBe("inactive");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 6. Session Blocks, ICS UIDs, Combine Selection, Personal Window & Reminders
// ============================================================================
describe("6. Session blocks, ICS UIDs, combine selection, personal window & reminders (post-#1553 fixes)", () => {
  it("consolidateSessionBlocks has a transitive comparator for mixed optional createdAt and full permutation invariance on orphan/sibling blocks", () => {
    const fixedDate = new Date("2026-10-15T10:00:00.000Z");

    // Direct regression pin for mixed defined/undefined createdAt transitivity
    const mixedRows: SessionBlockRow[] = [
      { id: "1", mergeGroupId: null, date: fixedDate, createdAt: new Date(100), shCount: 1 },
      { id: "2", mergeGroupId: null, date: fixedDate, createdAt: undefined, shCount: 1 },
      { id: "3", mergeGroupId: null, date: fixedDate, createdAt: new Date(200), shCount: 1 },
    ];
    const expectedIds = consolidateSessionBlocks(mixedRows).map((r) => r.id);
    expect(expectedIds).toEqual(["3", "1", "2"]);
    expect(consolidateSessionBlocks([mixedRows[1]!, mixedRows[2]!, mixedRows[0]!]).map((r) => r.id)).toEqual(expectedIds);
    expect(consolidateSessionBlocks([mixedRows[2]!, mixedRows[0]!, mixedRows[1]!]).map((r) => r.id)).toEqual(expectedIds);

    // Direct regression pin for orphan siblings & multi-sibling exact subject/tutee order
    const rowSpecArb = fc.record({
      blockNum: fc.integer({ min: 0, max: 3 }),
      includePrimary: fc.boolean(),
      dateChoice: fc.constantFrom(
        new Date("2026-10-15T10:00:00.000Z"),
        new Date("2026-10-16T10:00:00.000Z"),
      ),
      hasCreatedAt: fc.boolean(),
      createdOffset: fc.integer({ min: 1, max: 5 }),
      subjects: fc.array(fc.constantFrom("Math", "Physics", "Chemistry", "English"), {
        minLength: 2,
        maxLength: 4,
      }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(rowSpecArb, {
          minLength: 1,
          maxLength: 4,
          selector: (s) => s.blockNum,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 20, maxLength: 20 }),
        (specs, permKeys) => {
          const rows: (SessionBlockRow & {
            pairing: { subject: string };
            tutees: { tuteeId: string }[];
          })[] = [];
          for (const spec of specs) {
            const blockId = `blk_${spec.blockNum}`;
            if (spec.includePrimary) {
              rows.push({
                id: blockId,
                mergeGroupId: blockId,
                date: spec.dateChoice,
                createdAt: spec.hasCreatedAt
                  ? new Date(spec.dateChoice.getTime() + spec.createdOffset * 1000)
                  : undefined,
                shCount: 1,
                pairing: { subject: spec.subjects[0]! },
                tutees: [{ tuteeId: `t_${spec.blockNum}_0` }],
              });
            }
            for (let s = 1; s < spec.subjects.length; s++) {
              rows.push({
                id: `${blockId}_sib_${s}`,
                mergeGroupId: blockId,
                date: spec.dateChoice,
                createdAt: spec.hasCreatedAt
                  ? new Date(spec.dateChoice.getTime() + (spec.createdOffset + s) * 1000)
                  : undefined,
                shCount: 0.5,
                pairing: { subject: spec.subjects[s]! },
                tutees: [{ tuteeId: `t_${spec.blockNum}_${s}` }],
              });
            }
          }

          const base = consolidateSessionBlocks(rows);
          const permuted = consolidateSessionBlocks(permuteWithKeys(rows, permKeys));
          // Exact deep equality — including id, exact subject string order, and tutee array order!
          expect(permuted).toEqual(base);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("renderSessionCalendar rejects control-only empty UIDs and post-sanitization duplicate UIDs while respecting RFC 5545 75-octet UTF-8 folding", () => {
    const baseEvent = (overrides: Partial<SessionCalendarEvent> = {}): SessionCalendarEvent => ({
      uid: "event-1@shbs",
      revision: 1,
      startsAt: new Date("2026-10-15T08:00:00.000Z"),
      endsAt: new Date("2026-10-15T08:45:00.000Z"),
      updatedAt: new Date("2026-10-14T08:00:00.000Z"),
      cancelled: false,
      ...overrides,
    });

    // Regression pins: control-only UID and colliding post-sanitization UIDs
    expect(() => renderSessionCalendar([baseEvent({ uid: "\u0000\u0007\u001F" })])).toThrow();
    expect(() =>
      renderSessionCalendar([
        baseEvent({ uid: "same\u0000id@shbs" }),
        baseEvent({ uid: "sameid@shbs" }),
      ]),
    ).toThrow();

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(3, 24), { minLength: 1, maxLength: 6 }),
        fc.array(
          fc.string({
            unit: fc.constantFrom(
              "a",
              "Z",
              "中",
              "文",
              "📚",
              ",",
              ";",
              "\\",
              "\n",
              "\t",
              "\u0000",
              "\u001F",
            ),
            minLength: 0,
            maxLength: 50,
          }),
          { minLength: 6, maxLength: 6 },
        ),
        (uids, locations) => {
          const events = uids.map((uid, i) =>
            baseEvent({
              uid: `${uid}@shbs`,
              revision: i,
              location: locations[i] ?? null,
            }),
          );
          const ics = renderSessionCalendar(events);
          for (const line of ics.split("\r\n")) {
            expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
          }
          expect(ics).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
          const unfolded = ics.replace(/\r\n /g, "");
          const uidMatches = unfolded.match(/^UID:.*$/gm) ?? [];
          expect(uidMatches).toHaveLength(events.length);
          expect(new Set(uidMatches).size).toBe(events.length);
          for (const m of uidMatches) {
            expect(m.slice(4).length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("resolveCombineAddition & resolveCombineRemoval deduplicate selectedIds and never overflow 1 << n for >12 entries", () => {
    const entries: CombineSelectableEntry[] = [
      {
        id: "e0",
        selectable: true,
        pairings: [{ id: "p0", subject: "Math", tutees: [{ tuteeId: "s1" }] }],
      },
      {
        id: "e1",
        selectable: true,
        pairings: [{ id: "p1", subject: "Math", tutees: [{ tuteeId: "s2" }] }],
      },
      {
        id: "e2",
        selectable: true,
        pairings: [{ id: "p2", subject: "Physics", tutees: [{ tuteeId: "s1" }] }],
      },
      {
        id: "e3",
        selectable: true,
        pairings: [{ id: "p3", subject: "Physics", tutees: [{ tuteeId: "s2" }] }],
      },
    ];

    // Regression pin 1: duplicate selectedIds ["e0", "e0", "e1"] removing "e1" must collapse to ["e0"], NOT ["e0", "e0"]!
    const dupRemoval = resolveCombineRemoval(entries, ["e0", "e0", "e1"], "e1");
    expect(dupRemoval).toEqual({ nextSelectedIds: ["e0"], autoRemovedIds: [] });

    // Regression pin 2: duplicate selectedIds in resolveCombineAddition must not double-count assignments
    const dupAdd = resolveCombineAddition(entries, ["e0", "e0"], "e1");
    expect(dupAdd).toEqual({ nextSelectedIds: ["e0", "e1"], autoSelectedIds: [] });

    // Regression pin 3: 32 selectable entries in resolveCombineRemoval must not overflow 1 << 31
    const largeEntries: CombineSelectableEntry[] = [
      ...entries,
      ...Array.from({ length: 28 }, (_, i) => ({
        id: `extra_${i}`,
        selectable: true,
        pairings: [
          {
            id: `ep_${i}`,
            subject: `Subj_${i}`,
            tutees: [{ tuteeId: `u_${i}` }],
          },
        ],
      })),
    ];
    const allIds = largeEntries.map((e) => e.id);
    const largeRemoval = resolveCombineRemoval(largeEntries, allIds, "extra_27");
    expect(largeRemoval.nextSelectedIds).toEqual(["e0", "e1", "e2", "e3"]);
    expect(
      pairingGroupEligibility(
        largeRemoval.nextSelectedIds.flatMap(
          (id) => largeEntries.find((e) => e.id === id)!.pairings,
        ),
      ).eligible,
    ).toBe(true);
    expect(largeRemoval.nextSelectedIds.length).toBeLessThanOrEqual(
      MAX_COMBINED_ASSIGNMENTS,
    );
  });

  it("personalScheduleWindow spans exactly 14 local calendar days across DST and upcomingPreview orders/caps without mutating", () => {
    fc.assert(
      fc.property(boundedDateArb, extremeDstZoneArb, (now, timeZone) => {
        const win = personalScheduleWindow(now, timeZone);
        expect(win.window.timeZone).toBe(timeZone);
        expect(isoWeekdayOfDateKey(win.window.start)).toBe(1);
        expect(isoWeekdayOfDateKey(win.window.end)).toBe(7);
        expect(addPlanningDays(win.window.start, 13)).toBe(win.window.end);
        expect(now.getTime()).toBeGreaterThanOrEqual(win.startsAt.getTime());
        expect(now.getTime()).toBeLessThan(win.endsBefore.getTime());
        expect(programDateKey(win.startsAt, timeZone)).toBe(win.window.start);
        expect(programDateKey(win.endsBefore, timeZone)).toBe(
          addPlanningDays(win.window.end, 1),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const itemArb: fc.Arbitrary<SchedulePreviewItem> = fc.record({
      id: fc.constantFrom("i1", "i2", "i3", "i4", "i5", "i6"),
      startsAt: fc.option(boundedDateArb, { nil: null }),
      sortAt: boundedDateArb,
      needsAction: fc.boolean(),
    });

    fc.assert(
      fc.property(fc.array(itemArb, { minLength: 0, maxLength: 12 }), (items) => {
        const snap = items.map((i) => ({ ...i }));
        const preview = upcomingPreview(items);
        expect(items).toEqual(snap);
        expect(preview.length).toBeLessThanOrEqual(3);
        expect(new Set(preview.map((i) => i.id)).size).toBe(preview.length);
        let sawNonAction = false;
        for (let i = 0; i < preview.length; i++) {
          const cur = preview[i]!;
          if (!cur.needsAction) sawNonAction = true;
          else expect(sawNonAction).toBe(false);
          if (i > 0) {
            const prev = preview[i - 1]!;
            if (prev.needsAction && cur.needsAction) {
              expect(prev.sortAt.getTime()).toBeGreaterThanOrEqual(
                cur.sortAt.getTime(),
              );
            } else if (!prev.needsAction && !cur.needsAction) {
              expect((prev.startsAt ?? prev.sortAt).getTime()).toBeLessThanOrEqual(
                (cur.startsAt ?? cur.sortAt).getTime(),
              );
            }
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("datedOccurrence honors cohort.startsAt asOf boundary in filterPlanSubjectsForTutees and reminder/publication/pause helpers obey exact invariants", async () => {
    // 1. Property: filterPlanSubjectsForTutees agrees with assignmentRoster across arbitrary releasedAt vs asOf
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: -5_000, max: 5_000 }),
        fc.boolean(),
        (asOf, releaseDeltaMs, isOriginallyListed) => {
          const releasedAt = new Date(asOf.getTime() + releaseDeltaMs);
          const assignment = {
            pairingId: "pair-1",
            subject: "Chemistry",
            tuteeIds: isOriginallyListed ? ["t1"] : [],
          };
          const continuationMembers = [
            { pairingId: "pair-1", tuteeId: "t1", releasedAt },
          ];
          const roster = assignmentRoster({ continuationMembers }, assignment, asOf);
          const subjects = filterPlanSubjectsForTutees(
            [assignment],
            ["t1"],
            continuationMembers,
            asOf,
          );
          // Exact boundary: releasedAt < asOf excludes; releasedAt >= asOf retains!
          const expectedActive = releaseDeltaMs >= 0;
          expect(roster.includes("t1")).toBe(expectedActive);
          expect(subjects).toEqual(expectedActive ? ["Chemistry"] : []);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // 2. Regression pin for event-reminder-occurrences.ts: releasedAt === cohort.startsAt
    // must still render "Chemistry" (never degrade to fallback "Tutoring")!
    const startsAt = new Date("2026-10-28T07:30:00.000Z");
    const endsAt = new Date("2026-10-28T08:15:00.000Z");
    const preloadedCohort: PreloadedReminderCohort = {
      id: "cohort-1",
      date: "2026-10-28",
      startMin: 930,
      endMin: 975,
      startsAt,
      endsAt,
      roomId: null,
      online: true,
      version: 1,
      evidence: { tuteeIds: ["tutee-1"] },
      plan: {
        kind: "REGULAR",
        originalDate: "2026-10-28",
        timeZone: "Asia/Shanghai",
        tutorId: "tutor-1",
        tutor: { englishName: "Alice Tutor" },
        assignments: [
          { pairingId: "pair-1", subject: "Chemistry", tuteeIds: [] },
        ],
        continuationMembers: [
          { pairingId: "pair-1", tuteeId: "tutee-1", releasedAt: startsAt },
        ],
        participants: [
          {
            id: "part-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tuteeId: "tutee-1",
            tutee: { status: "ACTIVE", englishName: "Bob Tutee" },
          },
        ],
      },
    } as unknown as PreloadedReminderCohort;

    const mockDb = {
      programCalendarDay: { count: async () => 0 },
      sessionTuteeExcuse: { findMany: async () => [] },
      session: { count: async () => 0 },
      studentProfileOwnership: { findMany: async () => [] },
      pairing: { findMany: async () => [] },
    } as unknown as DomainDb;

    const occurrence = await resolveReminderOccurrence(
      mockDb,
      "tutoring_cohort",
      "cohort-1",
      startsAt,
      "Asia/Shanghai",
      true,
      preloadedCohort,
    );
    expect(occurrence).not.toBeNull();

    const tutorAccount = {
      id: "u-tutor",
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      tutor: { status: "ACTIVE" },
      tuteeMember: false,
      studentId: null,
    } as unknown as EventReminderAccount;
    const tuteeAccount = {
      id: "u-tutee",
      tutorId: null,
      tutorAccessRevoked: false,
      tutor: null,
      tuteeMember: true,
      studentId: "tutee-1",
    } as unknown as EventReminderAccount;

    const tutorResolved = await occurrence!.resolveRecipient(mockDb, tutorAccount);
    const tuteeResolved = await occurrence!.resolveRecipient(mockDb, tuteeAccount);
    expect(tutorResolved?.label.en).toContain("Chemistry");
    expect(tuteeResolved?.label.en).toContain("Chemistry");

    // 3. reminderIsDue, reminderKey, interviewReminderDestination, schedule-calc & pause-policy
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.constantFrom(60, 1440),
        fc.integer({ min: -120_000, max: REMINDER_LATE_MS + 120_000 }),
        (start, leadMinutes, offsetFromDueMs) => {
          const dueMs = start.getTime() - leadMinutes * 60_000;
          const now = new Date(dueMs + offsetFromDueMs);
          expect(reminderIsDue(start, leadMinutes, now)).toBe(
            start.getTime() > now.getTime() &&
              offsetFromDueMs >= 0 &&
              offsetFromDueMs <= REMINDER_LATE_MS,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    expect(
      reminderKey(
        {
          kind: "tutoring_cohort",
          sourceId: "cohort-1",
          startsAt: startsAt.toISOString(),
          leadMinutes: 60,
          recurrence: { kind: "tutoring", sourceId: "pair-1" },
        },
        "u1",
        "a@b.test",
      ),
    ).toBe(
      reminderKey(
        {
          kind: "tutoring",
          sourceId: "pair-1",
          startsAt: startsAt.toISOString(),
          leadMinutes: 60,
        },
        "u1",
        "a@b.test",
      ),
    );

    expect(interviewReminderDestination(new Set(["t1"]), "t1", "t1")).toBe(
      "/schedule#tutor-interviews",
    );
    expect(interviewReminderDestination(new Set(["t2"]), "t1", "t1")).toBe(
      "/dashboard#qualification-requests",
    );
    expect(interviewReminderDestination(new Set(["t2"]), "t3", "t1")).toBeNull();

    // schedule-calc publication revision & continuation helpers
    fc.assert(
      fc.property(
        safeIdArb(4, 16),
        isoDateKeyArb,
        fc.uniqueArray(fc.integer({ min: 0, max: 30 }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 8, maxLength: 8 }),
        (baseKey, origDate, revisions, permKeys) => {
          expect(regularPublicationRevision(baseKey, baseKey)).toBe(0);
          expect(regularPublicationRevision(`${baseKey}:r0`, baseKey)).toBeNull();
          for (const r of revisions) {
            if (r > 0) {
              expect(regularPublicationRevision(`${baseKey}:r${r}`, baseKey)).toBe(r);
            }
          }
          const plans = revisions.map((rev) => ({
            originalDate: origDate,
            generationKey:
              rev === 0
                ? `${baseKey}:${origDate}:continuation`
                : `${baseKey}:${origDate}:continuation:${rev}`,
          }));
          const latestA = latestContinuationPublications(plans);
          const latestB = latestContinuationPublications(
            permuteWithKeys(plans, permKeys),
          );
          const key = `${baseKey}:${origDate}:continuation`;
          expect(continuationPublication(latestA.get(key)!)?.revision).toBe(
            Math.max(...revisions),
          );
          expect(latestB.get(key)).toEqual(latestA.get(key));
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // pause-policy tutoringPauseNoticeRange union & permutation invariance
    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.array(
          fc.record({
            startOff: fc.integer({ min: -10, max: 10 }),
            span: fc.integer({ min: 0, max: 14 }),
            active: fc.boolean(),
            schedulingEffect: fc.constantFrom<"PAUSE_REGULAR" | "NOTICE">(
              "PAUSE_REGULAR",
              "NOTICE",
            ),
          }),
          { minLength: 0, maxLength: 8 },
        ),
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 10, maxLength: 10 }),
        (targetDate, specs, permKeys) => {
          const ranges = specs.map((s) => ({
            date: addPlanningDays(targetDate, s.startOff),
            endDate: addPlanningDays(targetDate, s.startOff + s.span),
            active: s.active,
            schedulingEffect: s.schedulingEffect,
          }));
          const res = tutoringPauseNoticeRange(targetDate, ranges);
          const resPerm = tutoringPauseNoticeRange(
            targetDate,
            permuteWithKeys(ranges, permKeys),
          );
          expect(resPerm).toEqual(res);

          const applicable = ranges.filter(
            (r) =>
              r.active &&
              r.schedulingEffect === "PAUSE_REGULAR" &&
              r.date <= targetDate &&
              r.endDate >= targetDate,
          );
          if (applicable.length === 0) {
            expect(res).toBeUndefined();
          } else {
            expect(res).toEqual({
              pauseStartDate: applicable.map((r) => r.date).sort()[0],
              pauseEndDate: applicable.map((r) => r.endDate).sort().at(-1),
            });
            expect(res!.pauseStartDate <= targetDate).toBe(true);
            expect(res!.pauseEndDate >= targetDate).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("classifyAndSortAssignmentTutors partitions Available vs Not available, sorts unwilling last in Available, and keeps all tutors lossless", () => {
    const slotPool = ["s1", "s2", "s3", "s4"] as const;
    const tutorSpecArb = fc.record({
      qualified: fc.boolean(),
      count: fc.integer({ min: 0, max: 6 }),
      preferredMaximum: fc.oneof(
        fc.constant(null),
        fc.integer({ min: 0, max: 4 }),
      ),
      hasWorkloadRow: fc.boolean(),
      willing: fc.oneof(
        fc.constant(undefined),
        fc.constant(true),
        fc.constant(false),
      ),
      slotIds: fc.uniqueArray(fc.constantFrom(...slotPool), {
        minLength: 0,
        maxLength: 4,
      }),
    });

    fc.assert(
      fc.property(
        fc.array(tutorSpecArb, { minLength: 0, maxLength: 16 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.oneof(
          fc.constant(null),
          fc.uniqueArray(fc.constantFrom(...slotPool), {
            minLength: 0,
            maxLength: 4,
          }),
        ),
        (
          specs,
          workloadUnknown,
          hasMatchingContext,
          matchingReady,
          uniqueTuteeSlots,
        ) => {
          const tutors = specs.map((_, idx) => ({
            id: `t-${idx}`,
            englishName: `Tutor ${idx}`,
          }));
          const qualifiedIds = new Set<string>();
          const workloadsByTutorId = new Map<
            string,
            { id: string; count: number; preferredMaximum: number | null }
          >();
          const willingnessByTutor = new Map<string, boolean>();
          const slotIdsByTutor: Record<string, string[]> = {};

          specs.forEach((spec, idx) => {
            const id = `t-${idx}`;
            if (spec.qualified) qualifiedIds.add(id);
            if (spec.hasWorkloadRow) {
              workloadsByTutorId.set(id, {
                id,
                count: spec.count,
                preferredMaximum: spec.preferredMaximum,
              });
            }
            if (spec.willing !== undefined) {
              willingnessByTutor.set(id, spec.willing);
            }
            slotIdsByTutor[id] = [...spec.slotIds];
          });

          const result = classifyAndSortAssignmentTutors({
            tutors,
            qualifiedIds,
            workloadsByTutorId,
            workloadUnknown,
            hasMatchingContext,
            matchingReady,
            willingnessByTutor,
            slotIdsByTutor,
            uniqueTuteeSlots,
          });

          // 1. Lossless, disjoint partition across every incoming tutor.
          const combined = [...result.available, ...result.unavailable];
          expect(combined).toHaveLength(tutors.length);
          expect(new Set(combined.map((e) => e.tutor.id)).size).toBe(
            tutors.length,
          );
          expect(result.anyQualified).toBe(specs.some((s) => s.qualified));

          // 2. Group membership invariants.
          for (const entry of result.available) {
            expect(entry.group).toBe("available");
            expect(entry.qualified).toBe(true);
            expect(entry.atCapacity).toBe(false);
            expect(entry.noSharedTimes).toBe(false);
            expect(entry.unavailableReasons).toEqual([]);
          }
          for (const entry of result.unavailable) {
            expect(entry.group).toBe("unavailable");
            expect(entry.unavailableReasons.length).toBeGreaterThan(0);
            expect(
              !entry.qualified || entry.atCapacity || entry.noSharedTimes,
            ).toBe(true);
          }

          // 3. Inside Available: willing === true -> null -> false (not willing strictly last),
          // and more shared time slots first within each willingness tier.
          const rank = (w: boolean | null) =>
            w === true ? 0 : w === null ? 1 : 2;
          for (let i = 1; i < result.available.length; i += 1) {
            const prev = result.available[i - 1]!;
            const curr = result.available[i]!;
            const rankDiff = rank(prev.willing) - rank(curr.willing);
            expect(rankDiff).toBeLessThanOrEqual(0);
            if (rankDiff === 0) {
              expect(prev.sharedSlotCount ?? -1).toBeGreaterThanOrEqual(
                curr.sharedSlotCount ?? -1,
              );
            }
          }

          // 4. Inside Not available: qualified fallbacks strictly precede unqualified tutors.
          let seenUnqualified = false;
          for (const entry of result.unavailable) {
            if (!entry.qualified) seenUnqualified = true;
            else expect(seenUnqualified).toBe(false);
          }

          // 5. Unknown workload / unready matching context never fabricates capacity or 0-overlap.
          if (workloadUnknown) {
            for (const entry of combined) {
              expect(entry.workloadKnown).toBe(false);
              expect(entry.atCapacity).toBe(false);
              expect(
                formatTutorWorkloadCompact(
                  entry.workloadCount,
                  entry.preferredMaximum,
                  entry.workloadKnown,
                ),
              ).toBe("(?)");
            }
          }
          if (!hasMatchingContext || !matchingReady) {
            for (const entry of combined) {
              expect(entry.matchingKnown).toBe(false);
              expect(entry.willing).toBeNull();
              expect(entry.sharedSlotCount).toBeNull();
              expect(entry.noSharedTimes).toBe(false);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
