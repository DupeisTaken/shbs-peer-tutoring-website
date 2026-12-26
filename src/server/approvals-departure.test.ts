import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as TransactionsModule from "~/server/transactions";

const mocks = vi.hoisted(() => ({
  findUniqueOrThrowUser: vi.fn(),
  findUniqueUser: vi.fn(),
  findFirstApproval: vi.fn(),
  createApproval: vi.fn(),
  createAudit: vi.fn(),
  createManyNotifications: vi.fn(),
  findManyUsers: vi.fn(),
  findUniqueDeparture: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => {
  const tx = {
    user: {
      findUniqueOrThrow: mocks.findUniqueOrThrowUser,
      findUnique: mocks.findUniqueUser,
      findMany: mocks.findManyUsers,
    },
    schoolDeparture: {
      findUnique: mocks.findUniqueDeparture,
      findMany: vi.fn().mockResolvedValue([]),
    },
    schoolDepartureEvent: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({ id: "program" }),
    },
    programFeature: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    term: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    tutor: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tutee: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    approvalRequest: {
      findFirst: mocks.findFirstApproval,
      create: mocks.createApproval,
    },
    auditLog: {
      create: mocks.createAudit,
    },
    notification: {
      createMany: mocks.createManyNotifications,
    },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  };
  const db = {
    ...tx,
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
  };
  return { db };
});
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    lockEntity: vi.fn(),
  };
});
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(),
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn(),
}));
vi.mock("~/server/approval-reference-capture", () => ({
  captureReviewReferences: vi.fn().mockResolvedValue({}),
}));

import {
  registerAppRouterDispatch,
  type RegisteredAppRouter,
} from "./api/dispatch";
import { departureRouter } from "./api/routers/departure";
import { createTRPCRouter } from "./api/trpc";
import { queueProposal } from "./approvals";

const testRouter = createTRPCRouter({ departure: departureRouter });
registerAppRouterDispatch({
  appRouter: testRouter as unknown as RegisteredAppRouter,
  createCaller: testRouter.createCaller,
});

const sessionFor = (id: string, role: Session["role"]): Session => ({
  user: { id, name: "Synthetic Participant" },
  role,
  tutorId: null,
  expires: "2099-01-01",
});

describe("queueProposal single-pending-request & VIEWER guards for departure.setState (#1068)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUniqueOrThrowUser.mockResolvedValue({
      id: "student-1",
      name: "Student One",
      username: "student1",
      email: "student1@example.test",
      role: "STUDENT",
      tutorId: null,
      tutorAccessRevoked: false,
      studentId: null,
      tuteeMember: true,
      canTranslate: false,
      crewStatus: null,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    });
    mocks.findUniqueUser.mockResolvedValue({
      id: "student-1",
      name: "Student One",
      username: "student1",
      email: "student1@example.test",
      role: "STUDENT",
      tutorId: null,
      tutorAccessRevoked: false,
      studentId: null,
      tuteeMember: true,
      canTranslate: false,
      crewStatus: null,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    });
    mocks.findUniqueDeparture.mockResolvedValue(null);
    mocks.findManyUsers.mockResolvedValue([]);
    mocks.createApproval.mockResolvedValue({ id: "req-new", state: "PENDING" });
  });

  it("rejects live VIEWER accounts under lock with FORBIDDEN", async () => {
    mocks.findUniqueOrThrowUser.mockResolvedValueOnce({
      name: "Viewer One",
      username: "viewer1",
      role: "VIEWER",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });

    await expect(
      queueProposal(sessionFor("viewer-1", "STUDENT"), "departure.setState", {
        userId: "viewer-1",
        action: "GRADUATED",
        expectedRevision: 0,
        explanation: "Graduated",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(mocks.createManyNotifications).not.toHaveBeenCalled();
  });

  it("rejects a second pending departure.setState for the same target user with differing explanation (CONFLICT)", async () => {
    // 1st findFirst: exact payload/fingerprint deduplication returns null (explanation differs).
    // 2nd findFirst: pending-for-target check finds existing PENDING departure.setState.
    mocks.findFirstApproval
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "req-existing-pending" });

    await expect(
      queueProposal(sessionFor("student-1", "STUDENT"), "departure.setState", {
        userId: "student-1",
        action: "TRANSFERRED",
        expectedRevision: 0,
        explanation: "Slightly altered explanation to bypass exact dedup",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message:
        "A school departure request for this account is already pending review.",
    });

    expect(mocks.findFirstApproval).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          operation: "departure.setState",
          state: "PENDING",
          payload: {
            path: ["json", "userId"],
            equals: "student-1",
          },
        },
        select: { id: true },
      }),
    );
    expect(mocks.createApproval).not.toHaveBeenCalled();
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(mocks.createManyNotifications).not.toHaveBeenCalled();
  });

  it("preserves exact-payload idempotent retry when an identical pending request already exists", async () => {
    const existing = { id: "req-identical", state: "PENDING" };
    mocks.findFirstApproval.mockResolvedValueOnce(existing);

    await expect(
      queueProposal(sessionFor("student-1", "STUDENT"), "departure.setState", {
        userId: "student-1",
        action: "TRANSFERRED",
        expectedRevision: 0,
        explanation: "Exact same submission",
      }),
    ).resolves.toBe(existing);

    expect(mocks.findFirstApproval).toHaveBeenCalledTimes(1);
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });
});
