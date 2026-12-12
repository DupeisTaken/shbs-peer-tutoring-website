import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  languageFindMany: vi.fn(),
  programSettingsFindUnique: vi.fn(),
}));

vi.mock("~/server/db", () => ({
  db: {
    language: { findMany: mocks.languageFindMany },
    programSettings: { findUnique: mocks.programSettingsFindUnique },
  },
}));

import {
  afterCommitScope,
  databaseScope,
  flushCommittedEffects,
  runWithAfterCommitScope,
} from "~/server/db-scope";
import {
  invalidateLanguagesCache,
  listLanguages,
  listManagedLanguages,
  setLanguagesCacheEnabledForTest,
} from "~/server/i18n/languages";
import {
  getCachedMessageOverrides,
  invalidateMessageOverridesCache,
  setCachedMessageOverrides,
  setMessageOverridesCacheEnabledForTest,
} from "~/server/i18n/message-overrides-cache";
import {
  applyPendingFeatures,
  getFeatures,
  invalidateFeaturesCache,
  setFeaturesCacheEnabledForTest,
} from "~/server/program/features";
import {
  getProgramTimeZone,
  invalidateProgramTimeZoneCache,
  setProgramTimeZoneCacheEnabledForTest,
} from "~/server/program/time-zone";
import type { DomainDb } from "~/server/transactions";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  mocks.languageFindMany.mockReset();
  mocks.programSettingsFindUnique.mockReset();
});

afterEach(() => {
  setFeaturesCacheEnabledForTest(false);
  setProgramTimeZoneCacheEnabledForTest(false);
  setLanguagesCacheEnabledForTest(false);
  setMessageOverridesCacheEnabledForTest(false);
  vi.useRealTimers();
});

describe("runtime config & i18n caches", () => {
  it("caches root-client feature reads with TTL, bypasses transactions/scopes, and invalidates on apply", async () => {
    setFeaturesCacheEnabledForTest(true);
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }]);
    const update = vi.fn().mockResolvedValue({});
    const rootClient = {
      $connect: vi.fn(),
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];
    const txClient = {
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];

    const first = await getFeatures(rootClient);
    expect(first.CREW).toBe(false);
    // Mutating the returned object must not pollute the cached entry.
    first.CREW = true;
    expect((await getFeatures(rootClient)).CREW).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);

    // Transaction clients (without $connect) always bypass the cache.
    expect((await getFeatures(txClient)).CREW).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(2);

    // Active databaseScope also bypasses the cache even for root clients.
    await databaseScope.run(rootClient as unknown as DomainDb, async () => {
      expect((await getFeatures(rootClient)).CREW).toBe(false);
    });
    expect(findMany).toHaveBeenCalledTimes(3);

    // Applying pending features invalidates immediately.
    findMany
      .mockResolvedValueOnce([{ key: "CREW", pendingEnabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: true }]);
    await applyPendingFeatures(rootClient);
    expect((await getFeatures(rootClient)).CREW).toBe(true);

    // TTL expiry reloads fresh data.
    findMany.mockResolvedValueOnce([{ key: "CREW", enabled: false }]);
    vi.advanceTimersByTime(31_000);
    expect((await getFeatures(rootClient)).CREW).toBe(false);

    invalidateFeaturesCache();
  });

  it("caches default-client program time zone, bypasses explicit transactions, and invalidates on write", async () => {
    setProgramTimeZoneCacheEnabledForTest(true);
    mocks.programSettingsFindUnique
      .mockResolvedValueOnce({ timeZone: "Asia/Shanghai" })
      .mockResolvedValueOnce({ timeZone: "America/New_York" });

    expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
    expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
    expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(1);

    // Explicit transaction client always reads live DB.
    const txFind = vi.fn().mockResolvedValue({ timeZone: "Europe/London" });
    expect(
      await getProgramTimeZone({
        programSettings: { findUnique: txFind },
      } as unknown as DomainDb),
    ).toBe("Europe/London");
    expect(txFind).toHaveBeenCalledTimes(1);

    invalidateProgramTimeZoneCache();
    expect(await getProgramTimeZone()).toBe("America/New_York");
    expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(2);
  });

  it("caches public listLanguages without caching DB errors or admin listManagedLanguages", async () => {
    setLanguagesCacheEnabledForTest(true);
    mocks.languageFindMany.mockRejectedValueOnce(new Error("transient db error"));

    // Error falls back to bundled languages without polluting cache.
    const fallback = await listLanguages();
    expect(fallback.map((l) => l.code)).toEqual(["en", "zh"]);

    mocks.languageFindMany.mockResolvedValueOnce([
      { code: "de", label: "Deutsch", builtIn: true, enabled: true, sortOrder: 0 },
    ]);
    const live = await listLanguages();
    expect(live.map((l) => l.code)).toEqual(["de", "en", "zh"]);
    expect((await listLanguages()).map((l) => l.code)).toEqual(["de", "en", "zh"]);
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(2);

    // Admin management read always queries live DB.
    mocks.languageFindMany.mockResolvedValueOnce([]);
    await listManagedLanguages();
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(3);

    invalidateLanguagesCache();
    mocks.languageFindMany.mockResolvedValueOnce([]);
    expect((await listLanguages()).map((l) => l.code)).toEqual(["en", "zh"]);
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(4);
  });

  it("caches message overrides per locale with TTL and targeted invalidation", () => {
    setMessageOverridesCacheEnabledForTest(true);
    expect(getCachedMessageOverrides("en")).toBeNull();
    setCachedMessageOverrides("en", [{ key: "common.save", value: "Save Now" }]);
    setCachedMessageOverrides("zh", [{ key: "common.save", value: "保存" }]);

    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "common.save", value: "Save Now" },
    ]);
    invalidateMessageOverridesCache("en");
    expect(getCachedMessageOverrides("en")).toBeNull();
    expect(getCachedMessageOverrides("zh")).toEqual([
      { key: "common.save", value: "保存" },
    ]);

    vi.advanceTimersByTime(31_000);
    expect(getCachedMessageOverrides("zh")).toBeNull();
  });

  it("defers ProgramFeature cache invalidation until commit and does not invalidate pre-commit or on rollback (#1094)", async () => {
    setFeaturesCacheEnabledForTest(true);
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }])
      .mockResolvedValueOnce([{ key: "CREW", pendingEnabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", pendingEnabled: false }]);
    const update = vi.fn().mockResolvedValue({});
    const rootClient = {
      $connect: vi.fn(),
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];
    const txClient = {
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];

    // Prime the root cache
    expect((await getFeatures(rootClient)).CREW).toBe(false);
    expect(findMany).toHaveBeenCalledTimes(1);

    // Inside an uncommitted afterCommitScope, applyPendingFeatures MUST NOT invalidate pre-commit
    const queue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };
    await afterCommitScope.run(queue, async () => {
      await applyPendingFeatures(txClient);
      // Concurrent root-client read before commit still sees cached value without repopulating
      expect((await getFeatures(rootClient)).CREW).toBe(false);
      expect(findMany).toHaveBeenCalledTimes(2);
    });
    expect(queue.effects).toHaveLength(1);

    // Flushing after commit invalidates the cache so the next read fetches committed DB state
    await afterCommitScope.run(queue, flushCommittedEffects);
    expect((await getFeatures(rootClient)).CREW).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(3);

    // Rollback inside runWithAfterCommitScope must NOT flush deferred invalidation
    const fakeRootWithTx = {
      $transaction: vi.fn(),
    } as unknown as DomainDb;
    await expect(
      runWithAfterCommitScope(fakeRootWithTx, async () => {
        await applyPendingFeatures(txClient);
        throw new Error("simulated rollback");
      }),
    ).rejects.toThrow("simulated rollback");
    // Cache stays valid because the transaction rolled back
    expect((await getFeatures(rootClient)).CREW).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(4);
  });

  it("flushes deferred ProgramSettings.timeZone cache invalidation strictly post-commit via runWithAfterCommitScope (#1094)", async () => {
    setProgramTimeZoneCacheEnabledForTest(true);
    mocks.programSettingsFindUnique
      .mockResolvedValueOnce({ timeZone: "Asia/Shanghai" })
      .mockResolvedValueOnce({ timeZone: "America/New_York" });

    expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
    expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(1);

    const fakeRootWithTx = {
      $transaction: vi.fn(),
    } as unknown as DomainDb;
    const { deferUntilCommit } = await import("~/server/db-scope");
    await runWithAfterCommitScope(fakeRootWithTx, async () => {
      expect(
        deferUntilCommit(async () => {
          invalidateProgramTimeZoneCache();
        }),
      ).toBe(true);
      // Pre-commit: still cached
      expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
      expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(1);
    });
    // Post-commit: cache was invalidated
    expect(await getProgramTimeZone()).toBe("America/New_York");
    expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(2);
  });

  it("opens a fresh afterCommitScope when invoked inside an already-committed outer afterCommitScope (#1094)", async () => {
    setFeaturesCacheEnabledForTest(true);
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([{ key: "CREW", enabled: false }])
      .mockResolvedValueOnce([{ key: "CREW", pendingEnabled: true }])
      .mockResolvedValueOnce([{ key: "CREW", enabled: true }]);
    const update = vi.fn().mockResolvedValue({});
    const rootClient = {
      $connect: vi.fn(),
      $transaction: vi.fn(),
      programFeature: { findMany, update },
    } as unknown as DomainDb & Parameters<typeof getFeatures>[0];
    const txClient = {
      programFeature: { findMany, update },
    } as unknown as Parameters<typeof getFeatures>[0];

    expect((await getFeatures(rootClient)).CREW).toBe(false);

    const committedOuterQueue = {
      effects: [] as Array<() => Promise<void>>,
      committed: true,
      onFailure: async () => undefined,
    };
    await afterCommitScope.run(committedOuterQueue, async () => {
      await runWithAfterCommitScope(rootClient, async () => {
        await applyPendingFeatures(txClient);
        // Pre-commit inside the fresh scope: still cached
        expect((await getFeatures(rootClient)).CREW).toBe(false);
      });
    });

    // Flushed after the fresh scope committed
    expect((await getFeatures(rootClient)).CREW).toBe(true);
  });
});
