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

    // Closing clears any inline transform and maxHeight.
    currentRect = new DOMRect(350, 50, 200, 120);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(panel.style.transform).toBe("translateX(-66px)");
    expect(panel.style.maxHeight).not.toBe("");
    rerender(<PopoverFixture open={false} />);
    expect(panel.style.transform).toBe("");
    expect(panel.style.maxHeight).toBe("");
  });

  it("sets viewport-bounded maxHeight from visualViewport height and re-clamps on ancestor scroll", () => {
    vi.stubGlobal("innerHeight", 800);
    const listeners = new Map<string, Set<EventListener>>();
    const visualViewport = {
      width: 400,
      height: 420,
      addEventListener: (type: string, fn: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    };
    vi.stubGlobal("visualViewport", visualViewport);

    // rect.top = 100 -> available = 420 - 100 - 16 = 304px
    currentRect = new DOMRect(50, 100, 200, 260);
    render(<PopoverFixture open />);
    const panel = screen.getByTestId("popover");
    expect(panel.style.maxHeight).toBe("304px");

    // Ancestor scroll moves rect.top down to 220 -> available = 420 - 220 - 16 = 184px
    currentRect = new DOMRect(50, 220, 200, 260);
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(panel.style.maxHeight).toBe("184px");

    // Very small remaining height floors cleanly at 120px
    visualViewport.height = 260;
    currentRect = new DOMRect(50, 200, 200, 260);
    act(() => {
      listeners.get("resize")?.forEach((fn) => fn(new Event("resize")));
    });
    expect(panel.style.maxHeight).toBe("120px");
  });

  it("suppresses CSS transitions with !important during unshifted measurement and restores pre-existing inline transition priority", () => {
    vi.stubGlobal("innerWidth", 375);
    const observedDuringMeasure: Array<{
      value: string;
      priority: string;
      transform: string;
    }> = [];
    vi.spyOn(
      HTMLElement.prototype,
      "getBoundingClientRect",
    ).mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "popover") {
        observedDuringMeasure.push({
          value: this.style.getPropertyValue("transition"),
          priority: this.style.getPropertyPriority("transition"),
          transform: this.style.transform,
        });
        return new DOMRect(-32, 56, 343, 300);
      }
      return currentRect;
    });

    render(<PopoverFixture open />);
    const panel = screen.getByTestId("popover");

    // During measurement, transition must be disabled with !important so
    // `@media (prefers-reduced-motion: reduce)`'s 0.01ms rule cannot cause
    // getBoundingClientRect() to read a stale previous translateX().
    expect(observedDuringMeasure[0]).toEqual({
      value: "none",
      priority: "important",
      transform: "",
    });
    expect(panel.style.transform).toBe("translateX(48px)");
    expect(panel.style.getPropertyValue("transition")).toBe("");

    // Pre-existing inline transition + priority survives re-measurement on ResizeObserver.
    panel.style.setProperty("transition", "opacity 150ms ease", "important");
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
    });
    expect(observedDuringMeasure.at(-1)).toEqual({
      value: "none",
      priority: "important",
      transform: "",
    });
    expect(panel.style.getPropertyValue("transition")).toBe(
      "opacity 150ms ease",
    );
    expect(panel.style.getPropertyPriority("transition")).toBe("important");
    expect(panel.style.transform).toBe("translateX(48px)");
  });
});
