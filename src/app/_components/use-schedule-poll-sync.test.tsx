// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS,
  SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS,
  WorkspacePanelVisibilityProvider,
  useSchedulePollSync,
} from "./use-schedule-poll-sync";

const mocks = vi.hoisted(() => ({
  invalidateAgenda: vi.fn(),
  invalidateHistory: vi.fn(),
  invalidateCalendar: vi.fn(),
  invalidateInterviews: vi.fn(),
  invalidateMeetings: vi.fn(),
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
      },
      personalSchedule: {
        interviews: { invalidate: mocks.invalidateInterviews },
        meetings: { invalidate: mocks.invalidateMeetings },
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

    // Server sends SSE `ready` -> periodic polling halts completely for 15 minutes!
    await act(async () => {
      for (const cb of listeners.get("ready") ?? []) cb();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Server pushes `change` -> immediate fingerprint check invalidates ONLY agenda!
    await act(async () => {
      for (const cb of listeners.get("change") ?? []) cb();
      await vi.advanceTimersByTimeAsync(0);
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
});
