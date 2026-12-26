import { describe, expect, it, vi } from "vitest";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import {
  cardCheckpointAdapter,
  lockCorrectionTutees,
} from "./adapters/card";
import { attendanceCheckpointAdapter } from "./adapters/attendance";
import {
  tuteeCheckpointAdapter,
  tutorCheckpointAdapter,
} from "./adapters/participant";
import {
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
} from "./checkpoint";
import type { CheckpointContext } from "./checkpoint-contract";

type RecordedLock = {
  kind: "advisory:exclusive" | "advisory:shared" | "row:UPDATE" | "row:SHARE";
  key: string;
  phase: "prelock" | "adapter.lock" | "recovery" | "adapter.apply";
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
  cards?: Array<{
    id: string;
    tuteeId: string;
    source: "TUTOR" | "AUTO";
    reviewStatus: "PENDING" | "VALID" | "INVALID";
  }>;
  flags?: Array<{ id: string }>;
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

const emptyContext: CheckpointContext = {
  actionId: "action-1",
  captureTransactionId: "1001",
  scope: [],
  events: [],
  changes: [],
};

function createInstrumentedTx(config: {
  actorId?: string;
  tutees: TuteeFixture[];
  card?: CardFixture;
  sessions?: SessionFixture[];
  pairingMemberships?: Array<{ pairingId: string; tuteeId: string }>;
}) {
  const actorId = config.actorId ?? "user-head";
  const tuteeById = new Map(config.tutees.map((t) => [t.id, t]));
  const consolidation = new Map<string, string>();
  const ownerByTutee = new Map<string, string>();
  const surveyByTutee = new Map<string, SurveyFixture>();
  for (const t of config.tutees) {
    if (t.consolidatedInto) consolidation.set(t.id, t.consolidatedInto);
    if (t.ownerId) ownerByTutee.set(t.id, t.ownerId);
    if (t.survey) surveyByTutee.set(t.id, t.survey);
  }
  const sessions = config.sessions ?? [];
  const card = config.card;
  const locks: RecordedLock[] = [];
  let currentPhase: RecordedLock["phase"] = "prelock";

  const recordLock = (kind: RecordedLock["kind"], key: string) => {
    locks.push({ kind, key, phase: currentPhase });
  };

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
          // Simulate checkpoint.ts:845 setting shbs.recovery_compensating before adapter.apply
          return [
            {
              action: null,
              kind: null,
              compensating:
                currentPhase === "adapter.apply" ? "action-1" : null,
            },
          ];
        }
        if (sql.includes("shbs.recovery_delivery_source")) {
          return [{ value: null }];
        }
        if (sql.includes("set_config(")) {
          return [];
        }
        if (sql.includes('"RecoveryTrackedEntity"')) {
          return [];
        }
        if (sql.includes('FROM "Room"') && Array.isArray(values[0])) {
          return (values[0] as string[]).map((id) => ({ id }));
        }
        const tableMatch = /FROM\s+"([^"]+)"/.exec(sql);
        const mode = sql.includes("FOR UPDATE")
          ? "row:UPDATE"
          : sql.includes("FOR SHARE")
            ? "row:SHARE"
            : null;
        if (tableMatch && mode && typeof values[0] === "string") {
          recordLock(mode, `${tableMatch[1]}:${values[0]}`);
          return [{ id: values[0] }];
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
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
    },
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
      findUnique: vi.fn(
        async ({ where }: { where: { tuteeId?: string } }) => {
          if (!where.tuteeId) return null;
          return surveyByTutee.get(where.tuteeId) ?? null;
        },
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
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: { id: string } }) => {
          const row = tuteeById.get(where.id);
          if (!row) throw new Error(`Missing tutee ${where.id}`);
          return {
            id: row.id,
            englishName: row.englishName,
            status: row.status,
            updatedAt: new Date("2026-10-01T00:00:00Z"),
            personId: null,
            historyIdentityRevision: 0,
          };
        },
      ),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { status?: "ACTIVE" | "PENDING" | "INACTIVE" } }) => {
        const row = tuteeById.get(where.id);
        if (row && data.status) row.status = data.status;
        return row;
      }),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        id: "tutor-1",
        englishName: "Tutor One",
        status: "ACTIVE",
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "tutor-1",
        englishName: "Tutor One",
        status: "ACTIVE",
        personId: null,
        historyIdentityRevision: 0,
      })),
    },
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; studentId?: string } }) => {
          if (where.studentId) {
            const ownerId = ownerByTutee.get(where.studentId);
            return ownerId ? { id: ownerId } : null;
          }
          if (where.id === actorId) {
            return {
              id: actorId,
              name: "Head Admin",
              username: "head",
              role: "HEAD",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            };
          }
          return null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { studentId?: string; id?: { in?: string[] } };
        } = {}) => {
          if (where?.studentId) {
            const ownerId = ownerByTutee.get(where.studentId);
            return ownerId ? [{ id: ownerId }] : [];
          }
          if (where?.id?.in) {
            return where.id.in.map((id) => ({
              id,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              tutorAccessRevoked: false,
            }));
          }
          return [];
        },
      ),
    },
    pairingTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            tuteeId?: { in?: string[] };
            pairingId?: { in?: string[] };
          };
        } = {}) => {
          const rows = config.pairingMemberships ?? [];
          if (where?.tuteeId?.in) {
            const set = new Set(where.tuteeId.in);
            return rows.filter((r) => set.has(r.tuteeId));
          }
          if (where?.pairingId?.in) {
            const set = new Set(where.pairingId.in);
            return rows.filter((r) => set.has(r.pairingId));
          }
          return rows;
        },
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    pairing: {
      findMany: vi.fn(async () => []),
    },
    tuteeRemovalRequest: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      create: vi.fn(
        async ({ data }: { data: { tuteeId: string; kind: string; reason: string } }) => ({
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
        if (card?.id !== where.id) {
          throw new Error(`Missing card ${where.id}`);
        }
        const tutee = tuteeById.get(card.tuteeId)!;
        return { ...card, tutee: { englishName: tutee.englishName } };
      }),
      findMany: vi.fn(async () => (card ? [card] : [])),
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
    session: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const s = sessions.find((row) => row.id === where.id);
        return s ? { ...s } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const s = sessions.find((row) => row.id === where.id);
        if (!s) throw new Error(`Missing session ${where.id}`);
        return { ...s };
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
          cards: s.cards ?? [],
          flags: s.flags ?? [],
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
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
  };

  return {
    tx: tx as unknown as TransactionDb,
    locks,
    setPhase: (phase: RecordedLock["phase"]) => {
      currentPhase = phase;
    },
  };
}

function lockId(entry: RecordedLock) {
  return `${entry.kind}:${entry.key}`;
}

/** Verify every lock acquired during `adapter.apply` was ALREADY held (in the same
 * or stronger mode) before `adapter.apply` started — proving zero out-of-order lock
 * acquisitions or FOR SHARE -> FOR UPDATE upgrades can happen inside `adapter.apply`. */
function assertApplyReentersOnlyHeldLocks(locks: RecordedLock[]) {
  const heldBeforeApply = new Set<string>();
  const rowUpdateHeldBeforeApply = new Set<string>();
  const newDuringApply: RecordedLock[] = [];

  for (const entry of locks) {
    if (entry.phase !== "adapter.apply") {
      heldBeforeApply.add(lockId(entry));
      if (entry.kind === "row:UPDATE") rowUpdateHeldBeforeApply.add(entry.key);
      continue;
    }
    const alreadyHeld =
      heldBeforeApply.has(lockId(entry)) ||
      (entry.kind === "row:SHARE" && rowUpdateHeldBeforeApply.has(entry.key)) ||
      (entry.kind === "advisory:shared" &&
        heldBeforeApply.has(`advisory:exclusive:${entry.key}`));
    if (!alreadyHeld) newDuringApply.push(entry);
  }
  expect(newDuringApply).toEqual([]);
}

describe("#1309 checkpoint adapter canonical lock ordering", () => {
  it("CARD restore (rawId > executionId) acquires student-survey:* in ascending email order before sorted tutee:* + Tutee FOR UPDATE + DisciplinaryCard FOR UPDATE, and adapter.apply acquires zero new locks", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-owner-a",
          // Intentionally sorts AFTER tutee-z's email to prove email-sorted Phase 1
          survey: { id: "survey-a", email: "z-exec@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-z",
          englishName: "Raw Z",
          status: "INACTIVE",
          ownerId: "user-owner-z",
          survey: { id: "survey-z", email: "a-raw@example.test" },
          consolidatedInto: "tutee-a",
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

    // Simulate checkpoint.ts apply() pre-lock phase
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

    // adapter.lock
    harness.setPhase("adapter.lock");
    await cardCheckpointAdapter.lock(harness.tx, "card-1", rawSnapshot);

    // recovery root fence
    harness.setPhase("recovery");
    await lockEntity(harness.tx, "recovery:action-1");

    // adapter.apply -> real correctCardReview + real syncPunishmentRemoval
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
      // lockSessionPlanning re-enters planned-room-schedule before session-planning
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      // Phase 1: sorted by survey email ascending (a-raw < z-exec) BEFORE any tutee:*
      "advisory:exclusive:student-survey:a-raw@example.test",
      "row:UPDATE:StudentSurvey:survey-z",
      "advisory:exclusive:student-survey:z-exec@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      // Phase 2a: sorted raw + consolidated tutee:* advisory locks (tutee-a < tutee-z)
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-z",
      // Phase 2b: sorted raw + consolidated Tutee FOR UPDATE strictly after all tutee:*
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-z",
      // Phase 3: DisciplinaryCard FOR UPDATE strictly after all tutee locks
      "row:UPDATE:DisciplinaryCard:card-1",
    ]);

    assertApplyReentersOnlyHeldLocks(harness.locks);
    // Confirm syncPunishmentRemoval actually executed its Tutee FOR UPDATE lock
    // on the consolidated execution target tutee-a during apply.
    expect(
      harness.locks.some(
        (entry) =>
          entry.phase === "adapter.apply" &&
          entry.kind === "row:UPDATE" &&
          entry.key === "Tutee:tutee-a",
      ),
    ).toBe(true);
  });

  it("CARD restore (rawId < executionId) with legacy raw tutee and survey-backed execution tutee locks survey before legacy tutee:* and DisciplinaryCard FOR UPDATE", async () => {
    const updatedAt = new Date("2026-10-10T10:00:00.000Z");
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Legacy Raw A",
          status: "INACTIVE",
          ownerId: "user-owner-a",
          survey: null,
          consolidatedInto: "tutee-z",
        },
        {
          id: "tutee-z",
          englishName: "Survey Exec Z",
          status: "ACTIVE",
          ownerId: "user-owner-z",
          survey: { id: "survey-z", email: "exec-z@example.test" },
          validRedCards: 2,
        },
      ],
      card: {
        id: "card-2",
        tuteeId: "tutee-a",
        color: "RED",
        source: "TUTOR",
        reason: "Late",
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
      id: "card-2",
      issuanceHash: "hash-2",
      reviewStatus: "PENDING" as const,
      participant: {
        id: "tutee-a",
        bindingHash: "binding-2",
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
      "card-2",
      rawSnapshot,
      "user-head",
    );
    await lockCheckpointActorAndProfiles(harness.tx, "user-head", owners);

    harness.setPhase("adapter.lock");
    await cardCheckpointAdapter.lock(harness.tx, "card-2", rawSnapshot);

    harness.setPhase("recovery");
    await lockEntity(harness.tx, "recovery:action-1");

    harness.setPhase("adapter.apply");
    await cardCheckpointAdapter.apply(
      harness.tx,
      "card-2",
      rawSnapshot,
      { id: "user-head", name: "Head Admin" },
      "Reopen card review",
      emptyContext,
    );

    const adapterLocks = harness.locks
      .filter((entry) => entry.phase === "adapter.lock")
      .map(lockId);

    // Even though tutee-a < tutee-z and tutee-a is legacy, tutee-z's survey lock
    // MUST precede tutee:tutee-a so student-survey:* -> tutee:* is never inverted.
    expect(adapterLocks).toEqual([
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:student-survey:exec-z@example.test",
      "row:UPDATE:StudentSurvey:survey-z",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-z",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-z",
      "row:UPDATE:DisciplinaryCard:card-2",
    ]);

    assertApplyReentersOnlyHeldLocks(harness.locks);
    expect(
      harness.locks.some(
        (entry) =>
          entry.phase === "adapter.apply" &&
          entry.kind === "row:UPDATE" &&
          entry.key === "Tutee:tutee-z",
      ),
    ).toBe(true);
  });

  it("ATTENDANCE restore (multi-tutee merged block with both rawId > executionId and rawId < executionId, mixed survey + legacy, before/after dates) locks in canonical order and adapter.apply acquires zero new locks", async () => {
    const updatedAt = new Date("2026-10-12T10:00:00.000Z");
    const currentDate = new Date("2026-10-12T00:00:00.000Z");
    const savedDate = new Date("2026-10-08T00:00:00.000Z");

    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-a",
          englishName: "Exec A",
          status: "ACTIVE",
          ownerId: "user-owner-a",
          survey: { id: "survey-a", email: "z-alpha@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-b",
          englishName: "Legacy Raw B",
          status: "INACTIVE",
          ownerId: "user-owner-b",
          survey: null,
          consolidatedInto: "tutee-y",
        },
        {
          id: "tutee-y",
          englishName: "Survey Exec Y",
          status: "ACTIVE",
          ownerId: "user-owner-y",
          survey: { id: "survey-y", email: "a-yankee@example.test" },
          validRedCards: 2,
        },
        {
          id: "tutee-z",
          englishName: "Legacy Raw Z",
          status: "INACTIVE",
          ownerId: "user-owner-z",
          survey: null,
          consolidatedInto: "tutee-a",
        },
      ],
      sessions: [
        {
          id: "sess-1",
          mergeGroupId: "sess-1",
          tutorId: "tutor-1",
          date: currentDate,
          startMin: 540,
          endMin: 600,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: "Merged primary",
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          updatedAt,
          tutees: [
            {
              tuteeId: "tutee-z",
              status: "UNEXCUSED_ABSENT",
              absenceReason: null,
            },
          ],
        },
        {
          id: "sess-2",
          mergeGroupId: "sess-1",
          tutorId: "tutor-1",
          date: currentDate,
          startMin: 540,
          endMin: 600,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: "Merged sibling",
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          updatedAt,
          tutees: [
            {
              tuteeId: "tutee-b",
              status: "UNEXCUSED_ABSENT",
              absenceReason: null,
            },
          ],
        },
      ],
    });

    const rawSnapshot = {
      version: 1 as const,
      id: "sess-2",
      structureHash: "struct-1",
      tutorBindingHash: "tutor-binding-1",
      input: {
        date: savedDate.toISOString(),
        startMin: 540,
        endMin: 600,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments: "Restored evidence",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          { tuteeId: "tutee-b", status: "PRESENT" as const, absenceReason: null },
          { tuteeId: "tutee-z", status: "PRESENT" as const, absenceReason: null },
        ],
      },
      participants: [
        {
          id: "tutee-b",
          bindingHash: "b-hash",
          memberships: [],
          groupPairingIds: [],
        },
        {
          id: "tutee-z",
          bindingHash: "z-hash",
          memberships: [],
          groupPairingIds: [],
        },
      ],
      flagIds: [],
    };

    // Simulate checkpoint.ts apply() pre-lock phase
    harness.setPhase("prelock");
    await lockAttendanceSchedule(harness.tx);
    await lockEntity(harness.tx, "program:period");
    await lockUsernameNamespace(harness.tx);
    const owners = await resolveCheckpointProfileLockIds(
      harness.tx,
      "ATTENDANCE",
      "sess-2",
      rawSnapshot,
      "user-head",
    );
    await lockCheckpointActorAndProfiles(harness.tx, "user-head", owners);

    // adapter.lock (invoked on sibling sess-2; resolves primary sess-1)
    harness.setPhase("adapter.lock");
    await attendanceCheckpointAdapter.lock(harness.tx, "sess-2", rawSnapshot);

    // recovery root fence
    harness.setPhase("recovery");
    await lockEntity(harness.tx, "recovery:action-1");

    // adapter.apply -> real correctAttendance + real syncPunishmentRemoval (both tutees!) + real reconsiderSessionFlag
    harness.setPhase("adapter.apply");
    await attendanceCheckpointAdapter.apply(
      harness.tx,
      "sess-2",
      rawSnapshot,
      { id: "user-head", name: "Head Admin" },
      "Restore attendance evidence",
      emptyContext,
    );

    const adapterLocks = harness.locks
      .filter((entry) => entry.phase === "adapter.lock")
      .map(lockId);

    expect(adapterLocks).toEqual([
      "advisory:shared:attendance:catalogue-propagation",
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:attendance-correction:sess-1",
      // Before + after dates sorted ascending
      "advisory:exclusive:attendance-day:tutor-1:2026-10-08",
      "advisory:exclusive:attendance-day:tutor-1:2026-10-12",
      // Phase 1: all StudentSurvey locks sorted by email ascending before ANY tutee:*
      "advisory:exclusive:student-survey:a-yankee@example.test",
      "row:UPDATE:StudentSurvey:survey-y",
      "advisory:exclusive:student-survey:z-alpha@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      // Phase 2a: all raw + consolidated tutee:* advisory locks sorted ascending
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-b",
      "advisory:exclusive:tutee:tutee-y",
      "advisory:exclusive:tutee:tutee-z",
      // Phase 2b: all raw + consolidated Tutee FOR UPDATE sorted ascending
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-b",
      "row:UPDATE:Tutee:tutee-y",
      "row:UPDATE:Tutee:tutee-z",
      // Phase 3: session-flag strictly after all tutee locks (canonical sorted order across merged block)
      "advisory:exclusive:session-flag:sess-1",
      "advisory:exclusive:session-flag:sess-2",
    ]);

    // Proves syncPunishmentRemoval (running tutee-b -> tutee-y then tutee-z -> tutee-a)
    // and reconsiderSessionFlag never acquire any new or out-of-order lock during apply.
    assertApplyReentersOnlyHeldLocks(harness.locks);
    expect(
      harness.locks.some(
        (entry) =>
          entry.phase === "adapter.apply" &&
          entry.kind === "row:UPDATE" &&
          entry.key === "Tutee:tutee-y",
      ),
    ).toBe(true);
    expect(
      harness.locks.some(
        (entry) =>
          entry.phase === "adapter.apply" &&
          entry.kind === "row:UPDATE" &&
          entry.key === "Tutee:tutee-a",
      ),
    ).toBe(true);
  });

  it("ATTENDANCE lock covers the union of current and saved snapshot tutees (and their consolidated targets) when rosters diverge", async () => {
    const date = new Date("2026-10-08T00:00:00.000Z");
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-curr",
          englishName: "Current",
          status: "ACTIVE",
          survey: { id: "survey-curr", email: "curr@example.test" },
        },
        {
          id: "tutee-saved",
          englishName: "Saved Raw",
          status: "INACTIVE",
          survey: null,
          consolidatedInto: "tutee-saved-exec",
        },
        {
          id: "tutee-saved-exec",
          englishName: "Saved Exec",
          status: "ACTIVE",
          survey: { id: "survey-exec", email: "a-saved-exec@example.test" },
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
          comments: null,
          online: true,
          actualRoomId: null,
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          updatedAt: date,
          tutees: [
            { tuteeId: "tutee-curr", status: "PRESENT", absenceReason: null },
          ],
        },
      ],
    });

    const rawSnapshot = {
      version: 1 as const,
      id: "sess-1",
      structureHash: "struct",
      tutorBindingHash: "binding",
      input: {
        date: date.toISOString(),
        startMin: 540,
        endMin: 600,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments: null,
        online: true,
        actualRoomId: null,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          { tuteeId: "tutee-saved", status: "PRESENT" as const, absenceReason: null },
        ],
      },
      participants: [
        {
          id: "tutee-saved",
          bindingHash: "hash",
          memberships: [],
          groupPairingIds: [],
        },
      ],
      flagIds: [],
    };

    harness.setPhase("adapter.lock");
    await attendanceCheckpointAdapter.lock(harness.tx, "sess-1", rawSnapshot);

    const adapterLocks = harness.locks.map(lockId);
    expect(adapterLocks).toEqual([
      "advisory:shared:attendance:catalogue-propagation",
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:attendance-correction:sess-1",
      "advisory:exclusive:attendance-day:tutor-1:2026-10-08",
      "advisory:exclusive:student-survey:a-saved-exec@example.test",
      "row:UPDATE:StudentSurvey:survey-exec",
      "advisory:exclusive:student-survey:curr@example.test",
      "row:UPDATE:StudentSurvey:survey-curr",
      "advisory:exclusive:tutee:tutee-curr",
      "advisory:exclusive:tutee:tutee-saved",
      "advisory:exclusive:tutee:tutee-saved-exec",
      "row:UPDATE:Tutee:tutee-curr",
      "row:UPDATE:Tutee:tutee-saved",
      "row:UPDATE:Tutee:tutee-saved-exec",
      "advisory:exclusive:session-flag:sess-1",
    ]);
  });

  it("lockCorrectionTutees tie-breaks shared survey emails by survey id and resolves transitive consolidation chains", async () => {
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-c",
          englishName: "Source C",
          status: "INACTIVE",
          survey: { id: "survey-2", email: "shared@example.test" },
          consolidatedInto: "tutee-b",
        },
        {
          id: "tutee-b",
          englishName: "Middle B",
          status: "INACTIVE",
          survey: null,
          consolidatedInto: "tutee-a",
        },
        {
          id: "tutee-a",
          englishName: "Target A",
          status: "ACTIVE",
          survey: { id: "survey-1", email: "shared@example.test" },
        },
      ],
    });

    harness.setPhase("adapter.lock");
    const lockedIds = await lockCorrectionTutees(harness.tx, ["tutee-c"]);

    expect(lockedIds).toEqual(["tutee-a", "tutee-c"]);
    expect(harness.locks.map(lockId)).toEqual([
      "advisory:exclusive:student-survey:shared@example.test",
      "row:UPDATE:StudentSurvey:survey-1",
      "advisory:exclusive:student-survey:shared@example.test",
      "row:UPDATE:StudentSurvey:survey-2",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-c",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-c",
    ]);
  });

  it("lockCorrectionTutees maps PG 40001 serialization failure on Tutee FOR UPDATE for survey-backed tutees to TRPCError CONFLICT", async () => {
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-survey",
          englishName: "Survey Tutee",
          status: "ACTIVE",
          survey: { id: "survey-1", email: "survey@example.test" },
        },
      ],
    });
    const baseQueryRaw = harness.tx.$queryRaw as unknown as (
      parts: TemplateStringsArray,
      ...values: unknown[]
    ) => Promise<unknown>;
    harness.tx.$queryRaw = vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes('FROM "Tutee"') && sql.includes("FOR UPDATE")) {
          const pg40001 = Object.assign(
            new Error("could not serialize access due to concurrent update"),
            { code: "40001" },
          );
          throw pg40001;
        }
        return baseQueryRaw(parts, ...values);
      },
    ) as TransactionDb["$queryRaw"];

    harness.setPhase("adapter.lock");
    await expect(
      lockCorrectionTutees(harness.tx, ["tutee-survey"]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(harness.locks.map(lockId)).toEqual([
      "advisory:exclusive:student-survey:survey@example.test",
      "row:UPDATE:StudentSurvey:survey-1",
      "advisory:exclusive:tutee:tutee-survey",
    ]);
  });

  it("ATTENDANCE lock pre-locks active-pairing co-tutees (survey + tutee:*) before session-flag:* so adapter.apply re-enters only held locks (#1362)", async () => {
    const date = new Date("2026-10-08T00:00:00.000Z");
    const harness = createInstrumentedTx({
      tutees: [
        {
          id: "tutee-b",
          englishName: "Session Tutee",
          status: "ACTIVE",
          ownerId: "user-owner-b",
          survey: { id: "survey-b", email: "z-session@example.test" },
        },
        {
          id: "tutee-a",
          englishName: "Active Co-Tutee",
          status: "ACTIVE",
          survey: { id: "survey-a", email: "a-cotutee@example.test" },
        },
      ],
      pairingMemberships: [
        { pairingId: "pairing-shared", tuteeId: "tutee-b" },
        { pairingId: "pairing-shared", tuteeId: "tutee-a" },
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
          comments: "Shared pairing session",
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          updatedAt: date,
          tutees: [
            { tuteeId: "tutee-b", status: "UNEXCUSED_ABSENT", absenceReason: null },
          ],
        },
      ],
    });

    const rawSnapshot = {
      version: 1 as const,
      id: "sess-1",
      structureHash: "struct-co",
      tutorBindingHash: "binding-co",
      input: {
        date: date.toISOString(),
        startMin: 540,
        endMin: 600,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments: "Restored",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          { tuteeId: "tutee-b", status: "PRESENT" as const, absenceReason: null },
        ],
      },
      participants: [
        {
          id: "tutee-b",
          bindingHash: "b-hash",
          memberships: [],
          groupPairingIds: [],
        },
      ],
      flagIds: [],
    };

    harness.setPhase("prelock");
    await lockAttendanceSchedule(harness.tx);
    await lockEntity(harness.tx, "program:period");
    await lockUsernameNamespace(harness.tx);
    const owners = await resolveCheckpointProfileLockIds(
      harness.tx,
      "ATTENDANCE",
      "sess-1",
      rawSnapshot,
      "user-head",
    );
    await lockCheckpointActorAndProfiles(harness.tx, "user-head", owners);

    harness.setPhase("adapter.lock");
    await attendanceCheckpointAdapter.lock(harness.tx, "sess-1", rawSnapshot);

    harness.setPhase("recovery");
    await lockEntity(harness.tx, "recovery:action-1");

    harness.setPhase("adapter.apply");
    await attendanceCheckpointAdapter.apply(
      harness.tx,
      "sess-1",
      rawSnapshot,
      { id: "user-head", name: "Head Admin" },
      "Restore attendance",
      emptyContext,
    );

    const adapterLocks = harness.locks
      .filter((entry) => entry.phase === "adapter.lock")
      .map(lockId);
    expect(adapterLocks).toEqual([
      "advisory:shared:attendance:catalogue-propagation",
      "advisory:exclusive:course-catalogue",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:planned-room-schedule",
      "advisory:exclusive:session-planning",
      "advisory:exclusive:attendance-correction:sess-1",
      "advisory:exclusive:attendance-day:tutor-1:2026-10-08",
      "advisory:exclusive:student-survey:a-cotutee@example.test",
      "row:UPDATE:StudentSurvey:survey-a",
      "advisory:exclusive:student-survey:z-session@example.test",
      "row:UPDATE:StudentSurvey:survey-b",
      "advisory:exclusive:tutee:tutee-a",
      "advisory:exclusive:tutee:tutee-b",
      "row:UPDATE:Tutee:tutee-a",
      "row:UPDATE:Tutee:tutee-b",
      "advisory:exclusive:session-flag:sess-1",
    ]);
    assertApplyReentersOnlyHeldLocks(harness.locks);
  });
});

describe("#1391 participant checkpoint adapter prelockedProfiles lock gating", () => {
  function createParticipantHarness() {
    const locks: Array<{ kind: string; key: string }> = [];
    const ownerByTutor = new Map<string, string>([
      ["tutor-ext", "user-ext-tutor"],
    ]);
    const ownerByTutee = new Map<string, string>([
      ["tutee-main", "user-main-tutee"],
      ["tutee-co", "user-ext-cotutee"],
    ]);
    const surveyByTutee = new Map<string, { id: string; email: string }>([
      ["tutee-main", { id: "survey-main", email: "main@example.test" }],
      ["tutee-co", { id: "survey-co", email: "co@example.test" }],
    ]);
    const pairingRow = {
      id: "pairing-1",
      tutorId: "tutor-ext",
      termId: "term-1",
      subject: "Mathematics",
      dayOfWeek: 2,
      startMin: 600,
      endMin: 645,
      roomId: null,
      roomMode: "NONE",
      timeSlotId: null,
      groupId: null,
      scheduleConfirmed: true,
      tutor: { status: "ACTIVE" },
      tutees: [{ tuteeId: "tutee-co" }, { tuteeId: "tutee-main" }],
    };

    const tx = {
      $executeRaw: vi.fn(
        async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.join("?");
          if (
            sql.includes("pg_advisory_xact_lock") &&
            typeof values[0] === "string"
          ) {
            locks.push({ kind: "advisory", key: values[0] });
          }
          return 1;
        },
      ),
      $queryRaw: vi.fn(
        async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.join("?").replace(/\s+/g, " ").trim();
          const tableMatch = /FROM\s+"([^"]+)"/.exec(sql);
          const mode = sql.includes("FOR UPDATE")
            ? "row:UPDATE"
            : sql.includes("FOR SHARE")
              ? "row:SHARE"
              : null;
          if (tableMatch && mode && typeof values[0] === "string") {
            locks.push({ kind: mode, key: `${tableMatch[1]}:${values[0]}` });
            return [{ id: values[0] }];
          }
          return [];
        },
      ),
      term: {
        findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
      },
      pairing: {
        findMany: vi.fn(async () => [pairingRow]),
      },
      tutor: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === "tutor-ext" ? { id: "tutor-ext" } : null,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
          updatedAt: new Date("2026-10-01T00:00:00Z"),
          preferredAssignedBlocks: 1,
          workloadPreferenceVersion: 0,
          personId: null,
          historyIdentityRevision: 0,
        })),
      },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          ownerByTutee.has(where.id) ? { id: where.id } : null,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
          updatedAt: new Date("2026-10-01T00:00:00Z"),
          personId: null,
          historyIdentityRevision: 0,
        })),
      },
      user: {
        findUnique: vi.fn(
          async ({
            where,
          }: {
            where: { tutorId?: string; studentId?: string };
          }) => {
            if (where.tutorId) {
              const id = ownerByTutor.get(where.tutorId);
              return id ? { id } : null;
            }
            if (where.studentId) {
              const id = ownerByTutee.get(where.studentId);
              return id ? { id } : null;
            }
            return null;
          },
        ),
        findMany: vi.fn(
          async ({
            where,
          }: {
            where?: {
              tutorId?: string;
              studentId?: string;
              id?: { in?: string[] };
            };
          } = {}) => {
            if (where?.tutorId) {
              const id = ownerByTutor.get(where.tutorId);
              return id ? [{ id }] : [];
            }
            if (where?.studentId) {
              const id = ownerByTutee.get(where.studentId);
              return id ? [{ id }] : [];
            }
            if (where?.id?.in) {
              return where.id.in.map((id) => ({
                id,
                role: "STUDENT",
                tutorId: null,
                studentId: null,
                tuteeMember: true,
                mergedIntoId: null,
                suspendedAt: null,
                tutorAccessRevoked: false,
                recoveryVoidedAt: null,
                sessionVersion: 1,
                academicProfile: null,
                schoolDeparture: null,
              }));
            }
            return [];
          },
        ),
      },
      tutorProfileOwnership: { findUnique: vi.fn(async () => null) },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      personCombineReceipt: { findMany: vi.fn(async () => []) },
      studentSurvey: {
        findUnique: vi.fn(async ({ where }: { where: { tuteeId?: string } }) =>
          where.tuteeId ? (surveyByTutee.get(where.tuteeId) ?? null) : null,
        ),
      },
    } as unknown as TransactionDb;

    return { tx, locks };
  }

  it("tuteeCheckpointAdapter.lock skips account-profile:* and User locks when prelockedProfiles: true while still acquiring domain locks", async () => {
    const prelocked = createParticipantHarness();
    await tuteeCheckpointAdapter.lock(prelocked.tx, "tutee-main", undefined, {
      prelockedProfiles: true,
    });

    expect(
      prelocked.locks.filter(
        (entry) =>
          entry.key === "identity:username-namespace" ||
          entry.key.startsWith("account-profile:") ||
          entry.key.startsWith("User:"),
      ),
    ).toEqual([]);
    expect(prelocked.locks.map((l) => `${l.kind}:${l.key}`)).toEqual([
      "advisory:course-catalogue",
      "advisory:planned-room-schedule",
      "advisory:session-planning",
      "advisory:student-survey:co@example.test",
      "row:UPDATE:StudentSurvey:survey-co",
      "advisory:student-survey:main@example.test",
      "row:UPDATE:StudentSurvey:survey-main",
      "advisory:tutee:tutee-co",
      "advisory:tutee:tutee-main",
      "row:UPDATE:Tutee:tutee-co",
      "row:UPDATE:Tutee:tutee-main",
    ]);

    // Non-prelocked callers MUST still acquire sorted profile and User locks before domain locks.
    const standalone = createParticipantHarness();
    await tuteeCheckpointAdapter.lock(standalone.tx, "tutee-main");
    expect(standalone.locks.map((l) => `${l.kind}:${l.key}`)).toEqual([
      "advisory:identity:username-namespace",
      "advisory:account-profile:user-ext-cotutee",
      "advisory:account-profile:user-ext-tutor",
      "advisory:account-profile:user-main-tutee",
      "row:UPDATE:User:user-ext-cotutee",
      "row:UPDATE:User:user-ext-tutor",
      "row:UPDATE:User:user-main-tutee",
      "advisory:course-catalogue",
      "advisory:planned-room-schedule",
      "advisory:session-planning",
      "advisory:student-survey:co@example.test",
      "row:UPDATE:StudentSurvey:survey-co",
      "advisory:student-survey:main@example.test",
      "row:UPDATE:StudentSurvey:survey-main",
      "advisory:tutee:tutee-co",
      "advisory:tutee:tutee-main",
      "row:UPDATE:Tutee:tutee-co",
      "row:UPDATE:Tutee:tutee-main",
    ]);
  });

  it("tutorCheckpointAdapter.lock skips account-profile:* and User locks when prelockedProfiles: true while still acquiring domain locks", async () => {
    const prelocked = createParticipantHarness();
    await tutorCheckpointAdapter.lock(prelocked.tx, "tutor-ext", undefined, {
      prelockedProfiles: true,
    });

    expect(
      prelocked.locks.filter(
        (entry) =>
          entry.key === "identity:username-namespace" ||
          entry.key.startsWith("account-profile:") ||
          entry.key.startsWith("User:"),
      ),
    ).toEqual([]);
    expect(prelocked.locks.map((l) => `${l.kind}:${l.key}`)).toEqual([
      "advisory:course-catalogue",
      "advisory:planned-room-schedule",
      "advisory:session-planning",
      "advisory:student-survey:co@example.test",
      "row:UPDATE:StudentSurvey:survey-co",
      "advisory:student-survey:main@example.test",
      "row:UPDATE:StudentSurvey:survey-main",
      "advisory:tutee:tutee-co",
      "advisory:tutee:tutee-main",
      "row:UPDATE:Tutee:tutee-co",
      "row:UPDATE:Tutee:tutee-main",
      "advisory:membership:tutor:tutor-ext",
      "row:UPDATE:Tutor:tutor-ext",
    ]);

    const standalone = createParticipantHarness();
    await tutorCheckpointAdapter.lock(standalone.tx, "tutor-ext");
    const firstDomainIdx = standalone.locks.findIndex(
      (entry) => entry.key === "course-catalogue",
    );
    expect(
      standalone.locks.slice(0, firstDomainIdx).map((l) => `${l.kind}:${l.key}`),
    ).toEqual([
      "advisory:identity:username-namespace",
      "advisory:account-profile:user-ext-cotutee",
      "advisory:account-profile:user-ext-tutor",
      "advisory:account-profile:user-main-tutee",
      "row:UPDATE:User:user-ext-cotutee",
      "row:UPDATE:User:user-ext-tutor",
      "row:UPDATE:User:user-main-tutee",
    ]);
  });
});
