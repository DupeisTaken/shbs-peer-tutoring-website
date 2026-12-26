import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockEntity, type DomainDb, type TransactionDb } from "~/server/transactions";
import { correctCardReview } from "./card";
import { correctAttendance } from "./attendance";
import { cardCheckpointAdapter } from "~/server/recovery/adapters/card";
import { lockParticipantDomain } from "~/server/recovery/adapters/participant";
import {
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
} from "~/server/recovery/checkpoint";
import type { CheckpointContext } from "~/server/recovery/checkpoint-contract";
import { executeUndoAudit } from "~/server/audit/log";
import { studentRouter } from "~/server/api/routers/student";

type RecordedLock = {
  kind: "advisory:exclusive" | "advisory:shared" | "row:UPDATE" | "row:SHARE";
  key: string;
  phase: string;
};

type SurveyFixture = { id: string; email: string };
type TuteeFixture = {
  id: string;
  englishName: string;
  status: "ACTIVE" | "PENDING" | "INACTIVE";
  ownerId?: string;
  survey?: SurveyFixture | null;
  consolidatedInto?: string;
  validRedCards?: number;
};

type PairingFixture = {
  id: string;
  tutorId: string;
  tuteeIds: string[];
  activeTerm?: boolean;
};

type CardFixture = {
  id: string;
  tuteeId: string;
  color: "YELLOW" | "RED";
  source: "TUTOR" | "AUTO";
  reason: string;
  issuedByTutorId: string | null;
  sessionId: string | null;
  reviewStatus: "PENDING" | "VALID" | "INVALID";
  reviewNote: string | null;
  reviewedById: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type AppealFixture = {
  id: string;
  studentId: string;
  cardId: string;
  state: "PENDING" | "UPHELD" | "DISMISSED";
  updatedAt: Date;
};

type AuditFixture = {
  id: string;
  undone: boolean;
  undoneAt: Date | null;
  undoData: unknown;
  createdAt: Date;
};

type SessionFixture = {
  id: string;
  mergeGroupId: string | null;
  tutorId: string;
  date: Date;
  startMin: number;
  endMin: number;
  tutorStatus: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
  tutorAbsentReason: string | null;
  comments: string | null;
  online: boolean;
  actualRoomId: string | null;
  ratingPreparedness: number | null;
  ratingParticipation: number | null;
  ratingUnderstanding: number | null;
  ratingBehavior: number | null;
  ratingProgress: number | null;
  updatedAt: Date;
  tutees: Array<{
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    absenceReason: string | null;
  }>;
};

const emptyContext: CheckpointContext = {
  actionId: "action-1",
  captureTransactionId: "1001",
  scope: [],
  events: [],
  changes: [],
};

function lockId(entry: RecordedLock) {
  return `${entry.kind}:${entry.key}`;
}

function createHarness(config: {
  actorId?: string;
  tutees: TuteeFixture[];
  tutorOwners?: Record<string, string>;
  pairings?: PairingFixture[];
  card?: CardFixture;
  appeal?: AppealFixture;
  auditEntry?: AuditFixture;
  sessions?: SessionFixture[];
  compensatingDuringPhase?: string;
}) {
  const actorId = config.actorId ?? "user-head";
  const tuteeById = new Map(config.tutees.map((t) => [t.id, { ...t }]));
  const consolidation = new Map<string, string>();
  const ownerByTutee = new Map<string, string>();
  const ownerByTutor = new Map<string, string>(
    Object.entries(config.tutorOwners ?? {}),
  );
  const surveyByTutee = new Map<string, SurveyFixture>();
  for (const t of config.tutees) {
    if (t.consolidatedInto) consolidation.set(t.id, t.consolidatedInto);
    if (t.ownerId) ownerByTutee.set(t.id, t.ownerId);
    if (t.survey) surveyByTutee.set(t.id, t.survey);
  }
  const pairings = config.pairings ?? [];
  const card = config.card ? { ...config.card } : undefined;
  const appeal = config.appeal ? { ...config.appeal } : undefined;
  const auditEntry = config.auditEntry ? { ...config.auditEntry } : undefined;
  const sessions = config.sessions ?? [];

  const locks: RecordedLock[] = [];
  let currentPhase = "main";
  let recoveryAction: string | null = null;
  let recoveryKind: string | null = null;
  let nextActionSeq = 1;

  const recordLock = (kind: RecordedLock["kind"], key: string) => {
    locks.push({ kind, key, phase: currentPhase });
  };

  const pairingRows = pairings.map((p) => ({
    id: p.id,
    tutorId: p.tutorId,
    termId: p.activeTerm === false ? "term-old" : "term-1",
    term: {
      id: p.activeTerm === false ? "term-old" : "term-1",
      active: p.activeTerm !== false,
    },
    subject: "Mathematics",
    dayOfWeek: 2,
    startMin: 600,
    endMin: 645,
    roomId: null,
    roomMode: "NONE",
    timeSlotId: null,
    groupId: null,
    scheduleConfirmed: true,
    roomNeedsAssignment: false,
    roomShortageKey: null,
    tutor: { status: "ACTIVE" },
    tutees: p.tuteeIds.map((tuteeId) => ({ tuteeId })),
  }));

  const pairingTuteeRows = pairings.flatMap((p) =>
    p.tuteeIds.map((tuteeId) => ({
      pairingId: p.id,
      tuteeId,
      activeTerm: p.activeTerm !== false,
    })),
  );

  const tx = {
    $executeRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (
          sql.includes("pg_advisory_xact_lock_shared") &&
          typeof values[0] === "string"
        ) {
          recordLock("advisory:shared", values[0]);
        } else if (
          sql.includes("pg_advisory_xact_lock") &&
          typeof values[0] === "string"
        ) {
          recordLock("advisory:exclusive", values[0]);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?").replace(/\s+/g, " ").trim();
        if (sql.includes("AS action,current_setting")) {
          const compensating =
            config.compensatingDuringPhase &&
            currentPhase === config.compensatingDuringPhase
              ? "action-1"
              : null;
          return [{ action: recoveryAction, kind: recoveryKind, compensating }];
        }
        if (sql.includes("txid_current")) {
          return [{ transactionId: "2002" }];
        }
        if (sql.includes("shbs.recovery_delivery_source")) {
          return [{ value: null }];
        }
        if (sql.includes("set_config('shbs.recovery_action'")) {
          recoveryAction =
            typeof values[0] === "string" && values[0].length > 0
              ? values[0]
              : null;
          recoveryKind =
            typeof values[1] === "string" && values[1].length > 0
              ? values[1]
              : null;
          return [];
        }
        if (sql.includes("set_config(")) {
          return [];
        }
        const tableMatch = /FROM\s+"([^"]+)"/.exec(sql);
        const mode = sql.includes("FOR UPDATE")
          ? "row:UPDATE"
          : sql.includes("FOR KEY SHARE") || sql.includes("FOR SHARE")
            ? "row:SHARE"
            : null;
        if (tableMatch && mode && typeof values[0] === "string") {
          recordLock(mode, `${tableMatch[1]}:${values[0]}`);
          return [{ id: values[0] }];
        }
        if (tableMatch && mode && Array.isArray(values[0])) {
          const ids = values[0].filter(
            (item): item is string => typeof item === "string",
          );
          for (const id of ids) {
            recordLock(mode, `${tableMatch[1]}:${id}`);
          }
          return ids.map((id) => ({ id }));
        }
        return [];
      },
    ),
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      })),
    },
    programFeature: {
      findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ timeZone: "Asia/Shanghai" })),
    },
    participantConsolidation: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { kind_sourceId: { kind: string; sourceId: string } };
        }) => {
          const targetId = consolidation.get(where.kind_sourceId.sourceId);
          return targetId ? { active: true, targetId } : null;
        },
      ),
      findMany: vi.fn(async () =>
        [...consolidation.entries()].map(([sourceId, targetId]) => ({
          sourceId,
          targetId,
        })),
      ),
    },
    studentProfileOwnership: { findUnique: vi.fn(async () => null) },
    tutorProfileOwnership: { findUnique: vi.fn(async () => null) },
    historyRowOwnership: { findUnique: vi.fn(async () => null) },
    personCombineReceipt: { findMany: vi.fn(async () => []) },
    personPartitionReceipt: { findMany: vi.fn(async () => []) },
    personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
    personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
    pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
    importedRecordProvenance: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { tuteeId?: string } }) =>
        where.tuteeId ? (surveyByTutee.get(where.tuteeId) ?? null) : null,
      ),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = tuteeById.get(where.id);
        return row
          ? {
              id: row.id,
              englishName: row.englishName,
              status: row.status,
              updatedAt: new Date("2026-10-01T00:00:00Z"),
              personId: null,
              historyIdentityRevision: 0,
            }
          : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = tuteeById.get(where.id);
        if (!row) throw new Error(`Missing tutee ${where.id}`);
        return {
          id: row.id,
          englishName: row.englishName,
          email: `${row.id}@example.test`,
          status: row.status,
          updatedAt: new Date("2026-10-01T00:00:00Z"),
          personId: null,
          historyIdentityRevision: 0,
          signedRulebook: false,
          signedAt: null,
          signatureName: null,
          gradeLevel: "10",
          academicallyGraduated: false,
          intakeTermId: "term-1",
        };
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in ?? [...tuteeById.keys()];
          return ids
            .map((id) => tuteeById.get(id))
            .filter((row): row is TuteeFixture => Boolean(row))
            .map((row) => ({ id: row.id, status: row.status }));
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { status?: "ACTIVE" | "PENDING" | "INACTIVE" };
        }) => {
          const row = tuteeById.get(where.id);
          if (row && data.status) row.status = data.status;
          return row;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { status?: "ACTIVE" | "PENDING" | "INACTIVE" };
        }) => {
          const row = tuteeById.get(where.id);
          if (!row) return { count: 0 };
          if (data.status) row.status = data.status;
          return { count: 1 };
        },
      ),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        englishName: `Tutor ${where.id}`,
        status: "ACTIVE",
      })),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        englishName: `Tutor ${where.id}`,
        status: "ACTIVE",
        updatedAt: new Date("2026-10-01T00:00:00Z"),
        preferredAssignedBlocks: 1,
        workloadPreferenceVersion: 0,
        personId: null,
        historyIdentityRevision: 0,
      })),
    },
    user: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; studentId?: string; tutorId?: string };
        }) => {
          if (where.studentId) {
            const ownerId = ownerByTutee.get(where.studentId);
            return ownerId ? { id: ownerId } : null;
          }
          if (where.tutorId) {
            const ownerId = ownerByTutor.get(where.tutorId);
            return ownerId ? { id: ownerId } : null;
          }
          if (where.id === actorId) {
            return {
              id: actorId,
              name: "Head Admin",
              username: "head",
              role: "HEAD",
              tutorId: null,
              studentId: null,
              tutorAccessRevoked: false,
              tuteeMember: false,
              canTranslate: false,
              crewStatus: null,
              sessionVersion: 1,
              historyAccessRevision: 0,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              mustChangePassword: false,
              emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
              schoolDeparture: null,
            };
          }
          return null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            studentId?: string;
            tutorId?: string;
            id?: { in?: string[] };
          };
        } = {}) => {
          if (where?.studentId) {
            const ownerId = ownerByTutee.get(where.studentId);
            return ownerId ? [{ id: ownerId }] : [];
          }
          if (where?.tutorId) {
            const ownerId = ownerByTutor.get(where.tutorId);
            return ownerId ? [{ id: ownerId }] : [];
          }
          if (where?.id?.in) {
            return where.id.in.map((id) => ({
              id,
              role: "STUDENT",
              tutorId: null,
              studentId: null,
              tuteeMember: true,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              tutorAccessRevoked: false,
              sessionVersion: 1,
              academicProfile: null,
              schoolDeparture: null,
            }));
          }
          return [];
        },
      ),
    },
    pairing: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            termId?: string;
            tutorId?: string;
            tutees?: { some?: { tuteeId?: string } };
            id?: { in?: string[] };
          };
        } = {}) => {
          return pairingRows.filter((row) => {
            if (where?.termId && row.termId !== where.termId) return false;
            if (where?.tutorId && row.tutorId !== where.tutorId) return false;
            if (
              where?.tutees?.some?.tuteeId &&
              !row.tutees.some(
                (link) => link.tuteeId === where.tutees!.some!.tuteeId,
              )
            ) {
              return false;
            }
            if (where?.id?.in && !where.id.in.includes(row.id)) return false;
            return true;
          });
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = pairingRows.find((row) => row.id === where.id);
        if (!found) throw new Error(`Missing pairing ${where.id}`);
        return {
          ...found,
          term: { id: found.termId, active: found.termId === "term-1" },
          tutor: {
            id: found.tutorId,
            status: "ACTIVE",
            user: null,
          },
        };
      }),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingGroup: {
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            tuteeId?: string | { in?: string[] };
            pairingId?: { in?: string[] };
            pairing?: { term?: { active?: boolean } };
          };
        } = {}) => {
          return pairingTuteeRows
            .filter((row) => {
              if (where?.pairing?.term?.active && !row.activeTerm) return false;
              if (typeof where?.tuteeId === "string") {
                if (row.tuteeId !== where.tuteeId) return false;
              } else if (where?.tuteeId?.in) {
                if (!where.tuteeId.in.includes(row.tuteeId)) return false;
              }
              if (where?.pairingId?.in) {
                if (!where.pairingId.in.includes(row.pairingId)) return false;
              }
              return true;
            })
            .map((row) => ({
              pairingId: row.pairingId,
              tuteeId: row.tuteeId,
              pairing: {
                id: row.pairingId,
                tutor: { user: null },
              },
            }));
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    sessionPlan: {
      findMany: vi.fn(async () => []),
    },
    sessionPlanExecution: {
      findMany: vi.fn(async () => []),
    },
    tuteeRemovalRequest: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      create: vi.fn(
        async ({
          data,
        }: {
          data: { tuteeId: string; kind: string; reason: string };
        }) => ({
          id: `removal-${data.tuteeId}`,
          ...data,
          state: "PENDING",
        }),
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (card?.id !== where.id) return null;
        const tutee = tuteeById.get(card.tuteeId);
        return {
          ...card,
          ...(tutee ? { tutee: { englishName: tutee.englishName } } : {}),
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (card?.id !== where.id) throw new Error(`Missing card ${where.id}`);
        const tutee = tuteeById.get(card.tuteeId)!;
        return { ...card, tutee: { englishName: tutee.englishName } };
      }),
      findMany: vi.fn(async () => (card ? [card] : [])),
      update: vi.fn(
        async ({
          data,
        }: {
          data: Partial<Pick<CardFixture, "reviewStatus" | "reviewNote">>;
        }) => {
          if (card && data.reviewStatus) card.reviewStatus = data.reviewStatus;
          return card;
        },
      ),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async () => ({ id: "auto-card-1" })),
      groupBy: vi.fn(
        async ({
          where,
        }: {
          where: { tuteeId: { in: string[] }; reviewStatus: string };
        }) => {
          let totalRed = 0;
          for (const id of where.tuteeId.in) {
            totalRed += tuteeById.get(id)?.validRedCards ?? 0;
          }
          return totalRed > 0
            ? [{ color: "RED", _count: { _all: totalRed } }]
            : [];
        },
      ),
    },
    studentAppeal: {
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (appeal?.id !== where.id)
          throw new Error(`Missing appeal ${where.id}`);
        return { ...appeal };
      }),
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    recoveryAction: {
      create: vi.fn(async () => ({ id: `ra-${nextActionSeq++}` })),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        kind: "DOMAIN_CHECKPOINT",
      })),
      update: vi.fn(async () => ({})),
    },
    recoveryCheckpoint: {
      create: vi.fn(async ({ data }: { data: { actionId: string } }) => ({
        id: `cp-${data.actionId}`,
        ...data,
      })),
      findUnique: vi.fn(async () => null),
    },
    recoveryTrackedEntity: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    recoveryEvent: {
      create: vi.fn(async () => ({})),
    },
    session: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = sessions.find((s) => s.id === where.id);
        return found ? { ...found } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = sessions.find((s) => s.id === where.id);
        if (!found) throw new Error(`Missing session ${where.id}`);
        return { ...found };
      }),
      findMany: vi.fn(async () =>
        sessions.map((s) => ({
          ...s,
          tutees: s.tutees.map((tt) => ({
            ...tt,
            tutee: {
              englishName: tuteeById.get(tt.tuteeId)?.englishName ?? tt.tuteeId,
            },
          })),
          cards: [],
          flags: [],
          planningCohort: null,
          timeSlot: null,
          pairing: null,
        })),
      ),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    sessionTutee: {
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
    },
    sessionFlag: {
      findUnique: vi.fn(async () => null),
    },
    serviceHourAdjustment: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    patrolObservation: {
      findMany: vi.fn(async () => []),
    },
    room: {
      findMany: vi.fn(async () => [{ id: "room-1", name: "Room 101" }]),
    },
    notification: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    auditLog: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        auditEntry?.id === where.id ? { ...auditEntry } : null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (auditEntry?.id !== where.id)
          throw new Error(`Missing audit ${where.id}`);
        return {
          ...auditEntry,
          userId: actorId,
          userName: "Head Admin",
          operation: "card.review",
          entity: "DisciplinaryCard",
          entityId: card?.id ?? "card-1",
          action: "Reviewed card",
          details: null,
          approvalId: null,
        };
      }),
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async () => ({ id: "audit-created" })),
    },
  };

  const db = {
    ...tx,
    $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as DomainDb;

  return {
    db,
    tx: tx as unknown as TransactionDb,
    locks,
    setPhase: (phase: string) => {
      currentPhase = phase;
    },
  };
}

/** Verify every lock acquired in `phase` was already held (in equal or stronger mode)
 * in earlier phases. */
function assertPhaseReentersOnlyHeldLocks(
  locks: RecordedLock[],
  phase: string,
) {
  const held = new Set<string>();
  const rowUpdateHeld = new Set<string>();
  const newLocks: RecordedLock[] = [];

  for (const entry of locks) {
    if (entry.phase !== phase) {
      held.add(lockId(entry));
      if (entry.kind === "row:UPDATE") rowUpdateHeld.add(entry.key);
      continue;
    }
    const alreadyHeld =
      held.has(lockId(entry)) ||
      (entry.kind === "row:SHARE" && rowUpdateHeld.has(entry.key)) ||
      (entry.kind === "advisory:shared" &&
        held.has(`advisory:exclusive:${entry.key}`));
    if (!alreadyHeld) newLocks.push(entry);
  }
  expect(newLocks).toEqual([]);
}

/** Assert that every first-occurrence lock of a given class follows strict ascending order
 * and that Phase 1 (student-survey:*) strictly precedes Phase 2 (tutee:* / Tutee FOR UPDATE)
 * which strictly precedes any terminal fence (DisciplinaryCard / session-flag / audit). */
function assertCanonicalTwoPhaseTuteeOrder(
  locks: RecordedLock[],
  expectedSurveys: Array<{ email: string; surveyId: string }>,
  expectedTuteeIds: string[],
  terminalFence?: string,
) {
  const firstIndex = (target: string) => {
    const idx = locks.findIndex((entry) => lockId(entry) === target);
    expect(idx, `expected lock ${target} to be acquired`).toBeGreaterThanOrEqual(
      0,
    );
    return idx;
  };

  let prevSurveyIdx = -1;
  for (const s of expectedSurveys) {
    const advIdx = firstIndex(`advisory:exclusive:student-survey:${s.email}`);
    const rowIdx = firstIndex(`row:UPDATE:StudentSurvey:${s.surveyId}`);
    expect(advIdx).toBeGreaterThan(prevSurveyIdx);
    expect(rowIdx).toBeGreaterThan(advIdx);
    prevSurveyIdx = rowIdx;
  }

  let prevTuteeAdvIdx = prevSurveyIdx;
  for (const tuteeId of expectedTuteeIds) {
    const advIdx = firstIndex(`advisory:exclusive:tutee:${tuteeId}`);
    expect(advIdx).toBeGreaterThan(prevTuteeAdvIdx);
    prevTuteeAdvIdx = advIdx;
  }

  let prevTuteeRowIdx = prevTuteeAdvIdx;
  for (const tuteeId of expectedTuteeIds) {
    const rowIdx = firstIndex(`row:UPDATE:Tutee:${tuteeId}`);
    expect(rowIdx).toBeGreaterThan(prevTuteeRowIdx);
    prevTuteeRowIdx = rowIdx;
  }

  if (terminalFence) {
    expect(firstIndex(terminalFence)).toBeGreaterThan(prevTuteeRowIdx);
  }
}

describe("#1425 R6 canonical two-phase locking across participant, card, appeal, and undo paths", () => {
  it("1a. lockParticipantDomain (TUTEE) runs canonical two-phase locking across target, active-pairing co-tutees (incl. legacy coTuteeId > id), and saved snapshot co-tutees without trailing Tutee FOR UPDATE", async () => {
    const harness = createHarness({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Saved Co A",
          status: "ACTIVE",
          survey: { id: "survey-a", email: "m-saved@example.test" },
        },
        {
          id: "tutee-b",
          englishName: "Target B",
          status: "ACTIVE",
          survey: { id: "survey-b", email: "z-target@example.test" },
        },
        {
          id: "tutee-c",
          englishName: "Active Co C",
          status: "ACTIVE",
          survey: { id: "survey-c", email: "a-co@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Legacy Co Z (> target)",
          status: "ACTIVE",
          survey: null,
        },
      ],
      pairings: [
        {
          id: "pairing-live",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-b", "tutee-c", "tutee-z"],
        },
      ],
    });

    const savedSnapshot = {
      version: 1,
      kind: "TUTEE",
      id: "tutee-b",
      status: "ACTIVE",
      termId: "term-1",
      bindingHash: "hash-b",
      pairings: [
        {
          id: "pairing-saved",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Mathematics",
          tuteeIds: ["tutee-a", "tutee-b"],
          schedule: "sched-1",
        },
      ],
      children: [],
      memberships: [],
    };

    await lockParticipantDomain(harness.tx, "TUTEE", "tutee-b", savedSnapshot);

    // Exact sequence: no trailing out-of-order row:UPDATE:Tutee:tutee-b after tutee-z!
    expect(harness.locks.map(lockId)).toEqual([
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      // Phase 1: strictly ascending (email, surveyId, tuteeId)
      "advisory:exclusive:student-survey:a-co@example.test",
      "row:UPDATE:StudentSurvey:survey-c",
      "advisory:exclusive:student-survey:m-saved@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      "advisory:exclusive:student-survey:z-target@example.test",
      "row:UPDATE:StudentSurvey:survey-b",
      // Phase 2a: strictly ascending tutee:* advisory locks
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-b",
      "advisory:exclusive:tutee:tutee-c",
      "advisory:exclusive:tutee:tutee-z",
      // Phase 2b: strictly ascending uniform Tutee FOR UPDATE
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-b",
      "row:UPDATE:Tutee:tutee-c",
      "row:UPDATE:Tutee:tutee-z",
    ]);
  });

  it("1b. lockParticipantDomain (TUTEE) includes consolidated execution IDs and active-pairing co-tutees of the execution target", async () => {
    const harness = createHarness({
      tutees: [
        {
          id: "tutee-0",
          englishName: "Exec Co 0",
          status: "ACTIVE",
          survey: { id: "survey-0", email: "0-co@example.test" },
        },
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          survey: { id: "survey-a", email: "b-exec@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          survey: { id: "survey-z", email: "z-raw@example.test" },
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-exec",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-0", "tutee-a"],
        },
      ],
    });

    await lockParticipantDomain(harness.tx, "TUTEE", "tutee-z");

    expect(harness.locks.map(lockId)).toEqual([
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:student-survey:0-co@example.test",
      "row:UPDATE:StudentSurvey:survey-0",
      "advisory:exclusive:student-survey:b-exec@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      "advisory:exclusive:student-survey:z-raw@example.test",
      "row:UPDATE:StudentSurvey:survey-z",
      "advisory:exclusive:tutee:tutee-0",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-z",
      "row:UPDATE:Tutee:tutee-0",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-z",
    ]);
  });

  it("1c. lockParticipantDomain (TUTOR) locks active + saved tutees in canonical two-phase order before membership:tutor and Tutor FOR UPDATE", async () => {
    const harness = createHarness({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Legacy A",
          status: "ACTIVE",
          survey: null,
        },
        {
          id: "tutee-b",
          englishName: "Survey B",
          status: "ACTIVE",
          survey: { id: "survey-b", email: "z-b@example.test" },
        },
        {
          id: "tutee-c",
          englishName: "Survey C",
          status: "ACTIVE",
          survey: { id: "survey-c", email: "a-c@example.test" },
        },
      ],
      pairings: [
        {
          id: "pairing-1",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-a", "tutee-b", "tutee-c"],
        },
      ],
    });

    await lockParticipantDomain(harness.tx, "TUTOR", "tutor-1");

    expect(harness.locks.map(lockId)).toEqual([
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:student-survey:a-c@example.test",
      "row:UPDATE:StudentSurvey:survey-c",
      "advisory:exclusive:student-survey:z-b@example.test",
      "row:UPDATE:StudentSurvey:survey-b",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-b",
      "advisory:exclusive:tutee:tutee-c",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-b",
      "row:UPDATE:Tutee:tutee-c",
      "advisory:exclusive:membership:tutor:tutor-1",
      "row:UPDATE:Tutor:tutor-1",
    ]);
  });

  it("2. correctCardReview pre-locks active-pairing co-tutees (owners + two-phase surveys/tutees) before CARD checkpoint and real syncPunishmentRemoval", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createHarness({
      tutorOwners: { "tutor-1": "user-tutor-1" },
      tutees: [
        {
          id: "tutee-0",
          englishName: "Legacy Co 0",
          status: "ACTIVE",
          ownerId: "user-co-0",
          survey: null,
        },
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-exec-a",
          survey: { id: "survey-a", email: "z-exec@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-co",
          englishName: "Survey Co",
          status: "ACTIVE",
          ownerId: "user-co-s",
          survey: { id: "survey-co", email: "a-co@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-raw-z",
          survey: { id: "survey-z", email: "m-raw@example.test" },
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-shared",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-0", "tutee-a", "tutee-co"],
        },
      ],
      card: {
        id: "card-1",
        tuteeId: "tutee-z",
        color: "RED",
        source: "TUTOR",
        reason: "Disruption",
        issuedByTutorId: "tutor-1",
        sessionId: null,
        reviewStatus: "PENDING",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        createdAt: new Date("2026-10-09T00:00:00.000Z"),
        updatedAt,
      },
    });

    await correctCardReview(
      harness.db,
      { id: "card-1", reviewStatus: "VALID", expectedUpdatedAt: updatedAt },
      { id: "user-head", name: "Head Admin" },
    );

    const firstIdx = (target: string) =>
      harness.locks.findIndex((l) => lockId(l) === target);

    // Profile & User locks cover raw, exec, co-tutee, and pairing tutor owners before catalogue
    expect(firstIdx("advisory:exclusive:account-profile:user-co-0")).toBeGreaterThan(
      firstIdx("advisory:exclusive:identity:username-namespace"),
    );
    expect(firstIdx("advisory:exclusive:account-profile:user-co-s")).toBeGreaterThan(
      firstIdx("advisory:exclusive:account-profile:user-co-0"),
    );
    expect(firstIdx("advisory:exclusive:account-profile:user-tutor-1")).toBeGreaterThan(
      firstIdx("advisory:exclusive:account-profile:user-raw-z"),
    );
    expect(firstIdx("advisory:exclusive:course-catalogue")).toBeGreaterThan(
      firstIdx("row:UPDATE:User:user-tutor-1"),
    );

    assertCanonicalTwoPhaseTuteeOrder(
      harness.locks,
      [
        { email: "a-co@example.test", surveyId: "survey-co" },
        { email: "m-raw@example.test", surveyId: "survey-z" },
        { email: "z-exec@example.test", surveyId: "survey-a" },
      ],
      ["tutee-0", "tutee-a", "tutee-co", "tutee-z"],
      "row:UPDATE:DisciplinaryCard:card-1",
    );

    // Every lock after DisciplinaryCard FOR UPDATE must already have been held before it
    const cardLockIdx = firstIdx("row:UPDATE:DisciplinaryCard:card-1");
    const heldBeforeCard = new Set(
      harness.locks.slice(0, cardLockIdx + 1).map(lockId),
    );
    const newAfterCard = harness.locks
      .slice(cardLockIdx + 1)
      .filter((entry) => !heldBeforeCard.has(lockId(entry)));
    expect(newAfterCard).toEqual([]);
  });

  it("3a. cardCheckpointAdapter.lock pre-locks active-pairing co-tutees before DisciplinaryCard FOR UPDATE and cardCheckpointAdapter.apply acquires ZERO new locks", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createHarness({
      compensatingDuringPhase: "adapter.apply",
      tutorOwners: { "tutor-1": "user-tutor-1" },
      tutees: [
        {
          id: "tutee-0",
          englishName: "Legacy Co 0",
          status: "ACTIVE",
          ownerId: "user-co-0",
          survey: null,
        },
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-exec-a",
          survey: { id: "survey-a", email: "z-exec@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-co",
          englishName: "Survey Co",
          status: "ACTIVE",
          ownerId: "user-co-s",
          survey: { id: "survey-co", email: "a-co@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-raw-z",
          survey: { id: "survey-z", email: "m-raw@example.test" },
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-shared",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-0", "tutee-a", "tutee-co"],
        },
        // 2-hop unrelated pairing sharing tutee-co must NOT expand into cardCheckpointAdapter.lock
        {
          id: "pairing-2hop",
          tutorId: "tutor-2",
          tuteeIds: ["tutee-co", "tutee-2hop"],
        },
      ],
      card: {
        id: "card-1",
        tuteeId: "tutee-z",
        color: "RED",
        source: "TUTOR",
        reason: "Disruption",
        issuedByTutorId: "tutor-1",
        sessionId: null,
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: "user-head",
        reviewedAt: updatedAt,
        createdAt: new Date("2026-10-09T00:00:00.000Z"),
        updatedAt,
      },
    });

    const rawSnapshot = {
      version: 1 as const,
      id: "card-1",
      issuanceHash: "hash-1",
      reviewStatus: "PENDING" as const,
      participant: {
        id: "tutee-z",
        bindingHash: "binding-1",
        memberships: [],
        groupPairingIds: [],
      },
    };

    harness.setPhase("prelock");
    await lockEntity(harness.tx, "program:period");
    await lockUsernameNamespace(harness.tx);
    const owners = await resolveCheckpointProfileLockIds(
      harness.tx,
      "CARD",
      "card-1",
      rawSnapshot,
      "user-head",
    );
    await lockCheckpointActorAndProfiles(harness.tx, "user-head", owners);

    harness.setPhase("adapter.lock");
    await cardCheckpointAdapter.lock(harness.tx, "card-1", rawSnapshot);

    harness.setPhase("recovery");
    await lockEntity(harness.tx, "recovery:action-1");

    harness.setPhase("adapter.apply");
    await cardCheckpointAdapter.apply(
      harness.tx,
      "card-1",
      rawSnapshot,
      { id: "user-head", name: "Head Admin" },
      "Reopen card review",
      emptyContext,
    );

    const adapterLocks = harness.locks
      .filter((entry) => entry.phase === "adapter.lock")
      .map(lockId);

    expect(adapterLocks).toEqual([
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:student-survey:a-co@example.test",
      "row:UPDATE:StudentSurvey:survey-co",
      "advisory:exclusive:student-survey:m-raw@example.test",
      "row:UPDATE:StudentSurvey:survey-z",
      "advisory:exclusive:student-survey:z-exec@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      "advisory:exclusive:tutee:tutee-0",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-co",
      "advisory:exclusive:tutee:tutee-z",
      "row:UPDATE:Tutee:tutee-0",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-co",
      "row:UPDATE:Tutee:tutee-z",
      "row:UPDATE:DisciplinaryCard:card-1",
    ]);

    // 2-hop co-tutee must never be locked
    expect(
      harness.locks.some((l) => l.key.includes("tutee-2hop")),
    ).toBe(false);

    // Strict zero-new-locks invariant during adapter.apply
    assertPhaseReentersOnlyHeldLocks(harness.locks, "adapter.apply");
  });

  it("4. student.decideAppeal (overturn) runs canonical two-phase locking across consolidated + active-pairing co-tutees before CARD checkpoint and syncPunishmentRemoval", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createHarness({
      tutorOwners: { "tutor-1": "user-tutor-1" },
      tutees: [
        {
          id: "tutee-0",
          englishName: "Legacy Co 0",
          status: "ACTIVE",
          ownerId: "user-co-0",
          survey: null,
        },
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-exec-a",
          survey: { id: "survey-a", email: "z-exec@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-co",
          englishName: "Survey Co",
          status: "ACTIVE",
          ownerId: "user-co-s",
          survey: { id: "survey-co", email: "a-co@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-raw-z",
          survey: { id: "survey-z", email: "m-raw@example.test" },
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-shared",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-0", "tutee-a", "tutee-co"],
        },
      ],
      card: {
        id: "card-1",
        tuteeId: "tutee-z",
        color: "RED",
        source: "TUTOR",
        reason: "Disruption",
        issuedByTutorId: "tutor-1",
        sessionId: null,
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: "user-head",
        reviewedAt: updatedAt,
        createdAt: new Date("2026-10-09T00:00:00.000Z"),
        updatedAt,
      },
      appeal: {
        id: "appeal-1",
        studentId: "tutee-z",
        cardId: "card-1",
        state: "PENDING",
        updatedAt,
      },
    });

    const caller = studentRouter.createCaller({
      db: harness.db,
      headers: new Headers(),
      session: {
        user: { id: "user-head", name: "Head Admin" },
        role: "HEAD",
        tutorId: null,
        studentId: null,
        historyAccessRevision: 0,
        expires: new Date(Date.now() + 60_000).toISOString(),
      },
    } as never);

    await caller.decideAppeal({
      id: "appeal-1",
      overturn: true,
      reason: "Overturned on review",
      expectedUpdatedAt: updatedAt,
    });

    assertCanonicalTwoPhaseTuteeOrder(
      harness.locks,
      [
        { email: "a-co@example.test", surveyId: "survey-co" },
        { email: "m-raw@example.test", surveyId: "survey-z" },
        { email: "z-exec@example.test", surveyId: "survey-a" },
      ],
      ["tutee-0", "tutee-a", "tutee-co", "tutee-z"],
      "row:UPDATE:DisciplinaryCard:card-1",
    );

    const cardLockIdx = harness.locks.findIndex(
      (l) => lockId(l) === "row:UPDATE:DisciplinaryCard:card-1",
    );
    const heldBeforeCard = new Set(
      harness.locks.slice(0, cardLockIdx + 1).map(lockId),
    );
    const newAfterCard = harness.locks
      .slice(cardLockIdx + 1)
      .filter((entry) => !heldBeforeCard.has(lockId(entry)));
    expect(newAfterCard).toEqual([]);
  });

  it("5. executeUndoAudit / applyUndo for card.review pre-locks active-pairing co-tutees before audit:<id> so real syncPunishmentRemoval + PARTICIPANT_TUTEE checkpoint acquire ZERO new locks", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createHarness({
      tutorOwners: { "tutor-1": "user-tutor-1" },
      tutees: [
        {
          id: "tutee-0",
          englishName: "Legacy Co 0",
          status: "ACTIVE",
          ownerId: "user-co-0",
          survey: null,
        },
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-exec-a",
          survey: { id: "survey-a", email: "z-exec@example.test" },
          // 2 valid red cards -> triggers real syncPunishmentRemoval + PARTICIPANT_TUTEE checkpoint!
          validRedCards: 2,
        },
        {
          id: "tutee-co",
          englishName: "Survey Co",
          status: "ACTIVE",
          ownerId: "user-co-s",
          survey: { id: "survey-co", email: "a-co@example.test" },
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-raw-z",
          survey: { id: "survey-z", email: "m-raw@example.test" },
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-shared",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-0", "tutee-a", "tutee-co"],
        },
      ],
      card: {
        id: "card-1",
        tuteeId: "tutee-z",
        color: "RED",
        source: "TUTOR",
        reason: "Disruption",
        issuedByTutorId: "tutor-1",
        sessionId: null,
        reviewStatus: "INVALID",
        reviewNote: null,
        reviewedById: "user-head",
        reviewedAt: updatedAt,
        createdAt: new Date("2026-10-09T00:00:00.000Z"),
        updatedAt,
      },
      auditEntry: {
        id: "audit-card-1",
        undone: false,
        undoneAt: null,
        createdAt: updatedAt,
        undoData: {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "VALID",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            expectedUpdatedAt: updatedAt.toISOString(),
          },
        },
      },
    });

    await executeUndoAudit(harness.db, "audit-card-1", {
      id: "user-head",
      name: "Head Admin",
      role: "HEAD",
    });

    assertCanonicalTwoPhaseTuteeOrder(
      harness.locks,
      [
        { email: "a-co@example.test", surveyId: "survey-co" },
        { email: "m-raw@example.test", surveyId: "survey-z" },
        { email: "z-exec@example.test", surveyId: "survey-a" },
      ],
      ["tutee-0", "tutee-a", "tutee-co", "tutee-z"],
      "advisory:exclusive:audit:audit-card-1",
    );

    const auditIdx = harness.locks.findIndex(
      (l) => lockId(l) === "advisory:exclusive:audit:audit-card-1",
    );
    const heldBeforeAudit = new Set(
      harness.locks.slice(0, auditIdx + 1).map(lockId),
    );
    const newAfterAudit = harness.locks
      .slice(auditIdx + 1)
      .filter((entry) => !heldBeforeAudit.has(lockId(entry)));
    expect(newAfterAudit).toEqual([]);
    // Confirm syncPunishmentRemoval + PARTICIPANT_TUTEE checkpoint actually ran!
    expect(
      harness.locks
        .slice(auditIdx + 1)
        .some((l) => lockId(l) === "row:UPDATE:Tutee:tutee-a"),
    ).toBe(true);
  });

  it("6. correctAttendance locks Tutee FOR UPDATE uniformly in Phase 2 (for survey-backed and co-tutees) before session-flag:* so reversed consolidated execution order never acquires new locks", async () => {
    const date = new Date("2026-10-08T00:00:00.000Z");
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createHarness({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-a",
          survey: { id: "survey-a", email: "z-a@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-b",
          englishName: "Raw B",
          status: "INACTIVE",
          ownerId: "user-b",
          survey: { id: "survey-b", email: "m-b@example.test" },
          consolidatedInto: "tutee-y",
        },
        {
          id: "tutee-co",
          englishName: "Co-Tutee",
          status: "ACTIVE",
          ownerId: "user-co",
          survey: { id: "survey-co", email: "a-co@example.test" },
        },
        {
          id: "tutee-y",
          englishName: "Exec Y",
          status: "ACTIVE",
          ownerId: "user-y",
          survey: { id: "survey-y", email: "b-y@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-z",
          survey: null,
          consolidatedInto: "tutee-a",
        },
      ],
      pairings: [
        {
          id: "pairing-y",
          tutorId: "tutor-1",
          tuteeIds: ["tutee-y", "tutee-co"],
        },
      ],
      sessions: [
        {
          id: "sess-1",
          mergeGroupId: null,
          tutorId: "tutor-1",
          date,
          startMin: 540,
          endMin: 600,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: "Session",
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          updatedAt,
          tutees: [
            { tuteeId: "tutee-b", status: "PRESENT", absenceReason: null },
            { tuteeId: "tutee-z", status: "PRESENT", absenceReason: null },
          ],
        },
      ],
    });

    await correctAttendance(
      harness.db,
      {
        id: "sess-1",
        expectedUpdatedAt: updatedAt,
        reason: "Mark absent",
        date,
        startMin: 540,
        endMin: 600,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Session",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          { tuteeId: "tutee-b", status: "UNEXCUSED_ABSENT", absenceReason: null },
          { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT", absenceReason: null },
        ],
      },
      { id: "user-head", name: "Head Admin" },
    );

    assertCanonicalTwoPhaseTuteeOrder(
      harness.locks,
      [
        { email: "a-co@example.test", surveyId: "survey-co" },
        { email: "b-y@example.test", surveyId: "survey-y" },
        { email: "m-b@example.test", surveyId: "survey-b" },
        { email: "z-a@example.test", surveyId: "survey-a" },
      ],
      ["tutee-a", "tutee-b", "tutee-co", "tutee-y", "tutee-z"],
      "advisory:exclusive:session-flag:sess-1",
    );

    const flagIdx = harness.locks.findIndex(
      (l) => lockId(l) === "advisory:exclusive:session-flag:sess-1",
    );
    const heldBeforeFlag = new Set(
      harness.locks.slice(0, flagIdx + 1).map(lockId),
    );
    const newAfterFlag = harness.locks
      .slice(flagIdx + 1)
      .filter((entry) => !heldBeforeFlag.has(lockId(entry)));
    expect(newAfterFlag).toEqual([]);
  });

  it("7. executeUndoAudit / applyUndo for tutee.status locks Tutee FOR UPDATE uniformly in ascending order for survey-backed tutee consolidated into legacy executionId > id", async () => {
    const updatedAt = new Date("2026-10-01T00:00:00.000Z");
    const harness = createHarness({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Survey Raw A",
          status: "ACTIVE",
          ownerId: "user-a",
          survey: { id: "survey-a", email: "a@example.test" },
          consolidatedInto: "tutee-z",
        },
        {
          id: "tutee-z",
          englishName: "Legacy Exec Z",
          status: "ACTIVE",
          ownerId: "user-z",
          survey: null,
        },
      ],
      auditEntry: {
        id: "audit-tutee-status-1",
        undone: false,
        undoneAt: null,
        createdAt: updatedAt,
        undoData: {
          kind: "tutee.status",
          payload: {
            id: "tutee-a",
            status: "INACTIVE",
            expectedUpdatedAt: updatedAt.toISOString(),
          },
        },
      },
    });

    await executeUndoAudit(harness.db, "audit-tutee-status-1", {
      id: "user-head",
      name: "Head Admin",
      role: "HEAD",
    });

    // Phase 1 survey lock precedes Phase 2 ascending tutee:* + uniform Tutee FOR UPDATE
    // (tutee-a BEFORE tutee-z) BEFORE audit:<id> and tx.tutee.updateMany.
    assertCanonicalTwoPhaseTuteeOrder(
      harness.locks,
      [{ email: "a@example.test", surveyId: "survey-a" }],
      ["tutee-a", "tutee-z"],
      "advisory:exclusive:audit:audit-tutee-status-1",
    );
  });
});
