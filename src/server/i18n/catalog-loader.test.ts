import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsModule from "node:fs";
import type * as FsPromisesModule from "node:fs/promises";

const spies = vi.hoisted(() => ({
  readFile: vi.fn<(filePath: string) => Promise<string>>(),
  readFileSync: vi.fn<(filePath: string) => string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    readFileSync: (filePath: FsModule.PathOrFileDescriptor) =>
      spies.readFileSync(typeof filePath === "string" ? filePath : ""),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    readFile: (filePath: Parameters<typeof FsPromisesModule.readFile>[0]) =>
      spies.readFile(typeof filePath === "string" ? filePath : ""),
  };
});

import {
  MAX_LOADED_MESSAGE_CATALOGS,
  loadMessageCatalog,
  loadMessageCatalogSync,
  loadedMessageCatalogCountForTest,
  resetLoadedMessageCatalogCacheForTest,
} from "./catalog-loader";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("catalog-loader shared globalThis LRU", () => {
  beforeEach(() => {
    resetLoadedMessageCatalogCacheForTest();
    spies.readFile.mockReset();
    spies.readFileSync.mockReset();
    spies.readFile.mockImplementation(async (filePath) =>
      JSON.stringify({ marker: filePath }),
    );
    spies.readFileSync.mockImplementation((filePath) =>
      JSON.stringify({ marker: `sync:${filePath}` }),
    );
  });

  afterEach(() => {
    resetLoadedMessageCatalogCacheForTest();
  });

  it("coalesces concurrent async cold reads onto a single disk read and shared object", async () => {
    const read = deferred<string>();
    spies.readFile.mockReturnValueOnce(read.promise);

    const p1 = loadMessageCatalog("en");
    const p2 = loadMessageCatalog("en");
    expect(spies.readFile).toHaveBeenCalledTimes(1);

    read.resolve(JSON.stringify({ common: { save: "Save" } }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
    expect(loadedMessageCatalogCountForTest()).toBe(1);
  });

  it("reuses the winning synchronous catalog object when sync populates cache while async read is in flight", async () => {
    const asyncRead = deferred<string>();
    spies.readFile.mockReturnValueOnce(asyncRead.promise);

    const asyncPending = loadMessageCatalog("zh");
    expect(spies.readFile).toHaveBeenCalledTimes(1);

    // Sync caller completes before the async read finishes.
    const syncCatalog = loadMessageCatalogSync("zh");
    expect(spies.readFileSync).toHaveBeenCalledTimes(1);

    // Async read completes later — must reuse syncCatalog without replacing it.
    asyncRead.resolve(JSON.stringify({ marker: "late-async" }));
    const asyncResult = await asyncPending;
    expect(asyncResult).toBe(syncCatalog);
    expect(await loadMessageCatalog("zh")).toBe(syncCatalog);
  });

  it("recovers cleanly after a failed read without poisoning cache or inFlight map", async () => {
    spies.readFile.mockRejectedValueOnce(new Error("EIO"));
    await expect(loadMessageCatalog("fr")).rejects.toThrow("EIO");
    expect(loadedMessageCatalogCountForTest()).toBe(0);

    const recovered = await loadMessageCatalog("fr");
    expect(recovered).toHaveProperty("marker");
    expect(spies.readFile).toHaveBeenCalledTimes(2);
    expect(loadedMessageCatalogCountForTest()).toBe(1);
  });

  it("evicts least-recently-used locales strictly in LRU order after recency refresh", async () => {
    expect(MAX_LOADED_MESSAGE_CATALOGS).toBe(4);
    await loadMessageCatalog("en");
    await loadMessageCatalog("zh");
    await loadMessageCatalog("es");
    await loadMessageCatalog("ja");
    expect(spies.readFile).toHaveBeenCalledTimes(4);

    // Touch "en" so "zh" becomes the least-recently-used entry.
    await loadMessageCatalog("en");
    expect(spies.readFile).toHaveBeenCalledTimes(4);

    // Loading a 5th locale ("ko") must evict "zh" while keeping "en" warm.
    await loadMessageCatalog("ko");
    expect(loadedMessageCatalogCountForTest()).toBe(4);
    expect(spies.readFile).toHaveBeenCalledTimes(5);

    // "en" is still cached (0 new disk reads), whereas "zh" was evicted (1 new disk read).
    await loadMessageCatalog("en");
    expect(spies.readFile).toHaveBeenCalledTimes(5);
    await loadMessageCatalog("zh");
    expect(spies.readFile).toHaveBeenCalledTimes(6);
  });
});
