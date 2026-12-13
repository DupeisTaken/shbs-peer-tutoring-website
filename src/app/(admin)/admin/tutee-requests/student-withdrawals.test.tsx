// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StudentWithdrawals } from "./student-withdrawals";
import { createTestQueryClient } from "~/test/query-client";
const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  loaded: true,
  error: null as null | { message: string; data?: { code?: string } },
  resolveOnSuccess: undefined as undefined | (() => Promise<void> | void),
  invalidateAdminRequests: vi.fn(),
  invalidateLegacyReviews: vi.fn(),
  invalidateRemovalRequests: vi.fn(),
  invalidateTutees: vi.fn(),
  invalidateTuteeStats: vi.fn(),
  invalidatePairings: vi.fn(),
  invalidateAccounts: vi.fn(),
  invalidateTuteeHistory: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
}));
vi.mock("@trpc/react-query", () => ({
  getQueryKey: () => ["withdrawal-test"],
}));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: () => "Sep 12, 2026, 14:30" }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      studentWorkflow: {
        adminRequests: { invalidate: mocks.invalidateAdminRequests },
        legacyReviews: { invalidate: mocks.invalidateLegacyReviews },
      },
      admin: {
        tuteeRemovalRequests: { invalidate: mocks.invalidateRemovalRequests },
        tutees: { invalidate: mocks.invalidateTutees },
        tuteeStats: { invalidate: mocks.invalidateTuteeStats },
        pairings: { invalidate: mocks.invalidatePairings },
        accounts: { invalidate: mocks.invalidateAccounts },
        navQueueCounts: { invalidate: mocks.invalidateNavQueueCounts },
        activitySummary: { invalidate: mocks.invalidateActivitySummary },
      },
      tuteeHistory: { invalidate: mocks.invalidateTuteeHistory },
    }),
    studentWorkflow: {
      adminRequests: {
        useQuery: () => ({
          error: mocks.error,
          isSuccess: mocks.loaded && !mocks.error,
          isFetching: false,
          data: mocks.loaded
            ? [
                {
                  name: "Survey Student",
                  reviews: [
                    {
                      id: "survey-review",
                      kind: "STUDENT_ABORT",
                      state: "PENDING",
                      createdAt: new Date(),
                      reason: "Personal reason",
                    },
                  ],
                },
              ]
            : undefined,
        }),
      },
      legacyReviews: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          data: [
            {
              id: "manual-review",
              name: "Manual Student",
              kind: "STUDENT_ABORT",
              state: "PENDING",
              createdAt: new Date(),
              reason: "Schedule changed",
            },
            {
              id: "schedule-review",
              name: "Schedule Only",
              kind: "SCHEDULE_CONFLICT",
              state: "PENDING",
              createdAt: new Date(),
            },
          ],
        }),
      },
      resolveReview: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => {
          mocks.resolveOnSuccess = opts?.onSuccess;
          return {
            mutate: mocks.mutate,
            mutateAsync: mocks.mutate,
          };
        },
      },
    },
  },
}));
vi.mock("~/app/_components/timed-action-dialog", () => ({
  TimedActionDialog: ({
    onConfirm,
  }: {
    onConfirm: (ticket: string) => void;
  }) => (
    <div role="dialog">
      <button onClick={() => onConfirm("timed-ticket")}>Confirm review</button>
    </div>
  ),
}));
let client: QueryClient;
beforeEach(() => {
  client = createTestQueryClient();
  mocks.loaded = true;
  mocks.error = null;
  mocks.resolveOnSuccess = undefined;
  mocks.mutate.mockClear();
  for (const spy of [
    mocks.invalidateAdminRequests,
    mocks.invalidateLegacyReviews,
    mocks.invalidateRemovalRequests,
    mocks.invalidateTutees,
    mocks.invalidateTuteeStats,
    mocks.invalidatePairings,
    mocks.invalidateAccounts,
    mocks.invalidateTuteeHistory,
    mocks.invalidateNavQueueCounts,
    mocks.invalidateActivitySummary,
  ]) {
    spy.mockReset().mockResolvedValue(undefined);
  }
});
afterEach(() => {
  cleanup();
  client.clear();
});
const page = () => (
  <QueryClientProvider client={client}>
    <StudentWithdrawals />
  </QueryClientProvider>
);
it("shows student withdrawal sources together while excluding schedule reviews", () => {
  render(page());
  expect(screen.getByText("Survey Student")).toBeTruthy();
  expect(screen.getByText("Manual Student")).toBeTruthy();
  expect(screen.queryByText("Schedule Only")).toBeNull();
  expect(
    screen.getByRole("heading", { name: "studentHeading 2" }),
  ).toBeTruthy();
  expect(screen.getAllByText(/effectiveOnApproval/)).toHaveLength(2);
});
it("defers approval until the existing timed confirmation returns its ticket", () => {
  render(page());
  fireEvent.click(
    within(screen.getByText("Survey Student").closest("article")!).getByRole(
      "button",
      { name: "approve" },
    ),
  );
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
  expect(mocks.mutate).toHaveBeenCalledWith({
    id: "survey-review",
    approve: true,
    ticket: "timed-ticket",
  });
});
it("defers a decline to the same timed review while keeping both decisions compact", () => {
  mocks.mutate.mockClear();
  render(page());
  const card = within(screen.getByText("Survey Student").closest("article")!);
  const approve = card.getByRole("button", { name: "approve" });
  const decline = card.getByRole("button", { name: "deny" });
  expect(approve.className).toContain("control-compact");
  expect(decline.className).toContain("control-compact");
  fireEvent.click(decline);
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Confirm review" }));
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith({
    id: "survey-review",
    approve: false,
    ticket: "timed-ticket",
  });
});

it("reports parent page readiness from both authorized feeds without passing records or writing decisions", () => {
  const onViewReadState = vi.fn();
  mocks.loaded = false;
  const show = () => (
    <QueryClientProvider client={client}>
      <StudentWithdrawals onViewReadState={onViewReadState} />
    </QueryClientProvider>
  );
  const view = render(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: false,
    denied: false,
  });
  mocks.loaded = true;
  view.rerender(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: true,
    denied: false,
  });
  mocks.error = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(show());
  expect(onViewReadState).toHaveBeenLastCalledWith({
    ready: false,
    denied: true,
  });
  expect(screen.queryByText("Survey Student")).toBeNull();
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("keeps cached withdrawal details concealed after denial until both reads recover", () => {
  const view = render(page());
  expect(screen.getByText("Survey Student")).toBeTruthy();
  mocks.error = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(page());
  expect(screen.queryByText("Survey Student")).toBeNull();
  mocks.error = { message: "Network unavailable" };
  view.rerender(page());
  expect(screen.queryByText("Survey Student")).toBeNull();
  expect(screen.queryByText("Manual Student")).toBeNull();
  mocks.error = null;
  view.rerender(page());
  expect(screen.getByText("Survey Student")).toBeTruthy();
  expect(screen.getByText("Manual Student")).toBeTruthy();
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("invalidates navQueueCounts, activitySummary, and withdrawal/tutee caches on resolveReview (#1117)", async () => {
  render(page());
  await act(async () => {
    await mocks.resolveOnSuccess?.();
  });
  for (const spy of [
    mocks.invalidateAdminRequests,
    mocks.invalidateLegacyReviews,
    mocks.invalidateRemovalRequests,
    mocks.invalidateTutees,
    mocks.invalidateTuteeStats,
    mocks.invalidatePairings,
    mocks.invalidateAccounts,
    mocks.invalidateTuteeHistory,
    mocks.invalidateNavQueueCounts,
    mocks.invalidateActivitySummary,
  ]) {
    expect(spy).toHaveBeenCalledTimes(1);
  }
});

it("recovers from a failed post-resolveReview cache refresh with a read-only Retry button", async () => {
  mocks.invalidateNavQueueCounts.mockRejectedValueOnce(
    new Error("Transient badge failure"),
  );
  render(page());
  await act(async () => {
    await mocks.resolveOnSuccess?.();
  });
  expect(screen.getByRole("alert")).toBeTruthy();
  const retryButton = screen.getByRole("button", { name: "retry" });
  fireEvent.click(retryButton);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(mocks.invalidateNavQueueCounts).toHaveBeenCalledTimes(2);
});
