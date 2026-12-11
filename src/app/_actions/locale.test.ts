import { beforeEach, describe, expect, it, vi } from "vitest";

type CookieOptions = {
  path: string;
  maxAge: number;
  sameSite: "lax" | "strict" | "none";
};

const mocks = vi.hoisted(() => ({
  cookieSet: vi.fn<(name: string, value: string, options: CookieOptions) => void>(),
  listLanguages: vi.fn<() => Promise<{ code: string }[]>>(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: mocks.cookieSet,
  }),
}));

vi.mock("~/server/i18n/languages", () => ({
  listLanguages: mocks.listLanguages,
}));

import { setLocale } from "./locale";

const EXPECTED_COOKIE_OPTIONS: CookieOptions = {
  path: "/",
  maxAge: 60 * 60 * 24 * 365,
  sameSite: "lax",
};

beforeEach(() => {
  mocks.cookieSet.mockReset();
  mocks.listLanguages
    .mockReset()
    .mockResolvedValue([{ code: "en" }, { code: "zh" }]);
});

describe("setLocale", () => {
  it.each(["en", "zh"])(
    "persists enabled built-in locale %s in NEXT_LOCALE with safe cookie attributes",
    async (locale) => {
      await setLocale(locale);

      expect(mocks.listLanguages).toHaveBeenCalledOnce();
      expect(mocks.cookieSet).toHaveBeenCalledExactlyOnceWith(
        "NEXT_LOCALE",
        locale,
        EXPECTED_COOKIE_OPTIONS,
      );
    },
  );

  it.each(["pt-br", "zh-hans", "fr"])(
    "persists enabled valid custom or published locale %s",
    async (locale) => {
      mocks.listLanguages.mockResolvedValue([
        { code: "en" },
        { code: "zh" },
        { code: locale },
      ]);

      await setLocale(locale);

      expect(mocks.cookieSet).toHaveBeenCalledExactlyOnceWith(
        "NEXT_LOCALE",
        locale,
        EXPECTED_COOKIE_OPTIONS,
      );
    },
  );

  it.each(["fr", "es", "de", "unknown", "", " en "])(
    "falls back to default locale en when requested locale %s is disabled or unknown",
    async (locale) => {
      await setLocale(locale);

      expect(mocks.cookieSet).toHaveBeenCalledExactlyOnceWith(
        "NEXT_LOCALE",
        "en",
        EXPECTED_COOKIE_OPTIONS,
      );
    },
  );

  it.each(["en-1a", "xx-00", "en-abc"])(
    "falls back to default locale en when an enabled language code %s is invalid for Intl",
    async (invalidCode) => {
      mocks.listLanguages.mockResolvedValue([
        { code: "en" },
        { code: invalidCode },
      ]);

      await setLocale(invalidCode);

      expect(mocks.cookieSet).toHaveBeenCalledExactlyOnceWith(
        "NEXT_LOCALE",
        "en",
        EXPECTED_COOKIE_OPTIONS,
      );
    },
  );
});
