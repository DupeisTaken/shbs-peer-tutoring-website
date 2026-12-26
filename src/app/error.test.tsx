// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../messages/en.json";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import RouteError from "./error";

const state = vi.hoisted(() => ({ throwHeader: false }));

vi.mock("~/app/_components/public-header", () => ({
  PublicHeader: ({ skipLabel }: { skipLabel?: string }) => {
    if (state.throwHeader) {
      throw new Error("Header provider missing");
    }
    return <header data-testid="public-header">{skipLabel}</header>;
  },
}));

afterEach(() => {
  cleanup();
  state.throwHeader = false;
  vi.restoreAllMocks();
});

describe("RouteError", () => {
  it("renders an h1 heading, localized actions, and safe error digest", () => {
    const reset = vi.fn();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <BrandingProvider branding={resolveBranding({})}>
          <RouteError
            error={Object.assign(new Error("boom"), { digest: "err-digest-42" })}
            reset={reset}
          />
        </BrandingProvider>
      </NextIntlClientProvider>,
    );

    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.textContent).toBe(en.pageRecovery.errorTitle);
    expect(screen.getByText(en.pageRecovery.errorBody)).toBeTruthy();
    expect(screen.getByText("err-digest-42")).toBeTruthy();
    expect(consoleError).toHaveBeenCalledWith("[RouteError]", {
      digest: "err-digest-42",
    });

    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(reset).toHaveBeenCalledTimes(1);

    expect(
      screen.getByRole("link", { name: en.workflows.home }).getAttribute("href"),
    ).toBe("/");
  });

  it("falls back safely when intl and PublicHeader providers are unavailable", () => {
    state.throwHeader = true;
    const reset = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(<RouteError error={new Error("raw secret error")} reset={reset} />);

    const h1 = screen.getByRole("heading", { level: 1 });
    expect(h1.textContent).toBe("Could Not Load Page");
    expect(screen.queryByText("raw secret error")).toBeNull();
    const banner = screen.getByRole("banner");
    expect(banner).toBeTruthy();
    expect(banner.classList.contains("no-print")).toBe(true);
    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    expect(main.tabIndex).toBe(-1);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reset).toHaveBeenCalledTimes(1);
    const homeLinks = screen.getAllByRole("link", { name: "Home" });
    expect(
      homeLinks.every((link) => link.getAttribute("href") === "/"),
    ).toBe(true);
    expect(homeLinks[0]!.className).toContain("min-h-11");
  });
});
