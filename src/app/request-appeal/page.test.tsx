/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "../../../messages/en.json";

type HeaderArgs = { href: string; title: string };

const mocks = vi.hoisted(() => ({
  getSignedInWorkspaceHeader:
    vi.fn<(args: HeaderArgs) => Promise<ReactNode>>(),
}));

vi.mock("~/server/branding-metadata", () => ({
  brandingMetadata: async (title: string) => ({ title }),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: async (namespace?: string) => (key: string) => {
    const fullKey = namespace ? `${namespace}.${key}` : key;
    let value: unknown = en;
    for (const part of fullKey.split(".")) {
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  },
}));

vi.mock("~/app/_components/signed-in-workspace-header", () => ({
  getSignedInWorkspaceHeader: mocks.getSignedInWorkspaceHeader,
}));

vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: () => null,
}));

vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => null,
}));

vi.mock("./request-appeal-form", () => ({
  RequestAppealForm: ({ token }: { token?: string }) => (
    <div
      data-testid="request-appeal-form"
      data-has-token={String(token !== undefined)}
      data-token={token ?? ""}
    />
  ),
}));

import RequestAppealPage, { generateMetadata } from "./page";

beforeEach(() => {
  mocks.getSignedInWorkspaceHeader.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

describe("RequestAppealPage", () => {
  it("marks metadata as noindex/nofollow with no-referrer to protect capability tokens", async () => {
    expect(await generateMetadata()).toMatchObject({
      title: en.requestAppeal.title,
      referrer: "no-referrer",
      robots: { index: false, follow: false },
    });
  });

  it("renders RequestAppealForm with a normalized scalar token and contact footer without leaking token text", async () => {
    render(
      await RequestAppealPage({
        searchParams: Promise.resolve({ token: "opaque-appeal-token" }),
      }),
    );

    const form = screen.getByTestId("request-appeal-form");
    expect(form.getAttribute("data-has-token")).toBe("true");
    expect(form.getAttribute("data-token")).toBe("opaque-appeal-token");
    expect(
      screen.getByRole("heading", { name: en.requestAppeal.title }),
    ).toBeTruthy();
    expect(screen.getByText(en.requestAppeal.description)).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: en.requestAppeal.contact })
        .getAttribute("href"),
    ).toBe("/privacy#contact");
    expect(document.body.textContent).not.toContain("opaque-appeal-token");
    expect(
      document.querySelector('header a[href="/"]')?.getAttribute("title"),
    ).toBe(en.common.backToMain);
  });

  it("passes an undefined token when the token query parameter is absent", async () => {
    render(await RequestAppealPage({ searchParams: Promise.resolve({}) }));

    const form = screen.getByTestId("request-appeal-form");
    expect(form.getAttribute("data-has-token")).toBe("false");
    expect(form.getAttribute("data-token")).toBe("");
  });

  it.each([
    [["single-in-array"]],
    [["first-token", "second-token"]],
  ] as const)(
    "normalizes array token query parameter %j to undefined",
    async (tokenArray) => {
      render(
        await RequestAppealPage({
          searchParams: Promise.resolve({ token: [...tokenArray] }),
        }),
      );

      const form = screen.getByTestId("request-appeal-form");
      expect(form.getAttribute("data-has-token")).toBe("false");
      expect(form.getAttribute("data-token")).toBe("");
    },
  );

  it("renders the signed-in workspace header when available for an authenticated visitor", async () => {
    mocks.getSignedInWorkspaceHeader.mockResolvedValue(
      <header data-testid="workspace-header">Signed-in workspace header</header>,
    );

    render(
      await RequestAppealPage({
        searchParams: Promise.resolve({ token: "signed-in-token" }),
      }),
    );

    expect(mocks.getSignedInWorkspaceHeader).toHaveBeenCalledExactlyOnceWith({
      href: "/request-appeal",
      title: en.requestAppeal.title,
    });
    expect(screen.getByTestId("workspace-header")).toBeTruthy();
  });
});
