import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import type { DomainDb } from "~/server/transactions";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { sessionPlanningRouter } from "./session-planning";
import { studentRouter } from "./student";

const testRouter = createTRPCRouter({
  student: studentRouter,
  sessionPlanning: sessionPlanningRouter,
});
const createTestCaller = createCallerFactory(testRouter);

function makeSession(overrides: Partial<Session> & { userId?: string } = {}): Session {
  const userId = overrides.userId ?? "user-1";
  return {
    user: {
      id: userId,
      name: "Synthetic User",
      email: `${userId}@example.test`,
    },
    role: overrides.role ?? "STUDENT",
    tutorId: overrides.tutorId ?? null,
    sessionVersion: overrides.sessionVersion ?? 0,
    historyAccessRevision: overrides.historyAccessRevision ?? 0,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function createRouterMockDb(options?: {
  user?: Record<string, unknown>;
  hasTuteePolicy?: boolean;
  refreshes?: Array<{
    sourceTermId: string;
    state: string;
    executeAt: Date;
    version: number;
    updatedAt: Date;
  }>;
  excuseRows?: Array<{
    id: string;
    cohortId: string;
    tuteeId: string;
    status: "EXCUSED" | "APPROVED" | "PENDING_TUTOR" | "REJECTED";
    isLate: boolean;
    reason: string;
    submittedAt: Date;
    reviewedAt: Date | null;
    reviewNote: string | null;
    cohort: {
      date: string;
      startsAt: Date;
      endsAt: Date;
      participants: Array<{ id: string; tuteeId: string }>;
      plan: {
        id: string;
        termId: string;
        tutorId: string;
        assignments: Array<{
          pairingId: string;
          subject: string;
          tuteeIds: string[];
        }>;
        continuationMembers: Array<{
          pairingId: string;
          tuteeId: string;
          releasedAt: Date | null;
        }>;
        tutor: { englishName: string };
      };
    };
  }>;
}) {
  const userRow = {
    id: "user-1",
    role: "STUDENT",
    tutorId: null,
    studentId: "tutee-1",
    tuteeMember: true,
    tutorAccessRevoked: false,
    canTranslate: false,
    crewStatus: "NONE",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    sessionVersion: 0,
    historyAccessRevision: 0,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
    ...options?.user,
  };

  const tx: Record<string, unknown> = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    auditLog: {
      create: vi.fn().mockResolvedValue({ id: "audit-1" }),
    },
    user: {
      findUnique: vi.fn(async () => userRow),
      findUniqueOrThrow: vi.fn(async () => userRow),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [userRow]),
    },
    schoolDeparture: {
      findUnique: vi.fn(async () => {
        const dep = userRow.schoolDeparture as
          | { reason: string | null; revision: number; observerRevoked: boolean }
          | null;
        return dep ? { userId: userRow.id, ...dep } : null;
      }),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    policyAcceptance: {
      findFirst: vi.fn(async () =>
        options?.hasTuteePolicy ? { id: "acc-tutee-policy" } : null,
      ),
    },
    tutee: {
      findUnique: vi.fn(async () => ({
        id: "tutee-1",
        englishName: "Alice Learner",
        status: "ACTIVE",
        pairings: [],
      })),
    },
    pairing: {
      findMany: vi.fn(async () => []),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => []),
    },
    participantConsolidation: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    disciplinaryCard: {
      findMany: vi.fn(async () => []),
      groupBy: vi.fn(async () => []),
    },
    studentAppeal: {
      findMany: vi.fn(async () => []),
    },
    schoolCalendarDay: {
      findMany: vi.fn(async () => []),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
        ...DEFAULT_PROGRAM_TIMING_SETTINGS,
        timingIntervalsVersion: 1,
      })),
    },
    programFeature: {
      findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
    },
    scheduledProgramRefresh: {
      findMany: vi.fn(async () => options?.refreshes ?? []),
    },
    sessionTuteeExcuse: {
      findMany: vi.fn(async () => options?.excuseRows ?? []),
    },
    sessionTutee: {
      findMany: vi.fn(async () => []),
    },
  };

  return tx as unknown as DomainDb & {
    sessionTuteeExcuse: { findMany: ReturnType<typeof vi.fn> };
  };
}

describe("student.me selfExcuses refresh boundary (#1385) and tuteeOperations policy gate (#1371)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("#1385: excludes unmaterialized ScheduledProgramRefresh selfExcuses without letting >20 suppressed rows starve pre-refresh rows", async () => {
    const refreshExecuteAt = new Date("2099-05-15T00:00:00.000Z");
    const refreshUpdatedAt = new Date("2026-10-01T00:00:00.000Z");

    // 25 newer post-refresh excuses (refreshSuppressed still false in DB!)
    // followed by 3 older pre-refresh excuses (ordered desc by startsAt).
    const postRefreshExcuses = Array.from({ length: 25 }, (_, i) => {
      const day = String(16 + (i % 10)).padStart(2, "0");
      const startsAt = new Date(`2099-05-${day}T07:00:00.000Z`);
      const endsAt = new Date(`2099-05-${day}T08:00:00.000Z`);
      return {
        id: `excuse-post-${i + 1}`,
        cohortId: `cohort-post-${i + 1}`,
        tuteeId: "tutee-1",
        status: "EXCUSED" as const,
        isLate: false,
        reason: `Post-refresh ${i + 1}`,
        submittedAt: refreshUpdatedAt,
        reviewedAt: null,
        reviewNote: null,
        cohort: {
          date: `2099-05-${day}`,
          startsAt,
          endsAt,
          participants: [{ id: `part-post-${i + 1}`, tuteeId: "tutee-1" }],
          plan: {
            id: `plan-post-${i + 1}`,
            termId: "term-1",
            tutorId: "tutor-1",
            assignments: [
              {
                pairingId: `pair-post-${i + 1}`,
                subject: "Math",
                tuteeIds: ["tutee-1"],
              },
            ],
            continuationMembers: [],
            tutor: { englishName: "Bob Tutor" },
          },
        },
      };
    });
    const preRefreshExcuses = [12, 11, 10].map((d, idx) => ({
      id: `excuse-pre-${idx + 1}`,
      cohortId: `cohort-pre-${idx + 1}`,
      tuteeId: "tutee-1",
      status: "EXCUSED" as const,
      isLate: false,
      reason: `Pre-refresh ${idx + 1}`,
      submittedAt: refreshUpdatedAt,
      reviewedAt: null,
      reviewNote: null,
      cohort: {
        date: `2099-05-${d}`,
        startsAt: new Date(`2099-05-${d}T07:00:00.000Z`),
        endsAt: new Date(`2099-05-${d}T08:00:00.000Z`),
        participants: [{ id: `part-pre-${idx + 1}`, tuteeId: "tutee-1" }],
        plan: {
          id: `plan-pre-${idx + 1}`,
          termId: "term-1",
          tutorId: "tutor-1",
          assignments: [
            {
              pairingId: `pair-pre-${idx + 1}`,
              subject: "Physics",
              tuteeIds: ["tutee-1"],
            },
          ],
          continuationMembers: [],
          tutor: { englishName: "Bob Tutor" },
        },
      },
    }));

    const db = createRouterMockDb({
      hasTuteePolicy: true,
      refreshes: [
        {
          sourceTermId: "term-1",
          state: "SCHEDULED",
          executeAt: refreshExecuteAt,
          version: 1,
          updatedAt: refreshUpdatedAt,
        },
      ],
      excuseRows: [...postRefreshExcuses, ...preRefreshExcuses],
    });

    const caller = createTestCaller({
      db: db as never,
      headers: new Headers(),
      session: makeSession({ userId: "user-1", role: "STUDENT" }),
    });

    const result = await caller.student.me({ page: 0 });
    expect(result.selfExcuses.map((e) => e.id)).toEqual([
      "excuse-pre-1",
      "excuse-pre-2",
      "excuse-pre-3",
    ]);
    // Verify the DB query did NOT apply a premature take: 20 before refresh filtering
    const findManyArg = db.sessionTuteeExcuse.findMany.mock.calls[0]?.[0] as
      | { take?: number }
      | undefined;
    expect(findManyArg?.take).toBeUndefined();
  });

  it("#1371: enforces tuteeOperations dual-role tutee-policy gate on tuteeExcuseSummary, excuseTuteeSession, and cancelTuteeSessionExcuse", async () => {
    // Dual-role tutor + tutee WITHOUT tutee-policy acceptance -> PRECONDITION_FAILED
    const unacceptedDualDb = createRouterMockDb({
      user: {
        id: "dual-user",
        role: "TUTOR",
        tutorId: "tutor-1",
        studentId: "tutee-1",
        tuteeMember: true,
      },
      hasTuteePolicy: false,
    });
    const dualCaller = createTestCaller({
      db: unacceptedDualDb as never,
      headers: new Headers(),
      session: makeSession({
        userId: "dual-user",
        role: "TUTOR",
        tutorId: "tutor-1",
      }),
    });

    await expect(
      dualCaller.sessionPlanning.tuteeExcuseSummary({ cohortId: "c-1" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Accept the tutee policy before participating.",
    });
    await expect(
      dualCaller.sessionPlanning.excuseTuteeSession({
        cohortId: "c-1",
        reason: "Sick",
        expectedCohortVersion: 1,
        expectedExcuseVersion: null,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Accept the tutee policy before participating.",
    });
    await expect(
      dualCaller.sessionPlanning.cancelTuteeSessionExcuse({
        cohortId: "c-1",
        expectedCohortVersion: 1,
        expectedExcuseVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Accept the tutee policy before participating.",
    });

    // Dual-role tutor + tutee WITH tutee-policy acceptance passes tuteeOperations gate
    const acceptedDualDb = createRouterMockDb({
      user: {
        id: "dual-user",
        role: "TUTOR",
        tutorId: "tutor-1",
        studentId: "tutee-1",
        tuteeMember: true,
      },
      hasTuteePolicy: true,
    });
    const acceptedDualCaller = createTestCaller({
      db: acceptedDualDb as never,
      headers: new Headers(),
      session: makeSession({
        userId: "dual-user",
        role: "TUTOR",
        tutorId: "tutor-1",
      }),
    });
    const summary = await acceptedDualCaller.sessionPlanning.tuteeExcuseSummary();
    expect(summary.pastExcusedCount).toBe(0);

    // VIEWER and non-tuteeMember tutor rejected with FORBIDDEN
    for (const userOverrides of [
      { id: "viewer-1", role: "VIEWER", tutorId: null, studentId: null, tuteeMember: false },
      { id: "tutor-only", role: "TUTOR", tutorId: "tutor-1", studentId: null, tuteeMember: false },
      {
        id: "departed-tutee",
        role: "STUDENT",
        tutorId: null,
        studentId: "tutee-1",
        tuteeMember: true,
        schoolDeparture: { reason: "Graduated", revision: 1, observerRevoked: false },
      },
    ]) {
      const db = createRouterMockDb({
        user: userOverrides,
        hasTuteePolicy: true,
      });
      const caller = createTestCaller({
        db: db as never,
        headers: new Headers(),
        session: makeSession({
          userId: userOverrides.id,
          role: userOverrides.role as Session["role"],
          tutorId: userOverrides.tutorId,
        }),
      });
      await expect(
        caller.sessionPlanning.tuteeExcuseSummary(),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    // Departed users calling excuse mutations are rejected pre-lock at the trpc middleware boundary
    const departedDb = createRouterMockDb({
      user: {
        id: "departed-both",
        role: "TUTOR",
        tutorId: "tutor-1",
        studentId: "tutee-1",
        tuteeMember: true,
        schoolDeparture: { reason: "Graduated", revision: 1, observerRevoked: false },
      },
      hasTuteePolicy: true,
    });
    const departedTxSpy = (departedDb as unknown as { $transaction: ReturnType<typeof vi.fn> }).$transaction;
    const departedExecSpy = (departedDb as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw;
    const departedCaller = createTestCaller({
      db: departedDb as never,
      headers: new Headers(),
      session: makeSession({
        userId: "departed-both",
        role: "TUTOR",
        tutorId: "tutor-1",
      }),
    });
    const expectedDepartureError = {
      code: "FORBIDDEN",
      message: "School departure is confirmed. Ask Admin or Head to review your return.",
    };
    await expect(
      departedCaller.sessionPlanning.excuseTuteeSession({
        cohortId: "c-1",
        reason: "Sick",
        expectedCohortVersion: 1,
        expectedExcuseVersion: null,
      }),
    ).rejects.toMatchObject(expectedDepartureError);
    await expect(
      departedCaller.sessionPlanning.cancelTuteeSessionExcuse({
        cohortId: "c-1",
        expectedCohortVersion: 1,
        expectedExcuseVersion: 1,
      }),
    ).rejects.toMatchObject(expectedDepartureError);
    await expect(
      departedCaller.sessionPlanning.reviewTuteeSessionExcuse({
        excuseId: "ex-1",
        decision: "APPROVE",
        expectedVersion: 1,
        expectedCohortVersion: 1,
      }),
    ).rejects.toMatchObject(expectedDepartureError);
    expect(departedTxSpy).not.toHaveBeenCalled();
    expect(departedExecSpy).not.toHaveBeenCalled();
  });
});
