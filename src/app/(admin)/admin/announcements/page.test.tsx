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
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: { announcements: { invalidate: vi.fn() } },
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
              _count: { acks: 0 },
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
              subjects: [],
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
        useMutation: () => ({
          mutate: mocks.create,
          isPending: false,
          error: null,
        }),
      },
      updateAnnouncement: {
        useMutation: () => ({
          mutate: mocks.update,
          isPending: false,
          error: null,
        }),
      },
      deleteAnnouncement: {
        useMutation: () => ({
          mutateAsync: vi.fn(),
          isPending: false,
        }),
      },
    },
  },
}));

import AnnouncementsPage from "./page";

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
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <AnnouncementsPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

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
  expect(mocks.update).not.toHaveBeenCalled();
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
  expect(mocks.create).not.toHaveBeenCalled();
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
