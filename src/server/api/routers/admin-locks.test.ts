import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { PrismaClient } from "../../../../generated/prisma";

const events: string[] = [];

const mocks = vi.hoisted(() => ({
  lockUsernameNamespace: vi.fn(),
  lockEntity: vi.fn(),
  lockApplicationReview: vi.fn(),
  resolvePromotionProfileLockIds: vi.fn(),
  reconcileApplicationPrelocked: vi.fn(),
  validatePanel: vi.fn(),
  recordAudit: vi.fn(),
  notifyUsers: vi.fn(),
  notifyTutors: vi.fn(),
  reconcileManagementReviewNotifications: vi.fn(),
  requireSchoolParticipation: vi.fn(),
  requireParticipantSourceParticipation: vi.fn(),
  preserveHistoricalAcademics: vi.fn(),
  initializeAccountAcademics: vi.fn(),
  updateAccountProfile: vi.fn(),
  ensureUserUsername: vi.fn(),
  ensureNameFallbackForRole: vi.fn(),
  verifyPasswordConfirmation: vi.fn(),
  verifyPasswordConfirmationAsync: vi.fn(),
  assertFeatureEnabled: vi.fn(),
  getFeatures: vi.fn(),
  getProgramTimeZone: vi.fn(),
  beginAdmissionRecoveryCapture: vi.fn(),
  finishAdmissionRecoveryCapture: vi.fn(),
  clearInterviewHours: vi.fn(),
  canonicalUsername: vi.fn(),
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/auth/username", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockUsernameNamespace: mocks.lockUsernameNamespace,
    ensureUserUsername: mocks.ensureUserUsername,
    canonicalUsername: mocks.canonicalUsername,
  };
});
vi.mock("~/server/auth/password-confirmation", () => ({
  verifyPasswordConfirmation: mocks.verifyPasswordConfirmation,
  verifyPasswordConfirmationAsync: mocks.verifyPasswordConfirmationAsync,
}));
vi.mock("~/server/request-invalidity", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockApplicationReview: mocks.lockApplicationReview,
    assertRequestProcessable: vi.fn(),
  };
});
vi.mock("~/server/request-review", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockApplicationReview: mocks.lockApplicationReview,
    assertRequestProcessable: vi.fn(),
  };
});
vi.mock("~/server/tutors/promote", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolvePromotionProfileLockIds: mocks.resolvePromotionProfileLockIds,
  };
});
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    reconcileApplicationPrelocked: mocks.reconcileApplicationPrelocked,
  };
});
vi.mock("~/server/interviews", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    validatePanel: mocks.validatePanel,
  };
});
vi.mock("~/server/audit/log", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    recordAudit: mocks.recordAudit,
  };
});
vi.mock("~/server/notifications/create", () => ({
  notifyUsers: mocks.notifyUsers,
  notifyTutors: mocks.notifyTutors,
  notifyAdmins: vi.fn(),
}));
vi.mock("~/server/notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications:
    mocks.reconcileManagementReviewNotifications,
}));
vi.mock("~/server/school-departure", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requireSchoolParticipation: mocks.requireSchoolParticipation,
  };
});
vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation:
    mocks.requireParticipantSourceParticipation,
}));
vi.mock("~/server/historical-academics", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
  };
});
vi.mock("~/server/academics", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    initializeAccountAcademics: mocks.initializeAccountAcademics,
  };
});
vi.mock("~/server/account-profile", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    updateAccountProfile: mocks.updateAccountProfile,
  };
});
vi.mock("~/server/program/name-fields", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    ensureNameFallbackForRole: mocks.ensureNameFallbackForRole,
  };
});
vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertFeatureEnabled: mocks.assertFeatureEnabled,
    getFeatures: mocks.getFeatures,
  };
});
vi.mock("~/server/program/time-zone", () => ({
  getProgramTimeZone: mocks.getProgramTimeZone,
}));
vi.mock("~/server/recovery/capture", () => ({
  beginAdmissionRecoveryCapture: mocks.beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture: mocks.finishAdmissionRecoveryCapture,
}));
vi.mock("~/server/interview-hours", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    clearInterviewHours: mocks.clearInterviewHours,
  };
});
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: async <T>(db: unknown, fn: (tx: unknown) => Promise<T>) =>
      fn(db),
    lockEntity: mocks.lockEntity,
  };
});
vi.mock("~/server/session-planning", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    invalidateSessionPlansForPairings:
      mocks.invalidateSessionPlansForPairings,
  };
});

import { createCaller } from "../root";

function adminSession(id = "user-m-actor", role: "ADMIN" | "HEAD" = "ADMIN"): Session {
  return {
    user: { id, name: "Admin Actor", email: "admin@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 0,
    expires: "2099-01-01",
  };
}

interface MockState {
  actor: Record<string, unknown>;
  target: Record<string, unknown>;
  emailMatchedTutor: {
    id: string;
    user: { id: string } | null;
    retainedOwner: { userId: string } | null;
  } | null;
  emailMatchedTutors?: ReadonlyArray<{
    id: string;
    user: { id: string } | null;
    retainedOwner: { userId: string } | null;
  }>;
  historyOwnership: { readerUserId: string | null } | null;
  consolidation: { active: boolean } | null;
  demotedCount: number;
  updatedAt: Date;
}

function makeAdminTx(overrides: Partial<MockState> = {}) {
  const updatedAt = overrides.updatedAt ?? new Date("2026-05-01T10:00:00Z");
  const preLockActor = {
    id: (overrides.actor?.id as string | undefined) ?? "user-m-actor",
    name: "Admin Actor",
    username: "adminactor",
    role: "ADMIN",
    historyAccessRevision: 0,
    passwordHash: "scrypt$hash",
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    tutorId: null as string | null,
  };
  const actor = {
    ...preLockActor,
    ...overrides.actor,
  };
  const target = {
    id: "user-a-target",
    name: "Target User",
    firstName: "Target",
    lastName: "User",
    legacyName: null,
    email: "target@example.test",
    username: "tuser",
    role: "VIEWER",
    historyAccessRevision: 0,
    tutorId: null as string | null,
    tutor: null,
    tutorAccessRevoked: false,
    tuteeMember: false,
    canTranslate: false,
    crewStatus: null,
    suspendedAt: new Date("2026-04-01T00:00:00Z") as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    refreshAuthorityRevision: 3,
    ...overrides.target,
  };
  const state: MockState = {
    actor,
    target,
    emailMatchedTutor: overrides.emailMatchedTutor ?? null,
    emailMatchedTutors: overrides.emailMatchedTutors,
    historyOwnership: overrides.historyOwnership ?? null,
    consolidation: overrides.consolidation ?? null,
    demotedCount: overrides.demotedCount ?? 1,
    updatedAt,
  };

  // Middleware reads actor before locks; switch to post-lock actor once locks are taken
  // to simulate concurrent suspension/voiding/demotion while waiting for locks.
  const userById = (id: string) => {
    if (id === state.target.id && state.target.id !== state.actor.id) {
      return state.target;
    }
    return events.length > 0 ? state.actor : preLockActor;
  };

  const tx = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes('FROM "User"')) {
        const mode = sql.includes("FOR UPDATE") ? "UPDATE" : "SHARE";
        events.push(`user:${String(values[0])}:${mode}`);
      } else if (sql.includes('FROM "AccountAppeal"')) {
        events.push(`appeal:${String(values[0])}:UPDATE`);
      }
      return [];
    }),
    $transaction: vi.fn(async (fn: (inner: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id ? userById(where.id) : null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) =>
        userById(where.id),
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => ({
        ...userById(where.id),
        ...data,
      })),
    },
    accountAppeal: {
      findUnique: vi.fn(async () => ({
        id: "appeal-1",
        state: "PENDING",
        userId: state.target.id as string,
        createdAt: new Date("2026-04-02T00:00:00Z"),
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "appeal-1",
        state: "PENDING",
        userId: state.target.id as string,
        createdAt: new Date("2026-04-02T00:00:00Z"),
      })),
      findMany: vi.fn(async () => [{ id: "appeal-1" }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; email?: string } }) => {
        if (where.email !== undefined) return state.emailMatchedTutor;
        return {
          id: where.id ?? "tutor-1",
          status: "OPTED_OUT",
          englishName: "Opted Tutor",
        };
      }),
      findMany: vi.fn(async () =>
        state.emailMatchedTutors ??
        (state.emailMatchedTutor ? [state.emailMatchedTutor] : []),
      ),
      count: vi.fn(async () => 3),
      update: vi.fn(async () => ({ id: "tutor-1", status: "ACTIVE" })),
      create: vi.fn(async () => ({ id: "tutor-new" })),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => state.historyOwnership),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => state.consolidation),
    },
    term: {
      findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
    },
    pairing: {
      findMany: vi.fn(async () => [
        {
          id: "pairing-1",
          groupId: null,
          scheduleConfirmed: false,
          roomId: null,
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [{ tuteeId: "tutee-solo" }, { tuteeId: "tutee-multi" }],
        },
      ]),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingTutee: {
      deleteMany: vi.fn(async () => ({ count: 2 })),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => [{ sourcePairingId: "superseded-1" }]),
    },
    pairingGroup: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    tutee: {
      updateMany: vi.fn(async (_args?: unknown) => ({
        count: state.demotedCount,
      })),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => ({
        id: "app-1",
        type: "INITIAL",
        name: "Alex Applicant",
        status: "PENDING",
        invalidatedAt: null,
        decidedAt: null,
        interviewers: [],
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "app-1",
        name: "Alex Applicant",
        type: "INITIAL",
        status: "PENDING",
        invalidatedAt: null,
        updatedAt: state.updatedAt,
        interviewers: [],
        votes: [],
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      delete: vi.fn(async () => ({ id: "app-1", name: "Alex Applicant" })),
    },
    registrationCode: {
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    interviewVote: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    interviewAssignment: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 3 })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };
  return { tx: tx as unknown as PrismaClient, raw: tx, updatedAt: state.updatedAt };
}

describe("admin router lock order, actor authority, tutor-link, and requeue invariants (#1036, #1047, #1058, #1067, #1073)", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    mocks.lockUsernameNamespace.mockImplementation(async () => {
      events.push("username-namespace");
    });
    mocks.lockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      events.push(`entity:${key}`);
    });
    mocks.lockApplicationReview.mockImplementation(
      async (_tx: unknown, id: string) => {
        events.push(`application-review:${id}`);
      },
    );
    mocks.resolvePromotionProfileLockIds.mockResolvedValue(["user-a-applicant"]);
    mocks.reconcileApplicationPrelocked.mockResolvedValue(undefined);
    mocks.validatePanel.mockResolvedValue(undefined);
    mocks.verifyPasswordConfirmation.mockReturnValue(true);
    mocks.verifyPasswordConfirmationAsync.mockResolvedValue(true);
    mocks.assertFeatureEnabled.mockResolvedValue(undefined);
    mocks.getFeatures.mockResolvedValue({ INTERVIEWS: false, CREW: true });
    mocks.getProgramTimeZone.mockResolvedValue("Asia/Shanghai");
    mocks.beginAdmissionRecoveryCapture.mockResolvedValue("rec-1");
    mocks.finishAdmissionRecoveryCapture.mockResolvedValue(undefined);
    mocks.clearInterviewHours.mockResolvedValue(undefined);
    mocks.canonicalUsername.mockResolvedValue("tuser");
  });

  it("decideAppeal passes actorId into lockAccountAppealDecisionReview so account-profile precedes sorted User locks (#1073)", async () => {
    const { tx } = makeAdminTx();
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.decideAppeal({
      appealId: "appeal-1",
      action: "APPROVE",
      expectedAuthorityRevision: 3,
    });

    expect(events).toEqual([
      "username-namespace",
      "entity:program:leadership",
      "entity:account-profile:user-a-target",
      "user:user-a-target:UPDATE",
      "user:user-m-actor:SHARE",
      "appeal:appeal-1:UPDATE",
    ]);
  });

  it("setMemberships acquires program:period -> username-namespace -> program:leadership -> account-profile -> sorted User locks without self-upgrade (#1073)", async () => {
    const { tx } = makeAdminTx({
      actor: { id: "user-self", role: "ADMIN" },
      target: { id: "user-self", role: "ADMIN", suspendedAt: null },
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-self"),
    });

    await caller.admin.setMemberships({
      userId: "user-self",
      confirmPassword: "Password123!",
      membership: {
        rank: "ADMIN",
        viewer: false,
        tutor: false,
        tutee: false,
        translator: true,
        crew: false,
      },
    });

    expect(events[0]).toBe("entity:program:period");
    expect(events.indexOf("entity:program:leadership")).toBeLessThan(
      events.indexOf("entity:account-profile:user-self"),
    );
    expect(events.filter((e) => e.startsWith("user:user-self:"))).toEqual([
      "user:user-self:UPDATE",
    ]);
  });

  it("setUserCanTranslate, suspendUser, reinstateUser, and setUserCanTutor acquire account-profile before sorted User locks and program:period on setUserCanTutor (#1073)", async () => {
    // setUserCanTranslate
    {
      events.length = 0;
      const { tx } = makeAdminTx({
        target: { id: "user-a-target", role: "STUDENT", suspendedAt: null },
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.setUserCanTranslate({
        userId: "user-a-target",
        canTranslate: true,
      });
      expect(events).toEqual([
        "username-namespace",
        "entity:program:leadership",
        "username-namespace",
        "entity:account-profile:user-a-target",
        "user:user-a-target:UPDATE",
        "user:user-z-actor:SHARE",
      ]);
    }

    // suspendUser
    {
      events.length = 0;
      const { tx } = makeAdminTx({ target: { id: "user-a-target", role: "VIEWER" } });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.suspendUser({ userId: "user-a-target" });
      expect(events).toEqual([
        "username-namespace",
        "entity:program:leadership",
        "username-namespace",
        "entity:account-profile:user-a-target",
        "user:user-a-target:UPDATE",
        "user:user-z-actor:SHARE",
      ]);
    }

    // reinstateUser
    {
      events.length = 0;
      const { tx } = makeAdminTx({ target: { id: "user-a-target", role: "VIEWER" } });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.reinstateUser({ userId: "user-a-target" });
      expect(events).toEqual([
        "username-namespace",
        "entity:program:leadership",
        "username-namespace",
        "entity:account-profile:user-a-target",
        "user:user-a-target:UPDATE",
        "user:user-z-actor:SHARE",
      ]);
    }

    // setUserCanTutor (includes program:period first)
    {
      events.length = 0;
      const { tx } = makeAdminTx({
        target: { id: "user-a-target", role: "ADMIN", suspendedAt: null },
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.setUserCanTutor({
        userId: "user-a-target",
        canTutor: false,
      });
      expect(events).toEqual([
        "entity:program:period",
        "username-namespace",
        "entity:account-profile:user-a-target",
        "user:user-a-target:UPDATE",
        "user:user-z-actor:SHARE",
      ]);
    }
  });

  it("setApplicationStatus and assignInterviewers lock account-profile -> sorted User -> application-review before reconcileApplicationPrelocked (#1058)", async () => {
    // setApplicationStatus (ACCEPTED)
    {
      events.length = 0;
      const { tx, updatedAt } = makeAdminTx();
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.setApplicationStatus({
        id: "app-1",
        status: "ACCEPTED",
        expectedUpdatedAt: updatedAt,
      });
      expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledWith(
        expect.anything(),
        "app-1",
        ["user-a-applicant"],
        { id: "user-z-actor", name: "Admin Actor" },
      );
      expect(events.indexOf("entity:account-profile:user-a-applicant")).toBeLessThan(
        events.indexOf("user:user-a-applicant:UPDATE"),
      );
      expect(events.indexOf("user:user-a-applicant:UPDATE")).toBeLessThan(
        events.indexOf("user:user-z-actor:SHARE"),
      );
      expect(events.indexOf("user:user-z-actor:SHARE")).toBeLessThan(
        events.indexOf("entity:planned-room-schedule"),
      );
      expect(events.indexOf("entity:planned-room-schedule")).toBeLessThan(
        events.indexOf("entity:session-planning"),
      );
      expect(events.indexOf("entity:session-planning")).toBeLessThan(
        events.indexOf("application-review:app-1"),
      );
    }

    // assignInterviewers
    {
      events.length = 0;
      const { tx, updatedAt } = makeAdminTx();
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await caller.admin.assignInterviewers({
        applicationId: "app-1",
        tutorIds: ["t1", "t2", "t3"],
        headTutorId: "t1",
        expectedUpdatedAt: updatedAt,
      });
      expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledWith(
        expect.anything(),
        "app-1",
        ["user-a-applicant"],
      );
      expect(events.indexOf("entity:account-profile:user-a-applicant")).toBeLessThan(
        events.indexOf("entity:planned-room-schedule"),
      );
      expect(events.indexOf("user:user-z-actor:SHARE")).toBeLessThan(
        events.indexOf("entity:planned-room-schedule"),
      );
      expect(events.indexOf("entity:planned-room-schedule")).toBeLessThan(
        events.indexOf("entity:session-planning"),
      );
      expect(events.indexOf("entity:session-planning")).toBeLessThan(
        events.indexOf("application-review:app-1"),
      );
    }

    // assignInterviewers rejects concurrently voided or demoted-to-COORDINATOR actor on INITIAL application (#1047)
    for (const actorOverride of [
      { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") },
      { role: "COORDINATOR" },
    ]) {
      events.length = 0;
      const { tx, updatedAt } = makeAdminTx({ actor: actorOverride });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });
      await expect(
        caller.admin.assignInterviewers({
          applicationId: "app-1",
          tutorIds: ["t1", "t2", "t3"],
          headTutorId: "t1",
          expectedUpdatedAt: updatedAt,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("deleteApplication and requeueTutorTutees enforce canonical locks and reject recovery-voided/revoked actors (#1047) and requeueTutorTutees returns exact demoted count (#1036)", async () => {
    // deleteApplication rejects recovery-voided actor
    {
      events.length = 0;
      const { tx } = makeAdminTx({
        actor: { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") },
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession(),
      });
      await expect(
        caller.admin.deleteApplication({ id: "app-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(events).toEqual(["username-namespace", "user:user-m-actor:SHARE"]);
    }

    // requeueTutorTutees rejects suspended actor after program:period -> username-namespace
    {
      events.length = 0;
      const { tx } = makeAdminTx({
        actor: { suspendedAt: new Date("2026-05-01T00:00:00Z") },
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession(),
      });
      await expect(
        caller.admin.requeueTutorTutees({ tutorId: "tutor-1" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(events).toEqual([
        "entity:program:period",
        "username-namespace",
        "user:user-m-actor:SHARE",
      ]);
    }

    // requeueTutorTutees preserves multi-tutor tutees via canonical predicate, excludes superseded pairings (#1325),
    // acquires canonical locks (#1330), and returns exact demoted count (1 of 2)
    {
      events.length = 0;
      const { tx, raw } = makeAdminTx({ demotedCount: 1 });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession(),
      });
      mocks.invalidateSessionPlansForPairings.mockClear();
      const res = await caller.admin.requeueTutorTutees({ tutorId: "tutor-1" });
      expect(res).toEqual({ ok: true, requeued: 1 });
      expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-1"],
        expect.any(Date),
        { prelockedUsers: true },
      );
      expect(events).toEqual([
        "entity:program:period",
        "username-namespace",
        "user:user-m-actor:SHARE",
        "entity:planned-room-schedule",
        "entity:session-planning",
        "entity:tutor:tutor-1",
        "entity:tutee:tutee-multi",
        "entity:tutee:tutee-solo",
      ]);
      expect(raw.pairing.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            tutorId: "tutor-1",
            termId: "term-1",
            id: { notIn: ["superseded-1"] },
          },
        }),
      );
      const updateCall = raw.tutee.updateMany.mock.calls[0]?.[0] as
        | {
            where?: {
              id?: { in?: string[] };
              status?: string;
              pairings?: {
                none?: {
                  pairing?: { id?: { notIn?: string[] }; term?: { active?: boolean } };
                };
              };
            };
            data?: { status?: string };
          }
        | undefined;
      expect(updateCall?.where?.id).toEqual({ in: ["tutee-multi", "tutee-solo"] });
      expect(updateCall?.where?.status).toBe("ACTIVE");
      expect(updateCall?.where?.pairings?.none?.pairing?.id).toEqual({
        notIn: ["superseded-1"],
      });
      expect(updateCall?.where?.pairings?.none?.pairing?.term).toEqual({
        active: true,
      });
      expect(updateCall?.data).toEqual({ status: "PENDING" });
    }
  });

  it("setUserCanTutor(canTutor: false) with linked tutorId acquires scheduling, tutor, and sorted tutee locks strictly before User/Tutor row updates (#1330)", async () => {
    events.length = 0;
    const { tx, raw } = makeAdminTx({
      target: {
        id: "user-a-target",
        role: "ADMIN",
        tutorId: "tutor-linked",
        suspendedAt: null,
      },
    });
    raw.user.update.mockImplementation(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      events.push(`write:user.update:${where.id}`);
      return { id: where.id, ...data };
    });
    raw.tutor.update.mockImplementation(async () => {
      events.push("write:tutor.update:tutor-linked");
      return { id: "tutor-linked", status: "ARCHIVED" };
    });

    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-z-actor"),
    });
    mocks.invalidateSessionPlansForPairings.mockClear();
    const res = await caller.admin.setUserCanTutor({
      userId: "user-a-target",
      canTutor: false,
    });
    expect(res).toEqual({ ok: true, linked: false });
    expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
      expect.anything(),
      ["pairing-1"],
      expect.any(Date),
      { prelockedUsers: true },
    );
    expect(events).toEqual([
      "entity:program:period",
      "username-namespace",
      "entity:account-profile:user-a-target",
      "user:user-a-target:UPDATE",
      "user:user-z-actor:SHARE",
      "entity:planned-room-schedule",
      "entity:session-planning",
      "entity:tutor:tutor-linked",
      "entity:tutee:tutee-multi",
      "entity:tutee:tutee-solo",
      "write:user.update:user-a-target",
      "write:tutor.update:tutor-linked",
    ]);
    expect(raw.pairing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tutorId: "tutor-linked",
          termId: "term-1",
          id: { notIn: ["superseded-1"] },
        },
      }),
    );
    expect(raw.pairingTutee.deleteMany).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["pairing-1"] },
        tuteeId: { in: ["tutee-multi", "tutee-solo"] },
      },
    });
  });

  it.each([
    [
      "another live User",
      {
        emailMatchedTutor: {
          id: "tutor-legacy",
          user: { id: "user-other" },
          retainedOwner: null,
        },
      },
    ],
    [
      "different retainedOwner",
      {
        emailMatchedTutor: {
          id: "tutor-legacy",
          user: null,
          retainedOwner: { userId: "user-other" },
        },
      },
    ],
    [
      "different historyRowOwnership",
      {
        emailMatchedTutor: {
          id: "tutor-legacy",
          user: null,
          retainedOwner: null,
        },
        historyOwnership: { readerUserId: "user-other" },
      },
    ],
    [
      "quarantined historyRowOwnership (readerUserId: null)",
      {
        emailMatchedTutor: {
          id: "tutor-legacy",
          user: null,
          retainedOwner: null,
        },
        historyOwnership: { readerUserId: null },
      },
    ],
    [
      "active participantConsolidation",
      {
        emailMatchedTutor: {
          id: "tutor-legacy",
          user: null,
          retainedOwner: null,
        },
        consolidation: { active: true },
      },
    ],
    [
      "multiple case-variant Tutor rows",
      {
        emailMatchedTutors: [
          { id: "tutor-legacy-1", user: null, retainedOwner: null },
          { id: "tutor-legacy-2", user: null, retainedOwner: null },
        ],
      },
    ],
  ] as const)(
    "setUserCanTutor refuses email-matched Tutor owned by %s with CONFLICT (#1067)",
    async (_label, overrides) => {
      const { tx, raw } = makeAdminTx({
        target: {
          id: "user-a-target",
          role: "ADMIN",
          tutorId: null,
          suspendedAt: null,
        },
        ...overrides,
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-z-actor"),
      });

      await expect(
        caller.admin.setUserCanTutor({
          userId: "user-a-target",
          canTutor: true,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(raw.tutor.update).not.toHaveBeenCalled();
      expect(raw.tutor.create).not.toHaveBeenCalled();
      expect(raw.user.update).not.toHaveBeenCalled();
    },
  );
});
