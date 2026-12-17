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

const state = vi.hoisted((): {
  status: "ACTIVE" | "INACTIVE" | "OPTED_OUT";
  profileVersion: number | undefined;
  rosterError: null | { message: string };
  setStatus: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
  setStatusError: null | {
    message: string;
    data?: { code?: string; approvalId?: string };
  };
  resetSetStatus: ReturnType<typeof vi.fn<() => void>>;
  removeCrew: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
  invalidateCrewRoster: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateCrewSummary: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateAccounts: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateCrewRequests: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateNavQueueCounts: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateActivitySummary: ReturnType<typeof vi.fn<() => Promise<void>>>;
} => ({
  status: "ACTIVE",
  profileVersion: 4,
  rosterError: null,
  setStatus: vi.fn(),
  setStatusError: null,
  resetSetStatus: vi.fn(),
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
          isSuccess: !state.rosterError,
          isFetching: false,
          error: state.rosterError,
          refetch: vi.fn().mockResolvedValue({ isSuccess: true }),
          data: [
            {
              id: "crew-u1",
              name: "Morgan Crew",
              canonicalName: "Morgan Crew",
              username: "morgan",
              email: "morgan@example.test",
              role: "CREW",
              status: state.status,
              ...(state.profileVersion !== undefined
                ? { profileVersion: state.profileVersion }
                : {}),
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
          error: state.setStatusError,
          reset: state.resetSetStatus,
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
  state.status = "ACTIVE";
  state.profileVersion = 4;
  state.rosterError = null;
  state.setStatusError = null;
  state.resetSetStatus.mockImplementation(() => {
    state.setStatusError = null;
  });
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
  expect(state.setStatus).toHaveBeenCalledExactlyOnceWith({
    userId: "crew-u1",
    status: "INACTIVE",
    expectedProfileVersion: 4,
    expectedStatus: "ACTIVE",
  });
  expect(state.invalidateCrewSummary).toHaveBeenCalledTimes(1);
  expect(state.invalidateAccounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateCrewRequests).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});

it.each(["INACTIVE", "OPTED_OUT"] as const)(
  "captures baseline expectedProfileVersion and expectedStatus (%s) on crew enable even across background refetches (#1274)",
  async (initialStatus) => {
    state.status = initialStatus;
    state.profileVersion = 7;
    const renderPage = () => (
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
      </QueryClientProvider>
    );
    const view = render(renderPage());

    fireEvent.click(
      screen.getByRole("button", { name: en.admin.crew.enable }),
    );
    const dialog = screen.getByRole("dialog");

    // Background refetch advances profileVersion and changes status while dialog is open.
    state.profileVersion = 12;
    state.status = "ACTIVE";
    view.rerender(renderPage());

    advanceDelay();
    fireEvent.click(
      within(dialog).getByRole("button", { name: en.admin.crew.enable }),
    );

    await waitFor(() =>
      expect(state.setStatus).toHaveBeenCalledExactlyOnceWith({
        userId: "crew-u1",
        status: "ACTIVE",
        expectedProfileVersion: 7,
        expectedStatus: initialStatus,
      }),
    );
  },
);

it("surfaces CONFLICT recovery on CrewPage with pinned retry and read-only Refresh list after closing modal (#1274)", async () => {
  const conflict = Object.assign(
    new Error("This changed since you loaded it — refresh and try again."),
    { data: { code: "CONFLICT" } },
  );
  state.setStatus.mockRejectedValue(conflict);
  const renderPage = () => (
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
    </QueryClientProvider>
  );
  const view = render(renderPage());

  fireEvent.click(
    screen.getByRole("button", { name: en.admin.crew.softRemove }),
  );
  const dialog = screen.getByRole("dialog");

  state.profileVersion = 9;
  view.rerender(renderPage());

  advanceDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.crew.softRemove }),
  );
  await waitFor(() =>
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "This changed since you loaded it",
    ),
  );
  expect(state.setStatus).toHaveBeenCalledWith({
    userId: "crew-u1",
    status: "INACTIVE",
    expectedProfileVersion: 4,
    expectedStatus: "ACTIVE",
  });

  // In-modal retry MUST keep baseline 4 (never adopt background version 9).
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.admin.crew.softRemove }),
  );
  await waitFor(() => expect(state.setStatus).toHaveBeenCalledTimes(2));
  expect(state.setStatus).toHaveBeenLastCalledWith({
    userId: "crew-u1",
    status: "INACTIVE",
    expectedProfileVersion: 4,
    expectedStatus: "ACTIVE",
  });

  // Closing the modal exposes read-only Refresh list recovery on the page.
  state.setStatusError = {
    message: conflict.message,
    data: { code: "CONFLICT" },
  };
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.actionReview.cancel }),
  );
  view.rerender(renderPage());

  // Failed secondary invalidation keeps recovery visible without clearing or replaying setCrewStatus.
  state.invalidateAccounts.mockRejectedValueOnce(new Error("Read failed"));
  fireEvent.click(
    screen.getByRole("button", { name: en.actionReview.retry }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      en.managementRecovery.refreshFailed.replace(
        "{section}",
        en.admin.crew.rosterHeading,
      ),
    ),
  );
  expect(state.resetSetStatus).toHaveBeenCalledTimes(1);
  expect(state.setStatus).toHaveBeenCalledTimes(2);

  // Subsequent Refresh list succeeds and clears the conflict notice without replaying.
  fireEvent.click(
    screen.getByRole("button", { name: en.actionReview.retry }),
  );
  await waitFor(() => expect(state.invalidateCrewRoster).toHaveBeenCalledTimes(2));
  expect(state.resetSetStatus).toHaveBeenCalledTimes(2);
  expect(state.setStatus).toHaveBeenCalledTimes(2);
});

it("forwards expectedProfileVersion: 0 when crew member profileVersion is 0 (#1274)", async () => {
  state.status = "ACTIVE";
  state.profileVersion = 0;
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
    expect(state.setStatus).toHaveBeenCalledExactlyOnceWith({
      userId: "crew-u1",
      status: "INACTIVE",
      expectedProfileVersion: 0,
      expectedStatus: "ACTIVE",
    }),
  );
});

it("avoids duplicate refresh alerts when crewRoster fails during conflict recovery and clears CONFLICT via QueryFeedback Retry (#1274)", async () => {
  state.setStatusError = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  const renderPage = () => (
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
    </QueryClientProvider>
  );
  const view = render(renderPage());

  state.invalidateCrewRoster.mockImplementationOnce(() => {
    state.rosterError = { message: "Roster refresh failed" };
    return Promise.reject(new Error("Roster refresh failed"));
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.actionReview.retry }),
  );
  await waitFor(() => expect(state.invalidateCrewRoster).toHaveBeenCalledTimes(1));
  view.rerender(renderPage());

  // Only one alert (QueryFeedback) should be visible — no duplicate conflict refresh banner.
  expect(screen.getAllByRole("alert")).toHaveLength(1);

  // Clicking QueryFeedback Retry runs full refreshReviewed and clears CONFLICT on success.
  state.rosterError = null;
  fireEvent.click(
    screen.getByRole("button", {
      name: en.managementRecovery.retry.replace(
        "{section}",
        en.admin.crew.rosterHeading,
      ),
    }),
  );
  await waitFor(() => expect(state.invalidateCrewRoster).toHaveBeenCalledTimes(2));
  expect(state.resetSetStatus).toHaveBeenCalledTimes(1);
  expect(state.setStatus).not.toHaveBeenCalled();
});
