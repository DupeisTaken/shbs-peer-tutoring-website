// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { useEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { parse } from "postcss";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import { createQueryClient } from "~/trpc/query-client";
import { afterEach, expect, it, vi } from "vitest";

const ACTIVITY_FEED_QUERY_KEY = [["admin", "activityFeed"], { type: "query" }] as const;

type ActivityFeedData = {
  elevated: boolean;
  features: { DISCIPLINE: boolean; CREW: boolean };
  pendingSignupCount: number;
  summary: {
    matching: number;
    studentReviews: number;
    studentAppeals: number;
    accountAppeals: number;
    translationDrafts: number;
    approvalRequests: number | null;
    intakeRows: {
      id: string;
      name: string;
      username?: string | null;
      submittedAt: string;
      priorityAt: string;
      stage: "MATCHING";
      subjects: string[];
    }[];
  } | null;
  pendingTutees: {
    id: string;
    englishName: string;
    createdAt: string;
    firstChoice: { name: string } | null;
    ownerUsername: string | null;
  }[];
  openApps: {
    id: string;
    name: string;
    status: string;
    interviewerCount: number;
    voteCount: number;
  }[];
  openRequests: {
    id: string;
    kind: string;
    eligibleAt: string | null;
    approvable: boolean;
    tutor: { englishName: string };
  }[];
  openTuteeRequests: {
    id: string;
    eligibleAt: string | null;
    tutee: { englishName: string };
    tutorName: string | null;
  }[];
  openFlags: {
    id: string;
    date: string;
    tutor: string;
    subject: string;
    expected: number;
    observed: number;
    decisionNote: string | null;
  }[];
  openCrewApps: {
    id: string;
    name: string;
    gradeLevel: number | null;
    createdAt: string;
  }[];
  openCrewReqs: {
    id: string;
    kind: string;
    member: string;
    canonicalName: string | null;
    username: string | null;
    eligibleAt: string | null;
    approvable: boolean;
  }[];
  pendingCards: {
    id: string;
    color: "YELLOW" | "RED";
    source: string;
    reason: string | null;
    tutee: { englishName: string };
    issuedByTutor: { englishName: string } | null;
  }[];
  recentSessions: {
    id: string;
    date: string;
    tutor: { englishName: string };
    pairing: { subject: string };
    tutorStatus: string;
    shCount: number;
  }[];
};

const state = vi.hoisted((): {
  role: "ADMIN" | "VIEWER";
  features: { DISCIPLINE: boolean; CREW: boolean };
  loading: boolean;
  error: unknown;
  pendingRequests: number;
  studentReviews: number;
  sharedPendingSignups: number;
  pendingTutees: ActivityFeedData["pendingTutees"];
  intakeRows: NonNullable<ActivityFeedData["summary"]>["intakeRows"];
  openCrewApps: ActivityFeedData["openCrewApps"];
  openCrewReqs: ActivityFeedData["openCrewReqs"];
  applicationStatus: string;
  feedRefetch: ReturnType<typeof vi.fn>;
  lastQueryOptions: Record<string, unknown> | undefined;
  liveQueryFn: (() => Promise<ActivityFeedData>) | null;
  liveRefetch: (() => Promise<unknown>) | null;
  useQueryOverride: (() => unknown) | null;
  sessionFlags: ActivityFeedData["openFlags"];
  sessions: ActivityFeedData["recentSessions"];
} => ({
  role: "ADMIN",
  features: { DISCIPLINE: false, CREW: false },
  loading: false,
  error: null,
  pendingRequests: 0,
  studentReviews: 0,
  sharedPendingSignups: 0,
  pendingTutees: [],
  intakeRows: [],
  openCrewApps: [],
  openCrewReqs: [],
  applicationStatus: "",
  feedRefetch: vi.fn(),
  lastQueryOptions: undefined,
  liveQueryFn: null,
  liveRefetch: null,
  useQueryOverride: null,
  sessionFlags: [],
  sessions: [],
}));

function useLiveActivityFeedQuery() {
  const result = useQuery<
    ActivityFeedData,
    Error & { data?: { code?: string } }
  >({
    queryKey: ACTIVITY_FEED_QUERY_KEY,
    queryFn: () => state.liveQueryFn!(),
    retry: false,
  });
  useEffect(() => {
    state.liveRefetch = result.refetch;
  }, [result.refetch]);
  return result;
}

function buildFixtureFeedData(): ActivityFeedData {
  const isElevated = state.role !== "VIEWER";
  return {
    elevated: isElevated,
    features: { ...state.features },
    pendingSignupCount: state.sharedPendingSignups,
    summary: isElevated
      ? {
          matching: state.pendingRequests,
          studentReviews: state.studentReviews,
          studentAppeals: 0,
          accountAppeals: 0,
          translationDrafts: 0,
          approvalRequests: 0,
          intakeRows: state.intakeRows,
        }
      : null,
    pendingTutees: state.pendingTutees,
    openApps: state.applicationStatus
      ? [
          {
            id: "application",
            name: "Synthetic applicant",
            status: state.applicationStatus,
            interviewerCount: 0,
            voteCount: 0,
          },
        ]
      : [],
    openRequests: [],
    openTuteeRequests: [],
    openFlags: state.sessionFlags,
    openCrewApps: state.openCrewApps,
    openCrewReqs: state.openCrewReqs,
    pendingCards: [],
    recentSessions: state.sessions,
  };
}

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
    admin: {
      activityFeed: {
        useQuery: (
          _input?: unknown,
          options?: Record<string, unknown>,
        ) => {
          state.lastQueryOptions = options;
          if (state.useQueryOverride) {
            return state.useQueryOverride();
          }
          if (state.loading) {
            return {
              data: undefined,
              status: "pending",
              isSuccess: false,
              isLoading: true,
              isFetching: true,
              error: null,
              refetch: state.feedRefetch,
            };
          }
          if (state.error) {
            return {
              data: undefined,
              status: "error",
              isSuccess: false,
              isLoading: false,
              isFetching: false,
              error: state.error,
              refetch: state.feedRefetch,
            };
          }
          return {
            data: buildFixtureFeedData(),
            status: "success",
            isSuccess: true,
            isLoading: false,
            isFetching: false,
            error: null,
            refetch: state.feedRefetch,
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
  state.features = { DISCIPLINE: false, CREW: false };
  state.loading = false;
  state.error = null;
  state.pendingRequests = 0;
  state.studentReviews = 0;
  state.sharedPendingSignups = 0;
  state.pendingTutees = [];
  state.intakeRows = [];
  state.openCrewApps = [];
  state.openCrewReqs = [];
  state.applicationStatus = "";
  state.feedRefetch.mockClear();
  state.lastQueryOptions = undefined;
  state.liveQueryFn = null;
  state.liveRefetch = null;
  state.useQueryOverride = null;
  state.sessionFlags = [];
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

it("always refetches activityFeed on mount so navigating back reflects sibling page mutations", () => {
  render(<ActivityPage />);
  expect(state.lastQueryOptions).toMatchObject({ refetchOnMount: "always" });
});

it("does not claim all clear when the activity feed fails", () => {
  state.error = new Error("activity-feed-failed");
  render(<ActivityPage />);

  expect(screen.getByRole("alert").textContent).toContain(
    "admin.activity.hero.incompleteData",
  );
  expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();
  expect(screen.getByText("—")).toBeTruthy();
});

it.each([
  ["loading", true, null],
  ["error", false, new Error("activity-feed-failed")],
] as const)(
  "does not claim all clear while activityFeed is %s",
  (_stateName, loading, error) => {
    state.loading = loading;
    state.error = error;
    render(<ActivityPage />);

    expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();
    if (error) {
      expect(screen.getByRole("alert").textContent).toContain(
        "admin.activity.hero.incompleteData",
      );
    } else {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByText("—")).toBeTruthy();
    }
  },
);

it("hides CREW and DISCIPLINE panels when features are disabled and renders them when enabled", () => {
  state.features = { DISCIPLINE: false, CREW: false };
  const rendered = render(<ActivityPage />);

  expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy();
  expect(screen.getByText("0", { selector: "p" })).toBeTruthy();
  expect(
    screen.queryByText("admin.activity.panels.crewApplications.title"),
  ).toBeNull();
  expect(
    screen.queryByText("admin.activity.panels.cards.title"),
  ).toBeNull();

  state.features = { DISCIPLINE: true, CREW: true };
  rendered.rerender(<ActivityPage />);
  expect(
    screen.getByText("admin.activity.panels.crewApplications.title"),
  ).toBeTruthy();
  expect(
    screen.getByText("admin.activity.panels.crewRequests.title"),
  ).toBeTruthy();
  expect(
    screen.getByText("admin.activity.panels.cards.title"),
  ).toBeTruthy();
});

it("renders observer pendingTutees alongside shared pendingSignupCount without exposing elevated intake rows", () => {
  state.role = "VIEWER";
  state.sharedPendingSignups = 1;
  state.pendingTutees = [
    {
      id: "tutee-1",
      englishName: "Observer Visible Tutee",
      createdAt: "2026-10-12T08:00:00.000Z",
      firstChoice: { name: "Physics" },
      ownerUsername: "obs-student",
    },
  ];
  render(<ActivityPage />);

  expect(screen.getByText("Observer Visible Tutee")).toBeTruthy();
  expect(screen.getByText("Physics")).toBeTruthy();
  expect(
    screen.queryByText("admin.activity.counters.unmatchedSignups"),
  ).toBeNull();
});

it("latches authoritative activityFeed denial across cached success and transport failures until a genuine fresh success", async () => {
  const client = createQueryClient();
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

  const remote = vi.fn<() => Promise<ActivityFeedData>>();
  state.liveQueryFn = remote;
  state.useQueryOverride = useLiveActivityFeedQuery;

  // 1. Initial authorized load.
  remote.mockResolvedValueOnce(buildFixtureFeedData());
  render(
    <QueryClientProvider client={client}>
      <ActivityPage />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy(),
  );

  // 2. Authoritative FORBIDDEN denial latches the denied panel.
  remote.mockRejectedValueOnce(
    Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } }),
  );
  await act(async () => {
    await state.liveRefetch?.();
  });
  await waitFor(() =>
    expect(
      screen.getByText(
        'managementRecovery.denied:{"section":"admin.activity.title"}',
      ),
    ).toBeTruthy(),
  );

  // 3. Injecting cached success data without a fresh network receipt must NOT
  // release the authoritative denial latch.
  await act(async () => {
    client.setQueryData(ACTIVITY_FEED_QUERY_KEY, buildFixtureFeedData());
  });
  expect(
    screen.getByText(
      'managementRecovery.denied:{"section":"admin.activity.title"}',
    ),
  ).toBeTruthy();
  expect(screen.queryByText("admin.activity.hero.allClear")).toBeNull();

  // 4. Subsequent transport failure keeps denial latched.
  remote.mockRejectedValueOnce(
    Object.assign(new Error("Offline"), {
      data: { code: "INTERNAL_SERVER_ERROR" },
    }),
  );
  await act(async () => {
    await state.liveRefetch?.();
  });
  expect(
    screen.getByText(
      'managementRecovery.denied:{"section":"admin.activity.title"}',
    ),
  ).toBeTruthy();

  // 5. A genuinely fresh authorized fetch recovers and renders Activity.
  remote.mockResolvedValueOnce(buildFixtureFeedData());
  await act(async () => {
    await state.liveRefetch?.();
  });
  await waitFor(() =>
    expect(screen.getByText("admin.activity.hero.allClear")).toBeTruthy(),
  );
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

it("offers an accessible Retry button on activityFeed failure and refetches the consolidated feed (#1118)", () => {
  state.error = new Error("activity-feed-failed");
  render(<ActivityPage />);

  const alert = screen.getByRole("alert");
  expect(alert.textContent).toContain("admin.activity.hero.incompleteData");
  const retry = screen.getByRole("button", { name: /^managementRecovery\.retry/ });
  fireEvent.click(retry);

  expect(state.feedRefetch).toHaveBeenCalledOnce();
});

it("shows submission-warning session flags when CREW is disabled without rendering -1 counts, and blocks all-clear on activityFeed errors (#1030)", () => {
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

  // Failing activityFeed query must block all-clear even when CREW is false.
  state.sessionFlags = [];
  state.error = new Error("activity-feed-failed");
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
      priorityAt: "2026-10-12T00:00:00.000Z",
      stage: "MATCHING",
      subjects: ["Math"],
    },
  ];
  state.pendingTutees = [
    {
      id: "signup_2",
      englishName: "Legacy Student",
      createdAt: "2026-10-11T00:00:00.000Z",
      ownerUsername: "legacystudent",
      firstChoice: { name: "Physics" },
    },
  ];
  state.applicationStatus = "PENDING";
  state.features = { DISCIPLINE: false, CREW: true };
  state.openCrewApps = [
    {
      id: "capp_1",
      name: "Crew Applicant",
      createdAt: "2026-10-10T00:00:00.000Z",
      gradeLevel: 11,
    },
  ];
  state.openCrewReqs = [
    {
      id: "creq_1",
      member: "Crew Member",
      canonicalName: "Crew Member",
      username: null,
      kind: "OPT_OUT",
      approvable: true,
      eligibleAt: null,
    },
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

  state.error = Object.assign(new Error("Denied"), {
    data: { code: "FORBIDDEN" },
  });
  rerender(<ActivityPage />);
  const retry = screen.getByRole("button", { name: /^managementRecovery\.retry/ });
  fireEvent.click(retry);
  expect(state.feedRefetch).toHaveBeenCalledOnce();
});
