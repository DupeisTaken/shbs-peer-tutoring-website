// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDLE_POLL_THRESHOLD_MS } from "~/lib/idle-poll";

describe("useUserActivityState and useIdlePollInterval (#1215)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("starts active (not stuck idle) on a cold first mount more than idleAfterMs after chunk evaluation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
    vi.resetModules();

    // Evaluate module at t = 0 without mounting any hook yet.
    const { useUserActivityState } = await import("./use-idle-poll");

    // Advance well past the default 2-minute idle threshold before the first mount.
    vi.advanceTimersByTime(IDLE_POLL_THRESHOLD_MS + 60_000);

    function ActivityProbe() {
      const { idle, hidden } = useUserActivityState(IDLE_POLL_THRESHOLD_MS);
      return (
        <output data-testid="activity">{`${idle ? "idle" : "active"}:${hidden ? "hidden" : "visible"}`}</output>
      );
    }

    render(<ActivityProbe />);
    expect(screen.getByTestId("activity").textContent).toBe("active:visible");

    // After a full idle threshold of actual inactivity, it transitions to idle.
    act(() => {
      vi.advanceTimersByTime(IDLE_POLL_THRESHOLD_MS);
    });
    expect(screen.getByTestId("activity").textContent).toBe("idle:visible");

    // Next user interaction wakes it immediately.
    act(() => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(screen.getByTestId("activity").textContent).toBe("active:visible");
  });

  it("does not suppress sibling-tab resume refetches via BroadcastChannel and still locally throttles same-tab flickers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
    vi.resetModules();

    const broadcastCtor = vi.fn();
    vi.stubGlobal("BroadcastChannel", broadcastCtor);

    const { useIdlePollInterval, resetUserActivityForTest } = await import(
      "./use-idle-poll"
    );

    const onResumeA = vi.fn();
    const onResumeB = vi.fn();

    function PollConsumer({
      label,
      enabled = true,
      onResume,
    }: {
      label: string;
      enabled?: boolean;
      onResume: () => void;
    }) {
      const interval = useIdlePollInterval({
        enabled,
        activeIntervalMs: 60_000,
        idleAfterMs: 10_000,
        onResume,
      });
      return <output data-testid={label}>{String(interval)}</output>;
    }

    const view = render(
      <>
        <PollConsumer label="tab-a" onResume={onResumeA} />
        <PollConsumer label="tab-b" onResume={onResumeB} />
      </>,
    );

    expect(screen.getByTestId("tab-a").textContent).toBe("60000");
    expect(screen.getByTestId("tab-b").textContent).toBe("60000");
    expect(broadcastCtor).not.toHaveBeenCalled();

    // Go idle; both pause completely.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("tab-a").textContent).toBe("false");
    expect(screen.getByTestId("tab-b").textContent).toBe("false");

    // User returns -> BOTH independent consumers refresh their own private cache.
    act(() => {
      resetUserActivityForTest(Date.now());
    });
    expect(onResumeA).toHaveBeenCalledTimes(1);
    expect(onResumeB).toHaveBeenCalledTimes(1);
    expect(broadcastCtor).not.toHaveBeenCalled();

    // Toggling `enabled` from false -> true while active must not trigger a spurious resume refetch.
    view.rerender(
      <>
        <PollConsumer label="tab-a" enabled={false} onResume={onResumeA} />
        <PollConsumer label="tab-b" onResume={onResumeB} />
      </>,
    );
    expect(screen.getByTestId("tab-a").textContent).toBe("false");
    view.rerender(
      <>
        <PollConsumer label="tab-a" enabled onResume={onResumeA} />
        <PollConsumer label="tab-b" onResume={onResumeB} />
      </>,
    );
    expect(screen.getByTestId("tab-a").textContent).toBe("60000");
    expect(onResumeA).toHaveBeenCalledTimes(1);

    // Rapid hide/show flicker within 5s in the same tab is locally throttled.
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    visibility.mockReturnValue("visible");
    act(() => {
      vi.advanceTimersByTime(1_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(onResumeA).toHaveBeenCalledTimes(1);
    expect(onResumeB).toHaveBeenCalledTimes(1);

    // After the 5s local throttle window passes, returning from hidden fires onResume again.
    visibility.mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    visibility.mockReturnValue("visible");
    act(() => {
      vi.advanceTimersByTime(5_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(onResumeA).toHaveBeenCalledTimes(2);
    expect(onResumeB).toHaveBeenCalledTimes(2);
  });

  it("suspends idle timers and resume callbacks while disabled across idle/active cycles (#1482)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-15T12:00:00Z"));
    vi.resetModules();

    const { useIdlePollInterval, resetUserActivityForTest } = await import(
      "./use-idle-poll"
    );
    const onResume = vi.fn();

    function Probe({ enabled }: { enabled: boolean }) {
      const interval = useIdlePollInterval({
        enabled,
        activeIntervalMs: 60_000,
        idleAfterMs: 10_000,
        onResume,
      });
      return <output data-testid="interval">{String(interval)}</output>;
    }

    const view = render(<Probe enabled />);
    expect(screen.getByTestId("interval").textContent).toBe("60000");

    // Go idle while enabled, then disable (e.g. dialog closed while user was idle).
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("interval").textContent).toBe("false");

    view.rerender(<Probe enabled={false} />);
    expect(vi.getTimerCount()).toBe(0);

    // User resumes activity while disabled -> zero resume callbacks and zero timers scheduled.
    act(() => {
      resetUserActivityForTest(Date.now());
    });
    expect(onResume).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Re-enabling while active must not fire a spurious resume callback from the stale pre-disable idle state.
    view.rerender(<Probe enabled />);
    expect(screen.getByTestId("interval").textContent).toBe("60000");
    expect(onResume).not.toHaveBeenCalled();

    // Subsequent genuine idle -> active transition while enabled still fires onResume once.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("interval").textContent).toBe("false");
    act(() => {
      resetUserActivityForTest(Date.now());
    });
    expect(onResume).toHaveBeenCalledTimes(1);
  });
});
