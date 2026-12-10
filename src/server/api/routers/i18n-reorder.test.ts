import { beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as DbClient } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mocks = vi.hoisted(() => ({
  invalidateLanguagesCache: vi.fn(),
  findUser: vi.fn(),
  findUniqueLang: vi.fn(),
  findManyLang: vi.fn(),
  aggregateLang: vi.fn(),
  createLang: vi.fn(),
  updateLang: vi.fn(),
  upsertLang: vi.fn(),
}));
vi.mock("~/server/i18n/languages", () => ({
  invalidateLanguagesCache: mocks.invalidateLanguagesCache,
  listLanguages: vi.fn(),
  listManagedLanguages: vi.fn(),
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
    user: { findUnique: mocks.findUser },
    auditLog,
    language: {
      findUnique: mocks.findUniqueLang,
      findMany: mocks.findManyLang,
      aggregate: mocks.aggregateLang,
      create: mocks.createLang,
      update: mocks.updateLang,
      upsert: mocks.upsertLang,
    },
  };
  const db = {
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
  mocks.findUser.mockResolvedValue({
    id: "head-1",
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
