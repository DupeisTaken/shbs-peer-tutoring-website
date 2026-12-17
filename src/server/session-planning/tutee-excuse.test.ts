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
  countEffectiveExcusedAbsenceKeys,
  defaultTutorAttendanceStatus,
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
} from "~/lib/tutee-excuse";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import { computeSubjectDropReopenEligibleAt } from "~/lib/subject-drop";
import { responseDeadline } from "~/lib/session-planning";

describe("tutee self-excuse, auto red card, and configurable timing rules", () => {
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
});
