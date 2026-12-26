// @vitest-environment jsdom
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollCueContainer } from "./scroll-cue-container";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ScrollCueContainer", () => {
  it("hides fades and overlay rail completely when content fits without overflow or clientHeight is zero", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <ScrollCueContainer>
          <div>Short item</div>
        </ScrollCueContainer>,
      );

      const scroller = container.querySelector<HTMLElement>(
        "[data-scroll-viewport]",
      )!;
      const topFade = container.querySelector<HTMLElement>(
        '[data-scroll-fade="top"]',
      )!;
      const bottomFade = container.querySelector<HTMLElement>(
        '[data-scroll-fade="bottom"]',
      )!;
      const rail = container.querySelector<HTMLElement>("[data-scroll-rail]")!;
      const thumb = container.querySelector<HTMLElement>(
        "[data-scroll-thumb]",
      )!;

      let scrollHeight = 200;
      let clientHeight = 240;
      Object.defineProperties(scroller, {
        scrollHeight: { get: () => scrollHeight, configurable: true },
        clientHeight: { get: () => clientHeight, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
      });

      fireEvent.scroll(scroller);
      act(() => {
        vi.advanceTimersByTime(20);
      });

      expect(rail.dataset.overflow).toBe("false");
      expect(rail.className).toContain("pointer-events-none");
      expect(rail.className).toContain("opacity-0");
      expect(topFade.className).toContain("opacity-0");
      expect(bottomFade.className).toContain("opacity-0");
      expect(thumb.style.height).toBe("0px");

      // Collapsed 0px viewport with non-zero scrollHeight must not show false-positive overflow.
      scrollHeight = 500;
      clientHeight = 0;
      fireEvent(window, new Event("resize"));
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(rail.dataset.overflow).toBe("false");
      expect(bottomFade.className).toContain("opacity-0");

      fireEvent.pointerDown(rail, {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientY: 120,
      });
      expect(scroller.scrollTop).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows resting bottom fade and quiet overlay thumb on overflow and supports click-to-jump and drag scrubbing", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <ScrollCueContainer
          as="ul"
          viewportProps={{ "aria-label": "Notifications", tabIndex: 0 }}
        >
          <li>Item 1</li>
          <li>Item 2</li>
        </ScrollCueContainer>,
      );

      const list = screen.getByRole("list", { name: "Notifications" });
      const topFade = container.querySelector<HTMLElement>(
        '[data-scroll-fade="top"]',
      )!;
      const bottomFade = container.querySelector<HTMLElement>(
        '[data-scroll-fade="bottom"]',
      )!;
      const rail = container.querySelector<HTMLElement>("[data-scroll-rail]")!;
      const thumb = container.querySelector<HTMLElement>(
        "[data-scroll-thumb]",
      )!;

      Object.defineProperties(list, {
        scrollHeight: { value: 1000, configurable: true },
        clientHeight: { value: 250, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
      });
      Object.defineProperty(rail, "clientHeight", {
        value: 240,
        configurable: true,
      });
      vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(
        new DOMRect(300, 100, 12, 240),
      );
      vi.spyOn(thumb, "getBoundingClientRect").mockReturnValue(
        new DOMRect(304, 100, 4, 60),
      );

      // Trigger measurement at rest (scrollTop = 0).
      fireEvent(window, new Event("resize"));
      act(() => {
        vi.advanceTimersByTime(20);
      });

      expect(rail.dataset.overflow).toBe("true");
      expect(rail.className).toContain("opacity-100");
      expect(topFade.className).toContain("opacity-0");
      expect(bottomFade.className).toContain("opacity-100");
      expect(thumb.style.height).toBe("60px");
      expect(thumb.style.transform).toBe("translateY(0.0px)");

      // Right-click must not scrub.
      fireEvent.pointerDown(rail, {
        pointerId: 9,
        pointerType: "mouse",
        button: 2,
        clientY: 250,
      });
      expect(list.scrollTop).toBe(0);

      // Dragging directly on the thumb scrubs proportionally and clamps at bounds.
      fireEvent.pointerDown(rail, {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientY: 120,
      });
      // travel = 240 - 60 = 180, maxScroll = 750. deltaY = 90 => scrollTop = 375.
      fireEvent.pointerMove(rail, {
        pointerId: 1,
        pointerType: "mouse",
        clientY: 210,
      });
      expect(list.scrollTop).toBeCloseTo(375, 1);
      expect(topFade.className).toContain("opacity-100");
      expect(bottomFade.className).toContain("opacity-100");

      // Dragging past bottom clamps to maxScroll and hides bottom fade.
      fireEvent.pointerMove(rail, {
        pointerId: 1,
        pointerType: "mouse",
        clientY: 500,
      });
      expect(list.scrollTop).toBe(750);
      expect(bottomFade.className).toContain("opacity-0");
      expect(topFade.className).toContain("opacity-100");

      fireEvent.pointerUp(rail, { pointerId: 1 });

      // Clicking near top of track jumps upward.
      vi.spyOn(thumb, "getBoundingClientRect").mockReturnValue(
        new DOMRect(304, 280, 4, 60),
      );
      fireEvent.pointerDown(rail, {
        pointerId: 2,
        pointerType: "mouse",
        button: 0,
        clientY: 110,
      });
      expect(list.scrollTop).toBe(0);
      fireEvent.pointerCancel(rail, { pointerId: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("offsets the overlay rail below a sticky header ref, unobserves removed children, and cleans up styles on unmount", async () => {
    vi.useFakeTimers();
    try {
      const observe = vi.fn();
      const unobserve = vi.fn();
      const disconnect = vi.fn();
      let resizeCallback: (() => void) | null = null;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe = observe;
          unobserve = unobserve;
          disconnect = disconnect;
          constructor(callback: () => void) {
            resizeCallback = callback;
          }
        },
      );

      const headerRef = createRef<HTMLDivElement>();
      const { container, unmount } = render(
        <ScrollCueContainer
          showTopFade={false}
          topInsetRef={headerRef}
          viewportProps={{ tabIndex: 0 }}
        >
          <div ref={headerRef}>Sticky header</div>
          <div data-testid="removable">Body section</div>
        </ScrollCueContainer>,
      );

      expect(container.querySelector('[data-scroll-fade="top"]')).toBeNull();
      expect(
        container.querySelector("[data-scroll-focus-ring]"),
      ).not.toBeNull();
      const rail = container.querySelector<HTMLElement>("[data-scroll-rail]")!;
      const viewport = container.querySelector<HTMLElement>(
        "[data-scroll-viewport]",
      )!;
      Object.defineProperty(headerRef.current!, "offsetHeight", {
        value: 68,
        configurable: true,
      });

      act(() => {
        resizeCallback?.();
        vi.advanceTimersByTime(20);
      });
      expect(rail.style.top).toBe("74px");
      expect(viewport.style.scrollPaddingTop).toBe("76px");

      const removable = screen.getByTestId("removable");
      expect(observe).toHaveBeenCalledWith(removable);
      await act(async () => {
        removable.remove();
        await Promise.resolve();
      });
      expect(unobserve).toHaveBeenCalledWith(removable);

      unmount();
      expect(disconnect).toHaveBeenCalled();
      expect(rail.style.top).toBe("");
      expect(viewport.style.scrollPaddingTop).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores secondary pointers mid-drag, releases on lostPointerCapture, and re-measures on syncKey and collapse", () => {
    let currentScrollHeight = 800;
    const { container, rerender } = render(
      <ScrollCueContainer syncKey="closed">
        <div>Row</div>
      </ScrollCueContainer>,
    );

    const scroller = container.querySelector<HTMLElement>(
      "[data-scroll-viewport]",
    )!;
    const rail = container.querySelector<HTMLElement>("[data-scroll-rail]")!;
    const thumb = container.querySelector<HTMLElement>("[data-scroll-thumb]")!;
    const bottomFade = container.querySelector<HTMLElement>(
      '[data-scroll-fade="bottom"]',
    )!;

    Object.defineProperties(scroller, {
      scrollHeight: { get: () => currentScrollHeight, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    Object.defineProperty(rail, "clientHeight", {
      value: 188,
      configurable: true,
    });
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(
      new DOMRect(200, 100, 12, 188),
    );
    vi.spyOn(thumb, "getBoundingClientRect").mockReturnValue(
      new DOMRect(204, 100, 4, 47),
    );

    // Changing syncKey immediately re-measures without waiting for ResizeObserver.
    rerender(
      <ScrollCueContainer syncKey="open">
        <div>Row</div>
      </ScrollCueContainer>,
    );
    expect(rail.dataset.overflow).toBe("true");
    expect(bottomFade.className).toContain("opacity-100");

    // Start drag on thumb with pointerId=1; secondary pointerId=2 must be ignored.
    fireEvent.pointerDown(rail, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientY: 110,
    });
    fireEvent.pointerDown(rail, {
      pointerId: 2,
      pointerType: "mouse",
      button: 0,
      clientY: 260,
    });
    fireEvent.pointerMove(rail, {
      pointerId: 2,
      pointerType: "mouse",
      clientY: 280,
    });
    expect(scroller.scrollTop).toBe(0);

    // Release via lostPointerCapture so subsequent moves on pointerId=1 are ignored.
    fireEvent.lostPointerCapture(rail, { pointerId: 1 });
    fireEvent.pointerMove(rail, {
      pointerId: 1,
      pointerType: "mouse",
      clientY: 250,
    });
    expect(scroller.scrollTop).toBe(0);

    // Collapsing content mid-drag clears drag state and overflow chrome cleanly.
    fireEvent.pointerDown(rail, {
      pointerId: 3,
      pointerType: "mouse",
      button: 0,
      clientY: 110,
    });
    currentScrollHeight = 160;
    rerender(
      <ScrollCueContainer syncKey="collapsed">
        <div>Row</div>
      </ScrollCueContainer>,
    );
    expect(rail.dataset.overflow).toBe("false");
    expect(rail.className).toContain("opacity-0");
    expect(bottomFade.className).toContain("opacity-0");
    expect(thumb.style.height).toBe("0px");
    fireEvent.pointerMove(rail, {
      pointerId: 3,
      pointerType: "mouse",
      clientY: 260,
    });
    expect(scroller.scrollTop).toBe(0);
  });

  it("syncs immediately when an enclosing dialog receives the open attribute", async () => {
    const { container } = render(
      <dialog>
        <ScrollCueContainer>
          <div>Modal content</div>
        </ScrollCueContainer>
      </dialog>,
    );
    const dialog = container.querySelector("dialog")!;
    const scroller = container.querySelector<HTMLElement>(
      "[data-scroll-viewport]",
    )!;
    const rail = container.querySelector<HTMLElement>("[data-scroll-rail]")!;
    expect(rail.dataset.overflow).toBe("false");

    Object.defineProperties(scroller, {
      scrollHeight: { value: 900, configurable: true },
      clientHeight: { value: 300, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    await act(async () => {
      dialog.setAttribute("open", "");
      await Promise.resolve();
    });
    expect(rail.dataset.overflow).toBe("true");
  });
});
