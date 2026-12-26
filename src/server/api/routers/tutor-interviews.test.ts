import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { PrismaClient } from "../../../../generated/prisma";

const events: string[] = [];

const mocks = vi.hoisted(() => ({
  assertFeatureEnabled: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  lockApplicationReview: vi.fn(),
  resolveApplicationReconcileProfileLockIds: vi.fn(),
  reconcileApplicationPrelocked: vi.fn(),
  reconcileApplication: vi.fn(),
  validateInterviewDecision: vi.fn(),
  beginAdmissionRecoveryCapture: vi.fn(),
  finishAdmissionRecoveryCapture: vi.fn(),
  recordInterviewApprovalService: vi.fn(),
  getProgramTimeZone: vi.fn(),
  notifyTutors: vi.fn(),
  notifyAdmins: vi.fn(),
  notifyUsers: vi.fn(),
  lockEntity: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertFeatureEnabled: mocks.assertFeatureEnabled,
    getFeatures: vi.fn().mockResolvedValue({ INTERVIEWS: true, CREW: true }),
  };
});
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/auth/username", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockUsernameNamespace: mocks.lockUsernameNamespace,
  };
});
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
vi.mock("~/server/tutors/application-status", () => ({
  reconcileApplication: mocks.reconcileApplication,
  reconcileApplicationPrelocked: mocks.reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds:
    mocks.resolveApplicationReconcileProfileLockIds,
}));
vi.mock("~/server/interviews", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    validateInterviewDecision: mocks.validateInterviewDecision,
  };
});
vi.mock("~/server/recovery/capture", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    beginAdmissionRecoveryCapture: mocks.beginAdmissionRecoveryCapture,
    finishAdmissionRecoveryCapture: mocks.finishAdmissionRecoveryCapture,
  };
});
vi.mock("~/server/interview-hours", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    recordInterviewApprovalService: mocks.recordInterviewApprovalService,
  };
});
vi.mock("~/server/program/time-zone", () => ({
  getProgramTimeZone: mocks.getProgramTimeZone,
}));
vi.mock("~/server/policy-acceptance", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requirePolicy: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/notifications/create", () => ({
  notifyTutors: mocks.notifyTutors,
  notifyAdmins: mocks.notifyAdmins,
  notifyUsers: mocks.notifyUsers,
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: async <T>(db: unknown, fn: (tx: unknown) => Promise<T>) =>
      fn(db),
    lockEntity: mocks.lockEntity,
  };
});

import { createCaller } from "../root";

function session(overrides: Partial<Session> = {}): Session {
  return {
    user: { id: "user-chair", name: "Chair", email: "chair@example.test" },
    role: "ADMIN",
    tutorId: "tutor-chair",
    historyAccessRevision: 0,
    expires: "2099-01-01",
    ...overrides,
  };
}

function makeTx(userOverrides: Record<string, unknown> = {}) {
  const updatedAt = new Date("2026-05-01T10:00:00Z");
  const preLockUser = {
    id: "user-chair",
    name: "Chair",
    username: "chair",
    role: "ADMIN",
    tutorId: "tutor-chair",
    historyAccessRevision: 0,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    tutorAccessRevoked: false,
    schoolDeparture: null as { reason: string | null } | null,
    tutor: { status: "ACTIVE" },
  };
  const postLockUser = {
    ...preLockUser,
    ...userOverrides,
  };
  // Middleware reads before locks; return preLockUser before locks and postLockUser
  // after locks to simulate a concurrent state change while waiting on locks.
  const currentUser = () => (events.length > 0 ? postLockUser : preLockUser);
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes('FROM "User"')) {
        const mode = sql.includes("FOR UPDATE") ? "UPDATE" : "SHARE";
        events.push(`user:${String(values[0])}:${mode}`);
      }
      return [];
    }),
    $transaction: vi.fn(async (fn: (inner: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
    user: {
      findUnique: vi.fn(async () => currentUser()),
      count: vi.fn(async () => 0),
    },
    tutor: {
      count: vi.fn(async () =>
        currentUser().tutor?.status === "ACTIVE" ? 1 : 0,
      ),
      findUnique: vi.fn(async () => ({
        id: "tutor-chair",
        status: currentUser().tutor?.status ?? "ACTIVE",
      })),
    },
    interviewAssignment: {
      findUnique: vi.fn(async () => ({ isHead: true, tutorId: "tutor-chair" })),
      findMany: vi.fn(async () => []),
    },
    interviewVote: {
      upsert: vi.fn(async () => ({ id: "vote-1", accept: true })),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => ({
        id: "app-1",
        type: "INITIAL",
        status: "INTERVIEW",
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "app-1",
        type: "INITIAL",
        status: "INTERVIEW",
        name: "Alex Applicant",
        email: "applicant@example.test",
        invalidatedAt: null,
        updatedAt,
        decidedByTutorId: null,
        decisionComment: null,
        promotedTutorId: "tutor-promoted",
        interviewers: [{ tutorId: "tutor-chair", isHead: true }],
      })),
      update: vi.fn(async () => ({
        id: "app-1",
        name: "Alex Applicant",
        interviewAt: new Date("2026-05-02T10:00:00Z"),
      })),
    },
    registrationCode: {
      findMany: vi.fn(async () => [{ code: "AB12C" }]),
    },
    qualificationGrant: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };
  return { tx: tx as unknown as PrismaClient, raw: tx, updatedAt };
}

describe("tutor interview mutations: lock ordering (#1058) and post-lock actor authority (#1047)", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    mocks.assertFeatureEnabled.mockResolvedValue(undefined);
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
    mocks.resolveApplicationReconcileProfileLockIds.mockResolvedValue([
      "user-z-applicant",
      "user-a-applicant",
    ]);
    mocks.reconcileApplicationPrelocked.mockResolvedValue(undefined);
    mocks.validateInterviewDecision.mockResolvedValue(undefined);
    mocks.beginAdmissionRecoveryCapture.mockResolvedValue("rec-1");
    mocks.finishAdmissionRecoveryCapture.mockResolvedValue(undefined);
    mocks.recordInterviewApprovalService.mockResolvedValue(undefined);
    mocks.getProgramTimeZone.mockResolvedValue("Asia/Shanghai");
  });

  it("decideInterview (accept: true) acquires program:period -> username-namespace -> sorted account-profile:* -> sorted User locks -> policy:tutor-policy -> course-catalogue -> planned-room-schedule -> session-planning -> application-review and calls reconcileApplicationPrelocked (#1058, #1462)", async () => {
    const { tx, updatedAt } = makeTx();
    const caller = createCaller({ db: tx, headers: new Headers(), session: session() });

    await caller.tutor.decideInterview({
      applicationId: "app-1",
      accept: true,
      comment: "Strong interview",
      expectedUpdatedAt: updatedAt,
      completion: {
        completedAt: new Date("2026-05-01T09:00:00Z"),
        durationMin: 30,
        attendedTutorIds: ["tutor-chair"],
      },
    });

    expect(mocks.reconcileApplication).not.toHaveBeenCalled();
    expect(mocks.resolveApplicationReconcileProfileLockIds).toHaveBeenCalledWith(
      expect.anything(),
      "app-1",
    );
    expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledWith(
      expect.anything(),
      "app-1",
      ["user-z-applicant", "user-a-applicant"],
      { id: "user-chair", name: "Chair" },
    );

    const periodIdx = events.indexOf("entity:program:period");
    const namespaceIdx = events.indexOf("username-namespace");
    const profileAIdx = events.indexOf("entity:account-profile:user-a-applicant");
    const profileZIdx = events.indexOf("entity:account-profile:user-z-applicant");
    const userAIdx = events.indexOf("user:user-a-applicant:UPDATE");
    const userChairIdx = events.indexOf("user:user-chair:SHARE");
    const userZIdx = events.indexOf("user:user-z-applicant:UPDATE");
    const policyIdx = events.indexOf("entity:policy:tutor-policy");
    const catalogueIdx = events.indexOf("entity:course-catalogue");
    const roomIdx = events.indexOf("entity:planned-room-schedule");
    const planningIdx = events.indexOf("entity:session-planning");
    const reviewIdx = events.indexOf("application-review:app-1");

    expect(periodIdx).toBe(0);
    expect(namespaceIdx).toBeGreaterThan(periodIdx);
    expect(profileAIdx).toBeGreaterThan(namespaceIdx);
    expect(profileZIdx).toBeGreaterThan(profileAIdx);
    expect(userAIdx).toBeGreaterThan(profileZIdx);
    expect(userChairIdx).toBeGreaterThan(userAIdx);
    expect(userZIdx).toBeGreaterThan(userChairIdx);
    expect(policyIdx).toBeGreaterThan(userZIdx);
    expect(catalogueIdx).toBeGreaterThan(policyIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    expect(reviewIdx).toBeGreaterThan(planningIdx);
  });

  it("decideInterview (accept: false) acquires full reconcileApplicationPrelocked fence including program:period, promoted/grant tutor profiles, and course-catalogue before session-planning (#1462)", async () => {
    mocks.resolveApplicationReconcileProfileLockIds.mockResolvedValue([
      "user-promoted-owner",
      "user-grant-owner",
    ]);
    const { tx, updatedAt } = makeTx();
    const caller = createCaller({ db: tx, headers: new Headers(), session: session() });

    await caller.tutor.decideInterview({
      applicationId: "app-1",
      accept: false,
      comment: "Not ready yet",
      expectedUpdatedAt: updatedAt,
    });

    expect(mocks.resolveApplicationReconcileProfileLockIds).toHaveBeenCalledWith(
      expect.anything(),
      "app-1",
    );
    expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledWith(
      expect.anything(),
      "app-1",
      ["user-promoted-owner", "user-grant-owner"],
      { id: "user-chair", name: "Chair" },
    );

    const periodIdx = events.indexOf("entity:program:period");
    const namespaceIdx = events.indexOf("username-namespace");
    const grantProfileIdx = events.indexOf("entity:account-profile:user-grant-owner");
    const promotedProfileIdx = events.indexOf("entity:account-profile:user-promoted-owner");
    const chairUserIdx = events.indexOf("user:user-chair:SHARE");
    const grantUserIdx = events.indexOf("user:user-grant-owner:UPDATE");
    const promotedUserIdx = events.indexOf("user:user-promoted-owner:UPDATE");
    const policyIdx = events.indexOf("entity:policy:tutor-policy");
    const catalogueIdx = events.indexOf("entity:course-catalogue");
    const roomIdx = events.indexOf("entity:planned-room-schedule");
    const planningIdx = events.indexOf("entity:session-planning");
    const reviewIdx = events.indexOf("application-review:app-1");

    expect(periodIdx).toBe(0);
    expect(namespaceIdx).toBeGreaterThan(periodIdx);
    expect(grantProfileIdx).toBeGreaterThan(namespaceIdx);
    expect(promotedProfileIdx).toBeGreaterThan(grantProfileIdx);
    expect(chairUserIdx).toBeGreaterThan(promotedProfileIdx);
    expect(grantUserIdx).toBeGreaterThan(chairUserIdx);
    expect(promotedUserIdx).toBeGreaterThan(grantUserIdx);
    expect(policyIdx).toBeGreaterThan(promotedUserIdx);
    expect(catalogueIdx).toBeGreaterThan(policyIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    expect(reviewIdx).toBeGreaterThan(planningIdx);
  });

  it("decideInterview avoids FOR SHARE -> FOR UPDATE self-upgrade when chair overlaps applicant or promoted tutor profile", async () => {
    mocks.resolveApplicationReconcileProfileLockIds.mockResolvedValue([
      "user-chair",
    ]);
    const { tx, updatedAt } = makeTx();
    const caller = createCaller({ db: tx, headers: new Headers(), session: session() });

    await caller.tutor.decideInterview({
      applicationId: "app-1",
      accept: true,
      comment: "Approved",
      expectedUpdatedAt: updatedAt,
      completion: {
        completedAt: new Date("2026-05-01T09:00:00Z"),
        durationMin: 30,
        attendedTutorIds: ["tutor-chair"],
      },
    });

    expect(events.filter((e) => e.startsWith("user:user-chair:"))).toEqual([
      "user:user-chair:UPDATE",
    ]);
  });

  it.each([
    ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") }],
    ["schoolDeparture", { schoolDeparture: { reason: "GRADUATED" } }],
    ["suspendedAt", { suspendedAt: new Date("2026-05-01T00:00:00Z") }],
    ["mergedIntoId", { mergedIntoId: "survivor-1" }],
    ["tutorAccessRevoked", { tutorAccessRevoked: true }],
    ["inactive tutor", { tutor: { status: "ARCHIVED" } }],
    ["demoted role", { role: "TUTOR" }],
  ] as const)(
    "decideInterview rejects chair with %s after locking (#1047)",
    async (_label, overrides) => {
      const { tx, updatedAt } = makeTx(overrides);
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: session(),
      });
      await expect(
        caller.tutor.decideInterview({
          applicationId: "app-1",
          accept: false,
          comment: "Rejected",
          expectedUpdatedAt: updatedAt,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it.each([
    ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") }],
    ["schoolDeparture", { schoolDeparture: { reason: "TRANSFERRED" } }],
    ["suspendedAt", { suspendedAt: new Date("2026-05-01T00:00:00Z") }],
    ["mergedIntoId", { mergedIntoId: "survivor-1" }],
    ["tutorAccessRevoked", { tutorAccessRevoked: true }],
    ["inactive tutor", { tutor: { status: "OPTED_OUT" } }],
    ["demoted role", { role: "COORDINATOR" }],
  ] as const)(
    "setInterviewTime locks User FOR SHARE before application-review and rejects chair with %s (#1047)",
    async (_label, overrides) => {
      const { tx } = makeTx(overrides);
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: session(),
      });
      await expect(
        caller.tutor.setInterviewTime({
          applicationId: "app-1",
          interviewAt: new Date("2026-05-02T10:00:00Z"),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(events.indexOf("username-namespace")).toBe(0);
      expect(events.indexOf("user:user-chair:SHARE")).toBeGreaterThan(0);
      expect(events.indexOf("user:user-chair:SHARE")).toBeLessThan(
        events.indexOf("application-review:app-1"),
      );
    },
  );

  it.each([
    ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") }],
    ["schoolDeparture", { schoolDeparture: { reason: "GRADUATED" } }],
    ["suspendedAt", { suspendedAt: new Date("2026-05-01T00:00:00Z") }],
    ["mergedIntoId", { mergedIntoId: "survivor-1" }],
    ["tutorAccessRevoked", { tutorAccessRevoked: true }],
    ["inactive tutor", { tutor: { status: "INACTIVE" } }],
    ["VIEWER role", { role: "VIEWER" }],
  ] as const)(
    "castInterviewVote locks User FOR SHARE before application-review and rejects panelist with %s (#1047)",
    async (_label, overrides) => {
      const { tx } = makeTx(overrides);
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: session({ role: "TUTOR" }),
      });
      await expect(
        caller.tutor.castInterviewVote({
          applicationId: "app-1",
          accept: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(events.indexOf("username-namespace")).toBe(0);
      expect(events.indexOf("user:user-chair:SHARE")).toBeGreaterThan(0);
      expect(events.indexOf("user:user-chair:SHARE")).toBeLessThan(
        events.indexOf("application-review:app-1"),
      );
    },
  );
});
