// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClampedPopover } from "./use-clamped-popover";

let currentRect = new DOMRect(100, 50, 200, 120);
let resizeCallbacks: Array<() => void> = [];

function PopoverFixture({ open }: { open: boolean }) {
  const ref = useClampedPopover<HTMLDivElement>(open);
  return (
    <div ref={ref} data-testid="popover">
      Panel
    </div>
  );
}

beforeEach(() => {
  currentRect = new DOMRect(100, 50, 200, 120);
  resizeCallbacks = [];
  vi.stubGlobal("innerWidth", 500);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      constructor(cb: () => void) {
        resizeCallbacks.push(cb);
      }
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => currentRect,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useClampedPopover", () => {
  it("leaves transform empty when closed or inside viewport gutters", () => {
    const { rerender } = render(<PopoverFixture open={false} />);
    const panel = screen.getByTestId("popover");
    expect(panel.style.transform).toBe("");

    rerender(<PopoverFixture open />);
    expect(panel.style.transform).toBe("");
  });

  it("clamps right and left viewport overflow and resets on close", () => {
    currentRect = new DOMRect(340, 50, 200, 120); // right = 540 > 500 - 16 (484) -> shift -56
    const { rerender } = render(<PopoverFixture open />);
    const panel = screen.getByTestId("popover");
    expect(panel.style.transform).toBe("translateX(-56px)");

    // Simulate resize overflowing the left gutter (left = -20 < 16 -> shift +36)
    currentRect = new DOMRect(-20, 50, 200, 120);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(panel.style.transform).toBe("translateX(36px)");

    // ResizeObserver callback also re-clamps when popover fits again.
    currentRect = new DOMRect(100, 50, 200, 120);
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
    });
    expect(panel.style.transform).toBe("");

    // Closing clears any inline transform.
    currentRect = new DOMRect(350, 50, 200, 120);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(panel.style.transform).toBe("translateX(-66px)");
    rerender(<PopoverFixture open={false} />);
    expect(panel.style.transform).toBe("");
  });
});
