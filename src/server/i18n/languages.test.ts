import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseScope } from "~/server/db-scope";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
}));

vi.mock("~/server/db", () => ({
  db: { language: { findMany: mocks.findMany } },
}));

import {
  invalidateLanguagesCache,
  listLanguages,
  setLanguagesCacheEnabledForTest,
} from "./languages";

describe("languages TTL cache coherency", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.findMany.mockReset();
    setLanguagesCacheEnabledForTest(true);
  });

  afterEach(() => {
    setLanguagesCacheEnabledForTest(false);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("caches within 30s TTL, expires cleanly, bypasses databaseScope, and never caches DB failures", async () => {
    mocks.findMany
      .mockResolvedValueOnce([
        { code: "fr", label: "Français", builtIn: false, enabled: true, sortOrder: 1 },
      ])
      .mockResolvedValueOnce([
        { code: "de", label: "Deutsch", builtIn: false, enabled: true, sortOrder: 1 },
      ]);

    const first = await listLanguages();
    expect(first.some((l) => l.code === "fr")).toBe(true);
    const hit = await listLanguages();
    expect(hit.some((l) => l.code === "fr")).toBe(true);
    expect(mocks.findMany).toHaveBeenCalledTimes(1);

    // Scoped tx bypasses cache.
    const scoped = await databaseScope.run({} as never, () => listLanguages());
    expect(scoped.some((l) => l.code === "de")).toBe(true);
    expect(mocks.findMany).toHaveBeenCalledTimes(2);

    // TTL expiration reloads.
    vi.advanceTimersByTime(30_001);
    mocks.findMany.mockRejectedValueOnce(new Error("db down"));
    const fallback = await listLanguages();
    expect(fallback.some((l) => l.code === "en")).toBe(true);

    // Failed read was NOT cached; subsequent read hits DB.
    mocks.findMany.mockResolvedValueOnce([
      { code: "es", label: "Español", builtIn: false, enabled: true, sortOrder: 1 },
    ]);
    const recovered = await listLanguages();
    expect(recovered.some((l) => l.code === "es")).toBe(true);
  });

  it("prevents slow in-flight reads from poisoning cache after invalidation and shares state via globalThis", async () => {
    let resolveSlow!: (rows: unknown[]) => void;
    mocks.findMany
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      )
      .mockResolvedValueOnce([
        { code: "ja", label: "日本語", builtIn: false, enabled: true, sortOrder: 1 },
      ]);

    const pending = listLanguages();
    invalidateLanguagesCache();
    resolveSlow([
      { code: "fr", label: "Français", builtIn: false, enabled: true, sortOrder: 1 },
    ]);
    expect((await pending).some((l) => l.code === "fr")).toBe(true);

    // Next read must fetch fresh DB rows instead of serving stale "fr".
    const fresh = await listLanguages();
    expect(fresh.some((l) => l.code === "ja")).toBe(true);
    expect(fresh.some((l) => l.code === "fr")).toBe(false);
    expect(mocks.findMany).toHaveBeenCalledTimes(2);

    // Cross-module globalThis sharing.
    vi.resetModules();
    const otherMod = await import("./languages");
    const cachedFromOther = await otherMod.listLanguages();
    expect(cachedFromOther.some((l) => l.code === "ja")).toBe(true);
    expect(mocks.findMany).toHaveBeenCalledTimes(2);
    otherMod.invalidateLanguagesCache();

    mocks.findMany.mockResolvedValueOnce([
      { code: "ko", label: "한국어", builtIn: false, enabled: true, sortOrder: 1 },
    ]);
    expect((await listLanguages()).some((l) => l.code === "ko")).toBe(true);
    expect(mocks.findMany).toHaveBeenCalledTimes(3);
  });
});
