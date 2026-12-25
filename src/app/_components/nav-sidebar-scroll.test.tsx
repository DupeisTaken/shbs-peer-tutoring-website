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
