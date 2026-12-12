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
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { createTestQueryClient } from "~/test/query-client";
import TutorRequestsPage from "./page";

const state = vi.hoisted(() => ({
  decideMutateAsync: vi.fn(),
  requeueMutateAsync: vi.fn(),
  invalidateTutorRequests: vi.fn(),
  invalidateTutors: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
  invalidateTutorMe: vi.fn(),
  invalidateMyStatusRequest: vi.fn(),
  invalidateTutees: vi.fn(),
  invalidatePairings: vi.fn(),
  invalidatePendingSignupCount: vi.fn(),
  invalidateStudentWorkflow: vi.fn(),
  invalidateStudentMe: vi.fn(),
  invalidateMyPairings: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        tutorRequests: { invalidate: state.invalidateTutorRequests },
        tutors: { invalidate: state.invalidateTutors },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
        tutees: { invalidate: state.invalidateTutees },
        pairings: { invalidate: state.invalidatePairings },
        pendingSignupCount: { invalidate: state.invalidatePendingSignupCount },
      },
      tutor: {
        me: { invalidate: state.invalidateTutorMe },
        myStatusRequest: { invalidate: state.invalidateMyStatusRequest },
        myPairings: { invalidate: state.invalidateMyPairings },
      },
      studentWorkflow: { invalidate: state.invalidateStudentWorkflow },
      student: { me: { invalidate: state.invalidateStudentMe } },
    }),
    admin: {
      tutorRequests: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "req-1",
              kind: "OPT_OUT",
              reason: "Busy schedule",
              approvable: true,
              eligibleAt: new Date("2026-09-01T00:00:00Z"),
              affectedTutees: 2,
              tutor: { id: "tutor-1", englishName: "Alice Tutor" },
            },
          ],
        }),
      },
      decideTutorRequest: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.decideMutateAsync,
        }),
      },
      requeueTutorTutees: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.requeueMutateAsync,
        }),
      },
    },
  },
}));

let perfNow = 1_000;
const advanceDelay = () => {
  perfNow += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  state.decideMutateAsync.mockResolvedValue({ ok: true });
  state.requeueMutateAsync.mockResolvedValue({ ok: true });
  for (const spy of [
    state.invalidateTutorRequests,
    state.invalidateTutors,
    state.invalidateNavQueueCounts,
    state.invalidateActivitySummary,
    state.invalidateTutorMe,
    state.invalidateMyStatusRequest,
    state.invalidateTutees,
    state.invalidatePairings,
    state.invalidatePendingSignupCount,
    state.invalidateStudentWorkflow,
    state.invalidateStudentMe,
    state.invalidateMyPairings,
  ]) {
    spy.mockResolvedValue(undefined);
  }
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("invalidates cross-view caches after deciding a tutor request and after requeuing tutees (#1088)", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <ReadOnlyProvider value={false}>
          <TutorRequestsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  // 1. Approve opt-out request
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.tutorRequests.approve }),
  );
  const decideDialog = screen.getByRole("dialog");
  advanceDelay();
  fireEvent.click(
    within(decideDialog).getByRole("button", {
      name: en.admin.tutorRequests.approve,
    }),
  );
  await waitFor(() =>
    expect(state.invalidateTutorRequests).toHaveBeenCalledTimes(1),
  );
  expect(state.invalidateTutors).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateTutorMe).toHaveBeenCalledTimes(1);
  expect(state.invalidateMyStatusRequest).toHaveBeenCalledTimes(1);

  // 2. Requeue affected tutees
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.tutorRequests.requeueConfirm }),
  );
  const requeueDialog = screen.getByRole("dialog");
  fireEvent.change(
    within(requeueDialog).getByLabelText(
      new RegExp(`^${en.actionReview.reasonLabel}`),
    ),
    { target: { value: "Re-match affected students" } },
  );
  advanceDelay();
  fireEvent.click(
    within(requeueDialog).getByRole("button", {
      name: en.admin.tutorRequests.requeueConfirm,
    }),
  );
  await waitFor(() =>
    expect(state.invalidateTutorRequests).toHaveBeenCalledTimes(2),
  );
  expect(state.invalidateTutees).toHaveBeenCalledTimes(1);
  expect(state.invalidatePairings).toHaveBeenCalledTimes(1);
  expect(state.invalidatePendingSignupCount).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(2);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(2);
  expect(state.invalidateStudentWorkflow).toHaveBeenCalledTimes(1);
  expect(state.invalidateStudentMe).toHaveBeenCalledTimes(1);
  expect(state.invalidateMyPairings).toHaveBeenCalledTimes(1);
});
