// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import { createTestQueryClient } from "~/test/query-client";
import { MessageAdmin, MessagePermissions } from "./message-admin";
import { SessionViewProvider } from "./session-view-state";
import { viewStateKey, writeViewState } from "~/lib/session-view-state";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

let perfNow = 1_000;
const advanceDelay = () => {
  perfNow += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });
};
const mocks = vi.hoisted(() => ({
  useRealQuery: false,
  realSettings: vi.fn<() => Promise<unknown>>(),
  realPeople:
    vi.fn<(input: { search: string; page: number }) => Promise<unknown>>(),
  realUserPermission: vi.fn<(input: { userId: string }) => Promise<unknown>>(),
  role: "HEAD",
  review: vi.fn(),
  moderate: vi.fn(),
  save: vi.fn(),
  saveReset: vi.fn(),
  saveTriggerSuccess: false,
  saveError: null as { message: string; data?: { code?: string; approvalId?: string } } | null,
  restrict: vi.fn(),
  restrictReset: vi.fn(),
  restrictError: null as { message: string; data?: { code?: string; approvalId?: string } } | null,
  restrictReject: null as (Error & { data?: { code?: string } }) | null,
  reset: vi.fn(),
  opened: false,
  more: false,
  supervision: vi.fn(),
  supervisionRefetch: vi.fn(),
  people: vi.fn(),
  peopleRefetch: vi.fn(),
  peopleMore: false,
  supervisionCode: undefined as string | undefined,
  settingsUpdatedAt: new Date("2026-09-10T00:00:00Z"),
  settingsRefetch: vi.fn(),
  userPermissionData: undefined as
    | {
        source: "ROLE" | "USER" | "DEFAULT";
        groups: string[];
        restricted: boolean;
        restrictionUpdatedAt: Date | null;
        suspended: boolean;
        role: string;
        updatedAt: Date | null;
      }
    | undefined,
  userPermissionError: null as { message: string; data?: { code?: string } } | null,
  userPermissionRefetch: vi.fn(),
}));
vi.mock("~/trpc/react", async () => {
  const { useContext } = await import("react");
  const { QueryClient, QueryClientContext, useQuery } = await import(
    "@tanstack/react-query"
  );
  const fallbackClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false, gcTime: Infinity },
    },
  });
  return {
    api: {
      account: { me: { useQuery: () => ({ data: { role: mocks.role } }) } },
      messaging: {
        supervision: {
          useQuery: (input: unknown) => {
            mocks.supervision(input);
            return {
              error: mocks.supervisionCode
                ? {
                    message: "Private access denied",
                    data: { code: mocks.supervisionCode },
                  }
                : null,
              isSuccess: !mocks.supervisionCode,
              isFetching: false,
              data: {
                more: mocks.more,
                rows: [
                  {
                    id: "m1",
                    senderId: "a",
                    recipientId: "b",
                    sender: { name: "Sender", username: "sender" },
                    recipient: { name: "Recipient", username: "recipient" },
                    createdAt: new Date("2026-09-13T01:00:00Z"),
                    hiddenAt: null,
                  },
                ],
              },
              refetch: mocks.supervisionRefetch,
            };
          },
        },
        review: {
          useMutation: (options?: { onSuccess?: () => void }) => ({
            mutate: (input: unknown) => {
              mocks.review(input);
              options?.onSuccess?.();
            },
            reset: mocks.reset,
            data: mocks.opened
              ? { id: "m1", body: "Original evidence", history: [] }
              : null,
          }),
        },
        moderate: {
          useMutation: () => ({
            mutate: mocks.moderate,
            mutateAsync: async (input: unknown) => {
              mocks.moderate(input);
              return {};
            },
          }),
        },
        settings: {
          useQuery: (_input?: unknown, options?: { enabled?: boolean }) => {
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [["messaging", "settings"], { type: "query" }],
                queryFn: () => mocks.realSettings(),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            return {
              data: [
                {
                  role: "STUDENT",
                  groups: ["MANAGEMENT"],
                  updatedAt: mocks.settingsUpdatedAt,
                },
                { role: "TUTOR", groups: ["MANAGEMENT"], updatedAt: null },
              ],
              refetch: mocks.settingsRefetch,
            };
          },
        },
        permissionUsers: {
          useQuery: (
            input: { search: string; page: number },
            options?: { enabled?: boolean },
          ) => {
            mocks.people(input);
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [
                  ["messaging", "permissionUsers"],
                  { input, type: "query" },
                ],
                queryFn: () => mocks.realPeople(input),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            return {
              data: {
                people: [
                  { id: "a", name: "Alex", username: "alex", role: "STUDENT" },
                ],
                more: mocks.peopleMore,
              },
              refetch: mocks.peopleRefetch,
            };
          },
        },
        userPermission: {
          useQuery: (
            input: { userId: string },
            options?: { enabled?: boolean },
          ) => {
            const client = useContext(QueryClientContext);
            const live = useQuery(
              {
                queryKey: [
                  ["messaging", "userPermission"],
                  { input, type: "query" },
                ],
                queryFn: () => mocks.realUserPermission(input),
                enabled: mocks.useRealQuery ? (options?.enabled ?? true) : false,
              },
              client ?? fallbackClient,
            );
            if (mocks.useRealQuery) return live;
            return {
              data: mocks.userPermissionData,
              error: mocks.userPermissionError,
              isSuccess: !mocks.userPermissionError && !!mocks.userPermissionData,
              isFetching: false,
              refetch: mocks.userPermissionRefetch,
            };
          },
        },
        setPermission: {
          useMutation: (options?: {
            onSuccess?: (
              data: unknown,
              variables: unknown,
            ) => Promise<void> | void;
          }) => ({
            mutate: (input: unknown) => {
              mocks.save(input);
              if (mocks.saveTriggerSuccess) {
                void options?.onSuccess?.({ ok: true }, input);
              }
            },
            reset: mocks.saveReset,
            error: mocks.saveError,
            isPending: false,
            isSuccess: false,
          }),
        },
        restrict: {
          useMutation: () => ({
            mutate: mocks.restrict,
            mutateAsync: async (input: unknown) => {
              mocks.restrict(input);
              if (mocks.restrictReject) {
                const err = mocks.restrictReject;
                mocks.restrictReject = null;
                throw err;
              }
              return {};
            },
            reset: mocks.restrictReset,
            error: mocks.restrictError,
            isPending: false,
            isSuccess: false,
          }),
        },
      },
    },
  };
});
beforeEach(() => {
  window.sessionStorage.clear();
  vi.clearAllMocks();
  perfNow = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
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
  mocks.useRealQuery = false;
  mocks.realSettings.mockReset();
  mocks.realPeople.mockReset();
  mocks.realUserPermission.mockReset();
  mocks.opened = false;
  mocks.more = false;
  mocks.peopleMore = false;
  mocks.supervisionCode = undefined;
  mocks.saveTriggerSuccess = false;
  mocks.saveError = null;
  mocks.restrictError = null;
  mocks.restrictReject = null;
  mocks.settingsUpdatedAt = new Date("2026-09-10T00:00:00Z");
  mocks.settingsRefetch.mockReset().mockResolvedValue(undefined);
  mocks.peopleRefetch.mockReset().mockResolvedValue(undefined);
  mocks.userPermissionError = null;
  mocks.userPermissionData = {
    source: "ROLE",
    groups: ["MANAGEMENT"],
    restricted: false,
    restrictionUpdatedAt: new Date("2026-09-11T00:00:00Z"),
    suspended: false,
    role: "STUDENT",
    updatedAt: new Date("2026-09-12T00:00:00Z"),
  };
  mocks.userPermissionRefetch.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const ui = () => (
  <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
    <MessageAdmin />
  </NextIntlClientProvider>
);

it("conceals a cached conversation through denial and transport failure", () => {
  const view = render(ui());
  fireEvent.click(screen.getByRole("button", { name: en.messaging.viewConversation }));
  expect(screen.getByText("Sender ↔ Recipient")).toBeTruthy();
  mocks.supervisionCode = "FORBIDDEN";
  view.rerender(ui());
  expect(screen.queryByText("Sender ↔ Recipient")).toBeNull();
  expect(screen.queryByRole("button", { name: en.messaging.openReview })).toBeNull();
  mocks.supervisionCode = "INTERNAL_SERVER_ERROR";
  view.rerender(ui());
  expect(screen.queryByText("Sender ↔ Recipient")).toBeNull();
  mocks.supervisionCode = undefined;
  view.rerender(ui());
  expect(screen.getByText("Sender ↔ Recipient")).toBeTruthy();
});

it.each(["en", "zh"] as const)(
  "names each %s pager, preserves independent positions and resets only the searched list",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    mocks.more = true;
    mocks.peopleMore = true;
    const tree = () => (
      <NextIntlClientProvider
        locale={locale}
        messages={messages}
        timeZone="Asia/Shanghai"
      >
        <MessageAdmin />
        <MessagePermissions />
      </NextIntlClientProvider>
    );
    const view = render(tree());
    const supervision = screen.getByRole("navigation", {
      name: messages.messaging.supervision,
    });
    const people = screen.getByRole("navigation", {
      name: messages.messaging.userOverrides,
    });
    expect(within(supervision).getByRole("status").textContent).toContain("1");
    expect(within(people).getByRole("status").textContent).toContain("1");
    fireEvent.click(
      within(supervision).getByRole("button", {
        name: messages.workflows.next,
      }),
    );
    expect(mocks.supervision).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1 }),
    );
    expect(mocks.people).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 0 }),
    );
    expect(mocks.reset).toHaveBeenCalled();
    fireEvent.click(
      within(people).getByRole("button", { name: messages.workflows.next }),
    );
    expect(mocks.people).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1 }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: messages.messaging.findUser }),
      { target: { value: "Alex" } },
    );
    expect(mocks.people).toHaveBeenLastCalledWith({ search: "Alex", page: 0 });
    expect(mocks.supervision).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 1 }),
    );
    mocks.peopleMore = false;
    view.rerender(tree());
    expect(
      within(people).getByRole<HTMLButtonElement>("button", {
        name: messages.workflows.next,
      }).disabled,
    ).toBe(true);
    expect(
      within(supervision).getByRole<HTMLButtonElement>("button", {
        name: messages.workflows.next,
      }).disabled,
    ).toBe(false);
    expect(people.textContent).not.toMatch(/of|共/);
  },
);

it("restores visibility and public-list pagination while private message search pages and reasons stay transient", () => {
  const key = viewStateKey(
    "head",
    "/admin/messages/supervision",
    "message-supervision.page.v1",
    "",
  );
  writeViewState(window.sessionStorage, key, 2);
  writeViewState(
    window.sessionStorage,
    viewStateKey(
      "head",
      "/admin/messages/supervision",
      "message-supervision.visibility.v1",
      "",
    ),
    "HIDDEN",
  );
  const tree = () => (
    <SessionViewProvider
      identity="head"
      pathname="/admin/messages/supervision"
      verified
    >
      {ui()}
    </SessionViewProvider>
  );
  mocks.more = true;
  const page = render(tree());
  expect(mocks.supervision).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 2, visibility: "HIDDEN", search: "" }),
  );
  fireEvent.change(
    screen.getByRole("textbox", { name: en.messaging.supervisionSearch }),
    { target: { value: "Private report text" } },
  );
  fireEvent.change(screen.getByRole("textbox", { name: en.messaging.reason }), {
    target: { value: "Private moderation reason" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.messaging.next }));
  expect(mocks.supervision).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 1, search: "Private report text" }),
  );
  expect(window.sessionStorage.getItem(key)).toBe("0");
  expect(JSON.stringify(window.sessionStorage)).not.toMatch(
    /Private report text|Private moderation reason/,
  );
  page.unmount();
  render(tree());
  expect(mocks.supervision).toHaveBeenLastCalledWith(
    expect.objectContaining({ page: 0, visibility: "HIDDEN", search: "" }),
  );
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: en.messaging.reason })
      .value,
  ).toBe("");
});
it("requires a reason to inspect content and sends moderation as a separate audited action", async () => {
  const rendered = render(ui());
  expect(screen.queryByText("Original evidence")).toBeNull();
  const review = screen.getByRole<HTMLButtonElement>("button", {
    name: en.messaging.openReview,
  });
  expect(review.disabled).toBe(false);
  fireEvent.click(review);
  expect(mocks.review).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("textbox", { name: en.messaging.reason })
      .getAttribute("aria-invalid"),
  ).toBe("true");
  fireEvent.change(screen.getByRole("textbox", { name: en.messaging.reason }), {
    target: { value: "Review a reported concern" },
  });
  fireEvent.click(review);
  expect(mocks.review).toHaveBeenCalledWith({
    id: "m1",
    reason: "Review a reported concern",
  });
  // Shared review reason clears after opening so it cannot unlock unlimited reads.
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: en.messaging.reason })
      .value,
  ).toBe("");
  mocks.opened = true;
  rendered.rerender(ui());
  expect(screen.getByText("Original evidence")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: en.messaging.hide }));
  expect(mocks.moderate).not.toHaveBeenCalled();
  const dialog = screen.getByRole("dialog", {
    name: en.admin.interventions.confirmMessageModerateTitle,
  });
  fireEvent.change(
    within(dialog).getByLabelText(
      new RegExp(`^${en.actionReview.reasonLabel}`),
    ),
    { target: { value: "Confirmed safeguarding policy violation" } },
  );
  advanceDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.messaging.hide }),
  );
  await waitFor(() =>
    expect(mocks.moderate).toHaveBeenCalledWith({
      id: "m1",
      hide: true,
      reason: "Confirmed safeguarding policy violation",
    }),
  );
  await waitFor(() =>
    expect(mocks.supervisionRefetch).toHaveBeenCalledWith({
      throwOnError: true,
    }),
  );
});
it("shows effective user permissions, saves an empty override, and explicitly restores inheritance", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Alex · @alex/ }));
  expect(
    screen.getByText("Effective permission source: Role policy"),
  ).toBeTruthy();
  const form = screen
    .getByRole("heading", { name: en.messaging.effectivePermission })
    .closest("form")!;
  fireEvent.click(
    within(form).getByRole("checkbox", {
      name: en.messaging.groups.MANAGEMENT,
    }),
  );
  fireEvent.change(
    within(form).getByRole("textbox", { name: en.messaging.reason }),
    { target: { value: "Limit new contacts temporarily" } },
  );
  fireEvent.click(
    within(form).getByRole("button", { name: en.messaging.save }),
  );
  expect(mocks.save).toHaveBeenLastCalledWith({
    target: { type: "USER", userId: "a" },
    groups: [],
    reason: "Limit new contacts temporarily",
    expectedUpdatedAt: new Date("2026-09-12T00:00:00Z"),
  });
  fireEvent.click(
    within(form).getByRole("button", { name: en.messaging.inherit }),
  );
  expect(mocks.save).toHaveBeenLastCalledWith({
    target: { type: "USER", userId: "a" },
    groups: null,
    reason: "Limit new contacts temporarily",
    expectedUpdatedAt: new Date("2026-09-12T00:00:00Z"),
  });
});
it("shares role authority copy once while retaining independent role drafts and the user editor notice", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  expect(screen.getAllByText(en.approvals.sensitiveHelp)).toHaveLength(1);
  const student = screen
    .getByRole("heading", { name: en.admin.users.roles.STUDENT })
    .closest("form")!;
  const tutor = screen
    .getByRole("heading", { name: en.admin.users.roles.TUTOR })
    .closest("form")!;
  fireEvent.change(
    within(student).getByRole("textbox", { name: en.messaging.reason }),
    { target: { value: "Student-only draft" } },
  );
  expect(
    within(tutor).getByRole<HTMLInputElement>("textbox", {
      name: en.messaging.reason,
    }).value,
  ).toBe("");
  fireEvent.click(screen.getByRole("button", { name: /Alex · @alex/ }));
  expect(screen.getAllByText(en.approvals.sensitiveHelp)).toHaveLength(2);
  expect(
    within(student).getByRole<HTMLInputElement>("textbox", {
      name: en.messaging.reason,
    }).value,
  ).toBe("Student-only draft");
  expect(mocks.save).not.toHaveBeenCalled();
});

it("retains the review reason on refresh and links to its relocated permission configuration", () => {
  const view = render(ui());
  fireEvent.change(screen.getByRole("textbox", { name: en.messaging.reason }), {
    target: { value: "Retain this audit context" },
  });
  view.rerender(ui());
  expect(
    screen
      .getByRole("link", { name: en.messaging.permissionsDestination })
      .getAttribute("href"),
  ).toBe("/admin/program?panel=people");
  expect(
    screen.getByRole<HTMLInputElement>("textbox", { name: en.messaging.reason })
      .value,
  ).toBe("Retain this audit context");
});

it("disables significant messaging permission drafts for Coordinators", () => {
  mocks.role = "COORDINATOR";
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  for (const button of screen.getAllByRole<HTMLButtonElement>("button", {
    name: en.messaging.save,
  })) {
    expect(button.closest("fieldset")?.disabled).toBe(true);
    fireEvent.submit(button.closest("form")!);
  }
  expect(mocks.save).not.toHaveBeenCalled();
  mocks.role = "HEAD";
});

it("describes participant-only unaudited supervision search without implying message body search", () => {
  expect(en.messaging.supervisionSearch).not.toMatch(/text|body|content/i);
  expect(zh.messaging.supervisionSearch).not.toMatch(/正文|内容/);
  render(ui());
  expect(
    screen.getByRole("textbox", { name: en.messaging.supervisionSearch }),
  ).toBeTruthy();
});

it("passes restriction concurrency tokens, pins the draft snapshot on CONFLICT, and refreshes on explicit Reload", async () => {
  const initialRestrictionUpdatedAt = new Date("2026-09-11T00:00:00Z");
  const freshRestrictionUpdatedAt = new Date("2026-09-15T12:00:00Z");
  const tree = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>
  );
  const view = render(tree());
  fireEvent.click(screen.getByRole("button", { name: /Alex · @alex/ }));

  const restrictButton = screen.getByRole("button", {
    name: en.messaging.restrictAccess,
  });
  const restrictSection = restrictButton.parentElement!;
  fireEvent.change(
    within(restrictSection).getByRole("textbox", { name: en.messaging.reason }),
    { target: { value: "Investigating harassment report" } },
  );

  // A background refetch while a reason draft exists must not silently flip the
  // captured restriction snapshot or invert the intended toggle.
  mocks.userPermissionData = {
    ...mocks.userPermissionData!,
    restricted: true,
    restrictionUpdatedAt: freshRestrictionUpdatedAt,
  };
  view.rerender(tree());

  const conflictError = Object.assign(
    new Error("This changed since you loaded it — refresh and try again."),
    { data: { code: "CONFLICT" } },
  );
  mocks.restrictReject = conflictError;
  mocks.restrictError = {
    message: conflictError.message,
    data: { code: "CONFLICT" },
  };

  fireEvent.click(
    screen.getByRole("button", { name: en.messaging.restrictAccess }),
  );
  const dialog = screen.getByRole("dialog", {
    name: en.messaging.restrictAccess,
  });
  advanceDelay();
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.messaging.restrictAccess }),
  );

  await waitFor(() =>
    expect(mocks.restrict).toHaveBeenCalledWith({
      userId: "a",
      restricted: true,
      reason: "Investigating harassment report",
      expectedUpdatedAt: initialRestrictionUpdatedAt,
      expectedRestricted: false,
    }),
  );

  expect(
    await within(dialog).findByText(
      "This changed since you loaded it — refresh and try again.",
    ),
  ).toBeTruthy();

  // Clicking Refresh inside the modal disables the button while in flight and
  // surfaces transient reload failures inside the dialog without duplicating outside.
  let resolveFailedRefresh!: (value: { error: Error }) => void;
  mocks.userPermissionRefetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveFailedRefresh = resolve;
      }),
  );
  const modalRefresh = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.approvals.refresh,
  });
  fireEvent.click(modalRefresh);
  expect(modalRefresh.disabled).toBe(true);

  await act(async () => {
    resolveFailedRefresh({ error: new Error("Temporary reload outage") });
  });
  expect(
    await within(dialog).findByText("Temporary reload outage"),
  ).toBeTruthy();
  expect(screen.getAllByText("Temporary reload outage")).toHaveLength(1);
  expect(modalRefresh.disabled).toBe(false);

  mocks.userPermissionRefetch.mockResolvedValueOnce({
    data: mocks.userPermissionData,
  });
  fireEvent.click(modalRefresh);

  await waitFor(() => {
    expect(mocks.userPermissionRefetch).toHaveBeenCalledTimes(2);
    expect(mocks.peopleRefetch).toHaveBeenCalledTimes(2);
    expect(mocks.restrictReset).toHaveBeenCalled();
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole("button", { name: en.messaging.allowAccess }),
  ).toBeTruthy();
});

it("surfaces retired or recovery-voided target errors and conceals stale user permission controls", async () => {
  const retiredMessage = "Retired or voided accounts cannot be modified.";
  mocks.userPermissionData = undefined;
  mocks.userPermissionError = {
    message: retiredMessage,
    data: { code: "CONFLICT" },
  };
  const tree = () => (
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>
  );
  const view = render(tree());
  fireEvent.click(screen.getByRole("button", { name: /Alex · @alex/ }));

  expect(screen.getByRole("alert").textContent).toContain(retiredMessage);
  expect(
    screen.queryByRole("button", { name: en.messaging.restrictAccess }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.approvals.refresh }));
  await waitFor(() => {
    expect(mocks.userPermissionRefetch).toHaveBeenCalledOnce();
    expect(mocks.peopleRefetch).toHaveBeenCalledOnce();
  });

  // Even when stale cached data exists from before retirement, CONFLICT hides controls.
  mocks.userPermissionData = {
    source: "ROLE",
    groups: ["MANAGEMENT"],
    restricted: false,
    restrictionUpdatedAt: null,
    suspended: false,
    role: "STUDENT",
    updatedAt: null,
  };
  view.rerender(tree());
  expect(screen.getByRole("alert").textContent).toContain(retiredMessage);
  expect(
    screen.queryByRole("button", { name: en.messaging.restrictAccess }),
  ).toBeNull();
});

it("offers explicit Refresh reload when setPermission returns CONFLICT", async () => {
  mocks.saveError = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  mocks.settingsRefetch.mockResolvedValueOnce({
    data: [
      {
        role: "STUDENT",
        groups: ["MANAGEMENT", "CURRENT_TUTORS"],
        updatedAt: new Date("2026-09-20T00:00:00Z"),
      },
      { role: "TUTOR", groups: ["MANAGEMENT"], updatedAt: null },
    ],
  });
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  const studentForm = screen
    .getByRole("heading", { name: en.admin.users.roles.STUDENT })
    .closest("form")!;
  fireEvent.click(
    within(studentForm).getByRole("button", { name: en.approvals.refresh }),
  );
  await waitFor(() => {
    expect(mocks.settingsRefetch).toHaveBeenCalledOnce();
    expect(mocks.saveReset).toHaveBeenCalled();
  });
});

it("does not roll back saved permissions when post-save refresh returns stale cached data with an error or rejects", async () => {
  mocks.saveTriggerSuccess = true;
  const staleSettings = [
    {
      role: "STUDENT",
      groups: ["MANAGEMENT"],
      updatedAt: new Date("2026-09-10T00:00:00Z"),
    },
    { role: "TUTOR", groups: ["MANAGEMENT"], updatedAt: null },
  ];
  mocks.settingsRefetch.mockResolvedValueOnce({
    data: staleSettings,
    error: new Error("Transient refresh failure"),
  });
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  const studentForm = screen
    .getByRole("heading", { name: en.admin.users.roles.STUDENT })
    .closest("form")!;
  const managementCheckbox = within(studentForm).getByRole<HTMLInputElement>(
    "checkbox",
    { name: en.messaging.groups.MANAGEMENT },
  );
  expect(managementCheckbox.checked).toBe(true);
  fireEvent.click(managementCheckbox);
  expect(managementCheckbox.checked).toBe(false);
  fireEvent.change(
    within(studentForm).getByRole("textbox", { name: en.messaging.reason }),
    { target: { value: "Disable student management sends" } },
  );
  fireEvent.click(
    within(studentForm).getByRole("button", { name: en.messaging.save }),
  );

  // Stale cached data accompanied by an error must not roll back the saved unchecked state.
  expect(
    await within(studentForm).findByText("Transient refresh failure"),
  ).toBeTruthy();
  expect(managementCheckbox.checked).toBe(false);
  expect(studentForm.querySelector("fieldset")?.disabled).toBe(true);
  expect(mocks.save).toHaveBeenCalledTimes(1);

  // Rejected retry refresh is also handled cleanly without replaying setPermission.
  mocks.settingsRefetch.mockRejectedValueOnce(new Error("Network still down"));
  fireEvent.click(
    within(studentForm).getByRole("button", { name: en.approvals.refresh }),
  );
  expect(
    await within(studentForm).findByText("Network still down"),
  ).toBeTruthy();
  expect(managementCheckbox.checked).toBe(false);
  expect(mocks.save).toHaveBeenCalledTimes(1);

  // Successful read-only Refresh adopts fresh server state and unlocks the form.
  mocks.settingsRefetch.mockResolvedValueOnce({
    data: [
      {
        role: "STUDENT",
        groups: [],
        updatedAt: new Date("2026-09-25T00:00:00Z"),
      },
      { role: "TUTOR", groups: ["MANAGEMENT"], updatedAt: null },
    ],
  });
  fireEvent.click(
    within(studentForm).getByRole("button", { name: en.approvals.refresh }),
  );
  await waitFor(() => {
    expect(within(studentForm).queryByText("Network still down")).toBeNull();
    expect(studentForm.querySelector("fieldset")?.disabled).toBe(false);
  });
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("conceals cached userPermission details on FORBIDDEN denial, revokes pending review, evicts detail cache, and restores only after an authorized retry (real QueryClient)", async () => {
  mocks.useRealQuery = true;
  const client = createTestQueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  installSessionReadReceipts(client);

  const detailKey = [
    ["messaging", "userPermission"],
    { input: { userId: "a" }, type: "query" },
  ] as const;
  const otherKey = [
    ["messaging", "userPermission"],
    { input: { userId: "other" }, type: "query" },
  ] as const;

  const initialDetail = {
    source: "ROLE" as const,
    groups: ["MANAGEMENT"],
    restricted: false,
    restrictionUpdatedAt: new Date("2026-09-11T00:00:00Z"),
    suspended: false,
    role: "STUDENT",
    updatedAt: new Date("2026-09-12T00:00:00Z"),
  };
  const freshAuthorizedDetail = {
    source: "USER" as const,
    groups: ["ALL_USERS"],
    restricted: true,
    restrictionUpdatedAt: new Date("2026-09-20T00:00:00Z"),
    suspended: false,
    role: "STUDENT",
    updatedAt: new Date("2026-09-20T00:00:00Z"),
  };

  client.setQueryData(otherKey, {
    ...initialDetail,
    source: "DEFAULT",
  });
  mocks.realSettings.mockResolvedValue([
    {
      role: "STUDENT",
      groups: ["MANAGEMENT"],
      updatedAt: new Date("2026-09-10T00:00:00Z"),
    },
  ]);
  mocks.realPeople.mockResolvedValue({
    people: [{ id: "a", name: "Alex", username: "alex", role: "STUDENT" }],
    more: false,
  });
  mocks.realUserPermission.mockResolvedValueOnce(initialDetail);

  const rendered = render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <MessagePermissions />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  try {
    const userChoice = await screen.findByRole("button", {
      name: /Alex · @alex/,
    });
    fireEvent.click(userChoice);

    expect(
      await screen.findByText("Effective permission source: Role policy"),
    ).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: en.messaging.effectivePermission }),
    ).toBeTruthy();
    expect(client.getQueryData(detailKey)).toBeTruthy();

    // Open an active pending restriction review dialog before denial arrives.
    const restrictButton = screen.getByRole("button", {
      name: en.messaging.restrictAccess,
    });
    fireEvent.change(
      within(restrictButton.parentElement!).getByRole("textbox", {
        name: en.messaging.reason,
      }),
      { target: { value: "Reviewing reported policy concern" } },
    );
    fireEvent.click(restrictButton);
    expect(
      screen.getByRole("dialog", { name: en.messaging.restrictAccess }),
    ).toBeTruthy();

    // Detail read returns FORBIDDEN: cached details must conceal immediately,
    // pending review must be revoked, and only the matching detail cache entry evicted.
    mocks.realUserPermission.mockRejectedValueOnce(
      Object.assign(new Error("Detail permission access denied"), {
        data: { code: "FORBIDDEN" },
      }),
    );
    await act(async () => {
      await client.refetchQueries({ queryKey: detailKey, exact: true });
    });

    await waitFor(() => {
      expect(
        screen.queryByText("Effective permission source: Role policy"),
      ).toBeNull();
      expect(
        screen.queryByRole("heading", {
          name: en.messaging.effectivePermission,
        }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", { name: en.messaging.restrictAccess }),
      ).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(client.getQueryData(detailKey)).toBeUndefined();
    });
    expect(client.getQueryData(otherKey)).toBeTruthy();
    expect(mocks.realUserPermission).toHaveBeenCalledTimes(2);
    expect(mocks.restrict).not.toHaveBeenCalled();

    // A transient non-denial failure on Retry must NOT restore the concealed detail editor.
    mocks.realUserPermission.mockRejectedValueOnce(
      new Error("Temporary detail outage"),
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.retry }),
    );
    await waitFor(() => {
      expect(mocks.realUserPermission).toHaveBeenCalledTimes(3);
      expect(
        screen.getByRole<HTMLButtonElement>("button", {
          name: en.messaging.retry,
        }).disabled,
      ).toBe(false);
    });
    expect(
      screen.queryByRole("heading", { name: en.messaging.effectivePermission }),
    ).toBeNull();
    expect(client.getQueryData(detailKey)).toBeUndefined();

    // Only a fresh authorized reread restores the detail editor, without resurrecting the revoked review.
    mocks.realUserPermission.mockResolvedValueOnce(freshAuthorizedDetail);
    fireEvent.click(
      screen.getByRole("button", { name: en.messaging.retry }),
    );
    expect(
      await screen.findByText(
        `Effective permission source: ${en.messaging.sources.USER}`,
      ),
    ).toBeTruthy();
    expect(mocks.realUserPermission).toHaveBeenCalledTimes(4);
    expect(
      screen.getByRole("button", { name: en.messaging.allowAccess }),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.restrict).not.toHaveBeenCalled();
  } finally {
    rendered.unmount();
    client.clear();
  }
});
