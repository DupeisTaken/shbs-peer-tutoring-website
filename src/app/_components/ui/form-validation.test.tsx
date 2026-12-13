// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import {
  FieldError,
  focusFirstInvalid,
  useFormValidation,
} from "./form-validation";

afterEach(() => {
  cleanup();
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
            true,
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
  });
});
