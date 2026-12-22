import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  enforceAssignmentQualification,
  overrideTarget,
  prepareAssignmentOverride,
} from "./assignment-qualification";
import type { TransactionDb } from "./transactions";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { TRPCError } from "@trpc/server";

vi.mock("~/server/qualifications", () => ({ lockCatalogue: vi.fn() }));
vi.mock("~/server/transactions", () => ({ lockEntity: vi.fn() }));
vi.mock("./participant-source-restrictions", () => ({ requireParticipantSourceParticipation: vi.fn() }));
const value = {
  tutorId: "tutor",
  subjectId: "subject",
  subject: "Math",
  timeSlotId: "slot",
};
const operation = "admin.createPairing";
let ticket: {
  id: string;
  userId: string;
  target: string;
  action: string;
  readyAt: Date;
  expiresAt: Date;
  usedAt: Date | null;
} | null;
const grants = vi.fn(async () => 0);
const tutorFindUnique = vi.fn(async () => ({
  id: "tutor",
  englishName: "Ada",
  status: "ACTIVE",
}));
const tx = {
  $executeRaw: vi.fn(async () => 1),
  $queryRaw: vi.fn(async () => [{ id: "actor" }]),
  user: {
    findUnique: vi.fn(async () => ({
      role: "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    })),
  },
  tutor: {
    findUnique: tutorFindUnique,
  },
  subject: {
    findUnique: vi.fn(async () => ({
      id: "subject",
      name: "Math",
      active: true,
    })),
  },
  qualificationGrant: { count: grants },
  studentActionConfirmation: {
    deleteMany: vi.fn(async () => {
      ticket = null;
      return { count: 1 };
    }),
    create: vi.fn(
      async ({
        data,
      }: {
        data: Omit<NonNullable<typeof ticket>, "id" | "usedAt">;
      }) => {
        ticket = { ...data, id: "ticket", usedAt: null };
        return ticket;
      },
    ),
    updateMany: vi.fn(
      async ({
        where,
      }: {
        where: {
          id: string;
          userId: string;
          target: string;
          action: string;
          readyAt: { lte: Date };
          expiresAt: { gt: Date };
        };
      }) => {
        if (
          !ticket ||
          ticket.usedAt ||
          ticket.id !== where.id ||
          ticket.userId !== where.userId ||
          ticket.target !== where.target ||
          ticket.action !== where.action ||
          ticket.readyAt > where.readyAt.lte ||
          ticket.expiresAt <= where.expiresAt.gt
        )
          return { count: 0 };
        ticket.usedAt = new Date();
        return { count: 1 };
      },
    ),
  },
} as unknown as TransactionDb;
beforeEach(() => {
  vi.mocked(requireParticipantSourceParticipation).mockReset();
  vi.useFakeTimers();
  ticket = null;
  grants.mockResolvedValue(0);
});
it("rejects a retained-only tutor's original restriction before creating an assignment override", async () => {
  vi.mocked(requireParticipantSourceParticipation).mockRejectedValueOnce(new TRPCError({ code: "FORBIDDEN" }));
  await expect(prepareAssignmentOverride(tx, "actor", operation, value)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(requireParticipantSourceParticipation).toHaveBeenCalledWith(tx, "TUTOR", "tutor");
  expect(ticket).toBeNull();
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it("requires explicit evidence at 1999ms and accepts it exactly at 2000ms only once", async () => {
  await prepareAssignmentOverride(tx, "actor", operation, value);
  const input = { ...value, overrideTicket: "ticket" };
  await vi.advanceTimersByTimeAsync(1999);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, input),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await vi.advanceTimersByTimeAsync(1);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, input),
  ).resolves.toBeUndefined();
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, input),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});
it("rejects another actor, changed assignment, or expired evidence", async () => {
  await prepareAssignmentOverride(tx, "actor", operation, value);
  await vi.advanceTimersByTimeAsync(2000);
  await expect(
    enforceAssignmentQualification(tx, "reviewer", operation, {
      ...value,
      overrideTicket: "ticket",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, {
      ...value,
      timeSlotId: "changed",
      overrideTicket: "ticket",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, {
      ...value,
      overrideTicket: "ticket",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(overrideTarget(operation, value)).not.toBe(
    overrideTarget("admin.updatePairing", value),
  );
});
it("reopening restarts the delay and eligibility uses only approved concrete grants", async () => {
  await prepareAssignmentOverride(tx, "actor", operation, value);
  await vi.advanceTimersByTimeAsync(2000);
  await prepareAssignmentOverride(tx, "actor", operation, value);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, {
      ...value,
      overrideTicket: "ticket",
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  grants.mockResolvedValue(1);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, value),
  ).resolves.toBeUndefined();
  expect(grants).toHaveBeenCalledWith({
    where: {
      tutorId: "tutor",
      subjectId: "subject",
      qualification: { status: "APPROVED" },
    },
  });
});
it("keeps the five-minute lifetime and rejects at the exact expiry boundary", async () => {
  const start = Date.now();
  const result = await prepareAssignmentOverride(tx, "actor", operation, value);
  expect(+result.ticket!.readyAt - start).toBe(2000);
  expect(+result.ticket!.expiresAt - start).toBe(5 * 60_000);
  vi.setSystemTime(result.ticket!.expiresAt);
  await expect(
    enforceAssignmentQualification(tx, "actor", operation, {
      ...value,
      overrideTicket: result.ticket!.id,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
});

it.each([
  ["VIEWER role", { id: "u1", role: "VIEWER", tutorAccessRevoked: false, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null, schoolDeparture: null }],
  ["suspended", { id: "u1", role: "TUTOR", tutorAccessRevoked: false, suspendedAt: new Date(), mergedIntoId: null, recoveryVoidedAt: null, schoolDeparture: null }],
  ["merged", { id: "u1", role: "TUTOR", tutorAccessRevoked: false, suspendedAt: null, mergedIntoId: "survivor", recoveryVoidedAt: null, schoolDeparture: null }],
  ["recovery-voided", { id: "u1", role: "TUTOR", tutorAccessRevoked: false, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: new Date(), schoolDeparture: null }],
  ["departed (GRADUATED)", { id: "u1", role: "TUTOR", tutorAccessRevoked: false, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null, schoolDeparture: { reason: "GRADUATED" } }],
  ["departed (TRANSFERRED)", { id: "u1", role: "TUTOR", tutorAccessRevoked: false, suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null, schoolDeparture: { reason: "TRANSFERRED" } }],
])("rejects tutor whose linked user is %s in assignmentMismatches (#1135)", async (_label, user) => {
  tutorFindUnique.mockResolvedValueOnce({
    id: "tutor",
    englishName: "Ada",
    status: "ACTIVE",
    user,
  } as never);
  await expect(
    prepareAssignmentOverride(tx, "actor", operation, value),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(tutorFindUnique).toHaveBeenCalledWith({
    where: { id: "tutor" },
    include: {
      user: {
        select: {
          id: true,
          role: true,
          tutorAccessRevoked: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          schoolDeparture: { select: { reason: true } },
        },
      },
    },
  });
});

it("admits returned tutors (schoolDeparture.reason = null) in assignmentMismatches (#1135)", async () => {
  tutorFindUnique.mockResolvedValueOnce({
    id: "tutor",
    englishName: "Ada",
    status: "ACTIVE",
    user: {
      id: "u1",
      role: "TUTOR",
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: { reason: null },
    },
  } as never);
  await expect(
    prepareAssignmentOverride(tx, "actor", operation, value),
  ).resolves.toMatchObject({ mismatches: [expect.objectContaining({ tutorId: "tutor" })] });
});
