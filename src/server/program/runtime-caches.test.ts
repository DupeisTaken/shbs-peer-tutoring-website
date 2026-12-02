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

import { databaseScope } from "~/server/db-scope";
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
});
