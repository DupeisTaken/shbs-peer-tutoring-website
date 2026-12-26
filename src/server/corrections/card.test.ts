import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const {
  assertFeatureEnabledMock,
  syncPunishmentRemovalMock,
  recordAuditMock,
  withAutomaticRecoveryCheckpointMock,
} = vi.hoisted(() => ({
  assertFeatureEnabledMock: vi.fn(async () => undefined),
  syncPunishmentRemovalMock: vi.fn(async () => undefined),
  recordAuditMock: vi.fn(async () => undefined),
  withAutomaticRecoveryCheckpointMock: vi.fn(
    async (
      _tx: unknown,
      _target: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
}));

vi.mock("~/server/program/features", () => ({
  assertFeatureEnabled: assertFeatureEnabledMock,
}));

vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: syncPunishmentRemovalMock,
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

import { correctCardReview, reviewCard } from "./card";

const expectedUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
const nextUpdatedAt = new Date("2026-10-10T10:05:00.000Z");

function makeHarness(options?: {
  liveActor?: Record<string, unknown> | null;
  updateCount?: number;
}) {
  const events: string[] = [];
  const liveActor =
    options && "liveActor" in options
      ? options.liveActor
      : {
          id: "admin-1",
          name: "Fresh Live Admin",
          username: "liveadmin",
          role: "ADMIN",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        };
  let findCardCall = 0;
  const tx = {
    $executeRaw: vi.fn(async (_parts: TemplateStringsArray, key?: string) => {
      if (key) events.push(`lock:${key}`);
      return 1;
    }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
      events.push(`sql:${parts.join("?").trim()}:${id ?? ""}`);
      return liveActor ? [{ id: id ?? "admin-1" }] : [];
    }),
    user: {
      findUnique: vi.fn(async () => {
        events.push("tx.user.findUnique");
        return liveActor;
      }),
    },
    disciplinaryCard: {
      findUniqueOrThrow: vi.fn(async () => {
        findCardCall++;
        if (findCardCall === 1) {
          return {
            reviewStatus: "PENDING",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            tuteeId: "tutee-1",
            tutee: { englishName: "Alice Student" },
          };
        }
        return { updatedAt: nextUpdatedAt };
      }),
      updateMany: vi.fn(async () => ({
        count: options?.updateCount ?? 1,
      })),
    },
  };

  const db = {
    $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as DomainDb;

  return { db, tx, events };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("reviewCard and correctCardReview", () => {
  it("acquires canonical locks, validates live actor, updates card, runs syncPunishmentRemoval, and audits fresh DB actor name", async () => {
    const { db, events } = makeHarness();

    await expect(
      reviewCard(
        db,
        {
          id: "card-1",
          reviewStatus: "VALID",
          reviewNote: "Confirmed absence",
          expectedUpdatedAt,
        },
        { id: "admin-1", name: "Stale JWT Name" },
      ),
    ).resolves.toEqual({ ok: true });

    expect(events[0]).toBe("lock:program:period");
    expect(events[1]).toBe("lock:identity:username-namespace");
    expect(events[2]).toContain('FROM "User"');
    expect(events[2]).toContain("FOR SHARE");
    expect(events[3]).toBe("tx.user.findUnique");
    expect(events[4]).toBe("lock:planned-room-schedule");
    expect(events[5]).toBe("lock:session-planning");
    expect(events[6]).toBe("lock:tutee:tutee-1");
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(
      expect.anything(),
      "tutee-1",
      { prelockedProfiles: true },
    );
    expect(recordAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin-1",
        userName: "Fresh Live Admin",
        entity: "DisciplinaryCard",
        entityId: "card-1",
      }),
      expect.anything(),
    );
  });

  it.each([
    { label: "missing", liveActor: null },
    { label: "demoted coordinator", liveActor: { id: "admin-1", name: "Coord", username: "c", role: "COORDINATOR", suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null } },
    { label: "suspended", liveActor: { id: "admin-1", name: "Admin", username: "a", role: "ADMIN", suspendedAt: new Date(), mergedIntoId: null, recoveryVoidedAt: null } },
    { label: "merged", liveActor: { id: "admin-1", name: "Admin", username: "a", role: "HEAD", suspendedAt: null, mergedIntoId: "survivor", recoveryVoidedAt: null } },
    { label: "recovery-voided", liveActor: { id: "admin-1", name: "Admin", username: "a", role: "ADMIN", suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: new Date() } },
  ])("rejects $label actor with FORBIDDEN before touching card state", async ({ liveActor }) => {
    const { db, tx } = makeHarness({ liveActor });

    await expect(
      correctCardReview(
        db,
        {
          id: "card-1",
          reviewStatus: "INVALID",
          expectedUpdatedAt,
        },
        { id: "admin-1", name: "Stale Name" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(tx.disciplinaryCard.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(tx.disciplinaryCard.updateMany).not.toHaveBeenCalled();
    expect(syncPunishmentRemovalMock).not.toHaveBeenCalled();
    expect(recordAuditMock).not.toHaveBeenCalled();
  });

  it("rejects stale expectedUpdatedAt with CONFLICT without running removal sync or audit", async () => {
    const { db } = makeHarness({ updateCount: 0 });

    await expect(
      reviewCard(
        db,
        {
          id: "card-1",
          reviewStatus: "VALID",
          expectedUpdatedAt,
        },
        { id: "admin-1", name: "Admin" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(syncPunishmentRemovalMock).not.toHaveBeenCalled();
    expect(recordAuditMock).not.toHaveBeenCalled();
  });
});
