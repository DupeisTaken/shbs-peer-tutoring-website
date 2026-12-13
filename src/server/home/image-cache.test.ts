import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toResponseBytes } from "~/server/binary-body";
import {
  HOME_IMAGE_CACHE_MAX_BYTES,
  HOME_IMAGE_CACHE_MAX_ENTRIES,
  HOME_IMAGE_CACHE_TTL_MS,
  homeImageCacheStatsForTest,
  invalidateHomeImageCache,
  readHomeImageWithCache,
  setHomeImageCacheEnabledForTest,
  type CachedHomeImage,
} from "./image-cache";

function makeImage(size: number, fill = 0x42): CachedHomeImage {
  const data = Buffer.alloc(size, fill);
  return { data, mimeType: "image/png" };
}

describe("home image cache & zero-copy binary helper", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setHomeImageCacheEnabledForTest(true);
  });

  afterEach(() => {
    setHomeImageCacheEnabledForTest(false);
    vi.useRealTimers();
  });

  it("coalesces concurrent singleflight reads for the same image ID into one DB load", async () => {
    let release!: () => void;
    const loader = vi.fn(
      () =>
        new Promise<CachedHomeImage>((resolve) => {
          release = () => resolve(makeImage(4096));
        }),
    );

    const pending = Array.from({ length: 25 }, () =>
      readHomeImageWithCache("img_hot", loader),
    );
    expect(loader).toHaveBeenCalledTimes(1);
    release();

    const results = await Promise.all(pending);
    for (const row of results) {
      expect(row?.data.byteLength).toBe(4096);
    }

    // Subsequent read hits cache without touching loader.
    const cached = await readHomeImageWithCache("img_hot", loader);
    expect(cached?.data.byteLength).toBe(4096);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("enforces hard byte-budget and entry-count ceilings, TTL expiry, and immediate invalidation", async () => {
    const twoMb = 2 * 1024 * 1024;
    for (let i = 0; i < 6; i++) {
      await readHomeImageWithCache(`img_big_${i}`, async () =>
        makeImage(twoMb, i),
      );
      const stats = homeImageCacheStatsForTest();
      expect(stats.bytes).toBeLessThanOrEqual(HOME_IMAGE_CACHE_MAX_BYTES);
      expect(stats.entries).toBeLessThanOrEqual(HOME_IMAGE_CACHE_MAX_ENTRIES);
    }

    // Invalidate one entry immediately.
    invalidateHomeImageCache("img_big_5");
    const reload = vi.fn(async () => makeImage(1024));
    await readHomeImageWithCache("img_big_5", reload);
    expect(reload).toHaveBeenCalledTimes(1);

    // Expire via TTL.
    vi.advanceTimersByTime(HOME_IMAGE_CACHE_TTL_MS + 1);
    await readHomeImageWithCache("img_big_5", reload);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("fences in-flight loads against concurrent delete invalidation", async () => {
    let release!: () => void;
    const staleLoader = vi.fn(
      () =>
        new Promise<CachedHomeImage>((resolve) => {
          release = () => resolve(makeImage(2048));
        }),
    );
    const pending = readHomeImageWithCache("img_race", staleLoader);
    // Admin deletes the image while the DB read is still in flight.
    invalidateHomeImageCache("img_race");
    release();
    await pending;

    // Cache must NOT retain the stale in-flight payload after invalidation.
    expect(homeImageCacheStatsForTest().entries).toBe(0);
    const freshLoader = vi.fn(async () => null);
    expect(await readHomeImageWithCache("img_race", freshLoader)).toBeNull();
    expect(freshLoader).toHaveBeenCalledTimes(1);
  });

  it("toResponseBytes creates a zero-copy view sharing the underlying ArrayBuffer", () => {
    const buf = Buffer.from([1, 2, 3, 4, 5, 6]);
    const view = toResponseBytes(buf);
    expect(view.buffer).toBe(buf.buffer);
    expect(view.byteOffset).toBe(buf.byteOffset);
    expect(view.byteLength).toBe(buf.byteLength);
  });
});
