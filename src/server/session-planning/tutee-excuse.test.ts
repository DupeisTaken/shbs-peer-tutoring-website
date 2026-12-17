import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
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
} from "~/lib/tutee-excuse";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import { computeSubjectDropReopenEligibleAt } from "~/lib/subject-drop";
import { responseDeadline } from "~/lib/session-planning";

describe("tutee self-excuse and configurable timing rules", () => {
  it("classifies advance excuses at or before the configured cutoff and late excuses after", () => {
    const startsAt = new Date("2026-10-15T15:30:00Z");

    // Default 24h cutoff: exactly 24h before is inclusive (EXCUSED), 1ms later is PENDING_TUTOR
    const exact24h = new Date("2026-10-14T15:30:00Z");
    expect(canSelfExcuseBeforeCutoff(startsAt, exact24h, 24)).toBe(true);
    expect(classifyTuteeExcuseSubmission(startsAt, exact24h, 24)).toEqual({
      status: "EXCUSED",
      isLate: false,
    });

    const after24h = new Date(exact24h.getTime() + 1);
    expect(canSelfExcuseBeforeCutoff(startsAt, after24h, 24)).toBe(false);
    expect(classifyTuteeExcuseSubmission(startsAt, after24h, 24)).toEqual({
      status: "PENDING_TUTOR",
      isLate: true,
    });

    // Configurable 12h cutoff allows 18h before as advance
    const before18h = new Date("2026-10-14T21:30:00Z");
    expect(classifyTuteeExcuseSubmission(startsAt, before18h, 12)).toEqual({
      status: "EXCUSED",
      isLate: false,
    });

    // 0h cutoff allows any time strictly before session start
    expect(
      classifyTuteeExcuseSubmission(
        startsAt,
        new Date(startsAt.getTime() - 1),
        0,
      ),
    ).toEqual({ status: "EXCUSED", isLate: false });
    expect(classifyTuteeExcuseSubmission(startsAt, startsAt, 0)).toEqual({
      status: "PENDING_TUTOR",
      isLate: true,
    });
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
