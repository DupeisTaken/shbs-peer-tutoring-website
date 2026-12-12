import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseScope } from "~/server/db-scope";

const mocks = vi.hoisted(() => ({
  db: { $connect: vi.fn() },
  readProgramTimeZone: vi.fn(),
}));

vi.mock("~/server/db", () => ({ db: mocks.db }));
vi.mock("./time-zone-reader", () => ({
  getProgramTimeZone: mocks.readProgramTimeZone,
}));

import {
  getProgramTimeZone,
  invalidateProgramTimeZoneCache,
  setProgramTimeZoneCacheEnabledForTest,
} from "./time-zone";

describe("program time-zone TTL cache coherency", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.readProgramTimeZone.mockReset();
    setProgramTimeZoneCacheEnabledForTest(true);
  });

  afterEach(() => {
    setProgramTimeZoneCacheEnabledForTest(false);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("caches default db reads within 30s, bypasses injected clients and databaseScope, and prevents stale in-flight fills", async () => {
    mocks.readProgramTimeZone
      .mockResolvedValueOnce("Asia/Shanghai")
      .mockResolvedValueOnce("UTC");

    expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
    expect(await getProgramTimeZone()).toBe("Asia/Shanghai");
    expect(mocks.readProgramTimeZone).toHaveBeenCalledTimes(1);

    // Injected client and databaseScope bypass cache.
    expect(await getProgramTimeZone({} as never)).toBe("UTC");
    expect(mocks.readProgramTimeZone).toHaveBeenCalledTimes(2);
    mocks.readProgramTimeZone.mockResolvedValueOnce("America/New_York");
    expect(
      await databaseScope.run({} as never, () => getProgramTimeZone()),
    ).toBe("America/New_York");

    // Slow in-flight load across invalidation must not repopulate cache.
    invalidateProgramTimeZoneCache();
    let resolveSlow!: (tz: string) => void;
    mocks.readProgramTimeZone
      .mockImplementationOnce(
        () => new Promise<string>((r) => { resolveSlow = r; }),
      )
      .mockResolvedValueOnce("Europe/London");

    const slow = getProgramTimeZone();
    invalidateProgramTimeZoneCache();
    resolveSlow("Asia/Tokyo");
    expect(await slow).toBe("Asia/Tokyo");
    expect(await getProgramTimeZone()).toBe("Europe/London");

    // Cross-module globalThis sharing.
    vi.resetModules();
    const otherMod = await import("./time-zone");
    // Invalidate from sibling module instance.
    otherMod.invalidateProgramTimeZoneCache();
    mocks.readProgramTimeZone.mockResolvedValueOnce("Australia/Sydney");
    expect(await getProgramTimeZone()).toBe("Australia/Sydney");
  });
});
