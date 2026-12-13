import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  locale: "en",
  theme: "indigo",
  session: null as {
    user: { id: string };
    role?: string;
    tutorId?: string | null;
    sessionVersion?: number;
    historyAccessRevision?: number;
  } | null,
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
vi.mock("~/server/auth", () => ({ auth: async () => state.session }));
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
vi.mock("~/trpc/react", () => ({
  TRPCReactProvider: ({
    children,
  }: {
    children: React.ReactNode;
    identity: string;
  }) => children,
}));

import { sessionIdentity } from "~/lib/session-identity";
import { TRPCReactProvider } from "~/trpc/react";
import { AnonymousIdentityGuard } from "~/app/_components/anonymous-identity-guard";
import { SignedInGates } from "~/app/_components/signed-in-gates";
import RootLayout from "./layout";

beforeEach(() => {
  state.locale = "en";
  state.theme = "indigo";
  state.session = null;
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

function findElementsByType(
  node: unknown,
  targetType: unknown,
  found: React.ReactElement[] = [],
): React.ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) findElementsByType(child, targetType, found);
    return found;
  }
  if (!isValidElement<{ children?: unknown }>(node)) return found;
  if (node.type === targetType) found.push(node);
  if (node.props.children !== undefined) {
    findElementsByType(node.props.children, targetType, found);
  }
  return found;
}

describe("RootLayout unified TRPCReactProvider boundary (#1215)", () => {
  it("wraps SignedInGates and route children inside one TRPCReactProvider for signed-in sessions", async () => {
    state.session = {
      user: { id: "user-1" },
      role: "ADMIN",
      tutorId: null,
      sessionVersion: 4,
      historyAccessRevision: 0,
    };
    const expectedIdentity = sessionIdentity(state.session);
    const marker = <main data-testid="route-child" />;
    const tree = await RootLayout({ children: marker });

    const providers = findElementsByType(tree, TRPCReactProvider);
    expect(providers).toHaveLength(1);
    const provider = providers[0] as React.ReactElement<{
      identity: string;
      children: React.ReactNode;
    }>;
    expect(provider.props.identity).toBe(expectedIdentity);
    // Both SignedInGates and route children live inside that single TRPCReactProvider.
    expect(findElementsByType(provider.props.children, SignedInGates)).toHaveLength(1);
    expect(findElementsByType(provider.props.children, "main")).toHaveLength(1);
    expect(findElementsByType(tree, AnonymousIdentityGuard)).toHaveLength(0);
  });

  it("keeps TRPCReactProvider out of RootLayout for anonymous visitors", async () => {
    state.session = null;
    const tree = await RootLayout({ children: <main /> });
    expect(findElementsByType(tree, TRPCReactProvider)).toHaveLength(0);
    expect(findElementsByType(tree, SignedInGates)).toHaveLength(0);
    expect(findElementsByType(tree, AnonymousIdentityGuard)).toHaveLength(1);
  });
});
