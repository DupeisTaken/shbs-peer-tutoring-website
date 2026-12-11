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
import { NextIntlClientProvider } from "next-intl";
import {
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { createQueryClient } from "~/trpc/query-client";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import SessionFlagsPage from "../(admin)/admin/session-flags/page";
import ServiceHoursPage from "../(admin)/admin/service-hours/(roster)/page";
import { ReadOnlyProvider } from "./read-only";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

vi.mock("./school-hours-panel", () => ({ SchoolHoursPanel: () => null }));

const state = vi.hoisted(() => ({
  real: false,
  loaded: true,
  loading: false,
  empty: false,
  pending: false,
  readError: null as null | { message: string; data?: { code: string } },
  writeError: null as null | { message: string; data?: { approvalId: string } },
  retry: vi.fn(),
  decide: vi.fn(),
  summary: vi.fn(),
  failed: undefined as
    | undefined
    | ((
        error: { data?: { approvalId?: string } },
        input: { flagId: string },
      ) => void),
}));
vi.mock("@trpc/react-query", () => ({ getQueryKey: () => ["flags"] }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({ admin: { sessionFlags: { invalidate: vi.fn() } } }),
    admin: {
      periodSummary: {
        useQuery: (input: unknown) => {
          state.summary(input);
          return {
            data: {
              scope: { label: "Synthetic semester" },
              rows: [],
              totals: { earned: 0, extras: 0, punishments: 0, total: 0 },
            },
          };
        },
      },
      sessionFlags: {
        useQuery: (_input?: unknown, options?: { enabled?: boolean }) => {
          const live = useQuery({
            queryKey: ["flags"],
            queryFn: async () => {
              state.retry();
              if (state.readError)
                throw Object.assign(
                  new Error(state.readError.message),
                  state.readError,
                );
              return state.empty
                ? []
                : [
                    {
                      id: "flag",
                      tutor: "Synthetic Tutor",
                      subject: "Synthetic Subject",
                      observed: 1,
                      expected: 2,
                      room: "Synthetic Room",
                      date: new Date("2026-10-01T00:00:00Z"),
                      startMin: 900,
                      endMin: 960,
                      state: "PENDING",
                      decisionNote: null,
                      resolvedAt: null,
                      resolvedByName: null,
                    },
                  ];
            },
            enabled: state.real && options?.enabled !== false,
          });
          if (state.real) return live;
          return {
            data: !state.loaded
              ? undefined
              : state.empty
                ? []
                : [
                    {
                      id: "flag",
                      tutor: "Synthetic Tutor",
                      subject: "Synthetic Subject",
                      observed: 1,
                      expected: 2,
                      room: "Synthetic Room",
                      date: new Date("2026-10-01T00:00:00Z"),
                      startMin: 900,
                      endMin: 960,
                      state: "PENDING",
                      decisionNote: null,
                      resolvedAt: null,
                      resolvedByName: null,
                    },
                  ],
            isLoading: state.loading,
            isSuccess: state.loaded && !state.readError,
            isFetching: state.loading,
            error: state.readError,
            refetch: state.retry,
          };
        },
      },
      decideSessionFlag: {
        useMutation: (options: { onError: typeof state.failed }) => {
          state.failed = options.onError;
          return {
            mutate: state.decide,
            isPending: state.pending,
            error: state.writeError,
            reset: () => {
              state.writeError = null;
            },
          };
        },
      },
    },
  },
}));
let client: QueryClient;
let clockNow = 0;

function finishReviewDelay() {
  clockNow += INTERVENTION_REVIEW_DELAY_MS;
  fireEvent.focus(window);
}

beforeEach(() => {
  clockNow = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clockNow);
  client = createQueryClient();
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retry: false },
  });
  state.real = false;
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
  state.loaded = true;
  state.loading = false;
  state.empty = false;
  state.pending = false;
  state.readError = null;
  state.writeError = null;
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

const flags = (readOnly = false) => (
  <QueryClientProvider client={client}>
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <ReadOnlyProvider value={readOnly}>
        <SessionFlagsPage />
      </ReadOnlyProvider>
    </NextIntlClientProvider>
  </QueryClientProvider>
);

it("separates unknown, failed, denied and successfully empty flag reads", async () => {
  state.real = true;
  state.readError = { message: "Synthetic read failure" };
  render(flags());
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      "Synthetic read failure",
    ),
  );
  expect(screen.queryByText(en.admin.sessionFlags.empty)).toBeNull();
  state.readError = {
    message: "Synthetic access denial",
    data: { code: "FORBIDDEN" },
  };
  fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      en.uiPatterns.loadFailed,
    ),
  );
  expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("false");
  expect(screen.queryByText(en.admin.sessionFlags.empty)).toBeNull();
  state.readError = null;
  state.empty = true;
  fireEvent.click(screen.getByRole("button", { name: en.uiPatterns.retry }));
  await waitFor(() =>
    expect(screen.getByText(en.admin.sessionFlags.empty)).toBeTruthy(),
  );
});

it("retains review inputs through pending writes and read/write failures, then retries the same decision", () => {
  const view = render(flags());
  // Drafts now belong to the on-demand decision dialog; opening is read-only.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.sessionFlags.penalize }),
  );
  const note = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.admin.sessionFlags.notePlaceholder,
  });
  const hours = screen.getByRole<HTMLInputElement>("spinbutton", {
    name: en.admin.sessionFlags.penaltyHours,
  });
  fireEvent.change(note, { target: { value: "Synthetic review note" } });
  fireEvent.change(hours, { target: { value: "1.25" } });
  finishReviewDelay();
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.admin.sessionFlags.penalize,
    }),
  );
  expect(state.decide).toHaveBeenCalledExactlyOnceWith({
    flagId: "flag",
    action: "PENALIZE",
    note: "Synthetic review note",
    penaltyHours: 1.25,
  });
  state.pending = true;
  view.rerender(flags());
  expect(note.matches(":disabled")).toBe(true);
  expect(hours.matches(":disabled")).toBe(true);
  state.pending = false;
  state.writeError = { message: "Synthetic rejected write" };
  act(() => state.failed?.(state.writeError!, { flagId: "flag" }));
  state.readError = { message: "Synthetic failed refresh" };
  view.rerender(flags());
  expect(note.value).toBe("Synthetic review note");
  expect(hours.value).toBe("1.25");
  expect(note.matches(":disabled")).toBe(true);
  expect(screen.queryByText(en.admin.sessionFlags.empty)).toBeNull();
  state.readError = null;
  view.rerender(flags());
  expect(note.matches(":disabled")).toBe(false);
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.admin.sessionFlags.penalize,
    }),
  );
  expect(state.decide).toHaveBeenCalledTimes(2);
  expect(state.decide.mock.calls[1]).toEqual(state.decide.mock.calls[0]);
});

it("reports a queued proposal without calling it an applied decision or discarding its note", () => {
  const view = render(flags());
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.sessionFlags.warn }),
  );
  const note = screen.getByRole<HTMLInputElement>("textbox");
  fireEvent.change(note, { target: { value: "Retained proposal note" } });
  state.writeError = {
    message: "Transport error",
    data: { approvalId: "proposal" },
  };
  act(() => state.failed?.(state.writeError!, { flagId: "flag" }));
  view.rerender(flags());
  expect(screen.getByRole("status").textContent).toBe(
    en.admin.sessionFlags.queued,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(note.value).toBe("Retained proposal note");
});

it("keeps viewer records readable without review inputs or mutation actions", () => {
  render(flags(true));
  expect(screen.getByText(/Synthetic Tutor/)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.admin.sessionFlags.penalize }),
  ).toBeNull();
  expect(screen.getByRole("button", { name: "Pending" })).toBeTruthy();
  expect(state.decide).not.toHaveBeenCalled();
});

it.each(["en", "zh"] as const)(
  "keeps the %s month filter native, labelled and reversible beside its history link",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    render(
      <QueryClientProvider client={createQueryClient()}>
        <NextIntlClientProvider
          locale={locale}
          timeZone="Asia/Shanghai"
          messages={messages}
        >
          <ServiceHoursPage />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const month = screen.getByLabelText<HTMLInputElement>(
      messages.admin.summary.monthLabel,
      { selector: "input" },
    );
    fireEvent.change(month, { target: { value: "2026-10" } });
    expect(state.summary).toHaveBeenLastCalledWith({ month: "2026-10" });
    fireEvent.click(
      screen.getByRole("button", { name: messages.admin.summary.clearMonth }),
    );
    expect(state.summary).toHaveBeenLastCalledWith(undefined);
    expect(month.value).toBe("");
    expect(
      screen
        .getByRole("link", { name: messages.admin.summary.viewHistory })
        .getAttribute("href"),
    ).toBe("/admin/history");
  },
);
