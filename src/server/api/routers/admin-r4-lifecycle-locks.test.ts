import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { PrismaClient } from "../../../../generated/prisma";
import type * as ParticipantExecution from "~/server/participant-execution";
import type * as RecoveryCheckpoint from "~/server/recovery/checkpoint";
import type * as RecoveryDelivery from "~/server/recovery/delivery-effects";

const mocks = vi.hoisted(() => ({
  getFeatures: vi.fn(),
  assertFeatureEnabled: vi.fn(),
  reconcileApplicationPrelocked: vi.fn(),
  resolvePromotionProfileLockIds: vi.fn(),
  beginAdmissionRecoveryCapture: vi.fn(),
  finishAdmissionRecoveryCapture: vi.fn(),
  preserveHistoricalAcademics: vi.fn(),
  recordAudit: vi.fn(),
  notifyUsers: vi.fn(),
  releaseDisbandedPairingReservations: vi.fn(),
  enforceAssignmentQualification: vi.fn(),
  assertHeadDiscretionarySignupChange: vi.fn(),
  requireParticipantSourceParticipation: vi.fn(),
  updateAccountProfile: vi.fn(),
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getFeatures: mocks.getFeatures,
    assertFeatureEnabled: mocks.assertFeatureEnabled,
  };
});
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    reconcileApplicationPrelocked: mocks.reconcileApplicationPrelocked,
  };
});
vi.mock("~/server/tutors/promote", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    resolvePromotionProfileLockIds: mocks.resolvePromotionProfileLockIds,
  };
});
vi.mock("~/server/recovery/capture", () => ({
  beginAdmissionRecoveryCapture: mocks.beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture: mocks.finishAdmissionRecoveryCapture,
}));
vi.mock("~/server/recovery/checkpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof RecoveryCheckpoint>();
  return {
    ...actual,
    withParticipantLifecycleCheckpoint: async (
      _tx: unknown,
      _spec: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  };
});
vi.mock("~/server/recovery/delivery-effects", async (importOriginal) => {
  const actual = await importOriginal<typeof RecoveryDelivery>();
  return {
    ...actual,
    withRecoveryDeliverySource: async (
      _tx: unknown,
      _source: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  };
});
vi.mock("~/server/historical-academics", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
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
  notifyTutors: vi.fn(),
  notifyAdmins: vi.fn(),
}));
vi.mock("~/server/notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications: vi.fn(),
}));
vi.mock("~/server/participant-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof ParticipantExecution>();
  return {
    ...actual,
    releaseDisbandedPairingReservations:
      mocks.releaseDisbandedPairingReservations,
  };
});
vi.mock("~/server/assignment-qualification", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    enforceAssignmentQualification: mocks.enforceAssignmentQualification,
  };
});
vi.mock("~/server/student-signup-management", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertHeadDiscretionarySignupChange:
      mocks.assertHeadDiscretionarySignupChange,
  };
});
vi.mock(
  "~/server/participant-source-restrictions",
  async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
      ...actual,
      requireParticipantSourceParticipation:
        mocks.requireParticipantSourceParticipation,
    };
  },
);
vi.mock("~/server/account-profile", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    updateAccountProfile: mocks.updateAccountProfile,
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

function adminSession(
  id = "user-admin-1",
  role: "ADMIN" | "HEAD" = "ADMIN",
): Session {
  return {
    user: { id, name: "Admin Actor", email: "admin@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 0,
    expires: "2099-01-01",
  };
}

interface HarnessOptions {
  actorAfterLock?: Partial<{
    role: string;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  }>;
  application?: {
    id: string;
    type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
    status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
    invalidatedAt?: Date | null;
    decidedAt?: Date | null;
    interviewers?: Array<{ tutorId: string }>;
  };
  tutee?: {
    id: string;
    englishName: string;
    status: "PENDING" | "ACTIVE" | "INACTIVE";
    updatedAt: Date;
    firstChoiceName?: string | null;
    secondChoiceName?: string | null;
    intakeTermId?: string | null;
  };
  removalRequest?: {
    id: string;
    tuteeId: string;
    kind: "VOLUNTARY" | "PUNISHMENT";
    state: "PENDING" | "APPROVED" | "DENIED" | "RECALLED" | "REINSTATED";
    requestedByTutorId?: string | null;
  };
  survey?: {
    id: string;
    email: string;
    tuteeId: string;
    intakeTermId: string;
    state: "OPEN" | "ABORTED" | "RECALLED" | "DISQUALIFIED" | "INVALID_REJECTED";
    confirmedAt: Date | null;
    verificationDueAt: Date | null;
    invalidatedAt: Date | null;
    payload?: Record<string, unknown>;
  } | null;
  activeTermIdBeforeLock?: string;
  activeTermIdAfterLock?: string;
  supersededPairingIds?: string[];
  existingPairingLinks?: Array<{
    pairingId: string;
    termId: string;
    subject: string;
  }>;
  directOwnerUsers?: Array<{
    id: string;
    studentId: string | null;
    suspendedAt?: Date | null;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | null;
  }>;
  retainedOwnerUserId?: string | null;
  tuteeUpdateManyCount?: number;
  tutorPairings?: Array<{
    id: string;
    tutorId: string;
    termId: string;
    tutees: Array<{ tuteeId: string }>;
  }>;
  targetUser?: {
    id: string;
    role: string;
    tutorId: string | null;
    suspendedAt?: Date | null;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | null;
  };
}

function createHarness(opts: HarnessOptions = {}) {
  const events: string[] = [];
  const createdPairings: Array<Record<string, unknown>> = [];
  const deletedPairingTutees: Array<Record<string, unknown>> = [];
  const updatedTutees: Array<Record<string, unknown>> = [];
  const updatedRemovals: Array<Record<string, unknown>> = [];
  const updatedApplications: Array<Record<string, unknown>> = [];
  const updatedUsers: Array<Record<string, unknown>> = [];
  const updatedTutors: Array<Record<string, unknown>> = [];

  const updatedAt = opts.tutee?.updatedAt ?? new Date("2026-06-01T10:00:00Z");
  const preLockActor = {
    id: "user-admin-1",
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
  const postLockActor = {
    ...preLockActor,
    ...opts.actorAfterLock,
  };

  let periodLockHeld = false;
  let actorLockHeld = false;
  let removalRequestReads = 0;

  const tutee = {
    id: "tutee-1",
    englishName: "Synthetic Learner",
    status: "INACTIVE" as const,
    updatedAt,
    firstChoiceName: "Calculus",
    secondChoiceName: null as string | null,
    intakeTermId: "term-current",
    ...opts.tutee,
  };

  const removal = {
    id: "removal-1",
    tuteeId: tutee.id,
    kind: "VOLUNTARY" as const,
    state: "APPROVED" as const,
    requestedByTutorId: null as string | null,
    ...opts.removalRequest,
  };

  const allUsers = [
    ...(opts.directOwnerUsers ?? []),
    ...(opts.targetUser
      ? [
          {
            id: opts.targetUser.id,
            name: "Target Staff",
            firstName: "Target",
            lastName: "Staff",
            legacyName: null,
            email: "target@example.test",
            username: "targetstaff",
            role: opts.targetUser.role,
            tutorId: opts.targetUser.tutorId,
            profileVersion: 1,
            suspendedAt: opts.targetUser.suspendedAt ?? null,
            mergedIntoId: opts.targetUser.mergedIntoId ?? null,
            recoveryVoidedAt: opts.targetUser.recoveryVoidedAt ?? null,
          },
        ]
      : []),
  ];

  const tx = {
    $executeRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          const key = String(values[0]);
          events.push(`advisory:${key}`);
          if (key === "program:period") periodLockHeld = true;
        } else if (sql.includes("UsernameNamespaceGuard")) {
          events.push("namespace-guard");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          const id = String(values[0]);
          events.push(`row:User:${id}:UPDATE`);
          if (id === preLockActor.id) actorLockHeld = true;
          return [{ id }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          const id = String(values[0]);
          events.push(`row:User:${id}:SHARE`);
          if (id === preLockActor.id) actorLockHeld = true;
          return [{ id }];
        }
        if (sql.includes('FROM "StudentSurvey"') && sql.includes("FOR UPDATE")) {
          const id = String(values[0]);
          events.push(`row:StudentSurvey:${id}:UPDATE`);
          return [{ id }];
        }
        if (sql.includes('FROM "Tutee"') && sql.includes("FOR UPDATE")) {
          const id = String(values[0]);
          events.push(`row:Tutee:${id}:UPDATE`);
          return [{ id }];
        }
        if (
          sql.includes('FROM "TutorApplication"') &&
          sql.includes("FOR UPDATE")
        ) {
          const id = String(values[0]);
          events.push(`row:TutorApplication:${id}:UPDATE`);
          return [{ id }];
        }
        return [];
      },
    ),
    $transaction: vi.fn(async (fn: (inner: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => {
        if (where.id === preLockActor.id) {
          return actorLockHeld ? postLockActor : preLockActor;
        }
        return allUsers.find((u) => u.id === where.id) ?? null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id === preLockActor.id) {
          return actorLockHeld ? postLockActor : preLockActor;
        }
        const found = allUsers.find((u) => u.id === where.id);
        if (!found) throw new Error(`Missing user ${where.id}`);
        return found;
      }),
      findMany: vi.fn(
        async (args?: {
          where?: {
            studentId?: string;
            suspendedAt?: null;
            mergedIntoId?: null;
            recoveryVoidedAt?: null;
            OR?: Array<{ studentId?: string; id?: string }>;
          };
        }) => {
          const where = args?.where;
          if (!where) return [];
          const candidates = opts.directOwnerUsers ?? [];
          return candidates
            .filter((u) => {
              if (where.suspendedAt === null && u.suspendedAt != null)
                return false;
              if (where.mergedIntoId === null && u.mergedIntoId != null)
                return false;
              if (where.recoveryVoidedAt === null && u.recoveryVoidedAt != null)
                return false;
              if (where.studentId) return u.studentId === where.studentId;
              if (where.OR) {
                return where.OR.some(
                  (clause) =>
                    (clause.studentId !== undefined &&
                      u.studentId === clause.studentId) ||
                    (clause.id !== undefined && u.id === clause.id),
                );
              }
              return false;
            })
            .map((u) => ({ id: u.id }));
        },
      ),
      update: vi.fn(
        async (args: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          events.push(`write:user.update:${args.where.id}`);
          updatedUsers.push(args);
          return { id: args.where.id, ...args.data };
        },
      ),
    },
    term: {
      findFirst: vi.fn(async () => {
        const termId = periodLockHeld
          ? (opts.activeTermIdAfterLock ?? "term-current")
          : (opts.activeTermIdBeforeLock ?? "term-stale");
        events.push(`read:term.findFirst:${termId}`);
        return {
          id: termId,
          schoolYear: "26-27",
          quarter: "Q1" as const,
          name: `Term ${termId}`,
          active: true,
          signupEnabled: true,
          signupOpensAt: null,
          signupClosesAt: null,
          signupPreviewUrl: null,
          tutorSignupEnabled: true,
          tutorSignupOpensAt: null,
          tutorSignupClosesAt: null,
          tutorSignupPreviewUrl: null,
        };
      }),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    schoolDeparture: {
      findUnique: vi.fn(async () => null),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () =>
        opts.retainedOwnerUserId ? { userId: opts.retainedOwnerUserId } : null,
      ),
    },
    historyRowOwnership: {
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    legacySignupDecline: {
      findUnique: vi.fn(async () => null),
    },
    tuteeRequestInvalidity: {
      findUnique: vi.fn(async () => null),
    },
    studentQuarterBlock: {
      count: vi.fn(async () => 0),
    },
    studentRequestReview: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentSurvey: {
      findUnique: vi.fn(async () =>
        opts.survey
          ? {
              id: opts.survey.id,
              email: opts.survey.email,
              tuteeId: opts.survey.tuteeId,
              intakeTermId: opts.survey.intakeTermId,
              state: opts.survey.state,
              confirmedAt: opts.survey.confirmedAt,
              verificationDueAt: opts.survey.verificationDueAt,
              invalidatedAt: opts.survey.invalidatedAt,
              payload: opts.survey.payload ?? {},
            }
          : null,
      ),
      findUniqueOrThrow: vi.fn(async () => {
        if (!opts.survey) throw new Error("Missing survey");
        return {
          id: opts.survey.id,
          email: opts.survey.email,
          tuteeId: opts.survey.tuteeId,
          intakeTermId: opts.survey.intakeTermId,
          state: opts.survey.state,
          confirmedAt: opts.survey.confirmedAt,
          verificationDueAt: opts.survey.verificationDueAt,
          invalidatedAt: opts.survey.invalidatedAt,
          payload: opts.survey.payload ?? {},
        };
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    tuteeRemovalRequest: {
      findUniqueOrThrow: vi.fn(async () => {
        removalRequestReads++;
        events.push(`read:tuteeRemovalRequest:${removalRequestReads}`);
        return {
          id: removal.id,
          tuteeId: removal.tuteeId,
          kind: removal.kind,
          state: removal.state,
          requestedByTutorId: removal.requestedByTutorId,
          tutee: {
            englishName: tutee.englishName,
            status: tutee.status,
          },
        };
      }),
      update: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tuteeRemovalRequest.update");
        updatedRemovals.push(args);
        return { id: removal.id, ...args };
      }),
      updateMany: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tuteeRemovalRequest.updateMany");
        updatedRemovals.push(args);
        return { count: 1 };
      }),
    },
    tutee: {
      findUnique: vi.fn(async () => ({
        id: tutee.id,
        englishName: tutee.englishName,
        status: tutee.status,
        updatedAt: tutee.updatedAt,
        intakeTermId: tutee.intakeTermId,
        invalidatedAt: null,
        legacyDeclinedAt: null,
        firstChoice: tutee.firstChoiceName
          ? { name: tutee.firstChoiceName }
          : null,
        secondChoice: tutee.secondChoiceName
          ? { name: tutee.secondChoiceName }
          : null,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: tutee.id,
        englishName: tutee.englishName,
        status: tutee.status,
        updatedAt: tutee.updatedAt,
        intakeTermId: tutee.intakeTermId,
        invalidatedAt: null,
        legacyDeclinedAt: null,
        user: null,
      })),
      update: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tutee.update");
        updatedTutees.push(args);
        return {
          id: tutee.id,
          englishName: tutee.englishName,
          status: tutee.status,
          updatedAt: tutee.updatedAt,
          user: null,
        };
      }),
      updateMany: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tutee.updateMany");
        updatedTutees.push(args);
        return { count: opts.tuteeUpdateManyCount ?? 1 };
      }),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: "OPTED_OUT",
        englishName: "Synthetic Tutor",
        user: null,
      })),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        englishName: "Synthetic Tutor",
      })),
      count: vi.fn(async () => 1),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        events.push(`write:tutor.update:${args.where.id}`);
        updatedTutors.push(args);
        return { id: args.where.id, ...args.data };
      }),
    },
    tutorApplication: {
      findUnique: vi.fn(async () =>
        opts.application
          ? {
              type: opts.application.type,
              status: opts.application.status,
              invalidatedAt: opts.application.invalidatedAt ?? null,
              decidedAt: opts.application.decidedAt ?? null,
              interviewers: opts.application.interviewers ?? [],
            }
          : null,
      ),
      findUniqueOrThrow: vi.fn(async () => ({
        id: opts.application?.id ?? "app-1",
        updatedAt,
      })),
      update: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tutorApplication.update");
        updatedApplications.push(args);
        return { id: opts.application?.id ?? "app-1", ...args };
      }),
      updateMany: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:tutorApplication.updateMany");
        updatedApplications.push(args);
        return { count: 1 };
      }),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () =>
        (opts.supersededPairingIds ?? []).map((sourcePairingId) => ({
          sourcePairingId,
        })),
      ),
    },
    pairingTutee: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            pairingId?: { notIn?: string[] };
            pairing?: {
              id?: { notIn?: string[] };
              termId?: string;
              term?: { active?: boolean };
            };
          };
        }) => {
          const excluded = new Set([
            ...(args?.where?.pairingId?.notIn ?? []),
            ...(args?.where?.pairing?.id?.notIn ?? []),
          ]);
          const activeTermId = periodLockHeld
            ? (opts.activeTermIdAfterLock ?? "term-current")
            : (opts.activeTermIdBeforeLock ?? "term-stale");
          const targetTermId = args?.where?.pairing?.termId;
          const activeOnly = args?.where?.pairing?.term?.active;
          return (opts.existingPairingLinks ?? [])
            .filter((row) => !excluded.has(row.pairingId))
            .filter((row) => !targetTermId || row.termId === targetTermId)
            .filter((row) => !activeOnly || row.termId === activeTermId)
            .map((row) => ({
              pairingId: row.pairingId,
              pairing: { subject: row.subject },
            }));
        },
      ),
      deleteMany: vi.fn(async (args: Record<string, unknown>) => {
        events.push("write:pairingTutee.deleteMany");
        deletedPairingTutees.push(args);
        return { count: 1 };
      }),
    },
    pairing: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            tutorId?: string;
            termId?: string;
            id?: { notIn?: string[] };
          };
        }) => {
          const excluded = new Set(args?.where?.id?.notIn ?? []);
          return (opts.tutorPairings ?? []).filter(
            (p) =>
              (!args?.where?.tutorId || p.tutorId === args.where.tutorId) &&
              (!args?.where?.termId || p.termId === args.where.termId) &&
              !excluded.has(p.id),
          );
        },
      ),
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        events.push(`write:pairing.create:${String(args.data.termId)}`);
        createdPairings.push(args.data);
        return { id: `pairing-created-${createdPairings.length}`, ...args.data };
      }),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };

  return {
    db: tx as unknown as PrismaClient,
    tx,
    events,
    createdPairings,
    deletedPairingTutees,
    updatedTutees,
    updatedRemovals,
    updatedApplications,
    updatedUsers,
    updatedTutors,
    updatedAt,
  };
}

describe("Round-4 lifecycle, assignment, and lock-DAG regression suite (#1319, #1323, #1324, #1325, #1329, #1330)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFeatures.mockResolvedValue({ INTERVIEWS: false, CREW: true });
    mocks.assertFeatureEnabled.mockResolvedValue(undefined);
    mocks.reconcileApplicationPrelocked.mockResolvedValue(undefined);
    mocks.resolvePromotionProfileLockIds.mockResolvedValue([]);
    mocks.beginAdmissionRecoveryCapture.mockResolvedValue("rec-1");
    mocks.finishAdmissionRecoveryCapture.mockResolvedValue(undefined);
    mocks.preserveHistoricalAcademics.mockResolvedValue(undefined);
    mocks.recordAudit.mockResolvedValue(undefined);
    mocks.notifyUsers.mockResolvedValue(undefined);
    mocks.releaseDisbandedPairingReservations.mockResolvedValue([]);
    mocks.enforceAssignmentQualification.mockResolvedValue(undefined);
    mocks.assertHeadDiscretionarySignupChange.mockResolvedValue(undefined);
    mocks.requireParticipantSourceParticipation.mockResolvedValue({
      blockers: [],
    });
    mocks.updateAccountProfile.mockResolvedValue(undefined);
  });

  describe("#1319 admin.setApplicationStatus rejects non-INITIAL qualification applications", () => {
    it.each([
      ["ADDITIONAL_SUBJECT", "ACCEPTED", true],
      ["ADDITIONAL_SUBJECT", "ACCEPTED", false],
      ["ADDITIONAL_SUBJECT", "REJECTED", true],
      ["ADDITIONAL_SUBJECT", "REJECTED", false],
      ["ADDITIONAL_SUBJECT", "PENDING", false],
      ["HIGHER_LEVEL", "ACCEPTED", true],
      ["HIGHER_LEVEL", "ACCEPTED", false],
      ["HIGHER_LEVEL", "REJECTED", true],
      ["HIGHER_LEVEL", "REJECTED", false],
      ["HIGHER_LEVEL", "PENDING", false],
    ] as const)(
      "rejects %s application transition to %s (INTERVIEWS=%s) both at middleware (FORBIDDEN) and inside the locked resolver (BAD_REQUEST) with zero mutations",
      async (type, targetStatus, interviewsEnabled) => {
        mocks.getFeatures.mockResolvedValue({ INTERVIEWS: interviewsEnabled });

        // 1. Direct call: blocked by middleware (FORBIDDEN) before any mutation.
        const directHarness = createHarness({
          application: { id: "app-qual", type, status: "PENDING" },
        });
        await expect(
          createCaller({
            db: directHarness.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.setApplicationStatus({
            id: "app-qual",
            status: targetStatus,
            expectedUpdatedAt: directHarness.updatedAt,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(directHarness.updatedApplications).toHaveLength(0);
        expect(mocks.beginAdmissionRecoveryCapture).not.toHaveBeenCalled();
        expect(mocks.reconcileApplicationPrelocked).not.toHaveBeenCalled();
        expect(mocks.recordAudit).not.toHaveBeenCalled();

        // 2. Locked resolver guard (#1319): even if middleware pre-read saw INITIAL
        // (or was bypassed via replay), the post-lock resolver read rejects non-INITIAL with BAD_REQUEST.
        const resolverHarness = createHarness({
          application: { id: "app-qual", type, status: "PENDING" },
        });
        let appReads = 0;
        resolverHarness.tx.tutorApplication.findUnique.mockImplementation(
          async () => {
            appReads++;
            return {
              type: appReads === 1 ? "INITIAL" : type,
              status: "PENDING",
              invalidatedAt: null,
              decidedAt: null,
              interviewers: [],
            };
          },
        );
        await expect(
          createCaller({
            db: resolverHarness.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.setApplicationStatus({
            id: "app-qual",
            status: targetStatus,
            expectedUpdatedAt: resolverHarness.updatedAt,
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message:
            "Qualification applications must be reviewed through the qualification workflow.",
        });
        expect(resolverHarness.updatedApplications).toHaveLength(0);
        expect(mocks.beginAdmissionRecoveryCapture).not.toHaveBeenCalled();
        expect(mocks.reconcileApplicationPrelocked).not.toHaveBeenCalled();
        expect(mocks.recordAudit).not.toHaveBeenCalled();
      },
    );

    it("still permits INITIAL applications for screening rejection (INTERVIEWS=true) and direct acceptance (INTERVIEWS=false)", async () => {
      // Screening rejection with INTERVIEWS enabled
      mocks.getFeatures.mockResolvedValue({ INTERVIEWS: true });
      const rejectHarness = createHarness({
        application: { id: "app-init-1", type: "INITIAL", status: "PENDING" },
      });
      await expect(
        createCaller({
          db: rejectHarness.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.setApplicationStatus({
          id: "app-init-1",
          status: "REJECTED",
          expectedUpdatedAt: rejectHarness.updatedAt,
        }),
      ).resolves.toEqual({ ok: true });
      expect(rejectHarness.updatedApplications).toHaveLength(1);
      expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledTimes(1);

      // Direct acceptance with INTERVIEWS disabled
      vi.clearAllMocks();
      mocks.getFeatures.mockResolvedValue({ INTERVIEWS: false });
      mocks.resolvePromotionProfileLockIds.mockResolvedValue([]);
      const acceptHarness = createHarness({
        application: { id: "app-init-2", type: "INITIAL", status: "PENDING" },
      });
      await expect(
        createCaller({
          db: acceptHarness.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.setApplicationStatus({
          id: "app-init-2",
          status: "ACCEPTED",
          expectedUpdatedAt: acceptHarness.updatedAt,
        }),
      ).resolves.toEqual({ ok: true });
      expect(acceptHarness.updatedApplications).toHaveLength(1);
      expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledTimes(1);
    });
  });

  describe("#1323 admin.assignSignup period lock, superseded pairings, historical academics, and retained-owner notifications", () => {
    it("reads active period strictly inside tx after program:period, preserves historical academics before pairing creation, allows reassigning superseded subjects, and notifies deduplicated live retained owners", async () => {
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Reassigned Learner",
          status: "PENDING",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
          firstChoiceName: "Calculus",
          secondChoiceName: null,
          intakeTermId: "term-prior",
        },
        activeTermIdBeforeLock: "term-stale",
        activeTermIdAfterLock: "term-current",
        supersededPairingIds: ["pairing-superseded"],
        existingPairingLinks: [
          {
            pairingId: "pairing-superseded",
            termId: "term-current",
            subject: "Calculus",
          },
        ],
        retainedOwnerUserId: "user-retained-live",
        directOwnerUsers: [
          {
            id: "user-retained-live",
            studentId: null,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        ],
      });

      mocks.preserveHistoricalAcademics.mockImplementation(async () => {
        h.events.push("call:preserveHistoricalAcademics");
      });

      const caller = createCaller({
        db: h.db,
        headers: new Headers(),
        session: adminSession(),
      });

      const res = await caller.admin.assignSignup({
        tuteeId: "tutee-1",
        expectedUpdatedAt: h.updatedAt,
        assignments: [
          { tutorId: "tutor-1", subject: "Calculus", subjectId: "subj-calc" },
        ],
      });

      expect(res).toEqual({ ok: true, fulfilled: true });

      // (d) Canonical lock sequence & active period resolved strictly AFTER program:period lock
      expect(h.events.indexOf("advisory:program:period")).toBe(0);
      expect(h.events.indexOf("advisory:identity:username-namespace")).toBeGreaterThan(
        h.events.indexOf("advisory:program:period"),
      );
      expect(h.events.indexOf("advisory:course-catalogue")).toBeGreaterThan(
        h.events.indexOf("advisory:identity:username-namespace"),
      );
      expect(h.events.indexOf("advisory:tutee:tutee-1")).toBeGreaterThan(
        h.events.indexOf("advisory:course-catalogue"),
      );
      expect(h.events).not.toContain("read:term.findFirst:term-stale");
      expect(h.events.indexOf("read:term.findFirst:term-current")).toBeGreaterThan(
        h.events.indexOf("advisory:program:period"),
      );

      // (a) Superseded transferred pairing did not falsely block reassignment; new pairing lands in term-current
      expect(h.createdPairings).toHaveLength(1);
      expect(h.createdPairings[0]).toMatchObject({
        tutorId: "tutor-1",
        termId: "term-current",
        subject: "Calculus",
      });

      // (b) Historical academic snapshot preserved BEFORE creating pairings
      expect(mocks.preserveHistoricalAcademics).toHaveBeenCalledWith(
        expect.anything(),
        "TUTEE",
        "tutee-1",
      );
      expect(h.events.indexOf("call:preserveHistoricalAcademics")).toBeLessThan(
        h.events.indexOf("write:pairing.create:term-current"),
      );

      // (c) Retained live owner notified (even with no direct User.studentId link)
      expect(mocks.notifyUsers).toHaveBeenCalledTimes(1);
      expect(mocks.notifyUsers).toHaveBeenCalledWith(
        ["user-retained-live"],
        expect.objectContaining({
          title: "Your tutoring assignment was updated",
          link: "/student",
        }),
        expect.anything(),
      );
    });

    it("does not notify suspended, merged, or recovery-voided retained owners", async () => {
      for (const patch of [
        { suspendedAt: new Date("2026-05-01T00:00:00Z") },
        { mergedIntoId: "user-survivor" },
        { recoveryVoidedAt: new Date("2026-05-01T00:00:00Z") },
      ]) {
        mocks.notifyUsers.mockClear();
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Inactive Owner Learner",
            status: "PENDING",
            updatedAt: new Date("2026-06-01T10:00:00Z"),
            firstChoiceName: "Calculus",
          },
          retainedOwnerUserId: "user-inactive",
          directOwnerUsers: [
            {
              id: "user-inactive",
              studentId: null,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              ...patch,
            },
          ],
        });

        await createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.assignSignup({
          tuteeId: "tutee-1",
          expectedUpdatedAt: h.updatedAt,
          assignments: [{ tutorId: "tutor-1", subject: "Calculus" }],
        });

        expect(mocks.notifyUsers).not.toHaveBeenCalled();
      }
    });

    it("deduplicates notification when direct owner and retained owner are the same live user", async () => {
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Single Owner Learner",
          status: "PENDING",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
          firstChoiceName: "Calculus",
        },
        retainedOwnerUserId: "user-same",
        directOwnerUsers: [
          {
            id: "user-same",
            studentId: "tutee-1",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        ],
      });

      await createCaller({
        db: h.db,
        headers: new Headers(),
        session: adminSession(),
      }).admin.assignSignup({
        tuteeId: "tutee-1",
        expectedUpdatedAt: h.updatedAt,
        assignments: [{ tutorId: "tutor-1", subject: "Calculus" }],
      });

      expect(mocks.notifyUsers).toHaveBeenCalledWith(
        ["user-same"],
        expect.anything(),
        expect.anything(),
      );
    });
  });

  describe("#1324 & #1329 admin.cancelTuteeOptOut and admin.reinstateTutee locks, actor revocation, status checks, and survey eligibility", () => {
    it.each([
      ["demoted to COORDINATOR", { role: "COORDINATOR" }],
      ["demoted to TUTOR", { role: "TUTOR" }],
      ["suspended", { suspendedAt: new Date("2026-06-01T00:00:00Z") }],
      ["merged", { mergedIntoId: "user-survivor" }],
      ["recovery-voided", { recoveryVoidedAt: new Date("2026-06-01T00:00:00Z") }],
    ] as const)(
      "rejects %s actor post-lock BEFORE reading tuteeRemovalRequest in both cancelTuteeOptOut and reinstateTutee (#1329)",
      async (_label, actorOverride) => {
        for (const op of ["cancelTuteeOptOut", "reinstateTutee"] as const) {
          const h = createHarness({
            actorAfterLock: actorOverride,
            removalRequest: {
              id: "removal-1",
              tuteeId: "tutee-1",
              kind: "VOLUNTARY",
              state: op === "cancelTuteeOptOut" ? "PENDING" : "APPROVED",
            },
          });
          const caller = createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          });

          await expect(
            caller.admin[op]({ requestId: "removal-1" }),
          ).rejects.toMatchObject({ code: "FORBIDDEN" });

          expect(h.events).toEqual([
            "advisory:program:period",
            "advisory:identity:username-namespace",
            "namespace-guard",
            "row:User:user-admin-1:SHARE",
          ]);
          expect(h.updatedRemovals).toHaveLength(0);
          expect(h.updatedTutees).toHaveLength(0);
          expect(mocks.recordAudit).not.toHaveBeenCalled();
        }
      },
    );

    it("acquires canonical lock order in cancelTuteeOptOut and reinstateTutee (with survey review lock strictly before tutee:<id>, and legacy review lock without survey) (#1329)", async () => {
      // cancelTuteeOptOut
      {
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Learner",
            status: "ACTIVE",
            updatedAt: new Date("2026-06-01T10:00:00Z"),
          },
          removalRequest: {
            id: "removal-1",
            tuteeId: "tutee-1",
            kind: "VOLUNTARY",
            state: "PENDING",
          },
        });
        await expect(
          createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.cancelTuteeOptOut({ requestId: "removal-1" }),
        ).resolves.toEqual({ ok: true });
        expect(h.events.slice(0, 6)).toEqual([
          "advisory:program:period",
          "advisory:identity:username-namespace",
          "namespace-guard",
          "row:User:user-admin-1:SHARE",
          "read:tuteeRemovalRequest:1",
          "advisory:tutee:tutee-1",
        ]);
      }

      // reinstateTutee WITH originating OPEN StudentSurvey
      {
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Survey Learner",
            status: "INACTIVE",
            updatedAt: new Date("2026-06-01T10:00:00Z"),
          },
          removalRequest: {
            id: "removal-1",
            tuteeId: "tutee-1",
            kind: "VOLUNTARY",
            state: "APPROVED",
          },
          survey: {
            id: "survey-1",
            email: "learner@example.test",
            tuteeId: "tutee-1",
            intakeTermId: "term-current",
            state: "OPEN",
            confirmedAt: new Date("2026-05-15T00:00:00Z"),
            verificationDueAt: null,
            invalidatedAt: null,
          },
        });
        await expect(
          createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.reinstateTutee({ requestId: "removal-1" }),
        ).resolves.toEqual({ ok: true });

        const periodIdx = h.events.indexOf("advisory:program:period");
        const nsIdx = h.events.indexOf("advisory:identity:username-namespace");
        const actorIdx = h.events.indexOf("row:User:user-admin-1:SHARE");
        const surveyAdvIdx = h.events.indexOf(
          "advisory:student-survey:learner@example.test",
        );
        const surveyRowIdx = h.events.indexOf(
          "row:StudentSurvey:survey-1:UPDATE",
        );
        const tuteeAdvIdx = h.events.indexOf("advisory:tutee:tutee-1");

        expect(periodIdx).toBe(0);
        expect(nsIdx).toBeGreaterThan(periodIdx);
        expect(actorIdx).toBeGreaterThan(nsIdx);
        expect(surveyAdvIdx).toBeGreaterThan(actorIdx);
        expect(surveyRowIdx).toBeGreaterThan(surveyAdvIdx);
        expect(tuteeAdvIdx).toBeGreaterThan(surveyRowIdx);
      }

      // reinstateTutee WITHOUT originating StudentSurvey (legacy signup path)
      {
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Legacy Learner",
            status: "INACTIVE",
            updatedAt: new Date("2026-06-01T10:00:00Z"),
          },
          removalRequest: {
            id: "removal-1",
            tuteeId: "tutee-1",
            kind: "VOLUNTARY",
            state: "APPROVED",
          },
          survey: null,
        });
        await expect(
          createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.reinstateTutee({ requestId: "removal-1" }),
        ).resolves.toEqual({ ok: true });

        expect(h.events.slice(0, 7)).toEqual([
          "advisory:program:period",
          "advisory:identity:username-namespace",
          "namespace-guard",
          "row:User:user-admin-1:SHARE",
          "read:tuteeRemovalRequest:1",
          "advisory:tutee:tutee-1",
          "row:Tutee:tutee-1:UPDATE",
        ]);
      }
    });

    it.each(["ACTIVE", "PENDING"] as const)(
      "rejects admin.reinstateTutee with CONFLICT when tutee status is already %s (#1324)",
      async (currentStatus) => {
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Already Active Learner",
            status: currentStatus,
            updatedAt: new Date("2026-06-01T10:00:00Z"),
          },
          removalRequest: {
            id: "removal-1",
            tuteeId: "tutee-1",
            kind: "VOLUNTARY",
            state: "APPROVED",
          },
        });

        await expect(
          createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.reinstateTutee({ requestId: "removal-1" }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        expect(h.updatedRemovals).toHaveLength(0);
        expect(h.updatedTutees).toHaveLength(0);
        expect(mocks.preserveHistoricalAcademics).not.toHaveBeenCalled();
        expect(mocks.recordAudit).not.toHaveBeenCalled();
      },
    );

    it("rejects admin.reinstateTutee with CONFLICT if conditional tutee.updateMany affects 0 rows (#1324)", async () => {
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Raced Learner",
          status: "INACTIVE",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
        },
        removalRequest: {
          id: "removal-1",
          tuteeId: "tutee-1",
          kind: "VOLUNTARY",
          state: "APPROVED",
        },
        tuteeUpdateManyCount: 0,
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.reinstateTutee({ requestId: "removal-1" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mocks.recordAudit).not.toHaveBeenCalled();
    });

    it.each([
      [
        "ABORTED survey",
        {
          state: "ABORTED" as const,
          confirmedAt: new Date("2026-05-01T00:00:00Z"),
          verificationDueAt: null,
          invalidatedAt: null,
        },
        "PRECONDITION_FAILED",
      ],
      [
        "RECALLED survey",
        {
          state: "RECALLED" as const,
          confirmedAt: new Date("2026-05-01T00:00:00Z"),
          verificationDueAt: null,
          invalidatedAt: null,
        },
        "PRECONDITION_FAILED",
      ],
      [
        "DISQUALIFIED survey",
        {
          state: "DISQUALIFIED" as const,
          confirmedAt: new Date("2026-05-01T00:00:00Z"),
          verificationDueAt: null,
          invalidatedAt: null,
        },
        "PRECONDITION_FAILED",
      ],
      [
        "INVALID_REJECTED survey",
        {
          state: "INVALID_REJECTED" as const,
          confirmedAt: new Date("2026-05-01T00:00:00Z"),
          verificationDueAt: null,
          invalidatedAt: null,
        },
        "PRECONDITION_FAILED",
      ],
      [
        "expired unconfirmed survey",
        {
          state: "OPEN" as const,
          confirmedAt: null,
          verificationDueAt: new Date("2020-01-01T00:00:00Z"),
          invalidatedAt: null,
        },
        "PRECONDITION_FAILED",
      ],
      [
        "invalidated survey",
        {
          state: "OPEN" as const,
          confirmedAt: new Date("2026-05-01T00:00:00Z"),
          verificationDueAt: null,
          invalidatedAt: new Date("2026-05-10T00:00:00Z"),
        },
        "PRECONDITION_FAILED",
      ],
    ] as const)(
      "rejects admin.reinstateTutee when originating StudentSurvey is %s (#1329)",
      async (_label, surveyPatch, expectedCode) => {
        const h = createHarness({
          tutee: {
            id: "tutee-1",
            englishName: "Ineligible Survey Learner",
            status: "INACTIVE",
            updatedAt: new Date("2026-06-01T10:00:00Z"),
          },
          removalRequest: {
            id: "removal-1",
            tuteeId: "tutee-1",
            kind: "VOLUNTARY",
            state: "APPROVED",
          },
          survey: {
            id: "survey-1",
            email: "learner@example.test",
            tuteeId: "tutee-1",
            intakeTermId: "term-current",
            ...surveyPatch,
          },
        });

        await expect(
          createCaller({
            db: h.db,
            headers: new Headers(),
            session: adminSession(),
          }).admin.reinstateTutee({ requestId: "removal-1" }),
        ).rejects.toMatchObject({ code: expectedCode });

        expect(h.updatedRemovals).toHaveLength(0);
        expect(h.updatedTutees).toHaveLength(0);
        expect(mocks.preserveHistoricalAcademics).not.toHaveBeenCalled();
        expect(mocks.recordAudit).not.toHaveBeenCalled();
      },
    );
  });

  describe("#1325 admin.setTuteeStatus and admin.updateTutee preserve superseded transferred pairings on INACTIVE", () => {
    it("setTuteeStatus(..., INACTIVE) detaches only non-superseded active-term pairings and preserves superseded pairings", async () => {
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Transfer Learner",
          status: "ACTIVE",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
        },
        supersededPairingIds: ["pairing-superseded"],
        existingPairingLinks: [
          {
            pairingId: "pairing-current",
            termId: "term-current",
            subject: "Calculus",
          },
          {
            pairingId: "pairing-superseded",
            termId: "term-current",
            subject: "Physics",
          },
          {
            pairingId: "pairing-past",
            termId: "term-past",
            subject: "Chemistry",
          },
        ],
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.setTuteeStatus({
          id: "tutee-1",
          status: "INACTIVE",
          expectedUpdatedAt: h.updatedAt,
        }),
      ).resolves.toEqual({ ok: true });

      expect(h.deletedPairingTutees).toEqual([
        {
          where: {
            tuteeId: "tutee-1",
            pairingId: { in: ["pairing-current"] },
          },
        },
      ]);
      expect(mocks.releaseDisbandedPairingReservations).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-current"],
      );
      expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-current"],
        expect.any(Date),
        { prelockedUsers: true },
      );
      expect(h.events.indexOf("advisory:course-catalogue")).toBeLessThan(
        h.events.indexOf("advisory:session-planning"),
      );
      expect(h.events.indexOf("advisory:session-planning")).toBeLessThan(
        h.events.indexOf("advisory:tutee:tutee-1"),
      );
    });

    it("setTuteeStatus(..., INACTIVE) skips deleteMany and reservation release when only superseded active-term pairings exist", async () => {
      mocks.invalidateSessionPlansForPairings.mockClear();
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Superseded Only Learner",
          status: "ACTIVE",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
        },
        supersededPairingIds: ["pairing-superseded"],
        existingPairingLinks: [
          {
            pairingId: "pairing-superseded",
            termId: "term-current",
            subject: "Physics",
          },
        ],
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.setTuteeStatus({
          id: "tutee-1",
          status: "INACTIVE",
          expectedUpdatedAt: h.updatedAt,
        }),
      ).resolves.toEqual({ ok: true });

      expect(h.deletedPairingTutees).toHaveLength(0);
      expect(mocks.releaseDisbandedPairingReservations).not.toHaveBeenCalled();
      expect(mocks.invalidateSessionPlansForPairings).not.toHaveBeenCalled();
    });

    it("updateTutee(..., status: INACTIVE) detaches only non-superseded active-term pairings", async () => {
      mocks.invalidateSessionPlansForPairings.mockClear();
      const h = createHarness({
        tutee: {
          id: "tutee-1",
          englishName: "Updated Learner",
          status: "ACTIVE",
          updatedAt: new Date("2026-06-01T10:00:00Z"),
        },
        supersededPairingIds: ["pairing-superseded"],
        existingPairingLinks: [
          {
            pairingId: "pairing-current",
            termId: "term-current",
            subject: "Calculus",
          },
          {
            pairingId: "pairing-superseded",
            termId: "term-current",
            subject: "Physics",
          },
        ],
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.updateTutee({
          id: "tutee-1",
          englishName: "Updated Learner",
          status: "INACTIVE",
          expectedUpdatedAt: h.updatedAt,
        }),
      ).resolves.toMatchObject({ id: "tutee-1" });

      expect(h.deletedPairingTutees).toEqual([
        {
          where: {
            tuteeId: "tutee-1",
            pairingId: { in: ["pairing-current"] },
          },
        },
      ]);
      expect(mocks.releaseDisbandedPairingReservations).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-current"],
      );
      expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-current"],
        expect.any(Date),
        { prelockedUsers: true },
      );
      expect(h.events.indexOf("row:User:user-admin-1:SHARE")).toBeLessThan(
        h.events.indexOf("advisory:course-catalogue"),
      );
      expect(h.events.indexOf("advisory:course-catalogue")).toBeLessThan(
        h.events.indexOf("advisory:session-planning"),
      );
      expect(h.events.indexOf("advisory:session-planning")).toBeLessThan(
        h.events.indexOf("advisory:tutee:tutee-1"),
      );
    });
  });

  describe("#1330 real-SQL canonical lock ordering for requeueTutorTutees and setUserCanTutor(canTutor: false)", () => {
    it("requeueTutorTutees acquires program:period -> username-namespace -> actor -> planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:* and excludes superseded pairings", async () => {
      const h = createHarness({
        supersededPairingIds: ["pairing-superseded"],
        tutorPairings: [
          {
            id: "pairing-active",
            tutorId: "tutor-1",
            termId: "term-current",
            tutees: [{ tuteeId: "tutee-z" }, { tuteeId: "tutee-a" }],
          },
          {
            id: "pairing-superseded",
            tutorId: "tutor-1",
            termId: "term-current",
            tutees: [{ tuteeId: "tutee-superseded" }],
          },
        ],
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.requeueTutorTutees({
          tutorId: "tutor-1",
        }),
      ).resolves.toEqual({ ok: true, requeued: 1 });

      expect(h.events).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        "namespace-guard",
        "row:User:user-admin-1:SHARE",
        "advisory:planned-room-schedule",
        "advisory:session-planning",
        "advisory:tutor:tutor-1",
        "read:term.findFirst:term-current",
        "advisory:tutee:tutee-a",
        "advisory:tutee:tutee-z",
        "write:pairingTutee.deleteMany",
        "write:tutee.updateMany",
      ]);

      expect(h.deletedPairingTutees).toEqual([
        {
          where: {
            pairingId: { in: ["pairing-active"] },
            tuteeId: { in: ["tutee-a", "tutee-z"] },
          },
        },
      ]);
      expect(h.events).not.toContain("advisory:tutee:tutee-superseded");
      expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-active"],
        expect.any(Date),
        { prelockedUsers: true },
      );
    });

    it("setUserCanTutor(canTutor: false) acquires planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:* strictly before User/Tutor updates and excludes superseded pairings", async () => {
      mocks.invalidateSessionPlansForPairings.mockClear();
      const h = createHarness({
        supersededPairingIds: ["pairing-superseded"],
        tutorPairings: [
          {
            id: "pairing-active",
            tutorId: "tutor-1",
            termId: "term-current",
            tutees: [{ tuteeId: "tutee-z" }, { tuteeId: "tutee-a" }],
          },
          {
            id: "pairing-superseded",
            tutorId: "tutor-1",
            termId: "term-current",
            tutees: [{ tuteeId: "tutee-superseded" }],
          },
        ],
        targetUser: {
          id: "user-staff-1",
          role: "ADMIN",
          tutorId: "tutor-1",
        },
      });

      await expect(
        createCaller({
          db: h.db,
          headers: new Headers(),
          session: adminSession(),
        }).admin.setUserCanTutor({
          userId: "user-staff-1",
          canTutor: false,
        }),
      ).resolves.toEqual({ ok: true, linked: false });

      expect(h.events).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        "namespace-guard",
        "advisory:account-profile:user-staff-1",
        "row:User:user-admin-1:SHARE",
        "row:User:user-staff-1:UPDATE",
        "advisory:planned-room-schedule",
        "advisory:session-planning",
        "advisory:tutor:tutor-1",
        "read:term.findFirst:term-current",
        "advisory:tutee:tutee-a",
        "advisory:tutee:tutee-z",
        "write:user.update:user-staff-1",
        "write:tutor.update:tutor-1",
        "write:pairingTutee.deleteMany",
        "write:tutee.updateMany",
      ]);

      expect(h.deletedPairingTutees).toEqual([
        {
          where: {
            pairingId: { in: ["pairing-active"] },
            tuteeId: { in: ["tutee-a", "tutee-z"] },
          },
        },
      ]);
      expect(h.events).not.toContain("advisory:tutee:tutee-superseded");
      expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
        expect.anything(),
        ["pairing-active"],
        expect.any(Date),
        { prelockedUsers: true },
      );
    });
  });
});
