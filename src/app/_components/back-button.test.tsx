// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";

const navMocks = vi.hoisted(() => ({
  pathname: "/",
  back: vi.fn(),
  push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navMocks.pathname,
  useRouter: () => ({
    back: navMocks.back,
    push: navMocks.push,
  }),
}));

import {
  BackButton,
  NavigationHistoryTracker,
  __resetNavigationHistoryForTests,
} from "./back-button";

function setHistoryLength(length: number) {
  Object.defineProperty(window, "history", {
    configurable: true,
    value: {
      length,
      back: vi.fn(),
    },
  });
}

function setReferrer(referrer: string) {
  Object.defineProperty(document, "referrer", {
    configurable: true,
    value: referrer,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetNavigationHistoryForTests();
  navMocks.pathname = "/";
  setHistoryLength(1);
  setReferrer("");
  window.history.replaceState?.(null, "", "/");
});

afterEach(cleanup);

it("calls router.back() after soft in-app navigation and falls back once returned to entry", () => {
  setHistoryLength(2);
  const { rerender } = render(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/" />
    </>,
  );

  // Navigate forward inside the app: / -> /about
  navMocks.pathname = "/about";
  rerender(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/" />
    </>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.back).toHaveBeenCalledTimes(1);
  expect(navMocks.push).not.toHaveBeenCalled();

  // Browser popstate returns to initial entry "/"
  window.dispatchEvent(new PopStateEvent("popstate"));
  navMocks.pathname = "/";
  rerender(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/tutee" />
    </>,
  );

  // Now at index 0 with no same-origin referrer -> safely falls back instead of leaving the site
  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.back).toHaveBeenCalledTimes(1);
  expect(navMocks.push).toHaveBeenCalledWith("/tutee");
});

it("falls back to fallbackHref on direct landing or external referrer", () => {
  // Direct landing in a fresh tab
  setHistoryLength(1);
  setReferrer("");
  const { unmount } = render(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/" />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.push).toHaveBeenCalledWith("/");
  expect(navMocks.back).not.toHaveBeenCalled();
  unmount();

  // Arrived from an external domain inside an existing tab
  vi.clearAllMocks();
  __resetNavigationHistoryForTests();
  setHistoryLength(5);
  setReferrer("https://external.example/search");
  navMocks.pathname = "/tutee-signup";
  render(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/" />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.push).toHaveBeenCalledWith("/");
  expect(navMocks.back).not.toHaveBeenCalled();
});

it("uses router.back() for a hard navigation from a different same-origin path", () => {
  setHistoryLength(2);
  setReferrer(`${window.location.origin}/about`);
  navMocks.pathname = "/tutee-signup";

  render(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/" />
    </>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.back).toHaveBeenCalledTimes(1);
  expect(navMocks.push).not.toHaveBeenCalled();
});

it("falls back when same-origin referrer points to the current URL (refresh/loop guard)", () => {
  setHistoryLength(2);
  setReferrer(`${window.location.origin}/`);
  navMocks.pathname = "/";

  render(
    <>
      <NavigationHistoryTracker />
      <BackButton fallbackHref="/tutee" />
    </>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Go back" }));
  expect(navMocks.push).toHaveBeenCalledWith("/tutee");
  expect(navMocks.back).not.toHaveBeenCalled();
});

it.each([
  ["en", en],
  ["zh", zh],
] as const)("renders translated accessible label and local onClick override (%s)", (locale, messages) => {
  const onClick = vi.fn();
  render(
    <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages}>
      <BackButton onClick={onClick} />
    </NextIntlClientProvider>,
  );

  const button = screen.getByRole("button", { name: messages.common.goBack });
  expect(button.getAttribute("title")).toBe(messages.common.goBack);
  expect(button.className).toContain("h-11");
  expect(button.className).toContain("lg:h-8");
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);
  expect(navMocks.back).not.toHaveBeenCalled();
  expect(navMocks.push).not.toHaveBeenCalled();
});
