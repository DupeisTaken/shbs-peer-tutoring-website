/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  QueryClientProvider,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import ServiceHoursPage from "../(admin)/admin/service-hours/(roster)/page";
import { SessionViewProvider } from "./session-view-state";
import * as serviceHoursView from "~/lib/service-hours-view";
import type { ServiceHoursRow } from "~/lib/service-hours-view";
import { createQueryClient } from "~/trpc/query-client";

vi.mock("./school-hours-panel", () => ({ SchoolHoursPanel: () => null }));

const query = vi.hoisted(() => ({
  real: false,
  error: null as null | { data: { code: string } },
  retry: vi.fn(),
  loaded: true,
  rows: [] as ServiceHoursRow[],
  totals: { earned: 8, extras: 0, punishments: 3, total: 5 },
}));
vi.mock("@trpc/react-query", () => ({
  getQueryKey: (_procedure: unknown, input: unknown) =>
    input === undefined ? ["summary"] : ["summary", input],
}));
vi.mock("~/trpc/react", () => ({
  api: {
    admin: {
      periodSummary: {
        useQuery: (input: unknown, options?: { enabled?: boolean }) => {
          const live = useQuery({
            queryKey: input === undefined ? ["summary"] : ["summary", input],
            queryFn: async () => {
              query.retry();
              if (query.error)
                throw Object.assign(new Error("Summary error"), query.error);
              return {
                scope: { label: "Synthetic semester" },
                rows: query.rows,
                totals: query.totals,
              };
            },
            enabled: query.real && options?.enabled !== false,
          });
          if (query.real) return live;
          return {
            data: query.loaded
              ? {
                  scope: { label: "Synthetic semester" },
                  rows: query.rows,
                  totals: query.totals,
                }
              : undefined,
            error: query.error,
            isSuccess: !query.error && query.loaded,
            isFetching: false,
            refetch: query.retry,
          };
        },
      },
    },
  },
}));
let client: QueryClient;
const row = (
  tutorId: string,
  overrides: Partial<ServiceHoursRow> = {},
): ServiceHoursRow => ({
  tutorId,
  englishName: tutorId,
  active: true,
  sessions: 0,
  adjustmentCount: 0,
  earned: 0,
  extras: 0,
  punishments: 0,
  total: 0,
  ...overrides,
});
beforeEach(() => {
  client = createQueryClient();
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
      staleTime: 30_000,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  });
  sessionStorage.clear();
  query.real = false;
  query.error = null;
  query.loaded = true;
  query.retry.mockClear();
  query.totals = { earned: 8, extras: 0, punishments: 3, total: 5 };
  query.rows = [
    row("No records"),
    row("Zero credit", { sessions: 1 }),
    row("Zero adjustment", { adjustmentCount: 1 }),
    row("Deduction", {
      active: false,
      adjustmentCount: 1,
      punishments: 3,
      total: -3,
    }),
    row("same-one", {
      englishName: "Same Name",
      sessions: 1,
      earned: 3,
      total: 3,
    }),
    row("same-two", {
      englishName: "Same Name",
      sessions: 2,
      earned: 5,
      total: 5,
    }),
  ];
});
afterEach(() => {
  cleanup();
  client.clear();
});
function show(locale: "en" | "zh" = "en") {
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? zh : en}
        timeZone="Asia/Shanghai"
      >
        <SessionViewProvider
          identity="staff"
          pathname="/admin/service-hours"
          verified
        >
          <ServiceHoursPage />
        </SessionViewProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}
const rosterNames = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((r) => r.firstElementChild!.textContent);

it.each(["en", "zh"] as const)(
  "retains every digit of long totals in program and compact summaries (%s)",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const copy = messages.admin.summary;
    const tSummary = createTranslator({ locale, messages });
    const totals = {
      earned: 67.5,
      extras: 10.333333333333334,
      punishments: 1.25,
      total: 76.58333333333334,
    };
    query.rows = [row("Long totals", { adjustmentCount: 1, ...totals })];
    query.totals = { ...totals };
    render(show(locale));
    for (const name of [
      copy.programTotals,
      tSummary("admin.summary.filteredSubtotal", { count: 1 }),
    ]) {
      const region = within(screen.getByRole("region", { name }));
      for (const [label, value] of [
        [copy.netHours, "76.58333333333334"],
        [copy.columns.earned, "67.5"],
        [copy.columns.extras, "10.333333333333334"],
        [copy.columns.penalties, "1.25"],
      ] as const) {
        expect(
          region.getByText(label, { selector: "dt" }).nextElementSibling
            ?.textContent,
        ).toBe(value);
      }
    }
    expect(query.totals).toEqual(totals);
  },
);

it.each(["en", "zh"] as const)(
  "reconciles three quarter-hour contributors across totals, views and Details (%s)",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const copy = messages.admin.summary;
    const tSummary = createTranslator({ locale, messages });
    query.rows = ["Quarter One", "Quarter Two", "Quarter Three"].map((name) =>
      row(name, { adjustmentCount: 1, extras: 0.25, total: 0.25 }),
    );
    query.totals = { earned: 0, extras: 0.75, punishments: 0, total: 0.75 };
    render(show(locale));
    for (const name of [
      copy.programTotals,
      tSummary("admin.summary.filteredSubtotal", { count: 3 }),
    ]) {
      const totals = within(screen.getByRole("region", { name }));
      expect(totals.getAllByText("0.75")).toHaveLength(2);
      expect(totals.queryByText("0.8")).toBeNull();
    }
    const summaryRows = within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1);
    for (const record of summaryRows) {
      expect(within(record).getByRole("cell", { name: "0.25" })).toBeTruthy();
      expect(within(record).queryByText("0.3")).toBeNull();
    }
    fireEvent.click(
      within(summaryRows[0]!).getByRole("button", {
        name: `${messages.tablePatterns.details}: Quarter One`,
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getAllByText("0.25")).toHaveLength(2);
    fireEvent.click(
      dialog.getByRole("button", { name: messages.tablePatterns.close }),
    );
    fireEvent.click(screen.getByRole("tab", { name: copy.viewBreakdown }));
    const breakdownRows = within(screen.getByRole("table"))
      .getAllByRole("row")
      .slice(1);
    expect(breakdownRows).toHaveLength(3);
    for (const record of breakdownRows) {
      expect(
        within(record)
          .getAllByRole("cell")
          .slice(1)
          .map((cell) => cell.textContent),
      ).toEqual(["0", "0", "0.25", "0", "0.25"]);
    }
    expect(query.rows.map((record) => record.total)).toEqual([
      0.25, 0.25, 0.25,
    ]);
    expect(query.totals.total).toBe(0.75);
  },
);

it.each(["en", "zh"] as const)(
  "filters evidence independently and keeps program totals separate (%s)",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const copy = messages.admin.summary;
    const tSummary = createTranslator({ locale, messages });
    render(show(locale));
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", {
        name: copy.statusLabel,
      }).value,
    ).toBe("active");
    expect(rosterNames()).toHaveLength(5);
    const totals = screen.getByRole("region", { name: copy.programTotals });
    expect(within(totals).getByText("5")).toBeTruthy();
    fireEvent.change(
      screen.getByRole("combobox", { name: copy.activityLabel }),
      { target: { value: "records" } },
    );
    expect(rosterNames()).toHaveLength(4);
    expect(rosterNames()).not.toContain("No records");
    expect(screen.getByText("Zero credit")).toBeTruthy();
    expect(screen.getByText("Zero adjustment")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy.viewInactive }));
    expect(rosterNames()).toEqual([`Deduction ${copy.inactive}`]);
    expect(within(totals).getByText("5")).toBeTruthy();
    expect(
      screen.getByRole("region", {
        name: tSummary("admin.summary.filteredSubtotal", { count: 1 }),
      }).textContent,
    ).toContain("-3");
    fireEvent.click(screen.getByRole("button", { name: copy.resetFilters }));
    expect(rosterNames()).toHaveLength(5);
  },
);

it("keeps same-name IDs distinct, and retains selected sort and rows across summary/breakdown and navigation", () => {
  const view = render(show());
  fireEvent.change(
    screen.getByRole("searchbox", { name: en.admin.summary.searchLabel }),
    { target: { value: " same " } },
  );
  expect(rosterNames()).toEqual(["Same Name", "Same Name"]);
  const sortTotal = () =>
    within(screen.getByRole("table")).getByRole("button", {
      name: en.admin.summary.columns.total,
    });
  fireEvent.click(sortTotal());
  fireEvent.click(sortTotal());
  expect(
    within(screen.getByRole("table")).getAllByRole("row")[1]!.textContent,
  ).toContain("5");
  const summary = screen.getByRole("tab", {
    name: en.admin.summary.viewSummary,
  });
  act(() => summary.focus());
  fireEvent.keyDown(summary, { key: "ArrowRight" });
  const breakdown = screen.getByRole("tab", {
    name: en.admin.summary.viewBreakdown,
  });
  expect(document.activeElement).toBe(breakdown);
  expect(summary.getAttribute("aria-selected")).toBe("true");
  fireEvent.click(breakdown);
  expect(screen.getAllByRole("table")).toHaveLength(1);
  expect(
    within(screen.getByRole("table")).getAllByRole("columnheader"),
  ).toHaveLength(6);
  expect(
    within(screen.getByRole("table")).getAllByRole("row")[1]!.textContent,
  ).toContain("5");
  view.unmount();
  render(show());
  expect(
    screen.getByRole<HTMLInputElement>("searchbox", {
      name: en.admin.summary.searchLabel,
    }).value,
  ).toBe(" same ");
  expect(
    screen
      .getByRole("tab", { name: en.admin.summary.viewBreakdown })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(
    screen
      .getByRole("columnheader", { name: en.admin.summary.columns.total })
      .getAttribute("aria-sort"),
  ).toBe("descending");
  expect(rosterNames()).toHaveLength(2);
});

it("distinguishes no matches, an empty roster and an initial read failure", () => {
  const view = render(show());
  fireEvent.change(
    screen.getByRole("searchbox", { name: en.admin.summary.searchLabel }),
    { target: { value: "missing" } },
  );
  expect(screen.getByText(en.admin.summary.noMatches)).toBeTruthy();
  expect(screen.queryByText(en.admin.summary.emptyRoster)).toBeNull();
  expect(screen.queryByRole("table")).toBeNull();
  const emptyReset = within(
    screen.getByText(en.admin.summary.noMatches).closest("section, div")!,
  ).getByRole("button", { name: en.admin.summary.resetFilters });
  expect(emptyReset).toBeTruthy();
  query.rows = [];
  view.rerender(show());
  expect(screen.getByText(en.admin.summary.emptyRoster)).toBeTruthy();
  query.loaded = false;
  query.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  view.rerender(show());
  expect(screen.queryByText(en.admin.summary.emptyRoster)).toBeNull();
  expect(
    screen.getByText(
      en.managementRecovery.loadFailed.replace(
        "{section}",
        en.admin.summary.title,
      ),
    ),
  ).toBeTruthy();
});

it("retains filters and totals through refresh failure, but conceals them and clears session choices after denial", async () => {
  query.real = true;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  render(show());
  await waitFor(() => expect(rosterNames()).toHaveLength(5));
  fireEvent.change(
    screen.getByRole("searchbox", { name: en.admin.summary.searchLabel }),
    { target: { value: "Same" } },
  );
  expect(rosterNames()).toHaveLength(2);

  query.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  await act(async () => {
    await client.refetchQueries({ queryKey: ["summary"] });
  });
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(rosterNames()).toHaveLength(2);
  expect(
    screen.getByRole("region", { name: en.admin.summary.programTotals }),
  ).toBeTruthy();

  now = Date.UTC(2026, 10, 9, 12, 0);
  query.error = { data: { code: "FORBIDDEN" } };
  fireEvent.click(
    screen.getByRole("button", {
      name: en.managementRecovery.retry.replace(
        "{section}",
        en.admin.summary.title,
      ),
    }),
  );
  await waitFor(() => expect(screen.queryByRole("table")).toBeNull());
  expect(
    screen.queryByRole("region", { name: en.admin.summary.programTotals }),
  ).toBeNull();
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(
    Array.from({ length: sessionStorage.length }, (_, i) =>
      sessionStorage.key(i),
    ).some((key) => key?.includes("service-hours-roster")),
  ).toBe(false);

  query.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  fireEvent.click(
    screen.getByRole("button", {
      name: en.managementRecovery.retry.replace(
        "{section}",
        en.admin.summary.title,
      ),
    }),
  );
  await waitFor(() => expect(screen.queryByText("Same Name")).toBeNull());

  // Fresh authorized read recovers even with backward clock skew.
  now = Date.UTC(2026, 10, 9, 11, 50);
  query.error = null;
  fireEvent.click(
    screen.getByRole("button", {
      name: en.managementRecovery.retry.replace(
        "{section}",
        en.admin.summary.title,
      ),
    }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLInputElement>("searchbox", {
        name: en.admin.summary.searchLabel,
      }).value,
    ).toBe(""),
  );
  vi.restoreAllMocks();
});

it("avoids duplicate roster selection on panel switches and computes selection once per settled search edit", () => {
  const selectSpy = vi.spyOn(serviceHoursView, "selectServiceHoursRows");
  render(show("en"));
  const afterInitial = selectSpy.mock.calls.length;

  // Switching between Summary and Breakdown must not re-filter/re-sort rows.
  fireEvent.click(
    screen.getByRole("tab", { name: en.admin.summary.viewBreakdown }),
  );
  expect(selectSpy.mock.calls.length).toBe(afterInitial);

  // One settled search edit runs selection once (no duplicate urgent+deferred pass).
  fireEvent.change(
    screen.getByRole("searchbox", { name: en.admin.summary.searchLabel }),
    { target: { value: "Same" } },
  );
  expect(selectSpy.mock.calls.length).toBe(afterInitial + 1);
  vi.restoreAllMocks();
});
