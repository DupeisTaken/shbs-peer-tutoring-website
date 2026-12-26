/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../messages/en.json";
import { NotificationViewport } from "~/app/_components/ui/top-toast";
import { AdminSaveNotificationsPortal } from "./admin-save-notifications-portal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AdminSaveNotificationsPortal", () => {
  it("preserves active save error notifications across inline fallback, viewport mount, replacement, nested unmount, and final inline fallback without observing document.body", () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");

    const wrap = (node: React.ReactNode) => (
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        {node}
      </NextIntlClientProvider>
    );

    const renderHarness = (viewports: React.ReactNode = null) =>
      wrap(
        <>
          {viewports}
          <div data-testid="inline-host">
            <AdminSaveNotificationsPortal />
          </div>
        </>,
      );

    const { rerender } = render(renderHarness());

    // Emit a real unresolved save error while rendered in the initial inline fallback.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("admin-save-result", {
          detail: { kind: "error", message: "Synthetic persistence failure" },
        }),
      );
    });

    const inlineHost = screen.getByTestId("inline-host");
    expect(inlineHost.querySelector('[role="alert"]')?.textContent).toContain(
      "Synthetic persistence failure",
    );
    expect(
      observeSpy.mock.calls.some(([target]) => target === document.body),
    ).toBe(false);

    // Mounting NotificationViewport portals the existing active error without losing it.
    rerender(renderHarness(<NotificationViewport key="vp-1" />));

    const firstStack = document.querySelector("[data-toast-stack]")!;
    expect(firstStack.querySelector('[role="alert"]')?.textContent).toContain(
      "Synthetic persistence failure",
    );
    expect(
      screen.getByTestId("inline-host").querySelector('[role="alert"]'),
    ).toBeNull();

    // Replacing NotificationViewport moves the existing active error to the new stack.
    rerender(
      renderHarness(
        <>
          <NotificationViewport key="vp-2" />
          {null}
        </>,
      ),
    );

    const secondStack = document.querySelector("[data-toast-stack]")!;
    expect(secondStack).not.toBe(firstStack);
    expect(secondStack.querySelector('[role="alert"]')?.textContent).toContain(
      "Synthetic persistence failure",
    );

    // Mounting a nested viewport and removing it falls back to the outer viewport with error intact.
    rerender(
      renderHarness(
        <>
          <NotificationViewport key="vp-2" />
          <NotificationViewport key="vp-nested" />
        </>,
      ),
    );
    const stacks = document.querySelectorAll("[data-toast-stack]");
    expect(stacks).toHaveLength(2);
    expect(stacks[1]!.querySelector('[role="alert"]')?.textContent).toContain(
      "Synthetic persistence failure",
    );

    rerender(
      renderHarness(
        <>
          <NotificationViewport key="vp-2" />
          {null}
        </>,
      ),
    );
    expect(secondStack.querySelector('[role="alert"]')?.textContent).toContain(
      "Synthetic persistence failure",
    );

    // Removing the last viewport falls back inline while still preserving the active error.
    rerender(renderHarness());
    expect(
      screen.getByTestId("inline-host").querySelector('[role="alert"]')
        ?.textContent,
    ).toContain("Synthetic persistence failure");
    expect(
      observeSpy.mock.calls.some(([target]) => target === document.body),
    ).toBe(false);
  });
});
