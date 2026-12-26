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
import {
  NotificationViewport,
  StatusToast,
  specificErrorIdentitiesMatch,
} from "./top-toast";
import { SaveNotifications } from "../save-notifications";
import { ApprovalNotice } from "../approval-notice";
import { IdentityCurtainContext } from "../identity-curtain";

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

it("moves one stable DOM toast host between document.body and stacked modal dialogs without remounting toasts or losing timers/state", () => {
  vi.useFakeTimers();
  const onDismiss = vi.fn();

  function Demo() {
    const [firstOpen, setFirstOpen] = useState(false);
    const [secondOpen, setSecondOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setFirstOpen((v) => !v)}>
          Toggle first
        </button>
        <button type="button" onClick={() => setSecondOpen((v) => !v)}>
          Toggle second
        </button>
        <StatusToast tone="success" autoDismissMs={4000} onDismiss={onDismiss}>
          Saved draft.
        </StatusToast>
        {firstOpen && (
          <Modal
            title="First modal"
            onClose={() => setFirstOpen(false)}
            footer={<button type="button">Close first</button>}
          >
            {secondOpen && (
              <Modal
                title="Second modal"
                onClose={() => setSecondOpen(false)}
                footer={<button type="button">Close second</button>}
              />
            )}
          </Modal>
        )}
        <NotificationViewport>
          <SaveNotifications />
        </NotificationViewport>
      </>
    );
  }

  render(<Demo />, { wrapper: wrapperEn });
  const viewport = document.querySelector("[data-toast-viewport]")!;
  const stack = document.querySelector("[data-toast-stack]")!;
  const toastNode = screen.getByRole("status");
  expect(viewport.parentElement).toBe(document.body);

  act(() => {
    window.dispatchEvent(
      new CustomEvent("admin-save-result", {
        detail: { kind: "error", message: "Retained failure" },
      }),
    );
    vi.advanceTimersByTime(1500);
  });
  const saveAlertNode = screen.getByRole("alert");

  // Opening first modal moves the exact same viewport/stack into the dialog (non-inert per HTML §6.3.1).
  fireEvent.click(screen.getByRole("button", { name: "Toggle first" }));
  const firstDialog = screen.getByRole("dialog", { name: "First modal" });
  expect(viewport.parentElement).toBe(firstDialog);
  expect(document.querySelector("[data-toast-stack]")).toBe(stack);
  expect(screen.getByRole("status")).toBe(toastNode);
  expect(screen.getByRole("alert")).toBe(saveAlertNode);

  // Opening nested second modal moves the same host into the topmost dialog without remounting.
  fireEvent.click(screen.getByRole("button", { name: "Toggle second" }));
  const secondDialog = screen.getByRole("dialog", { name: "Second modal" });
  expect(viewport.parentElement).toBe(secondDialog);
  expect(screen.getByRole("status")).toBe(toastNode);
  expect(screen.getByRole("alert")).toBe(saveAlertNode);

  // Closing second modal restores host to first modal; closing first restores to document.body.
  fireEvent.click(screen.getByRole("button", { name: "Toggle second" }));
  expect(viewport.parentElement).toBe(firstDialog);
  fireEvent.click(screen.getByRole("button", { name: "Toggle first" }));
  expect(viewport.parentElement).toBe(document.body);
  expect(screen.getByRole("status")).toBe(toastNode);
  expect(screen.getByRole("alert")).toBe(saveAlertNode);

  // Original 4000ms timer continued across reparenting (~2500ms + 200ms fade left, not reset to 4000ms).
  act(() => {
    vi.advanceTimersByTime(2750);
  });
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("keeps ToastCard paused independently for hover and keyboard focus so mouseLeave never cancels focus pause and blur never cancels hover pause", () => {
  vi.useFakeTimers();
  const onDismiss = vi.fn();
  render(
    <NotificationViewport>
      <StatusToast tone="success" autoDismissMs={4000} onDismiss={onDismiss}>
        Saved changes.
      </StatusToast>
    </NotificationViewport>,
    { wrapper: wrapperEn },
  );

  const toast = screen.getByRole("status");
  const dismissBtn = screen.getByRole("button", {
    name: "Dismiss notification",
  });

  act(() => {
    vi.advanceTimersByTime(1000);
  });
  // Focus inside toast -> paused.
  fireEvent.focus(dismissBtn);
  expect(toast.getAttribute("data-paused")).toBe("true");

  // Hover then mouseLeave while still focused -> MUST remain paused.
  fireEvent.mouseEnter(toast);
  fireEvent.mouseLeave(toast);
  expect(toast.getAttribute("data-paused")).toBe("true");

  act(() => {
    vi.advanceTimersByTime(6000);
  });
  expect(onDismiss).not.toHaveBeenCalled();

  // Re-hover then blur outside -> MUST remain paused because still hovered.
  fireEvent.mouseEnter(toast);
  fireEvent.blur(dismissBtn, { relatedTarget: document.body });
  expect(toast.getAttribute("data-paused")).toBe("true");

  act(() => {
    vi.advanceTimersByTime(6000);
  });
  expect(onDismiss).not.toHaveBeenCalled();

  // Leave hover -> now both hover and focus are clear; remaining ~3000ms + 200ms completes.
  fireEvent.mouseLeave(toast);
  expect(toast.getAttribute("data-paused")).toBeNull();
  act(() => {
    vi.advanceTimersByTime(3300);
  });
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("transfers focus on explicit keyboard Dismiss: next toast -> previous control in current layer -> active dialog safe destination", () => {
  function Demo() {
    const [showFirst, setShowFirst] = useState(true);
    const [showSecond, setShowSecond] = useState(true);
    const [modalOpen, setModalOpen] = useState(false);
    const [showModalToast, setShowModalToast] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setModalOpen(true)}>
          Main action
        </button>
        {showFirst && (
          <StatusToast
            tone="warning"
            autoDismiss={false}
            onDismiss={() => setShowFirst(false)}
          >
            First notice
          </StatusToast>
        )}
        {showSecond && (
          <StatusToast
            tone="warning"
            autoDismiss={false}
            onDismiss={() => setShowSecond(false)}
          >
            Second notice
          </StatusToast>
        )}
        {modalOpen && (
          <Modal
            title="Active modal"
            onClose={() => setModalOpen(false)}
            footer={
              <button type="button" data-dialog-autofocus>
                Safe dialog button
              </button>
            }
          >
            <button type="button" onClick={() => setShowModalToast(true)}>
              Trigger modal toast
            </button>
            {showModalToast && (
              <StatusToast
                tone="error"
                autoDismiss={false}
                onDismiss={() => setShowModalToast(false)}
              >
                Modal error
              </StatusToast>
            )}
          </Modal>
        )}
        <NotificationViewport />
      </>
    );
  }

  render(<Demo />, { wrapper: wrapperEn });
  const mainBtn = screen.getByRole("button", { name: "Main action" });
  mainBtn.focus();

  const dismissButtons = screen.getAllByRole("button", {
    name: "Dismiss notification",
  });
  expect(dismissButtons).toHaveLength(2);

  // Move focus from Main action into First notice's dismiss button and dismiss -> moves to Second notice.
  fireEvent.focus(dismissButtons[0]!, { relatedTarget: mainBtn });
  dismissButtons[0]!.focus();
  fireEvent.click(dismissButtons[0]!);
  expect(document.activeElement).toBe(dismissButtons[1]);

  // Dismiss last remaining document toast -> returns to previous usable control in current layer (Main action).
  fireEvent.click(dismissButtons[1]!);
  expect(document.activeElement).toBe(mainBtn);

  // Open modal and trigger a toast whose prior focus came from outside the modal:
  // dismissing must fall through to active dialog's safe destination, never to background Main action.
  fireEvent.click(mainBtn);
  fireEvent.click(screen.getByRole("button", { name: "Trigger modal toast" }));
  const modalToastDismiss = screen.getByRole("button", {
    name: "Dismiss notification",
  });
  fireEvent.focus(modalToastDismiss, { relatedTarget: mainBtn });
  modalToastDismiss.focus();
  fireEvent.click(modalToastDismiss);
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Safe dialog button" }),
  );
});

it("conceals NotificationViewport during checkingIdentity and blocks recovery links over dismissible={false} mandatory gates", () => {
  const linkClick = vi.fn((e: React.MouseEvent) => e.preventDefault());
  const view = render(
    <IdentityCurtainContext.Provider value={true}>
      <Modal
        title="Mandatory onboarding"
        dismissible={false}
        onClose={vi.fn()}
        footer={<button type="button">Finish</button>}
      />
      <StatusToast
        tone="warning"
        autoDismiss={false}
        action={
          <a href="/admin/approvals?request=1" onClick={linkClick}>
            Background link
          </a>
        }
      >
        Queued review
      </StatusToast>
      <NotificationViewport />
    </IdentityCurtainContext.Provider>,
    { wrapper: wrapperEn },
  );

  const viewport = document.querySelector<HTMLElement>("[data-toast-viewport]")!;
  expect(viewport.hasAttribute("data-identity-checking")).toBe(true);
  expect(viewport.hasAttribute("inert")).toBe(true);
  expect(viewport.getAttribute("aria-hidden")).toBe("true");
  expect(viewport.style.visibility).toBe("hidden");

  // Lift curtain while mandatory gate remains open.
  view.rerender(
    <IdentityCurtainContext.Provider value={false}>
      <Modal
        title="Mandatory onboarding"
        dismissible={false}
        onClose={vi.fn()}
        footer={<button type="button">Finish</button>}
      />
      <StatusToast
        tone="warning"
        autoDismiss={false}
        action={
          <a href="/admin/approvals?request=1" onClick={linkClick}>
            Background link
          </a>
        }
      >
        Queued review
      </StatusToast>
      <NotificationViewport />
    </IdentityCurtainContext.Provider>,
  );

  expect(viewport.hasAttribute("data-identity-checking")).toBe(false);
  expect(viewport.hasAttribute("inert")).toBe(false);
  expect(viewport.style.visibility).toBe("");
  expect(viewport.hasAttribute("data-mandatory-gate")).toBe(true);

  const recoveryLink = viewport.querySelector<HTMLAnchorElement>("a[href]")!;
  expect(recoveryLink.getAttribute("aria-disabled")).toBe("true");
  expect(recoveryLink.tabIndex).toBe(-1);
  fireEvent.click(recoveryLink);
  expect(linkClick).not.toHaveBeenCalled();
});

it("does not hide/reopen an already top-most popover or drop focus on a toast Dismiss button when another toast arrives", () => {
  let popoverOpen = false;
  const origMatches = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "matches",
  )?.value as ((this: Element, selector: string) => boolean) | undefined;

  const showPopover = vi.fn(function (this: HTMLElement) {
    popoverOpen = true;
    this.style.display = "block";
  });
  const hidePopover = vi.fn(function (this: HTMLElement) {
    popoverOpen = false;
    this.style.display = "none";
    // Simulate real browser behavior: hiding an open popover blurs focused descendants.
    if (
      document.activeElement instanceof HTMLElement &&
      this.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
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

  function Demo() {
    const [showSecond, setShowSecond] = useState(false);
    return (
      <>
        <Modal
          title="Open dialog"
          onClose={vi.fn()}
          footer={
            <button type="button" onClick={() => setShowSecond(true)}>
              Add second toast
            </button>
          }
        />
        <StatusToast tone="warning" autoDismiss={false}>
          First toast
        </StatusToast>
        {showSecond && (
          <StatusToast tone="info" autoDismiss={false}>
            Second toast
          </StatusToast>
        )}
        <NotificationViewport />
      </>
    );
  }

  try {
    render(<Demo />, { wrapper: wrapperEn });
    const firstDismiss = screen.getByRole("button", {
      name: "Dismiss notification",
    });
    firstDismiss.focus();
    expect(document.activeElement).toBe(firstDismiss);

    const hideCountBefore = hidePopover.mock.calls.length;
    const showCountBefore = showPopover.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "Add second toast" }));
    expect(screen.getByText("Second toast")).toBeTruthy();

    // Popover was already top-most over the open dialog and focus was inside the toast:
    // arriving a second toast must NOT hide/reopen the popover or steal focus.
    expect(hidePopover).toHaveBeenCalledTimes(hideCountBefore);
    expect(showPopover).toHaveBeenCalledTimes(showCountBefore);
    expect(document.activeElement).toBe(firstDismiss);
  } finally {
    delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover;
  }
});

it("treats distinct explicit error keys as authoritative in specificErrorIdentitiesMatch even with identical messages", () => {
  expect(
    specificErrorIdentitiesMatch(
      { key: "save-A", rawMessage: "Network error" },
      { key: "save-B", rawMessage: "Network error" },
    ),
  ).toBe(false);
  expect(
    specificErrorIdentitiesMatch(
      { key: "save-A", messages: ["Network error", "Could not reach server."] },
      { key: "save-B", messages: ["Network error", "Could not reach server."] },
    ),
  ).toBe(false);
  expect(
    specificErrorIdentitiesMatch(
      { key: "save-A", rawMessage: "Raw backend A" },
      { key: "save-a", rawMessage: "Localized backend A" },
    ),
  ).toBe(true);
  expect(
    specificErrorIdentitiesMatch(
      { rawMessage: "Network error" },
      { rawMessage: "Network error" },
    ),
  ).toBe(true);
  expect(
    specificErrorIdentitiesMatch(
      { key: "save-A", rawMessage: "Network error" },
      { rawMessage: "Network error" },
    ),
  ).toBe(true);
});
