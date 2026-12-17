import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  parseCutoffTimeInput,
  programTimingSettingsSchema,
  setProgramTimingSettingsInputSchema,
} from "~/lib/program-timing";
import {
  allowedTutorAttendanceStatuses,
  areAllCohortTuteesExcused,
  canSelfExcuseBeforeCutoff,
  classifyTuteeExcuseSubmission,
  countConsecutiveExcusesWithoutSession,
  defaultTutorAttendanceStatus,
  tuteeExcuseCutoffDateKey,
} from "~/lib/tutee-excuse";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import { computeSubjectDropReopenEligibleAt } from "~/lib/subject-drop";
import { responseDeadline } from "~/lib/session-planning";

describe("tutee self-excuse and configurable timing rules", () => {
  it("classifies advance excuses using calendar days and optional cutoff time in the session time zone", () => {
    // Session on 2026-10-15 15:30 Asia/Shanghai (07:30Z)
    const startsAt = new Date("2026-10-15T15:30:00+08:00");
    const sessionDate = "2026-10-15";
    const timeZone = "Asia/Shanghai";

    expect(tuteeExcuseCutoffDateKey(sessionDate, 1)).toBe("2026-10-14");
    expect(tuteeExcuseCutoffDateKey(sessionDate, 2)).toBe("2026-10-13");

    // Default policy: 1 day before, cutoff time enabled at 22:00 (1320 min) Asia/Shanghai.
    // Inclusive at exact 22:00:00.000, late 1ms later.
    const exact2200 = new Date("2026-10-14T22:00:00.000+08:00");
    expect(
      canSelfExcuseBeforeCutoff(startsAt, exact2200, {
        timeZone,
        sessionDate,
      }),
    ).toBe(true);
    expect(
      classifyTuteeExcuseSubmission(startsAt, exact2200, {
        timeZone,
        sessionDate,
      }),
    ).toEqual({
      status: "EXCUSED",
      isLate: false,
    });

    const after2200 = new Date("2026-10-14T22:00:00.001+08:00");
    expect(
      canSelfExcuseBeforeCutoff(startsAt, after2200, {
        timeZone,
        sessionDate,
      }),
    ).toBe(false);
    expect(
      classifyTuteeExcuseSubmission(startsAt, after2200, {
        timeZone,
        sessionDate,
      }),
    ).toEqual({
      status: "PENDING_TUTOR",
      isLate: true,
    });

    // Cutoff time disabled: any time on the cutoff day (until 23:59:59.999) is on time;
    // 00:00:00.000 on the session day is late.
    const beforeMidnight = new Date("2026-10-14T23:59:59.999+08:00");
    const sessionMidnight = new Date("2026-10-15T00:00:00.000+08:00");
    expect(
      classifyTuteeExcuseSubmission(startsAt, beforeMidnight, {
        cutoffDays: 1,
        cutoffTimeEnabled: false,
        cutoffMinutes: 22 * 60,
        timeZone,
        sessionDate,
      }),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(
      classifyTuteeExcuseSubmission(startsAt, sessionMidnight, {
        cutoffDays: 1,
        cutoffTimeEnabled: false,
        cutoffMinutes: 22 * 60,
        timeZone,
        sessionDate,
      }),
    ).toEqual({ status: "PENDING_TUTOR", isLate: true });

    // Multi-day cutoff (2 days before at 20:30)
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date("2026-10-13T20:30:00.000+08:00"),
        {
          cutoffDays: 2,
          cutoffTimeEnabled: true,
          cutoffMinutes: 20 * 60 + 30,
          timeZone,
          sessionDate,
        },
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date("2026-10-13T20:31:00.000+08:00"),
        {
          cutoffDays: 2,
          cutoffTimeEnabled: true,
          cutoffMinutes: 20 * 60 + 30,
          timeZone,
          sessionDate,
        },
      ),
    ).toEqual({ status: "PENDING_TUTOR", isLate: true });

    // 0 days cutoff allows any time strictly before session start regardless of cutoff time toggle
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date(startsAt.getTime() - 1),
        {
          cutoffDays: 0,
          cutoffTimeEnabled: true,
          cutoffMinutes: 8 * 60,
          timeZone,
          sessionDate,
        },
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(
      classifyTuteeExcuseSubmission(startsAt, startsAt, {
        cutoffDays: 0,
        cutoffTimeEnabled: false,
        cutoffMinutes: 22 * 60,
        timeZone,
        sessionDate,
      }),
    ).toEqual({ status: "PENDING_TUTOR", isLate: true });

    // Leap-year and year-boundary calendar rollovers
    expect(tuteeExcuseCutoffDateKey("2024-03-01", 1)).toBe("2024-02-29");
    expect(tuteeExcuseCutoffDateKey("2026-01-01", 1)).toBe("2025-12-31");

    // 00:00 and 23:59 minute bounds, and deriving sessionDate from startsAt when omitted
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date("2026-10-14T00:00:00.000+08:00"),
        { cutoffDays: 1, cutoffTimeEnabled: true, cutoffMinutes: 0, timeZone },
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date("2026-10-14T00:00:00.001+08:00"),
        { cutoffDays: 1, cutoffTimeEnabled: true, cutoffMinutes: 0, timeZone },
      ),
    ).toEqual({ status: "PENDING_TUTOR", isLate: true });
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date("2026-10-14T23:59:00.000+08:00"),
        {
          cutoffDays: 1,
          cutoffTimeEnabled: true,
          cutoffMinutes: 1439,
          timeZone,
        },
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });

    // DST spring-forward day (2026-03-08 America/New_York skips 02:00..02:59):
    // wall-clock comparison never throws and transitions cleanly across the gap.
    const dstStartsAt = new Date("2026-03-09T15:00:00-04:00");
    expect(
      classifyTuteeExcuseSubmission(
        dstStartsAt,
        new Date("2026-03-08T01:59:59.999-05:00"),
        {
          cutoffDays: 1,
          cutoffTimeEnabled: true,
          cutoffMinutes: 2 * 60 + 30,
          timeZone: "America/New_York",
          sessionDate: "2026-03-09",
        },
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(
      classifyTuteeExcuseSubmission(
        dstStartsAt,
        new Date("2026-03-08T03:00:00.000-04:00"),
        {
          cutoffDays: 1,
          cutoffTimeEnabled: true,
          cutoffMinutes: 2 * 60 + 30,
          timeZone: "America/New_York",
          sessionDate: "2026-03-09",
        },
      ),
    ).toEqual({ status: "PENDING_TUTOR", isLate: true });

    // Time input parser
    expect(parseCutoffTimeInput("22:00")).toBe(1320);
    expect(parseCutoffTimeInput("00:00")).toBe(0);
    expect(parseCutoffTimeInput("23:59")).toBe(1439);
    expect(parseCutoffTimeInput("24:00")).toBeNull();
    expect(parseCutoffTimeInput("9:00")).toBeNull();
    expect(parseCutoffTimeInput("")).toBeNull();
  });

  it("removes manual EXCUSED_ABSENT from tutor attendance choices when no tutee excuse exists", () => {
    expect(allowedTutorAttendanceStatuses(null)).toEqual([
      "PRESENT",
      "UNEXCUSED_ABSENT",
    ]);
    expect(allowedTutorAttendanceStatuses("REJECTED")).toEqual([
      "PRESENT",
      "UNEXCUSED_ABSENT",
    ]);
    expect(allowedTutorAttendanceStatuses("CANCELLED")).toEqual([
      "PRESENT",
      "UNEXCUSED_ABSENT",
    ]);
    expect(defaultTutorAttendanceStatus(null)).toBe("PRESENT");

    // Pre-excused tutee defaults to EXCUSED_ABSENT and can only be overridden to PRESENT
    expect(allowedTutorAttendanceStatuses("EXCUSED")).toEqual([
      "EXCUSED_ABSENT",
      "PRESENT",
    ]);
    expect(allowedTutorAttendanceStatuses("APPROVED")).toEqual([
      "EXCUSED_ABSENT",
      "PRESENT",
    ]);
    expect(defaultTutorAttendanceStatus("EXCUSED")).toBe("EXCUSED_ABSENT");
    expect(defaultTutorAttendanceStatus("APPROVED")).toBe("EXCUSED_ABSENT");

    // Pending late excuse allows tutor to approve (EXCUSED_ABSENT), reject (UNEXCUSED_ABSENT), or mark PRESENT
    expect(allowedTutorAttendanceStatuses("PENDING_TUTOR")).toEqual([
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
      "PRESENT",
    ]);
  });

  it("treats a cohort as all-excused only when every scheduled tutee has an effective excuse", () => {
    expect(areAllCohortTuteesExcused([], new Map())).toBe(false);
    expect(
      areAllCohortTuteesExcused(
        ["t1"],
        new Map([["t1", "EXCUSED"]]),
      ),
    ).toBe(true);
    expect(
      areAllCohortTuteesExcused(
        ["t1", "t2"],
        new Map([
          ["t1", "EXCUSED"],
          ["t2", "APPROVED"],
        ]),
      ),
    ).toBe(true);
    expect(
      areAllCohortTuteesExcused(
        ["t1", "t2"],
        new Map([
          ["t1", "EXCUSED"],
          ["t2", "PENDING_TUTOR"],
        ]),
      ),
    ).toBe(false);
    expect(
      areAllCohortTuteesExcused(
        ["t1", "t2"],
        new Map([["t1", "EXCUSED"]]),
      ),
    ).toBe(false);
  });

  it("counts 4 consecutive excused absences without a session record across overall and per-pairing timelines", () => {
    const day = (n: number) => new Date(Date.UTC(2026, 9, n, 15, 0, 0));

    // 1 present session followed by 4 consecutive self-excuses -> streak = 4
    expect(
      countConsecutiveExcusesWithoutSession(
        [
          { key: "c0", at: day(1), pairingKey: "math", kind: "SESSION_RECORD" },
          { key: "c1", at: day(8), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "c2", at: day(15), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "c3", at: day(22), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "c4", at: day(29), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
        ],
        "math",
      ),
    ).toBe(4);

    // Attending another subject (physics) still catches 4 consecutive missed math sessions
    expect(
      countConsecutiveExcusesWithoutSession(
        [
          { key: "m1", at: day(1), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "p1", at: day(3), pairingKey: "physics", kind: "SESSION_RECORD" },
          { key: "m2", at: day(8), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "p2", at: day(10), pairingKey: "physics", kind: "SESSION_RECORD" },
          { key: "m3", at: day(15), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "m4", at: day(22), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
        ],
        "math",
      ),
    ).toBe(4);

    // Same cohort having both an excuse and a recorded session counts as SESSION_RECORD
    expect(
      countConsecutiveExcusesWithoutSession(
        [
          { key: "c1", at: day(1), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "c2", at: day(8), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
          { key: "c2", at: day(8), pairingKey: "math", kind: "SESSION_RECORD" },
          { key: "c3", at: day(15), pairingKey: "math", kind: "EXCUSED_NO_RECORD" },
        ],
        "math",
      ),
    ).toBe(1);

    // Merged / multi-pairing recorded session preserves ALL pairing keys so it breaks streaks in every merged subject
    expect(
      countConsecutiveExcusesWithoutSession(
        [
          { key: "c1", at: day(1), pairingKeys: ["math", "physics"], kind: "EXCUSED_NO_RECORD" },
          { key: "c2", at: day(8), pairingKeys: ["math", "physics"], kind: "EXCUSED_NO_RECORD" },
          { key: "c3", at: day(15), pairingKeys: ["math"], kind: "SESSION_RECORD" },
          { key: "c3", at: day(15), pairingKeys: ["physics"], kind: "SESSION_RECORD" },
          { key: "c4", at: day(22), pairingKeys: ["math", "physics"], kind: "EXCUSED_NO_RECORD" },
        ],
        ["math", "physics"],
      ),
    ).toBe(1);
  });

  it("applies custom configurable cutoffs and windows cleanly", () => {
    const meetingAt = new Date("2026-10-15T16:00:00Z");
    const thirtyMinBefore = new Date("2026-10-15T15:30:00Z");
    expect(canExcusePersonalMeeting(meetingAt, thirtyMinBefore, 45)).toBe(false);
    expect(canExcusePersonalMeeting(meetingAt, thirtyMinBefore, 30)).toBe(true);

    const approvedAt = new Date("2026-10-01T00:00:00Z");
    expect(computeSubjectDropReopenEligibleAt(approvedAt, 7).toISOString()).toBe(
      "2026-10-08T00:00:00.000Z",
    );

    const delivered = new Date("2026-10-10T10:00:00Z");
    const cutoff = new Date("2026-10-12T10:00:00Z");
    expect(
      responseDeadline(delivered, cutoff, 12 * 3_600_000)?.toISOString(),
    ).toBe("2026-10-10T22:00:00.000Z");

    expect(
      programTimingSettingsSchema.safeParse(DEFAULT_PROGRAM_TIMING_SETTINGS)
        .success,
    ).toBe(true);
    expect(
      setProgramTimingSettingsInputSchema.safeParse({
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        expectedVersion: 0,
      }).success,
    ).toBe(true);
  });
});
