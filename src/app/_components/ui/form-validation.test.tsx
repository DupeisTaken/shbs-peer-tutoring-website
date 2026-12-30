// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import {
  FieldError,
  focusFirstInvalid,
  getTopLevelInvalidTargets,
  useFormValidation,
} from "./form-validation";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("form-validation helpers", () => {
  it("focuses the first invalid input or nested focusable control in a group", () => {
    function Demo() {
      const { containerRef, attempted, markAttempted, resetValidation } =
        useFormValidation<HTMLFormElement>();
      return (
        <form
          ref={containerRef}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            markAttempted();
          }}
        >
          <input aria-label="Valid" />
          <input
            aria-label="Required field"
            aria-invalid={attempted || undefined}
          />
          <button type="submit">Submit</button>
          <button type="button" onClick={resetValidation}>
            Reset
          </button>
        </form>
      );
    }

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Demo />
      </NextIntlClientProvider>,
    );

    const requiredInput = screen.getByLabelText("Required field");
    expect(requiredInput.getAttribute("aria-invalid")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(requiredInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(requiredInput);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(requiredInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("focuses the first enabled control inside a data-invalid group", () => {
    const { container } = render(
      <div>
        <div data-invalid="true">
          <button type="button" disabled>
            Disabled
          </button>
          <button type="button">First enabled choice</button>
        </div>
      </div>,
    );

    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "First enabled choice" }),
    );
  });

  it("skips a disabled invalid control to focus the next focusable invalid field", () => {
    const { container } = render(
      <div>
        <select aria-label="Account" aria-invalid="true" disabled />
        <textarea aria-label="Evidence" aria-invalid="true" />
      </div>,
    );

    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(screen.getByLabelText("Evidence"));
  });

  it("skips hidden, inert, display:none, visibility:hidden, disabled-fieldset, and closed-details invalid controls", () => {
    const { container } = render(
      <div>
        <div hidden>
          <input aria-label="Hidden attr" aria-invalid="true" />
        </div>
        <div style={{ display: "none" }}>
          <input aria-label="Display none" aria-invalid="true" />
        </div>
        <div style={{ visibility: "hidden" }}>
          <input aria-label="Visibility hidden" aria-invalid="true" />
        </div>
        <div inert>
          <input aria-label="Inert" aria-invalid="true" />
        </div>
        <fieldset disabled>
          <input aria-label="Disabled fieldset" aria-invalid="true" />
        </fieldset>
        <details>
          <summary>More fields</summary>
          <input aria-label="Closed details" aria-invalid="true" />
        </details>
        <input aria-label="Visible invalid" aria-invalid="true" />
      </div>,
    );

    const topLevel = getTopLevelInvalidTargets(container);
    expect(topLevel).toHaveLength(1);
    expect(topLevel[0]).toBe(screen.getByLabelText("Visible invalid"));
    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByLabelText("Visible invalid"),
    );
  });

  it("inspects all nested focusable candidates inside an invalid group and returns false when none are visible", () => {
    const { container, rerender } = render(
      <div>
        <div data-invalid="true">
          <button type="button" style={{ display: "none" }}>
            Hidden first candidate
          </button>
          <button type="button" hidden>
            Hidden second candidate
          </button>
          <button type="button">Visible third candidate</button>
        </div>
      </div>,
    );

    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Visible third candidate" }),
    );

    rerender(
      <div style={{ display: "none" }}>
        <input aria-label="Only hidden" aria-invalid="true" />
      </div>,
    );
    expect(focusFirstInvalid(container)).toBe(false);
  });

  it("scrolls with instant behavior clearing the sticky header and associated label", () => {
    const scrollTo = vi
      .spyOn(window, "scrollTo")
      .mockImplementation(() => undefined);
    const { container } = render(
      <div>
        <header data-sticky-header>Header</header>
        <label htmlFor="target-input">Target Field</label>
        <input id="target-input" aria-invalid="true" />
      </div>,
    );

    const header = container.querySelector<HTMLElement>(
      "[data-sticky-header]",
    )!;
    const label = screen.getByText("Target Field");
    const input = screen.getByLabelText("Target Field");

    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1280, 64),
    );
    vi.spyOn(label, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 480, 300, 20),
    );
    vi.spyOn(input, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 510, 300, 40),
    );

    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(scrollTo).toHaveBeenCalledWith({
      top: 480 - (64 + 24),
      behavior: "instant",
    });
  });

  it("scrolls a modal's internal scrollable viewport to reveal an offscreen invalid field without scrolling the background document", () => {
    const windowScrollTo = vi
      .spyOn(window, "scrollTo")
      .mockImplementation(() => undefined);
    const windowScrollBy = vi
      .spyOn(window, "scrollBy")
      .mockImplementation(() => undefined);

    const { container } = render(
      <div>
        <header data-sticky-header>Background Header</header>
        <dialog open>
          <div data-scroll-viewport="" style={{ overflowY: "auto" }}>
            <label htmlFor="modal-first-invalid">First Invalid Field</label>
            <input id="modal-first-invalid" aria-invalid="true" />
            <button type="submit">Save</button>
          </div>
        </dialog>
      </div>,
    );

    const dialog = container.querySelector<HTMLDialogElement>("dialog")!;
    const viewport = container.querySelector<HTMLElement>(
      "[data-scroll-viewport]",
    )!;
    const header = container.querySelector<HTMLElement>(
      "[data-sticky-header]",
    )!;
    const label = screen.getByText("First Invalid Field");
    const input = screen.getByLabelText("First Invalid Field");

    Object.defineProperty(viewport, "scrollHeight", {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(viewport, "clientHeight", {
      value: 300,
      configurable: true,
    });
    viewport.scrollTop = 260;

    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 1280, 64),
    );
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 100, 480, 300),
    );
    // Place the invalid field and its label above the visible modal viewport top (100px).
    vi.spyOn(label, "getBoundingClientRect").mockReturnValue(
      new DOMRect(120, -64, 300, 20),
    );
    vi.spyOn(input, "getBoundingClientRect").mockReturnValue(
      new DOMRect(120, -40, 300, 40),
    );

    expect(focusFirstInvalid(dialog)).toBe(true);
    expect(document.activeElement).toBe(input);
    // visibleTop = 100 + 16 = 116; delta = -64 - 116 = -180; nextScrollTop = 260 - 180 = 80.
    expect(viewport.scrollTop).toBe(80);
    expect(windowScrollTo).not.toHaveBeenCalled();
    expect(windowScrollBy).not.toHaveBeenCalled();
  });

  it("scrolls nested scrollable option lists inside a modal without invoking background window scroll", () => {
    const windowScrollTo = vi
      .spyOn(window, "scrollTo")
      .mockImplementation(() => undefined);
    const windowScrollBy = vi
      .spyOn(window, "scrollBy")
      .mockImplementation(() => undefined);

    const { container } = render(
      <dialog open>
        <div data-testid="modal-scroll" style={{ overflowY: "auto" }}>
          <fieldset data-invalid="true">
            <legend>Subjects</legend>
            <div data-testid="listbox-scroll" style={{ overflowY: "auto" }}>
              <label>
                <input type="checkbox" aria-invalid="true" />
                <span>Calculus</span>
              </label>
            </div>
          </fieldset>
        </div>
      </dialog>,
    );

    const dialog = container.querySelector<HTMLDialogElement>("dialog")!;
    const modalScroll = screen.getByTestId("modal-scroll");
    const listboxScroll = screen.getByTestId("listbox-scroll");
    const checkbox = screen.getByLabelText("Calculus");
    const optionLabel = checkbox.closest("label")!;
    const legend = screen.getByText("Subjects");

    for (const [el, scrollHeight, clientHeight, scrollTop] of [
      [modalScroll, 700, 400, 0],
      [listboxScroll, 500, 180, 0],
    ] as const) {
      Object.defineProperty(el, "scrollHeight", {
        value: scrollHeight,
        configurable: true,
      });
      Object.defineProperty(el, "clientHeight", {
        value: clientHeight,
        configurable: true,
      });
      el.scrollTop = scrollTop;
    }

    vi.spyOn(modalScroll, "getBoundingClientRect").mockReturnValue(
      new DOMRect(80, 80, 500, 400),
    );
    vi.spyOn(legend, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 140, 200, 20),
    );
    vi.spyOn(listboxScroll, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 170, 460, 180),
    );
    // Option sits below the listbox bottom (350px) while the listbox fits inside the modal.
    vi.spyOn(optionLabel, "getBoundingClientRect").mockReturnValue(
      new DOMRect(110, 410, 200, 24),
    );
    vi.spyOn(checkbox, "getBoundingClientRect").mockReturnValue(
      new DOMRect(110, 414, 16, 16),
    );

    expect(focusFirstInvalid(dialog)).toBe(true);
    expect(document.activeElement).toBe(checkbox);
    // visibleBottom = 350 - 16 = 334; checkbox.bottom = 430 -> delta = 96.
    expect(listboxScroll.scrollTop).toBe(96);
    expect(windowScrollTo).not.toHaveBeenCalled();
    expect(windowScrollBy).not.toHaveBeenCalled();
  });

  it("renders FieldError linked via aria-describedby outside <label> without role='alert' live-region spam", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <div>
          <label>
            <span>Field label</span>
            <input aria-invalid="true" aria-describedby="field-err" />
          </label>
          <FieldError id="field-err">Enter a value.</FieldError>
        </div>
      </NextIntlClientProvider>,
    );

    const input = screen.getByLabelText("Field label");
    const err = screen.getByText("Enter a value.");
    expect(err.closest("p")?.id).toBe("field-err");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBe("field-err");
    expect(input.closest("label")?.querySelector("#field-err")).toBeNull();
  });

  it("never nests <FieldError> inside <label> anywhere in src/app (#1025)", () => {
    const appDir = path.resolve(process.cwd(), "src/app");
    const violations: string[] = [];

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".tsx") &&
          !entry.name.endsWith(".test.tsx")
        ) {
          const sourceText = fs.readFileSync(full, "utf8");
          if (!sourceText.includes("FieldError")) continue;
          const sf = ts.createSourceFile(
            full,
            sourceText,
            ts.ScriptTarget.Latest,
            false,
            ts.ScriptKind.TSX,
          );
          const visit = (node: ts.Node, inLabel: boolean) => {
            let nextInLabel = inLabel;
            if (ts.isJsxElement(node)) {
              const tag = node.openingElement.tagName.getText(sf);
              if (tag === "label") nextInLabel = true;
              if (tag === "FieldError" && inLabel) {
                const { line } = sf.getLineAndCharacterOfPosition(
                  node.getStart(sf),
                );
                violations.push(
                  `${path.relative(process.cwd(), full)}:${line + 1}`,
                );
              }
            } else if (ts.isJsxSelfClosingElement(node)) {
              const tag = node.tagName.getText(sf);
              if (tag === "FieldError" && inLabel) {
                const { line } = sf.getLineAndCharacterOfPosition(
                  node.getStart(sf),
                );
                violations.push(
                  `${path.relative(process.cwd(), full)}:${line + 1}`,
                );
              }
            }
            ts.forEachChild(node, (child) => visit(child, nextInLabel));
          };
          visit(sf, false);
        }
      }
    }

    walk(appDir);
    expect(violations).toEqual([]);
  }, 15_000);
});
