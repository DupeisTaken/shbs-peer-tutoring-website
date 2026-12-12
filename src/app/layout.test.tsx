import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  locale: "en",
  theme: "indigo",
}));

vi.mock("~/styles/globals.css", () => ({}));
vi.mock("geist/font/sans", () => ({
  GeistSans: { variable: "--font-geist-sans" },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => ({ value: state.theme }),
  }),
  headers: async () => ({
    get: () => "test-nonce",
  }),
}));
vi.mock("next-intl/server", () => ({
  getLocale: async () => state.locale,
  getTimeZone: async () => "Asia/Shanghai",
}));
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/branding-metadata", () => ({
  brandingMetadata: async () => ({ title: "Test" }),
}));
vi.mock("~/server/i18n/client-bundle", () => ({
  prepareRootClientI18nBundle: async (locale: string) => ({
    bundleId: `${locale}:public:hash`,
    scriptUrl: `/api/i18n/bundle/${locale}/public/hash`,
    overrides: [],
  }),
}));
vi.mock("~/server/i18n/languages", () => ({
  listLanguages: async () => [
    { code: "en", label: "English" },
    { code: "zh", label: "中文" },
    { code: "ar", label: "العربية" },
  ],
}));
vi.mock("~/app/_components/intl-provider", () => ({
  IntlProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("~/app/_components/branding-provider", () => ({
  BrandingProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("~/app/_components/back-button", () => ({
  NavigationHistoryTracker: () => null,
}));
vi.mock("~/app/_components/anonymous-identity-guard", () => ({
  AnonymousIdentityGuard: () => null,
}));
vi.mock("~/app/_components/signed-in-gates", () => ({
  SignedInGates: () => null,
}));
vi.mock("~/app/_components/translation-intent-recovery-link", () => ({
  TranslationIntentRecoveryLink: () => null,
}));

import RootLayout from "./layout";

beforeEach(() => {
  state.locale = "en";
  state.theme = "indigo";
});

describe("RootLayout RTL/LTR document direction (#1035)", () => {
  it.each(["en", "zh", "fr"] as const)(
    "sets lang=%s and dir=ltr on <html>",
    async (locale) => {
      state.locale = locale;
      const tree = await RootLayout({ children: <main /> });
      expect(isValidElement(tree)).toBe(true);
      if (isValidElement<{ lang?: string; dir?: string }>(tree)) {
        expect(tree.type).toBe("html");
        expect(tree.props.lang).toBe(locale);
        expect(tree.props.dir).toBe("ltr");
      }
    },
  );

  it.each(["ar", "ar-EG", "he", "fa", "ur"] as const)(
    "sets lang=%s and dir=rtl on <html>",
    async (locale) => {
      state.locale = locale;
      const tree = await RootLayout({ children: <main /> });
      expect(isValidElement(tree)).toBe(true);
      if (isValidElement<{ lang?: string; dir?: string }>(tree)) {
        expect(tree.type).toBe("html");
        expect(tree.props.lang).toBe(locale);
        expect(tree.props.dir).toBe("rtl");
      }
    },
  );
});
