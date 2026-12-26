/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StrictMode, Suspense, use, useEffect, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createQueryClient } from "~/trpc/query-client";
import {
  SessionViewProvider,
  useSessionViewState,
  useSessionPageScroll,
  useSessionAccessDenied,
} from "./session-view-state";
import {
  viewEnum,
  viewFields,
  viewPage,
  viewStateKey,
  writeViewState,
  viewSearch,
  readViewState,
} from "~/lib/session-view-state";

const parse = viewEnum(["current", "history"]);
function Probe({
  scope = "period-1",
  enabled = true,
}: {
  scope?: string;
  enabled?: boolean;
}) {
  const [tab, setTab] = useSessionViewState({
    id: "roster-v1",
    scope,
    enabled,
    initialState: "current",
    parse,
  });
  return (
    <>
      <p>{tab}</p>
      <button onClick={() => setTab("history")}>History</button>
      <input aria-label="Private draft" defaultValue="" />
    </>
  );
}
function view(
  identity = "head",
  scope = "period-1",
  enabled = true,
  verified = true,
) {
  return (
    <SessionViewProvider
      identity={identity}
      pathname="/admin/tutees"
      verified={verified}
    >
      <Probe scope={scope} enabled={enabled} />
    </SessionViewProvider>
  );
}
beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  cleanup();
  // A failed expectation must not leave another #admin-content owner for the next case.
  document
    .querySelectorAll("[data-scroll-fixture]")
    .forEach((pane) => pane.remove());
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function EarlyChoice({
  scope,
  enabled,
  ready,
  historyAllowed,
}: {
  scope: string;
  enabled: boolean;
  ready: boolean;
  historyAllowed: boolean;
}) {
  const [state, setState] = useSessionViewState({
    id: "early-choice-v1",
    scope,
    enabled,
    restoreReady: ready,
    initialState: { tab: "current", page: 0 },
    parse: viewFields({
      tab: viewEnum(historyAllowed ? ["current", "history"] : ["current"]),
      page: viewPage,
    }),
  });
  return (
    <>
      <p data-testid="early-state">{JSON.stringify(state)}</p>
      <button
        onClick={() =>
          setState((previous) => ({ tab: "history", page: previous.page + 1 }))
        }
      >
        Choose history
      </button>
      <button
        onClick={() =>
          setState((previous) => ({ ...previous, page: previous.page + 1 }))
        }
      >
        Next page
      </button>
    </>
  );
}
function earlyView({
  identity = "head",
  pathname = "/admin/tutees",
  scope = "period-1",
  verified = false,
  enabled = true,
  ready = true,
  historyAllowed = true,
} = {}) {
  return (
    <SessionViewProvider
      identity={identity}
      pathname={pathname}
      verified={verified}
    >
      <EarlyChoice
        scope={scope}
        enabled={enabled}
        ready={ready}
        historyAllowed={historyAllowed}
      />
    </SessionViewProvider>
  );
}
const earlyState = () =>
  JSON.parse(screen.getByTestId("early-state").textContent ?? "null") as {
    tab: string;
    page: number;
  };

it("keeps an explicit functional choice made before verification ahead of an older saved view", () => {
  const key = viewStateKey(
    "head",
    "/admin/tutees",
    "early-choice-v1",
    "period-1",
  );
  writeViewState(sessionStorage, key, { tab: "current", page: 6 });
  const view = render(earlyView());
  fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(earlyState()).toEqual({ tab: "history", page: 2 });
  expect(readViewState(sessionStorage, key)).toEqual({
    tab: "current",
    page: 6,
  });
  view.rerender(earlyView({ verified: true }));
  expect(earlyState()).toEqual({ tab: "history", page: 2 });
  expect(readViewState(sessionStorage, key)).toEqual({
    tab: "history",
    page: 2,
  });
});

it.each([
  { identity: "another-account" },
  { pathname: "/admin/tutors" },
  { scope: "period-2" },
])(
  "drops early choice provenance across $identity$pathname$scope and on return",
  (change) => {
    const view = render(earlyView());
    fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
    view.rerender(earlyView(change));
    expect(earlyState()).toEqual({ tab: "current", page: 0 });
    view.rerender(earlyView());
    view.rerender(earlyView({ verified: true }));
    expect(earlyState()).toEqual({ tab: "current", page: 0 });
  },
);

it("clears an unverified explicit choice on denial/module disable and never revives it on recovery", () => {
  const key = viewStateKey(
    "head",
    "/admin/tutees",
    "early-choice-v1",
    "period-1",
  );
  writeViewState(sessionStorage, key, { tab: "history", page: 6 });
  const view = render(earlyView());
  fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
  view.rerender(earlyView({ enabled: false }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
  expect(sessionStorage.getItem(key)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
  view.rerender(earlyView({ enabled: true, verified: true }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
});

it.each([true, false])(
  "revalidates early provenance after catalog loading (history allowed: %s)",
  (historyAllowed) => {
    const key = viewStateKey(
      "head",
      "/admin/tutees",
      "early-choice-v1",
      "period-1",
    );
    const view = render(earlyView());
    fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
    view.rerender(
      earlyView({ ready: false, verified: true, historyAllowed: false }),
    );
    expect(earlyState()).toEqual({ tab: "current", page: 0 });
    expect(sessionStorage.getItem(key)).toBeNull();
    view.rerender(earlyView({ ready: true, verified: true, historyAllowed }));
    expect(earlyState()).toEqual(
      historyAllowed
        ? { tab: "history", page: 1 }
        : { tab: "current", page: 0 },
    );
    view.rerender(
      earlyView({ ready: true, verified: true, historyAllowed: true }),
    );
    expect(earlyState()).toEqual(
      historyAllowed
        ? { tab: "history", page: 1 }
        : { tab: "current", page: 0 },
    );
  },
);

it("normalizes a feature field allowlist in storage instead of reviving removed choices later", () => {
  const key = viewStateKey("head", "/admin/tutees", "fields-v1", "");
  writeViewState(window.sessionStorage, key, {
    tab: "current",
    page: 2,
    unknownPrivateDraft: "private",
  });
  function Fields() {
    const [state] = useSessionViewState({
      id: "fields-v1",
      initialState: { tab: "current", page: 0 },
      parse: viewFields({ tab: parse, page: viewPage }),
    });
    return (
      <p>
        {state.tab}:{state.page}
      </p>
    );
  }
  render(
    <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
      <Fields />
    </SessionViewProvider>,
  );
  expect(screen.getByText("current:2")).toBeTruthy();
  expect(JSON.parse(window.sessionStorage.getItem(key)!)).toEqual({
    tab: "current",
    page: 2,
  });
});

function LiveSearch({
  scope,
  enabled,
  rooms,
}: {
  scope: string;
  enabled: boolean;
  rooms: readonly string[];
}) {
  const [state, setState] = useSessionViewState({
    id: "live-text-v1",
    scope,
    enabled,
    initialState: { search: "", tab: "current", room: "room-a" },
    parse: viewFields({
      search: viewSearch,
      tab: viewEnum(["current", "history"]),
      room: (value) =>
        typeof value === "string"
          ? rooms.includes(value)
            ? value
            : ""
          : undefined,
    }),
  });
  return (
    <>
      <input
        aria-label="Live search"
        value={state.search}
        onChange={(event) => {
          const search = event.target.value;
          setState((current) => ({ ...current, search }));
        }}
      />
      <button
        onClick={() => setState((current) => ({ ...current, tab: "history" }))}
      >
        Other filter
      </button>
      <p data-testid="live-text-state">{JSON.stringify(state)}</p>
    </>
  );
}
function liveSearchView(
  scope = "current",
  enabled = true,
  rooms = ["room-a"],
  identity = "head",
) {
  return (
    <SessionViewProvider identity={identity} pathname="/admin/tutees" verified>
      <LiveSearch scope={scope} enabled={enabled} rooms={rooms} />
    </SessionViewProvider>
  );
}
it("keeps valid long live text through functional updates and catalog normalization without reviving saved short text", () => {
  const key = viewStateKey("head", "/admin/tutees", "live-text-v1", "current");
  const long = "x".repeat(200);
  const rendered = render(liveSearchView());
  fireEvent.change(screen.getByLabelText("Live search"), {
    target: { value: "old short" },
  });
  expect(readViewState(window.sessionStorage, key)).toMatchObject({
    search: "old short",
  });
  fireEvent.change(screen.getByLabelText("Live search"), {
    target: { value: long },
  });
  fireEvent.click(screen.getByRole("button", { name: "Other filter" }));
  rendered.rerender(liveSearchView("current", true, []));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(long);
  expect(JSON.parse(screen.getByTestId("live-text-state").textContent)).toEqual(
    { search: long, tab: "history", room: "" },
  );
  expect(sessionStorage.getItem(key)).toBeNull();
  rendered.unmount();
  render(liveSearchView());
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  fireEvent.change(screen.getByLabelText("Live search"), {
    target: { value: long },
  });
  fireEvent.change(screen.getByLabelText("Live search"), {
    target: { value: "new short" },
  });
  cleanup();
  render(liveSearchView());
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("new short");
});
it("drops oversized live memory on scope, denial and identity boundaries", () => {
  const rendered = render(liveSearchView());
  const long = "x".repeat(5000);
  const type = () =>
    fireEvent.change(screen.getByLabelText("Live search"), {
      target: { value: long },
    });
  type();
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(long);
  rendered.rerender(liveSearchView("other-period"));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  type();
  rendered.rerender(liveSearchView("other-period", false));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  rendered.rerender(liveSearchView("other-period", true));
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  type();
  rendered.rerender(
    liveSearchView("other-period", true, ["room-a"], "student"),
  );
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  expect(Object.keys(sessionStorage)).toHaveLength(0);
});

it("holds an authoritative query denial through transport failures until a fresh successful read", () => {
  function Denial({
    code,
    success = false,
  }: {
    code?: string;
    success?: boolean;
  }) {
    const denied = useSessionAccessDenied({
      error: code ? { data: { code } } : null,
      isSuccess: success,
      isFetching: false,
    });
    return <p>{denied ? "denied" : "authorized"}</p>;
  }
  const panel = render(<Denial success />);
  panel.rerender(<Denial code="FORBIDDEN" />);
  expect(screen.getByText("denied")).toBeTruthy();
  panel.rerender(<Denial code="INTERNAL_SERVER_ERROR" />);
  expect(screen.getByText("denied")).toBeTruthy();
  panel.rerender(<Denial success />);
  expect(screen.getByText("authorized")).toBeTruthy();
});

it("restores an explicit tab across remounts without saving a private form draft", () => {
  const first = render(view());
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Private unsaved text" },
  });
  first.unmount();
  render(view());
  expect(screen.getByText("history")).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("");
  expect(JSON.stringify(window.sessionStorage)).not.toContain(
    "Private unsaved text",
  );
});
it("partitions identity, role and query/period context and clears denied selection", () => {
  const first = render(view());
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  first.rerender(view("head", "period-2"));
  expect(screen.getByText("current")).toBeTruthy();
  first.rerender(view("head", "period-1"));
  expect(screen.getByText("history")).toBeTruthy();
  first.rerender(view("head", "period-1", false));
  expect(screen.getByText("current")).toBeTruthy();
  first.rerender(view("head", "period-1"));
  expect(screen.getByText("current")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  first.rerender(view("head-as-coordinator"));
  expect(screen.getByText("current")).toBeTruthy();
});
it("waits for identity verification and rejects removed choices", () => {
  const key = viewStateKey("head", "/admin/tutees", "roster-v1", "period-1");
  writeViewState(window.sessionStorage, key, "history");
  const first = render(view("head", "period-1", true, false));
  expect(screen.getByText("current")).toBeTruthy();
  first.rerender(view());
  expect(screen.getByText("history")).toBeTruthy();
  first.unmount();
  writeViewState(window.sessionStorage, key, "removed-tab");
  render(view());
  expect(screen.getByText("current")).toBeTruthy();
});

it("drops a formerly allowed selection immediately when its current choices change", () => {
  function Dynamic({ historyAllowed }: { historyAllowed: boolean }) {
    const [tab, setTab] = useSessionViewState({
      id: "dynamic",
      initialState: "current",
      parse: viewEnum(historyAllowed ? ["current", "history"] : ["current"]),
    });
    return (
      <>
        <p>{tab}</p>
        <button onClick={() => setTab("history")}>History</button>
      </>
    );
  }
  const wrap = (allowed: boolean) => (
    <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
      <Dynamic historyAllowed={allowed} />
    </SessionViewProvider>
  );
  const rendered = render(wrap(true));
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  rendered.rerender(wrap(false));
  expect(screen.getByText("current")).toBeTruthy();
  expect(
    window.sessionStorage.getItem(
      viewStateKey("head", "/admin/tutees", "dynamic", ""),
    ),
  ).toBeNull();
});

it("preserves stored room IDs while dynamic options load, then validates the current catalog", () => {
  function Rooms({ ready, ids }: { ready: boolean; ids: string[] }) {
    const [selected] = useSessionViewState({
      id: "room-selection-v1",
      initialState: [] as string[],
      restoreReady: ready,
      parse: (value) =>
        Array.isArray(value) &&
        value.every((id) => typeof id === "string" && ids.includes(id))
          ? value
          : undefined,
    });
    return <p>{selected.join(",") || "all rooms"}</p>;
  }
  const key = viewStateKey("head", "/admin/tutees", "room-selection-v1", "");
  writeViewState(window.sessionStorage, key, ["A101"]);
  const view = (ready: boolean, ids: string[]) => (
    <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
      <Rooms ready={ready} ids={ids} />
    </SessionViewProvider>
  );
  const rendered = render(view(false, []));
  expect(screen.getByText("all rooms")).toBeTruthy();
  expect(window.sessionStorage.getItem(key)).toBe('["A101"]');
  rendered.rerender(view(true, ["A101", "A102"]));
  expect(screen.getByText("A101")).toBeTruthy();
  rendered.rerender(view(true, ["A102"]));
  expect(screen.getByText("all rooms")).toBeTruthy();
  expect(window.sessionStorage.getItem(key)).toBeNull();
});

function ScrollProbe({
  id = "page-v1",
  ready = true,
  enabled = true,
  scope = "current",
}: {
  id?: string;
  ready?: boolean;
  enabled?: boolean;
  scope?: string;
}) {
  useSessionPageScroll({ id, scope, ready, enabled });
  return null;
}
function scrollView(
  ready = true,
  enabled = true,
  scope = "current",
  pathname = "/admin/tutees",
  id = "page-v1",
  verified = true,
) {
  return (
    <SessionViewProvider
      identity="head"
      pathname={pathname}
      verified={verified}
    >
      <ScrollProbe id={id} ready={ready} enabled={enabled} scope={scope} />
    </SessionViewProvider>
  );
}
function scrollFixture(width = 1440, contentHeight = 2200) {
  // Browser URL and provider pathname agree until a test explicitly navigates.
  window.history.replaceState(null, "", "/admin/tutees");
  vi.useFakeTimers();
  const scheduledTimers = vi.spyOn(globalThis, "setTimeout");
  const cancelledTimers = vi.spyOn(globalThis, "clearTimeout");
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(window, "innerHeight", {
    configurable: true,
    value: 600,
  });
  Object.defineProperty(document, "scrollingElement", {
    configurable: true,
    value: document.documentElement,
  });
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    get: () => contentHeight,
  });
  document.documentElement.scrollTop = 0;
  const pane = document.createElement("main");
  pane.id = "admin-content";
  pane.dataset.scrollFixture = "true";
  const content = document.createElement("section");
  pane.append(content);
  document.body.append(pane);
  let height = contentHeight;
  Object.defineProperty(pane, "clientHeight", {
    configurable: true,
    value: 500,
  });
  Object.defineProperty(pane, "scrollHeight", {
    configurable: true,
    get: () => height,
  });
  const frames = new Map<number, FrameRequestCallback>();
  let next = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = next++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const callbacks: (() => void)[] = [];
  const observed: Element[] = [];
  let disconnected = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe(element: Element) {
        observed.push(element);
      }
      disconnect() {
        disconnected++;
      }
    },
  );
  return {
    pane,
    content,
    observed,
    disconnected: () => disconnected,
    // JSDOM/React can queue their own timers. Prove cancellation of the hook's
    // actual five-second recovery handle instead of asserting a global empty queue.
    recoveryTimersCleared: () => {
      const recovery = scheduledTimers.mock.calls.flatMap((call, index) =>
        call[1] === 5000 ? [index] : [],
      );
      return (
        recovery.length > 0 &&
        recovery.every((index) =>
          cancelledTimers.mock.calls.some(
            ([handle]) => handle === scheduledTimers.mock.results[index]?.value,
          ),
        )
      );
    },
    pendingFrames: () => frames.size,
    setHeight: (value: number) => {
      height = value;
    },
    resizeContent: () => act(() => callbacks.forEach((callback) => callback())),
    frames: () =>
      act(() => {
        for (let pass = 0; pass < 2; pass++) {
          const pending = [...frames.values()];
          frames.clear();
          pending.forEach((callback) => callback(0));
        }
      }),
    remove: () => pane.remove(),
  };
}
const scrollKey = (size: "desktop" | "mobile") =>
  viewStateKey("head", "/admin/tutees", "scroll:page-v1", "current:" + size);

it.each([
  { label: "ASCII", scope: "x".repeat(5000) },
  { label: "Chinese", scope: "中".repeat(1500) },
])(
  "does not persist oversized $label query context in scroll keys",
  ({ scope }) => {
    const fixture = scrollFixture(390);
    const rendered = render(scrollView(true, true, scope));
    document.documentElement.scrollTop = 77;
    fireEvent.scroll(window);
    fixture.frames();
    expect(Object.keys(sessionStorage)).toHaveLength(0);
    rendered.rerender(scrollView());
    document.documentElement.scrollTop = 120;
    fireEvent.scroll(window);
    fixture.frames();
    expect(sessionStorage.getItem(scrollKey("mobile"))).toBe("120");
    rendered.unmount();
    fixture.remove();
  },
);

it("restores the management pane independently of document, tables and dialogs", () => {
  const fixture = scrollFixture();
  writeViewState(window.sessionStorage, scrollKey("desktop"), 700);
  const rendered = render(scrollView());
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(700);
  expect(document.documentElement.scrollTop).toBe(0);
  expect(fixture.observed).toContain(fixture.content);
  rendered.unmount();
  fixture.remove();
});
it("waits for page readiness and retries fixed-pane content height after an asynchronous load", () => {
  const fixture = scrollFixture(1440, 550);
  writeViewState(window.sessionStorage, scrollKey("desktop"), 900);
  const rendered = render(scrollView(false));
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(0);
  rendered.rerender(scrollView());
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(50);
  fixture.setHeight(1900);
  fixture.resizeContent();
  expect(fixture.pane.scrollTop).toBe(900);
  rendered.unmount();
  fixture.remove();
});
it("corrects a late framework reset after first fit without saving zero, then lets user intent win", () => {
  const fixture = scrollFixture();
  writeViewState(window.sessionStorage, scrollKey("desktop"), 700);
  const rendered = render(scrollView());
  fixture.frames();
  fixture.pane.scrollTop = 0;
  fireEvent.scroll(fixture.pane);
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("700");
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(700);
  // The correction's own event schedules no further frame.
  fireEvent.scroll(fixture.pane);
  expect(fixture.pendingFrames()).toBe(0);
  fireEvent.wheel(window);
  fixture.pane.scrollTop = 540;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  fixture.resizeContent();
  expect(fixture.pane.scrollTop).toBe(540);
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("540");
  rendered.unmount();
  expect(fixture.recoveryTimersCleared()).toBe(true);
  expect(fixture.pendingFrames()).toBe(0);
  expect(fixture.disconnected()).toBeGreaterThan(0);
  fixture.remove();
});
it("flushes the last valid restored position when exit precedes a late-reset correction and tears recovery down", () => {
  const fixture = scrollFixture();
  writeViewState(window.sessionStorage, scrollKey("desktop"), 700);
  const rendered = render(scrollView());
  fixture.frames();
  fixture.pane.scrollTop = 0;
  fireEvent.scroll(fixture.pane);
  rendered.unmount();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("700");
  expect(fixture.recoveryTimersCleared()).toBe(true);
  expect(fixture.pendingFrames()).toBe(0);
  fixture.resizeContent();
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(0);
  expect(fixture.disconnected()).toBeGreaterThan(0);
  fixture.remove();
});
it.each(["hash", "wheel", "keyboard"])(
  "lets %s navigation or user intent win over recovery",
  (kind) => {
    const fixture = scrollFixture();
    writeViewState(window.sessionStorage, scrollKey("desktop"), 700);
    if (kind === "hash") window.history.replaceState(null, "", "#attendance");
    const rendered = render(scrollView());
    if (kind === "wheel") fireEvent.wheel(window);
    if (kind === "keyboard") fireEvent.keyDown(window, { key: "PageDown" });
    fixture.frames();
    fixture.resizeContent();
    expect(fixture.pane.scrollTop).toBe(0);
    rendered.unmount();
    fixture.remove();
  },
);
it("flushes the final measured position when a route exits before the scheduled frame", () => {
  const fixture = scrollFixture();
  const rendered = render(scrollView());
  fixture.pane.scrollTop = 509;
  fireEvent.scroll(fixture.pane);
  rendered.unmount();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("509");
  fixture.remove();
});
it.each([
  {
    label: "desktop admin pane",
    width: 1440,
    pathname: "/admin/tutees",
    pane: true,
  },
  {
    label: "desktop tutor document",
    width: 1440,
    pathname: "/dashboard",
    pane: false,
  },
  {
    label: "mobile document",
    width: 390,
    pathname: "/admin/tutees",
    pane: false,
  },
])(
  "preserves the $label position when Next resets before outgoing cleanup",
  ({ width, pathname, pane }) => {
    const fixture = scrollFixture(width);
    if (!pane) fixture.pane.remove();
    window.history.replaceState(null, "", pathname);
    const owner = pane ? fixture.pane : document.documentElement;
    const eventOwner = pane ? fixture.pane : window;
    const key = viewStateKey(
      "head",
      pathname,
      "scroll:page-v1",
      `current:${width >= 1024 ? "desktop" : "mobile"}`,
    );
    const rendered = render(scrollView(true, true, "current", pathname));
    owner.scrollTop = 509;
    fireEvent.scroll(eventOwner);
    fixture.frames();
    // Real Next ordering: URL changes and destination scroll occurs while the old
    // feature's passive effect can still be mounted.
    window.history.replaceState(null, "", "/settings");
    owner.scrollTop = 0;
    fireEvent.scroll(eventOwner);
    fixture.frames();
    rendered.unmount();
    expect(readViewState(sessionStorage, key)).toBe(509);
    window.history.replaceState(null, "", pathname);
    render(scrollView(true, true, "current", pathname));
    fixture.frames();
    expect(owner.scrollTop).toBe(509);
  },
);
it("does not let an already queued persistence frame read the destination zero", () => {
  const fixture = scrollFixture();
  const rendered = render(scrollView());
  fixture.pane.scrollTop = 509;
  fireEvent.scroll(fixture.pane);
  window.history.replaceState(null, "", "/settings");
  fixture.pane.scrollTop = 0;
  fixture.frames();
  rendered.unmount();
  expect(readViewState(sessionStorage, scrollKey("desktop"))).toBe(509);
});
it("stops outgoing recovery observers and timeout from moving the destination", () => {
  const fixture = scrollFixture();
  writeViewState(sessionStorage, scrollKey("desktop"), 700);
  const rendered = render(scrollView());
  fixture.frames();
  window.history.replaceState(null, "", "/settings");
  fixture.pane.scrollTop = 13;
  fixture.resizeContent();
  act(() => {
    vi.advanceTimersByTime(6000);
  });
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(13);
  rendered.unmount();
  expect(readViewState(sessionStorage, scrollKey("desktop"))).toBe(700);
  expect(fixture.pendingFrames()).toBe(0);
  expect(fixture.recoveryTimersCleared()).toBe(true);
});
it("does not rebind a retained outgoing feature to a newly verified provider pathname", () => {
  const fixture = scrollFixture();
  const rendered = render(scrollView());
  fixture.pane.scrollTop = 509;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  const destinationKey = viewStateKey(
    "head",
    "/settings",
    "scroll:page-v1",
    "current:desktop",
  );
  writeViewState(sessionStorage, destinationKey, 777);
  window.history.replaceState(null, "", "/settings");
  fixture.pane.scrollTop = 13;
  rendered.rerender(scrollView(true, true, "current", "/settings"));
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(13);
  fixture.pane.scrollTop = 17;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  expect(readViewState(sessionStorage, destinationKey)).toBe(777);
  expect(readViewState(sessionStorage, scrollKey("desktop"))).toBe(509);
  // An explicit next feature ID establishes a legitimate destination owner.
  const nextKey = viewStateKey(
    "head",
    "/settings",
    "scroll:settings-v1",
    "current:desktop",
  );
  writeViewState(sessionStorage, nextKey, 88);
  rendered.rerender(
    scrollView(true, true, "current", "/settings", "settings-v1"),
  );
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(88);
});
it("still saves a genuine same-route user scroll to zero", () => {
  const fixture = scrollFixture();
  const rendered = render(scrollView());
  fixture.pane.scrollTop = 509;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  fixture.pane.scrollTop = 0;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  rendered.unmount();
  expect(readViewState(sessionStorage, scrollKey("desktop"))).toBe(0);
});
it("binds the first matching unverified path and never adopts a later destination", () => {
  const fixture = scrollFixture();
  const destinationKey = viewStateKey(
    "head",
    "/settings",
    "scroll:page-v1",
    "current:desktop",
  );
  writeViewState(sessionStorage, scrollKey("desktop"), 300);
  writeViewState(sessionStorage, destinationKey, 777);
  // A stale provider path cannot latch while the browser is still at the source.
  const rendered = render(
    scrollView(true, true, "current", "/settings", "page-v1", false),
  );
  rendered.rerender(
    scrollView(true, true, "current", "/admin/tutees", "page-v1", false),
  );
  window.history.replaceState(null, "", "/settings");
  fixture.pane.scrollTop = 13;
  rendered.rerender(
    scrollView(true, true, "current", "/settings", "page-v1", true),
  );
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(13);
  expect(readViewState(sessionStorage, destinationKey)).toBe(777);
  expect(readViewState(sessionStorage, scrollKey("desktop"))).toBe(300);
});
it("reactivates the same retained feature only when Back returns to its owned path", () => {
  const fixture = scrollFixture();
  const rendered = render(scrollView());
  fixture.pane.scrollTop = 509;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  window.history.replaceState(null, "", "/settings");
  fixture.pane.scrollTop = 13;
  rendered.rerender(scrollView(true, true, "current", "/settings"));
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(13);
  window.history.replaceState(null, "", "/admin/tutees");
  fixture.pane.scrollTop = 0;
  rendered.rerender(scrollView());
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(509);
});
it("changes from the fixed desktop pane to document scroll at the responsive breakpoint", () => {
  const fixture = scrollFixture();
  writeViewState(window.sessionStorage, scrollKey("desktop"), 300);
  writeViewState(window.sessionStorage, scrollKey("mobile"), 80);
  const rendered = render(scrollView());
  fixture.frames();
  expect(fixture.pane.scrollTop).toBe(300);
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 390,
  });
  fireEvent(window, new Event("resize"));
  fixture.frames();
  expect(document.documentElement.scrollTop).toBe(80);
  fireEvent.wheel(window);
  document.documentElement.scrollTop = 120;
  fireEvent.scroll(window);
  rendered.unmount();
  expect(window.sessionStorage.getItem(scrollKey("mobile"))).toBe("120");
  expect(fixture.pane.scrollTop).toBe(300);
  fixture.remove();
});

it("coalesces sustained scroll writes with leading + trailing persist and preserves trailing persist across ordinary gestures", () => {
  const fixture = scrollFixture();
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
  const rendered = render(scrollView());

  // 1. Leading write persists on next frame immediately.
  fixture.pane.scrollTop = 100;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("100");
  const writesAfterLead = setItemSpy.mock.calls.length;

  // 2. Sustained scrolling inside cooldown coalesces without immediate writes.
  vi.advanceTimersByTime(40);
  fixture.pane.scrollTop = 160;
  fireEvent.scroll(fixture.pane);
  vi.advanceTimersByTime(30);
  fixture.pane.scrollTop = 201;
  fireEvent.scroll(fixture.pane);
  fixture.frames();
  expect(setItemSpy.mock.calls.length).toBe(writesAfterLead);
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("100");

  // 3. An ordinary gesture (keydown/pointerdown) after restoration has ended
  //    must NOT cancel the pending trailing scroll persist.
  fireEvent.keyDown(window, { key: "Shift" });
  fireEvent.pointerDown(window);
  vi.advanceTimersByTime(200);
  fixture.frames();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("201");
  expect(setItemSpy.mock.calls.length).toBe(writesAfterLead + 1);

  // 4. pagehide flushes immediately even inside cooldown.
  vi.advanceTimersByTime(20);
  fixture.pane.scrollTop = 333;
  fireEvent.scroll(fixture.pane);
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("201");
  fireEvent(window, new Event("pagehide"));
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("333");

  // 5. Navigating away cancels pending trailing persist without overwriting with 0.
  vi.advanceTimersByTime(20);
  fixture.pane.scrollTop = 444;
  fireEvent.scroll(fixture.pane);
  window.history.replaceState(null, "", "/other");
  fixture.pane.scrollTop = 0;
  vi.advanceTimersByTime(300);
  fixture.frames();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("333");

  // Unmount flushes lastPosition captured while on owned route (444).
  rendered.unmount();
  expect(window.sessionStorage.getItem(scrollKey("desktop"))).toBe("444");
  fixture.remove();
});

it("keeps named denial freshness with a changing query list without refetching unrelated catalogues", async () => {
  type Scope = "current" | "cached";
  type PrivateRead = { label: string };
  type ReadError = Error & { data?: { code?: string } };
  const readKey = (scope: Scope) => ["named-denial-list", scope] as const;
  const catalogueKey = ["named-denial-list", "catalogue"] as const;
  const extraCatalogueKey = ["named-denial-list", "extra-catalogue"] as const;
  let now = Date.UTC(2026, 10, 9, 12, 10);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const remote = vi.fn<(scope: Scope) => Promise<PrivateRead>>();
  const catalogueRemote = vi
    .fn<() => Promise<string[]>>()
    .mockResolvedValue(["catalogue"]);
  const extraCatalogueRemote = vi
    .fn<() => Promise<string[]>>()
    .mockResolvedValue(["extra-catalogue"]);
  const client = createQueryClient();
  const defaults = client.getDefaultOptions();
  client.setDefaultOptions({
    ...defaults,
    queries: {
      ...defaults.queries,
      retry: false,
      staleTime: 30_000,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  });
  let refetchRead: (() => Promise<unknown>) | undefined;
  function Authority({ scope, extra }: { scope: Scope; extra: boolean }) {
    const read = useQuery<PrivateRead, ReadError>({
      queryKey: readKey(scope),
      queryFn: () => remote(scope),
    });
    useEffect(() => {
      refetchRead = read.refetch;
    }, [read.refetch]);
    const catalogue = useQuery({
      queryKey: catalogueKey,
      queryFn: catalogueRemote,
    });
    const extraCatalogue = useQuery({
      queryKey: extraCatalogueKey,
      queryFn: extraCatalogueRemote,
      enabled: extra,
    });
    const denied = useSessionAccessDenied(
      ...(extra ? [{ ...extraCatalogue, queryKey: extraCatalogueKey }] : []),
      { ...read, queryKey: readKey(scope), denialKey: "filtered-read" },
      { ...catalogue, queryKey: catalogueKey },
    );
    return (
      <>
        <p>{denied ? "denied" : "authorized"}</p>
        {!denied && read.data && <p>{read.data.label}</p>}
      </>
    );
  }
  const tree = (scope: Scope, extra = false) => (
    <QueryClientProvider client={client}>
      <Authority scope={scope} extra={extra} />
    </QueryClientProvider>
  );
  // Seed "cached" with a future-skewed wall clock, then move the clock backward.
  remote.mockResolvedValueOnce({ label: "Cached scope" });
  const rendered = render(tree("cached"));
  await waitFor(() => expect(screen.getByText("Cached scope")).toBeTruthy());

  now = Date.UTC(2026, 10, 9, 12, 0);
  remote.mockRejectedValueOnce(
    Object.assign(new Error("Denied"), { data: { code: "FORBIDDEN" } }),
  );
  rendered.rerender(tree("current"));
  await waitFor(() => expect(screen.getByText("denied")).toBeTruthy());

  // Resetting to the earlier cached scope + adding an unrelated catalogue ahead
  // of the named slot must NOT release the denial even though its cached
  // Date.now timestamp is 10 minutes newer than the denial.
  rendered.rerender(tree("cached", true));
  await waitFor(() => expect(extraCatalogueRemote).toHaveBeenCalledOnce());
  expect(screen.getByText("denied")).toBeTruthy();
  expect(screen.queryByText("Cached scope")).toBeNull();

  // A transport error during recovery stays denied.
  remote.mockRejectedValueOnce(
    Object.assign(new Error("Offline"), {
      data: { code: "INTERNAL_SERVER_ERROR" },
    }),
  );
  await act(async () => {
    await refetchRead?.();
  });
  expect(screen.getByText("denied")).toBeTruthy();

  // A genuinely fresh authorized read recovers even when Date.now moves
  // backward again (older than both the denial and earlier cache).
  now = Date.UTC(2026, 10, 9, 11, 50);
  remote.mockResolvedValueOnce({ label: "Fresh scope" });
  await act(async () => {
    await refetchRead?.();
  });
  await waitFor(() => expect(screen.getByText("authorized")).toBeTruthy());
  expect(screen.getByText("Fresh scope")).toBeTruthy();
  // Unrelated catalogues needed no extra refetch to release the named denial.
  expect(catalogueRemote).toHaveBeenCalledOnce();
  expect(extraCatalogueRemote).toHaveBeenCalledOnce();
});

it("retains default multi-query recovery when only the failed polling read refreshes", () => {
  type Query = Parameters<typeof useSessionAccessDenied>[number];
  function Authority({ queries }: { queries: Query[] }) {
    const denied = useSessionAccessDenied(...queries);
    return <p>{denied ? "denied" : "authorized"}</p>;
  }
  const catalogue = { isSuccess: true, isFetching: false, dataUpdatedAt: 100 };
  const rendered = render(<Authority queries={[catalogue, catalogue]} />);
  rendered.rerender(
    <Authority
      queries={[
        { error: { data: { code: "FORBIDDEN" } }, errorUpdatedAt: 200 },
        catalogue,
      ]}
    />,
  );
  expect(screen.getByText("denied")).toBeTruthy();
  rendered.rerender(
    <Authority
      queries={[
        { error: { data: { code: "INTERNAL_SERVER_ERROR" } } },
        catalogue,
      ]}
    />,
  );
  expect(screen.getByText("denied")).toBeTruthy();
  rendered.rerender(
    <Authority queries={[{ ...catalogue, dataUpdatedAt: 300 }, catalogue]} />,
  );
  expect(screen.getByText("authorized")).toBeTruthy();
});

it("follows external session changes until a deliberate local choice owns the view", () => {
  const key = viewStateKey("head", "/admin/tutees", "roster-v1", "period-1");
  render(view());
  act(() => {
    writeViewState(sessionStorage, key, "history");
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(screen.getByText("history")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "History" }));
  act(() => {
    writeViewState(sessionStorage, key, "current");
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(screen.getByText("history")).toBeTruthy();
});

it("keeps live choices functional with unavailable sessionStorage and resets their ownership", () => {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("Blocked", "SecurityError");
  });
  const rendered = render(earlyView({ verified: true }));
  fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(earlyState()).toEqual({ tab: "history", page: 2 });
  rendered.rerender(earlyView({ verified: true, historyAllowed: false }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
  rendered.rerender(earlyView({ verified: true }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
  fireEvent.click(screen.getByRole("button", { name: "Choose history" }));
  rendered.rerender(earlyView({ verified: true, scope: "period-2" }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
});

it("removes invalid saved choices so a later catalog cannot revive them", () => {
  const key = viewStateKey(
    "head",
    "/admin/tutees",
    "early-choice-v1",
    "period-1",
  );
  writeViewState(sessionStorage, key, { tab: "history", page: 6 });
  const rendered = render(earlyView({ verified: true, historyAllowed: false }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
  expect(sessionStorage.getItem(key)).toBeNull();
  rendered.rerender(earlyView({ verified: true }));
  expect(earlyState()).toEqual({ tab: "current", page: 0 });
});

it.each([
  { scope: "period-1", raw: JSON.stringify("x".repeat(5000)) },
  { scope: "中".repeat(1500), raw: JSON.stringify("history") },
  { scope: "period-1", raw: "{malformed" },
])(
  "leaves rejected storage untouched in an abandoned render and cleans it after commit",
  async ({ scope, raw }) => {
    const key = viewStateKey("head", "/admin/tutees", "roster-v1", scope);
    sessionStorage.setItem(key, raw);
    const pending = new Promise<void>(() => undefined);
    function Abandoned() {
      useSessionViewState({
        id: "roster-v1",
        scope,
        initialState: "current",
        parse,
      });
      use(pending);
      return null;
    }
    let rendered!: ReturnType<typeof render>;
    await act(async () => {
      rendered = render(
        <StrictMode>
          <SessionViewProvider
            identity="head"
            pathname="/admin/tutees"
            verified
          >
            <Suspense fallback={<p>Waiting</p>}>
              <Abandoned />
            </Suspense>
          </SessionViewProvider>
        </StrictMode>,
      );
    });
    expect(screen.getByText("Waiting")).toBeTruthy();
    expect(sessionStorage.getItem(key)).toBe(raw);
    await act(async () => {
      rendered.rerender(view("head", scope));
    });
    expect(screen.getByText("current")).toBeTruthy();
    expect(sessionStorage.getItem(key)).toBeNull();
  },
);

it.each([false, true])(
  "keeps a restored choice when optional storage rejects its normalized write (extra field: %s)",
  (extra) => {
    const key = viewStateKey(
      "head",
      "/admin/tutees",
      "early-choice-v1",
      "period-1",
    );
    writeViewState(sessionStorage, key, {
      tab: "history",
      page: 6,
      ...(extra ? { removed: "discard" } : {}),
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    const rendered = render(earlyView({ verified: true }));
    expect(earlyState()).toEqual({ tab: "history", page: 6 });
    expect(sessionStorage.getItem(key)).toBeNull();
    rendered.rerender(earlyView({ verified: true }));
    expect(earlyState()).toEqual({ tab: "history", page: 6 });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(earlyState()).toEqual({ tab: "history", page: 7 });
    rendered.rerender(earlyView({ verified: true, scope: "period-2" }));
    expect(earlyState()).toEqual({ tab: "current", page: 0 });
  },
);

it("preserves an allowed null choice before verification and across remounts", () => {
  function Nullable() {
    const [value, setValue] = useSessionViewState<"current" | null>({
      id: "nullable",
      initialState: "current",
      parse: (candidate) => {
        if (candidate === null || candidate === "current") return candidate;
        return undefined;
      },
    });
    return (
      <>
        <p>{value ?? "No selection"}</p>
        <button onClick={() => setValue(null)}>Clear</button>
      </>
    );
  }
  const tree = (verified: boolean) => (
    <SessionViewProvider
      identity="head"
      pathname="/admin/tutees"
      verified={verified}
    >
      <Nullable />
    </SessionViewProvider>
  );
  const key = viewStateKey("head", "/admin/tutees", "nullable", "");
  writeViewState(sessionStorage, key, "current");
  const rendered = render(tree(false));
  fireEvent.click(screen.getByRole("button", { name: "Clear" }));
  rendered.rerender(tree(true));
  expect(screen.getByText("No selection")).toBeTruthy();
  expect(sessionStorage.getItem(key)).toBe("null");
  rendered.unmount();
  render(tree(true));
  expect(screen.getByText("No selection")).toBeTruthy();
});

function RenderSelection({
  allowHistory,
  suspended,
  onSetter,
}: {
  allowHistory: boolean;
  suspended?: Promise<void>;
  onSetter: (setter: Dispatch<SetStateAction<string>>) => void;
}) {
  const [tab, setTab, reconcileTab] = useSessionViewState<string>({
    id: "render-choice",
    initialState: "current",
    // Deliberately inline: equivalent parser functions must not churn the setter.
    parse: viewEnum(allowHistory ? ["current", "history"] : ["current"]),
  });
  const [previousAllowed, setPreviousAllowed] = useState(allowHistory);
  if (previousAllowed !== allowHistory) {
    setPreviousAllowed(allowHistory);
    if (allowHistory) reconcileTab("history");
  }
  useEffect(() => onSetter(setTab), [onSetter, setTab]);
  if (suspended) use(suspended);
  return <p data-testid="render-choice">{tab}</p>;
}

it("uses the current parser for guarded render selections without changing the setter for inline parsers", () => {
  const onSetter = vi.fn();
  const tree = (allowHistory: boolean) => (
    <StrictMode>
      <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
        <RenderSelection allowHistory={allowHistory} onSetter={onSetter} />
      </SessionViewProvider>
    </StrictMode>
  );
  const rendered = render(tree(false));
  const initialCalls = onSetter.mock.calls.length;
  rendered.rerender(tree(true));
  expect(screen.getByTestId("render-choice").textContent).toBe("history");
  expect(
    readViewState(
      sessionStorage,
      viewStateKey("head", "/admin/tutees", "render-choice", ""),
    ),
  ).toBe("history");
  rendered.rerender(tree(true));
  expect(onSetter).toHaveBeenCalledTimes(initialCalls);
});

it("discards render-time selection from an abandoned StrictMode render", async () => {
  const key = viewStateKey("head", "/admin/tutees", "render-choice", "");
  writeViewState(sessionStorage, key, "current");
  const pending = new Promise<void>(() => undefined);
  const onSetter = vi.fn();
  const tree = (allowHistory: boolean, suspended?: Promise<void>) => (
    <StrictMode>
      <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
        <Suspense fallback={<p>Waiting for arrival</p>}>
          <RenderSelection
            allowHistory={allowHistory}
            suspended={suspended}
            onSetter={onSetter}
          />
        </Suspense>
      </SessionViewProvider>
    </StrictMode>
  );
  const rendered = render(tree(false));
  await act(async () => {
    rendered.rerender(tree(true, pending));
  });
  expect(screen.getByText("Waiting for arrival")).toBeTruthy();
  expect(readViewState(sessionStorage, key)).toBe("current");
  await act(async () => {
    rendered.rerender(tree(false));
  });
  expect(screen.getByTestId("render-choice").textContent).toBe("current");
  expect(readViewState(sessionStorage, key)).toBe("current");
});

it("applies batched functional choices sequentially and rejects invalid proposals without replacing the accepted value", () => {
  function Counter() {
    const [count, setCount] = useSessionViewState<number>({
      id: "counter",
      initialState: 1,
      parse: (value) =>
        typeof value === "number" && value >= 0 && value <= 10
          ? value
          : undefined,
    });
    return (
      <>
        <p data-testid="counter">{count}</p>
        <button
          onClick={() => {
            setCount((current) => current + 1);
            setCount(999);
            setCount((current) => current * 2);
          }}
        >
          Batch choices
        </button>
      </>
    );
  }
  render(
    <StrictMode>
      <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
        <Counter />
      </SessionViewProvider>
    </StrictMode>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Batch choices" }));
  expect(screen.getByTestId("counter").textContent).toBe("4");
  expect(
    readViewState(
      sessionStorage,
      viewStateKey("head", "/admin/tutees", "counter", ""),
    ),
  ).toBe(4);
});

it("uses current scope defaults for guarded selection during the scope's first render", () => {
  function Scoped({ base }: { base: number }) {
    const [value, , reconcileValue] = useSessionViewState<number>({
      id: "scope-default",
      scope: String(base),
      initialState: base,
      parse: (candidate) =>
        typeof candidate === "number" && candidate >= base
          ? candidate
          : undefined,
    });
    const [previousBase, setPreviousBase] = useState(base);
    if (previousBase !== base) {
      setPreviousBase(base);
      reconcileValue(value + 1);
    }
    return <p data-testid="scope-default">{value}</p>;
  }
  const tree = (base: number) => (
    <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
      <Scoped base={base} />
    </SessionViewProvider>
  );
  const rendered = render(tree(1));
  rendered.rerender(tree(20));
  expect(screen.getByTestId("scope-default").textContent).toBe("21");
});

it("preserves an unverified render choice through verification without persisting it early", () => {
  const key = viewStateKey("head", "/admin/tutees", "render-choice", "");
  writeViewState(sessionStorage, key, "current");
  const onSetter = vi.fn();
  const tree = (allowHistory: boolean, verified: boolean) => (
    <SessionViewProvider
      identity="head"
      pathname="/admin/tutees"
      verified={verified}
    >
      <RenderSelection allowHistory={allowHistory} onSetter={onSetter} />
    </SessionViewProvider>
  );
  const rendered = render(tree(false, false));
  rendered.rerender(tree(true, false));
  expect(screen.getByTestId("render-choice").textContent).toBe("history");
  expect(readViewState(sessionStorage, key)).toBe("current");
  rendered.rerender(tree(true, true));
  expect(screen.getByTestId("render-choice").textContent).toBe("history");
  expect(readViewState(sessionStorage, key)).toBe("history");
});

it("keeps synchronizing same-tab sibling useSessionViewState hooks after explicit setValue calls (#1218)", () => {
  function Sibling({ label }: { label: string }) {
    const [tab, setTab] = useSessionViewState<"current" | "history">({
      id: "sibling-sync-v1",
      scope: "period-1",
      initialState: "current",
      parse: (candidate) =>
        candidate === "current" || candidate === "history"
          ? candidate
          : undefined,
    });
    return (
      <div>
        <span data-testid={`tab-${label}`}>{tab}</span>
        <button type="button" onClick={() => setTab("history")}>
          {label}:history
        </button>
        <button type="button" onClick={() => setTab("current")}>
          {label}:current
        </button>
      </div>
    );
  }

  render(
    <SessionViewProvider identity="head" pathname="/admin/tutees" verified>
      <Sibling label="A" />
      <Sibling label="B" />
    </SessionViewProvider>,
  );

  // Sibling A makes an explicit choice -> Sibling B follows.
  fireEvent.click(screen.getByRole("button", { name: "A:history" }));
  expect(screen.getByTestId("tab-A").textContent).toBe("history");
  expect(screen.getByTestId("tab-B").textContent).toBe("history");

  // Sibling B now makes an explicit choice -> Sibling A MUST also follow!
  fireEvent.click(screen.getByRole("button", { name: "B:current" }));
  expect(screen.getByTestId("tab-B").textContent).toBe("current");
  expect(screen.getByTestId("tab-A").textContent).toBe("current");

  // And back again from A -> B follows again.
  fireEvent.click(screen.getByRole("button", { name: "A:history" }));
  expect(screen.getByTestId("tab-A").textContent).toBe("history");
  expect(screen.getByTestId("tab-B").textContent).toBe("history");
});
