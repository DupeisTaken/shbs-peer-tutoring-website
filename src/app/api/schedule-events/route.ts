import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import { isSessionCurrent } from "~/server/auth/session-version";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import { admitSseClient } from "~/server/realtime/sse-hub";
import { isShuttingDown, withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

const HEARTBEAT_INTERVAL_MS = 50_000;
const SAFETY_AUTH_RECHECK_MS = 30 * 60_000;
const SSE_CONNECT_WINDOW_MS = 60_000;
const SSE_CONNECT_MAX_PER_IP = 120;
const SSE_CONNECT_MAX_GLOBAL = 1_200;
const SSE_CONNECT_MAX_PER_USER = 30;

function rateLimitedSseResponse(retryAfterMs: number): Response {
  return new Response(null, {
    status: 429,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/**
 * Real-time Server-Sent Events push endpoint backed by PostgreSQL LISTEN/NOTIFY.
 *
 * - Runs OUTSIDE `withInFlightRequest` and registers its `AbortController` with
 *   `registerSseStream` so graceful shutdown closes all streams in <10ms.
 * - Authenticates once on connect (1 SQL), then runs 0 SQL while open (with a
 *   30-minute safety recheck and <100ms instant `auth-revoked` push on User writes).
 * - Returns 503 with `Retry-After: 30` when PG LISTEN is disconnected, shutting down,
 *   or over per-user/global stream caps so clients seamlessly fall back to 304 polling.
 */
export async function GET(request: Request) {
  if (isShuttingDown() || !isPgListenerConnected()) {
    return new Response(null, {
      status: 503,
      headers: {
        "Cache-Control": "private, no-store",
        "Retry-After": "30",
      },
    });
  }

  // Bound SSE connection attempts per network and globally before running JWT/DB auth.
  const ip = trustedClientIp(request.headers);
  const ipLimit = rateLimit(`live-poll:sse:ip:${ip}`, {
    max: SSE_CONNECT_MAX_PER_IP,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!ipLimit.ok) return rateLimitedSseResponse(ipLimit.retryAfterMs);

  const globalLimit = rateLimit("live-poll:sse:global", {
    max: SSE_CONNECT_MAX_GLOBAL,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!globalLimit.ok) return rateLimitedSseResponse(globalLimit.retryAfterMs);

  const authResult = await withInFlightRequest(async () => {
    if (hasSessionCookie(request)) {
      const token = await readRequestSessionToken(request);
      if (
        !token?.sub ||
        !Number.isSafeInteger(token.sessionVersion) ||
        !(await isSessionCurrent(db, token))
      ) {
        return null;
      }
      return { userId: token.sub, sessionVersion: token.sessionVersion };
    }
    const session = await auth();
    if (!session?.user?.id) {
      return null;
    }
    return {
      userId: session.user.id,
      sessionVersion: session.sessionVersion,
    };
  });
  if (!authResult) {
    return new Response(null, {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  const { userId, sessionVersion } = authResult;

  // Prevent rapid connect/disconnect churn by an authenticated client.
  const userLimit = rateLimit(`live-poll:sse:user:${userId}`, {
    max: SSE_CONNECT_MAX_PER_USER,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!userLimit.ok) return rateLimitedSseResponse(userLimit.retryAfterMs);

  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  let cleanup: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let authRecheckTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const closeStream = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    clearInterval(authRecheckTimer);
    cleanup?.();
    cleanup = null;
    try {
      streamController?.close();
    } catch {
      // Stream may already be closed by the client.
    }
  };

  const sendChunk = (chunk: string) => {
    if (closed || !streamController) return;
    try {
      streamController.enqueue(encoder.encode(chunk));
    } catch {
      closeStream();
    }
  };

  cleanup = admitSseClient({
    userId,
    controller: streamAbort,
    send: sendChunk,
    close: closeStream,
  });
  if (!cleanup) {
    return new Response(null, {
      status: 503,
      headers: {
        "Cache-Control": "private, no-store",
        "Retry-After": "30",
      },
    });
  }

  const onAbort = () => closeStream();
  request.signal.addEventListener("abort", onAbort, { once: true });
  streamAbort.signal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (closed || request.signal.aborted || streamAbort.signal.aborted) {
        closeStream();
        return;
      }
      sendChunk("event: ready\ndata: 1\n\n");
      heartbeatTimer = setInterval(() => {
        sendChunk("event: heartbeat\ndata: 1\n\n");
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();

      if (Number.isSafeInteger(sessionVersion)) {
        const uid = userId;
        const ver = sessionVersion;
        authRecheckTimer = setInterval(() => {
          void isSessionCurrent(db, { sub: uid, sessionVersion: ver })
            .then((ok) => {
              if (!ok) {
                sendChunk("event: auth-revoked\ndata: 1\n\n");
                closeStream();
              }
            })
            .catch(() => {
              // Transient DB error; next tick or client reconnect rechecks.
            });
        }, SAFETY_AUTH_RECHECK_MS);
        authRecheckTimer.unref?.();
      }
    },
    cancel() {
      closeStream();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-cache, no-transform",
      "X-Content-Type-Options": "nosniff",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
