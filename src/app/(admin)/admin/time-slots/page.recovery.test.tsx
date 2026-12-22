/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClientProvider } from "@tanstack/react-query";
import messages from "../../../../../messages/en.json";
import TimeSlotsPage from "./page";
import { createTestQueryClient } from "~/test/query-client";

const DEFAULT_SLOT = {
  id: "slot-1",
  label: "Monday",
  dayOfWeek: 1,
  startMin: 900,
  endMin: 960,
  active: true,
};

const state = vi.hoisted(() => ({
  slotsData: [
    {
      id: "slot-1",
      label: "Monday",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      active: true,
    },
  ],
  slotsError: null as Error | null,
  refetch: vi.fn(),
  mutate: vi.fn(),
  updateReset: vi.fn(),
  create: vi.fn(),
  createReset: vi.fn(),
  reviewOpen: vi.fn(),
  invalidate: vi.fn(),
  onCreateSuccess: null as null | (() => Promise<void>),
  onCreateSettled: null as null | (() => void),
  onSuccess: null as null | (() => Promise<void>),
  onError: null as null | ((err: { message: string; data?: { code?: string } }) => void),
  onSettled: null as null | (() => void),
  createError: null as { message: string; data?: { approvalId?: string } } | null,
  updateError: null as { message: string; data?: { code?: string; approvalId?: string } } | null,
}));
vi.mock("~/app/_components/read-only", () => ({ useReadOnly: () => false }));
vi.mock("~/app/_components/ui/action-review", () => ({
  useActionReview: () => ({
    dialog: null,
    blocked: () => false,
    open: state.reviewOpen,
  }),
}));
vi.mock("~/trpc/react", () => {
  const target = { invalidate: state.invalidate };
  return {
    api: {
      useUtils: () => ({
        admin: {
          timeSlots: target,
          pairings: target,
          assignmentWorkloads: target,
        },
        tutor: {
          myPairings: target,
          schedule: target,
          workloadPreference: target,
        },
        student: { me: target },
        studentWorkflow: { mine: target },
        pairingGroups: { mine: target },
        notification: { list: target, unreadCount: target },
      }),
      admin: {
        timeSlots: {
          useQuery: () => ({
            data: state.slotsData,
            error: state.slotsError,
            isSuccess: !state.slotsError,
            refetch: state.refetch,
          }),
        },
        createTimeSlot: {
          useMutation: (options: {
            onSuccess: () => Promise<void>;
            onSettled: () => void;
          }) => {
            state.onCreateSuccess = options.onSuccess;
            state.onCreateSettled = options.onSettled;
            return {
              mutate: state.create,
              reset: state.createReset,
              isPending: false,
              error: state.createError,
            };
          },
        },
        updateTimeSlot: {
          useMutation: (options: {
            onSuccess: () => Promise<void>;
            onError?: (err: { message: string; data?: { code?: string } }) => void;
            onSettled: () => void;
          }) => {
            state.onSuccess = options.onSuccess;
            state.onError = options.onError ?? null;
            state.onSettled = options.onSettled;
            return {
              mutate: state.mutate,
              isPending: false,
              reset: state.updateReset,
              error: state.updateError,
            };
          },
        },
        deleteTimeSlot: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      },
    },
  };
});
beforeEach(() => {
  state.slotsData = [{ ...DEFAULT_SLOT }];
  state.slotsError = null;
  state.refetch.mockReset().mockImplementation(async () => ({
    isSuccess: true,
    isError: false,
    data: state.slotsData,
  }));
  state.mutate.mockReset();
  state.updateReset.mockReset().mockImplementation(() => {
    state.updateError = null;
  });
  state.createReset.mockReset().mockImplementation(() => {
    state.createError = null;
  });
  state.createError = null;
  state.updateError = null;
  state.reviewOpen.mockReset();
  state.create.mockReset().mockImplementation(() => {
    void state.onCreateSuccess?.().finally(() => state.onCreateSettled?.());
  });
  state.invalidate.mockReset().mockResolvedValue(undefined);
  state.mutate.mockImplementation(() => {
    void state.onSuccess?.().finally(() => state.onSettled?.());
  });
});
afterEach(cleanup);
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={createTestQueryClient()}>
    <NextIntlClientProvider locale="en" messages={messages}>
      {children}
    </NextIntlClientProvider>
  </QueryClientProvider>
);

it("recovers a committed catalog allocation using reads only and locks further edits until synchronized", async () => {
  state.invalidate.mockRejectedValueOnce(new Error("Schedule read failed"));
  render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = screen.getByRole("dialog");
  const label = within(dialog).getByLabelText<HTMLInputElement>(
    messages.admin.timeslots.label,
  );
  fireEvent.change(label, { target: { value: "Accepted Monday" } });
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.admin.timeslots.save,
    }),
  );
  await screen.findByText(messages.roomAllocation.savedRefreshFailed);
  // Accepted writes retain their editor and draft while recovery only repeats reads.
  expect(screen.getByRole("dialog")).toBe(dialog);
  expect(label.value).toBe("Accepted Monday");
  expect(label.matches(":disabled")).toBe(true);
  const save = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: messages.admin.timeslots.save,
  });
  expect(save.disabled).toBe(true);
  fireEvent.click(save);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Edit: Monday" })
      .disabled,
  ).toBe(true);
  expect(state.invalidate).toHaveBeenCalledTimes(11);
  // Closing the accepted editor must not expose a destructive write while its
  // schedule/allocation readers are still unsynchronized.
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.admin.timeslots.cancel,
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.admin.timeslots.delete,
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: messages.roomAllocation.retryRefresh }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Edit: Monday" })
        .disabled,
    ).toBe(false),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(state.invalidate).toHaveBeenCalledTimes(22);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  expect(state.create).not.toHaveBeenCalled();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.admin.timeslots.delete,
    }).disabled,
  ).toBe(false);
});

it("retains a committed creation until read-only refresh succeeds without creating twice", async () => {
  state.invalidate.mockRejectedValueOnce(new Error("Group read failed"));
  render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.timeslots.addSlot }),
  );
  const dialog = screen.getByRole("dialog");
  const label = within(dialog).getByLabelText<HTMLInputElement>(
    messages.admin.timeslots.label,
  );
  fireEvent.change(label, { target: { value: "Accepted new slot" } });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.admin.timeslots.addSlot,
    }),
  );
  await within(dialog).findByText(messages.roomAllocation.savedRefreshFailed);
  expect(label.value).toBe("Accepted new slot");
  expect(label.matches(":disabled")).toBe(true);
  // Programmatic form submission must also respect the accepted-write lock.
  fireEvent.submit(label.closest("form")!);
  expect(state.create).toHaveBeenCalledTimes(1);
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.roomAllocation.retryRefresh,
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(state.create).toHaveBeenCalledTimes(1);
  expect(state.mutate).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.timeslots.addSlot }),
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(
      messages.admin.timeslots.label,
    ).value,
  ).toBe("");
});

it("admits only one same-tick catalog save", () => {
  state.mutate.mockImplementation(() => undefined);
  render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const save = within(screen.getByRole("dialog")).getByRole("button", {
    name: messages.admin.timeslots.save,
  });
  fireEvent.click(save);
  fireEvent.click(save);
  expect(state.mutate).toHaveBeenCalledTimes(1);
  // No pending rerender is supplied by this mock: the feature admission ref
  // must also prevent a second destructive review in that same tick.
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.timeslots.delete,
    }),
  );
  expect(state.reviewOpen).not.toHaveBeenCalled();
});

it("retains the edited clocks and history scope after a rejected timetable save", () => {
  state.mutate.mockImplementation(() => {
    state.updateError = {
      message: "A future tutor conflict still needs review.",
    };
    state.onSettled?.();
  });
  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.start), {
    target: { value: "15:10" },
  });
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.end), {
    target: { value: "16:10" },
  });
  fireEvent.click(
    dialog.getByRole("checkbox", {
      name: messages.admin.timeslots.preserveHistory,
    }),
  );
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  view.rerender(<TimeSlotsPage />);
  expect(dialog.getByRole("alert").textContent).toBe(
    "A future tutor conflict still needs review.",
  );
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.start)
      .value,
  ).toBe("15:10");
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.end).value,
  ).toBe("16:10");
  expect(
    dialog.getByRole<HTMLInputElement>("checkbox", {
      name: messages.admin.timeslots.preserveHistory,
    }).checked,
  ).toBe(false);
  // A retry remains an explicit save of the retained scope and clock draft.
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenCalledTimes(2);
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      id: "slot-1",
      startMin: 910,
      endMin: 970,
      preserveHistory: false,
      expectedSlot: {
        label: "Monday",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    }),
  );
  expect(state.invalidate).not.toHaveBeenCalled();
});

it("captures expectedSlot on edit open and keeps it pinned across background refetches (#1316)", () => {
  state.mutate.mockImplementation(() => {
    state.onSettled?.();
  });
  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.label), {
    target: { value: "Monday Draft" },
  });
  fireEvent.click(
    dialog.getByRole("checkbox", { name: messages.admin.timeslots.colActive }),
  );

  // Background refetch updates the slot on the server while the modal is open.
  state.slotsData = [
    {
      id: "slot-1",
      label: "Server Monday",
      dayOfWeek: 3,
      startMin: 930,
      endMin: 990,
      active: false,
    },
  ];
  view.rerender(<TimeSlotsPage />);

  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.label)
      .value,
  ).toBe("Monday Draft");
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.start)
      .value,
  ).toBe("15:00");

  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenCalledWith({
    id: "slot-1",
    label: "Monday Draft",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
    active: false,
    preserveHistory: true,
    expectedSlot: {
      label: "Monday",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      active: true,
    },
  });
});

it("keeps original expectedSlot on CONFLICT retry and replaces draft + baseline only after explicit Reload succeeds (#1316)", async () => {
  const conflictError = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  state.mutate.mockImplementation(() => {
    state.updateError = conflictError;
    state.onError?.(conflictError);
    state.onSettled?.();
  });

  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.label), {
    target: { value: "My Local Edit" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );

  // Newer server state arrives in the background after CONFLICT.
  const remoteSlot = {
    id: "slot-1",
    label: "Other Admin Slot",
    dayOfWeek: 2,
    startMin: 960,
    endMin: 1020,
    active: false,
  };
  state.slotsData = [remoteSlot];
  view.rerender(<TimeSlotsPage />);

  expect(dialog.getByRole("alert").textContent).toContain(
    messages.errorRecovery.conflict,
  );
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.label)
      .value,
  ).toBe("My Local Edit");

  // Retry Save without Reload must STILL send the original baseline, never the refetched slot.
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenCalledTimes(2);
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      label: "My Local Edit",
      expectedSlot: {
        label: "Monday",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    }),
  );

  // Failed Reload retains the draft, conflict notice, and original expectedSlot.
  state.refetch.mockResolvedValueOnce({
    isSuccess: false,
    isError: true,
    error: new Error("Network down"),
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.profileCompletion.reload }),
  );
  await dialog.findByText(
    messages.managementRecovery.refreshFailed.replace(
      "{section}",
      messages.admin.timeslots.title,
    ),
  );
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.label)
      .value,
  ).toBe("My Local Edit");
  // Retrying Save immediately after a failed Reload still sends the original baseline.
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenCalledTimes(3);
  expect(state.mutate).toHaveBeenLastCalledWith(
    expect.objectContaining({
      expectedSlot: {
        label: "Monday",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      },
    }),
  );

  // Successful Reload replaces both draft and expectedSlot from fresh server state.
  state.refetch.mockResolvedValueOnce({
    isSuccess: true,
    isError: false,
    data: [remoteSlot],
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.profileCompletion.reload }),
  );
  await waitFor(() =>
    expect(
      dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.label)
        .value,
    ).toBe("Other Admin Slot"),
  );
  view.rerender(<TimeSlotsPage />);
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.start)
      .value,
  ).toBe("16:00");
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.end).value,
  ).toBe("17:00");
  expect(
    dialog.getByRole<HTMLInputElement>("checkbox", {
      name: messages.admin.timeslots.colActive,
    }).checked,
  ).toBe(false);
  expect(dialog.queryByRole("alert")).toBeNull();

  // Subsequent Save sends the freshly reloaded expectedSlot.
  state.mutate.mockImplementation(() => {
    state.onSettled?.();
  });
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.label), {
    target: { value: "Merged Slot" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenLastCalledWith({
    id: "slot-1",
    label: "Merged Slot",
    dayOfWeek: 2,
    startMin: 960,
    endMin: 1020,
    active: false,
    preserveHistory: true,
    expectedSlot: {
      label: "Other Admin Slot",
      dayOfWeek: 2,
      startMin: 960,
      endMin: 1020,
      active: false,
    },
  });
});

it("closes the edit modal cleanly on Reload when the slot was deleted concurrently (#1316)", async () => {
  const notFoundError = {
    message: "Not found",
    data: { code: "NOT_FOUND" },
  };
  state.mutate.mockImplementation(() => {
    state.updateError = notFoundError;
    state.onError?.(notFoundError);
    state.onSettled?.();
  });

  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  view.rerender(<TimeSlotsPage />);
  expect(dialog.getByRole("alert").textContent).toContain(
    messages.errorRecovery.notFound,
  );

  state.slotsData = [];
  state.refetch.mockResolvedValueOnce({
    isSuccess: true,
    isError: false,
    data: [],
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.profileCompletion.reload }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps Edit CONFLICT recovery visible even when a prior Create queued an approval, and blocks same-tick Save during Reload (#1316)", async () => {
  state.createError = {
    message: "Queued",
    data: { approvalId: "approval-create-1" },
  };
  const conflictError = {
    message: "This changed since you loaded it",
    data: { code: "CONFLICT" },
  };
  state.mutate.mockImplementation(() => {
    state.updateError = conflictError;
    state.onError?.(conflictError);
    state.onSettled?.();
  });

  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  view.rerender(<TimeSlotsPage />);

  expect(dialog.getByRole("alert").textContent).toContain(
    messages.errorRecovery.conflict,
  );
  expect(dialog.queryByText(messages.approvals.queuedBody)).toBeNull();
  let resolveRefetch!: (val: {
    isSuccess: true;
    isError: false;
    data: typeof state.slotsData;
  }) => void;
  state.refetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRefetch = resolve;
      }),
  );

  // Same-tick Reload + Save must not admit Save while Reload is in flight.
  fireEvent.click(
    dialog.getByRole("button", { name: messages.profileCompletion.reload }),
  );
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  expect(state.mutate).toHaveBeenCalledTimes(1);

  resolveRefetch({
    isSuccess: true,
    isError: false,
    data: state.slotsData,
  });
  await waitFor(() =>
    expect(
      dialog.getByRole<HTMLButtonElement>("button", {
        name: messages.admin.timeslots.save,
      }).disabled,
    ).toBe(false),
  );
});

it("avoids duplicate refreshFailed banners when failed Reload sets slots.error and clears reloadEditFailed via QueryFeedback Retry (#1316)", async () => {
  const conflictError = {
    message: "This changed since you loaded it",
    data: { code: "CONFLICT" },
  };
  state.mutate.mockImplementation(() => {
    state.updateError = conflictError;
    state.onError?.(conflictError);
    state.onSettled?.();
  });

  const view = render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(messages.admin.timeslots.label), {
    target: { value: "Retained Draft" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  view.rerender(<TimeSlotsPage />);

  // Failed Reload sets query error (matching real TanStack Query behavior).
  state.refetch.mockImplementationOnce(async () => {
    state.slotsError = new Error("Offline");
    return {
      isSuccess: false,
      isError: true,
      error: state.slotsError,
    };
  });
  fireEvent.click(
    dialog.getByRole("button", { name: messages.profileCompletion.reload }),
  );
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(1));
  view.rerender(<TimeSlotsPage />);

  const expectedRefreshMsg = messages.managementRecovery.refreshFailed.replace(
    "{section}",
    messages.admin.timeslots.title,
  );
  // Only ONE refresh-failed banner renders inside the modal (no duplicate notice).
  expect(dialog.getAllByText(expectedRefreshMsg)).toHaveLength(1);

  // Clicking Retry Time Slots in readFeedback clears both slots.error and reloadEditFailed.
  state.refetch.mockImplementationOnce(async () => {
    state.slotsError = null;
    return {
      isSuccess: true,
      isError: false,
      data: state.slotsData,
    };
  });
  fireEvent.click(
    dialog.getByRole("button", {
      name: messages.managementRecovery.retry.replace(
        "{section}",
        messages.admin.timeslots.title,
      ),
    }),
  );
  await waitFor(() => expect(state.refetch).toHaveBeenCalledTimes(2));
  view.rerender(<TimeSlotsPage />);

  expect(dialog.queryByText(expectedRefreshMsg)).toBeNull();
  expect(
    dialog.getByLabelText<HTMLInputElement>(messages.admin.timeslots.label)
      .value,
  ).toBe("Retained Draft");
});

it("admits only one same-tick Retry refresh on failed post-save synchronization (#1316)", async () => {
  state.invalidate.mockRejectedValueOnce(new Error("Schedule read failed"));
  render(<TimeSlotsPage />, { wrapper });
  fireEvent.click(screen.getByRole("button", { name: "Edit: Monday" }));
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(
    dialog.getByRole("button", { name: messages.admin.timeslots.save }),
  );
  await dialog.findByText(messages.roomAllocation.savedRefreshFailed);
  const callsAfterInitial = state.invalidate.mock.calls.length;

  let releaseRefresh!: () => void;
  state.invalidate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      }),
  );
  const retryBtn = dialog.getByRole("button", {
    name: messages.roomAllocation.retryRefresh,
  });
  fireEvent.click(retryBtn);
  fireEvent.click(retryBtn);
  // Second same-tick click must not trigger a duplicate batch of invalidations.
  expect(state.invalidate.mock.calls.length).toBe(callsAfterInitial * 2);

  releaseRefresh();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
