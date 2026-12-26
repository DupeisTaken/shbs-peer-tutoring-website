// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLayoutEffect, useRef } from "react";
import {
  NOTIFICATION_REVEAL_TIMEOUT_MS,
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "./use-notification-record-reveal";

const first: NotificationRecordArrival = {
  pathname: "/admin/requests",
  hash: "#request-signup-123",
  sequence: 1,
};
const cancel = vi.fn();
const scroll = vi.fn();
function Page({
  ready = true,
  mounted = true,
  arrival = first,
}: {
  ready?: boolean;
  mounted?: boolean;
  arrival?: NotificationRecordArrival | null;
}) {
  useNotificationRecordReveal(arrival, ready, cancel);
  return (
    <main id="admin-content">
      {mounted && <article id="request-signup-123">Exact request</article>}
    </main>
  );
}
beforeEach(() => {
  cancel.mockClear();
  scroll.mockClear();
  window.history.replaceState(null, "", "/admin/requests#request-signup-123");
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
    length: 1,
  } as DOMRectList);
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scroll,
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.scrollTop = 0;
});

it("keeps the desktop shell fixed while revealing a record within its actual scrollable pane", () => {
  vi.stubGlobal("innerWidth", 1440);
  document.documentElement.scrollTop = 0;
  // Reproduce the measured browser ancestor chain: the native pane clamps at
  // 5132, then all-ancestor centering additionally moves the document by291.
  // JSDOM supplies lifecycle only; these recorded geometry/native clamps are
  // explicit fixtures, not a claim that JSDOM measures browser layout.
  const allAncestors = vi.fn(() => {
    const pane = document.getElementById("admin-content")!;
    pane.scrollTop = 5132;
    document.documentElement.scrollTop = 291;
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: allAncestors,
  });
  function DesktopPage() {
    const paneRef = useRef<HTMLElement>(null);
    const recordRef = useRef<HTMLElement>(null);
    useLayoutEffect(() => {
      const pane = paneRef.current!,
        record = recordRef.current!;
      let top = 0;
      Object.defineProperties(pane, {
        clientHeight: { configurable: true, value: 883 },
        scrollHeight: { configurable: true, value: 6015 },
        scrollTop: {
          configurable: true,
          get: () => top,
          set: (value: number) => {
            top = Math.max(0, Math.min(5132, value));
          },
        },
      });
      vi.spyOn(pane, "getBoundingClientRect").mockImplementation(
        () =>
          new DOMRect(0, 93 - document.documentElement.scrollTop, 1100, 883),
      );
      vi.spyOn(record, "getBoundingClientRect").mockImplementation(
        () =>
          new DOMRect(
            0,
            5762 - top - document.documentElement.scrollTop,
            1000,
            346,
          ),
      );
    }, []);
    useNotificationRecordReveal(first, true, cancel);
    return (
      <>
        <header>Global header</header>
        <main ref={paneRef} id="admin-content" style={{ overflowY: "auto" }}>
          <article ref={recordRef} id="request-signup-123">
            Exact request
          </article>
        </main>
      </>
    );
  }
  render(<DesktopPage />);
  const pane = screen.getByRole("main"),
    record = screen.getByText("Exact request");
  expect(document.documentElement.scrollTop).toBe(0);
  expect(pane.scrollTop).toBe(5132);
  expect(record.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    pane.getBoundingClientRect().top,
  );
  expect(record.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    pane.getBoundingClientRect().bottom,
  );
  expect(document.activeElement).toBe(record);
  expect(allAncestors).not.toHaveBeenCalled();
});

it("retains mobile document-native reveal even with an overflow-auto positive-height pane", () => {
  vi.stubGlobal("innerWidth", 390);
  function MobilePage() {
    const paneRef = useRef<HTMLElement>(null);
    useLayoutEffect(() => {
      Object.defineProperty(paneRef.current!, "clientHeight", {
        configurable: true,
        value: 883,
      });
    }, []);
    useNotificationRecordReveal(first, true, cancel);
    return (
      <main ref={paneRef} id="admin-content" style={{ overflowY: "auto" }}>
        <article id="request-signup-123">Exact request</article>
      </main>
    );
  }
  render(<MobilePage />);
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" });
  expect(screen.getByRole("main").scrollTop).toBe(0);
  expect(document.activeElement).toBe(screen.getByText("Exact request"));
});

it.each([
  { headerHeight: 200, recordHeight: 1350 },
  { headerHeight: 280, recordHeight: 1350 },
  // This record fits below the header but full-viewport centering still hides
  // its name. The guard must consider the centered position, not height alone.
  { headerHeight: 200, recordHeight: 560 },
  { headerHeight: 0, recordHeight: 1000 },
])(
  "reveals a $recordHeight px mobile record below its $headerHeight px header",
  ({ headerHeight, recordHeight }) => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 900);
    let recordTop = 1400;
    const documentScroll = vi
      .spyOn(window, "scrollBy")
      .mockImplementation((options?: ScrollToOptions | number, y?: number) => {
        recordTop -= typeof options === "number" ? (y ?? 0) : (options?.top ?? 0);
      });
    function TallMobilePage() {
      const header = useRef<HTMLElement>(null);
      const record = useRef<HTMLElement>(null);
      useLayoutEffect(() => {
        // Recorded browser geometry is explicit: JSDOM provides lifecycle and
        // focus only, while the real EN/ZH mobile flow verifies actual layout.
        vi.spyOn(header.current!, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 0, 390, headerHeight),
        );
        vi.spyOn(record.current!, "getBoundingClientRect").mockImplementation(
          () => new DOMRect(16, recordTop, 358, recordHeight),
        );
      }, []);
      useNotificationRecordReveal(first, true, cancel);
      return (
        <>
          <header ref={header} data-sticky-header>
            Workspace
          </header>
          <main id="admin-content">
            <article ref={record} id="request-signup-123">
              Exact request
            </article>
          </main>
        </>
      );
    }
    render(<TallMobilePage />);
    const record = screen.getByText("Exact request");
    expect(record.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      headerHeight + 16,
    );
    expect(record.getBoundingClientRect().top).toBeLessThan(
      window.innerHeight - 44,
    );
    expect(document.activeElement).toBe(record);
    expect(screen.getByRole("main").scrollTop).toBe(0);
    expect(documentScroll).toHaveBeenCalledOnce();
    expect(scroll).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
  },
);

it("keeps a short mobile record centered when its name clears the sticky header", () => {
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("innerHeight", 900);
  const documentScroll = vi.spyOn(window, "scrollBy").mockImplementation(vi.fn());
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return this.hasAttribute("data-sticky-header")
        ? new DOMRect(0, 0, 390, 200)
        : new DOMRect(16, 1400, 358, 240);
    },
  );
  render(
    <>
      <header data-sticky-header>Workspace</header>
      <Page />
    </>,
  );
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" });
  expect(documentScroll).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByText("Exact request"));
});

it("waits for both the authorized read and a later actual DOM mount, then yields to subsequent scrolling", async () => {
  const page = render(<Page ready={false} mounted={false} />);
  expect(scroll).not.toHaveBeenCalled();
  page.rerender(<Page mounted={false} />);
  expect(scroll).not.toHaveBeenCalled();
  // A nested authorized child can mount after the filter owner's commit.
  const target = document.createElement("article");
  target.id = "request-signup-123";
  target.textContent = "Delayed request";
  act(() => {
    screen.getByRole("main").append(target);
  });
  await waitFor(() => expect(document.activeElement).toBe(target));
  expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "center" });
  expect(target.tabIndex).toBe(-1);
  fireEvent.wheel(window);
  act(() => {
    target.textContent = "Background refresh";
  });
  expect(scroll).toHaveBeenCalledOnce();
  expect(cancel).not.toHaveBeenCalled();
});

it.each(["wheel", "pointerdown", "keydown", "touchstart"])(
  "cancels a pending read on %s rather than stealing later focus",
  (gesture) => {
    const page = render(<Page ready={false} />);
    fireEvent(window, new Event(gesture));
    page.rerender(<Page />);
    expect(scroll).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(screen.getByText("Exact request"));
  },
);

it("abandons an obsolete location and supports a new explicit same-fragment arrival", () => {
  const page = render(<Page ready={false} />);
  act(() => {
    window.history.replaceState(null, "", "/admin");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  page.rerender(<Page />);
  expect(scroll).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledOnce();
  act(() => {
    window.history.replaceState(null, "", "/admin/requests#request-signup-123");
  });
  page.rerender(<Page arrival={{ ...first, sequence: 2 }} />);
  expect(scroll).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(screen.getByText("Exact request"));
});

it("does not reveal a hidden node and stops observing on access loss", async () => {
  const rect = vi
    .spyOn(Element.prototype, "getClientRects")
    .mockReturnValue({ length: 0 } as DOMRectList);
  const page = render(<Page />);
  expect(scroll).not.toHaveBeenCalled();
  page.rerender(<Page arrival={null} />);
  rect.mockReturnValue({ length: 1 } as DOMRectList);
  act(() => {
    screen.getByText("Exact request").className = "now-visible";
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(scroll).not.toHaveBeenCalled();
});

it("uses a targeted attributeFilter and disconnects the observer after a bounded timeout if the target never appears", () => {
  vi.useFakeTimers();
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe = observe;
      disconnect = disconnect;
    },
  );
  try {
    render(<Page mounted={false} />);
    expect(observe).toHaveBeenCalledTimes(1);
    const [observedTarget, observedOptions] = observe.mock.calls[0] as [
      Node,
      MutationObserverInit,
    ];
    expect(observedTarget).toBe(document.body);
    expect(observedOptions.subtree).toBe(true);
    expect(observedOptions.childList).toBe(true);
    expect(observedOptions.attributes).toBe(true);
    expect(observedOptions.attributeFilter).toEqual(
      ["id", "hidden", "class", "style", "aria-hidden", "open"],
    );
    expect(disconnect).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(NOTIFICATION_REVEAL_TIMEOUT_MS);
    });
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(first);
  } finally {
    vi.useRealTimers();
  }
});

it("waits while an unrelated modal <dialog open> owns interaction, then reveals and applies a blur-cleared highlight once closed", async () => {
  const dialog = document.createElement("dialog");
  dialog.setAttribute("open", "");
  document.body.append(dialog);
  try {
    render(<Page />);
    const record = screen.getByText("Exact request");
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(record);

    act(() => {
      dialog.removeAttribute("open");
    });

    await waitFor(() => expect(document.activeElement).toBe(record));
    expect(scroll).toHaveBeenCalledOnce();
    expect(record.getAttribute("data-notification-revealed")).toBe("true");
    expect(record.classList.contains("ring-2")).toBe(true);

    fireEvent.blur(record);
    expect(record.getAttribute("data-notification-revealed")).toBeNull();
    expect(record.classList.contains("ring-2")).toBe(false);
  } finally {
    dialog.remove();
  }
});

it("does not reveal or complete arrival for an inert target", () => {
  function InertPage() {
    useNotificationRecordReveal(first, true, cancel);
    return (
      <main id="admin-content" inert>
        <article id="request-signup-123">Inert request</article>
      </main>
    );
  }
  render(<InertPage />);
  expect(scroll).not.toHaveBeenCalled();
  expect(document.activeElement).not.toBe(screen.getByText("Inert request"));
});
