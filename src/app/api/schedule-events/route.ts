import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import {
  checkScheduleEventsSession,
  type ScheduleEventsAccessStatus,
} from "~/server/auth/session-version";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import { admitSseClient } from "~/server/realtime/sse-hub";
import { isShuttingDown, withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

const HEARTBEAT_INTERVAL_MS = 50_000;
const SAFETY_AUTH_RECHECK_MS = 30 * 60_000;
const SSE_CONNECT_WINDOW_MS = 60_000;
// A school shares one public IP; allow classroom reconnect bursts after deploys while
// per-user and authenticated-global caps still bound individual and aggregate churn.
const SSE_CONNECT_MAX_PER_IP = 600;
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

  // Bound SSE connection attempts per network before running JWT/DB auth; global SSE
  // capacity is charged only after auth succeeds so unauthenticated traffic cannot starve signed-in users.
  const ip = trustedClientIp(request.headers);
  const ipLimit = rateLimit(`live-poll:sse:ip:${ip}`, {
    max: SSE_CONNECT_MAX_PER_IP,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!ipLimit.ok) return rateLimitedSseResponse(ipLimit.retryAfterMs);

  type SseAuthOutcome =
    | {
        status: "ok";
        userId: string;
        sessionVersion: number | undefined;
        historyAccessRevision: number | undefined;
        requireSessionVersion: boolean;
      }
    | { status: Exclude<ScheduleEventsAccessStatus, "ok"> };

  const authResult: SseAuthOutcome = await withInFlightRequest(async () => {
    if (hasSessionCookie(request)) {
      const token = await readRequestSessionToken(request);
      if (!token?.sub || !Number.isSafeInteger(token.sessionVersion)) {
        return { status: "unauthorized" as const };
      }
      const status = await checkScheduleEventsSession(db, token, {
        requireSessionVersion: true,
      });
      if (status !== "ok") return { status };
      return {
        status: "ok" as const,
        userId: token.sub,
        sessionVersion: Number(token.sessionVersion),
        historyAccessRevision:
          typeof token.historyAccessRevision === "number"
            ? token.historyAccessRevision
            : undefined,
        requireSessionVersion: true,
      };
    }
    const session = await auth();
    if (!session?.user?.id) {
      return { status: "unauthorized" as const };
    }
    const requireSessionVersion = session.sessionVersion !== undefined;
    const status = await checkScheduleEventsSession(
      db,
      {
        sub: session.user.id,
        sessionVersion: session.sessionVersion,
        historyAccessRevision: session.historyAccessRevision,
      },
      { requireSessionVersion },
    );
    if (status !== "ok") return { status };
    return {
      status: "ok" as const,
      userId: session.user.id,
      sessionVersion: session.sessionVersion,
      historyAccessRevision: session.historyAccessRevision,
      requireSessionVersion,
    };
  });
  if (authResult.status !== "ok") {
    return new Response(null, {
      status: authResult.status === "forbidden" ? 403 : 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  const {
    userId,
    sessionVersion,
    historyAccessRevision,
    requireSessionVersion,
  } = authResult;

  // Prevent rapid connect/disconnect churn by an authenticated client, then enforce
  // the shared global authenticated SSE connect budget.
  const userLimit = rateLimit(`live-poll:sse:user:${userId}`, {
    max: SSE_CONNECT_MAX_PER_USER,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!userLimit.ok) return rateLimitedSseResponse(userLimit.retryAfterMs);

  const globalLimit = rateLimit("live-poll:sse:global", {
    max: SSE_CONNECT_MAX_GLOBAL,
    windowMs: SSE_CONNECT_WINDOW_MS,
  });
  if (!globalLimit.ok) return rateLimitedSseResponse(globalLimit.retryAfterMs);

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

      const uid = userId;
      const ver = sessionVersion;
      const histRev = historyAccessRevision;
      const requireVer = requireSessionVersion;
      authRecheckTimer = setInterval(() => {
        void checkScheduleEventsSession(
          db,
          {
            sub: uid,
            sessionVersion: ver,
            historyAccessRevision: histRev,
          },
          { requireSessionVersion: requireVer },
        )
          .then((status) => {
            if (status !== "ok") {
              sendChunk("event: auth-revoked\ndata: 1\n\n");
              closeStream();
            }
          })
          .catch(() => {
            // Transient DB error; next tick or client reconnect rechecks.
          });
      }, SAFETY_AUTH_RECHECK_MS);
      authRecheckTimer.unref?.();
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
