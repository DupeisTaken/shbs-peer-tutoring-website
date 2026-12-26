// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { createTestQueryClient } from "~/test/query-client";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isSuccess: false,
  error: null as null | { message: string; data?: { approvalId?: string } },
  rooms: [
    { id: "r1", name: "Room 101" },
    { id: "r2", name: "Room 102" },
  ],
}));

vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: { patrolOrder: { invalidate: vi.fn() } },
    }),
    admin: {
      patrolOrder: {
        useQuery: () => ({
          data: mocks.rooms,
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      setPatrolOrder: {
        useMutation: () => ({
          mutate: mocks.mutate,
          reset: mocks.reset,
          isPending: false,
          isSuccess: mocks.isSuccess,
          error: mocks.error,
        }),
      },
    },
  },
}));

import { PatrolOrderSection } from "./patrol-order-section";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.isSuccess = false;
  mocks.error = null;
});

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <PatrolOrderSection />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

it("announces save success and errors via StatusToast and queued proposals via QueuedApprovalNotice (#1043)", () => {
  mocks.isSuccess = true;
  const view = mount();
  const status = screen.getByRole("status");
  expect(status.getAttribute("data-toast-tone")).toBe("success");
  expect(status.textContent).toContain(en.admin.crew.saved);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(mocks.reset).toHaveBeenCalledTimes(1);

  mocks.isSuccess = false;
  mocks.error = { message: "Patrol save failed" };
  view.rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <PatrolOrderSection />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  const alert = screen.getByRole("alert");
  expect(alert.getAttribute("data-toast-tone")).toBe("error");
  expect(alert.textContent).toContain("Patrol save failed");

  mocks.error = {
    message: "Queued",
    data: { approvalId: "approval-42" },
  };
  view.rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" messages={en}>
        <PatrolOrderSection />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(
    screen
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=approval-42");
});

it("wraps unspaced long room names inside the patrol order flex row without overflowing mobile viewports", () => {
  const longName =
    "VeryLongUnspacedRoomNameForMobileOverflowRegressionCheck101";
  mocks.rooms = [
    { id: "r1", name: longName },
    { id: "r2", name: "Room 102" },
  ];
  try {
    mount();
    const label = screen.getByText(longName);
    expect(label.className).toContain("min-w-0");
    expect(label.className).toContain("[overflow-wrap:anywhere]");
  } finally {
    mocks.rooms = [
      { id: "r1", name: "Room 101" },
      { id: "r2", name: "Room 102" },
    ];
  }
});
