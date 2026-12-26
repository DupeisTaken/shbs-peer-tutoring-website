// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { parse } from "postcss";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted((): {
  role: "ADMIN" | "VIEWER";
  summaryError: boolean;
  tuteesError: boolean;
  meError: boolean;
  featuresLoading: boolean;
  featuresError: boolean;
  disabledFeatureError: boolean;
  pendingRequests: number;
  studentReviews: number;
  unverifiedRequests: number;
  sharedPendingSignups: number;
  applicationStatus: string;
  invalidBacklog: boolean;
  unverifiedLegacyBacklog: boolean;
  intakeRows: {
    id: string;
    name: string;
    submittedAt: string;
    subjects: string[];
  }[];
  pendingTutees: {
    id: string;
    englishName: string;
    status: string;
    isInvalid: boolean;
    email: string;
    createdAt: Date;
    user: { email: string; emailVerifiedAt: Date | null; username: string } | null;
    owner: null;
    firstChoice: { name: string } | null;
  }[];
  crewEnabled: boolean;
  crewApps: { id: string; name: string; createdAt: string; gradeLevel: number | null }[];
  crewReqs: { id: string; member: string; kind: string; approvable: boolean; eligibleAt: string | null }[];
  denied: boolean;
  summaryRefetch: ReturnType<typeof vi.fn>;
  tuteesRefetch: ReturnType<typeof vi.fn>;
  meRefetch: ReturnType<typeof vi.fn>;
  featuresRefetch: ReturnType<typeof vi.fn>;
  sessionFlags: {
    id: string;
    date: string;
    tutor: string;
    subject: string;
    expected: number;
    observed: number;
    decisionNote: string | null;
  }[];
  sessionFlagsError: boolean;
  sessions: {
    id: string;
    date: string;
    tutor: { englishName: string };
    pairing: { subject: string };
    tutorStatus: string;
    shCount: number;
  }[];
} => ({
  role: "ADMIN",
  summaryError: false,
  tuteesError: false,
  meError: false,
  featuresLoading: false,
  featuresError: false,
  disabledFeatureError: false,
  pendingRequests: 0,
  studentReviews: 0,
  unverifiedRequests: 0,
  sharedPendingSignups: 0,
  applicationStatus: "",
  invalidBacklog: false,
  unverifiedLegacyBacklog: false,
  intakeRows: [],
  pendingTutees: [],
  crewEnabled: false,
  crewApps: [],
  crewReqs: [],
  denied: false,
  summaryRefetch: vi.fn(),
  tuteesRefetch: vi.fn(),
  meRefetch: vi.fn(),
  featuresRefetch: vi.fn(),
  sessionFlags: [],
  sessionFlagsError: false,
  sessions: [],
}));

vi.mock("next-intl", () => ({
  useTimeZone: () => "Asia/Shanghai",
  useFormatter: () => ({
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Shanghai",
        ...options,
      }).format(date),
  }),
  useTranslations:
    () => (key: string, values?: Record<string, string | number>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    account: {
      me: {
        useQuery: () =>
          state.meError
            ? {
                data: undefined,
                isLoading: false,
                error: new Error("account"),
                refetch: state.meRefetch,
              }
            : {
                data: { role: state.role },
                isLoading: false,
                error: null,
                refetch: state.meRefetch,
              },
      },
    },
    admin: {
      pendingSignupCount: {
        useQuery: (_input?: unknown, options?: { enabled?: boolean }) =>
          options?.enabled === false
            ? { data: undefined, isLoading: false, error: null, refetch: vi.fn() }
            : {
                data: { count: state.sharedPendingSignups },
                isLoading: false,
                error: null,
                refetch: vi.fn(),
              },
      },
      activitySummary: {
        useQuery: (_input?: unknown, options?: { enabled?: boolean }) =>
          options?.enabled === false
            ? {
                data: undefined,
                isLoading: false,
                error: null,
                refetch: state.summaryRefetch,
              }
            : state.summaryError || state.denied
              ? {
                  data: undefined,
                  isLoading: false,
                  error: Object.assign(new Error("summary"), {
                    data: state.denied ? { code: "FORBIDDEN" } : undefined,
                  }),
                  refetch: state.summaryRefetch,
                }
              : {
                  data: {
                    linkedTuteeIds: [],
                    intakeRows: state.intakeRows,
                    unverified: state.unverifiedRequests,
                    matching: state.pendingRequests,
                    studentReviews: state.studentReviews,
                    studentAppeals: 0,
                    accountAppeals: 0,
                    translationDrafts: 0,
                    approvalRequests: 0,
                  },
                  isLoading: false,
                  error: null,
                  refetch: state.summaryRefetch,
                },
      },
      tutees: {
        useQuery: () =>
          state.tuteesError
            ? {
                data: undefined,
                isLoading: false,
                error: new Error("tutees"),
                refetch: state.tuteesRefetch,
              }
            : {
                data: state.invalidBacklog
                  ? [{ id: "invalid-tutee", status: "PENDING", isInvalid: true }]
                  : state.unverifiedLegacyBacklog
                    ? [
                        {
                          id: "unverified-legacy-tutee",
                          englishName: "Unverified Legacy",
                          status: "PENDING",
                          isInvalid: false,
                          email: "unverified-legacy@example.test",
                          createdAt: new Date("2026-10-01T00:00:00Z"),
                          user: {
                            email: "unverified-legacy@example.test",
                            emailVerifiedAt: null,
                            username: "unverifiedlegacy",
                          },
                          owner: null,
                        },
                      ]
                    : state.pendingTutees,
                isLoading: false,
                error: null,
                refetch: state.tuteesRefetch,
              },
      },
      tutorApplications: {
        useQuery: () => ({
          data: state.invalidBacklog
            ? [{ id: "invalid-app", status: "INTERVIEW", isInvalid: true }]
            : state.applicationStatus
              ? [
                  {
                    id: "application",
                    name: "Synthetic applicant",
                    status: state.applicationStatus,
                    votes: [],
                    interviewers: [],
                  },
                ]
              : [],
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      disciplinaryCards: {
        useQuery: () => ({
          data: [],
          isLoading: false,
          error: state.disabledFeatureError
            ? new Error("disabled discipline")
            : null,
          refetch: vi.fn(),
        }),
      },
      sessions: {
        useQuery: () => ({
          data: state.sessions,
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      tutorRequests: {
        useQuery: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() }),
      },
      tuteeRemovalRequests: {
        useQuery: () => ({
          data: { pendingOptOuts: [] },
          isLoading: false,
          error: null,
          refetch: vi.fn(),
        }),
      },
      sessionFlags: {
        useQuery: () => ({
          data: state.sessionFlags,
          isLoading: false,
          error: state.sessionFlagsError ? new Error("flags failed") : null,
          refetch: vi.fn(),
        }),
      },
      crewApplications: {
        useQuery: () => ({
          data: state.crewApps,
          isLoading: false,
          error: state.disabledFeatureError ? new Error("disabled crew") : null,
          refetch: vi.fn(),
        }),
      },
      crewRequests: {
        useQuery: () => ({
          data: state.crewReqs,
          isLoading: false,
          error: state.disabledFeatureError ? new Error("disabled crew") : null,
          refetch: vi.fn(),
        }),
      },
    },
    program: {
      features: {
        useQuery: () => {
          if (state.featuresLoading)
            return {
              data: undefined,
              isLoading: true,
              error: null,
              refetch: state.featuresRefetch,
            };
          if (state.featuresError)
            return {
              data: undefined,
              isLoading: false,
              error: new Error("features"),
              refetch: state.featuresRefetch,
            };
          return {
            data: { DISCIPLINE: false, CREW: state.crewEnabled },
            isLoading: false,
            error: null,
            refetch: state.featuresRefetch,
          };
        },
      },
    },
  },
}));

import ActivityPage from "./page";

afterEach(() => {
  cleanup();
  state.role = "ADMIN";
  state.summaryError = false;
  state.tuteesError = false;
  state.meError = false;
  state.featuresLoading = false;
  state.featuresError = false;
  state.disabledFeatureError = false;
  state.pendingRequests = 0;
  state.studentReviews = 0;
  state.unverifiedRequests = 0;
  state.sharedPendingSignups = 0;
  state.applicationStatus = "";
  state.invalidBacklog = false;
  state.unverifiedLegacyBacklog = false;
  state.intakeRows = [];
  state.pendingTutees = [];
  state.crewEnabled = false;
  state.crewApps = [];
  state.crewReqs = [];
  state.denied = false;
  state.summaryRefetch.mockClear();
  state.tuteesRefetch.mockClear();
  state.meRefetch.mockClear();
  state.featuresRefetch.mockClear();
  state.sessionFlags = [];
  state.sessionFlagsError = false;
  state.sessions = [];
});

it.each(["PENDING", "INTERVIEW"])(
  "translates the %s application summary without rendering a raw enum",
  (status) => {
    state.applicationStatus = status;
    render(<ActivityPage />);
    expect(
      screen.getByText(`admin.applications.status.${status}`),
    ).toBeTruthy();
    expect(screen.queryByText(status.toLowerCase())).toBeNull();
  },
);

it("does not claim all clear when the activity summary fails", () => {
  state.summaryError = true;
  render(<ActivityPage />);

  expect(screen.getByRole("alert").textContent).toContain(
    "admin.activity.hero.incompleteData",
  );
  expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();
  expect(screen.getByText("—")).toBeTruthy();
});

it.each([
  ["loading", true, false],
  ["error", false, true],
] as const)(
  "does not claim all clear while feature configuration is %s",
  (_stateName, featuresLoading, featuresError) => {
    state.featuresLoading = featuresLoading;
    state.featuresError = featuresError;
    render(<ActivityPage />);

    expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();
    if (featuresError) {
      expect(screen.getByRole("alert").textContent).toContain(
        "admin.activity.hero.incompleteData",
      );
    } else {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("—")).toBeTruthy();
    }
  },
);

it("shows all clear for successful empty data even when disabled queues error", () => {
  state.disabledFeatureError = true;
  render(<ActivityPage />);

  expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy();
  expect(screen.getByText("0", { selector: "p" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("excludes invalid tutor and legacy tutee entries from actionable backlog counts", () => {
  state.invalidBacklog = true;
  render(<ActivityPage />);
  expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy();
  expect(screen.getByText("0", { selector: "p" })).toBeTruthy();
});

it("hides unverified signups from Activity hero triage and Tutee Signups panel", () => {
  state.unverifiedRequests = 6;
  state.unverifiedLegacyBacklog = true;
  render(<ActivityPage />);

  expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy();
  expect(screen.getByText("0", { selector: "p" })).toBeTruthy();
  expect(
    screen.queryByText("admin.activity.counters.unverifiedSignups"),
  ).toBeNull();
  expect(screen.queryByText("Unverified Legacy")).toBeNull();
});

it("bounds the populated mobile hero grid without changing desktop columns or queue links", async () => {
  state.pendingRequests = 30;
  render(<ActivityPage />);
  const hero = screen
    .getByText("admin.activity.hero.title")
    .closest("section")!;
  expect(within(hero).getByText("30", { selector: "p" })).toBeTruthy();
  expect(
    within(hero)
      .getByText("admin.activity.counters.unmatchedSignups")
      .closest("a")
      ?.getAttribute("href"),
  ).toBe("/admin/requests");

  // Compile classes from the rendered populated card. A zero-minimum track
  // allows the existing chart to fit; clipping the card would conceal the bug.
  // Real EN/ZH 390px/200% geometry remains a separate browser check.
  const require = createRequire(import.meta.url);
  const theme = readFileSync(require.resolve("tailwindcss/theme.css"), "utf8");
  const compiler = await getCachedTailwindCompiler(`${theme}\n@tailwind utilities;`);
  const output = parse(compiler.build([...hero.classList]));
  const columns: Record<string, string> = {};
  output.walkRules((rule) => {
    rule.walkDecls("grid-template-columns", (declaration) => {
      columns[rule.selector] = declaration.value;
    });
  });
  expect(columns[".grid-cols-1"]).toBe("repeat(1, minmax(0, 1fr))");
  expect(columns[".lg\\:grid-cols-5"]).toBe("repeat(5, minmax(0, 1fr))");
  const desktopMedia: string[] = [];
  output.walkRules(".lg\\:grid-cols-5", (rule) => {
    rule.walkAtRules("media", (media) => {
      desktopMedia.push(media.params);
    });
  });
  expect(desktopMedia).toContain("(width >= 64rem)");
  expect(hero.className).not.toMatch(/\boverflow-(hidden|clip)\b/);
});

it("uses the shared pendingSignupCount for read-only observers", () => {
  state.role = "VIEWER";
  state.sharedPendingSignups = 14;
  render(<ActivityPage />);
  const hero = screen
    .getByText("admin.activity.hero.title")
    .closest("section")!;
  expect(within(hero).getByText("14", { selector: "p" })).toBeTruthy();
  expect(
    within(hero)
      .getByText("admin.activity.counters.pendingSignups")
      .closest("a")
      ?.getAttribute("href"),
  ).toBe("/admin/requests");
  expect(
    within(hero).getByText("admin.activity.hero.urgency.inbound"),
  ).toBeTruthy();
});

it("offers an accessible Retry button on partial operational queue failures and refetches only failed queries (#1118)", () => {
  state.summaryError = true;
  state.tuteesError = true;
  render(<ActivityPage />);

  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("admin.activity.hero.incompleteData");
  const retry = screen.getByRole("button", { name: /^managementRecovery\.retry/ });
  fireEvent.click(retry);

  expect(state.summaryRefetch).toHaveBeenCalledOnce();
  expect(state.tuteesRefetch).toHaveBeenCalledOnce();
  expect(state.meRefetch).not.toHaveBeenCalled();
  expect(state.featuresRefetch).not.toHaveBeenCalled();
});

it("shows submission-warning session flags when CREW is disabled without rendering -1 counts, and blocks all-clear on sessionFlags errors (#1030)", () => {
  state.sessionFlags = [
    {
      id: "warn-1",
      date: "2026-10-12T00:00:00.000Z",
      tutor: "Alice Tutor",
      subject: "Math",
      expected: -1,
      observed: -1,
      decisionNote: "Attendance review warnings: overlaps Physics",
    },
    {
      id: "warn-2",
      date: "2026-10-13T00:00:00.000Z",
      tutor: "Bob Tutor",
      subject: "Chemistry",
      expected: -1,
      observed: -1,
      decisionNote: null,
    },
  ];
  const { rerender } = render(<ActivityPage />);
  const hero = screen
    .getByText("admin.activity.hero.title")
    .closest("section")!;
  expect(within(hero).getByText("2", { selector: "p" })).toBeTruthy();
  expect(
    within(hero)
      .getByText("admin.activity.counters.sessionFlags")
      .closest("a")
      ?.getAttribute("href"),
  ).toBe("/admin/session-flags");

  expect(
    screen.getByText("Attendance review warnings: overlaps Physics"),
  ).toBeTruthy();
  expect(
    screen.getByText("admin.sessionFlags.submissionWarningFallback"),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain("-1");
  expect(
    screen.queryByText("admin.activity.panels.crewApplications.title"),
  ).toBeNull();
  expect(
    screen.queryByText("admin.activity.panels.crewRequests.title"),
  ).toBeNull();

  // Failing sessionFlags query must block all-clear even when CREW is false.
  state.sessionFlags = [];
  state.sessionFlagsError = true;
  rerender(<ActivityPage />);
  expect(screen.getByRole("alert").textContent).toContain(
    "admin.activity.hero.incompleteData",
  );
  expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();
});

it("preserves fractional quarter-hour credits in recent attendance surveys (#1059)", () => {
  state.sessions = [
    {
      id: "sess-q1",
      date: "2026-10-12T00:00:00.000Z",
      tutor: { englishName: "Alice Tutor" },
      pairing: { subject: "Math" },
      tutorStatus: "PRESENT",
      shCount: 0.25,
    },
    {
      id: "sess-q2",
      date: "2026-10-13T00:00:00.000Z",
      tutor: { englishName: "Bob Tutor" },
      pairing: { subject: "Physics" },
      tutorStatus: "PRESENT",
      shCount: 2.25,
    },
  ];
  render(<ActivityPage />);
  expect(
    screen.getByText('admin.activity.panels.surveys.hours:{"hours":"0.25"}'),
  ).toBeTruthy();
  expect(
    screen.getByText('admin.activity.panels.surveys.hours:{"hours":"2.25"}'),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain('"0.3"');
  expect(document.body.textContent).not.toContain('"2.3"');
});

it("links signup reviews to ?view=reviews, deep-links supported waiting rows, and renders Retry on denial", () => {
  state.studentReviews = 2;
  state.intakeRows = [
    {
      id: "survey_1",
      name: "Survey Student",
      submittedAt: "2026-10-12T00:00:00.000Z",
      subjects: ["Math"],
    },
  ];
  state.pendingTutees = [
    {
      id: "signup_2",
      englishName: "Legacy Student",
      status: "PENDING",
      isInvalid: false,
      email: "legacy@example.test",
      createdAt: new Date("2026-10-11T00:00:00.000Z"),
      user: {
        email: "legacy@example.test",
        emailVerifiedAt: new Date("2026-10-11T00:05:00.000Z"),
        username: "legacystudent",
      },
      owner: null,
      firstChoice: { name: "Physics" },
    },
  ];
  state.applicationStatus = "PENDING";
  state.crewEnabled = true;
  state.crewApps = [
    { id: "capp_1", name: "Crew Applicant", createdAt: "2026-10-10T00:00:00.000Z", gradeLevel: 11 },
  ];
  state.crewReqs = [
    { id: "creq_1", member: "Crew Member", kind: "OPT_OUT", approvable: true, eligibleAt: null },
  ];
  const { rerender } = render(<ActivityPage />);

  expect(
    screen
      .getByText("admin.activity.counters.signupReviews")
      .closest("a")
      ?.getAttribute("href"),
  ).toBe("/admin/requests?view=reviews");
  expect(
    screen.getByText("Survey Student").closest("a")?.getAttribute("href"),
  ).toBe("/admin/requests#request-survey-survey_1");
  expect(
    screen.getByText("Legacy Student").closest("a")?.getAttribute("href"),
  ).toBe("/admin/requests#request-signup-signup_2");
  expect(
    screen.getByText("Synthetic applicant").closest("a")?.getAttribute("href"),
  ).toBe("/admin/applications#application-application");
  expect(
    screen.getByText("Crew Applicant").closest("a")?.getAttribute("href"),
  ).toBe("/admin/crew-review#application-capp_1");
  expect(
    screen.getByText("Crew Member").closest("a")?.getAttribute("href"),
  ).toBe("/admin/crew-review#request-creq_1");

  state.denied = true;
  rerender(<ActivityPage />);
  const retry = screen.getByRole("button", { name: /^managementRecovery\.retry/ });
  fireEvent.click(retry);
  expect(state.summaryRefetch).toHaveBeenCalledOnce();
});
