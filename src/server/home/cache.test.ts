import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseScope } from "~/server/db-scope";
import {
  invalidateHomeCache,
  readCachedHomeData,
  setHomeCacheEnabledForTest,
} from "./cache";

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
});
