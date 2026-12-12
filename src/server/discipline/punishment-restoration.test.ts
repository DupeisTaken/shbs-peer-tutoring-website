import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TuteeRemovalRequest } from "../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";

const mocks = vi.hoisted(() => {
  const state: {
    period: { termId: string; schoolYear: string; quarter: string } | null;
    sourceParticipation: ReturnType<
      typeof vi.fn<() => Promise<{ sourceUserIds: string[] }>>
    >;
  } = {
    period: {
      termId: "term-1",
      schoolYear: "25-26",
      quarter: "Q3",
    },
    sourceParticipation: vi.fn<() => Promise<{ sourceUserIds: string[] }>>(),
  };
  return state;
});

vi.mock("~/server/period", () => ({
  getActivePeriodOrNull: async () => mocks.period,
}));

vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: () => mocks.sourceParticipation(),
}));

import {
  canReinstatePunishmentRemoval,
  punishmentRemovalSnapshot,
} from "./punishment-restoration";

const RESOLVED_AT = new Date("2026-03-10T15:30:00.000Z");

function makeRemoval(
  overrides: Partial<TuteeRemovalRequest> = {},
): TuteeRemovalRequest {
  return {
    id: "rem-1",
    tuteeId: "tutee-1",
    kind: "PUNISHMENT",
    state: "APPROVED",
    pairingId: null,
    requestedByTutorId: null,
    reason: "Two red cards",
    eligibleAt: null,
    removedPeriodKey: "25-26 Q3",
    pairingSnapshot: { pairingIds: ["p-1", "p-2"], status: "ACTIVE" },
    createdAt: new Date("2026-03-10T15:00:00.000Z"),
    resolvedAt: RESOLVED_AT,
    resolvedById: "admin-1",
    resolvedByName: "Admin",
    ...overrides,
  };
}

type RecoveryChangeRow = {
  id: bigint;
  actionId: string;
  eventId: bigint;
  entity: string;
  operation: string;
  recordKey: unknown;
  before: unknown;
  after: unknown;
  changedFields: unknown;
};

type FixtureOptions = {
  roots?: { actionId: string }[];
  approvals?: RecoveryChangeRow[];
  tuteeCandidates?: RecoveryChangeRow[];
  deletedLinks?: RecoveryChangeRow[];
  laterChanges?: RecoveryChangeRow[];
  pairings?: { tutorId: string }[];
  checkpoints?: {
    actionId: string;
    captureTransactionId: bigint;
    action: { kind: string };
  }[];
  events?: { id: bigint; actionId: string; transactionId: bigint }[];
  receipt?: { actionId: string } | null;
  legacyDecline?: { tuteeId: string } | null;
  survey?: {
    id: string;
    tuteeId: string | null;
    intakeTermId: string;
    state: string;
    invalidatedAt: Date | null;
    confirmedAt: Date | null;
    verificationDueAt: Date | null;
  } | null;
  requestInvalidity?: { invalidatedAt: Date | null } | null;
  abortReview?: { id: string } | null;
  owners?: { email: string }[];
  quarterBlock?: { id: string } | null;
};

function makeTx(options: FixtureOptions = {}): TransactionDb {
  const roots = options.roots ?? [{ actionId: "act-1" }];
  const approvals = options.approvals ?? [
    {
      id: 10n,
      actionId: "act-1",
      eventId: 100n,
      entity: "TuteeRemovalRequest",
      operation: "UPDATE",
      recordKey: { id: "rem-1" },
      before: { id: "rem-1", tuteeId: "tutee-1", state: "PENDING" },
      after: { id: "rem-1", tuteeId: "tutee-1", state: "APPROVED" },
      changedFields: ["state", "resolvedAt"],
    },
  ];
  const tuteeCandidates = options.tuteeCandidates ?? [
    {
      id: 11n,
      actionId: "act-1",
      eventId: 100n,
      entity: "Tutee",
      operation: "UPDATE",
      recordKey: { id: "tutee-1" },
      before: { id: "tutee-1", status: "ACTIVE", personId: "person-1" },
      after: {
        id: "tutee-1",
        status: "INACTIVE",
        personId: "person-1",
        // PostgreSQL to_jsonb omits trailing Z on TIMESTAMP(3).
        updatedAt: "2026-03-10T15:30:00.000",
      },
      changedFields: ["status", "updatedAt"],
    },
  ];
  const deletedLinks = options.deletedLinks ?? [
    {
      id: 12n,
      actionId: "act-1",
      eventId: 100n,
      entity: "PairingTutee",
      operation: "DELETE",
      recordKey: { pairingId: "p-1", tuteeId: "tutee-1" },
      before: { pairingId: "p-1", tuteeId: "tutee-1" },
      after: null,
      changedFields: [],
    },
    {
      id: 13n,
      actionId: "act-1",
      eventId: 100n,
      entity: "PairingTutee",
      operation: "DELETE",
      recordKey: { pairingId: "p-2", tuteeId: "tutee-1" },
      before: { pairingId: "p-2", tuteeId: "tutee-1" },
      after: null,
      changedFields: [],
    },
  ];
  const laterChanges = options.laterChanges ?? [];
  const pairings = options.pairings ?? [
    { tutorId: "tutor-1" },
    { tutorId: "tutor-2" },
  ];
  const checkpoints = options.checkpoints ?? [
    {
      actionId: "act-1",
      captureTransactionId: 500n,
      action: { kind: "DOMAIN_CHECKPOINT" },
    },
  ];
  const events = options.events ?? [
    { id: 100n, actionId: "act-1", transactionId: 500n },
  ];
  const survey =
    options.survey === undefined
      ? {
          id: "survey-1",
          tuteeId: "tutee-1",
          intakeTermId: "term-1",
          state: "OPEN",
          invalidatedAt: null,
          confirmedAt: new Date("2026-03-01T00:00:00.000Z"),
          verificationDueAt: null,
        }
      : options.survey;

  return {
    recoveryTrackedEntity: {
      findMany: vi.fn(async () => roots),
    },
    recoveryChange: {
      findMany: vi.fn(async (args: { where?: { entity?: unknown } }) => {
        const entity = args.where?.entity;
        if (entity === "TuteeRemovalRequest") return approvals;
        if (entity === "Tutee") return tuteeCandidates;
        if (entity === "PairingTutee") return deletedLinks;
        return laterChanges;
      }),
    },
    pairing: {
      findMany: vi.fn(async () => pairings),
    },
    recoveryCheckpoint: {
      findMany: vi.fn(async () => checkpoints),
    },
    recoveryEvent: {
      findMany: vi.fn(async () => events),
    },
    recoveryReceipt: {
      findUnique: vi.fn(async () => options.receipt ?? null),
    },
    legacySignupDecline: {
      findUnique: vi.fn(async () => options.legacyDecline ?? null),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => survey),
    },
    tuteeRequestInvalidity: {
      findUnique: vi.fn(async () => options.requestInvalidity ?? null),
    },
    studentRequestReview: {
      findFirst: vi.fn(async () => options.abortReview ?? null),
    },
    user: {
      findMany: vi.fn(
        async () => options.owners ?? [{ email: "student@example.test" }],
      ),
    },
    studentQuarterBlock: {
      findFirst: vi.fn(async () => options.quarterBlock ?? null),
    },
  } as unknown as TransactionDb;
}

beforeEach(() => {
  mocks.period = { termId: "term-1", schoolYear: "25-26", quarter: "Q3" };
  mocks.sourceParticipation.mockReset();
  mocks.sourceParticipation.mockResolvedValue({ sourceUserIds: ["user-1"] });
});

describe("punishmentRemovalSnapshot", () => {
  it("accepts a valid ACTIVE snapshot with zero or more pairing IDs", () => {
    expect(
      punishmentRemovalSnapshot.parse({
        pairingIds: ["p-1", "p-2"],
        status: "ACTIVE",
      }),
    ).toEqual({ pairingIds: ["p-1", "p-2"], status: "ACTIVE" });
    expect(
      punishmentRemovalSnapshot.parse({ pairingIds: [], status: "ACTIVE" }),
    ).toEqual({ pairingIds: [], status: "ACTIVE" });
  });

  it("rejects non-ACTIVE statuses, malformed pairingIds, and oversized lists", () => {
    expect(
      punishmentRemovalSnapshot.safeParse({
        pairingIds: ["p-1"],
        status: "INACTIVE",
      }).success,
    ).toBe(false);
    expect(
      punishmentRemovalSnapshot.safeParse({
        pairingIds: [123],
        status: "ACTIVE",
      }).success,
    ).toBe(false);
    expect(
      punishmentRemovalSnapshot.safeParse({
        pairingIds: Array.from({ length: 1001 }, (_, i) => `p-${i}`),
        status: "ACTIVE",
      }).success,
    ).toBe(false);
  });
});

describe("canReinstatePunishmentRemoval", () => {
  it("returns true for a valid, unchanged punishment removal in the active period", async () => {
    const tx = makeTx();
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(true);
  });

  it("allows unrelated profile edits on the Tutee that keep status INACTIVE", async () => {
    const tx = makeTx({
      laterChanges: [
        {
          id: 20n,
          actionId: "act-1",
          eventId: 101n,
          entity: "Tutee",
          operation: "UPDATE",
          recordKey: { id: "tutee-1" },
          before: { id: "tutee-1", status: "INACTIVE", notes: null },
          after: { id: "tutee-1", status: "INACTIVE", notes: "Parent called" },
          changedFields: ["notes"],
        },
      ],
    });
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(true);
  });

  it("rejects missing, mismatched, non-punishment, non-approved, active-tutee, or malformed-snapshot removals", async () => {
    const tx = makeTx();
    const inactive = { id: "tutee-1", status: "INACTIVE" };
    await expect(canReinstatePunishmentRemoval(tx, inactive, null)).resolves.toBe(
      false,
    );
    await expect(
      canReinstatePunishmentRemoval(tx, inactive, makeRemoval({ tuteeId: "other" })),
    ).resolves.toBe(false);
    await expect(
      canReinstatePunishmentRemoval(tx, inactive, makeRemoval({ kind: "VOLUNTARY" })),
    ).resolves.toBe(false);
    await expect(
      canReinstatePunishmentRemoval(tx, inactive, makeRemoval({ state: "REINSTATED" })),
    ).resolves.toBe(false);
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "ACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        inactive,
        makeRemoval({ pairingSnapshot: null }),
      ),
    ).resolves.toBe(false);
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        inactive,
        makeRemoval({
          pairingSnapshot: { pairingIds: ["p-1", "p-1"], status: "ACTIVE" },
        }),
      ),
    ).resolves.toBe(false);
  });

  it("rejects when there is no active period or the removal occurred in an expired period", async () => {
    const tx = makeTx();
    mocks.period = null;
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    mocks.period = { termId: "term-2", schoolYear: "25-26", quarter: "Q4" };
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval({ removedPeriodKey: "25-26 Q3" }),
      ),
    ).resolves.toBe(false);
  });

  it("maps expected participation TRPCError codes to false and rethrows unexpected errors", async () => {
    const tx = makeTx();
    for (const code of [
      "FORBIDDEN",
      "PRECONDITION_FAILED",
      "BAD_REQUEST",
      "CONFLICT",
    ] as const) {
      mocks.sourceParticipation.mockRejectedValueOnce(
        new TRPCError({ code, message: "blocked" }),
      );
      await expect(
        canReinstatePunishmentRemoval(
          tx,
          { id: "tutee-1", status: "INACTIVE" },
          makeRemoval(),
        ),
      ).resolves.toBe(false);
    }

    mocks.sourceParticipation.mockRejectedValueOnce(
      new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "db down" }),
    );
    await expect(
      canReinstatePunishmentRemoval(
        tx,
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).rejects.toThrow("db down");
  });

  it("rejects when journal provenance is missing, compensated, or mismatched", async () => {
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ roots: [] }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ receipt: { actionId: "act-1" } }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          deletedLinks: [
            {
              id: 12n,
              actionId: "act-1",
              eventId: 100n,
              entity: "PairingTutee",
              operation: "DELETE",
              recordKey: { pairingId: "p-1", tuteeId: "tutee-1" },
              before: { pairingId: "p-1", tuteeId: "tutee-1" },
              after: null,
              changedFields: [],
            },
          ],
        }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);
  });

  it("rejects when snapshotted pairings, tutee origin fields, or ownership were later superseded", async () => {
    // Pairing superseded by PairingExecutionSuccessor
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [
            {
              id: 21n,
              actionId: "act-1",
              eventId: 101n,
              entity: "PairingExecutionSuccessor",
              operation: "INSERT",
              recordKey: { sourcePairingId: "p-1" },
              before: null,
              after: { sourcePairingId: "p-1", targetPairingId: "p-99" },
              changedFields: [],
            },
          ],
        }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Later Tutee status transition (even away-and-back)
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [
            {
              id: 22n,
              actionId: "act-1",
              eventId: 102n,
              entity: "Tutee",
              operation: "UPDATE",
              recordKey: { id: "tutee-1" },
              before: { id: "tutee-1", status: "INACTIVE" },
              after: { id: "tutee-1", status: "PENDING" },
              changedFields: ["status"],
            },
          ],
        }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Later ParticipantConsolidation touching a snapshotted tutor
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [
            {
              id: 23n,
              actionId: "act-1",
              eventId: 103n,
              entity: "ParticipantConsolidation",
              operation: "INSERT",
              recordKey: { kind: "TUTOR", sourceId: "tutor-1" },
              before: null,
              after: { kind: "TUTOR", sourceId: "tutor-1", targetId: "tutor-9" },
              changedFields: [],
            },
          ],
        }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Later User suspension on source account
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [
            {
              id: 24n,
              actionId: "act-1",
              eventId: 104n,
              entity: "User",
              operation: "UPDATE",
              recordKey: { id: "user-1" },
              before: { id: "user-1", suspendedAt: null },
              after: { id: "user-1", suspendedAt: "2026-03-12T00:00:00.000" },
              changedFields: ["suspendedAt"],
            },
          ],
        }),
        { id: "tutee-1", status: "INACTIVE" },
        makeRemoval(),
      ),
    ).resolves.toBe(false);
  });

  it("rejects when an independent participation blocker exists", async () => {
    const tutee = { id: "tutee-1", status: "INACTIVE" };

    // Legacy signup decline
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ legacyDecline: { tuteeId: "tutee-1" } }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Closed or invalidated or expired-verification survey
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          survey: {
            id: "survey-1",
            tuteeId: "tutee-1",
            intakeTermId: "term-1",
            state: "RECALLED",
            invalidatedAt: null,
            confirmedAt: new Date("2026-03-01T00:00:00.000Z"),
            verificationDueAt: null,
          },
        }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          survey: {
            id: "survey-1",
            tuteeId: "tutee-1",
            intakeTermId: "term-1",
            state: "OPEN",
            invalidatedAt: null,
            confirmedAt: null,
            verificationDueAt: new Date("2020-01-01T00:00:00.000Z"),
          },
        }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // No survey, but legacy tuteeRequestInvalidity is set
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          survey: null,
          requestInvalidity: { invalidatedAt: new Date("2026-03-11T00:00:00.000Z") },
        }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Approved STUDENT_ABORT review
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ abortReview: { id: "rev-1" } }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // StudentQuarterBlock for the active term
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ quarterBlock: { id: "blk-1" } }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);
  });

  it("#1137 exempts same-event disbanded-reservation release on Pairing while rejecting later schedule edits", async () => {
    const tutee = { id: "tutee-1", status: "INACTIVE" };
    const sameEventDisbandedRelease = {
      id: 14n,
      actionId: "act-1",
      eventId: 100n,
      entity: "Pairing",
      operation: "UPDATE",
      recordKey: { id: "p-1" },
      before: {
        id: "p-1",
        groupId: "g-1",
        scheduleConfirmed: true,
        roomId: "room-1",
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: 1,
      },
      after: {
        id: "p-1",
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: 2,
      },
      changedFields: [
        "groupId",
        "scheduleConfirmed",
        "roomId",
        "roomVersion",
      ],
    };

    await expect(
      canReinstatePunishmentRemoval(
        makeTx({ laterChanges: [sameEventDisbandedRelease] }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(true);

    // Same fields updated in a LATER event must still block automatic reinstatement.
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [{ ...sameEventDisbandedRelease, eventId: 101n }],
        }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);

    // Same-event Pairing edit with non-disbanded values (e.g. roomId still set) must fail closed.
    await expect(
      canReinstatePunishmentRemoval(
        makeTx({
          laterChanges: [
            {
              ...sameEventDisbandedRelease,
              after: { ...sameEventDisbandedRelease.after, roomId: "room-2" },
            },
          ],
        }),
        tutee,
        makeRemoval(),
      ),
    ).resolves.toBe(false);
  });
});
