// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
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
import { createTestQueryClient } from "~/test/query-client";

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
          data: [
            {
              id: "ann-1",
              title: "Existing title",
              body: "Existing body",
              pinned: false,
              active: true,
              audienceRestricted: false,
              recipientTutorIds: [],
              createdAt: new Date("2026-09-10T00:00:00Z"),
              createdBy: { name: "Staff" },
              _count: { acks: 2 },
            },
          ],
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      announcementCandidates: {
        useQuery: () => ({
          data: [
            {
              id: "tutor-1",
              englishName: "Alex Tutor",
              username: "alex",
              status: "ACTIVE",
              subjects: ["Math"],
            },
          ],
          error: null,
          isLoading: false,
          isError: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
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

import AnnouncementsPage from "./page";

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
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

it("keeps Save and Broadcast enabled on blank input and shows inline FieldError diagnostics (#1044)", () => {
  mount();

  // Existing card: clearing title keeps Save enabled and validates inline
  const titleInput = screen.getByDisplayValue("Existing title");
  fireEvent.change(titleInput, { target: { value: "   " } });
  const saveBtn = screen.getByRole<HTMLButtonElement>("button", {
    name: en.admin.announcements.card.save,
  });
  expect(saveBtn.disabled).toBe(false);
  fireEvent.click(saveBtn);
  expect(state.updateMutate).not.toHaveBeenCalled();
  expect(titleInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(titleInput);
  expect(screen.getByText(en.formValidation.titleRequired)).toBeTruthy();

  // Create dialog: Broadcast stays enabled on empty title/body and validates inline
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.create }),
  );
  const dialog = screen.getByRole("dialog");
  const broadcastBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.admin.announcements.new.broadcast,
  });
  expect(broadcastBtn.disabled).toBe(false);
  fireEvent.click(broadcastBtn);
  expect(state.createMutate).not.toHaveBeenCalled();
  const dialogTitle = within(dialog).getByLabelText(
    en.admin.announcements.new.titlePlaceholder,
  );
  expect(dialogTitle.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(dialogTitle);
  expect(
    within(dialog).getByText(en.formValidation.titleRequired),
  ).toBeTruthy();
  expect(within(dialog).getByText(en.formValidation.enterMessage)).toBeTruthy();
});
