// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import GlobalError from "./global-error";

afterEach(() => {
  cleanup();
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
      "Something Went Wrong",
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
});
