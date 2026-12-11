/** @vitest-environment jsdom */
import { useLayoutEffect, useRef } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import type { AnchoredConfirmation } from "~/lib/confirmation-timing";
import { shouldIgnorePopoverEscape } from "./popover-escape";
import { useConfirmationClock } from "./use-confirmation-clock";
import { useProfileReloadFocus } from "./use-profile-reload-focus";
import { useHistoryReadDenial } from "../history/use-history-read-denial";
import {
  LandingSections,
  type LandingSectionItem,
} from "./landing-sections";
import { ServerMarkdown } from "./server-markdown";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shouldIgnorePopoverEscape", () => {
  const esc = (cancelable = true) =>
    new KeyboardEvent("keydown", { key: "Escape", cancelable });

  it("ignores non-Escape keys, prevented events, and null popover roots", () => {
    const root = document.createElement("div");
    document.body.append(root);

    expect(
      shouldIgnorePopoverEscape(root, new KeyboardEvent("keydown", { key: "Enter" })),
    ).toBe(true);

    const prevented = esc();
    prevented.preventDefault();
    expect(shouldIgnorePopoverEscape(root, prevented)).toBe(true);

    expect(shouldIgnorePopoverEscape(null, esc())).toBe(true);
    expect(shouldIgnorePopoverEscape(root, esc())).toBe(false);
    root.remove();
  });

  it("yields when an open top-layer dialog sits above a document-level or nested popover", () => {
    const docPopover = document.createElement("div");
    const lowerDialog = document.createElement("dialog");
    lowerDialog.setAttribute("open", "");
    const lowerPopover = document.createElement("div");
    lowerDialog.append(lowerPopover);
    document.body.append(docPopover, lowerDialog);

    // Open dialog above document-level popover -> ignore document popover Escape.
    expect(shouldIgnorePopoverEscape(docPopover, esc())).toBe(true);
    // Popover inside the single topmost open dialog -> handle Escape.
    expect(shouldIgnorePopoverEscape(lowerPopover, esc())).toBe(false);

    // Stacking a second open dialog above lowerDialog causes lowerPopover to yield.
    const upperDialog = document.createElement("dialog");
    upperDialog.setAttribute("open", "");
    const upperButton = document.createElement("button");
    upperDialog.append(upperButton);
    document.body.append(upperDialog);

    expect(shouldIgnorePopoverEscape(lowerPopover, esc())).toBe(true);

    // Event targeting or focused inside a different open dialog also yields.
    const upperPopover = document.createElement("div");
    upperDialog.append(upperPopover);
    const lowerButton = document.createElement("button");
    lowerDialog.append(lowerButton);
    const targetedEvent = esc();
    Object.defineProperty(targetedEvent, "target", { value: lowerButton });
    expect(shouldIgnorePopoverEscape(upperPopover, targetedEvent)).toBe(true);

    lowerButton.focus();
    expect(shouldIgnorePopoverEscape(upperPopover, esc())).toBe(true);

    upperButton.focus();
    expect(shouldIgnorePopoverEscape(upperPopover, esc())).toBe(false);

    docPopover.remove();
    lowerDialog.remove();
    upperDialog.remove();
  });
});

describe("useConfirmationClock", () => {
  it("returns neutral state when unanchored", () => {
    const { result } = renderHook(() => useConfirmationClock(null));
    expect(result.current.remaining).toBeNull();
    expect(result.current.expired).toBe(false);
    expect(result.current.eligible).toBe(false);
    expect(result.current.read()).toEqual({
      remaining: null,
      expired: false,
      eligible: false,
    });
  });

  it("tracks server-anchored readiness and expiry monotonically and ignores wall-clock jumps", () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance", "Date"],
    });
    const receivedAt = performance.now();
    const serverNow = new Date("2026-10-01T12:00:00Z");
    const anchor: AnchoredConfirmation = {
      ticket: {
        id: "ticket-1",
        serverNow,
        readyAt: new Date(serverNow.getTime() + 3_000),
        expiresAt: new Date(serverNow.getTime() + 10_000),
      },
      requestStartedAt: receivedAt - 1_000,
      receivedAt,
    };

    const { result } = renderHook(() => useConfirmationClock(anchor));
    expect(result.current.remaining).toBe(3);
    expect(result.current.eligible).toBe(false);
    expect(result.current.expired).toBe(false);

    // Wall-clock jump must not grant early eligibility.
    act(() => {
      vi.setSystemTime(new Date("2040-01-01T00:00:00Z"));
      fireEvent.focus(window);
    });
    expect(result.current.remaining).toBe(3);
    expect(result.current.eligible).toBe(false);

    act(() => {
      vi.advanceTimersByTime(2_999);
    });
    expect(result.current.remaining).toBe(1);
    expect(result.current.eligible).toBe(false);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.remaining).toBe(0);
    expect(result.current.eligible).toBe(true);
    expect(result.current.expired).toBe(false);

    // Transit upper bound (1_000ms) shortens remaining expiry window to 9_000ms total.
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(result.current.expired).toBe(true);
    expect(result.current.eligible).toBe(false);
    expect(result.current.read().expired).toBe(true);
  });

  it("resamples immediately on visibilitychange recovery", () => {
    let now = 5_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const serverNow = new Date("2026-10-01T12:00:00Z");
    const anchor: AnchoredConfirmation = {
      ticket: {
        id: "ticket-2",
        serverNow,
        readyAt: new Date(serverNow.getTime() + 2_000),
        expiresAt: new Date(serverNow.getTime() + 20_000),
      },
      requestStartedAt: 5_000,
      receivedAt: 5_000,
    };

    const { result } = renderHook(() => useConfirmationClock(anchor));
    expect(result.current.remaining).toBe(2);

    now = 7_500;
    expect(result.current.read().eligible).toBe(true);
    act(() => {
      fireEvent(document, new Event("visibilitychange"));
    });
    expect(result.current.remaining).toBe(0);
    expect(result.current.eligible).toBe(true);
  });
});

describe("useProfileReloadFocus", () => {
  function ReloadFormHarness({
    reloading,
    onReady,
  }: {
    reloading: boolean;
    onReady: (api: {
      beginReload: () => void;
      finishReload: (ok: boolean) => void;
    }) => void;
  }) {
    const formRef = useRef<HTMLFormElement>(null);
    const focusApi = useProfileReloadFocus(formRef, reloading);
    useLayoutEffect(() => {
      onReady(focusApi);
    });
    return (
      <div>
        <button type="button">Reload trigger</button>
        <button type="button">Unrelated control</button>
        <form ref={formRef}>
          <input aria-label="Disabled field" disabled />
          <input aria-label="Readonly field" readOnly />
          <input aria-label="First editable field" />
        </form>
      </div>
    );
  }

  it("focuses the first editable input on success, restores opener on failure, and never steals moved focus", () => {
    let api!: { beginReload: () => void; finishReload: (ok: boolean) => void };
    const capture = (next: typeof api) => {
      api = next;
    };

    const view = render(
      <ReloadFormHarness reloading={false} onReady={capture} />,
    );
    const trigger = screen.getByRole("button", { name: "Reload trigger" });
    const unrelated = screen.getByRole("button", { name: "Unrelated control" });
    const editable = screen.getByLabelText("First editable field");

    // 1. Successful reload moves focus from trigger to first editable input.
    trigger.focus();
    api.beginReload();
    view.rerender(<ReloadFormHarness reloading onReady={capture} />);
    api.finishReload(true);
    view.rerender(<ReloadFormHarness reloading={false} onReady={capture} />);
    expect(document.activeElement).toBe(editable);

    // 2. Failed reload returns focus to connected opener when focus fell to body.
    trigger.focus();
    api.beginReload();
    view.rerender(<ReloadFormHarness reloading onReady={capture} />);
    trigger.blur();
    expect(document.activeElement).toBe(document.body);
    api.finishReload(false);
    view.rerender(<ReloadFormHarness reloading={false} onReady={capture} />);
    expect(document.activeElement).toBe(trigger);

    // 3. Moving focus to another control prevents focus theft on completion.
    trigger.focus();
    api.beginReload();
    view.rerender(<ReloadFormHarness reloading onReady={capture} />);
    unrelated.focus();
    api.finishReload(true);
    view.rerender(<ReloadFormHarness reloading={false} onReady={capture} />);
    expect(document.activeElement).toBe(unrelated);
  });
});

describe("useHistoryReadDenial", () => {
  it.each([
    { label: "UNAUTHORIZED via data.code", error: { data: { code: "UNAUTHORIZED" } } },
    { label: "FORBIDDEN via data.code", error: { data: { code: "FORBIDDEN" } } },
    { label: "NOT_FOUND via data.code", error: { data: { code: "NOT_FOUND" } } },
    { label: "HISTORY_NOT_FOUND via message", error: new Error("HISTORY_NOT_FOUND") },
  ])("latches denial for $label until an authoritative clean read succeeds", ({ error }) => {
    const { result, rerender } = renderHook(
      (props: { error: unknown; isSuccess: boolean; isFetching: boolean }) =>
        useHistoryReadDenial(props),
      {
        initialProps: { error: null as unknown, isSuccess: true, isFetching: false },
      },
    );
    expect(result.current).toBe(false);

    // Transport error alone does not latch denial.
    rerender({
      error: { data: { code: "INTERNAL_SERVER_ERROR" } },
      isSuccess: false,
      isFetching: false,
    });
    expect(result.current).toBe(false);

    // Authoritative denial latches true.
    rerender({ error, isSuccess: false, isFetching: false });
    expect(result.current).toBe(true);

    // Fetching or transport error cannot clear the latch.
    rerender({ error: null, isSuccess: true, isFetching: true });
    expect(result.current).toBe(true);
    rerender({ error: new Error("Network down"), isSuccess: false, isFetching: false });
    expect(result.current).toBe(true);

    // Clean authoritative success clears the latch.
    rerender({ error: null, isSuccess: true, isFetching: false });
    expect(result.current).toBe(false);
  });
});

describe("LandingSections", () => {
  it("toggles inline accordions, links PAGE sections, shows draft badges, and resolves signedInLinks", () => {
    const signedInLinks = {
      byPath: {
        "/tutee": { href: "/student", label: "Enter Tutee Page" },
      },
    };
    const sections: LandingSectionItem[] = [
      {
        id: "open-inline",
        title: "Welcome",
        bodyNode: (
          <ServerMarkdown signedInLinks={signedInLinks}>
            {"Visit [Sign Up](/tutee) for tutoring."}
          </ServerMarkdown>
        ),
        openByDefault: true,
        mode: "INLINE",
        slug: null,
        draftLabel: "Draft",
      },
      {
        id: "closed-inline",
        title: "FAQ",
        bodyNode: (
          <ServerMarkdown signedInLinks={signedInLinks}>
            {"Answer details here."}
          </ServerMarkdown>
        ),
        openByDefault: false,
        mode: "INLINE",
        slug: null,
      },
      {
        id: "detail-page",
        title: "Program Guide",
        openByDefault: false,
        mode: "PAGE",
        slug: "program-guide",
        draftLabel: "Hidden",
      },
    ];

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
        <LandingSections sections={sections} />
      </NextIntlClientProvider>,
    );

    // Open-by-default inline panel shows markdown with signed-in link replacement and draft badge.
    const welcomeBtn = screen.getByRole("button", { name: /Welcome/ });
    expect(welcomeBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Draft")).toBeTruthy();
    const resolvedLink = screen.getByRole<HTMLAnchorElement>("link", {
      name: "Enter Tutee Page",
    });
    expect(resolvedLink.getAttribute("href")).toBe("/student");

    // Toggling closes Welcome and opens FAQ.
    fireEvent.click(welcomeBtn);
    expect(welcomeBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("link", { name: "Enter Tutee Page" })).toBeNull();

    const faqBtn = screen.getByRole("button", { name: "FAQ" });
    expect(faqBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Answer details here.")).toBeNull();
    fireEvent.click(faqBtn);
    expect(faqBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Answer details here.")).toBeTruthy();

    // PAGE section renders as a link to /p/<slug> with its draft badge.
    const pageLink = screen.getByRole<HTMLAnchorElement>("link", {
      name: /Program Guide/,
    });
    expect(pageLink.getAttribute("href")).toBe("/p/program-guide");
    expect(screen.getByText("Hidden")).toBeTruthy();
  });
});
