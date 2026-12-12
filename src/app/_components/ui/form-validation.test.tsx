// @vitest-environment jsdom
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

  it("renders FieldError with an accessible alert role", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldError id="field-err">Enter a value.</FieldError>
      </NextIntlClientProvider>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Enter a value.");
  });
});
