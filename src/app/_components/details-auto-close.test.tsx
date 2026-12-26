// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DetailsAutoClose } from "./details-auto-close";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DetailsAutoClose", () => {
  it("closes on outside pointerdown, link click, and sibling toggle while keeping inside clicks open", () => {
    render(
      <div>
        <details data-testid="first" open>
          <DetailsAutoClose />
          <summary>First menu</summary>
          <div>
            <button type="button">Stay open</button>
            <a href="/dashboard">Go</a>
          </div>
        </details>
        <details data-testid="second">
          <DetailsAutoClose />
          <summary>Second menu</summary>
          <p>Second body</p>
        </details>
      </div>,
    );

    const first = screen.getByTestId<HTMLDetailsElement>("first");
    const second = screen.getByTestId<HTMLDetailsElement>("second");

    // Clicking inside a non-link leaves it open.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Stay open" }));
    expect(first.open).toBe(true);

    // Opening a sibling closes the first details.
    second.open = true;
    fireEvent(second, new Event("toggle"));
    expect(first.open).toBe(false);
    expect(second.open).toBe(true);

    // Outside pointerdown closes the open details.
    fireEvent.pointerDown(document.body);
    expect(second.open).toBe(false);

    // Clicking an anchor inside closes the details.
    first.open = true;
    fireEvent.click(screen.getByRole("link", { name: "Go" }));
    expect(first.open).toBe(false);
  });

  it("closes on Escape, focuses summary, calls preventDefault/stopPropagation, and ignores defaultPrevented", () => {
    render(
      <details data-testid="menu" open>
        <DetailsAutoClose />
        <summary>Menu trigger</summary>
        <p>Panel</p>
      </details>,
    );

    const details = screen.getByTestId<HTMLDetailsElement>("menu");
    const summary = screen.getByText("Menu trigger");

    const preHandled = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    preHandled.preventDefault();
    document.dispatchEvent(preHandled);
    expect(details.open).toBe(true);

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    const stopPropagation = vi.spyOn(escape, "stopPropagation");
    document.dispatchEvent(escape);

    expect(details.open).toBe(false);
    expect(escape.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(summary);
  });

  it("yields Escape to an open top-layer dialog while closing popovers inside that dialog without dismissing it", () => {
    render(
      <div>
        <details data-testid="header-menu" open>
          <DetailsAutoClose />
          <summary>Header menu</summary>
          <p>Header panel</p>
        </details>
        <dialog data-testid="modal" open>
          <details data-testid="dialog-menu" open>
            <DetailsAutoClose />
            <summary>Dialog menu</summary>
            <button type="button">Inside popover</button>
          </details>
        </dialog>
      </div>,
    );

    const headerMenu = screen.getByTestId<HTMLDetailsElement>("header-menu");
    const dialogMenu = screen.getByTestId<HTMLDetailsElement>("dialog-menu");
    const insideButton = screen.getByRole("button", { name: "Inside popover" });
    insideButton.focus();

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    insideButton.dispatchEvent(escape);

    // Popover inside the open dialog closes and prevents parent dialog dismissal.
    expect(dialogMenu.open).toBe(false);
    expect(escape.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByText("Dialog menu"));
    // Background header popover stayed untouched because the open dialog owns top-layer Escape.
    expect(headerMenu.open).toBe(true);
  });

  it("closes on confirmed same-layer Tab-out without pulling focus back, and ignores relatedTarget === null", () => {
    render(
      <div>
        <details data-testid="menu" open>
          <DetailsAutoClose />
          <summary>Menu trigger</summary>
          <button type="button">Inside action</button>
        </details>
        <button type="button">Outside control</button>
      </div>,
    );

    const details = screen.getByTestId<HTMLDetailsElement>("menu");
    const inside = screen.getByRole("button", { name: "Inside action" });
    const outside = screen.getByRole("button", { name: "Outside control" });

    inside.focus();
    // focusout with relatedTarget === null (e.g. clicking static text inside) must NOT close.
    fireEvent.focusOut(inside, { relatedTarget: null });
    expect(details.open).toBe(true);

    // Moving focus to an outside control in the same layer closes without pulling focus back.
    outside.focus();
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(outside);
  });
});
