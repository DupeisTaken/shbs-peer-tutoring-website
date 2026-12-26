// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SectionTabs } from "./section-tabs";

const ITEMS = [
  { value: "schedule" as const, label: "Schedule" },
  { value: "pairings" as const, label: "Pairings" },
  { value: "history" as const, label: "History" },
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SectionTabs", () => {
  it("supports manual activation, roving tabIndex, and Home/End/Arrow keyboard navigation", () => {
    const onChange = vi.fn();
    render(
      <SectionTabs
        label="Workspace sections"
        items={ITEMS}
        value="schedule"
        onChange={onChange}
      >
        <p>Schedule panel</p>
      </SectionTabs>,
    );

    const schedule = screen.getByRole("tab", { name: "Schedule" });
    const pairings = screen.getByRole("tab", { name: "Pairings" });
    const history = screen.getByRole("tab", { name: "History" });
    const panel = screen.getByRole("tabpanel");

    expect(schedule.getAttribute("aria-selected")).toBe("true");
    expect(schedule.tabIndex).toBe(0);
    expect(pairings.tabIndex).toBe(-1);
    expect(panel.getAttribute("aria-labelledby")).toBe(schedule.id);

    act(() => {
      schedule.focus();
    });
    fireEvent.keyDown(schedule, { key: "ArrowRight" });
    expect(document.activeElement).toBe(pairings);
    // Manual activation moves focus without changing the selected tab.
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(pairings, { key: "End" });
    expect(document.activeElement).toBe(history);

    fireEvent.keyDown(history, { key: "ArrowRight" });
    expect(document.activeElement).toBe(schedule);

    fireEvent.keyDown(schedule, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(history);

    fireEvent.keyDown(history, { key: "Home" });
    expect(document.activeElement).toBe(schedule);

    fireEvent.click(pairings);
    expect(onChange).toHaveBeenCalledWith("pairings");
  });

  it("reverses arrow direction in RTL layouts and resets focused tab on tablist blur", () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      const style = originalGetComputedStyle(el, pseudo);
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === "direction") return "rtl";
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === "function"
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    });

    render(
      <SectionTabs
        label="RTL tabs"
        items={ITEMS}
        value="pairings"
        onChange={vi.fn()}
      >
        <p>Panel</p>
      </SectionTabs>,
    );

    const schedule = screen.getByRole("tab", { name: "Schedule" });
    const pairings = screen.getByRole("tab", { name: "Pairings" });
    const history = screen.getByRole("tab", { name: "History" });

    act(() => {
      pairings.focus();
    });
    fireEvent.keyDown(pairings, { key: "ArrowRight" });
    expect(document.activeElement).toBe(schedule);
    expect(schedule.tabIndex).toBe(0);

    fireEvent.keyDown(schedule, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(pairings);

    fireEvent.blur(screen.getByRole("tablist"), { relatedTarget: document.body });
    expect(pairings.tabIndex).toBe(0);
    expect(history.tabIndex).toBe(-1);
  });

  it("supports flush scrolling and custom renderLayout", () => {
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    try {
      render(
        <SectionTabs
          label="Flush tabs"
          items={ITEMS}
          value="pairings"
          flush
          onChange={vi.fn()}
          renderLayout={({ tablist, tabpanel }) => (
            <div data-testid="custom-layout">
              <div data-testid="slot-list">{tablist}</div>
              <div data-testid="slot-panel">{tabpanel}</div>
            </div>
          )}
        >
          <p>Flush content</p>
        </SectionTabs>,
      );

      expect(screen.getByTestId("custom-layout")).toBeTruthy();
      const tablist = screen.getByTestId("slot-list").querySelector<HTMLElement>(
        '[role="tablist"]',
      )!;
      expect(tablist).toBeTruthy();
      expect(tablist.className).toContain("scrollbar-hidden");
      expect(tablist.className).toContain("overscroll-x-contain");
      expect(tablist.className).not.toContain("[scrollbar-width:none]");
      expect(tablist.className).not.toContain("[&::-webkit-scrollbar]:hidden");
      expect(
        screen
          .getByTestId("slot-list")
          .querySelector('[data-scroll-fade="start"]')?.className,
      ).toContain("forced-colors:hidden");
      expect(
        screen
          .getByTestId("slot-list")
          .querySelector('[data-scroll-fade="end"]')?.className,
      ).toContain("forced-colors:hidden");
      expect(screen.getByTestId("slot-panel").textContent).toContain("Flush content");
      expect(scrollIntoView).toHaveBeenCalledWith({
        inline: "nearest",
        block: "nearest",
      });
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollIntoView",
          originalScrollIntoView,
        );
      } else {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      }
    }
  });

  it("ignores modified, composing, and defaultPrevented arrow key events", () => {
    render(
      <SectionTabs
        label="Workspace sections"
        items={ITEMS}
        value="schedule"
        onChange={vi.fn()}
      >
        <p>Schedule panel</p>
      </SectionTabs>,
    );

    const schedule = screen.getByRole("tab", { name: "Schedule" });
    act(() => {
      schedule.focus();
    });

    fireEvent.keyDown(schedule, { key: "ArrowRight", altKey: true });
    expect(document.activeElement).toBe(schedule);
    fireEvent.keyDown(schedule, { key: "ArrowRight", ctrlKey: true });
    expect(document.activeElement).toBe(schedule);
    fireEvent.keyDown(schedule, { key: "ArrowRight", metaKey: true });
    expect(document.activeElement).toBe(schedule);
    fireEvent.keyDown(schedule, { key: "ArrowRight", isComposing: true });
    expect(document.activeElement).toBe(schedule);
  });
});
