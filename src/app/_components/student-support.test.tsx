// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  QueryClientProvider,
  useQuery,
  type QueryClient,
} from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryClient } from "~/trpc/query-client";

const state = vi.hoisted(() => ({
  realQueries: false,
  appealsUseQuery:
    vi.fn<
      (
        input: { page: number; state: string },
        options?: { enabled?: boolean },
      ) => unknown
    >(),
  feedbackUseQuery: vi.fn<(input: { page: number }) => unknown>(),
  feedbackQueryFn: undefined as
    undefined | ((input: { page: number }) => Promise<unknown>),
  appealsQueryFn: undefined as
    undefined | ((input: { page: number; state: string }) => Promise<unknown>),
  feedbackRefetch: vi.fn(),
  appealsRefetch: vi.fn(),
  refetch: vi.fn(),
  settings: vi.fn(),
  role: "HEAD",
  feedbackError: null as Error | null,
  appealsError: null as Error | null,
  feedbackBody: "",
  feedbackRowsOverride: null as Array<{
    id: string;
    studentName: string;
    subject: string;
    rating: number;
    body: string;
    updatedAt: Date;
  }> | null,
  feedbackMore: false,
  saveError: null as {
    message: string;
    data?: { approvalId?: string; code?: string };
  } | null,
  saveMutate: vi.fn(),
  saveReset: vi.fn(),
  saveOpts: undefined as
    | undefined
    | {
        onSuccess?: () => Promise<void> | void;
        onError?: (error: unknown) => void;
        onSettled?: () => void;
      },
  locale: "en",
  decideError: null as {
    message: string;
    data?: { approvalId?: string };
  } | null,
  decideReset: vi.fn(),
  decideOnSuccess: undefined as undefined | (() => Promise<void> | void),
  invalidateAppeals: vi.fn(),
  invalidateDisciplinaryCards: vi.fn(),
  invalidateTutees: vi.fn(),
  invalidateTuteeStats: vi.fn(),
  invalidateTuteeRemovalRequests: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useLocale: () => state.locale,
  useTimeZone: () => "Asia/Shanghai",
  useFormatter: () => ({
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Shanghai",
        ...options,
      }).format(date),
  }),
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href?: string;
    children: React.ReactNode;
  }) => <a href={href ?? "/"}>{children}</a>,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      student: { appeals: { invalidate: state.invalidateAppeals } },
      admin: {
        disciplinaryCards: { invalidate: state.invalidateDisciplinaryCards },
        tutees: { invalidate: state.invalidateTutees },
        tuteeStats: { invalidate: state.invalidateTuteeStats },
        tuteeRemovalRequests: {
          invalidate: state.invalidateTuteeRemovalRequests,
        },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    account: { me: { useQuery: () => ({ data: { role: state.role } }) } },
    student: {
      feedbackSettings: { useQuery: state.settings },
      feedbackListPage: {
        useQuery: (
          input: { page: number },
          options?: { enabled?: boolean },
        ) => {
          const mockResult = state.realQueries
            ? undefined
            : state.feedbackUseQuery(input);
          if (state.realQueries) state.feedbackUseQuery(input);
          const defaultRows =
            state.feedbackRowsOverride ??
            (state.feedbackBody
              ? [
                  {
                    id: "review",
                    studentName: "Recorded learner",
                    subject: "Math",
                    rating: 5,
                    body: state.feedbackBody,
                    updatedAt: new Date("2026-10-01T00:00:00Z"),
                  },
                ]
              : []);
          const live = useQuery(
            {
              queryKey: [
                ["student", "feedbackListPage"],
                { input, type: "query" },
              ],
              queryFn: async () => {
                state.feedbackRefetch();
                if (state.feedbackQueryFn) return state.feedbackQueryFn(input);
                if (state.feedbackError) throw state.feedbackError;
                return { rows: defaultRows, more: state.feedbackMore };
              },
              enabled: state.realQueries && options?.enabled !== false,
            },
            queryClient,
          );
          if (state.realQueries) return live;
          return (
            mockResult ?? {
              data: { rows: defaultRows, more: state.feedbackMore },
              error: state.feedbackError,
              refetch: state.feedbackRefetch,
              isSuccess: !state.feedbackError,
              isFetching: false,
            }
          );
        },
      },
      appeals: {
        useQuery: (
          input: { page: number; state: string },
          options?: { enabled?: boolean },
        ) => {
          const mockResult = state.realQueries
            ? undefined
            : state.appealsUseQuery(input, options);
          if (state.realQueries) state.appealsUseQuery(input, options);
          const live = useQuery(
            {
              queryKey: [["student", "appeals"], { input, type: "query" }],
              queryFn: async () => {
                state.appealsRefetch();
                if (state.appealsQueryFn) return state.appealsQueryFn(input);
                return { rows: [], total: 0 };
              },
              enabled: state.realQueries && options?.enabled !== false,
            },
            queryClient,
          );
          if (state.realQueries) return live;
          return mockResult;
        },
      },
      setFeedbackSettings: {
        useMutation: (options?: typeof state.saveOpts) => {
          state.saveOpts = options;
          return {
            mutate: state.saveMutate,
            reset: state.saveReset,
            isPending: false,
            error: state.saveError,
          };
        },
      },
      decideAppeal: {
        useMutation: (options?: { onSuccess?: () => Promise<void> | void }) => {
          state.decideOnSuccess = options?.onSuccess;
          return {
            mutate: vi.fn(),
            reset: state.decideReset,
            isPending: false,
            error: state.decideError,
          };
        },
      },
    },
  },
}));
vi.mock("./acceptance-records", () => ({ AcceptanceRecords: () => null }));
vi.mock("./school-calendar", () => ({ SchoolCalendar: () => null }));
vi.mock("./confirm-dialog", () => ({
  useDialog: () => ({ promptText: vi.fn(), dialog: null }),
}));
vi.mock("./ui/pager", () => ({
  Pager: ({
    page,
    setPage,
    more,
    label,
  }: {
    page: number;
    setPage: (page: number) => void;
    more: boolean;
    label?: string;
  }) => (
    <nav aria-label={label}>
      <button
        type="button"
        aria-label={`next-${page}`}
        disabled={!more}
        onClick={() => setPage(page + 1)}
      />
    </nav>
  ),
}));

import { StudentSupport } from "./student-support";
import { SessionViewProvider } from "./session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";

let queryClient: QueryClient;
const withClient = (node: React.ReactNode) => (
  <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
);

beforeEach(() => {
  state.locale = "en";
  queryClient = createQueryClient();
  const defaults = queryClient.getDefaultOptions();
  queryClient.setDefaultOptions({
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
  window.sessionStorage.clear();
  state.realQueries = false;
  state.feedbackQueryFn = undefined;
  state.appealsQueryFn = undefined;
  state.role = "HEAD";
  state.feedbackError = null;
  state.appealsError = null;
  state.feedbackBody = "";
  state.feedbackRowsOverride = null;
  state.feedbackMore = false;
  state.feedbackUseQuery.mockReset();
  state.saveError = null;
  state.saveMutate.mockReset();
  state.saveReset.mockReset();
  state.saveOpts = undefined;
  state.decideError = null;
  state.decideReset.mockReset();
  state.decideOnSuccess = undefined;
  for (const spy of [
    state.invalidateAppeals,
    state.invalidateDisciplinaryCards,
    state.invalidateTutees,
    state.invalidateTuteeStats,
    state.invalidateTuteeRemovalRequests,
    state.invalidateNavQueueCounts,
    state.invalidateActivitySummary,
  ])
    spy.mockReset().mockResolvedValue(undefined);
  state.settings.mockReturnValue({ data: false, isSuccess: true });
  state.appealsUseQuery.mockReturnValue({
    data: { rows: [], total: 0 },
    error: null,
    refetch: state.appealsRefetch,
    isFetching: false,
  });
});
it("clears a denied feed page and conceals cached private feedback instead of restoring it", async () => {
  state.realQueries = true;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  state.feedbackBody = "Sensitive review body";
  const key = viewStateKey(
    "head",
    "/admin/student-support",
    "support-feedback-page-v1",
    "",
  );
  writeViewState(window.sessionStorage, key, 2);
  render(
    withClient(
      <SessionViewProvider
        identity="head"
        pathname="/admin/student-support"
        verified
      >
        <StudentSupport />
      </SessionViewProvider>,
    ),
  );
  await waitFor(() =>
    expect(screen.getByText("Sensitive review body")).toBeTruthy(),
  );
  expect(screen.getByRole("button", { name: "next-2" })).toBeTruthy();

  now = Date.UTC(2026, 10, 9, 12, 0);
  state.feedbackError = Object.assign(new Error("Denied"), {
    data: { code: "FORBIDDEN" },
  });
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [
        ["student", "feedbackListPage"],
        { input: { page: 2 }, type: "query" },
      ],
    });
  });
  await waitFor(() =>
    expect(screen.queryByText("Sensitive review body")).toBeNull(),
  );
  expect(window.sessionStorage.getItem(key)).toBeNull();
  expect(screen.getByRole("button", { name: "next-0" })).toBeTruthy();

  state.feedbackError = new Error("Network unavailable");
  fireEvent.click(screen.getByRole("button", { name: "feedback · retry" }));
  await waitFor(() =>
    expect(screen.queryByText("Sensitive review body")).toBeNull(),
  );

  now = Date.UTC(2026, 10, 9, 11, 50);
  state.feedbackError = null;
  fireEvent.click(screen.getByRole("button", { name: "feedback · retry" }));
  await waitFor(() =>
    expect(screen.getByText("Sensitive review body")).toBeTruthy(),
  );
  expect(screen.getByRole("button", { name: "next-0" })).toBeTruthy();
  vi.restoreAllMocks();
});
it("drops staff-only panel/filter choices when authoritative account role loses staff access", () => {
  const panelKey = viewStateKey(
    "same-account",
    "/student-support",
    "support-panel-v1",
    "",
  );
  writeViewState(window.sessionStorage, panelKey, "appeals");
  const content = () => (
    <SessionViewProvider
      identity="same-account"
      pathname="/student-support"
      verified
    >
      <StudentSupport />
    </SessionViewProvider>
  );
  const rendered = render(content());
  expect(
    screen
      .getByRole("tab", { name: "staffAppeals" })
      .getAttribute("aria-selected"),
  ).toBe("true");
  state.role = "TUTOR";
  rendered.rerender(content());
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(window.sessionStorage.getItem(panelKey)).toBeNull();
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 0, state: "PENDING" },
    { enabled: false },
  );
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each([undefined, false, true])(
  "does not describe failed visibility as private, including cached %s",
  (data) => {
    state.role = "TUTOR";
    state.settings.mockReturnValue({
      data,
      error: new Error("Offline"),
      refetch: state.refetch,
    });
    render(<StudentSupport />);
    expect(screen.getByText("feedbackVisibilityUnavailable")).toBeTruthy();
    expect(screen.queryByText("privateFeedback")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "retry" }));
    expect(state.refetch).toHaveBeenCalledOnce();
  },
);
it("distinguishes a pending visibility read from confirmed management-only feedback", () => {
  state.role = "TUTOR";
  state.settings.mockReturnValue({ data: undefined });
  const view = render(<StudentSupport />);
  expect(screen.getByText("feedbackVisibilityLoading")).toBeTruthy();
  expect(screen.queryByText("privateFeedback")).toBeNull();
  state.settings.mockReturnValue({ data: false, isSuccess: true });
  view.rerender(<StudentSupport />);
  expect(screen.getByText("privateFeedback")).toBeTruthy();
});

it("defaults to pending appeals and uses the filtered total for navigation", () => {
  state.appealsUseQuery.mockReturnValue({
    data: { rows: [], total: 21 },
    refetch: state.refetch,
  });
  render(<StudentSupport />);

  expect(screen.getByRole("navigation", { name: "feedback" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  expect(screen.getByRole("navigation", { name: "staffAppeals" })).toBeTruthy();
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 0, state: "PENDING" },
    { enabled: true },
  );
  fireEvent.click(screen.getByRole("button", { name: "next-0" }));
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 1, state: "PENDING" },
    { enabled: true },
  );
});

it.each(["PENDING", "RESOLVED"])(
  "labels %s appeal records without leaking server states",
  (stateValue) => {
    state.appealsUseQuery.mockReturnValue({
      data: {
        rows: [
          {
            id: "appeal",
            studentName: "Synthetic student",
            state: stateValue,
            cardReason: "Reason",
            body: "Body",
          },
        ],
        total: 1,
      },
    });
    render(<StudentSupport />);
    expect(
      screen.getByText(
        `Synthetic student · ${stateValue === "PENDING" ? "pendingAppeals" : "resolvedAppeals"}`,
      ),
    ).toBeTruthy();
    expect(screen.queryByText(`Synthetic student · ${stateValue}`)).toBeNull();
  },
);

it("switches to resolved history and resets only the appeal page", () => {
  state.appealsUseQuery.mockReturnValue({
    data: { rows: [], total: 1 },
    refetch: state.refetch,
  });
  render(<StudentSupport />);

  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  fireEvent.click(screen.getByRole("button", { name: "resolvedAppeals" }));
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 0, state: "RESOLVED" },
    { enabled: true },
  );
});

it("retains the appeal page and filter across staff panels", () => {
  state.appealsUseQuery.mockReturnValue({ data: { rows: [], total: 21 } });
  render(<StudentSupport />);
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  fireEvent.click(screen.getByRole("button", { name: "next-0" }));
  fireEvent.click(screen.getByRole("tab", { name: "feedback" }));
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 1, state: "PENDING" },
    { enabled: true },
  );
});

it.each(["HEAD", "TUTOR"])(
  "keeps feedback read errors visible with a Retry button in the %s Feedback view",
  (role) => {
    state.role = role;
    state.feedbackError = new Error("Synthetic feedback failure");
    render(<StudentSupport />);
    expect(screen.getByRole("alert").textContent).toContain(
      "Synthetic feedback failure",
    );
    fireEvent.click(screen.getByRole("button", { name: "feedback · retry" }));
    expect(state.feedbackRefetch).toHaveBeenCalledOnce();
    if (role === "TUTOR") expect(screen.queryByRole("tablist")).toBeNull();
  },
);
it("keeps sharing write errors visible on the default Feedback panel", () => {
  state.saveError = { message: "Synthetic sharing failure" };
  render(<StudentSupport />);
  expect(screen.getByRole("alert").textContent).toBe(
    "Synthetic sharing failure",
  );
});
it("keeps queued appeal approval feedback visible after leaving Appeals", () => {
  state.decideError = {
    message: "Queued",
    data: { approvalId: "synthetic-approval" },
  };
  render(<StudentSupport />);
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  fireEvent.click(screen.getByRole("tab", { name: "feedback" }));
  expect(screen.getByRole("status").textContent).toBe("queuedBody");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps denied appeal evidence concealed through transport failures until a successful read", async () => {
  state.realQueries = true;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const data = {
    rows: [
      {
        id: "appeal",
        studentName: "Synthetic student",
        state: "RESOLVED",
        cardReason: "Synthetic card reason",
        body: "Private appeal evidence",
      },
    ],
    total: 1,
  };
  let error: Error | null = null;
  state.appealsQueryFn = async () => {
    if (error) throw error;
    return data;
  };
  render(withClient(<StudentSupport />));
  await waitFor(() =>
    expect(screen.getByText("Private appeal evidence")).toBeTruthy(),
  );

  now = Date.UTC(2026, 10, 9, 12, 0);
  error = Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } });
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [["student", "appeals"]],
    });
  });
  await waitFor(() =>
    expect(screen.queryByText("Private appeal evidence")).toBeNull(),
  );

  error = new Error("Network unavailable");
  fireEvent.click(screen.getByRole("button", { name: "staffAppeals · retry" }));
  await waitFor(() =>
    expect(screen.queryByText("Private appeal evidence")).toBeNull(),
  );

  now = Date.UTC(2026, 10, 9, 11, 50);
  error = null;
  fireEvent.click(screen.getByRole("button", { name: "staffAppeals · retry" }));
  await waitFor(() =>
    expect(screen.getByText("Private appeal evidence")).toBeTruthy(),
  );
  vi.restoreAllMocks();
});

it("keeps feedback concealed when denial resets its page to an older successful cache entry", async () => {
  state.realQueries = true;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let denyPageOne = false;
  let releaseFirstPage: (() => void) | undefined;
  let holdFirstPage = false;
  state.feedbackQueryFn = async ({ page }) => {
    if (page === 1 && denyPageOne) {
      throw Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } });
    }
    if (page === 0 && holdFirstPage) {
      await new Promise<void>((resolve) => {
        releaseFirstPage = resolve;
      });
    }
    return {
      rows: Array.from({ length: page === 0 ? 20 : 1 }, (_, index) => ({
        id: `feedback-${page}-${index}`,
        studentName: "Synthetic learner",
        subject: "Math",
        rating: 5,
        body:
          index === 0
            ? page === 1
              ? "Second-page feedback"
              : "First-page feedback"
            : `Page ${page} item ${index}`,
        updatedAt: new Date("2026-10-01T00:00:00Z"),
      })),
      more: page === 0,
    };
  };
  const key = viewStateKey(
    "head",
    "/admin/student-support",
    "support-feedback-page-v1",
    "",
  );
  // Seed page 0 first with a future-skewed timestamp, then navigate to page 1.
  render(
    withClient(
      <SessionViewProvider
        identity="head"
        pathname="/admin/student-support"
        verified
      >
        <StudentSupport />
      </SessionViewProvider>,
    ),
  );
  await waitFor(() =>
    expect(screen.getByText("First-page feedback")).toBeTruthy(),
  );
  fireEvent.click(screen.getByRole("button", { name: "next-0" }));
  await waitFor(() =>
    expect(screen.getByText("Second-page feedback")).toBeTruthy(),
  );

  // Move clock backward and deny page 1; reset back to cached page 0 must stay concealed.
  now = Date.UTC(2026, 10, 9, 12, 0);
  denyPageOne = true;
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [
        ["student", "feedbackListPage"],
        { input: { page: 1 }, type: "query" },
      ],
    });
  });
  await waitFor(() => {
    expect(state.feedbackUseQuery).toHaveBeenLastCalledWith({ page: 0 });
    expect(window.sessionStorage.getItem(key)).toBeNull();
    expect(screen.queryByText("Second-page feedback")).toBeNull();
    expect(screen.queryByText("First-page feedback")).toBeNull();
  });

  // Explicit Retry starts a fresh read on page 0; while fetching, retry is disabled
  // and cached content remains concealed.
  now = Date.UTC(2026, 10, 9, 11, 50);
  holdFirstPage = true;
  const callsBefore = state.feedbackRefetch.mock.calls.length;
  const appealsBefore = state.appealsRefetch.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "feedback · retry" }));
  await waitFor(() =>
    expect(state.feedbackRefetch.mock.calls.length).toBe(callsBefore + 1),
  );
  expect(state.appealsRefetch.mock.calls.length).toBe(appealsBefore);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "feedback · retry" })
      .disabled,
  ).toBe(true);
  expect(screen.queryByText("First-page feedback")).toBeNull();

  holdFirstPage = false;
  releaseFirstPage?.();
  await waitFor(() =>
    expect(screen.getByText("First-page feedback")).toBeTruthy(),
  );
  expect(state.feedbackUseQuery).toHaveBeenLastCalledWith({ page: 0 });
  vi.restoreAllMocks();
});

it("keeps appeals concealed when denial resets page and filter to an older successful cache entry", async () => {
  state.realQueries = true;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  let denyResolvedPage = false;
  state.appealsQueryFn = async ({ page, state: filter }) => {
    if (denyResolvedPage && page === 1 && filter === "RESOLVED") {
      throw Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } });
    }
    return {
      rows: [
        {
          id: `appeal-${filter}-${page}`,
          studentName: "Synthetic learner",
          state: filter,
          cardReason: "Synthetic card reason",
          body: `${filter} appeal evidence`,
        },
      ],
      total: 21,
    };
  };
  render(
    withClient(
      <SessionViewProvider
        identity="head"
        pathname="/admin/student-support"
        verified
      >
        <StudentSupport />
      </SessionViewProvider>,
    ),
  );
  // Seed default PENDING page 0 with a future-skewed timestamp.
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  await waitFor(() =>
    expect(screen.getByText("PENDING appeal evidence")).toBeTruthy(),
  );
  // Move to RESOLVED page 1.
  fireEvent.click(screen.getByRole("button", { name: "resolvedAppeals" }));
  await waitFor(() =>
    expect(screen.getByText("RESOLVED appeal evidence")).toBeTruthy(),
  );
  fireEvent.click(screen.getByRole("button", { name: "next-0" }));
  await waitFor(() =>
    expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
      { page: 1, state: "RESOLVED" },
      { enabled: true },
    ),
  );

  // Deny RESOLVED page 1 under a backward wall clock.
  now = Date.UTC(2026, 10, 9, 12, 0);
  denyResolvedPage = true;
  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: [
        ["student", "appeals"],
        { input: { page: 1, state: "RESOLVED" }, type: "query" },
      ],
    });
  });
  await waitFor(() => {
    expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
      { page: 0, state: "PENDING" },
      { enabled: false },
    );
    expect(screen.queryByText("RESOLVED appeal evidence")).toBeNull();
    expect(screen.queryByText("PENDING appeal evidence")).toBeNull();
  });

  // The appeal panel has reset to Feedback, but this read-only recovery stays visible.
  now = Date.UTC(2026, 10, 9, 11, 50);
  const feedbackBefore = state.feedbackRefetch.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "staffAppeals · retry" }));
  await waitFor(() =>
    expect(screen.getByText("PENDING appeal evidence")).toBeTruthy(),
  );
  expect(state.feedbackRefetch.mock.calls.length).toBe(feedbackBefore);
  expect(state.appealsUseQuery).toHaveBeenLastCalledWith(
    { page: 0, state: "PENDING" },
    { enabled: true },
  );
  vi.restoreAllMocks();
});

it("disables feedback Next on an exact 20-row page when feedbackListPage reports more=false (#1118)", () => {
  state.feedbackRowsOverride = Array.from({ length: 20 }, (_, i) => ({
    id: `fb-${i}`,
    studentName: "Synthetic learner",
    subject: "Math",
    rating: 5,
    body: `Row ${i}`,
    updatedAt: new Date("2026-10-01T00:00:00Z"),
  }));
  state.feedbackMore = false;
  const view = render(<StudentSupport />);
  const nextButtons = screen.getAllByRole<HTMLButtonElement>("button", {
    name: "next-0",
  });
  expect(nextButtons[0]!.disabled).toBe(true);

  state.feedbackMore = true;
  view.rerender(<StudentSupport />);
  expect(
    screen.getAllByRole<HTMLButtonElement>("button", { name: "next-0" })[0]!
      .disabled,
  ).toBe(false);
});

it("renders an accessible Retry button for non-denial appeals errors (#1118)", () => {
  state.appealsUseQuery.mockReturnValue({
    data: undefined,
    error: new Error("Appeals read failed"),
    refetch: state.appealsRefetch,
    isFetching: false,
  });
  render(<StudentSupport />);
  expect(screen.getByRole("alert").textContent).toContain("Appeals read failed");
  fireEvent.click(screen.getByRole("button", { name: "staffAppeals · retry" }));
  expect(state.appealsRefetch).toHaveBeenCalledOnce();
});

it("invalidates cross-view discipline, tutee, nav-badge, and activity caches after deciding an appeal (#1117)", async () => {
  render(<StudentSupport />);
  await act(async () => {
    await state.decideOnSuccess?.();
  });
  for (const spy of [
    state.invalidateAppeals,
    state.invalidateDisciplinaryCards,
    state.invalidateTutees,
    state.invalidateTuteeStats,
    state.invalidateTuteeRemovalRequests,
    state.invalidateNavQueueCounts,
    state.invalidateActivitySummary,
  ]) {
    expect(spy).toHaveBeenCalledTimes(1);
  }
});

it("offers read-only Retry when a post-appeal-decision refresh fails (#1117)", async () => {
  state.invalidateTutees.mockRejectedValueOnce(new Error("Refresh offline"));
  render(<StudentSupport />);
  await act(async () => {
    await state.decideOnSuccess?.();
  });
  expect(screen.getByRole("alert").textContent).toContain("refreshFailed");
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await waitFor(() => {
    expect(state.invalidateTutees).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

it("forwards expectedShare matching loaded boolean and blocks writes while loading or failed (#1282)", () => {
  // Loading (undefined): checkbox disabled, never guesses default expectedShare.
  state.settings.mockReturnValue({
    data: undefined,
    isSuccess: false,
    error: null,
    refetch: state.refetch,
  });
  const view = render(<StudentSupport />);
  const toggle = () =>
    screen.getByRole<HTMLInputElement>("checkbox", { name: "shareFeedback" });
  expect(toggle().disabled).toBe(true);
  fireEvent.click(toggle());
  expect(state.saveMutate).not.toHaveBeenCalled();

  // Failed read with stale cached boolean: checkbox stays disabled, no write allowed.
  state.settings.mockReturnValue({
    data: true,
    isSuccess: false,
    error: new Error("Offline"),
    refetch: state.refetch,
  });
  view.rerender(<StudentSupport />);
  expect(toggle().disabled).toBe(true);
  fireEvent.click(toggle());
  expect(state.saveMutate).not.toHaveBeenCalled();

  // Loaded false -> toggling sends { share: true, expectedShare: false }.
  state.settings.mockReturnValue({
    data: false,
    isSuccess: true,
    error: null,
    refetch: state.refetch,
  });
  view.rerender(<StudentSupport />);
  expect(toggle().disabled).toBe(false);
  fireEvent.click(toggle());
  expect(state.saveMutate).toHaveBeenCalledExactlyOnceWith({
    share: true,
    expectedShare: false,
  });
  state.saveOpts?.onSettled?.();
  state.saveMutate.mockClear();

  // Loaded true -> toggling sends { share: false, expectedShare: true }.
  state.settings.mockReturnValue({
    data: true,
    isSuccess: true,
    error: null,
    refetch: state.refetch,
  });
  view.rerender(<StudentSupport />);
  fireEvent.click(toggle());
  expect(state.saveMutate).toHaveBeenCalledExactlyOnceWith({
    share: false,
    expectedShare: true,
  });
});

it("handles setFeedbackSettings CONFLICT with read-only Refresh without silently clobbering or replaying (#1282)", async () => {
  const conflictError = {
    message: "The setting changed. Reload and try again.",
    data: { code: "CONFLICT" },
  };
  let currentShare = false;
  state.settings.mockImplementation(() => ({
    data: currentShare,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: state.refetch,
  }));
  state.saveMutate.mockImplementationOnce(() => {
    state.saveError = conflictError;
    state.saveOpts?.onError?.(conflictError);
    state.saveOpts?.onSettled?.();
  });
  state.saveReset.mockImplementation(() => {
    state.saveError = null;
  });

  const view = render(<StudentSupport />);
  const toggle = () =>
    screen.getByRole<HTMLInputElement>("checkbox", { name: "shareFeedback" });
  fireEvent.click(toggle());
  view.rerender(<StudentSupport />);

  expect(state.saveMutate).toHaveBeenCalledExactlyOnceWith({
    share: true,
    expectedShare: false,
  });
  // Conflict notice shows with Refresh button and checkbox stays locked until explicit refresh.
  expect(screen.getByRole("alert").textContent).toContain("conflict");
  expect(toggle().disabled).toBe(true);
  expect(toggle().checked).toBe(false);

  // Even if a background refetch changes setting.data while conflict is unresolved, checkbox stays locked.
  currentShare = true;
  view.rerender(<StudentSupport />);
  expect(toggle().disabled).toBe(true);
  expect(toggle().checked).toBe(false);

  // Failed Reload keeps conflict visible and checkbox disabled without replaying save.
  state.refetch.mockResolvedValueOnce({
    data: undefined,
    error: new Error("Refresh failed"),
  });
  fireEvent.click(screen.getByRole("button", { name: "reload" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("refreshFailed"),
  );
  expect(toggle().disabled).toBe(true);
  expect(state.saveMutate).toHaveBeenCalledTimes(1);

  // Successful Reload adopts fresh server value (true), clears conflict, and unlocks checkbox.
  state.refetch.mockResolvedValueOnce({ data: true, error: null });
  fireEvent.click(screen.getByRole("button", { name: "reload" }));
  await waitFor(() => expect(state.saveReset).toHaveBeenCalledTimes(1));
  view.rerender(<StudentSupport />);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(toggle().disabled).toBe(false);
  expect(toggle().checked).toBe(true);
  expect(state.saveMutate).toHaveBeenCalledTimes(1);
});

it("offers read-only Retry when post-save feedbackSettings refresh fails without replaying setFeedbackSettings (#1282)", async () => {
  state.settings.mockReturnValue({
    data: false,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: state.refetch,
  });
  state.refetch.mockResolvedValueOnce({
    data: undefined,
    error: new Error("Temporary outage"),
  });
  state.saveMutate.mockImplementationOnce(() => {
    void state.saveOpts?.onSuccess?.();
    state.saveOpts?.onSettled?.();
  });

  render(<StudentSupport />);
  const toggle = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "shareFeedback",
  });
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain("refreshFailed"),
  );
  expect(toggle.disabled).toBe(true);
  expect(state.saveMutate).toHaveBeenCalledTimes(1);

  state.refetch.mockResolvedValueOnce({ data: true, error: null });
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(state.saveMutate).toHaveBeenCalledTimes(1);
});

it("keeps saveConflict intact when dismissing a decideAppeal error toast, recovers via setting.error Retry, and shows coordinator queued notice (#1282)", async () => {
  // 1. Coordinator queued approval forwards expectedShare and shows queued notice without conflict.
  state.role = "COORDINATOR";
  state.settings.mockReturnValue({
    data: false,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: state.refetch,
  });
  const queuedError = {
    message: "Queued",
    data: { approvalId: "share-req-1" },
  };
  state.saveMutate.mockImplementationOnce(() => {
    state.saveError = queuedError;
    state.saveOpts?.onError?.(queuedError);
    state.saveOpts?.onSettled?.();
  });
  const view = render(<StudentSupport />);
  fireEvent.click(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "requestChange" }),
  );
  view.rerender(<StudentSupport />);
  expect(state.saveMutate).toHaveBeenCalledExactlyOnceWith({
    share: true,
    expectedShare: false,
  });
  expect(screen.getByRole("status").textContent).toBe("queuedBody");
  expect(screen.queryByRole("button", { name: "reload" })).toBeNull();

  // 2. Dismissing decide.error toast MUST NOT reset saveConflict.
  state.role = "HEAD";
  state.saveError = {
    message: "The setting changed. Reload and try again.",
    data: { code: "CONFLICT" },
  };
  state.decideError = { message: "Appeal write failed" };
  state.decideReset.mockImplementation(() => {
    state.decideError = null;
  });
  state.saveReset.mockImplementation(() => {
    state.saveError = null;
  });
  view.rerender(<StudentSupport />);
  fireEvent.click(
    screen.getByRole("button", { name: "Dismiss notification" }),
  );
  expect(state.decideReset).toHaveBeenCalledTimes(1);
  expect(state.saveReset).not.toHaveBeenCalled();

  // 3. While setting.error is visible on Feedback tab, only one role="alert" fires; on Appeals tab conflict promotes to alert.
  let settingErr: Error | null = new Error("Offline");
  state.settings.mockImplementation(() => ({
    data: true,
    isSuccess: !settingErr,
    isFetching: false,
    error: settingErr,
    refetch: state.refetch,
  }));
  view.rerender(<StudentSupport />);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  fireEvent.click(screen.getByRole("tab", { name: "staffAppeals" }));
  expect(screen.getByRole("alert").textContent).toContain("conflict");
  fireEvent.click(screen.getByRole("tab", { name: "feedback" }));

  // 4. Recovering via setting.error Retry button clears saveConflict and unlocks toggle.
  state.refetch.mockImplementationOnce(async () => {
    settingErr = null;
    return { data: true, error: null };
  });
  fireEvent.click(screen.getByRole("button", { name: "retry" }));
  await waitFor(() => expect(state.saveReset).toHaveBeenCalledTimes(1));
  view.rerender(<StudentSupport />);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "shareFeedback" })
      .disabled,
  ).toBe(false);
});

it("localizes query and mutation errors in zh instead of exposing raw English or tRPC codes", () => {
  state.locale = "zh";
  state.feedbackError = Object.assign(new Error("INTERNAL_SERVER_ERROR"), {
    data: { code: "INTERNAL_SERVER_ERROR" },
  });
  state.saveError = {
    message: "This changed since you loaded it — refresh and try again.",
  };
  render(withClient(<StudentSupport />));
  const alerts = screen.getAllByRole("alert").map((el) => el.textContent ?? "");
  expect(alerts.some((text) => text.includes("暂时无法完成该请求"))).toBe(true);
  expect(alerts.some((text) => text.includes("内容自加载以来已变更"))).toBe(true);
  expect(alerts.join(" ")).not.toContain("INTERNAL_SERVER_ERROR");
  expect(alerts.join(" ")).not.toContain("This changed since you loaded it");
});

it("does not query feedbackListPage or render orphaned Pager for non-eligible participants even when sharing is enabled", () => {
  state.role = "STUDENT";
  state.realQueries = true;
  state.settings.mockReturnValue({
    data: true,
    isSuccess: true,
    isFetching: false,
    error: null,
    refetch: state.refetch,
  });
  state.feedbackRefetch.mockClear();

  render(withClient(<StudentSupport canReadTutorFeedback={false} />));

  expect(screen.getByText("privateFeedback")).toBeTruthy();
  expect(state.feedbackRefetch).not.toHaveBeenCalled();
  expect(screen.queryByRole("navigation", { name: "feedback" })).toBeNull();
});
