import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const {
  assertFeatureEnabledMock,
  getFeaturesMock,
  syncPunishmentRemovalMock,
  reconsiderSessionFlagMock,
  recordAuditMock,
  withAutomaticRecoveryCheckpointMock,
  notifyUsersMock,
  managementNotificationRecipientsMock,
} = vi.hoisted(() => ({
  assertFeatureEnabledMock: vi.fn(async () => undefined),
  getFeaturesMock: vi.fn(async () => ({ DISCIPLINE: true })),
  syncPunishmentRemovalMock: vi.fn(async () => ({ removed: false })),
  reconsiderSessionFlagMock: vi.fn(async () => undefined),
  recordAuditMock: vi.fn(async () => undefined),
  withAutomaticRecoveryCheckpointMock: vi.fn(
    async (
      _tx: unknown,
      _target: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
      _options?: unknown,
    ) => work(),
  ),
  notifyUsersMock: vi.fn(async () => undefined),
  managementNotificationRecipientsMock: vi.fn(async () => []),
}));

vi.mock("~/server/program/features", () => ({
  assertFeatureEnabled: assertFeatureEnabledMock,
  getFeatures: getFeaturesMock,
}));

vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: syncPunishmentRemovalMock,
}));

vi.mock("~/server/crew/flags", () => ({
  reconsiderSessionFlag: reconsiderSessionFlagMock,
}));

vi.mock("~/server/audit/record", () => ({
  recordAudit: recordAuditMock,
}));

vi.mock("~/server/recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: withAutomaticRecoveryCheckpointMock,
}));

vi.mock("~/server/recovery/checkpoint-context", () => ({
  withAutomaticRecoveryCheckpoint: withAutomaticRecoveryCheckpointMock,
}));

vi.mock("~/server/notifications/core", () => ({
  notifyUsers: notifyUsersMock,
  managementNotificationRecipients: managementNotificationRecipientsMock,
}));

import { correctCardReview, planParticipantUserLocks } from "./card";
import { correctAttendance } from "./attendance";

beforeEach(() => {
  vi.clearAllMocks();
});

function makeConsolidationMap(pairs: Record<string, string>) {
  return vi.fn(
    async ({
      where,
    }: {
      where: { kind_sourceId: { kind: string; sourceId: string } };
    }) => {
      const targetId = pairs[where.kind_sourceId.sourceId];
      return targetId ? { active: true, targetId } : null;
    },
  );
}

describe("#1105 canonical pre-locking before syncPunishmentRemoval", () => {
  it("correctCardReview pre-locks a single (non-consolidated) tutee's survey and tutee locks before the CARD checkpoint", async () => {
    const events: string[] = [];
    let cardReads = 0;
    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            strings.join("?").includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          )
            events.push(`lock:${values[0]}`);
          return 0;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          const table = sql.includes('"StudentSurvey"')
            ? "StudentSurvey"
            : sql.includes('"User"')
              ? "User"
              : "Other";
          events.push(`row:${table}:${(typeof values[0] === "string" ? values[0] : "")}`);
          return [{ id: values[0] }];
        },
      ),
      term: { findFirst: vi.fn(async () => ({ id: "term-1" })) },
      participantConsolidation: { findUnique: vi.fn(async () => null) },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      personPartitionReceipt: { findMany: vi.fn(async () => []) },
      personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
      personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
      studentSurvey: {
        findUnique: vi.fn(async () => ({
          id: "survey-1",
          email: "learner@example.test",
        })),
      },
      tutee: {
        findUnique: vi.fn(async () => ({ id: "tutee-1" })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "tutee-1",
          personId: null,
          historyIdentityRevision: 0,
        })),
      },
      user: {
        findUnique: vi.fn(async () => ({
          id: "user-head",
          name: "Head",
          username: "head",
          role: "HEAD",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId === "tutee-1") return [{ id: "user-owner-1" }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      disciplinaryCard: {
        findUnique: vi.fn(async () => ({ tuteeId: "tutee-1" })),
        findUniqueOrThrow: vi.fn(async () =>
          ++cardReads === 1
            ? {
                reviewStatus: "VALID",
                reviewNote: null,
                reviewedAt: null,
                reviewedById: null,
                tuteeId: "tutee-1",
                tutee: { englishName: "Learner" },
              }
            : { updatedAt: new Date("2026-10-10T10:05:00Z") },
        ),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    withAutomaticRecoveryCheckpointMock.mockImplementationOnce(
      async (_tx, _target, _actor, work) => {
        events.push("checkpoint");
        return work();
      },
    );
    const db = {
      $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as DomainDb;

    await correctCardReview(
      db,
      {
        id: "card-1",
        reviewStatus: "INVALID",
        expectedUpdatedAt: new Date("2026-10-10T10:00:00Z"),
      },
      { id: "user-head" },
    );

    const at = (event: string) => events.indexOf(event);
    expect(at("lock:account-profile:user-owner-1")).toBeGreaterThan(
      at("lock:identity:username-namespace"),
    );
    expect(at("row:User:user-head")).toBeGreaterThan(
      at("lock:account-profile:user-owner-1"),
    );
    expect(at("lock:course-catalogue")).toBeGreaterThan(
      at("row:User:user-owner-1"),
    );
    expect(at("lock:session-planning")).toBeGreaterThan(
      at("lock:course-catalogue"),
    );
    expect(at("lock:student-survey:learner@example.test")).toBeGreaterThan(
      at("lock:session-planning"),
    );
    expect(at("row:StudentSurvey:survey-1")).toBeGreaterThan(
      at("lock:student-survey:learner@example.test"),
    );
    expect(at("lock:tutee:tutee-1")).toBeGreaterThan(
      at("row:StudentSurvey:survey-1"),
    );
    // Every participant lock precedes the CARD checkpoint (and its adapter.lock).
    expect(at("checkpoint")).toBeGreaterThan(at("lock:tutee:tutee-1"));
  });
  it("planParticipantUserLocks sorts/deduplicates IDs and lets UPDATE dominate SHARE when actor is also an owner", () => {
    const plan = planParticipantUserLocks({
      actorId: "user-b",
      rawTuteeIds: ["tutee-z", "tutee-b", "tutee-z"],
      executionTuteeIds: ["tutee-a", "tutee-b"],
      ownerIds: ["user-c", "user-b", "user-a", "user-b"],
    });
    expect(plan.tuteeIds).toEqual(["tutee-a", "tutee-b", "tutee-z"]);
    expect(plan.profileLockUserIds).toEqual(["user-a", "user-b", "user-c"]);
    expect(plan.userRowLocks).toEqual([
      { userId: "user-a", mode: "UPDATE" },
      { userId: "user-b", mode: "UPDATE" },
      { userId: "user-c", mode: "UPDATE" },
    ]);
  });

  it("correctCardReview pre-locks sorted account-profile:*, User FOR UPDATE/FOR SHARE, and consolidated execution tutee:* before checkpoint and syncPunishmentRemoval", async () => {
    const events: string[] = [];
    const expectedUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
    const nextUpdatedAt = new Date("2026-10-10T10:05:00.000Z");
    let findCardOrThrowCalls = 0;

    // Consolidate tutee-z -> tutee-a, where owner of tutee-a is user-owner-a and actor is user-head
    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            strings.join("?").includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            events.push(`lock:${values[0]}`);
          }
          return 0;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?").replace(/\s+/g, " ").trim();
          const mode = sql.includes("FOR UPDATE")
            ? "UPDATE"
            : sql.includes("FOR SHARE")
              ? "SHARE"
              : "OTHER";
          events.push(`row:${sql.includes('"User"') ? "User" : "Other"}:${mode}:${(typeof values[0] === "string" ? values[0] : "")}`);
          return [{ id: values[0] ?? "user-head" }];
        },
      ),
      term: { findFirst: vi.fn(async () => ({ id: "term-1" })) },
      participantConsolidation: {
        findUnique: makeConsolidationMap({ "tutee-z": "tutee-a" }),
      },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      personPartitionReceipt: { findMany: vi.fn(async () => []) },
      personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
      personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
      studentSurvey: { findUnique: vi.fn(async () => null) },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
        })),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          personId: where.id === "tutee-a" ? "person-a" : "person-z",
          historyIdentityRevision: 0,
        })),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId === "tutee-a") return [{ id: "user-owner-a" }];
            if (where?.studentId === "tutee-z") return [{ id: "user-owner-z" }];
            if (where?.studentId === "tutee-m") return [{ id: "user-owner-m" }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      person: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          users: where.id === "person-a" ? [{ id: "user-owner-a" }] : [{ id: "user-owner-z" }],
          tutors: [],
          tutees: [{ id: where.id === "person-a" ? "tutee-a" : "tutee-z" }],
        })),
      },
      user: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { id?: string; studentId?: string };
          }) => {
            if (where.studentId === "tutee-a") return { id: "user-owner-a" };
            if (where.studentId === "tutee-z") return { id: "user-owner-z" };
            if (where.studentId) return null;
            events.push("user.findUnique:actor");
            return {
              id: "user-head",
              name: "Head Admin",
              username: "head",
              role: "HEAD",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            };
          },
        ),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId === "tutee-a") return [{ id: "user-owner-a" }];
            if (where?.studentId === "tutee-z") return [{ id: "user-owner-z" }];
            if (where?.studentId === "tutee-m") return [{ id: "user-owner-m" }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      disciplinaryCard: {
        findUnique: vi.fn(async () => ({ tuteeId: "tutee-z" })),
        findUniqueOrThrow: vi.fn(async () => {
          findCardOrThrowCalls += 1;
          if (findCardOrThrowCalls === 1) {
            return {
              reviewStatus: "PENDING",
              reviewNote: null,
              reviewedAt: null,
              reviewedById: null,
              tuteeId: "tutee-z",
              tutee: { englishName: "Consolidated Learner" },
            };
          }
          return { updatedAt: nextUpdatedAt };
        }),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };

    const db = {
      $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as DomainDb;

    await correctCardReview(
      db,
      {
        id: "card-1",
        reviewStatus: "VALID",
        expectedUpdatedAt,
      },
      { id: "user-head", name: "Head Admin" },
    );

    const periodIdx = events.indexOf("lock:program:period");
    const usernameIdx = events.indexOf("lock:identity:username-namespace");
    const profileAIdx = events.indexOf("lock:account-profile:user-owner-a");
    const profileZIdx = events.indexOf("lock:account-profile:user-owner-z");
    const rowHeadIdx = events.indexOf("row:User:SHARE:user-head");
    const rowOwnerAIdx = events.indexOf("row:User:UPDATE:user-owner-a");
    const rowOwnerZIdx = events.indexOf("row:User:UPDATE:user-owner-z");
    const actorReadIdx = events.indexOf("user.findUnique:actor");
    const catalogueIdx = events.indexOf("lock:course-catalogue");
    const roomIdx = events.indexOf("lock:planned-room-schedule");
    const planningIdx = events.indexOf("lock:session-planning");
    const tuteeAIdx = events.indexOf("lock:tutee:tutee-a");
    const tuteeZIdx = events.indexOf("lock:tutee:tutee-z");

    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(usernameIdx).toBeGreaterThan(periodIdx);
    expect(profileAIdx).toBeGreaterThan(usernameIdx);
    expect(profileZIdx).toBeGreaterThan(profileAIdx);
    // User row locks sorted ascending ("user-head" < "user-owner-a" < "user-owner-z")
    expect(rowHeadIdx).toBeGreaterThan(profileZIdx);
    expect(rowOwnerAIdx).toBeGreaterThan(rowHeadIdx);
    expect(rowOwnerZIdx).toBeGreaterThan(rowOwnerAIdx);
    expect(actorReadIdx).toBeGreaterThan(rowOwnerZIdx);
    expect(catalogueIdx).toBeGreaterThan(actorReadIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    // Consolidated execution tutee-a locked in sorted order BEFORE raw tutee-z
    expect(tuteeAIdx).toBeGreaterThan(planningIdx);
    expect(tuteeZIdx).toBeGreaterThan(tuteeAIdx);

    expect(withAutomaticRecoveryCheckpointMock).toHaveBeenCalledWith(
      tx,
      { adapter: "CARD", sourceId: "card-1" },
      { id: "user-head", name: "Head Admin" },
      expect.any(Function),
      { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
    );
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(tx, "tutee-z", {
      prelockedProfiles: true,
    });
  });

  it("correctAttendance pre-locks sorted account-profile:*, User rows, and consolidated execution tutee:* before checkpoint and syncPunishmentRemoval", async () => {
    const events: string[] = [];
    const sessionUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
    const sessionDate = new Date("2026-10-08T00:00:00.000Z");

    const sessionRecord = {
      id: "sess-1",
      mergeGroupId: null,
      tutorId: "tutor-1",
      date: sessionDate,
      startMin: 540,
      endMin: 585,
      tutorStatus: "PRESENT",
      tutorAbsentReason: null,
      comments: "Good",
      online: false,
      actualRoomId: "room-1",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      updatedAt: sessionUpdatedAt,
      tutees: [
        {
          tuteeId: "tutee-z",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Consolidated Z" },
        },
        {
          tuteeId: "tutee-m",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Standalone M" },
        },
      ],
      cards: [],
      flags: [],
    };

    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (
            strings.join("?").includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            events.push(`lock:${values[0]}`);
          }
          return 0;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?").replace(/\s+/g, " ").trim();
          const mode = sql.includes("FOR UPDATE")
            ? "UPDATE"
            : sql.includes("FOR SHARE")
              ? "SHARE"
              : "OTHER";
          events.push(`row:${sql.includes('"User"') ? "User" : "Other"}:${mode}:${(typeof values[0] === "string" ? values[0] : "")}`);
          return [{ id: values[0] ?? "user-head" }];
        },
      ),
      term: { findFirst: vi.fn(async () => ({ id: "term-1" })) },
      participantConsolidation: {
        findUnique: makeConsolidationMap({ "tutee-z": "tutee-a" }),
      },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      personPartitionReceipt: { findMany: vi.fn(async () => []) },
      personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
      personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
      studentSurvey: { findUnique: vi.fn(async () => null) },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
        })),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          personId: `person-${where.id}`,
          historyIdentityRevision: 0,
        })),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId === "tutee-a") return [{ id: "user-owner-a" }];
            if (where?.studentId === "tutee-z") return [{ id: "user-owner-z" }];
            if (where?.studentId === "tutee-m") return [{ id: "user-owner-m" }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      person: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          users:
            where.id === "person-tutee-a"
              ? [{ id: "user-owner-a" }]
              : where.id === "person-tutee-m"
                ? [{ id: "user-owner-m" }]
                : [],
          tutors: [],
          tutees: [],
        })),
      },
      tutor: {
        findUnique: vi.fn(async () => ({ englishName: "Tutor One" })),
      },
      user: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { id?: string; studentId?: string };
          }) => {
            if (where.studentId === "tutee-a") return { id: "user-owner-a" };
            if (where.studentId === "tutee-m") return { id: "user-owner-m" };
            if (where.studentId) return null;
            events.push("user.findUnique:actor");
            return {
              id: "user-head",
              name: "Head Admin",
              username: "head",
              role: "HEAD",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            };
          },
        ),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: { studentId?: string; id?: { in?: string[] } };
          } = {}) => {
            if (where?.studentId === "tutee-a") return [{ id: "user-owner-a" }];
            if (where?.studentId === "tutee-z") return [{ id: "user-owner-z" }];
            if (where?.studentId === "tutee-m") return [{ id: "user-owner-m" }];
            if (where?.id?.in) return where.id.in.map((id) => ({ id }));
            return [];
          },
        ),
      },
      room: {
        findMany: vi.fn(async () => [{ id: "room-1", name: "101" }]),
      },
      session: {
        findUnique: vi.fn(async () => ({ id: "sess-1", mergeGroupId: null })),
        findUniqueOrThrow: vi.fn(async () => sessionRecord),
        findMany: vi.fn(async () => [sessionRecord]),
        update: vi.fn(async () => ({})),
      },
      sessionTutee: {
        update: vi.fn(async () => ({})),
      },
      disciplinaryCard: {
        updateMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({})),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-1" })),
      },
    };

    const db = {
      $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as DomainDb;

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt: sessionUpdatedAt,
        reason: "Student was actually present",
        date: sessionDate,
        startMin: 540,
        endMin: 585,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Good",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          { tuteeId: "tutee-z", status: "PRESENT", absenceReason: null },
          { tuteeId: "tutee-m", status: "PRESENT", absenceReason: null },
        ],
      },
      { id: "user-head", name: "Head Admin" },
    );

    const scheduleIdx = events.indexOf("lock:attendance:catalogue-propagation");
    const periodIdx = events.indexOf("lock:program:period");
    const usernameIdx = events.indexOf("lock:identity:username-namespace");
    const profileAIdx = events.indexOf("lock:account-profile:user-owner-a");
    const profileMIdx = events.indexOf("lock:account-profile:user-owner-m");
    const rowHeadIdx = events.indexOf("row:User:SHARE:user-head");
    const rowOwnerAIdx = events.indexOf("row:User:UPDATE:user-owner-a");
    const rowOwnerMIdx = events.indexOf("row:User:UPDATE:user-owner-m");
    const catalogueIdx = events.indexOf("lock:course-catalogue");
    const roomIdx = events.indexOf("lock:planned-room-schedule");
    const planningIdx = events.indexOf("lock:session-planning");
    const corrIdx = events.indexOf("lock:attendance-correction:sess-1");
    const dayIdx = events.indexOf("lock:attendance-day:tutor-1:2026-10-08");
    const tuteeAIdx = events.indexOf("lock:tutee:tutee-a");
    const tuteeMIdx = events.indexOf("lock:tutee:tutee-m");
    const tuteeZIdx = events.indexOf("lock:tutee:tutee-z");
    const flagIdx = events.indexOf("lock:session-flag:sess-1");

    expect(scheduleIdx).toBeGreaterThanOrEqual(0);
    expect(periodIdx).toBeGreaterThan(scheduleIdx);
    expect(usernameIdx).toBeGreaterThan(periodIdx);
    expect(profileAIdx).toBeGreaterThan(usernameIdx);
    expect(profileMIdx).toBeGreaterThan(profileAIdx);
    expect(rowHeadIdx).toBeGreaterThan(profileMIdx);
    expect(rowOwnerAIdx).toBeGreaterThan(rowHeadIdx);
    expect(rowOwnerMIdx).toBeGreaterThan(rowOwnerAIdx);
    expect(catalogueIdx).toBeGreaterThan(rowOwnerMIdx);
    expect(roomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    expect(corrIdx).toBeGreaterThan(planningIdx);
    expect(dayIdx).toBeGreaterThan(corrIdx);
    expect(tuteeAIdx).toBeGreaterThan(dayIdx);
    expect(tuteeMIdx).toBeGreaterThan(tuteeAIdx);
    expect(tuteeZIdx).toBeGreaterThan(tuteeMIdx);
    expect(flagIdx).toBeGreaterThan(tuteeZIdx);

    expect(withAutomaticRecoveryCheckpointMock).toHaveBeenCalledWith(
      tx,
      { adapter: "ATTENDANCE", sourceId: "sess-1" },
      { id: "user-head", name: "Head Admin" },
      expect.any(Function),
      { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
    );
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(tx, "tutee-m", {
      prelockedProfiles: true,
    });
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(tx, "tutee-z", {
      prelockedProfiles: true,
    });
  });
});
