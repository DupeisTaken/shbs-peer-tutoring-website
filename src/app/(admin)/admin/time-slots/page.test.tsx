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
import { NextIntlClientProvider } from "next-intl";
import { QueryClientProvider } from "@tanstack/react-query";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import TimeSlotsPage from "./page";
import { createTestQueryClient } from "~/test/query-client";

const auditMutations = vi.hoisted(() => ({
  create: vi.fn(),
  createReset: vi.fn(),
  update: vi.fn(),
  del: vi.fn(),
  createError: null as {
    message: string;
    data?: { code?: string; approvalId?: string };
  } | null,
  updateError: null as {
    message: string;
    data?: { code?: string; approvalId?: string };
  } | null,
  createOnSuccess: undefined as undefined | (() => Promise<void> | void),
  updateOnSuccess: undefined as undefined | (() => Promise<void> | void),
  invalidateRooms: vi.fn<() => Promise<void>>(),
  invalidateAgenda: vi.fn<() => Promise<void>>(),
  invalidateTimeSlots: vi.fn<() => Promise<void>>(),
  invalidateMatchingContext: vi.fn<() => Promise<void>>(),
  endMin: 990,
  secondSlot: false,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => {
      const target = { invalidate: vi.fn().mockResolvedValue(undefined) };
      return {
        admin: {
          timeSlots: { invalidate: auditMutations.invalidateTimeSlots },
          rooms: { invalidate: auditMutations.invalidateRooms },
          pairings: target,
          assignmentWorkloads: target,
          assignmentMatchingContext: {
            invalidate: auditMutations.invalidateMatchingContext,
          },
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
        sessionPlanning: {
          agenda: { invalidate: auditMutations.invalidateAgenda },
        },
      };
    },
    admin: {
      timeSlots: {
        useQuery: () => ({
          data: [
            {
              id: "slot",
              label: "Synthetic slot",
              dayOfWeek: 1,
              startMin: 930,
              endMin: auditMutations.endMin,
              active: true,
            },
            ...(auditMutations.secondSlot
              ? [
                  {
                    id: "slot-2",
                    label: "Another slot",
                    dayOfWeek: 2,
                    startMin: 960,
                    endMin: 1005,
                    active: true,
                  },
                ]
              : []),
          ],
          isSuccess: true,
        }),
      },
      createTimeSlot: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => {
          auditMutations.createOnSuccess = opts?.onSuccess;
          return {
            mutate: auditMutations.create,
            reset: auditMutations.createReset,
            isPending: false,
            error: auditMutations.createError,
          };
        },
      },
      updateTimeSlot: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => {
          auditMutations.updateOnSuccess = opts?.onSuccess;
          return {
            reset: vi.fn(() => {
              auditMutations.updateError = null;
            }),
            mutate: auditMutations.update,
            isPending: false,
            error: auditMutations.updateError,
          };
        },
      },
      deleteTimeSlot: {
        useMutation: () => ({
          mutateAsync: auditMutations.del,
          isPending: false,
        }),
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  auditMutations.endMin = 990;
  auditMutations.secondSlot = false;
  auditMutations.createError = null;
  auditMutations.updateError = null;
  auditMutations.createReset.mockReset().mockImplementation(() => {
    auditMutations.createError = null;
  });
  auditMutations.createOnSuccess = undefined;
  auditMutations.updateOnSuccess = undefined;
  auditMutations.invalidateRooms.mockResolvedValue(undefined);
  auditMutations.invalidateAgenda.mockResolvedValue(undefined);
  auditMutations.invalidateTimeSlots.mockResolvedValue(undefined);
  auditMutations.invalidateMatchingContext.mockResolvedValue(undefined);
  auditMutations.del.mockResolvedValue({ ok: true });
});
afterEach(cleanup);

function mount(locale: "en" | "zh", readOnly: boolean) {
  const client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "en" ? en : zh}
      >
        <ReadOnlyProvider value={readOnly}>
          <TimeSlotsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

it.each([
  ["en", "Mon"],
  ["zh", "周一"],
] as const)(
  "keeps the complete %s summary and guidance accessible without a duplicate reader",
  (locale, weekday) => {
    mount(locale, true);
    expect(screen.getByRole("cell", { name: weekday })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "15:30–16:30" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Synthetic slot/ })).toBeNull();
    expect(
      screen.queryByRole("columnheader", {
        name: (locale === "en" ? en : zh).tablePatterns.actions,
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        (locale === "en" ? en : zh).admin.timeslots.propagationNote,
      ),
    ).toBeTruthy();
  },
);

it("keeps authorized editing and propagation guidance after removing the redundant reader", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(
    screen.getAllByText(en.admin.timeslots.propagationNote).length,
  ).toBeGreaterThan(0);
});

it.each(["en", "zh"] as const)(
  "preserves attendance by default when saving a timetable change in %s",
  (locale) => {
    const copy = locale === "en" ? en : zh;
    mount(locale, false);
    fireEvent.click(
      screen.getByRole("button", {
        name: `${copy.admin.timeslots.edit}: Synthetic slot`,
      }),
    );
    const dialog = within(screen.getByRole("dialog"));
    expect(
      dialog.getByRole<HTMLInputElement>("checkbox", {
        name: copy.admin.timeslots.preserveHistory,
      }).checked,
    ).toBe(true);
    expect(
      dialog.getByText(copy.admin.timeslots.preserveHistoryHelp),
    ).toBeTruthy();
    fireEvent.change(dialog.getByLabelText(copy.admin.timeslots.start), {
      target: { value: "15:40" },
    });
    fireEvent.change(dialog.getByLabelText(copy.admin.timeslots.end), {
      target: { value: "16:40" },
    });
    fireEvent.click(
      dialog.getByRole("button", { name: copy.admin.timeslots.save }),
    );
    expect(auditMutations.update).toHaveBeenCalledWith({
      id: "slot",
      label: "Synthetic slot",
      dayOfWeek: 1,
      startMin: 940,
      endMin: 1000,
      active: true,
      preserveHistory: true,
      expectedSlot: {
        label: "Synthetic slot",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        active: true,
      },
    });
  },
);

it("requires an explicit choice to apply a time correction to past attendance", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(
    dialog.getByRole("checkbox", {
      name: en.admin.timeslots.preserveHistory,
    }),
  );
  expect(dialog.getByText(en.admin.timeslots.correctHistoryHelp)).toBeTruthy();
  fireEvent.click(
    dialog.getByRole("button", { name: en.admin.timeslots.save }),
  );
  expect(auditMutations.update).toHaveBeenCalledWith(
    expect.objectContaining({ id: "slot", preserveHistory: false }),
  );
});

it("does not carry a historical-correction choice into a different slot", () => {
  auditMutations.secondSlot = true;
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("checkbox", {
      name: en.admin.timeslots.preserveHistory,
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.cancel }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Another slot`,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByRole<HTMLInputElement>("checkbox", {
      name: en.admin.timeslots.preserveHistory,
    }).checked,
  ).toBe(true);
  expect(auditMutations.update).not.toHaveBeenCalled();
});

it("keeps a new slot draft after dismissing and reopening creation", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  const input = screen.getByLabelText(en.admin.timeslots.label);
  fireEvent.change(input, { target: { value: "Synthetic draft slot" } });
  fireEvent.click(screen.getByRole("button", { name: en.common.close }));
  expect(screen.queryByRole("textbox")).toBeNull();
  // Editing an existing slot owns different fields from the retained creation draft.
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText<HTMLInputElement>(
      en.admin.timeslots.label,
    ).value,
  ).toBe("Synthetic slot");
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.cancel }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(en.admin.timeslots.label).value,
  ).toBe("Synthetic draft slot");
});

it.each(["en", "zh"] as const)(
  "retains all seven localized weekdays in the %s creation form",
  (locale) => {
    const copy = locale === "en" ? en : zh;
    mount(locale, false);
    fireEvent.click(
      screen.getByRole("button", { name: copy.admin.timeslots.addSlot }),
    );
    const day = within(screen.getByRole("dialog")).getByRole("combobox", {
      name: copy.admin.timeslots.day,
    });
    const options = within(day).getAllByRole<HTMLOptionElement>("option");
    expect(options.map((option) => option.value)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
    ]);
    expect(options[0]?.textContent).toBe(locale === "en" ? "Mon" : "周一");
    expect(options[6]?.textContent).toBe(locale === "en" ? "Sun" : "周日");
  },
);

// An empty native time value is missing input, never an intentional midnight.
// Assert the real submit handlers rather than only the appearance of a disabled button.
it("audit: does not update historical schedules when the start clock is cleared", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.start), {
    target: { value: "" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: en.admin.timeslots.save }),
  );
  expect(auditMutations.update).not.toHaveBeenCalled();
});

it("audit: does not create a midnight schedule from a cleared start clock", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.label), {
    target: { value: "Synthetic new slot" },
  });
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.start), {
    target: { value: "" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  expect(auditMutations.create).not.toHaveBeenCalled();
});

it.each(["", "24:01", "9:00", "15:30", "15:29"])(
  "rejects invalid or non-increasing end %j before creating a slot",
  (end) => {
    mount("en", false);
    fireEvent.click(
      screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
    );
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByLabelText(en.admin.timeslots.label), {
      target: { value: "Explicit clock" },
    });
    fireEvent.change(dialog.getByLabelText(en.admin.timeslots.end), {
      target: { value: end },
    });
    // Bypass native form validation to prove the feature's admission guard too.
    fireEvent.submit(
      dialog.getByLabelText(en.admin.timeslots.label).closest("form")!,
    );
    expect(auditMutations.create).not.toHaveBeenCalled();
  },
);

it("creates an intentional midnight-to-end-of-day slot", () => {
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.label), {
    target: { value: "Full day" },
  });
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.start), {
    target: { value: "00:00" },
  });
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.end), {
    target: { value: "24:00" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  expect(auditMutations.create).toHaveBeenCalledWith({
    label: "Full day",
    dayOfWeek: 1,
    startMin: 0,
    endMin: 1440,
  });
});

it("preserves an existing 24:00 end when editing its label", () => {
  auditMutations.endMin = 1440;
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  const dialog = within(screen.getByRole("dialog"));
  expect(
    dialog.getByLabelText<HTMLInputElement>(en.admin.timeslots.end).value,
  ).toBe("24:00");
  fireEvent.change(dialog.getByLabelText(en.admin.timeslots.label), {
    target: { value: "Midnight ending" },
  });
  fireEvent.click(
    dialog.getByRole("button", { name: en.admin.timeslots.save }),
  );
  expect(auditMutations.update).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "slot",
      label: "Midnight ending",
      startMin: 930,
      endMin: 1440,
      expectedSlot: {
        label: "Synthetic slot",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 1440,
        active: true,
      },
    }),
  );
});

it("announces create/update errors with role=alert, locks dialog while synchronizing, and invalidates rooms + agenda (#1088)", async () => {
  auditMutations.createError = { message: "Overlapping time slot" };
  mount("en", false);
  expect(screen.getByRole("alert").textContent).toBe("Overlapping time slot");
  cleanup();

  auditMutations.createError = null;
  let releaseSync!: () => void;
  auditMutations.invalidateRooms.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseSync = resolve;
      }),
  );
  mount("en", false);
  fireEvent.click(
    screen.getByRole("button", {
      name: `${en.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  const editDialog = screen.getByRole("dialog");
  let pendingSync!: Promise<void>;
  act(() => {
    pendingSync = Promise.resolve(auditMutations.updateOnSuccess?.());
  });
  await waitFor(() =>
    expect(
      within(editDialog).getByRole<HTMLButtonElement>("button", {
        name: en.admin.timeslots.cancel,
      }).disabled,
    ).toBe(true),
  );
  await act(async () => {
    releaseSync();
    await pendingSync;
  });
  expect(auditMutations.invalidateRooms).toHaveBeenCalledTimes(1);
  expect(auditMutations.invalidateAgenda).toHaveBeenCalledTimes(1);
  expect(auditMutations.invalidateMatchingContext).toHaveBeenCalledTimes(1);

  // Create also invalidates assignmentMatchingContext.
  await act(async () => {
    await auditMutations.createOnSuccess?.();
  });
  expect(auditMutations.invalidateMatchingContext).toHaveBeenCalledTimes(2);

  // Delete also invalidates admin.rooms, sessionPlanning.agenda, and assignmentMatchingContext.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.delete }),
  );
  const delDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(delDialog).getByRole("button", { name: en.admin.timeslots.delete }),
  );
  await waitFor(() =>
    expect(auditMutations.invalidateRooms).toHaveBeenCalledTimes(3),
  );
  expect(auditMutations.invalidateAgenda).toHaveBeenCalledTimes(3);
  expect(auditMutations.invalidateMatchingContext).toHaveBeenCalledTimes(3);
});

it("renders create.error and queued-approval notices inside Add Slot modal without duplicating behind it, and resets on close/reopen (#1429)", () => {
  const client = createTestQueryClient();
  const renderTree = () => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" messages={en}>
        <ReadOnlyProvider value={false}>
          <TimeSlotsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const view = render(renderTree());

  // 1. Ordinary create error renders inside the Add Slot modal only (not on background page).
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(en.admin.timeslots.label), {
    target: { value: "Retained draft" },
  });
  auditMutations.createError = { message: "Overlapping time slot" };
  view.rerender(renderTree());

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(within(dialog).getByRole("alert").textContent).toBe(
    "Overlapping time slot",
  );

  // Closing resets mutation state so nothing leaks onto the background page or reopen,
  // while preserving the user's draft.
  fireEvent.click(within(dialog).getByRole("button", { name: en.common.close }));
  expect(auditMutations.createReset).toHaveBeenCalled();
  view.rerender(renderTree());
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();

  // 2. Queued approval renders inside the Add Slot modal only, and clears on close/reopen.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  const reopened = screen.getByRole("dialog");
  expect(
    within(reopened).getByLabelText<HTMLInputElement>(en.admin.timeslots.label)
      .value,
  ).toBe("Retained draft");
  expect(within(reopened).queryByRole("alert")).toBeNull();

  auditMutations.createError = {
    message: "ApprovalQueued:appr-slot-42",
    data: { code: "PRECONDITION_FAILED", approvalId: "appr-slot-42" },
  };
  view.rerender(renderTree());

  expect(screen.queryByRole("alert")).toBeNull();
  const statuses = screen
    .getAllByRole("status")
    .filter((node) => node.textContent?.includes(en.approvals.queuedBody));
  expect(statuses).toHaveLength(1);
  expect(within(reopened).getByRole("status").textContent).toContain(
    en.approvals.queuedBody,
  );
  expect(
    within(reopened)
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=appr-slot-42");

  fireEvent.click(
    within(reopened).getByRole("button", { name: en.common.close }),
  );
  view.rerender(renderTree());
  expect(screen.queryByText(en.approvals.queuedBody)).toBeNull();

  // Reopen starts clean even if an error existed prior to opening.
  auditMutations.createError = { message: "Stale error" };
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.addSlot }),
  );
  view.rerender(renderTree());
  expect(within(screen.getByRole("dialog")).queryByRole("alert")).toBeNull();
});

it("localizes create.error, pageError, and update.error in zh without exposing raw English or tRPC codes (#1429)", () => {
  const client = createTestQueryClient();
  const renderTree = () => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="zh" messages={zh}>
        <ReadOnlyProvider value={false}>
          <TimeSlotsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );

  // 1. Cataloged tRPC code on background pageError
  auditMutations.createError = {
    message: "FORBIDDEN",
    data: { code: "FORBIDDEN" },
  };
  const view = render(renderTree());
  expect(screen.getByRole("alert").textContent).toBe("你没有权限执行此操作。");
  expect(screen.getByRole("alert").textContent).not.toContain("FORBIDDEN");

  // 2. Unmapped English error inside Add Slot modal falls back to zh errorRecovery copy
  fireEvent.click(
    screen.getByRole("button", { name: zh.admin.timeslots.addSlot }),
  );
  const createDialog = screen.getByRole("dialog");
  auditMutations.createError = {
    message: "End must be after start.",
    data: { code: "BAD_REQUEST" },
  };
  view.rerender(renderTree());
  expect(within(createDialog).getByRole("alert").textContent).toBe(
    zh.errorRecovery.badRequest,
  );
  expect(within(createDialog).getByRole("alert").textContent).not.toContain(
    "End must be after start.",
  );
  fireEvent.click(
    within(createDialog).getByRole("button", { name: zh.common.close }),
  );
  view.rerender(renderTree());

  // 3. Edit modal update.error localizes cataloged and unmapped errors in zh
  fireEvent.click(
    screen.getByRole("button", {
      name: `${zh.admin.timeslots.edit}: Synthetic slot`,
    }),
  );
  const editDialog = screen.getByRole("dialog");
  auditMutations.updateError = {
    message: "FORBIDDEN",
    data: { code: "FORBIDDEN" },
  };
  view.rerender(renderTree());
  expect(within(editDialog).getByRole("alert").textContent).toBe(
    "你没有权限执行此操作。",
  );

  auditMutations.updateError = {
    message: "Raw English server error",
    data: { code: "BAD_REQUEST" },
  };
  view.rerender(renderTree());
  expect(within(editDialog).getByRole("alert").textContent).toBe(
    zh.errorRecovery.badRequest,
  );
});
