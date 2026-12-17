import { expect, it, vi } from "vitest";
import { expectedAssignmentRoster } from "./index";
import { readContinuationPairingIds } from "./publication-continuations";
import { releaseStudentRequestExecution } from "../student-request-execution";
import type { TransactionDb } from "../transactions";

function fixture(members: readonly string[] = []) {
  const membership = new Set(members);
  const findMany = vi.fn(
    async (input: {
      where: { pairingId: { in: string[] } };
      select: { pairingId: true };
    }) =>
      input.where.pairingId.in
        .filter((id) => membership.has(id))
        .map((pairingId) => ({ pairingId })),
  );
  const tx = {
    studentContinuationPairing: { findMany },
  } as unknown as Parameters<typeof readContinuationPairingIds>[0];
  return { tx, findMany, membership };
}

it("returns an empty set without a database read for empty input", async () => {
  const { tx, findMany } = fixture(["unrelated"]);
  expect(await readContinuationPairingIds(tx, [])).toEqual(new Set());
  expect(findMany).not.toHaveBeenCalled();
});

it.each([
  { label: "ordinary", members: [] },
  { label: "fully continuing", members: ["first", "second"] },
  { label: "partially continuing", members: ["second"] },
])("returns exact $label group membership", async ({ members }) => {
  const { tx, findMany } = fixture([...members, "unrelated"]);
  expect(await readContinuationPairingIds(tx, ["first", "second"])).toEqual(
    new Set(members),
  );
  expect(findMany).toHaveBeenCalledExactlyOnceWith({
    where: { pairingId: { in: ["first", "second"] } },
    select: { pairingId: true },
  });
});

it("deduplicates frozen input and bounds each read to 500 distinct pairing IDs", async () => {
  const ids = Array.from({ length: 1001 }, (_, index) => `pairing-${index}`);
  const members = [ids[0]!, ids[499]!, ids[500]!, ids[1000]!];
  const { tx, findMany } = fixture([...members, "unrelated"]);
  const input = Object.freeze([...ids, ...ids]);
  expect(await readContinuationPairingIds(tx, input)).toEqual(new Set(members));
  expect(findMany).toHaveBeenCalledTimes(3);
  expect(
    findMany.mock.calls.map(([query]) => query.where.pairingId.in.length),
  ).toEqual([500, 500, 1]);
  expect(
    findMany.mock.calls.flatMap(([query]) => query.where.pairingId.in),
  ).toEqual(ids);
  expect(input).toEqual([...ids, ...ids]);
});

it("propagates a later batch failure instead of returning partial membership", async () => {
  const { tx, findMany } = fixture();
  const error = new Error("Synthetic membership read failure");
  findMany.mockResolvedValueOnce([{ pairingId: "pairing-0" }]);
  findMany.mockRejectedValueOnce(error);
  await expect(
    readContinuationPairingIds(
      tx,
      Array.from({ length: 1001 }, (_, index) => `pairing-${index}`),
    ),
  ).rejects.toBe(error);
  expect(findMany).toHaveBeenCalledTimes(2);
});

it("rereads membership on every call and returns independently owned sets", async () => {
  const { tx, findMany, membership } = fixture(["first"]);
  const first = await readContinuationPairingIds(tx, ["first", "second"]);
  first.add("caller-only");
  membership.delete("first");
  membership.add("second");
  const second = await readContinuationPairingIds(tx, ["first", "second"]);
  expect(second).toEqual(new Set(["second"]));
  expect(first).toEqual(new Set(["first", "caller-only"]));
  expect(second).not.toBe(first);
  expect(findMany).toHaveBeenCalledTimes(2);
});

it("excludes a released later-continuation tutee while preserving peer tutees in expectedAssignmentRoster", () => {
  const releasedAt = new Date("2026-11-01T00:00:00Z");
  expect(
    expectedAssignmentRoster({
      pairingId: "pairing-1",
      originalTuteeIds: ["peer-a"],
      continuationMembers: [
        { pairingId: "pairing-1", tuteeId: "continued-b", releasedAt },
        { pairingId: "pairing-1", tuteeId: "continued-c", releasedAt: null },
        { pairingId: "other-pairing", tuteeId: "peer-a", releasedAt },
      ],
      laterContinuations: [
        { targetPairingId: "pairing-1", tuteeId: "continued-b" },
        { targetPairingId: "pairing-1", tuteeId: "continued-d" },
        { targetPairingId: "other-pairing", tuteeId: "outsider" },
      ],
    }),
  ).toEqual(["continued-c", "continued-d", "peer-a"]);
});

it("excludes a released original tutee while keeping unreleased peers and pending additions", () => {
  const releasedAt = new Date("2026-11-01T00:00:00Z");
  expect(
    expectedAssignmentRoster({
      pairingId: "pairing-1",
      originalTuteeIds: ["peer-a", "dropped-orig"],
      continuationMembers: [
        { pairingId: "pairing-1", tuteeId: "dropped-orig", releasedAt },
      ],
      laterContinuations: [
        { targetPairingId: "pairing-1", tuteeId: "dropped-orig" },
      ],
      addition: { pairingId: "pairing-1", tuteeId: "joining-e" },
    }),
  ).toEqual(["joining-e", "peer-a"]);
  // A tombstoned released member on the same plan is never revived by addition
  // (parity with transferredPlanIsCurrent; re-joins mint a new plan revision).
  expect(
    expectedAssignmentRoster({
      pairingId: "pairing-1",
      originalTuteeIds: ["peer-a"],
      continuationMembers: [
        { pairingId: "pairing-1", tuteeId: "dropped-orig", releasedAt },
      ],
      laterContinuations: [],
      addition: { pairingId: "pairing-1", tuteeId: "dropped-orig" },
    }),
  ).toEqual(["peer-a"]);
});

it("releaseStudentRequestExecution atomically transitions affected ASSIGNED StudentContinuationAssignment rows to RELEASED (#1294)", async () => {
  const now = new Date("2026-11-02T10:00:00Z");
  const updateManyContinuation = vi.fn(async () => ({ count: 1 }));
  const txMock = {
    $executeRaw: vi.fn(async () => 1),
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentRequestExecutionAssignment: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingExecutionSuccessor: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async ({ where }: { where?: { targetPairingId?: { in?: string[] } } }) => {
        if (where?.targetPairingId?.in?.includes("pairing-new")) {
          return [{ sourcePairingId: "pairing-old" }];
        }
        return [];
      }),
    },
    studentContinuationAssignment: {
      updateMany: updateManyContinuation,
    },
    pairingTutee: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      count: vi.fn(async () => 0),
    },
    term: { findMany: vi.fn(async () => [{ id: "term-q2" }]) },
    studentSurvey: {
      count: vi.fn(async () => 0),
      findUnique: vi.fn(async () => null),
    },
    tutee: { updateMany: vi.fn(async () => ({ count: 0 })) },
  };
  const tx = txMock as unknown as TransactionDb;
  const row = { id: "survey-1", tuteeId: "tutee-1", intakeTermId: "term-q2" };

  // Single-pairing release resolves predecessor targetPairingIds via pairingEvidenceIds
  await releaseStudentRequestExecution(tx, row, {
    pairingId: "pairing-new",
    now,
    unassignedStatus: "PENDING",
  });
  expect(updateManyContinuation).toHaveBeenNthCalledWith(1, {
    where: {
      surveyId: "survey-1",
      status: "ASSIGNED",
      targetPairingId: { in: ["pairing-new", "pairing-old"] },
    },
    data: { status: "RELEASED", reason: "RELEASED", releasedAt: now },
  });

  // Full request release (no pairingId) releases all ASSIGNED continuations for the survey
  await releaseStudentRequestExecution(tx, row, { now });
  expect(updateManyContinuation).toHaveBeenNthCalledWith(2, {
    where: {
      surveyId: "survey-1",
      status: "ASSIGNED",
    },
    data: { status: "RELEASED", reason: "RELEASED", releasedAt: now },
  });
});
