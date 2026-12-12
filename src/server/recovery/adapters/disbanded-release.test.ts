import { describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
import type { CheckpointJournalChange } from "../checkpoint-contract";
import { disbandedReservationRelease } from "./shared";
import { supportedCardConsequence } from "./card";
import { resolveCheckpointProfileLockIds } from "../checkpoint";

function change(
  overrides: Partial<CheckpointJournalChange> & {
    after?: Record<string, unknown> | null;
  },
): CheckpointJournalChange {
  return {
    id: "1",
    actionId: "act-1",
    eventId: "evt-removal",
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
    changedFields: ["groupId", "scheduleConfirmed", "roomId", "roomVersion"],
    ...overrides,
  } as CheckpointJournalChange;
}

describe("#1137 recovery classifiers accept same-event disbanded reservation releases only", () => {
  it("disbandedReservationRelease accepts released Pairing updates and empty PairingGroup deletes", () => {
    expect(disbandedReservationRelease(change({}))).toBe(true);
    const groupDelete = change({
      entity: "PairingGroup",
      operation: "DELETE",
      recordKey: { id: "g-1" },
      before: { id: "g-1", primaryPairingId: "p-1" },
      after: null,
    });
    expect(disbandedReservationRelease(groupDelete)).toBe(true);
    expect(disbandedReservationRelease(groupDelete, new Set(["p-1"]))).toBe(
      true,
    );
    // Groups whose primary pairing was not captured stay unsupported.
    expect(disbandedReservationRelease(groupDelete, new Set(["p-9"]))).toBe(
      false,
    );
  });

  it("rejects schedule edits, retained rooms, or non-release field changes", () => {
    expect(
      disbandedReservationRelease(
        change({ after: { ...(change({}).after as object), roomId: "room-2" } }),
      ),
    ).toBe(false);
    expect(
      disbandedReservationRelease(
        change({
          after: { ...(change({}).after as object), scheduleConfirmed: true },
        }),
      ),
    ).toBe(false);
    expect(
      disbandedReservationRelease(
        change({ changedFields: ["startMin", "roomId"] }),
      ),
    ).toBe(false);
    expect(
      disbandedReservationRelease(
        change({ entity: "PairingGroup", operation: "UPDATE" }),
      ),
    ).toBe(false);
  });

  it("supportedCardConsequence accepts the release only inside a causal event for a captured pairing", () => {
    const tutees = new Set(["tutee-1"]);
    const punishments = new Set<string>();
    const pairings = new Set(["p-1"]);
    expect(
      supportedCardConsequence(
        change({}),
        tutees,
        new Set(["evt-removal"]),
        punishments,
        pairings,
      ),
    ).toBe(true);
    // Later, independent event
    expect(
      supportedCardConsequence(
        change({}),
        tutees,
        new Set(["evt-other"]),
        punishments,
        pairings,
      ),
    ).toBe(false);
    // Uncaptured pairing
    expect(
      supportedCardConsequence(
        change({ recordKey: { id: "p-9" } }),
        tutees,
        new Set(["evt-removal"]),
        punishments,
        pairings,
      ),
    ).toBe(false);
  });
});

describe("#1105 checkpoint restore pre-locks CARD/ATTENDANCE tutee owners", () => {
  function ownerTx(extra: Record<string, unknown>) {
    return {
      term: { findFirst: vi.fn(async () => null) },
      participantConsolidation: { findUnique: vi.fn(async () => null) },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      tutorProfileOwnership: { findUnique: vi.fn(async () => null) },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      personPartitionReceipt: { findMany: vi.fn(async () => []) },
      personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
      personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
        })),
        findUniqueOrThrow: vi.fn(
          async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            personId: null,
            historyIdentityRevision: 0,
          }),
        ),
      },
      user: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId) return [{ id: `owner-${where.studentId}` }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      ...extra,
    } as unknown as TransactionDb;
  }

  it("CARD resolves the card tutee's owner accounts", async () => {
    const tx = ownerTx({
      disciplinaryCard: {
        findUnique: vi.fn(async () => ({ tuteeId: "tutee-1" })),
      },
    });
    await expect(
      resolveCheckpointProfileLockIds(tx, "CARD", "card-1", undefined, "head"),
    ).resolves.toEqual(["owner-tutee-1"]);
  });

  it("ATTENDANCE resolves every tutee owner across the merged block", async () => {
    const tx = ownerTx({
      session: {
        findUnique: vi.fn(async () => ({ id: "s-2", mergeGroupId: "s-1" })),
        findMany: vi.fn(async () => [
          { tutees: [{ tuteeId: "tutee-b" }] },
          { tutees: [{ tuteeId: "tutee-a" }, { tuteeId: "tutee-b" }] },
        ]),
      },
    });
    await expect(
      resolveCheckpointProfileLockIds(tx, "ATTENDANCE", "s-2", undefined, "head"),
    ).resolves.toEqual(["owner-tutee-a", "owner-tutee-b"]);
  });
});
