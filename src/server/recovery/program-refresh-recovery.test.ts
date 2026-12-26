import { beforeEach, describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import {
  afterCommitScope,
  flushCommittedEffects,
} from "~/server/db-scope";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const {
  mockLockEntity,
  mockLockUsernameNamespace,
  mockLockUsernameNamespaceProgram,
  mockLockCatalogue,
  mockLockPlannedRoomSchedule,
  mockLockStudentRequestReview,
  mockAccountHistoryReaderId,
  mockParticipantIdentity,
  mockChangeSchoolDeparture,
  mockPreserveHistoricalAcademics,
  mockAssertPairingGroupsRemainEligible,
  mockRequireSchoolParticipation,
  mockRequireAcademicConfirmation,
  mockRequirePolicy,
  mockAssertRecoveryAssignmentEligibility,
  mockInspectRecoveryParticipantEligibility,
  mockCreateRecoveryWorkflowDraft,
  mockInvalidateFeaturesCache,
  mockUpdateContinuationOpening,
  mockNewContinuationOpening,
  mockSettleContinuationOpening,
  mockRecordAudit,
  mockRecordDomainAudit,
  mockNotifyAdmins,
  mockValidateNextRecruitmentRefresh,
} = vi.hoisted(() => ({
  mockLockEntity: vi.fn(async (_tx: unknown, _key: string) => undefined),
  mockLockUsernameNamespace: vi.fn(async () => undefined),
  mockLockUsernameNamespaceProgram: vi.fn(async () => undefined),
  mockLockCatalogue: vi.fn(async () => undefined),
  mockLockPlannedRoomSchedule: vi.fn(async () => undefined),
  mockLockStudentRequestReview: vi.fn(async () => undefined),
  mockAccountHistoryReaderId: vi.fn(
    async (_tx: unknown, _userId: string) => null as string | null,
  ),
  mockParticipantIdentity: vi.fn(),
  mockChangeSchoolDeparture: vi.fn(
    async (
      _tx: unknown,
      _input: { userId: string },
      _actorId: unknown,
      _source: unknown,
      _opts?: { skipLock?: boolean },
    ) => undefined,
  ),
  mockPreserveHistoricalAcademics: vi.fn(
    async (_tx: unknown, _kind: string, _id: string) => undefined,
  ),
  mockAssertPairingGroupsRemainEligible: vi.fn(
    async (_tx: unknown, _input: { pairingIds?: string[] }) => undefined,
  ),
  mockRequireSchoolParticipation: vi.fn(async () => undefined),
  mockRequireAcademicConfirmation: vi.fn(async () => undefined),
  mockRequirePolicy: vi.fn(async () => undefined),
  mockAssertRecoveryAssignmentEligibility: vi.fn(async () => undefined),
  mockInspectRecoveryParticipantEligibility: vi.fn(async () => ({
    blockers: [],
    evidence: {},
  })),
  mockCreateRecoveryWorkflowDraft: vi.fn(async () => ({
    outcome: "AWAITING_OWNER_ACTION",
    draftId: "draft-1",
    ownerUserId: "student-owner-1",
    version: 1,
    destination: "/signup?recoveryDraft=draft-1",
    requiredAction: "Submit a new request.",
  })),
  mockInvalidateFeaturesCache: vi.fn(),
  mockUpdateContinuationOpening: vi.fn(async (_tx: unknown, id: string) => ({
    id,
  })),
  mockNewContinuationOpening: vi.fn(() => ({})),
  mockSettleContinuationOpening: vi.fn(async (_tx: unknown, id: string) => ({
    id,
  })),
  mockRecordAudit: vi.fn(async () => undefined),
  mockRecordDomainAudit: vi.fn(async () => undefined),
  mockNotifyAdmins: vi.fn(async () => undefined),
  mockValidateNextRecruitmentRefresh: vi.fn(),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockEntity: mockLockEntity,
  };
});

vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mockLockUsernameNamespace,
}));

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mockLockUsernameNamespaceProgram,
}));

vi.mock("~/server/qualifications", () => ({
  lockCatalogue: mockLockCatalogue,
}));

vi.mock("~/server/room-bookings", () => ({
  lockPlannedRoomSchedule: mockLockPlannedRoomSchedule,
}));

vi.mock("~/server/request-review", () => ({
  lockStudentRequestReview: mockLockStudentRequestReview,
}));

vi.mock("~/server/account-history", () => ({
  accountHistoryReaderId: mockAccountHistoryReaderId,
}));

vi.mock("~/server/recovery/adapters/shared", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    participantIdentity: mockParticipantIdentity,
    participantIdentitiesBatch: async (
      tx: unknown,
      kind: "TUTOR" | "TUTEE",
      ids: readonly string[],
    ) => {
      const map = new Map<string, unknown>();
      for (const id of ids) {
        map.set(id, await mockParticipantIdentity(tx, kind, id));
      }
      return map;
    },
  };
});

vi.mock("~/server/school-departure", () => ({
  changeSchoolDeparture: mockChangeSchoolDeparture,
  requireSchoolParticipation: mockRequireSchoolParticipation,
}));

vi.mock("~/server/school-departure-guards", () => ({
  requireSchoolParticipation: mockRequireSchoolParticipation,
}));

vi.mock("~/server/historical-academic-snapshot", () => ({
  preserveHistoricalAcademics: mockPreserveHistoricalAcademics,
}));

vi.mock("~/server/tutor-scheduling", () => ({
  assertPairingGroupsRemainEligible: mockAssertPairingGroupsRemainEligible,
}));

vi.mock("~/server/academics", () => ({
  requireAcademicConfirmation: mockRequireAcademicConfirmation,
}));

vi.mock("~/server/policy-acceptance", () => ({
  requirePolicy: mockRequirePolicy,
}));

vi.mock("~/server/recovery/adapters/assignment-eligibility", () => ({
  assertRecoveryAssignmentEligibility: mockAssertRecoveryAssignmentEligibility,
  inspectRecoveryAssignmentEligibility: vi.fn(async () => ({
    blockers: [],
    evidence: {},
  })),
  inspectRecoveryParticipantEligibility:
    mockInspectRecoveryParticipantEligibility,
  recoveryAssignmentSnapshot: vi.fn(),
}));

vi.mock("~/server/recovery/workflow-draft", () => ({
  createRecoveryWorkflowDraft: mockCreateRecoveryWorkflowDraft,
}));

vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    invalidateFeaturesCache: mockInvalidateFeaturesCache,
  };
});

vi.mock("~/server/program/continuation-opening", () => ({
  updateContinuationOpening: mockUpdateContinuationOpening,
  newContinuationOpening: mockNewContinuationOpening,
  settleContinuationOpening: mockSettleContinuationOpening,
}));

vi.mock("~/server/audit/log", () => ({
  recordAudit: mockRecordAudit,
}));

vi.mock("~/server/audit/evidence", () => ({
  recordDomainAudit: mockRecordDomainAudit,
}));

vi.mock("~/server/notifications/create", () => ({
  notifyAdmins: mockNotifyAdmins,
}));

vi.mock("~/server/program/next-recruitment", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    validateNextRecruitmentRefresh: mockValidateNextRecruitmentRefresh,
  };
});

import {
  programRefreshCheckpointAdapter,
  programRefreshOwnerIds,
} from "./adapters/program-refresh";
import { tutorCheckpointAdapter } from "./adapters/participant";
import { applyProgramRefresh } from "~/server/program/refresh";
import { processScheduledRefresh } from "~/server/program/scheduled-refresh";
import { recoveryHash } from "./capture";

const samplePreparationEvidence = {
  target: {
    sourceTermId: "term-1",
    sourceSchoolYear: "25-26",
    sourceQuarter: "Q3" as const,
    destinationSchoolYear: "25-26",
    destinationQuarter: "Q4" as const,
    semesterMode: false,
    modeRevision: 1,
  },
  timeZone: "Asia/Shanghai",
  preparations: {
    tutor: null,
    tutee: null,
  },
  destination: null,
  stagedFeatures: [],
};

describe("programRefreshOwnerIds & programRefreshCheckpointAdapter.lock (#1093, #1125)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccountHistoryReaderId.mockResolvedValue(null);
  });

  it("acquires sorted account-profile + User FOR UPDATE locks (including history readers and saved departures) BEFORE catalogue/room/planning locks and skips deleted saved participants", async () => {
    const events: string[] = [];
    mockLockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      events.push(`entity:${key}`);
    });
    mockLockUsernameNamespace.mockImplementation(async () => {
      events.push("username-namespace");
    });
    mockLockCatalogue.mockImplementation(async () => {
      events.push("catalogue");
    });
    mockLockPlannedRoomSchedule.mockImplementation(async () => {
      events.push("planned-room-schedule");
    });
    mockAccountHistoryReaderId.mockImplementation(
      async (_tx: unknown, userId: string) =>
        userId === "user-retired" ? "user-reader" : null,
    );
    mockParticipantIdentity.mockImplementation(
      async (_tx: unknown, kind: string, id: string) => ({
        ownerIds:
          kind === "TUTOR" && id === "tutor-1"
            ? ["user-retired"]
            : kind === "TUTEE" && id === "tutee-1"
              ? ["user-b"]
              : [],
        owners: [],
        binding: {},
      }),
    );

    const tx = {
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
            events.push(`user:FOR_UPDATE:${String(values[0])}`);
          } else if (sql.includes('FROM "Tutor"')) {
            events.push(`tutor:FOR_UPDATE:${String(values[0])}`);
          } else if (sql.includes('FROM "Tutee"')) {
            events.push(`tutee:FOR_UPDATE:${String(values[0])}`);
          } else if (sql.includes('FROM "Term"')) {
            events.push("term:FOR_UPDATE");
          }
          return [];
        },
      ),
      tutor: {
        findMany: vi.fn(
          async (args?: { where?: { id?: { in?: string[] } } }) => {
            const ids = args?.where?.id?.in;
            if (ids) {
              return ids
                .filter((id) => id !== "tutor-deleted")
                .map((id) => ({ id }));
            }
            return [{ id: "tutor-1", status: "ACTIVE" }];
          },
        ),
        findUnique: vi.fn(async (args: { where: { id: string } }) =>
          args.where.id === "tutor-deleted" ? null : { id: args.where.id },
        ),
      },
      tutee: {
        findMany: vi.fn(
          async (args?: { where?: { id?: { in?: string[] } } }) => {
            const ids = args?.where?.id?.in;
            if (ids) {
              return ids
                .filter((id) => id !== "tutee-deleted")
                .map((id) => ({ id }));
            }
            return [{ id: "tutee-1", status: "ACTIVE" }];
          },
        ),
        findUnique: vi.fn(async (args: { where: { id: string } }) =>
          args.where.id === "tutee-deleted" ? null : { id: args.where.id },
        ),
      },
      tutorProfileOwnership: { findMany: vi.fn(async () => []) },
      studentProfileOwnership: { findMany: vi.fn(async () => []) },
      pairingTutee: { findMany: vi.fn(async () => []) },
      studentSurvey: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      term: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "term-1",
          schoolYear: "2025-2026",
          quarter: "Q3",
          signupOpensAt: null,
          tutorSignupOpensAt: null,
        })),
        findUnique: vi.fn(
          async (args?: { where?: { id?: string } }) =>
            args?.where?.id === "term-1"
              ? {
                  id: "term-1",
                  schoolYear: "2025-2026",
                  quarter: "Q3",
                  signupOpensAt: null,
                  tutorSignupOpensAt: null,
                }
              : null,
        ),
      },
      user: {
        findMany: vi.fn(
          async (args?: {
            where?: {
              tutorId?: { in?: string[] };
              studentId?: { in?: string[] };
            };
          }) => {
            if (args?.where?.tutorId?.in?.includes("tutor-1")) {
              return [{ id: "user-retired" }];
            }
            if (args?.where?.studentId?.in?.includes("tutee-1")) {
              return [{ id: "user-b" }];
            }
            return [];
          },
        ),
      },
      scheduledProgramRefresh: {
        findUnique: vi.fn(async () => null),
      },
      programFeature: { findMany: vi.fn(async () => []) },
    } as unknown as TransactionDb;

    const saved = {
      version: 1 as const,
      sourceId: "term-1",
      source: {
        id: "term-1",
        signupOpensAt: null,
        tutorSignupOpensAt: null,
      },
      destination: {
        schoolYear: "2025-2026",
        quarter: "Q4" as const,
      },
      destinationBefore: null,
      features: [],
      scheduleId: null,
      tutors: [
        { id: "tutor-1", status: "ACTIVE", bindingHash: "h1" },
        { id: "tutor-deleted", status: "ACTIVE", bindingHash: "h2" },
      ],
      tutees: [
        { id: "tutee-1", status: "ACTIVE", bindingHash: "h3" },
        { id: "tutee-deleted", status: "ACTIVE", bindingHash: "h4" },
      ],
      departures: [{ userId: "user-a", reason: null, revision: 0 }],
      surveys: [],
      memberships: [],
    };

    const owners = await programRefreshOwnerIds(tx, "term-1", saved);
    expect(owners).toEqual([
      "user-a",
      "user-b",
      "user-reader",
      "user-retired",
    ]);

    events.length = 0;
    await programRefreshCheckpointAdapter.lock(tx, "term-1", saved);

    const lastProfileIdx = events.indexOf("user:FOR_UPDATE:user-retired");
    const catalogueIdx = events.indexOf("catalogue");
    const roomIdx = events.indexOf("planned-room-schedule");
    const planningIdx = events.indexOf("entity:session-planning");

    expect(events.slice(0, lastProfileIdx + 1)).toEqual([
      "username-namespace",
      "entity:account-profile:user-a",
      "entity:account-profile:user-b",
      "entity:account-profile:user-reader",
      "entity:account-profile:user-retired",
      "user:FOR_UPDATE:user-a",
      "user:FOR_UPDATE:user-b",
      "user:FOR_UPDATE:user-reader",
      "user:FOR_UPDATE:user-retired",
    ]);
    expect(catalogueIdx).toBeGreaterThan(lastProfileIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
  });
});

describe("processScheduledRefresh & applyProgramRefresh lock order and graduation safety (#1093, #1125)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAccountHistoryReaderId.mockResolvedValue(null);
    mockValidateNextRecruitmentRefresh.mockResolvedValue({
      target: samplePreparationEvidence.target,
      preparations: { tutor: null, tutee: null },
      refreshEvidence: samplePreparationEvidence,
    });
  });

  function makeRefreshTx(options?: {
    headUserId?: string;
    headOwnsTutor?: boolean;
    graduatingTutors?: Array<{
      id: string;
      user: {
        id: string;
        role: string;
        mergedIntoId: string | null;
        recoveryVoidedAt: Date | null;
        schoolDeparture: { revision: number } | null;
      } | null;
    }>;
  }) {
    const ops: string[] = [];
    const headId = options?.headUserId ?? "head-user";

    mockLockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      ops.push(`entity:${key}`);
    });
    mockLockUsernameNamespace.mockImplementation(async () => {
      ops.push("username-namespace");
    });
    mockLockUsernameNamespaceProgram.mockImplementation(async () => {
      ops.push("username-namespace");
    });
    mockLockCatalogue.mockImplementation(async () => {
      ops.push("catalogue");
    });
    mockLockPlannedRoomSchedule.mockImplementation(async () => {
      ops.push("planned-room-schedule");
    });
    mockParticipantIdentity.mockImplementation(
      async (_tx: unknown, kind: string, id: string) => ({
        ownerIds:
          kind === "TUTOR" && id === "tutor-head" && options?.headOwnsTutor
            ? [headId]
            : kind === "TUTOR" && id === "tutor-grad"
              ? ["grad-user-1"]
              : [],
        owners: [],
        binding: { source: { id, personId: null } },
      }),
    );

    const tx = {
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join(" ").replace(/\s+/g, " ").trim();
          if (sql.includes("clock_timestamp")) {
            return [{ now: new Date("2026-09-10T00:00:00Z") }];
          }
          if (sql.includes("txid_current")) {
            return [{ transactionId: "12345" }];
          }
          if (sql.includes("current_setting('shbs.recovery_action'")) {
            return [{ action: null, kind: null, compensating: null }];
          }
          if (sql.includes('FROM "Term"') && sql.includes("FOR UPDATE")) {
            ops.push("term:FOR_UPDATE");
            return [{ id: "term-1" }];
          }
          if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
            ops.push(`user:FOR_UPDATE:${String(values[0])}`);
            return [{ id: values[0] }];
          }
          if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
            ops.push(`user:FOR_SHARE:${String(values[0])}`);
            return [{ id: values[0] }];
          }
          return [];
        },
      ),
      scheduledProgramRefresh: {
        findUnique: vi.fn(async () => ({
          id: "sched-1",
          state: "SCHEDULED",
          sourceTermId: "term-1",
          sourceSchoolYear: "25-26",
          sourceQuarter: "Q3",
          destinationSchoolYear: "25-26",
          destinationQuarter: "Q4",
          semesterMode: false,
          executeAt: new Date("2026-09-09T00:00:00Z"),
          timeZone: "Asia/Shanghai",
          authorizedById: headId,
          authorizedByName: "Head User",
          authorityRevision: 3,
          version: 1,
          expectedPreparation: superjson.serialize(samplePreparationEvidence),
        })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "sched-1",
          sourceTermId: "term-1",
          sourceSchoolYear: "25-26",
          sourceQuarter: "Q3",
          destinationSchoolYear: "25-26",
          destinationQuarter: "Q4",
          semesterMode: false,
          executeAt: new Date("2026-09-09T00:00:00Z"),
          timeZone: "Asia/Shanghai",
          authorizedById: headId,
          authorizedByName: "Head User",
          version: 2,
          state: data.state ?? "COMPLETED",
          blockedReason: null,
          completedAt: new Date("2026-09-10T00:00:00Z"),
          failedAt: null,
          failureCount: 0,
          createdAt: new Date("2026-09-01T00:00:00Z"),
          updatedAt: new Date("2026-09-10T00:00:00Z"),
        })),
      },
      user: {
        findUnique: vi.fn(async () => ({
          id: headId,
          name: "Head User",
          username: "head",
          role: "HEAD",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          refreshAuthorityRevision: 3,
        })),
        findMany: vi.fn(
          async (args?: { where?: { tutorId?: { in?: string[] } } }) => {
            const ids = args?.where?.tutorId?.in ?? [];
            const rows: Array<{ id: string }> = [];
            if (options?.headOwnsTutor && ids.includes("tutor-head")) {
              rows.push({ id: headId });
            }
            if (ids.includes("tutor-grad")) {
              rows.push({ id: "grad-user-1" });
            }
            return rows;
          },
        ),
      },
      tutorProfileOwnership: { findMany: vi.fn(async () => []) },
      studentProfileOwnership: { findMany: vi.fn(async () => []) },
      tutor: {
        findMany: vi.fn(async (args?: { include?: unknown }) => {
          if (args?.include) return options?.graduatingTutors ?? [];
          return options?.headOwnsTutor
            ? [{ id: "tutor-head", status: "ACTIVE" }]
            : [];
        }),
        findUnique: vi.fn(async (args: { where: { id: string } }) => ({
          id: args.where.id,
        })),
        updateMany: vi.fn(async () => ({
          count: options?.graduatingTutors?.length ?? 0,
        })),
      },
      tutee: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      pairingTutee: { findMany: vi.fn(async () => []) },
      studentSurvey: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      schoolDeparture: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
      },
      term: {
        findFirst: vi.fn(async () => ({
          id: "term-1",
          schoolYear: "2025-2026",
          quarter: "Q3",
          name: "2025-2026 Q3",
          active: true,
        })),
        findMany: vi.fn(async () => [{ id: "term-1" }]),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "term-1",
          schoolYear: "2025-2026",
          quarter: "Q3",
          signupOpensAt: null,
          tutorSignupOpensAt: null,
        })),
        findUnique: vi.fn(
          async (args?: { where?: { id?: string } }) =>
            args?.where?.id === "term-1"
              ? {
                  id: "term-1",
                  schoolYear: "2025-2026",
                  quarter: "Q3",
                  signupOpensAt: null,
                  tutorSignupOpensAt: null,
                }
              : { id: "term-2" },
        ),
      },
      programFeature: {
        findMany: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
      },
      recoveryAction: {
        create: vi.fn(async () => ({ id: "action-1" })),
        update: vi.fn(async () => ({ id: "action-1" })),
      },
      recoveryCheckpoint: {
        create: vi.fn(async () => ({ id: "cp-1" })),
      },
      recoveryTrackedEntity: { createMany: vi.fn(async () => ({ count: 1 })) },
      recoveryEvent: { create: vi.fn(async () => ({ id: "ev-1" })) },
    };

    const rootDb = {
      $transaction: vi.fn(
        async (fn: (client: TransactionDb) => Promise<unknown>) =>
          fn(tx as unknown as TransactionDb),
      ),
    } as unknown as DomainDb;

    return { rootDb, tx: tx as unknown as TransactionDb, ops };
  }

  it("processScheduledRefresh never acquires User FOR SHARE before lockCheckpointActorAndProfiles when Head owns an active tutor profile (#1093)", async () => {
    const { rootDb, ops } = makeRefreshTx({
      headUserId: "head-tutor-user",
      headOwnsTutor: true,
    });

    const out = await processScheduledRefresh(rootDb, "sched-1");
    expect(out?.state).toBe("COMPLETED");

    // Zero User FOR SHARE calls on the Head who owns a tutor profile (locked directly FOR UPDATE)
    expect(ops).not.toContain("user:FOR_SHARE:head-tutor-user");
    const periodIdx = ops.indexOf("entity:program:period");
    const tzIdx = ops.indexOf("entity:program-timezone");
    const nsIdx = ops.indexOf("username-namespace");
    const profileIdx = ops.indexOf("entity:account-profile:head-tutor-user");
    const userUpdateIdx = ops.indexOf("user:FOR_UPDATE:head-tutor-user");
    const catalogueIdx = ops.indexOf("catalogue");
    const roomIdx = ops.indexOf("planned-room-schedule");
    const planningIdx = ops.indexOf("entity:session-planning");

    expect(periodIdx).toBe(0);
    expect(tzIdx).toBeGreaterThan(periodIdx);
    expect(nsIdx).toBeGreaterThan(tzIdx);
    expect(profileIdx).toBeGreaterThan(nsIdx);
    expect(userUpdateIdx).toBeGreaterThan(profileIdx);
    expect(catalogueIdx).toBeGreaterThan(userUpdateIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
  });

  it("applyProgramRefresh skips VIEWER, retired, and recovery-voided accounts for changeSchoolDeparture and passes skipLock: true in sorted userId order (#1125)", async () => {
    const { rootDb, ops } = makeRefreshTx({
      graduatingTutors: [
        {
          id: "t-z",
          user: {
            id: "user-z",
            role: "TUTOR",
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: { revision: 2 },
          },
        },
        {
          id: "t-viewer",
          user: {
            id: "user-viewer",
            role: "VIEWER",
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
          },
        },
        {
          id: "t-retired",
          user: {
            id: "user-retired",
            role: "TUTOR",
            mergedIntoId: "user-live",
            recoveryVoidedAt: null,
            schoolDeparture: null,
          },
        },
        {
          id: "t-voided",
          user: {
            id: "user-voided",
            role: "TUTOR",
            mergedIntoId: null,
            recoveryVoidedAt: new Date("2026-08-01T00:00:00Z"),
            schoolDeparture: null,
          },
        },
        {
          id: "t-a",
          user: {
            id: "user-a",
            role: "TUTOR",
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
          },
        },
      ],
    });

    const result = await applyProgramRefresh(
      rootDb,
      {
        confirm: "REFRESH",
        expectedTermId: "term-1",
        expectedPreparation: samplePreparationEvidence,
      },
      { id: "head-user", name: "Head User" },
    );

    expect(result.graduatedTutors).toBe(5);
    expect(ops.indexOf("entity:program:period")).toBe(0);
    expect(ops.lastIndexOf("entity:program-timezone")).toBeLessThan(
      ops.indexOf("catalogue"),
    );
    expect(ops.indexOf("catalogue")).toBeLessThan(
      ops.indexOf("planned-room-schedule"),
    );
    expect(ops.indexOf("planned-room-schedule")).toBeLessThan(
      ops.indexOf("entity:session-planning"),
    );
    expect(mockChangeSchoolDeparture).toHaveBeenCalledTimes(2);
    expect(mockChangeSchoolDeparture).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({
        userId: "user-a",
        action: "GRADUATED",
        expectedRevision: 0,
      }),
      "head-user",
      "PROGRAM_REFRESH",
      { skipLock: true },
    );
    expect(mockChangeSchoolDeparture).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({}),
      expect.objectContaining({
        userId: "user-z",
        action: "GRADUATED",
        expectedRevision: 2,
      }),
      "head-user",
      "PROGRAM_REFRESH",
      { skipLock: true },
    );
  });
});

describe("programRefreshCheckpointAdapter.apply & tutorCheckpointAdapter.apply (#1094, #1125)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("defers invalidateFeaturesCache until commit, calls changeSchoolDeparture with skipLock: true sorted by userId, preserves historical academics, and verifies assertPairingGroupsRemainEligible", async () => {
    const ops: string[] = [];
    mockChangeSchoolDeparture.mockImplementation(
      async (_tx: unknown, input: { userId: string }, _a: unknown, _s: unknown, opts?: { skipLock?: boolean }) => {
        ops.push(`departure:${input.userId}:skipLock=${String(opts?.skipLock)}`);
      },
    );
    mockPreserveHistoricalAcademics.mockImplementation(
      async (_tx: unknown, kind: string, id: string) => {
        ops.push(`preserve:${kind}:${id}`);
      },
    );
    mockAssertPairingGroupsRemainEligible.mockImplementation(
      async (_tx: unknown, input: { pairingIds?: string[] }) => {
        ops.push(`groupEligible:${(input.pairingIds ?? []).join(",")}`);
      },
    );

    mockParticipantIdentity.mockResolvedValue({
      ownerIds: ["tutor-owner-1"],
      owners: [
        {
          id: "tutor-owner-1",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          tutorAccessRevoked: false,
        },
      ],
      binding: {},
    });

    const tx = {
      term: {
        findUnique: vi.fn(async () => ({ id: "term-2" })),
        update: vi.fn(async () => ({ id: "term-1" })),
      },
      programFeature: {
        findUnique: vi.fn(async () => ({ key: "CREW", enabled: false })),
        update: vi.fn(async () => ({ key: "CREW", enabled: true })),
      },
      schoolDeparture: {
        findUnique: vi.fn(async (args: { where: { userId: string } }) => ({
          userId: args.where.userId,
          reason: "GRADUATED",
          revision: 1,
        })),
      },
      studentSurvey: {
        findUnique: vi.fn(async (args: { where: { id: string } }) => ({
          id: args.where.id,
          state: args.where.id === "survey-closed" ? "CLOSED" : "OPEN",
          confirmedAt: new Date("2026-09-01T00:00:00Z"),
          verificationDueAt: null,
        })),
        findUniqueOrThrow: vi.fn(async (args: { where: { id: string } }) => ({
          id: args.where.id,
          state: args.where.id === "survey-closed" ? "CLOSED" : "OPEN",
          confirmedAt: new Date("2026-09-01T00:00:00Z"),
          verificationDueAt: null,
        })),
      },
      tutor: {
        findUnique: vi.fn(async () => ({ status: "GRADUATED" })),
        findUniqueOrThrow: vi.fn(async () => ({ status: "GRADUATED" })),
        update: vi.fn(async (args: { where: { id: string } }) => {
          ops.push(`tutor:update:${args.where.id}`);
          return { id: args.where.id };
        }),
      },
      tutee: {
        findUnique: vi.fn(async () => ({ status: "INACTIVE" })),
        findUniqueOrThrow: vi.fn(async () => ({ status: "INACTIVE" })),
        update: vi.fn(async (args: { where: { id: string } }) => {
          ops.push(`tutee:update:${args.where.id}`);
          return { id: args.where.id };
        }),
      },
      pairingTutee: {
        createMany: vi.fn(async (args: { data: { pairingId: string; tuteeId: string } }) => {
          ops.push(`pairingTutee:create:${args.data.pairingId}:${args.data.tuteeId}`);
          return { count: 1 };
        }),
      },
    } as unknown as TransactionDb;

    const saved = {
      version: 1 as const,
      sourceId: "term-1",
      source: {
        id: "term-1",
        signupOpensAt: null,
        tutorSignupOpensAt: null,
      },
      destination: {
        schoolYear: "2025-2026",
        quarter: "Q4" as const,
      },
      destinationBefore: null,
      features: [{ key: "CREW" as const, enabled: true }],
      scheduleId: null,
      tutors: [{ id: "tutor-1", status: "ACTIVE", bindingHash: "h1" }],
      tutees: [
        { id: "tutee-keep", status: "ACTIVE", bindingHash: "h2" },
        { id: "tutee-draft", status: "ACTIVE", bindingHash: "h3" },
      ],
      departures: [
        { userId: "user-z", reason: null, revision: 0 },
        { userId: "user-a", reason: null, revision: 0 },
      ],
      surveys: [
        {
          id: "survey-closed",
          tuteeId: "tutee-draft",
          state: "OPEN",
          answers: {},
        },
      ],
      memberships: [
        {
          pairingId: "pairing-group-1",
          tuteeId: "tutee-keep",
          scheduleHash: "s1",
          enrollmentHash: "e1",
        },
        {
          pairingId: "pairing-group-1",
          tuteeId: "tutee-draft",
          scheduleHash: "s2",
          enrollmentHash: "e2",
        },
      ],
    };

    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };

    await afterCommitScope.run(queue, async () => {
      await programRefreshCheckpointAdapter.apply(
        tx,
        "term-1",
        saved,
        { id: "head-1", name: "Head" },
        "Restore accidental refresh",
        { actionId: "action-1", scope: [], changes: [], events: [] },
      );
      // Must NOT invalidate pre-commit
      expect(mockInvalidateFeaturesCache).not.toHaveBeenCalled();
    });

    // Flushed after commit
    await afterCommitScope.run(queue, flushCommittedEffects);
    expect(mockInvalidateFeaturesCache).toHaveBeenCalledTimes(1);

    expect(ops).toEqual([
      "departure:user-a:skipLock=true",
      "departure:user-z:skipLock=true",
      "preserve:TUTOR:tutor-1",
      "tutor:update:tutor-1",
      "preserve:TUTEE:tutee-keep",
      "tutee:update:tutee-keep",
      "pairingTutee:create:pairing-group-1:tutee-keep",
      "groupEligible:pairing-group-1",
    ]);
  });

  it("tutorCheckpointAdapter.apply calls preserveHistoricalAcademics before reactivating saved.children (#1125)", async () => {
    const ops: string[] = [];
    mockPreserveHistoricalAcademics.mockImplementation(
      async (_tx: unknown, kind: string, id: string) => {
        ops.push(`preserve:${kind}:${id}`);
      },
    );
    const binding = { source: { id: "tutor-1" } };
    mockParticipantIdentity.mockResolvedValue({
      binding,
      ownerIds: ["tutor-user"],
      owners: [],
      sourceRestrictions: { blockers: [], accounts: [] },
    });

    const tx = {
      tutor: {
        update: vi.fn(async () => {
          ops.push("tutor:update:tutor-1");
          return { id: "tutor-1" };
        }),
      },
      tutee: {
        update: vi.fn(async (args: { where: { id: string } }) => {
          ops.push(`tutee:update:${args.where.id}`);
          return { id: args.where.id };
        }),
      },
      pairingTutee: {
        findMany: vi.fn(async () => []),
      },
    } as unknown as TransactionDb;

    const saved = {
      version: 1 as const,
      kind: "TUTOR" as const,
      id: "tutor-1",
      status: "ACTIVE",
      termId: "term-1",
      bindingHash: recoveryHash(binding),
      pairings: [],
      memberships: [],
      children: [
        {
          id: "child-active",
          status: "ACTIVE" as const,
        },
        {
          id: "child-inactive",
          status: "INACTIVE" as const,
        },
      ],
    };

    await tutorCheckpointAdapter.apply(
      tx,
      "tutor-1",
      saved,
      { id: "admin-1", name: "Admin" },
      "Restore tutor status",
      { actionId: "action-1", scope: [], changes: [], events: [] },
    );

    expect(ops).toEqual([
      "preserve:TUTOR:tutor-1",
      "tutor:update:tutor-1",
      "preserve:TUTEE:child-active",
      "tutee:update:child-active",
      "tutee:update:child-inactive",
    ]);
  });
});
