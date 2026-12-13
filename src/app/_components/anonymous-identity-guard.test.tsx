/** @vitest-environment jsdom */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navMocks = vi.hoisted(() => ({
  pathname: "/",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => navMocks.pathname,
}));

import { AnonymousIdentityGuard } from "./anonymous-identity-guard";

type DeferredResponse = {
  resolve: (value: {
    ok: boolean;
    status: number;
    headers: Headers;
    json: () => Promise<unknown>;
  }) => void;
  signal: AbortSignal;
};

describe("AnonymousIdentityGuard", () => {
  const reloadSpy = vi.fn();
  const originalLocation = window.location;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    navMocks.pathname = "/";
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("aborts prior in-flight request on rapid pathname changes and ignores stale resolutions", async () => {
    const requests: DeferredResponse[] = [];
    const fetchMock = vi.fn(
      (_url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) =>
        new Promise((resolve) => {
          requests.push({
            resolve,
            signal: init!.signal!,
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<AnonymousIdentityGuard />);
    expect(fetchMock).not.toHaveBeenCalled();

    // First client-side navigation starts an AbortController-tracked request.
    navMocks.pathname = "/about";
    rerender(<AnonymousIdentityGuard />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requests[0]!.signal.aborted).toBe(false);

    // Rapid second navigation aborts the first request and starts a clean replacement.
    navMocks.pathname = "/privacy";
    rerender(<AnonymousIdentityGuard />);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(requests[1]!.signal.aborted).toBe(false);

    // A late resolution of the aborted first request must NOT update etagRef or reload!
    await act(async () => {
      requests[0]!.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"stale-etag"' }),
        json: async () => ({ identity: "user-123" }),
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    // Resolving the active request as anonymous records its ETag without reloading.
    await act(async () => {
      requests[1]!.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ etag: '"fresh-etag"' }),
        json: async () => ({ identity: "anonymous" }),
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    // Subsequent focus wake uses the fresh ETag (not the aborted request's stale ETag).
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]![1]).toMatchObject({
      headers: { "If-None-Match": '"fresh-etag"' },
    });
  });

  it("deduplicates wake checks against an in-flight navigation check and enforces the 10s timeout", async () => {
    const requests: DeferredResponse[] = [];
    const fetchMock = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          requests.push({
            resolve,
            signal,
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<AnonymousIdentityGuard />);

    navMocks.pathname = "/help";
    rerender(<AnonymousIdentityGuard />);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Focus/visibility wake while navigation check is in flight deduplicates via inFlightRef.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 10s timeout aborts the hung navigation request and clears inFlightRef for future checks.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(requests[0]!.signal.aborted).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("aborts in-flight navigation requests on unmount and suppresses late window.location.reload()", async () => {
    let resolveJson!: (val: unknown) => void;
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) => {
        capturedSignal = init?.signal;
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: () =>
            new Promise((resolve) => {
              resolveJson = resolve;
            }),
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    const { rerender, unmount } = render(<AnonymousIdentityGuard />);

    navMocks.pathname = "/signin";
    rerender(<AnonymousIdentityGuard />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unmount while `response.json()` is still pending.
    unmount();
    expect(capturedSignal?.aborted).toBe(true);

    // Late non-anonymous JSON resolution after unmount must NOT trigger reload!
    await act(async () => {
      resolveJson({ identity: "signed-in-user" });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("reloads when a navigation identity check reveals a signed-in session", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ identity: "user-42" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(<AnonymousIdentityGuard />);
    navMocks.pathname = "/about";
    rerender(<AnonymousIdentityGuard />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
});
