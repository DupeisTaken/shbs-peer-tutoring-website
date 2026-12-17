// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { CourseCatalogueTable } from "./course-catalogue-table";
import { SessionViewProvider } from "./session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";

afterEach(cleanup);
beforeEach(() => {
  window.sessionStorage.clear();
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});
const subjects = [
  { id: "1", name: "Algebra", levelId: null, active: false },
  { id: "2", name: "AP Biology", levelId: "ap", active: true },
  { id: "3", name: "AP Chemistry", levelId: "ap", active: false },
  { id: "4", name: "Biology", levelId: "regular", active: true },
];
const levels = [
  { id: "regular", name: "Standard" },
  { id: "ap", name: "AP" },
];
const show = (
  overrides: Partial<React.ComponentProps<typeof CourseCatalogueTable>> = {},
) => {
  const onApply = vi.fn().mockResolvedValue({ count: 1 });
  const props = {
    subjects,
    levels,
    readOnly: false,
    pending: false,
    onApply,
    ...overrides,
  };
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable {...props} />
    </NextIntlClientProvider>,
  );
  return { ...view, onApply, props };
};
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText<HTMLInputElement>(label), {
    target: { value },
  });
const rows = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent);

it("restores only view filters, waits for levels, and drops a removed level or denied view", () => {
  const key = viewStateKey("head", "/admin/subjects", "course-catalogue.level.v1", "");
  writeViewState(window.sessionStorage, key, "ap");
  const onApply = vi.fn();
  const tree = (ready: boolean, available = levels, enabled = true) => (
    <SessionViewProvider identity="head" pathname="/admin/subjects" verified>
      <NextIntlClientProvider locale="en" messages={en}>
        <CourseCatalogueTable subjects={subjects} levels={available} readOnly={false} pending={false}
          onApply={onApply} viewReady={ready} viewEnabled={enabled} />
      </NextIntlClientProvider>
    </SessionViewProvider>
  );
  const first = render(tree(false, []));
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Level" }).value).toBe("all");
  expect(window.sessionStorage.getItem(key)).toBe('"ap"');
  first.rerender(tree(true));
  expect(rows()).toHaveLength(2);
  const select = screen.getAllByRole<HTMLInputElement>("checkbox").find((input) => !input.disabled)!;
  fireEvent.click(select);
  change("Search course names", "Biology");
  expect(JSON.stringify(window.sessionStorage)).not.toContain("selected");
  expect(onApply).not.toHaveBeenCalled();
  first.unmount();
  const second = render(tree(true));
  expect(rows()).toEqual([expect.stringContaining("AP Biology")]);
  expect(screen.getAllByRole<HTMLInputElement>("checkbox").every((input) => !input.checked)).toBe(true);
  second.rerender(tree(true, [levels[0]!]));
  expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Level" }).value).toBe("all");
  second.rerender(tree(true, levels, false));
  expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
  expect(window.sessionStorage.getItem(key)).toBeNull();
});

it("combines case-insensitive search, level and status without changing catalogue data or name order", () => {
  const before = structuredClone(subjects);
  show();
  change("Search course names", "  bIOLogy  ");
  expect(rows()).toHaveLength(2);
  change("Level", "ap");
  change("Status", "active");
  expect(rows()).toEqual([expect.stringContaining("AP Biology")]);
  expect(screen.getByRole("status").textContent).toBe("1 of 4 subjects");
  expect(subjects).toEqual(before);
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", { name: "Clear filters" }),
  );
  expect(rows()).toHaveLength(4);
});

it("finds no-level inactive offerings, handles no matches and clears all filters together", () => {
  show();
  change("Level", "none");
  change("Status", "inactive");
  expect(rows()).toEqual([expect.stringContaining("Algebra")]);
  change("Search course names", "biology");
  expect(screen.getByText("No subjects match these filters.")).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>("Select all visible").disabled,
  ).toBe(true);
  fireEvent.click(screen.getByText("Clear filters"));
  expect(rows()).toHaveLength(4);
});

it("selects only visible rows and applies only visible selections while explicitly retaining hidden ones", async () => {
  const { onApply } = show();
  change("Level", "ap");
  fireEvent.click(
    screen.getByLabelText<HTMLInputElement>("Select all visible"),
  );
  expect(screen.getByText("2 selected · 0 hidden")).toBeTruthy();
  change("Status", "active");
  expect(screen.getByText("2 selected · 1 hidden")).toBeTruthy();
  change("Set status", "inactive");
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 1 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenCalledWith({
      ids: ["2"],
      expectedSubjects: [{ id: "2", levelId: "ap", active: true }],
      active: false,
    }),
  );
  await waitFor(() =>
    expect(screen.getByText("1 selected · 1 hidden")).toBeTruthy(),
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 0 visible selected",
    }).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByText("Clear filters"));
  expect(
    screen.getByLabelText<HTMLInputElement>("Select AP Chemistry").checked,
  ).toBe(true);
  fireEvent.click(screen.getByText("Clear selection"));
  expect(screen.getByText("0 selected · 0 hidden")).toBeTruthy();
});

it("deselects only the visible rows and shows partial selection accurately", () => {
  show();
  fireEvent.click(screen.getByLabelText<HTMLInputElement>("Select Algebra"));
  expect(
    screen.getByLabelText<HTMLInputElement>("Select all visible").indeterminate,
  ).toBe(true);
  fireEvent.click(
    screen.getByLabelText<HTMLInputElement>("Select all visible"),
  );
  change("Level", "ap");
  fireEvent.click(
    screen.getByLabelText<HTMLInputElement>("Select all visible"),
  );
  expect(screen.getByText("2 selected · 2 hidden")).toBeTruthy();
});

it("retains selections on errors and submits explicit no-level batch updates", async () => {
  const onApply = vi.fn().mockRejectedValue(new Error("Conflict"));
  show({ onApply });
  fireEvent.click(screen.getByLabelText<HTMLInputElement>("Select AP Biology"));
  change("Set level", "none");
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 1 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenCalledWith({
      ids: ["2"],
      expectedSubjects: [{ id: "2", levelId: "ap", active: true }],
      levelId: null,
    }),
  );
  expect(screen.getByText("1 selected · 0 hidden")).toBeTruthy();
});

it("pins expectedSubjects at selection time across background refetches and refreshes only on explicit reloadVersion (#1281)", async () => {
  const onApply = vi.fn().mockRejectedValueOnce(new Error("Conflict")).mockResolvedValue({ count: 1 });
  const { rerender, props } = show({ onApply });
  fireEvent.click(screen.getByLabelText<HTMLInputElement>("Select AP Biology"));
  change("Set status", "inactive");

  // Background refetch changes AP Biology's levelId from "ap" to "regular" before Apply.
  const updatedSubjects = subjects.map((s) =>
    s.id === "2" ? { ...s, levelId: "regular" } : s,
  );
  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable {...props} subjects={updatedSubjects} />
    </NextIntlClientProvider>,
  );

  // First Apply (and any Retry before explicit reload) must send the original pinned baseline ("ap").
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 1 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenCalledWith({
      ids: ["2"],
      expectedSubjects: [{ id: "2", levelId: "ap", active: true }],
      active: false,
    }),
  );

  // Explicit reloadVersion bump adopts the refreshed subject snapshot ("regular").
  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable
        {...props}
        subjects={updatedSubjects}
        reloadVersion={1}
      />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 1 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenLastCalledWith({
      ids: ["2"],
      expectedSubjects: [{ id: "2", levelId: "regular", active: true }],
      active: false,
    }),
  );
});

it("preserves already-pinned baselines on Select all visible and keeps hidden selections pinned across visible batch apply (#1281)", async () => {
  const onApply = vi.fn().mockResolvedValue({ count: 1 });
  const { rerender, props } = show({ onApply });
  // Pin AP Biology ("2") at levelId "ap", then receive a background refetch updating "2" to "regular" and "3" to active: true.
  fireEvent.click(screen.getByLabelText<HTMLInputElement>("Select AP Biology"));
  const updatedSubjects = subjects.map((s) =>
    s.id === "2"
      ? { ...s, levelId: "regular" }
      : s.id === "3"
        ? { ...s, active: true }
        : s,
  );
  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable {...props} subjects={updatedSubjects} />
    </NextIntlClientProvider>,
  );

  // Select all visible adds the rest with their current values without overwriting "2"'s pinned baseline ("ap").
  fireEvent.click(
    screen.getByLabelText<HTMLInputElement>("Select all visible"),
  );
  // Filter to Algebra only ("1"), apply to Algebra (keeping "2" and "3" hidden + pinned).
  change("Search course names", "Algebra");
  change("Set status", "active");
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 1 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenCalledWith({
      ids: ["1"],
      expectedSubjects: [{ id: "1", levelId: null, active: false }],
      active: true,
    }),
  );

  // Clear filter and apply to remaining selected rows: "2" STILL keeps its original pinned levelId "ap"!
  fireEvent.click(screen.getByText("Clear filters"));
  change("Set status", "inactive");
  fireEvent.click(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Apply to 3 visible selected",
    }),
  );
  await waitFor(() =>
    expect(onApply).toHaveBeenLastCalledWith({
      ids: ["2", "3", "4"],
      expectedSubjects: [
        { id: "2", levelId: "ap", active: true },
        { id: "3", levelId: "ap", active: true },
        { id: "4", levelId: "regular", active: true },
      ],
      active: false,
    }),
  );
});

it("permits read-only filtering but exposes no selection or mutation controls", () => {
  show({ readOnly: true });
  change("Search course names", "biology");
  expect(rows()).toHaveLength(2);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText("Set status")).toBeNull();
});

it("excludes removed rows after refresh, disables pending writes and handles an empty catalogue", () => {
  const { rerender, props } = show();
  fireEvent.click(screen.getByLabelText<HTMLInputElement>("Select Algebra"));
  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable {...props} subjects={subjects.slice(1)} pending />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("0 selected · 0 hidden")).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>("Select all visible").disabled,
  ).toBe(true);
  rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <CourseCatalogueTable {...props} subjects={[]} />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText("No subjects yet.")).toBeTruthy();
});

it("keeps selection first and authorized detail links last without controls in summary values", () => {
  show();
  const row = within(screen.getByRole("table")).getAllByRole("row")[1]!;
  const cells = within(row).getAllByRole("cell");
  for (const cell of cells.slice(1, -1)) {
    expect(within(cell).queryByRole("button")).toBeNull();
    expect(within(cell).queryByRole("checkbox")).toBeNull();
  }
  expect(
    within(cells[0]!).getByRole("checkbox", { name: "Select Algebra" }),
  ).toBeTruthy();
  const trigger = within(cells.at(-1)!).getByRole("button", {
    name: "View details: Algebra",
  });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole("dialog", { name: "Algebra" });
  expect(within(dialog).getByText("No level")).toBeTruthy();
  expect(within(dialog).getByText("Inactive")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(document.activeElement).toBe(trigger);
});

it("opens read-only catalogue details without enabling batch changes", () => {
  const { onApply } = show({ readOnly: true });
  fireEvent.click(
    screen.getByRole("button", { name: "View details: AP Biology" }),
  );
  expect(screen.getByRole("dialog", { name: "AP Biology" })).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(onApply).not.toHaveBeenCalled();
});
