// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { RouteErrorPanel, sanitizeDigest } from "./route-error-panel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("sanitizeDigest", () => {
  it("trims valid digests, rejects non-strings/empty strings, and caps length at 64", () => {
    expect(sanitizeDigest("  abc-123  ")).toBe("abc-123");
    expect(sanitizeDigest("   ")).toBeNull();
    expect(sanitizeDigest(null)).toBeNull();
    expect(sanitizeDigest(42)).toBeNull();
    expect(sanitizeDigest("x".repeat(90))).toBe("x".repeat(64));
  });
});

describe("RouteErrorPanel", () => {
  it("renders localized recovery copy, contextual workspace return link, and safe digest without duplicating <main>", () => {
    const reset = vi.fn();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { container } = render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <RouteErrorPanel
          error={Object.assign(new Error("internal stack detail"), {
            digest: "digest-77",
          })}
          reset={reset}
          returnHref="/admin"
          returnLabelKey="components.workspaceTitles.management"
          returnFallbackLabel="Management"
        />
      </NextIntlClientProvider>,
    );

    expect(container.querySelector("main")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      en.pageRecovery.errorTitle,
    );
    expect(screen.queryByText("internal stack detail")).toBeNull();
    expect(screen.getByText("digest-77")).toBeTruthy();
    expect(consoleError).toHaveBeenCalledWith("[RouteError]", {
      digest: "digest-77",
    });

    fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
    expect(reset).toHaveBeenCalledTimes(1);

    expect(
      screen
        .getByRole("link", { name: en.components.workspaceTitles.management })
        .getAttribute("href"),
    ).toBe("/admin");
    expect(
      screen.getByRole("link", { name: en.workflows.home }).getAttribute("href"),
    ).toBe("/");
  });

  it("wraps in a focusable <main id='main-content' tabIndex={-1}> when wrapInMain is set and falls back safely without intl provider", () => {
    const reset = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <RouteErrorPanel
        error={new Error("secret failure")}
        reset={reset}
        returnHref="/dashboard"
        returnLabelKey="components.workspaceTitles.tutor"
        returnFallbackLabel="Tutor"
        wrapInMain
      />,
    );

    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    expect(main.tabIndex).toBe(-1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Could Not Load Page",
    );
    expect(screen.queryByText("secret failure")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Tutor" }).getAttribute("href"),
    ).toBe("/dashboard");
    expect(
      screen.getByRole("link", { name: "Home" }).getAttribute("href"),
    ).toBe("/");
  });
});
