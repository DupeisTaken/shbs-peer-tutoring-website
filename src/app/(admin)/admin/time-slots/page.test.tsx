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
  update: vi.fn(),
  del: vi.fn(),
  createError: null as { message: string; data?: { approvalId?: string } } | null,
  createOnSuccess: undefined as undefined | (() => Promise<void> | void),
  updateOnSuccess: undefined as undefined | (() => Promise<void> | void),
  invalidateRooms: vi.fn<() => Promise<void>>(),
  invalidateAgenda: vi.fn<() => Promise<void>>(),
  invalidateTimeSlots: vi.fn<() => Promise<void>>(),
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
            isPending: false,
            error: auditMutations.createError,
          };
        },
      },
      updateTimeSlot: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => {
          auditMutations.updateOnSuccess = opts?.onSuccess;
          return {
            reset: vi.fn(),
            mutate: auditMutations.update,
            isPending: false,
            error: null,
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
  auditMutations.createOnSuccess = undefined;
  auditMutations.updateOnSuccess = undefined;
  auditMutations.invalidateRooms.mockResolvedValue(undefined);
  auditMutations.invalidateAgenda.mockResolvedValue(undefined);
  auditMutations.invalidateTimeSlots.mockResolvedValue(undefined);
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

  // Delete also invalidates admin.rooms and sessionPlanning.agenda.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.timeslots.delete }),
  );
  const delDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(delDialog).getByRole("button", { name: en.admin.timeslots.delete }),
  );
  await waitFor(() =>
    expect(auditMutations.invalidateRooms).toHaveBeenCalledTimes(2),
  );
  expect(auditMutations.invalidateAgenda).toHaveBeenCalledTimes(2);
});
