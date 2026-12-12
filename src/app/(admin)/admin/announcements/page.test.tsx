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
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { createTestQueryClient } from "~/test/query-client";
import AnnouncementsPage from "./page";

const state = vi.hoisted(() => ({
  updatePending: false,
  updateMutate: vi.fn(),
  createMutate: vi.fn(),
  deleteMutateAsync: vi.fn(),
  invalidateAnnouncements: vi.fn(),
  invalidateTutorAnnouncements: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        announcements: { invalidate: state.invalidateAnnouncements },
      },
      tutor: {
        myAnnouncements: { invalidate: state.invalidateTutorAnnouncements },
      },
    }),
    admin: {
      announcements: {
        useQuery: () => ({
          isSuccess: true,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "ann-1",
              title: "Weekly reminder",
              body: "Submit attendance by Friday.",
              pinned: false,
              active: true,
              audienceRestricted: false,
              recipientTutorIds: [],
              createdAt: new Date("2026-10-01T00:00:00Z"),
              createdBy: { name: "Alex Head" },
              _count: { acks: 2 },
            },
          ],
        }),
      },
      announcementCandidates: {
        useQuery: () => ({
          isSuccess: true,
          isLoading: false,
          isError: false,
          isFetching: false,
          error: null,
          refetch: vi.fn(),
          data: [
            {
              id: "tutor-1",
              name: "Alice Tutor",
              gradeLevel: "G11",
              status: "ACTIVE",
              activeTutees: 1,
              subjects: ["Math"],
            },
          ],
        }),
      },
      createAnnouncement: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => ({
          isPending: false,
          error: null,
          mutate: (input: unknown) => {
            state.createMutate(input);
            void opts?.onSuccess?.();
          },
        }),
      },
      updateAnnouncement: {
        useMutation: (opts?: { onSuccess?: () => Promise<void> | void }) => ({
          isPending: state.updatePending,
          error: null,
          mutate: (input: unknown) => {
            state.updateMutate(input);
            void opts?.onSuccess?.();
          },
        }),
      },
      deleteAnnouncement: {
        useMutation: () => ({
          isPending: false,
          mutateAsync: state.deleteMutateAsync,
        }),
      },
    },
  },
}));

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <ReadOnlyProvider value={false}>
          <AnnouncementsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.updatePending = false;
  state.invalidateAnnouncements.mockResolvedValue(undefined);
  state.invalidateTutorAnnouncements.mockResolvedValue(undefined);
  state.deleteMutateAsync.mockResolvedValue({ ok: true });
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
afterEach(cleanup);

it("disables Pin/Unpin and Deactivate/Reactivate buttons while updateAnnouncement is pending (#1088)", () => {
  state.updatePending = true;
  mount();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.pin,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.deactivate,
    }).disabled,
  ).toBe(true);
});

it("invalidates both admin.announcements and tutor.myAnnouncements on update, create, and delete (#1088)", async () => {
  mount();

  // Pin toggle (update)
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.pin }),
  );
  await waitFor(() => {
    expect(state.invalidateAnnouncements).toHaveBeenCalledTimes(1);
    expect(state.invalidateTutorAnnouncements).toHaveBeenCalledTimes(1);
  });

  // Delete via action review
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.delete }),
  );
  const deleteDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(deleteDialog).getByRole("button", { name: en.common.delete }),
  );
  await waitFor(() => {
    expect(state.invalidateAnnouncements).toHaveBeenCalledTimes(2);
    expect(state.invalidateTutorAnnouncements).toHaveBeenCalledTimes(2);
  });
  fireEvent.click(
    within(deleteDialog).getByRole("button", { name: en.common.close }),
  );

  // Create
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.create }),
  );
  const createDialog = screen.getByRole("dialog");
  fireEvent.change(
    within(createDialog).getByLabelText(
      en.admin.announcements.new.titlePlaceholder,
    ),
    { target: { value: "New update" } },
  );
  fireEvent.change(
    within(createDialog).getByLabelText(en.admin.announcements.messageLabel),
    { target: { value: "New message body" } },
  );
  fireEvent.click(
    within(createDialog).getByRole("button", {
      name: en.admin.announcements.new.broadcast,
    }),
  );
  await waitFor(() => {
    expect(state.invalidateAnnouncements).toHaveBeenCalledTimes(3);
    expect(state.invalidateTutorAnnouncements).toHaveBeenCalledTimes(3);
  });
});
