import { beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as DbClient } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mocks = vi.hoisted(() => ({
  invalidateLanguagesCache: vi.fn(),
  findUser: vi.fn(),
  findManyLang: vi.fn(),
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
      findMany: mocks.findManyLang,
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
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    emailVerifiedAt: new Date(),
    mustChangePassword: false,
    passwordHash: "hash",
  });
  mocks.findManyLang.mockResolvedValue([]);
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
