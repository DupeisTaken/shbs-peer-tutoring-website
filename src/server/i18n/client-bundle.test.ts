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
  MAX_COMPILED_BASE_CACHE_ENTRIES,
  MAX_COMPILED_LOCALE_CACHE_ENTRIES,
  compiledClientI18nBaseCacheSizeForTest,
  compiledClientI18nCacheSizeForTest,
  getCompiledClientI18nBundle,
  prepareAccountReviewClientI18nBundle,
  prepareAdminClientI18nBundle,
  prepareRootClientI18nBundle,
  resetCompiledClientI18nCacheForTest,
  type ClientI18nTier,
} from "./client-bundle";
import {
  MAX_SSR_I18N_REGISTRY_ENTRIES,
  getI18nBundleRegistry,
  resetI18nBundleRegistryForTest,
  resolveI18nBundleMessages,
} from "~/i18n/apply-overrides";
import { LOCALES } from "~/i18n/config";
import {
  MAX_LOADED_MESSAGE_CATALOGS,
  loadMessageCatalog,
  loadedMessageCatalogCountForTest,
  resetLoadedMessageCatalogCacheForTest,
} from "./catalog-loader";
import {
  MAX_FLATTENED_MESSAGE_CACHE_ENTRIES,
  flattenedMessageCacheSizeForTest,
  interfaceMessageBases,
  resetFlattenedMessageCacheForTest,
} from "./interface-message-validation";
import { landingDefault } from "~/server/home/defaults";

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
      key: "common.save",
      prepare: (locale: string) =>
        prepareRootClientI18nBundle(locale, "signed-in"),
    },
    {
      name: "prepareRootClientI18nBundle (public)",
      key: "common.save",
      prepare: (locale: string) =>
        prepareRootClientI18nBundle(locale, "public"),
    },
    {
      name: "prepareAdminClientI18nBundle",
      key: "approvals.queued",
      prepare: (locale: string) => prepareAdminClientI18nBundle(locale),
    },
    {
      name: "prepareAccountReviewClientI18nBundle",
      key: "approvals.queued",
      prepare: (locale: string) => prepareAccountReviewClientI18nBundle(locale),
    },
  ])(
    "does not poison the shared cache when invalidateMessageOverridesCache(locale) runs during $name",
    async ({ key, prepare }) => {
      const inFlight = deferred<MessageOverrideRow[]>();
      const staleRows: MessageOverrideRow[] = [{ key, value: "Stale v1" }];
      const freshRows: MessageOverrideRow[] = [{ key, value: "Fresh v2" }];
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
    frRead.resolve([{ key: "approvals.queued", value: "En file v1" }]);
    expect((await frPending).overrides).toEqual([
      { key: "approvals.queued", value: "En file v1" },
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
    expiredRead.resolve([{ key: "approvals.queued", value: "Expired Read" }]);
    expect((await expiredPending).overrides).toEqual([
      { key: "approvals.queued", value: "Expired Read" },
    ]);
    expect(getCachedMessageOverrides("en")).toBeNull();
  });

  it("scopes inline DB overrides strictly by exact permitted leaf paths per tier while preserving shared overrides", async () => {
    const allOverrides: MessageOverrideRow[] = [
      { key: "common.save", value: "Custom Save" },
      { key: "admin.meetings.exempt", value: "Custom Exempt" },
      { key: "admin.rooms.reviewSummary", value: "Custom Review Summary" },
      { key: "admin.rooms.addRoom", value: "Custom Add Room" },
      { key: "approvals.queued", value: "Custom Queued" },
      { key: "notificationLocks.reload", value: "Custom Lock Reload" },
      { key: "notificationLocks.save", value: "Custom Lock Save" },
      { key: "admin.meetings", value: "Non-leaf object path" },
      { key: "__proto__.polluted", value: "Unsafe" },
    ];
    mocks.findMany.mockResolvedValue(allOverrides);

    const [pub, signedIn, accountReview, admin] = await Promise.all([
      prepareRootClientI18nBundle("en", "public"),
      prepareRootClientI18nBundle("en", "signed-in"),
      prepareAccountReviewClientI18nBundle("en"),
      prepareAdminClientI18nBundle("en"),
    ]);

    expect(pub.overrides.map((o) => o.key)).toEqual(["common.save"]);
    expect(signedIn.overrides.map((o) => o.key)).toEqual([
      "common.save",
      "admin.meetings.exempt",
      "approvals.queued",
    ]);
    expect(accountReview.overrides.map((o) => o.key)).toEqual([
      "admin.rooms.reviewSummary",
      "approvals.queued",
      "notificationLocks.reload",
    ]);
    // Admin retains shared leaves (`admin.meetings.exempt`, `admin.rooms.reviewSummary`,
    // `approvals.queued`, `notificationLocks.reload`) so MergedIntlProvider never overwrites
    // base DB overrides with un-overridden nested base strings, while excluding `common.save`.
    expect(admin.overrides.map((o) => o.key)).toEqual([
      "admin.meetings.exempt",
      "admin.rooms.reviewSummary",
      "admin.rooms.addRoom",
      "approvals.queued",
      "notificationLocks.reload",
      "notificationLocks.save",
    ]);
  });

  it("attaches account-error-catalog ONLY to public and signed-in tiers, never admin or account-review", async () => {
    const [pubZh, signedInZh, accountReviewZh, adminZh] = await Promise.all([
      getCompiledClientI18nBundle("zh", "public", { registerForSsr: false }),
      getCompiledClientI18nBundle("zh", "signed-in", { registerForSsr: false }),
      getCompiledClientI18nBundle("zh", "account-review", {
        registerForSsr: false,
      }),
      getCompiledClientI18nBundle("zh", "admin", { registerForSsr: false }),
    ]);

    expect(pubZh.accountErrorLocale).toBe("zh");
    expect(pubZh.scriptBody).toContain("__SHBS_ACCOUNT_ERRORS__");
    expect(signedInZh.accountErrorLocale).toBe("zh");
    expect(signedInZh.scriptBody).toContain("__SHBS_ACCOUNT_ERRORS__");

    expect(accountReviewZh.accountErrorLocale).toBeNull();
    expect(accountReviewZh.scriptBody).not.toContain("__SHBS_ACCOUNT_ERRORS__");
    expect(adminZh.accountErrorLocale).toBeNull();
    expect(adminZh.scriptBody).not.toContain("__SHBS_ACCOUNT_ERRORS__");
  });

  it("bounds on-disk catalog and flattened validation caches with LRU while serving landing defaults", async () => {
    resetLoadedMessageCatalogCacheForTest();
    resetFlattenedMessageCacheForTest();
    for (const loc of ["en", "zh", "es", "ja", "ko", "el", "de", "fr"] as const) {
      await loadMessageCatalog(loc);
      expect(loadedMessageCatalogCountForTest()).toBeLessThanOrEqual(
        MAX_LOADED_MESSAGE_CATALOGS,
      );
    }
    expect(loadedMessageCatalogCountForTest()).toBe(MAX_LOADED_MESSAGE_CATALOGS);

    for (const loc of ["en", "zh", "es", "ja", "ko", "de", "fr"] as const) {
      const { english, local } = interfaceMessageBases(loc);
      expect(english["common.save"]).toBeTruthy();
      expect(local["common.save"]).toBeTruthy();
      expect(flattenedMessageCacheSizeForTest()).toBeLessThanOrEqual(
        MAX_FLATTENED_MESSAGE_CACHE_ENTRIES,
      );
    }

    expect(landingDefault("en", "ctaPrimary")).toBeTruthy();
    expect(landingDefault("zh", "ctaPrimary")).toBeTruthy();
    expect(landingDefault("unknown-locale", "ctaPrimary")).toBe(
      landingDefault("en", "ctaPrimary"),
    );
    expect(landingDefault("en", "nonexistent.key")).toBeNull();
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
      expect(second.scriptBody).toContain("HMR Updated Save");
      expect(compiledClientI18nBaseCacheSizeForTest()).toBe(0);
      expect(compiledClientI18nCacheSizeForTest()).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("evicts rare locales' parsed catalog subtrees from raw LRU, compiled caches, and globalThis.__SHBS_I18N__", async () => {
    resetLoadedMessageCatalogCacheForTest();
    resetCompiledClientI18nCacheForTest();
    resetI18nBundleRegistryForTest();

    const tiers: ClientI18nTier[] = [
      "public",
      "signed-in",
      "admin",
      "account-review",
    ];
    // Load French first across all 4 tiers and record its original top-level subtree object references.
    const originalFrCatalog = await loadMessageCatalog("fr");
    const frSubtrees = new Set<object>();
    for (const value of Object.values(originalFrCatalog)) {
      if (value && typeof value === "object") frSubtrees.add(value);
    }
    expect(frSubtrees.size).toBeGreaterThan(50);
    for (const tier of tiers) {
      await getCompiledClientI18nBundle("fr", tier, { registerForSsr: true });
    }

    // Load all remaining locales across all 4 tiers, pushing French out of every bounded LRU.
    for (const locale of LOCALES) {
      if (locale === "fr") continue;
      for (const tier of tiers) {
        await getCompiledClientI18nBundle(locale, tier, {
          registerForSsr: true,
        });
      }
    }

    expect(loadedMessageCatalogCountForTest()).toBeLessThanOrEqual(
      MAX_LOADED_MESSAGE_CATALOGS,
    );
    expect(compiledClientI18nBaseCacheSizeForTest()).toBeLessThanOrEqual(
      MAX_COMPILED_BASE_CACHE_ENTRIES,
    );
    expect(compiledClientI18nCacheSizeForTest()).toBeLessThanOrEqual(
      MAX_COMPILED_LOCALE_CACHE_ENTRIES,
    );
    const ssrRegistry = getI18nBundleRegistry();
    expect(Object.keys(ssrRegistry).length).toBeLessThanOrEqual(
      MAX_SSR_I18N_REGISTRY_ENTRIES,
    );
    // Zero French bundle IDs remain in globalThis.__SHBS_I18N__, and zero French top-level
    // subtree objects remain referenced anywhere in the SSR registry or compiled caches.
    const retainedFrIds = Object.keys(ssrRegistry).filter((id) =>
      id.startsWith("fr."),
    );
    expect(retainedFrIds).toEqual([]);
    let retainedSubtreeCount = 0;
    for (const bundleMessages of Object.values(ssrRegistry)) {
      for (const val of Object.values(bundleMessages)) {
        if (val && typeof val === "object" && frSubtrees.has(val)) {
          retainedSubtreeCount += 1;
        }
      }
    }
    expect(retainedSubtreeCount).toBe(0);

    // Reloading French after eviction reads a fresh object identity from disk rather than
    // reusing the evicted catalog reference.
    const reloadedFrCatalog = await loadMessageCatalog("fr");
    expect(reloadedFrCatalog).not.toBe(originalFrCatalog);
    resetI18nBundleRegistryForTest();
  });

  it("evicts rare locales' subtrees across compiled caches and SSR registry even when cycling a single tier (signed-in)", async () => {
    resetLoadedMessageCatalogCacheForTest();
    resetCompiledClientI18nCacheForTest();
    resetI18nBundleRegistryForTest();

    const originalFrCatalog = await loadMessageCatalog("fr");
    const frSubtrees = new Set<object>();
    for (const value of Object.values(originalFrCatalog)) {
      if (value && typeof value === "object") frSubtrees.add(value);
    }
    await getCompiledClientI18nBundle("fr", "signed-in", {
      registerForSsr: true,
    });

    // Cycle ONLY `signed-in` across the remaining 7 locales (total 8 < 16).
    for (const locale of LOCALES) {
      if (locale === "fr") continue;
      await getCompiledClientI18nBundle(locale, "signed-in", {
        registerForSsr: true,
      });
    }

    const ssrRegistry = getI18nBundleRegistry();
    expect(
      Object.keys(ssrRegistry).filter((id) => id.startsWith("fr.")),
    ).toEqual([]);
    let retainedSubtreeCount = 0;
    for (const bundleMessages of Object.values(ssrRegistry)) {
      for (const val of Object.values(bundleMessages)) {
        if (val && typeof val === "object" && frSubtrees.has(val)) {
          retainedSubtreeCount += 1;
        }
      }
    }
    expect(retainedSubtreeCount).toBe(0);
    expect(compiledClientI18nBaseCacheSizeForTest()).toBeLessThanOrEqual(
      MAX_LOADED_MESSAGE_CATALOGS,
    );
    expect(compiledClientI18nCacheSizeForTest()).toBeLessThanOrEqual(
      MAX_LOADED_MESSAGE_CATALOGS,
    );
    resetI18nBundleRegistryForTest();
  });

  it("protects concurrent SSR renders awaiting overrides from registry eviction", async () => {
    resetLoadedMessageCatalogCacheForTest();
    resetCompiledClientI18nCacheForTest();
    resetI18nBundleRegistryForTest();

    const frOverrides = deferred<MessageOverrideRow[]>();
    mocks.findMany.mockImplementation(({ where }) => {
      if (where.locale === "fr") return frOverrides.promise;
      return Promise.resolve([]);
    });

    // Start French SSR bundle preparation whose DB override read is held.
    const frPending = prepareRootClientI18nBundle("fr", "signed-in");

    // While French awaits Postgres, rotate every other locale through all 4 tiers.
    const tiers: ClientI18nTier[] = [
      "public",
      "signed-in",
      "admin",
      "account-review",
    ];
    for (const locale of LOCALES) {
      if (locale === "fr") continue;
      for (const tier of tiers) {
        await getCompiledClientI18nBundle(locale, tier, {
          registerForSsr: true,
        });
      }
    }

    frOverrides.resolve([{ key: "common.save", value: "Enregistrer custom" }]);
    const frBundle = await frPending;

    // Right when prepareRootClientI18nBundle returns, French MUST be present in globalThis.__SHBS_I18N__.
    const ssrRegistry = getI18nBundleRegistry();
    expect(ssrRegistry[frBundle.bundleId]).toBeDefined();

    // Even if subsequent SSR registrations evict French from globalThis.__SHBS_I18N__
    // before a delayed server render reads it, server-side resolveI18nBundleMessages
    // recovers it synchronously.
    delete getI18nBundleRegistry()[frBundle.bundleId];
    expect(getI18nBundleRegistry()[frBundle.bundleId]).toBeUndefined();
    const recovered = resolveI18nBundleMessages(frBundle.bundleId);
    expect(recovered).toBeDefined();
    expect(
      (recovered as Record<string, Record<string, string>>).common?.save,
    ).toBeTruthy();
    resetI18nBundleRegistryForTest();
  });
});
