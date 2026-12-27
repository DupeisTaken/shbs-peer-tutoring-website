import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_TAB_ID,
  SESSION_IDENTITY_CHANNEL,
  broadcastSessionInvalidated,
  clearLocalSignOutInProgress,
  isLocalSignOutInProgress,
  isNextRedirectError,
  markLocalSignOutInProgress,
  onLocalSignOutFailed,
} from "./client-server-action";

afterEach(() => {
  clearLocalSignOutInProgress();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("isNextRedirectError", () => {
  it("detects Next.js redirect and HTTP access fallback control-flow errors", () => {
    expect(
      isNextRedirectError(
        Object.assign(new Error("NEXT_REDIRECT"), {
          digest: "NEXT_REDIRECT;replace;/dashboard;307;",
        }),
      ),
    ).toBe(true);
    expect(
      isNextRedirectError({ digest: "NEXT_REDIRECT;push;/signin;303;" }),
    ).toBe(true);
    expect(isNextRedirectError({ digest: "NEXT_REDIRECT" })).toBe(true);
    expect(isNextRedirectError({ digest: "NEXT_NOT_FOUND" })).toBe(true);
    expect(isNextRedirectError({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" })).toBe(
      true,
    );
    expect(isNextRedirectError({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" })).toBe(
      true,
    );
  });

  it("returns false for network, 5xx, and ordinary application errors", () => {
    expect(isNextRedirectError(new TypeError("Failed to fetch"))).toBe(false);
    expect(
      isNextRedirectError(
        Object.assign(new Error("Service Unavailable"), {
          digest: "1234567890",
        }),
      ),
    ).toBe(false);
    expect(isNextRedirectError({ digest: 123 })).toBe(false);
    expect(isNextRedirectError("NEXT_REDIRECT")).toBe(false);
    expect(isNextRedirectError(null)).toBe(false);
    expect(isNextRedirectError(undefined)).toBe(false);
  });
});

describe("broadcastSessionInvalidated", () => {
  it("posts an invalidated message for explicit and wildcard identities and closes the channel", () => {
    const postMessage = vi.fn();
    const close = vi.fn();
    const channels: string[] = [];

    class FakeBroadcastChannel {
      constructor(name: string) {
        channels.push(name);
      }
      postMessage = postMessage;
      close = close;
    }

    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);

    broadcastSessionInvalidated("user-1:v2");
    broadcastSessionInvalidated(null);
    broadcastSessionInvalidated(undefined);
    broadcastSessionInvalidated("");
    broadcastSessionInvalidated("anonymous");

    expect(channels).toEqual([
      SESSION_IDENTITY_CHANNEL,
      SESSION_IDENTITY_CHANNEL,
      SESSION_IDENTITY_CHANNEL,
      SESSION_IDENTITY_CHANNEL,
    ]);
    expect(postMessage).toHaveBeenNthCalledWith(1, {
      type: "invalidated",
      identity: "user-1:v2",
      sourceTabId: CLIENT_TAB_ID,
    });
    expect(postMessage).toHaveBeenNthCalledWith(2, {
      type: "invalidated",
      identity: "*",
      sourceTabId: CLIENT_TAB_ID,
    });
    expect(postMessage).toHaveBeenNthCalledWith(3, {
      type: "invalidated",
      identity: "*",
      sourceTabId: CLIENT_TAB_ID,
    });
    expect(postMessage).toHaveBeenNthCalledWith(4, {
      type: "invalidated",
      identity: "*",
      sourceTabId: CLIENT_TAB_ID,
    });
    expect(postMessage).toHaveBeenCalledTimes(4);
    expect(close).toHaveBeenCalledTimes(4);
  });

  it("fails silently when BroadcastChannel is unavailable or throws", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    expect(() => broadcastSessionInvalidated("user-1")).not.toThrow();

    const close = vi.fn(() => {
      throw new Error("close failed");
    });
    class ThrowingChannel {
      postMessage() {
        throw new Error("post failed");
      }
      close = close;
    }
    vi.stubGlobal("BroadcastChannel", ThrowingChannel);
    expect(() => broadcastSessionInvalidated("user-1")).not.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("local sign-out progress window", () => {
  it("tracks voluntary local sign-out, clears explicitly, and expires safely", () => {
    vi.useFakeTimers();
    expect(isLocalSignOutInProgress()).toBe(false);
    markLocalSignOutInProgress();
    expect(isLocalSignOutInProgress()).toBe(true);
    clearLocalSignOutInProgress();
    expect(isLocalSignOutInProgress()).toBe(false);

    markLocalSignOutInProgress();
    vi.advanceTimersByTime(10_001);
    expect(isLocalSignOutInProgress()).toBe(false);
  });

  it("notifies deferred listeners only when cleared with failed, not settled", () => {
    const onFailed = vi.fn();
    onLocalSignOutFailed(onFailed);
    markLocalSignOutInProgress();
    clearLocalSignOutInProgress("settled");
    expect(onFailed).not.toHaveBeenCalled();

    const onFailed2 = vi.fn();
    onLocalSignOutFailed(onFailed2);
    markLocalSignOutInProgress();
    clearLocalSignOutInProgress("failed");
    expect(onFailed2).toHaveBeenCalledTimes(1);
    expect(isLocalSignOutInProgress()).toBe(false);
  });
});
