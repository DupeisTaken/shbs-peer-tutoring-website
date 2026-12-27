/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import RoomsPage from "./page";

const mocks = vi.hoisted(() => ({
  role: "ADMIN",
  pending: false,
  loading: false,
  removed: false,
  roomName: "Science room",
  roomsUpdatedAt: 1,
  moreRooms: false,
  crewEnabled: false,
  overlappingBlocks: false,
  sharedBlocks: false,
  queryError: null as { message: string } | null,
  writeError: null as {
    message: string;
    data?: { approvalId?: string; code?: string };
  } | null,
  calls: [] as { operation: string; input: unknown }[],
  holdWrites: false,
  pendingSettlements: [] as Array<() => void>,
  invalidate: vi.fn(async () => undefined),
  invalidatePatrolOrder: vi.fn(async () => undefined),
  refetch: vi.fn(),
}));

vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => mocks.role === "VIEWER",
}));
vi.mock("~/app/_components/patrol-order-section", () => ({
  PatrolOrderSection: () => (
    <section aria-label="Patrol Order">Patrol Order</section>
  ),
}));
vi.mock("~/trpc/react", () => {
  const mutation = (operation: string) => ({
    useMutation: (options?: {
      onSuccess?: () => unknown;
      onError?: (error: NonNullable<typeof mocks.writeError>) => void;
      onSettled?: () => void;
    }) => ({
      isPending: mocks.pending,
      mutate: (input: unknown) => {
        mocks.calls.push({ operation, input });
        const finish = () => {
          if (mocks.writeError) {
            options?.onError?.(mocks.writeError);
            options?.onSettled?.();
          } else {
            void Promise.resolve(options?.onSuccess?.()).finally(() => {
              options?.onSettled?.();
            });
          }
        };
        if (mocks.holdWrites) {
          mocks.pendingSettlements.push(finish);
        } else {
          finish();
        }
      },
      mutateAsync: async (input: unknown) => {
        mocks.calls.push({ operation, input });
        if (mocks.writeError)
          throw Object.assign(
            new Error(mocks.writeError.message),
            mocks.writeError,
          );
      },
    }),
  });
  return {
    api: {
      useUtils: () => ({
        admin: {
          rooms: { invalidate: mocks.invalidate },
          patrolOrder: { invalidate: mocks.invalidatePatrolOrder },
        },
      }),
      program: {
        features: {
          useQuery: () => ({
            data: { CREW: mocks.crewEnabled },
            isLoading: false,
            error: null,
          }),
        },
      },
      account: {
        me: {
          useQuery: () => ({
            data: { role: mocks.role },
            isLoading: false,
            error: null,
            refetch: mocks.refetch,
          }),
        },
      },
      admin: {
        rooms: {
          useQuery: () => ({
            data: mocks.loading
              ? undefined
              : mocks.removed
                ? []
                : [
                    {
                      id: "room",
                      name: mocks.roomName,
                      restrictToAllowedSlots: false,
                      allowedSlots: [],
                      unavailabilities: [
                        {
                          id: "block",
                          dayOfWeek: 1,
                          startMin: 1380,
                          endMin: 1440,
                          reason: "Weekly maintenance",
                        },
                        ...(mocks.overlappingBlocks
                          ? [
                              {
                                id: "block-thu-t",
                                dayOfWeek: 4,
                                startMin: 970,
                                endMin: 1015,
                                reason: "TOEFL study hall",
                              },
                            ]
                          : []),
                        ...(mocks.sharedBlocks
                          ? [
                              {
                                id: "s-mon",
                                dayOfWeek: 1,
                                startMin: 1140,
                                endMin: 1260,
                                reason: "Night Study Halls",
                              },
                              {
                                id: "s-tue",
                                dayOfWeek: 2,
                                startMin: 1140,
                                endMin: 1260,
                                reason: "Night Study Halls",
                              },
                              {
                                id: "s-wed",
                                dayOfWeek: 3,
                                startMin: 1140,
                                endMin: 1260,
                                reason: "Night Study Halls",
                              },
                            ]
                          : []),
                      ],
                    },
                    ...(mocks.moreRooms
                      ? [
                          {
                            id: "room-beta",
                            name: "Library",
                            restrictToAllowedSlots: false,
                            allowedSlots: [],
                            unavailabilities: mocks.sharedBlocks
                              ? [
                                  {
                                    id: "b-mon",
                                    dayOfWeek: 1,
                                    startMin: 1140,
                                    endMin: 1260,
                                    reason: "Night Study Halls",
                                  },
                                  {
                                    id: "b-tue",
                                    dayOfWeek: 2,
                                    startMin: 1140,
                                    endMin: 1260,
                                    reason: "Night Study Halls",
                                  },
                                  {
                                    id: "b-wed",
                                    dayOfWeek: 3,
                                    startMin: 1140,
                                    endMin: 1260,
                                    reason: "Night Study Halls",
                                  },
                                ]
                              : [],
                          },
                        ]
                      : []),
                  ],
            isLoading: mocks.loading,
            dataUpdatedAt: mocks.roomsUpdatedAt,
            error: mocks.queryError,
            refetch: mocks.refetch,
          }),
        },
        timeSlots: {
          useQuery: () => ({
            data: [
              {
                id: "slot-mon",
                label: "Monday Block A",
                dayOfWeek: 1,
                startMin: 990,
                endMin: 1035,
                active: true,
              },
              {
                id: "slot-thu",
                label: "Thursday Block T",
                dayOfWeek: 4,
                startMin: 970,
                endMin: 1015,
                active: true,
              },
            ],
            isLoading: false,
            error: null,
            refetch: mocks.refetch,
          }),
        },
        createRoom: mutation("createRoom"),
        updateRoom: mutation("updateRoom"),
        updateRoomAvailability: mutation("updateRoomAvailability"),
        deleteRoom: mutation("deleteRoom"),
        reorderRooms: mutation("reorderRooms"),
        createRoomUnavailability: mutation("createBlock"),
        updateRoomUnavailability: mutation("editBlock"),
        deleteRoomUnavailability: mutation("removeBlock"),
        batchCreateRoomUnavailabilities: mutation("batchCreateBlocks"),
        batchUpdateRoomUnavailabilities: mutation("batchUpdateBlocks"),
        batchDeleteRoomUnavailabilities: mutation("batchRemoveBlocks"),
      },
    },
  };
});

beforeEach(() => {
  mocks.role = "ADMIN";
  mocks.pending = false;
  mocks.loading = false;
  mocks.removed = false;
  mocks.roomName = "Science room";
  mocks.roomsUpdatedAt = 1;
  mocks.moreRooms = false;
  mocks.crewEnabled = false;
  mocks.overlappingBlocks = false;
  mocks.sharedBlocks = false;
  mocks.queryError = null;
  mocks.writeError = null;
  mocks.calls = [];
  mocks.holdWrites = false;
  mocks.pendingSettlements = [];
  vi.clearAllMocks();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});
it.each(["HEAD", "ADMIN", "COORDINATOR", "VIEWER"])(
  "uses server-aligned room order eligibility for %s",
  (role) => {
    mocks.role = role;
    show();
    const up = screen.queryByRole("button", {
      name: en.roomOrder.moveUpName.replace("{name}", "Science room"),
    });
    expect(
      screen.queryByRole("button", { name: en.roomOrder.open }),
    ).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    if (role === "VIEWER") {
      expect(up).toBeNull();
      expect(
        screen.queryByRole("button", { name: en.roomOrder.request }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: en.roomOrder.save }),
      ).toBeNull();
    } else {
      expect(up).toBeTruthy();
      expect(
        screen.getByRole("button", {
          name:
            role === "COORDINATOR" ? en.roomOrder.request : en.roomOrder.save,
        }),
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", {
          name:
            role === "COORDINATOR" ? en.roomOrder.save : en.roomOrder.request,
        }),
      ).toBeNull();
    }
    expect(mocks.calls).toHaveLength(0);
  },
);

it("moves the current RoomCard once while retaining its open blocked-period draft and focused arrow", () => {
  mocks.role = "HEAD";
  mocks.moreRooms = true;
  show();
  const science = screen.getByRole("article", { name: "Science room" });
  fireEvent.click(
    within(science).getByRole("button", { name: "Edit details" }),
  );
  fireEvent.click(
    within(science).getByRole("button", { name: en.admin.rooms.addPeriod }),
  );
  const reason = within(science).getByLabelText<HTMLTextAreaElement>("Reason");
  fireEvent.change(reason, {
    target: { value: "Keep this independent room draft" },
  });
  fireEvent.click(
    within(science).getByRole("button", {
      name: en.roomOrder.moveDownName.replace("{name}", "Science room"),
    }),
  );
  expect(
    screen
      .getAllByRole("article")
      .map((node) => node.getAttribute("aria-label")),
  ).toEqual(["Library", "Science room"]);
  expect(screen.getByRole("article", { name: "Science room" })).toBe(science);
  expect(within(science).getByLabelText("Reason")).toBe(reason);
  expect(reason.value).toBe("Keep this independent room draft");
  expect(document.activeElement).toBe(
    within(science).getByRole("button", {
      name: en.roomOrder.moveUpName.replace("{name}", "Science room"),
    }),
  );
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.calls).toHaveLength(0);
});
afterEach(cleanup);
const show = () =>
  render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
const expand = () =>
  fireEvent.click(
    screen.getByRole("button", {
      name: /Edit details|View blocked periods/,
    }),
  );

it("names the room in shared deletion review and cancellation sends no write", async () => {
  show();
  expand();
  screen.getByText("Room Settings").closest("details")!.open = true;
  fireEvent.click(screen.getByRole("button", { name: "Delete Room" }));
  expect(screen.getByRole("dialog").textContent).toContain("Science room");
  expect(screen.getByRole("dialog").textContent).toContain(
    "Rooms currently used by pairings cannot be deleted",
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(mocks.calls).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Delete Room" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Delete Room",
    }),
  );
  await waitFor(() =>
    expect(mocks.calls).toEqual([
      { operation: "deleteRoom", input: { id: "room" } },
    ]),
  );
});

it("reports coordinator room deletion as a queued request without changing live data", async () => {
  mocks.role = "COORDINATOR";
  mocks.writeError = {
    message: "Queued",
    data: { approvalId: "room-request" },
  };
  show();
  expand();
  screen.getByText("Room Settings").closest("details")!.open = true;
  fireEvent.click(
    screen.getByRole("button", { name: "Request room deletion" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect((await screen.findByRole("status")).textContent).toContain(
    "live record has not changed",
  );
  expect(mocks.invalidate).not.toHaveBeenCalled();
  expect(screen.getByText("Weekly maintenance")).toBeTruthy();
});

it("makes block controls discoverable and exposes accessible expanded state", () => {
  show();
  expect(screen.getByText("1 blocked period")).toBeTruthy();
  const toggle = screen.getByRole("button", { name: "Edit details" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expand();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(
    document.getElementById(toggle.getAttribute("aria-controls")!),
  ).toBeTruthy();
  expect(screen.getByText("Weekly maintenance")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Edit Period: Monday 23:00" }),
  ).toBeTruthy();
});

it("edits an existing midnight-ending block without losing fields", async () => {
  show();
  expand();
  fireEvent.click(
    screen.getByRole("button", { name: "Edit Period: Monday 23:00" }),
  );
  expect(screen.getByRole("combobox", { name: "Day" })).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>("End time").value).toBe(
    "24:00",
  );
  fireEvent.change(screen.getByLabelText("Day"), { target: { value: "2" } });
  fireEvent.change(screen.getByLabelText("Start time"), {
    target: { value: "22:00" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "  New maintenance time  " },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save blocked period" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("Changes saved"),
  );
  expect(mocks.calls).toEqual([
    {
      operation: "editBlock",
      input: {
        id: "block",
        dayOfWeek: 2,
        startMin: 1320,
        endMin: 1440,
        reason: "New maintenance time",
      },
    },
  ]);
  expect(mocks.invalidate).toHaveBeenCalledOnce();
  expect(screen.queryByRole("form", { name: "Edit Period" })).toBeNull();
});

it("retains an invalid or conflicting draft and only sends a valid corrected range", () => {
  mocks.writeError = {
    message: "This time overlaps another blocked period for the room.",
  };
  show();
  expand();
  fireEvent.click(screen.getByRole("button", { name: "Add Blocked Period" }));
  fireEvent.change(screen.getByLabelText("End time"), {
    target: { value: "11:00" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save blocked period" }));
  expect(screen.getByRole("alert").textContent).toContain(
    "end after the start",
  );
  expect(mocks.calls).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("End time"), {
    target: { value: "13:00" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Keep my draft" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save blocked period" }));
  expect(screen.getByRole("alert").textContent).toContain("overlaps");
  expect(screen.getByLabelText<HTMLInputElement>("Reason").value).toBe(
    "Keep my draft",
  );
  expect(mocks.calls).toEqual([
    {
      operation: "createBlock",
      input: {
        roomId: "room",
        dayOfWeek: 1,
        startMin: 720,
        endMin: 780,
        reason: "Keep my draft",
      },
    },
  ]);
});

it("confirms removal and surfaces a failed removal while retaining the block", () => {
  mocks.writeError = {
    message: "This blocked period no longer exists. Refresh the room list.",
  };
  show();
  expand();
  fireEvent.click(
    screen.getByRole("button", { name: "Remove Period: Monday 23:00" }),
  );
  expect(mocks.calls).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  expect(mocks.calls).toEqual([
    { operation: "removeBlock", input: { id: "block" } },
  ]);
  expect(screen.getByRole("alert").textContent).toContain(
    "Refresh the room list",
  );
  expect(screen.getByText("Weekly maintenance")).toBeTruthy();
});

it("labels coordinator requests and shows the review link without reporting a live save", () => {
  mocks.role = "COORDINATOR";
  mocks.writeError = { message: "Queued", data: { approvalId: "request-67" } };
  show();
  expand();
  expect(
    screen.getByRole("button", { name: "Request new block" }),
  ).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Request edit: Monday 23:00" }),
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "Proposed reason" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(screen.getByRole("status").textContent).toContain(
    "Live room availability has not changed",
  );
  expect(
    screen.getByRole("link", { name: "View request" }).getAttribute("href"),
  ).toBe("/admin/approvals?request=request-67");
  expect(screen.getByText("Weekly maintenance")).toBeTruthy();
  expect(mocks.invalidate).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("allows viewers to inspect periods without write controls", () => {
  mocks.role = "VIEWER";
  show();
  expand();
  expect(screen.getByText("Weekly maintenance")).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: /Add|Edit|Remove|Request/ }),
  ).toBeNull();
  expect(screen.queryByLabelText("New room name")).toBeNull();
});

it("shows loading and retry feedback and disables writes while a mutation is pending", () => {
  mocks.loading = true;
  const view = show();
  expect(screen.getByRole("status").textContent).toContain("Loading rooms");
  mocks.loading = false;
  mocks.queryError = { message: "Cannot load rooms" };
  mocks.pending = true;
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain("Cannot load rooms");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(mocks.refetch).toHaveBeenCalled();
  expand();
  expect(
    screen
      .getByRole("button", { name: "Add Blocked Period" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(
    screen
      .getByRole("button", { name: "Edit Period: Monday 23:00" })
      .hasAttribute("disabled"),
  ).toBe(true);
});

it("retains the applied receipt when refresh removes the room card", async () => {
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.editDetails }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.deleteRoom }),
  );
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.admin.rooms.deleteRoom,
    }),
  );
  await screen.findByText(en.actionReview.applied);
  mocks.removed = true;
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.getByRole("dialog").textContent).toContain(
    en.actionReview.applied,
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("selects allowed catalog time slots and saves room availability", async () => {
  show();
  expand();
  fireEvent.click(
    screen.getByRole("radio", { name: en.admin.rooms.selectedSlotsOption }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Thursday Block T/ }));
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.saveAvailability }),
  );
  expect(mocks.calls).toEqual([
    {
      operation: "updateRoomAvailability",
      input: {
        roomId: "room",
        restrictToAllowedSlots: true,
        allowedSlotIds: ["slot-thu"],
      },
    },
  ]);
  await waitFor(() => expect(mocks.invalidate).toHaveBeenCalled());
});

it("retains the available-slots draft after a rejected write and resets on Cancel without writing", () => {
  mocks.writeError = {
    message:
      "That room already has a planned booking outside the selected available time slots.",
  };
  show();
  expand();
  fireEvent.click(
    screen.getByRole("radio", { name: en.admin.rooms.selectedSlotsOption }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Monday Block A/ }));
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.saveAvailability }),
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "outside the selected available time slots",
  );
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Monday Block A/,
    }).checked,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: en.admin.rooms.cancel }));
  expect(
    screen.getByRole<HTMLInputElement>("radio", {
      name: en.admin.rooms.allSlotsOption,
    }).checked,
  ).toBe(true);
  expect(mocks.calls).toHaveLength(1);
});

it("auto-grays catalog slots filtered by unavailable periods in both all-slots and selected-slots views", () => {
  mocks.overlappingBlocks = true;
  show();
  expect(screen.getByText("1 of 2 slots open")).toBeTruthy();
  expand();

  const thuPill = screen
    .getByText("Thursday Block T")
    .closest("[data-slot-state]")!;
  const monPill = screen
    .getByText("Monday Block A")
    .closest("[data-slot-state]")!;
  expect(thuPill.getAttribute("data-slot-state")).toBe("blocked");
  expect(thuPill.textContent).toContain("Blocked · TOEFL study hall");
  expect(monPill.getAttribute("data-slot-state")).toBe("open");

  fireEvent.click(
    screen.getByRole("radio", { name: en.admin.rooms.selectedSlotsOption }),
  );
  const thuCheckboxLabel = screen
    .getByRole("checkbox", { name: /Thursday Block T/ })
    .closest("[data-slot-state]")!;
  const monCheckboxLabel = screen
    .getByRole("checkbox", { name: /Monday Block A/ })
    .closest("[data-slot-state]")!;
  expect(thuCheckboxLabel.getAttribute("data-slot-state")).toBe("blocked");
  expect(thuCheckboxLabel.textContent).toContain("Blocked · TOEFL study hall");
  expect(monCheckboxLabel.getAttribute("data-slot-state")).toBe("open");
});

it("lets staff click a catalog slot pill to customize allowed slots and links to time slots editor", () => {
  show();
  expand();
  expect(
    screen
      .getByRole("link", { name: en.admin.rooms.manageTimeSlots })
      .getAttribute("href"),
  ).toBe("/admin/time-slots");

  fireEvent.click(screen.getByRole("button", { name: /Monday Block A/ }));
  expect(
    screen.getByRole<HTMLInputElement>("radio", {
      name: en.admin.rooms.selectedSlotsOption,
    }).checked,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Monday Block A/,
    }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Thursday Block T/,
    }).checked,
  ).toBe(true);
});

it("groups multi-day blocks compactly by reason, switches to day view, and edits/removes shared rules in bulk", async () => {
  mocks.moreRooms = true;
  mocks.sharedBlocks = true;
  show();

  const sharedSection = screen.getByRole("region", {
    name: en.admin.rooms.sharedScheduleTitle,
  });
  expect(sharedSection.textContent).toContain("1 shared rule across rooms");
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: en.admin.rooms.showSharedRules,
    }),
  );
  expect(sharedSection.textContent).toContain("Night Study Halls");
  expect(sharedSection.textContent).toContain("Mon–Wed 19:00–21:00");
  expect(sharedSection.textContent).toContain("All 2 rooms");

  // Edit the shared rule across rooms
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: "Edit: Night Study Halls",
    }),
  );
  const editSharedForm = within(sharedSection).getByRole("form", {
    name: en.admin.rooms.bulkEditTitle,
  });
  fireEvent.change(within(editSharedForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "21:30" },
  });
  fireEvent.click(
    within(editSharedForm).getByRole("button", { name: "Save for 2 rooms" }),
  );
  await waitFor(() =>
    expect(mocks.calls).toContainEqual({
      operation: "batchUpdateBlocks",
      input: {
        ids: ["s-mon", "b-mon", "s-tue", "b-tue", "s-wed", "b-wed"],
        roomIds: ["room", "room-beta"],
        daysOfWeek: [1, 2, 3],
        startMin: 1140,
        endMin: 1290,
        reason: "Night Study Halls",
      },
    }),
  );

  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: "Remove from 2 rooms",
    }),
  );
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.admin.rooms.confirmRemoveButton,
    }),
  );
  await waitFor(() =>
    expect(mocks.calls).toContainEqual({
      operation: "batchRemoveBlocks",
      input: {
        ids: ["s-mon", "b-mon", "s-tue", "b-tue", "s-wed", "b-wed"],
      },
    }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Close" }));

  // Bulk add to multiple rooms
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: en.admin.rooms.bulkAddPeriod,
    }),
  );
  const bulkForm = within(sharedSection).getByRole("form", {
    name: en.admin.rooms.bulkAddTitle,
  });
  fireEvent.change(within(bulkForm).getByLabelText(en.admin.rooms.start), {
    target: { value: "18:30" },
  });
  fireEvent.change(within(bulkForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "24:00" },
  });
  fireEvent.change(
    within(bulkForm).getByLabelText(en.admin.rooms.reasonLabel),
    { target: { value: "  Lab closed  " } },
  );
  fireEvent.click(
    within(bulkForm).getByRole("button", { name: "Save for 2 rooms" }),
  );
  await waitFor(() =>
    expect(mocks.calls).toContainEqual({
      operation: "batchCreateBlocks",
      input: {
        roomIds: ["room", "room-beta"],
        daysOfWeek: [1, 2, 3, 4],
        startMin: 1110,
        endMin: 1440,
        reason: "Lab closed",
      },
    }),
  );

  // Expanded room groups shared Night Study Halls into one compact line
  const science = screen.getByRole("article", { name: "Science room" });
  fireEvent.click(
    within(science).getByRole("button", { name: en.admin.rooms.editDetails }),
  );
  expect(science.textContent).toContain("Shared · 2 rooms");
  expect(science.textContent).toContain("Mon–Wed 19:00–21:00");
  fireEvent.click(within(science).getByRole("button", { name: "Manage (3)" }));
  expect(
    within(science).getByRole("button", {
      name: "Edit Period: Tuesday 19:00",
    }),
  ).toBeTruthy();

  fireEvent.click(
    within(science).getByRole("button", { name: en.admin.rooms.groupByDay }),
  );
  expect(
    within(science).getByRole("button", {
      name: "Edit Period: Wednesday 19:00",
    }),
  ).toBeTruthy();
});

it("shows Patrol Order inside Rooms only when the CREW module is enabled", () => {
  mocks.crewEnabled = false;
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("region", { name: "Patrol Order" })).toBeNull();

  mocks.crewEnabled = true;
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("region", { name: "Patrol Order" })).toBeTruthy();
});

it("invalidates admin.patrolOrder alongside admin.rooms when deleting a room (#1220)", async () => {
  mocks.crewEnabled = true;
  show();
  expand();
  screen.getByText("Room Settings").closest("details")!.open = true;
  fireEvent.click(screen.getByRole("button", { name: "Delete Room" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete Room" }));
  await waitFor(() => expect(mocks.invalidate).toHaveBeenCalledTimes(1));
  expect(mocks.invalidatePatrolOrder).toHaveBeenCalledTimes(1);
});

it("forwards expectedName on rename, preserves dirty baseline across background refetches, and recovers cleanly from CONFLICT (#1282)", async () => {
  const view = show();
  expand();
  screen.getByText("Room Settings").closest("details")!.open = true;

  // Clean card adopts an external background refetch into both input and baseline.
  mocks.roomName = "Physics Lab";
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  const nameInput = screen.getByLabelText<HTMLInputElement>(
    en.admin.rooms.colName,
  );
  expect(nameInput.value).toBe("Physics Lab");

  // Make the rename draft dirty, then receive another external background refetch.
  fireEvent.change(nameInput, { target: { value: "  Chemistry Lab  " } });
  mocks.roomName = "Biology Lab";
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  // Dirty draft stays intact and is NOT overwritten by the refetch.
  expect(nameInput.value).toBe("  Chemistry Lab  ");

  // Submit against a stale CONFLICT error: sends original baseline "Physics Lab", NOT "Biology Lab".
  mocks.writeError = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.renameRoom }),
  );
  expect(mocks.calls).toEqual([
    {
      operation: "updateRoom",
      input: {
        id: "room",
        name: "Chemistry Lab",
        expectedName: "Physics Lab",
      },
    },
  ]);
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );

  // Retry without explicit reload STILL sends the original baseline ("Physics Lab"), never silently adopting "Biology Lab".
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.renameRoom }),
  );
  expect(mocks.calls[1]).toEqual({
    operation: "updateRoom",
    input: {
      id: "room",
      name: "Chemistry Lab",
      expectedName: "Physics Lab",
    },
  });

  // Failed explicit reload retains draft, conflict notice, and original baseline.
  mocks.refetch.mockResolvedValueOnce({
    isSuccess: false,
    error: { message: "Rooms offline" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  const refreshFailedText = en.managementRecovery.refreshFailed.replace(
    "{section}",
    en.admin.rooms.title,
  );
  await waitFor(() => expect(screen.getByText(refreshFailedText)).toBeTruthy());
  expect(nameInput.value).toBe("  Chemistry Lab  ");

  // Page-level rooms refetch advancing dataUpdatedAt clears stale renameReloadFailed while keeping conflict/draft intact.
  mocks.roomsUpdatedAt = 2;
  view.rerender(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <RoomsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText(refreshFailedText)).toBeNull();
  expect(nameInput.value).toBe("  Chemistry Lab  ");

  // Non-conflict error on Retry while conflicted shows error toast (single alert) without clearing Reload recovery.
  mocks.writeError = { message: "Temporary network error" };
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.renameRoom }),
  );
  expect(
    screen.getByRole("button", { name: en.academics.reload }),
  ).toBeTruthy();
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toContain(
    "Temporary network error",
  );

  // Successful explicit reload adopts fresh server name ("Biology Lab") and clears conflict.
  mocks.refetch.mockResolvedValueOnce({
    isSuccess: true,
    data: [
      {
        id: "room",
        name: "Biology Lab",
        restrictToAllowedSlots: false,
        allowedSlots: [],
        unavailabilities: [],
      },
    ],
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  await waitFor(() => expect(nameInput.value).toBe("Biology Lab"));
  expect(screen.queryByRole("alert")).toBeNull();

  // Subsequent successful rename uses "Biology Lab" as expectedName and advances baseline to "Robotics Lab".
  mocks.writeError = null;
  fireEvent.change(nameInput, { target: { value: "Robotics Lab" } });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.renameRoom }),
  );
  await waitFor(() =>
    expect(mocks.calls[3]).toEqual({
      operation: "updateRoom",
      input: {
        id: "room",
        name: "Robotics Lab",
        expectedName: "Biology Lab",
      },
    }),
  );

  // Second consecutive rename (even before refetch updates room.name prop) uses the newly committed baseline "Robotics Lab".
  fireEvent.change(nameInput, { target: { value: "Maker Space" } });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.renameRoom }),
  );
  await waitFor(() =>
    expect(mocks.calls[4]).toEqual({
      operation: "updateRoom",
      input: {
        id: "room",
        name: "Maker Space",
        expectedName: "Robotics Lab",
      },
    }),
  );
});

it("forwards expectedName on coordinator rename requests and shows queued status without conflict (#1282)", () => {
  mocks.role = "COORDINATOR";
  mocks.writeError = {
    message: "Queued",
    data: { approvalId: "rename-req-1" },
  };
  show();
  expand();
  screen.getByText("Room Settings").closest("details")!.open = true;
  const nameInput = screen.getByLabelText<HTMLInputElement>(
    en.admin.rooms.colName,
  );
  fireEvent.change(nameInput, { target: { value: "Studio A" } });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.rooms.requestRename }),
  );
  expect(mocks.calls).toEqual([
    {
      operation: "updateRoom",
      input: {
        id: "room",
        name: "Studio A",
        expectedName: "Science room",
      },
    },
  ]);
  expect(screen.getByRole("status").textContent).toContain(
    en.admin.rooms.queued,
  );
  expect(
    screen.queryByRole("button", { name: en.academics.reload }),
  ).toBeNull();
});

it("wraps unspaced long room names in room cards and bulk-block labels without overflowing 375px mobile viewports", () => {
  const longName =
    "VeryLongUnspacedRoomNameForMobileOverflowRegressionCheck202";
  mocks.roomName = longName;
  mocks.moreRooms = true;
  show();
  const heading = screen.getByRole("heading", { name: longName });
  expect(heading.parentElement?.className).toContain("min-w-0");
  expect(heading.className).toContain("[overflow-wrap:anywhere]");

  const sharedSection = screen.getByRole("region", {
    name: en.admin.rooms.sharedScheduleTitle,
  });
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: en.admin.rooms.bulkAddPeriod,
    }),
  );
  const checkbox = within(sharedSection).getByRole("checkbox", {
    name: longName,
  });
  expect(checkbox.className).toContain("shrink-0");
  const label = checkbox.closest("label")!;
  expect(label.className).toContain("max-w-full");
  expect(label.className).toContain("min-w-0");
  const labelText = within(label).getByText(longName);
  expect(labelText.className).toContain("min-w-0");
  expect(labelText.className).toContain("[overflow-wrap:anywhere]");
});

it("blocks same-tick double-submits across RoomsPage, RoomCard, and SharedBlockedPeriodsCard without sticking on validation errors", async () => {
  mocks.moreRooms = true;
  mocks.sharedBlocks = true;
  mocks.holdWrites = true;
  show();

  const settleAll = async () => {
    await act(async () => {
      const callbacks = mocks.pendingSettlements.splice(0);
      for (const cb of callbacks) cb();
      await Promise.resolve();
    });
  };

  // 1. RoomsPage createRoom: empty name does not stick ref; same-tick double-submit fires once.
  const nameInput = screen.getByLabelText<HTMLInputElement>(
    en.admin.rooms.namePlaceholder,
  );
  const createForm = nameInput.closest("form")!;
  fireEvent.submit(createForm);
  expect(mocks.calls).toHaveLength(0);
  fireEvent.change(nameInput, { target: { value: "Room 404" } });
  fireEvent.submit(createForm);
  fireEvent.submit(createForm);
  expect(
    mocks.calls.filter((c) => c.operation === "createRoom"),
  ).toHaveLength(1);
  await settleAll();
  fireEvent.change(nameInput, { target: { value: "Room 405" } });
  fireEvent.submit(createForm);
  expect(
    mocks.calls.filter((c) => c.operation === "createRoom"),
  ).toHaveLength(2);
  await settleAll();

  // 2. RoomCard: updateRoomAvailability, createBlock (after invalid range), editBlock, removeBlock.
  const science = screen.getByRole("article", { name: "Science room" });
  fireEvent.click(
    within(science).getByRole("button", { name: en.admin.rooms.editDetails }),
  );
  fireEvent.click(
    within(science).getByRole("radio", {
      name: en.admin.rooms.selectedSlotsOption,
    }),
  );
  const saveAvail = within(science).getByRole("button", {
    name: en.admin.rooms.saveAvailability,
  });
  fireEvent.click(saveAvail);
  fireEvent.click(saveAvail);
  expect(
    mocks.calls.filter((c) => c.operation === "updateRoomAvailability"),
  ).toHaveLength(1);
  await settleAll();

  fireEvent.click(
    within(science).getByRole("button", { name: en.admin.rooms.addPeriod }),
  );
  const addForm = within(science).getByRole("form", {
    name: en.admin.rooms.addPeriod,
  });
  // Invalid time range must not stick ref.
  fireEvent.change(within(addForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "11:00" },
  });
  fireEvent.submit(addForm);
  expect(
    mocks.calls.filter((c) => c.operation === "createBlock"),
  ).toHaveLength(0);
  fireEvent.change(within(addForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "13:00" },
  });
  fireEvent.submit(addForm);
  fireEvent.submit(addForm);
  expect(
    mocks.calls.filter((c) => c.operation === "createBlock"),
  ).toHaveLength(1);
  await settleAll();

  fireEvent.click(
    within(science).getByRole("button", {
      name: "Remove Period: Monday 23:00",
    }),
  );
  const confirmRemove = within(science).getByRole("button", {
    name: en.admin.rooms.confirmRemoveButton,
  });
  fireEvent.click(confirmRemove);
  fireEvent.click(confirmRemove);
  expect(
    mocks.calls.filter((c) => c.operation === "removeBlock"),
  ).toHaveLength(1);
  await settleAll();

  // 3. SharedBlockedPeriodsCard: batchCreateBlocks and batchUpdateBlocks.
  const sharedSection = screen.getByRole("region", {
    name: en.admin.rooms.sharedScheduleTitle,
  });
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: en.admin.rooms.bulkAddPeriod,
    }),
  );
  const bulkForm = within(sharedSection).getByRole("form", {
    name: en.admin.rooms.bulkAddTitle,
  });
  // Invalid range must not stick ref.
  fireEvent.change(within(bulkForm).getByLabelText(en.admin.rooms.start), {
    target: { value: "18:00" },
  });
  fireEvent.change(within(bulkForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "17:00" },
  });
  fireEvent.submit(bulkForm);
  expect(
    mocks.calls.filter((c) => c.operation === "batchCreateBlocks"),
  ).toHaveLength(0);
  fireEvent.change(within(bulkForm).getByLabelText(en.admin.rooms.end), {
    target: { value: "19:30" },
  });
  fireEvent.submit(bulkForm);
  fireEvent.submit(bulkForm);
  expect(
    mocks.calls.filter((c) => c.operation === "batchCreateBlocks"),
  ).toHaveLength(1);
  await settleAll();

  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: en.admin.rooms.showSharedRules,
    }),
  );
  fireEvent.click(
    within(sharedSection).getByRole("button", {
      name: "Edit: Night Study Halls",
    }),
  );
  const editSharedForm = within(sharedSection).getByRole("form", {
    name: en.admin.rooms.bulkEditTitle,
  });
  fireEvent.submit(editSharedForm);
  fireEvent.submit(editSharedForm);
  expect(
    mocks.calls.filter((c) => c.operation === "batchUpdateBlocks"),
  ).toHaveLength(1);
  await settleAll();
});
