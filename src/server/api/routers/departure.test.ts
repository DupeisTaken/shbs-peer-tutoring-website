import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ApprovalsModule from "~/server/approvals";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  findUniqueUser: vi.fn(),
  findUniqueOrThrowUser: vi.fn(),
  findFirstApproval: vi.fn(),
  createApproval: vi.fn(),
  auditCreate: vi.fn(),
  queueProposal: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: mocks.findUniqueUser,
      findUniqueOrThrow: mocks.findUniqueOrThrowUser,
    },
    approvalRequest: {
      findFirst: mocks.findFirstApproval,
      create: mocks.createApproval,
    },
    auditLog: { create: mocks.auditCreate },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));
vi.mock("~/server/approvals", async (importOriginal) => {
  const actual = await importOriginal<typeof ApprovalsModule>();
  return {
    ...actual,
    queueProposal: mocks.queueProposal,
  };
});

import { db } from "~/server/db";
import { classifyApproval } from "~/lib/approval-policy";
import { createTRPCRouter } from "~/server/api/trpc";
import { canRequestProposal } from "~/server/approvals";
import { DEPARTURE_REQUEST_RATE_LIMIT, departureRouter } from "./departure";

const router = createTRPCRouter({ departure: departureRouter });
const historyAccessRevision = 1;

function makeAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    role: "STUDENT" as const,
    tutorId: null,
    historyAccessRevision,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    schoolDeparture: null,
    ...overrides,
  };
}

const caller = (id: string, role: Session["role"] = "STUDENT") =>
  router.createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id },
      role,
      tutorId: null,
      historyAccessRevision,
      expires: "2099-01-01",
    },
  });

describe("departure.request & canRequestProposal guards (#1068)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    mocks.findUniqueUser.mockResolvedValue(makeAccount());
    mocks.queueProposal.mockResolvedValue({ id: "req-1", state: "PENDING" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("canRequestProposal denies VIEWER for self-service departure.setState while allowing school participants", () => {
    const authority = classifyApproval("departure.setState")!;
    for (const action of ["GRADUATED", "TRANSFERRED", "RETURN"] as const) {
      expect(
        canRequestProposal(authority, "VIEWER", "u-1", "departure.setState", {
          userId: "u-1",
          action,
        }),
      ).toBe(false);
      expect(
        canRequestProposal(authority, "STUDENT", "u-1", "departure.setState", {
          userId: "u-1",
          action,
        }),
      ).toBe(true);
      expect(
        canRequestProposal(authority, "TUTOR", "u-1", "departure.setState", {
          userId: "u-1",
          action,
        }),
      ).toBe(true);
      expect(
        canRequestProposal(authority, "CREW", "u-1", "departure.setState", {
          userId: "u-1",
          action,
        }),
      ).toBe(true);
      // Non-staff cannot propose departures for another user.
      expect(
        canRequestProposal(authority, "STUDENT", "u-1", "departure.setState", {
          userId: "u-2",
          action,
        }),
      ).toBe(false);
    }
    for (const staffAction of ["REVOKE", "RESTORE"] as const) {
      expect(
        canRequestProposal(authority, "STUDENT", "u-1", "departure.setState", {
          userId: "u-1",
          action: staffAction,
        }),
      ).toBe(false);
    }
    expect(
      canRequestProposal(
        authority,
        "COORDINATOR",
        "coord-1",
        "departure.setState",
        {
          userId: "u-2",
          action: "GRADUATED",
        },
      ),
    ).toBe(true);
  });

  it("rejects VIEWER accounts (including stale non-VIEWER JWT claims) with FORBIDDEN without calling queueProposal", async () => {
    const viewerId = `viewer-${randomUUID()}`;
    mocks.findUniqueUser.mockResolvedValue(
      makeAccount({ id: viewerId, role: "VIEWER" }),
    );
    await expect(
      caller(viewerId, "TUTOR").departure.request({
        action: "GRADUATED",
        expectedRevision: 0,
        explanation: "Graduated",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.queueProposal).not.toHaveBeenCalled();
  });

  it("rejects REVOKE and RESTORE actions with FORBIDDEN", async () => {
    const userId = `student-${randomUUID()}`;
    mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: userId }));
    for (const action of ["REVOKE", "RESTORE"] as const) {
      await expect(
        caller(userId, "STUDENT").departure.request({
          action,
          expectedRevision: 0,
          explanation: "Should fail",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(mocks.queueProposal).not.toHaveBeenCalled();
  });

  it("enforces per-user rate limiting on departure.request and isolates distinct users", async () => {
    const userA = `student-a-${randomUUID()}`;
    const userB = `student-b-${randomUUID()}`;
    mocks.findUniqueUser.mockImplementation(async (args: { where: { id: string } }) =>
      makeAccount({ id: args.where.id }),
    );

    for (let i = 0; i < DEPARTURE_REQUEST_RATE_LIMIT.max; i++) {
      await expect(
        caller(userA, "STUDENT").departure.request({
          action: "TRANSFERRED",
          expectedRevision: 0,
          explanation: `Attempt ${i}`,
        }),
      ).resolves.toMatchObject({ id: "req-1" });
    }
    await expect(
      caller(userA, "STUDENT").departure.request({
        action: "TRANSFERRED",
        expectedRevision: 0,
        explanation: "Attempt over limit",
      }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(mocks.queueProposal).toHaveBeenCalledTimes(
      DEPARTURE_REQUEST_RATE_LIMIT.max,
    );

    // Distinct user has an independent bucket.
    await expect(
      caller(userB, "STUDENT").departure.request({
        action: "GRADUATED",
        expectedRevision: 0,
        explanation: "User B request",
      }),
    ).resolves.toMatchObject({ id: "req-1" });

    // Window expiry restores quota for userA.
    vi.advanceTimersByTime(DEPARTURE_REQUEST_RATE_LIMIT.windowMs);
    await expect(
      caller(userA, "STUDENT").departure.request({
        action: "TRANSFERRED",
        expectedRevision: 0,
        explanation: "After window",
      }),
    ).resolves.toMatchObject({ id: "req-1" });
  });
});
