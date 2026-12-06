/** @vitest-environment jsdom */
import {
  render,
  screen,
  fireEvent,
  cleanup,
  act,
} from "@testing-library/react";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import { StrictMode } from "react";
import type { ComponentProps } from "react";
import de from "../../../messages/de.json";
import en from "../../../messages/en.json";
import fr from "../../../messages/fr.json";
import zh from "../../../messages/zh.json";
import { localizeAccountError } from "~/lib/account-error-message";
import { TimedActionDialog } from "./timed-action-dialog";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn<(input: { action: string; target: string }) => Promise<{
    id: string;
    readyAt: Date;
    serverNow: Date;
    expiresAt: Date;
  }>>(),
  prepareError: null as { message: string } | null,
  readyAt: new Date(),
  confirm: vi.fn(),
  cancel: vi.fn(),
  cancelTicket: vi.fn<(input: { ticket: string }) => void>(),
  unstableApi: false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    studentWorkflow: {
      prepareAction: {
        useMutation: () => ({
          mutateAsync: mocks.unstableApi
            ? (input: { action: string; target: string }) => mocks.prepare(input)
            : mocks.prepare,
          error: mocks.prepareError,
          reset: vi.fn(),
        }),
      },
      cancelAction: { useMutation: () => ({ mutate: mocks.unstableApi
        ? (input: { ticket: string }) => mocks.cancelTicket(input)
        : mocks.cancelTicket }) },
    },
  },
}));
beforeEach(() => {
  mocks.unstableApi = false;
  mocks.prepareError = null;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  mocks.readyAt = new Date(Date.now() + 2000);
  mocks.prepare.mockImplementation(async () => ({
    id: "ticket",
    readyAt: mocks.readyAt,
    serverNow: new Date(),
    expiresAt: new Date(Date.now() + 30 * 60_000),
  }));
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
const element = (
  mandatory = false,
  busy = false,
  extra: Partial<ComponentProps<typeof TimedActionDialog>> = {},
) => (
  <NextIntlClientProvider locale="en" messages={en}>
    <TimedActionDialog
      action="RECALL"
      target="request-1"
      title="Recall request"
      message="This request closes permanently and admins will be notified."
      mandatory={mandatory}
      busy={busy}
      onConfirm={mocks.confirm}
      onCancel={mocks.cancel}
      {...extra}
    />
  </NextIntlClientProvider>
);
const flush = () =>
  act(async () => {
    await Promise.resolve();
  });
const show = (mandatory = false, busy = false) =>
  render(element(mandatory, busy));

it("keeps the prepared deadline when callback identities change and invokes the latest confirmation", async () => {
  mocks.unstableApi = true;
  const view = show();
  await flush();
  await act(() => vi.advanceTimersByTime(1000));
  const confirm = vi.fn();
  view.rerender(element(false, false, { onConfirm: confirm }));
  await flush();
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(screen.getByRole("timer").textContent).toBe("Confirm in 1s");
  expect(screen.getByRole("timer").getAttribute("aria-live")).toBe("off");
  expect(screen.getByRole("status").textContent).toBe("Confirm in 2s");
  await act(() => vi.advanceTimersByTime(1000));
  fireEvent.click(screen.getByRole("button", { name: "Yes, confirm" }));
  expect(confirm).toHaveBeenCalledWith("ticket");
  expect(mocks.confirm).not.toHaveBeenCalled();
  view.unmount();
  expect(mocks.cancelTicket).not.toHaveBeenCalled();
});

it("shows consequences and prevents confirmation before the timer ends", async () => {
  show();
  await act(async () => {
    await Promise.resolve();
  });
  expect(
    screen.getByRole("dialog").getAttribute("aria-describedby"),
  ).toBeTruthy();
  const waiting = screen.getByRole("button", {
    name: "Confirm in 2s",
  });
  expect(waiting.hasAttribute("disabled")).toBe(true);
  fireEvent.click(waiting);
  expect(mocks.confirm).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(1999));
  expect(
    screen
      .getByRole("button", { name: "Confirm in 1s" })
      .hasAttribute("disabled"),
  ).toBe(true);
  await act(() => vi.advanceTimersByTime(1));
  fireEvent.click(screen.getByRole("button", { name: "Yes, confirm" }));
  expect(mocks.confirm).toHaveBeenCalledWith("ticket");
});
it("allows cancelling immediately and clears its interval when closed", async () => {
  const view = show();
  await flush();
  // Drain jsdom's 0ms selectionchange timer queued by initial autofocus so only
  // the confirmation countdown timer remains active before unmount.
  await act(() => vi.advanceTimersByTime(0));
  expect(vi.getTimerCount()).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(mocks.cancel).toHaveBeenCalledOnce();
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("ignores wall-clock jumps and announces milestones without per-second status chatter", async () => {
  show();
  await flush();
  expect(screen.getByRole("timer").textContent).toBe("Confirm in 2s");
  expect(screen.getByRole("timer").getAttribute("aria-live")).toBe("off");
  expect(screen.getByRole("status").textContent).toBe("Confirm in 2s");
  vi.setSystemTime(new Date("2040-01-01"));
  await act(() => vi.advanceTimersByTime(1999));
  // Visual timer ticks to 1s with aria-live="off" while status stays silent until ready.
  expect(screen.getByRole("timer").textContent).toBe("Confirm in 1s");
  expect(screen.getByRole("status").textContent).toBe("Confirm in 2s");
  vi.setSystemTime(new Date("2020-01-01"));
  await act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("Yes, confirm");
  expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");
});

it("checks expired eligibility at click time before background callbacks resume", async () => {
  show();
  await flush();
  await act(() => vi.advanceTimersByTime(2000));
  const confirm = screen.getByRole("button", { name: "Yes, confirm" });
  vi.spyOn(performance, "now").mockReturnValue(30 * 60_000);
  fireEvent.click(confirm);
  expect(mocks.confirm).not.toHaveBeenCalled();
  fireEvent(window, new Event("focus"));
  expect(confirm.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe(
    en.workflow.confirmationExpired,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await flush();
  expect(mocks.prepare).toHaveBeenCalledTimes(2);
});
it("wakes at the conservative expiry boundary after a delayed preparation response", async () => {
  let respond!: (ticket: {
    id: string;
    serverNow: Date;
    readyAt: Date;
    expiresAt: Date;
  }) => void;
  mocks.prepare.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  );
  const start = Date.now();
  show();
  await flush();
  await act(() => vi.advanceTimersByTime(1000));
  await act(async () =>
    respond({
      id: "delayed",
      serverNow: new Date(),
      readyAt: new Date(start + 2000),
      expiresAt: new Date(start + 4000),
    }),
  );
  await act(() => vi.advanceTimersByTime(1999));
  const confirm = screen.getByRole("button", { name: "Yes, confirm" });
  expect(confirm.hasAttribute("disabled")).toBe(false);
  await act(() => vi.advanceTimersByTime(1));
  expect(confirm.hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("status").textContent).toBe(
    en.workflow.confirmationExpired,
  );
});

it("rebinds target/action and cancels late preparation without exposing old proof", async () => {
  let resolveOld!: (ticket: Awaited<ReturnType<typeof mocks.prepare>>) => void;
  mocks.prepare.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  const view = show();
  await flush();
  view.rerender(element(false, false, { action: "DENY", target: "request-2" }));
  await flush();
  await act(async () =>
    resolveOld({
      id: "old",
      readyAt: new Date(0),
      expiresAt: new Date(Date.now() + 30 * 60_000),
      serverNow: new Date(),
    }),
  );
  expect(mocks.cancelTicket).toHaveBeenCalledWith({ ticket: "old" });
  expect(
    screen
      .getByRole("button", { name: "Confirm in 2s" })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(mocks.prepare).toHaveBeenLastCalledWith({
    action: "DENY",
    target: "request-2",
  });
  expect(mocks.confirm).not.toHaveBeenCalled();
});

it("guards duplicate admission, preserves handoff proof, and releases only on rejection", async () => {
  const view = render(element(false, false, { error: "Earlier failure" }));
  await flush();
  await act(() => vi.advanceTimersByTime(2000));
  const click = () =>
    fireEvent.click(screen.getByRole("button", { name: "Yes, confirm" }));
  click();
  fireEvent.click(screen.getByRole("button", { name: "Working…" }));
  expect(mocks.confirm).toHaveBeenCalledTimes(1);
  view.rerender(element(false, true, { error: "Earlier failure" }));
  view.rerender(element(false, false, { error: "Earlier failure" }));
  click();
  expect(mocks.confirm).toHaveBeenCalledTimes(2);
  view.unmount();
  expect(mocks.cancelTicket).not.toHaveBeenCalled();
});

it("reopening cancels unused proof and restarts a full fresh delay", async () => {
  const view = show();
  await flush();
  await act(() => vi.advanceTimersByTime(2000));
  view.unmount();
  expect(mocks.cancelTicket).toHaveBeenCalledWith({ ticket: "ticket" });
  mocks.readyAt = new Date(Date.now() + 2000);
  show();
  await flush();
  expect(
    screen
      .getByRole("button", { name: "Confirm in 2s" })
      .hasAttribute("disabled"),
  ).toBe(true);
});
it("retries identical fast promise rejections without a pending-prop render", async () => {
  const failure = new Error("Same rejection");
  const confirm = vi.fn(() => Promise.reject(failure));
  render(element(false, false, { error: failure.message, onConfirm: confirm }));
  await flush();
  await act(() => vi.advanceTimersByTime(2000));
  const button = screen.getByRole("button", { name: "Yes, confirm" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledTimes(1);
  await flush();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(confirm).toHaveBeenCalledTimes(2);
  await flush();
  expect(button.hasAttribute("disabled")).toBe(false);
});

it("releases the native top layer before restoring the exact opener through Strict Mode", () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  opener.focus();
  // Native showModal focuses a child. Model that side effect so a missing
  // close/restore during the development rehearsal cannot pass accidentally.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
      this.querySelector<HTMLButtonElement>("button")?.focus();
    },
  });
  const close = vi.spyOn(HTMLDialogElement.prototype, "close");
  const focus = vi.spyOn(opener, "focus").mockImplementation(() => {
    // An opener outside an open native modal is inert, so that focus attempt
    // cannot succeed. jsdom itself does not implement this browser behavior.
    if (!document.querySelector("dialog[open]"))
      HTMLElement.prototype.focus.call(opener);
  });
  const view = render(<StrictMode>{element()}</StrictMode>);
  expect(close).toHaveBeenCalledOnce();
  view.unmount();
  expect(close).toHaveBeenCalledTimes(2);
  expect(focus).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(opener);
  focus.mockRestore();
  close.mockRestore();
  opener.remove();
});

it.each(["removed", "disabled"])(
  "restores the remaining parent when the timed review opener is %s",
  (state) => {
    const parent = document.createElement("dialog");
    parent.tabIndex = -1;
    const opener = document.createElement("button");
    parent.append(opener);
    document.body.append(parent);
    parent.showModal();
    opener.focus();
    const view = show();
    if (state === "removed") opener.remove();
    else opener.disabled = true;
    view.unmount();
    expect(document.activeElement).toBe(parent);
    parent.close();
    parent.remove();
  },
);
it("closes a submitted proposal dialog so its approval notice can be opened", async () => {
  show();
  await act(() =>
    window.dispatchEvent(
      new CustomEvent("approval-queued", { detail: "request-1" }),
    ),
  );
  expect(mocks.cancel).toHaveBeenCalledOnce();
  expect(mocks.confirm).not.toHaveBeenCalled();
});
it("cannot dismiss mandatory policy confirmation with Escape", async () => {
  show(true);
  await flush();
  const event = new Event("cancel", { cancelable: true });
  fireEvent(screen.getByRole("dialog"), event);
  expect(event.defaultPrevented).toBe(true);
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
});

it.each([false, true])(
  "blocks repeated Escape during a write and restores the idle dismissal rule (mandatory: %s)",
  async (mandatory) => {
    const view = show(mandatory, true);
    await flush();
    const dialog = screen.getByRole("dialog");
    const cancel = screen.getByRole<HTMLButtonElement>("button", {
      name: mandatory ? "Sign out" : "Cancel",
    });
    expect(dialog.getAttribute("closedby")).toBe("none");
    expect(cancel.disabled).toBe(true);
    // jsdom cannot emulate a browser's non-cancellable repeated close request.
    // Assert key-default suppression as well as the native watcher contract;
    // the reserved browser matrix must verify the actual dialog stays open.
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(
        fireEvent.keyDown(dialog, { key: "Escape", repeat: attempt > 0 }),
      ).toBe(false);
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
    }
    expect(mocks.cancel).not.toHaveBeenCalled();

    view.rerender(element(mandatory));
    expect(cancel.disabled).toBe(false);
    expect(dialog.getAttribute("closedby")).toBe(
      mandatory ? "none" : "closerequest",
    );
    expect(fireEvent.keyDown(cancel, { key: "Escape" })).toBe(!mandatory);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(mocks.cancel).toHaveBeenCalledTimes(mandatory ? 0 : 1);
    if (mandatory) {
      fireEvent.click(cancel);
      expect(mocks.cancel).toHaveBeenCalledOnce();
    }
    expect(mocks.confirm).not.toHaveBeenCalled();
  },
);

it("applies the amber warning surface to destructive and assignment dialogs but keeps POLICY neutral", async () => {
  const view = render(element(false, false, { action: "ASSIGN" }));
  await flush();
  const assignDialog = screen.getByRole("dialog");
  expect(assignDialog.getAttribute("data-tone")).toBe("warning");
  expect(assignDialog.className).toContain("warning-surface");

  view.rerender(element(false, false, { action: "POLICY" }));
  await flush();
  const policyDialog = screen.getByRole("dialog");
  expect(policyDialog.getAttribute("data-tone")).toBeNull();
  expect(policyDialog.className).not.toContain("warning-surface");
});

it("localizes error prop and prepareAction errors via localizeAccountError in en and zh", async () => {
  const timerError =
    "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.";
  const policyChanged =
    "The policy changed again. Reload and read the latest version.";

  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="POLICY"
        target="rev-1"
        title="Policy"
        message="Review"
        error={timerError}
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(
    localizeAccountError(timerError, "zh"),
  );
  expect(screen.queryByText(timerError)).toBeNull();

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="POLICY"
        target="rev-1"
        title="Policy"
        message="Review"
        error={policyChanged}
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    localizeAccountError(policyChanged, "zh"),
  );

  mocks.prepareError = { message: "FORBIDDEN" };
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <TimedActionDialog
        action="POLICY"
        target="rev-1"
        title="Policy"
        message="Review"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "You don't have permission to do this.",
  );
  expect(screen.queryByText("FORBIDDEN")).toBeNull();

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="POLICY"
        target="rev-1"
        title="Policy"
        message="Review"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    localizeAccountError("FORBIDDEN", "zh"),
  );
  expect(screen.queryByText("FORBIDDEN")).toBeNull();
});

it("localizes surveyLimit prepareAction, policy-acceptance, and student-workflow errors in zh alert", async () => {
  const rateLimitError = "Please wait before trying again.";
  const unpublishedPolicyError =
    "The team must publish the policy before participation opens.";
  const assignedRecallError =
    "You have a tutor assignment. Apply to leave this quarter instead.";

  mocks.prepareError = { message: rateLimitError };
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="撤回申请"
        message="请确认操作"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  const rateLimitAlert = screen.getByRole("alert");
  expect(rateLimitAlert.tagName).toBe("P");
  expect(rateLimitAlert.textContent).toBe(
    localizeAccountError(rateLimitError, "zh"),
  );
  expect(rateLimitAlert.textContent).not.toBe(rateLimitError);
  expect(screen.queryByText(rateLimitError)).toBeNull();

  mocks.prepareError = null;
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="POLICY"
        target="rev-1"
        title="协议"
        message="请阅读协议"
        error={unpublishedPolicyError}
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  const policyAlert = screen.getByRole("alert");
  expect(policyAlert.tagName).toBe("P");
  expect(policyAlert.textContent).toBe(
    localizeAccountError(unpublishedPolicyError, "zh"),
  );
  expect(policyAlert.textContent).not.toBe(unpublishedPolicyError);
  expect(screen.queryByText(unpublishedPolicyError)).toBeNull();

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="撤回申请"
        message="请确认操作"
        error={assignedRecallError}
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  const recallAlert = screen.getByRole("alert");
  expect(recallAlert.tagName).toBe("P");
  expect(recallAlert.textContent).toBe(
    localizeAccountError(assignedRecallError, "zh"),
  );
  expect(recallAlert.textContent).not.toBe(assignedRecallError);
  expect(screen.queryByText(assignedRecallError)).toBeNull();
});

it("falls back to localized workflow.actionFailed for unmapped raw English transport errors like Offline in zh", async () => {
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="撤回申请"
        message="请确认操作"
        error="Offline"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  const errorAlert = screen.getByRole("alert");
  expect(errorAlert.textContent).toBe(zh.workflow.actionFailed);
  expect(screen.queryByText("Offline")).toBeNull();

  mocks.prepareError = { message: "Failed to fetch" };
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="撤回申请"
        message="请确认操作"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  const prepareAlert = screen.getByRole("alert");
  expect(prepareAlert.textContent).toBe(zh.workflow.actionFailed);
  expect(screen.queryByText("Failed to fetch")).toBeNull();
});

it("preserves already-localized pure-ASCII German and punctuation-bearing Chinese errors while falling back for Offline in zh, de, and fr", async () => {
  const view = render(
    <NextIntlClientProvider locale="de" messages={de}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="Anfrage zurückziehen"
        message="Bitte prüfen"
        error="Das aktuelle Passwort ist falsch."
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(
    "Das aktuelle Passwort ist falsch.",
  );

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="RECALL"
        target="request-1"
        title="撤回申请"
        message="请确认操作"
        error="请输入 1–1024 个字符的密码。"
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(
    "请输入 1–1024 个字符的密码。",
  );

  for (const [locale, messages] of [
    ["zh", zh],
    ["de", de],
    ["fr", fr],
  ] as const) {
    view.rerender(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <TimedActionDialog
          action="RECALL"
          target="request-1"
          title="Title"
          message="Message"
          error="Offline"
          onConfirm={mocks.confirm}
          onCancel={mocks.cancel}
        />
      </NextIntlClientProvider>,
    );
    await flush();
    expect(screen.getByRole("alert").textContent).toBe(
      messages.workflow.actionFailed,
    );
    expect(screen.queryByText("Offline")).toBeNull();
  }
});

it("preserves caller-pre-localized error text when errorLocalized is true while still localizing prepare.error", async () => {
  const view = render(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="SIGNUP_EDIT"
        target="request-1"
        title={zh.signupEditing.headEdit}
        message={zh.signupEditing.headConsequences}
        error={zh.profilePolicy.gradeNotOffered}
        errorLocalized
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(
    zh.profilePolicy.gradeNotOffered,
  );
  expect(screen.getByRole("alert").textContent).not.toBe(
    zh.workflow.actionFailed,
  );

  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="SIGNUP_EDIT"
        target="request-1"
        title={zh.signupEditing.headEdit}
        message={zh.signupEditing.headConsequences}
        error={zh.signupEditing.saveFailed}
        errorLocalized
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(
    zh.signupEditing.saveFailed,
  );
  expect(screen.getByRole("alert").textContent).not.toBe(
    zh.workflow.actionFailed,
  );

  mocks.prepareError = { message: "Offline" };
  view.rerender(
    <NextIntlClientProvider locale="zh" messages={zh}>
      <TimedActionDialog
        action="SIGNUP_EDIT"
        target="request-1"
        title={zh.signupEditing.headEdit}
        message={zh.signupEditing.headConsequences}
        errorLocalized
        onConfirm={mocks.confirm}
        onCancel={mocks.cancel}
      />
    </NextIntlClientProvider>,
  );
  await flush();
  expect(screen.getByRole("alert").textContent).toBe(zh.workflow.actionFailed);
  expect(screen.queryByText("Offline")).toBeNull();
});

it("sets tabIndex={-1}, autofocuses the safe Cancel/Sign-out button, reflects aria-busy, and recovers focus onto the dialog when controls disable", async () => {
  const view = show(false, false);
  await flush();
  const dialog = screen.getByRole("dialog");
  const cancel = screen.getByRole<HTMLButtonElement>("button", {
    name: "Cancel",
  });
  expect(dialog.getAttribute("tabindex")).toBe("-1");
  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(cancel.hasAttribute("data-dialog-autofocus")).toBe(true);
  expect(document.activeElement).toBe(cancel);

  view.rerender(element(false, true));
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  expect(cancel.disabled).toBe(true);
  expect(document.activeElement).toBe(dialog);

  // Tab while all controls are disabled keeps focus trapped on the dialog.
  expect(fireEvent.keyDown(dialog, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(dialog);
});

it("forwards returnFocusFallback to NativeDialog when the opener is unavailable on close", () => {
  const opener = document.createElement("button");
  opener.textContent = "Opener";
  const fallbackTarget = document.createElement("button");
  fallbackTarget.textContent = "Fallback";
  document.body.append(opener, fallbackTarget);
  opener.focus();

  const returnFocusFallback = vi.fn(() => fallbackTarget);
  const view = render(element(false, false, { returnFocusFallback }));
  opener.remove();
  view.unmount();

  expect(returnFocusFallback).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(fallbackTarget);
  fallbackTarget.remove();
});

it("does not expose a spurious contentinfo landmark inside the portaled dialog", async () => {
  show();
  await flush();
  const dialog = screen.getByRole("dialog");
  expect(screen.queryByRole("contentinfo")).toBeNull();
  expect(dialog.querySelector("footer")).toBeNull();
});

it("immediately activates aria-busy, closedby=none, Escape lock, and focus recovery on Confirm admission while busy prop is false", async () => {
  let rejectConfirm!: (error: Error) => void;
  const confirm = vi.fn(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectConfirm = reject;
      }),
  );
  render(element(false, false, { onConfirm: confirm }));
  await flush();
  await act(() => vi.advanceTimersByTime(2000));

  const dialog = screen.getByRole("dialog");
  const confirmButton = screen.getByRole<HTMLButtonElement>("button", {
    name: "Yes, confirm",
  });
  confirmButton.focus();
  expect(document.activeElement).toBe(confirmButton);
  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(dialog.getAttribute("closedby")).toBe("closerequest");

  fireEvent.click(confirmButton);

  expect(confirm).toHaveBeenCalledOnce();
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  expect(dialog.getAttribute("closedby")).toBe("none");
  expect(confirmButton.disabled).toBe(true);
  expect(document.activeElement).toBe(dialog);
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(mocks.cancel).not.toHaveBeenCalled();

  await act(async () => {
    rejectConfirm(new Error("Temporary failure"));
    await Promise.resolve();
  });

  expect(dialog.getAttribute("aria-busy")).toBe("false");
  expect(dialog.getAttribute("closedby")).toBe("closerequest");
  expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(mocks.cancel).toHaveBeenCalledOnce();
});

it("reports prepare.error state changes via onPrepareErrorChange and resets to false on clear and unmount", async () => {
  const onPrepareErrorChange = vi.fn();
  const view = render(element(false, false, { onPrepareErrorChange }));
  await flush();
  expect(onPrepareErrorChange).toHaveBeenLastCalledWith(false);

  mocks.prepareError = { message: "Offline" };
  view.rerender(element(false, false, { onPrepareErrorChange }));
  await flush();
  expect(onPrepareErrorChange).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole("alert")).toBeTruthy();

  mocks.prepareError = null;
  view.rerender(element(false, false, { onPrepareErrorChange }));
  await flush();
  expect(onPrepareErrorChange).toHaveBeenLastCalledWith(false);

  // Unmounting while prepareError is active resets parent state back to false.
  mocks.prepareError = { message: "Offline" };
  view.rerender(element(false, false, { onPrepareErrorChange }));
  await flush();
  expect(onPrepareErrorChange).toHaveBeenLastCalledWith(true);

  view.unmount();
  expect(onPrepareErrorChange).toHaveBeenLastCalledWith(false);
});

it("honors suppressErrorAlert and reports active error alerts via onAlertStateChange (resetting on unmount)", async () => {
  const onAlertStateChange = vi.fn();
  const view = render(
    element(false, false, {
      error: "Action failed",
      suppressErrorAlert: true,
      onAlertStateChange,
    }),
  );
  await flush();
  expect(onAlertStateChange).toHaveBeenLastCalledWith(true);
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  expect(screen.getByText("Action failed")).toBeTruthy();

  view.rerender(
    element(false, false, {
      error: "Action failed",
      suppressErrorAlert: false,
      onAlertStateChange,
    }),
  );
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByRole("alert").textContent).toBe("Action failed");

  view.rerender(
    element(false, false, {
      error: undefined,
      suppressErrorAlert: false,
      onAlertStateChange,
    }),
  );
  expect(onAlertStateChange).toHaveBeenLastCalledWith(false);
  expect(screen.queryAllByRole("alert")).toHaveLength(0);

  mocks.prepareError = { message: "Offline" };
  view.rerender(
    element(false, false, {
      error: undefined,
      suppressErrorAlert: true,
      onAlertStateChange,
    }),
  );
  expect(onAlertStateChange).toHaveBeenLastCalledWith(true);
  expect(screen.queryAllByRole("alert")).toHaveLength(0);
  expect(screen.getByText("Offline")).toBeTruthy();

  view.unmount();
  expect(onAlertStateChange).toHaveBeenLastCalledWith(false);
});

it("uses accessible slate-600 eyebrow contrast on both warning and neutral dialog surfaces", async () => {
  show();
  await flush();
  const eyebrow = screen.getByText(en.workflow.pleaseReview);
  expect(eyebrow.className).toContain("text-slate-600");
  expect(eyebrow.className).not.toContain("text-slate-500");
});
