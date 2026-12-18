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
  countEffectiveExcusedAbsenceKeys,
  defaultTutorAttendanceStatus,
  filterPlanSubjectsForTutees,
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  tuteeExcuseCutoffDateKey,
} from "~/lib/tutee-excuse";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import { computeSubjectDropReopenEligibleAt } from "~/lib/subject-drop";
import { responseDeadline } from "~/lib/session-planning";

describe("tutee self-excuse, auto red card, and configurable timing rules", () => {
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

  it("deduplicates merged blocks and lets recorded non-excused or tutor-absent sessions override self-excuses", () => {
    const keys = countEffectiveExcusedAbsenceKeys([
      // Merged block with two subjects counts once
      { key: "cohort:c1", kind: "EXCUSED" },
      { key: "cohort:c1", kind: "EXCUSED" },
      // Self-excuse later attended (PRESENT) or tutor absent -> overridden
      { key: "cohort:c2", kind: "EXCUSED" },
      { key: "cohort:c2", kind: "OVERRIDDEN" },
      // Override arriving before excuse record still wins (order-independent)
      { key: "cohort:c3", kind: "OVERRIDDEN" },
      { key: "cohort:c3", kind: "EXCUSED" },
      // Legacy non-cohort session block
      { key: "block:m1", kind: "EXCUSED" },
    ]);
    expect([...keys].sort()).toEqual(["block:m1", "cohort:c1"]);
  });

  it("auto-awards 1 red card on every 3rd excused absence without double-awarding on edits or legacy counts", () => {
    // 0 -> 1: no card (3 remaining starting from 0)
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 0,
        threshold: 3,
        disciplineEnabled: true,
      }),
    ).toEqual({
      nextExcusedCount: 1,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 3,
    });

    // 1 -> 2: no card (2 remaining)
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 1,
        threshold: 3,
        disciplineEnabled: true,
      }),
    ).toEqual({
      nextExcusedCount: 2,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: 2,
    });

    // 2 -> 3: awards 1 red card!
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: true,
      }),
    ).toEqual({
      nextExcusedCount: 3,
      shouldAwardRedCard: true,
      excusesUntilNextRedCard: 1,
    });

    // Editing an already-effective excuse never re-awards
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: true,
        alreadyEffective: true,
      }).shouldAwardRedCard,
    ).toBe(false);

    // Already awarded for this excuseId -> idempotent
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: true,
        alreadyAwardedForExcuse: true,
      }).shouldAwardRedCard,
    ).toBe(false);

    // 4 -> 5 (legacy or post-appeal): does not trigger; 5 -> 6 awards 2nd milestone card
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 4,
        threshold: 3,
        disciplineEnabled: true,
      }).shouldAwardRedCard,
    ).toBe(false);
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 5,
        threshold: 3,
        disciplineEnabled: true,
      }).shouldAwardRedCard,
    ).toBe(true);

    // Disabled when threshold = 0 or discipline module is off
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 0,
        disciplineEnabled: true,
      }),
    ).toEqual({
      nextExcusedCount: 3,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: null,
    });
    expect(
      planExcuseAutoRedCard({
        previousExcusedCount: 2,
        threshold: 3,
        disciplineEnabled: false,
      }).shouldAwardRedCard,
    ).toBe(false);
  });

  it("revokes auto-issued excuse red cards cleanly when a triggering or earlier excuse is cancelled", () => {
    const t1 = new Date("2026-10-01T10:00:00Z");
    const t2 = new Date("2026-10-15T10:00:00Z");

    // Cancelling the 6th excuse (with 5 legacy absences remaining) still invalidates the card linked to excuse6
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 5,
        threshold: 3,
        validAutoExcuseCards: [{ id: "card-6", excuseId: "ex-6", createdAt: t2 }],
        revokedExcuseId: "ex-6",
      }),
    ).toEqual(["card-6"]);

    // Cancelling excuse #1 when excuse #3 holds card-3 drops remaining to 2 (< 3) -> invalidates card-3
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 2,
        threshold: 3,
        validAutoExcuseCards: [{ id: "card-3", excuseId: "ex-3", createdAt: t1 }],
        revokedExcuseId: "ex-1",
      }),
    ).toEqual(["card-3"]);

    // Cancelling excuse #4 when 3 remain and card-3 is the only auto card -> keeps card-3 valid
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 3,
        threshold: 3,
        validAutoExcuseCards: [{ id: "card-3", excuseId: "ex-3", createdAt: t1 }],
        revokedExcuseId: "ex-4",
      }),
    ).toEqual([]);

    // Anti-bypass: excuse #1, #2, #3(card-3), #4 then cancelling #3 leaves 3 effective excuses ->
    // milestone 1 is still met, so card-3 MUST stay valid (prevents 3+4-cancel-3 bypass exploit)
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 3,
        threshold: 3,
        validAutoExcuseCards: [{ id: "card-3", excuseId: "ex-3", createdAt: t1 }],
        revokedExcuseId: "ex-3",
      }),
    ).toEqual([]);

    // Disabling auto-cards later (threshold = 0) still revokes a card directly linked to a cancelled excuse
    expect(
      selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: 2,
        threshold: 0,
        validAutoExcuseCards: [{ id: "card-3", excuseId: "ex-3", createdAt: t1 }],
        revokedExcuseId: "ex-3",
      }),
    ).toEqual(["card-3"]);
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

  it("filters group cohort plan subjects strictly to covered tutees and active continuation members (#1367)", () => {
    const assignments = [
      { pairingId: "pair-math", subject: "Mathematics", tuteeIds: ["tutee-a"] },
      { pairingId: "pair-phys", subject: "Physics", tuteeIds: ["tutee-b"] },
      {
        pairingId: "pair-chem",
        subject: "Chemistry",
        tuteeIds: ["tutee-b", "tutee-d"],
      },
      {
        pairingId: "pair-bio",
        subject: "Biology",
        tuteeIds: ["tutee-a", "tutee-b"],
      },
      {
        pairingId: "pair-math-dup",
        subject: "Mathematics",
        tuteeIds: ["tutee-a"],
      },
    ];
    const continuationMembers = [
      // tutee-c joined Chemistry as an active continuation member
      { pairingId: "pair-chem", tuteeId: "tutee-c", releasedAt: null },
      // tutee-a was explicitly released from Biology
      {
        pairingId: "pair-bio",
        tuteeId: "tutee-a",
        releasedAt: new Date("2026-10-10T00:00:00Z"),
      },
      // tutee-e joined Physics and was later released
      {
        pairingId: "pair-phys",
        tuteeId: "tutee-e",
        releasedAt: new Date("2026-10-11T00:00:00Z"),
      },
    ];

    // Tutee A only receives deduplicated Mathematics (never sibling Physics/Chemistry or released Biology)
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-a"],
        continuationMembers,
      ),
    ).toEqual(["Mathematics"]);

    // Tutee B receives Physics, Chemistry, and Biology in assignment order (never Mathematics)
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        new Set(["tutee-b"]),
        continuationMembers,
      ),
    ).toEqual(["Physics", "Chemistry", "Biology"]);

    // Active continuation member receives only the joined subject
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-c"],
        continuationMembers,
      ),
    ).toEqual(["Chemistry"]);

    // Released continuation member and unmatched tutee fail closed to [] (never fall back to sibling subjects)
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-e"],
        continuationMembers,
      ),
    ).toEqual([]);
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-unknown"],
        continuationMembers,
      ),
    ).toEqual([]);
    expect(
      filterPlanSubjectsForTutees(assignments, [], continuationMembers),
    ).toEqual([]);

    // Multiple consolidated/execution IDs match across source & target without leaking siblings
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-a-exec", "tutee-a"],
        continuationMembers,
      ),
    ).toEqual(["Mathematics"]);

    // Malformed non-array tuteeIds safely yield [] without throwing
    expect(
      filterPlanSubjectsForTutees(
        [{ pairingId: "pair-bad", subject: "Art", tuteeIds: null }],
        ["tutee-a"],
      ),
    ).toEqual([]);
  });
});
