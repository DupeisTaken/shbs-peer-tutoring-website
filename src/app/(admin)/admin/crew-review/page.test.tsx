// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { createTestQueryClient } from "~/test/query-client";

const state = vi.hoisted(() => ({
  decideApp: vi.fn(),
  decideReq: vi.fn(),
  invalidateCrewRoster: vi.fn(),
  invalidateCrewApplications: vi.fn(),
  invalidateCrewRequests: vi.fn(),
  invalidateCrewIssuedCodes: vi.fn(),
  invalidateCrewSummary: vi.fn(),
  invalidateAccounts: vi.fn(),
  invalidateRegistrationCodes: vi.fn(),
  invalidateNavQueueCounts: vi.fn(),
  invalidateActivitySummary: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/admin/crew-review",
  useSearchParams: () => new URLSearchParams(),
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
        accounts: { invalidate: state.invalidateAccounts },
        registrationCodes: { invalidate: state.invalidateRegistrationCodes },
        navQueueCounts: { invalidate: state.invalidateNavQueueCounts },
        activitySummary: { invalidate: state.invalidateActivitySummary },
      },
    }),
    admin: {
      crewApplications: {
        useQuery: () => ({
          data: [
            {
              id: "app-1",
              name: "Casey Applicant",
              email: "casey@example.test",
              gradeLevel: 11,
              message: "Excited to join Crew.",
              createdAt: new Date("2026-09-10T00:00:00Z"),
            },
          ],
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      crewRequests: {
        useQuery: () => ({
          data: [
            {
              id: "req-1",
              kind: "REENTRY",
              member: "Riley Member",
              canonicalName: "Riley Member",
              username: "riley",
              reason: "Back on campus.",
              approvable: true,
              eligibleAt: null,
            },
          ],
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      crewIssuedCodes: {
        useQuery: () => ({
          data: [],
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      decideCrewApplication: {
        useMutation: () => ({
          mutateAsync: state.decideApp,
          isPending: false,
        }),
      },
      decideCrewRequest: {
        useMutation: () => ({
          mutateAsync: state.decideReq,
          isPending: false,
        }),
      },
    },
  },
}));

import CrewReviewPage from "./page";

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
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    },
  });
  state.decideApp.mockResolvedValue({ ok: true, code: "CREW5" });
  state.decideReq.mockResolvedValue({ ok: true });
  for (const spy of [
    state.invalidateCrewRoster,
    state.invalidateCrewApplications,
    state.invalidateCrewRequests,
    state.invalidateCrewIssuedCodes,
    state.invalidateCrewSummary,
    state.invalidateAccounts,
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

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <ReadOnlyProvider value={false}>
          <CrewReviewPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

it("invalidates registrationCodes, accounts, and activitySummary along with crew caches after deciding a crew application (#1117)", async () => {
  mount();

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
  expect(state.invalidateAccounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateRegistrationCodes).toHaveBeenCalledTimes(1);
  expect(state.invalidateNavQueueCounts).toHaveBeenCalledTimes(1);
  expect(state.invalidateActivitySummary).toHaveBeenCalledTimes(1);
});

it("styles Reject/Deny with btn-danger and uses neutral primary modals for Accept/Approve (#1055)", () => {
  mount();

  const acceptBtn = screen.getByRole("button", { name: en.admin.crew.accept });
  const rejectBtn = screen.getByRole("button", { name: en.admin.crew.reject });
  const approveBtn = screen.getByRole("button", {
    name: en.admin.crew.approve,
  });
  const denyBtn = screen.getByRole("button", { name: en.admin.crew.deny });

  expect(rejectBtn.className).toContain("btn-danger");
  expect(denyBtn.className).toContain("btn-danger");

  // Accept opens a neutral review modal with a primary confirm button
  fireEvent.click(acceptBtn);
  const acceptDialog = screen.getByRole("dialog");
  expect(acceptDialog.getAttribute("data-tone")).toBeNull();
  expect(acceptDialog.className).not.toContain("warning-surface");
  expect(
    within(acceptDialog).getByRole("button", { name: en.admin.crew.accept })
      .className,
  ).toContain("btn-primary");
  fireEvent.click(
    within(acceptDialog).getByRole("button", { name: en.actionReview.cancel }),
  );

  // Approve opens a neutral review modal with a primary confirm button
  fireEvent.click(approveBtn);
  const approveDialog = screen.getByRole("dialog");
  expect(approveDialog.getAttribute("data-tone")).toBeNull();
  expect(approveDialog.className).not.toContain("warning-surface");
  expect(
    within(approveDialog).getByRole("button", { name: en.admin.crew.approve })
      .className,
  ).toContain("btn-primary");
  fireEvent.click(
    within(approveDialog).getByRole("button", { name: en.actionReview.cancel }),
  );

  // Reject keeps warning framing and btn-danger confirmation
  fireEvent.click(rejectBtn);
  const rejectDialog = screen.getByRole("dialog");
  expect(rejectDialog.getAttribute("data-tone")).toBe("warning");
  expect(
    within(rejectDialog).getByRole("button", { name: en.admin.crew.reject })
      .className,
  ).toContain("btn-danger");
});
