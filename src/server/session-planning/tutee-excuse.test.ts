import { beforeEach, describe, expect, it, vi } from "vitest";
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
import type { DomainDb, TransactionDb } from "~/server/transactions";

const testMocks = vi.hoisted(() => ({
  notifyTutors: vi.fn(),
  notifyUsers: vi.fn(),
  syncPunishmentRemoval: vi.fn(),
  notifyPunishmentRemovalReinstatementReview: vi.fn(),
  filterCurrentSessionPlanIds: vi.fn(
    async (_tx: unknown, ids: readonly string[]) => new Set(ids),
  ),
  isSessionPlanSourceCurrent: vi.fn(async () => true),
}));

vi.mock("~/server/notifications/core", () => ({
  notifyTutors: testMocks.notifyTutors,
  notifyUsers: testMocks.notifyUsers,
}));

vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: testMocks.syncPunishmentRemoval,
  notifyPunishmentRemovalReinstatementReview:
    testMocks.notifyPunishmentRemovalReinstatementReview,
}));

vi.mock("~/server/discipline/reinstatement-notice", () => ({
  notifyPunishmentRemovalReinstatementReview:
    testMocks.notifyPunishmentRemovalReinstatementReview,
}));

vi.mock("./source-currency", () => ({
  filterCurrentSessionPlanIds: testMocks.filterCurrentSessionPlanIds,
  isSessionPlanSourceCurrent: testMocks.isSessionPlanSourceCurrent,
}));

vi.mock("./index", () => ({
  filterCurrentSessionPlanIds: testMocks.filterCurrentSessionPlanIds,
  isSessionPlanSourceCurrent: testMocks.isSessionPlanSourceCurrent,
  lockSessionPlanning: vi.fn(async (tx: TransactionDb) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"session-planning"}, 0))`;
  }),
}));

import {
  cancelTuteeSessionExcuse,
  countTuteeEffectiveExcusedAbsences,
  excuseTuteeSession,
  maybeAwardExcuseRedCard,
  readTuteeExcuseSummary,
  reconcileCohortExcusesOnLifecycleChange,
  reconcileExcuseAutoRedCardOnRevocation,
  reviewTuteeSessionExcuse,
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
    // matches PG16 AT TIME ZONE (02:30 pre-transition EST = 07:30Z = 03:30 EDT).
    const dstStartsAt = new Date("2026-03-09T15:00:00-04:00");
    expect(
      classifyTuteeExcuseSubmission(
        dstStartsAt,
        new Date("2026-03-08T03:30:00.000-04:00"),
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
        new Date("2026-03-08T03:30:00.001-04:00"),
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

    // When `asOf` (e.g. cohort.startsAt) is supplied, only releases with `releasedAt < asOf`
    // exclude the subject, preserving already-started lessons whose release happened at/after start.
    const releaseInstant = new Date("2026-10-10T00:00:00Z");
    const beforeRelease = new Date("2026-10-09T23:59:59Z");
    const afterRelease = new Date("2026-10-10T00:00:01Z");
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-a"],
        continuationMembers,
        beforeRelease,
      ),
    ).toEqual(["Mathematics", "Biology"]);
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-a"],
        continuationMembers,
        releaseInstant,
      ),
    ).toEqual(["Mathematics", "Biology"]);
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-a"],
        continuationMembers,
        afterRelease,
      ),
    ).toEqual(["Mathematics"]);
    // Continued member released after cohort start stays covered as of that cohort start
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-e"],
        continuationMembers,
        new Date("2026-10-11T00:00:00Z"),
      ),
    ).toEqual(["Physics"]);
    expect(
      filterPlanSubjectsForTutees(
        assignments,
        ["tutee-e"],
        continuationMembers,
        new Date("2026-10-11T00:00:01Z"),
      ),
    ).toEqual([]);
  });
});

describe("tutee-excuse server reconciliation, source currency, and double-award cap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testMocks.notifyPunishmentRemovalReinstatementReview.mockResolvedValue(false);
    testMocks.syncPunishmentRemoval.mockResolvedValue({ removed: false });
    testMocks.filterCurrentSessionPlanIds.mockImplementation(
      async (_tx: unknown, ids: readonly string[]) => new Set(ids),
    );
    testMocks.isSessionPlanSourceCurrent.mockResolvedValue(true);
  });

  it("countTuteeEffectiveExcusedAbsences filters non-current active-term unrecorded cohorts while keeping ended-term excuses and honoring excludeBlockKey", async () => {
    testMocks.filterCurrentSessionPlanIds.mockResolvedValueOnce(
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
    expect(testMocks.filterCurrentSessionPlanIds).toHaveBeenCalledWith(
      tx,
      ["plan-active-current", "plan-active-stale"],
      { readOnly: true },
    );

    // Excluding the non-cohort block key drops the count cleanly from 3 -> 2 for checkpoint projection.
    testMocks.filterCurrentSessionPlanIds.mockResolvedValueOnce(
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
        schoolDeparture: {
          findUnique: vi.fn(async () => null),
        },
        user: {
          findUnique: vi.fn(async () => ({
            id: "user-1",
            role: "STUDENT",
            tutorId: null,
            studentId: "tutee-1",
            tuteeMember: true,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          })),
          findMany: vi.fn(async () => []),
        },
        retiredHistoryOwnership: {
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
          findMany: vi.fn(
            async (args?: { where?: { excuseId?: { not: null } } }) =>
              args?.where?.excuseId
                ? Array.from({ length: validAutoCount }, (_, idx) => ({
                    id: `existing-auto-${idx + 1}`,
                    excuseId: `existing-excuse-${idx + 1}`,
                    reviewStatus: "VALID" as const,
                    reviewedById: null,
                    reason: `Reached ${(idx + 1) * 3} excused absences (auto-issued red card per 3 excused absences).`,
                    createdAt: new Date("2026-10-01T00:00:00Z"),
                  }))
                : [],
          ),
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
          findMany: vi.fn(
            async (args?: { where?: { reviewedById?: unknown } }) =>
              args?.where?.reviewedById === null
                ? [
                    {
                      id: "card-1",
                      excuseId: "ex-1",
                      reviewStatus: "VALID" as const,
                      reviewedById: null,
                      reason:
                        "Reached 3 excused absences (auto-issued red card per 3 excused absences).",
                      createdAt: now,
                    },
                  ]
                : [],
          ),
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
    expect(
      testMocks.notifyPunishmentRemovalReinstatementReview,
    ).not.toHaveBeenCalled();

    // First cohort returns false (e.g. still >= 2 reds), second returns true -> notifies once, third deduped.
    const notifiedSet = new Set<string>();
    testMocks.notifyPunishmentRemovalReinstatementReview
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

    expect(
      testMocks.notifyPunishmentRemovalReinstatementReview,
    ).toHaveBeenCalledTimes(2);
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
          async ({
            where,
          }: {
            where: { tuteeId: { in: string[] }; reviewedById?: unknown };
          }) => {
            if (where.reviewedById !== null) return [];
            return where.tuteeId.in.includes("tutee-b")
              ? [
                  {
                    id: "card-b",
                    excuseId: "ex-b",
                    reviewStatus: "VALID" as const,
                    reviewedById: null,
                    reason:
                      "Reached 3 excused absences (auto-issued red card per 3 excused absences).",
                    createdAt: now,
                  },
                ]
              : [
                  {
                    id: "card-a",
                    excuseId: "ex-a",
                    reviewStatus: "VALID" as const,
                    reviewedById: null,
                    reason:
                      "Reached 3 excused absences (auto-issued red card per 3 excused absences).",
                    createdAt: now,
                  },
                ];
          },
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
      sessionPlanCohort: {
        findUnique: vi.fn(async () => ({
          id: "cohort-1",
          version: 1,
          participants: [
            {
              id: "part-a",
              tuteeId: "tutee-a",
              status: "SCHEDULED",
              tutee: { id: "tutee-a", status: "OPTED_OUT", englishName: "Alice" },
            },
          ],
          tuteeExcuses: [],
          sessions: [],
        })),
      },
      sessionParticipantExecution: {
        findUnique: vi.fn(async () => null),
      },
      sessionPlanParticipant: {
        findMany: vi.fn(async () => [
          { id: "part-a", tuteeId: "tutee-a", status: "SCHEDULED" },
        ]),
      },
      schoolDeparture: {
        findUnique: vi.fn(async () => null),
      },
      policyDocument: {
        findMany: vi.fn(async ({ where }: { where: { slug: string } }) => [
          {
            slug: where.slug,
            locale: "en",
            title: "Policy",
            body: "Synthetic policy body",
            version: "1",
          },
        ]),
      },
      policyAcceptance: {
        findFirst: vi.fn(async () => ({ id: "acc-1" })),
      },
      retiredHistoryOwnership: {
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
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "OPTED_OUT",
          personId: null,
          historyIdentityRevision: 0,
        })),
      },
      studentProfileOwnership: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => [{ tuteeId: "tutee-a" }]),
      },
      historyRowOwnership: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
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
        // Eligible tutee scheduled on cohort-1 passes pre-lock authorization, acquires
        // the full canonical lock chain, and exits cleanly on inactive liveTutee right after locks.
        findUnique: vi.fn(async () => ({
          id: "actor-1",
          role: "STUDENT",
          studentId: "tutee-a",
          tuteeMember: true,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "actor-1",
          mergedIntoId: null,
        })),
        findMany: vi.fn(async () => []),
      },
    };

    await expect(
      excuseTuteeSession(
        tx as unknown as TransactionDb,
        { id: "actor-1" },
        {
          cohortId: "cohort-1",
          reason: "Illness",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        new Date("2026-10-26T00:00:00Z"),
      ),
    ).rejects.toThrow("Only active tutees can excuse a scheduled session.");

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

type MockUserRow = {
  id: string;
  role: string;
  tutorId: string | null;
  studentId: string | null;
  tuteeMember: boolean;
  tutorAccessRevoked: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  email: string | null;
};

type MockTutorRow = {
  id: string;
  status: string;
  englishName: string;
  userId?: string | null;
};

type MockTuteeRow = {
  id: string;
  status: string;
  englishName: string;
};

type MockPlanRow = {
  id: string;
  termId: string;
  tutorId: string;
  timeZone: string;
  termActive: boolean;
  subjects: string[];
};

type MockCohortRow = {
  id: string;
  planId: string;
  date: string;
  startsAt: Date;
  endsAt: Date;
  status: string;
  refreshSuppressed: boolean;
  sourceInvalidated: boolean;
  version: number;
};

type MockParticipantRow = {
  id: string;
  cohortId: string;
  tuteeId: string;
  status: string;
};

type MockExcuseRow = {
  id: string;
  cohortId: string;
  tuteeId: string;
  submittedById: string;
  status: "EXCUSED" | "PENDING_TUTOR" | "APPROVED" | "REJECTED" | "CANCELLED";
  isLate: boolean;
  reason: string;
  submittedAt: Date;
  reviewedAt: Date | null;
  reviewedById: string | null;
  reviewNote: string | null;
  cancelledAt: Date | null;
  version: number;
};

type MockCardRow = {
  id: string;
  tuteeId: string;
  color: "YELLOW" | "RED";
  source: "TUTOR" | "AUTO";
  reviewStatus: "PENDING" | "VALID" | "INVALID";
  reason: string | null;
  reviewNote: string | null;
  reviewedAt: Date | null;
  reviewedById: string | null;
  excuseId: string | null;
  sessionId: string | null;
  issuedByTutorId: string | null;
  createdAt: Date;
};

type MockSessionTuteeRow = {
  tuteeId: string;
  status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
  session: {
    id: string;
    mergeGroupId: string | null;
    planningCohortId: string | null;
    tutorStatus: string;
  };
};

type MockRefreshRow = {
  sourceTermId: string;
  state: string;
  executeAt: Date;
  version: number;
  updatedAt: Date;
};

function createStatefulExcuseDb() {
  const locks: string[] = [];
  const users = new Map<string, MockUserRow>();
  const tutors = new Map<string, MockTutorRow>();
  const tutees = new Map<string, MockTuteeRow>();
  const schoolDepartures = new Map<string, { reason: string | null; revision: number; observerRevoked: boolean }>();
  const policies = new Set<string>(); // `${userId}:${slug}`
  const plans = new Map<string, MockPlanRow>();
  const cohorts = new Map<string, MockCohortRow>();
  const participants = new Map<string, MockParticipantRow>();
  const participantExecutions = new Map<string, string>(); // participantId -> tuteeId
  const planExecutions = new Map<string, string>(); // planId -> tutorId
  const consolidations = new Map<string, string>(); // `${kind}:${sourceId}` -> targetId
  const excuses = new Map<string, MockExcuseRow>();
  const sessionTutees: MockSessionTuteeRow[] = [];
  const cards: MockCardRow[] = [];
  const studentAppeals: Array<{ id: string; studentId: string; cardId: string; state: string }> = [];
  const refreshes = new Map<string, MockRefreshRow>();
  const pairingTutees: Array<{ pairingId: string; tuteeId: string; termActive: boolean }> = [];
  const surveys = new Map<string, { id: string; tuteeId: string; email: string }>();
  let idSeq = 1;
  let onBeforeLockEntry: (() => void) | null = null;
  let threshold = 3;
  let disciplineEnabled = true;

  const seedDefaults = () => {
    users.set("user-tutee-1", {
      id: "user-tutee-1",
      role: "STUDENT",
      tutorId: null,
      studentId: "tutee-1",
      tuteeMember: true,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "tutee1@example.test",
    });
    tutees.set("tutee-1", {
      id: "tutee-1",
      status: "ACTIVE",
      englishName: "Alice Learner",
    });
    users.set("user-tutor-1", {
      id: "user-tutor-1",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      tuteeMember: false,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "tutor1@example.test",
    });
    tutors.set("tutor-1", {
      id: "tutor-1",
      status: "ACTIVE",
      englishName: "Bob Tutor",
      userId: "user-tutor-1",
    });
    users.set("user-tutor-2", {
      id: "user-tutor-2",
      role: "TUTOR",
      tutorId: "tutor-2",
      studentId: null,
      tuteeMember: false,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "tutor2@example.test",
    });
    tutors.set("tutor-2", {
      id: "tutor-2",
      status: "ACTIVE",
      englishName: "Other Tutor",
      userId: "user-tutor-2",
    });
    policies.add("user-tutee-1:tutee-policy");
    policies.add("user-tutor-1:tutor-policy");
    policies.add("user-tutor-2:tutor-policy");
    plans.set("plan-1", {
      id: "plan-1",
      termId: "term-1",
      tutorId: "tutor-1",
      timeZone: "Asia/Shanghai",
      termActive: true,
      subjects: ["Math"],
    });
  };
  seedDefaults();

  const addCohort = (
    id: string,
    date: string,
    opts?: {
      planId?: string;
      tuteeId?: string;
      participantStatus?: string;
      cohortStatus?: string;
      version?: number;
    },
  ) => {
    const planId = opts?.planId ?? "plan-1";
    const startsAt = new Date(`${date}T15:00:00+08:00`);
    const endsAt = new Date(`${date}T16:00:00+08:00`);
    cohorts.set(id, {
      id,
      planId,
      date,
      startsAt,
      endsAt,
      status: opts?.cohortStatus ?? "SCHEDULED",
      refreshSuppressed: false,
      sourceInvalidated: false,
      version: opts?.version ?? 1,
    });
    const tuteeId = opts?.tuteeId ?? "tutee-1";
    participants.set(`part-${id}-${tuteeId}`, {
      id: `part-${id}-${tuteeId}`,
      cohortId: id,
      tuteeId,
      status: opts?.participantStatus ?? "SCHEDULED",
    });
  };

  const enrichCohort = (cohort: MockCohortRow) => {
    const plan = plans.get(cohort.planId)!;
    const tutor = tutors.get(plan.tutorId)!;
    const tutorUser = [...users.values()].find((u) => u.tutorId === tutor.id) ?? null;
    const cohortParticipants = [...participants.values()]
      .filter((p) => p.cohortId === cohort.id)
      .map((p) => ({
        ...p,
        tutee: tutees.get(p.tuteeId) ?? {
          id: p.tuteeId,
          status: "INACTIVE",
          englishName: "Unknown",
        },
      }));
    const cohortSessions = sessionTutees
      .filter((st) => st.session.planningCohortId === cohort.id)
      .map((st) => ({ id: st.session.id }));
    const cohortExcuses = [...excuses.values()].filter(
      (e) => e.cohortId === cohort.id,
    );
    return {
      ...cohort,
      plan: {
        id: plan.id,
        termId: plan.termId,
        tutorId: plan.tutorId,
        timeZone: plan.timeZone,
        term: { active: plan.termActive },
        assignments: plan.subjects.map((subject) => ({ subject })),
        tutor: { ...tutor, user: tutorUser },
      },
      participants: cohortParticipants,
      sessions: cohortSessions,
      tuteeExcuses: cohortExcuses,
    };
  };

  const tx: Record<string, unknown> = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      if (sql.includes("pg_advisory_xact_lock")) {
        const key = typeof values[0] === "string" ? values[0] : "";
        if (key === "program:period" && onBeforeLockEntry) {
          const hook = onBeforeLockEntry;
          onBeforeLockEntry = null;
          hook();
        }
        locks.push(`advisory:${key}`);
      } else {
        locks.push(`exec:${sql}:${JSON.stringify(values)}`);
      }
      return 1;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      locks.push(`query:${sql}:${JSON.stringify(values)}`);
      return [];
    }),
    $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; tutorId?: string; studentId?: string } }) => {
        if (where.id) return users.get(where.id) ?? null;
        if (where.tutorId) return [...users.values()].find((u) => u.tutorId === where.tutorId) ?? null;
        if (where.studentId) return [...users.values()].find((u) => u.studentId === where.studentId) ?? null;
        return null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = users.get(where.id);
        if (!found) throw new Error(`User not found: ${where.id}`);
        return found;
      }),
      findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] }; studentId?: { in?: string[] } } }) => {
        const all = [...users.values()];
        if (where?.id?.in) {
          return all
            .filter((u) => where.id!.in!.includes(u.id))
            .map((u) => ({
              ...u,
              schoolDeparture: schoolDepartures.get(u.id) ?? null,
            }));
        }
        if (where?.studentId?.in) {
          return all.filter((u) => u.studentId && where.studentId!.in!.includes(u.studentId));
        }
        return all;
      }),
      findFirst: vi.fn(async () => null),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => tutors.get(where.id) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = tutors.get(where.id);
        if (!found) throw new Error(`Tutor not found: ${where.id}`);
        return { ...found, personId: null, historyIdentityRevision: 0 };
      }),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => tutees.get(where.id) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = tutees.get(where.id);
        if (!found) throw new Error(`Tutee not found: ${where.id}`);
        return { ...found, personId: null, historyIdentityRevision: 0 };
      }),
    },
    term: {
      findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
    },
    schoolDeparture: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => {
        const dep = schoolDepartures.get(where.userId);
        return dep ? { userId: where.userId, ...dep } : null;
      }),
    },
    policyDocument: {
      findMany: vi.fn(async ({ where }: { where: { slug: string } }) => [
        {
          slug: where.slug,
          locale: "en",
          title: "Policy",
          body: "Synthetic policy body",
          version: "1",
        },
      ]),
    },
    policyAcceptance: {
      findFirst: vi.fn(async ({ where }: { where: { userId: { in: string[] }; slug: string } }) => {
        for (const uid of where.userId.in) {
          if (policies.has(`${uid}:${where.slug}`)) {
            return { id: `acc-${uid}-${where.slug}` };
          }
        }
        return null;
      }),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    participantConsolidation: {
      findUnique: vi.fn(async ({ where }: { where: { kind_sourceId: { kind: string; sourceId: string } } }) => {
        const targetId = consolidations.get(
          `${where.kind_sourceId.kind}:${where.kind_sourceId.sourceId}`,
        );
        return targetId
          ? { kind: where.kind_sourceId.kind, sourceId: where.kind_sourceId.sourceId, targetId, active: true }
          : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { kind: string } }) => {
        const rows: Array<{ sourceId: string; targetId: string }> = [];
        for (const [key, targetId] of consolidations.entries()) {
          const [kind, sourceId] = key.split(":");
          if (kind === where.kind && sourceId) {
            rows.push({ sourceId, targetId });
          }
        }
        return rows;
      }),
    },
    sessionPlanExecution: {
      findUnique: vi.fn(async ({ where }: { where: { planId: string } }) => {
        const tutorId = planExecutions.get(where.planId);
        return tutorId ? { planId: where.planId, tutorId } : null;
      }),
    },
    sessionParticipantExecution: {
      findUnique: vi.fn(async ({ where }: { where: { participantId: string } }) => {
        const tuteeId = participantExecutions.get(where.participantId);
        return tuteeId ? { participantId: where.participantId, tuteeId } : null;
      }),
    },
    programFeature: {
      findMany: vi.fn(async () => [
        { key: "DISCIPLINE", enabled: disciplineEnabled },
      ]),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        tuteeExcusedAbsencesPerRedCard: threshold,
        timingIntervalsVersion: 1,
      })),
    },
    scheduledProgramRefresh: {
      findMany: vi.fn(async () => [...refreshes.values()]),
    },
    pairingTutee: {
      findMany: vi.fn(async ({ where }: { where?: { tuteeId?: { in?: string[] }; pairingId?: { in?: string[] } } }) => {
        if (where?.tuteeId?.in) {
          return pairingTutees
            .filter((m) => m.termActive && where.tuteeId!.in!.includes(m.tuteeId))
            .map((m) => ({ pairingId: m.pairingId }));
        }
        if (where?.pairingId?.in) {
          return pairingTutees
            .filter((m) => where.pairingId!.in!.includes(m.pairingId))
            .map((m) => ({ tuteeId: m.tuteeId }));
        }
        return [];
      }),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { tuteeId: string } }) => surveys.get(where.tuteeId) ?? null),
    },
    sessionPlanCohort: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const cohort = cohorts.get(where.id);
        return cohort ? enrichCohort(cohort) : null;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { version?: { increment: number } } }) => {
        const cohort = cohorts.get(where.id)!;
        if (data.version?.increment) cohort.version += data.version.increment;
        return cohort;
      }),
    },
    sessionPlanParticipant: {
      findMany: vi.fn(async ({ where }: { where: { cohortId: string; status?: string } }) =>
        [...participants.values()]
          .filter(
            (p) =>
              p.cohortId === where.cohortId &&
              (!where.status || p.status === where.status),
          )
          .map((p) => ({
            ...p,
            tutee: tutees.get(p.tuteeId) ?? {
              id: p.tuteeId,
              status: "INACTIVE",
              englishName: "Unknown",
            },
          })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { cohortId: string; tuteeId: string } }) =>
        [...participants.values()].find(
          (p) => p.cohortId === where.cohortId && p.tuteeId === where.tuteeId,
        ) ?? null,
      ),
    },
    sessionTuteeExcuse: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = excuses.get(where.id);
        if (!row) return null;
        const cohort = cohorts.get(row.cohortId)!;
        return {
          ...row,
          tutee: tutees.get(row.tuteeId) ?? null,
          cohort: enrichCohort(cohort),
        };
      }),
      findMany: vi.fn(async ({ where }: {
        where: {
          tuteeId: { in: string[] };
          status: { in: string[] };
          cohortId?: { not: string };
          cohort?: {
            status?: { not: string };
            refreshSuppressed?: boolean;
            sourceInvalidated?: boolean;
            participants?: { some: { tuteeId: { in: string[] }; status: string } };
          };
        };
      }) =>
        [...excuses.values()]
          .filter((row) => {
            if (!where.tuteeId.in.includes(row.tuteeId)) return false;
            if (!where.status.in.includes(row.status)) return false;
            if (where.cohortId?.not && row.cohortId === where.cohortId.not) return false;
            const cohort = cohorts.get(row.cohortId);
            if (!cohort) return false;
            if (where.cohort?.status?.not && cohort.status === where.cohort.status.not) return false;
            if (where.cohort?.refreshSuppressed === false && cohort.refreshSuppressed) return false;
            if (where.cohort?.sourceInvalidated === false && cohort.sourceInvalidated) return false;
            if (where.cohort?.participants?.some) {
              const cond = where.cohort.participants.some;
              const hasScheduled = [...participants.values()].some(
                (p) =>
                  p.cohortId === cohort.id &&
                  p.status === cond.status &&
                  cond.tuteeId.in.includes(p.tuteeId),
              );
              if (!hasScheduled) return false;
            }
            return true;
          })
          .map((row) => {
            const cohort = cohorts.get(row.cohortId)!;
            const plan = plans.get(cohort.planId)!;
            return {
              cohortId: row.cohortId,
              cohort: {
                startsAt: cohort.startsAt,
                endsAt: cohort.endsAt,
                plan: { termId: plan.termId },
              },
            };
          }),
      ),
      create: vi.fn(async ({ data }: { data: Omit<MockExcuseRow, "id" | "reviewedAt" | "reviewedById" | "reviewNote" | "cancelledAt" | "version"> }) => {
        const created: MockExcuseRow = {
          id: `excuse-${idSeq++}`,
          ...data,
          reviewedAt: null,
          reviewedById: null,
          reviewNote: null,
          cancelledAt: null,
          version: 1,
        };
        excuses.set(created.id, created);
        return created;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = excuses.get(where.id)!;
        const next: MockExcuseRow = { ...existing };
        for (const [k, v] of Object.entries(data)) {
          if (k === "version" && v && typeof v === "object" && "increment" in v) {
            next.version += (v as { increment: number }).increment;
          } else {
            (next as Record<string, unknown>)[k] = v;
          }
        }
        excuses.set(next.id, next);
        return next;
      }),
    },
    sessionTutee: {
      findMany: vi.fn(async ({ where }: {
        where: {
          tuteeId: { in: string[] };
          session?: { OR?: Array<{ planningCohortId: null | { not: string } }> };
        };
      }) =>
        sessionTutees.filter((row) => {
          if (!where.tuteeId.in.includes(row.tuteeId)) return false;
          if (where.session?.OR) {
            const excluded = where.session.OR.find(
              (c) => c.planningCohortId && typeof c.planningCohortId === "object",
            )?.planningCohortId as { not: string } | undefined;
            if (row.session.planningCohortId === excluded?.not) return false;
          }
          return true;
        }),
      ),
    },
    disciplinaryCard: {
      findMany: vi.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) => {
        const filtered = cards.filter((c) => {
          const tuteeCond = where.tuteeId as { in?: string[] } | undefined;
          if (tuteeCond?.in && !tuteeCond.in.includes(c.tuteeId)) return false;
          if (where.source && c.source !== where.source) return false;
          if (where.color && c.color !== where.color) return false;
          if (typeof where.reviewStatus === "string" && c.reviewStatus !== where.reviewStatus) return false;
          if (
            where.reviewStatus &&
            typeof where.reviewStatus === "object" &&
            "in" in where.reviewStatus &&
            !(where.reviewStatus as { in: string[] }).in.includes(c.reviewStatus)
          ) {
            return false;
          }
          if ("reviewedById" in where) {
            const cond = where.reviewedById;
            if (cond === null && c.reviewedById !== null) return false;
            if (cond && typeof cond === "object" && "not" in cond && cond.not === null && c.reviewedById === null) {
              return false;
            }
          }
          if ("excuseId" in where) {
            const cond = where.excuseId;
            if (cond && typeof cond === "object" && "not" in cond && cond.not === null && c.excuseId === null) {
              return false;
            }
          }
          if (Array.isArray(where.OR)) {
            const ok = where.OR.some((branch: Record<string, unknown>) => {
              if (branch.reviewStatus && typeof branch.reviewStatus === "object" && "not" in branch.reviewStatus) {
                return c.reviewStatus !== (branch.reviewStatus as { not: string }).not;
              }
              if (branch.reviewedById && typeof branch.reviewedById === "object" && "not" in branch.reviewedById) {
                return c.reviewedById !== branch.reviewedById.not;
              }
              return false;
            });
            if (!ok) return false;
          }
          return true;
        });
        const sorted = [...filtered].sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            b.id.localeCompare(a.id),
        );
        return take ? sorted.slice(0, take) : sorted;
      }),
      groupBy: vi.fn(async ({ where }: { where: { tuteeId: { in: string[] }; reviewStatus: { in: string[] } } }) => {
        const buckets = new Map<string, { color: "YELLOW" | "RED"; reviewStatus: "PENDING" | "VALID" | "INVALID"; count: number }>();
        for (const c of cards) {
          if (!where.tuteeId.in.includes(c.tuteeId)) continue;
          if (!where.reviewStatus.in.includes(c.reviewStatus)) continue;
          const key = `${c.color}:${c.reviewStatus}`;
          const prev = buckets.get(key);
          if (prev) prev.count += 1;
          else buckets.set(key, { color: c.color, reviewStatus: c.reviewStatus, count: 1 });
        }
        return [...buckets.values()].map((b) => ({
          color: b.color,
          reviewStatus: b.reviewStatus,
          _count: { _all: b.count },
        }));
      }),
      create: vi.fn(async ({ data }: { data: Omit<MockCardRow, "id" | "reviewNote" | "reviewedAt" | "reviewedById" | "createdAt"> }) => {
        const created: MockCardRow = {
          id: `card-${idSeq++}`,
          ...data,
          reviewNote: null,
          reviewedAt: null,
          reviewedById: null,
          createdAt: new Date(Date.UTC(2026, 9, 1, 0, idSeq, 0)),
        };
        cards.push(created);
        return created;
      }),
      updateMany: vi.fn(async ({ where, data }: { where: { id: { in: string[] }; reviewStatus: string; reviewedById?: null }; data: Partial<MockCardRow> }) => {
        let count = 0;
        for (const c of cards) {
          if (!where.id.in.includes(c.id)) continue;
          if (c.reviewStatus !== where.reviewStatus) continue;
          if ("reviewedById" in where && where.reviewedById === null && c.reviewedById !== null) {
            continue;
          }
          Object.assign(c, data);
          count += 1;
        }
        return { count };
      }),
    },
    studentAppeal: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { cardId?: { in?: string[] }; state?: string };
        }) =>
          studentAppeals.filter((a) => {
            if (where.cardId?.in && !where.cardId.in.includes(a.cardId)) {
              return false;
            }
            if (where.state && a.state !== where.state) {
              return false;
            }
            return true;
          }),
      ),
    },
  };

  return {
    db: tx as unknown as DomainDb,
    tx: tx as unknown as Parameters<typeof maybeAwardExcuseRedCard>[0],
    locks,
    users,
    tutors,
    tutees,
    schoolDepartures,
    policies,
    plans,
    cohorts,
    participants,
    participantExecutions,
    planExecutions,
    consolidations,
    excuses,
    sessionTutees,
    cards,
    studentAppeals,
    refreshes,
    pairingTutees,
    surveys,
    addCohort,
    setThreshold: (n: number) => {
      threshold = n;
    },
    setDisciplineEnabled: (v: boolean) => {
      disciplineEnabled = v;
    },
    setOnBeforeLockEntry: (fn: (() => void) | null) => {
      onBeforeLockEntry = fn;
    },
  };
}

describe("tutee excuse server lifecycle, auth/lock ordering, refresh boundary, red-card invariants, and CAS", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testMocks.syncPunishmentRemoval.mockImplementation(
      async (_tx: unknown, _tuteeId: string) => ({ removed: false }),
    );
  });

  it("#1361: rejects tutor review with CONFLICT when tutee was removed, moved/split, withdrawn, or departed — zero updates, notices, or cards", async () => {
    const now = new Date("2026-10-15T10:00:00+08:00");
    const tutorActor = { id: "user-tutor-1", tutorId: "tutor-1" };

    const makePending = (mode: "removed" | "split" | "inactive" | "departed" | "consolidated-inactive") => {
      const f = createStatefulExcuseDb();
      f.addCohort("cohort-1", "2026-10-15");
      const excuse: MockExcuseRow = {
        id: "excuse-late-1",
        cohortId: "cohort-1",
        tuteeId: "tutee-1",
        submittedById: "user-tutee-1",
        status: "PENDING_TUTOR",
        isLate: true,
        reason: "Sick",
        submittedAt: now,
        reviewedAt: null,
        reviewedById: null,
        reviewNote: null,
        cancelledAt: null,
        version: 1,
      };
      f.excuses.set(excuse.id, excuse);

      if (mode === "removed") {
        f.participants.get("part-cohort-1-tutee-1")!.status = "CANCELLED";
      } else if (mode === "split") {
        f.addCohort("cohort-child", "2026-10-15", { tuteeId: "tutee-other" });
        f.participants.get("part-cohort-1-tutee-1")!.cohortId = "cohort-child";
      } else if (mode === "inactive") {
        f.tutees.get("tutee-1")!.status = "INACTIVE";
      } else if (mode === "departed") {
        f.schoolDepartures.set("user-tutee-1", {
          reason: "Graduated",
          revision: 1,
          observerRevoked: false,
        });
      } else if (mode === "consolidated-inactive") {
        f.tutees.set("tutee-target", {
          id: "tutee-target",
          status: "INACTIVE",
          englishName: "Merged Learner",
        });
        f.consolidations.set("TUTEE:tutee-1", "tutee-target");
      }
      return f;
    };

    for (const mode of [
      "removed",
      "split",
      "inactive",
      "departed",
      "consolidated-inactive",
    ] as const) {
      vi.clearAllMocks();
      const f = makePending(mode);
      await expect(
        reviewTuteeSessionExcuse(
          f.db,
          tutorActor,
          {
            excuseId: "excuse-late-1",
            decision: "APPROVE",
            expectedVersion: 1,
            expectedCohortVersion: 1,
          },
          now,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.excuses.get("excuse-late-1")?.status).toBe("PENDING_TUTOR");
      expect(f.excuses.get("excuse-late-1")?.version).toBe(1);
      expect(f.cohorts.get("cohort-1")?.version).toBe(1);
      expect(f.cards).toHaveLength(0);
      expect(testMocks.notifyUsers).not.toHaveBeenCalled();
    }

    // Consolidated active alias still succeeds cleanly when the live target is ACTIVE & scheduled
    vi.clearAllMocks();
    const consolidatedOk = createStatefulExcuseDb();
    consolidatedOk.tutees.set("tutee-target", {
      id: "tutee-target",
      status: "ACTIVE",
      englishName: "Merged Active Learner",
    });
    consolidatedOk.consolidations.set("TUTEE:tutee-1", "tutee-target");
    consolidatedOk.addCohort("cohort-1", "2026-10-15", { tuteeId: "tutee-target" });
    consolidatedOk.excuses.set("excuse-alias", {
      id: "excuse-alias",
      cohortId: "cohort-1",
      tuteeId: "tutee-1",
      submittedById: "user-tutee-1",
      status: "PENDING_TUTOR",
      isLate: true,
      reason: "Alias late excuse",
      submittedAt: now,
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
      cancelledAt: null,
      version: 1,
    });
    const approved = await reviewTuteeSessionExcuse(
      consolidatedOk.db,
      tutorActor,
      {
        excuseId: "excuse-alias",
        decision: "APPROVE",
        expectedVersion: 1,
        expectedCohortVersion: 1,
      },
      now,
    );
    expect(approved.status).toBe("APPROVED");
  });

  it("#1371: reviewTuteeSessionExcuse returns uniform NOT_FOUND with zero victim locks for nonexistent vs foreign excuseId, blocks TOCTOU transfer, and gates dual-role tuteeExcuseSummary", async () => {
    const now = new Date("2026-10-15T10:00:00+08:00");
    const f = createStatefulExcuseDb();
    f.addCohort("cohort-1", "2026-10-15");
    f.surveys.set("tutee-1", {
      id: "survey-1",
      tuteeId: "tutee-1",
      email: "tutee1@example.test",
    });
    f.pairingTutees.push(
      { pairingId: "pair-1", tuteeId: "tutee-1", termActive: true },
      { pairingId: "pair-1", tuteeId: "co-tutee-9", termActive: true },
    );
    f.excuses.set("excuse-victim", {
      id: "excuse-victim",
      cohortId: "cohort-1",
      tuteeId: "tutee-1",
      submittedById: "user-tutee-1",
      status: "PENDING_TUTOR",
      isLate: true,
      reason: "Victim excuse",
      submittedAt: now,
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
      cancelledAt: null,
      version: 1,
    });

    const foreignTutor = { id: "user-tutor-2", tutorId: "tutor-2" };
    const probeResults: Array<{ code: string; message: string }> = [];
    for (const excuseId of ["excuse-does-not-exist", "excuse-victim"]) {
      f.locks.length = 0;
      let caught: { code?: string; message?: string } | null = null;
      try {
        await reviewTuteeSessionExcuse(
          f.db,
          foreignTutor,
          {
            excuseId,
            decision: "APPROVE",
            expectedVersion: 999, // even stale version must NOT leak CONFLICT!
            expectedCohortVersion: 999,
          },
          now,
        );
      } catch (err) {
        caught = err as { code?: string; message?: string };
      }
      expect(caught).not.toBeNull();
      probeResults.push({
        code: caught!.code ?? "",
        message: caught!.message ?? "",
      });
      // Zero locks of any kind acquired on unauthorized/nonexistent probe!
      expect(f.locks).toEqual([]);
    }
    expect(probeResults[0]).toEqual(probeResults[1]);
    expect(probeResults[0]).toEqual({
      code: "NOT_FOUND",
      message: "Excuse request not found.",
    });

    // TOCTOU: plan transferred to tutor-2 between pre-check and lock acquisition ->
    // uniform NOT_FOUND before acquiring victim profile/survey/tutee locks!
    f.locks.length = 0;
    f.setOnBeforeLockEntry(() => {
      f.planExecutions.set("plan-1", "tutor-2");
    });
    await expect(
      reviewTuteeSessionExcuse(
        f.db,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        {
          excuseId: "excuse-victim",
          decision: "APPROVE",
          expectedVersion: 1,
          expectedCohortVersion: 1,
        },
        now,
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Excuse request not found.",
    });
    expect(
      f.locks.some(
        (l) =>
          l.includes("account-profile:") ||
          l.includes("tutee:") ||
          l.includes("student-survey:"),
      ),
    ).toBe(false);

    // Authorized tutor (now tutor-2 via planExecutions) acquires canonical lock order and succeeds
    f.locks.length = 0;
    const ok = await reviewTuteeSessionExcuse(
      f.db,
      foreignTutor,
      {
        excuseId: "excuse-victim",
        decision: "APPROVE",
        expectedVersion: 1,
        expectedCohortVersion: 1,
      },
      now,
    );
    expect(ok.status).toBe("APPROVED");
    const periodIdx = f.locks.indexOf("advisory:program:period");
    const policyIdx = f.locks.indexOf("advisory:policy:tutor-policy");
    const planningIdx = f.locks.indexOf("advisory:session-planning");
    const coTuteeIdx = f.locks.indexOf("advisory:tutee:co-tutee-9");
    const tuteeIdx = f.locks.indexOf("advisory:tutee:tutee-1");
    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(policyIdx).toBeGreaterThan(periodIdx);
    expect(planningIdx).toBeGreaterThan(policyIdx);
    expect(coTuteeIdx).toBeGreaterThan(planningIdx);
    expect(tuteeIdx).toBeGreaterThan(coTuteeIdx);

    // Dual-role tutor+tutee without tutee-policy acceptance rejected by readTuteeExcuseSummary
    f.users.set("dual-role", {
      id: "dual-role",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: "tutee-1",
      tuteeMember: true,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "dual@example.test",
    });
    await expect(
      readTuteeExcuseSummary(f.db, { id: "dual-role" }, undefined, now),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    // Once tutee-policy is accepted, readTuteeExcuseSummary succeeds
    f.policies.add("dual-role:tutee-policy");
    const summary = await readTuteeExcuseSummary(
      f.db,
      { id: "dual-role" },
      undefined,
      now,
    );
    expect(summary.pastExcusedCount).toBe(1);

    // Departed tutee rejected cleanly with FORBIDDEN
    f.schoolDepartures.set("dual-role", {
      reason: "Left school",
      revision: 1,
      observerRevoked: false,
    });
    await expect(
      readTuteeExcuseSummary(f.db, { id: "dual-role" }, undefined, now),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("#1373: re-submitting a previously cancelled milestone excuse awards 2nd red card, triggers removal, and previews accurately in summary", async () => {
    const f = createStatefulExcuseDb();
    testMocks.syncPunishmentRemoval.mockImplementation(async () => {
      const validReds = f.cards.filter(
        (c) => c.color === "RED" && c.reviewStatus === "VALID",
      ).length;
      return { removed: validReds >= 2 };
    });

    const tuteeActor = { id: "user-tutee-1" };
    const now = new Date("2026-10-01T10:00:00+08:00");
    for (let i = 1; i <= 6; i++) {
      f.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }

    // E1, E2, E3 -> awards card 1 on E3
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-1", reason: "E1", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-2", reason: "E2", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    const e3 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-3", reason: "E3", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(e3.redCardAwarded).toBe(true);
    expect(e3.removedByDiscipline).toBe(false);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(1);

    // E4 -> count 4; cancel E3 -> count stays 3, C1 stays VALID on E3
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-4", reason: "E4", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await cancelTuteeSessionExcuse(f.db, tuteeActor, {
      cohortId: "c-3",
      expectedCohortVersion: f.cohorts.get("c-3")!.version,
      expectedExcuseVersion: e3.version,
    }, now);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(1);

    // E5 (count 4), E6 (count 5)
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-5", reason: "E5", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-6", reason: "E6", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);

    // Summary preview on c-3 MUST predict 2nd red card + removal!
    const summary = await readTuteeExcuseSummary(f.db, tuteeActor, { cohortId: "c-3" }, now);
    expect(summary.pastExcusedCount).toBe(5);
    expect(summary.willAwardRedCard).toBe(true);
    expect(summary.willTriggerRemoval).toBe(true);
    expect(summary.excusesUntilNextRedCard).toBe(1);

    // Re-submit E3 (expectedExcuseVersion: null because CANCELLED excuses are hidden in agenda) -> awards 2nd red card + removal!
    const e3Again = await excuseTuteeSession(
      f.db,
      tuteeActor,
      {
        cohortId: "c-3",
        reason: "E3 re-submitted",
        expectedCohortVersion: f.cohorts.get("c-3")!.version,
        expectedExcuseVersion: null,
      },
      now,
    );
    expect(e3Again.redCardAwarded).toBe(true);
    expect(e3Again.removedByDiscipline).toBe(true);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(2);
  });

  it("#1385: excludes unmaterialized ScheduledProgramRefresh cohorts from count, red-card threshold, and excuse summary", async () => {
    const f = createStatefulExcuseDb();
    const tuteeActor = { id: "user-tutee-1" };
    const now = new Date("2026-10-01T10:00:00+08:00");
    f.addCohort("c-pre-1", "2026-10-10");
    f.addCohort("c-pre-2", "2026-10-11");
    f.addCohort("c-pre-3", "2026-10-12");
    f.addCohort("c-post-refresh", "2026-10-20");

    // Submit 2 pre-refresh excuses and 1 excuse on c-post-refresh BEFORE refresh is scheduled
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-pre-1", reason: "Pre 1", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-pre-2", reason: "Pre 2", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    // Schedule an unmaterialized refresh at 2026-10-15 (refreshSuppressed stays false in DB!)
    f.excuses.set("excuse-post", {
      id: "excuse-post",
      cohortId: "c-post-refresh",
      tuteeId: "tutee-1",
      submittedById: "user-tutee-1",
      status: "EXCUSED",
      isLate: false,
      reason: "Post-refresh",
      submittedAt: now,
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
      cancelledAt: null,
      version: 1,
    });
    f.refreshes.set("term-1", {
      sourceTermId: "term-1",
      state: "SCHEDULED",
      executeAt: new Date("2026-10-15T00:00:00+08:00"),
      version: 1,
      updatedAt: now,
    });

    // Effective count excludes unmaterialized post-refresh cohort (2, not 3)
    expect(
      await countTuteeEffectiveExcusedAbsences(f.tx, ["tutee-1"], { now }),
    ).toBe(2);

    // Summary predicts 3rd pre-refresh excuse crosses milestone 3 (not 4!)
    const summary = await readTuteeExcuseSummary(f.db, tuteeActor, { cohortId: "c-pre-3" }, now);
    expect(summary.pastExcusedCount).toBe(2);
    expect(summary.willAwardRedCard).toBe(true);
    expect(summary.excusesUntilNextRedCard).toBe(1);

    // Submitting 3rd pre-refresh excuse crosses 2 -> 3 and awards 1 red card
    const pre3 = await excuseTuteeSession(
      f.db,
      tuteeActor,
      { cohortId: "c-pre-3", reason: "Pre 3", expectedCohortVersion: 1, expectedExcuseVersion: null },
      now,
    );
    expect(pre3.redCardAwarded).toBe(true);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(1);
  });

  it("#1388: legacy baseline out-of-order cancel + resubmit revokes milestone card and never double-awards; overturned milestone-2 preserves milestone-1", async () => {
    const f = createStatefulExcuseDb();
    const tuteeActor = { id: "user-tutee-1" };
    const now = new Date("2026-10-01T10:00:00+08:00");

    // 3 legacy recorded excused absences (0 cards)
    for (let i = 1; i <= 3; i++) {
      f.sessionTutees.push({
        tuteeId: "tutee-1",
        status: "EXCUSED_ABSENT",
        session: {
          id: `legacy-s-${i}`,
          mergeGroupId: null,
          planningCohortId: null,
          tutorStatus: "HELD",
        },
      });
    }
    for (let i = 4; i <= 8; i++) {
      f.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }

    // E4 (4), E5 (5), E6 (6 -> awards C1@6), E7 (7)
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-4", reason: "E4", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-5", reason: "E5", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    const e6 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-6", reason: "E6", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(e6.redCardAwarded).toBe(true);
    const e7 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-7", reason: "E7", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(e7.redCardAwarded).toBe(false);

    // Cancel E6 (count 6): C1@6 stays VALID
    await cancelTuteeSessionExcuse(f.db, tuteeActor, {
      cohortId: "c-6",
      expectedCohortVersion: f.cohorts.get("c-6")!.version,
      expectedExcuseVersion: e6.version,
    }, now);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(1);

    // Cancel E7 (count 5): C1@6 (awarded at 6 > 5) MUST be system-invalidated!
    await cancelTuteeSessionExcuse(f.db, tuteeActor, {
      cohortId: "c-7",
      expectedCohortVersion: f.cohorts.get("c-7")!.version,
      expectedExcuseVersion: e7.version,
    }, now);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(0);

    // Submit E8 (5 -> 6): awards 1 fresh card -> total 1 VALID card, never 2!
    const e8 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-8", reason: "E8", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(e8.redCardAwarded).toBe(true);
    expect(f.cards.filter((c) => c.reviewStatus === "VALID")).toHaveLength(1);

    // Overturned milestone-2 must NOT revoke milestone-1 when cancelling E6 (6 -> 5)
    const f2 = createStatefulExcuseDb();
    for (let i = 1; i <= 6; i++) {
      f2.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }
    for (let i = 1; i <= 5; i++) {
      await excuseTuteeSession(f2.db, tuteeActor, { cohortId: `c-${i}`, reason: `E${i}`, expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    }
    const e6Two = await excuseTuteeSession(f2.db, tuteeActor, { cohortId: "c-6", reason: "E6", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(f2.cards).toHaveLength(2);
    // Staff overturns C2@6
    f2.cards[1]!.reviewStatus = "INVALID";
    f2.cards[1]!.reviewedById = "admin-1";

    await cancelTuteeSessionExcuse(f2.db, tuteeActor, {
      cohortId: "c-6",
      expectedCohortVersion: f2.cohorts.get("c-6")!.version,
      expectedExcuseVersion: e6Two.version,
    }, now);
    expect(f2.cards[0]!.reviewStatus).toBe("VALID");
    expect(f2.cards[1]!.reviewedById).toBe("admin-1");
  });

  it("#1392: preserves staff-reviewed VALID cards on excuse cancellation and tutor attendance override without double-awarding or stripping lower cards", async () => {
    const f = createStatefulExcuseDb();
    const tuteeActor = { id: "user-tutee-1" };
    const now = new Date("2026-10-01T10:00:00+08:00");
    for (let i = 1; i <= 7; i++) {
      f.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }

    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-1", reason: "E1", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-2", reason: "E2", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    const e3 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-3", reason: "E3", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(f.cards).toHaveLength(1);
    // Staff upholds C1@3
    f.cards[0]!.reviewedById = "admin-reviewer";

    // Cancel E3 (3 -> 2): C1@3 MUST stay VALID with reviewedById intact!
    await cancelTuteeSessionExcuse(f.db, tuteeActor, {
      cohortId: "c-3",
      expectedCohortVersion: f.cohorts.get("c-3")!.version,
      expectedExcuseVersion: e3.version,
    }, now);
    expect(f.cards[0]!.reviewStatus).toBe("VALID");
    expect(f.cards[0]!.reviewedById).toBe("admin-reviewer");

    // Direct tutor attendance override (PRESENT / TUTOR_ABSENT) also preserves C1@3!
    const invalidated = await reconcileExcuseAutoRedCardOnRevocation(f.tx, {
      tuteeId: "tutee-1",
      revokedExcuseId: e3.id,
      reason: "Tutee attended session.",
      now,
      excludeCohortId: "c-3",
    });
    expect(invalidated).toBe(0);
    expect(f.cards[0]!.reviewStatus).toBe("VALID");
    expect(f.cards[0]!.reviewedById).toBe("admin-reviewer");

    // Re-crossing 2 -> 3 via E4 must NOT mint a duplicate card for milestone 3
    const e4 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-4", reason: "E4", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(e4.redCardAwarded).toBe(false);
    expect(f.cards).toHaveLength(1);

    // Now test C1@3 unreviewed + C2@6 staff-upheld -> cancelling E6 (6 -> 5) preserves BOTH C1@3 and C2@6
    const f2 = createStatefulExcuseDb();
    for (let i = 1; i <= 6; i++) {
      f2.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }
    let e6Res!: Awaited<ReturnType<typeof excuseTuteeSession>>;
    for (let i = 1; i <= 6; i++) {
      const res = await excuseTuteeSession(f2.db, tuteeActor, { cohortId: `c-${i}`, reason: `E${i}`, expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
      if (i === 6) e6Res = res;
    }
    expect(f2.cards).toHaveLength(2);
    f2.cards[1]!.reviewedById = "admin-reviewer"; // uphold C2@6, keep C1@3 unreviewed
    await cancelTuteeSessionExcuse(f2.db, tuteeActor, {
      cohortId: "c-6",
      expectedCohortVersion: f2.cohorts.get("c-6")!.version,
      expectedExcuseVersion: e6Res.version,
    }, now);
    expect(f2.cards[0]!.reviewStatus).toBe("VALID");
    expect(f2.cards[1]!.reviewStatus).toBe("VALID");
    expect(f2.cards[1]!.reviewedById).toBe("admin-reviewer");
  });

  it("#1426: preserves historical VALID auto-excuse cards with reviewedById === null and REJECTED StudentAppeal, counts them in staffReviewedValidCards, and still revokes unreviewed cards with PENDING appeals", async () => {
    const f = createStatefulExcuseDb();
    const tuteeActor = { id: "user-tutee-1" };
    const now = new Date("2026-10-01T10:00:00+08:00");
    for (let i = 1; i <= 6; i++) {
      f.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }

    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-1", reason: "E1", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-2", reason: "E2", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    const e3 = await excuseTuteeSession(f.db, tuteeActor, { cohortId: "c-3", reason: "E3", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    expect(f.cards).toHaveLength(1);
    expect(f.cards[0]!.reviewedById).toBeNull();

    // Historical pre-fix DB state: StudentAppeal.state === "REJECTED" while card.reviewedById remained null.
    f.studentAppeals.push({
      id: "appeal-hist-1",
      studentId: "tutee-1",
      cardId: f.cards[0]!.id,
      state: "REJECTED",
    });

    // Cancelling E3 (3 -> 2) MUST NOT invalidate the historical rejected-appeal card.
    await cancelTuteeSessionExcuse(f.db, tuteeActor, {
      cohortId: "c-3",
      expectedCohortVersion: f.cohorts.get("c-3")!.version,
      expectedExcuseVersion: e3.version,
    }, now);
    expect(f.cards[0]!.reviewStatus).toBe("VALID");
    expect(f.cards[0]!.reviewedById).toBeNull();

    // Tutor recording PRESENT attendance override also MUST NOT invalidate it.
    const invalidated = await reconcileExcuseAutoRedCardOnRevocation(f.tx, {
      tuteeId: "tutee-1",
      revokedExcuseId: e3.id,
      reason: "Tutee attended session.",
      now,
      excludeCohortId: "c-3",
    });
    expect(invalidated).toBe(0);
    expect(f.cards[0]!.reviewStatus).toBe("VALID");

    // Milestone slot accounting with threshold raised 3 -> 5:
    // C1@3 (unreviewed, no appeal) + C2@6 (historical reviewedById === null + REJECTED appeal).
    // Because C2@6 is off-grid (6 % 5 !== 0) and counted in staffReviewedValidCards,
    // cancelling E6 (6 -> 5) invalidates unreviewed C1@3 while preserving C2@6.
    const f2 = createStatefulExcuseDb();
    for (let i = 1; i <= 6; i++) {
      f2.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }
    let e6Res!: Awaited<ReturnType<typeof excuseTuteeSession>>;
    for (let i = 1; i <= 6; i++) {
      const res = await excuseTuteeSession(f2.db, tuteeActor, { cohortId: `c-${i}`, reason: `E${i}`, expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
      if (i === 6) e6Res = res;
    }
    expect(f2.cards).toHaveLength(2);
    f2.studentAppeals.push({
      id: "appeal-hist-2",
      studentId: "tutee-1",
      cardId: f2.cards[1]!.id,
      state: "REJECTED",
    });
    f2.setThreshold(5);

    await cancelTuteeSessionExcuse(f2.db, tuteeActor, {
      cohortId: "c-6",
      expectedCohortVersion: f2.cohorts.get("c-6")!.version,
      expectedExcuseVersion: e6Res.version,
    }, now);
    expect(f2.cards[0]!.reviewStatus).toBe("INVALID");
    expect(f2.cards[1]!.reviewStatus).toBe("VALID");
    expect(f2.cards[1]!.reviewedById).toBeNull();

    // A merely PENDING (unreviewed) appeal MUST NOT block normal auto-revocation on cancel.
    const f3 = createStatefulExcuseDb();
    for (let i = 1; i <= 3; i++) {
      f3.addCohort(`c-${i}`, `2026-10-${String(10 + i).padStart(2, "0")}`);
    }
    await excuseTuteeSession(f3.db, tuteeActor, { cohortId: "c-1", reason: "E1", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    await excuseTuteeSession(f3.db, tuteeActor, { cohortId: "c-2", reason: "E2", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    const e3Pending = await excuseTuteeSession(f3.db, tuteeActor, { cohortId: "c-3", reason: "E3", expectedCohortVersion: 1, expectedExcuseVersion: null }, now);
    f3.studentAppeals.push({
      id: "appeal-pending-1",
      studentId: "tutee-1",
      cardId: f3.cards[0]!.id,
      state: "PENDING",
    });

    await cancelTuteeSessionExcuse(f3.db, tuteeActor, {
      cohortId: "c-3",
      expectedCohortVersion: f3.cohorts.get("c-3")!.version,
      expectedExcuseVersion: e3Pending.version,
    }, now);
    expect(f3.cards[0]!.reviewStatus).toBe("INVALID");
  });

  it("#1393: enforces strict CAS versions on excuseTuteeSession, cancelTuteeSessionExcuse, and reviewTuteeSessionExcuse", async () => {
    const f = createStatefulExcuseDb();
    const tuteeActor = { id: "user-tutee-1" };
    const tutorActor = { id: "user-tutor-1", tutorId: "tutor-1" };
    const earlyNow = new Date("2026-10-10T10:00:00+08:00");
    const lateNow = new Date("2026-10-15T10:00:00+08:00");
    f.addCohort("c-1", "2026-10-15", { version: 3 });

    // Stale cohort version on create -> CONFLICT
    await expect(
      excuseTuteeSession(
        f.db,
        tuteeActor,
        { cohortId: "c-1", reason: "Sick", expectedCohortVersion: 2, expectedExcuseVersion: null },
        lateNow,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });

    // Fresh create succeeds (late -> PENDING_TUTOR, cohort version 3 -> 4, excuse version 1)
    const created = await excuseTuteeSession(
      f.db,
      tuteeActor,
      { cohortId: "c-1", reason: "Late sick", expectedCohortVersion: 3, expectedExcuseVersion: null },
      lateNow,
    );
    expect(created.status).toBe("PENDING_TUTOR");
    expect(created.version).toBe(1);
    expect(f.cohorts.get("c-1")!.version).toBe(4);

    // Passing expectedExcuseVersion: null when an active excuse now exists -> CONFLICT
    await expect(
      excuseTuteeSession(
        f.db,
        tuteeActor,
        { cohortId: "c-1", reason: "Overwrite", expectedCohortVersion: 4, expectedExcuseVersion: null },
        lateNow,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Edit with stale excuse version -> CONFLICT
    await expect(
      excuseTuteeSession(
        f.db,
        tuteeActor,
        { cohortId: "c-1", reason: "Edit", expectedCohortVersion: 4, expectedExcuseVersion: 99 },
        lateNow,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Edit with exact versions succeeds (cohort 4 -> 5, excuse 1 -> 2)
    const edited = await excuseTuteeSession(
      f.db,
      tuteeActor,
      { cohortId: "c-1", reason: "Updated reason", expectedCohortVersion: 4, expectedExcuseVersion: 1 },
      lateNow,
    );
    expect(edited.version).toBe(2);
    expect(f.cohorts.get("c-1")!.version).toBe(5);

    // Tutor review with stale excuse version OR stale cohort version -> CONFLICT
    await expect(
      reviewTuteeSessionExcuse(
        f.db,
        tutorActor,
        { excuseId: created.id, decision: "APPROVE", expectedVersion: 1, expectedCohortVersion: 5 },
        lateNow,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });
    await expect(
      reviewTuteeSessionExcuse(
        f.db,
        tutorActor,
        { excuseId: created.id, decision: "APPROVE", expectedVersion: 2, expectedCohortVersion: 4 },
        lateNow,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });

    // Tutor approves with exact versions (cohort 5 -> 6, excuse 2 -> 3)
    const reviewed = await reviewTuteeSessionExcuse(
      f.db,
      tutorActor,
      { excuseId: created.id, decision: "APPROVE", expectedVersion: 2, expectedCohortVersion: 5 },
      lateNow,
    );
    expect(reviewed.status).toBe("APPROVED");
    expect(reviewed.version).toBe(3);
    expect(f.cohorts.get("c-1")!.version).toBe(6);

    // Tutee cancel with stale versions (before tutor review) -> CONFLICT (never silent ok:true)
    await expect(
      cancelTuteeSessionExcuse(
        f.db,
        tuteeActor,
        { cohortId: "c-1", expectedCohortVersion: 5, expectedExcuseVersion: 2 },
        earlyNow,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });

    // Cancel with exact versions succeeds (cohort 6 -> 7, excuse 3 -> 4)
    await expect(
      cancelTuteeSessionExcuse(
        f.db,
        tuteeActor,
        { cohortId: "c-1", expectedCohortVersion: 6, expectedExcuseVersion: 3 },
        earlyNow,
      ),
    ).resolves.toEqual({ ok: true });

    // Replaying cancel with already-cancelled version -> CONFLICT (NOT silent ok:true!)
    await expect(
      cancelTuteeSessionExcuse(
        f.db,
        tuteeActor,
        { cohortId: "c-1", expectedCohortVersion: 7, expectedExcuseVersion: 4 },
        earlyNow,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The session changed. Reload before continuing.",
    });
  });

  it("#1458: excuseTuteeSession and cancelTuteeSessionExcuse return uniform NOT_FOUND with zero locks for nonexistent vs foreign cohorts and block TOCTOU participant removal", async () => {
    const now = new Date("2026-10-10T10:00:00+08:00");
    const f = createStatefulExcuseDb();

    // Seed an unrelated active tutee with accepted tutee-policy who is NOT on victim cohorts.
    f.users.set("user-tutee-foreign", {
      id: "user-tutee-foreign",
      role: "STUDENT",
      tutorId: null,
      studentId: "tutee-foreign",
      tuteeMember: true,
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "foreign@example.test",
    });
    f.tutees.set("tutee-foreign", {
      id: "tutee-foreign",
      status: "ACTIVE",
      englishName: "Foreign Learner",
    });
    f.policies.add("user-tutee-foreign:tutee-policy");

    f.addCohort("cohort-active", "2026-10-15", { version: 3 });
    f.addCohort("cohort-cancelled", "2026-10-16", {
      cohortStatus: "CANCELLED",
      participantStatus: "CANCELLED",
      version: 2,
    });
    f.addCohort("cohort-suppressed", "2026-10-17", { version: 1 });
    f.cohorts.get("cohort-suppressed")!.refreshSuppressed = true;
    f.addCohort("cohort-recorded", "2026-10-18", { version: 1 });
    f.sessionTutees.push({
      tuteeId: "tutee-1",
      status: "PRESENT",
      session: {
        id: "sess-rec-1",
        mergeGroupId: null,
        planningCohortId: "cohort-recorded",
        tutorStatus: "PRESENT",
      },
    });
    f.excuses.set("excuse-active", {
      id: "excuse-active",
      cohortId: "cohort-active",
      tuteeId: "tutee-1",
      submittedById: "user-tutee-1",
      status: "EXCUSED",
      isLate: false,
      reason: "Existing excuse",
      submittedAt: now,
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
      cancelledAt: null,
      version: 2,
    });

    const foreignTutee = { id: "user-tutee-foreign" };
    const captureError = async (fn: () => Promise<unknown>) => {
      f.locks.length = 0;
      try {
        await fn();
      } catch (err) {
        const trpc = err as { code?: string; message?: string };
        return {
          code: trpc.code ?? "",
          message: trpc.message ?? "",
          locks: [...f.locks],
        };
      }
      throw new Error("Expected probe to reject");
    };

    const cohortProbes = [
      "cohort-does-not-exist",
      "cohort-active",
      "cohort-cancelled",
      "cohort-suppressed",
      "cohort-recorded",
    ];

    const excuseResults = [];
    for (const cohortId of cohortProbes) {
      excuseResults.push(
        await captureError(() =>
          excuseTuteeSession(
            f.db,
            foreignTutee,
            {
              cohortId,
              reason: "Probe",
              expectedCohortVersion: 999,
              expectedExcuseVersion: null,
            },
            now,
          ),
        ),
      );
    }
    for (const res of excuseResults) {
      expect(res).toEqual({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
        locks: [],
      });
    }

    const cancelResults = [];
    for (const cohortId of cohortProbes) {
      cancelResults.push(
        await captureError(() =>
          cancelTuteeSessionExcuse(
            f.db,
            foreignTutee,
            {
              cohortId,
              expectedCohortVersion: 999,
              expectedExcuseVersion: 999,
            },
            now,
          ),
        ),
      );
    }
    for (const res of cancelResults) {
      expect(res).toEqual({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
        locks: [],
      });
    }

    // TOCTOU: participant unscheduled between pre-lock gate and lock acquisition ->
    // uniform NOT_FOUND BEFORE acquiring profile/survey/tutee locks!
    f.locks.length = 0;
    f.setOnBeforeLockEntry(() => {
      f.participants.get("part-cohort-active-tutee-1")!.status = "CANCELLED";
    });
    await expect(
      excuseTuteeSession(
        f.db,
        { id: "user-tutee-1" },
        {
          cohortId: "cohort-active",
          reason: "Race",
          expectedCohortVersion: 3,
          expectedExcuseVersion: 2,
        },
        now,
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Scheduled session not found.",
    });
    expect(
      f.locks.some(
        (l) =>
          l.includes("account-profile:") ||
          l.includes("tutee:") ||
          l.includes("student-survey:"),
      ),
    ).toBe(false);

    // Same TOCTOU protection for cancelTuteeSessionExcuse
    f.participants.get("part-cohort-active-tutee-1")!.status = "SCHEDULED";
    f.locks.length = 0;
    f.setOnBeforeLockEntry(() => {
      f.participants.get("part-cohort-active-tutee-1")!.status = "CANCELLED";
    });
    await expect(
      cancelTuteeSessionExcuse(
        f.db,
        { id: "user-tutee-1" },
        {
          cohortId: "cohort-active",
          expectedCohortVersion: 3,
          expectedExcuseVersion: 2,
        },
        now,
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Scheduled session not found.",
    });
    expect(
      f.locks.some(
        (l) =>
          l.includes("account-profile:") ||
          l.includes("tutee:") ||
          l.includes("student-survey:"),
      ),
    ).toBe(false);
  });
});
