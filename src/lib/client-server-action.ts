export const SESSION_IDENTITY_CHANNEL = "shbs-session-identity-v1";

/** Stable per-tab identifier so same-tab BroadcastChannel posts do not echo back into the originating tab. */
export const CLIENT_TAB_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `tab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

export const LOCAL_SIGN_OUT_GRACE_MS = 10_000;
let localSignOutUntil = 0;
const localSignOutFailureListeners = new Set<() => void>();

/**
 * Mark that THIS tab is intentionally completing a voluntary sign-out redirect
 * (e.g., navigating to `/` or a public signup route). Suppresses concurrent
 * `window.location.reload()` calls in `IdentityQueryProvider` so sibling-tab
 * Web Lock handoff or in-flight 401s never hijack the redirect back to `/signin`.
 */
export function markLocalSignOutInProgress(): void {
  localSignOutUntil = Date.now() + LOCAL_SIGN_OUT_GRACE_MS;
}

/**
 * Clear the tab-local voluntary sign-out guard once navigation settles or fails.
 * Passing `"failed"` notifies any deferred identity-invalidation fallback so a
 * tab whose session was already revoked cannot stay stuck behind the curtain.
 */
export function clearLocalSignOutInProgress(
  reason: "settled" | "failed" = "settled",
): void {
  localSignOutUntil = 0;
  const listeners = [...localSignOutFailureListeners];
  localSignOutFailureListeners.clear();
  if (reason === "failed") {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore individual listener errors.
      }
    }
  }
}

/** Subscribe once to be notified if an in-flight voluntary sign-out action fails. */
export function onLocalSignOutFailed(listener: () => void): () => void {
  localSignOutFailureListeners.add(listener);
  return () => {
    localSignOutFailureListeners.delete(listener);
  };
}

/** Return true while THIS tab is within the voluntary sign-out redirect window. */
export function isLocalSignOutInProgress(): boolean {
  if (localSignOutUntil <= 0) return false;
  if (Date.now() > localSignOutUntil) {
    localSignOutUntil = 0;
    return false;
  }
  return true;
}

/**
 * Detect Next.js navigation control-flow errors (`redirect`, `permanentRedirect`,
 * `notFound`, `forbidden`, `unauthorized`) so client-side `try/catch` blocks around
 * Server Actions always rethrow framework control flow while handling transport or
 * 5xx failures cleanly in place.
 */
export function isNextRedirectError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("digest" in error)) {
    return false;
  }
  const digest = (error as { digest?: unknown }).digest;
  return (
    typeof digest === "string" &&
    (digest.startsWith("NEXT_REDIRECT") ||
      digest === "NEXT_NOT_FOUND" ||
      digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;"))
  );
}

/**
 * Notify sibling tabs on the shared session-identity BroadcastChannel that the
 * active session was invalidated (e.g., voluntary sign-out or account switch).
 * Uses `"*"` wildcard when a caller does not hold a specific identity string.
 */
export function broadcastSessionInvalidated(identity?: string | null): void {
  if (identity === "anonymous") return;
  if (typeof BroadcastChannel !== "function") return;
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(SESSION_IDENTITY_CHANNEL);
    channel.postMessage({
      type: "invalidated",
      identity: identity && identity.length > 0 ? identity : "*",
      sourceTabId: CLIENT_TAB_ID,
    });
  } catch {
    // Ignore unsupported/closed BroadcastChannel errors.
  } finally {
    if (channel) {
      try {
        channel.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
