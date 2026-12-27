// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { AccountUsernameEditor } from "./account-username-editor";
import { ProfileDialog } from "./profile-dialog";
import { localizeClientError } from "~/lib/account-error-message";
import { createTestQueryClient } from "~/test/query-client";
const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  invalidate: vi.fn(),
  refresh: vi.fn(),
  reset: vi.fn(),
  fetch: vi.fn(),
  conflict: false,
  pending: false,
  manual: false,
  options: {} as { onSuccess: () => Promise<void>; onSettled: () => void },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        accounts: { invalidate: mocks.invalidate, fetch: mocks.fetch },
        tutors: { invalidate: mocks.invalidate },
      },
      account: { me: { invalidate: mocks.invalidate } },
    }),
    admin: {
      updateAccountUsername: {
        useMutation: (options: typeof mocks.options) => {
          mocks.options = options;
          return {
            mutate: (input: unknown) => {
              mocks.mutate(input);
              if (!mocks.manual) {
                if (!mocks.conflict)
                  void options.onSuccess().finally(options.onSettled);
                else options.onSettled();
              }
            },
            isPending: mocks.pending,
            reset: mocks.reset,
            error: mocks.conflict
              ? { message: "Profile changed", data: { code: "CONFLICT" } }
              : null,
          };
        },
      },
    },
  },
}));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.conflict = false;
  mocks.pending = false;
  mocks.manual = false;
  mocks.fetch.mockReset().mockResolvedValue({
    rows: [{ userId: "head", username: "latesthead", profileVersion: 5 }],
  });
  mocks.reset.mockReset();
});
afterEach(cleanup);

it("requires a successful server read before replacing a username from a fresh cache", async () => {
  const client = createTestQueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  const queryKey = ["accounts"];
  client.setQueryData(queryKey, {
    rows: [{ userId: "head", username: "cached", profileVersion: 3 }],
  });
  const queryFn = vi.fn(async () => ({
    rows: [
      { userId: "someone-else", username: "wrong", profileVersion: 90 },
      { userId: "head", username: "serverhead", profileVersion: 8 },
    ],
  }));
  queryFn.mockRejectedValueOnce(new Error("Fresh username read failed"));
  mocks.fetch.mockImplementation((_input, options: { staleTime?: number }) =>
    client.fetchQuery({ queryKey, queryFn, ...options }),
  );
  mocks.conflict = true;
  try {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <AccountUsernameEditor
          userId="head"
          username="original"
          profileVersion={3}
          onSaved={vi.fn()}
        />
      </NextIntlClientProvider>,
    );
    const usernameInput = () =>
      screen.getByRole<HTMLInputElement>("textbox", {
        name: en.accountProfile.username,
      });
    const reasonInput = () =>
      screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: new RegExp(`^${en.actionReview.reasonLabel}`),
      });
    fireEvent.change(usernameInput(), {
      target: { value: "retaineddraft" },
    });
    fireEvent.change(reasonInput(), {
      target: { value: "Documented handle correction" },
    });
    const reload = screen.getByRole("button", {
      name: en.accountProfile.reloadUsername,
    });
    await act(async () => {
      fireEvent.click(reload);
    });
    expect(queryFn).toHaveBeenCalledOnce();
    expect(screen.getByText("Fresh username read failed")).toBeTruthy();
    expect(usernameInput().value).toBe("retaineddraft");
    expect(mocks.reset).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.saveUsername }),
    );
    expect(mocks.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedProfileVersion: 3,
        username: "retaineddraft",
        reason: "Documented handle correction",
      }),
    );
    await act(async () => {
      fireEvent.click(reload);
    });
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(usernameInput().value).toBe("serverhead");
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.saveUsername }),
    );
    expect(mocks.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedProfileVersion: 8,
        username: "serverhead",
        reason: "Documented handle correction",
      }),
    );
  } finally {
    client.clear();
  }
});

it("retains the username draft's original version when academic changes refresh props", async () => {
  const onSaved = vi.fn();
  const ui = (version: number) => (
    <NextIntlClientProvider locale="en" messages={en}>
      <AccountUsernameEditor
        userId="head"
        username="oldhead"
        profileVersion={version}
        onSaved={onSaved}
      />
    </NextIntlClientProvider>
  );
  const view = render(ui(3));
  fireEvent.change(
    screen.getByRole("textbox", { name: en.accountProfile.username }),
    { target: { value: "drafthead" } },
  );
  fireEvent.change(
    screen.getByRole("textbox", {
      name: new RegExp(`^${en.actionReview.reasonLabel}`),
    }),
    { target: { value: "Approved handle update" } },
  );
  view.rerender(ui(4));
  fireEvent.click(screen.getByRole("button"));
  expect(mocks.mutate).toHaveBeenCalledWith({
    userId: "head",
    username: "drafthead",
    expectedProfileVersion: 3,
    reason: "Approved handle update",
  });
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
});

it("explicitly reloads the username and matching version after a conflict", async () => {
  mocks.conflict = true;
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AccountUsernameEditor
        userId="head"
        username="oldhead"
        profileVersion={3}
        onSaved={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const usernameInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.accountProfile.username,
  });
  fireEvent.change(usernameInput, {
    target: { value: "unsaved" },
  });
  fireEvent.change(
    screen.getByRole("textbox", {
      name: new RegExp(`^${en.actionReview.reasonLabel}`),
    }),
    { target: { value: "Approved handle update" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.reloadUsername }),
  );
  await waitFor(() => expect(usernameInput.value).toBe("latesthead"));
  expect(mocks.fetch).toHaveBeenCalledWith(undefined, { staleTime: 0 });
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.saveUsername }),
  );
  expect(mocks.mutate).toHaveBeenCalledWith({
    userId: "head",
    username: "latesthead",
    expectedProfileVersion: 5,
    reason: "Approved handle update",
  });
});
it.each(["en", "zh"])(
  "saves a username and refreshes cached lists and the server header in %s",
  async (locale) => {
    const onSaved = vi.fn();
    const labels = locale === "en" ? en : zh;
    render(
      <NextIntlClientProvider locale={locale} messages={labels}>
        <AccountUsernameEditor
          userId="head"
          username="oldhead"
          profileVersion={3}
          onSaved={onSaved}
        />
      </NextIntlClientProvider>,
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: labels.accountProfile.username }),
      { target: { value: "NewHead" } },
    );
    fireEvent.change(
      screen.getByRole("textbox", {
        name: new RegExp(`^${labels.actionReview.reasonLabel}`),
      }),
      { target: { value: "Approved handle update" } },
    );
    fireEvent.click(screen.getByRole("button"));
    expect(mocks.mutate).toHaveBeenCalledWith({
      userId: "head",
      username: "NewHead",
      expectedProfileVersion: 3,
      reason: "Approved handle update",
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(mocks.invalidate).toHaveBeenCalledTimes(3);
    expect(mocks.refresh).toHaveBeenCalledOnce();
  },
);

const dialogEditor = (
  locale: "en" | "zh" = "en",
  parentPending = false,
  close = vi.fn(),
) => (
  <NextIntlClientProvider locale={locale} messages={locale === "en" ? en : zh}>
    <ProfileDialog title="Account" onClose={close} pending={parentPending}>
      <AccountUsernameEditor
        userId="head"
        username="oldhead"
        profileVersion={3}
        onSaved={vi.fn()}
      />
    </ProfileDialog>
  </NextIntlClientProvider>
);

it.each(["en", "zh"] as const)(
  "excludes %s Reload and Save in both directions and keeps failed drafts",
  async (locale) => {
    mocks.conflict = true;
    mocks.manual = true;
    const labels = locale === "en" ? en : zh;
    let reject!: (error: Error) => void;
    mocks.fetch.mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const close = vi.fn();
    const view = render(dialogEditor(locale, false, close));
    const input = screen.getByRole<HTMLInputElement>("textbox", {
      name: labels.accountProfile.username,
    });
    fireEvent.change(input, { target: { value: "drafthead" } });
    fireEvent.change(
      screen.getByRole("textbox", {
        name: new RegExp(`^${labels.actionReview.reasonLabel}`),
      }),
      { target: { value: "Approved handle update" } },
    );
    const reload = screen.getByRole("button", {
      name: labels.accountProfile.reloadUsername,
    });
    const form = input.closest("form")!;
    fireEvent.click(reload);
    fireEvent.click(reload);
    fireEvent.submit(form);
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(input.matches(":disabled")).toBe(true);
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: labels.accountProfile.close,
      }).disabled,
    ).toBe(false);
    await act(async () => {
      reject(new Error("Read failed"));
    });
    expect(input.value).toBe("drafthead");
    const expectedConflict = localizeClientError(
      { message: "Profile changed", data: { code: "CONFLICT" } },
      locale,
      labels.errorRecovery.conflict,
    );
    const expectedReadError =
      locale === "en" ? "Read failed" : labels.uiPatterns.loadFailed;
    expect(screen.getByText(expectedConflict)).toBeTruthy();
    expect(screen.getByText(expectedReadError)).toBeTruthy();
    expect(mocks.reset).not.toHaveBeenCalled();
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.click(reload);
    expect(mocks.mutate).toHaveBeenCalledOnce();
    expect(mocks.mutate).toHaveBeenLastCalledWith({
      userId: "head",
      username: "drafthead",
      expectedProfileVersion: 3,
      reason: "Approved handle update",
    });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    mocks.pending = true;
    view.rerender(dialogEditor(locale, false, close));
    expect(input.matches(":disabled")).toBe(true);
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(reload);
    fireEvent.submit(form);
    for (let i = 0; i < 3; i++) {
      fireEvent.keyDown(dialog, { key: "Escape" });
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
    }
    expect(close).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.mutate).toHaveBeenCalledOnce();
    mocks.pending = false;
    mocks.options.onSettled();
    view.rerender(dialogEditor(locale, false, close));
    expect(input.value).toBe("drafthead");
    expect(input.matches(":disabled")).toBe(false);
    // A successful read may contain many accounts; only this editor's account is adopted.
    mocks.fetch.mockResolvedValue({
      rows: [
        { userId: "other", username: "wronghead", profileVersion: 100 },
        { userId: "head", username: "righthead", profileVersion: 8 },
      ],
    });
    mocks.reset.mockImplementation(() => {
      mocks.conflict = false;
    });
    await act(async () => {
      fireEvent.click(reload);
    });
    expect(input.value).toBe("righthead");
    expect(screen.queryByText(expectedReadError)).toBeNull();
    expect(mocks.reset).toHaveBeenCalledOnce();
    fireEvent.submit(form);
    expect(mocks.mutate).toHaveBeenLastCalledWith({
      userId: "head",
      username: "righthead",
      expectedProfileVersion: 8,
      reason: "Approved handle update",
    });
  },
);

it("does not adopt a different account returned by Reload", async () => {
  mocks.conflict = true;
  mocks.manual = true;
  mocks.fetch.mockResolvedValue({
    rows: [{ userId: "other", username: "wronghead", profileVersion: 99 }],
  });
  render(dialogEditor());
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.accountProfile.username,
  });
  fireEvent.change(input, { target: { value: "retained" } });
  fireEvent.change(
    screen.getByRole("textbox", {
      name: new RegExp(`^${en.actionReview.reasonLabel}`),
    }),
    { target: { value: "Approved handle update" } },
  );
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.accountProfile.reloadUsername }),
    );
  });
  expect(input.value).toBe("retained");
  expect(mocks.reset).not.toHaveBeenCalled();
  fireEvent.submit(input.closest("form")!);
  expect(mocks.mutate).toHaveBeenLastCalledWith({
    userId: "head",
    username: "retained",
    expectedProfileVersion: 3,
    reason: "Approved handle update",
  });
});

it("inherits sibling write protection without registering its read or latching busy", () => {
  mocks.conflict = true;
  mocks.manual = true;
  const view = render(dialogEditor("en", true));
  const input = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.accountProfile.username,
  });
  fireEvent.submit(input.closest("form")!);
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.reloadUsername }),
  );
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(input.matches(":disabled")).toBe(true);
  view.rerender(dialogEditor("en", false));
  expect(input.matches(":disabled")).toBe(false);
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
  fireEvent.change(
    screen.getByRole("textbox", {
      name: new RegExp(`^${en.actionReview.reasonLabel}`),
    }),
    { target: { value: "Approved handle update" } },
  );
  fireEvent.submit(input.closest("form")!);
  expect(mocks.mutate).toHaveBeenCalledOnce();
});

it("allows explicit dismissal during a delayed username reload read", async () => {
  mocks.conflict = true;
  let release!: (data: { rows: unknown[] }) => void;
  mocks.fetch.mockReturnValue(
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const close = vi.fn();
  render(dialogEditor("en", false, close));
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.reloadUsername }),
  );
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(close).toHaveBeenCalledOnce();
  expect(mocks.mutate).not.toHaveBeenCalled();
  await act(async () => {
    release({ rows: [] });
  });
});

it("preserves the very first post-save keystroke on a native input event without swallowing it", async () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <AccountUsernameEditor
        userId="head"
        username="oldhead"
        profileVersion={3}
        onSaved={vi.fn()}
      />
    </NextIntlClientProvider>,
  );
  const usernameInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: en.accountProfile.username,
  });
  const reasonInput = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: new RegExp(`^${en.actionReview.reasonLabel}`),
  });
  fireEvent.change(usernameInput, { target: { value: "savedhead" } });
  fireEvent.change(reasonInput, { target: { value: "Initial rename" } });
  fireEvent.click(
    screen.getByRole("button", { name: en.accountProfile.saveUsername }),
  );
  await screen.findByText(en.accountProfile.sectionSaved);
  await waitFor(() => expect(usernameInput.value).toBe("latesthead"));

  // Dispatch a real native input event (as browsers do on typing/paste) while saved === true.
  const valueDesc = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!;
  const setNativeValue = Reflect.get(valueDesc, "set") as (
    this: HTMLInputElement,
    value: string,
  ) => void;
  act(() => {
    Reflect.apply(setNativeValue, usernameInput, ["latesthead2"]);
    usernameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(usernameInput.value).toBe("latesthead2");
  expect(screen.queryByText(en.accountProfile.sectionSaved)).toBeNull();
});
