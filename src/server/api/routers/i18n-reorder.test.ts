import { beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as DbClient } from "~/server/db";
import type * as LanguagesModule from "~/server/i18n/languages";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mocks = vi.hoisted(() => ({
  invalidateLanguagesCache: vi.fn(),
  invalidateMessageOverridesCache: vi.fn(),
  invalidateHomeCache: vi.fn(),
  findUser: vi.fn(),
  findUniqueLang: vi.fn(),
  findManyLang: vi.fn(),
  aggregateLang: vi.fn(),
  createLang: vi.fn(),
  updateLang: vi.fn(),
  upsertLang: vi.fn(),
  deleteManyLang: vi.fn(),
  deleteManyOverride: vi.fn(),
  deleteManyHomeContent: vi.fn(),
  deleteManyNewsTranslation: vi.fn(),
  deleteManySectionTranslation: vi.fn(),
  findManyCustomPage: vi.fn(),
  updateCustomPage: vi.fn(),
  findManyPageLayout: vi.fn(),
  updatePageLayout: vi.fn(),
  findManyPolicyDocument: vi.fn(),
  deleteManyPolicyDocument: vi.fn(),
  createManyPolicyArchive: vi.fn(),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
}));
vi.mock("~/server/i18n/languages", async (importOriginal) => {
  const actual = await importOriginal<typeof LanguagesModule>();
  return {
    ...actual,
    invalidateLanguagesCache: mocks.invalidateLanguagesCache,
    listLanguages: vi.fn(),
    listManagedLanguages: vi.fn(),
  };
});
vi.mock("~/server/i18n/message-overrides-cache", () => ({
  invalidateMessageOverridesCache: mocks.invalidateMessageOverridesCache,
}));
vi.mock("~/server/home/cache", () => ({
  invalidateHomeCache: mocks.invalidateHomeCache,
}));

import { i18nRouter } from "./i18n";

const headSession: Session = {
  user: { id: "head-1", name: "Head", email: "head@example.test" },
  role: "HEAD",
  tutorId: null,
  expires: "2099-01-01T00:00:00.000Z",
};

function makeCaller() {
  const auditLog = { create: vi.fn().mockResolvedValue({ id: "audit-1" }) };
  const tx = {
    $executeRaw: mocks.executeRaw,
    $queryRaw: mocks.queryRaw,
    user: { findUnique: mocks.findUser },
    auditLog,
    language: {
      findUnique: mocks.findUniqueLang,
      findMany: mocks.findManyLang,
      aggregate: mocks.aggregateLang,
      create: mocks.createLang,
      update: mocks.updateLang,
      upsert: mocks.upsertLang,
      deleteMany: mocks.deleteManyLang,
    },
    messageOverride: { deleteMany: mocks.deleteManyOverride },
    homeContent: { deleteMany: mocks.deleteManyHomeContent },
    newsTranslation: { deleteMany: mocks.deleteManyNewsTranslation },
    landingSectionTranslation: {
      deleteMany: mocks.deleteManySectionTranslation,
    },
    customPage: {
      findMany: mocks.findManyCustomPage,
      update: mocks.updateCustomPage,
    },
    pageLayout: {
      findMany: mocks.findManyPageLayout,
      update: mocks.updatePageLayout,
    },
    policyDocument: {
      findMany: mocks.findManyPolicyDocument,
      deleteMany: mocks.deleteManyPolicyDocument,
    },
    policyArchive: { createMany: mocks.createManyPolicyArchive },
  };
  const db = {
    $executeRaw: mocks.executeRaw,
    $queryRaw: mocks.queryRaw,
    user: { findUnique: mocks.findUser },
    auditLog,
    language: tx.language,
    $transaction: async <T,>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as typeof DbClient;
  return i18nRouter.createCaller({
    db,
    session: headSession,
    headers: new Headers(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeRaw.mockResolvedValue(1);
  mocks.queryRaw.mockResolvedValue([]);
  mocks.findUser.mockResolvedValue({
    id: "head-1",
    name: "Head",
    username: "head",
    role: "HEAD",
    canTranslate: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    emailVerifiedAt: new Date(),
    mustChangePassword: false,
    passwordHash: "hash",
  });
  mocks.findUniqueLang.mockResolvedValue(null);
  mocks.findManyLang.mockResolvedValue([]);
  mocks.aggregateLang.mockResolvedValue({ _max: { sortOrder: 100 } });
  mocks.createLang.mockResolvedValue({ code: "zz" });
  mocks.deleteManyLang.mockResolvedValue({ count: 1 });
  mocks.deleteManyOverride.mockResolvedValue({ count: 0 });
  mocks.deleteManyHomeContent.mockResolvedValue({ count: 0 });
  mocks.deleteManyNewsTranslation.mockResolvedValue({ count: 0 });
  mocks.deleteManySectionTranslation.mockResolvedValue({ count: 0 });
  mocks.findManyCustomPage.mockResolvedValue([]);
  mocks.updateCustomPage.mockResolvedValue({ id: "page-1" });
  mocks.findManyPageLayout.mockResolvedValue([]);
  mocks.updatePageLayout.mockResolvedValue({ ownerKey: "landing" });
  mocks.findManyPolicyDocument.mockResolvedValue([]);
  mocks.deleteManyPolicyDocument.mockResolvedValue({ count: 0 });
  mocks.createManyPolicyArchive.mockResolvedValue({ count: 0 });
});

it("rejects arbitrary unknown language codes without upserting rows", async () => {
  mocks.findManyLang.mockResolvedValue([{ code: "zz" }]);
  await expect(
    makeCaller().reorderLanguages({ codes: ["en", "zz", "evil-code"] }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(mocks.updateLang).not.toHaveBeenCalled();
  expect(mocks.upsertLang).not.toHaveBeenCalled();
  expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();
});

it("rejects duplicate language codes", async () => {
  await expect(
    makeCaller().reorderLanguages({ codes: ["en", "en"] }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(mocks.findManyLang).not.toHaveBeenCalled();
});

it("updates existing custom languages and upserts only built-in locales", async () => {
  mocks.findManyLang.mockResolvedValue([{ code: "zz" }]);
  await expect(
    makeCaller().reorderLanguages({ codes: ["zz", "zh", "en"] }),
  ).resolves.toEqual({ ok: true });
  expect(mocks.updateLang).toHaveBeenCalledWith({
    where: { code: "zz" },
    data: { sortOrder: 0 },
  });
  expect(mocks.upsertLang).toHaveBeenCalledTimes(2);
  expect(mocks.upsertLang).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { code: "zh" },
      create: expect.objectContaining({ code: "zh", builtIn: true }) as unknown,
    }),
  );
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();
});

it.each(["en-1a", "xx-00", "en-12", "en-abc", "zh-yue", "en-a123"])(
  "rejects Intl-invalid custom language code in addLanguage: %s",
  async (code) => {
    await expect(
      makeCaller().addLanguage({ code, label: "Synthetic Invalid" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.createLang).not.toHaveBeenCalled();
    expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();
  },
);

it.each([
  ["pt-BR", "pt-br"],
  ["zh-Hans", "zh-hans"],
  ["es-419", "es-419"],
  ["zz", "zz"],
  ["zx", "zx"],
])(
  "accepts valid custom BCP-47 locale %s and stores lowercase %s",
  async (inputCode, storedCode) => {
    await expect(
      makeCaller().addLanguage({ code: inputCode, label: "Synthetic Valid" }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.createLang).toHaveBeenCalledWith({
      data: expect.objectContaining({
        code: storedCode,
        label: "Synthetic Valid",
        builtIn: false,
        enabled: false,
      }) as unknown,
    });
    expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();
  },
);

it("blocks enabling a legacy Intl-invalid language row while still allowing disabling it", async () => {
  mocks.findUniqueLang.mockResolvedValue({
    code: "en-1a",
    label: "Legacy Invalid",
    builtIn: false,
    enabled: false,
    sortOrder: 200,
  });

  await expect(
    makeCaller().setLanguageEnabled({ code: "en-1a", enabled: true }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(mocks.upsertLang).not.toHaveBeenCalled();
  expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();

  await expect(
    makeCaller().setLanguageEnabled({ code: "en-1a", enabled: false }),
  ).resolves.toEqual({ ok: true });
  expect(mocks.upsertLang).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { code: "en-1a" },
      update: { enabled: false },
    }),
  );
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();
});

it("rejects stale expectedCodes in reorderLanguages with CONFLICT and succeeds when current order matches (#1275)", async () => {
  const storedRows = [
    { code: "en", label: "English", builtIn: true, enabled: true, sortOrder: 0 },
    { code: "zh", label: "中文", builtIn: true, enabled: true, sortOrder: 1 },
    { code: "es", label: "Español", builtIn: true, enabled: false, sortOrder: 2 },
    { code: "ja", label: "日本語", builtIn: true, enabled: false, sortOrder: 3 },
    { code: "ko", label: "한국어", builtIn: true, enabled: false, sortOrder: 4 },
    { code: "el", label: "Ελληνικά", builtIn: true, enabled: false, sortOrder: 5 },
    { code: "de", label: "Deutsch", builtIn: true, enabled: false, sortOrder: 6 },
    { code: "fr", label: "Français", builtIn: true, enabled: false, sortOrder: 7 },
  ];
  mocks.findManyLang.mockResolvedValue(storedRows);

  await expect(
    makeCaller().reorderLanguages({
      codes: ["zh", "en", "es", "ja", "ko", "el", "de", "fr"],
      expectedCodes: ["zh", "en", "es", "ja", "ko", "el", "de", "fr"],
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Languages changed. Reload before reordering.",
  });
  expect(mocks.updateLang).not.toHaveBeenCalled();
  expect(mocks.upsertLang).not.toHaveBeenCalled();
  expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();

  await expect(
    makeCaller().reorderLanguages({
      codes: ["zh", "en", "es", "ja", "ko", "el", "de", "fr"],
      expectedCodes: ["en", "zh", "es", "ja", "ko", "el", "de", "fr"],
    }),
  ).resolves.toEqual({ ok: true });
  expect(mocks.updateLang).toHaveBeenCalledTimes(8);
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();

  // Permutation mismatch: expectedCodes matches live order, but codes omits a language.
  mocks.updateLang.mockClear();
  await expect(
    makeCaller().reorderLanguages({
      codes: ["zh", "en", "es", "ja", "ko", "el", "de"],
      expectedCodes: ["en", "zh", "es", "ja", "ko", "el", "de", "fr"],
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Languages changed. Reload before reordering.",
  });
  expect(mocks.updateLang).not.toHaveBeenCalled();
});

it("rejects stale expectedEnabled in setLanguageEnabled with CONFLICT and missing custom locale with NOT_FOUND (#1275)", async () => {
  // Missing custom locale throws NOT_FOUND.
  mocks.findUniqueLang.mockResolvedValueOnce(null);
  await expect(
    makeCaller().setLanguageEnabled({
      code: "pt-br",
      enabled: true,
      expectedEnabled: false,
    }),
  ).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "Language not found.",
  });
  expect(mocks.upsertLang).not.toHaveBeenCalled();

  // Stored row currently enabled: expecting false must CONFLICT.
  mocks.findUniqueLang.mockResolvedValueOnce({
    code: "zh",
    label: "中文",
    builtIn: true,
    enabled: true,
    sortOrder: 1,
  });
  await expect(
    makeCaller().setLanguageEnabled({
      code: "zh",
      enabled: true,
      expectedEnabled: false,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Language visibility changed. Reload and try again.",
  });
  expect(mocks.upsertLang).not.toHaveBeenCalled();

  // Unstored built-in locale `fr` defaults to enabled=false: expecting true must CONFLICT.
  mocks.findUniqueLang.mockResolvedValueOnce(null);
  await expect(
    makeCaller().setLanguageEnabled({
      code: "fr",
      enabled: false,
      expectedEnabled: true,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Language visibility changed. Reload and try again.",
  });
  expect(mocks.upsertLang).not.toHaveBeenCalled();

  // Matching expectedEnabled=false for unstored `fr` succeeds.
  mocks.findUniqueLang.mockResolvedValueOnce(null);
  await expect(
    makeCaller().setLanguageEnabled({
      code: "fr",
      enabled: true,
      expectedEnabled: false,
    }),
  ).resolves.toEqual({ ok: true });
  expect(mocks.upsertLang).toHaveBeenCalledOnce();
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();
});

it("deleteLanguage locks canonical resources, cleans CMS/policy rows, archives policies, and invalidates home/language/override caches (#1261)", async () => {
  mocks.findManyCustomPage.mockResolvedValue([
    { id: "page-with-zz", title: { en: "About", zz: "About ZZ" } },
    { id: "page-without-zz", title: { en: "Keep" } },
  ]);
  mocks.findManyPageLayout.mockResolvedValue([
    {
      ownerKey: "landing",
      blocks: [
        { id: "b1", type: "RICH_TEXT", text: { en: "Hello", zz: "Halo" } },
        {
          id: "b2",
          type: "COLUMNS",
          columns: [
            [
              {
                id: "c1",
                type: "BUTTONS",
                buttons: [{ label: { en: "Go", zz: "Go ZZ" }, href: "/help", style: "primary" }],
              },
            ],
          ],
        },
      ],
    },
    {
      ownerKey: "page:untouched",
      blocks: [{ id: "b3", type: "RICH_TEXT", text: { en: "Untouched" } }],
    },
  ]);
  mocks.findManyPolicyDocument.mockResolvedValue([
    {
      slug: "tutee-policy",
      locale: "zz",
      title: "ZZ Policy",
      body: "Body ZZ",
      version: "1",
    },
  ]);

  await expect(makeCaller().deleteLanguage({ code: "zz" })).resolves.toEqual({
    ok: true,
  });

  const lockKeys = mocks.executeRaw.mock.calls
    .map((call): unknown => call[1])
    .filter((arg): arg is string => typeof arg === "string");
  expect(lockKeys).toEqual([
    "identity:username-namespace",
    "translation:destinations",
    "i18n:languages",
    "policy:tutee-policy",
    "policy:tutor-policy",
  ]);
  expect(mocks.deleteManyOverride).toHaveBeenCalledWith({
    where: { locale: "zz" },
  });
  expect(mocks.deleteManyHomeContent).toHaveBeenCalledWith({
    where: { locale: "zz" },
  });
  expect(mocks.deleteManyNewsTranslation).toHaveBeenCalledWith({
    where: { locale: "zz" },
  });
  expect(mocks.deleteManySectionTranslation).toHaveBeenCalledWith({
    where: { locale: "zz" },
  });
  expect(mocks.updateCustomPage).toHaveBeenCalledTimes(1);
  expect(mocks.updateCustomPage).toHaveBeenCalledWith({
    where: { id: "page-with-zz" },
    data: { title: { en: "About" } },
  });
  expect(mocks.updatePageLayout).toHaveBeenCalledTimes(1);
  expect(mocks.updatePageLayout).toHaveBeenCalledWith({
    where: { ownerKey: "landing" },
    data: {
      blocks: [
        { id: "b1", type: "RICH_TEXT", text: { en: "Hello" } },
        {
          id: "b2",
          type: "COLUMNS",
          columns: [
            [
              {
                id: "c1",
                type: "BUTTONS",
                buttons: [{ label: { en: "Go" }, href: "/help", style: "primary" }],
              },
            ],
          ],
        },
      ],
    },
  });
  expect(mocks.createManyPolicyArchive).toHaveBeenCalledWith({
    data: [
      {
        slug: "tutee-policy",
        locale: "zz",
        title: "ZZ Policy",
        body: "Body ZZ",
        version: "1",
        archivedByName: "Head",
      },
    ],
  });
  expect(mocks.deleteManyPolicyDocument).toHaveBeenCalledWith({
    where: { locale: "zz" },
  });
  expect(mocks.deleteManyLang).toHaveBeenCalledWith({
    where: { code: "zz", builtIn: false },
  });
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledOnce();
  expect(mocks.invalidateMessageOverridesCache).toHaveBeenCalledWith("zz");
  expect(mocks.invalidateHomeCache).toHaveBeenCalledOnce();
});

it.each(["en", "zh", "EN", " zh ", "Fr"])(
  "deleteLanguage refuses built-in locale variant %s without touching storage",
  async (code) => {
    await expect(makeCaller().deleteLanguage({ code })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mocks.deleteManyOverride).not.toHaveBeenCalled();
    expect(mocks.deleteManyHomeContent).not.toHaveBeenCalled();
    expect(mocks.deleteManyLang).not.toHaveBeenCalled();
    expect(mocks.invalidateHomeCache).not.toHaveBeenCalled();
  },
);

it("acquires canonical locks (namespace -> destinations -> User FOR SHARE -> i18n:languages) in addLanguage, setLanguageEnabled, and reorderLanguages (#1382)", async () => {
  const order: string[] = [];
  mocks.executeRaw.mockImplementation(
    async (_strings: TemplateStringsArray, ...values: unknown[]) => {
      if (typeof values[0] === "string") order.push(values[0]);
      return 1;
    },
  );
  mocks.queryRaw.mockImplementation(async () => {
    order.push("user:FOR SHARE");
    return [{ id: "head-1" }];
  });

  await makeCaller().addLanguage({ code: "zz", label: "ZZ" });
  expect(order).toEqual([
    "identity:username-namespace",
    "translation:destinations",
    "user:FOR SHARE",
    "i18n:languages",
  ]);

  order.length = 0;
  await makeCaller().setLanguageEnabled({ code: "fr", enabled: true });
  expect(order).toEqual([
    "identity:username-namespace",
    "translation:destinations",
    "user:FOR SHARE",
    "i18n:languages",
  ]);

  order.length = 0;
  mocks.findManyLang.mockResolvedValueOnce([{ code: "zz" }]);
  await makeCaller().reorderLanguages({ codes: ["zz", "en"] });
  expect(order).toEqual([
    "identity:username-namespace",
    "translation:destinations",
    "user:FOR SHARE",
    "i18n:languages",
  ]);
});

it("rejects addLanguage, setLanguageEnabled, and reorderLanguages when live actor loses privileges under lock (#1382)", async () => {
  const baseHead = {
    id: "head-1",
    name: "Head",
    username: "head",
    role: "HEAD",
    canTranslate: true,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    emailVerifiedAt: new Date(),
    mustChangePassword: false,
    passwordHash: "hash",
  };
  let liveUser = { ...baseHead };
  mocks.findUser.mockImplementation(async () => ({ ...liveUser }));

  // Mutate liveUser only after middleware passes and translation:destinations is acquired.
  const mutateOnDestinationsLock = (patch: Partial<typeof baseHead>) => {
    liveUser = { ...baseHead };
    mocks.executeRaw.mockImplementation(
      async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        if (values[0] === "translation:destinations") {
          liveUser = { ...liveUser, ...patch };
        }
        return 1;
      },
    );
  };

  // addLanguage: canTranslate revoked under lock.
  mutateOnDestinationsLock({ canTranslate: false });
  await expect(
    makeCaller().addLanguage({ code: "zz", label: "ZZ" }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Translation access required.",
  });
  expect(mocks.createLang).not.toHaveBeenCalled();

  // addLanguage: defense-in-depth rejects VIEWER even if canTranslate stayed true.
  mutateOnDestinationsLock({ role: "VIEWER", canTranslate: true });
  await expect(
    makeCaller().addLanguage({ code: "zz", label: "ZZ" }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Translation access required.",
  });
  expect(mocks.createLang).not.toHaveBeenCalled();

  // setLanguageEnabled: demoted to COORDINATOR under lock.
  mutateOnDestinationsLock({ role: "COORDINATOR" });
  await expect(
    makeCaller().setLanguageEnabled({ code: "fr", enabled: true }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Administrator access required.",
  });
  expect(mocks.upsertLang).not.toHaveBeenCalled();

  // reorderLanguages: suspended under lock.
  mutateOnDestinationsLock({ suspendedAt: new Date() });
  await expect(
    makeCaller().reorderLanguages({ codes: ["zh", "en"] }),
  ).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Administrator access required.",
  });
  expect(mocks.updateLang).not.toHaveBeenCalled();
  expect(mocks.upsertLang).not.toHaveBeenCalled();
  expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();
});
