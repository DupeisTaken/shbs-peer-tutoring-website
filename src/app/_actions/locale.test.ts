import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type CookieOptions = {
  path: string;
  maxAge: number;
  httpOnly: boolean;
  sameSite: "lax" | "strict" | "none";
  secure: boolean;
};

const mocks = vi.hoisted(() => ({
  cookieSet: vi.fn<(name: string, value: string, options: CookieOptions) => void>(),
  headers: vi.fn<() => Promise<Headers>>(),
  listLanguages: vi.fn<() => Promise<{ code: string }[]>>(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: mocks.cookieSet,
  }),
  headers: () => mocks.headers(),
}));

vi.mock("~/server/i18n/languages", () => ({
  listLanguages: mocks.listLanguages,
}));

import { resetRateLimitsForTest } from "~/server/rate-limit";
import { setLocale } from "./locale";

const EXPECTED_COOKIE_OPTIONS: CookieOptions = {
  path: "/",
  maxAge: 60 * 60 * 24 * 365,
  httpOnly: true,
  sameSite: "lax",
  secure: false,
};

beforeEach(() => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  resetRateLimitsForTest();
  mocks.cookieSet.mockReset();
  mocks.headers
    .mockReset()
    .mockResolvedValue(new Headers({ "x-signup-client-ip": "203.0.113.10" }));
  mocks.listLanguages
    .mockReset()
    .mockResolvedValue([{ code: "en" }, { code: "zh" }]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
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

  it("drops excessive per-IP locale changes before querying languages or mutating cookies without starving other IPs", async () => {
    for (let i = 0; i < 120; i++) {
      await setLocale("zh");
    }
    mocks.listLanguages.mockClear();
    mocks.cookieSet.mockClear();

    await setLocale("en");

    expect(mocks.listLanguages).not.toHaveBeenCalled();
    expect(mocks.cookieSet).not.toHaveBeenCalled();

    // Another client IP remains unaffected when SIGNUP_TRUST_PROXY is enabled.
    mocks.headers.mockResolvedValueOnce(
      new Headers({ "x-signup-client-ip": "203.0.113.11" }),
    );
    await setLocale("zh");
    expect(mocks.listLanguages).toHaveBeenCalledOnce();
    expect(mocks.cookieSet).toHaveBeenCalledExactlyOnceWith(
      "NEXT_LOCALE",
      "zh",
      EXPECTED_COOKIE_OPTIONS,
    );
  });
});
