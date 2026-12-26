// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CSP_NONCE_HEADER } from "~/server/security-headers";
import { resetCompiledClientI18nCacheForTest } from "~/server/i18n/client-bundle";
import { setMessageOverridesCacheEnabledForTest } from "~/server/i18n/message-overrides-cache";
import MyAccountPage from "./page";

const mocks = vi.hoisted(() => ({
  locale: "en",
  nonce: "nonce-my-account-123",
  findMany: vi.fn(),
  providerProps: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ [CSP_NONCE_HEADER]: mocks.nonce }),
}));

vi.mock("next-intl/server", () => ({
  getLocale: async () => mocks.locale,
  getTranslations: async () => (key: string) => key,
}));

vi.mock("~/server/db", () => ({
  db: {
    messageOverride: {
      findMany: mocks.findMany,
    },
  },
}));

vi.mock("~/i18n/merged-intl-provider", () => ({
  MergedIntlProvider: ({
    children,
    bundleId,
    scriptUrl,
    overrides,
  }: {
    children: ReactNode;
    bundleId?: string;
    scriptUrl?: string;
    overrides?: readonly { key: string; value: string }[];
  }) => {
    mocks.providerProps({ bundleId, scriptUrl, overrides });
    return (
      <div
        data-testid="account-review-provider"
        data-bundle-id={bundleId ?? ""}
        data-script-url={scriptUrl ?? ""}
        data-overrides={JSON.stringify(overrides ?? [])}
      >
        {children}
      </div>
    );
  },
}));

vi.mock("~/app/_components/workflow-shell", () => ({
  WorkflowShell: ({
    title,
    children,
  }: {
    title: string;
    children: ReactNode;
  }) => (
    <main>
      <h1>{title}</h1>
      {children}
    </main>
  ),
}));

vi.mock("~/app/_components/account-settings", () => ({
  AccountSettings: ({ embedded }: { embedded?: boolean }) => (
    <section aria-label="Account settings" data-embedded={embedded} />
  ),
}));

describe("/my-account externalized account-review i18n bundle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCompiledClientI18nCacheForTest();
    setMessageOverridesCacheEnabledForTest(false);
    mocks.locale = "en";
    mocks.nonce = "nonce-my-account-123";
    mocks.findMany.mockResolvedValue([
      { key: "approvals.queued", value: "Queued override" },
      { key: "notificationLocks.reload", value: "Reload override" },
      { key: "admin.rooms.addRoom", value: "Admin-only excluded" },
      { key: "common.save", value: "Root-only excluded" },
    ]);
  });

  afterEach(() => {
    cleanup();
    resetCompiledClientI18nCacheForTest();
  });

  it.each(["en", "zh"] as const)(
    "renders the %s account-review bundle script with CSP nonce and exact leaf-scoped overrides",
    async (locale) => {
      mocks.locale = locale;
      mocks.nonce = `nonce-${locale}-456`;
      const { container } = render(await MyAccountPage());

      const script = container.querySelector("script");
      expect(script).toBeTruthy();
      const src = script?.getAttribute("src") ?? "";
      expect(src).toMatch(
        new RegExp(`^/api/i18n/bundle/${locale}/account-review/[0-9a-f]{16}\\.js$`),
      );
      expect(script?.getAttribute("nonce")).toBe(`nonce-${locale}-456`);

      const provider = screen.getByTestId("account-review-provider");
      expect(provider.getAttribute("data-script-url")).toBe(src);
      expect(provider.getAttribute("data-bundle-id")).toMatch(
        new RegExp(`^${locale}\\.account-review\\.[0-9a-f]{16}$`),
      );
      const overrides = JSON.parse(
        provider.getAttribute("data-overrides") ?? "[]",
      ) as Array<{ key: string; value: string }>;
      expect(overrides.map((o) => o.key)).toEqual([
        "approvals.queued",
        "notificationLocks.reload",
      ]);
      expect(
        screen.getByRole("region", { name: "Account settings" }),
      ).toBeTruthy();
    },
  );
});
