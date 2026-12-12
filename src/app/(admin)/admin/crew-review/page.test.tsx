// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import { createTestQueryClient } from "~/test/query-client";

const mocks = vi.hoisted(() => ({
  decideApp: vi.fn(),
  decideReq: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/admin/crew-review",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        crewApplications: { invalidate: vi.fn() },
        crewRequests: { invalidate: vi.fn() },
        crewIssuedCodes: { invalidate: vi.fn() },
        crewMembers: { invalidate: vi.fn() },
        registrationCodes: { invalidate: vi.fn() },
        navCounts: { invalidate: vi.fn() },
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
          mutateAsync: mocks.decideApp,
          isPending: false,
        }),
      },
      decideCrewRequest: {
        useMutation: () => ({
          mutateAsync: mocks.decideReq,
          isPending: false,
        }),
      },
    },
  },
}));

import CrewReviewPage from "./page";

beforeEach(() => {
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
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <CrewReviewPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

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
