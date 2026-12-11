/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { TuteePersonalView } from "./personal-view";

const nav = vi.hoisted(() => ({
  pathname: "/student",
  search: "",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

vi.mock("~/app/_components/account-settings", () => ({
  AccountSettings: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="account-settings" data-embedded={String(Boolean(embedded))} />
  ),
}));

vi.mock("~/app/_components/message-inbox", () => ({
  MessageInbox: () => <div data-testid="message-inbox" />,
}));

function renderView() {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <TuteePersonalView
        fallback={<div data-testid="fallback-slot">Student fallback</div>}
      />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  nav.pathname = "/student";
  nav.search = "";
});

afterEach(cleanup);

it("renders embedded AccountSettings for exact /student?view=account", () => {
  nav.search = "view=account";
  renderView();

  expect(
    screen.getByRole("heading", { level: 1, name: en.tuteePortal.account }),
  ).toBeTruthy();
  const settings = screen.getByTestId("account-settings");
  expect(settings.getAttribute("data-embedded")).toBe("true");
  expect(screen.queryByTestId("message-inbox")).toBeNull();
  expect(screen.queryByTestId("fallback-slot")).toBeNull();
});

it("renders MessageInbox for exact /student?view=messages", () => {
  nav.search = "view=messages";
  renderView();

  expect(
    screen.getByRole("heading", { level: 1, name: en.tuteePortal.messages }),
  ).toBeTruthy();
  expect(screen.getByTestId("message-inbox")).toBeTruthy();
  expect(screen.queryByTestId("account-settings")).toBeNull();
  expect(screen.queryByTestId("fallback-slot")).toBeNull();
});

it.each([
  "view=account&view=account",
  "view=messages&view=messages",
  "view=account&view=messages",
  "view=dashboard&view=account",
])("falls back when ?view= is repeated (%s)", (search) => {
  nav.search = search;
  renderView();

  expect(screen.getByTestId("fallback-slot")).toBeTruthy();
  expect(screen.queryByTestId("account-settings")).toBeNull();
  expect(screen.queryByTestId("message-inbox")).toBeNull();
});

it.each([
  "",
  "view=",
  "view=dashboard",
  "view=schedule",
  "view=ACCOUNT",
  "view=Messages",
  "tab=account",
])("falls back for missing or non-personal ?view= values (%s)", (search) => {
  nav.search = search;
  renderView();

  expect(screen.getByTestId("fallback-slot")).toBeTruthy();
  expect(screen.queryByTestId("account-settings")).toBeNull();
  expect(screen.queryByTestId("message-inbox")).toBeNull();
});

it.each([
  { pathname: "/student/sessions", search: "view=account" },
  { pathname: "/student/requests", search: "view=messages" },
  { pathname: "/student/", search: "view=account" },
  { pathname: "/students", search: "view=account" },
  { pathname: "/admin", search: "view=messages" },
])(
  "enforces exact /student path guard for $pathname?$search",
  ({ pathname, search }) => {
    nav.pathname = pathname;
    nav.search = search;
    renderView();

    expect(screen.getByTestId("fallback-slot")).toBeTruthy();
    expect(screen.queryByTestId("account-settings")).toBeNull();
    expect(screen.queryByTestId("message-inbox")).toBeNull();
  },
);
