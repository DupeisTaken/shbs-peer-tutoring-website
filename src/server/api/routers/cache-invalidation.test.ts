/**
 * Verifies post-commit cache invalidation via deferUntilCommit across home,
 * i18n, and localization routers (committed vs rolled-back vs failed resolver
 * vs nested afterCommitScope). Zero-DB unit harness exercising real tRPC
 * middleware and runAuditedMutation transaction boundaries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import {
  afterCommitScope,
  databaseScope,
  flushCommittedEffects,
} from "~/server/db-scope";
import {
  readCachedHomeData,
  setHomeCacheEnabledForTest,
} from "~/server/home/cache";
import {
  getCachedMessageOverrides,
  setCachedMessageOverrides,
  setMessageOverridesCacheEnabledForTest,
} from "~/server/i18n/message-overrides-cache";

const mocks = vi.hoisted(() => ({
  languageFindMany: vi.fn(),
  authSession: null as Session | null,
}));

vi.mock("~/server/auth", () => ({
  auth: async () => mocks.authSession,
}));

vi.mock("~/server/db", () => ({
  db: {
    language: {
      findMany: mocks.languageFindMany,
    },
  },
}));

import {
  listLanguages,
  setLanguagesCacheEnabledForTest,
} from "~/server/i18n/languages";
import { createCaller } from "~/server/api/root";

const adminSession: Session = {
  user: {
    id: "admin-1",
    name: "Admin User",
    email: "admin@example.test",
  },
  role: "HEAD",
  tutorId: null,
  sessionVersion: 0,
  historyAccessRevision: 0,
  expires: "2099-01-01T00:00:00Z",
};

function makeMockDb(options: {
  onBeforeCommit?: () => Promise<void> | void;
  failCommit?: boolean;
  homeNewsUpdateNotFound?: boolean;
} = {}) {
  const tx: Record<string, unknown> = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "admin-1",
        name: "Admin User",
        role: "HEAD",
        tutorId: null,
        tutorAccessRevoked: false,
        crewStatus: null,
        canTranslate: true,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        sessionVersion: 0,
        historyAccessRevision: 0,
        schoolDeparture: null,
      }),
    },
    auditLog: {
      create: vi.fn().mockImplementation(async () => {
        await options.onBeforeCommit?.();
        if (options.failCommit) {
          throw new Error("Simulated commit rollback");
        }
        return { id: "audit-1" };
      }),
    },
    pageLayout: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({ id: "layout-1" }),
      update: vi.fn().mockResolvedValue({ ownerKey: "landing" }),
    },
    homeContent: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({ id: "hc-1" }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    newsPost: {
      findUnique: vi.fn().mockResolvedValue(
        options.homeNewsUpdateNotFound ? null : { id: "news-1", pinned: false },
      ),
      update: vi.fn().mockResolvedValue({ id: "news-1" }),
    },
    newsTranslation: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    landingSectionTranslation: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    customPage: {
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({ id: "page-1" }),
    },
    policyDocument: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    policyArchive: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    language: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      aggregate: vi.fn().mockResolvedValue({ _max: { sortOrder: 10 } }),
      create: vi.fn().mockResolvedValue({ code: "fr", label: "Français" }),
      upsert: vi.fn().mockResolvedValue({ code: "fr", enabled: true }),
      update: vi.fn().mockResolvedValue({ code: "fr", sortOrder: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    messageOverride: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({ id: "mo-1" }),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    translationDraft: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "draft-1" }),
    },
    translationWriteLock: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    translationWriteReceipt: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({ id: "receipt-1" }),
    },
  };

  const rootDb = {
    ...tx,
    $connect: vi.fn(),
    $transaction: vi.fn(
      async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    ),
  };
  return { rootDb, tx };
}

beforeEach(() => {
  vi.clearAllMocks();
  setHomeCacheEnabledForTest(true);
  setLanguagesCacheEnabledForTest(true);
  setMessageOverridesCacheEnabledForTest(true);
  mocks.languageFindMany.mockResolvedValue([
    { code: "pt-BR", label: "Português", builtIn: false, enabled: true, sortOrder: 1 },
  ]);
});

afterEach(() => {
  setHomeCacheEnabledForTest(false);
  setLanguagesCacheEnabledForTest(false);
  setMessageOverridesCacheEnabledForTest(false);
  vi.restoreAllMocks();
});

describe("post-commit cache invalidation via deferUntilCommit", () => {
  it("keeps home cache warm pre-commit, invalidates after commit, and leaves warm on rollback or failed resolver", async () => {
    const cacheDb = { $connect: vi.fn() };
    const warmLoader = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("v1")
      .mockResolvedValueOnce("v2");
    expect(await readCachedHomeData(cacheDb, "k", warmLoader, 30_000)).toBe("v1");

    // Committed home.setContent: concurrent outside-tx reader must see warm cache during auditLog.create (pre-commit) and invalidated cache post-commit.
    let preCommitRead = "";
    const { rootDb } = makeMockDb({
      onBeforeCommit: async () => {
        preCommitRead = await databaseScope.exit(() =>
          readCachedHomeData(cacheDb, "k", warmLoader, 30_000),
        );
      },
    });
    const caller = createCaller({
      db: rootDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await caller.home.setContent({
      locale: "en",
      key: "heroTitle",
      value: "Updated Title",
    });
    expect(preCommitRead).toBe("v1");
    expect(warmLoader).toHaveBeenCalledTimes(1);
    // Post-commit: cache was invalidated, so next read fetches v2.
    expect(await readCachedHomeData(cacheDb, "k", warmLoader, 30_000)).toBe("v2");
    expect(warmLoader).toHaveBeenCalledTimes(2);

    // Rolled-back home.setContent must NOT invalidate cache.
    const { rootDb: rollbackDb } = makeMockDb({ failCommit: true });
    const rollbackCaller = createCaller({
      db: rollbackDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await expect(
      rollbackCaller.home.setContent({
        locale: "en",
        key: "heroTitle",
        value: "Will Roll Back",
      }),
    ).rejects.toThrow("Simulated commit rollback");
    expect(await readCachedHomeData(cacheDb, "k", warmLoader, 30_000)).toBe("v2");
    expect(warmLoader).toHaveBeenCalledTimes(2);

    // Failed resolver (NOT_FOUND -> { ok: false }) must NOT invalidate cache.
    const { rootDb: notFoundDb } = makeMockDb({ homeNewsUpdateNotFound: true });
    const notFoundCaller = createCaller({
      db: notFoundDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await expect(
      notFoundCaller.home.updateNews({ id: "missing", pinned: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await readCachedHomeData(cacheDb, "k", warmLoader, 30_000)).toBe("v2");
    expect(warmLoader).toHaveBeenCalledTimes(2);
  });

  it("defers i18n cache invalidations until commit across addLanguage and deleteLanguage and preserves cache on rollback", async () => {
    // Warm languages, message-overrides, and home caches.
    const homeCacheDb = { $connect: vi.fn() };
    const homeLoader = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("home-v1")
      .mockResolvedValueOnce("home-v2");
    expect(await readCachedHomeData(homeCacheDb, "k", homeLoader, 30_000)).toBe(
      "home-v1",
    );
    await listLanguages();
    setCachedMessageOverrides("pt-BR", [{ key: "nav.home", value: "Início" }]);
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(1);

    let preCommitLangCalls = 0;
    let preCommitOverrides: unknown;
    let preCommitHome = "";
    const { rootDb } = makeMockDb({
      onBeforeCommit: async () => {
        await databaseScope.exit(async () => {
          await listLanguages();
          preCommitLangCalls = mocks.languageFindMany.mock.calls.length;
          preCommitOverrides = getCachedMessageOverrides("pt-BR");
          preCommitHome = await readCachedHomeData(
            homeCacheDb,
            "k",
            homeLoader,
            30_000,
          );
        });
      },
    });
    const caller = createCaller({
      db: rootDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await caller.i18n.deleteLanguage({ code: "pt-BR" });

    // Pre-commit: all three caches remained warm.
    expect(preCommitLangCalls).toBe(1);
    expect(preCommitOverrides).toEqual([{ key: "nav.home", value: "Início" }]);
    expect(preCommitHome).toBe("home-v1");

    // Post-commit: languages, overrides, and home caches were all invalidated.
    expect(getCachedMessageOverrides("pt-BR")).toBeNull();
    await listLanguages();
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(2);
    expect(await readCachedHomeData(homeCacheDb, "k", homeLoader, 30_000)).toBe(
      "home-v2",
    );
    expect(homeLoader).toHaveBeenCalledTimes(2);

    // Rollback on deleteLanguage leaves home, languages, and overrides caches warm.
    setCachedMessageOverrides("pt-BR", [{ key: "nav.home", value: "Início" }]);
    const { rootDb: deleteRollbackDb } = makeMockDb({ failCommit: true });
    const deleteRollbackCaller = createCaller({
      db: deleteRollbackDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await expect(
      deleteRollbackCaller.i18n.deleteLanguage({ code: "pt-BR" }),
    ).rejects.toThrow("Simulated commit rollback");
    expect(getCachedMessageOverrides("pt-BR")).toEqual([
      { key: "nav.home", value: "Início" },
    ]);
    expect(await readCachedHomeData(homeCacheDb, "k", homeLoader, 30_000)).toBe(
      "home-v2",
    );
    expect(homeLoader).toHaveBeenCalledTimes(2);

    // Rollback on addLanguage leaves languages cache warm.
    const { rootDb: rollbackDb } = makeMockDb({ failCommit: true });
    const rollbackCaller = createCaller({
      db: rollbackDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await expect(
      rollbackCaller.i18n.addLanguage({ code: "vi", label: "Tiếng Việt" }),
    ).rejects.toThrow("Simulated commit rollback");
    await listLanguages();
    expect(mocks.languageFindMany).toHaveBeenCalledTimes(2);
  });

  it("defers localization.setString invalidation until commit and respects nested outer transactions", async () => {
    setCachedMessageOverrides("en", [{ key: "common.save", value: "Old Save" }]);
    let preCommitCached: unknown;
    const { rootDb, tx } = makeMockDb({
      onBeforeCommit: () => {
        preCommitCached = databaseScope.exit(() =>
          getCachedMessageOverrides("en"),
        );
      },
    });
    const caller = createCaller({
      db: rootDb as never,
      headers: new Headers(),
      session: adminSession,
    });

    // Nested inside an outer transaction (modeling translationReview.decide):
    // inner call defers onto outerQueue and never flushes until outer commits.
    const outerQueue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: vi.fn(async () => undefined),
    };
    await afterCommitScope.run(outerQueue, async () => {
      await databaseScope.run(tx as never, async () => {
        await caller.localization.setString({
          locale: "en",
          key: "common.save",
          value: "New Save",
        });
      });
      // Outer transaction has not committed yet -> cache must remain warm!
      expect(preCommitCached).toEqual([{ key: "common.save", value: "Old Save" }]);
      expect(getCachedMessageOverrides("en")).toEqual([
        { key: "common.save", value: "Old Save" },
      ]);
      expect(outerQueue.effects.length).toBeGreaterThan(0);
      await flushCommittedEffects();
    });

    expect(getCachedMessageOverrides("en")).toBeNull();

    // Standalone rollback on localization.setString must leave cache warm.
    setCachedMessageOverrides("en", [{ key: "common.save", value: "Committed Save" }]);
    const { rootDb: rollbackDb } = makeMockDb({ failCommit: true });
    const rollbackCaller = createCaller({
      db: rollbackDb as never,
      headers: new Headers(),
      session: adminSession,
    });
    await expect(
      rollbackCaller.localization.setString({
        locale: "en",
        key: "common.save",
        value: "Rolled Back",
      }),
    ).rejects.toThrow("Simulated commit rollback");
    expect(getCachedMessageOverrides("en")).toEqual([
      { key: "common.save", value: "Committed Save" },
    ]);
  });
});
