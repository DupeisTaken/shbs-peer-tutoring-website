// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import { RequestEmailStatus } from "./request-email-status";
import { resetUserActivityForTest } from "./use-idle-poll";
import { IDLE_POLL_THRESHOLD_MS } from "~/lib/idle-poll";
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  retry: vi.fn(),
  decline: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    notification: {
      requestEmailStatus: { useQuery: mocks.query },
      retryRequestEmail: { useMutation: () => ({ mutateAsync: mocks.retry }) },
      declineRequestAppeal: {
        useMutation: () => ({ mutateAsync: mocks.decline }),
      },
    },
  },
}));
const source = { kind: "application" as const, id: "request_123" };
const receipt = {
  retryEligible: true,
  status: "FAILED",
  requestVersion: 1,
  attempts: 5,
  leaseUntil: null,
  requestAppeal: null,
};
const appeal = {
  id: "appeal_123",
  body: "Private appeal evidence authorized to staff.",
  submittedAt: new Date(),
  status: "PENDING",
  reviewVersion: 0,
  decisionReason: null,
  notice: { requestVersion: 1 },
};
let query: {
  data: typeof receipt | Record<string, unknown> | undefined;
  error: unknown;
  isLoading: boolean;
  isSuccess: boolean;
  isFetching: boolean;
  refetch: typeof mocks.refresh;
};
function wrapper(canApply = true) {
  return (
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <RequestEmailStatus
        source={source}
        canApply={canApply}
        refreshSignal={false}
      />
    </NextIntlClientProvider>
  );
}

it("keeps a historical generic survey appeal readable without mounting a second decision form", () => {
  query.data = { ...receipt, requestAppeal: appeal };
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <RequestEmailStatus
        source={{ kind: "survey", id: "survey" }}
        canApply
        refreshSignal={false}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByText(appeal.body)).toBeTruthy();
  expect(screen.getByText(en.requestEmail.historicalSurveyAppeal)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.requestEmail.decline }),
  ).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(mocks.decline).not.toHaveBeenCalled();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  query = {
    data: receipt,
    error: null,
    isLoading: false,
    isSuccess: true,
    isFetching: false,
    refetch: mocks.refresh,
  };
  mocks.query.mockImplementation(() => query);
  mocks.refresh.mockImplementation(async () => ({
    data: query.data,
    error: null,
  }));
  mocks.retry.mockResolvedValue({ queued: true });
  mocks.decline.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it("reads source-specific state without flag writes and shows honest transport acceptance", () => {
  query.data = { ...receipt, status: "SENT" };
  render(wrapper());
  expect(screen.getByText(en.requestEmail.SENT)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.requestEmail.retrySend }),
  ).toBeNull();
  expect(mocks.retry).not.toHaveBeenCalled();
  expect(mocks.decline).not.toHaveBeenCalled();
  expect(mocks.query).toHaveBeenCalledWith(source, expect.any(Object));
});
it("distinguishes a failed initial read from a confirmed absence of receipts", () => {
  query.data = undefined;
  query.error = new Error("Unavailable");
  query.isSuccess = false;
  render(wrapper());
  expect(screen.queryByText(en.requestEmail.none)).toBeNull();
  expect(screen.getAllByText(en.requestEmail.unknown).length).toBeGreaterThan(
    0,
  );
});
it("makes a read-only coordinator review available without retry or decline controls", () => {
  query.data = { ...receipt, requestAppeal: appeal };
  render(wrapper(false));
  expect(screen.getByText(appeal.body)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.requestEmail.decline }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.requestEmail.retrySend }),
  ).toBeNull();
});
it("guards duplicate retries and recovers an accepted retry through reads only", async () => {
  const save = deferred<{ queued: boolean }>();
  mocks.retry.mockImplementationOnce(() => save.promise);
  mocks.refresh
    .mockResolvedValueOnce({ data: receipt, error: new Error("Unavailable") })
    .mockResolvedValueOnce({
      data: { ...receipt, status: "PENDING", attempts: 0 },
      error: null,
    });
  render(wrapper());
  const button = screen.getByRole("button", {
    name: en.requestEmail.retrySend,
  });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mocks.retry).toHaveBeenCalledTimes(1);
  await act(async () => save.resolve({ queued: true }));
  await screen.findByText(en.requestEmail.queuedReadFailed);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.requestEmail.retrySend,
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.retryRead }),
  );
  await screen.findByText(en.requestEmail.queued);
  expect(mocks.retry).toHaveBeenCalledTimes(1);
});
it("does not report a no-op retry as queued", async () => {
  mocks.retry.mockResolvedValue({ queued: false });
  render(wrapper());
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.retrySend }),
  );
  await screen.findByText(en.requestEmail.retryUnchanged);
  expect(screen.queryByText(en.requestEmail.queued)).toBeNull();
});
it("pins decline reason/version through polling and reloads explicitly before a new appeal decision", async () => {
  query.data = { ...receipt, requestAppeal: appeal };
  const view = render(wrapper());
  const reasonLabel = screen
    .getByText(en.requestEmail.decisionReason)
    .closest("label");
  expect(reasonLabel).toBeTruthy();
  expect(reasonLabel?.className).toContain("label");
  expect(reasonLabel?.className).not.toContain("sr-only");
  expect(
    screen.getByRole("button", { name: en.requestEmail.decline }).className,
  ).toContain("btn-danger");
  fireEvent.change(
    screen.getByRole("textbox", {
      name: `${en.requestEmail.decisionReason} ${en.signupFields.required}`,
    }),
    { target: { value: "Reason for the first appeal only." } },
  );
  const newer = { ...appeal, id: "appeal_456", notice: { requestVersion: 3 } };
  query.data = { ...receipt, requestVersion: 3, requestAppeal: newer };
  view.rerender(wrapper());
  expect(screen.getByText(en.requestEmail.staleAppealDraft)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.decline }),
  );
  expect(mocks.decline).not.toHaveBeenCalled();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Reason for the first appeal only.",
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.reloadAppeal }),
  );
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(""),
  );
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Reason for the new appeal." },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.decline }),
  );
  await waitFor(() =>
    expect(mocks.decline).toHaveBeenCalledWith({
      ...source,
      appealId: newer.id,
      expectedReviewVersion: 0,
      reason: "Reason for the new appeal.",
    }),
  );
});
it("retains the original decision reason if explicit conflict reload fails", async () => {
  query.data = { ...receipt, requestAppeal: appeal };
  const view = render(wrapper());
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Retained original reason." },
  });
  query.data = { ...receipt, requestAppeal: { ...appeal, reviewVersion: 1 } };
  view.rerender(wrapper());
  mocks.refresh.mockResolvedValue({ error: new Error("Unavailable") });
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.reloadAppeal }),
  );
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Retained original reason.",
  );
  expect(screen.getByText(en.requestEmail.staleAppealDraft)).toBeTruthy();
});
it("conceals cached private appeal evidence after authoritative access revocation and later transport errors", async () => {
  query.data = { ...receipt, requestAppeal: appeal };
  const view = render(wrapper());
  expect(screen.getByText(appeal.body)).toBeTruthy();
  query.error = { data: { code: "FORBIDDEN" } };
  query.isSuccess = false;
  view.rerender(wrapper());
  await screen.findByText(en.requestEmail.denied);
  expect(screen.queryByText(appeal.body)).toBeNull();
  query.error = { data: { code: "INTERNAL_SERVER_ERROR" } };
  view.rerender(wrapper());
  expect(screen.queryByText(appeal.body)).toBeNull();
  expect(screen.getByText(en.requestEmail.denied)).toBeTruthy();
});


it("recovers a failed owning-queue refresh after a declined appeal without replaying the decision", async () => {
  query.data = { ...receipt, requestAppeal: appeal };
  const queueRefresh = vi.fn().mockRejectedValueOnce(new Error("Queue unavailable")).mockResolvedValue(undefined);
  render(<NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai"><RequestEmailStatus source={{ kind: "signup", id: "legacy" }} canApply refreshSignal={false} onDecisionRefresh={queueRefresh} /></NextIntlClientProvider>);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Synthetic decline reason" } });
  fireEvent.click(screen.getByRole("button", { name: en.requestEmail.decline }));
  await screen.findByText(en.requestEmail.reviewReadFailed);
  expect(mocks.decline).toHaveBeenCalledOnce();
  expect(queueRefresh).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: en.requestEmail.decline }));
  expect(mocks.decline).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: en.requestEmail.retryRead }));
  await screen.findByText(en.requestEmail.declined);
  expect(queueRefresh).toHaveBeenCalledTimes(2);
  expect(mocks.decline).toHaveBeenCalledOnce();
});

it("keeps in-flight backoff pinned across keystrokes/re-renders, steps only on completed polls, and refetches on idle resume (#1215)", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
  resetUserActivityForTest(Date.now());

  let lastRefetchInterval:
    | ((current: {
        state: {
          data?: { status?: string };
          dataUpdatedAt?: number;
          errorUpdatedAt?: number;
        };
      }) => number | false)
    | undefined;
  let currentDataUpdatedAt = 1_000;
  let currentErrorUpdatedAt = 0;

  query.data = {
    ...receipt,
    status: "PENDING",
    attempts: 1,
    requestAppeal: appeal,
  };
  mocks.query.mockImplementation(
    (
      _source: unknown,
      options?: {
        refetchInterval?: typeof lastRefetchInterval;
      },
    ) => {
      lastRefetchInterval = options?.refetchInterval;
      // Simulate TanStack Query's QueryObserver.setOptions() evaluating refetchInterval on every render.
      lastRefetchInterval?.({
        state: {
          data: query.data,
          dataUpdatedAt: currentDataUpdatedAt,
          errorUpdatedAt: currentErrorUpdatedAt,
        },
      });
      return query;
    },
  );

  render(wrapper());

  // Initial completed fetch starts at tier 0 (15s).
  expect(
    lastRefetchInterval?.({
      state: { data: { status: "PENDING" }, dataUpdatedAt: currentDataUpdatedAt },
    }),
  ).toBe(15_000);

  // Typing 10 characters into the decision-reason textarea triggers 10 re-renders
  // (and 10 QueryObserver.setOptions evaluations) without advancing dataUpdatedAt.
  const textarea = screen.getByRole("textbox");
  for (let i = 1; i <= 10; i++) {
    fireEvent.change(textarea, { target: { value: "x".repeat(i) } });
  }
  expect(
    lastRefetchInterval?.({
      state: { data: { status: "PENDING" }, dataUpdatedAt: currentDataUpdatedAt },
    }),
  ).toBe(15_000);

  // Only completed polls with new dataUpdatedAt or errorUpdatedAt timestamps advance the backoff tiers.
  currentDataUpdatedAt = 16_000;
  expect(
    lastRefetchInterval?.({
      state: {
        data: { status: "PENDING" },
        dataUpdatedAt: currentDataUpdatedAt,
        errorUpdatedAt: currentErrorUpdatedAt,
      },
    }),
  ).toBe(30_000);
  // A failed poll attempt (errorUpdatedAt advances while data stays PENDING) also backs off.
  currentErrorUpdatedAt = 46_000;
  expect(
    lastRefetchInterval?.({
      state: {
        data: { status: "SENDING" },
        dataUpdatedAt: currentDataUpdatedAt,
        errorUpdatedAt: currentErrorUpdatedAt,
      },
    }),
  ).toBe(60_000);
  currentDataUpdatedAt = 106_000;
  expect(
    lastRefetchInterval?.({
      state: {
        data: { status: "SENDING" },
        dataUpdatedAt: currentDataUpdatedAt,
        errorUpdatedAt: currentErrorUpdatedAt,
      },
    }),
  ).toBe(120_000);

  // Going idle pauses polling; returning active immediately refetches in-flight status.
  expect(mocks.refresh).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(IDLE_POLL_THRESHOLD_MS + 1_000);
  });
  expect(
    lastRefetchInterval?.({
      state: { data: { status: "SENDING" }, dataUpdatedAt: currentDataUpdatedAt },
    }),
  ).toBe(false);
  act(() => {
    resetUserActivityForTest(Date.now());
  });
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
});

it("keeps Decline enabled when reason is empty, shows inline FieldError + aria-invalid + focuses textarea on submit, and preserves busy/stale/error disabled guards (#1434)", async () => {
  query.data = { ...receipt, requestAppeal: appeal };
  const view = render(wrapper());

  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
  const declineButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.requestEmail.decline,
  });

  // Enabled at rest even when reason is empty, with no premature error shown.
  expect(declineButton.disabled).toBe(false);
  expect(textarea.getAttribute("aria-invalid")).toBeNull();
  expect(screen.queryByText(en.formValidation.enterReason)).toBeNull();
  expect(declineButton.closest("form")?.noValidate).toBe(true);

  // Clicking Decline with empty reason reveals FieldError, links aria-describedby, focuses textarea, and blocks mutation.
  fireEvent.click(declineButton);
  expect(mocks.decline).not.toHaveBeenCalled();
  const errorEl = screen
    .getByText(en.formValidation.enterReason)
    .closest("p")!;
  expect(errorEl.id).toBeTruthy();
  expect(textarea.getAttribute("aria-invalid")).toBe("true");
  expect(textarea.getAttribute("aria-describedby")).toBe(errorEl.id);
  expect(document.activeElement).toBe(textarea);

  // Whitespace-only reason remains invalid and keeps mutation blocked.
  fireEvent.change(textarea, { target: { value: "   " } });
  fireEvent.click(declineButton);
  expect(mocks.decline).not.toHaveBeenCalled();
  expect(textarea.getAttribute("aria-invalid")).toBe("true");

  // Entering a valid reason clears FieldError and aria-invalid.
  fireEvent.change(textarea, { target: { value: "Clear explanation." } });
  expect(screen.queryByText(en.formValidation.enterReason)).toBeNull();
  expect(textarea.getAttribute("aria-invalid")).toBeNull();

  // Read error disables Decline.
  query.error = new Error("Offline");
  view.rerender(wrapper());
  expect(declineButton.disabled).toBe(true);
  query.error = null;
  view.rerender(wrapper());
  expect(declineButton.disabled).toBe(false);

  // Stale draft disables Decline.
  query.data = {
    ...receipt,
    requestAppeal: { ...appeal, reviewVersion: appeal.reviewVersion + 1 },
  };
  view.rerender(wrapper());
  expect(declineButton.disabled).toBe(true);

  // Reloading current appeal clears stale draft and restores enabled Decline.
  mocks.refresh.mockResolvedValueOnce({ data: query.data, error: null });
  fireEvent.click(
    screen.getByRole("button", { name: en.requestEmail.reloadAppeal }),
  );
  await waitFor(() => expect(declineButton.disabled).toBe(false));

  // Pending write disables Decline.
  const pending = deferred<{ ok: boolean }>();
  mocks.decline.mockImplementationOnce(() => pending.promise);
  fireEvent.change(textarea, { target: { value: "Valid decline reason." } });
  fireEvent.click(declineButton);
  expect(declineButton.disabled).toBe(true);
  await act(async () => pending.resolve({ ok: true }));
});
