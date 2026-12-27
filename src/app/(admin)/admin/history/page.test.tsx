/** @vitest-environment jsdom */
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
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import ReportsPage from "./page";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";
import { toCsv } from "~/lib/csv";
import { createTestQueryClient } from "~/test/query-client";

vi.mock("~/lib/csv", { spy: true });

const remote = vi.hoisted(() => ({
  periods: vi.fn(),
  features: vi.fn(),
  report: vi.fn(),
}));
vi.mock("~/app/_components/branding-provider", () => ({
  useBranding: () => ({ TEAM_TITLE: "Synthetic tutoring team" }),
}));
vi.mock("~/app/_components/read-only", () => ({ useReadOnly: () => false }));
vi.mock("~/trpc/react", async () => {
  const { useQuery, useQueryClient } = await import("@tanstack/react-query");
  const key = (path: string[], input?: unknown) => [
    path,
    { ...(input === undefined ? {} : { input }), type: "query" },
  ];
  const read = (path: string[], load: typeof remote.report) => ({
    _def: () => ({ path }),
    useQuery(input?: unknown, options?: { enabled?: boolean }) {
      return useQuery({
        queryKey: key(path, input),
        queryFn: (): unknown => load(input),
        ...options,
      });
    },
  });
  return {
    api: {
      account: { me: { useQuery: () => ({ data: { role: "HEAD" } }) } },
      useUtils: () => {
        const queryClient = useQueryClient();
        return {
          admin: {
            periodReport: {
              fetch: (input: unknown, options: { staleTime: number }) =>
                queryClient.fetchQuery({
                  queryKey: key(["admin", "periodReport"], input),
                  queryFn: (): unknown => remote.report(input),
                  ...options,
                }),
            },
          },
        };
      },
      admin: {
        periods: read(["admin", "periods"], remote.periods),
        periodReport: read(["admin", "periodReport"], remote.report),
      },
      program: { features: read(["program", "features"], remote.features) },
    },
  };
});
const report = {
  scope: { label: "Recorded report", masked: false },
  summary: {
    hours: { earned: 3, extras: 0, punishments: 0, total: 3 },
    sessions: 3,
    counts: {
      tuteesServed: 1,
      cards: 1,
      meetings: 0,
      signups: 0,
      applications: 0,
      removals: 0,
      statusRequests: 0,
      patrols: 0,
      flags: 0,
    },
    attendance: { present: 3, excused: 0, unexcused: 0 },
  },
  tutors: [],
  sessions: [],
  cards: [],
  meetings: [],
  meetingStats: [],
  adjustments: [],
  crewStats: [],
  flags: [],
  applications: [],
  signups: [],
  removals: [],
  statusRequests: [],
};

const preciseHours = {
  earned: 0.25,
  extras: 0.75,
  punishments: 1.25,
  total: -0.25,
};
const minuteHours = 1 / 60;
const preciseReport = {
  ...report,
  summary: { ...report.summary, hours: preciseHours },
  tutors: [
    {
      tutorId: "precise-tutor",
      englishName: "Quarter-hour Tutor",
      active: true,
      sessions: 1,
      ...preciseHours,
    },
  ],
  sessions: [
    {
      id: "precise-session",
      date: new Date("2026-06-01T00:00:00.000Z"),
      tutor: "Quarter-hour Tutor",
      subject: "Synthetic Subject",
      tutorStatus: "PRESENT",
      shCount: 0.25,
      tutees: [],
      comments: "Stored session credit",
    },
  ],
  adjustments: [
    {
      id: "minute-credit",
      date: new Date("2026-06-01T00:00:00.000Z"),
      tutor: "Quarter-hour Tutor",
      type: "EXTRA",
      amount: minuteHours,
      reason: "One-minute interview credit",
    },
  ],
  crewStats: [
    {
      userId: "crew-1",
      member: "Quarter-hour Crew",
      patrols: 1,
      hours: 0.75,
    },
  ],
};

const year = "2026–2027";
const defaultInput = { schoolYear: year, depth: "summary", maskPii: false };
const selectedInput = { ...defaultInput, semester: "S1" };
const reportKey = (input: typeof defaultInput & { semester?: string }) => [
  ["admin", "periodReport"],
  { input, type: "query" },
];
const denial = { message: "Forbidden", data: { code: "FORBIDDEN" } };
const title = en.managementRecovery.denied.replace(
  "{section}",
  en.admin.reports.title,
);
const retryLabel = en.managementRecovery.retry.replace(
  "{section}",
  en.admin.reports.title,
);
let client: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  remote.periods.mockResolvedValue([{ schoolYear: year }]);
  remote.features.mockResolvedValue({ QUARTER_SYSTEM: true });
  remote.report.mockResolvedValue(report);
});
afterEach(() => {
  cleanup();
  client.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function mount(locale: "en" | "zh" = "en") {
  return render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? zh : en}
        timeZone="Asia/Shanghai"
      >
        <SessionViewProvider identity="head" pathname="/admin/history" verified>
          <ReportsPage />
        </SessionViewProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

it.each(["en", "zh"] as const)(
  "retains complete long hour totals with their signs and units (%s)",
  async (locale) => {
    const catalog = locale === "zh" ? zh : en;
    const copy = catalog.admin.reports;
    const compactHours = (hours: string) =>
      catalog.common.hoursCompact.replace("{hours}", hours);
    const hours = {
      earned: 67.5,
      extras: 10.333333333333334,
      punishments: 1.25,
      total: 76.58333333333334,
    };
    remote.report.mockResolvedValue({
      ...preciseReport,
      summary: { ...preciseReport.summary, hours },
    });
    mount(locale);
    await screen.findByRole("table", { name: copy.sections.perTutor });
    for (const [label, value] of [
      [copy.stat.total, compactHours("76.58333333333334")],
      [copy.stat.earned, compactHours("67.5")],
      [copy.stat.extras, compactHours("+10.333333333333334")],
      [copy.stat.penalties, compactHours("−1.25")],
    ] as const) {
      expect(
        screen.getByText(label, { selector: "p" }).nextElementSibling
          ?.textContent,
      ).toBe(value);
    }
    expect(hours.total).toBe(76.58333333333334);
  },
);

it.each(["en", "zh"] as const)(
  "retains exact service-hour values in report totals, tutor cells and Details (%s)",
  async (locale) => {
    const catalog = locale === "zh" ? zh : en;
    const copy = catalog.admin.reports;
    const compactHours = (hours: string) =>
      catalog.common.hoursCompact.replace("{hours}", hours);
    remote.report.mockResolvedValue(preciseReport);
    mount(locale);
    const table = await screen.findByRole("table", {
      name: copy.sections.perTutor,
    });

    for (const [label, value] of [
      [copy.stat.total, compactHours("-0.25")],
      [copy.stat.earned, compactHours("0.25")],
      [copy.stat.extras, compactHours("+0.75")],
      [copy.stat.penalties, compactHours("−1.25")],
    ] as const) {
      expect(
        screen.getByText(label, { selector: "p" }).nextElementSibling
          ?.textContent,
      ).toBe(value);
    }

    const row = within(table).getByText("Quarter-hour Tutor").closest("tr")!;
    expect(
      within(row)
        .getAllByRole("cell")
        .slice(0, 6)
        .map((cell) => cell.textContent),
    ).toEqual(["Quarter-hour Tutor", "1", "0.25", "0.75", "1.25", "-0.25"]);
    fireEvent.click(within(row).getByRole("button"));
    const details = screen.getByRole("dialog", {
      name: `${copy.sections.perTutor} · Quarter-hour Tutor · 1`,
    });
    for (const [label, value] of [
      [copy.col.earned, "0.25"],
      [copy.col.extras, "0.75"],
      [copy.col.penalties, "1.25"],
      [copy.col.total, "-0.25"],
    ] as const) {
      expect(
        within(details).getByText(label, { selector: "dt" }).nextElementSibling
          ?.textContent,
      ).toBe(value);
    }
  },
);

it.each(["en", "zh"] as const)(
  "retains quarter-hour session and minute-derived adjustment values in detailed reports (%s)",
  async (locale) => {
    const catalog = locale === "zh" ? zh : en;
    const copy = catalog.admin.reports;
    remote.report.mockResolvedValue(preciseReport);
    mount(locale);
    await screen.findByRole("table", { name: copy.sections.perTutor });
    fireEvent.change(screen.getByRole("combobox", { name: copy.depth }), {
      target: { value: "detailed" },
    });
    const sessions = await screen.findByRole("table", {
      name: copy.sections.sessions,
    });
    const session = within(sessions)
      .getByText("Quarter-hour Tutor")
      .closest("tr")!;
    expect(within(session).getByText("0.25")).toBeTruthy();
    fireEvent.click(within(session).getByRole("button"));
    const sessionDetails = screen.getByRole("dialog");
    expect(
      within(sessionDetails).getByText(copy.col.hours, { selector: "dt" })
        .nextElementSibling?.textContent,
    ).toBe("0.25");
    fireEvent.click(
      within(sessionDetails).getByRole("button", {
        name: catalog.tablePatterns.close,
      }),
    );

    const adjustments = screen.getByRole("table", {
      name: copy.sections.adjustments,
    });
    const adjustment = within(adjustments)
      .getByText("Quarter-hour Tutor")
      .closest("tr")!;
    expect(within(adjustment).getByText(minuteHours.toString())).toBeTruthy();
    fireEvent.click(within(adjustment).getByRole("button"));
    expect(
      within(screen.getByRole("dialog")).getByText(copy.col.amount, {
        selector: "dt",
      }).nextElementSibling?.textContent,
    ).toBe(minuteHours.toString());

    const crewTable = screen.getByRole("table", {
      name: copy.sections.crewStats,
    });
    const crewRow = within(crewTable)
      .getByText("Quarter-hour Crew")
      .closest("tr")!;
    expect(within(crewRow).getByText("0.75")).toBeTruthy();
    expect(within(crewRow).queryByText("0.8")).toBeNull();
  },
);

it("keeps report CSV quantities numeric with the existing two-decimal export precision", async () => {
  remote.report.mockResolvedValue(preciseReport);
  mount();
  const tutors = await screen.findByRole("table", {
    name: en.admin.reports.sections.perTutor,
  });
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:report");
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  const exportTable = (table: HTMLElement) =>
    fireEvent.click(
      within(table.closest("section")!).getByRole("button", {
        name: en.admin.reports.csv,
      }),
    );
  exportTable(tutors);
  expect(toCsv).toHaveBeenLastCalledWith([
    ["Tutor", "Active", "Sessions", "Earned", "Extras", "Penalties", "Total"],
    ["Quarter-hour Tutor", "yes", 1, 0.25, 0.75, 1.25, -0.25],
  ]);

  fireEvent.change(
    screen.getByRole("combobox", { name: en.admin.reports.depth }),
    { target: { value: "detailed" } },
  );
  const adjustments = await screen.findByRole("table", {
    name: en.admin.reports.sections.adjustments,
  });
  expect(within(adjustments).getByText(minuteHours.toString())).toBeTruthy();
  exportTable(adjustments);
  expect(toCsv).toHaveBeenLastCalledWith([
    ["Date", "Tutor", "Type", "Amount", "Reason"],
    [
      expect.any(String),
      "Quarter-hour Tutor",
      "Extra",
      0.02,
      "One-minute interview credit",
    ],
  ]);
});

it("keeps a denied saved scope concealed when clearing controls selects a cached successful default", async () => {
  const storageKey = viewStateKey(
    "head",
    "/admin/history",
    "report-controls-v1",
    "manager",
  );
  writeViewState(sessionStorage, storageKey, {
    schoolYear: year,
    scope: "S1",
    depth: "summary",
    maskPii: false,
  });
  client.setQueryData(
    [["admin", "periods"], { type: "query" }],
    [{ schoolYear: year }],
  );
  client.setQueryData([["program", "features"], { type: "query" }], {
    QUARTER_SYSTEM: true,
  });
  const cachedDefault = {
    ...report,
    scope: { ...report.scope, label: "Cached default private report" },
  };
  client.setQueryData(reportKey(defaultInput), cachedDefault);
  client.setQueryData(reportKey(selectedInput), {
    ...report,
    scope: { ...report.scope, label: "Selected private report" },
  });
  mount();
  await screen.findAllByText(/Selected private report/);
  remote.report.mockRejectedValue(denial);
  await act(async () => {
    await client.refetchQueries({
      queryKey: reportKey(selectedInput),
      exact: true,
    });
  });
  await screen.findByText(title);
  expect(screen.queryAllByText(/private report/)).toHaveLength(0);
  expect(client.getQueryData(reportKey(defaultInput))).toBeUndefined();
  expect(client.getQueryData(reportKey(selectedInput))).toBeUndefined();
  expect(sessionStorage.getItem(storageKey)).toBeNull();

  // Another reader can populate the default cache; only this owner's fresh
  // explicit recovery may authorize it, even after a failed retry.
  act(() => {
    client.setQueryData(reportKey(defaultInput), cachedDefault);
  });
  remote.report.mockRejectedValue(new Error("Offline"));
  fireEvent.click(screen.getByRole("button", { name: retryLabel }));
  await waitFor(() => expect(remote.report).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: retryLabel })
        .disabled,
    ).toBe(false),
  );
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.queryAllByText(/private report/)).toHaveLength(0);
  remote.report.mockResolvedValue({
    ...report,
    scope: { ...report.scope, label: "Fresh authorized report" },
  });
  fireEvent.click(screen.getByRole("button", { name: retryLabel }));
  await screen.findAllByText(/Fresh authorized report/);
  expect(remote.report).toHaveBeenLastCalledWith(defaultInput);
  expect(
    screen.getByRole<HTMLSelectElement>("combobox", {
      name: en.admin.reports.scope,
    }).value,
  ).toBe("year");
  expect(screen.queryAllByText(/Cached default private report/)).toHaveLength(
    0,
  );
});

it("requires fresh prerequisites and a fresh report after an initially denied periods read", async () => {
  remote.periods.mockRejectedValue(denial);
  mount();
  await screen.findByText(title);
  expect(remote.report).not.toHaveBeenCalled();
  remote.periods.mockResolvedValue([{ schoolYear: year }]);
  remote.features.mockRejectedValue(new Error("Feature read offline"));
  fireEvent.click(screen.getByRole("button", { name: retryLabel }));
  await waitFor(() => expect(remote.periods).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: retryLabel })
        .disabled,
    ).toBe(false),
  );
  expect(screen.getByText(title)).toBeTruthy();
  expect(remote.report).not.toHaveBeenCalled();
  remote.features.mockResolvedValue({ QUARTER_SYSTEM: true });
  fireEvent.click(screen.getByRole("button", { name: retryLabel }));
  await screen.findAllByText(/Recorded report/);
  expect(remote.report).toHaveBeenCalledExactlyOnceWith(defaultInput);
});

it("evicts periods when a report-denial recovery subsequently loses prerequisite authority", async () => {
  mount();
  await screen.findAllByText(/Recorded report/);
  remote.report.mockRejectedValue(denial);
  await act(async () => {
    await client.refetchQueries({
      queryKey: reportKey(defaultInput),
      exact: true,
    });
  });
  await screen.findByText(title);
  expect(
    client.getQueryData([["admin", "periods"], { type: "query" }]),
  ).toBeDefined();
  remote.periods.mockRejectedValue(denial);
  fireEvent.click(screen.getByRole("button", { name: retryLabel }));
  await waitFor(() =>
    expect(
      client.getQueryData([["admin", "periods"], { type: "query" }]),
    ).toBeUndefined(),
  );
  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.queryAllByText(/Recorded report/)).toHaveLength(0);
});

it("localizes enum columns and CSV exports across detailed and full report tables", async () => {
  const enumReport = {
    ...report,
    cards: [
      {
        id: "card-1",
        date: new Date("2026-09-12T00:00:00Z"),
        tutee: "Tutee A",
        color: "RED",
        source: "AUTO",
        reviewStatus: "PENDING",
        issuedBy: "System",
        reason: "Missed two sessions",
      },
    ],
    adjustments: [
      {
        id: "adj-1",
        date: new Date("2026-09-12T00:00:00Z"),
        tutor: "Tutor A",
        type: "PUNISHMENT",
        amount: 1,
        reason: "Late cancellation",
      },
    ],
    applications: [
      {
        id: "app-1",
        date: new Date("2026-09-12T00:00:00Z"),
        name: "Applicant A",
        status: "INTERVIEW",
        contact: "applicant@example.test",
      },
    ],
    signups: [
      {
        id: "sig-1",
        date: new Date("2026-09-12T00:00:00Z"),
        name: "Tutee A",
        grade: "10",
        status: "PENDING",
        firstChoice: "Math",
        secondChoice: null,
        contact: "tutee@example.test",
      },
    ],
    removals: [
      {
        id: "rem-1",
        date: new Date("2026-09-12T00:00:00Z"),
        tutee: "Tutee A",
        kind: "VOLUNTARY",
        state: "REINSTATED",
      },
    ],
    statusRequests: [
      {
        id: "treq-1",
        date: new Date("2026-09-12T00:00:00Z"),
        tutor: "Tutor A",
        kind: "OPT_OUT",
        state: "APPROVED",
      },
    ],
  };
  remote.report.mockResolvedValue(enumReport);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:report");
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  mount("en");
  await screen.findByRole("table", { name: en.admin.reports.sections.perTutor });
  fireEvent.change(
    screen.getByRole("combobox", { name: en.admin.reports.depth }),
    { target: { value: "full" } },
  );

  const exportTable = (table: HTMLElement) =>
    fireEvent.click(
      within(table.closest("section")!).getByRole("button", {
        name: en.admin.reports.csv,
      }),
    );

  const cardsTable = await screen.findByRole("table", {
    name: en.admin.reports.sections.cards,
  });
  expect(cardsTable.textContent).toContain(en.admin.cards.auto);
  expect(cardsTable.textContent).toContain(en.admin.cards.reviewStatus.PENDING);
  expect(cardsTable.textContent).not.toContain("PENDING");
  exportTable(cardsTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Tutee A",
      en.disciplineIndicators.redCard,
      en.admin.cards.auto,
      en.admin.cards.reviewStatus.PENDING,
      "System",
      "Missed two sessions",
    ],
  ]);

  const adjustmentsTable = screen.getByRole("table", {
    name: en.admin.reports.sections.adjustments,
  });
  expect(adjustmentsTable.textContent).toContain(
    en.admin.adjustments.typeLabel.PUNISHMENT,
  );
  expect(adjustmentsTable.textContent).not.toContain("PUNISHMENT");
  exportTable(adjustmentsTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Tutor A",
      en.admin.adjustments.typeLabel.PUNISHMENT,
      1,
      "Late cancellation",
    ],
  ]);

  const appsTable = screen.getByRole("table", {
    name: en.admin.reports.sections.applications,
  });
  expect(appsTable.textContent).toContain(en.admin.applications.status.INTERVIEW);
  expect(appsTable.textContent).not.toContain("INTERVIEW");
  exportTable(appsTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Applicant A",
      en.admin.applications.status.INTERVIEW,
      "applicant@example.test",
    ],
  ]);

  const signupsTable = screen.getByRole("table", {
    name: en.admin.reports.sections.signups,
  });
  expect(signupsTable.textContent).toContain(en.admin.tutees.status.PENDING);
  exportTable(signupsTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Tutee A",
      "10",
      en.admin.tutees.status.PENDING,
      "Math",
      null,
      "tutee@example.test",
    ],
  ]);

  const removalsTable = screen.getByRole("table", {
    name: en.admin.reports.sections.removals,
  });
  expect(removalsTable.textContent).toContain(en.admin.tuteeRequests.kind.VOLUNTARY);
  expect(removalsTable.textContent).not.toContain("VOLUNTARY");
  exportTable(removalsTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Tutee A",
      en.admin.tuteeRequests.kind.VOLUNTARY,
      en.auditEventDetails.presentation.enums.TuteeRequestState.REINSTATED,
    ],
  ]);

  const tutorReqTable = screen.getByRole("table", {
    name: en.admin.reports.sections.statusRequests,
  });
  expect(tutorReqTable.textContent).toContain(en.admin.tutorRequests.kind.OPT_OUT);
  expect(tutorReqTable.textContent).not.toContain("OPT_OUT");
  exportTable(tutorReqTable);
  expect(toCsv).toHaveBeenLastCalledWith([
    expect.any(Array),
    [
      expect.any(String),
      "Tutor A",
      en.admin.tutorRequests.kind.OPT_OUT,
      en.auditEventDetails.presentation.enums.TutorRequestState.APPROVED,
    ],
  ]);
});

it("keeps submission-warning flags visible in Reports when CREW is disabled and renders em-dash instead of -1 in table and CSV (#1030)", async () => {
  remote.features.mockResolvedValue({
    CREW: false,
    DISCIPLINE: true,
    MEETINGS: true,
    SERVICE_HOURS: true,
  });
  remote.report.mockResolvedValue({
    ...report,
    summary: {
      ...report.summary,
      counts: { ...report.summary.counts, flags: 1 },
    },
    flags: [
      {
        id: "warn-flag-1",
        date: new Date("2026-09-12T00:00:00Z"),
        tutor: "Tutor Warn",
        subject: "Math",
        expected: -1,
        observed: -1,
        state: "PENDING",
      },
    ],
  });
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:report");
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  mount("en");
  await screen.findByRole("table", { name: en.admin.reports.sections.perTutor });
  // Summary still surfaces flag count even when Crew group is hidden
  expect(
    screen.getByText(en.admin.reports.stat.flags, { selector: "p" })
      .nextElementSibling?.textContent,
  ).toBe("1");
  expect(screen.queryByText(en.admin.reports.group.crew)).toBeNull();

  fireEvent.change(
    screen.getByRole("combobox", { name: en.admin.reports.depth }),
    { target: { value: "detailed" } },
  );
  expect(
    screen.queryByRole("table", { name: en.admin.reports.sections.crewStats }),
  ).toBeNull();
  const flagsTable = await screen.findByRole("table", {
    name: en.admin.reports.sections.flags,
  });
  expect(flagsTable.textContent).toContain("Tutor Warn");
  expect(flagsTable.textContent).toContain("—");
  expect(flagsTable.textContent).not.toContain("-1");

  fireEvent.click(
    within(flagsTable.closest("section")!).getByRole("button", {
      name: en.admin.reports.csv,
    }),
  );
  expect(toCsv).toHaveBeenLastCalledWith([
    ["Date", "Tutor", "Subject", "Expected", "Observed", "State"],
    [
      expect.any(String),
      "Tutor Warn",
      "Math",
      "—",
      "—",
      en.admin.sessionFlags.state.PENDING,
    ],
  ]);
});

it("defers CSV Blob URL revocation asynchronously and exports consolidated crewStats cleanly", async () => {
  const createObjectURL = vi.fn(() => "blob:crew-report");
  const revokeObjectURL = vi.fn();
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => undefined);

  remote.report.mockResolvedValue({
    ...report,
    crewStats: [
      {
        userId: "crew-survivor",
        member: "Canonical Crew",
        patrols: 5,
        hours: 2.5,
      },
    ],
  });

  mount("en");
  await screen.findByRole("table", { name: en.admin.reports.sections.perTutor });
  fireEvent.change(
    screen.getByRole("combobox", { name: en.admin.reports.depth }),
    { target: { value: "detailed" } },
  );
  const crewTable = await screen.findByRole("table", {
    name: en.admin.reports.sections.crewStats,
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    },
  );
  fireEvent.click(
    within(crewTable.closest("section")!).getByRole("button", {
      name: en.admin.reports.csv,
    }),
  );

  expect(toCsv).toHaveBeenLastCalledWith([
    ["Member", "Patrols", "Hours"],
    ["Canonical Crew", 5, 2.5],
  ]);
  expect(createObjectURL).toHaveBeenCalledTimes(1);
  expect(click).toHaveBeenCalledTimes(1);
  expect(document.querySelector("a[download]")).toBeNull();
  // Must NOT revoke synchronously so Safari/WebKit and Firefox can read the Blob.
  expect(revokeObjectURL).not.toHaveBeenCalled();

  vi.advanceTimersByTime(999);
  expect(revokeObjectURL).not.toHaveBeenCalled();

  vi.advanceTimersByTime(1);
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:crew-report");
});

it("still removes the temporary anchor and schedules Blob URL revocation if anchor click throws", async () => {
  const createObjectURL = vi.fn(() => "blob:failed-click");
  const revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
    throw new Error("download blocked");
  });

  remote.report.mockResolvedValue(preciseReport);
  mount("en");
  const tutors = await screen.findByRole("table", {
    name: en.admin.reports.sections.perTutor,
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = createObjectURL;
      static revokeObjectURL = revokeObjectURL;
    },
  );
  const csvButton = within(tutors.closest("section")!).getByRole("button", {
    name: en.admin.reports.csv,
  });
  // React dispatches synchronous DOM event handler errors to window.error in jsdom.
  // Intercept the expected error cleanly so Vitest does not treat it as unhandled.
  const uncaught: unknown[] = [];
  const onWindowError = (event: ErrorEvent) => {
    event.preventDefault();
    uncaught.push(event.error);
  };
  window.addEventListener("error", onWindowError);
  try {
    fireEvent.click(csvButton);
  } catch (err) {
    uncaught.push(err);
  } finally {
    window.removeEventListener("error", onWindowError);
  }

  expect(uncaught).toHaveLength(1);
  expect(uncaught[0]).toBeInstanceOf(Error);
  expect((uncaught[0] as Error).message).toBe("download blocked");
  expect(document.querySelector("a[download]")).toBeNull();
  expect(revokeObjectURL).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1000);
  expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:failed-click");
});
