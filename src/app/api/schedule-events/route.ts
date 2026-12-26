import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import {
  resolveScheduleEventsSession,
  type ScheduleEventsAccessStatus,
} from "~/server/auth/session-version";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import {
  SSE_READY_FRAME,
  admitSseClient,
} from "~/server/realtime/sse-hub";
import {
  ShutdownAdmissionClosedError,
  isShuttingDown,
  withInFlightRequest,
} from "~/server/shutdown";

export const dynamic = "force-dynamic";

// Cap queued frames per stream (64 frames ≈ 2–4 KiB, comfortably covering a 30-minute
// heartbeat window while ejecting stalled consumers under broadcast load).
export const SSE_MAX_QUEUED_FRAMES = 64;
const SSE_CONNECT_WINDOW_MS = 60_000;
// A school shares one public IP; allow classroom reconnect bursts after deploys while
// per-user and authenticated-global caps still bound individual and aggregate churn.
const SSE_CONNECT_MAX_PER_IP = 600;
const SSE_CONNECT_MAX_GLOBAL = 1_200;
const SSE_CONNECT_MAX_PER_USER = 30;

const SSE_VARY = "Cookie, Sec-Fetch-Site";
const CHANGE_EVENT_PREFIX = "event: change\ndata: ";
const CHANGE_EVENT_PREFIX_BYTES = new TextEncoder().encode(CHANGE_EVENT_PREFIX);
const STAFF_ONLY_MODELS = new Set([
  "staff",
  "approvalRequest",
  "tutorApplication",
  "schoolDeparture",
]);
const frameDecoder = new TextDecoder();
const frameEncoder = new TextEncoder();

function isDisallowedFetchSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  return site === "cross-site" || site === "same-site";
}

function startsWithBytes(buf: Uint8Array, prefix: Uint8Array): boolean {
  if (buf.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i++) {
    if (buf[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Filter staff-only model names (`approvalRequest`, `tutorApplication`, `schoolDeparture`)
 * out of coalesced `event: change` frames for non-staff streams. Returns `null` when every
 * model in the frame is staff-only so the stream emits nothing.
 */
function filterFrameForStream(
  frame: Uint8Array,
  isStaff: boolean,
): Uint8Array | null {
  if (isStaff || !startsWithBytes(frame, CHANGE_EVENT_PREFIX_BYTES)) {
    return frame;
  }
  const text = frameDecoder.decode(frame);
  if (!text.startsWith(CHANGE_EVENT_PREFIX) || !text.endsWith("\n\n")) {
    return frame;
  }
  const rawModels = text
    .slice(CHANGE_EVENT_PREFIX.length, -2)
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const allowed = rawModels.filter((m) => !STAFF_ONLY_MODELS.has(m));
  if (allowed.length === 0) return null;
  if (allowed.length === rawModels.length) return frame;
  return frameEncoder.encode(`${CHANGE_EVENT_PREFIX}${allowed.join(",")}\n\n`);
}

function rateLimitedSseResponse(retryAfterMs: number): Response {
  return new Response(null, {
    status: 429,
    headers: {
      "Cache-Control": "private, no-store",
      Vary: SSE_VARY,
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
  if (isDisallowedFetchSite(request)) {
    return new Response(null, {
      status: 403,
      headers: {
        "Cache-Control": "private, no-store",
        Vary: SSE_VARY,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (isShuttingDown() || !isPgListenerConnected()) {
    return new Response(null, {
      status: 503,
      headers: {
        "Cache-Control": "private, no-store",
        Vary: SSE_VARY,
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
        isStaff: boolean;
        sessionVersion: number | undefined;
        historyAccessRevision: number | undefined;
        authTime: unknown;
        requireSessionVersion: boolean;
        requireAuthTime: boolean;
      }
    | { status: Exclude<ScheduleEventsAccessStatus, "ok"> };

  let authResult: SseAuthOutcome;
  try {
    authResult = await withInFlightRequest(async () => {
    if (hasSessionCookie(request)) {
      const token = await readRequestSessionToken(request);
      if (!token?.sub || !Number.isSafeInteger(token.sessionVersion)) {
        return { status: "unauthorized" as const };
      }
      const { status, isStaff } = await resolveScheduleEventsSession(db, token, {
        requireSessionVersion: true,
        requireAuthTime: true,
      });
      if (status !== "ok") return { status };
      return {
        status: "ok" as const,
        userId: token.sub,
        isStaff,
        sessionVersion: Number(token.sessionVersion),
        historyAccessRevision:
          typeof token.historyAccessRevision === "number"
            ? token.historyAccessRevision
            : undefined,
        authTime: token.authTime,
        requireSessionVersion: true,
        requireAuthTime: true,
      };
    }
    const session = await auth();
    if (!session?.user?.id) {
      return { status: "unauthorized" as const };
    }
    const requireSessionVersion = session.sessionVersion !== undefined;
    const { status, isStaff } = await resolveScheduleEventsSession(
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
      isStaff,
      sessionVersion: session.sessionVersion,
      historyAccessRevision: session.historyAccessRevision,
      authTime: undefined,
      requireSessionVersion,
      requireAuthTime: false,
    };
    });
  } catch (error) {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response(null, {
        status: 503,
        headers: {
          "Cache-Control": "private, no-store",
          "Retry-After": "30",
        },
      });
    }
    throw error;
  }
  if (authResult.status !== "ok") {
    return new Response(null, {
      status: authResult.status === "forbidden" ? 403 : 401,
      headers: {
        "Cache-Control": "private, no-store",
        Vary: SSE_VARY,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const {
    userId,
    sessionVersion,
    historyAccessRevision,
    authTime,
    requireSessionVersion,
    requireAuthTime,
  } = authResult;
  let streamIsStaff = authResult.isStaff;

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

  const streamAbort = new AbortController();
  let cleanup: (() => void) | null = null;
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const onAbort = () => closeStream();

  const closeStream = () => {
    if (closed) return;
    closed = true;
    request.signal.removeEventListener("abort", onAbort);
    streamAbort.signal.removeEventListener("abort", onAbort);
    cleanup?.();
    cleanup = null;
    const ctrl = streamController;
    streamController = null;
    try {
      ctrl?.close();
    } catch {
      // Stream may already be closed by the client.
    }
  };

  const sendFrame = (frame: Uint8Array) => {
    if (closed || !streamController) return;
    const outgoing = filterFrameForStream(frame, streamIsStaff);
    if (!outgoing) return;
    // Eject stalled clients whose downstream consumer is not draining frames so
    // backlogged ReadableStream buffers cannot grow unboundedly in Node RAM.
    if (
      streamController.desiredSize !== null &&
      streamController.desiredSize <= 0
    ) {
      closeStream();
      return;
    }
    try {
      streamController.enqueue(outgoing);
    } catch {
      closeStream();
    }
  };

  const uid = userId;
  const ver = sessionVersion;
  const histRev = historyAccessRevision;
  const issuedAt = authTime;
  const requireVer = requireSessionVersion;
  const requireAbsAuthTime = requireAuthTime;

  cleanup = admitSseClient({
    userId: uid,
    controller: streamAbort,
    send: sendFrame,
    close: closeStream,
    recheckKey: `${uid}:${ver ?? ""}:${histRev ?? ""}:${typeof issuedAt === "number" ? issuedAt : ""}:${requireVer ? 1 : 0}:${requireAbsAuthTime ? 1 : 0}`,
    recheckAuth: async () => {
      const checked = await resolveScheduleEventsSession(
        db,
        {
          sub: uid,
          sessionVersion: ver,
          historyAccessRevision: histRev,
          authTime: issuedAt,
        },
        {
          requireSessionVersion: requireVer,
          requireAuthTime: requireAbsAuthTime,
        },
      );
      if (checked.status !== "ok") return { ok: false };
      return { ok: true, isStaff: checked.isStaff };
    },
    onEntitlementChange: (isStaff) => {
      streamIsStaff = isStaff;
    },
  });
  if (!cleanup) {
    return new Response(null, {
      status: 503,
      headers: {
        "Cache-Control": "private, no-store",
        Vary: SSE_VARY,
        "Retry-After": "30",
      },
    });
  }

  request.signal.addEventListener("abort", onAbort, { once: true });
  streamAbort.signal.addEventListener("abort", onAbort, { once: true });

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
        if (closed || request.signal.aborted || streamAbort.signal.aborted) {
          closeStream();
          try {
            controller.close();
          } catch {
            // Already closed.
          }
          return;
        }
        sendFrame(SSE_READY_FRAME);
      },
      cancel() {
        closeStream();
      },
    },
    new CountQueuingStrategy({ highWaterMark: SSE_MAX_QUEUED_FRAMES }),
  );

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "private, no-cache, no-store, no-transform",
      Vary: SSE_VARY,
      "X-Content-Type-Options": "nosniff",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
