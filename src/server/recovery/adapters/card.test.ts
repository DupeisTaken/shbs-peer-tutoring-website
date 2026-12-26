import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DisciplinaryCard, Prisma } from "../../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";
import { recoveryHash, recoveryJson } from "../capture";
import type {
  CheckpointContext,
  CheckpointJournalChange,
} from "../checkpoint-contract";
import type * as CorrectionStateModule from "./correction-state";
import { cardCheckpointAdapter } from "./card";

const mocks = vi.hoisted(() => ({
  getFeatures: vi.fn(),
  correctionParticipantState: vi.fn(),
  inspectCorrectionRestoration: vi.fn(),
  lockCorrectionAssignments: vi.fn(),
  correctCardReview: vi.fn(),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));

vi.mock("./correction-state", async (importOriginal) => {
  const actual = await importOriginal<typeof CorrectionStateModule>();
  return {
    ...actual,
    correctionParticipantState: mocks.correctionParticipantState,
    inspectCorrectionRestoration: mocks.inspectCorrectionRestoration,
    lockCorrectionAssignments: mocks.lockCorrectionAssignments,
  };
});

vi.mock("~/server/corrections/card", () => ({
  correctCardReview: mocks.correctCardReview,
}));

const createdAt = new Date("2026-12-17T08:00:00.000Z");
const updatedAt = new Date("2026-12-17T09:00:00.000Z");

function makeCard(overrides: Partial<DisciplinaryCard> = {}): DisciplinaryCard {
  return {
    id: "card-1394",
    tuteeId: "tutee-1",
    color: "RED",
    source: "AUTO",
    reason: "Auto red card after 3 excused absences",
    reviewStatus: "VALID",
    reviewNote: null,
    reviewedAt: null,
    reviewedById: null,
    issuedByTutorId: null,
    sessionId: null,
    excuseId: null,
    createdAt,
    updatedAt,
    ...overrides,
  };
}

/** Exact pre-#1394 v1 issuance hash payload (before excuseId existed). */
function legacyV1IssuanceHash(card: DisciplinaryCard): string {
  return recoveryHash({
    id: card.id,
    tuteeId: card.tuteeId,
    color: card.color,
    source: card.source,
    reason: card.reason,
    issuedByTutorId: card.issuedByTutorId,
    sessionId: card.sessionId,
    createdAt: card.createdAt,
  });
}

function makeParticipantState(tuteeId: string) {
  return {
    identity: { ownerIds: ["user-student-1"], binding: { tuteeId } },
    memberships: [],
    groupPairings: [],
    removals: [],
    snapshot: {
      id: tuteeId,
      bindingHash: "binding-hash-1",
      memberships: [],
      groupPairingIds: [],
    },
  };
}

function makeTx(card: DisciplinaryCard): TransactionDb {
  return {
    disciplinaryCard: {
      findUnique: vi.fn(async () => card),
      findUniqueOrThrow: vi.fn(async () => card),
      findMany: vi.fn(async () => [card]),
    },
  } as unknown as TransactionDb;
}

function makeContext(
  changes: CheckpointJournalChange[] = [],
): CheckpointContext {
  return {
    actionId: "action-1394",
    scope: [
      { entity: "DisciplinaryCard", recordId: "card-1394" },
      { entity: "Tutee", recordId: "tutee-1" },
    ],
    changes,
    events: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getFeatures.mockResolvedValue({ DISCIPLINE: true });
  mocks.correctionParticipantState.mockImplementation(
    async (_tx: unknown, tuteeId: string) => makeParticipantState(tuteeId),
  );
  mocks.inspectCorrectionRestoration.mockResolvedValue({
    blockers: [],
    evidence: [],
    disciplineAfterCorrection: { validYellow: 0, validRed: 1 },
    restores: false,
  });
  mocks.correctCardReview.mockResolvedValue({ ok: true });
});

describe("cardCheckpointAdapter excuseId issuance hashing & v1 compatibility (#1394)", () => {
  it("captures version 2 snapshots (keeping adapter version 1) whose issuanceHash changes with excuseId", async () => {
    expect(cardCheckpointAdapter.version).toBe(1);

    const cardNoExcuse = makeCard({ excuseId: null });
    const cardExcuseA = makeCard({ excuseId: "excuse-a" });
    const cardExcuseB = makeCard({ excuseId: "excuse-b" });

    const capNone = await cardCheckpointAdapter.capture(
      makeTx(cardNoExcuse),
      cardNoExcuse.id,
    );
    const capA = await cardCheckpointAdapter.capture(
      makeTx(cardExcuseA),
      cardExcuseA.id,
    );
    const capB = await cardCheckpointAdapter.capture(
      makeTx(cardExcuseB),
      cardExcuseB.id,
    );

    const snapNone = capNone.snapshot as Record<string, unknown>;
    const snapA = capA.snapshot as Record<string, unknown>;
    const snapB = capB.snapshot as Record<string, unknown>;

    expect(snapNone.version).toBe(2);
    expect(snapA.version).toBe(2);
    expect(snapB.version).toBe(2);

    // Every excuseId value (null, excuse-a, excuse-b) produces a distinct hash.
    expect(snapNone.issuanceHash).not.toBe(snapA.issuanceHash);
    expect(snapNone.issuanceHash).not.toBe(snapB.issuanceHash);
    expect(snapA.issuanceHash).not.toBe(snapB.issuanceHash);
    // And v2 null-excuse hash is distinct from legacy v1 hash (no excuseId key).
    expect(snapNone.issuanceHash).not.toBe(legacyV1IssuanceHash(cardNoExcuse));
  });

  it("inspects unchanged v2 checkpoints cleanly for both non-excuse and excuse-linked cards", async () => {
    for (const excuseId of [null, "excuse-a"]) {
      const card = makeCard({ excuseId, reviewStatus: "PENDING" });
      const captured = await cardCheckpointAdapter.capture(
        makeTx(card),
        card.id,
      );
      const inspected = await cardCheckpointAdapter.inspect(
        makeTx({ ...card, reviewStatus: "VALID" }),
        card.id,
        captured.snapshot as Prisma.JsonValue,
        makeContext(),
      );
      expect(inspected.blockers).toEqual([]);
    }
  });

  it.each([
    ["null -> excuse-a", null, "excuse-a"],
    ["excuse-a -> null", "excuse-a", null],
    ["excuse-a -> excuse-b", "excuse-a", "excuse-b"],
  ])(
    "blocks v2 checkpoint inspection when excuseId changes (%s)",
    async (_label, capturedExcuseId, currentExcuseId) => {
      const capturedCard = makeCard({ excuseId: capturedExcuseId });
      const captured = await cardCheckpointAdapter.capture(
        makeTx(capturedCard),
        capturedCard.id,
      );

      const mutatedCard = makeCard({ excuseId: currentExcuseId });
      const inspected = await cardCheckpointAdapter.inspect(
        makeTx(mutatedCard),
        mutatedCard.id,
        captured.snapshot as Prisma.JsonValue,
        makeContext(),
      );

      expect(inspected.blockers).toContain("Original card issuance changed.");
    },
  );

  it("never falls back to the legacy v1 hash when inspecting a v2 snapshot", async () => {
    const card = makeCard({ excuseId: null });
    const forgedV2Snapshot = recoveryJson({
      version: 2,
      id: card.id,
      issuanceHash: legacyV1IssuanceHash(card),
      reviewStatus: "PENDING",
      participant: makeParticipantState(card.tuteeId).snapshot,
    });

    const inspected = await cardCheckpointAdapter.inspect(
      makeTx(card),
      card.id,
      forgedV2Snapshot as Prisma.JsonValue,
      makeContext(),
    );
    expect(inspected.blockers).toContain("Original card issuance changed.");
  });

  it("keeps legacy v1 checkpoints recoverable for unchanged non-excuse cards", async () => {
    const card = makeCard({
      source: "TUTOR",
      color: "YELLOW",
      issuedByTutorId: "tutor-1",
      reason: "Missed scheduled tutoring session",
      excuseId: null,
      reviewStatus: "VALID",
    });
    const legacySnapshot = recoveryJson({
      version: 1,
      id: card.id,
      issuanceHash: legacyV1IssuanceHash(card),
      reviewStatus: "PENDING",
      participant: makeParticipantState(card.tuteeId).snapshot,
    });

    const inspected = await cardCheckpointAdapter.inspect(
      makeTx(card),
      card.id,
      legacySnapshot as Prisma.JsonValue,
      makeContext(),
    );
    expect(inspected.blockers).toEqual([]);

    const result = await cardCheckpointAdapter.apply(
      makeTx(card),
      card.id,
      legacySnapshot as Prisma.JsonValue,
      { id: "head-1", name: "Head Admin" },
      "Reopen legacy v1 card review",
      makeContext(),
    );
    expect(result).toEqual({
      cardId: card.id,
      reviewStatus: "PENDING",
      reviewerId: "head-1",
      standingRecomputed: true,
    });
    expect(mocks.correctCardReview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: card.id,
        expectedUpdatedAt: card.updatedAt,
        reviewStatus: "PENDING",
      }),
      { id: "head-1", name: "Head Admin" },
    );
  });

  it("blocks legacy v1 checkpoints when excuseId becomes non-null or another issuance field changes", async () => {
    const originalCard = makeCard({
      source: "TUTOR",
      color: "YELLOW",
      issuedByTutorId: "tutor-1",
      reason: "Original reason",
      excuseId: null,
    });
    const legacySnapshot = recoveryJson({
      version: 1,
      id: originalCard.id,
      issuanceHash: legacyV1IssuanceHash(originalCard),
      reviewStatus: "PENDING",
      participant: makeParticipantState(originalCard.tuteeId).snapshot,
    });

    const withAttachedExcuse = await cardCheckpointAdapter.inspect(
      makeTx({ ...originalCard, excuseId: "excuse-attached" }),
      originalCard.id,
      legacySnapshot as Prisma.JsonValue,
      makeContext(),
    );
    expect(withAttachedExcuse.blockers).toContain(
      "Original card issuance changed.",
    );

    const withChangedReason = await cardCheckpointAdapter.inspect(
      makeTx({ ...originalCard, reason: "Tampered reason" }),
      originalCard.id,
      legacySnapshot as Prisma.JsonValue,
      makeContext(),
    );
    expect(withChangedReason.blockers).toContain(
      "Original card issuance changed.",
    );
  });

  it("blocks when journal records a DisciplinaryCard UPDATE touching excuseId", async () => {
    const card = makeCard({ excuseId: "excuse-a" });
    const captured = await cardCheckpointAdapter.capture(makeTx(card), card.id);
    const excuseUpdate: CheckpointJournalChange = {
      id: "chg-1",
      eventId: "evt-1",
      entity: "DisciplinaryCard",
      operation: "UPDATE",
      changedFields: ["excuseId"],
      recordKey: { id: card.id },
      before: { id: card.id, tuteeId: card.tuteeId, excuseId: "excuse-a" },
      after: { id: card.id, tuteeId: card.tuteeId, excuseId: null },
    };

    const inspected = await cardCheckpointAdapter.inspect(
      makeTx(card),
      card.id,
      captured.snapshot as Prisma.JsonValue,
      makeContext([excuseUpdate]),
    );
    expect(inspected.blockers).toContain(
      "Independent discipline, membership or attendance decisions require their own correction.",
    );
  });

  it("rejects unknown snapshot versions", async () => {
    const card = makeCard();
    const unknownVersion = recoveryJson({
      version: 3,
      id: card.id,
      issuanceHash: "hash",
      reviewStatus: "PENDING",
      participant: makeParticipantState(card.tuteeId).snapshot,
    });

    await expect(
      cardCheckpointAdapter.inspect(
        makeTx(card),
        card.id,
        unknownVersion as Prisma.JsonValue,
        makeContext(),
      ),
    ).rejects.toThrow();
  });

  it("throws TRPCError NOT_FOUND when source DisciplinaryCard does not exist (Bug 5)", async () => {
    const missingTx = {
      disciplinaryCard: { findUnique: vi.fn(async () => null) },
    } as unknown as TransactionDb;
    await expect(
      cardCheckpointAdapter.capture(missingTx, "missing-card"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
