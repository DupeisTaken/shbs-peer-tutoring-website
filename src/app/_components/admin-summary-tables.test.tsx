/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as AuditFiltersModule from "./audit-filters";
import zh from "../../../messages/zh.json";
import messages from "../../../messages/en.json";
import AuditPage from "../(admin)/admin/audit/page";
import AttendancePage from "../(admin)/admin/attendance/page";
import DisciplinePage from "../(admin)/admin/discipline/page";
import ServiceHoursPage from "../(admin)/admin/service-hours/(roster)/page";
import HistoryPage from "../(admin)/admin/history/page";
import { SessionViewProvider } from "./session-view-state";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";
import type { RouterOutputs } from "~/trpc/react";
import { createTestQueryClient } from "~/test/query-client";

vi.mock("./school-hours-panel", () => ({ SchoolHoursPanel: () => null }));

const state = vi.hoisted(() => {
  const permissions: { accountRole: string | null } = { accountRole: "HEAD" };
  const inputs: { reportInput: unknown; summaryInput: unknown } = {
    reportInput: undefined,
    summaryInput: undefined,
  };
  const date = new Date("2026-09-15T08:00:00Z");
  // Expanded details read recorded evidence; keep this fixture aligned with the API.
  const sessions: RouterOutputs["admin"]["sessions"] = [
    {
      id: "session-1",
      date,
      createdAt: date,
      updatedAt: date,
      planningCohortId: null,
      submissionKey: null,
      submissionPayloadHash: null,
      tutorId: "tutor-1",
      tutor: { englishName: "Alex Tutor" },
      pairingId: "pairing-1",
      pairing: { subject: "Mathematics" },
      timeSlotId: null,
      actualRoomId: null,
      online: true,
      tutorStatus: "PRESENT",
      tutorAbsentReason: null,
      startMin: 480,
      endMin: 540,
      durationMin: 60,
      month: "2026-09",
      schoolYear: "26-27",
      quarter: "Q1",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      comments: "Reviewed algebra together.",
      tutees: [
        {
          sessionId: "session-1",
          tuteeId: "student-1",
          tutee: { englishName: "First Student" },
          status: "PRESENT",
          absenceReason: null,
        },
        {
          sessionId: "session-1",
          tuteeId: "student-2",
          tutee: { englishName: "Second Student" },
          status: "EXCUSED_ABSENT",
          absenceReason: "School appointment; notified in advance.",
        },
      ],
      shFactor: 2,
      shCount: 2,
      mergeGroupId: null,
    },
  ];
  const tutor = {
    tutorId: "tutor-1",
    englishName: "Alex Tutor",
    active: true,
    sessions: 3,
    adjustmentCount: 2,
    earned: 3,
    extras: 2,
    punishments: 1,
    total: 4,
  };
  return {
    readOnly: false,
    periodsLoaded: true,
    quarterSystem: true,
    ...inputs,
    ...permissions,
    undo: vi.fn(),
    review: vi.fn(),
    correction: vi.fn(),
    csv: vi.fn(() => "csv"),
    audit: [
      {
        id: "audit-1",
        createdAt: date,
        userName: "Coordinator",
        userId: "coordinator-1",
        entity: "ProgramSettings",
        entityId: "program",
        operation: "program.setProfilePolicy",
        kind: "ACTION",
        action: "Updated tutoring settings",
        details: { privateNote: "Detailed audit payload" },
        approvalId: "approval-1",
        undoData: { previous: true },
        undone: false,
        undoneAt: null,
      },
    ],
    sessions,
    cards: [
      {
        id: "card-1",
        color: "YELLOW",
        source: "TUTOR",
        reason: "Detailed disciplinary reason",
        reviewStatus: "PENDING",
        reviewNote: "Recorded review note",
        createdAt: date,
        updatedAt: date,
        tutee: { id: "student-1", englishName: "First Student" },
        issuedByTutor: { englishName: "Alex Tutor" },
        session: { date },
      },
    ],
    tutor,
    report: {
      scope: { label: "2026–2027", masked: false },
      summary: {
        hours: { earned: 3, extras: 2, punishments: 1, total: 4 },
        sessions: 1,
        counts: {
          tuteesServed: 2,
          cards: 1,
          meetings: 1,
          signups: 1,
          applications: 1,
          removals: 1,
          statusRequests: 1,
          patrols: 1,
          flags: 1,
        },
        attendance: { present: 1, excused: 0, unexcused: 0 },
      },
      tutors: [tutor],
      sessions: [
        {
          id: "session-1",
          date,
          tutor: "Alex Tutor",
          subject: "Mathematics",
          tutorStatus: "PRESENT",
          shCount: 1,
          tutees: [{ name: "First Student", status: "PRESENT" }],
          comments: "Session comments",
        },
      ],
      cards: [
        {
          id: "card-1",
          date,
          tutee: "First Student",
          color: "YELLOW",
          source: "TUTOR",
          reviewStatus: "VALID",
          issuedBy: "Alex Tutor",
          reason: "Detailed disciplinary reason",
        },
      ],
      meetings: [
        {
          id: "meeting-1",
          date,
          title: "Weekly meeting",
          present: 2,
          excused: 1,
          unexcused: 0,
        },
      ],
      meetingStats: [
        {
          tutorId: "tutor-1",
          tutor: "Alex Tutor",
          present: 2,
          excused: 1,
          unexcused: 0,
        },
      ],
      adjustments: [
        {
          id: "adjustment-1",
          date,
          tutor: "Alex Tutor",
          type: "EXTRA",
          amount: 2,
          reason: "Detailed adjustment reason",
        },
      ],
      crewStats: [
        { userId: "crew-1", member: "Crew Member", patrols: 1, hours: 0.5 },
      ],
      flags: [
        {
          id: "flag-1",
          date,
          tutor: "Alex Tutor",
          subject: "Mathematics",
          expected: 2,
          observed: 1,
          state: "PENDING",
        },
      ],
      applications: [
        {
          id: "application-1",
          date,
          name: "Applicant",
          status: "PENDING",
          contact: "application@example.test",
        },
      ],
      signups: [
        {
          id: "signup-1",
          date,
          name: "Student Signup",
          grade: "10",
          status: "PENDING",
          firstChoice: "Mathematics",
          secondChoice: "Physics",
          contact: "signup@example.test",
        },
      ],
      removals: [
        {
          id: "removal-1",
          date,
          tutee: "First Student",
          kind: "REMOVAL",
          state: "PENDING",
        },
      ],
      statusRequests: [
        {
          id: "request-1",
          date,
          tutor: "Alex Tutor",
          kind: "OPT_OUT",
          state: "PENDING",
        },
      ],
    },
  };
});

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("./read-only", () => ({ useReadOnly: () => state.readOnly }));
vi.mock("./branding-provider", () => ({
  useBranding: () => ({ TEAM_TITLE: "Tutoring" }),
}));
vi.mock("./audit-filters", async (importOriginal) => ({
  // The page shares pure filter defaults with the real editor. Only skip the
  // editor UI here; retain its exports so summary/authority checks use real data.
  ...(await importOriginal<typeof AuditFiltersModule>()),
  AuditFilters: () => null,
}));
vi.mock("./attendance-correction", () => ({
  AttendanceCorrection: ({ id }: { id: string }) => {
    state.correction(id);
    return (
      <label>
        Correction
        <input defaultValue={id} />
      </label>
    );
  },
}));
vi.mock("~/lib/csv", () => ({ toCsv: state.csv }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        auditLog: { invalidate: vi.fn() },
        auditLogPage: { invalidate: vi.fn() },
        disciplinaryCards: { invalidate: vi.fn() },
      },
    }),
    program: {
      features: {
        useQuery: () => ({ data: { QUARTER_SYSTEM: state.quarterSystem } }),
      },
    },
    account: {
      me: {
        useQuery: () => ({
          data:
            state.accountRole === null
              ? undefined
              : { role: state.accountRole },
        }),
      },
    },
    admin: {
      auditFilterOptions: {
        useQuery: () => ({
          data: { users: [], operations: [], entities: [] },
          isSuccess: true,
          isFetching: false,
        }),
      },
      auditLogPage: {
        useQuery: () => ({
          data: { entries: state.audit, hasMore: false },
          isSuccess: true,
          isFetching: false,
        }),
      },
      auditLogDetail: {
        _def: () => ({ path: ["admin", "auditLogDetail"] }),
        useQuery: () => ({ data: state.audit[0] }),
      },
      undoAudit: {
        useMutation: () => ({ mutate: state.undo, isPending: false }),
      },
      tutors: {
        useQuery: () => ({
          data: [{ id: "tutor-1", englishName: "Alex Tutor" }],
        }),
      },
      sessions: { useQuery: () => ({ data: state.sessions }) },
      disciplinaryCards: { useQuery: () => ({ data: state.cards }) },
      reviewCard: {
        useMutation: () => ({
          mutate: state.review,
          mutateAsync: state.review,
          isPending: false,
        }),
      },
      periodSummary: {
        useQuery: (input: unknown) => {
          state.summaryInput = input;
          return {
            data: {
              scope: { label: "Current semester" },
              rows: [state.tutor],
              totals: { earned: 3, extras: 2, punishments: 1, total: 4 },
            },
          };
        },
      },
      periods: {
        useQuery: () => ({
          data: state.periodsLoaded ? [{ schoolYear: "2026–2027" }] : undefined,
        }),
      },
      periodReport: {
        useQuery: (input: unknown) => {
          state.reportInput = input;
          return { data: state.report };
        },
      },
    },
  },
}));

let queryClient: QueryClient;
let clockNow = 0;
let nowSpy: { mockRestore: () => void } | undefined;

function finishReviewDelay() {
  clockNow += INTERVENTION_REVIEW_DELAY_MS;
  fireEvent.focus(window);
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      {children}
    </NextIntlClientProvider>
  </QueryClientProvider>
);
beforeEach(() => {
  clockNow = 0;
  nowSpy = vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  sessionStorage.clear();
  state.periodsLoaded = true;
  state.quarterSystem = true;
  vi.clearAllMocks();
  state.review.mockResolvedValue({});
  state.readOnly = false;
  state.accountRole = "HEAD";
  state.sessions[0]!.mergeGroupId = null;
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
  queryClient.clear();
  nowSpy?.mockRestore();
  nowSpy = undefined;
  vi.restoreAllMocks();
});

/** Every row-level entry must stay in the final cell, independent of desktop/mobile CSS. */
function rightmostActions(table: HTMLElement) {
  const row = within(table).getAllByRole("row")[1]!;
  const cells = within(row).getAllByRole("cell");
  const actions = cells.at(-1)!;
  expect(actions.classList.contains("table-actions")).toBe(true);
  for (const cell of cells.slice(0, -1))
    expect(within(cell).queryAllByRole("button")).toHaveLength(0);
  return actions;
}

it("keeps audit payload off the summary and preserves the request link in the last cell", () => {
  render(<AuditPage />, { wrapper });
  const actions = rightmostActions(screen.getByRole("table"));
  expect(screen.queryByText(/Detailed audit payload/)).toBeNull();
  expect(
    within(actions)
      .getByRole("link", { name: messages.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=approval-1");
  expect(within(actions).queryByRole("button", { name: messages.admin.audit.undo })).toBeNull();
  expect(
    within(actions).queryByRole("link", { name: messages.recovery.title }),
  ).toBeNull();
  expect(state.undo).not.toHaveBeenCalled();
  fireEvent.click(
    within(actions).getByRole("button", { name: /^View details:/ }),
  );
  expect(screen.getByRole("dialog").textContent).toContain(
    "Detailed audit payload",
  );
});

it("allows audit detail summaries to viewers without exposing restricted payload or mutations", () => {
  state.readOnly = true;
  render(<AuditPage />, { wrapper });
  const actions = rightmostActions(screen.getByRole("table"));
  expect(within(actions).queryByRole("link")).toBeNull();
  expect(
    within(actions).queryByRole("button", { name: messages.admin.audit.undo }),
  ).toBeNull();
  fireEvent.click(
    within(actions).getByRole("button", { name: /^View details:/ }),
  );
  expect(screen.getByRole("dialog").textContent).not.toContain(
    "Detailed audit payload",
  );
});

it("summarizes attendance with a tutee count and mounts its selected correction only after Edit", () => {
  render(<AttendancePage />, { wrapper });
  const actions = rightmostActions(screen.getByRole("table"));
  expect(screen.queryByText("First Student")).toBeNull();
  expect(state.correction).not.toHaveBeenCalled();
  fireEvent.click(
    within(actions).getByRole("button", { name: /^View details:/ }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText("First Student"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("dialog")).getByText("Second Student"),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.tablePatterns.close }),
  );
  fireEvent.click(
    within(actions).getByRole("button", {
      name: new RegExp(`^${messages.corrections.editAttendance}:`),
    }),
  );
  expect(state.correction).toHaveBeenCalledWith("session-1");
  expect(
    within(screen.getByRole("dialog")).getByRole<HTMLInputElement>("textbox", {
      name: "Correction",
    }).value,
  ).toBe("session-1");
});

it.each(["viewer", "merged-secondary"])(
  "preserves the attendance edit restriction for %s",
  (mode) => {
    state.readOnly = mode === "viewer";
    if (mode === "merged-secondary")
      state.sessions[0]!.mergeGroupId = "primary-session";
    render(<AttendancePage />, { wrapper });
    expect(
      screen.queryByRole("button", {
        name: new RegExp(`^${messages.corrections.editAttendance}:`),
      }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: /^View details:/ })).toBeTruthy();
  },
);

it("moves disciplinary review inputs into the pending row's Edit dialog and preserves versioned decisions", async () => {
  render(<DisciplinePage />, { wrapper });
  const pending = screen.getByRole("table", {
    name: messages.admin.cards.pendingReview,
  });
  const actions = rightmostActions(pending);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByText("Detailed disciplinary reason")).toBeNull();
  fireEvent.click(within(actions).getByRole("button", { name: /^Edit:/ }));
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Reviewed in detail" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: messages.admin.cards.valid }),
  );
  const confirmDialog = screen.getByRole("dialog", {
    name: messages.admin.interventions.confirmCardDecisionTitle,
  });
  finishReviewDelay();
  await act(async () => {
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: messages.admin.cards.valid,
      }),
    );
  });
  expect(state.review).toHaveBeenCalledWith({
    id: "card-1",
    reviewStatus: "VALID",
    reviewNote: "Reviewed in detail",
    expectedUpdatedAt: state.cards[0]!.updatedAt,
  });
});

it("provides discipline details to viewers while keeping review controls hidden", () => {
  state.readOnly = true;
  render(<DisciplinePage />, { wrapper });
  const pending = screen.getByRole("table", {
    name: messages.admin.cards.pendingReview,
  });
  fireEvent.click(
    within(rightmostActions(pending)).getByRole("button", {
      name: /^View details:/,
    }),
  );
  expect(screen.getByRole("dialog").textContent).toContain(
    "Detailed disciplinary reason",
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.admin.cards.valid }),
  ).toBeNull();
});

it("keeps standing logs and card history behind rightmost detail links", () => {
  render(<DisciplinePage />, { wrapper });
  const standing = screen.getByRole("table", {
    name: messages.admin.cards.standingHeading,
  });
  fireEvent.click(
    within(rightmostActions(standing)).getByRole("button", {
      name: /^View details:/,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      "Detailed disciplinary reason",
    ),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.tablePatterns.close }),
  );
  fireEvent.click(
    screen.getByRole("heading", { name: messages.admin.cards.historyHeading }),
  );
  const history = screen.getByRole("table", {
    name: messages.admin.cards.historyHeading,
  });
  const actions = rightmostActions(history);
  expect(history.textContent).not.toContain("Detailed disciplinary reason");
  fireEvent.click(
    within(actions).getByRole("button", { name: /^View details:/ }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText("Recorded review note"),
  ).toBeTruthy();
});

it("keeps service-hour totals brief and opens the full calculation through Details", () => {
  render(<ServiceHoursPage />, { wrapper });
  const table = screen.getByRole("table");
  expect(within(table).getAllByRole("columnheader")).toHaveLength(4);
  const actions = rightmostActions(table);
  expect(
    within(table).queryByText(messages.admin.summary.columns.penalties),
  ).toBeNull();
  fireEvent.click(
    within(actions).getByRole("button", { name: /^View details:/ }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.admin.summary.columns.penalties,
    ),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.admin.summary.columns.total,
      { selector: "dt" },
    ).nextElementSibling?.textContent,
  ).toBe("4");
});

it("adds a final Details link to every history report while retaining detailed print cells", () => {
  render(<HistoryPage />, { wrapper });
  fireEvent.change(
    screen.getByRole("combobox", { name: messages.admin.reports.depth }),
    { target: { value: "full" } },
  );
  const tables = screen.getAllByRole("table");
  expect(tables).toHaveLength(12);
  for (const table of tables) {
    const actions = rightmostActions(table);
    expect(
      within(actions).getByRole("button", { name: /^View details:/ }).className,
    ).toContain("table-action-link");
  }
  const adjustments = screen.getByRole("table", {
    name: messages.admin.reports.sections.adjustments,
  });
  const reasonCell = within(adjustments)
    .getByText("Detailed adjustment reason")
    .closest("td");
  expect(reasonCell?.className).toContain("print-only");
  fireEvent.click(
    within(rightmostActions(adjustments)).getByRole("button", {
      name: /^View details:/,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText("Detailed adjustment reason"),
  ).toBeTruthy();
});

it.each(["HEAD", "ADMIN"])("keeps full signup contact and subject columns in %s CSV exports after compacting screen tables", (role) => {
  state.accountRole = role;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:report"),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  render(<HistoryPage />, { wrapper });
  fireEvent.change(
    screen.getByRole("combobox", { name: messages.admin.reports.depth }),
    { target: { value: "full" } },
  );
  const section = screen
    .getByRole("table", { name: messages.admin.reports.sections.signups })
    .closest("section")!;
  fireEvent.click(
    within(section).getByRole("button", { name: messages.admin.reports.csv }),
  );
  expect(state.csv).toHaveBeenCalledWith(
    expect.arrayContaining([
      expect.arrayContaining([
        "Student Signup",
        "Mathematics",
        "Physics",
        "signup@example.test",
      ]),
    ]),
  );
});

it.each(["COORDINATOR", "VIEWER", null])(
  "keeps report detail access without exposing Admin/Head CSV exports for role %s",
  (role) => {
    // A missing account response must not briefly expose privileged exports.
    state.accountRole = role;
    render(<HistoryPage />, { wrapper });
    fireEvent.change(
      screen.getByRole("combobox", { name: messages.admin.reports.depth }),
      { target: { value: "full" } },
    );
    expect(screen.getAllByRole("table")).toHaveLength(12);
    expect(
      screen.queryByRole("button", { name: messages.admin.reports.csv }),
    ).toBeNull();
    const adjustments = screen.getByRole("table", {
      name: messages.admin.reports.sections.adjustments,
    });
    fireEvent.click(
      within(rightmostActions(adjustments)).getByRole("button", {
        name: /^View details:/,
      }),
    );
    expect(
      within(screen.getByRole("dialog")).getByText(
        "Detailed adjustment reason",
      ),
    ).toBeTruthy();
    expect(state.csv).not.toHaveBeenCalled();
  },
);

it.each(["en", "zh"] as const)(
  "localizes attendance in both viewer summary and expanded detail (%s)",
  (locale) => {
    state.readOnly = true;
    const copy = locale === "en" ? messages : zh;
    render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider
          locale={locale}
          messages={copy}
          timeZone="Asia/Shanghai"
        >
          <AttendancePage />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("table").textContent).toContain(
      copy.tutor.attendance.tutorStatusOpt.PRESENT,
    );
    expect(screen.getByRole("table").textContent).not.toContain("PRESENT");
    fireEvent.click(
      screen.getByRole("button", {
        name: new RegExp(`^${copy.tablePatterns.details}:`),
      }),
    );
    expect(screen.getByRole("dialog").textContent).toContain(
      copy.tutor.attendance.tutorStatusOpt.PRESENT,
    );
    const entries = within(screen.getByRole("dialog")).getAllByRole("listitem");
    expect(entries).toHaveLength(2);
    expect(entries[0]!.textContent).toContain("First Student");
    expect(entries[0]!.textContent).toContain(
      copy.tutor.attendance.tuteeStatusOpt.PRESENT,
    );
    expect(entries[1]!.textContent).toContain("Second Student");
    expect(entries[1]!.textContent).toContain(
      copy.tutor.attendance.tuteeStatusOpt.EXCUSED_ABSENT,
    );
    expect(entries[1]!.textContent).toContain(
      "School appointment; notified in advance.",
    );
    expect(screen.getByRole("dialog").textContent).toContain("08:00–09:00");
    expect(screen.getByRole("dialog").textContent).not.toContain("PRESENT");
    expect(screen.getByRole("dialog").textContent).not.toContain("EXCUSED_ABSENT");
    expect(state.correction).not.toHaveBeenCalled();
  },
);

it("restores service-hour month criteria across navigation and keeps clear-month active-period semantics", () => {
  const show = () => (
    <SessionViewProvider
      identity="head"
      pathname="/admin/service-hours"
      verified
    >
      <ServiceHoursPage />
    </SessionViewProvider>
  );
  const view = render(show(), { wrapper });
  fireEvent.change(
    screen.getByLabelText(messages.admin.summary.monthLabel, {
      selector: "input",
    }),
    {
      target: { value: "2026-08" },
    },
  );
  expect(state.summaryInput).toEqual({ month: "2026-08" });
  view.unmount();
  render(show(), { wrapper });
  expect(
    screen.getByLabelText<HTMLInputElement>(messages.admin.summary.monthLabel, {
      selector: "input",
    }).value,
  ).toBe("2026-08");
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.summary.clearMonth }),
  );
  expect(state.summaryInput).toBeUndefined();
  expect(
    sessionStorage.getItem(
      viewStateKey(
        "head",
        "/admin/service-hours",
        "service-hours-month-v1",
        "",
      ),
    ),
  ).toBe('""');
});
it("holds report criteria during catalog loading, then normalizes removed years/quarters and viewer masking", () => {
  const key = viewStateKey(
    "viewer",
    "/admin/history",
    "report-controls-v1",
    "observer",
  );
  const saved = {
    schoolYear: "old-year",
    scope: "Q2",
    depth: "full",
    maskPii: false,
  };
  writeViewState(sessionStorage, key, saved);
  state.periodsLoaded = false;
  state.quarterSystem = false;
  state.readOnly = true;
  const show = () => (
    <SessionViewProvider identity="viewer" pathname="/admin/history" verified>
      <HistoryPage />
    </SessionViewProvider>
  );
  const view = render(show(), { wrapper });
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(saved);
  state.periodsLoaded = true;
  view.rerender(show());
  expect(state.reportInput).toEqual({
    schoolYear: "2026–2027",
    depth: "full",
    maskPii: true,
  });
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({
    schoolYear: "",
    scope: "year",
    depth: "full",
    maskPii: true,
  });
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: messages.admin.reports.maskPii,
    }).disabled,
  ).toBe(true);
  expect(state.review).not.toHaveBeenCalled();
  expect(state.undo).not.toHaveBeenCalled();
});
