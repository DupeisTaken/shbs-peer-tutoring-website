/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import { HeaderMenu, HeaderMenuGroup } from "./header-menu";

const items = [{ href: "/dashboard", label: "Dashboard" }];

afterEach(cleanup);

describe("HeaderMenu", () => {
  it("marks a fallback label without changing the menu language or destination", () => {
    render(
      <div lang="zh">
        <HeaderMenu
          label="菜单"
          items={[{ href: "/p/synthetic", label: "English label", lang: "en" }]}
        />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "菜单" });
    fireEvent.click(trigger);
    const link = screen.getByRole("link", { name: "English label" });
    expect(link.lang).toBe("en");
    expect(link.className).not.toContain("mx-1.5");
    expect(link.getAttribute("href")).toBe("/p/synthetic");
    expect(trigger.closest("[lang]")?.getAttribute("lang")).toBe("zh");
    expect(
      screen.getByRole("dialog", { name: "菜单" }).hasAttribute("lang"),
    ).toBe(false);
  });

  it("opens accessibly and closes when the user clicks outside", () => {
    render(<HeaderMenu label="Menu" items={items} />);
    const trigger = screen.getByRole("button", { name: "Menu" });

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Menu" })).toBeTruthy();

    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
  });

  it("closes an open sibling menu before opening the next one", () => {
    render(
      <HeaderMenuGroup>
        <HeaderMenu label="First" items={items} />
        <HeaderMenu label="Second" items={items} />
      </HeaderMenuGroup>,
    );
    const first = screen.getByRole("button", { name: "First" });
    const second = screen.getByRole("button", { name: "Second" });

    fireEvent.click(first);
    expect(first.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(second);
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(second.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("dialog", { name: "First" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Second" })).toBeTruthy();
  });

  it("restores trigger focus when Escape dismisses the menu and calls preventDefault/stopPropagation", () => {
    render(<HeaderMenu label="Menu" items={items} />);
    const trigger = screen.getByRole("button", { name: "Menu" });

    fireEvent.click(trigger);
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    const stopPropagation = vi.spyOn(escape, "stopPropagation");
    fireEvent(document, escape);

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(escape.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  });

  it("ignores Escape when defaultPrevented or when an open native dialog sits above it", () => {
    render(
      <div>
        <HeaderMenu label="Header Menu" items={items} />
        <dialog open>
          <button type="button">Modal control</button>
        </dialog>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Header Menu" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const modalControl = screen.getByRole("button", { name: "Modal control" });
    modalControl.focus();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(modalControl, escape);

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(escape.defaultPrevented).toBe(false);
  });

  it("renders an optional item description beneath the menu link label", () => {
    render(
      <HeaderMenu
        label="Menu"
        items={[
          {
            href: "/viewer",
            label: "Follow the Program",
            description: "For school faculty, parents, college staff, and guests",
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const link = screen.getByRole("link", { name: /Follow the Program/ });
    expect(link.getAttribute("href")).toBe("/viewer");
    expect(link.textContent).toContain(
      "For school faculty, parents, college staff, and guests",
    );
  });

  it("groups consecutive items into sections with divider breathing room and anchors footerAction at the bottom", () => {
    render(
      <HeaderMenu
        label="Sign In & Join"
        panelWidth="wide"
        compact
        items={[
          { href: "/tutee", label: "Request a Tutor", group: "Join the Program" },
          { href: "/tutor", label: "Become a Tutor", group: "Join the Program" },
          {
            href: "/about",
            label: "About the Program",
            group: "Access Program Information",
            separatorBefore: true,
          },
          {
            href: "/privacy",
            label: "Privacy policy",
            group: "Access Program Information",
          },
        ]}
        footerAction={{ href: "/signin", label: "Sign In" }}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Sign In & Join" });
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Sign In & Join" });
    const links = Array.from(dialog.querySelectorAll("a"));
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/tutee",
      "/tutor",
      "/about",
      "/privacy",
      "/signin",
    ]);

    const joinHeading = screen.getByText("Join the Program");
    const infoHeading = screen.getByText("Access Program Information");
    expect(dialog.className).toContain("mt-3");
    expect(dialog.className).toContain("lg:mt-5");
    expect(dialog.className).toContain("w-64");
    expect(joinHeading.className).not.toContain("first:pt-1");
    expect(joinHeading.className).toContain("pb-0.5");
    expect(joinHeading.className).toContain("lg:pb-1.5");
    expect(joinHeading.parentElement?.className).toContain("pt-3");
    expect(joinHeading.parentElement?.className).toContain("lg:pt-2");
    expect(infoHeading.className).not.toContain("first:pt-1");
    expect(infoHeading.parentElement?.className).toContain("border-t");
    expect(infoHeading.parentElement?.className).toContain("pt-4.5");
    expect(infoHeading.parentElement?.className).toContain("lg:pt-3.5");

    const signInLink = screen.getByRole("link", { name: "Sign In" });
    const requestTutorLink = screen.getByRole("link", {
      name: "Request a Tutor",
    });
    expect(requestTutorLink.className).toContain("mx-1.5");
    expect(signInLink.className).not.toContain("mx-1.5");
    expect(signInLink.className).toContain("text-accent-700");
    expect(signInLink.className).toContain("px-3");
    expect(signInLink.parentElement?.className).toContain("border-t");
    const arrowIcon = signInLink.querySelector('svg[aria-hidden="true"]');
    expect(arrowIcon).toBeTruthy();
    const arrowClass = arrowIcon?.getAttribute("class") ?? "";
    expect(arrowClass).toContain("rtl:rotate-180");
    expect(arrowClass).toContain("motion-safe:group-hover/footer:translate-x-0.5");
    expect(arrowClass).toContain(
      "motion-safe:rtl:group-hover/footer:-translate-x-0.5",
    );
    expect(arrowClass).toContain("motion-reduce:transition-none");
    fireEvent.click(signInLink);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "Sign In & Join" })).toBeNull();
  });

  it("renders a footerAction-only menu even when items is empty and preserves footerAction lang", () => {
    render(
      <div lang="zh">
        <HeaderMenu
          label="Account"
          items={[]}
          footerAction={{
            href: "/signin",
            label: "Sign In",
            lang: "en",
          }}
        />
      </div>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const link = screen.getByRole("link", { name: "Sign In" });
    expect(link.getAttribute("href")).toBe("/signin");
    expect(link.lang).toBe("en");
    expect(link.className).toContain("text-accent-700");
    expect(link.parentElement?.className).not.toContain("border-t");
  });

  it("omits a stray top divider for children when items is empty and avoids duplicating headings on intra-group separators", () => {
    const { unmount } = render(
      <HeaderMenu label="Controls" items={[]}>
        <p>Only custom controls</p>
      </HeaderMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Controls" }));
    const customText = screen.getByText("Only custom controls");
    expect(customText.parentElement?.className).not.toContain("border-t");
    unmount();

    render(
      <HeaderMenu
        label="Grouped"
        items={[
          {
            href: "/a",
            label: "Alpha",
            group: "Resources",
            separatorBefore: true,
          },
          {
            href: "/b",
            label: "Beta",
            group: "Resources",
            separatorBefore: true,
          },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Grouped" }));
    expect(screen.getAllByText("Resources")).toHaveLength(1);
    const alphaSection = screen.getByText("Resources").parentElement;
    expect(alphaSection?.className).not.toContain("border-t");
    const betaLink = screen.getByRole("link", { name: "Beta" });
    expect(betaLink.className).toContain("mx-1.5");
    expect(betaLink.parentElement?.parentElement?.className).toContain(
      "border-t",
    );
  });

  it("renders nothing when items, children, and footerAction are all absent, and separates children from footerAction with a hairline divider", () => {
    const { container, unmount } = render(
      <HeaderMenu label="Empty" items={[]} />,
    );
    expect(container.firstChild).toBeNull();
    unmount();

    render(
      <HeaderMenu
        label="Controls"
        items={[]}
        footerAction={{ href: "/signin", label: "Sign In" }}
      >
        <p>Custom controls</p>
      </HeaderMenu>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Controls" }));
    const customText = screen.getByText("Custom controls");
    expect(customText.parentElement?.className).not.toContain("border-t");
    const signInLink = screen.getByRole("link", { name: "Sign In" });
    expect(signInLink.parentElement?.className).toContain("border-t");
  });

  it("exposes conditional aria-controls, responsive min-width, overscroll-contain, and confirmed Tab-out auto-close", () => {
    render(
      <div>
        <HeaderMenu label="Menu" items={items} />
        <button type="button">After menu</button>
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "Menu" });
    const after = screen.getByRole("button", { name: "After menu" });

    expect(trigger.getAttribute("aria-controls")).toBeNull();
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Menu" });
    expect(trigger.getAttribute("aria-controls")).toBe(dialog.id);
    expect(dialog.className).toContain("min-w-[min(14rem,calc(100vw-2rem))]");
    expect(dialog.className).toContain("overscroll-contain");

    const link = screen.getByRole("link", { name: "Dashboard" });
    expect(document.activeElement).toBe(link);

    // Ignoring relatedTarget === null keeps the dialog open.
    fireEvent.focusOut(link, { relatedTarget: null });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    // Confirmed Tab-out to a same-layer control closes without pulling focus back.
    act(() => {
      after.focus();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBeNull();
    expect(document.activeElement).toBe(after);
  });
});
