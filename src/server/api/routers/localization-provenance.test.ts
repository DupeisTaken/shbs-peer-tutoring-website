import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../../generated/prisma";

const managedLanguagesMock = vi.hoisted(() =>
  vi.fn<
    () => Promise<Array<{ code: string; label: string; enabled: boolean }>>
  >(),
);

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/i18n/languages", () => ({
  listManagedLanguages: managedLanguagesMock,
}));

import {
  classifyInterfaceStringSource,
  localizationRouter,
} from "./localization";
import { interfaceMessageBases } from "~/server/i18n/interface-message-validation";

function makeSession(id: string, role: Session["role"]): Session {
  return {
    user: { id, name: `${role} User`, email: `${id}@example.test` },
    role,
    tutorId: null,
    sessionVersion: 1,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function makeActorRow(id: string, role: Session["role"]) {
  return {
    id,
    name: `${role} User`,
    email: `${id}@example.test`,
    role,
    canTranslate: true,
    sessionVersion: 1,
    historyAccessRevision: 1,
    emailVerifiedAt: new Date("2026-01-01T00:00:00.000Z"),
    mustChangePassword: false,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
  };
}

function mockLocalizationDb(options: {
  role?: Session["role"];
  overrides?: Array<{ key: string; value: string }>;
  drafts?: Array<{ payload: unknown }>;
}) {
  const role = options.role ?? "ADMIN";
  const actorId = `${role.toLowerCase()}-provenance`;
  const db = {
    user: {
      findUnique: vi.fn().mockResolvedValue(makeActorRow(actorId, role)),
    },
    messageOverride: {
      findMany: vi.fn().mockResolvedValue(options.overrides ?? []),
    },
    translationDraft: {
      findMany: vi.fn().mockResolvedValue(options.drafts ?? []),
    },
  } as unknown as PrismaClient;
  return {
    db,
    session: makeSession(actorId, role),
  };
}

describe("interface string provenance classification (P1 #5)", () => {
  const { english: enFlat } = interfaceMessageBases("en");
  const { local: zhFlat } = interfaceMessageBases("zh");
  const keys = Object.keys(enFlat).sort();
  const sampleKey = keys[0]!;
  const secondKey = keys[1]!;

  beforeEach(() => {
    managedLanguagesMock.mockReset();
    managedLanguagesMock.mockResolvedValue([
      { code: "en", label: "English", enabled: true },
      { code: "zh", label: "中文", enabled: true },
      { code: "vi", label: "Tiếng Việt", enabled: true },
      { code: "pt-BR", label: "Português (Brasil)", enabled: false },
    ]);
  });

  it("classifies built-in locales as bundled when present, untranslated when absent from the bundle, and override when overridden", () => {
    expect(
      classifyInterfaceStringSource("en", sampleKey, enFlat, null),
    ).toBe("bundled");
    expect(
      classifyInterfaceStringSource("zh", sampleKey, zhFlat, null),
    ).toBe("bundled");
    expect(
      classifyInterfaceStringSource("zh", "nonexistent.customKey", zhFlat, null),
    ).toBe("untranslated");
    expect(
      classifyInterfaceStringSource("zh", sampleKey, zhFlat, "覆盖文本"),
    ).toBe("override");
  });

  it("classifies newly added custom languages as untranslated even though interfaceMessageBases falls back to English", () => {
    for (const customLocale of ["vi", "pt-BR"]) {
      const { local } = interfaceMessageBases(customLocale);
      // Confirm interfaceMessageBases still provides English fallback for display.
      expect(local[sampleKey]).toBe(enFlat[sampleKey]);
      expect(
        classifyInterfaceStringSource(customLocale, sampleKey, local, null),
      ).toBe("untranslated");
      expect(
        classifyInterfaceStringSource(
          customLocale,
          sampleKey,
          local,
          "Bản dịch tùy chỉnh",
        ),
      ).toBe("override");
    }
  });

  it("returns source: 'untranslated' for all unoverridden keys in a new custom language via localization.strings while preserving English base fallback", async () => {
    const { db, session } = mockLocalizationDb({ overrides: [] });
    const caller = localizationRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });

    const rows = await caller.strings({ locale: "vi" });
    expect(rows.length).toBe(keys.length);
    expect(rows.every((row) => row.source === "untranslated")).toBe(true);
    expect(rows.every((row) => row.base === row.en)).toBe(true);
    expect(rows.every((row) => row.override === null)).toBe(true);
  });

  it("gives DB overrides source: 'override' in a custom language while leaving other keys 'untranslated'", async () => {
    const { db, session } = mockLocalizationDb({
      overrides: [{ key: sampleKey, value: "Tiêu đề tùy chỉnh" }],
    });
    const caller = localizationRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });

    const rows = await caller.strings({ locale: "pt-BR" });
    const overriddenRow = rows.find((row) => row.key === sampleKey);
    const otherRow = rows.find((row) => row.key === secondKey);

    expect(overriddenRow).toMatchObject({
      key: sampleKey,
      en: enFlat[sampleKey],
      base: enFlat[sampleKey],
      override: "Tiêu đề tùy chỉnh",
      source: "override",
    });
    expect(otherRow).toMatchObject({
      key: secondKey,
      en: enFlat[secondKey],
      base: enFlat[secondKey],
      override: null,
      source: "untranslated",
    });
  });

  it("keeps built-in zh rows bundled when present and overridden when customized", async () => {
    const { db, session } = mockLocalizationDb({
      overrides: [{ key: sampleKey, value: "自定义中文" }],
    });
    const caller = localizationRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });

    const rows = await caller.strings({ locale: "zh" });
    expect(rows.find((row) => row.key === sampleKey)?.source).toBe("override");
    expect(rows.find((row) => row.key === secondKey)?.source).toBe("bundled");
  });

  it("enforces MAX_TRANSLATION_LOCALE_LENGTH on baseCatalog and overrides matching strings", async () => {
    const { db, session } = mockLocalizationDb({ overrides: [] });
    const caller = localizationRouter.createCaller({
      db,
      session,
      headers: new Headers(),
    });
    const oversized = "x".repeat(200);

    await expect(caller.baseCatalog({ locale: oversized })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.baseCatalog({ locale: "en", refLocales: [oversized] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(caller.overrides({ locale: oversized })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      caller.overrides({ locale: "en", refLocales: [oversized] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
