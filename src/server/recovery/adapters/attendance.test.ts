import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../../../generated/prisma";
import type * as PunishmentRestorationModule from "~/server/discipline/punishment-restoration";
import type { TransactionDb } from "~/server/transactions";
import type { CheckpointContext } from "../checkpoint-contract";
import type * as SharedModule from "./shared";

const {
  getFeaturesMock,
  getProgramTimingSettingsMock,
  countTuteeEffectiveExcusedAbsencesMock,
  canReinstatePunishmentRemovalMock,
  inspectRecoveryAssignmentEligibilityMock,
  recoveryAssignmentSnapshotMock,
  participantIdentityMock,
  executionParticipantIdMock,
  executionSourceIdsMock,
} = vi.hoisted(() => ({
  getFeaturesMock: vi.fn(async () => ({
    DISCIPLINE: true,
    CREW: true,
    SERVICE_HOURS: true,
  })),
  getProgramTimingSettingsMock: vi.fn(async () => ({
    tuteeSessionExcuseCutoffDays: 1,
    tuteeSessionExcuseCutoffTimeEnabled: true,
    tuteeSessionExcuseCutoffMinutes: 1320,
    meetingExcuseCutoffMinutes: 30,
    sessionResponseWindowHours: 24,
    cardAppealWindowSchoolDays: 5,
    subjectDropCooldownDays: 7,
    optOutCooldownDays: 7,
    signupVerificationWindowDays: 7,
    tuteeExcusedAbsencesPerRedCard: 3,
    version: 1,
  })),
  countTuteeEffectiveExcusedAbsencesMock: vi.fn(async () => 2),
  canReinstatePunishmentRemovalMock: vi.fn(async () => true),
  inspectRecoveryAssignmentEligibilityMock: vi.fn(
    async (_tx: unknown, params: { disciplineAfterCorrection?: unknown }) => ({
      blockers: [] as string[],
      evidence: {
        pairingId: "pairing-1",
        disciplineAfterCorrection: params.disciplineAfterCorrection,
      },
    }),
  ),
  recoveryAssignmentSnapshotMock: vi.fn(async () => ({
    scheduleHash: "sched-1",
    enrollmentHash: "enroll-1",
  })),
  participantIdentityMock: vi.fn(async (_tx: unknown, kind: string, id: string) => ({
    binding: { kind, id },
    ownerIds: [],
  })),
  executionParticipantIdMock: vi.fn(
    async (_tx: unknown, _kind: string, id: string) => id,
  ),
  executionSourceIdsMock: vi.fn(
    async (_tx: unknown, _kind: string, id: string) => [id],
  ),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: getFeaturesMock,
}));

vi.mock("~/server/program/timing-settings-reader", () => ({
  getProgramTimingSettings: getProgramTimingSettingsMock,
}));

vi.mock("~/server/session-planning/tutee-excuse", () => ({
  countTuteeEffectiveExcusedAbsences: countTuteeEffectiveExcusedAbsencesMock,
  maybeAwardExcuseRedCard: vi.fn(),
  reconcileExcuseAutoRedCardOnRevocation: vi.fn(),
}));

vi.mock("~/server/discipline/punishment-restoration", async () => {
  const actual = await vi.importActual<typeof PunishmentRestorationModule>(
    "~/server/discipline/punishment-restoration",
  );
  return {
    ...actual,
    canReinstatePunishmentRemoval: canReinstatePunishmentRemovalMock,
  };
});

vi.mock("./assignment-eligibility", () => ({
  inspectRecoveryAssignmentEligibility: inspectRecoveryAssignmentEligibilityMock,
  recoveryAssignmentSnapshot: recoveryAssignmentSnapshotMock,
}));

vi.mock("./assignment-snapshot", () => ({
  recoveryAssignmentSnapshot: recoveryAssignmentSnapshotMock,
}));

vi.mock("./shared", async () => {
  const actual = await vi.importActual<typeof SharedModule>("./shared");
  return {
    ...actual,
    participantIdentity: participantIdentityMock,
  };
});

vi.mock("~/server/participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    executionParticipantId: executionParticipantIdMock,
    executionSourceIds: executionSourceIdsMock,
  };
});

import { attendanceCheckpointAdapter } from "./attendance";

const baseDate = new Date("2026-10-10T00:00:00.000Z");
const updatedAt = new Date("2026-10-10T10:00:00.000Z");

type CardRow = {
  id: string;
  tuteeId: string;
  color: "YELLOW" | "RED";
  source: "TUTOR" | "AUTO";
  reviewStatus: "PENDING" | "VALID" | "INVALID";
  sessionId: string | null;
  excuseId: string | null;
  reviewedById: string | null;
  createdAt: Date;
};

function makeAdapterTx(config: {
  planningCohortId: string | null;
  tutorStatus: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
  tuteeStatus: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
  absenceReason?: string | null;
  tuteeAccountStatus?: "ACTIVE" | "INACTIVE";
  cards: CardRow[];
  cohortExcuses?: Array<{ id: string; tuteeId: string; status: string }>;
  rejectedAppealCardIds?: string[];
  withPunishmentRemoval?: boolean;
}) {
  const sessionRow = {
    id: "sess-1",
    tutorId: "tutor-1",
    pairingId: "pairing-1",
    mergeGroupId: null,
    timeSlotId: null,
    planningCohortId: config.planningCohortId,
    schoolYear: "26-27",
    quarter: "Q1",
    date: baseDate,
    startMin: 900,
    endMin: 960,
    tutorStatus: config.tutorStatus,
    tutorAbsentReason: config.tutorStatus === "TUTOR_ABSENT" ? "Sick" : null,
    comments: "Session note",
    online: false,
    actualRoomId: "room-1",
    ratingPreparedness: config.tuteeStatus === "PRESENT" ? 5 : null,
    ratingParticipation: config.tuteeStatus === "PRESENT" ? 5 : null,
    ratingUnderstanding: config.tuteeStatus === "PRESENT" ? 5 : null,
    ratingBehavior: config.tuteeStatus === "PRESENT" ? 5 : null,
    ratingProgress: config.tuteeStatus === "PRESENT" ? 5 : null,
    updatedAt,
    tutees: [
      {
        tuteeId: "tutee-1",
        status: config.tuteeStatus,
        absenceReason:
          config.tuteeStatus === "EXCUSED_ABSENT"
            ? (config.absenceReason ?? "Sick")
            : null,
      },
    ],
    cards: config.cards.filter((card) => card.sessionId === "sess-1"),
    flags: [],
  };

  const removals = config.withPunishmentRemoval
    ? [
        {
          id: "removal-1",
          tuteeId: "tutee-1",
          kind: "PUNISHMENT",
          state: "APPROVED",
          resolvedAt: new Date("2026-10-10T11:00:00.000Z"),
          pairingSnapshot: {
            version: 1,
            status: "ACTIVE",
            pairingIds: ["pairing-1"],
          },
        },
      ]
    : [];

  const tx = {
    session: {
      findUnique: vi.fn(async () => sessionRow),
      findUniqueOrThrow: vi.fn(async () => sessionRow),
      findMany: vi.fn(async () => [sessionRow]),
    },
    tutee: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "tutee-1",
        status: config.tuteeAccountStatus ?? (config.withPunishmentRemoval ? "INACTIVE" : "ACTIVE"),
        updatedAt,
      })),
    },
    pairingTutee: {
      findMany: vi.fn(async () =>
        config.withPunishmentRemoval ? [] : [{ pairingId: "pairing-1", tuteeId: "tutee-1" }],
      ),
    },
    tuteeRemovalRequest: {
      findMany: vi.fn(async () => removals),
    },
    disciplinaryCard: {
      findMany: vi.fn(async () => config.cards),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => null),
    },
    pairing: {
      findMany: vi.fn(async () => [
        {
          id: "pairing-1",
          groupId: null,
          tutorId: "tutor-1",
          termId: "term-1",
          term: { id: "term-1", active: true },
        },
      ]),
    },
    serviceHourAdjustment: {
      findMany: vi.fn(async () => []),
    },
    sessionTuteeExcuse: {
      findMany: vi.fn(async () => config.cohortExcuses ?? []),
    },
    studentAppeal: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { cardId?: { in?: string[] }; state?: string };
        }) => {
          if (where?.state && where.state !== "REJECTED") return [];
          const ids = config.rejectedAppealCardIds ?? [];
          return ids
            .filter((cardId) => !where?.cardId?.in || where.cardId.in.includes(cardId))
            .map((cardId) => ({ cardId }));
        },
      ),
    },
  };

  return tx as unknown as TransactionDb;
}

const emptyContext: CheckpointContext = {
  actionId: "action-1",
  captureTransactionId: "1001",
  scope: [],
  events: [],
  changes: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  getFeaturesMock.mockResolvedValue({
    DISCIPLINE: true,
    CREW: true,
    SERVICE_HOURS: true,
  });
  countTuteeEffectiveExcusedAbsencesMock.mockResolvedValue(2);
  canReinstatePunishmentRemovalMock.mockResolvedValue(true);
  recoveryAssignmentSnapshotMock.mockResolvedValue({
    scheduleHash: "sched-1",
    enrollmentHash: "enroll-1",
  });
  inspectRecoveryAssignmentEligibilityMock.mockImplementation(
    async (_tx: unknown, params: { disciplineAfterCorrection?: unknown }) => ({
      blockers: [],
      evidence: {
        pairingId: "pairing-1",
        disciplineAfterCorrection: params.disciplineAfterCorrection,
      },
    }),
  );
});

describe("attendanceCheckpointAdapter excuse auto-red-card projection & scope (#1362)", () => {
  it("projects excuse-linked RED card invalidation when restoring EXCUSED_ABSENT -> PRESENT and evaluates punishment restoration eligibility", async () => {
    // Capture BEFORE correction (session was PRESENT, 1 prior manual RED card, ACTIVE)
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      cards: [
        {
          id: "card-manual-1",
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: null,
          reviewedById: "admin-1",
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    // Current state AFTER correction: session is EXCUSED_ABSENT, excuse-3 awarded 2nd RED card, tutee removed
    const inspectTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      withPunishmentRemoval: true,
      cards: [
        {
          id: "card-manual-1",
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: null,
          reviewedById: "admin-1",
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          id: "card-excuse-3",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: "excuse-3",
          reviewedById: null,
          createdAt: new Date("2026-10-10T10:30:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });

    // Simulate schedule change on pairing-1 so restoration eligibility MUST detect it
    inspectRecoveryAssignmentEligibilityMock.mockResolvedValueOnce({
      blockers: ["Schedule changed on pairing-1"],
      evidence: {
        pairingId: "pairing-1",
        disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
      },
    });

    const result = await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );

    expect(countTuteeEffectiveExcusedAbsencesMock).toHaveBeenCalledWith(
      inspectTx,
      ["tutee-1"],
      { excludeCohortId: "cohort-3" },
    );
    // Because card-excuse-3 is projected INVALID, validRed drops from 2 -> 1 (restores = true)
    // and inspectRecoveryAssignmentEligibility runs with validRed: 1!
    expect(inspectRecoveryAssignmentEligibilityMock).toHaveBeenCalledWith(
      inspectTx,
      expect.objectContaining({
        pairingId: "pairing-1",
        tuteeId: "tutee-1",
        disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
      }),
    );
    expect(result.blockers).toContain("Schedule changed on pairing-1");
  });

  it("projects net-zero RED card swap when restoring EXCUSED_ABSENT -> UNEXCUSED_ABSENT on 3rd excuse", async () => {
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "UNEXCUSED_ABSENT",
      cards: [],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "REJECTED" }],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    // Current state: EXCUSED_ABSENT with 1 excuse RED card (no manual cards) + hypothetical removal check
    const inspectTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      withPunishmentRemoval: true,
      cards: [
        {
          id: "card-excuse-3",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: "excuse-3",
          reviewedById: null,
          createdAt: new Date("2026-10-10T10:30:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "REJECTED" }],
    });

    await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );

    // 1 valid excuse card invalidated (-1) + 1 session unexcused card created (+1) = validRed: 1 (< 2 -> restores!)
    expect(inspectRecoveryAssignmentEligibilityMock).toHaveBeenCalledWith(
      inspectTx,
      expect.objectContaining({
        disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
      }),
    );
  });

  it("projects added excuse RED card when restoring PRESENT -> EXCUSED_ABSENT crosses the threshold", async () => {
    // Capture BEFORE correction (session was EXCUSED_ABSENT)
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      cards: [
        {
          id: "card-manual-1",
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: null,
          reviewedById: "admin-1",
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          id: "card-excuse-3",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: "excuse-3",
          reviewedById: null,
          createdAt: new Date("2026-10-09T00:00:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );
    // capture scope tracks the cohort's excuse-linked AUTO card
    expect(captured.scope).toContainEqual({
      entity: "DisciplinaryCard",
      recordId: "card-excuse-3",
    });

    // Current state AFTER correction to PRESENT: card-excuse-3 was system-invalidated (reviewedById: null)
    const inspectTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      withPunishmentRemoval: true,
      cards: [
        {
          id: "card-manual-1",
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: null,
          reviewedById: "admin-1",
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          id: "card-excuse-3",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "INVALID",
          sessionId: null,
          excuseId: "excuse-3",
          reviewedById: null,
          createdAt: new Date("2026-10-09T00:00:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });

    await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );

    // Restoring EXCUSED_ABSENT crosses 2 -> 3 => addedRed = 1 => validRed = 2 (removalPending = true, restores = false)
    // So inspectRecoveryAssignmentEligibility must NOT be called!
    expect(inspectRecoveryAssignmentEligibilityMock).not.toHaveBeenCalled();
  });

  it("uses excludeBlockKey for non-cohort EXCUSED_ABSENT blocks when projecting excuse card invalidation", async () => {
    const captureTx = makeAdapterTx({
      planningCohortId: null,
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      cards: [],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    const inspectTx = makeAdapterTx({
      planningCohortId: null,
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      withPunishmentRemoval: true,
      cards: [
        {
          id: "card-manual-1",
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: null,
          reviewedById: "admin-1",
          createdAt: new Date("2026-10-01T00:00:00Z"),
        },
        {
          id: "card-other-excuse",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: "excuse-other-cohort",
          reviewedById: null,
          createdAt: new Date("2026-10-08T00:00:00Z"),
        },
      ],
    });

    await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );

    expect(countTuteeEffectiveExcusedAbsencesMock).toHaveBeenCalledWith(
      inspectTx,
      ["tutee-1"],
      { excludeBlockKey: "block:sess-1" },
    );
    expect(inspectRecoveryAssignmentEligibilityMock).toHaveBeenCalledWith(
      inspectTx,
      expect.objectContaining({
        disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
      }),
    );
  });

  it("accepts causal-event excuse auto-card changes but blocks later independent manual reviews of this cohort's excuse auto card", async () => {
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      cards: [],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    const inspectTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      cards: [
        {
          id: "card-excuse-3",
          tuteeId: "tutee-1",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          sessionId: null,
          excuseId: "excuse-3",
          reviewedById: null,
          createdAt: new Date("2026-10-10T10:30:00Z"),
        },
      ],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });

    // Causal event created card-excuse-3 -> supported (zero blockers)
    const causalRes = await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      {
        ...emptyContext,
        changes: [
          {
            id: "chg-1",
            eventId: "ev-1",
            entity: "Session",
            operation: "UPDATE",
            recordKey: { id: "sess-1" },
            before: { updatedAt: updatedAt.toISOString() },
            after: { updatedAt: new Date("2026-10-10T10:30:00Z").toISOString() },
            changedFields: ["updatedAt"],
          },
          {
            id: "chg-2",
            eventId: "ev-1",
            entity: "DisciplinaryCard",
            operation: "INSERT",
            recordKey: { id: "card-excuse-3" },
            before: null,
            after: {
              id: "card-excuse-3",
              tuteeId: "tutee-1",
              source: "AUTO",
              sessionId: null,
              excuseId: "excuse-3",
              reviewStatus: "VALID",
            },
            changedFields: null,
          },
        ],
      },
    );
    expect(causalRes.blockers).toEqual([]);

    // Later independent manual review of this cohort's own excuse auto card -> blocked!
    const independentReviewRes = await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      {
        ...emptyContext,
        changes: [
          {
            id: "chg-3",
            eventId: "ev-1",
            entity: "Session",
            operation: "UPDATE",
            recordKey: { id: "sess-1" },
            before: { updatedAt: updatedAt.toISOString() },
            after: { updatedAt: new Date("2026-10-10T10:30:00Z").toISOString() },
            changedFields: ["updatedAt"],
          },
          {
            id: "chg-4",
            eventId: "ev-later-appeal",
            entity: "DisciplinaryCard",
            operation: "UPDATE",
            recordKey: { id: "card-excuse-3" },
            before: {
              id: "card-excuse-3",
              tuteeId: "tutee-1",
              source: "AUTO",
              sessionId: null,
              excuseId: "excuse-3",
              reviewStatus: "VALID",
            },
            after: {
              id: "card-excuse-3",
              tuteeId: "tutee-1",
              source: "AUTO",
              sessionId: null,
              excuseId: "excuse-3",
              reviewStatus: "INVALID",
            },
            changedFields: ["reviewStatus", "reviewNote", "reviewedById", "reviewedAt"],
          },
        ],
      },
    );
    expect(independentReviewRes.blockers).toContain(
      "Independent attendance, patrol, card or membership decisions require their own correction.",
    );

    // Independent review of a DIFFERENT cohort's excuse auto card remains allowed
    const otherCohortCardRes = await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      {
        ...emptyContext,
        changes: [
          {
            id: "chg-5",
            eventId: "ev-1",
            entity: "Session",
            operation: "UPDATE",
            recordKey: { id: "sess-1" },
            before: { updatedAt: updatedAt.toISOString() },
            after: { updatedAt: new Date("2026-10-10T10:30:00Z").toISOString() },
            changedFields: ["updatedAt"],
          },
          {
            id: "chg-6",
            eventId: "ev-other-cohort",
            entity: "DisciplinaryCard",
            operation: "UPDATE",
            recordKey: { id: "card-other-excuse" },
            before: {
              id: "card-other-excuse",
              tuteeId: "tutee-1",
              source: "AUTO",
              sessionId: null,
              excuseId: "excuse-99",
              reviewStatus: "VALID",
            },
            after: {
              id: "card-other-excuse",
              tuteeId: "tutee-1",
              source: "AUTO",
              sessionId: null,
              excuseId: "excuse-99",
              reviewStatus: "INVALID",
            },
            changedFields: ["reviewStatus", "reviewNote", "reviewedById", "reviewedAt"],
          },
        ],
      },
    );
    expect(otherCohortCardRes.blockers).toEqual([]);
  });

  it("#1426 does not project invalidation for historical reviewedById === null auto-excuse RED cards with a REJECTED StudentAppeal", async () => {
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      cards: [],
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    const cards: CardRow[] = [
      {
        id: "card-manual-1",
        tuteeId: "tutee-1",
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        sessionId: null,
        excuseId: null,
        reviewedById: "admin-1",
        createdAt: new Date("2026-10-01T00:00:00Z"),
      },
      {
        id: "card-excuse-3",
        tuteeId: "tutee-1",
        color: "RED",
        source: "AUTO",
        reviewStatus: "VALID",
        sessionId: null,
        excuseId: "excuse-3",
        reviewedById: null,
        createdAt: new Date("2026-10-09T00:00:00Z"),
      },
    ];

    // Historical pre-#1426 row: reviewedById === null, but StudentAppeal.state === "REJECTED".
    // inspect MUST keep validRed = 2 (removalPending = true -> no restoration check), matching apply.
    const protectedTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      withPunishmentRemoval: true,
      cards,
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
      rejectedAppealCardIds: ["card-excuse-3"],
    });
    await attendanceCheckpointAdapter.inspect(
      protectedTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );
    expect(inspectRecoveryAssignmentEligibilityMock).not.toHaveBeenCalled();

    // Without a rejected appeal, the unreviewed auto-excuse RED card IS projected as invalidated (validRed: 1).
    const revocableTx = makeAdapterTx({
      planningCohortId: "cohort-3",
      tutorStatus: "PRESENT",
      tuteeStatus: "EXCUSED_ABSENT",
      withPunishmentRemoval: true,
      cards,
      cohortExcuses: [{ id: "excuse-3", tuteeId: "tutee-1", status: "EXCUSED" }],
      rejectedAppealCardIds: [],
    });
    await attendanceCheckpointAdapter.inspect(
      revocableTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      emptyContext,
    );
    expect(inspectRecoveryAssignmentEligibilityMock).toHaveBeenCalledWith(
      revocableTx,
      expect.objectContaining({
        disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
      }),
    );
  });

  it("ignores unrelated Session/SessionTutee/SessionFlag/SessionPlan writes and legacy ApprovalRequest rows while preserving genuine blockers (Bug 2)", async () => {
    const captureTx = makeAdapterTx({
      planningCohortId: "cohort-1",
      tutorStatus: "PRESENT",
      tuteeStatus: "PRESENT",
      cards: [],
    });
    const captured = await attendanceCheckpointAdapter.capture(
      captureTx,
      "sess-1",
    );

    const inspectTx = {
      ...makeAdapterTx({
        planningCohortId: "cohort-1",
        tutorStatus: "PRESENT",
        tuteeStatus: "PRESENT",
        cards: [],
      }),
      sessionPlanCohort: {
        findUnique: vi.fn(async () => ({ planId: "plan-1" })),
      },
    } as unknown as TransactionDb;

    const unrelatedContext: CheckpointContext = {
      actionId: "action-1",
      captureTransactionId: "1001",
      scope: [],
      events: [],
      changes: [
        {
          id: "c1",
          eventId: "ev-other-session",
          entity: "Session",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "sess-other" },
          before: null,
          after: {
            id: "sess-other",
            tutorId: "tutor-1",
            pairingId: "pairing-other",
            mergeGroupId: null,
            planningCohortId: "cohort-other",
          },
        },
        {
          id: "c2",
          eventId: "ev-other-session",
          entity: "SessionTutee",
          operation: "INSERT",
          changedFields: null,
          recordKey: { sessionId: "sess-other", tuteeId: "tutee-other" },
          before: null,
          after: { sessionId: "sess-other", tuteeId: "tutee-other" },
        },
        {
          id: "c3",
          eventId: "ev-other-session",
          entity: "SessionFlag",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "flag-other" },
          before: null,
          after: { id: "flag-other", sessionId: "sess-other" },
        },
        {
          id: "c4",
          eventId: "ev-other-plan",
          entity: "SessionPlan",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "plan-other" },
          before: null,
          after: { id: "plan-other", tutorId: "tutor-1" },
        },
        {
          id: "c5",
          eventId: "ev-other-plan",
          entity: "SessionPlanCohort",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "cohort-other" },
          before: null,
          after: { id: "cohort-other", planId: "plan-other" },
        },
        {
          id: "c6",
          eventId: "ev-other-plan",
          entity: "SessionPlanAssignment",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "assign-other" },
          before: null,
          after: {
            id: "assign-other",
            planId: "plan-other",
            cohortId: "cohort-other",
            pairingId: "pairing-other",
          },
        },
        {
          id: "c7",
          eventId: "ev-other-plan",
          entity: "SessionPlanParticipant",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "part-other" },
          before: null,
          after: {
            id: "part-other",
            planId: "plan-other",
            cohortId: "cohort-other",
            tuteeId: "tutee-other",
          },
        },
        {
          id: "c7b",
          eventId: "ev-other-plan",
          entity: "SessionPlanningRequest",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "req-other" },
          before: null,
          after: {
            id: "req-other",
            planId: "plan-other",
            cohortId: "cohort-other",
          },
        },
        {
          id: "c8",
          eventId: "ev-approval",
          entity: "ApprovalRequest",
          operation: "INSERT",
          changedFields: null,
          recordKey: { id: "approval-1" },
          before: null,
          after: { id: "approval-1", state: "PENDING" },
        },
      ],
    };

    const unrelatedResult = await attendanceCheckpointAdapter.inspect(
      inspectTx,
      "sess-1",
      captured.snapshot as Prisma.JsonValue,
      unrelatedContext,
    );
    expect(unrelatedResult.blockers).toEqual([]);
    expect(unrelatedResult.compensatedEventIds).toEqual([]);

    // Negative controls: changes to THIS block's cohort/session or Tutor status MUST still block.
    for (const blockingChange of [
      {
        id: "b1",
        eventId: "ev-own-flag",
        entity: "SessionFlag",
        operation: "INSERT",
        changedFields: null,
        recordKey: { id: "flag-own" },
        before: null,
        after: { id: "flag-own", sessionId: "sess-1" },
      },
      {
        id: "b2",
        eventId: "ev-own-cohort",
        entity: "SessionPlanCohort",
        operation: "UPDATE",
        changedFields: ["status"],
        recordKey: { id: "cohort-1" },
        before: { id: "cohort-1", planId: "plan-1", status: "PLANNED" },
        after: { id: "cohort-1", planId: "plan-1", status: "CANCELLED" },
      },
      {
        id: "b3",
        eventId: "ev-tutor-status",
        entity: "Tutor",
        operation: "UPDATE",
        changedFields: ["status"],
        recordKey: { id: "tutor-1" },
        before: { id: "tutor-1", status: "ACTIVE" },
        after: { id: "tutor-1", status: "ARCHIVED" },
      },
      {
        id: "b4",
        eventId: "ev-rebind-tutee",
        entity: "SessionTutee",
        operation: "UPDATE",
        changedFields: ["sessionId"],
        recordKey: { sessionId: "sess-other", tuteeId: "tutee-1" },
        before: { sessionId: "sess-1", tuteeId: "tutee-1" },
        after: { sessionId: "sess-other", tuteeId: "tutee-1" },
      },
      {
        id: "b5",
        eventId: "ev-empty-plan-assignment",
        entity: "SessionPlanAssignment",
        operation: "INSERT",
        changedFields: null,
        recordKey: { id: "assign-unknown" },
        before: null,
        after: { id: "assign-unknown" },
      },
    ]) {
      const blocked = await attendanceCheckpointAdapter.inspect(
        inspectTx,
        "sess-1",
        captured.snapshot as Prisma.JsonValue,
        {
          actionId: "action-1",
          captureTransactionId: "1001",
          scope: [],
          events: [],
          changes: [blockingChange],
        },
      );
      expect(blocked.blockers).toContain(
        "Independent attendance, patrol, card or membership decisions require their own correction.",
      );
    }
  });

  it("throws TRPCError NOT_FOUND when source Session does not exist (Bug 5)", async () => {
    const missingTx = {
      session: { findUnique: vi.fn(async () => null) },
    } as unknown as TransactionDb;
    await expect(
      attendanceCheckpointAdapter.capture(missingTx, "missing-session"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
