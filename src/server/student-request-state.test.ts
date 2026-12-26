import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { StudentSurvey } from "../../generated/prisma";
import type { TransactionDb } from "./transactions";

vi.mock("./participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: vi.fn(),
}));

vi.mock("./participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    executionParticipantId: vi.fn(async (_tx, _kind, id: string) => id),
  };
});

vi.mock("./student-request-execution", () => ({
  releaseStudentRequestExecution: vi.fn(async () => ({
    statuses: [],
    removedPairingIds: [],
    retainedPairingIds: [],
  })),
  studentRequestExecutionAssignments: vi.fn(async () => []),
}));

vi.mock("./notifications/core", () => ({
  notificationData: vi.fn(() => ({
    event: "student_request_recalled",
    title: "Notice",
    body: "Body",
  })),
  namedNotificationDetail: vi.fn(() => undefined),
  managementNotificationRecipients: vi.fn(async () => []),
}));

vi.mock("./notifications/create", () => ({
  notifyUsers: vi.fn(async () => undefined),
}));

vi.mock("./request-review", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertRequestProcessable: vi.fn(),
    lockLegacySignupReview: vi.fn(async () => undefined),
    lockStudentRequestReview: vi.fn(async () => undefined),
  };
});

vi.mock("./recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: vi.fn(async (_tx, _source, fn: () => Promise<unknown>) => fn()),
}));

import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { executionParticipantId } from "./participant-execution";
import {
  assertStudentRequestAssignable,
  closeStudentRequest,
} from "./student-request-state";

describe("student-request-state (#1111 & #1135)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(executionParticipantId).mockImplementation(
      async (_tx, _kind, id: string) => id,
    );
  });

  it.each(["DISQUALIFIED", "RECALLED", "ABORTED", "INVALID_REJECTED"] as const)(
    "closeStudentRequest (%s) closes pending StudentSignupAppeals so they are never stranded",
    async (state) => {
      const now = new Date("2026-10-01T12:00:00.000Z");
      const tx = {
        studentSurvey: {
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        studentRequestReview: {
          updateMany: vi.fn(async () => ({ count: 0 })),
        },
        studentSignupAppeal: {
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        user: {
          findMany: vi.fn(async () => []),
        },
        studentProfileOwnership: {
          findUnique: vi.fn(async () => null),
        },
        notification: {
          createMany: vi.fn(async () => ({ count: 0 })),
        },
      };
      const row = {
        id: "survey-1",
        state: "OPEN",
        email: "student@example.test",
        tuteeId: "tutee-1",
        payload: {},
        currentPayload: {},
      } as unknown as StudentSurvey;

      await closeStudentRequest(tx as unknown as TransactionDb, row, state, now);

      expect(tx.studentSignupAppeal.updateMany).toHaveBeenCalledWith({
        where: { surveyId: "survey-1", state: "PENDING" },
        data: { state: "REJECTED", resolvedAt: now },
      });
    },
  );

  it("assertStudentRequestAssignable rejects source-restricted and consolidated Tutee sources", async () => {
    const tx = {
      legacySignupDecline: { findUnique: vi.fn(async () => null) },
      studentSurvey: { findUnique: vi.fn(async () => null) },
      tuteeRequestInvalidity: { findUnique: vi.fn(async () => null) },
      term: { findFirst: vi.fn(async () => null) },
      user: { findMany: vi.fn(async () => []) },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
    } as unknown as TransactionDb;

    vi.mocked(requireParticipantSourceParticipation).mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN" }),
    );
    await expect(
      assertStudentRequestAssignable(tx, "tutee-restricted"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(requireParticipantSourceParticipation).toHaveBeenCalledWith(
      tx,
      "TUTEE",
      "tutee-restricted",
    );

    vi.mocked(executionParticipantId).mockResolvedValueOnce("tutee-canonical");
    await expect(
      assertStudentRequestAssignable(tx, "tutee-source"),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertStudentRequestAssignable(tx, "tutee-canonical"),
    ).resolves.toBeUndefined();
  });
});
