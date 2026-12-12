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
import CrewRosterPage from "./page";

const state = vi.hoisted(() => ({
  setStatus: vi.fn(),
  removeCrew: vi.fn(),
  invalidateCrewRoster: vi.fn(),
  invalidateCrewSummary: vi.fn(),
  invalidateAccounts: vi.fn(),
  invalidateCrewRequests: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        crewRoster: { invalidate: state.invalidateCrewRoster },
        crewSummary: { invalidate: state.invalidateCrewSummary },
        accounts: { invalidate: state.invalidateAccounts },
        crewRequests: { invalidate: state.invalidateCrewRequests },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    account: {
      me: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: { id: "head-1", role: "HEAD" },
        }),
      },
    },
    admin: {
      crewRoster: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "crew-u1",
              name: "Morgan Crew",
              canonicalName: "Morgan Crew",
              username: "morgan",
              email: "morgan@example.test",
              role: "CREW",
              status: "ACTIVE",
              crewOnly: true,
              tutor: null,
              patrols: 3,
              hours: 4.5,
            },
          ],
        }),
      },
      setCrewStatus: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.setStatus,
        }),
      },
      deleteCrewMember: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.removeCrew,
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
  state.setStatus.mockResolvedValue({ ok: true });
  state.removeCrew.mockResolvedValue({ ok: true });
  for (const spy of [
    state.invalidateCrewRoster,
    state.invalidateCrewSummary,
    state.invalidateAccounts,
    state.invalidateCrewRequests,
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

it("invalidates accounts, crewRequests, navQueueCounts, and activitySummary after setCrewStatus (#1117)", async () => {
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <ReadOnlyProvider value={false}>
          <CrewRosterPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.admin.crew.softRemove }),
  );
  const dialog = screen.getByRole("dialog");
  advanceDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.crew.softRemove }),
  );

  await waitFor(() =>
    expect(state.invalidateCrewRoster).toHaveBeenCalledTimes(1),
  );
  expect(state.invalidateCrewSummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateAccounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewRequests).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});
