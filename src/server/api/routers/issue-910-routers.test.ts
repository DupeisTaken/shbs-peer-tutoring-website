import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type * as FeaturesModule from "~/server/program/features";
import type * as PatrolCreditModule from "~/server/crew/patrol-credit";
import type * as PolicyAcceptanceModule from "~/server/policy-acceptance";
import type * as RequestReviewModule from "~/server/request-review";

const mocks = vi.hoisted(() => ({
  syncSessionFlag: vi.fn<(_tx: unknown, sessionId: string) => Promise<void>>(),
  syncSessionFlags:
    vi.fn<(_tx: unknown, sessionIds: readonly string[]) => Promise<void>>(),
  assertFeatureEnabled: vi.fn(),
  lockApplicationReview: vi.fn(),
  lockPatrolCreditOwner: vi.fn(),
  eligiblePatrolCredit: vi.fn(),
  reservePatrolEvidence: vi.fn(),
  getActivePeriodOrNull: vi.fn(),
  getProgramTimeZone: vi.fn(),
  notifyTutors: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/crew/flags", () => ({
  syncSessionFlag: mocks.syncSessionFlag,
  syncSessionFlags: mocks.syncSessionFlags,
}));
vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<typeof FeaturesModule>();
  return {
    ...actual,
    assertFeatureEnabled: mocks.assertFeatureEnabled,
    getFeatures: vi.fn().mockResolvedValue({ CREW: true, INTERVIEWS: true }),
  };
});
vi.mock("~/server/request-review", async (importOriginal) => {
  const actual = await importOriginal<typeof RequestReviewModule>();
  return {
    ...actual,
    lockApplicationReview: mocks.lockApplicationReview,
  };
});
vi.mock("~/server/crew/patrol-credit", async (importOriginal) => {
  const actual = await importOriginal<typeof PatrolCreditModule>();
  return {
    ...actual,
    lockPatrolCreditOwner: mocks.lockPatrolCreditOwner,
    eligiblePatrolCredit: mocks.eligiblePatrolCredit,
    reservePatrolEvidence: mocks.reservePatrolEvidence,
  };
});
vi.mock("~/server/period", () => ({
  getActivePeriodOrNull: mocks.getActivePeriodOrNull,
}));
vi.mock("~/server/program/timezone", () => ({
  getProgramTimeZone: mocks.getProgramTimeZone,
}));
vi.mock("~/server/notifications/create", () => ({
  notifyTutors: mocks.notifyTutors,
}));
vi.mock("~/server/policy-acceptance", async (importOriginal) => {
  const actual = await importOriginal<typeof PolicyAcceptanceModule>();
  return {
    ...actual,
    lockPolicy: vi.fn().mockResolvedValue(undefined),
    requirePolicy: vi.fn().mockResolvedValue(undefined),
    accountPolicyIds: vi.fn().mockResolvedValue(["user-1"]),
    findAccountPolicy: vi.fn().mockResolvedValue({ id: "pa-1" }),
  };
});

import { createCaller } from "../root";

function session(overrides: Partial<Session> = {}): Session {
  return {
    user: { id: "user-1", name: "Test User", email: "user@example.test" },
    role: "HEAD",
    tutorId: "tutor-1",
    historyAccessRevision: 0,
    expires: "2099-01-01",
    ...overrides,
  };
}

const auditStub = () => ({
  $executeRaw: vi.fn().mockResolvedValue(0),
  $queryRaw: vi.fn().mockResolvedValue([]),
  programSettings: {
    findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }),
  },
  tutor: {
    findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }),
  },
  auditLog: {
    create: vi.fn().mockResolvedValue({ id: "audit-1" }),
    update: vi.fn().mockResolvedValue({ id: "audit-1" }),
  },
});

describe("Issue #910 crew & tutor router integrity fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.assertFeatureEnabled.mockResolvedValue(undefined);
    mocks.lockApplicationReview.mockResolvedValue(undefined);
    mocks.lockPatrolCreditOwner.mockResolvedValue(["crew-1"]);
    mocks.eligiblePatrolCredit.mockResolvedValue(true);
    mocks.reservePatrolEvidence.mockResolvedValue(undefined);
    mocks.getActivePeriodOrNull.mockResolvedValue({ termId: "term-1" });
    mocks.getProgramTimeZone.mockResolvedValue("Asia/Shanghai");
  });

  it("crew.submitPatrol matches non-midnight Session.date via lt nextDayStart and sorts sessions by id asc before syncSessionFlag", async () => {
    const observedAt = new Date();
    const sessionFindMany = vi.fn().mockResolvedValue([
      { id: "session-a" },
      { id: "session-b" },
    ]);
    const crewAccount = {
      id: "crew-1",
      role: "CREW",
      crewStatus: "ACTIVE",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      schoolDeparture: null,
    };
    const tx = {
      __isTx: true,
      ...auditStub(),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "room-1" }]),
      user: {
        findUnique: vi.fn().mockResolvedValue(crewAccount),
      },
      patrol: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "patrol-1" }),
      },
      room: {
        findMany: vi.fn().mockResolvedValue([{ id: "room-1" }]),
      },
      session: {
        findMany: sessionFindMany,
      },
    };
    const db = {
      ...auditStub(),
      user: {
        findUnique: vi.fn().mockResolvedValue(crewAccount),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };

    const caller = createCaller({
      db: db as never,
      headers: new Headers(),
      session: session({
        user: { id: "crew-1", name: "Crew", email: "crew@example.test" },
        role: "CREW",
        tutorId: null,
      }),
    });

    const result = await caller.crew.submitPatrol({
      submissionKey: randomUUID(),
      observations: [{ roomId: "room-1", headcount: "TWO", observedAt }],
    });

    expect(result).toEqual({ ok: true, id: "patrol-1", hours: 0.5 });
    expect(sessionFindMany).toHaveBeenCalledTimes(1);
    const queryArg = sessionFindMany.mock.calls[0]?.[0] as {
      where: { date: { gte: Date; lt: Date } };
      orderBy: { id: string };
    };
    expect(queryArg.orderBy).toEqual({ id: "asc" });
    expect(queryArg.where.date.lt).toBeInstanceOf(Date);
    expect(
      queryArg.where.date.lt.getTime() - queryArg.where.date.gte.getTime(),
    ).toBe(24 * 60 * 60 * 1000);
    expect(mocks.syncSessionFlags).toHaveBeenCalledTimes(1);
    expect(mocks.syncSessionFlags.mock.calls[0]?.[1]).toEqual([
      "session-a",
      "session-b",
    ]);
  });

  it.each(["ACCEPTED", "REJECTED", "RECALLED"] as const)(
    "tutor.setInterviewTime rejects %s applications with CONFLICT",
    async (status) => {
      const updatedAt = new Date("2026-11-21T00:00:00Z");
      const chairAccount = {
        id: "user-1",
        role: "HEAD",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        sessionVersion: 0,
        historyAccessRevision: 0,
        schoolDeparture: null,
        tutor: { id: "tutor-1", status: "ACTIVE" },
      };
      const tx = {
        ...auditStub(),
        interviewAssignment: {
          findUnique: vi.fn().mockResolvedValue({ isHead: true }),
        },
        user: {
          findUnique: vi.fn().mockResolvedValue(chairAccount),
        },
        tutorApplication: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            status,
            invalidatedAt: null,
            updatedAt,
          }),
          update: vi.fn(),
        },
      };
      const db = {
        ...auditStub(),
        user: {
          findUnique: vi.fn().mockResolvedValue(chairAccount),
        },
        $transaction: vi.fn(
          async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
        ),
      };

      const caller = createCaller({
        db: db as never,
        headers: new Headers(),
        session: session(),
      });

      await expect(
        caller.tutor.setInterviewTime({
          applicationId: "app-1",
          interviewAt: new Date("2026-11-22T06:00:00Z"),
          expectedUpdatedAt: updatedAt,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(tx.tutorApplication.update).not.toHaveBeenCalled();
    },
  );

  it("tutor.setInterviewTime enforces optimistic expectedUpdatedAt CAS", async () => {
    const currentUpdatedAt = new Date("2026-11-21T01:00:00Z");
    const staleUpdatedAt = new Date("2026-11-21T00:00:00Z");
    const chairAccount = {
      id: "user-1",
      role: "HEAD",
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      schoolDeparture: null,
      tutor: { id: "tutor-1", status: "ACTIVE" },
    };
    const tx = {
      ...auditStub(),
      interviewAssignment: {
        findUnique: vi.fn().mockResolvedValue({ isHead: true }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(chairAccount),
      },
      tutorApplication: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          status: "INTERVIEW",
          invalidatedAt: null,
          updatedAt: currentUpdatedAt,
        }),
        update: vi.fn().mockResolvedValue({
          id: "app-1",
          name: "Applicant",
          interviewAt: new Date("2026-11-22T06:00:00Z"),
        }),
      },
    };
    const db = {
      ...auditStub(),
      user: {
        findUnique: vi.fn().mockResolvedValue(chairAccount),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };

    const caller = createCaller({
      db: db as never,
      headers: new Headers(),
      session: session(),
    });

    await expect(
      caller.tutor.setInterviewTime({
        applicationId: "app-1",
        interviewAt: new Date("2026-11-22T06:00:00Z"),
        expectedUpdatedAt: staleUpdatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tx.tutorApplication.update).not.toHaveBeenCalled();

    await caller.tutor.setInterviewTime({
      applicationId: "app-1",
      interviewAt: new Date("2026-11-22T06:00:00Z"),
      expectedUpdatedAt: currentUpdatedAt,
    });
    expect(tx.tutorApplication.update).toHaveBeenCalledTimes(1);
  });

  it("tutor.castInterviewVote passes tx (not outer ctx.db) to assertFeatureEnabled", async () => {
    const tutorAccount = {
      id: "user-1",
      role: "TUTOR",
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      schoolDeparture: null,
      tutor: { id: "tutor-1", status: "ACTIVE" },
    };
    const tx = {
      __isTx: true,
      ...auditStub(),
      user: {
        findUnique: vi.fn().mockResolvedValue(tutorAccount),
      },
      tutorApplication: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "app-1",
          status: "INTERVIEW",
          invalidatedAt: null,
        }),
      },
      interviewAssignment: {
        findUnique: vi.fn().mockResolvedValue({ tutorId: "tutor-1" }),
        findMany: vi.fn().mockResolvedValue([{ tutorId: "tutor-1", isHead: false }]),
      },
      interviewVote: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockResolvedValue({
          applicationId: "app-1",
          tutorId: "tutor-1",
          accept: true,
          comment: null,
        }),
      },
    };
    const db = {
      ...auditStub(),
      user: {
        findUnique: vi.fn().mockResolvedValue(tutorAccount),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    };

    const caller = createCaller({
      db: db as never,
      headers: new Headers(),
      session: session({ role: "TUTOR" }),
    });

    await caller.tutor.castInterviewVote({
      applicationId: "app-1",
      accept: true,
    });

    expect(mocks.assertFeatureEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.assertFeatureEnabled.mock.calls[0]?.[1]).toBe("INTERVIEWS");
    expect(mocks.assertFeatureEnabled.mock.calls[0]?.[0]).not.toBe(db);
    expect(
      (mocks.assertFeatureEnabled.mock.calls[0]?.[0] as { __isTx?: boolean })
        .__isTx,
    ).toBe(true);
  });
});
