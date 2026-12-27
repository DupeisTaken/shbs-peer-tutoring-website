// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
  SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS,
  SSE_CHANGE_JITTER_MAX_MS,
  SSE_CHANGE_JITTER_MIN_MS,
  SSE_FOLLOWER_LEASE_MS,
  SSE_POLL_RETRY_BASE_MS,
  SSE_SERVER_HEARTBEAT_TIMEOUT_MS,
  WorkspacePanelVisibilityProvider,
  isSseChangeRelevant,
  useSchedulePollSync,
} from "./use-schedule-poll-sync";

const mocks = vi.hoisted(() => ({
  invalidateAgenda: vi.fn(),
  invalidateHistory: vi.fn(),
  invalidateCalendar: vi.fn(),
  invalidateProgramCalendar: vi.fn(),
  invalidateInterviews: vi.fn(),
  invalidateTutorInterviews: vi.fn(),
  invalidateMeetings: vi.fn(),
  invalidateMeetingDetail: vi.fn(),
  invalidateTutorMeetings: vi.fn(),
  invalidateTutorMeetingPeriods: vi.fn(),
  invalidateTutorMeetingRecords: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      sessionPlanning: {
        agenda: { invalidate: mocks.invalidateAgenda },
        history: { invalidate: mocks.invalidateHistory },
      },
      program: {
        schoolCalendar: { invalidate: mocks.invalidateCalendar },
        calendar: { invalidate: mocks.invalidateProgramCalendar },
      },
      personalSchedule: {
        interviews: { invalidate: mocks.invalidateInterviews },
        meetings: { invalidate: mocks.invalidateMeetings },
        meetingDetail: { invalidate: mocks.invalidateMeetingDetail },
      },
      tutor: {
        myInterviews: { invalidate: mocks.invalidateTutorInterviews },
        myMeetings: { invalidate: mocks.invalidateTutorMeetings },
        meetingPeriods: { invalidate: mocks.invalidateTutorMeetingPeriods },
        meetingRecords: { invalidate: mocks.invalidateTutorMeetingRecords },
      },
    }),
  },
}));

function Harness(props: Parameters<typeof useSchedulePollSync>[0]) {
  useSchedulePollSync(props);
  return null;
}

function jsonResponse(body: Record<string, string>, etag: string) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ etag }),
    json: async () => body,
  };
}

function notModifiedResponse(etag: string) {
  return {
    ok: false,
    status: 304,
    headers: new Headers({ etag }),
    json: async () => {
      throw new Error("304 has no body");
    },
  };
}

describe("useSchedulePollSync (ETag 304, adaptive backoff, cross-tab sync)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-26T08:00:00Z"));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends If-None-Match (304 = 0 invalidations), backs off while idle, and invalidates only changed buckets", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m1" }, '"etag-1"'),
      )
      .mockResolvedValueOnce(notModifiedResponse('"etag-1"'))
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c2", i: "i1", m: "m1" }, '"etag-2"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c2", i: "i1", m: "m2" }, '"etag-3"'),
      );
    vi.stubGlobal("fetch", fetchMock);

    const verifiedEvents = vi.fn();
    window.addEventListener("session-identity-verified", verifiedEvents);

    render(
      <Harness
        role="tutor"
        includeRecurringSchedule
        includeInterviews
        includeMeetings
      />,
    );

    // Initial baseline fetch establishes ETag without invalidating queries.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/schedule-fingerprint?role=tutor&r=1&i=1&m=1",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(verifiedEvents).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();

    // After 60s (still within active window), sends If-None-Match and handles 304.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({
      headers: { "If-None-Match": '"etag-1"' },
    });
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateCalendar).not.toHaveBeenCalled();

    // Now untouched >2m -> backs off to 60s, then 120s, then 300s ceiling.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Calendar flipped from c1 -> c2: ONLY calendar invalidates!
    expect(mocks.invalidateCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).not.toHaveBeenCalled();

    // Next idle step is 120s: at 60s, no fetch yet!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // At 120s total, 4th fetch fires and flips only meetings!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    // Next backoff step is 300s, so session-identity deferral must exceed 300s (no 120s timer leak).
    const lastVerifiedEvent: unknown = verifiedEvents.mock.calls.at(-1)?.[0];
    expect(lastVerifiedEvent).toBeInstanceOf(CustomEvent);
    expect((lastVerifiedEvent as CustomEvent<{ deferMs: number }>).detail.deferMs).toBe(
      SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS + 15_000,
    );

    // Next idle step hits the 300s ceiling: at 180s still no fetch.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // User interacts after being idle -> immediate catch-up fetch!
    fetchMock.mockResolvedValueOnce(notModifiedResponse('"etag-3"'));
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS).toBe(300_000);

    window.removeEventListener("session-identity-verified", verifiedEvents);
  });

  it("pauses polling when workspace panel is hidden and polls immediately on return", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ a: "a1", c: "c1" }, '"t1"'));
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <WorkspacePanelVisibilityProvider visible={false}>
        <Harness role="tutee" />
      </WorkspacePanelVisibilityProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness role="tutee" />
      </WorkspacePanelVisibilityProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("dispatches session-identity-invalidated on 401 and suppresses denied bucket invalidations", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m1" }, '"e1"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a2", c: "c1", i: "i2", m: "m2" }, '"e2"'),
      )
      .mockResolvedValueOnce({ ok: false, status: 401, headers: new Headers() });
    vi.stubGlobal("fetch", fetchMock);

    const invalidatedSpy = vi.fn();
    window.addEventListener("session-identity-invalidated", invalidatedSpy);

    render(
      <Harness
        role="tutor"
        includeInterviews
        includeMeetings
        suppressAgenda
        suppressInterviews
      />,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(invalidatedSpy).toHaveBeenCalledTimes(1);

    window.removeEventListener("session-identity-invalidated", invalidatedSpy);
  });

  it("suspends periodic polling while SSE is live, reacts instantly to change push, and handles auth-revoked", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const listeners = new Map<string, Set<() => void>>();
    const closeSpy = vi.fn();
    class FakeEventSource {
      onerror: (() => void) | null = null;
      constructor(public url: string) {}
      addEventListener(type: string, cb: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      }
      close() {
        closeSpy();
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const invalidatedSpy = vi.fn();
    window.addEventListener("session-identity-invalidated", invalidatedSpy);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Server sends SSE `ready` and named `heartbeat` frames every 50s -> periodic
    // polling stays suspended for 15 minutes while identity verification is bounded.
    const verifiedEvents = vi.fn();
    window.addEventListener("session-identity-verified", verifiedEvents);
    await act(async () => {
      for (const cb of listeners.get("ready") ?? []) cb();
      for (let i = 0; i < 18; i++) {
        await vi.advanceTimersByTimeAsync(50_000);
        for (const cb of listeners.get("heartbeat") ?? []) cb();
      }
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(verifiedEvents).toHaveBeenCalled();
    for (const [ev] of verifiedEvents.mock.calls) {
      expect((ev as CustomEvent<{ deferMs: number }>).detail.deferMs).toBeLessThanOrEqual(
        SSE_SERVER_HEARTBEAT_TIMEOUT_MS,
      );
    }
    window.removeEventListener("session-identity-verified", verifiedEvents);

    // Server pushes `change` -> jittered fingerprint check invalidates ONLY agenda!
    await act(async () => {
      for (const cb of listeners.get("change") ?? []) cb();
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateCalendar).not.toHaveBeenCalled();

    // Server pushes `auth-revoked` -> closes SSE & triggers instant identity invalidation!
    await act(async () => {
      for (const cb of listeners.get("auth-revoked") ?? []) cb();
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(invalidatedSpy).toHaveBeenCalledTimes(1);

    window.removeEventListener("session-identity-invalidated", invalidatedSpy);
  });

  it("does not deadlock polling on url or active transitions while a fetch is in flight, and resets ETag/baseline across URL changes", async () => {
    let resolveFirst!: (val: unknown) => void;
    const signals: AbortSignal[] = [];
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) => {
          if (init?.signal) signals.push(init.signal);
          return new Promise((resolve) => {
            resolveFirst = resolve;
          });
        },
      )
      .mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) => {
          if (init?.signal) signals.push(init.signal);
          return Promise.resolve(
            jsonResponse({ a: "a1", c: "c1", i: "i1" }, '"etag-with-i"'),
          );
        },
      )
      .mockImplementationOnce(
        (_url: string, init?: { signal?: AbortSignal }) => {
          if (init?.signal) signals.push(init.signal);
          return Promise.resolve(
            jsonResponse({ a: "a2", c: "c1" }, '"etag-no-i"'),
          );
        },
      );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness role="tutor" includeInterviews={false} />
      </WorkspacePanelVisibilityProvider>,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Change URL while first fetch is still in flight -> aborts first and immediately polls new URL.
    rerender(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness role="tutor" includeInterviews={true} />
      </WorkspacePanelVisibilityProvider>,
    );
    expect(signals[0]?.aborted).toBe(true);

    // Settle the aborted prior fetch asynchronously; it must NOT interfere with the new effect.
    await act(async () => {
      resolveFirst(jsonResponse({ a: "stale", c: "stale" }, '"etag-stale"'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "/api/schedule-fingerprint?role=tutor&i=1",
    );
    expect(fetchMock.mock.calls[1]![1]).not.toHaveProperty("headers");

    // Flip active false -> true while polling on a changed URL -> clears old ETag & baseline!
    rerender(
      <WorkspacePanelVisibilityProvider visible={false}>
        <Harness role="tutor" includeInterviews={false} />
      </WorkspacePanelVisibilityProvider>,
    );
    rerender(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness role="tutor" includeInterviews={false} />
      </WorkspacePanelVisibilityProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]![0]).toBe(
      "/api/schedule-fingerprint?role=tutor",
    );
    // Stale `"etag-with-i"` from the prior URL must NOT be sent as If-None-Match.
    expect(fetchMock.mock.calls[2]![1]).not.toHaveProperty("headers");
    // Baseline was reset on URL switch, so `a2` vs prior URL's `a1` must NOT trigger spurious invalidation.
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();

    // Polling timer remains alive (no deadlock) after the transition.
    fetchMock.mockResolvedValueOnce(notModifiedResponse('"etag-no-i"'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("stops suppressing session-identity checks and falls back to polling on a half-open SSE stream", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(notModifiedResponse('"etag-1"'));
    vi.stubGlobal("fetch", fetchMock);

    const listeners = new Map<string, Set<() => void>>();
    const closeSpy = vi.fn();
    let createdCount = 0;
    class FakeEventSource {
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        createdCount++;
      }
      addEventListener(type: string, cb: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      }
      close() {
        closeSpy();
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const verifiedEvents = vi.fn();
    window.addEventListener("session-identity-verified", verifiedEvents);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    verifiedEvents.mockClear();

    // Server sends `ready`, then goes completely silent (half-open TCP/proxy).
    await act(async () => {
      for (const cb of listeners.get("ready") ?? []) cb();
    });
    expect(verifiedEvents).toHaveBeenCalledTimes(1);
    verifiedEvents.mockClear();

    // Advancing just shy of the liveness timeout emits ZERO blind identity-verified events.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SSE_SERVER_HEARTBEAT_TIMEOUT_MS - 1_000);
    });
    expect(verifiedEvents).not.toHaveBeenCalled();
    expect(closeSpy).not.toHaveBeenCalled();

    // At the liveness timeout, leader closes the half-open SSE stream and resumes polling immediately.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(createdCount).toBe(1);

    // Reconnect attempt fires after retry backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(createdCount).toBe(2);

    window.removeEventListener("session-identity-verified", verifiedEvents);
  });

  it("expires follower SSE lease after a silent leader crash, resumes polling, and re-elects via navigator.locks", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'));
    vi.stubGlobal("fetch", fetchMock);

    // Mock BroadcastChannel so we can inject remote leader messages.
    const channels: FakeBroadcastChannel[] = [];
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    // Leader initially holds the Web Lock; simulate lock release upon crash.
    let lockAvailable = false;
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn(
          (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => unknown,
          ) => Promise.resolve(cb(lockAvailable ? {} : null)),
        ),
      },
    });

    let eventSourceOpened = 0;
    class FakeEventSource {
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        eventSourceOpened++;
      }
      addEventListener = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(eventSourceOpened).toBe(0);

    // Remote leader broadcasts live status with lease; follower pauses polling.
    const followerChannel = channels[0]!;
    await act(async () => {
      followerChannel.onmessage?.(
        new MessageEvent("message", {
          data: {
            type: "sse-status",
            live: true,
            leaseMs: SSE_FOLLOWER_LEASE_MS,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    // Polling stays paused while lease is active.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Leader crashes silently (browser releases Web Lock, no `live: false` sent).
    lockAvailable = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SSE_FOLLOWER_LEASE_MS - SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
      );
    });
    // Follower lease expired: re-elected as SSE leader AND immediately ran catch-up poll!
    expect(eventSourceOpened).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: originalLocks,
    });
  });

  it("runs catch-up poll when a same-URL follower promotes after leader closes mid-poll (#1218)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'))
      .mockResolvedValueOnce(notModifiedResponse('"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: FakeBroadcastChannel[] = [];
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    let lockAvailable = false;
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn(
          (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => unknown,
          ) => Promise.resolve(cb(lockAvailable ? {} : null)),
        ),
      },
    });

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const followerChannel = channels[0]!;
      // Remote leader establishes live SSE and broadcasts a same-URL change push.
      await act(async () => {
        followerChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-status",
              live: true,
              leaseMs: SSE_FOLLOWER_LEASE_MS,
            },
          }),
        );
        followerChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutee",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
      });
      // Still coalesced while leader's poll is in flight.
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Leader closes before broadcasting `fp`, releasing the lock and announcing offline.
      lockAvailable = true;
      await act(async () => {
        followerChannel.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: false },
          }),
        );
        // Even if the promoted leader immediately receives `ready`, the pending catch-up poll completes!
        sources[0]?.emit("ready");
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sources).toHaveLength(1);
      // Baseline (a1), immediate leader-loss catch-up (a2), and post-ready reconciliation (304).
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("retries transient leader 5xx fingerprint failures while SSE remains live (#1218)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers(),
      })
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(<Harness role="tutor" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sources).toHaveLength(1);

    // Server sends ready + change while SSE is live; jittered poll hits transient 503.
    await act(async () => {
      sources[0]!.emit("ready");
      sources[0]!.emit("change");
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();

    // Bounded retry fires even though SSE is still live, and applies the remote change.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SSE_POLL_RETRY_BASE_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
  });

  it("reconciles missed changes after a brief visibility hide and SSE reconnect without duplicate polls (#1484)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m1" }, '"etag-1"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m2" }, '"etag-2"'),
      );
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    try {
      render(
        <Harness
          role="tutor"
          includeRecurringSchedule
          includeInterviews
          includeMeetings
        />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sources).toHaveLength(1);

      await act(async () => {
        sources[0]!.emit("ready");
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Hide the tab for 10 seconds (well under the 60s fingerprint interval).
      await act(async () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(sources[0]!.close).toHaveBeenCalledTimes(1);

      // Restore visibility (with back-to-back focus event like real browsers),
      // then deliver ready + 18 healthy heartbeats 50 seconds apart (15 minutes).
      await act(async () => {
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
        sources[1]?.emit("ready");
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 18; i++) {
          await vi.advanceTimersByTimeAsync(50_000);
          sources[1]?.emit("heartbeat");
        }
      });

      // Exactly one catch-up poll reconciles the missed meeting change; no duplicate poll!
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateTutorMeetings).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
      expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", visibilityDescriptor);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
    }
  });

  it("reconciles missed changes after a brief SSE transport error and reconnect (#1484)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(<Harness role="tutor" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      sources[0]!.emit("ready");
    });

    // Brief transport error after 10s; reconnect happens at 30s before the 60s fallback poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      sources[0]!.onerror?.();
      await vi.advanceTimersByTimeAsync(30_000);
      sources[1]?.emit("ready");
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(50_000);
        sources[1]?.emit("heartbeat");
      }
    });

    expect(sources).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateCalendar).not.toHaveBeenCalled();
  });

  it("invalidates sibling tutor dashboard task readers and program calendar notices on changed fingerprints (#1497)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m1" }, '"etag-1"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c2", i: "i1", m: "m1" }, '"etag-2"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c2", i: "i2", m: "m1" }, '"etag-3"'),
      )
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c2", i: "i2", m: "m2" }, '"etag-4"'),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness
          role="tutor"
          includeRecurringSchedule
          includeInterviews
          includeMeetings
        />
      </WorkspacePanelVisibilityProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1) Program calendar change refreshes both schoolCalendar and program.calendar notices.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(mocks.invalidateCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateProgramCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateTutorMeetings).not.toHaveBeenCalled();
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();

    // 2) Interview vote/tally change refreshes both personalSchedule.interviews and tutor.myInterviews.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS);
    });
    expect(mocks.invalidateInterviews).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorInterviews).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorMeetings).not.toHaveBeenCalled();
    expect(mocks.invalidateProgramCalendar).toHaveBeenCalledTimes(1);

    // 3) Returning to the panel after a meeting creation refreshes personalSchedule and tutor meeting readers.
    rerender(
      <WorkspacePanelVisibilityProvider visible={false}>
        <Harness
          role="tutor"
          includeRecurringSchedule
          includeInterviews
          includeMeetings
        />
      </WorkspacePanelVisibilityProvider>,
    );
    rerender(
      <WorkspacePanelVisibilityProvider visible={true}>
        <Harness
          role="tutor"
          includeRecurringSchedule
          includeInterviews
          includeMeetings
        />
      </WorkspacePanelVisibilityProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mocks.invalidateMeetings).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateMeetingDetail).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorMeetings).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorMeetingPeriods).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorMeetingRecords).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateTutorInterviews).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateAgenda).not.toHaveBeenCalled();
  });

  it("reconciles post-poll blind gap when SSE reconnects after a longer outage and honors suppress flags on sibling readers (#1484, #1497)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ a: "a1", c: "c1", i: "i1", m: "m1" }, '"etag-1"'),
      )
      .mockResolvedValueOnce(notModifiedResponse('"etag-1"'))
      .mockResolvedValueOnce(
        jsonResponse({ a: "a2", c: "c1", i: "i2", m: "m2" }, '"etag-2"'),
      );
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(
      <Harness
        role="tutor"
        includeInterviews
        includeMeetings
        suppressInterviews
        suppressMeetings
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      sources[0]!.emit("ready");
    });

    // Transport drops at t=10s; first reconnect at t=40s ALSO fails -> fallback poll runs at t=70s (304).
    // Then SSE reconnects at t=100s (60s retry step) and receives `ready` -> must reconcile the 30s gap since t=70s!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      sources[0]!.onerror?.();
      await vi.advanceTimersByTimeAsync(30_000);
      sources[1]!.onerror?.();
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      sources[2]!.emit("ready");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sources).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
    // Denied/suppressed interview & meeting buckets must NOT invalidate sibling tutor readers.
    expect(mocks.invalidateInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateTutorInterviews).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetings).not.toHaveBeenCalled();
    expect(mocks.invalidateMeetingDetail).not.toHaveBeenCalled();
    expect(mocks.invalidateTutorMeetings).not.toHaveBeenCalled();
    expect(mocks.invalidateTutorMeetingPeriods).not.toHaveBeenCalled();
    expect(mocks.invalidateTutorMeetingRecords).not.toHaveBeenCalled();
  });

  it("reconciles on visibility return even if a hidden tab received a leader fp broadcast before the leader disconnected (#1484)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a3", c: "c1" }, '"etag-3"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: FakeBroadcastChannel[] = [];
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const visibilityDescriptor = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "visibilityState",
    );
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });

    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Hide tab -> blind interval begins.
      await act(async () => {
        visibility = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(5_000);
        // Remote leader broadcasts an intermediate fp while we are hidden, then closes.
        channels[0]?.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "fp",
              key: "/api/schedule-fingerprint?role=tutee",
              fp: { a: "a2", c: "c1" },
              etag: '"etag-2"',
              at: Date.now(),
            },
          }),
        );
        channels[0]?.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: false },
          }),
        );
        await vi.advanceTimersByTimeAsync(5_000);
      });

      // Return visible within 10s -> must still run a catch-up poll to pick up a3!
      await act(async () => {
        visibility = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
        sources.at(-1)?.emit("ready");
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(2);
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, "visibilityState", visibilityDescriptor);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
    }
  });

  it("queues a post-ready resync when SSE reconnects while a pre-reconnect fallback poll is still in flight (#1484)", async () => {
    let resolveFallback!: (val: unknown) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFallback = resolve;
          }),
      )
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<() => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn((type: string, cb: () => void) => {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      });
      emit(type: string) {
        for (const cb of this.listeners.get(type) ?? []) cb();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      sources[0]!.emit("ready");
    });

    // Transport drops at t=10s; first reconnect at t=40s also errors; fallback poll starts at t=70s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      sources[0]!.onerror?.();
      await vi.advanceTimersByTimeAsync(30_000);
      sources[1]!.onerror?.();
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // While the t=70s fallback poll is STILL in flight, SSE reconnects at t=100s and emits ready!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      sources[2]!.emit("ready");
      // Pre-reconnect poll resolves with 304 -> must trigger queued post-ready resync!
      resolveFallback(notModifiedResponse('"etag-1"'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
  });

  it("filters irrelevant SSE change models, always polls on '*', jitters change frames, and never delays resync or auth-revoked", async () => {
    expect(
      isSseChangeRelevant("tutorMeeting,meetingAttendance", {
        includeInterviews: false,
        includeMeetings: false,
      }),
    ).toBe(false);
    expect(
      isSseChangeRelevant("tutorApplication,interviewVote,approvalRequest", {
        includeInterviews: false,
        includeMeetings: false,
      }),
    ).toBe(false);
    expect(
      isSseChangeRelevant("tutorMeeting", {
        includeInterviews: false,
        includeMeetings: true,
      }),
    ).toBe(true);
    expect(
      isSseChangeRelevant("interviewVote", {
        includeInterviews: true,
        includeMeetings: false,
      }),
    ).toBe(true);
    expect(
      isSseChangeRelevant("*", {
        includeInterviews: false,
        includeMeetings: false,
      }),
    ).toBe(true);
    expect(
      isSseChangeRelevant("tutorMeeting,sessionPlan", {
        includeInterviews: false,
        includeMeetings: false,
      }),
    ).toBe(true);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a3", c: "c1" }, '"etag-3"'));
    vi.stubGlobal("fetch", fetchMock);

    const sources: FakeEventSource[] = [];
    class FakeEventSource {
      onerror: (() => void) | null = null;
      listeners = new Map<string, Array<(event?: Event) => void>>();
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener = vi.fn(
        (type: string, cb: (event?: Event) => void) => {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        },
      );
      emit(type: string, data?: string) {
        const evt =
          data !== undefined ? new MessageEvent(type, { data }) : new Event(type);
        for (const cb of this.listeners.get(type) ?? []) cb(evt);
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    const invalidated = vi.fn();
    window.addEventListener("session-identity-invalidated", invalidated);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      sources[0]!.emit("ready");
      // Irrelevant meeting & interview models must NOT trigger any HTTP poll.
      sources[0]!.emit("change", "tutorMeeting,meetingAttendance");
      sources[0]!.emit("change", "tutorApplication,interviewVote");
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Wildcard '*' overflow token MUST poll, delayed by bounded randomized jitter [200..1200] ms.
    await act(async () => {
      sources[0]!.emit("change", "*");
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MIN_MS - 1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SSE_CHANGE_JITTER_MAX_MS - SSE_CHANGE_JITTER_MIN_MS + 1,
      );
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);

    // `resync` must poll immediately at t=0 without jitter.
    await act(async () => {
      sources[0]!.emit("resync");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(2);

    // `auth-revoked` must fire immediately at t=0 without jitter.
    await act(async () => {
      sources[0]!.emit("auth-revoked");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invalidated).toHaveBeenCalledTimes(1);
    window.removeEventListener("session-identity-invalidated", invalidated);
  });

  it("keeps cross-tab jitter and coalescing intact across successive sse-status + sse-change pairs (<200ms apart) for same-URL and different-URL followers", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: FakeBroadcastChannel[] = [];
    class FakeBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn(
          (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => unknown,
          ) => Promise.resolve(cb(null)),
        ),
      },
    });
    class FakeEventSource {
      onerror: (() => void) | null = null;
      addEventListener = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", FakeEventSource);

    try {
      // 1. Same-URL follower: successive sse-status + sse-change pairs must NOT trigger redundant polls.
      const sameUrlView = render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sameChannel = channels[0]!;
      await act(async () => {
        sameChannel.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        sameChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutee",
              data: "sessionPlan",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(50);
        sameChannel.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        sameChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutee",
              data: "pairing",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS * 2);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      sameUrlView.unmount();

      // 2. Different-URL follower: second sse-status + sse-change <200ms later must NOT bypass jitter.
      fetchMock.mockClear();
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
        .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const diffChannel = channels[1]!;

      await act(async () => {
        diffChannel.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        diffChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutor&m=1",
              data: "sessionPlan",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(50);
        // Second burst arrives 50ms later with sse-status: live=true -> must NOT fire immediately!
        diffChannel.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        diffChannel.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutor&m=1",
              data: "pairing",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MIN_MS - 51);
      });
      // Still within the 200ms jitter floor -> zero poll yet!
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Advancing past jitter ceiling fires ONE coalesced poll.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("filters recurring-only SSE models (pairing/pairingGroup/pairingTutee) when includeRecurringSchedule is false", async () => {
    expect(
      isSseChangeRelevant("pairing,pairingGroup,pairingTutee", {
        includeInterviews: false,
        includeMeetings: false,
        includeRecurringSchedule: false,
      }),
    ).toBe(false);
    expect(
      isSseChangeRelevant("pairing", {
        includeInterviews: false,
        includeMeetings: false,
        includeRecurringSchedule: true,
      }),
    ).toBe(true);
    expect(
      isSseChangeRelevant("pairing,sessionPlan", {
        includeInterviews: false,
        includeMeetings: false,
        includeRecurringSchedule: false,
      }),
    ).toBe(true);

    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'));
    vi.stubGlobal("fetch", fetchMock);
    const sources: LocalFakeES[] = [];
    class LocalFakeES {
      listeners = new Map<string, Set<(event: Event) => void>>();
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener(type: string, fn: (event: Event) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }
      emit(type: string, data?: string) {
        const evt =
          data === undefined
            ? new Event(type)
            : new MessageEvent(type, { data });
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      triggerError() {
        this.onerror?.();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", LocalFakeES);

    // Tutee hook ignores standalone pairing frames (poll-fingerprint SQL restricts pairing_agg to recurring tutors).
    const tuteeView = render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      sources[0]?.emit("ready");
      sources[0]?.emit("change", "pairing,pairingGroup,pairingTutee");
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS * 2);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    tuteeView.unmount();

    // Tutor hook with includeRecurringSchedule=true polls on pairing frames.
    fetchMock.mockClear();
    render(<Harness role="tutor" includeRecurringSchedule />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      sources[1]?.emit("ready");
      sources[1]?.emit("change", "pairing");
      await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("preserves a pending change across SSE disconnect even when an older baseline poll resolves after the change arrived", async () => {
    let resolveBaseline!: (value: ReturnType<typeof jsonResponse>) => void;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
            resolveBaseline = resolve;
          }),
      )
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const sources: LocalFakeES[] = [];
    class LocalFakeES {
      listeners = new Map<string, Set<(event: Event) => void>>();
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener(type: string, fn: (event: Event) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }
      emit(type: string, data?: string) {
        const evt =
          data === undefined
            ? new Event(type)
            : new MessageEvent(type, { data });
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      triggerError() {
        this.onerror?.();
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", LocalFakeES);

    render(<Harness role="tutee" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 1. SSE is ready and delivers a relevant change while the baseline poll is STILL in flight.
    await act(async () => {
      sources[0]?.emit("ready");
      sources[0]?.emit("change", "sessionPlan");
      await vi.advanceTimersByTimeAsync(20);
    });

    // 2. Old baseline poll resolves with pre-change data (must NOT mark the newer change covered!).
    await act(async () => {
      resolveBaseline(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'));
      await vi.advanceTimersByTimeAsync(20);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. SSE disconnects before jitter expires -> must immediately run catch-up poll instead of waiting 30s/60s!
    await act(async () => {
      sources[0]?.triggerError();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
  });

  it("cancels a follower's pending jittered poll when a faster peer on the same URL broadcasts a fresh fp, but keeps jitter on stale fp", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a3", c: "c1" }, '"etag-3"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: SharedBroadcastChannel[] = [];
    class SharedBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const peer of channels) {
          if (peer !== this) {
            peer.onmessage?.(new MessageEvent("message", { data }));
          }
        }
      }
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", SharedBroadcastChannel);

    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn((_name: string, _opts: unknown, cb: (lock: null) => void) => {
          cb(null);
          return Promise.resolve();
        }),
      },
    });
    // First follower gets minimum jitter (200ms); second follower gets maximum jitter (1200ms).
    const randomSpy = vi
      .spyOn(Math, "random")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.999)
      .mockReturnValueOnce(0.999);

    try {
      // Two followers share URL B (`/api/schedule-fingerprint?role=tutee`), distinct from remote leader URL A.
      const follower1 = render(<Harness role="tutee" />);
      const follower2 = render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const changeEvent = {
        type: "sse-change",
        key: "/api/schedule-fingerprint?role=tutor&m=1",
        data: "sessionPlan",
      };
      const statusEvent = {
        type: "sse-status",
        live: true,
        leaseMs: SSE_FOLLOWER_LEASE_MS,
      };
      await act(async () => {
        for (const ch of channels) {
          ch.onmessage?.(new MessageEvent("message", { data: statusEvent }));
          ch.onmessage?.(new MessageEvent("message", { data: changeEvent }));
        }
        // Advance past follower 1's 200ms jitter so follower 1 fetches and broadcasts fresh fp to follower 2.
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MIN_MS + 50);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Advance past follower 2's 1200ms jitter -> follower 2 must NOT make a redundant 4th fetch!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS * 2);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Now test that a STALE fp (timestamp predating the change) does NOT cancel follower 2's jitter!
      follower1.unmount();
      const staleAt = Date.now() - 500;
      await act(async () => {
        channels[1]?.onmessage?.(new MessageEvent("message", { data: changeEvent }));
        await vi.advanceTimersByTimeAsync(50);
        channels[1]?.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "fp",
              key: "/api/schedule-fingerprint?role=tutee",
              fp: { a: "a2", c: "c1" },
              etag: '"etag-2"',
              at: staleAt,
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS + 100);
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      follower2.unmount();
    } finally {
      randomSpy.mockRestore();
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("does not let a stale cross-tab fp cancel pollRetryTimer after a failed jittered poll", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: new Headers(),
        json: async () => ({}),
      })
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: LocalBroadcastChannel[] = [];
    class LocalBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", LocalBroadcastChannel);

    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn((_name: string, _opts: unknown, cb: (lock: null) => void) => {
          cb(null);
          return Promise.resolve();
        }),
      },
    });
    vi.stubGlobal(
      "EventSource",
      class MockES {
        onerror: (() => void) | null = null;
        addEventListener = vi.fn();
        close = vi.fn();
      },
    );

    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const ch = channels[0]!;
      const staleAt = Date.now() - 500;

      // Leader is live and broadcasts a relevant change from another URL -> jittered poll fails with 503.
      await act(async () => {
        ch.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        ch.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutor&m=1",
              data: "sessionPlan",
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(SSE_CHANGE_JITTER_MAX_MS + 10);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // A stale peer fp (predating the change) arrives while pollRetryTimer is armed -> must NOT cancel retry!
      await act(async () => {
        ch.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "fp",
              key: "/api/schedule-fingerprint?role=tutee",
              fp: { agenda: "a1", calendar: "c1" },
              etag: '"etag-1"',
              at: staleAt,
            },
          }),
        );
        await vi.advanceTimersByTimeAsync(SSE_POLL_RETRY_BASE_MS + 50);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("preserves sseReconnecting across leader promotion when a catch-up poll runs immediately on leader loss", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ a: "a0", c: "c1" }, '"etag-0"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'))
      .mockResolvedValueOnce(jsonResponse({ a: "a2", c: "c1" }, '"etag-2"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: LocalBroadcastChannel[] = [];
    class LocalBroadcastChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      constructor(public name: string) {
        channels.push(this);
      }
      postMessage = vi.fn();
      close = vi.fn();
    }
    vi.stubGlobal("BroadcastChannel", LocalBroadcastChannel);

    const sources: LocalFakeES[] = [];
    class LocalFakeES {
      listeners = new Map<string, Set<(event: Event) => void>>();
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        sources.push(this);
      }
      addEventListener(type: string, fn: (event: Event) => void) {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }
      emit(type: string, data?: string) {
        const evt =
          data === undefined
            ? new Event(type)
            : new MessageEvent(type, { data });
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      close = vi.fn();
    }
    vi.stubGlobal("EventSource", LocalFakeES);

    let grantLock = false;
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn(
          (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => unknown,
          ) => Promise.resolve(cb(grantLock ? {} : null)),
        ),
      },
    });

    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const ch = channels[0]!;

      // Follower receives live status + pending same-URL change, then leader disconnects.
      grantLock = true;
      await act(async () => {
        ch.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: true, leaseMs: SSE_FOLLOWER_LEASE_MS },
          }),
        );
        ch.onmessage?.(
          new MessageEvent("message", {
            data: {
              type: "sse-change",
              key: "/api/schedule-fingerprint?role=tutee",
              data: "sessionPlan",
            },
          }),
        );
        ch.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: false },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
      });
      // Immediate catch-up poll fetched a1 and replacement leader EventSource opened.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(sources).toHaveLength(1);

      // Replacement leader stream reaches `ready` after gap -> must still reconcile a2!
      await act(async () => {
        sources[0]!.emit("ready");
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(mocks.invalidateAgenda).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("retries Web Lock acquisition briefly on sse-status: live=false so leader-release IPC delay never strands followers off SSE", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'));
    vi.stubGlobal("fetch", fetchMock);

    const channels: Array<{
      onmessage: ((event: MessageEvent<unknown>) => void) | null;
      postMessage: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    class FakeChannel {
      onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
      postMessage = vi.fn();
      close = vi.fn();
      constructor() {
        channels.push(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", FakeChannel);

    let lockAttempts = 0;
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: vi.fn(
          (
            _name: string,
            _opts: unknown,
            cb: (lock: object | null) => unknown,
          ) => {
            lockAttempts += 1;
            // Fail initial mount attempt AND immediate failover attempt (simulating
            // Chromium 5ms IPC lock-release lag), then grant on the 30ms failover retry.
            const granted = lockAttempts >= 3 ? {} : null;
            return Promise.resolve(cb(granted));
          },
        ),
      },
    });

    const sources: Array<{ close: ReturnType<typeof vi.fn> }> = [];
    class LocalFakeES {
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor() {
        sources.push(this);
      }
      addEventListener = vi.fn();
    }
    vi.stubGlobal("EventSource", LocalFakeES);

    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sources).toHaveLength(0);

      await act(async () => {
        channels[0]?.onmessage?.(
          new MessageEvent("message", {
            data: { type: "sse-status", live: false },
          }),
        );
        await vi.advanceTimersByTimeAsync(0);
      });
      // Still contended immediately; after the 30ms failover retry it acquires leadership!
      expect(sources).toHaveLength(0);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(35);
      });
      expect(sources).toHaveLength(1);
    } finally {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: originalLocks,
      });
    }
  });

  it("does not perpetually emit session-identity-verified on SSE heartbeat frames", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ a: "a1", c: "c1" }, '"etag-1"'));
    vi.stubGlobal("fetch", fetchMock);

    const listeners = new Map<string, Array<() => void>>();
    class HeartbeatFakeES {
      onerror: (() => void) | null = null;
      close = vi.fn();
      addEventListener(type: string, cb: () => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      }
    }
    vi.stubGlobal("EventSource", HeartbeatFakeES);

    const verifiedEvents = vi.fn();
    window.addEventListener("session-identity-verified", verifiedEvents);
    try {
      render(<Harness role="tutee" />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      verifiedEvents.mockClear();

      // Cookie-authenticated `ready` emits once; subsequent server `heartbeat` pushes must NOT.
      await act(async () => {
        for (const cb of listeners.get("ready") ?? []) cb();
      });
      expect(verifiedEvents).toHaveBeenCalledTimes(1);
      verifiedEvents.mockClear();

      await act(async () => {
        for (const cb of listeners.get("heartbeat") ?? []) cb();
        for (const cb of listeners.get("heartbeat") ?? []) cb();
      });
      expect(verifiedEvents).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("session-identity-verified", verifiedEvents);
    }
  });
});
