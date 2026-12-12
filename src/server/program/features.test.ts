import { afterEach, describe, expect, it, vi } from "vitest";

import {
  afterCommitScope,
  databaseScope,
  flushCommittedEffects,
} from "~/server/db-scope";
import {
  applyPendingFeatures,
  assertFeatureEnabled,
  DEFAULT_FEATURES,
  getFeatures,
  invalidateFeaturesCache,
  setFeaturesCacheEnabledForTest,
  type FeatureKey,
} from "./features";

/** Exercise effective flags without touching a developer's saved program settings. */
function featureDb(
  rows: { key: FeatureKey; enabled: boolean; pendingEnabled?: boolean | null }[],
) {
  return {
    programFeature: { findMany: vi.fn().mockResolvedValue(rows) },
  } as unknown as Parameters<typeof getFeatures>[0];
}

describe("program feature defaults", () => {
  it("enables automatic rooms when no setting has been saved", async () => {
    expect((await getFeatures(featureDb([]))).AUTO_ASSIGN_ROOMS).toBe(true);
    await expect(
      assertFeatureEnabled(featureDb([]), "AUTO_ASSIGN_ROOMS"),
    ).resolves.toBeUndefined();
  });

  it.each([
    { enabled: true, pendingEnabled: null },
    { enabled: false, pendingEnabled: null },
    { enabled: true, pendingEnabled: false },
    { enabled: false, pendingEnabled: true },
  ])(
    "preserves saved room automation $enabled with pending $pendingEnabled",
    async (row) => {
      const db = featureDb([{ key: "AUTO_ASSIGN_ROOMS", ...row }]);
      expect((await getFeatures(db)).AUTO_ASSIGN_ROOMS).toBe(row.enabled);
      if (!row.enabled) {
        await expect(
          assertFeatureEnabled(db, "AUTO_ASSIGN_ROOMS"),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
    },
  );

  it("makes all modules, including email 2FA, available by default", async () => {
    expect(Object.values(DEFAULT_FEATURES).every(Boolean)).toBe(true);
    expect(await getFeatures(featureDb([]))).toEqual(DEFAULT_FEATURES);
  });

  it("allows email 2FA procedures without a saved feature row", async () => {
    await expect(
      assertFeatureEnabled(featureDb([]), "EMAIL_2FA"),
    ).resolves.toBeUndefined();
  });

  it("preserves an explicitly disabled email 2FA feature", async () => {
    const db = featureDb([{ key: "EMAIL_2FA", enabled: false }]);
    expect((await getFeatures(db)).EMAIL_2FA).toBe(false);
    await expect(assertFeatureEnabled(db, "EMAIL_2FA")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("does not apply a staged disable before program refresh", async () => {
    const db = featureDb([
      { key: "EMAIL_2FA", enabled: true, pendingEnabled: false },
    ]);
    expect((await getFeatures(db)).EMAIL_2FA).toBe(true);
  });

  it("does not override a saved disable with a staged enable or the new default", async () => {
    const db = featureDb([
      { key: "EMAIL_2FA", enabled: false, pendingEnabled: true },
    ]);
    expect((await getFeatures(db)).EMAIL_2FA).toBe(false);
  });
});

describe("program features TTL cache coherency", () => {
  afterEach(() => {
    setFeaturesCacheEnabledForTest(false);
    vi.useRealTimers();
  });

  it("blocks stale in-flight getFeatures fills across invalidation and shares state via globalThis", async () => {
    setFeaturesCacheEnabledForTest(true);
    let resolveFirst!: (rows: { key: FeatureKey; enabled: boolean }[]) => void;
    const findMany = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ key: FeatureKey; enabled: boolean }[]>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }]);
    const rootDb = {
      $connect: vi.fn(),
      programFeature: { findMany },
    } as unknown as Parameters<typeof getFeatures>[0];

    const slow = getFeatures(rootDb);
    invalidateFeaturesCache();
    resolveFirst([{ key: "CREW", enabled: true }]);
    expect((await slow).CREW).toBe(true);

    // Must fetch fresh state because invalidation bumped generation mid-flight.
    expect((await getFeatures(rootDb)).CREW).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(2);

    // Cross-module globalThis sharing.
    vi.resetModules();
    const otherMod = await import("./features");
    expect((await otherMod.getFeatures(rootDb)).CREW).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(2);
    otherMod.invalidateFeaturesCache();
    findMany.mockResolvedValueOnce([{ key: "CREW", enabled: true }]);
    expect((await getFeatures(rootDb)).CREW).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it("defers applyPendingFeatures cache invalidation until commit inside afterCommitScope", async () => {
    setFeaturesCacheEnabledForTest(true);
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ key: "CREW", enabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", pendingEnabled: false }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }]);
    const update = vi.fn().mockResolvedValue(undefined);
    const rootDb = {
      $connect: vi.fn(),
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];

    // Warm cache outside tx.
    expect((await getFeatures(rootDb)).CREW).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(1);

    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: vi.fn(async () => undefined),
    };
    await afterCommitScope.run(queue, async () => {
      await databaseScope.run({} as never, () => applyPendingFeatures(rootDb));
      // Cache must STILL be warm pre-commit!
      expect((await getFeatures(rootDb)).CREW).toBe(true);
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(queue.effects).toHaveLength(1);
      await flushCommittedEffects();
    });

    // Post-commit flush invalidated cache, so next read fetches updated value.
    expect((await getFeatures(rootDb)).CREW).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(3);
  });
});
