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
import { formatExcuseAutoRedCardReason } from "~/lib/tutee-excuse";
import { reconcileExcuseAutoRedCardOnRevocation } from "~/server/session-planning/tutee-excuse";
import type { TransactionDb } from "~/server/transactions";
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
  reviewedById?: string | null;
  reviewedAt?: Date | null;
  reviewNote?: string | null;
  excuseId?: string | null;
  cardReason?: string;
}) {
  const appealUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
  const priorReviewedAt = new Date("2026-10-11T08:00:00.000Z");

  const cardRow = {
    id: "card-1",
    tuteeId: "tutee-1",
    color: "RED" as const,
    source: "AUTO" as const,
    reason: options.cardReason ?? "Unexcused absence",
    excuseId: options.excuseId ?? null,
    reviewStatus: options.cardReviewStatus,
    reviewNote:
      options.reviewNote !== undefined
        ? options.reviewNote
        : options.cardReviewStatus === "INVALID"
          ? "Previously invalidated by attendance correction"
          : null,
    reviewedAt:
      options.reviewedAt !== undefined
        ? options.reviewedAt
        : options.cardReviewStatus === "INVALID"
          ? priorReviewedAt
          : null,
    reviewedById:
      options.reviewedById !== undefined
        ? options.reviewedById
        : options.cardReviewStatus === "INVALID"
          ? "admin-prior"
          : null,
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
        tuteeExcusedAbsencesPerRedCard: 3,
      })),
    },
    programFeature: {
      findUnique: vi.fn(async () => ({ key: "DISCIPLINE", enabled: true })),
      findMany: vi.fn(async () => [{ key: "DISCIPLINE", enabled: true }]),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentProfileOwnership: { findUnique: vi.fn(async () => null) },
    historyRowOwnership: { findUnique: vi.fn(async () => null) },
    personCombineReceipt: { findMany: vi.fn(async () => []) },
    personPartitionReceipt: { findMany: vi.fn(async () => []) },
    personParticipationTransferReceipt: { findMany: vi.fn(async () => []) },
    personHistoryCorrectionReceipt: { findMany: vi.fn(async () => []) },
    studentSurvey: { findUnique: vi.fn(async () => null) },
    sessionTuteeExcuse: { findMany: vi.fn(async () => []) },
    sessionTutee: { findMany: vi.fn(async () => []) },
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
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { cardId?: { in?: string[] }; state?: string };
        }) => {
          if (
            where?.state &&
            appealRow.state !== where.state
          ) {
            return [];
          }
          if (
            where?.cardId?.in &&
            !where.cardId.in.includes(appealRow.cardId)
          ) {
            return [];
          }
          return [{ ...appealRow }];
        },
      ),
      updateMany: vi.fn(
        async ({
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<typeof appealRow>;
        }) => {
          Object.assign(appealRow, data);
          return { count: 1 };
        },
      ),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async () => ({ ...cardRow })),
      findUniqueOrThrow: vi.fn(async () => ({ ...cardRow })),
      findMany: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          if (
            typeof where.reviewStatus === "string" &&
            cardRow.reviewStatus !== where.reviewStatus
          ) {
            return [];
          }
          if ("reviewedById" in where) {
            const cond = where.reviewedById;
            if (cond === null && cardRow.reviewedById !== null) return [];
            if (
              cond &&
              typeof cond === "object" &&
              "not" in cond &&
              cond.not === null &&
              cardRow.reviewedById === null
            ) {
              return [];
            }
          }
          if (
            where.excuseId &&
            typeof where.excuseId === "object" &&
            "not" in where.excuseId &&
            cardRow.excuseId === null
          ) {
            return [];
          }
          return [{ ...cardRow }];
        },
      ),
      update: vi.fn(
        async ({ data }: { data: Partial<typeof cardRow> }) => {
          Object.assign(cardRow, data);
          return { ...cardRow };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id?: string | { in?: string[] };
            reviewStatus?: string;
            reviewedById?: null;
          };
          data: Partial<typeof cardRow>;
        }) => {
          const matchesId =
            where.id === undefined ||
            (typeof where.id === "string"
              ? cardRow.id === where.id
              : (where.id.in ?? []).includes(cardRow.id));
          if (!matchesId) return { count: 0 };
          if (
            where.reviewStatus !== undefined &&
            cardRow.reviewStatus !== where.reviewStatus
          ) {
            return { count: 0 };
          }
          if ("reviewedById" in where && where.reviewedById === null && cardRow.reviewedById !== null) {
            return { count: 0 };
          }
          Object.assign(cardRow, data);
          return { count: 1 };
        },
      ),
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

  return { caller, client, appealUpdatedAt, cardRow, appealRow, priorReviewedAt };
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
    expect(reject.client.disciplinaryCard.updateMany).toHaveBeenCalledWith({
      where: {
        id: "card-1",
        reviewStatus: "VALID",
        reviewedById: null,
      },
      data: {
        reviewedById: "head-1",
        reviewedAt: expect.any(Date) as Date,
        reviewNote: "Absence was unexcused",
      },
    });
    expect(withAutomaticRecoveryCheckpointMock).not.toHaveBeenCalled();
    expect(syncPunishmentRemovalMock).not.toHaveBeenCalled();
    expect(reject.cardRow.reviewStatus).toBe("VALID");
    expect(reject.cardRow.reviewedById).toBe("head-1");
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

describe("#1426 student.decideAppeal rejection stamps staff review without clobbering prior reviewers", () => {
  it("stamps reviewedById on an auto-excuse VALID RED card on overturn:false so later excuse cancellation or PRESENT override cannot auto-invalidate it", async () => {
    const harness = makeAppealHarness({
      cardReviewStatus: "VALID",
      excuseId: "excuse-3",
      cardReason: formatExcuseAutoRedCardReason(3, 3),
    });

    await expect(
      harness.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Repeated excused absences upheld",
        expectedUpdatedAt: harness.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });

    expect(harness.appealRow.state).toBe("REJECTED");
    expect(harness.cardRow.reviewStatus).toBe("VALID");
    expect(harness.cardRow.reviewedById).toBe("head-1");
    expect(harness.cardRow.reviewedAt).toBeInstanceOf(Date);
    expect(harness.cardRow.reviewNote).toBe("Repeated excused absences upheld");

    // Subsequent excuse cancellation / PRESENT attendance override (remaining = 2 < 3)
    // must NOT auto-invalidate the staff-upheld card.
    const invalidated = await reconcileExcuseAutoRedCardOnRevocation(
      harness.client as unknown as TransactionDb,
      {
        tuteeId: "tutee-1",
        revokedExcuseId: "excuse-3",
        reason: "Tutee attended session.",
        now: new Date("2026-10-12T10:00:00.000Z"),
        excludeCohortId: "cohort-3",
      },
    );
    expect(invalidated).toBe(0);
    expect(harness.cardRow.reviewStatus).toBe("VALID");
    expect(harness.cardRow.reviewedById).toBe("head-1");
  });

  it("never clobbers existing reviewedById/reviewedAt/reviewNote when rejecting an appeal on an already staff-reviewed VALID card", async () => {
    const existingReviewedAt = new Date("2026-10-08T12:00:00.000Z");
    const harness = makeAppealHarness({
      cardReviewStatus: "VALID",
      reviewedById: "admin-prior",
      reviewedAt: existingReviewedAt,
      reviewNote: "Original staff review note",
    });

    await expect(
      harness.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Second reviewer declined appeal",
        expectedUpdatedAt: harness.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });

    expect(harness.client.disciplinaryCard.update).not.toHaveBeenCalled();
    expect(harness.client.disciplinaryCard.updateMany).not.toHaveBeenCalled();
    expect(harness.cardRow.reviewedById).toBe("admin-prior");
    expect(harness.cardRow.reviewedAt).toEqual(existingReviewedAt);
    expect(harness.cardRow.reviewNote).toBe("Original staff review note");
  });

  it("preserves prior reviewNote/reviewedAt if already present on an unreviewed VALID card while stamping reviewedById", async () => {
    const priorTimestamp = new Date("2026-10-08T09:00:00.000Z");
    const harness = makeAppealHarness({
      cardReviewStatus: "VALID",
      reviewedById: null,
      reviewedAt: priorTimestamp,
      reviewNote: "Existing system note",
    });

    await expect(
      harness.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Appeal declined",
        expectedUpdatedAt: harness.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });

    expect(harness.cardRow.reviewedById).toBe("head-1");
    expect(harness.cardRow.reviewedAt).toEqual(priorTimestamp);
    expect(harness.cardRow.reviewNote).toBe("Existing system note");
  });

  it("does not stamp reviewedById when rejecting an appeal on a PENDING card", async () => {
    const harness = makeAppealHarness({
      cardReviewStatus: "PENDING",
      reviewedById: null,
    });

    await expect(
      harness.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Declined while card is still pending review",
        expectedUpdatedAt: harness.appealUpdatedAt,
      }),
    ).resolves.toEqual({ ok: true });

    expect(harness.client.disciplinaryCard.update).not.toHaveBeenCalled();
    expect(harness.client.disciplinaryCard.updateMany).not.toHaveBeenCalled();
    expect(harness.cardRow.reviewStatus).toBe("PENDING");
    expect(harness.cardRow.reviewedById).toBeNull();
  });

  it("throws CONFLICT if the card changes concurrently before the staff-review stamp commits", async () => {
    const harness = makeAppealHarness({
      cardReviewStatus: "VALID",
      reviewedById: null,
    });
    harness.client.disciplinaryCard.updateMany.mockResolvedValueOnce({
      count: 0,
    });

    await expect(
      harness.caller.decideAppeal({
        id: "appeal-1",
        overturn: false,
        reason: "Appeal declined",
        expectedUpdatedAt: harness.appealUpdatedAt,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("changed while reviewing") as string,
    });
    expect(harness.client.auditLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          entity: "StudentAppeal",
        }) as unknown,
      }),
    );
    expect(notifyUsersMock).not.toHaveBeenCalled();
  });
});
