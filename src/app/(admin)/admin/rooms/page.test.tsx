/** @vitest-environment jsdom */
import {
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
  moreRooms: false,
  queryError: null as { message: string } | null,
  writeError: null as { message: string; data?: { approvalId: string } } | null,
  calls: [] as { operation: string; input: unknown }[],
  invalidate: vi.fn(async () => undefined),
  refetch: vi.fn(),
}));

vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => mocks.role === "VIEWER",
}));
vi.mock("~/trpc/react", () => {
  const mutation = (operation: string) => ({
    useMutation: (options?: {
      onSuccess: () => Promise<unknown>;
      onError: (error: NonNullable<typeof mocks.writeError>) => void;
    }) => ({
      isPending: mocks.pending,
      mutate: (input: unknown) => {
        mocks.calls.push({ operation, input });
        if (mocks.writeError) options?.onError(mocks.writeError);
        else void options?.onSuccess();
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
      useUtils: () => ({ admin: { rooms: { invalidate: mocks.invalidate } } }),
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
                      name: "Science room",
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
                      ],
                    },
                    ...(mocks.moreRooms
                      ? [
                          {
                            id: "room-beta",
                            name: "Library",
                            restrictToAllowedSlots: false,
                            allowedSlots: [],
                            unavailabilities: [],
                          },
                        ]
                      : []),
                  ],
            isLoading: mocks.loading,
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
      },
    },
  };
});

beforeEach(() => {
  mocks.role = "ADMIN";
  mocks.pending = false;
  mocks.loading = false;
  mocks.removed = false;
  mocks.moreRooms = false;
  mocks.queryError = null;
  mocks.writeError = null;
  mocks.calls = [];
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
          name: role === "COORDINATOR" ? en.roomOrder.request : en.roomOrder.save,
        }),
      ).toBeTruthy();
      expect(screen.queryByRole("button", {
        name: role === "COORDINATOR" ? en.roomOrder.save : en.roomOrder.request,
      })).toBeNull();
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
  const reason =
    within(science).getByLabelText<HTMLTextAreaElement>("Reason (optional)");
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
  expect(within(science).getByLabelText("Reason (optional)")).toBe(reason);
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
  fireEvent.change(screen.getByLabelText("Reason (optional)"), {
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
  fireEvent.change(screen.getByLabelText("Reason (optional)"), {
    target: { value: "Keep my draft" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save blocked period" }));
  expect(screen.getByRole("alert").textContent).toContain("overlaps");
  expect(
    screen.getByLabelText<HTMLInputElement>("Reason (optional)").value,
  ).toBe("Keep my draft");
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
  fireEvent.change(screen.getByLabelText("Reason (optional)"), {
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
