// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SectionLinks } from "./section-links";

const navState = vi.hoisted(() => ({ pathname: "/student" }));

vi.mock("next/navigation", () => ({
  usePathname: () => navState.pathname,
}));

const ITEMS = [
  { href: "/student", label: "Dashboard" },
  { href: "/student?view=schedule", label: "Schedule" },
  { href: "/student?view=requests", label: "Requests" },
];

beforeEach(() => {
  navState.pathname = "/student";
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SectionLinks", () => {
  it("marks the active route from usePathname with aria-current=page", () => {
    render(<SectionLinks label="Tutee sections" items={ITEMS} />);

    expect(
      screen.getByRole("navigation", { name: "Tutee sections" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Dashboard" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      screen.getByRole("link", { name: "Schedule" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("supports currentHref overrides and flush scrolling of the active link", () => {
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
        <SectionLinks
          label="Tutee sections"
          items={ITEMS}
          currentHref="/student?view=requests"
          flush
        />,
      );

      const nav = screen.getByRole("navigation", { name: "Tutee sections" });
      expect(nav.className).toContain("scrollbar-hidden");
      expect(nav.className).toContain("overscroll-x-contain");
      expect(nav.className).not.toContain("[scrollbar-width:none]");
      expect(nav.className).not.toContain("[&::-webkit-scrollbar]:hidden");
      const wrapper = nav.parentElement!;
      expect(wrapper.className).toContain("relative");
      expect(
        wrapper.querySelector('[data-scroll-fade="start"]')?.className,
      ).toContain("forced-colors:hidden");
      expect(
        wrapper.querySelector('[data-scroll-fade="end"]')?.className,
      ).toContain("forced-colors:hidden");
      const active = screen.getByRole("link", { name: "Requests" });
      expect(active.getAttribute("aria-current")).toBe("page");
      expect(active.className).toContain("whitespace-nowrap");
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
});
