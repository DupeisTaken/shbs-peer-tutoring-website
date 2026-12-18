import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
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
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  tuteeExcuseCutoffDateKey,
} from "~/lib/tutee-excuse";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";
import { computeSubjectDropReopenEligibleAt } from "~/lib/subject-drop";
import { responseDeadline } from "~/lib/session-planning";

const {
  notifyPunishmentRemovalReinstatementReviewMock,
  syncPunishmentRemovalMock,
  filterCurrentSessionPlanIdsMock,
  isSessionPlanSourceCurrentMock,
  ownedStudentIdsMock,
  requireSchoolParticipationMock,
} = vi.hoisted(() => ({
  notifyPunishmentRemovalReinstatementReviewMock: vi.fn(),
  syncPunishmentRemovalMock: vi.fn(),
  filterCurrentSessionPlanIdsMock: vi.fn(),
  isSessionPlanSourceCurrentMock: vi.fn(),
  ownedStudentIdsMock: vi.fn(),
  requireSchoolParticipationMock: vi.fn(),
}));

vi.mock("~/server/discipline/removal", () => ({
  notifyPunishmentRemovalReinstatementReview:
    notifyPunishmentRemovalReinstatementReviewMock,
  syncPunishmentRemoval: syncPunishmentRemovalMock,
}));

vi.mock("./index", () => ({
  filterCurrentSessionPlanIds: filterCurrentSessionPlanIdsMock,
  isSessionPlanSourceCurrent: isSessionPlanSourceCurrentMock,
  lockSessionPlanning: vi.fn(async (tx: TransactionDb) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"session-planning"}, 0))`;
  }),
}));

vi.mock("~/server/student-ownership", () => ({
  ownedStudentIds: ownedStudentIdsMock,
}));

vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: requireSchoolParticipationMock,
}));

import {
  countTuteeEffectiveExcusedAbsences,
  excuseTuteeSession,
  maybeAwardExcuseRedCard,
  readTuteeExcuseSummary,
  reconcileCohortExcusesOnLifecycleChange,
  reconcileExcuseAutoRedCardOnRevocation,
} from "./tutee-excuse";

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
});

describe("tutee-excuse server reconciliation, source currency, and double-award cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    notifyPunishmentRemovalReinstatementReviewMock.mockResolvedValue(false);
    syncPunishmentRemovalMock.mockResolvedValue({ removed: false });
    filterCurrentSessionPlanIdsMock.mockImplementation(
      async (_tx: unknown, ids: readonly string[]) => new Set(ids),
    );
    isSessionPlanSourceCurrentMock.mockResolvedValue(true);
    ownedStudentIdsMock.mockResolvedValue(["tutee-1"]);
    requireSchoolParticipationMock.mockResolvedValue(undefined);
  });

  it("countTuteeEffectiveExcusedAbsences filters non-current active-term unrecorded cohorts while keeping ended-term excuses and honoring excludeBlockKey", async () => {
    filterCurrentSessionPlanIdsMock.mockResolvedValueOnce(
      new Set(["plan-active-current"]),
    );
    const tx = {
      sessionTuteeExcuse: {
        findMany: vi.fn(async () => [
          {
            cohortId: "cohort-active-current",
            cohort: {
              planId: "plan-active-current",
              plan: { term: { active: true } },
              sessions: [],
            },
          },
          {
            cohortId: "cohort-active-stale",
            cohort: {
              planId: "plan-active-stale",
              plan: { term: { active: true } },
              sessions: [],
            },
          },
          {
            cohortId: "cohort-ended-historical",
            cohort: {
              planId: "plan-ended",
              plan: { term: { active: false } },
              sessions: [],
            },
          },
        ]),
      },
      sessionTutee: {
        findMany: vi.fn(async () => [
          {
            status: "EXCUSED_ABSENT",
            session: {
              id: "sess-non-cohort",
              mergeGroupId: null,
              planningCohortId: null,
              tutorStatus: "PRESENT",
            },
          },
        ]),
      },
    } as unknown as TransactionDb;

    // Active current (1) + ended historical (1) + non-cohort session (1) = 3; stale active cohort excluded.
    const countAll = await countTuteeEffectiveExcusedAbsences(tx, ["tutee-1"]);
    expect(countAll).toBe(3);
    expect(filterCurrentSessionPlanIdsMock).toHaveBeenCalledWith(
      tx,
      ["plan-active-current", "plan-active-stale"],
      { readOnly: true },
    );

    // Excluding the non-cohort block key drops the count cleanly from 3 -> 2 for checkpoint projection.
    filterCurrentSessionPlanIdsMock.mockResolvedValueOnce(
      new Set(["plan-active-current"]),
    );
    const countExcludingBlock = await countTuteeEffectiveExcusedAbsences(
      tx,
      ["tutee-1"],
      { excludeBlockKey: "block:sess-non-cohort" },
    );
    expect(countExcludingBlock).toBe(2);
  });

  it("caps maybeAwardExcuseRedCard and readTuteeExcuseSummary against existing VALID auto excuse cards after punishment reinstatement", async () => {
    const createCard = vi.fn(async () => ({ id: "card-new" }));
    const makeTx = (pastExcusedCount: number, validAutoCount: number) =>
      ({
        $transaction: vi.fn(
          async (fn: (inner: TransactionDb) => Promise<unknown>) =>
            fn(makeTx(pastExcusedCount, validAutoCount)),
        ),
        programFeature: {
          findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
        },
        programSettings: {
          findUnique: vi.fn(async () => ({
            tuteeExcusedAbsencesPerRedCard: 3,
          })),
        },
        participantConsolidation: {
          findUnique: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        },
        user: {
          findUnique: vi.fn(async () => ({
            id: "user-1",
            role: "STUDENT",
            tuteeMember: true,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          })),
          findMany: vi.fn(async () => []),
        },
        studentProfileOwnership: {
          findMany: vi.fn(async () => []),
        },
        sessionPlanCohort: {
          findUnique: vi.fn(async () => null),
        },
        sessionTuteeExcuse: {
          findMany: vi.fn(async () =>
            Array.from({ length: pastExcusedCount }, (_, idx) => ({
              cohortId: `cohort-${idx + 1}`,
              cohort: {
                planId: `plan-${idx + 1}`,
                plan: { term: { active: false } },
                sessions: [],
              },
            })),
          ),
        },
        sessionTutee: {
          findMany: vi.fn(async () => []),
        },
        disciplinaryCard: {
          findFirst: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
          groupBy: vi.fn(async () => [
            {
              color: "RED",
              reviewStatus: "VALID",
              _count: { _all: validAutoCount },
            },
          ]),
          count: vi.fn(async () => validAutoCount),
          create: createCard,
        },
        notification: {
          createMany: vi.fn(async () => ({ count: 0 })),
        },
      }) as unknown as TransactionDb;

    // 2 past excuses + 1 preserved VALID auto red card -> 3rd excuse MUST NOT double-award.
    const blocked = await maybeAwardExcuseRedCard(makeTx(2, 1), {
      excuseId: "excuse-3",
      cohortId: "cohort-new",
      tuteeId: "tutee-1",
      subjectLabel: "Math",
      now: new Date("2026-10-20T00:00:00Z"),
    });
    expect(blocked.redCardAwarded).toBe(false);
    expect(createCard).not.toHaveBeenCalled();

    // Summary reflects cap accurately: willAwardRedCard=false and excusesUntilNextRedCard=4 (until 6th excuse).
    const summary = await readTuteeExcuseSummary(makeTx(2, 1), {
      id: "user-1",
    });
    expect(summary.willAwardRedCard).toBe(false);
    expect(summary.excusesUntilNextRedCard).toBe(4);

    // Reaching 6th excuse (5 -> 6) with 1 existing VALID auto red card DOES award the 2nd card.
    const allowed = await maybeAwardExcuseRedCard(makeTx(5, 1), {
      excuseId: "excuse-6",
      cohortId: "cohort-6",
      tuteeId: "tutee-1",
      subjectLabel: "Math",
      now: new Date("2026-10-25T00:00:00Z"),
    });
    expect(allowed.redCardAwarded).toBe(true);
    expect(createCard).toHaveBeenCalledTimes(1);
  });

  it("deduplicates punishment removal review notifications across multi-cohort revocations and honors skipRemovalReviewNotice", async () => {
    const now = new Date("2026-10-20T00:00:00Z");
    const makeTx = () =>
      ({
        programSettings: {
          findUnique: vi.fn(async () => ({
            tuteeExcusedAbsencesPerRedCard: 3,
          })),
        },
        participantConsolidation: {
          findUnique: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        },
        sessionTuteeExcuse: { findMany: vi.fn(async () => []) },
        sessionTutee: { findMany: vi.fn(async () => []) },
        disciplinaryCard: {
          findMany: vi.fn(async () => [
            { id: "card-1", excuseId: "ex-1", createdAt: now },
          ]),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
      }) as unknown as TransactionDb;

    // skipRemovalReviewNotice: true suppresses notification (Admin/Head runs syncPunishmentRemoval directly).
    await reconcileExcuseAutoRedCardOnRevocation(makeTx(), {
      tuteeId: "tutee-1",
      revokedExcuseId: "ex-1",
      reason: "Admin correction",
      now,
      skipRemovalReviewNotice: true,
    });
    expect(notifyPunishmentRemovalReinstatementReviewMock).not.toHaveBeenCalled();

    // First cohort returns false (e.g. still >= 2 reds), second returns true -> notifies once, third deduped.
    const notifiedSet = new Set<string>();
    notifyPunishmentRemovalReinstatementReviewMock
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    await reconcileExcuseAutoRedCardOnRevocation(makeTx(), {
      tuteeId: "tutee-1",
      revokedExcuseId: "ex-1",
      reason: "Cohort 1 cancelled",
      now,
      notifiedRemovalReviewTuteeIds: notifiedSet,
    });
    await reconcileExcuseAutoRedCardOnRevocation(makeTx(), {
      tuteeId: "tutee-1",
      revokedExcuseId: "ex-1",
      reason: "Cohort 2 cancelled",
      now,
      notifiedRemovalReviewTuteeIds: notifiedSet,
    });
    await reconcileExcuseAutoRedCardOnRevocation(makeTx(), {
      tuteeId: "tutee-1",
      revokedExcuseId: "ex-1",
      reason: "Cohort 3 cancelled",
      now,
      notifiedRemovalReviewTuteeIds: notifiedSet,
    });

    expect(notifyPunishmentRemovalReinstatementReviewMock).toHaveBeenCalledTimes(2);
    expect(notifiedSet.has("tutee-1")).toBe(true);
  });

  it("reconcileCohortExcusesOnLifecycleChange resolves consolidated preserveExcuseCardsForTuteeIds and resets REJECTED without deleting rows", async () => {
    const now = new Date("2026-10-20T00:00:00Z");
    const updateManyExcuses = vi.fn(async () => ({ count: 3 }));
    const invalidatedCards: string[] = [];

    const tx = {
      programSettings: {
        findUnique: vi.fn(async () => ({
          tuteeExcusedAbsencesPerRedCard: 3,
        })),
      },
      participantConsolidation: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { kind_sourceId: { kind: string; sourceId: string } };
          }) =>
            where.kind_sourceId.sourceId === "tutee-a-source"
              ? { active: true, targetId: "tutee-a-canonical" }
              : null,
        ),
        findMany: vi.fn(async () => []),
      },
      sessionTuteeExcuse: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            { id: "ex-a", tuteeId: "tutee-a-source", status: "EXCUSED" },
            { id: "ex-b", tuteeId: "tutee-b", status: "APPROVED" },
            { id: "ex-c", tuteeId: "tutee-c", status: "REJECTED" },
          ])
          .mockResolvedValue([]),
        updateMany: updateManyExcuses,
      },
      sessionPlanCohort: {
        findUnique: vi.fn(async () => ({ planId: "plan-1" })),
      },
      sessionPlanParticipant: {
        findMany: vi.fn(async () => [
          { id: "part-a", tuteeId: "tutee-a-source" },
          { id: "part-b", tuteeId: "tutee-b" },
        ]),
      },
      sessionParticipantExecution: {
        findUnique: vi.fn(async () => null),
      },
      sessionTutee: {
        findMany: vi.fn(async () => []),
      },
      disciplinaryCard: {
        findMany: vi.fn(
          async ({ where }: { where: { tuteeId: { in: string[] } } }) =>
            where.tuteeId.in.includes("tutee-b")
              ? [{ id: "card-b", excuseId: "ex-b", createdAt: now }]
              : [{ id: "card-a", excuseId: "ex-a", createdAt: now }],
        ),
        updateMany: vi.fn(
          async ({ where }: { where: { id: { in: string[] } } }) => {
            invalidatedCards.push(...where.id.in);
            return { count: where.id.in.length };
          },
        ),
      },
    } as unknown as TransactionDb;

    const result = await reconcileCohortExcusesOnLifecycleChange(tx, {
      cohortId: "cohort-1",
      includeRejected: true,
      preserveExcuseCardsForTuteeIds: ["tutee-a-canonical"],
      reason: "Rescheduled",
      now,
    });

    expect(result).toEqual({ cancelledCount: 3, invalidatedCardCount: 1 });
    expect(updateManyExcuses).toHaveBeenCalledWith({
      where: { id: { in: ["ex-a", "ex-b", "ex-c"] } },
      data: {
        status: "CANCELLED",
        cancelledAt: now,
        reviewedAt: null,
        reviewedById: null,
        reviewNote: null,
        version: { increment: 1 },
      },
    });
    // Consolidated tutee-a-source resolved to tutee-a-canonical -> card-a preserved; innocent co-tutee card-b revoked.
    expect(invalidatedCards).toEqual(["card-b"]);
  });

  it("countTuteeEffectiveExcusedAbsences excludes active unrecorded cohorts suppressed by an unpersisted ScheduledProgramRefresh", async () => {
    const now = new Date("2026-10-26T00:00:00Z");
    const tx = {
      sessionTuteeExcuse: {
        findMany: vi.fn(async () => [
          {
            cohortId: "cohort-before-refresh",
            cohort: {
              planId: "plan-before",
              startsAt: new Date("2026-10-27T07:00:00Z"),
              endsAt: new Date("2026-10-27T07:45:00Z"),
              plan: { termId: "term-1", term: { active: true } },
              sessions: [],
            },
          },
          {
            cohortId: "cohort-after-refresh",
            cohort: {
              planId: "plan-after",
              startsAt: new Date("2026-11-02T07:00:00Z"),
              endsAt: new Date("2026-11-02T07:45:00Z"),
              plan: { termId: "term-1", term: { active: true } },
              sessions: [],
            },
          },
          {
            cohortId: "cohort-ended-term",
            cohort: {
              planId: "plan-ended",
              startsAt: new Date("2026-09-10T07:00:00Z"),
              endsAt: new Date("2026-09-10T07:45:00Z"),
              plan: { termId: "term-0", term: { active: false } },
              sessions: [],
            },
          },
        ]),
      },
      sessionTutee: {
        findMany: vi.fn(async () => []),
      },
      scheduledProgramRefresh: {
        findMany: vi.fn(async () => [
          {
            sourceTermId: "term-1",
            state: "SCHEDULED",
            executeAt: new Date("2026-11-01T00:00:00Z"),
            version: 1,
            updatedAt: new Date("2026-10-25T00:00:00Z"),
          },
        ]),
      },
    } as unknown as TransactionDb;

    // cohort-after-refresh (endsAt > executeAt, startsAt > now) is excluded even though refreshSuppressed=false in DB.
    const count = await countTuteeEffectiveExcusedAbsences(tx, ["tutee-1"], {
      now,
    });
    expect(count).toBe(2);
  });

  it("lockExcuseMutationEntry acquires all student-survey:* locks sorted by email BEFORE all tutee:* / Tutee FOR UPDATE locks sorted by tuteeId", async () => {
    const events: string[] = [];
    ownedStudentIdsMock.mockResolvedValue(["tutee-a"]);

    const tx = {
      $transaction: vi.fn(
        async (fn: (inner: TransactionDb) => Promise<unknown>) =>
          fn(tx as unknown as TransactionDb),
      ),
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (
            sql.includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            events.push(`lock:${values[0]}`);
          }
          return 0;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          const id = typeof values[0] === "string" ? values[0] : "";
          if (sql.includes('"StudentSurvey"')) {
            events.push(`row:StudentSurvey:${id}`);
          } else if (sql.includes('"Tutee"')) {
            events.push(`row:Tutee:${id}`);
          }
          return [{ id }];
        },
      ),
      sessionPlanParticipant: {
        findMany: vi.fn(async () => []),
      },
      participantConsolidation: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      term: {
        findFirst: vi.fn(async () => null),
      },
      tutee: {
        findUnique: vi.fn(async () => null),
      },
      studentProfileOwnership: {
        findUnique: vi.fn(async () => null),
      },
      historyRowOwnership: {
        findUnique: vi.fn(async () => null),
      },
      personCombineReceipt: {
        findMany: vi.fn(async () => []),
      },
      personPartitionReceipt: {
        findMany: vi.fn(async () => []),
      },
      personParticipationTransferReceipt: {
        findMany: vi.fn(async () => []),
      },
      personHistoryCorrectionReceipt: {
        findMany: vi.fn(async () => []),
      },
      pairingTutee: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ pairingId: "pairing-1" }])
          .mockResolvedValueOnce([
            { tuteeId: "tutee-a" },
            { tuteeId: "tutee-b" },
            { tuteeId: "tutee-c" },
          ]),
      },
      studentSurvey: {
        findUnique: vi.fn(
          async ({ where }: { where: { tuteeId: string } }) => {
            // Deliberately invert email order vs tuteeId order: tutee-a -> z@, tutee-b -> a@, tutee-c -> null.
            if (where.tuteeId === "tutee-a") {
              return { id: "survey-z", email: "z@example.test" };
            }
            if (where.tuteeId === "tutee-b") {
              return { id: "survey-a", email: "a@example.test" };
            }
            return null;
          },
        ),
      },
      user: {
        // Return null after locks so excuseTuteeSession exits cleanly with FORBIDDEN right after lockExcuseMutationEntry.
        findUnique: vi.fn(async () => null),
      },
    };

    await expect(
      excuseTuteeSession(
        tx as unknown as TransactionDb,
        { id: "actor-1" },
        { cohortId: "cohort-1", reason: "Illness" },
        new Date("2026-10-26T00:00:00Z"),
      ),
    ).rejects.toThrow("cannot update session absences");

    const planningIdx = events.indexOf("lock:session-planning");
    expect(planningIdx).toBeGreaterThanOrEqual(0);
    const postPlanning = events.slice(planningIdx + 1);
    expect(postPlanning).toEqual([
      "lock:student-survey:a@example.test",
      "row:StudentSurvey:survey-a",
      "lock:student-survey:z@example.test",
      "row:StudentSurvey:survey-z",
      "lock:tutee:tutee-a",
      "row:Tutee:tutee-a",
      "lock:tutee:tutee-b",
      "row:Tutee:tutee-b",
      "lock:tutee:tutee-c",
      "row:Tutee:tutee-c",
    ]);
  });
});
