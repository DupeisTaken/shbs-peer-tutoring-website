// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavSidebarScrollShell } from "./nav-sidebar-scroll";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows overflow edge fades and reveals the quiet overlay thumb on active scroll and pointer drag", () => {
  vi.useFakeTimers();
  try {
    const { container } = render(
      <NavSidebarScrollShell label="Management navigation">
        <div>
          <a href="/admin/activity">Activity</a>
          <a href="/admin/database">Database Records</a>
        </div>
      </NavSidebarScrollShell>,
    );

    const scroller = container.querySelector<HTMLElement>(
      "[data-sidebar-scroll]",
    )!;
    const track = container.querySelector<HTMLElement>("[data-sidebar-rail]")!;
    const thumb = container.querySelector<HTMLElement>("[data-sidebar-thumb]")!;

    Object.defineProperties(scroller, {
      scrollHeight: { value: 1200, configurable: true },
      clientHeight: { value: 600, configurable: true },
      scrollTop: { value: 300, writable: true, configurable: true },
    });
    Object.defineProperty(track, "clientHeight", {
      value: 600,
      configurable: true,
    });

    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      new DOMRect(230, 60, 12, 600),
    );
    vi.spyOn(thumb, "getBoundingClientRect").mockReturnValue(
      new DOMRect(234, 210, 3, 300),
    );

    fireEvent.scroll(scroller);
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(track.dataset.overflow).toBe("true");
    expect(track.className).toContain("opacity-100");
    expect(
      container
        .querySelector('[data-sidebar-fade="top"]')
        ?.className.includes("opacity-100"),
    ).toBe(true);
    expect(
      container
        .querySelector('[data-sidebar-fade="bottom"]')
        ?.className.includes("opacity-100"),
    ).toBe(true);
    expect(thumb.style.height).toBe("300px");
    expect(thumb.style.transform).toBe("translateY(150.0px)");

    // Overlay pill fades quietly back to invisible after scrolling settles.
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(track.className).toContain("opacity-0");

    // Non-primary mouse clicks (right-click) must not jump or capture.
    const beforeRightClick = scroller.scrollTop;
    fireEvent.pointerDown(track, {
      pointerId: 2,
      pointerType: "mouse",
      button: 2,
      clientY: 80,
    });
    expect(scroller.scrollTop).toBe(beforeRightClick);

    // Primary click near the bottom of the rail jumps scrollTop downward.
    fireEvent.pointerDown(track, {
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      clientY: 640,
    });
    expect(scroller.scrollTop).toBeGreaterThan(500);
    fireEvent.lostPointerCapture(track, { pointerId: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it("protects sidebar focus rings and clears top/bottom fades via scroll-pt-8 scroll-pb-10", () => {
  const { container } = render(
    <NavSidebarScrollShell label="Management navigation">
      <nav>
        <a href="/admin">Dashboard</a>
      </nav>
    </NavSidebarScrollShell>,
  );

  const scroller = container.querySelector<HTMLElement>(
    "[data-sidebar-scroll]",
  )!;
  const track = container.querySelector<HTMLElement>("[data-sidebar-rail]")!;

  expect(scroller.className).toContain("scroll-pt-8");
  expect(scroller.className).toContain("scroll-pb-10");
  expect(scroller.className).toContain("-mx-1.5");
  expect(scroller.className).toContain("px-1.5");
  expect(track.className).toContain("-end-4.5");
});

it("handles pointer scrubbing on the thumb, clamps bounds, and hides chrome when content fits or collapses", async () => {
  vi.useFakeTimers();
  try {
    let resizeNotify: (() => void) | null = null;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
        constructor(cb: () => void) {
          resizeNotify = cb;
        }
      },
    );

    const { container } = render(
      <NavSidebarScrollShell label="Management navigation">
        <div data-testid="nav-body">
          <a href="/admin">Dashboard</a>
          <a href="/admin/database">Database Records</a>
        </div>
      </NavSidebarScrollShell>,
    );

    const scroller = container.querySelector<HTMLElement>(
      "[data-sidebar-scroll]",
    )!;
    const track = container.querySelector<HTMLElement>("[data-sidebar-rail]")!;
    const thumb = container.querySelector<HTMLElement>("[data-sidebar-thumb]")!;
    const topFade = container.querySelector<HTMLElement>(
      '[data-sidebar-fade="top"]',
    )!;
    const bottomFade = container.querySelector<HTMLElement>(
      '[data-sidebar-fade="bottom"]',
    )!;

    // 1. No-overflow state: chrome stays completely invisible and non-interactive.
    let currentScrollHeight = 400;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => currentScrollHeight, configurable: true },
      clientHeight: { value: 500, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    Object.defineProperty(track, "clientHeight", {
      value: 480,
      configurable: true,
    });
    act(() => {
      resizeNotify?.();
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("false");
    expect(track.className).toContain("pointer-events-none");
    expect(track.className).toContain("opacity-0");
    expect(topFade.className).toContain("opacity-0");
    expect(bottomFade.className).toContain("opacity-0");
    expect(thumb.style.height).toBe("0px");

    // 2. Expanded overflow state: pointer scrubbing directly on thumb updates scrollTop & thumb.
    currentScrollHeight = 1000;
    vi.spyOn(track, "getBoundingClientRect").mockReturnValue(
      new DOMRect(230, 60, 12, 480),
    );
    vi.spyOn(thumb, "getBoundingClientRect").mockReturnValue(
      new DOMRect(234, 60, 3, 240),
    );
    act(() => {
      resizeNotify?.();
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("true");
    expect(bottomFade.className).toContain("opacity-100");
    expect(thumb.style.height).toBe("240px");

    // Pointer down inside the thumb starts drag without jumping.
    fireEvent.pointerDown(track, {
      pointerId: 5,
      pointerType: "mouse",
      button: 0,
      clientY: 120,
    });
    expect(scroller.scrollTop).toBe(0);
    // Secondary pointer is ignored while drag is active.
    fireEvent.pointerDown(track, {
      pointerId: 6,
      pointerType: "mouse",
      button: 0,
      clientY: 400,
    });
    expect(scroller.scrollTop).toBe(0);
    // Move by half of travel (240 / 2 = 120px) => half of maxScroll (500 / 2 = 250).
    fireEvent.pointerMove(track, {
      pointerId: 5,
      pointerType: "mouse",
      clientY: 240,
    });
    expect(scroller.scrollTop).toBe(250);
    expect(thumb.style.transform).toBe("translateY(120.0px)");
    // Move past upper edge clamps to 0; past lower edge clamps to maxScroll (500).
    fireEvent.pointerMove(track, {
      pointerId: 5,
      pointerType: "mouse",
      clientY: -200,
    });
    expect(scroller.scrollTop).toBe(0);
    fireEvent.pointerMove(track, {
      pointerId: 5,
      pointerType: "mouse",
      clientY: 900,
    });
    expect(scroller.scrollTop).toBe(500);
    fireEvent.pointerUp(track, { pointerId: 5 });

    // 3. Collapsing nav sections mid-drag resets drag state and overflow chrome.
    fireEvent.pointerDown(track, {
      pointerId: 7,
      pointerType: "mouse",
      button: 0,
      clientY: 360,
    });
    currentScrollHeight = 320;
    act(() => {
      resizeNotify?.();
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("false");
    expect(track.className).toContain("pointer-events-none");
    expect(topFade.className).toContain("opacity-0");
    expect(bottomFade.className).toContain("opacity-0");
    expect(thumb.style.height).toBe("0px");
    fireEvent.pointerMove(track, {
      pointerId: 7,
      pointerType: "mouse",
      clientY: 120,
    });
    expect(track.dataset.overflow).toBe("false");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
