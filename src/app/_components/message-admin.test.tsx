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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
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
  role: "HEAD",
  review: vi.fn(),
  moderate: vi.fn(),
  save: vi.fn(),
  restrict: vi.fn(),
  reset: vi.fn(),
  opened: false,
  more: false,
  supervision: vi.fn(),
  people: vi.fn(),
  peopleMore: false,
  supervisionCode: undefined as string | undefined,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    account: { me: { useQuery: () => ({ data: { role: mocks.role } }) } },
    messaging: {
      supervision: {
        useQuery: (input: unknown) => {
          mocks.supervision(input);
          return {
            error: mocks.supervisionCode
              ? { message: "Private access denied", data: { code: mocks.supervisionCode } }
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
            refetch: vi.fn(),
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
        useQuery: () => ({
          data: [
            { role: "STUDENT", groups: ["MANAGEMENT"] },
            { role: "TUTOR", groups: ["MANAGEMENT"] },
          ],
          refetch: vi.fn(),
        }),
      },
      permissionUsers: {
        useQuery: (input: unknown) => {
          mocks.people(input);
          return {
            data: {
              people: [
                { id: "a", name: "Alex", username: "alex", role: "STUDENT" },
              ],
              more: mocks.peopleMore,
            },
          };
        },
      },
      userPermission: {
        useQuery: () => ({
          data: { source: "ROLE", groups: ["MANAGEMENT"], restricted: false },
          refetch: vi.fn(),
        }),
      },
      setPermission: { useMutation: () => ({ mutate: mocks.save }) },
      restrict: {
        useMutation: () => ({
          mutate: mocks.restrict,
          mutateAsync: async (input: unknown) => {
            mocks.restrict(input);
            return {};
          },
        }),
      },
    },
  },
}));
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
  mocks.opened = false;
  mocks.more = false;
  mocks.peopleMore = false;
  mocks.supervisionCode = undefined;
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
});
it("shows effective user permissions, saves an empty override, and explicitly restores inheritance", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MessagePermissions />
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Alex · @alex/ }));
  expect(
    screen.getByText("Effective permission source: role policy"),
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
  });
  fireEvent.click(
    within(form).getByRole("button", { name: en.messaging.inherit }),
  );
  expect(mocks.save).toHaveBeenLastCalledWith({
    target: { type: "USER", userId: "a" },
    groups: null,
    reason: "Limit new contacts temporarily",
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
