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
import zh from "../../../../../messages/zh.json";
import { ReadOnlyProvider } from "~/app/_components/read-only";
import { createTestQueryClient } from "~/test/query-client";

const DEFAULT_ANNOUNCEMENT = {
  id: "ann-1",
  title: "Existing title",
  body: "Existing body",
  pinned: false,
  active: true,
  audienceRestricted: false,
  recipientTutorIds: [] as string[],
  createdAt: new Date("2026-09-10T00:00:00Z"),
  createdBy: { name: "Staff" },
  _count: { acks: 2 },
};

type UpdateError = {
  message: string;
  data?: { code?: string; approvalId?: string };
};

type UpdateMode =
  | "succeed"
  | "conflict"
  | "notFound"
  | "queued"
  | "error"
  | "noop";

type MockState = {
  announcementsData: (typeof DEFAULT_ANNOUNCEMENT)[];
  announcementsError: Error | null;
  refetchAnnouncements: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  updatePending: boolean;
  updateError: UpdateError | null;
  updateMode: UpdateMode;
  updateMutate: ReturnType<typeof vi.fn<(input: unknown) => void>>;
  updateReset: ReturnType<typeof vi.fn<() => void>>;
  createPending: boolean;
  createError: UpdateError | null;
  createMutate: ReturnType<typeof vi.fn<(input: unknown) => void>>;
  createReset: ReturnType<typeof vi.fn<() => void>>;
  deleteMutateAsync: ReturnType<
    typeof vi.fn<(input: unknown) => Promise<unknown>>
  >;
  invalidateAnnouncements: ReturnType<typeof vi.fn<() => Promise<unknown>>>;
  invalidateTutorAnnouncements: ReturnType<
    typeof vi.fn<() => Promise<unknown>>
  >;
};

const state = vi.hoisted(
  (): MockState => ({
    announcementsData: [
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
    announcementsError: null,
    refetchAnnouncements: vi.fn<() => Promise<unknown>>(),
    updatePending: false,
    updateError: null,
    updateMode: "succeed",
    updateMutate: vi.fn<(input: unknown) => void>(),
    updateReset: vi.fn<() => void>(),
    createPending: false,
    createError: null,
    createMutate: vi.fn<(input: unknown) => void>(),
    createReset: vi.fn<() => void>(),
    deleteMutateAsync: vi.fn<(input: unknown) => Promise<unknown>>(),
    invalidateAnnouncements: vi.fn<() => Promise<unknown>>(),
    invalidateTutorAnnouncements: vi.fn<() => Promise<unknown>>(),
  }),
);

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
          data: state.announcementsData,
          error: state.announcementsError,
          isLoading: false,
          isFetching: false,
          isSuccess: !state.announcementsError,
          refetch: state.refetchAnnouncements,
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
          isPending: state.createPending,
          error: state.createError,
          reset: state.createReset,
          mutate: (input: unknown) => {
            state.createMutate(input);
            if (state.createError) return;
            void opts?.onSuccess?.();
          },
        }),
      },
      updateAnnouncement: {
        useMutation: (opts?: {
          onSuccess?: (
            data?: unknown,
            variables?: Record<string, unknown>,
          ) => Promise<void> | void;
          onError?: (err: UpdateError) => void;
          onSettled?: () => void;
        }) => ({
          isPending: state.updatePending,
          error: state.updateError,
          reset: state.updateReset,
          mutate: (input: Record<string, unknown>) => {
            state.updateMutate(input);
            if (state.updateMode === "conflict") {
              const err: UpdateError = {
                message: "This announcement changed. Reload before saving.",
                data: { code: "CONFLICT" },
              };
              state.updateError = err;
              opts?.onError?.(err);
              opts?.onSettled?.();
              return;
            }
            if (state.updateMode === "notFound") {
              const err: UpdateError = {
                message: "Not found",
                data: { code: "NOT_FOUND" },
              };
              state.updateError = err;
              opts?.onError?.(err);
              opts?.onSettled?.();
              return;
            }
            if (state.updateMode === "queued") {
              const err: UpdateError = {
                message: "Queued for approval",
                data: { approvalId: "approval-ann-1" },
              };
              state.updateError = err;
              opts?.onError?.(err);
              opts?.onSettled?.();
              return;
            }
            if (state.updateMode === "noop") return;
            void Promise.resolve(opts?.onSuccess?.(undefined, input)).finally(
              () => opts?.onSettled?.(),
            );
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

function mount(readOnly = false, locale: "en" | "zh" = "en") {
  const client = createTestQueryClient();
  const messages = locale === "zh" ? zh : en;
  const renderTree = () => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale={locale} timeZone="UTC" messages={messages}>
        <ReadOnlyProvider value={readOnly}>
          <AnnouncementsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const view = render(renderTree());
  return { ...view, rerenderPage: () => view.rerender(renderTree()) };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.announcementsData = [{ ...DEFAULT_ANNOUNCEMENT }];
  state.announcementsError = null;
  state.refetchAnnouncements.mockReset().mockImplementation(async () => ({
    isSuccess: true,
    isError: false,
    data: state.announcementsData,
  }));
  state.updatePending = false;
  state.updateError = null;
  state.updateMode = "succeed";
  state.updateReset.mockReset().mockImplementation(() => {
    state.updateError = null;
  });
  state.createPending = false;
  state.createError = null;
  state.createReset.mockReset().mockImplementation(() => {
    state.createError = null;
  });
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

it("sends expectedAnnouncement on Save, Pin/Unpin, and Activate/Deactivate with updated post-save baselines (#1317)", async () => {
  mount();

  // 1. Edit title + body and Save
  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "  Updated title  " },
  });
  fireEvent.change(screen.getByDisplayValue("Existing body"), {
    target: { value: "  Updated body  " },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );
  expect(state.updateMutate).toHaveBeenNthCalledWith(1, {
    id: "ann-1",
    title: "Updated title",
    body: "Updated body",
    expectedAnnouncement: {
      title: "Existing title",
      body: "Existing body",
      pinned: false,
      active: true,
    },
  });

  // Wait for post-save synchronization to settle; Save disables cleanly and baseline updates.
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.save,
      }).disabled,
    ).toBe(true),
  );
  expect(screen.getByDisplayValue("Updated title")).toBeTruthy();

  // 2. Pin sends the post-save baseline as expectedAnnouncement
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.pin }),
  );
  expect(state.updateMutate).toHaveBeenNthCalledWith(2, {
    id: "ann-1",
    pinned: true,
    expectedAnnouncement: {
      title: "Updated title",
      body: "Updated body",
      pinned: false,
      active: true,
    },
  });
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.unpin,
      }).disabled,
    ).toBe(false),
  );

  // 3. Deactivate sends the post-pin baseline as expectedAnnouncement
  fireEvent.click(
    screen.getByRole("button", {
      name: en.admin.announcements.card.deactivate,
    }),
  );
  expect(state.updateMutate).toHaveBeenNthCalledWith(3, {
    id: "ann-1",
    active: false,
    expectedAnnouncement: {
      title: "Updated title",
      body: "Updated body",
      pinned: true,
      active: true,
    },
  });
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.reactivate,
      }).disabled,
    ).toBe(false),
  );
});

it("adopts incoming server updates into draft and baseline when locally clean without marking dirty (#1317)", async () => {
  const view = mount();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.save,
    }).disabled,
  ).toBe(true);

  state.announcementsData = [
    {
      ...DEFAULT_ANNOUNCEMENT,
      title: "External title",
      body: "External body",
      pinned: true,
      active: false,
    },
  ];
  view.rerenderPage();

  expect(screen.getByDisplayValue("External title")).toBeTruthy();
  expect(screen.getByDisplayValue("External body")).toBeTruthy();
  // Still clean: Save stays disabled!
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.save,
    }).disabled,
  ).toBe(true);

  // Subsequent Unpin uses the adopted baseline.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.unpin }),
  );
  expect(state.updateMutate).toHaveBeenCalledWith({
    id: "ann-1",
    pinned: false,
    expectedAnnouncement: {
      title: "External title",
      body: "External body",
      pinned: true,
      active: false,
    },
  });
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.pin,
      }).disabled,
    ).toBe(false),
  );
});

it("retains dirty draft and original baseline on background refetch, and Pin while dirty updates only baseline.pinned (#1317)", async () => {
  const client = createTestQueryClient();
  const renderTree = () => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ReadOnlyProvider value={false}>
          <AnnouncementsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const view = render(renderTree());

  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "My unsaved draft" },
  });

  // External refetch arrives while dirty: must NOT overwrite draft or baseline.
  state.announcementsData = [
    {
      ...DEFAULT_ANNOUNCEMENT,
      title: "Remote title",
      body: "Remote body",
      pinned: true,
      active: false,
    },
  ];
  view.rerender(renderTree());

  expect(screen.getByDisplayValue("My unsaved draft")).toBeTruthy();
  expect(screen.getByDisplayValue("Existing body")).toBeTruthy();

  // Pin while dirty sends original baseline and preserves the unsaved title draft on success.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.pin }),
  );
  expect(state.updateMutate).toHaveBeenNthCalledWith(1, {
    id: "ann-1",
    pinned: true,
    expectedAnnouncement: {
      title: "Existing title",
      body: "Existing body",
      pinned: false,
      active: true,
    },
  });

  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.save,
      }).disabled,
    ).toBe(false),
  );
  expect(screen.getByDisplayValue("My unsaved draft")).toBeTruthy();

  // Subsequent Save carries pinned: true from our own Pin while preserving the original title/body baseline.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );
  expect(state.updateMutate).toHaveBeenNthCalledWith(2, {
    id: "ann-1",
    title: "My unsaved draft",
    body: "Existing body",
    expectedAnnouncement: {
      title: "Existing title",
      body: "Existing body",
      pinned: true,
      active: true,
    },
  });
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.admin.announcements.card.save,
      }).disabled,
    ).toBe(true),
  );
});

it("keeps original baseline across CONFLICT retries on dirty Save and clean Pin, and replaces only after explicit Reload succeeds (#1317)", async () => {
  const client = createTestQueryClient();
  const renderTree = () => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <ReadOnlyProvider value={false}>
          <AnnouncementsPage />
        </ReadOnlyProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const view = render(renderTree());

  // --- Dirty Save CONFLICT ---
  state.updateMode = "conflict";
  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "Conflicting draft" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );

  const remoteV2 = {
    ...DEFAULT_ANNOUNCEMENT,
    title: "Remote v2",
    body: "Remote body v2",
    pinned: true,
    active: true,
  };
  state.announcementsData = [remoteV2];
  view.rerender(renderTree());

  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );
  expect(screen.getByDisplayValue("Conflicting draft")).toBeTruthy();

  // Retry Save without Reload still sends original baseline.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );
  expect(state.updateMutate).toHaveBeenLastCalledWith({
    id: "ann-1",
    title: "Conflicting draft",
    body: "Existing body",
    expectedAnnouncement: {
      title: "Existing title",
      body: "Existing body",
      pinned: false,
      active: true,
    },
  });

  // Failed Reload retains draft, conflict notice, and original baseline.
  state.refetchAnnouncements.mockResolvedValueOnce({
    isSuccess: false,
    isError: true,
    error: new Error("Offline"),
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await screen.findByText(
    en.managementRecovery.refreshFailed.replace(
      "{section}",
      en.admin.announcements.title,
    ),
  );
  expect(screen.getByDisplayValue("Conflicting draft")).toBeTruthy();

  // Successful Reload adopts fresh server state and clears conflict.
  state.refetchAnnouncements.mockResolvedValueOnce({
    isSuccess: true,
    isError: false,
    data: [remoteV2],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await waitFor(() =>
    expect(screen.getByDisplayValue("Remote v2")).toBeTruthy(),
  );
  view.rerender(renderTree());
  expect(screen.getByDisplayValue("Remote body v2")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.save,
    }).disabled,
  ).toBe(true);

  // --- Clean Pin CONFLICT must not silently adopt newer props on background refetch ---
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.unpin }),
  );
  const remoteV3 = {
    ...remoteV2,
    title: "Remote v3",
    body: "Remote body v3",
    pinned: false,
  };
  state.announcementsData = [remoteV3];
  view.rerender(renderTree());

  // Still pinned to Remote v2 while conflict is unresolved!
  expect(screen.getByDisplayValue("Remote v2")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.unpin }),
  );
  expect(state.updateMutate).toHaveBeenLastCalledWith({
    id: "ann-1",
    pinned: false,
    expectedAnnouncement: {
      title: "Remote v2",
      body: "Remote body v2",
      pinned: true,
      active: true,
    },
  });

  // Explicit Reload adopts Remote v3 cleanly.
  state.refetchAnnouncements.mockResolvedValueOnce({
    isSuccess: true,
    isError: false,
    data: [remoteV3],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await waitFor(() =>
    expect(screen.getByDisplayValue("Remote v3")).toBeTruthy(),
  );
  view.rerender(renderTree());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("recovers from a failed post-save refresh with read-only Retry refresh without replaying updateAnnouncement (#1317)", async () => {
  state.invalidateAnnouncements.mockRejectedValueOnce(
    new Error("Refresh failed"),
  );
  mount();

  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "Committed title" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );

  await screen.findByText(en.profileCompletion.refreshFailed);
  expect(state.updateMutate).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.pin,
    }).disabled,
  ).toBe(true);

  // Retry refresh runs reads only and unlocks the card once refresh succeeds.
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.retryRefresh }),
  );
  await waitFor(() =>
    expect(
      screen.queryByText(en.profileCompletion.refreshFailed),
    ).toBeNull(),
  );
  expect(state.updateMutate).toHaveBeenCalledTimes(1);
  expect(state.invalidateAnnouncements).toHaveBeenCalledTimes(2);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.admin.announcements.card.pin,
    }).disabled,
  ).toBe(false);
});

it("handles NOT_FOUND conflict with Reload, blocks same-tick mutations during Reload, renders QueuedApprovalNotice cleanly, and keeps readOnly view live (#1317)", async () => {
  // 1. NOT_FOUND + same-tick Reload guard + successful Reload when deleted
  state.updateMode = "notFound";
  const view = mount();
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.pin }),
  );
  view.rerenderPage();
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.notFound,
  );

  let resolveRefetch!: (val: {
    isSuccess: true;
    isError: false;
    data: typeof state.announcementsData;
  }) => void;
  state.refetchAnnouncements.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRefetch = resolve;
      }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  // Same-tick Pin click while Reload is in flight must be blocked.
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.pin }),
  );
  expect(state.updateMutate).toHaveBeenCalledTimes(1);

  state.announcementsData = [];
  resolveRefetch({ isSuccess: true, isError: false, data: [] });
  await waitFor(() => expect(state.refetchAnnouncements).toHaveBeenCalledTimes(1));
  view.rerenderPage();
  expect(screen.queryByDisplayValue("Existing title")).toBeNull();
  cleanup();

  // 2. Queued approval on AnnouncementCard retains draft without showing conflict Reload
  state.announcementsData = [{ ...DEFAULT_ANNOUNCEMENT }];
  state.updateError = null;
  state.updateMode = "queued";
  const queuedView = mount();
  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "Pending approval title" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );
  queuedView.rerenderPage();
  expect(screen.getByDisplayValue("Pending approval title")).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.profileCompletion.reload }),
  ).toBeNull();
  expect(screen.getByText(en.approvals.queuedBody)).toBeTruthy();
  cleanup();

  // 3. Read-only mode renders live props directly and omits edit controls
  state.announcementsData = [{ ...DEFAULT_ANNOUNCEMENT }];
  state.updateError = null;
  const roView = mount(true);
  expect(screen.getByText("Existing title")).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.admin.announcements.card.save }),
  ).toBeNull();
  state.announcementsData = [
    { ...DEFAULT_ANNOUNCEMENT, title: "Live RO title", pinned: true },
  ];
  roView.rerenderPage();
  expect(screen.getByText("Live RO title")).toBeTruthy();
});

it("keeps reloaded baseline even before parent prop updates, clears reloadFailed on page-level Retry, and disables Reload while review-blocked (#1317)", async () => {
  // 1. Stale pre-reload prop on immediate rerender must not revert freshly reloaded state.
  state.updateMode = "conflict";
  const view = mount();
  fireEvent.change(screen.getByDisplayValue("Existing title"), {
    target: { value: "Stale draft" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.save }),
  );
  view.rerenderPage();

  const freshFromRefetch = {
    ...DEFAULT_ANNOUNCEMENT,
    title: "Fresh Reloaded Title",
    body: "Fresh Reloaded Body",
    pinned: true,
    active: true,
  };
  // Deliberately leave state.announcementsData at the stale pre-reload value while refetch returns fresh data.
  state.refetchAnnouncements.mockResolvedValueOnce({
    isSuccess: true,
    isError: false,
    data: [freshFromRefetch],
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await waitFor(() =>
    expect(screen.getByDisplayValue("Fresh Reloaded Title")).toBeTruthy(),
  );
  // Rerender while parent prop `a` is STILL the stale pre-reload object.
  view.rerenderPage();
  expect(screen.getByDisplayValue("Fresh Reloaded Title")).toBeTruthy();
  expect(screen.getByDisplayValue("Fresh Reloaded Body")).toBeTruthy();

  // 2. Failed Reload with announcements.error shows one refresh-failed banner and clears on page-level Retry.
  state.announcementsData = [freshFromRefetch];
  view.rerenderPage();
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.unpin }),
  );
  view.rerenderPage();

  state.refetchAnnouncements.mockImplementationOnce(async () => {
    state.announcementsError = new Error("Offline");
    return {
      isSuccess: false,
      isError: true,
      error: state.announcementsError,
    };
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.profileCompletion.reload }),
  );
  await waitFor(() =>
    expect(state.refetchAnnouncements).toHaveBeenCalledTimes(2),
  );
  view.rerenderPage();

  const refreshMsg = en.managementRecovery.refreshFailed.replace(
    "{section}",
    en.admin.announcements.title,
  );
  expect(screen.getAllByText(refreshMsg)).toHaveLength(1);

  state.refetchAnnouncements.mockImplementationOnce(async () => {
    state.announcementsError = null;
    return {
      isSuccess: true,
      isError: false,
      data: state.announcementsData,
    };
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: en.managementRecovery.retry.replace(
        "{section}",
        en.admin.announcements.title,
      ),
    }),
  );
  await waitFor(() =>
    expect(state.refetchAnnouncements).toHaveBeenCalledTimes(3),
  );
  view.rerenderPage();
  expect(screen.queryByText(refreshMsg)).toBeNull();

  // 3. Reload button is disabled when delete review has blocked the card (e.g., delete refresh failed).
  state.invalidateAnnouncements.mockRejectedValueOnce(
    new Error("Delete refresh failed"),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.card.delete }),
  );
  const delDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(delDialog).getByRole("button", { name: en.common.delete }),
  );
  await within(delDialog).findByText(en.actionReview.refreshFailed);
  fireEvent.click(
    within(delDialog).getByRole("button", { name: en.common.close }),
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.profileCompletion.reload,
    }).disabled,
  ).toBe(true);
});

it("clears stale create errors, queued-approval notices, and validation markers on close/reopen while retaining draft (#1430)", () => {
  const view = mount();
  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.create }),
  );
  const dialog = screen.getByRole("dialog");

  // Trigger validation errors, then type draft and simulate server error.
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.admin.announcements.new.broadcast,
    }),
  );
  expect(
    within(dialog).getByText(en.formValidation.titleRequired),
  ).toBeTruthy();

  fireEvent.change(
    within(dialog).getByLabelText(en.admin.announcements.new.titlePlaceholder),
    { target: { value: "Retained title" } },
  );
  state.createError = { message: "Server unavailable" };
  view.rerenderPage();
  expect(within(dialog).getByRole("alert").textContent).toBe(
    "Server unavailable",
  );

  // Close clears mutation error and validation state; reopen keeps the draft clean.
  fireEvent.click(within(dialog).getByRole("button", { name: en.common.close }));
  expect(state.createReset).toHaveBeenCalled();
  view.rerenderPage();

  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.create }),
  );
  const reopened = screen.getByRole("dialog");
  expect(
    within(reopened).getByLabelText<HTMLInputElement>(
      en.admin.announcements.new.titlePlaceholder,
    ).value,
  ).toBe("Retained title");
  expect(within(reopened).queryByRole("alert")).toBeNull();
  expect(
    within(reopened).queryByText(en.formValidation.titleRequired),
  ).toBeNull();

  // Queued approval notice clears across close/reopen as well.
  state.createError = {
    message: "ApprovalQueued:appr-ann-99",
    data: { code: "PRECONDITION_FAILED", approvalId: "appr-ann-99" },
  };
  view.rerenderPage();
  expect(within(reopened).getByText(en.approvals.queuedBody)).toBeTruthy();

  fireEvent.click(
    within(reopened).getByRole("button", { name: en.common.close }),
  );
  view.rerenderPage();

  fireEvent.click(
    screen.getByRole("button", { name: en.admin.announcements.create }),
  );
  const reopenedAfterQueue = screen.getByRole("dialog");
  expect(
    within(reopenedAfterQueue).queryByText(en.approvals.queuedBody),
  ).toBeNull();
});

it("localizes create.error and update.error in zh instead of rendering raw English or tRPC codes (#1430)", () => {
  state.updateError = {
    message: "FORBIDDEN",
    data: { code: "FORBIDDEN" },
  };
  const view = mount(false, "zh");
  expect(screen.getByRole("alert").textContent).toBe("你没有权限执行此操作。");
  expect(screen.getByRole("alert").textContent).not.toContain("FORBIDDEN");

  state.updateError = {
    message: "Raw English update failure",
    data: { code: "BAD_REQUEST" },
  };
  view.rerenderPage();
  expect(screen.getByRole("alert").textContent).toBe(
    zh.errorRecovery.badRequest,
  );
  expect(screen.getByRole("alert").textContent).not.toContain(
    "Raw English update failure",
  );

  // Create modal error localization in zh
  state.updateError = null;
  view.rerenderPage();
  fireEvent.click(
    screen.getByRole("button", { name: zh.admin.announcements.create }),
  );
  const dialog = screen.getByRole("dialog");
  state.createError = {
    message: "UNAUTHORIZED",
    data: { code: "UNAUTHORIZED" },
  };
  view.rerenderPage();
  expect(within(dialog).getByRole("alert").textContent).toBe(
    "请重新登录以继续。",
  );

  state.createError = {
    message: "Select at least one announcement recipient.",
    data: { code: "BAD_REQUEST" },
  };
  view.rerenderPage();
  expect(within(dialog).getByRole("alert").textContent).toBe(
    zh.errorRecovery.badRequest,
  );
  expect(within(dialog).getByRole("alert").textContent).not.toContain(
    "Select at least one announcement recipient.",
  );
});
