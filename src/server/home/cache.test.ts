import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseScope } from "~/server/db-scope";
import {
  invalidateHomeCache,
  readCachedHomeData,
  setHomeCacheEnabledForTest,
} from "./cache";
import { getCustomPageBySlug } from "./pages";
import { getSectionBySlug } from "./sections";
import { DEFAULT_LAYOUT, getLandingLayout, getLayout } from "./blocks";

describe("public home/about CMS TTL cache", () => {
  const rootDb = { $connect: vi.fn() };
  const txDb = {};

  beforeEach(() => {
    vi.useFakeTimers();
    setHomeCacheEnabledForTest(true);
  });

  afterEach(() => {
    setHomeCacheEnabledForTest(false);
    vi.useRealTimers();
  });

  it("caches reads on a root Prisma client within TTL and invalidates on mutation", async () => {
    const loader = vi
      .fn<() => Promise<{ v: number }>>()
      .mockResolvedValueOnce({ v: 1 })
      .mockResolvedValueOnce({ v: 2 })
      .mockResolvedValueOnce({ v: 3 });

    expect(await readCachedHomeData(rootDb, "overrides:en", loader, 30_000)).toEqual({
      v: 1,
    });
    expect(await readCachedHomeData(rootDb, "overrides:en", loader, 30_000)).toEqual({
      v: 1,
    });
    expect(loader).toHaveBeenCalledTimes(1);

    // Explicit invalidation clears cached entries immediately.
    invalidateHomeCache();
    expect(await readCachedHomeData(rootDb, "overrides:en", loader, 30_000)).toEqual({
      v: 2,
    });
    expect(loader).toHaveBeenCalledTimes(2);

    // TTL expiration triggers a fresh read.
    vi.advanceTimersByTime(30_001);
    expect(await readCachedHomeData(rootDb, "overrides:en", loader, 30_000)).toEqual({
      v: 3,
    });
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("never caches transaction clients or reads inside an active databaseScope", async () => {
    const loader = vi
      .fn<() => Promise<number>>()
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(3);

    expect(await readCachedHomeData(txDb, "k", loader)).toBe(1);
    expect(await readCachedHomeData(txDb, "k", loader)).toBe(2);
    expect(loader).toHaveBeenCalledTimes(2);

    const scoped = await databaseScope.run(
      {
        actor: "actor-1",
        source: "DIRECT",
        operation: "home.setContent",
      } as never,
      () => readCachedHomeData(rootDb, "k", loader),
    );
    expect(scoped).toBe(3);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("prevents a slow in-flight read started before invalidation from repopulating stale data", async () => {
    let resolveSlow!: (value: { v: number }) => void;
    const slowLoader = vi.fn(
      () =>
        new Promise<{ v: number }>((resolve) => {
          resolveSlow = resolve;
        }),
    );
    const freshLoader = vi.fn(async () => ({ v: 2 }));

    const pending = readCachedHomeData(rootDb, "landing:en", slowLoader, 30_000);
    // Invalidation arrives while the first read is still in flight.
    invalidateHomeCache();
    resolveSlow({ v: 1 });
    expect(await pending).toEqual({ v: 1 });

    // Stale v1 must not have been written to the cache; next read fetches fresh v2.
    expect(await readCachedHomeData(rootDb, "landing:en", freshLoader, 30_000)).toEqual({
      v: 2,
    });
    expect(freshLoader).toHaveBeenCalledTimes(1);

    // Subsequent read hits cached v2.
    expect(await readCachedHomeData(rootDb, "landing:en", freshLoader, 30_000)).toEqual({
      v: 2,
    });
    expect(freshLoader).toHaveBeenCalledTimes(1);
  });

  it("preserves both entries on concurrent first-time misses for the same db client", async () => {
    let resolveA!: (v: string) => void;
    let resolveB!: (v: string) => void;
    const pA = readCachedHomeData(
      rootDb,
      "key-a",
      () => new Promise<string>((r) => { resolveA = r; }),
      30_000,
    );
    const pB = readCachedHomeData(
      rootDb,
      "key-b",
      () => new Promise<string>((r) => { resolveB = r; }),
      30_000,
    );
    resolveA("A");
    resolveB("B");
    expect(await Promise.all([pA, pB])).toEqual(["A", "B"]);

    const loaderA = vi.fn(async () => "A2");
    const loaderB = vi.fn(async () => "B2");
    expect(await readCachedHomeData(rootDb, "key-a", loaderA, 30_000)).toBe("A");
    expect(await readCachedHomeData(rootDb, "key-b", loaderB, 30_000)).toBe("B");
    expect(loaderA).not.toHaveBeenCalled();
    expect(loaderB).not.toHaveBeenCalled();
  });

  it("shares cache state and generation counters on globalThis across separate module instances", async () => {
    const freshLoader = vi.fn(async () => ({ v: 10 }));
    expect(await readCachedHomeData(rootDb, "shared", freshLoader, 30_000)).toEqual({
      v: 10,
    });

    vi.resetModules();
    const otherInstance = await import("./cache");
    const otherLoader = vi.fn(async () => ({ v: 20 }));
    // Sees the entry written by the first module instance.
    expect(
      await otherInstance.readCachedHomeData(rootDb, "shared", otherLoader, 30_000),
    ).toEqual({ v: 10 });
    expect(otherLoader).not.toHaveBeenCalled();

    // Invalidation from the second instance invalidates the first instance too.
    otherInstance.invalidateHomeCache();
    expect(await readCachedHomeData(rootDb, "shared", otherLoader, 30_000)).toEqual({
      v: 20,
    });
    expect(otherLoader).toHaveBeenCalledTimes(1);
  });

  it("never evicts hot CMS entries on unauthenticated 404 customPage/section slug lookups (#1215)", async () => {
    const hotLoaders = {
      overrides: vi.fn(async () => ({ hero: "Welcome" })),
      news: vi.fn(async () => [{ id: "n1" }]),
      sections: vi.fn(async () => [{ id: "s1" }]),
      navPages: vi.fn(async () => [{ slug: "about-us", label: "About" }]),
    };

    const cmsDb = {
      $connect: vi.fn(),
      customPage: { findUnique: vi.fn(async () => null) },
      landingSection: { findUnique: vi.fn(async () => null) },
    };

    // Populate hot CMS keys first.
    await readCachedHomeData(cmsDb, "overrides:en", hotLoaders.overrides, 30_000);
    await readCachedHomeData(cmsDb, "news:en", hotLoaders.news, 30_000);
    await readCachedHomeData(cmsDb, "sections:en", hotLoaders.sections, 30_000);
    await readCachedHomeData(cmsDb, "navPages:en", hotLoaders.navPages, 30_000);

    // Flood with 300 distinct nonexistent /p/<slug> lookups (both customPage & section miss).
    for (let i = 0; i < 300; i++) {
      expect(await getCustomPageBySlug(cmsDb as never, `missing-${i}`, "en")).toBeNull();
      expect(await getSectionBySlug(cmsDb as never, `missing-${i}`, "en")).toBeNull();
    }

    // All hot CMS entries must still be cache hits with zero reloads.
    expect(
      await readCachedHomeData(cmsDb, "overrides:en", hotLoaders.overrides, 30_000),
    ).toEqual({ hero: "Welcome" });
    expect(
      await readCachedHomeData(cmsDb, "news:en", hotLoaders.news, 30_000),
    ).toEqual([{ id: "n1" }]);
    expect(
      await readCachedHomeData(cmsDb, "sections:en", hotLoaders.sections, 30_000),
    ).toEqual([{ id: "s1" }]);
    expect(
      await readCachedHomeData(cmsDb, "navPages:en", hotLoaders.navPages, 30_000),
    ).toEqual([{ slug: "about-us", label: "About" }]);

    expect(hotLoaders.overrides).toHaveBeenCalledTimes(1);
    expect(hotLoaders.news).toHaveBeenCalledTimes(1);
    expect(hotLoaders.sections).toHaveBeenCalledTimes(1);
    expect(hotLoaders.navPages).toHaveBeenCalledTimes(1);
  });

  it("protects recently-hit hot entries via LRU eviction when >256 distinct non-null entries are cached (#1215)", async () => {
    const hotLoader = vi.fn(async () => "hot-value");
    await readCachedHomeData(rootDb, "hot:key", hotLoader, 30_000);

    for (let i = 0; i < 300; i++) {
      // Touch the hot key periodically so LRU retains it ahead of cold entries.
      if (i % 100 === 0) {
        expect(await readCachedHomeData(rootDb, "hot:key", hotLoader, 30_000)).toBe(
          "hot-value",
        );
      }
      await readCachedHomeData(rootDb, `cold:${i}`, async () => `v-${i}`, 30_000);
    }

    expect(await readCachedHomeData(rootDb, "hot:key", hotLoader, 30_000)).toBe(
      "hot-value",
    );
    expect(hotLoader).toHaveBeenCalledTimes(1);
  });

  it("isolates caller fallbacks in getLayout without caching one caller's fallback under the shared ownerKey (#1215)", async () => {
    const layoutDb = {
      $connect: vi.fn(),
      pageLayout: {
        findUnique: vi.fn(async () => null),
      },
    };

    // First call passes empty default fallback []; second call (getLandingLayout) passes DEFAULT_LAYOUT.
    expect(await getLayout(layoutDb as never, "landing", [])).toEqual([]);
    expect(await getLandingLayout(layoutDb as never)).toEqual(DEFAULT_LAYOUT);
    // Reverse order check with another custom fallback.
    const customFallback = [
      { id: "custom-1", type: "RICH_TEXT" as const, text: { en: "Hi" } },
    ];
    expect(await getLayout(layoutDb as never, "landing", customFallback)).toEqual(
      customFallback,
    );
    // All three calls share the single cached `null` miss row.
    expect(layoutDb.pageLayout.findUnique).toHaveBeenCalledTimes(1);
  });
});
