/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import en from "../../../messages/en.json";
import HistoryPage from "./page";

const activeAccount = () => ({
  id: "student",
  name: "Active Student",
  email: "student@example.test",
  username: "student1",
  role: "STUDENT" as const,
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z") as Date | null,
  mustChangePassword: false,
  tuteeMember: true,
  studentId: "stu-1",
  tutorId: null,
  tutorAccessRevoked: false,
  crewStatus: null,
  canTranslate: false,
  suspendedAt: null as Date | null,
  mergedIntoId: null as string | null,
  recoveryVoidedAt: null as Date | null,
  schoolDeparture: null as {
    reason: string;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null,
  tutor: null,
});

const mock = vi.hoisted(() => ({
  signedIn: true,
  workspaceHeader: true,
  redirect: vi.fn(),
  findUser: vi.fn(),
  getHeader: vi.fn(),
}));
vi.mock("~/server/auth", () => ({
  auth: async () => (mock.signedIn ? { user: { id: "student" } } : null),
}));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mock.findUser } },
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    mock.redirect(url);
    throw new Error("REDIRECT");
  },
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) =>
    en.tuteeHistory[key as keyof typeof en.tuteeHistory],
}));
vi.mock("./personal-history", () => ({
  PersonalTuteeHistory: () => <div>Historical enrollments</div>,
}));
vi.mock("./personal-tutor-history", () => ({
  PersonalTutorHistory: () => <div>Retained tutor history</div>,
}));
vi.mock("~/app/_components/sign-out-button", () => ({
  SignOutButton: () => <button>Sign out</button>,
}));
vi.mock("~/app/_components/signed-in-workspace-header", () => ({
  getSignedInWorkspaceHeader: async (args: { title: string }) => {
    mock.getHeader(args);
    return mock.workspaceHeader ? (
      <header data-header="workspace" data-title={args.title}>
        Workspace header
      </header>
    ) : null;
  },
}));
vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: ({ compactAtDesktop }: { compactAtDesktop: boolean }) => (
    <select aria-label="Language" data-compact-desktop={compactAtDesktop}>
      <option>English</option>
    </select>
  ),
}));
beforeEach(() => {
  mock.signedIn = true;
  mock.workspaceHeader = true;
  vi.clearAllMocks();
  mock.findUser.mockResolvedValue(activeAccount());
});
afterEach(cleanup);

it("renders the unified WorkspaceHeader beside retained personal history for active accounts", async () => {
  render(await HistoryPage());
  expect(
    document
      .querySelector('[data-header="workspace"]')
      ?.getAttribute("data-title"),
  ).toBe(en.tuteeHistory.myHistory);
  expect(
    screen.getByRole("heading", { name: en.tuteeHistory.myHistory }),
  ).toBeTruthy();
  expect(screen.getByText("Historical enrollments")).toBeTruthy();
  expect(screen.getByText("Retained tutor history")).toBeTruthy();
  // Loose pre-header SignOutButton and WorkspaceLinks are not duplicated when WorkspaceHeader is active.
  expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
});

it("falls back to shared public navigation and sign-out when WorkspaceHeader is unavailable", async () => {
  mock.workspaceHeader = false;
  render(await HistoryPage());
  expect(
    screen.getByRole("heading", { name: en.tuteeHistory.myHistory }),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: en.tuteeHistory.settings })
      .getAttribute("href"),
  ).toBe("/my-account");
  expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  expect(
    screen.queryByRole("link", { name: en.tuteeHistory.back }),
  ).toBeNull();
  expect(
    document.querySelector('header a[href="/"]')?.getAttribute("title"),
  ).toBe(en.tuteeHistory.back);
  expect(screen.getAllByRole("combobox", { name: "Language" })).toHaveLength(1);
  expect(
    screen
      .getByRole("combobox", { name: "Language" })
      .getAttribute("data-compact-desktop"),
  ).toBe("true");
});

it("preserves the existing sign-in return destination", async () => {
  mock.signedIn = false;
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/signin?callbackUrl=%2Fhistory");
  expect(mock.findUser).not.toHaveBeenCalled();
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects missing live accounts to /signin before rendering history", async () => {
  mock.findUser.mockResolvedValue(null);
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/signin");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects merged accounts to /signin before suspension or onboarding checks", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    mergedIntoId: "survivor-1",
    suspendedAt: new Date("2026-09-02T00:00:00Z"),
    emailVerifiedAt: null,
    mustChangePassword: true,
  });
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/signin");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects recovery-voided accounts to /signin before suspension or onboarding checks", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    recoveryVoidedAt: new Date("2026-09-03T00:00:00Z"),
    suspendedAt: new Date("2026-09-02T00:00:00Z"),
    emailVerifiedAt: null,
  });
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/signin");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects suspended accounts to /suspended before onboarding checks", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    suspendedAt: new Date("2026-09-02T00:00:00Z"),
    emailVerifiedAt: null,
    mustChangePassword: true,
  });
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/suspended");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects unverified accounts to /onboarding/email", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    emailVerifiedAt: null,
  });
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/onboarding/email");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("redirects mustChangePassword accounts to /onboarding/email", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    mustChangePassword: true,
  });
  await expect(HistoryPage()).rejects.toThrow("REDIRECT");
  expect(mock.redirect).toHaveBeenCalledWith("/onboarding/email");
  expect(mock.getHeader).not.toHaveBeenCalled();
});

it("retains personal history access for departed verified accounts", async () => {
  mock.findUser.mockResolvedValue({
    ...activeAccount(),
    schoolDeparture: {
      reason: "GRADUATED",
      observerRevoked: false,
      tutorDerived: false,
    },
  });
  render(await HistoryPage());
  expect(screen.getByText("Historical enrollments")).toBeTruthy();
  expect(screen.getByText("Retained tutor history")).toBeTruthy();
});

it("gives the main landmark tabIndex=-1 so skip links move programmatic focus (#1119)", async () => {
  render(await HistoryPage());
  const main = screen.getByRole("main");
  expect(main.id).toBe("main-content");
  expect(main.tabIndex).toBe(-1);
});

vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => null,
}));
