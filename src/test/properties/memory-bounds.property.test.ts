import { afterEach, describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  getI18nBundleRegistry,
  MAX_SSR_I18N_REGISTRY_ENTRIES,
  registerI18nBundle,
} from "~/i18n/apply-overrides";
import { resolveDatabasePoolMax } from "~/server/db";
import {
  HOME_IMAGE_CACHE_MAX_BYTES,
  HOME_IMAGE_CACHE_MAX_ENTRIES,
  homeImageCacheStatsForTest,
  readHomeImageWithCache,
  setHomeImageCacheEnabledForTest,
} from "~/server/home/image-cache";
import {
  MAX_COMPILED_LOCALE_CACHE_ENTRIES,
  compiledClientI18nCacheSizeForTest,
  getCompiledClientI18nBundle,
  isKnownClientI18nLocale,
  resetCompiledClientI18nCacheForTest,
  type ClientI18nTier,
} from "~/server/i18n/client-bundle";
import {
  MAX_LOADED_MESSAGE_CATALOGS,
  loadMessageCatalog,
  loadedMessageCatalogCountForTest,
  resetLoadedMessageCatalogCacheForTest,
} from "~/server/i18n/catalog-loader";
import { LOCALES } from "~/i18n/config";
import {
  MAX_CACHED_OVERRIDE_LOCALES,
  messageOverridesCacheSizeForTest,
  setCachedMessageOverrides,
  setMessageOverridesCacheEnabledForTest,
} from "~/server/i18n/message-overrides-cache";
import {
  rateLimit,
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";

describe("memory bounds and OOM-resilience properties", () => {
  afterEach(() => {
    setHomeImageCacheEnabledForTest(false);
    setMessageOverridesCacheEnabledForTest(false);
    resetCompiledClientI18nCacheForTest();
    resetLoadedMessageCatalogCacheForTest();
    resetRateLimitsForTest();
  });

  it("never grows globalThis.__SHBS_I18N__ past MAX_SSR_I18N_REGISTRY_ENTRIES under arbitrary bundle IDs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 32 }), {
          minLength: 1,
          maxLength: 160,
        }),
        (ids) => {
          const registry = getI18nBundleRegistry();
          for (const key of Object.keys(registry)) delete registry[key];
          for (const id of ids) {
            if (id === "__proto__" || id === "constructor" || id === "prototype")
              continue;
            registerI18nBundle(id, {});
            expect(Object.keys(registry).length).toBeLessThanOrEqual(
              MAX_SSR_I18N_REGISTRY_ENTRIES,
            );
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("keeps compiled client i18n locale cache bounded and fast-rejects invalid locale slugs", async () => {
    const tiers: ClientI18nTier[] = [
      "public",
      "signed-in",
      "admin",
      "account-review",
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            locale: fc.stringMatching(/^atk[0-9]{4,10}$/),
            tier: fc.constantFrom(...tiers),
          }),
          { minLength: MAX_COMPILED_LOCALE_CACHE_ENTRIES + 8, maxLength: MAX_COMPILED_LOCALE_CACHE_ENTRIES + 24 },
        ),
        async (requests) => {
          resetCompiledClientI18nCacheForTest();
          for (const { locale, tier } of requests) {
            expect(await isKnownClientI18nLocale(locale)).toBe(false);
            await getCompiledClientI18nBundle(locale, tier, {
              registerForSsr: false,
            });
            expect(compiledClientI18nCacheSizeForTest()).toBeLessThanOrEqual(
              MAX_COMPILED_LOCALE_CACHE_ENTRIES,
            );
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("bounds on-disk message catalog LRU cache to MAX_LOADED_MESSAGE_CATALOGS across arbitrary locale access sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...LOCALES), { minLength: 1, maxLength: 24 }),
        async (sequence) => {
          resetLoadedMessageCatalogCacheForTest();
          for (const locale of sequence) {
            await loadMessageCatalog(locale);
            expect(loadedMessageCatalogCountForTest()).toBeLessThanOrEqual(
              MAX_LOADED_MESSAGE_CATALOGS,
            );
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it("bounds message-overrides cache entries to MAX_CACHED_OVERRIDE_LOCALES under arbitrary locale floods", () => {
    setMessageOverridesCacheEnabledForTest(true);
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z]{2}-[a-z0-9]{2,6}$/), {
          minLength: 1,
          maxLength: 120,
        }),
        (locales) => {
          setMessageOverridesCacheEnabledForTest(true);
          for (const locale of locales) {
            setCachedMessageOverrides(locale, [{ key: "nav.home", value: "x" }]);
            expect(messageOverridesCacheSizeForTest()).toBeLessThanOrEqual(
              MAX_CACHED_OVERRIDE_LOCALES,
            );
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("never exceeds HomeImage cache byte-budget or entry cap across arbitrary upload sizes and IDs", async () => {
    setHomeImageCacheEnabledForTest(true);
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^img_[a-z0-9]{1,8}$/),
            size: fc.integer({ min: 1, max: 3 * 1024 * 1024 }),
          }),
          { minLength: 1, maxLength: 40 },
        ),
        async (ops) => {
          setHomeImageCacheEnabledForTest(true);
          for (const { id, size } of ops) {
            await readHomeImageWithCache(id, async () => ({
              data: new Uint8Array(size),
              mimeType: "image/png",
            }));
            const stats = homeImageCacheStatsForTest();
            expect(stats.bytes).toBeLessThanOrEqual(HOME_IMAGE_CACHE_MAX_BYTES);
            expect(stats.entries).toBeLessThanOrEqual(
              HOME_IMAGE_CACHE_MAX_ENTRIES,
            );
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("always resolves DATABASE_POOL_MAX into a safe integer in [1, 50]", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 24 }), { nil: undefined }),
        (raw) => {
          const resolved = resolveDatabasePoolMax(raw);
          expect(Number.isSafeInteger(resolved)).toBe(true);
          expect(resolved).toBeGreaterThanOrEqual(1);
          expect(resolved).toBeLessThanOrEqual(50);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("bounds rate-limit entries and handles arbitrary oversized attacker keys deterministically", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 100, maxLength: 1024 }), {
          minLength: 1,
          maxLength: 50,
        }),
        (keys) => {
          resetRateLimitsForTest("signin");
          for (const raw of keys) {
            const k = `signin:id:${raw}`;
            const first = rateLimit(k, { max: 1, windowMs: 60_000 });
            const second = rateLimit(k, { max: 1, windowMs: 60_000 });
            expect(second.ok).toBe(false);
            if (!first.ok) {
              // Duplicate key already hit max=1 in an earlier iteration.
              expect(first.remaining).toBe(0);
            }
          }
          expect(rateLimitEntryCountForTest("signin")).toBeLessThanOrEqual(
            new Set(keys).size,
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});
