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
});
