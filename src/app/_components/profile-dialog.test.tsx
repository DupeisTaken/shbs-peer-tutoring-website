// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { createPortal } from "react-dom";
import { NextIntlClientProvider } from "next-intl";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { DialogHeaderProgress, ProfileDialog } from "./profile-dialog";
import { useDialogPending } from "./ui/modal";
import { SummaryTable, TableActions, TableDetails } from "./ui/summary-table";

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
      this.querySelector<HTMLElement>("button")?.focus();
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});

it.each(["default", "wide"] as const)(
  "contains sticky table actions below the %s reader header and preserves nested focus",
  async (size) => {
    const locale = size === "wide" ? "zh" : "en";
    const messages = locale === "zh" ? zh : en;
    function Example() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open room order</button>
          {open && (
            <ProfileDialog
              title="Room Display Order"
              size={size}
              onClose={() => setOpen(false)}
            >
              <SummaryTable label="Rooms">
                <tbody>
                  {Array.from({ length: 16 }, (_, index) => (
                    <tr key={index}>
                      <td>A{index + 101}</td>
                      <TableActions>
                        <TableDetails title={`Room ${index + 101}`}>
                          <p>Recorded room details</p>
                        </TableDetails>
                      </TableActions>
                    </tr>
                  ))}
                </tbody>
              </SummaryTable>
            </ProfileDialog>
          )}
        </>
      );
    }
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <Example />
      </NextIntlClientProvider>,
    );
    const opener = screen.getByRole("button", { name: "Open room order" });
    opener.focus();
    fireEvent.click(opener);
    const reader = screen.getByRole("dialog", { name: "Room Display Order" });
    const close = within(reader).getByRole("button", {
      name: messages.accountProfile.close,
    });
    const header = close.parentElement!;
    const body = within(reader)
      .getByRole("table", { name: "Rooms" })
      .closest(".relative")!;
    expect(header.parentElement).toBe(body.parentElement);
    expect(body.contains(header)).toBe(false);
    expect(body.querySelectorAll(".table-actions")).toHaveLength(16);
    expect(body.className).toContain(size === "wide" ? "p-4 sm:p-6" : "p-5");

    // Compile the shipped utilities rather than simulating their CSS. This checks
    // the containment contract; actual overlap and hit-testing require browser QA.
    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const stylesheet = document.createElement("style");
    stylesheet.textContent = compiler.build([
      ...header.classList,
      ...body.classList,
    ]);
    document.head.append(stylesheet);
    try {
      expect(getComputedStyle(header).position).toBe("sticky");
      expect(getComputedStyle(header).zIndex).toBe("10");
      expect(getComputedStyle(body).position).toBe("relative");
      expect(getComputedStyle(body).zIndex).toBe("0");
    } finally {
      stylesheet.remove();
    }
    const detailOpener = within(reader).getByRole("button", {
      name: `${messages.tablePatterns.details}: Room 116`,
    });
    detailOpener.focus();
    fireEvent.click(detailOpener);
    const nested = screen.getByRole("dialog", { name: "Room 116" });
    fireEvent(nested, new Event("cancel", { bubbles: true, cancelable: true }));
    expect(screen.queryByRole("dialog", { name: "Room 116" })).toBeNull();
    expect(document.activeElement).toBe(detailOpener);
    expect(reader.isConnected).toBe(true);
    close.focus();
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  },
);

it("keeps a long translated title accessible and its Close control operable", () => {
  const onClose = vi.fn();
  const title =
    "用户详情 · Alexandria Montgomery-Wellington — retained participant records";
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title={title} onClose={onClose}>
        <p>Details</p>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  const dialog = screen.getByRole("dialog", { name: title });
  fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it.each(["close control", "Escape cancellation"])(
  "returns focus to its table trigger after %s",
  (method) => {
    function Example() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button className="table-action-link" onClick={() => setOpen(true)}>
            View account details
          </button>
          {open && (
            <ProfileDialog
              title="Account details"
              onClose={() => setOpen(false)}
            >
              <p>Recorded contact information</p>
            </ProfileDialog>
          )}
        </>
      );
    }
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Example />
      </NextIntlClientProvider>,
    );
    const trigger = screen.getByRole("button", {
      name: "View account details",
    });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole<HTMLDialogElement>("dialog", {
      name: "Account details",
    });
    const close = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    if (method === "close control") {
      fireEvent.click(close);
    } else {
      const cancellation = new Event("cancel", {
        bubbles: true,
        cancelable: true,
      });
      fireEvent(dialog, cancellation);
      expect(cancellation.defaultPrevented).toBe(true);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  },
);

it("leaves nested portalled dialog keyboard and cancel events to the nested dialog", () => {
  const onClose = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Account details" onClose={onClose}>
        <button>Retry loading</button>
        {createPortal(
          <dialog open aria-label="Nested confirmation">
            <button>Nested action</button>
          </dialog>,
          document.body,
        )}
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  const close = screen.getByRole("button", { name: "Close" });
  const nestedAction = screen.getByRole("button", { name: "Nested action" });
  // A child owns its events even while focus is transiently on a parent boundary.
  // Without the portal guard the parent's Shift+Tab trap consumes this event.
  close.focus();
  expect(fireEvent.keyDown(nestedAction, { key: "Tab", shiftKey: true })).toBe(
    true,
  );
  expect(document.activeElement).toBe(close);
  const cancellation = new Event("cancel", { bubbles: true, cancelable: true });
  fireEvent(
    screen.getByRole("dialog", { name: "Nested confirmation" }),
    cancellation,
  );
  expect(cancellation.defaultPrevented).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
});

it("does not refocus a trigger removed with its enclosing view", () => {
  function Example() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>View details</button>
        {open && (
          <ProfileDialog title="Account details" onClose={() => setOpen(false)}>
            <p>Recorded contact information</p>
          </ProfileDialog>
        )}
      </>
    );
  }
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Example />
    </NextIntlClientProvider>,
  );
  const trigger = screen.getByRole("button", { name: "View details" });
  trigger.focus();
  fireEvent.click(trigger);
  const focus = vi.spyOn(trigger, "focus");
  view.unmount();
  expect(focus).not.toHaveBeenCalled();
});
afterEach(cleanup);

// Nested writes must register with both dialogs independently of editor composition.
it("a nested owned write guards both dialogs against repeated Escape and releases them after settlement", () => {
  const parentClose = vi.fn();
  const childClose = vi.fn();
  const content = (pending: boolean) => (
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Parent editor" onClose={parentClose}>
        <ProfileDialog
          title="Nested review"
          pending={pending}
          onClose={childClose}
        >
          <p>Confirm</p>
        </ProfileDialog>
      </ProfileDialog>
    </NextIntlClientProvider>
  );
  const view = render(content(true));
  for (const dialog of screen.getAllByRole("dialog")) {
    expect(dialog.getAttribute("closedby")).toBe("none");
    for (let attempt = 0; attempt < 3; attempt++)
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Close" })
        .disabled,
    ).toBe(true);
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
  }
  expect(parentClose).not.toHaveBeenCalled();
  expect(childClose).not.toHaveBeenCalled();
  view.rerender(content(false));
  for (const dialog of screen.getAllByRole("dialog")) {
    expect(dialog.getAttribute("closedby")).toBe("closerequest");
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Close" })
        .disabled,
    ).toBe(false);
  }
});

it("keeps Tab and Shift+Tab on the sole close control in an empty detail dialog", () => {
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Details" onClose={vi.fn()}>
        <p>No recorded subjects</p>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  const close = screen.getByRole("button", { name: "Close" });
  close.focus();
  expect(fireEvent.keyDown(close, { key: "Tab" })).toBe(false);
  expect(document.activeElement).toBe(close);
  expect(fireEvent.keyDown(close, { key: "Tab", shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(close);
});

it("wraps first/last enabled controls without interfering with intermediate typing", () => {
  const onClose = vi.fn();
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Details" onClose={onClose} size="wide">
        <button disabled>Unavailable</button>
        <button>Retry</button>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  const close = screen.getByRole("button", { name: "Close" });
  const retry = screen.getByRole("button", { name: "Retry" });
  retry.focus();
  fireEvent.keyDown(retry, { key: "Tab" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(retry);
  expect(fireEvent.keyDown(retry, { key: "x" })).toBe(true);
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { bubbles: true, cancelable: true }),
  );
  expect(onClose).toHaveBeenCalledOnce();
});

it("blocks Escape, Close and tabbing out while a creation write is pending", () => {
  const onClose = vi.fn();
  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Add Tutor" onClose={onClose} pending>
        <fieldset disabled>
          <input aria-label="Name" />
          <button>Save</button>
        </fieldset>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(fireEvent.keyDown(dialog, { key: "Tab" })).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Add Tutor" onClose={onClose}>
        <button>Save</button>
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("aggregates independently owned writes and releases sibling controls when each finishes", () => {
  function IndependentForm({
    pending,
    label,
  }: {
    pending: boolean;
    label: string;
  }) {
    const busy = useDialogPending(pending);
    return (
      <fieldset disabled={busy}>
        <input aria-label={label} />
      </fieldset>
    );
  }
  const onClose = vi.fn();
  const content = (academic: boolean, username: boolean) => (
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Edit account" onClose={onClose} size="wide">
        <IndependentForm pending={academic} label="Academic correction" />
        <IndependentForm pending={username} label="Username" />
      </ProfileDialog>
    </NextIntlClientProvider>
  );
  const view = render(content(true, true));
  const close = screen.getByRole<HTMLButtonElement>("button", {
    name: "Close",
  });
  expect(close.disabled).toBe(true);
  expect(screen.getByLabelText("Username").matches(":disabled")).toBe(true);
  view.rerender(content(false, true));
  expect(close.disabled).toBe(true);
  expect(
    screen.getByLabelText("Academic correction").matches(":disabled"),
  ).toBe(true);
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { bubbles: true, cancelable: true }),
  );
  expect(onClose).not.toHaveBeenCalled();
  view.rerender(content(false, false));
  expect(close.disabled).toBe(false);
  expect(screen.getByLabelText("Username").matches(":disabled")).toBe(false);
  expect(screen.getByRole("dialog").className).toContain("max-w-4xl");
  expect(close.parentElement?.className).toContain("sticky");
});

it("cancels only a real nested review and returns to its exact initiating control", () => {
  function Example() {
    const [nested, setNested] = useState(false);
    return (
      <ProfileDialog title="Parent editor" onClose={vi.fn()}>
        <input aria-label="Unsaved profile" defaultValue="Keep draft" />
        <button onClick={() => setNested(true)}>Review departure</button>
        {nested && (
          <ProfileDialog
            title="Departure review"
            onClose={() => setNested(false)}
          >
            <p>Review only</p>
          </ProfileDialog>
        )}
      </ProfileDialog>
    );
  }
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Example />
    </NextIntlClientProvider>,
  );
  const opener = screen.getByRole("button", { name: "Review departure" });
  opener.focus();
  fireEvent.click(opener);
  fireEvent(
    screen.getByRole("dialog", { name: "Departure review" }),
    new Event("cancel", { bubbles: true, cancelable: true }),
  );
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(
    "Keep draft",
  );
  expect(document.activeElement).toBe(opener);
});

it("a nested owned write guards the child and parent without latching after settlement", () => {
  const parentClose = vi.fn();
  const childClose = vi.fn();
  const content = (pending: boolean) => (
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Parent editor" onClose={parentClose}>
        <ProfileDialog
          title="Nested review"
          pending={pending}
          onClose={childClose}
        >
          <p>Confirm</p>
        </ProfileDialog>
      </ProfileDialog>
    </NextIntlClientProvider>
  );
  const view = render(content(true));
  for (const dialog of screen.getAllByRole("dialog")) {
    expect(dialog.getAttribute("closedby")).toBe("none");
    for (let attempt = 0; attempt < 3; attempt++)
      expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Close" })
        .disabled,
    ).toBe(true);
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
  }
  expect(parentClose).not.toHaveBeenCalled();
  expect(childClose).not.toHaveBeenCalled();
  view.rerender(content(false));
  for (const dialog of screen.getAllByRole("dialog")) {
    expect(dialog.getAttribute("closedby")).toBe("closerequest");
    expect(
      within(dialog).getByRole<HTMLButtonElement>("button", { name: "Close" })
        .disabled,
    ).toBe(false);
  }
});

it("keeps focus inside the parent when a completed review leaves its opener disabled", () => {
  function Example() {
    const [nested, setNested] = useState(false);
    const [completed, setCompleted] = useState(false);
    return (
      <ProfileDialog title="Parent editor" onClose={vi.fn()}>
        <button disabled={completed} onClick={() => setNested(true)}>
          Review draft
        </button>
        {nested && (
          <ProfileDialog title="Child review" onClose={() => setNested(false)}>
            <button
              onClick={() => {
                setCompleted(true);
                setNested(false);
              }}
            >
              Complete example
            </button>
          </ProfileDialog>
        )}
      </ProfileDialog>
    );
  }
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <Example />
    </NextIntlClientProvider>,
  );
  const opener = screen.getByRole("button", { name: "Review draft" });
  opener.focus();
  fireEvent.click(opener);
  fireEvent.click(screen.getByRole("button", { name: "Complete example" }));
  expect(document.activeElement).toBe(
    screen.getByRole("dialog", { name: "Parent editor" }),
  );
});

it("shows a resting overflow cue in DialogHeaderProgress and ScrollCueContainer when tall, hides when short, and tracks scrolling to 100%", async () => {
  vi.useFakeTimers();
  try {
    let resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
        constructor(cb: () => void) {
          resizeCallbacks.push(cb);
        }
      },
    );

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ProfileDialog title="Long Profile Editor" onClose={vi.fn()}>
          <div style={{ height: 1200 }}>Long profile body</div>
        </ProfileDialog>
      </NextIntlClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const dialog = screen.getByRole("dialog", { name: "Long Profile Editor" });
    const scroller = dialog.querySelector<HTMLElement>(
      "[data-scroll-viewport]",
    )!;
    const track = dialog.querySelector<HTMLElement>(
      "[data-dialog-scroll-progress]",
    )!;
    const bar = dialog.querySelector<HTMLElement>("[data-dialog-scroll-bar]")!;
    const bottomFade = dialog.querySelector<HTMLElement>(
      '[data-scroll-fade="bottom"]',
    )!;
    const rail = dialog.querySelector<HTMLElement>("[data-scroll-rail]")!;

    // 1. Short dialog (no overflow): header progress, bottom fade, and rail stay hidden.
    let scrollHeight = 400;
    Object.defineProperties(scroller, {
      scrollHeight: { get: () => scrollHeight, configurable: true },
      clientHeight: { value: 400, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("false");
    expect(track.style.opacity).toBe("0");
    expect(bar.style.transform).toBe("scaleX(0)");
    expect(bottomFade.className).toContain("opacity-0");
    expect(rail.dataset.overflow).toBe("false");

    // 2. Overflowing dialog at rest (scrollTop = 0): DialogHeaderProgress shows proportional resting cue immediately.
    scrollHeight = 1200;
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("true");
    expect(track.style.opacity).toBe("1");
    expect(track.dataset.progress).toBe("33");
    expect(bar.style.transform).toBe("scaleX(0.3333)");
    expect(bottomFade.className).toContain("opacity-100");
    expect(rail.dataset.overflow).toBe("true");

    // 3. Mid-scroll advances reading depth smoothly.
    scroller.scrollTop = 400;
    fireEvent.scroll(scroller);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.progress).toBe("67");
    expect(bar.style.transform).toBe("scaleX(0.6667)");
    expect(bottomFade.className).toContain("opacity-100");

    // 4. Bottom of dialog reaches 100% and dismisses bottom fade.
    scroller.scrollTop = 800;
    fireEvent.scroll(scroller);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.progress).toBe("100");
    expect(bar.style.transform).toBe("scaleX(1.0000)");
    expect(bottomFade.className).toContain("opacity-0");

    // Guard against Tailwind v4 `scale-x-0` (which emits individual `scale: 0%`
    // and would multiplicatively zero out imperative `bar.style.transform`).
    expect(bar.className).not.toMatch(/\bscale-x-0\b/);
    const compiler = await getCachedTailwindCompiler("@tailwind utilities;");
    const compiledBarCss = compiler.build([...bar.classList]);
    expect(compiledBarCss).not.toMatch(/\bscale\s*:\s*[^;]*0%/);

    // 5. Contracting back to non-overflowing hides the hairline again.
    scrollHeight = 400;
    scroller.scrollTop = 0;
    act(() => {
      resizeCallbacks.forEach((cb) => cb());
      vi.advanceTimersByTime(20);
    });
    expect(track.dataset.overflow).toBe("false");
    expect(track.style.opacity).toBe("0");
    expect(bar.style.transform).toBe("scaleX(0)");
    resizeCallbacks = [];
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("works standalone inside a dialog, clamps extreme ratios/0px clientHeight, and cancels pending rAF on open/unmount", async () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });

  try {
    const { container, unmount } = render(
      <dialog>
        <div className="relative">
          <DialogHeaderProgress />
        </div>
      </dialog>,
    );
    const dialog = container.querySelector("dialog")!;
    const track = container.querySelector<HTMLElement>(
      "[data-dialog-scroll-progress]",
    )!;
    const bar = container.querySelector<HTMLElement>("[data-dialog-scroll-bar]")!;

    let scrollHeight = 10000;
    let clientHeight = 0;
    Object.defineProperties(dialog, {
      scrollHeight: { get: () => scrollHeight, configurable: true },
      clientHeight: { get: () => clientHeight, configurable: true },
      scrollTop: { value: 0, writable: true, configurable: true },
    });

    // 0px clientHeight stays hidden even when scrollHeight > 2.
    fireEvent(window, new Event("resize"));
    expect(frames.size).toBe(1);
    act(() => {
      for (const cb of [...frames.values()]) cb(0);
      frames.clear();
    });
    expect(track.dataset.overflow).toBe("false");
    expect(track.style.opacity).toBe("0");

    // Ultra-long dialog clamps resting ratio to MIN_RESTING_RATIO (0.08).
    clientHeight = 400;
    fireEvent(window, new Event("resize"));
    expect(frames.size).toBe(1);
    // dialogOpenObserver cancels any queued frame and syncs synchronously.
    await act(async () => {
      dialog.setAttribute("open", "");
      await Promise.resolve();
    });
    expect(frames.size).toBe(0);
    expect(track.dataset.overflow).toBe("true");
    expect(bar.style.transform).toBe("scaleX(0.0800)");

    // Barely-overflowing dialog clamps unfinished ratio to MAX_UNFINISHED_RATIO (0.96).
    scrollHeight = 406;
    fireEvent(window, new Event("resize"));
    act(() => {
      for (const cb of [...frames.values()]) cb(0);
      frames.clear();
    });
    expect(bar.style.transform).toBe("scaleX(0.9600)");

    // Unmounting cancels any pending rAF cleanly.
    fireEvent(window, new Event("resize"));
    expect(frames.size).toBe(1);
    unmount();
    expect(frames.size).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("routes visible Close button and Escape through the same confirmDirtyClose / onRequestClose path while keeping retained-draft Close immediate", () => {
  const onClose = vi.fn();
  const onRequestClose = vi.fn();

  const view = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog
        title="Unsaved profile editor"
        onClose={onClose}
        onRequestClose={onRequestClose}
        confirmDirtyClose={{ dirty: true }}
      >
        <input aria-label="Note" defaultValue="Edited" />
      </ProfileDialog>
    </NextIntlClientProvider>,
  );

  // Clicking visible Close button opens the same single discard confirmation as Escape.
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onRequestClose).not.toHaveBeenCalled();
  expect(
    screen.getByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();

  // Escape also triggers the exact same confirmation.
  const editorDialog = screen.getByRole("dialog", {
    name: "Unsaved profile editor",
  });
  fireEvent(editorDialog, new Event("cancel", { cancelable: true }));
  expect(
    screen.getByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(onRequestClose).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();

  // Omitting confirmDirtyClose keeps retained-draft Close immediate.
  onClose.mockClear();
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProfileDialog title="Retained editor" onClose={onClose}>
        <input aria-label="Note" defaultValue="Retained" />
      </ProfileDialog>
    </NextIntlClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(
    screen.queryByRole("dialog", { name: "Discard Unsaved Changes?" }),
  ).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
});
