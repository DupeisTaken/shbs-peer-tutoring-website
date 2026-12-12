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
import CrewReviewPage from "./page";

const state = vi.hoisted(() => ({
  decideApp: vi.fn(),
  decideReq: vi.fn(),
  invalidateCrewRoster: vi.fn(),
  invalidateCrewApplications: vi.fn(),
  invalidateCrewRequests: vi.fn(),
  invalidateCrewIssuedCodes: vi.fn(),
  invalidateCrewSummary: vi.fn(),
  invalidateRegistrationCodes: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        crewRoster: { invalidate: state.invalidateCrewRoster },
        crewApplications: { invalidate: state.invalidateCrewApplications },
        crewRequests: { invalidate: state.invalidateCrewRequests },
        crewIssuedCodes: { invalidate: state.invalidateCrewIssuedCodes },
        crewSummary: { invalidate: state.invalidateCrewSummary },
        registrationCodes: { invalidate: state.invalidateRegistrationCodes },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    admin: {
      crewApplications: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "crew-app-1",
              name: "Jordan Crew",
              email: "jordan@example.test",
              gradeLevel: "G11",
              reason: "Want to help patrol rooms",
              status: "PENDING",
              createdAt: new Date("2026-10-01T00:00:00Z"),
              reviewedAt: null,
              decisionNote: null,
            },
          ],
        }),
      },
      crewRequests: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "crew-req-1",
              kind: "OPT_OUT",
              reason: "Scheduling conflict",
              approvable: true,
              eligibleAt: new Date("2026-09-01T00:00:00Z"),
              createdAt: new Date("2026-09-01T00:00:00Z"),
              user: { id: "u-crew", name: "Casey Crew", username: "casey" },
            },
          ],
        }),
      },
      crewIssuedCodes: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [],
        }),
      },
      decideCrewApplication: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.decideApp,
        }),
      },
      decideCrewRequest: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.decideReq,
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
  state.decideApp.mockResolvedValue({ ok: true, code: "CREW5" });
  state.decideReq.mockResolvedValue({ ok: true });
  for (const spy of [
    state.invalidateCrewRoster,
    state.invalidateCrewApplications,
    state.invalidateCrewRequests,
    state.invalidateCrewIssuedCodes,
    state.invalidateCrewSummary,
    state.invalidateRegistrationCodes,
    state.invalidateNavQueueCounts,
    state.invalidateActivitySummary,
  ]) {
    spy.mockResolvedValue(undefined);
  }
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("invalidates registrationCodes and activitySummary along with crew caches after deciding a crew application (#1117)", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <ReadOnlyProvider value={false}>
          <CrewReviewPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.admin.crew.accept }),
  );
  const dialog = screen.getByRole("dialog");
  advanceDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.crew.accept }),
  );

  await waitFor(() =>
    expect(state.invalidateCrewApplications).toHaveBeenCalledTimes(1),
  );
  expect(state.invalidateCrewRoster).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewRequests).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewIssuedCodes).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewSummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateRegistrationCodes).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});
