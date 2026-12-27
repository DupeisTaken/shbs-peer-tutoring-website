// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import GlobalError from "./global-error";

afterEach(() => {
  cleanup();
  document.cookie = "NEXT_LOCALE=; max-age=0; path=/";
  vi.restoreAllMocks();
});

describe("GlobalError", () => {
  it("preserves the main landmark, places role=alert inside it, uses a native anchor, and surfaces safe digest", () => {
    const reset = vi.fn();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { container } = render(
      <GlobalError
        error={Object.assign(new Error("internal stack detail"), {
          digest: "global-digest-99",
        })}
        reset={reset}
      />,
      { container: document.documentElement },
    );

    const main = container.querySelector("main");
    expect(main).toBeTruthy();
    expect(main?.getAttribute("role")).toBeNull();

    const alert = main?.querySelector('[role="alert"]');
    expect(alert).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Could Not Load Page",
    );
    expect(screen.getByText("global-digest-99")).toBeTruthy();
    expect(screen.queryByText("internal stack detail")).toBeNull();
    expect(consoleError).toHaveBeenCalledWith("[GlobalError]", {
      digest: "global-digest-99",
    });

    const home = screen.getByRole("link", { name: "Home" });
    expect(home.tagName).toBe("A");
    expect(home.getAttribute("href")).toBe("/");

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("omits the digest line when error.digest is blank", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    render(
      <GlobalError
        error={Object.assign(new Error("secret"), { digest: "   " })}
        reset={vi.fn()}
      />,
      { container: document.documentElement },
    );

    expect(consoleError).not.toHaveBeenCalled();
    expect(screen.queryByText("secret")).toBeNull();
  });

  it("localizes copy and html lang/dir from NEXT_LOCALE cookie", () => {
    document.cookie = "NEXT_LOCALE=zh; path=/";
    const reset = vi.fn();

    render(
      <GlobalError error={new Error("boom")} reset={reset} />,
      { container: document.documentElement },
    );

    expect(document.documentElement.getAttribute("lang")).toBe("zh");
    expect(document.documentElement.getAttribute("dir")).toBe("ltr");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "页面加载出错",
    );
    expect(screen.getByRole("link", { name: "首页" }).getAttribute("href")).toBe(
      "/",
    );
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
