import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { PrismaClient } from "../../../../generated/prisma";

const events: string[] = [];

const mocks = vi.hoisted(() => ({
  lockUsernameNamespace: vi.fn(),
  lockEntity: vi.fn(),
  enforceAssignmentQualification: vi.fn(),
  allocateRoom: vi.fn(),
  allocateAndPersistRoomUnit: vi.fn(),
  syncPunishmentRemoval: vi.fn(),
  syncSessionFlag: vi.fn(),
  recordAudit: vi.fn(),
  notifyUsers: vi.fn(),
  notifyAdmins: vi.fn(),
  notifyTutors: vi.fn(),
  getFeatures: vi.fn(),
  getProgramTimingSettings: vi.fn(),
  preserveHistoricalAcademics: vi.fn(),
  requireParticipantSourceParticipation: vi.fn(),
  assertPairingGroupsRemainEligible: vi.fn(),
  reconcilePairingGroupAfterMemberRemoval: vi.fn(),
  invalidateSessionPlansForPairings: vi.fn(),
  releaseDisbandedPairingReservations: vi.fn(),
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
vi.mock("~/server/assignment-qualification", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    enforceAssignmentQualification: mocks.enforceAssignmentQualification,
  };
});
vi.mock("~/server/room-allocation", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    allocateRoom: mocks.allocateRoom,
    allocateAndPersistRoomUnit: mocks.allocateAndPersistRoomUnit,
    notifyRoomShortage: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/discipline/removal", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    syncPunishmentRemoval: mocks.syncPunishmentRemoval,
  };
});
vi.mock("~/server/crew/flags", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    syncSessionFlag: mocks.syncSessionFlag,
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
  notifyAdmins: mocks.notifyAdmins,
  notifyTutors: mocks.notifyTutors,
}));
vi.mock("~/server/notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications: vi.fn(async () => undefined),
}));
vi.mock("~/server/program/features", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getFeatures: mocks.getFeatures,
  };
});
vi.mock("~/server/program/timing-settings-reader", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getProgramTimingSettings: mocks.getProgramTimingSettings,
  };
});
vi.mock("~/server/historical-academics", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
  };
});
vi.mock("~/server/participant-source-restrictions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requireParticipantSourceParticipation:
      mocks.requireParticipantSourceParticipation,
  };
});
vi.mock("~/server/tutor-scheduling", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertPairingGroupsRemainEligible: mocks.assertPairingGroupsRemainEligible,
    reconcilePairingGroupAfterMemberRemoval:
      mocks.reconcilePairingGroupAfterMemberRemoval,
  };
});
vi.mock("~/server/session-planning", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    invalidateSessionPlansForPairings: mocks.invalidateSessionPlansForPairings,
  };
});
vi.mock("~/server/participant-execution", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    releaseDisbandedPairingReservations:
      mocks.releaseDisbandedPairingReservations,
  };
});

import { createCaller } from "../root";

function adminSession(
  id = "user-m-actor",
  role: "ADMIN" | "HEAD" = "ADMIN",
): Session {
  return {
    user: { id, name: "R6 Admin", email: "r6-admin@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 0,
    expires: "2099-01-01",
  };
}

interface TuteeFixture {
  id: string;
  englishName: string;
  status: "PENDING" | "ACTIVE" | "INACTIVE";
  updatedAt?: Date;
  ownerUserId?: string;
  survey?: {
    id: string;
    email: string;
    state?: "OPEN" | "RECALLED" | "ABORTED" | "DISQUALIFIED" | "INVALID_REJECTED";
    confirmedAt?: Date | null;
    invalidatedAt?: Date | null;
    intakeTermId?: string;
  };
}

interface PairingFixture {
  id: string;
  tutorId: string;
  termId: string;
  subject: string;
  tuteeIds: string[];
  roomMode?: "AUTO" | "FIXED" | "NONE";
  roomId?: string | null;
  roomVersion?: number;
  timeSlotId?: string;
  groupId?: string | null;
  scheduleConfirmed?: boolean;
  dayOfWeek?: number;
  startMin?: number;
  endMin?: number;
}

interface ConsolidationFixture {
  sourceId: string;
  targetId: string;
}

interface SessionFlagFixture {
  flagId: string;
  sessionId: string;
  mergeGroupId?: string | null;
  tutorId: string;
  expected: number;
  observed: number;
  tutorStatus?: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
  tutees: Array<{
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
  }>;
}

function makeFixtureTx(config: {
  actorId?: string;
  tutees: TuteeFixture[];
  pairings?: PairingFixture[];
  consolidations?: ConsolidationFixture[];
  sessionFlag?: SessionFlagFixture;
}) {
  const actorId = config.actorId ?? "user-m-actor";
  const defaultUpdatedAt = new Date("2026-05-01T10:00:00Z");
  const tuteeById = new Map(config.tutees.map((t) => [t.id, t]));
  const surveyByTuteeId = new Map(
    config.tutees
      .filter((t) => t.survey)
      .map((t) => [
        t.id,
        {
          id: t.survey!.id,
          email: t.survey!.email,
          tuteeId: t.id,
          state: t.survey!.state ?? "OPEN",
          confirmedAt:
            t.survey!.confirmedAt === undefined
              ? new Date("2026-04-01T00:00:00Z")
              : t.survey!.confirmedAt,
          verificationDueAt: null as Date | null,
          invalidatedAt: t.survey!.invalidatedAt ?? null,
          intakeTermId: t.survey!.intakeTermId ?? "term-active",
          payload: {},
          currentPayload: {},
        },
      ]),
  );
  const surveyById = new Map(
    [...surveyByTuteeId.values()].map((s) => [s.id, s]),
  );
  const pairings = config.pairings ?? [];
  const pairingById = new Map(pairings.map((p) => [p.id, p]));
  const consolidations = config.consolidations ?? [];
  const usersById = new Map<string, Record<string, unknown>>([
    [
      actorId,
      {
        id: actorId,
        name: "R6 Admin",
        username: "r6admin",
        role: "ADMIN",
        historyAccessRevision: 0,
        canTranslate: false,
        crewStatus: null,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        studentId: null,
        tutorId: null,
        tuteeMember: false,
        tutorAccessRevoked: false,
        sessionVersion: 0,
        academicProfile: null,
        schoolDeparture: null,
      },
    ],
  ]);
  for (const t of config.tutees) {
    if (t.ownerUserId) {
      usersById.set(t.ownerUserId, {
        id: t.ownerUserId,
        name: t.englishName,
        username: t.ownerUserId,
        role: "STUDENT",
        historyAccessRevision: 0,
        canTranslate: false,
        crewStatus: null,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        studentId: t.id,
        tutorId: null,
        tuteeMember: true,
        tutorAccessRevoked: false,
        sessionVersion: 0,
        academicProfile: null,
        schoolDeparture: null,
      });
    }
  }

  let createdPairingCounter = 0;

  const tx = {
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"')) {
          const mode = sql.includes("FOR UPDATE") ? "UPDATE" : "SHARE";
          events.push(`user:${String(values[0])}:${mode}`);
          return [];
        }
        if (sql.includes('FROM "StudentSurvey"')) {
          events.push(`StudentSurvey:${String(values[0])}:UPDATE`);
          return [];
        }
        if (sql.includes('FROM "Tutee"')) {
          events.push(`Tutee:${String(values[0])}:UPDATE`);
          return [];
        }
        if (sql.includes('FROM "Tutor"')) {
          events.push(`Tutor:${String(values[0])}:UPDATE`);
          return [];
        }
        if (sql.includes("current_setting('shbs.recovery_action'")) {
          return [{ action: null, kind: null, compensating: null }];
        }
        if (sql.includes("txid_current")) {
          return [{ transactionId: "tx-1" }];
        }
        return [];
      },
    ),
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(async (fn: (inner: unknown) => Promise<unknown>) =>
      fn(tx),
    ),
    user: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; studentId?: string; tutorId?: string };
        }) => {
          if (where.id) return usersById.get(where.id) ?? null;
          if (where.studentId) {
            return (
              [...usersById.values()].find(
                (u) => u.studentId === where.studentId,
              ) ?? null
            );
          }
          if (where.tutorId) {
            return (
              [...usersById.values()].find(
                (u) => u.tutorId === where.tutorId,
              ) ?? null
            );
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const u = usersById.get(where.id);
        if (!u) throw new Error(`Missing user ${where.id}`);
        return u;
      }),
      findMany: vi.fn(
        async (args?: {
          where?: { studentId?: string; id?: { in?: string[] } };
        }) => {
          const studentId = args?.where?.studentId;
          if (studentId) {
            return [...usersById.values()].filter(
              (u) => u.studentId === studentId,
            );
          }
          const ids = args?.where?.id?.in;
          if (ids) {
            return ids
              .map((id) => usersById.get(id))
              .filter((u): u is Record<string, unknown> => Boolean(u));
          }
          return [];
        },
      ),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-active",
        name: "2026-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      })),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        active: where.id === "term-active",
      })),
    },
    timeSlot: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        active: true,
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
      })),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        active: true,
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
      })),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        englishName: "Fixture Tutor",
        status: "ACTIVE",
        personId: null,
        historyIdentityRevision: 0,
      })),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        englishName: "Fixture Tutor",
        status: "ACTIVE",
        personId: null,
        historyIdentityRevision: 0,
      })),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const t = tuteeById.get(where.id);
        if (!t) return null;
        return {
          id: t.id,
          englishName: t.englishName,
          status: t.status,
          updatedAt: t.updatedAt ?? defaultUpdatedAt,
          signupSource: "SELF_SERVICE",
          intakeTermId: "term-active",
          firstChoiceId: null,
          secondChoiceId: null,
          personId: null,
          historyIdentityRevision: 0,
          pairings: [],
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const t = tuteeById.get(where.id);
        if (!t) throw new Error(`Missing tutee ${where.id}`);
        return {
          id: t.id,
          englishName: t.englishName,
          status: t.status,
          updatedAt: t.updatedAt ?? defaultUpdatedAt,
          signupSource: "SELF_SERVICE",
          intakeTermId: "term-active",
          firstChoiceId: null,
          secondChoiceId: null,
          personId: null,
          historyIdentityRevision: 0,
          pairings: [],
        };
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    studentSurvey: {
      findUnique: vi.fn(
        async ({ where }: { where: { tuteeId?: string; id?: string } }) => {
          if (where.tuteeId) return surveyByTuteeId.get(where.tuteeId) ?? null;
          if (where.id) return surveyById.get(where.id) ?? null;
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const s = surveyById.get(where.id);
        if (!s) throw new Error(`Missing survey ${where.id}`);
        return s;
      }),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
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
    participantConsolidation: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { kind_sourceId?: { kind: string; sourceId: string } };
        }) => {
          const sourceId = where.kind_sourceId?.sourceId;
          if (!sourceId) return null;
          const match = consolidations.find((c) => c.sourceId === sourceId);
          return match
            ? {
                kind: "TUTEE",
                sourceId: match.sourceId,
                targetId: match.targetId,
                active: true,
              }
            : null;
        },
      ),
      findMany: vi.fn(async () =>
        consolidations.map((c) => ({
          kind: "TUTEE",
          sourceId: c.sourceId,
          targetId: c.targetId,
          active: true,
        })),
      ),
    },
    pairingExecutionSuccessor: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    pairing: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const p = pairingById.get(where.id);
        if (!p) return null;
        return {
          id: p.id,
          tutorId: p.tutorId,
          termId: p.termId,
          subject: p.subject,
          roomId: p.roomId ?? null,
          roomMode: p.roomMode ?? "AUTO",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          roomVersion: p.roomVersion ?? 0,
          timeSlotId: p.timeSlotId ?? "slot-1",
          groupId: p.groupId ?? null,
          scheduleConfirmed: p.scheduleConfirmed ?? true,
          scheduleEffectiveFrom: null,
          dayOfWeek: p.dayOfWeek ?? 1,
          startMin: p.startMin ?? 930,
          endMin: p.endMin ?? 990,
          term: { active: p.termId === "term-active" },
          tutees: p.tuteeIds.map((tuteeId) => ({ tuteeId })),
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const p = pairingById.get(where.id);
        if (!p) throw new Error(`Missing pairing ${where.id}`);
        return {
          id: p.id,
          tutorId: p.tutorId,
          termId: p.termId,
          subject: p.subject,
          roomId: p.roomId ?? null,
          roomMode: p.roomMode ?? "AUTO",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          roomVersion: p.roomVersion ?? 0,
          timeSlotId: p.timeSlotId ?? "slot-1",
          groupId: p.groupId ?? null,
          scheduleConfirmed: p.scheduleConfirmed ?? true,
          scheduleEffectiveFrom: null,
          dayOfWeek: p.dayOfWeek ?? 1,
          startMin: p.startMin ?? 930,
          endMin: p.endMin ?? 990,
          term: { active: p.termId === "term-active" },
          tutees: p.tuteeIds.map((tuteeId) => ({ tuteeId })),
        };
      }),
      findMany: vi.fn(
        async (args?: {
          where?: {
            termId?: string;
            tutees?: { some?: { tuteeId?: string } };
          };
        }) => {
          const targetTuteeId = args?.where?.tutees?.some?.tuteeId;
          const matching = pairings.filter((p) => {
            if (args?.where?.termId && p.termId !== args.where.termId) {
              return false;
            }
            if (targetTuteeId && !p.tuteeIds.includes(targetTuteeId)) {
              return false;
            }
            return true;
          });
          return matching.map((p) => ({
            id: p.id,
            tutorId: p.tutorId,
            termId: p.termId,
            subject: p.subject,
            roomId: p.roomId ?? null,
            roomMode: p.roomMode ?? "AUTO",
            roomVersion: p.roomVersion ?? 0,
            timeSlotId: p.timeSlotId ?? "slot-1",
            groupId: p.groupId ?? null,
            scheduleConfirmed: p.scheduleConfirmed ?? true,
            dayOfWeek: p.dayOfWeek ?? 1,
            startMin: p.startMin ?? 930,
            endMin: p.endMin ?? 990,
            tutor: { status: "ACTIVE" },
            tutees: p.tuteeIds.map((tuteeId) => ({ tuteeId })),
          }));
        },
      ),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const id = `pairing-new-${++createdPairingCounter}`;
        const row: PairingFixture = {
          id,
          tutorId: String(data.tutorId),
          termId: String(data.termId),
          subject: String(data.subject),
          tuteeIds: [],
        };
        pairingById.set(id, row);
        return { id, ...data };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => ({
          id: where.id,
          ...data,
        }),
      ),
    },
    pairingTutee: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            tuteeId?: { in?: string[] } | string;
            pairingId?: { in?: string[] };
          };
        }) => {
          const tuteeIn =
            typeof args?.where?.tuteeId === "string"
              ? [args.where.tuteeId]
              : args?.where?.tuteeId?.in;
          if (tuteeIn) {
            const matches: Array<{ pairingId: string; tuteeId: string }> = [];
            for (const p of pairings) {
              if (p.termId !== "term-active") continue;
              for (const tid of p.tuteeIds) {
                if (tuteeIn.includes(tid)) {
                  matches.push({ pairingId: p.id, tuteeId: tid });
                }
              }
            }
            return matches;
          }
          const pairingIn = args?.where?.pairingId?.in;
          if (pairingIn) {
            const matches: Array<{ pairingId: string; tuteeId: string }> = [];
            for (const p of pairings) {
              if (!pairingIn.includes(p.id)) continue;
              for (const tid of p.tuteeIds) {
                matches.push({ pairingId: p.id, tuteeId: tid });
              }
            }
            return matches;
          }
          return [];
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    sessionFlag: {
      findUnique: vi.fn(async () => {
        const sf = config.sessionFlag;
        if (!sf) return null;
        return {
          id: sf.flagId,
          sessionId: sf.sessionId,
          state: "PENDING",
          expected: sf.expected,
          observed: sf.observed,
          decisionNote: "Submission warning",
          tutorId: sf.tutorId,
          tutor: { englishName: "Fixture Tutor", user: null },
          session: {
            id: sf.sessionId,
            mergeGroupId: sf.mergeGroupId ?? null,
            tutorStatus: sf.tutorStatus ?? "PRESENT",
            startMin: 930,
            endMin: 990,
            schoolYear: "26-27",
            quarter: "Q1",
            month: "2026-09",
            date: new Date("2026-09-14T00:00:00Z"),
            pairing: { subject: "Calculus", startMin: 930, endMin: 990 },
            timeSlot: { startMin: 930, endMin: 990 },
            planningCohort: null,
          },
        };
      }),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    sessionTutee: {
      findMany: vi.fn(async () => config.sessionFlag?.tutees ?? []),
    },
    session: {
      update: vi.fn(async () => ({ id: config.sessionFlag?.sessionId ?? "s1" })),
    },
    disciplinaryCard: {
      findMany: vi.fn(async () => []),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    tuteeRemovalRequest: {
      findMany: vi.fn(async () => []),
    },
    recoveryAction: {
      create: vi.fn(async () => ({ id: "rec-action-1" })),
      update: vi.fn(async () => ({ id: "rec-action-1" })),
    },
    recoveryCheckpoint: {
      create: vi.fn(async () => ({ id: "rec-cp-1" })),
    },
    recoveryTrackedEntity: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    recoveryEvent: {
      create: vi.fn(async () => ({ id: "rec-ev-1" })),
    },
    subject: {
      findMany: vi.fn(async () => []),
    },
  };

  return {
    tx: tx as unknown as PrismaClient,
    raw: tx,
    defaultUpdatedAt,
  };
}

describe("Round-6 admin tutee/pairing/session-flag lock-DAG invariants (#1460, #1425)", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
    mocks.lockUsernameNamespace.mockImplementation(async () => {
      events.push("username-namespace");
    });
    mocks.lockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      events.push(`entity:${key}`);
    });
    mocks.enforceAssignmentQualification.mockImplementation(async () => {
      events.push("call:enforceAssignmentQualification");
    });
    mocks.allocateRoom.mockImplementation(async (tx: unknown) => {
      await mocks.lockEntity(tx, "planned-room-schedule");
      await mocks.lockEntity(tx, "session-planning");
      return {
        roomId: null,
        roomMode: "AUTO",
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomOutcome: "UNASSIGNED",
      };
    });
    mocks.allocateAndPersistRoomUnit.mockImplementation(
      async (tx: unknown, selected: { id: string }) => {
        events.push("call:allocateAndPersistRoomUnit");
        await mocks.lockEntity(tx, "planned-room-schedule");
        await mocks.lockEntity(tx, "session-planning");
        return {
          ...selected,
          roomOutcome: "RETAINED",
        };
      },
    );
    mocks.syncPunishmentRemoval.mockImplementation(
      async (_tx: unknown, tuteeId: string) => {
        events.push(`syncPunishmentRemoval:${tuteeId}`);
        return { removed: false };
      },
    );
    mocks.syncSessionFlag.mockResolvedValue(undefined);
    mocks.recordAudit.mockResolvedValue(undefined);
    mocks.getFeatures.mockResolvedValue({ DISCIPLINE: true });
    mocks.getProgramTimingSettings.mockResolvedValue({
      signupVerificationWindowDays: 7,
    });
    mocks.preserveHistoricalAcademics.mockResolvedValue(undefined);
    mocks.requireParticipantSourceParticipation.mockResolvedValue(undefined);
    mocks.assertPairingGroupsRemainEligible.mockResolvedValue(undefined);
    mocks.reconcilePairingGroupAfterMemberRemoval.mockResolvedValue(null);
    mocks.invalidateSessionPlansForPairings.mockResolvedValue(undefined);
    mocks.releaseDisbandedPairingReservations.mockResolvedValue(undefined);
  });

  // ============================================================================
  // #1460 — admin.setTuteeStatus (same-status & status-change canonical order)
  // ============================================================================
  it("#1460 admin.setTuteeStatus acquires student-survey:<email> + StudentSurvey FOR UPDATE strictly before tutee:<id> + Tutee FOR UPDATE on same-status save", async () => {
    const { tx, defaultUpdatedAt } = makeFixtureTx({
      tutees: [
        {
          id: "tutee-survey-1",
          englishName: "Survey Learner",
          status: "ACTIVE",
          ownerUserId: "user-a-student",
          survey: {
            id: "survey-1",
            email: "learner@example.test",
            state: "OPEN",
          },
        },
      ],
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.setTuteeStatus({
      id: "tutee-survey-1",
      status: "ACTIVE",
      expectedUpdatedAt: defaultUpdatedAt,
    });

    const surveyLockIdx = events.indexOf(
      "entity:student-survey:learner@example.test",
    );
    const surveyRowIdx = events.indexOf("StudentSurvey:survey-1:UPDATE");
    const tuteeLockIdx = events.indexOf("entity:tutee:tutee-survey-1");
    const tuteeRowIdx = events.indexOf("Tutee:tutee-survey-1:UPDATE");

    expect(events.indexOf("entity:program:period")).toBe(0);
    expect(events.indexOf("username-namespace")).toBeGreaterThan(0);
    expect(events.indexOf("entity:account-profile:user-a-student")).toBeLessThan(
      events.indexOf("user:user-a-student:UPDATE"),
    );
    expect(events.indexOf("user:user-a-student:UPDATE")).toBeLessThan(
      events.indexOf("user:user-m-actor:SHARE"),
    );
    expect(events.indexOf("user:user-m-actor:SHARE")).toBeLessThan(
      events.indexOf("entity:course-catalogue"),
    );
    expect(events.indexOf("entity:course-catalogue")).toBeLessThan(
      events.indexOf("entity:planned-room-schedule"),
    );
    expect(events.indexOf("entity:planned-room-schedule")).toBeLessThan(
      events.indexOf("entity:session-planning"),
    );
    expect(events.indexOf("entity:session-planning")).toBeLessThan(
      surveyLockIdx,
    );
    expect(surveyLockIdx).toBeGreaterThan(-1);
    expect(surveyRowIdx).toBeGreaterThan(surveyLockIdx);
    expect(tuteeLockIdx).toBeGreaterThan(surveyRowIdx);
    expect(tuteeRowIdx).toBeGreaterThan(tuteeLockIdx);

    // No survey lock may ever follow a tutee lock (even re-entrantly).
    expect(
      events
        .slice(tuteeLockIdx)
        .filter(
          (e) =>
            e.startsWith("entity:student-survey:") ||
            e.startsWith("StudentSurvey:"),
        ),
    ).toEqual([]);
  });

  it("#1460 admin.setTuteeStatus preserves canonical profile -> survey -> tutee order on status change (PENDING -> ACTIVE) and legacy same-status save", async () => {
    // 1. Legacy same-status save (no survey -> tutee:<id> + Tutee FOR UPDATE)
    {
      events.length = 0;
      const { tx, defaultUpdatedAt } = makeFixtureTx({
        tutees: [
          {
            id: "tutee-legacy-1",
            englishName: "Legacy Learner",
            status: "PENDING",
          },
        ],
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-m-actor"),
      });

      await caller.admin.setTuteeStatus({
        id: "tutee-legacy-1",
        status: "PENDING",
        expectedUpdatedAt: defaultUpdatedAt,
      });

      const planIdx = events.indexOf("entity:session-planning");
      expect(events.slice(planIdx + 1)).toEqual([
        "entity:tutee:tutee-legacy-1",
        "Tutee:tutee-legacy-1:UPDATE",
      ]);
    }

    // 2. Status-change path (PENDING -> ACTIVE) on a survey-backed tutee
    {
      events.length = 0;
      const { tx, defaultUpdatedAt } = makeFixtureTx({
        tutees: [
          {
            id: "tutee-survey-2",
            englishName: "Activating Survey Learner",
            status: "PENDING",
            ownerUserId: "user-a-activating",
            survey: {
              id: "survey-2",
              email: "activating@example.test",
              state: "OPEN",
            },
          },
        ],
      });
      const caller = createCaller({
        db: tx,
        headers: new Headers(),
        session: adminSession("user-m-actor"),
      });

      await caller.admin.setTuteeStatus({
        id: "tutee-survey-2",
        status: "ACTIVE",
        expectedUpdatedAt: defaultUpdatedAt,
      });

      const firstSurveyIdx = events.indexOf(
        "entity:student-survey:activating@example.test",
      );
      const firstSurveyRowIdx = events.indexOf(
        "StudentSurvey:survey-2:UPDATE",
      );
      const firstTuteeIdx = events.indexOf("entity:tutee:tutee-survey-2");
      const firstTuteeRowIdx = events.indexOf("Tutee:tutee-survey-2:UPDATE");

      expect(events.indexOf("entity:account-profile:user-a-activating")).toBeLessThan(
        events.indexOf("user:user-a-activating:UPDATE"),
      );
      expect(events.indexOf("user:user-a-activating:UPDATE")).toBeLessThan(
        events.indexOf("user:user-m-actor:SHARE"),
      );
      expect(events.indexOf("user:user-m-actor:SHARE")).toBeLessThan(
        events.indexOf("entity:course-catalogue"),
      );
      expect(events.indexOf("entity:session-planning")).toBeLessThan(
        firstSurveyIdx,
      );
      expect(firstSurveyIdx).toBeLessThan(firstSurveyRowIdx);
      expect(firstSurveyRowIdx).toBeLessThan(firstTuteeIdx);
      expect(firstTuteeIdx).toBeLessThan(firstTuteeRowIdx);
    }
  });

  // ============================================================================
  // #1460 — admin.createPairing (lockCatalogue + two-phase mixed legacy/survey)
  // ============================================================================
  it("#1460 admin.createPairing acquires lockCatalogue before enforceAssignmentQualification/planned-room-schedule and two-phase locks mixed legacy+survey tutees in ascending (email, id, tuteeId) then tuteeId order", async () => {
    const { tx } = makeFixtureTx({
      tutees: [
        // legacyTuteeId < both surveyTuteeIds; survey email order is OPPOSITE to tuteeId order!
        {
          id: "tutee-01-legacy",
          englishName: "Legacy Learner",
          status: "PENDING",
        },
        {
          id: "tutee-02-survey-z",
          englishName: "Zeta Learner",
          status: "PENDING",
          survey: {
            id: "survey-z",
            email: "z-learner@example.test",
            state: "OPEN",
          },
        },
        {
          id: "tutee-03-survey-a",
          englishName: "Alpha Learner",
          status: "PENDING",
          survey: {
            id: "survey-a",
            email: "a-learner@example.test",
            state: "OPEN",
          },
        },
      ],
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.createPairing({
      tutorId: "tutor-1",
      timeSlotId: "slot-1",
      subject: "Calculus",
      tuteeIds: ["tutee-02-survey-z", "tutee-03-survey-a", "tutee-01-legacy"],
    });

    const catIdx = events.indexOf("entity:course-catalogue");
    const qualIdx = events.indexOf("call:enforceAssignmentQualification");
    const roomIdx = events.indexOf("entity:planned-room-schedule");
    const firstPlanIdx = events.indexOf("entity:session-planning");
    const lastPlanIdx = events.lastIndexOf("entity:session-planning");

    expect(events[0]).toBe("entity:program:period");
    expect(events[1]).toBe("username-namespace");
    expect(events[2]).toBe("user:user-m-actor:SHARE");
    expect(catIdx).toBeGreaterThan(2);
    expect(catIdx).toBeLessThan(qualIdx);
    expect(qualIdx).toBeLessThan(roomIdx);
    expect(roomIdx).toBeLessThan(firstPlanIdx);

    const tuteePhaseEvents = events.slice(lastPlanIdx + 1);
    expect(tuteePhaseEvents).toEqual([
      // Phase 1: strictly ascending (email, id, tuteeId)
      "entity:student-survey:a-learner@example.test",
      "StudentSurvey:survey-a:UPDATE",
      "entity:student-survey:z-learner@example.test",
      "StudentSurvey:survey-z:UPDATE",
      // Phase 2a: strictly ascending tutee:* advisory locks
      "entity:tutee:tutee-01-legacy",
      "entity:tutee:tutee-02-survey-z",
      "entity:tutee:tutee-03-survey-a",
      // Phase 2b: strictly ascending uniform Tutee FOR UPDATE
      "Tutee:tutee-01-legacy:UPDATE",
      "Tutee:tutee-02-survey-z:UPDATE",
      "Tutee:tutee-03-survey-a:UPDATE",
    ]);
  });

  // ============================================================================
  // #1460 — admin.updatePairing (lockCatalogue + existing removed closed + new mixed)
  // ============================================================================
  it("#1460 admin.updatePairing acquires lockCatalogue first, two-phase pre-locks existing+next tutees, and detaches a closed existing tutee without failing assignability", async () => {
    const { tx } = makeFixtureTx({
      tutees: [
        {
          id: "tutee-01-legacy",
          englishName: "Legacy New",
          status: "PENDING",
        },
        {
          id: "tutee-02-survey-z",
          englishName: "Zeta New",
          status: "PENDING",
          survey: {
            id: "survey-z",
            email: "z-new@example.test",
            state: "OPEN",
          },
        },
        {
          id: "tutee-03-survey-a",
          englishName: "Alpha New",
          status: "PENDING",
          survey: {
            id: "survey-a",
            email: "a-new@example.test",
            state: "OPEN",
          },
        },
        {
          id: "tutee-04-removed-closed",
          englishName: "Removed Recalled",
          status: "INACTIVE",
          survey: {
            id: "survey-b-removed",
            email: "b-removed@example.test",
            state: "RECALLED",
          },
        },
      ],
      pairings: [
        {
          id: "pairing-existing-1",
          tutorId: "tutor-1",
          termId: "term-active",
          subject: "Calculus",
          tuteeIds: ["tutee-04-removed-closed"],
        },
      ],
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.updatePairing({
      id: "pairing-existing-1",
      tutorId: "tutor-1",
      timeSlotId: "slot-1",
      subject: "Calculus",
      tuteeIds: ["tutee-02-survey-z", "tutee-01-legacy", "tutee-03-survey-a"],
    });

    const catIdx = events.indexOf("entity:course-catalogue");
    const qualIdx = events.indexOf("call:enforceAssignmentQualification");
    const roomIdx = events.indexOf("entity:planned-room-schedule");
    const firstPlanIdx = events.indexOf("entity:session-planning");
    const lastPlanIdx = events.lastIndexOf("entity:session-planning");

    expect(events[0]).toBe("entity:program:period");
    expect(events[1]).toBe("username-namespace");
    expect(events[2]).toBe("user:user-m-actor:SHARE");
    expect(catIdx).toBeGreaterThan(2);
    expect(catIdx).toBeLessThan(qualIdx);
    expect(qualIdx).toBeLessThan(roomIdx);
    expect(roomIdx).toBeLessThan(firstPlanIdx);

    const tuteePhaseEvents = events.slice(lastPlanIdx + 1);
    expect(tuteePhaseEvents).toEqual([
      // Phase 1: all existing + next surveys sorted by (email, id, tuteeId)
      "entity:student-survey:a-new@example.test",
      "StudentSurvey:survey-a:UPDATE",
      "entity:student-survey:b-removed@example.test",
      "StudentSurvey:survey-b-removed:UPDATE",
      "entity:student-survey:z-new@example.test",
      "StudentSurvey:survey-z:UPDATE",
      // Phase 2a: all existing + next tutee:* advisory locks sorted by tuteeId
      "entity:tutee:tutee-01-legacy",
      "entity:tutee:tutee-02-survey-z",
      "entity:tutee:tutee-03-survey-a",
      "entity:tutee:tutee-04-removed-closed",
      // Phase 2b: all existing + next Tutee FOR UPDATE sorted by tuteeId
      "Tutee:tutee-01-legacy:UPDATE",
      "Tutee:tutee-02-survey-z:UPDATE",
      "Tutee:tutee-03-survey-a:UPDATE",
      "Tutee:tutee-04-removed-closed:UPDATE",
    ]);
  });

  it("#1460 admin.updatePairing with retainGroup=true acquires planned-room-schedule -> session-planning strictly before student-survey:* and tutee:* (before allocateAndPersistRoomUnit)", async () => {
    const { tx } = makeFixtureTx({
      tutees: [
        {
          id: "tutee-01-legacy",
          englishName: "Legacy Grouped",
          status: "ACTIVE",
        },
        {
          id: "tutee-02-survey",
          englishName: "Survey Grouped",
          status: "ACTIVE",
          survey: {
            id: "survey-grouped",
            email: "grouped@example.test",
            state: "OPEN",
          },
        },
      ],
      pairings: [
        {
          id: "pairing-grouped-1",
          tutorId: "tutor-1",
          termId: "term-active",
          subject: "Calculus",
          groupId: "group-1",
          timeSlotId: "slot-1",
          roomMode: "AUTO",
          tuteeIds: ["tutee-01-legacy"],
        },
      ],
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.updatePairing({
      id: "pairing-grouped-1",
      tutorId: "tutor-1",
      timeSlotId: "slot-1",
      subject: "Calculus",
      tuteeIds: ["tutee-02-survey", "tutee-01-legacy"],
    });

    const catIdx = events.indexOf("entity:course-catalogue");
    const roomIdx = events.indexOf("entity:planned-room-schedule");
    const firstPlanIdx = events.indexOf("entity:session-planning");
    const surveyIdx = events.indexOf(
      "entity:student-survey:grouped@example.test",
    );
    const firstTuteeIdx = events.indexOf("entity:tutee:tutee-01-legacy");
    const persistUnitIdx = events.indexOf("call:allocateAndPersistRoomUnit");

    expect(mocks.allocateRoom).not.toHaveBeenCalled();
    expect(mocks.allocateAndPersistRoomUnit).toHaveBeenCalledTimes(1);
    expect(catIdx).toBeLessThan(roomIdx);
    expect(roomIdx).toBeLessThan(firstPlanIdx);
    expect(firstPlanIdx).toBeLessThan(surveyIdx);
    expect(surveyIdx).toBeLessThan(firstTuteeIdx);
    expect(firstTuteeIdx).toBeLessThan(persistUnitIdx);
    expect(events.slice(firstPlanIdx + 1, persistUnitIdx)).toEqual([
      "entity:student-survey:grouped@example.test",
      "StudentSurvey:survey-grouped:UPDATE",
      "entity:tutee:tutee-01-legacy",
      "entity:tutee:tutee-02-survey",
      "Tutee:tutee-01-legacy:UPDATE",
      "Tutee:tutee-02-survey:UPDATE",
    ]);
  });

  // ============================================================================
  // #1425 — admin.decideSessionFlag (active-pairing co-tutees + owner profiles)
  // ============================================================================
  it("#1425 admin.decideSessionFlag pre-locks active-pairing co-tutees and their owners in canonical two-phase order before session-flag:*", async () => {
    const { tx } = makeFixtureTx({
      tutees: [
        {
          id: "tutee-01-co-legacy",
          englishName: "Co Legacy",
          status: "ACTIVE",
        },
        {
          id: "tutee-05-absent",
          englishName: "Absent Learner",
          status: "ACTIVE",
          ownerUserId: "user-z-absent-owner",
          survey: {
            id: "survey-absent",
            email: "z-absent@example.test",
            state: "OPEN",
          },
        },
        {
          id: "tutee-06-co-survey",
          englishName: "Co Survey",
          status: "ACTIVE",
          ownerUserId: "user-a-co-owner",
          survey: {
            id: "survey-co",
            email: "a-cotutee@example.test",
            state: "OPEN",
          },
        },
      ],
      pairings: [
        {
          id: "pairing-shared-1",
          tutorId: "tutor-1",
          termId: "term-active",
          subject: "Calculus",
          tuteeIds: [
            "tutee-01-co-legacy",
            "tutee-05-absent",
            "tutee-06-co-survey",
          ],
        },
      ],
      sessionFlag: {
        flagId: "flag-warn-1",
        sessionId: "session-1",
        tutorId: "tutor-1",
        expected: -1,
        observed: -1,
        tutees: [{ tuteeId: "tutee-05-absent", status: "UNEXCUSED_ABSENT" }],
      },
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.decideSessionFlag({
      flagId: "flag-warn-1",
      action: "DISMISS",
    });

    expect(events).toEqual([
      "entity:program:period",
      "username-namespace",
      // Owner account-profile locks (including active co-tutee owner via participantOwnerIds)
      "entity:account-profile:user-a-co-owner",
      "entity:account-profile:user-z-absent-owner",
      // Sorted User row locks (UPDATE for owners, SHARE for actor)
      "user:user-a-co-owner:UPDATE",
      "user:user-m-actor:SHARE",
      "user:user-z-absent-owner:UPDATE",
      // Domain barriers
      "entity:course-catalogue",
      "entity:planned-room-schedule",
      "entity:session-planning",
      // Phase 1: all surveys (target + active co-tutees) in ascending (email, id, tuteeId)
      "entity:student-survey:a-cotutee@example.test",
      "StudentSurvey:survey-co:UPDATE",
      "entity:student-survey:z-absent@example.test",
      "StudentSurvey:survey-absent:UPDATE",
      // Phase 2a: all tutee:* advisory locks (target + active co-tutees) ascending
      "entity:tutee:tutee-01-co-legacy",
      "entity:tutee:tutee-05-absent",
      "entity:tutee:tutee-06-co-survey",
      // Phase 2b: uniform Tutee FOR UPDATE ascending strictly after all tutee:*
      "Tutee:tutee-01-co-legacy:UPDATE",
      "Tutee:tutee-05-absent:UPDATE",
      "Tutee:tutee-06-co-survey:UPDATE",
      // session-flag:* strictly after all participant/co-tutee locks
      "entity:session-flag:session-1",
      // syncPunishmentRemoval invoked with canonical execution ID
      "syncPunishmentRemoval:tutee-05-absent",
    ]);
  });

  // ============================================================================
  // #1425 follow-up — consolidated multi-tutee block sorted by canonical execution ID
  // ============================================================================
  it("#1425 follow-up: admin.decideSessionFlag deduplicates and sorts syncPunishmentRemoval calls by canonical execution tuteeId when raw order differs", async () => {
    const { tx } = makeFixtureTx({
      tutees: [
        { id: "tutee-raw-a", englishName: "Raw A", status: "INACTIVE" },
        { id: "tutee-raw-b", englishName: "Raw B", status: "INACTIVE" },
        { id: "tutee-raw-c", englishName: "Raw C", status: "INACTIVE" },
        {
          id: "tutee-exec-m",
          englishName: "Canonical M",
          status: "ACTIVE",
          survey: {
            id: "survey-m",
            email: "z-exec-m@example.test",
            state: "OPEN",
          },
        },
        {
          id: "tutee-exec-z",
          englishName: "Canonical Z",
          status: "ACTIVE",
          survey: {
            id: "survey-z",
            email: "a-exec-z@example.test",
            state: "OPEN",
          },
        },
      ],
      consolidations: [
        // Raw order ("tutee-raw-a" < "tutee-raw-b" < "tutee-raw-c") maps to DESCENDING
        // canonical execution IDs ("tutee-exec-z" > "tutee-exec-m") plus duplicate target!
        { sourceId: "tutee-raw-a", targetId: "tutee-exec-z" },
        { sourceId: "tutee-raw-b", targetId: "tutee-exec-m" },
        { sourceId: "tutee-raw-c", targetId: "tutee-exec-m" },
      ],
      sessionFlag: {
        flagId: "flag-warn-consolidated",
        sessionId: "session-child",
        mergeGroupId: "session-primary",
        tutorId: "tutor-1",
        expected: -1,
        observed: -1,
        tutees: [
          { tuteeId: "tutee-raw-a", status: "UNEXCUSED_ABSENT" },
          { tuteeId: "tutee-raw-b", status: "UNEXCUSED_ABSENT" },
          { tuteeId: "tutee-raw-c", status: "UNEXCUSED_ABSENT" },
        ],
      },
    });
    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });

    await caller.admin.decideSessionFlag({
      flagId: "flag-warn-consolidated",
      action: "DISMISS",
    });

    // Verify all raw + canonical execution surveys & tutees were locked in canonical two-phase order
    // before session-flag:* locks.
    const planIdx = events.indexOf("entity:session-planning");
    const firstFlagIdx = events.indexOf("entity:session-flag:session-child");
    expect(events.slice(planIdx + 1, firstFlagIdx)).toEqual([
      "entity:student-survey:a-exec-z@example.test",
      "StudentSurvey:survey-z:UPDATE",
      "entity:student-survey:z-exec-m@example.test",
      "StudentSurvey:survey-m:UPDATE",
      "entity:tutee:tutee-exec-m",
      "entity:tutee:tutee-exec-z",
      "entity:tutee:tutee-raw-a",
      "entity:tutee:tutee-raw-b",
      "entity:tutee:tutee-raw-c",
      "Tutee:tutee-exec-m:UPDATE",
      "Tutee:tutee-exec-z:UPDATE",
      "Tutee:tutee-raw-a:UPDATE",
      "Tutee:tutee-raw-b:UPDATE",
      "Tutee:tutee-raw-c:UPDATE",
    ]);

    // Verify syncPunishmentRemoval was called deduplicated and in STRICTLY ASCENDING
    // canonical execution-ID order (tutee-exec-m BEFORE tutee-exec-z), never raw order.
    expect(
      events.filter((e) => e.startsWith("syncPunishmentRemoval:")),
    ).toEqual([
      "syncPunishmentRemoval:tutee-exec-m",
      "syncPunishmentRemoval:tutee-exec-z",
    ]);
    expect(mocks.syncPunishmentRemoval).toHaveBeenCalledTimes(2);
    expect(mocks.syncPunishmentRemoval).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      "tutee-exec-m",
      { prelockedProfiles: true },
    );
    expect(mocks.syncPunishmentRemoval).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      "tutee-exec-z",
      { prelockedProfiles: true },
    );
  });

  it("admin.decideSessionFlag(DISMISS) locks all merged-block session-flag:* keys in ascending order and withholds credit/cards while another member still holds submission credit", async () => {
    const { tx, raw } = makeFixtureTx({
      tutees: [
        {
          id: "tutee-absent",
          englishName: "Absent Learner",
          status: "ACTIVE",
        },
      ],
      sessionFlag: {
        flagId: "flag-primary-pending",
        sessionId: "session-z-primary",
        mergeGroupId: "session-z-primary",
        tutorId: "tutor-1",
        expected: -1,
        observed: -1,
        tutees: [{ tuteeId: "tutee-absent", status: "UNEXCUSED_ABSENT" }],
      },
    });
    (raw.session as Record<string, unknown>).findMany = vi.fn(async () => [
      { id: "session-z-primary" },
      { id: "session-a-sibling" },
      { id: "session-m-sibling" },
    ]);
    (raw.sessionFlag as Record<string, unknown>).findMany = vi.fn(async () => [
      { state: "WARNED", expected: -1, observed: -1 },
    ]);

    const caller = createCaller({
      db: tx,
      headers: new Headers(),
      session: adminSession("user-m-actor"),
    });
    await caller.admin.decideSessionFlag({
      flagId: "flag-primary-pending",
      action: "DISMISS",
    });

    expect(
      events.filter((e) => e.startsWith("entity:session-flag:")),
    ).toEqual([
      "entity:session-flag:session-a-sibling",
      "entity:session-flag:session-m-sibling",
      "entity:session-flag:session-z-primary",
    ]);
    expect(raw.session.update).not.toHaveBeenCalled();
    expect(raw.disciplinaryCard.createMany).not.toHaveBeenCalled();
    expect(mocks.syncPunishmentRemoval).not.toHaveBeenCalled();
  });
});
