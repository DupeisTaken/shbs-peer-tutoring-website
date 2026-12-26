import { describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { DEFAULT_FEATURES, FEATURE_KEYS } from "~/server/program/features";
import type { PrismaClient } from "../../../../generated/prisma";

type FeatureRow = {
  key: string;
  enabled: boolean;
  pendingEnabled: boolean | null;
  revision: number;
};

function createFeatureMockDb(initialRows: FeatureRow[]) {
  const rows = new Map(initialRows.map((row) => [row.key, { ...row }]));
  const auditCreate = vi.fn().mockResolvedValue({ id: "audit-1" });
  const programSettingsUpsert = vi.fn().mockResolvedValue({ id: "program" });
  const upsert = vi.fn().mockImplementation(
    async ({
      where,
      create,
      update,
    }: {
      where: { key: string };
      create: FeatureRow;
      update: {
        pendingEnabled: boolean | null;
        revision?: { increment: number };
      };
    }) => {
      const existing = rows.get(where.key);
      if (existing) {
        const next: FeatureRow = {
          ...existing,
          pendingEnabled: update.pendingEnabled,
          revision:
            existing.revision + (update.revision?.increment ?? 0),
        };
        rows.set(where.key, next);
        return next;
      }
      rows.set(where.key, { ...create });
      return create;
    },
  );

  const txClient = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "head-1" }]),
    user: {
      findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          role: where.id === "coord-1" ? "COORDINATOR" : "HEAD",
          name: where.id,
          username: where.id,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          mustChangePassword: false,
          sessionVersion: 0,
          historyAccessRevision: 0,
          tutorId: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          canTranslate: false,
          crewStatus: null,
          tuteeMember: false,
          studentId: null,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
      ),
    },
    programFeature: {
      findMany: vi.fn().mockImplementation(async () => [...rows.values()]),
      findUnique: vi
        .fn()
        .mockImplementation(async ({ where }: { where: { key: string } }) => {
          const found = rows.get(where.key);
          return found ? { ...found } : null;
        }),
      upsert,
    },
    programSettings: {
      upsert: programSettingsUpsert,
    },
    term: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: {
      create: auditCreate,
    },
  };

  const db = {
    ...txClient,
    $transaction: vi.fn().mockImplementation(async (fn: (tx: typeof txClient) => unknown) =>
      fn(txClient),
    ),
  } as unknown as PrismaClient;

  return { db, rows, upsert, auditCreate };
}

function callerFor(db: PrismaClient, id: string, role: Session["role"]) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: id },
      role,
      tutorId: null,
      sessionVersion: 0,
      historyAccessRevision: 0,
      expires: "2099-01-01",
    },
  });
}

describe("program.featureSettings & setFeaturePending optimistic concurrency (#1273)", () => {
  it("exposes per-feature revision (defaulting to 0 when uncreated) on program.featureSettings", async () => {
    const { db } = createFeatureMockDb([
      {
        key: "AUTO_ASSIGN_ROOMS",
        enabled: true,
        pendingEnabled: false,
        revision: 4,
      },
      {
        key: "CREW",
        enabled: false,
        pendingEnabled: null,
        revision: 1,
      },
    ]);

    const head = callerFor(db, "head-1", "HEAD");
    const result = await head.program.featureSettings();

    expect(result.canEdit).toBe(true);
    expect(result.canApply).toBe(true);
    expect(result.features).toHaveLength(FEATURE_KEYS.length);

    const byKey = new Map(result.features.map((f) => [f.key, f]));
    expect(byKey.get("AUTO_ASSIGN_ROOMS")).toEqual({
      key: "AUTO_ASSIGN_ROOMS",
      enabled: true,
      pending: false,
      revision: 4,
    });
    expect(byKey.get("CREW")).toEqual({
      key: "CREW",
      enabled: false,
      pending: null,
      revision: 1,
    });
    expect(byKey.get("MEETINGS")).toEqual({
      key: "MEETINGS",
      enabled: DEFAULT_FEATURES.MEETINGS,
      pending: null,
      revision: 0,
    });
  });

  it("accepts matching expectedRevision, bumps revision, and rejects stale expectedRevision with CONFLICT", async () => {
    const { db, rows, upsert, auditCreate } = createFeatureMockDb([]);
    const head = callerFor(db, "head-1", "HEAD");

    // Initial read shows revision 0 for an uncreated feature row.
    const initial = await head.program.featureSettings();
    const initialRooms = initial.features.find(
      (f) => f.key === "AUTO_ASSIGN_ROOMS",
    );
    expect(initialRooms?.revision).toBe(0);

    // First caller stages a change using expectedRevision: 0 -> succeeds and bumps revision to 1.
    await expect(
      head.program.setFeaturePending({
        key: "AUTO_ASSIGN_ROOMS",
        enabled: false,
        expectedRevision: 0,
      }),
    ).resolves.toEqual({ ok: true });
    expect(rows.get("AUTO_ASSIGN_ROOMS")?.revision).toBe(1);
    expect(rows.get("AUTO_ASSIGN_ROOMS")?.pendingEnabled).toBe(false);

    const writesBeforeConflict = upsert.mock.calls.length;
    const featureAudits = () =>
      auditCreate.mock.calls.filter(
        (call) =>
          (call[0] as { data?: { entity?: string } })?.data?.entity ===
          "ProgramFeature",
      ).length;
    const featureAuditsBeforeConflict = featureAudits();

    // Second concurrent caller still holding stale expectedRevision: 0 -> rejected with CONFLICT.
    await expect(
      head.program.setFeaturePending({
        key: "AUTO_ASSIGN_ROOMS",
        enabled: true,
        expectedRevision: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(upsert.mock.calls.length).toBe(writesBeforeConflict);
    expect(featureAudits()).toBe(featureAuditsBeforeConflict);
    expect(rows.get("AUTO_ASSIGN_ROOMS")?.pendingEnabled).toBe(false);

    // Reloading returns revision 1, allowing the next deliberate write to succeed.
    const refreshed = await head.program.featureSettings();
    expect(
      refreshed.features.find((f) => f.key === "AUTO_ASSIGN_ROOMS"),
    ).toEqual({
      key: "AUTO_ASSIGN_ROOMS",
      enabled: true,
      pending: false,
      revision: 1,
    });
    await expect(
      head.program.setFeaturePending({
        key: "AUTO_ASSIGN_ROOMS",
        enabled: true,
        expectedRevision: 1,
      }),
    ).resolves.toEqual({ ok: true });
    expect(rows.get("AUTO_ASSIGN_ROOMS")?.revision).toBe(2);
    expect(rows.get("AUTO_ASSIGN_ROOMS")?.pendingEnabled).toBeNull();
  });
});
