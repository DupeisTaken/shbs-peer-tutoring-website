// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  parseServerNowMs,
  useServerBoundaryClock,
  useServerBoundaryClockState,
} from "./use-server-clock";

function Probe({
  serverNowMs,
  boundariesMs,
}: {
  serverNowMs: number | undefined;
  boundariesMs: readonly number[];
}) {
  const now = useServerBoundaryClock(serverNowMs, boundariesMs);
  return <output data-testid="now">{now === undefined ? "none" : String(now)}</output>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("returns undefined without scheduling timers when no server anchor is supplied", () => {
  vi.useFakeTimers();
  render(<Probe serverNowMs={undefined} boundariesMs={[1_000]} />);
  expect(screen.getByTestId("now").textContent).toBe("none");
  expect(vi.getTimerCount()).toBe(0);
});

it("advances across each boundary using monotonic performance.now deltas and stops after the last", () => {
  vi.useFakeTimers();
  let monotonic = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const anchor = Date.parse("2026-10-30T08:00:00.000Z");
  const first = anchor + 5_000;
  const second = anchor + 12_000;

  render(<Probe serverNowMs={anchor} boundariesMs={[second, first]} />);
  expect(screen.getByTestId("now").textContent).toBe(String(anchor));

  // Just before the first boundary: no re-render yet.
  monotonic = 5_999;
  act(() => {
    vi.advanceTimersByTime(4_999);
  });
  expect(screen.getByTestId("now").textContent).toBe(String(anchor));

  // Cross the first boundary.
  monotonic = 6_000;
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByTestId("now").textContent).toBe(String(first));

  // Cross the second (final) boundary and stop scheduling timers.
  monotonic = 13_000;
  act(() => {
    vi.advanceTimersByTime(7_000);
  });
  expect(screen.getByTestId("now").textContent).toBe(String(second));
  expect(vi.getTimerCount()).toBe(0);
});

it("re-checks immediately on window focus and resets elapsed offset on a fresh server anchor", () => {
  vi.useFakeTimers();
  let monotonic = 0;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const anchor1 = Date.parse("2026-10-30T08:00:00.000Z");
  const boundary = anchor1 + 120_000;

  const view = render(<Probe serverNowMs={anchor1} boundariesMs={[boundary]} />);
  // Simulate sleep/jump detected upon window focus before the 60 s chunk fires.
  monotonic = 125_000;
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(screen.getByTestId("now").textContent).toBe(String(anchor1 + 125_000));

  const anchor2 = anchor1 + 130_000;
  view.rerender(<Probe serverNowMs={anchor2} boundariesMs={[anchor2 + 10_000]} />);
  expect(screen.getByTestId("now").textContent).toBe(String(anchor2));
});

it("parses serverNow values safely and exposes live monotonic readNowMs/syncNow before throttled timers fire (#1006)", () => {
  expect(parseServerNowMs(undefined)).toBeUndefined();
  expect(parseServerNowMs(null)).toBeUndefined();
  expect(parseServerNowMs("not-a-date")).toBeUndefined();
  expect(parseServerNowMs(Number.NaN)).toBeUndefined();
  expect(parseServerNowMs("2026-10-30T08:00:00.000Z")).toBe(
    Date.parse("2026-10-30T08:00:00.000Z"),
  );
  expect(parseServerNowMs(new Date("2026-10-30T08:00:00.000Z"))).toBe(
    Date.parse("2026-10-30T08:00:00.000Z"),
  );

  vi.useFakeTimers();
  let monotonic = 500;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const anchor = Date.parse("2026-10-30T08:00:00.000Z");
  const observed: Array<number | undefined> = [];

  function LiveProbe() {
    const state = useServerBoundaryClockState(anchor, [anchor + 10_000]);
    return (
      <div>
        <output data-testid="live-now">{String(state.nowMs)}</output>
        <button type="button" onClick={() => observed.push(state.readNowMs())}>
          Read
        </button>
        <button type="button" onClick={() => observed.push(state.syncNow())}>
          Sync
        </button>
      </div>
    );
  }

  render(<LiveProbe />);
  expect(screen.getByTestId("live-now").textContent).toBe(String(anchor));

  // Monotonic clock advances past boundary without running the timer yet.
  monotonic = 12_500;
  fireEvent.click(screen.getByRole("button", { name: "Read" }));
  expect(observed.at(-1)).toBe(anchor + 12_000);
  expect(screen.getByTestId("live-now").textContent).toBe(String(anchor));

  fireEvent.click(screen.getByRole("button", { name: "Sync" }));
  expect(observed.at(-1)).toBe(anchor + 12_000);
  expect(screen.getByTestId("live-now").textContent).toBe(
    String(anchor + 12_000),
  );
});

it("ignores non-finite boundaries and resets elapsed state across anchor A -> undefined -> A transitions (#1006)", () => {
  vi.useFakeTimers();
  let monotonic = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const anchor = Date.parse("2026-10-30T08:00:00.000Z");

  const view = render(
    <Probe
      serverNowMs={anchor}
      boundariesMs={[Number.NaN, Number.POSITIVE_INFINITY, anchor + 5_000]}
    />,
  );
  monotonic = 6_000;
  act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(screen.getByTestId("now").textContent).toBe(String(anchor + 5_000));

  // Transition A -> undefined -> A must reset elapsed to 0 instead of keeping stale elapsed.
  view.rerender(<Probe serverNowMs={undefined} boundariesMs={[anchor + 5_000]} />);
  expect(screen.getByTestId("now").textContent).toBe("none");

  view.rerender(<Probe serverNowMs={anchor} boundariesMs={[anchor + 5_000]} />);
  expect(screen.getByTestId("now").textContent).toBe(String(anchor));
});
