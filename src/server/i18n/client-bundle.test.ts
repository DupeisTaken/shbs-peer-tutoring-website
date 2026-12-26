import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCachedMessageOverrides,
  invalidateMessageOverridesCache,
  setMessageOverridesCacheEnabledForTest,
  type MessageOverrideRow,
} from "./message-overrides-cache";

type FindManyArgs = {
  where: { locale: string };
  select: { key: true; value: true };
};

const mocks = vi.hoisted(() => ({
  findMany: vi.fn<(args: FindManyArgs) => Promise<MessageOverrideRow[]>>(),
  listLanguages: vi.fn<() => Promise<Array<{ code: string }>>>(),
}));

vi.mock("~/server/db", () => ({
  db: {
    messageOverride: {
      findMany: mocks.findMany,
    },
  },
}));

vi.mock("~/server/i18n/languages", () => ({
  listLanguages: mocks.listLanguages,
}));

import {
  compiledClientI18nBaseCacheSizeForTest,
  compiledClientI18nCacheSizeForTest,
  getCompiledClientI18nBundle,
  prepareAdminClientI18nBundle,
  prepareRootClientI18nBundle,
  resetCompiledClientI18nCacheForTest,
} from "./client-bundle";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("client i18n bundle override cache coherency (#1260)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
    setMessageOverridesCacheEnabledForTest(true);
    resetCompiledClientI18nCacheForTest();
    mocks.findMany.mockReset();
    mocks.listLanguages.mockReset();
    mocks.listLanguages.mockResolvedValue([{ code: "en" }, { code: "zh" }]);
  });

  afterEach(() => {
    setMessageOverridesCacheEnabledForTest(false);
    resetCompiledClientI18nCacheForTest();
    vi.useRealTimers();
  });

  it.each([
    {
      name: "prepareRootClientI18nBundle (signed-in)",
      prepare: (locale: string) =>
        prepareRootClientI18nBundle(locale, "signed-in"),
    },
    {
      name: "prepareRootClientI18nBundle (public)",
      prepare: (locale: string) =>
        prepareRootClientI18nBundle(locale, "public"),
    },
    {
      name: "prepareAdminClientI18nBundle",
      prepare: (locale: string) => prepareAdminClientI18nBundle(locale),
    },
  ])(
    "does not poison the shared cache when invalidateMessageOverridesCache(locale) runs during $name",
    async ({ prepare }) => {
      const inFlight = deferred<MessageOverrideRow[]>();
      const staleRows: MessageOverrideRow[] = [
        { key: "common.save", value: "Stale v1" },
      ];
      const freshRows: MessageOverrideRow[] = [
        { key: "common.save", value: "Fresh v2" },
      ];
      mocks.findMany
        .mockReturnValueOnce(inFlight.promise)
        .mockResolvedValueOnce(freshRows);

      const pending = prepare("en");
      expect(mocks.findMany).toHaveBeenCalledTimes(1);

      // Simulate a concurrent localization write invalidating "en" before the read settles.
      invalidateMessageOverridesCache("en");

      inFlight.resolve(staleRows);
      const firstResult = await pending;
      expect(firstResult.overrides).toEqual(staleRows);

      // The stale in-flight read must NOT have populated the cache.
      expect(getCachedMessageOverrides("en")).toBeNull();

      // A subsequent bundle load queries Prisma again and caches the fresh post-mutation rows.
      const secondResult = await prepare("en");
      expect(secondResult.overrides).toEqual(freshRows);
      expect(mocks.findMany).toHaveBeenCalledTimes(2);
      expect(getCachedMessageOverrides("en")).toEqual(freshRows);

      // Warm cache is reused on the next request without hitting Prisma.
      const thirdResult = await prepare("en");
      expect(thirdResult.overrides).toEqual(freshRows);
      expect(mocks.findMany).toHaveBeenCalledTimes(2);
    },
  );

  it("blocks stale fills on global invalidation while isolating unrelated locale invalidations", async () => {
    const enRead = deferred<MessageOverrideRow[]>();
    const zhRead = deferred<MessageOverrideRow[]>();
    mocks.findMany.mockImplementation(({ where }) => {
      if (where.locale === "en") return enRead.promise;
      if (where.locale === "zh") return zhRead.promise;
      return Promise.resolve([]);
    });

    const enPending = prepareRootClientI18nBundle("en", "signed-in");
    const zhPending = prepareRootClientI18nBundle("zh", "signed-in");
    expect(mocks.findMany).toHaveBeenCalledTimes(2);

    // Invalidating only "zh" rejects zh's stale fill while still allowing en's fill to cache.
    invalidateMessageOverridesCache("zh");
    enRead.resolve([{ key: "common.save", value: "Save EN" }]);
    zhRead.resolve([{ key: "common.save", value: "保存 ZH 旧" }]);

    expect((await enPending).overrides).toEqual([
      { key: "common.save", value: "Save EN" },
    ]);
    expect((await zhPending).overrides).toEqual([
      { key: "common.save", value: "保存 ZH 旧" },
    ]);
    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "common.save", value: "Save EN" },
    ]);
    expect(getCachedMessageOverrides("zh")).toBeNull();

    // Global invalidation rejects an in-flight fill for any locale.
    const frRead = deferred<MessageOverrideRow[]>();
    mocks.findMany.mockReturnValueOnce(frRead.promise);
    const frPending = prepareAdminClientI18nBundle("fr");
    expect(mocks.findMany).toHaveBeenCalledTimes(3);

    invalidateMessageOverridesCache();
    frRead.resolve([{ key: "common.save", value: "Enregistrer v1" }]);
    expect((await frPending).overrides).toEqual([
      { key: "common.save", value: "Enregistrer v1" },
    ]);
    expect(getCachedMessageOverrides("fr")).toBeNull();
    expect(getCachedMessageOverrides("en")).toBeNull();
  });

  it("anchors override cache TTL to read start time and skips caching reads already past TTL", async () => {
    const slowRead = deferred<MessageOverrideRow[]>();
    mocks.findMany.mockReturnValueOnce(slowRead.promise);

    const pending = prepareRootClientI18nBundle("en", "signed-in");
    expect(mocks.findMany).toHaveBeenCalledTimes(1);

    // 20 seconds elapse while the DB query is in flight.
    vi.advanceTimersByTime(20_000);
    slowRead.resolve([{ key: "common.save", value: "Slow Read" }]);
    expect((await pending).overrides).toEqual([
      { key: "common.save", value: "Slow Read" },
    ]);

    // Still cached 9,999 ms later (29,999 ms from read start)...
    vi.advanceTimersByTime(9_999);
    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "common.save", value: "Slow Read" },
    ]);

    // ...and expired at 30,000 ms from read start (not 30,000 ms from completion).
    vi.advanceTimersByTime(1);
    expect(getCachedMessageOverrides("en")).toBeNull();

    // A read that takes >= 30,000 ms must not be written into the cache at all.
    const expiredRead = deferred<MessageOverrideRow[]>();
    mocks.findMany.mockReturnValueOnce(expiredRead.promise);
    const expiredPending = prepareAdminClientI18nBundle("en");
    expect(mocks.findMany).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(30_000);
    expiredRead.resolve([{ key: "common.save", value: "Expired Read" }]);
    expect((await expiredPending).overrides).toEqual([
      { key: "common.save", value: "Expired Read" },
    ]);
    expect(getCachedMessageOverrides("en")).toBeNull();
  });

  it("falls back to empty overrides without caching DB failures", async () => {
    mocks.findMany
      .mockRejectedValueOnce(new Error("transient db failure"))
      .mockResolvedValueOnce([{ key: "common.save", value: "Recovered" }]);

    const failed = await prepareRootClientI18nBundle("en", "signed-in");
    expect(failed.overrides).toEqual([]);
    expect(getCachedMessageOverrides("en")).toBeNull();

    const recovered = await prepareRootClientI18nBundle("en", "signed-in");
    expect(recovered.overrides).toEqual([
      { key: "common.save", value: "Recovered" },
    ]);
    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "common.save", value: "Recovered" },
    ]);
  });

  it("bypasses both global compiled bundle caches in development so message HMR stays fresh", async () => {
    vi.stubEnv("NODE_ENV", "development");
    try {
      const first = await getCompiledClientI18nBundle("en", "public", {
        registerForSsr: false,
      });
      expect(compiledClientI18nBaseCacheSizeForTest()).toBe(0);
      expect(compiledClientI18nCacheSizeForTest()).toBe(0);

      vi.stubEnv(
        "MESSAGES_OVERRIDE",
        JSON.stringify({ common: { save: "HMR Updated Save" } }),
      );
      const second = await getCompiledClientI18nBundle("en", "public", {
        registerForSsr: false,
      });
      expect(second).not.toBe(first);
      expect(second.hash).not.toBe(first.hash);
      expect(second.scriptUrl).not.toBe(first.scriptUrl);
      expect(second.json).toContain("HMR Updated Save");
      expect(compiledClientI18nBaseCacheSizeForTest()).toBe(0);
      expect(compiledClientI18nCacheSizeForTest()).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
