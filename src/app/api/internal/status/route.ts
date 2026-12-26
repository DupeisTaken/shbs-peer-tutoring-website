import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "~/server/db";
import {
  getDbPoolMetrics,
  getEventLoopLagSnapshot,
} from "~/server/observability/metrics";
import {
  QUEUE_STALE_THRESHOLD_SECONDS,
  evaluateOperationalStatus,
  getCachedQueueBacklogSnapshot,
  getQueueBacklogSnapshot,
} from "~/server/observability/queue-backlog";
import { getWorkersSnapshot } from "~/server/observability/worker-monitor";
import { getPgListenerStatus } from "~/server/realtime/notify-bus";
import { getSseStats } from "~/server/realtime/sse-hub";
import { getIngressStats } from "~/server/signup-ingress";
import { isShuttingDown, withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

const PROXY_FORWARDING_HEADERS = [
  "x-signup-client-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
] as const;

function hasProxyForwardingHeaders(request: Request): boolean {
  return PROXY_FORWARDING_HEADERS.some((name) =>
    Boolean(request.headers.get(name)?.trim()),
  );
}

function checkInternalAccess(request: Request): Response | null {
  const expected = process.env.OPS_METRICS_TOKEN?.trim();
  if (!expected) {
    if (
      process.env.NODE_ENV === "production" &&
      hasProxyForwardingHeaders(request)
    ) {
      return Response.json(
        { error: "Not Found" },
        {
          status: 404,
          headers: { "Cache-Control": "private, no-store" },
        },
      );
    }
    return null;
  }
  const header = request.headers.get("authorization");
  if (!header) {
    return Response.json(
      { error: "Unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) {
    return Response.json(
      { error: "Unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
  const providedHash = createHash("sha256").update(match[1], "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(providedHash, expectedHash)) {
    return Response.json(
      { error: "Unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  }
  return null;
}

async function buildStatusResponse(shuttingDown: boolean): Promise<Response> {
  const dbPool = getDbPoolMetrics();
  const pgListener = getPgListenerStatus();
  const workers = getWorkersSnapshot();
  const sse = getSseStats();
  const ingress = getIngressStats();
  const queues = shuttingDown
    ? getCachedQueueBacklogSnapshot()
    : await getQueueBacklogSnapshot(db);
  shuttingDown = shuttingDown || isShuttingDown();
  const mem = process.memoryUsage();
  const runtime = {
    memoryBytes: {
      rss: mem.rss,
      heapTotal: mem.heapTotal,
      heapUsed: mem.heapUsed,
      external: mem.external,
    },
    eventLoopLagMs: getEventLoopLagSnapshot(),
  };

  const { ok, ready, degraded, reasons, readinessReasons, queueReasons } =
    evaluateOperationalStatus(
      {
        shuttingDown,
        dbPool,
        pgListener,
        workers,
        queues,
      },
      QUEUE_STALE_THRESHOLD_SECONDS,
    );

  return Response.json(
    {
      ok,
      ready,
      degraded,
      shuttingDown,
      reasons,
      readinessReasons,
      queueReasons,
      ts: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime() * 1000) / 1000,
      dbPool,
      pgListener,
      workers,
      sse,
      ingress,
      queues,
      runtime,
    },
    {
      status: shuttingDown ? 503 : 200,
      headers: { "Cache-Control": "private, no-store" },
    },
  );
}

export async function GET(request: Request): Promise<Response> {
  const denied = checkInternalAccess(request);
  if (denied) return denied;

  if (isShuttingDown()) {
    return buildStatusResponse(true);
  }

  return withInFlightRequest(() => buildStatusResponse(isShuttingDown()));
}
