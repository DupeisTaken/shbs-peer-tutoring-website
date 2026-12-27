import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../../generated/prisma";

const cacheSpies = vi.hoisted(() => ({
  invalidateMessageOverridesCache: vi.fn<(locale?: string) => void>(),
  invalidateHomeCache: vi.fn<() => void>(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/i18n/message-overrides-cache", () => ({
  invalidateMessageOverridesCache: cacheSpies.invalidateMessageOverridesCache,
}));
vi.mock("~/server/home/cache", () => ({
  invalidateHomeCache: cacheSpies.invalidateHomeCache,
}));
vi.mock("~/server/i18n/languages", () => ({
  listManagedLanguages: vi.fn().mockResolvedValue([]),
}));

import {
  localizationRouter,
  overlayPendingStringDrafts,
} from "./localization";
import { homeRouter } from "./home";
import { translationReviewRouter } from "./translation-review";
import { interfaceMessageBases } from "~/server/i18n/interface-message-validation";
import {
  TRANSLATION_BASELINE,
  translationBaseline,
} from "~/server/translation-destination";
import type { TransactionDb } from "~/server/transactions";

function makeSession(
  id: string,
  role: Session["role"],
): Session {
  return {
    user: { id, name: `${role} User`, email: `${id}@example.test` },
    role,
    tutorId: null,
    sessionVersion: 1,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function makeActorRow(
  id: string,
  role: Session["role"],
  canTranslate = true,
) {
  return {
    id,
    name: `${role} User`,
    email: `${id}@example.test`,
    role,
    canTranslate,
    sessionVersion: 1,
    historyAccessRevision: 1,
    emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    mustChangePassword: false,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
  };
}

describe("overlayPendingStringDrafts (#1033)", () => {
  const enBases = interfaceMessageBases("en");
  const zhBases = interfaceMessageBases("zh");
  const sampleKey = Object.keys(enBases.english).sort()[0]!;
  const enBase = enBases.english[sampleKey]!;
  const zhBase = zhBases.local[sampleKey] ?? enBase;

  it("overlays edits and clears existing overrides on Reset (''), whitespace, or base-matching drafts", () => {
    const map = new Map<string, string>([[sampleKey, "Existing DB override"]]);

    overlayPendingStringDrafts(
      map,
      [{ payload: { locale: "zh", key: sampleKey, value: "" } }],
      "zh",
      zhBases.english,
      zhBases.local,
    );
    expect(map.has(sampleKey)).toBe(false);

    map.set(sampleKey, "Existing DB override");
    overlayPendingStringDrafts(
      map,
      [{ payload: { locale: "zh", key: sampleKey, value: "   " } }],
      "zh",
      zhBases.english,
      zhBases.local,
    );
    expect(map.has(sampleKey)).toBe(false);

    map.set(sampleKey, "Existing DB override");
    overlayPendingStringDrafts(
      map,
      [{ payload: { locale: "zh", key: sampleKey, value: zhBase } }],
      "zh",
      zhBases.english,
      zhBases.local,
    );
    expect(map.has(sampleKey)).toBe(false);

    map.set(sampleKey, "Existing DB override");
    overlayPendingStringDrafts(
      map,
      [{ payload: { locale: "en", key: sampleKey, value: enBase } }],
      "en",
      enBases.english,
      enBases.local,
    );
    expect(map.has(sampleKey)).toBe(false);
  });

  it("applies chronological edit/reset sequences, ignores other locales and malformed payloads, and handles prototype keys safely", () => {
    const map = new Map<string, string>([[sampleKey, "Live override"]]);

    overlayPendingStringDrafts(
      map,
      [
        { payload: { locale: "zh", key: sampleKey, value: "Draft 1" } },
        { payload: { locale: "zh", key: sampleKey, value: "" } },
        { payload: { locale: "en", key: sampleKey, value: "Other locale" } },
        { payload: { broken: true } },
      ],
      "zh",
      zhBases.english,
      zhBases.local,
    );
    expect(map.has(sampleKey)).toBe(false);

    overlayPendingStringDrafts(
      map,
      [
        { payload: { locale: "zh", key: sampleKey, value: "" } },
        { payload: { locale: "zh", key: sampleKey, value: "Draft 2" } },
        { payload: { locale: "zh", key: "toString", value: "" } },
      ],
      "zh",
      zhBases.english,
      zhBases.local,
    );
    expect(map.get(sampleKey)).toBe("Draft 2");
    expect(map.has("toString")).toBe(false);
  });
});

describe("localization.strings Coordinator & Reset draft overlay (#1033)", () => {
  const { english: enFlat, local: zhFlat } = interfaceMessageBases("zh");
  const keys = Object.keys(enFlat).sort();
  const editKey = keys[0]!;
  const resetKey = keys[1]!;

  function mockStringsDb(role: Session["role"], drafts: { payload: unknown }[]) {
    const actorId = `${role.toLowerCase()}-1`;
    const findDrafts = vi.fn().mockResolvedValue(drafts);
    const mockDb = {
      user: {
        findUnique: vi.fn().mockResolvedValue(makeActorRow(actorId, role, true)),
      },
      messageOverride: {
        findMany: vi.fn().mockResolvedValue([
          { key: resetKey, value: "Live DB override to reset" },
        ]),
      },
      translationDraft: {
        findMany: findDrafts,
      },
    } as unknown as PrismaClient;
    return { mockDb, findDrafts, session: makeSession(actorId, role) };
  }

  it("overlays a Coordinator's pending edit and clears Reset ('') drafts to override: null", async () => {
    const { mockDb, findDrafts, session } = mockStringsDb("COORDINATOR", [
      { payload: { locale: "zh", key: editKey, value: "Coordinator pending draft" } },
      { payload: { locale: "zh", key: resetKey, value: "" } },
      { payload: { locale: "en", key: editKey, value: "Wrong locale" } },
    ]);

    const caller = localizationRouter.createCaller({
      db: mockDb,
      session,
      headers: new Headers(),
    });
    const rows = await caller.strings({ locale: "zh" });

    expect(findDrafts).toHaveBeenCalledTimes(1);
    expect(findDrafts).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          authorId: session.user.id,
          state: "PENDING",
          operation: "localization.setString",
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
    expect(rows.find((r) => r.key === editKey)?.override).toBe(
      "Coordinator pending draft",
    );
    const resetRow = rows.find((r) => r.key === resetKey);
    expect(resetRow?.override).toBeNull();
    expect(resetRow?.base).toBe(zhFlat[resetKey] ?? enFlat[resetKey]);
  });

  it.each(["ADMIN", "HEAD"] as const)(
    "skips pending draft overlay for %s who publishes directly",
    async (role) => {
      const { mockDb, findDrafts, session } = mockStringsDb(role, [
        { payload: { locale: "zh", key: editKey, value: "Should not overlay" } },
      ]);
      const caller = localizationRouter.createCaller({
        db: mockDb,
        session,
        headers: new Headers(),
      });
      const rows = await caller.strings({ locale: "zh" });
      expect(findDrafts).not.toHaveBeenCalled();
      expect(rows.find((r) => r.key === editKey)?.override).toBeNull();
      expect(rows.find((r) => r.key === resetKey)?.override).toBe(
        "Live DB override to reset",
      );
    },
  );

  it("splits static baseCatalog from dynamic overrides (with Coordinator pending draft overlay)", async () => {
    const { mockDb, findDrafts, session } = mockStringsDb("COORDINATOR", [
      {
        payload: {
          locale: "zh",
          key: editKey,
          value: "Coordinator pending draft",
        },
      },
      { payload: { locale: "zh", key: resetKey, value: "" } },
    ]);

    const caller = localizationRouter.createCaller({
      db: mockDb,
      session,
      headers: new Headers(),
    });

    const baseEn = await caller.baseCatalog({ locale: "en", refLocales: [] });
    expect(baseEn.locale).toBe("en");
    expect(Object.keys(baseEn.catalogs)).toEqual(["en"]);
    expect(baseEn.catalogs.en?.[editKey]).toBe(enFlat[editKey]);

    const baseZh = await caller.baseCatalog({
      locale: "zh",
      refLocales: ["es", "en", "zh"],
    });
    expect(baseZh.locale).toBe("zh");
    expect(baseZh.refLocales).toEqual(["es"]);
    expect(Object.keys(baseZh.catalogs).sort()).toEqual(["en", "es", "zh"]);
    expect(baseZh.catalogs.zh?.[resetKey]).toBe(zhFlat[resetKey]);

    const dyn = await caller.overrides({
      locale: "zh",
      refLocales: ["es", "en", "zh"],
    });
    expect(findDrafts).toHaveBeenCalledTimes(1);
    expect(dyn.locale).toBe("zh");
    expect(dyn.refLocales).toEqual(["es"]);
    expect(dyn.overrides[editKey]).toBe("Coordinator pending draft");
    expect(dyn.overrides[resetKey]).toBeUndefined();
    expect(dyn.refOverrides.es).toBeDefined();
  });
});

describe("post-commit cache invalidation in translationReview.decide and direct routers (#1033)", () => {
  const { english: enFlat } = interfaceMessageBases("en");
  const sampleKey = Object.keys(enFlat)
    .sort()
    .find((key) => !/[{}<>]/.test(enFlat[key]!))!;
  const updatedAt = new Date("2026-05-01T12:00:00.000Z");

  beforeEach(() => {
    cacheSpies.invalidateMessageOverridesCache.mockReset();
    cacheSpies.invalidateHomeCache.mockReset();
  });

  function createTxTrackingDb(opts: {
    actorRole?: Session["role"];
    draft?: { id: string; operation: string; payload: Record<string, unknown> };
    failAt?: "translationDraft.update" | "auditLog.create" | "commit";
  }) {
    const actorRole = opts.actorRole ?? "ADMIN";
    const actorId = `${actorRole.toLowerCase()}-reviewer`;
    const actor = makeActorRow(actorId, actorRole, true);
    let txOpen = false;
    const preCommitSnapshots: {
      stage: string;
      messageCalls: number;
      homeCalls: number;
    }[] = [];
    const recordStage = (stage: string) => {
      preCommitSnapshots.push({
        stage,
        messageCalls: cacheSpies.invalidateMessageOverridesCache.mock.calls.length,
        homeCalls: cacheSpies.invalidateHomeCache.mock.calls.length,
      });
    };

    const txClient = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      user: {
        findUnique: vi.fn().mockResolvedValue(actor),
        findMany: vi.fn().mockResolvedValue([]),
      },
      translationDraft: (() => {
        const resolveDraft = async () => {
          const operation = opts.draft?.operation ?? "localization.setString";
          const payload = opts.draft?.payload ?? {};
          const baseline = await translationBaseline(
            txClient as unknown as TransactionDb,
            operation,
            payload,
          );
          return {
            id: opts.draft?.id ?? "draft-1",
            authorId: "coordinator-1",
            state: "PENDING",
            operation,
            payload: { ...payload, [TRANSLATION_BASELINE]: baseline },
            updatedAt,
          };
        };
        return {
          findUnique: vi.fn().mockImplementation(async () =>
            opts.draft ? resolveDraft() : null,
          ),
          findUniqueOrThrow: vi.fn().mockImplementation(resolveDraft),
          create: vi.fn().mockResolvedValue({ id: "new-draft-1" }),
          update: vi.fn().mockImplementation(async () => {
            recordStage("translationDraft.update");
            if (opts.failAt === "translationDraft.update") {
              throw new Error("Simulated translationDraft.update failure");
            }
            return { id: opts.draft?.id ?? "draft-1" };
          }),
        };
      })(),
      messageOverride: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockImplementation(async () => {
          recordStage("messageOverride.upsert");
          return {};
        }),
        deleteMany: vi.fn().mockImplementation(async () => {
          recordStage("messageOverride.deleteMany");
          return { count: 1 };
        }),
      },
      homeContent: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockImplementation(async () => {
          recordStage("homeContent.upsert");
          return {};
        }),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      newsPost: {
        findUnique: vi.fn().mockResolvedValue({ id: "post-1" }),
      },
      newsTranslation: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockImplementation(async () => {
          recordStage("newsTranslation.upsert");
          return {};
        }),
      },
      landingSection: {
        findUnique: vi.fn().mockResolvedValue({ id: "section-1" }),
      },
      landingSectionTranslation: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn().mockImplementation(async () => {
          recordStage("landingSectionTranslation.upsert");
          return {};
        }),
      },
      customPage: {
        findUnique: vi.fn().mockResolvedValue({
          id: "page-1",
          title: { en: "Old Title" },
        }),
        update: vi.fn().mockImplementation(async () => {
          recordStage("customPage.update");
          return { id: "page-1" };
        }),
      },
      auditLog: {
        create: vi.fn().mockImplementation(async () => {
          recordStage("auditLog.create");
          if (opts.failAt === "auditLog.create") {
            throw new Error("Simulated auditLog.create failure");
          }
          return { id: "audit-1" };
        }),
      },
      approvalRequest: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };

    const rootDb = {
      ...txClient,
      $transaction: vi.fn().mockImplementation(async (work: unknown) => {
        if (typeof work !== "function") return [];
        txOpen = true;
        try {
          const out: unknown = await (
            work as (client: typeof txClient) => Promise<unknown>
          )(txClient);
          recordStage("before-commit");
          if (opts.failAt === "commit") {
            throw new Error("Simulated commit failure");
          }
          return out;
        } finally {
          txOpen = false;
        }
      }),
    };

    return {
      db: rootDb as unknown as PrismaClient,
      session: makeSession(actorId, actorRole),
      preCommitSnapshots,
      isTxOpen: () => txOpen,
    };
  }

  it("defers invalidateMessageOverridesCache until after commit on localization.setString approval", async () => {
    const { db, session, preCommitSnapshots } = createTxTrackingDb({
      draft: {
        id: "draft-loc",
        operation: "localization.setString",
        payload: { locale: "zh", key: sampleKey, value: "Approved translation" },
      },
    });
    const caller = translationReviewRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });

    await caller.decide({
      id: "draft-loc",
      approve: true,
      expectedUpdatedAt: updatedAt,
    });

    expect(preCommitSnapshots.map((s) => s.stage)).toContain(
      "messageOverride.upsert",
    );
    expect(preCommitSnapshots.map((s) => s.stage)).toContain(
      "translationDraft.update",
    );
    expect(preCommitSnapshots.map((s) => s.stage)).toContain("auditLog.create");
    expect(preCommitSnapshots.map((s) => s.stage)).toContain("before-commit");
    expect(preCommitSnapshots.every((s) => s.messageCalls === 0)).toBe(true);
    expect(cacheSpies.invalidateMessageOverridesCache).toHaveBeenCalledTimes(1);
    expect(cacheSpies.invalidateMessageOverridesCache).toHaveBeenCalledWith(
      "zh",
    );
    expect(cacheSpies.invalidateHomeCache).not.toHaveBeenCalled();
  });

  it.each(["translationDraft.update", "auditLog.create", "commit"] as const)(
    "never invalidates message override cache when localization.setString approval rolls back at %s",
    async (failAt) => {
      const { db, session } = createTxTrackingDb({
        draft: {
          id: "draft-loc-fail",
          operation: "localization.setString",
          payload: { locale: "zh", key: sampleKey, value: "Will roll back" },
        },
        failAt,
      });
      const caller = translationReviewRouter.createCaller({
        db,
        session,
        headers: new Headers(),
      });

      await expect(
        caller.decide({
          id: "draft-loc-fail",
          approve: true,
          expectedUpdatedAt: updatedAt,
        }),
      ).rejects.toThrow();

      expect(cacheSpies.invalidateMessageOverridesCache).not.toHaveBeenCalled();
      expect(cacheSpies.invalidateHomeCache).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      operation: "home.setContent",
      payload: { locale: "zh", key: "tagline", value: "Updated tagline" },
      expectedStage: "homeContent.upsert",
    },
    {
      operation: "home.setNewsTranslation",
      payload: {
        postId: "post-1",
        locale: "zh",
        title: "News title",
        body: "News body",
      },
      expectedStage: "newsTranslation.upsert",
    },
    {
      operation: "home.setSectionTranslation",
      payload: {
        sectionId: "section-1",
        locale: "zh",
        title: "Section title",
        body: "Section body",
      },
      expectedStage: "landingSectionTranslation.upsert",
    },
    {
      operation: "home.setPageTitle",
      payload: { id: "page-1", locale: "zh", value: "New Page Title" },
      expectedStage: "customPage.update",
    },
  ] as const)(
    "defers invalidateHomeCache until after commit on $operation approval and skips on rollback",
    async ({ operation, payload, expectedStage }) => {
      const { db, session, preCommitSnapshots } = createTxTrackingDb({
        draft: { id: `draft-${operation}`, operation, payload },
      });
      const caller = translationReviewRouter.createCaller({
        db,
        session,
        headers: new Headers(),
      });

      await caller.decide({
        id: `draft-${operation}`,
        approve: true,
        expectedUpdatedAt: updatedAt,
      });

      expect(preCommitSnapshots.map((s) => s.stage)).toContain(expectedStage);
      expect(preCommitSnapshots.map((s) => s.stage)).toContain("before-commit");
      expect(preCommitSnapshots.every((s) => s.homeCalls === 0)).toBe(true);
      expect(cacheSpies.invalidateHomeCache).toHaveBeenCalledTimes(1);
      expect(cacheSpies.invalidateMessageOverridesCache).not.toHaveBeenCalled();

      cacheSpies.invalidateHomeCache.mockReset();
      const rollback = createTxTrackingDb({
        draft: { id: `draft-${operation}-rb`, operation, payload },
        failAt: "auditLog.create",
      });
      const rollbackCaller = translationReviewRouter.createCaller({
        db: rollback.db,
        session: rollback.session,
        headers: new Headers(),
      });
      await expect(
        rollbackCaller.decide({
          id: `draft-${operation}-rb`,
          approve: true,
          expectedUpdatedAt: updatedAt,
        }),
      ).rejects.toThrow();
      expect(cacheSpies.invalidateHomeCache).not.toHaveBeenCalled();
    },
  );

  it("does not invalidate either cache when rejecting a draft", async () => {
    const { db, session } = createTxTrackingDb({
      draft: {
        id: "draft-reject",
        operation: "localization.setString",
        payload: { locale: "zh", key: sampleKey, value: "Rejected" },
      },
    });
    const caller = translationReviewRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });

    await caller.decide({
      id: "draft-reject",
      approve: false,
      expectedUpdatedAt: updatedAt,
    });

    expect(cacheSpies.invalidateMessageOverridesCache).not.toHaveBeenCalled();
    expect(cacheSpies.invalidateHomeCache).not.toHaveBeenCalled();
  });

  it("defers direct localization.setString and home.setContent cache invalidations until commit, and skips on Coordinator draft creation", async () => {
    const adminLoc = createTxTrackingDb({ actorRole: "ADMIN" });
    const adminLocCaller = localizationRouter.createCaller({
      db: adminLoc.db,
      session: adminLoc.session,
      headers: new Headers(),
    });
    await adminLocCaller.setString({
      locale: "zh",
      key: sampleKey,
      value: "Direct admin update",
    });
    expect(adminLoc.preCommitSnapshots.every((s) => s.messageCalls === 0)).toBe(
      true,
    );
    expect(cacheSpies.invalidateMessageOverridesCache).toHaveBeenCalledTimes(1);
    expect(cacheSpies.invalidateMessageOverridesCache).toHaveBeenCalledWith(
      "zh",
    );

    cacheSpies.invalidateMessageOverridesCache.mockReset();
    const coordLoc = createTxTrackingDb({ actorRole: "COORDINATOR" });
    const coordLocCaller = localizationRouter.createCaller({
      db: coordLoc.db,
      session: coordLoc.session,
      headers: new Headers(),
    });
    await coordLocCaller.setString({
      locale: "zh",
      key: sampleKey,
      value: "Coordinator draft only",
    });
    expect(cacheSpies.invalidateMessageOverridesCache).not.toHaveBeenCalled();

    const adminHome = createTxTrackingDb({ actorRole: "ADMIN" });
    const adminHomeCaller = homeRouter.createCaller({
      db: adminHome.db,
      session: adminHome.session,
      headers: new Headers(),
    });
    await adminHomeCaller.setContent({
      locale: "zh",
      key: "tagline",
      value: "Direct home tagline",
    });
    expect(adminHome.preCommitSnapshots.every((s) => s.homeCalls === 0)).toBe(
      true,
    );
    expect(cacheSpies.invalidateHomeCache).toHaveBeenCalledTimes(1);

    // Direct mutations that roll back at commit must never invalidate caches.
    cacheSpies.invalidateMessageOverridesCache.mockReset();
    cacheSpies.invalidateHomeCache.mockReset();
    const locRollback = createTxTrackingDb({
      actorRole: "ADMIN",
      failAt: "commit",
    });
    const locRollbackCaller = localizationRouter.createCaller({
      db: locRollback.db,
      session: locRollback.session,
      headers: new Headers(),
    });
    await expect(
      locRollbackCaller.setString({
        locale: "zh",
        key: sampleKey,
        value: "Will fail at commit",
      }),
    ).rejects.toThrow();
    expect(cacheSpies.invalidateMessageOverridesCache).not.toHaveBeenCalled();

    const homeRollback = createTxTrackingDb({
      actorRole: "ADMIN",
      failAt: "commit",
    });
    const homeRollbackCaller = homeRouter.createCaller({
      db: homeRollback.db,
      session: homeRollback.session,
      headers: new Headers(),
    });
    await expect(
      homeRollbackCaller.setContent({
        locale: "zh",
        key: "tagline",
        value: "Will fail at commit",
      }),
    ).rejects.toThrow();
    expect(cacheSpies.invalidateHomeCache).not.toHaveBeenCalled();
  });
});
