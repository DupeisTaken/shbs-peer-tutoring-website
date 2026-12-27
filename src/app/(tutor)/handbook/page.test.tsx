// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import HandbookPage from "./page";

const state = vi.hoisted(() => ({
  locale: "en",
  policy: null as { title: string; body: string } | null,
  auth: vi.fn(),
  requestUser: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: state.auth }));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: state.requestUser } },
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("~/server/policy", () => ({
  localizedPolicy: async () => state.policy,
}));
vi.mock("next-intl/server", () => ({
  getLocale: async () => state.locale,
  getTranslations: async () => (key: string) => {
    const messages = state.locale === "zh" ? zh : en;
    if (key === "tutor.nav.handbook") return messages.tutor.nav.handbook;
    if (key === "tutor.settings.backToDashboard")
      return messages.tutor.settings.backToDashboard;
    return messages.tutor.handbook.empty;
  },
}));
vi.mock("~/app/_components/markdown", () => ({
  Markdown: ({ children }: { children: string }) => <p>{children}</p>,
}));
beforeEach(() => {
  state.auth.mockResolvedValue({
    user: { id: "tutor-login", name: "Synthetic Tutor" },
    tutorId: "tutor-1",
    role: "TUTOR",
  });
  state.requestUser.mockResolvedValue({
    id: "tutor-login",
    role: "TUTOR",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: "tutor-1",
    tutorAccessRevoked: false,
    schoolDeparture: null,
    tutor: { id: "tutor-1", status: "ACTIVE" },
  });
});
afterEach(cleanup);

it("redirects unauthenticated or non-tutor callers before loading the handbook", async () => {
  state.auth.mockResolvedValueOnce(null);
  await expect(HandbookPage()).rejects.toThrow("redirect:/signin");

  state.requestUser.mockResolvedValueOnce({
    id: "viewer-1",
    role: "VIEWER",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    tutor: null,
  });
  await expect(HandbookPage()).rejects.toThrow("redirect:/admin");
});

it.each(["en", "zh"] as const)(
  "retains one %s page heading with and without a published handbook",
  async (locale) => {
    state.locale = locale;
    const messages = locale === "zh" ? zh : en;
    state.policy = null;
    const view = render(await HandbookPage());
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: messages.tutor.nav.handbook,
      }),
    ).toBeTruthy();
    expect(screen.getByText(messages.tutor.handbook.empty)).toBeTruthy();
    state.policy = {
      title: "Synthetic Published Policy",
      body: "Published policy evidence",
    };
    view.rerender(await HandbookPage());
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(
      screen.getByRole("heading", { level: 1, name: state.policy.title }),
    ).toBeTruthy();
    expect(screen.queryByText(messages.tutor.handbook.empty)).toBeNull();
    expect(screen.getByText(state.policy.body)).toBeTruthy();
  },
);

it("gives the main landmark tabIndex=-1 so skip links move programmatic focus (#1119)", async () => {
  state.locale = "en";
  state.policy = null;
  render(await HandbookPage());
  const main = screen.getByRole("main");
  expect(main.id).toBe("main-content");
  expect(main.tabIndex).toBe(-1);
});
