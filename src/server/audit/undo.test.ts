import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import type * as ApplicationStatus from "~/server/tutors/application-status";
import type * as ParticipantExecution from "~/server/participant-execution";
import type * as ParticipantSourceRestrictions from "~/server/participant-source-restrictions";
import type * as SessionPlanning from "~/server/session-planning";

const mocks = vi.hoisted(() => ({
  reconcileApplicationPrelocked: vi.fn(async () => undefined),
  syncPunishmentRemoval: vi.fn(async () => ({ removed: false })),
  assertStudentRequestAssignable: vi.fn(async () => undefined),
  preserveHistoricalAcademics: vi.fn(async () => undefined),
  requireParticipantSourceParticipation: vi.fn(async () => ({ blockers: [] })),
  releaseDisbandedPairingReservations: vi.fn(async () => []),
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
}));

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const actual = await importOriginal<typeof ApplicationStatus>();
  return {
    ...actual,
    reconcileApplicationPrelocked: mocks.reconcileApplicationPrelocked,
  };
});
vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: mocks.syncPunishmentRemoval,
}));
vi.mock("~/server/student-request-state", () => ({
  assertStudentRequestAssignable: mocks.assertStudentRequestAssignable,
}));
vi.mock("~/server/historical-academics", () => ({
  preserveHistoricalAcademics: mocks.preserveHistoricalAcademics,
}));
vi.mock("~/server/participant-source-restrictions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof ParticipantSourceRestrictions>();
  return {
    ...actual,
    requireParticipantSourceParticipation:
      mocks.requireParticipantSourceParticipation,
  };
});
vi.mock("~/server/participant-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof ParticipantExecution>();
  return {
    ...actual,
    releaseDisbandedPairingReservations:
      mocks.releaseDisbandedPairingReservations,
  };
});
vi.mock("~/server/session-planning", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionPlanning>();
  return {
    ...actual,
    invalidateSessionPlansForPairings:
      mocks.invalidateSessionPlansForPairings,
  };
});

import {
  applyUndo,
  executeUndoAudit,
  isUndoSerializationOrDeadlockError,
  undoSchema,
} from "./log";
import { resolveUndoAuditProfileLockIds } from "~/server/api/routers/approval";

interface FixtureOptions {
  imported?: Array<{ entity: string; recordId: string }>;
  consolidations?: Record<string, string>;
  tuteeOwners?: Record<string, string[]>;
  tutorOwners?: Record<string, string[]>;
  surveysByTutee?: Record<string, { id: string; email: string }>;
  newerAuditExists?: boolean;
  grantTutorIds?: string[];
  card?: {
    id: string;
    tuteeId: string;
    reviewStatus: "PENDING" | "VALID" | "INVALID";
    reviewNote: string | null;
    reviewedById: string | null;
    reviewedAt: Date | null;
    updatedAt: Date;
  };
  upheldAppeal?: boolean;
  application?: {
    id: string;
    type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
    status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
    email: string;
    promotedTutorId: string | null;
    invalidatedAt: Date | null;
    updatedAt: Date;
  };
  tutee?: {
    id: string;
    status: "PENDING" | "ACTIVE" | "INACTIVE";
    updatedAt: Date;
  };
  validCards?: Array<{ color: "YELLOW" | "RED"; count: number }>;
  activePairings?: Array<{ pairingId: string }>;
  supersededPairingIds?: string[];
  courseGroupExists?: boolean;
  subjectLevelExists?: boolean;
  existingUserIds?: string[];
  actor?: {
    id: string;
    role: string;
    suspendedAt?: Date | null;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | null;
  } | null;
  auditEntry?: {
    id: string;
    undone: boolean;
    undoneAt: Date | null;
    undoData: unknown;
    createdAt: Date;
  } | null;
  concurrentlyUndoneBeforeLock?: boolean;
}

function createFixture(opts: FixtureOptions = {}) {
  const lockLog: string[] = [];
  const createdSubjects: unknown[] = [];
  const createdAnnouncements: unknown[] = [];
  const updatedCards: unknown[] = [];
  const updatedApplications: unknown[] = [];
  const updatedTutees: unknown[] = [];
  const deletedPairingTutees: unknown[] = [];
  const createdAudits: unknown[] = [];
  let auditReads = 0;

  const imported = opts.imported ?? [];
  const consolidations = opts.consolidations ?? {};
  const tuteeOwners = opts.tuteeOwners ?? {};
  const tutorOwners = opts.tutorOwners ?? {};
  const existingUsers = new Set(opts.existingUserIds ?? ["author-1", "ack-1"]);

  const tx = {
    $executeRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          lockLog.push(`lock:${String(values[0])}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          lockLog.push("namespace-guard");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          lockLog.push(`user-for-update:${String(values[0])}`);
        } else if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          lockLog.push(`user-for-share:${String(values[0])}`);
        }
        return [{ id: values[0] }];
      },
    ),
    term: {
      findFirst: vi.fn(async () => null),
    },
    pairing: {
      findMany: vi.fn(async () => []),
    },
    importedRecordProvenance: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { OR: Array<{ entity: string; recordId: string }> };
        }) => {
          const match = where.OR.find((candidate) =>
            imported.some(
              (item) =>
                item.entity === candidate.entity &&
                item.recordId === candidate.recordId,
            ),
          );
          return match ? { entity: match.entity } : null;
        },
      ),
    },
    courseGroup: {
      findUnique: vi.fn(async () =>
        opts.courseGroupExists === false ? null : { id: "group-1" },
      ),
    },
    subjectLevel: {
      findUnique: vi.fn(async () =>
        opts.subjectLevelExists === false ? null : { id: "level-1" },
      ),
    },
    subject: {
      create: vi.fn(async ({ data }: { data: unknown }) => {
        createdSubjects.push(data);
        return data;
      }),
    },
    announcement: {
      create: vi.fn(async ({ data }: { data: unknown }) => {
        createdAnnouncements.push(data);
        return data;
      }),
    },
    participantConsolidation: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { kind_sourceId: { kind: string; sourceId: string } };
        }) => {
          const targetId = consolidations[where.kind_sourceId.sourceId];
          return targetId ? { active: true, targetId } : null;
        },
      ),
      findMany: vi.fn(async () =>
        Object.entries(consolidations).map(([sourceId, targetId]) => ({
          sourceId,
          targetId,
        })),
      ),
    },
    user: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; email?: string; tutorId?: string; studentId?: string };
        }) => {
          if (where.id) {
            if (opts.actor !== undefined) {
              if (opts.actor?.id !== where.id) return null;
              return {
                role: opts.actor.role,
                suspendedAt: opts.actor.suspendedAt ?? null,
                mergedIntoId: opts.actor.mergedIntoId ?? null,
                recoveryVoidedAt: opts.actor.recoveryVoidedAt ?? null,
              };
            }
            return {
              role: "HEAD",
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            };
          }
          if (where.studentId) {
            const owner = tuteeOwners[where.studentId]?.[0];
            return owner ? { id: owner } : null;
          }
          if (where.tutorId) {
            const owner = tutorOwners[where.tutorId]?.[0];
            return owner ? { id: owner } : null;
          }
          if (where.email === "applicant@example.test") {
            return { id: "user-a" };
          }
          return null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            id?: { in: string[] };
            studentId?: string | { in: string[] };
            tutorId?: string | { in: string[] };
            OR?: unknown[];
          };
        }) => {
          if (where?.id?.in) {
            return where.id.in
              .filter((id) => existingUsers.has(id))
              .map((id) => ({ id }));
          }
          if (typeof where?.studentId === "string") {
            return (tuteeOwners[where.studentId] ?? []).map((id) => ({ id }));
          }
          if (where?.studentId && typeof where.studentId === "object") {
            return where.studentId.in.flatMap((sid) =>
              (tuteeOwners[sid] ?? []).map((id) => ({ id })),
            );
          }
          if (typeof where?.tutorId === "string") {
            return (tutorOwners[where.tutorId] ?? []).map((id) => ({ id }));
          }
          if (where?.tutorId && typeof where.tutorId === "object") {
            return where.tutorId.in.flatMap((tid) =>
              (tutorOwners[tid] ?? []).map((id) => ({ id })),
            );
          }
          if (where?.OR) {
            return [{ id: "user-b" }, { id: "user-a" }];
          }
          return [];
        },
      ),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    studentSurvey: {
      findUnique: vi.fn(
        async ({ where }: { where: { tuteeId?: string } }) =>
          (where.tuteeId ? opts.surveysByTutee?.[where.tuteeId] : null) ?? null,
      ),
    },
    studentAppeal: {
      findFirst: vi.fn(async () =>
        opts.upheldAppeal ? { id: "appeal-upheld" } : null,
      ),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async () => opts.card ?? null),
      findUniqueOrThrow: vi.fn(async () => {
        if (!opts.card) throw new Error("Card missing");
        return opts.card;
      }),
      updateMany: vi.fn(async (args: unknown) => {
        updatedCards.push(args);
        return { count: 1 };
      }),
      groupBy: vi.fn(async () =>
        (opts.validCards ?? []).map((row) => ({
          color: row.color,
          _count: { _all: row.count },
        })),
      ),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; email?: string } }) =>
        where.id ? { id: where.id } : null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        personId: null,
        historyIdentityRevision: 0,
      })),
    },
    registrationCode: {
      findMany: vi.fn(async () =>
        (opts.grantTutorIds ?? []).map((tutorId) => ({ tutorId })),
      ),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => opts.application ?? null),
      findUniqueOrThrow: vi.fn(async () => {
        if (!opts.application) throw new Error("Application missing");
        return opts.application;
      }),
      updateMany: vi.fn(async (args: unknown) => {
        updatedApplications.push(args);
        return { count: 1 };
      }),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        personId: null,
        historyIdentityRevision: 0,
      })),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        status: "ACTIVE" as const,
        updatedAt: new Date("2026-10-09T00:00:00.000Z"),
        personId: null,
        historyIdentityRevision: 0,
        ...(opts.tutee?.id === where.id ? opts.tutee : {}),
      })),
      updateMany: vi.fn(async (args: unknown) => {
        updatedTutees.push(args);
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
          where?: { pairing?: { id?: { notIn?: string[] } } };
        }) => {
          const excluded = new Set(args?.where?.pairing?.id?.notIn ?? []);
          return (opts.activePairings ?? []).filter(
            (row) => !excluded.has(row.pairingId),
          );
        },
      ),
      deleteMany: vi.fn(async (args: unknown) => {
        deletedPairingTutees.push(args);
        return { count: (opts.activePairings ?? []).length };
      }),
    },
    auditLog: {
      findFirst: vi.fn(async () =>
        opts.newerAuditExists ? { id: "audit-newer" } : null,
      ),
      findUnique: vi.fn(async () => {
        auditReads++;
        if (!opts.auditEntry) return null;
        if (opts.concurrentlyUndoneBeforeLock && auditReads >= 2) {
          return {
            ...opts.auditEntry,
            undone: true,
            undoneAt: new Date("2026-10-10T00:00:00.000Z"),
          };
        }
        return opts.auditEntry;
      }),
      findUniqueOrThrow: vi.fn(async () => ({
        id: opts.auditEntry?.id ?? "audit-1",
        createdAt: opts.auditEntry?.createdAt ?? new Date("2026-10-09T00:00:00.000Z"),
        userId: "head",
        userName: "Head",
        kind: "ACTION",
        operation: "admin.reviewCard",
        entity: "DisciplinaryCard",
        entityId: "card-1",
        action: "Reviewed card",
        approvalId: null,
        undone: true,
        undoneAt: new Date("2026-10-10T00:00:00.000Z"),
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async ({ data }: { data: unknown }) => {
        createdAudits.push(data);
        return { id: "reversal-1", ...(data as object) };
      }),
    },
  };

  const db = {
    ...tx,
    $transaction: vi.fn(
      async (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    ),
  } as unknown as PrismaClient;

  return {
    tx,
    db,
    lockLog,
    createdSubjects,
    createdAnnouncements,
    updatedCards,
    updatedApplications,
    updatedTutees,
    deletedPairingTutees,
    createdAudits,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("applyUndo & executeUndoAudit invariants (#1166)", () => {
  it("preserves baseName and groupId on subject.restore and enforces provenance and parent existence", async () => {
    const payload = {
      kind: "subject.restore" as const,
      payload: {
        id: "subj-1",
        name: "AP Calculus BC",
        baseName: "Calculus BC",
        groupId: "group-1",
        levelId: "level-1",
        active: true,
      },
    };
    expect(undoSchema.parse(payload)).toEqual(payload);

    const ok = createFixture();
    await expect(applyUndo(payload, ok.db)).resolves.toBe(true);
    expect(ok.lockLog).toEqual([
      "lock:identity:username-namespace",
      "namespace-guard",
      "lock:course-catalogue",
    ]);
    expect(ok.createdSubjects).toEqual([
      {
        id: "subj-1",
        name: "AP Calculus BC",
        baseName: "Calculus BC",
        groupId: "group-1",
        levelId: "level-1",
        active: true,
      },
    ]);

    const imported = createFixture({
      imported: [{ entity: "Subject", recordId: "subj-1" }],
    });
    await expect(applyUndo(payload, imported.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(imported.createdSubjects).toHaveLength(0);

    const missingGroup = createFixture({ courseGroupExists: false });
    await expect(applyUndo(payload, missingGroup.db)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(missingGroup.createdSubjects).toHaveLength(0);
  });

  it("enforces provenance and filters deleted users on announcement.restore", async () => {
    const payload = {
      kind: "announcement.restore" as const,
      payload: {
        id: "ann-1",
        title: "Notice",
        body: "Body",
        pinned: false,
        active: true,
        createdById: "deleted-author",
        audienceRestricted: false,
        recipientTutorIds: [],
        acks: [
          { userId: "ack-1", ackedAt: "2026-10-09T00:00:00.000Z" },
          { userId: "deleted-ack", ackedAt: "2026-10-09T00:00:00.000Z" },
        ],
      },
    };
    const imported = createFixture({
      imported: [{ entity: "Announcement", recordId: "ann-1" }],
    });
    await expect(applyUndo(payload, imported.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const ok = createFixture({ existingUserIds: ["ack-1"] });
    await expect(applyUndo(payload, ok.db)).resolves.toBe(true);
    expect(ok.lockLog).toEqual([
      "lock:identity:username-namespace",
      "namespace-guard",
      "lock:announcement:ann-1",
    ]);
    expect(ok.createdAnnouncements[0]).toMatchObject({
      id: "ann-1",
      createdById: null,
      acks: { create: [{ userId: "ack-1", ackedAt: new Date("2026-10-09T00:00:00.000Z") }] },
    });
  });

  it("card.review fails closed on incomplete prelockedProfileIds, imported provenance, upheld appeals, and stale timestamps", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const baseCard = {
      id: "card-1",
      tuteeId: "tutee-1",
      reviewStatus: "VALID" as const,
      reviewNote: "Reviewed",
      reviewedById: "admin-1",
      reviewedAt: t0,
      updatedAt: t0,
    };
    const undo = {
      kind: "card.review" as const,
      payload: {
        id: "card-1",
        reviewStatus: "PENDING" as const,
        reviewNote: null,
        reviewedAt: null,
        reviewedById: null,
        expectedUpdatedAt: t0.toISOString(),
      },
    };

    // Missing prelocked owner ID fails closed.
    const incompletePrelock = createFixture({
      card: baseCard,
      tuteeOwners: { "tutee-1": ["owner-2", "owner-1"] },
    });
    await expect(
      applyUndo(undo, incompletePrelock.db, {
        prelockedProfiles: true,
        prelockedProfileIds: ["owner-1"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(incompletePrelock.updatedCards).toHaveLength(0);

    // Imported card provenance rejected.
    const importedCard = createFixture({
      card: baseCard,
      imported: [{ entity: "DisciplinaryCard", recordId: "card-1" }],
    });
    await expect(applyUndo(undo, importedCard.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(importedCard.updatedCards).toHaveLength(0);

    // Upheld appeal invalidation cannot be overwritten even without expectedUpdatedAt.
    const upheldAppeal = createFixture({
      card: baseCard,
      upheldAppeal: true,
    });
    await expect(
      applyUndo(
        {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
          },
        },
        upheldAppeal.db,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(upheldAppeal.updatedCards).toHaveLength(0);

    // Legacy undo without expectedUpdatedAt rejected when card changed after auditCreatedAt.
    const staleLegacy = createFixture({
      card: { ...baseCard, updatedAt: new Date("2026-10-10T00:00:00.000Z") },
    });
    await expect(
      applyUndo(
        {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
          },
        },
        staleLegacy.db,
        { auditCreatedAt: new Date("2026-10-09T12:00:00.000Z") },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(staleLegacy.updatedCards).toHaveLength(0);
  });

  it("application.status rejects qualification applications and imported provenance before mutating and locks canonically", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const undo = {
      kind: "application.status" as const,
      payload: {
        id: "app-1",
        status: "PENDING" as const,
        expectedUpdatedAt: t0.toISOString(),
      },
    };

    for (const type of ["ADDITIONAL_SUBJECT", "HIGHER_LEVEL"] as const) {
      const qual = createFixture({
        application: {
          id: "app-1",
          type,
          status: "ACCEPTED",
          email: "applicant@example.test",
          promotedTutorId: null,
          invalidatedAt: null,
          updatedAt: t0,
        },
      });
      await expect(applyUndo(undo, qual.db)).rejects.toMatchObject({
        code: "PRECONDITION_FAILED",
      });
      expect(qual.updatedApplications).toHaveLength(0);
      expect(mocks.reconcileApplicationPrelocked).not.toHaveBeenCalled();
    }

    const imported = createFixture({
      imported: [{ entity: "TutorApplication", recordId: "app-1" }],
      application: {
        id: "app-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "applicant@example.test",
        promotedTutorId: null,
        invalidatedAt: null,
        updatedAt: t0,
      },
    });
    await expect(applyUndo(undo, imported.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(imported.updatedApplications).toHaveLength(0);

    // Incomplete prelockedProfileIds fails closed.
    const incompletePrelock = createFixture({
      application: {
        id: "app-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "applicant@example.test",
        promotedTutorId: null,
        invalidatedAt: null,
        updatedAt: t0,
      },
    });
    await expect(
      applyUndo(undo, incompletePrelock.db, {
        prelockedProfiles: true,
        prelockedProfileIds: ["user-a"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Valid initial application locks in exact canonical order.
    const valid = createFixture({
      application: {
        id: "app-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "applicant@example.test",
        promotedTutorId: null,
        invalidatedAt: null,
        updatedAt: t0,
      },
    });
    await expect(applyUndo(undo, valid.db)).resolves.toBe(true);
    expect(valid.lockLog).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "namespace-guard",
      "lock:account-profile:user-a",
      "lock:account-profile:user-b",
      "user-for-update:user-a",
      "user-for-update:user-b",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:interview:app-1",
      "lock:application:app-1",
    ]);
    expect(mocks.reconcileApplicationPrelocked).toHaveBeenCalledWith(
      valid.tx,
      "app-1",
      ["user-a", "user-b"],
    );
  });

  it("tutee.status enforces profile lock order, consolidation, source restrictions, provenance, removal threshold, and pairing release", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const reactivate = {
      kind: "tutee.status" as const,
      payload: {
        id: "tutee-1",
        status: "ACTIVE" as const,
        expectedUpdatedAt: t0.toISOString(),
      },
    };

    // Consolidated/superseded tutee source cannot be reactivated.
    const consolidated = createFixture({
      tutee: { id: "tutee-1", status: "INACTIVE", updatedAt: t0 },
      consolidations: { "tutee-1": "tutee-target" },
    });
    await expect(applyUndo(reactivate, consolidated.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(consolidated.updatedTutees).toHaveLength(0);

    // Imported tutee provenance rejected.
    const imported = createFixture({
      tutee: { id: "tutee-1", status: "INACTIVE", updatedAt: t0 },
      imported: [{ entity: "Tutee", recordId: "tutee-1" }],
    });
    await expect(applyUndo(reactivate, imported.db)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    // Source participation restriction blocks reactivation.
    const restricted = createFixture({
      tutee: { id: "tutee-1", status: "INACTIVE", updatedAt: t0 },
    });
    mocks.requireParticipantSourceParticipation.mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN", message: "Suspended source" }),
    );
    await expect(applyUndo(reactivate, restricted.db)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(restricted.updatedTutees).toHaveLength(0);

    // Tutee at disciplinary removal threshold (2 effective reds) cannot be reactivated.
    const threshold = createFixture({
      tutee: { id: "tutee-1", status: "INACTIVE", updatedAt: t0 },
      validCards: [{ color: "RED", count: 2 }],
    });
    await expect(applyUndo(reactivate, threshold.db)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(threshold.updatedTutees).toHaveLength(0);

    // Transitioning to INACTIVE prelocks profiles in canonical order and releases disbanded pairings.
    const inactivate = {
      kind: "tutee.status" as const,
      payload: {
        id: "tutee-1",
        status: "INACTIVE" as const,
        expectedUpdatedAt: t0.toISOString(),
      },
    };
    const active = createFixture({
      tutee: { id: "tutee-1", status: "ACTIVE", updatedAt: t0 },
      tuteeOwners: { "tutee-1": ["user-2", "user-1"] },
      activePairings: [
        { pairingId: "p-1" },
        { pairingId: "p-2" },
        { pairingId: "p-superseded" },
      ],
      supersededPairingIds: ["p-superseded"],
    });
    await expect(applyUndo(inactivate, active.db)).resolves.toBe(true);
    expect(active.lockLog).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "namespace-guard",
      "lock:account-profile:user-1",
      "lock:account-profile:user-2",
      "user-for-update:user-1",
      "user-for-update:user-2",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:tutee:tutee-1",
      "lock:tutee:tutee-1",
    ]);
    // Only non-superseded active pairings are detached and released (#1325).
    expect(active.deletedPairingTutees).toEqual([
      {
        where: {
          tuteeId: "tutee-1",
          pairingId: { in: ["p-1", "p-2"] },
        },
      },
    ]);
    expect(mocks.releaseDisbandedPairingReservations).toHaveBeenCalledWith(
      active.tx,
      ["p-1", "p-2"],
    );
    expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
      active.tx,
      ["p-1", "p-2"],
      expect.any(Date),
      { prelockedUsers: true },
    );

    // When only superseded active-term pairings exist, neither deleteMany nor reservation release runs (#1325).
    mocks.releaseDisbandedPairingReservations.mockClear();
    mocks.invalidateSessionPlansForPairings.mockClear();
    const supersededOnly = createFixture({
      tutee: { id: "tutee-1", status: "ACTIVE", updatedAt: t0 },
      tuteeOwners: { "tutee-1": ["user-1"] },
      activePairings: [{ pairingId: "p-superseded" }],
      supersededPairingIds: ["p-superseded"],
    });
    await expect(applyUndo(inactivate, supersededOnly.db)).resolves.toBe(true);
    expect(mocks.invalidateSessionPlansForPairings).not.toHaveBeenCalled();
    expect(supersededOnly.deletedPairingTutees).toHaveLength(0);
    expect(mocks.releaseDisbandedPairingReservations).not.toHaveBeenCalled();
  });

  it("executeUndoAudit acquires canonical fences BEFORE audit:<id>, re-checks undoneAt inside lock, and preserves TRPC/serialization/deadlock errors", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const actor = { id: "head-1", name: "Head", role: "HEAD" };
    const cardUndo = {
      kind: "card.review" as const,
      payload: {
        id: "card-1",
        reviewStatus: "PENDING" as const,
        reviewNote: null,
        reviewedAt: null,
        reviewedById: null,
        expectedUpdatedAt: t0.toISOString(),
      },
    };

    // Canonical lock ordering: audit:<id> is strictly AFTER program:period, username-namespace, profiles, and domain locks.
    const f = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-1",
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        updatedAt: t0,
      },
      tuteeOwners: { "tutee-1": ["owner-1"] },
      auditEntry: {
        id: "audit-1",
        undone: false,
        undoneAt: null,
        undoData: cardUndo,
        createdAt: t0,
      },
    });
    await executeUndoAudit(f.db, "audit-1", actor);
    expect(f.lockLog.indexOf("lock:program:period")).toBeLessThan(
      f.lockLog.indexOf("lock:audit:audit-1"),
    );
    expect(f.lockLog.indexOf("lock:account-profile:owner-1")).toBeLessThan(
      f.lockLog.indexOf("lock:audit:audit-1"),
    );
    expect(f.lockLog.indexOf("lock:tutee:tutee-1")).toBeLessThan(
      f.lockLog.indexOf("lock:audit:audit-1"),
    );

    // Concurrent undo detected inside audit:<id> lock returns CONFLICT (not masked as BAD_REQUEST).
    const raced = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-1",
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        updatedAt: t0,
      },
      auditEntry: {
        id: "audit-1",
        undone: false,
        undoneAt: null,
        undoData: cardUndo,
        createdAt: t0,
      },
      concurrentlyUndoneBeforeLock: true,
    });
    await expect(
      executeUndoAudit(raced.db, "audit-1", actor),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(raced.updatedCards).toHaveLength(0);

    // Serialization/deadlock errors propagate without being masked as BAD_REQUEST.
    for (const dbError of [
      Object.assign(new Error("serialization"), { code: "P2034" }),
      Object.assign(new Error("serialization"), { code: "40001" }),
      Object.assign(new Error("deadlock"), {
        cause: { originalCode: "40P01" },
      }),
      new UsernameSnapshotConflict(new Error("snapshot")),
    ]) {
      expect(isUndoSerializationOrDeadlockError(dbError)).toBe(true);
      const errFixture = createFixture({
        card: {
          id: "card-1",
          tuteeId: "tutee-1",
          reviewStatus: "VALID",
          reviewNote: null,
          reviewedById: null,
          reviewedAt: null,
          updatedAt: t0,
        },
        auditEntry: {
          id: "audit-1",
          undone: false,
          undoneAt: null,
          undoData: cardUndo,
          createdAt: t0,
        },
      });
      errFixture.tx.disciplinaryCard.updateMany.mockRejectedValueOnce(dbError);
      await expect(
        executeUndoAudit(errFixture.db, "audit-1", actor),
      ).rejects.toBe(dbError);
    }

    // Domain TRPCErrors (e.g. PRECONDITION_FAILED, FORBIDDEN) propagate verbatim.
    const qualFixture = createFixture({
      application: {
        id: "app-1",
        type: "ADDITIONAL_SUBJECT",
        status: "ACCEPTED",
        email: "applicant@example.test",
        promotedTutorId: null,
        invalidatedAt: null,
        updatedAt: t0,
      },
      auditEntry: {
        id: "audit-qual",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "application.status",
          payload: { id: "app-1", status: "PENDING" },
        },
        createdAt: t0,
      },
    });
    await expect(
      executeUndoAudit(qualFixture.db, "audit-qual", actor),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("handles real-PostgreSQL transaction_timestamp() skew on legacy undos while rejecting newer AuditLog entries (#1166)", async () => {
    const txStart = new Date("2026-10-09T12:00:00.000Z");
    const prismaUpdatedAt = new Date("2026-10-09T12:00:00.085Z"); // +85ms inside same tx
    const legacyCardUndo = {
      kind: "card.review" as const,
      payload: {
        id: "card-1",
        reviewStatus: "PENDING" as const,
        reviewNote: null,
      },
    };

    // Same-transaction skew (85ms) without a newer AuditLog succeeds.
    const sameTx = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-1",
        reviewStatus: "VALID",
        reviewNote: "Reviewed",
        reviewedById: "admin-1",
        reviewedAt: prismaUpdatedAt,
        updatedAt: prismaUpdatedAt,
      },
      auditEntry: {
        id: "audit-legacy-1",
        undone: false,
        undoneAt: null,
        undoData: legacyCardUndo,
        createdAt: txStart,
      },
    });
    await expect(
      executeUndoAudit(sameTx.db, "audit-legacy-1", {
        id: "head-1",
        name: "Head",
        role: "HEAD",
      }),
    ).resolves.toMatchObject({ id: "audit-legacy-1", undone: true });

    // A subsequent AuditLog entry on the same card (even 1ms later) is rejected with CONFLICT.
    const subsequentReview = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-1",
        reviewStatus: "VALID",
        reviewNote: "Reviewed again",
        reviewedById: "admin-2",
        reviewedAt: prismaUpdatedAt,
        updatedAt: prismaUpdatedAt,
      },
      newerAuditExists: true,
      auditEntry: {
        id: "audit-legacy-1",
        undone: false,
        undoneAt: null,
        undoData: legacyCardUndo,
        createdAt: txStart,
      },
    });
    await expect(
      executeUndoAudit(subsequentReview.db, "audit-legacy-1", {
        id: "head-1",
        name: "Head",
        role: "HEAD",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(subsequentReview.updatedCards).toHaveLength(0);
  });

  it("locks student-survey:* in sorted email order before any tutee:* lock on consolidated multi-tutee undo, and syncs resolveUndoAuditProfileLockIds (#1166)", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    // tutee-a (legacy, no survey) consolidated into tutee-b (has survey b@example.test)
    const mixed = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-a",
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        updatedAt: t0,
      },
      consolidations: { "tutee-a": "tutee-b" },
      surveysByTutee: {
        "tutee-b": { id: "survey-b", email: "b@example.test" },
      },
    });
    await expect(
      applyUndo(
        {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        mixed.db,
      ),
    ).resolves.toBe(true);
    expect(mixed.lockLog.indexOf("lock:student-survey:b@example.test")).toBeLessThan(
      mixed.lockLog.indexOf("lock:tutee:tutee-a"),
    );
    expect(mixed.lockLog.indexOf("lock:tutee:tutee-a")).toBeLessThan(
      mixed.lockLog.indexOf("lock:tutee:tutee-b"),
    );

    // Two surveys with reversed emails: a@example.test must lock before z@example.test,
    // and both before tutee-a / tutee-b.
    const twoSurveys = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-a",
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        updatedAt: t0,
      },
      consolidations: { "tutee-a": "tutee-b" },
      surveysByTutee: {
        "tutee-a": { id: "survey-z", email: "z@example.test" },
        "tutee-b": { id: "survey-a", email: "a@example.test" },
      },
    });
    await expect(
      applyUndo(
        {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        twoSurveys.db,
      ),
    ).resolves.toBe(true);
    expect(twoSurveys.lockLog.indexOf("lock:student-survey:a@example.test")).toBeLessThan(
      twoSurveys.lockLog.indexOf("lock:student-survey:z@example.test"),
    );
    expect(twoSurveys.lockLog.indexOf("lock:student-survey:z@example.test")).toBeLessThan(
      twoSurveys.lockLog.indexOf("lock:tutee:tutee-a"),
    );

    // resolveUndoAuditProfileLockIds covers tutee.status (including consolidated target)
    // and application.status (including promotedTutorId & registrationCode grant tutor owners).
    const tuteeLockFixture = createFixture({
      consolidations: { "tutee-a": "tutee-b" },
      tuteeOwners: {
        "tutee-a": ["owner-z"],
        "tutee-b": ["owner-a"],
      },
      auditEntry: {
        id: "audit-tutee",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "tutee.status",
          payload: { id: "tutee-a", status: "ACTIVE" },
        },
        createdAt: t0,
      },
    });
    await expect(
      resolveUndoAuditProfileLockIds(tuteeLockFixture.tx as never, "audit-tutee"),
    ).resolves.toEqual(["owner-a", "owner-z"]);

    const appLockFixture = createFixture({
      application: {
        id: "app-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "applicant@example.test",
        promotedTutorId: "tutor-promoted",
        invalidatedAt: null,
        updatedAt: t0,
      },
      grantTutorIds: ["tutor-grant"],
      tutorOwners: {
        "tutor-promoted": ["owner-promoted"],
        "tutor-grant": ["owner-grant"],
      },
      auditEntry: {
        id: "audit-app",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "application.status",
          payload: { id: "app-1", status: "PENDING" },
        },
        createdAt: t0,
      },
    });
    await expect(
      resolveUndoAuditProfileLockIds(appLockFixture.tx as never, "audit-app"),
    ).resolves.toEqual(["owner-grant", "owner-promoted", "user-a", "user-b"]);
  });

  it("locks username-namespace + User FOR SHARE/UPDATE in canonical order and rejects revoked actors across all 5 undo branches (#1372)", async () => {
    const t0 = new Date("2026-10-09T00:00:00.000Z");
    const actor = { id: "actor-1", name: "Admin", role: "ADMIN" };
    const revocations = [
      { label: "demoted", override: { role: "COORDINATOR" } },
      { label: "suspended", override: { role: "ADMIN", suspendedAt: t0 } },
      { label: "merged", override: { role: "HEAD", mergedIntoId: "survivor-1" } },
      { label: "recovery-voided", override: { role: "HEAD", recoveryVoidedAt: t0 } },
    ] as const;

    const branchCases = [
      {
        kind: "subject.restore",
        undoData: {
          kind: "subject.restore" as const,
          payload: {
            id: "subj-1",
            name: "Calculus",
            baseName: "Calculus",
            groupId: "group-1",
            levelId: "level-1",
            active: true,
          },
        },
        extraOpts: {},
      },
      {
        kind: "announcement.restore",
        undoData: {
          kind: "announcement.restore" as const,
          payload: {
            id: "ann-1",
            title: "Notice",
            body: "Body",
            pinned: false,
            active: true,
            createdById: null,
            audienceRestricted: false,
            recipientTutorIds: [],
            acks: [],
          },
        },
        extraOpts: {},
      },
      {
        kind: "card.review",
        undoData: {
          kind: "card.review" as const,
          payload: {
            id: "card-1",
            reviewStatus: "PENDING" as const,
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        extraOpts: {
          card: {
            id: "card-1",
            tuteeId: "tutee-1",
            reviewStatus: "VALID" as const,
            reviewNote: null,
            reviewedById: null,
            reviewedAt: null,
            updatedAt: t0,
          },
          tuteeOwners: { "tutee-1": ["owner-z"] },
        },
      },
      {
        kind: "application.status",
        undoData: {
          kind: "application.status" as const,
          payload: {
            id: "app-1",
            status: "PENDING" as const,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        extraOpts: {
          application: {
            id: "app-1",
            type: "INITIAL" as const,
            status: "ACCEPTED" as const,
            email: "applicant@example.test",
            promotedTutorId: "tutor-promoted",
            invalidatedAt: null,
            updatedAt: t0,
          },
          tutorOwners: { "tutor-promoted": ["owner-promoted"] },
        },
      },
      {
        kind: "tutee.status",
        undoData: {
          kind: "tutee.status" as const,
          payload: {
            id: "tutee-1",
            status: "INACTIVE" as const,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        extraOpts: {
          tutee: { id: "tutee-1", status: "ACTIVE" as const, updatedAt: t0 },
          tuteeOwners: { "tutee-1": ["owner-z"] },
        },
      },
    ];

    for (const branch of branchCases) {
      for (const rev of revocations) {
        const f = createFixture({
          ...branch.extraOpts,
          actor: { id: actor.id, ...rev.override },
          auditEntry: {
            id: "audit-rev",
            undone: false,
            undoneAt: null,
            undoData: branch.undoData,
            createdAt: t0,
          },
        });
        await expect(
          executeUndoAudit(f.db, "audit-rev", actor),
          `${branch.kind} (${rev.label})`,
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(f.lockLog).toContain("lock:identity:username-namespace");
        expect(f.lockLog).toContain(`user-for-share:${actor.id}`);
        expect(f.lockLog).not.toContain("lock:audit:audit-rev");
        expect(f.createdSubjects).toHaveLength(0);
        expect(f.createdAnnouncements).toHaveLength(0);
        expect(f.updatedCards).toHaveLength(0);
        expect(f.updatedApplications).toHaveLength(0);
        expect(f.updatedTutees).toHaveLength(0);
        expect(f.tx.auditLog.updateMany).not.toHaveBeenCalled();
      }
    }

    // Overlapping actor === owner: must lock FOR UPDATE once with ZERO FOR SHARE (no self-upgrade).
    const overlap = createFixture({
      card: {
        id: "card-1",
        tuteeId: "tutee-1",
        reviewStatus: "VALID",
        reviewNote: null,
        reviewedById: null,
        reviewedAt: null,
        updatedAt: t0,
      },
      tuteeOwners: { "tutee-1": ["actor-1", "owner-z"] },
      actor: { id: "actor-1", role: "HEAD" },
      auditEntry: {
        id: "audit-overlap",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "card.review",
          payload: {
            id: "card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            expectedUpdatedAt: t0.toISOString(),
          },
        },
        createdAt: t0,
      },
    });
    await executeUndoAudit(overlap.db, "audit-overlap", actor);
    expect(overlap.lockLog).not.toContain("user-for-share:actor-1");
    expect(overlap.lockLog.indexOf("lock:account-profile:actor-1")).toBeLessThan(
      overlap.lockLog.indexOf("lock:account-profile:owner-z"),
    );
    expect(overlap.lockLog.indexOf("lock:account-profile:owner-z")).toBeLessThan(
      overlap.lockLog.indexOf("user-for-update:actor-1"),
    );
    expect(overlap.lockLog.indexOf("user-for-update:actor-1")).toBeLessThan(
      overlap.lockLog.indexOf("user-for-update:owner-z"),
    );

    // Missing card on card.review must still lock + verify actor before NOT_FOUND (no existence oracle).
    const missingCardRevoked = createFixture({
      actor: { id: "actor-1", role: "COORDINATOR" },
      auditEntry: {
        id: "audit-missing-card",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "card.review",
          payload: {
            id: "missing-card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
          },
        },
        createdAt: t0,
      },
    });
    await expect(
      executeUndoAudit(missingCardRevoked.db, "audit-missing-card", actor),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(missingCardRevoked.lockLog).toContain("user-for-share:actor-1");

    const missingCardActive = createFixture({
      actor: { id: "actor-1", role: "HEAD" },
      auditEntry: {
        id: "audit-missing-card-active",
        undone: false,
        undoneAt: null,
        undoData: {
          kind: "card.review",
          payload: {
            id: "missing-card-1",
            reviewStatus: "PENDING",
            reviewNote: null,
          },
        },
        createdAt: t0,
      },
    });
    await expect(
      executeUndoAudit(missingCardActive.db, "audit-missing-card-active", actor),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Live verified role (HEAD) is logged in the reversal AuditLog instead of stale pre-lock role (ADMIN).
    const reversal = overlap.createdAudits[0] as
      | { details?: { actorRole?: string } }
      | undefined;
    expect(reversal?.details?.actorRole).toBe("HEAD");
  });
});
