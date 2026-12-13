/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";
import { Modal } from "./modal";
import { NotificationViewport, StatusToast } from "./top-toast";
import { SaveNotifications } from "../save-notifications";
import { ApprovalNotice } from "../approval-notice";

const wrapperEn = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="en" messages={en}>
    {children}
  </NextIntlClientProvider>
);

const wrapperZh = ({ children }: { children: React.ReactNode }) => (
  <NextIntlClientProvider locale="zh" messages={zh}>
    {children}
  </NextIntlClientProvider>
);

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("portals StatusToast into the shared top-layer NotificationViewport alongside global notices", () => {
  render(
    <>
      <main>
        <StatusToast tone="success" announcement="status">
          Availability saved.
        </StatusToast>
      </main>
      <NotificationViewport>
        <ApprovalNotice />
        <SaveNotifications />
      </NotificationViewport>
    </>,
    { wrapper: wrapperEn },
  );

  const stack = document.querySelector("[data-toast-stack]")!;
  expect(stack).toBeTruthy();
  const status = screen.getByRole("status");
  expect(status.textContent).toBe("Availability saved.");
  expect(stack.contains(status)).toBe(true);
  expect(screen.getByRole("main").contains(status)).toBe(false);
  expect(
    screen.getByRole("button", { name: "Dismiss notification" }),
  ).toBeTruthy();
});

it("auto-fades success popups smoothly and pauses countdown while hovered or focused", () => {
  vi.useFakeTimers();
  const onDismiss = vi.fn();
  render(
    <NotificationViewport>
      <StatusToast tone="success" autoDismissMs={4000} onDismiss={onDismiss}>
        Settings saved.
      </StatusToast>
    </NotificationViewport>,
    { wrapper: wrapperEn },
  );

  const toast = screen.getByRole("status");
  expect(toast.getAttribute("data-exiting")).toBeNull();

  // Advance halfway, then hover to pause.
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  fireEvent.mouseEnter(toast);
  expect(toast.getAttribute("data-paused")).toBe("true");

  // While hovered, even advancing well past 4s does not fade or dismiss.
  act(() => {
    vi.advanceTimersByTime(6000);
  });
  expect(screen.getByRole("status")).toBe(toast);
  expect(onDismiss).not.toHaveBeenCalled();

  // Resume on mouse leave: remaining ~2000ms starts exit fade, +200ms removes.
  fireEvent.mouseLeave(toast);
  expect(toast.getAttribute("data-paused")).toBeNull();
  act(() => {
    vi.advanceTimersByTime(2050);
  });
  expect(toast.getAttribute("data-exiting")).toBe("true");
  act(() => {
    vi.advanceTimersByTime(200);
  });
  expect(screen.queryByRole("status")).toBeNull();
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("auto-fades plain error popups after reading time while keeping actionable popups until dismissed", () => {
  vi.useFakeTimers();
  const onDismissError = vi.fn();
  const onRetry = vi.fn();
  render(
    <NotificationViewport>
      <StatusToast tone="error" title="Could not save" onDismiss={onDismissError}>
        Network timeout.
      </StatusToast>
      <StatusToast
        tone="error"
        title="Conflict"
        action={
          <button type="button" onClick={onRetry}>
            Retry
          </button>
        }
      >
        Version conflict.
      </StatusToast>
    </NotificationViewport>,
    { wrapper: wrapperEn },
  );

  // At 5000ms both error popups are still readable.
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(screen.getAllByRole("alert")).toHaveLength(2);

  // After 6500ms + 200ms fade, the plain error auto-dismisses while the actionable notice stays.
  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(onDismissError).toHaveBeenCalledOnce();
  const remainingAlerts = screen.getAllByRole("alert");
  expect(remainingAlerts).toHaveLength(1);
  expect(remainingAlerts[0]?.textContent).toContain("Version conflict.");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(onRetry).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("suppresses redundant generic Changes saved when a specific StatusToast is mounted in the shared viewport", () => {
  render(
    <>
      <StatusToast tone="success">Room order saved.</StatusToast>
      <NotificationViewport>
        <SaveNotifications />
      </NotificationViewport>
    </>,
    { wrapper: wrapperEn },
  );

  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", { detail: { kind: "success" } }),
    );
  });

  const statuses = screen.getAllByRole("status");
  expect(statuses).toHaveLength(1);
  expect(statuses[0]?.textContent).toBe("Room order saved.");
});

it("promotes the popover top layer above newly opened modal dialogs and keeps Chinese dismiss labels distinct from dialog Close", () => {
  const events: string[] = [];
  let popoverOpen = false;
  const origMatches = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "matches",
  )?.value as ((this: Element, selector: string) => boolean) | undefined;

  const showPopover = vi.fn(function (this: HTMLElement) {
    popoverOpen = true;
    this.style.display = "block";
    events.push("showPopover");
  });
  const hidePopover = vi.fn(function (this: HTMLElement) {
    popoverOpen = false;
    this.style.display = "none";
    events.push("hidePopover");
  });

  Object.defineProperties(HTMLElement.prototype, {
    showPopover: { configurable: true, value: showPopover },
    hidePopover: { configurable: true, value: hidePopover },
  });
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    if (selector === ":popover-open") {
      return this.hasAttribute("data-toast-viewport") && popoverOpen;
    }
    return origMatches ? origMatches.call(this, selector) : false;
  });
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(
    function (this: HTMLDialogElement) {
      events.push("showModal");
      this.open = true;
    },
  );

  function Demo() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Open modal
        </button>
        <StatusToast tone="success">已保存设置</StatusToast>
        {open && (
          <Modal
            title="资料"
            onClose={() => setOpen(false)}
            footer={
              <button type="button" onClick={() => setOpen(false)}>
                关闭
              </button>
            }
          />
        )}
        <NotificationViewport />
      </>
    );
  }

  try {
    render(
      <NextIntlClientProvider locale="zh" messages={zh}>
        <Demo />
      </NextIntlClientProvider>,
    );

    const viewport = document.querySelector("[data-toast-viewport]")!;
    expect(viewport.getAttribute("popover")).toBe("manual");
    expect(events).toContain("showPopover");
    expect(screen.getByRole("button", { name: "关闭通知" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open modal" }));

    // showPopover must run AFTER showModal so the notification stays on top of the modal top layer.
    const modalIdx = events.lastIndexOf("showModal");
    const popoverIdx = events.lastIndexOf("showPopover");
    expect(modalIdx).toBeGreaterThan(-1);
    expect(popoverIdx).toBeGreaterThan(modalIdx);

    // Distinct Chinese labels: dialog "关闭" vs toast "关闭通知".
    expect(screen.getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(
      viewport.querySelector('button[aria-label="关闭通知"]'),
    ).toBeTruthy();
  } finally {
    delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover;
  }
});

it("re-displays a StatusToast when a new message replaces a previously dismissed one", () => {
  function Demo() {
    const [msg, setMsg] = useState("First saved.");
    return (
      <NotificationViewport>
        <button type="button" onClick={() => setMsg("Second saved.")}>
          Save again
        </button>
        <StatusToast tone="success">{msg}</StatusToast>
      </NotificationViewport>
    );
  }

  render(<Demo />, { wrapper: wrapperEn });
  expect(screen.getByRole("status").textContent).toBe("First saved.");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save again" }));
  expect(screen.getByRole("status").textContent).toBe("Second saved.");
});

it("uses var(--action-background) on accent ToneIcon so white glyph meets >=4.5:1 across all themes (#1056)", () => {
  const { container } = render(
    <StatusToast tone="accent">Theme notice</StatusToast>,
    { wrapper: wrapperEn },
  );
  const icon = container.querySelector('[aria-hidden="true"]');
  expect(icon?.className).toContain("bg-[color:var(--action-background)]");
  expect(icon?.className).toContain("text-white");
  expect(icon?.className).not.toContain("bg-accent-600");
});

it("defines top-layer toast viewport, enter/exit animations, reduced-motion, and high-contrast rules in globals.css", () => {
  const css = readFileSync(
    resolve(process.cwd(), "src/styles/globals.css"),
    "utf8",
  );
  expect(css).toContain(".toast-viewport");
  expect(css).toContain(".toast-card");
  expect(css).toContain("@keyframes toast-enter");
  expect(css).toContain("@keyframes toast-exit");
  expect(css).toContain("@keyframes toast-progress");
  expect(css).toContain("forced-colors: active");
  expect(css).toContain("prefers-reduced-motion: reduce");
});

it("localizes raw tRPC codes and known server errors in error-tone StatusToast while keeping unknown strings intact", () => {
  const { rerender } = render(
    <StatusToast tone="error">FORBIDDEN</StatusToast>,
    { wrapper: wrapperEn },
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "You don't have permission to do this.",
  );

  rerender(
    <StatusToast tone="error">Current password is incorrect.</StatusToast>,
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "Current password is incorrect.",
  );

  cleanup();
  render(
    <StatusToast tone="error">Current password is incorrect.</StatusToast>,
    { wrapper: wrapperZh },
  );
  expect(screen.getByRole("alert").textContent).toBe("当前密码不正确。");

  cleanup();
  render(<StatusToast tone="error">Custom failure note</StatusToast>, {
    wrapper: wrapperEn,
  });
  expect(screen.getByRole("alert").textContent).toBe("Custom failure note");
});
