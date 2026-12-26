import { describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
import { recoveryHash } from "../capture";
import {
  participantIdentitiesBatch,
  participantIdentity,
} from "./shared";
import { programRefreshCheckpointAdapter } from "./program-refresh";
import {
  tuteeCheckpointAdapter,
  tutorCheckpointAdapter,
} from "./participant";
import { studentWorkflowCheckpointAdapter } from "./student-workflow";

type MockDbState = {
  tutors: Array<{
    id: string;
    status: string;
    personId: string | null;
    historyIdentityRevision: number;
    updatedAt: Date;
  }>;
  tutees: Array<{
    id: string;
    status: string;
    personId: string | null;
    historyIdentityRevision: number;
    updatedAt: Date;
  }>;
  users: Array<{
    id: string;
    role: string;
    tutorId: string | null;
    studentId: string | null;
    tuteeMember: boolean;
    mergedIntoId: string | null;
    suspendedAt: Date | null;
    tutorAccessRevoked: boolean;
    recoveryVoidedAt: Date | null;
    sessionVersion: number;
    academicProfile: {
      status: string;
      gradeLevel: number | null;
      schoolYear: string | null;
      reconfirmRequired: boolean;
      confirmedAt: Date | null;
    } | null;
    schoolDeparture: {
      reason: string | null;
      revision: number;
      observerRevoked: boolean;
    } | null;
  }>;
  tutorOwnerships: Array<{ tutorId: string; userId: string; revision: number }>;
  studentOwnerships: Array<{ tuteeId: string; userId: string; revision: number }>;
  persons: Array<{
    id: string;
    revision: number;
    mergedIntoId: string | null;
    primaryUserId: string | null;
    resolutionState: string;
  }>;
  historyOverrides: Array<{
    entity: string;
    recordId: string;
    sourceUserIds: string[];
    revision: number;
  }>;
  combineReceipts: Array<{
    id: string;
    ownershipTransfers: Array<{
      entity: "Tutor" | "Tutee";
      recordId: string;
      sourceUserId: string;
      readerUserId: string;
    }>;
  }>;
  departures: Array<{
    userId: string;
    reason: string | null;
    revision: number;
    observerRevoked: boolean;
  }>;
  surveys: Array<{
    id: string;
    state: string;
    tuteeId: string | null;
    confirmedAt: Date | null;
    verificationDueAt: Date | null;
  }>;
  pairings: Array<{ id: string; tutorId: string }>;
};

function createBatchMockTx(state: MockDbState) {
  const counts = {
    tutorFindUnique: 0,
    tutorFindMany: 0,
    tuteeFindUnique: 0,
    tuteeFindMany: 0,
    userFindUnique: 0,
    userFindMany: 0,
    tutorOwnershipFindUnique: 0,
    tutorOwnershipFindMany: 0,
    studentOwnershipFindUnique: 0,
    studentOwnershipFindMany: 0,
    personFindUnique: 0,
    personFindMany: 0,
    historyRowFindUnique: 0,
    historyRowFindMany: 0,
    combineReceiptFindMany: 0,
    schoolDepartureFindUnique: 0,
    schoolDepartureFindMany: 0,
    studentSurveyFindUnique: 0,
    studentSurveyFindMany: 0,
    pairingFindUnique: 0,
    pairingFindMany: 0,
  };

  const tx = {
    term: {
      findMany: vi.fn(async () => [{ id: "term-source" }]),
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id === "term-source"
          ? {
              id: "term-source",
              schoolYear: "26-27",
              quarter: "Q1",
              active: true,
              signupOpensAt: null,
              tutorSignupOpensAt: null,
            }
          : null,
      ),
    },
    recoveryCheckpoint: {
      findMany: vi.fn(async () => []),
    },
    programFeature: {
      findMany: vi.fn(async () => []),
    },
    tutor: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { id: string };
          select?: Record<string, boolean>;
        }) => {
          counts.tutorFindUnique += 1;
          const row = state.tutors.find((t) => t.id === where.id);
          if (!row) return null;
          if (select?.personId) {
            return {
              id: row.id,
              personId: row.personId,
              historyIdentityRevision: row.historyIdentityRevision,
            };
          }
          return {
            id: row.id,
            status: row.status,
            updatedAt: row.updatedAt,
          };
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          select,
        }: {
          where?: {
            id?: { in?: string[]; notIn?: string[] };
            status?: { in?: string[] };
          };
          select?: Record<string, boolean>;
        }) => {
          counts.tutorFindMany += 1;
          let rows = state.tutors;
          if (where?.id?.in) {
            const set = new Set(where.id.in);
            rows = rows.filter((r) => set.has(r.id));
          }
          if (where?.id?.notIn) {
            const set = new Set(where.id.notIn);
            rows = rows.filter((r) => !set.has(r.id));
          }
          if (where?.status?.in) {
            const set = new Set(where.status.in);
            rows = rows.filter((r) => set.has(r.status));
          }
          return rows.map((row) =>
            select?.personId
              ? {
                  id: row.id,
                  personId: row.personId,
                  historyIdentityRevision: row.historyIdentityRevision,
                }
              : select?.status
                ? { id: row.id, status: row.status, updatedAt: row.updatedAt }
                : { id: row.id },
          );
        },
      ),
    },
    tutee: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { id: string };
          select?: Record<string, boolean>;
        }) => {
          counts.tuteeFindUnique += 1;
          const row = state.tutees.find((t) => t.id === where.id);
          if (!row) return null;
          if (select?.personId) {
            return {
              id: row.id,
              personId: row.personId,
              historyIdentityRevision: row.historyIdentityRevision,
            };
          }
          return {
            id: row.id,
            status: row.status,
            updatedAt: row.updatedAt,
          };
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          select,
        }: {
          where?: {
            id?: { in?: string[]; notIn?: string[] };
            status?: { in?: string[] };
          };
          select?: Record<string, boolean>;
        }) => {
          counts.tuteeFindMany += 1;
          let rows = state.tutees;
          if (where?.id?.in) {
            const set = new Set(where.id.in);
            rows = rows.filter((r) => set.has(r.id));
          }
          if (where?.id?.notIn) {
            const set = new Set(where.id.notIn);
            rows = rows.filter((r) => !set.has(r.id));
          }
          if (where?.status?.in) {
            const set = new Set(where.status.in);
            rows = rows.filter((r) => set.has(r.status));
          }
          return rows.map((row) =>
            select?.personId
              ? {
                  id: row.id,
                  personId: row.personId,
                  historyIdentityRevision: row.historyIdentityRevision,
                }
              : select?.status
                ? { id: row.id, status: row.status, updatedAt: row.updatedAt }
                : { id: row.id },
          );
        },
      ),
    },
    user: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { tutorId?: string; studentId?: string; id?: string };
        }) => {
          counts.userFindUnique += 1;
          const row = state.users.find(
            (u) =>
              (where.tutorId !== undefined && u.tutorId === where.tutorId) ||
              (where.studentId !== undefined &&
                u.studentId === where.studentId) ||
              (where.id !== undefined && u.id === where.id),
          );
          return row ? { id: row.id } : null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
          select,
        }: {
          where?: {
            tutorId?: string | { in?: string[] };
            studentId?: string | { in?: string[] };
            id?: { in?: string[] };
          };
          select?: Record<string, unknown>;
        }) => {
          counts.userFindMany += 1;
          let rows = [...state.users];
          if (typeof where?.tutorId === "string") {
            rows = rows.filter((u) => u.tutorId === where.tutorId);
          } else if (where?.tutorId && typeof where.tutorId === "object") {
            const set = new Set(where.tutorId.in ?? []);
            rows = rows.filter((u) => u.tutorId !== null && set.has(u.tutorId));
          }
          if (typeof where?.studentId === "string") {
            rows = rows.filter((u) => u.studentId === where.studentId);
          } else if (where?.studentId && typeof where.studentId === "object") {
            const set = new Set(where.studentId.in ?? []);
            rows = rows.filter(
              (u) => u.studentId !== null && set.has(u.studentId),
            );
          }
          if (where?.id?.in) {
            const set = new Set(where.id.in);
            rows = rows.filter((u) => set.has(u.id));
          }
          rows.sort((a, b) => a.id.localeCompare(b.id));
          return rows.map((u) => {
            if (select && "role" in select) return { ...u };
            if (select && "suspendedAt" in select) {
              return {
                id: u.id,
                suspendedAt: u.suspendedAt,
                recoveryVoidedAt: u.recoveryVoidedAt,
                schoolDeparture: u.schoolDeparture,
              };
            }
            if (select && ("tutorId" in select || "studentId" in select)) {
              return { id: u.id, tutorId: u.tutorId, studentId: u.studentId };
            }
            return { id: u.id };
          });
        },
      ),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { tutorId: string };
          select?: { userId?: boolean; revision?: boolean };
        }) => {
          counts.tutorOwnershipFindUnique += 1;
          const row = state.tutorOwnerships.find(
            (r) => r.tutorId === where.tutorId,
          );
          if (!row) return null;
          return select?.revision
            ? { userId: row.userId, revision: row.revision }
            : { userId: row.userId };
        },
      ),
      findMany: vi.fn(
        async ({ where }: { where: { tutorId: { in: string[] } } }) => {
          counts.tutorOwnershipFindMany += 1;
          const set = new Set(where.tutorId.in);
          return state.tutorOwnerships.filter((r) => set.has(r.tutorId));
        },
      ),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { tuteeId: string };
          select?: { userId?: boolean; revision?: boolean };
        }) => {
          counts.studentOwnershipFindUnique += 1;
          const row = state.studentOwnerships.find(
            (r) => r.tuteeId === where.tuteeId,
          );
          if (!row) return null;
          return select?.revision
            ? { userId: row.userId, revision: row.revision }
            : { userId: row.userId };
        },
      ),
      findMany: vi.fn(
        async ({ where }: { where: { tuteeId: { in: string[] } } }) => {
          counts.studentOwnershipFindMany += 1;
          const set = new Set(where.tuteeId.in);
          return state.studentOwnerships.filter((r) => set.has(r.tuteeId));
        },
      ),
    },
    person: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        counts.personFindUnique += 1;
        return state.persons.find((p) => p.id === where.id) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        counts.personFindMany += 1;
        const set = new Set(where.id.in);
        return state.persons.filter((p) => set.has(p.id));
      }),
    },
    historyRowOwnership: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { entity_recordId: { entity: string; recordId: string } };
        }) => {
          counts.historyRowFindUnique += 1;
          return (
            state.historyOverrides.find(
              (r) =>
                r.entity === where.entity_recordId.entity &&
                r.recordId === where.entity_recordId.recordId,
            ) ?? null
          );
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { entity: string; recordId: { in: string[] } };
        }) => {
          counts.historyRowFindMany += 1;
          const set = new Set(where.recordId.in);
          return state.historyOverrides.filter(
            (r) => r.entity === where.entity && set.has(r.recordId),
          );
        },
      ),
    },
    personCombineReceipt: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            ownershipTransfers?: {
              array_contains?: Array<{ entity: string; recordId: string }>;
            };
          };
        } = {}) => {
          counts.combineReceiptFindMany += 1;
          const filter = where?.ownershipTransfers?.array_contains?.[0];
          const rows = filter
            ? state.combineReceipts.filter((receipt) =>
                receipt.ownershipTransfers.some(
                  (row) =>
                    row.entity === filter.entity &&
                    row.recordId === filter.recordId,
                ),
              )
            : state.combineReceipts;
          return [...rows].sort((a, b) => a.id.localeCompare(b.id));
        },
      ),
    },
    schoolDeparture: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) => {
        counts.schoolDepartureFindUnique += 1;
        return state.departures.find((d) => d.userId === where.userId) ?? null;
      }),
      findMany: vi.fn(
        async ({ where }: { where: { userId: { in: string[] } } }) => {
          counts.schoolDepartureFindMany += 1;
          const set = new Set(where.userId.in);
          return state.departures.filter((d) => set.has(d.userId));
        },
      ),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        counts.studentSurveyFindUnique += 1;
        return state.surveys.find((s) => s.id === where.id) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        counts.studentSurveyFindMany += 1;
        const set = new Set(where.id.in);
        return state.surveys.filter((s) => set.has(s.id));
      }),
    },
    pairing: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        counts.pairingFindUnique += 1;
        return state.pairings.find((p) => p.id === where.id) ?? null;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
        counts.pairingFindMany += 1;
        const set = new Set(where.id.in);
        return state.pairings.filter((p) => set.has(p.id));
      }),
    },
  };

  return { tx: tx as unknown as TransactionDb, counts };
}

describe("participantIdentitiesBatch & PROGRAM_REFRESH batched inspect (Bug 1)", () => {
  it("matches participantIdentity byte-for-byte including retained ownership, combine receipts, and source restriction blockers", async () => {
    const now = new Date("2026-10-01T00:00:00.000Z");
    const state: MockDbState = {
      tutors: [
        {
          id: "tutor-1",
          status: "ACTIVE",
          personId: "person-1",
          historyIdentityRevision: 2,
          updatedAt: now,
        },
      ],
      tutees: [
        {
          id: "tutee-1",
          status: "ACTIVE",
          personId: "person-2",
          historyIdentityRevision: 1,
          updatedAt: now,
        },
        {
          id: "tutee-2",
          status: "ACTIVE",
          personId: null,
          historyIdentityRevision: 0,
          updatedAt: now,
        },
      ],
      users: [
        {
          id: "user-tutor-1",
          role: "TUTOR",
          tutorId: "tutor-1",
          studentId: null,
          tuteeMember: false,
          mergedIntoId: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          recoveryVoidedAt: null,
          sessionVersion: 1,
          academicProfile: {
            status: "ENROLLED",
            gradeLevel: 11,
            schoolYear: "26-27",
            reconfirmRequired: false,
            confirmedAt: now,
          },
          schoolDeparture: null,
        },
        {
          id: "user-retired-src",
          role: "VIEWER",
          tutorId: null,
          studentId: null,
          tuteeMember: false,
          mergedIntoId: "user-tutor-1",
          suspendedAt: now,
          tutorAccessRevoked: false,
          recoveryVoidedAt: null,
          sessionVersion: 3,
          academicProfile: null,
          schoolDeparture: {
            reason: "GRADUATED",
            revision: 2,
            observerRevoked: false,
          },
        },
        {
          id: "user-tutee-1",
          role: "STUDENT",
          tutorId: null,
          studentId: "tutee-1",
          tuteeMember: true,
          mergedIntoId: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          recoveryVoidedAt: null,
          sessionVersion: 1,
          academicProfile: null,
          schoolDeparture: null,
        },
        {
          id: "user-tutee-retained",
          role: "STUDENT",
          tutorId: null,
          studentId: null,
          tuteeMember: true,
          mergedIntoId: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          recoveryVoidedAt: now,
          sessionVersion: 2,
          academicProfile: null,
          schoolDeparture: null,
        },
      ],
      tutorOwnerships: [
        { tutorId: "tutor-1", userId: "user-tutor-1", revision: 4 },
      ],
      studentOwnerships: [
        { tuteeId: "tutee-1", userId: "user-tutee-retained", revision: 7 },
      ],
      persons: [
        {
          id: "person-1",
          revision: 5,
          mergedIntoId: null,
          primaryUserId: "user-tutor-1",
          resolutionState: "RESOLVED",
        },
        {
          id: "person-2",
          revision: 1,
          mergedIntoId: null,
          primaryUserId: "user-tutee-1",
          resolutionState: "RESOLVED",
        },
      ],
      historyOverrides: [
        {
          entity: "Tutor",
          recordId: "tutor-1",
          sourceUserIds: ["user-retired-src", "user-missing"],
          revision: 3,
        },
      ],
      combineReceipts: [
        {
          id: "receipt-1",
          ownershipTransfers: [
            {
              entity: "Tutee",
              recordId: "tutee-1",
              sourceUserId: "user-retired-src",
              readerUserId: "user-tutee-1",
            },
          ],
        },
      ],
      departures: [],
      surveys: [],
      pairings: [],
    };

    const { tx: seqTx } = createBatchMockTx(state);
    const { tx: batchTx } = createBatchMockTx(state);

    const seqTutor = await participantIdentity(seqTx, "TUTOR", "tutor-1");
    const batchTutors = await participantIdentitiesBatch(batchTx, "TUTOR", [
      "tutor-1",
    ]);
    expect(batchTutors.get("tutor-1")).toEqual(seqTutor);
    expect(recoveryHash(batchTutors.get("tutor-1")!.binding)).toBe(
      recoveryHash(seqTutor.binding),
    );

    const seqTutee1 = await participantIdentity(seqTx, "TUTEE", "tutee-1");
    const seqTutee2 = await participantIdentity(seqTx, "TUTEE", "tutee-2");
    const batchTutees = await participantIdentitiesBatch(batchTx, "TUTEE", [
      "tutee-1",
      "tutee-2",
    ]);
    expect(batchTutees.get("tutee-1")).toEqual(seqTutee1);
    expect(batchTutees.get("tutee-2")).toEqual(seqTutee2);
  });

  it("inspects a 250-tutee + 50-tutor PROGRAM_REFRESH checkpoint in O(1) batched queries with zero N+1 lookups", async () => {
    const now = new Date("2026-10-01T00:00:00.000Z");
    const tutors = Array.from({ length: 50 }, (_, i) => ({
      id: `tutor-${String(i).padStart(3, "0")}`,
      status: "ACTIVE",
      personId: `person-tutor-${i}`,
      historyIdentityRevision: 0,
      updatedAt: now,
    }));
    const tutees = Array.from({ length: 250 }, (_, i) => ({
      id: `tutee-${String(i).padStart(3, "0")}`,
      status: "ACTIVE",
      personId: `person-tutee-${i}`,
      historyIdentityRevision: 0,
      updatedAt: now,
    }));
    const persons = [
      ...tutors.map((t) => ({
        id: t.personId,
        revision: 1,
        mergedIntoId: null,
        primaryUserId: `user-${t.id}`,
        resolutionState: "RESOLVED",
      })),
      ...tutees.map((t) => ({
        id: t.personId,
        revision: 1,
        mergedIntoId: null,
        primaryUserId: `user-${t.id}`,
        resolutionState: "RESOLVED",
      })),
    ];
    const users = [
      ...tutors.map((t) => ({
        id: `user-${t.id}`,
        role: "TUTOR",
        tutorId: t.id,
        studentId: null,
        tuteeMember: false,
        mergedIntoId: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        recoveryVoidedAt: null,
        sessionVersion: 0,
        academicProfile: null,
        schoolDeparture: null,
      })),
      ...tutees.map((t) => ({
        id: `user-${t.id}`,
        role: "STUDENT",
        tutorId: null,
        studentId: t.id,
        tuteeMember: true,
        mergedIntoId: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        recoveryVoidedAt: null,
        sessionVersion: 0,
        academicProfile: null,
        schoolDeparture: null,
      })),
    ];
    const surveys = Array.from({ length: 40 }, (_, i) => ({
      id: `survey-${i}`,
      state: "OPEN",
      tuteeId: tutees[i]!.id,
      confirmedAt: now,
      verificationDueAt: null,
    }));
    const state: MockDbState = {
      tutors,
      tutees,
      users,
      tutorOwnerships: [],
      studentOwnerships: [],
      persons,
      historyOverrides: [],
      combineReceipts: [],
      departures: [],
      surveys,
      pairings: [],
    };

    const { tx: prepTx } = createBatchMockTx(state);
    const prepTutors = await participantIdentitiesBatch(
      prepTx,
      "TUTOR",
      tutors.map((t) => t.id),
    );
    const prepTutees = await participantIdentitiesBatch(
      prepTx,
      "TUTEE",
      tutees.map((t) => t.id),
    );

    const saved = {
      version: 1 as const,
      sourceId: "term-source",
      source: {
        id: "term-source",
        signupOpensAt: null,
        tutorSignupOpensAt: null,
      },
      destination: { schoolYear: "26-27", quarter: "Q2" as const },
      destinationBefore: null,
      tutors: tutors.map((t) => ({
        id: t.id,
        status: t.status,
        bindingHash: recoveryHash(prepTutors.get(t.id)!.binding),
      })),
      tutees: tutees.map((t) => ({
        id: t.id,
        status: t.status,
        bindingHash: recoveryHash(prepTutees.get(t.id)!.binding),
      })),
      departures: users.map((u) => ({
        userId: u.id,
        reason: null,
        revision: 0,
      })),
      features: [],
      scheduleId: null,
      memberships: [],
      surveys: surveys.map((s) => ({
        id: s.id,
        tuteeId: s.tuteeId,
        state: s.state,
        answers: {},
      })),
    };

    const { tx, counts } = createBatchMockTx(state);
    const started = performance.now();
    const inspected = await programRefreshCheckpointAdapter.inspect(
      tx,
      "term-source",
      saved,
      {
        actionId: "action-refresh-250",
        captureTransactionId: "tx-1",
        scope: [],
        events: [],
        changes: [],
      },
    );
    const elapsedMs = performance.now() - started;

    expect(inspected.blockers).toEqual([]);
    expect(elapsedMs).toBeLessThan(1000);

    // Zero N+1 per-row findUnique calls across 300 participants, 300 departures, and 40 surveys!
    expect(counts.tutorFindUnique).toBe(0);
    expect(counts.tuteeFindUnique).toBe(0);
    expect(counts.userFindUnique).toBe(0);
    expect(counts.personFindUnique).toBe(0);
    expect(counts.tutorOwnershipFindUnique).toBe(0);
    expect(counts.studentOwnershipFindUnique).toBe(0);
    expect(counts.historyRowFindUnique).toBe(0);
    expect(counts.schoolDepartureFindUnique).toBe(0);
    expect(counts.studentSurveyFindUnique).toBe(0);
    expect(counts.pairingFindUnique).toBe(0);

    // Constant number of batched findMany queries independent of roster size
    expect(counts.tutorFindMany).toBeLessThanOrEqual(3);
    expect(counts.tuteeFindMany).toBeLessThanOrEqual(3);
    expect(counts.schoolDepartureFindMany).toBe(1);
    expect(counts.studentSurveyFindMany).toBe(1);
  });
});

describe("Recovery adapters return NOT_FOUND on missing source entities (Bug 5)", () => {
  it("throws TRPCError NOT_FOUND instead of P2025 for missing Tutor, Tutee, Term, and StudentSurvey", async () => {
    const emptyState: MockDbState = {
      tutors: [],
      tutees: [],
      users: [],
      tutorOwnerships: [],
      studentOwnerships: [],
      persons: [],
      historyOverrides: [],
      combineReceipts: [],
      departures: [],
      surveys: [],
      pairings: [],
    };
    const { tx } = createBatchMockTx(emptyState);

    await expect(
      participantIdentity(tx, "TUTOR", "missing-tutor"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      participantIdentity(tx, "TUTEE", "missing-tutee"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      participantIdentitiesBatch(tx, "TUTEE", ["missing-tutee"]),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      tutorCheckpointAdapter.capture(tx, "missing-tutor"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      tuteeCheckpointAdapter.capture(tx, "missing-tutee"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      studentWorkflowCheckpointAdapter.capture(tx, "missing-survey"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      programRefreshCheckpointAdapter.capture(tx, "missing-term"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
