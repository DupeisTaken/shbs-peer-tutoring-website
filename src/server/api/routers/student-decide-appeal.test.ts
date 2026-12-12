import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

const {
  withAutomaticRecoveryCheckpointMock,
  syncPunishmentRemovalMock,
  notifyUsersMock,
} = vi.hoisted(() => ({
  withAutomaticRecoveryCheckpointMock: vi.fn(
    async (
      _tx: unknown,
      _target: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
  syncPunishmentRemovalMock: vi.fn(async () => ({ removed: false })),
  notifyUsersMock: vi.fn(async () => undefined),
}));

vi.mock("~/server/recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: withAutomaticRecoveryCheckpointMock,
}));

vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: syncPunishmentRemovalMock,
}));

vi.mock("~/server/notifications/create", () => ({
  notifyAdmins: vi.fn(async () => undefined),
  notifyUsers: notifyUsersMock,
}));

import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { studentRouter } from "./student";

const createStudentCaller = createCallerFactory(
  createTRPCRouter({ student: studentRouter }),
);

const HEAD_SESSION: Session = {
  user: { id: "head-1", name: "Head Admin", email: "head@example.test" },
  role: "HEAD",
  tutorId: null,
  historyAccessRevision: 0,
  expires: "2099-01-01",
};

const HEAD_ACCOUNT = {
  id: "head-1",
  name: "Head Admin",
  username: "head",
  email: "head@example.test",
  role: "HEAD" as const,
  tutorId: null,
  tuteeId: null,
  crewStatus: "NONE" as const,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  mustChangePassword: false,
  historyAccessRevision: 0,
  tutorAccessRevoked: false,
  tuteeAccessRevoked: false,
  crewAccessRevoked: false,
  translatorAccess: false,
  observerAccess: false,
  canManageUsers: true,
  schoolDepartures: [],
  tutor: null,
  tutee: null,
};

function makeAppealHarness(options: {
  cardReviewStatus: "PENDING" | "VALID" | "INVALID";
  appealState?: "PENDING" | "UPHELD" | "REJECTED";
}) {
  const appealUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
  const priorReviewedAt = new Date("2026-10-11T08:00:00.000Z");

  const cardRow = {
    id: "card-1",
    tuteeId: "tutee-1",
    color: "RED" as const,
    source: "AUTO" as const,
    reason: "Unexcused absence",
    reviewStatus: options.cardReviewStatus,
    reviewNote:
      options.cardReviewStatus === "INVALID"
        ? "Previously invalidated by attendance correction"
        : null,
    reviewedAt: options.cardReviewStatus === "INVALID" ? priorReviewedAt : null,
    reviewedById: options.cardReviewStatus === "INVALID" ? "admin-prior" : null,
    createdAt: new Date("2026-10-08T01:00:00.000Z"),
    updatedAt: priorReviewedAt,
  };

  const appealRow = {
    id: "appeal-1",
    cardId: "card-1",
    studentId: "tutee-1",
    state: options.appealState ?? "PENDING",
    reason: "I had a medical note",
    decision: null as string | null,
    decidedById: null as string | null,
    createdAt: new Date("2026-10-09T01:00:00.000Z"),
    updatedAt: appealUpdatedAt,
  };

  const client = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ id: "head-1" }]),
    term: { findFirst: vi.fn(async () => ({ id: "term-1" })) },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
      })),
    },
    programFeature: {
      findUnique: vi.fn(async () => ({ key: "DISCIPLINE", enabled: true })),
      findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
    },
    participantConsolidation: { findUnique: vi.fn(async () => null) },
    studentProfileOwnership: { findUnique: vi.fn(async () => null) },
    historyRowOwnership: { findUnique: vi.fn(async () => null) },
    personCombineReceipt: { findMany: vi.fn(async () => []) },
    personPartitionReceipt: { findMany: vi.fn(async () => []) },
    personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
    personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
    studentSurvey: { findUnique: vi.fn(async () => null) },
    tutee: {
      findUnique: vi.fn(async () => ({ id: "tutee-1" })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "tutee-1",
        personId: "person-1",
        historyIdentityRevision: 0,
      })),
      findMany: vi.fn(async () => []),
    },
    person: {
      findUnique: vi.fn(async () => ({
        id: "person-1",
        users: [{ id: "student-user-1" }],
        tutors: [],
        tutees: [{ id: "tutee-1" }],
      })),
    },
    user: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; studentId?: string; tuteeId?: string };
        }) => {
          if (where.studentId === "tutee-1" || where.tuteeId === "tutee-1") {
            return { id: "student-user-1" };
          }
          return HEAD_ACCOUNT;
        },
      ),
      findMany: vi.fn(async () => []),
    },
    studentAppeal: {
      findUniqueOrThrow: vi.fn(async () => ({ ...appealRow })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    disciplinaryCard: {
      findUniqueOrThrow: vi.fn(async () => ({ ...cardRow })),
      update: vi.fn(async () => ({ ...cardRow })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    $transaction: vi.fn(
      async <T>(work: (tx: typeof client) => Promise<T>): Promise<T> =>
        work(client),
    ),
  };

  const caller = createStudentCaller({
    db: client as unknown as typeof database,
    headers: new Headers(),
    session: HEAD_SESSION,
  }).student;

  return { caller, client, appealUpdatedAt };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("#1107 student.decideAppeal guards against already-INVALID disciplinary cards", () => {
  it("rejects overturn:false on an already-INVALID card with CONFLICT and never mutates appeal/card or sends 'card stays active'", async () => {
    const { caller, client, appealUpdatedAt } = makeAppealHarness({
      cardReviewStatus: "INVALID",
    });

    await expect(
      caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Declining appeal",
        expectedUpdatedAt: appealUpdatedAt,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("already been invalidated") as string,
    });

    expect(client.studentAppeal.updateMany).not.toHaveBeenCalled();
    expect(client.disciplinaryCard.update).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpointMock).not.toHaveBeenCalled();
    expect(syncPunishmentRemovalMock).not.toHaveBeenCalled();
    expect(notifyUsersMock).not.toHaveBeenCalled();
  });

  it("closes overturn:true on an already-INVALID card as UPHELD without overwriting card invalidation evidence or triggering checkpoint/removal", async () => {
    const { caller, client, appealUpdatedAt } = makeAppealHarness({
      cardReviewStatus: "INVALID",
    });

    const res = await caller.decideAppeal({
      id: "appeal-1",
      overturn: true,
      reason: "Closing already-invalidated card appeal",
      expectedUpdatedAt: appealUpdatedAt,
    });

    expect(res).toEqual({ ok: true });
    expect(client.studentAppeal.updateMany).toHaveBeenCalledWith({
      where: {
        id: "appeal-1",
        state: "PENDING",
        updatedAt: appealUpdatedAt,
      },
      data: {
        state: "UPHELD",
        decision: "Closing already-invalidated card appeal",
        decidedById: "head-1",
      },
    });
    // Card row, checkpoint, and syncPunishmentRemoval MUST NOT be touched!
    expect(client.disciplinaryCard.update).not.toHaveBeenCalled();
    expect(withAutomaticRecoveryCheckpointMock).not.toHaveBeenCalled();
    expect(syncPunishmentRemovalMock).not.toHaveBeenCalled();

    expect(client.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "Appeal upheld (card already invalidated)",
          details: expect.objectContaining({
            cardAlreadyInvalid: true,
            overturn: true,
          }) as unknown,
        }) as unknown,
      }),
    );

    expect(notifyUsersMock).toHaveBeenCalledWith(
      ["student-user-1"],
      expect.objectContaining({
        context: expect.objectContaining({
          inAppDetail: expect.objectContaining({
            en: expect.stringContaining(
              "already invalidated and did not change",
            ) as string,
          }) as unknown,
        }) as unknown,
      }),
      expect.anything(),
    );
  });

  it("still invalidates a VALID card on overturn:true and declines normally on overturn:false", async () => {
    const uphold = makeAppealHarness({ cardReviewStatus: "VALID" });
    await expect(
      uphold.caller.decideAppeal({
        id: "appeal-1",
        overturn: true,
        reason: "Excused note verified",
        expectedUpdatedAt: uphold.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });
    expect(uphold.client.disciplinaryCard.update).toHaveBeenCalledOnce();
    expect(withAutomaticRecoveryCheckpointMock).toHaveBeenCalledOnce();
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(
      expect.anything(),
      "tutee-1",
      { prelockedProfiles: true },
    );

    vi.clearAllMocks();
    const reject = makeAppealHarness({ cardReviewStatus: "VALID" });
    await expect(
      reject.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Absence was unexcused",
        expectedUpdatedAt: reject.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });
    expect(reject.client.disciplinaryCard.update).not.toHaveBeenCalled();
    expect(notifyUsersMock).toHaveBeenCalledWith(
      ["student-user-1"],
      expect.objectContaining({
        context: expect.objectContaining({
          inAppDetail: expect.objectContaining({
            en: expect.stringContaining("stays active") as string,
          }) as unknown,
        }) as unknown,
      }),
      expect.anything(),
    );
  });

  it("reports already-reviewed appeal CONFLICT before the INVALID-card guard on stale retries", async () => {
    const { caller, client, appealUpdatedAt } = makeAppealHarness({
      cardReviewStatus: "INVALID",
      appealState: "UPHELD",
    });

    await expect(
      caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Stale retry",
        expectedUpdatedAt: appealUpdatedAt,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This appeal was already reviewed. Refresh the page.",
    });

    expect(client.studentAppeal.updateMany).not.toHaveBeenCalled();
  });
});
