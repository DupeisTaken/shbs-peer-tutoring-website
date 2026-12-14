/** @vitest-environment jsdom */
import { createRef, useImperativeHandle, type Ref } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useDialog } from "./confirm-dialog";

beforeEach(() => {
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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Harness({ handle }: { handle: Ref<ReturnType<typeof useDialog>> }) {
  const api = useDialog();
  // The imperative test handle models feature code issuing a new request while
  // the current native modal prevents interaction with the background page.
  useImperativeHandle(handle, () => api, [api]);
  return api.dialog;
}

function setup() {
  const handle = createRef<ReturnType<typeof useDialog>>();
  const view = render(<Harness handle={handle} />);
  return { handle, view };
}

const confirmation = {
  title: "Delete meeting?",
  message: "Attendance records will be removed.",
  confirmLabel: "Delete meeting",
  cancelLabel: "Keep meeting",
  danger: true,
};
const reason = {
  title: "Reject request",
  confirmLabel: "Reject request",
  cancelLabel: "Cancel",
  reasonLabel: "Reason for rejection",
  required: true,
};

it("waits only for an opted-in confirmation and still allows immediate cancellation", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const handle = createRef<ReturnType<typeof useDialog>>();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Harness handle={handle} />
    </NextIntlClientProvider>,
  );
  let cancelled!: Promise<boolean>;
  act(() => {
    cancelled = handle.current!.confirm({
      ...confirmation,
      confirmDelayMs: 3_000,
    });
  });
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Confirm in 3s",
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: confirmation.cancelLabel }),
  );
  await expect(cancelled).resolves.toBe(false);
  let accepted!: Promise<boolean>;
  now = 3_000;
  act(() => {
    accepted = handle.current!.confirm({
      ...confirmation,
      confirmDelayMs: 3_000,
    });
  });
  const confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(screen.getByRole("status").textContent).toBe("Confirm in 3s");
  confirm.disabled = false;
  fireEvent.click(confirm);
  expect(screen.getByRole("dialog")).toBeTruthy();
  now = 6_000;
  fireEvent.focus(window);
  expect(screen.queryByRole("timer")).toBeNull();
  expect(confirm.textContent).toBe(confirmation.confirmLabel);
  expect(screen.getByRole("status").textContent).toBe(en.workflow.confirm);
  fireEvent.click(confirm);
  await expect(accepted).resolves.toBe(true);
});

it("focuses the safe cancellation and restores the opener when confirmation is declined", async () => {
  const opener = document.createElement("button");
  document.body.append(opener);
  const { handle } = setup();
  opener.focus();
  let pending!: Promise<boolean>;
  act(() => {
    pending = handle.current!.confirm(confirmation);
  });
  const cancel = screen.getByRole("button", { name: "Keep meeting" });
  expect(document.activeElement).toBe(cancel);
  fireEvent.click(cancel);
  await expect(pending).resolves.toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

it("resolves an explicit destructive confirmation exactly once", async () => {
  const { handle } = setup();
  let pending!: Promise<boolean>;
  act(() => {
    pending = handle.current!.confirm(confirmation);
  });
  fireEvent.click(screen.getByRole("button", { name: "Delete meeting" }));
  await expect(pending).resolves.toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("focuses the reason, rejects whitespace and returns trimmed required text", async () => {
  const { handle } = setup();
  let pending!: Promise<string | null>;
  act(() => {
    pending = handle.current!.promptText(reason);
  });
  const input = screen.getByRole("textbox", { name: "Reason for rejection" });
  const confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "Reject request",
  });
  expect(document.activeElement).toBe(input);
  expect(confirm.disabled).toBe(true);
  fireEvent.change(input, { target: { value: "  \n  " } });
  expect(confirm.disabled).toBe(true);
  fireEvent.click(confirm);
  expect(screen.getByRole("dialog")).toBeTruthy();
  fireEvent.change(input, {
    target: { value: "  Please select a different period.  " },
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await expect(pending).resolves.toBe("Please select a different period.");
});

it("settles a prompt as cancelled when native Escape dispatches cancel", async () => {
  const { handle } = setup();
  let pending!: Promise<string | null>;
  act(() => {
    pending = handle.current!.promptText(reason);
  });
  const cancellation = new Event("cancel", { cancelable: true });
  fireEvent(screen.getByRole("dialog"), cancellation);
  expect(cancellation.defaultPrevented).toBe(true);
  await expect(pending).resolves.toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("allows an optional empty reason and keeps it distinct from cancellation", async () => {
  const { handle } = setup();
  let pending!: Promise<string | null>;
  act(() => {
    pending = handle.current!.promptText({ ...reason, required: false });
  });
  fireEvent.click(screen.getByRole("button", { name: "Reject request" }));
  await expect(pending).resolves.toBe("");
});

it("settles superseded identical prompts and resets their draft and autofocus", async () => {
  const { handle } = setup();
  let first!: Promise<string | null>;
  let second!: Promise<string | null>;
  act(() => {
    first = handle.current!.promptText({
      ...reason,
      defaultValue: "First request",
    });
  });
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Unrelated unsaved text" },
  });
  screen.getByRole("button", { name: "Cancel" }).focus();
  act(() => {
    second = handle.current!.promptText({
      ...reason,
      defaultValue: "Second request",
    });
  });
  await expect(first).resolves.toBeNull();
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Reason for rejection",
  });
  expect(input.value).toBe("Second request");
  expect(document.activeElement).toBe(input);
  fireEvent.click(screen.getByRole("button", { name: "Reject request" }));
  await expect(second).resolves.toBe("Second request");
});

it("moves focus to a new reason field when a prompt supersedes a confirmation", async () => {
  const { handle } = setup();
  let first!: Promise<boolean>;
  let second!: Promise<string | null>;
  act(() => {
    first = handle.current!.confirm(confirmation);
  });
  act(() => {
    second = handle.current!.promptText(reason);
  });
  await expect(first).resolves.toBe(false);
  expect(document.activeElement).toBe(
    screen.getByRole("textbox", { name: "Reason for rejection" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect(second).resolves.toBeNull();
});

it.each(["confirm", "prompt"] as const)(
  "settles a pending %s when its feature unmounts",
  async (kind) => {
    const { handle, view } = setup();
    let pending!: Promise<boolean | string | null>;
    act(() => {
      pending =
        kind === "confirm"
          ? handle.current!.confirm(confirmation)
          : handle.current!.promptText(reason);
    });
    view.unmount();
    await expect(pending).resolves.toBe(kind === "confirm" ? false : null);
  },
);

it("wraps danger confirmations in the amber warning surface and keeps neutral confirmations plain", async () => {
  const { handle } = setup();
  let dangerous!: Promise<boolean>;
  act(() => {
    dangerous = handle.current!.confirm(confirmation);
  });
  const dangerDialog = screen.getByRole("dialog");
  expect(dangerDialog.getAttribute("data-tone")).toBe("warning");
  expect(dangerDialog.className).toContain("warning-surface");
  fireEvent.click(screen.getByRole("button", { name: "Keep meeting" }));
  await expect(dangerous).resolves.toBe(false);

  let neutral!: Promise<boolean>;
  act(() => {
    neutral = handle.current!.confirm({
      ...confirmation,
      danger: false,
    });
  });
  const neutralDialog = screen.getByRole("dialog");
  expect(neutralDialog.getAttribute("data-tone")).toBeNull();
  expect(neutralDialog.className).not.toContain("warning-surface");
  fireEvent.click(screen.getByRole("button", { name: "Keep meeting" }));
  await expect(neutral).resolves.toBe(false);
});

it("dismisses an active confirm or prompt dialog when cancel() is called programmatically", async () => {
  const { handle } = setup();
  let pendingConfirm!: Promise<boolean>;
  act(() => {
    pendingConfirm = handle.current!.confirm(confirmation);
  });
  expect(screen.getByRole("dialog")).toBeTruthy();
  act(() => {
    handle.current!.cancel();
  });
  await expect(pendingConfirm).resolves.toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();

  let pendingPrompt!: Promise<string | null>;
  act(() => {
    pendingPrompt = handle.current!.promptText(reason);
  });
  expect(screen.getByRole("dialog")).toBeTruthy();
  act(() => {
    handle.current!.cancel();
  });
  await expect(pendingPrompt).resolves.toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
