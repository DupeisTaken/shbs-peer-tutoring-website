import { describe, expect, it, vi } from "vitest";
import { approvalScope } from "~/server/db-scope";
import type { TransactionDb } from "~/server/transactions";
import {
  pairingCreationHash,
  pairingCreationReceipt,
} from "./pairing-creation";

const baseInput = {
  clientKey: "11111111-1111-4111-8111-111111111111",
  tutorId: "tutor-1",
  subject: "AP Calculus",
  subjectId: "subj-1",
  timeSlotId: "slot-1",
  roomMode: "FIXED" as const,
  roomId: "room-1",
  tuteeIds: ["tutee-b", "tutee-a"],
};

type MockDbOptions = {
  approval?: { requesterId: string; operation: string };
  receipt?: { payloadHash: string; pairingId: string } | null;
  pairing?: {
    id: string;
    scheduleConfirmed: boolean;
    roomNeedsAssignment: boolean;
    roomMode: "AUTO" | "FIXED" | "NONE" | "LEGACY";
    roomId: string | null;
  } | null;
};

function makeTx(options: MockDbOptions = {}) {
  const executeRaw = vi.fn(async () => 0);
  const queryRaw = vi.fn(async () => []);
  const findReceipt = vi.fn(async () => options.receipt ?? null);
  const findPairing = vi.fn(async () => options.pairing ?? null);
  const findApproval = vi.fn(async () => {
    if (!options.approval) throw new Error("Approval not found");
    return options.approval;
  });
  const db = {
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
    approvalRequest: { findUniqueOrThrow: findApproval },
    pairingCreationRequest: { findUnique: findReceipt },
    pairing: { findUnique: findPairing },
  } as unknown as TransactionDb;
  return { db, executeRaw, queryRaw, findReceipt, findPairing, findApproval };
}

describe("pairingCreationHash", () => {
  it("is deterministic, order-insensitive on tuteeIds, and ignores clientKey", () => {
    const hashA = pairingCreationHash(baseInput);
    const hashB = pairingCreationHash({
      ...baseInput,
      clientKey: "22222222-2222-4222-8222-222222222222",
      tuteeIds: ["tutee-a", "tutee-b", "tutee-a"],
    });
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).toBe(hashB);
  });

  it("normalizes roomMode and excludes roomId unless roomMode is FIXED", () => {
    const implicitFixed = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      roomId: "room-1",
      tuteeIds: [],
    });
    const explicitFixed = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      roomMode: "FIXED",
      roomId: "room-1",
      tuteeIds: [],
    });
    expect(implicitFixed).toBe(explicitFixed);

    const autoNoRoom = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      tuteeIds: [],
    });
    const autoWithRoom = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      roomMode: "AUTO",
      roomId: "room-1",
      tuteeIds: [],
    });
    expect(autoNoRoom).toBe(autoWithRoom);

    const noneWithRoom = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      roomMode: "NONE",
      roomId: "room-1",
      tuteeIds: [],
    });
    const noneWithoutRoom = pairingCreationHash({
      tutorId: "tutor-1",
      subject: "Physics",
      timeSlotId: "slot-1",
      roomMode: "NONE",
      tuteeIds: [],
    });
    expect(noneWithRoom).toBe(noneWithoutRoom);
    expect(noneWithoutRoom).not.toBe(autoNoRoom);
  });

  it("changes when any semantic field changes", () => {
    const baseline = pairingCreationHash(baseInput);
    expect(pairingCreationHash({ ...baseInput, tutorId: "tutor-2" })).not.toBe(
      baseline,
    );
    expect(
      pairingCreationHash({ ...baseInput, subject: "Chemistry" }),
    ).not.toBe(baseline);
    expect(
      pairingCreationHash({ ...baseInput, subjectId: "subj-2" }),
    ).not.toBe(baseline);
    expect(
      pairingCreationHash({ ...baseInput, timeSlotId: "slot-2" }),
    ).not.toBe(baseline);
    expect(pairingCreationHash({ ...baseInput, roomId: "room-2" })).not.toBe(
      baseline,
    );
    expect(
      pairingCreationHash({ ...baseInput, tuteeIds: ["tutee-a"] }),
    ).not.toBe(baseline);
  });
});

describe("pairingCreationReceipt", () => {
  it("returns null without querying the database when clientKey is omitted", async () => {
    const { db, executeRaw, findReceipt } = makeTx();
    await expect(
      pairingCreationReceipt(db, "admin-1", {
        ...baseInput,
        clientKey: undefined,
      }),
    ).resolves.toBeNull();
    expect(executeRaw).not.toHaveBeenCalled();
    expect(findReceipt).not.toHaveBeenCalled();
  });

  it("returns a fresh receipt envelope when no prior request exists", async () => {
    const { db, executeRaw, findReceipt } = makeTx();
    const result = await pairingCreationReceipt(db, "admin-1", baseInput);
    expect(result).toEqual({
      actorId: "admin-1",
      clientKey: baseInput.clientKey,
      payloadHash: pairingCreationHash(baseInput),
      replay: null,
    });
    expect(executeRaw).toHaveBeenCalledOnce();
    expect(findReceipt).toHaveBeenCalledWith({
      where: {
        actorId_clientKey: {
          actorId: "admin-1",
          clientKey: baseInput.clientKey,
        },
      },
    });
  });

  it("uses the approval requesterId during approval replay and rejects mismatched operations", async () => {
    const valid = makeTx({
      approval: { requesterId: "coord-1", operation: "admin.createPairing" },
    });
    const replayed = await approvalScope.run("approval-1", () =>
      pairingCreationReceipt(valid.db, "admin-reviewer", baseInput),
    );
    expect(replayed?.actorId).toBe("coord-1");
    expect(valid.findReceipt).toHaveBeenCalledWith({
      where: {
        actorId_clientKey: {
          actorId: "coord-1",
          clientKey: baseInput.clientKey,
        },
      },
    });

    const wrongOp = makeTx({
      approval: { requesterId: "coord-1", operation: "admin.deletePairing" },
    });
    await expect(
      approvalScope.run("approval-2", () =>
        pairingCreationReceipt(wrongOp.db, "admin-reviewer", baseInput),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects with CONFLICT when the same clientKey was used for a different payload or deleted pairing", async () => {
    const mismatch = makeTx({
      receipt: { payloadHash: "0".repeat(64), pairingId: "pair-1" },
    });
    await expect(
      pairingCreationReceipt(mismatch.db, "admin-1", baseInput),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const deleted = makeTx({
      receipt: {
        payloadHash: pairingCreationHash(baseInput),
        pairingId: "pair-deleted",
      },
      pairing: null,
    });
    await expect(
      pairingCreationReceipt(deleted.db, "admin-1", baseInput),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it.each([
    {
      name: "AWAITING when schedule is unconfirmed",
      pairing: {
        id: "p-1",
        scheduleConfirmed: false,
        roomNeedsAssignment: false,
        roomMode: "AUTO" as const,
        roomId: null,
      },
      expected: "AWAITING",
    },
    {
      name: "UNAVAILABLE when room still needs assignment",
      pairing: {
        id: "p-2",
        scheduleConfirmed: true,
        roomNeedsAssignment: true,
        roomMode: "AUTO" as const,
        roomId: null,
      },
      expected: "UNAVAILABLE",
    },
    {
      name: "NONE when roomMode is NONE",
      pairing: {
        id: "p-3",
        scheduleConfirmed: true,
        roomNeedsAssignment: false,
        roomMode: "NONE" as const,
        roomId: null,
      },
      expected: "NONE",
    },
    {
      name: "RETAINED when confirmed with a persisted roomId",
      pairing: {
        id: "p-4",
        scheduleConfirmed: true,
        roomNeedsAssignment: false,
        roomMode: "FIXED" as const,
        roomId: "room-1",
      },
      expected: "RETAINED",
    },
    {
      name: "UNASSIGNED when confirmed without a room and not NONE",
      pairing: {
        id: "p-5",
        scheduleConfirmed: true,
        roomNeedsAssignment: false,
        roomMode: "AUTO" as const,
        roomId: null,
      },
      expected: "UNASSIGNED",
    },
  ])("replays persisted pairing with roomOutcome $name", async ({ pairing, expected }) => {
    const { db } = makeTx({
      receipt: {
        payloadHash: pairingCreationHash(baseInput),
        pairingId: pairing.id,
      },
      pairing,
    });
    const result = await pairingCreationReceipt(db, "admin-1", baseInput);
    expect(result?.replay).toEqual({ ...pairing, roomOutcome: expected });
  });
});
