// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { fileURLToPath, URL as NodeURL } from "node:url";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { parse } from "postcss";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import styles from "./page.module.css";

const layout = parse(
  // The alias keeps Vite from rewriting this filesystem lookup as a browser asset.
  readFileSync(
    fileURLToPath(new NodeURL("./page.module.css", import.meta.url)),
    "utf8",
  ),
);

function layoutFor(element: Element) {
  const declarations = new Map<string, string>();
  layout.walkRules((rule) => {
    // Bind the real module rules to rendered cells. Only base rules apply to
    // these column constraints; jsdom does not provide browser table geometry.
    if (rule.parent?.type !== "root") return;
    const selector = rule.selector.replace(
      /\.([a-zA-Z][\w-]*)/g,
      (_match, name: string) => `.${styles[name] ?? name}`,
    );
    if (!element.matches(selector)) return;
    rule.walkDecls((declaration) => {
      declarations.set(declaration.prop, declaration.value);
    });
  });
  return declarations;
}

type AdjustmentFixture = {
  id: string;
  tutor: { englishName: string };
  month: string;
  type: "EXTRA" | "PUNISHMENT";
  amount: number;
  reason: string | null;
  source: {
    kind:
      | "INDEPENDENT"
      | "INTERVIEW"
      | "LIVE_INTERVIEW"
      | "ORPHANED_INTERVIEW"
      | "UNRESOLVED_INTERVIEW"
      | "CONFLICTING_INTERVIEW";
    canDelete: boolean;
    correctionHref: string | null;
  };
};

const state = vi.hoisted(() => {
  const rows: AdjustmentFixture[] = [
    {
      id: "synthetic-adjustment",
      tutor: { englishName: "Alexandra Montgomery-Wellington Synthetic Tutor" },
      month: "2026-09",
      type: "EXTRA",
      amount: 1.5,
      reason:
        "Synthetic explanation with full detail. " +
        "LongUnbrokenReason".repeat(12),
      source: {
        kind: "INDEPENDENT",
        canDelete: true,
        correctionHref: null,
      },
    },
  ];
  return {
    create: vi.fn(),
    completeCreate: undefined as undefined | (() => Promise<unknown>),
    failCreate: undefined as undefined | ((error: Error) => Promise<unknown>),
    createError: null as Error | null,
    invalidate: vi.fn(),
    invalidatePeriodSummary: vi.fn(),
    invalidateMyMonthlyTotal: vi.fn(),
    invalidateSchoolHours: vi.fn(),
    invalidateMonthlyHours: vi.fn(),
    remove: vi.fn(),
    pending: false,
    loading: false,
    error: null as Error | null,
    deleteError: null as Error | null,
    rows,
  };
});

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        adjustments: { invalidate: state.invalidate },
        periodSummary: { invalidate: state.invalidatePeriodSummary },
      },
      tutor: { myMonthlyTotal: { invalidate: state.invalidateMyMonthlyTotal } },
      schoolHours: { invalidate: state.invalidateSchoolHours },
      monthlyHours: { invalidate: state.invalidateMonthlyHours },
    }),
    admin: {
      tutors: {
        useQuery: () => ({
          data: [
            {
              id: "synthetic-tutor",
              status: "ACTIVE",
              englishName: state.rows[0]!.tutor.englishName,
            },
            {
              id: "synthetic-archived",
              englishName: "Past Archived Tutor",
              status: "ARCHIVED",
            },
            {
              id: "synthetic-graduated",
              englishName: "Past Graduated Tutor",
              status: "GRADUATED",
            },
          ],
        }),
      },
      adjustments: {
        useQuery: () => ({
          data: state.loading ? undefined : state.rows,
          isLoading: state.loading,
          isFetching: state.loading,
          error: state.error,
          refetch: vi.fn(),
        }),
      },
      createAdjustment: {
        useMutation: (options: {
          onSuccess: () => Promise<unknown>;
          onError: (error: Error) => Promise<unknown>;
          onSettled: () => void;
        }) => ({
          mutate: (input: unknown) => {
            state.create(input);
            state.completeCreate = async () => {
              await options.onSuccess();
              options.onSettled();
            };
            state.failCreate = async (error) => {
              state.createError = error;
              await options.onError(error);
              options.onSettled();
            };
          },
          reset: () => {
            state.createError = null;
          },
          isPending: false,
          error: state.createError,
        }),
      },
      deleteAdjustment: {
        useMutation: () => ({
          mutateAsync: async (input: unknown) => {
            state.remove(input);
            if (state.deleteError) throw state.deleteError;
          },
          isPending: state.pending,
          error: state.deleteError,
        }),
      },
    },
  },
}));

import AdjustmentsPage from "./page";
const originalAdjustment = state.rows[0]!;
let clockNow = 0;

function finishReviewDelay(ms = INTERVENTION_REVIEW_DELAY_MS) {
  clockNow += ms;
  fireEvent.focus(window);
}

function openCreateDialog(locale = "en") {
  const messages = locale === "zh" ? zh : en;
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.adjustments.create }),
  );
  const gate = screen.getByRole("dialog");
  fireEvent.click(within(gate).getByRole("checkbox"));
  fireEvent.click(
    within(gate).getByRole("button", {
      name: messages.admin.creationRisk.continue,
    }),
  );
}

it.each(["en", "zh"])(
  "keeps persistent visible %s labels on all five creation fields",
  (locale) => {
    renderPage(locale);
    openCreateDialog(locale);
    const labels = (locale === "zh" ? zh : en).admin.adjustments.table;
    for (const name of [
      labels.tutor,
      labels.month,
      labels.type,
      labels.amount,
      labels.reason,
    ]) {
      const field = screen.getByLabelText(name, { selector: "input,select" });
      expect(field.closest("label")?.querySelector(".label")?.textContent).toBe(
        name,
      );
    }
  },
);

function renderPage(locale = "en", readOnly = false) {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "zh" ? zh : en}
      timeZone="Asia/Shanghai"
    >
      <ReadOnlyProvider value={readOnly}>
        <AdjustmentsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  clockNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  state.rows = [
    {
      ...originalAdjustment,
      tutor: { ...originalAdjustment.tutor },
      source: { ...originalAdjustment.source },
    },
  ];
  state.completeCreate = undefined;
  state.failCreate = undefined;
  state.createError = null;
  state.pending = false;
  state.loading = false;
  state.error = null;
  state.deleteError = null;
  for (const spy of [
    state.invalidatePeriodSummary,
    state.invalidateMyMonthlyTotal,
    state.invalidateSchoolHours,
    state.invalidateMonthlyHours,
  ]) {
    spy.mockReset().mockResolvedValue(undefined);
  }
  vi.clearAllMocks();
  state.invalidate.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Completing the write must retire its draft even though the list underneath
// the modal also refreshes. An unchanged Add button must not duplicate hours.
it("audit: retires an accepted hour adjustment before another Add can replay it", async () => {
  renderPage();
  openCreateDialog();
  fireEvent.change(screen.getByLabelText(en.admin.adjustments.table.tutor), {
    target: { value: "synthetic-tutor" },
  });
  fireEvent.change(screen.getByLabelText(en.admin.adjustments.table.reason), {
    target: { value: "Synthetic accepted adjustment" },
  });
  finishReviewDelay();
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.adjustments.form.add }),
  );
  expect(state.create).toHaveBeenCalledTimes(1);
  await act(async () => {
    await state.completeCreate?.();
  });
  const repeat = screen.queryByRole("button", {
    name: en.admin.adjustments.form.add,
  });
  if (repeat) fireEvent.click(repeat);
  expect(state.create).toHaveBeenCalledTimes(1);
});

function openAdjustmentDraft() {
  openCreateDialog();
  fireEvent.change(screen.getByLabelText(en.admin.adjustments.table.tutor), {
    target: { value: "synthetic-tutor" },
  });
  fireEvent.change(screen.getByLabelText(en.admin.adjustments.table.reason), {
    target: { value: "Retained synthetic reason" },
  });
  finishReviewDelay();
  return screen
    .getByLabelText(en.admin.adjustments.table.reason)
    .closest("form")!;
}

it("admits one same-tick adjustment and prevents pending dismissal", () => {
  renderPage();
  const form = openAdjustmentDraft();
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  expect(state.create).toHaveBeenCalledTimes(1);
  const close = within(screen.getByRole("dialog")).getByRole<HTMLButtonElement>(
    "button",
    { name: en.accountProfile.close },
  );
  expect(close.disabled).toBe(true);
  fireEvent.click(close);
  expect(screen.getByRole("dialog")).toBeTruthy();
});

it("preserves a failed adjustment draft and permits an intentional retry", async () => {
  renderPage();
  const form = openAdjustmentDraft();
  fireEvent.submit(form);
  await act(async () => {
    await state.failCreate?.(new Error("Synthetic write failure"));
  });
  expect(screen.getByRole("alert").textContent).toBe("Synthetic write failure");
  expect(
    screen.getByLabelText<HTMLInputElement>(en.admin.adjustments.table.reason)
      .value,
  ).toBe("Retained synthetic reason");
  fireEvent.submit(form);
  expect(state.create).toHaveBeenCalledTimes(2);
  expect(state.create.mock.calls[1]).toEqual(state.create.mock.calls[0]);
});

it.each([false, true])(
  "retires an accepted draft and recovers only reads after failed refresh (queued=%s)",
  async (queued) => {
    // Model React Query's swallowed refresh failure: invalidateAndReport observes
    // the matching reader's error revision after all active reads have settled.
    state.invalidate.mockImplementationOnce(
      async (
        _input: unknown,
        filters: {
          predicate: (read: {
            state: { errorUpdateCount: number; error: unknown };
          }) => boolean;
        },
      ) => {
        const read = { state: { errorUpdateCount: 0, error: null as unknown } };
        filters.predicate(read);
        read.state.errorUpdateCount = 1;
        read.state.error = new Error("Synthetic refresh failure");
      },
    );
    renderPage();
    fireEvent.submit(openAdjustmentDraft());
    await act(async () => {
      if (queued)
        await state.failCreate?.(
          Object.assign(new Error("Queued"), {
            data: { approvalId: "synthetic-approval" },
          }),
        );
      else await state.completeCreate?.();
    });
    const dialog = within(screen.getByRole("dialog"));
    expect(
      dialog.getByText(
        queued ? en.actionReview.queued : en.actionReview.applied,
      ),
    ).toBeTruthy();
    expect(
      dialog.queryByRole("button", { name: en.admin.adjustments.form.add }),
    ).toBeNull();
    expect(
      dialog.getByRole<HTMLButtonElement>("button", {
        name: en.admin.adjustments.create,
      }).disabled,
    ).toBe(true);
    if (queued)
      expect(
        dialog
          .getByRole("link", { name: en.actionReview.viewRequest })
          .getAttribute("href"),
      ).toBe("/admin/approvals?request=synthetic-approval");
    fireEvent.click(
      dialog.getByRole("button", { name: en.actionReview.retry }),
    );
    await waitFor(() =>
      expect(
        dialog.queryByRole("button", { name: en.actionReview.retry }),
      ).toBeNull(),
    );
    expect(state.invalidate).toHaveBeenCalledTimes(2);
    expect(state.create).toHaveBeenCalledTimes(1);
    // A distinct explicit entry starts an empty draft; it cannot replay the receipt.
    fireEvent.click(
      dialog.getByRole("button", { name: en.admin.adjustments.create }),
    );
    expect(
      dialog.getByLabelText<HTMLInputElement>(en.admin.adjustments.table.reason)
        .value,
    ).toBe("");
    const addButton = dialog.getByRole<HTMLButtonElement>("button", {
      name: en.admin.adjustments.form.add,
    });
    expect(addButton.disabled).toBe(false);
    fireEvent.click(addButton);
    expect(state.create).toHaveBeenCalledTimes(1);
    expect(
      dialog
        .getByLabelText<HTMLSelectElement>(en.admin.adjustments.table.tutor)
        .getAttribute("aria-invalid"),
    ).toBe("true");
  },
);

it("reveals past choices and retains a selected past tutor after hiding the others", () => {
  renderPage();
  openCreateDialog();
  expect(
    screen.queryByRole("option", { name: "Past Archived Tutor" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show Past Tutors" }));
  expect(
    screen.getByRole("option", { name: "Past Graduated Tutor" }),
  ).toBeTruthy();
  const select = screen.getByRole<HTMLSelectElement>("combobox", {
    name: en.admin.adjustments.table.tutor,
  });
  fireEvent.change(select, { target: { value: "synthetic-archived" } });
  fireEvent.click(screen.getByRole("button", { name: "Hide Past Tutors" }));
  expect(select.value).toBe("synthetic-archived");
  expect(
    screen.getByRole("option", { name: "Past Archived Tutor" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("option", { name: "Past Graduated Tutor" }),
  ).toBeNull();
  // Historical adjustment rows are independent of the current-work picker.
  expect(screen.getByRole("table").textContent).toContain(
    state.rows[0]!.tutor.englishName,
  );
});

it.each(["en", "zh"])(
  "keeps brief columns and opens the complete reason from rightmost text actions in %s",
  (locale) => {
    renderPage(locale);
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader")).toHaveLength(5);
    const row = within(table).getAllByRole("row")[1]!;
    expect(row.textContent).toContain(state.rows[0]!.tutor.englishName);
    const reason = state.rows[0]!.reason;
    if (typeof reason !== "string")
      throw new Error(
        "The complete-reason fixture must contain its explanation",
      );
    expect(row.textContent).not.toContain(reason);
    expect(within(row).getByText("1.5")).toBeTruthy();
    const month = within(row).getByText("2026-09", { selector: "time" });
    expect(month.getAttribute("datetime")).toBe("2026-09");
    const actions = within(row).getAllByRole("cell").at(-1)!;
    expect(within(actions).getAllByRole("button")).toHaveLength(2);
    const detail = within(actions).getByRole("button", {
      name: new RegExp(
        `^${locale === "zh" ? zh.tablePatterns.details : en.tablePatterns.details}:`,
      ),
    });
    expect(detail.className).toContain("table-action-link");
    fireEvent.click(detail);
    expect(within(screen.getByRole("dialog")).getByText(reason)).toBeTruthy();
  },
);

it.each(
  ["en", "zh"].flatMap((locale) =>
    [
      { amount: 0.25, displayed: "0.25", type: "PUNISHMENT" as const },
      { amount: 0.75, displayed: "0.75", type: "EXTRA" as const },
      { amount: 0.5, displayed: "0.5", type: "EXTRA" as const },
      { amount: 2, displayed: "2", type: "EXTRA" as const },
      { amount: 0.125, displayed: "0.125", type: "PUNISHMENT" as const },
      {
        amount: 1 / 60,
        displayed: "0.016666666666666666",
        type: "EXTRA" as const,
      },
      { amount: 0.00001, displayed: "0.00001", type: "EXTRA" as const },
      { amount: Number.MIN_VALUE, displayed: "5e-324", type: "EXTRA" as const },
      {
        amount: Number.MAX_VALUE,
        displayed: "1.7976931348623157e+308",
        type: "EXTRA" as const,
      },
    ].map((example) => ({ locale, ...example })),
  ),
)(
  "retains $amount hours in the $locale list, details and deletion review",
  ({ locale, amount, displayed, type }) => {
    const adjustment = state.rows[0]!;
    adjustment.amount = amount;
    adjustment.type = type;
    const messages = locale === "zh" ? zh : en;
    const typeLabel = messages.admin.adjustments.typeLabel[type];
    renderPage(locale);
    const row = within(screen.getByRole("table")).getAllByRole("row")[1]!;
    expect(
      within(row).getByRole("cell", { name: displayed }),
    ).toBeTruthy();

    fireEvent.click(
      within(row).getByRole("button", {
        name: `${messages.tablePatterns.details}: ${adjustment.tutor.englishName} · ${adjustment.month}`,
      }),
    );
    let dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText(`${typeLabel} · ${displayed}`)).toBeTruthy();
    expect(dialog.getByText(adjustment.reason!)).toBeTruthy();
    fireEvent.click(
      dialog.getByRole("button", { name: messages.tablePatterns.close }),
    );

    fireEvent.click(
      within(row).getByRole("button", {
        name: `${messages.admin.adjustments.table.delete}: ${adjustment.tutor.englishName}, ${adjustment.month}`,
      }),
    );
    dialog = within(screen.getByRole("dialog"));
    const compactHours = messages.common.hoursCompact.replace(
      "{hours}",
      displayed,
    );
    expect(
      dialog.getByText(`${adjustment.month} · ${typeLabel} · ${compactHours}`),
    ).toBeTruthy();
    fireEvent.click(
      dialog.getByRole("button", { name: messages.common.cancel }),
    );
    expect(state.create).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(adjustment.amount).toBe(amount);
  },
);

it("submits the selected month, half-hour amount and trimmed reason unchanged", () => {
  renderPage();
  openCreateDialog();
  fireEvent.change(screen.getByRole("combobox", { name: "Tutor" }), {
    target: { value: "synthetic-tutor" },
  });
  fireEvent.change(screen.getByLabelText("Month"), {
    target: { value: "2026-10" },
  });
  fireEvent.change(screen.getByRole("combobox", { name: "Type" }), {
    target: { value: "PUNISHMENT" },
  });
  fireEvent.change(screen.getByRole("spinbutton", { name: "Amount" }), {
    target: { value: "0.5" },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), {
    target: { value: "  Synthetic reason  " },
  });
  finishReviewDelay();
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(state.create).toHaveBeenCalledWith({
    tutorId: "synthetic-tutor",
    month: "2026-10",
    type: "PUNISHMENT",
    amount: 0.5,
    reason: "Synthetic reason",
  });
});

it("reviews the selected record, cancels without a write and deletes only after confirmation", async () => {
  const view = renderPage();
  fireEvent.click(screen.getByRole("button", { name: /^Delete:/ }));
  expect(state.remove).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog").textContent).toContain(
    state.rows[0]!.reason,
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(state.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /^Delete:/ }));
  fireEvent.change(
    within(screen.getByRole("dialog")).getByRole("textbox"),
    { target: { value: "Duplicate entry" } },
  );
  finishReviewDelay();
  fireEvent.click(screen.getByRole("button", { name: "Delete adjustment" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("Change applied"),
  );
  expect(state.remove).toHaveBeenCalledWith({
    id: "synthetic-adjustment",
    reason: "Duplicate entry",
  });
  view.unmount();
  state.pending = true;
  renderPage();
});

it("retains the adjustment and exact review after a failed deletion", async () => {
  state.deleteError = new Error("Synthetic delete failure");
  renderPage();
  fireEvent.click(screen.getByRole("button", { name: /^Delete:/ }));
  fireEvent.change(
    within(screen.getByRole("dialog")).getByRole("textbox"),
    { target: { value: "Retry deletion reason" } },
  );
  finishReviewDelay();
  fireEvent.click(screen.getByRole("button", { name: "Delete adjustment" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Synthetic delete failure",
  );
  expect(screen.getByRole("dialog").textContent).toContain(
    state.rows[0]!.tutor.englishName,
  );
  state.deleteError = null;
  fireEvent.click(screen.getByRole("button", { name: "Delete adjustment" }));
  await waitFor(() => expect(state.remove).toHaveBeenCalledTimes(2));
});

it("hides mutations while retaining the rightmost detail action for viewers", () => {
  renderPage("en", true);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Delete:/ })).toBeNull();
  expect(screen.getByRole("button", { name: /^View details:/ })).toBeTruthy();
  expect(screen.getAllByRole("columnheader")).toHaveLength(5);
  expect(screen.getByText("2026-09", { selector: "time" })).toBeTruthy();
});

it("announces loading and request errors", () => {
  state.loading = true;
  const view = renderPage();
  expect(screen.getByRole("status").textContent).toBe(
    en.managementRecovery.loading.replace("{section}", en.admin.adjustments.title),
  );
  view.unmount();
  state.loading = false;
  state.error = new Error("Synthetic list failure");
  state.deleteError = new Error("Synthetic delete failure");
  renderPage();
  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]!.textContent).toContain("Synthetic list failure");
});

it.each([
  ["en", false],
  ["zh", false],
  ["en", true],
  ["zh", true],
] as const)(
  "reserves readable %s identity/type columns in the keyboard-scrollable table (readOnly=%s)",
  (locale, readOnly) => {
    renderPage(locale, readOnly);
    const messages = locale === "zh" ? zh : en;
    const table = screen.getByRole("table", {
      name: messages.admin.adjustments.title,
    });
    expect(table.classList.contains(styles.records!)).toBe(true);
    const region = screen.getByRole("region", {
      name: messages.admin.adjustments.title,
    });
    expect(region.contains(table)).toBe(true);
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.classList.contains("summary-table-scroll")).toBe(true);

    const rows = within(table).getAllByRole("row");
    for (const row of rows) {
      const cells = within(row).getAllByRole(
        row === rows[0] ? "columnheader" : "cell",
      );
      const tutor = cells[0]!;
      const type = cells[2]!;
      expect(tutor.classList.contains(styles.tutor!)).toBe(true);
      expect(type.classList.contains(styles.type!)).toBe(true);
      // At the base font these minima leave >=136px / 88px of content after
      // shared cell padding. They prevent the former 35px character columns.
      for (const [cell, minimumRem] of [
        [tutor, 10],
        [type, 7],
      ] as const) {
        const rules = layoutFor(cell);
        const minimum = rules.get("min-width") ?? "";
        expect(minimum).toMatch(/^\d+(?:\.\d+)?rem$/);
        expect(Number.parseFloat(minimum)).toBeGreaterThanOrEqual(minimumRem);
        expect(rules.get("white-space")).not.toBe("nowrap");
        expect(rules.get("overflow") ?? "").not.toMatch(/hidden|clip/);
        expect(rules.has("line-clamp")).toBe(false);
      }
      expect(
        cells
          .at(-1)
          ?.classList.contains(
            row === rows[0] ? "table-actions-heading" : "table-actions",
          ),
      ).toBe(true);
    }
    const headings = within(table).getAllByRole("columnheader");
    for (const heading of headings) {
      expect(layoutFor(heading).get("overflow-wrap")).toBe("normal");
      expect(layoutFor(heading).get("word-break")).toBe("normal");
    }
    const name = within(table).getByText(state.rows[0]!.tutor.englishName);
    expect(layoutFor(name).get("overflow-wrap")).toBe("anywhere");
    expect(layoutFor(table).get("table-layout")).not.toBe("fixed");
    expect(state.create).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  },
);

it.each(["en", "zh"] as const)(
  "uses server source metadata for protected credit actions and preserves independent deletion (%s)",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    const href = "/admin/applications#interview-completion-source_application";
    state.rows = [
      {
        ...originalAdjustment,
        id: "interview_source_manual_note",
        tutor: { englishName: "Independent Prefix Neighbor" },
        reason: "Completed interview service",
        source: { kind: "INDEPENDENT", canDelete: true, correctionHref: null },
      },
      {
        ...originalAdjustment,
        id: "live-source",
        tutor: { englishName: "Live Interview Recipient" },
        source: {
          kind: "LIVE_INTERVIEW",
          canDelete: false,
          correctionHref: href,
        },
      },
      {
        ...originalAdjustment,
        id: "conflicting-source",
        tutor: { englishName: "Conflicting Source Recipient" },
        source: {
          kind: "CONFLICTING_INTERVIEW",
          canDelete: false,
          correctionHref: null,
        },
      },
    ];
    renderPage(locale);
    const manual = screen.getByRole("row", {
      name: /Independent Prefix Neighbor/,
    });
    const live = screen.getByRole("row", { name: /Live Interview Recipient/ });
    const conflict = screen.getByRole("row", {
      name: /Conflicting Source Recipient/,
    });
    expect(
      within(manual).getByRole("button", {
        name: new RegExp(`^${messages.admin.adjustments.table.delete}:`),
      }),
    ).toBeTruthy();
    expect(
      within(manual).queryByText(messages.admin.adjustments.source.interview),
    ).toBeNull();
    expect(
      within(live).queryByRole("button", {
        name: new RegExp(`^${messages.admin.adjustments.table.delete}:`),
      }),
    ).toBeNull();
    expect(
      within(live).getByText(messages.admin.adjustments.source.interview),
    ).toBeTruthy();
    expect(
      within(live)
        .getByRole("link", {
          name: new RegExp(`^${messages.admin.adjustments.source.correct}:`),
        })
        .getAttribute("href"),
    ).toBe(href);
    expect(
      within(conflict).getByText(messages.admin.adjustments.source.conflicting),
    ).toBeTruthy();
    expect(within(conflict).queryByRole("link")).toBeNull();
    expect(
      within(conflict).queryByRole("button", {
        name: new RegExp(`^${messages.admin.adjustments.table.delete}:`),
      }),
    ).toBeNull();
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.create).not.toHaveBeenCalled();
  },
);

it.each(["ORPHANED_INTERVIEW", "UNRESOLVED_INTERVIEW"] as const)(
  "labels %s without inventing a correction link or overriding its server action support",
  (kind) => {
    state.rows = [
      {
        ...originalAdjustment,
        source: { kind, canDelete: true, correctionHref: null },
      },
    ];
    renderPage();
    expect(
      screen.getByText(
        kind === "ORPHANED_INTERVIEW"
          ? en.admin.adjustments.source.orphaned
          : en.admin.adjustments.source.unresolved,
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole("link", {
        name: new RegExp(`^${en.admin.adjustments.source.correct}:`),
      }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: /^Delete:/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^View details:/ }));
    expect(
      screen.getByText(en.admin.adjustments.source.unavailable),
    ).toBeTruthy();
    expect(state.remove).not.toHaveBeenCalled();
  },
);

it("shows a coarse interview source for observers without private correction navigation or deletion", () => {
  state.rows = [
    {
      ...originalAdjustment,
      reason: null,
      source: { kind: "INTERVIEW", canDelete: false, correctionHref: null },
    },
  ];
  renderPage("en", true);
  expect(screen.getByText(en.admin.adjustments.source.interview)).toBeTruthy();
  expect(
    screen.queryByRole("link", {
      name: new RegExp(`^${en.admin.adjustments.source.correct}:`),
    }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: /^Delete:/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^View details:/ }));
  expect(screen.queryByText(originalAdjustment.reason!)).toBeNull();
  expect(state.remove).not.toHaveBeenCalled();
});

it("invalidates periodSummary, tutor.myMonthlyTotal, schoolHours, and monthlyHours on create and delete (#1088)", async () => {
  state.invalidate.mockResolvedValue(undefined);
  state.remove.mockResolvedValue({ ok: true });
  renderPage();

  // 1. Create adjustment
  openCreateDialog();
  const dialog = screen.getByRole("dialog");
  fireEvent.change(
    within(dialog).getByLabelText(en.admin.adjustments.table.tutor),
    { target: { value: "synthetic-tutor" } },
  );
  fireEvent.change(
    within(dialog).getByLabelText(en.admin.adjustments.table.reason),
    { target: { value: "Extra tutoring hours" } },
  );
  finishReviewDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.adjustments.form.add }),
  );
  await act(async () => {
    await state.completeCreate?.();
  });
  for (const spy of [
    state.invalidate,
    state.invalidatePeriodSummary,
    state.invalidateMyMonthlyTotal,
    state.invalidateSchoolHours,
    state.invalidateMonthlyHours,
  ]) {
    expect(spy).toHaveBeenCalledTimes(1);
  }

  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

  // 2. Delete adjustment
  fireEvent.click(screen.getByRole("button", { name: /^Delete:/ }));
  const delDialog = screen.getByRole("dialog");
  fireEvent.change(
    within(delDialog).getByLabelText(
      new RegExp(`^${en.actionReview.reasonLabel}`),
    ),
    { target: { value: "Duplicate entry" } },
  );
  finishReviewDelay();
  fireEvent.click(
    within(delDialog).getByRole("button", {
      name: en.admin.adjustments.review.confirm,
    }),
  );
  await waitFor(() => expect(state.invalidate).toHaveBeenCalledTimes(2));
  expect(state.invalidatePeriodSummary).toHaveBeenCalledTimes(2);
  expect(state.invalidateMyMonthlyTotal).toHaveBeenCalledTimes(2);
  expect(state.invalidateSchoolHours).toHaveBeenCalledTimes(2);
  expect(state.invalidateMonthlyHours).toHaveBeenCalledTimes(2);
});

it("validates month format on hour-adjustments form and highlights invalid month (#1220)", () => {
  renderPage();
  openCreateDialog();
  const dialog = screen.getByRole("dialog");
  fireEvent.change(
    within(dialog).getByRole("combobox", {
      name: en.admin.adjustments.table.tutor,
    }),
    { target: { value: "synthetic-tutor" } },
  );
  const monthInput = within(dialog).getByLabelText<HTMLInputElement>(
    en.admin.adjustments.table.month,
  );
  fireEvent.change(monthInput, { target: { value: "" } });
  fireEvent.change(
    within(dialog).getByLabelText(en.admin.adjustments.table.reason),
    { target: { value: "Valid reason" } },
  );
  finishReviewDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.adjustments.form.add }),
  );
  expect(state.create).not.toHaveBeenCalled();
  expect(monthInput.getAttribute("aria-invalid")).toBe("true");
  expect(within(dialog).getByText(en.formValidation.selectDate)).toBeTruthy();
});
