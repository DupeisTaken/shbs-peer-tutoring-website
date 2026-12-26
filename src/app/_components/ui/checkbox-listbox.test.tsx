/** @vitest-environment jsdom */
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CheckboxListbox,
  type CheckboxListboxOption,
} from "./checkbox-listbox";
import { focusFirstInvalid } from "./form-validation";

afterEach(cleanup);

const shortOptions: CheckboxListboxOption[] = [
  { value: "mon", label: "Monday" },
  { value: "tue", label: "Tuesday" },
  { value: "wed", label: "Wednesday" },
  { value: "thu", label: "Thursday" },
];

const longOptions: CheckboxListboxOption[] = [
  { value: "calc-ab", label: "AP Calculus AB", group: "AP" },
  { value: "calc-bc", label: "AP Calculus BC", group: "AP" },
  { value: "phys-c", label: "AP Physics C", group: "AP" },
  { value: "chem", label: "AP Chemistry", group: "AP" },
  { value: "bio", label: "AP Biology", group: "AP" },
  { value: "alg2", label: "Honors Algebra II", group: "Honors" },
  { value: "geom", label: "Honors Geometry", group: "Honors" },
  { value: "precalc", label: "Honors Precalculus", group: "Honors" },
  { value: "eng10", label: "English 10", group: "Core" },
];

describe("CheckboxListbox", () => {
  it("omits search chrome for short lists and toggles native checkboxes cleanly", () => {
    const onChange = vi.fn();
    render(
      <CheckboxListbox
        label="Available days"
        options={shortOptions}
        value={["mon"]}
        onChange={onChange}
      />,
    );
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("1 selected");

    fireEvent.click(screen.getByRole("checkbox", { name: "Wednesday" }));
    expect(onChange).toHaveBeenLastCalledWith(["mon", "wed"]);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it("enables search, selected-only view, and preserves hidden selections on long grouped lists", () => {
    const onChange = vi.fn();
    render(
      <CheckboxListbox
        label="Courses"
        options={longOptions}
        value={["calc-bc", "alg2", "eng10"]}
        onChange={onChange}
        maxVisibleSummary={2}
      />,
    );

    // Search input and group headers appear automatically for long option sets.
    const search = screen.getByRole("searchbox", { name: "Filter options" });
    expect(screen.getByText("AP")).toBeTruthy();
    expect(screen.getByText("Honors")).toBeTruthy();
    expect(screen.getByText("+1 more")).toBeTruthy();

    // Filtering hides non-matching items without clearing existing selections.
    fireEvent.change(search, { target: { value: "Physics" } });
    expect(screen.getByRole("checkbox", { name: "AP Physics C" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "English 10" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("3 selected");

    // Selecting a filtered candidate appends to existing hidden selections.
    fireEvent.click(screen.getByRole("checkbox", { name: "AP Physics C" }));
    expect(onChange).toHaveBeenLastCalledWith([
      "calc-bc",
      "alg2",
      "eng10",
      "phys-c",
    ]);

    // Clearing search and activating "Selected only" narrows to chosen items.
    fireEvent.change(search, { target: { value: "" } });
    const selectedOnlyBtn = screen.getByRole("button", {
      name: "Selected only",
    });
    fireEvent.click(selectedOnlyBtn);
    expect(selectedOnlyBtn.className).toContain(
      "forced-colors:focus-visible:outline-[CanvasText]",
    );
    expect(screen.getByRole("checkbox", { name: "AP Calculus BC" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: "AP Biology" })).toBeNull();

    // Removing via the summary pill deselects that item without clearing others.
    fireEvent.click(
      screen.getByRole("button", { name: "Remove AP Calculus BC" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(["alg2", "eng10"]);
  });

  it("preserves disabled selected options on clear and counts only matching options", () => {
    const onChange = vi.fn();
    render(
      <CheckboxListbox
        label="Courses"
        searchable
        options={[
          { value: "locked", label: "Locked Course", disabled: true },
          { value: "open", label: "Open Course" },
        ]}
        value={["locked", "open", "stale-id"]}
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("2 selected");
    const lockedPill = screen.getByRole<HTMLButtonElement>("button", {
      name: "Remove Locked Course",
    });
    expect(lockedPill.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onChange).toHaveBeenLastCalledWith(["locked"]);
  });

  it("exposes a keyboard-focusable scrollable region with visible focus ring styling and overflow cues", () => {
    const { container } = render(
      <CheckboxListbox
        label="Available days"
        options={shortOptions}
        value={[]}
        onChange={vi.fn()}
      />,
    );
    const scrollRegion = screen.getByRole("region", { name: "Available days" });
    expect(scrollRegion.getAttribute("tabindex")).toBe("0");
    expect(scrollRegion.className).toContain("focus-visible:ring-accent-500");
    expect(scrollRegion.className).toContain("focus-visible:ring-2");
    expect(scrollRegion.className).toContain("focus-visible:ring-inset");
    expect(scrollRegion.className).toContain("focus-visible:outline-hidden");
    expect(scrollRegion.className).toContain(
      "forced-colors:focus-visible:-outline-offset-2",
    );
    expect(container.querySelector('[data-scroll-fade="bottom"]')).toBeTruthy();
    expect(container.querySelector("[data-scroll-rail]")).toBeTruthy();
  });

  it.each([
    ["zh", "仅看已选", "另有 1 项"],
    ["zh_CN", "仅看已选", "另有 1 项"],
    ["es", "Solo seleccionados", "+1 más"],
    ["fr", "Sélection uniquement", "+1 autres"],
    ["de", "Nur ausgewählte", "+1 weitere"],
    ["ja", "選択済みのみ", "他1件"],
    ["ko", "선택 항목만", "외 1개"],
    ["el", "Μόνο επιλεγμένα", "+1 ακόμη"],
  ])(
    "localizes default selectedOnly and moreSelected labels in %s",
    (locale, expectedSelectedOnly, expectedMore) => {
      render(
        <NextIntlClientProvider locale={locale} messages={{}}>
          <CheckboxListbox
            label="Courses"
            options={longOptions}
            value={["calc-bc", "alg2", "eng10"]}
            onChange={vi.fn()}
            maxVisibleSummary={2}
          />
        </NextIntlClientProvider>,
      );
      expect(
        screen.getByRole("button", { name: expectedSelectedOnly }),
      ).toBeTruthy();
      expect(screen.getByText(expectedMore)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Selected only" })).toBeNull();
      expect(screen.queryByText("+1 more")).toBeNull();
    },
  );

  it("exposes aria-invalid on rendered checkboxes only when invalid is true", () => {
    const view = render(
      <CheckboxListbox
        label="Available days"
        options={shortOptions}
        value={[]}
        onChange={vi.fn()}
        invalid
      />,
    );
    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox.getAttribute("aria-invalid")).toBe("true");
    }

    view.rerender(
      <CheckboxListbox
        label="Available days"
        options={shortOptions}
        value={[]}
        onChange={vi.fn()}
        invalid={false}
      />,
    );
    for (const checkbox of screen.getAllByRole("checkbox")) {
      expect(checkbox.getAttribute("aria-invalid")).toBeNull();
    }
  });

  it("marks fieldset data-invalid, announces empty filter matches via role=status, and falls back focus to search input when filtered empty", () => {
    const { container } = render(
      <CheckboxListbox
        label="Courses"
        options={longOptions}
        value={[]}
        onChange={vi.fn()}
        invalid
      />,
    );

    const fieldset = container.querySelector("fieldset")!;
    expect(fieldset.getAttribute("data-invalid")).toBe("true");

    // Named internal category groups expose accessible group landmarks.
    expect(screen.getByRole("group", { name: "AP" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Honors" })).toBeTruthy();

    const search = screen.getByRole("searchbox", { name: "Filter options" });
    fireEvent.change(search, { target: { value: "nonexistent-course" } });

    const statuses = screen.getAllByRole("status");
    expect(
      statuses.some((node) =>
        node.textContent?.includes("No options match this filter."),
      ),
    ).toBe(true);

    expect(search.getAttribute("data-invalid-focus-target")).toBe("true");
    expect(focusFirstInvalid(container)).toBe(true);
    expect(document.activeElement).toBe(search);
  });

  it("recovers focus after removing a summary chip or unchecking an item in selectedOnly mode", () => {
    function Controlled() {
      const [selected, setSelected] = useState(["calc-ab", "calc-bc"]);
      return (
        <CheckboxListbox
          label="Courses"
          options={longOptions}
          value={selected}
          onChange={setSelected}
        />
      );
    }

    render(<Controlled />);

    const removeFirstChip = screen.getByRole("button", {
      name: "Remove AP Calculus AB",
    });
    removeFirstChip.focus();
    fireEvent.click(removeFirstChip);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Remove AP Calculus BC" }),
    );

    // Activate selectedOnly and uncheck the last remaining checkbox -> focus recovers to Selected only toggle.
    const selectedOnlyBtn = screen.getByRole("button", {
      name: "Selected only",
    });
    fireEvent.click(selectedOnlyBtn);
    const remainingCheckbox = screen.getByRole("checkbox", {
      name: "AP Calculus BC",
    });
    remainingCheckbox.focus();
    fireEvent.click(remainingCheckbox);
    expect(document.activeElement).toBe(selectedOnlyBtn);
  });
});
