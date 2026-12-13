import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getCachedMessageOverrides,
  invalidateMessageOverridesCache,
  readCachedMessageOverrides,
  setMessageOverridesCacheEnabledForTest,
  type MessageOverrideRow,
} from "./message-overrides-cache";

describe("message-overrides TTL cache coherency", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setMessageOverridesCacheEnabledForTest(true);
  });

  afterEach(() => {
    setMessageOverridesCacheEnabledForTest(false);
    vi.useRealTimers();
  });

  it("rejects stale in-flight fills for the invalidated locale or global invalidation while isolating other locales", async () => {
    let resolveEn!: (rows: MessageOverrideRow[]) => void;
    let resolveZh!: (rows: MessageOverrideRow[]) => void;

    const slowEn = readCachedMessageOverrides(
      "en",
      () => new Promise<MessageOverrideRow[]>((r) => { resolveEn = r; }),
    );
    const slowZh = readCachedMessageOverrides(
      "zh",
      () => new Promise<MessageOverrideRow[]>((r) => { resolveZh = r; }),
    );

    // Invalidating only "zh" must reject slowZh's fill without rejecting slowEn's fill.
    invalidateMessageOverridesCache("zh");
    resolveEn([{ key: "nav.home", value: "Home v1" }]);
    resolveZh([{ key: "nav.home", value: "首页 v1" }]);
    expect(await slowEn).toEqual([{ key: "nav.home", value: "Home v1" }]);
    expect(await slowZh).toEqual([{ key: "nav.home", value: "首页 v1" }]);

    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "nav.home", value: "Home v1" },
    ]);
    expect(getCachedMessageOverrides("zh")).toBeNull();

    // Global invalidation rejects an in-flight fill for any locale.
    let resolveFr!: (rows: MessageOverrideRow[]) => void;
    const slowFr = readCachedMessageOverrides(
      "fr",
      () => new Promise<MessageOverrideRow[]>((r) => { resolveFr = r; }),
    );
    invalidateMessageOverridesCache();
    resolveFr([{ key: "nav.home", value: "Accueil v1" }]);
    expect(await slowFr).toEqual([{ key: "nav.home", value: "Accueil v1" }]);
    expect(getCachedMessageOverrides("fr")).toBeNull();
    expect(getCachedMessageOverrides("en")).toBeNull();
  });

  it("shares state and generation counters on globalThis across separate module instances", async () => {
    await readCachedMessageOverrides("en", async () => [
      { key: "a", value: "1" },
    ]);
    vi.resetModules();
    const otherMod = await import("./message-overrides-cache");
    expect(otherMod.getCachedMessageOverrides("en")).toEqual([
      { key: "a", value: "1" },
    ]);
    otherMod.invalidateMessageOverridesCache("en");
    expect(getCachedMessageOverrides("en")).toBeNull();
  });
});
