/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { MonthlyHoursReport } from "./monthly-hours-report";
import { ReadOnlyProvider } from "./read-only";
import { createTestQueryClient } from "~/test/query-client";

const remote = vi.hoisted(() => ({
  report: vi.fn(),
  csv: vi.fn(),
}));
vi.mock("@trpc/react-query", () => ({ getQueryKey: () => [["monthlyHours"]] }));
vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      useUtils: () => ({ monthlyHours: { csv: { fetch: remote.csv } } }),
      monthlyHours: {
        report: {
          useQuery: (input: unknown, options: { enabled?: boolean } = {}) =>
            useQuery({
              queryKey: [["monthlyHours", "report"], { input, type: "query" }],
              queryFn: () => remote.report(input) as Promise<unknown>,
              ...options,
            }),
        },
      },
    },
  };
});
let client: QueryClient;
const timestamp = new Date("2026-09-03T01:00:00Z");
const rows = [
  {
    tutorId: "one",
    englishName: "Same Name",
    active: true,
    sessions: 1,
    adjustmentCount: 0,
    earned: 0,
    extras: 0,
    punishments: 0,
    total: 0,
  },
  {
    tutorId: "two",
    englishName: "Same Name",
    active: false,
    sessions: 0,
    adjustmentCount: 1,
    earned: 0,
    extras: 0,
    punishments: 2,
    total: -2,
  },
];
const totals = {
  tutors: 2,
  sessions: 1,
  earned: 0,
  extras: 0,
  punishments: 2,
  total: -2,
};
const recipients = [
  {
    userId: "head",
    name: "Synthetic Head",
    role: "HEAD",
    email: "head@example.test",
    status: "QUEUED",
    reason: null,
  },
];
const summary = {
  id: "report-one",
  month: "2026-08",
  revision: 1,
  generatedAt: timestamp,
  dueAt: timestamp,
  timeZone: "Asia/Shanghai",
  configVersion: 1,
  reason: null,
  status: "FAILED",
  deliveryCounts: {
    queued: 0,
    retrying: 0,
    sending: 0,
    sent: 0,
    failed: 1,
    skipped: 0,
    blocked: 0,
  },
};
const report = () => ({
  ...summary,
  contentHash: "a".repeat(64),
  rows,
  totals,
  intendedRecipients: recipients,
  deliveries: [
    {
      id: "delivery",
      userId: "head",
      recipient: "head@example.test",
      status: "PENDING",
      attempts: 2,
      lastError: "diagnostic",
      completedAt: null,
      availableAt: timestamp,
    },
  ],
});
beforeEach(() => {
  client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  vi.clearAllMocks();
  remote.report.mockResolvedValue(report());
  remote.csv.mockResolvedValue({
    filename: "stored-report.csv",
    content: "stored report contents",
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function show(
  element = <MonthlyHoursReport id="report-one" />,
  readOnly = false,
  locale: "en" | "zh" = "en",
) {
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={locale === "zh" ? zh : en}
      >
        <ReadOnlyProvider value={readOnly}>{element}</ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

it("renders every selected verified mailbox on an immutable report", async () => {
  remote.report.mockResolvedValue({
    ...report(),
    intendedRecipients: [
      ...recipients,
      { ...recipients[0]!, email: "second@example.test" },
    ],
  });
  render(show(<MonthlyHoursReport id="report-one" />));
  await screen.findByText(/Synthetic Head · head@example\.test/);
  await screen.findByText(/Synthetic Head · second@example\.test/);
});

it("requires an explicit successful read after CSV denial despite cached report success", async () => {
  remote.csv.mockRejectedValue({ data: { code: "FORBIDDEN" } });
  render(show(<MonthlyHoursReport id="report-one" />));
  await screen.findByRole("table");
  fireEvent.click(
    screen.getByRole("button", { name: en.monthlyHours.downloadCsv }),
  );
  await screen.findByText(en.monthlyHours.denied);
  expect(screen.queryByRole("table")).toBeNull();
  remote.report.mockRejectedValue(new Error("Offline"));
  fireEvent.click(
    screen.getByRole("button", { name: en.monthlyHours.retryRead }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.monthlyHours.retryRead,
      }).disabled,
    ).toBe(false),
  );
  expect(remote.report).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("table")).toBeNull();
  remote.report.mockResolvedValue(report());
  fireEvent.click(
    screen.getByRole("button", { name: en.monthlyHours.retryRead }),
  );
  await screen.findByRole("table");
  expect(remote.csv).toHaveBeenCalledTimes(1);
});

it.each(["en", "zh"] as const)(
  "reads a protected immutable report with translated retry status and exports its stored CSV (%s)",
  async (locale) => {
    const copy = locale === "zh" ? zh.monthlyHours : en.monthlyHours;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => "blob:monthly"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    render(show(<MonthlyHoursReport id="report-one" />, false, locale));
    await screen.findByRole("table", { name: copy.snapshot });
    expect(
      screen.getByRole("columnheader", { name: copy.sessionRows }),
    ).toBeTruthy();
    expect(screen.getByText(copy.accountingHelp)).toBeTruthy();
    expect(screen.getByText(copy.immutableHelp)).toBeTruthy();
    expect(screen.getByText(copy.status.RETRYING)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: copy.downloadCsv }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(remote.csv).toHaveBeenCalledWith(
      { id: "report-one" },
      { staleTime: 0 },
    );
  },
);

it("does not download a late CSV after report access is revoked", async () => {
  const createCsvUrl = vi.fn(() => "blob:monthly");
  let finish: (value: { filename: string; content: string }) => void = () =>
    undefined;
  remote.csv.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createCsvUrl,
  });
  render(show(<MonthlyHoursReport id="report-one" />));
  await screen.findByRole("table");
  fireEvent.click(
    screen.getByRole("button", { name: en.monthlyHours.downloadCsv }),
  );
  remote.report.mockRejectedValue(
    Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } }),
  );
  await act(async () => {
    await client.refetchQueries({ queryKey: [["monthlyHours", "report"]] });
  });
  await screen.findByText(en.monthlyHours.denied);
  await act(async () => {
    finish({ filename: "private.csv", content: "private" });
  });
  expect(createCsvUrl).not.toHaveBeenCalled();
  expect(screen.queryByRole("table")).toBeNull();
});
