import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "~/server/db";
import {
  getDbPoolMetrics,
  getEventLoopLagSnapshot,
} from "~/server/observability/metrics";
import { getQueueBacklogSnapshot } from "~/server/observability/queue-backlog";
import { getWorkersSnapshot } from "~/server/observability/worker-monitor";
import { getPgListenerStatus } from "~/server/realtime/notify-bus";
import { getSseStats } from "~/server/realtime/sse-hub";
import { getIngressStats } from "~/server/signup-ingress";
import { isShuttingDown, withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

const QUEUE_STALE_THRESHOLD_SECONDS = 300;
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

export async function GET(request: Request): Promise<Response> {
  return withInFlightRequest(async () => {
    const denied = checkInternalAccess(request);
    if (denied) return denied;

    const shuttingDown = isShuttingDown();
    const dbPool = getDbPoolMetrics();
    const pgListener = getPgListenerStatus();
    const workers = getWorkersSnapshot();
    const sse = getSseStats();
    const ingress = getIngressStats();
    const queues = await getQueueBacklogSnapshot(db);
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

    const reasons: string[] = [];
    if (shuttingDown) {
      reasons.push("shutting_down");
    }
    if (dbPool?.configured) {
      if (dbPool.waiting > 0) {
        reasons.push("db_pool_waiting");
      }
      if (dbPool.max > 0 && dbPool.active / dbPool.max >= 0.9) {
        reasons.push("db_pool_saturated");
      }
    }
    if (pgListener.started && !pgListener.connected) {
      reasons.push("pg_listener_disconnected");
    }
    if (workers.degraded) {
      for (const workerName of workers.degradedWorkers) {
        reasons.push(`worker_degraded:${workerName}`);
      }
    }
    if (!queues.available) {
      reasons.push("queues_unavailable");
    } else {
      if (
        queues.emailDelivery.oldestPendingSeconds >
          QUEUE_STALE_THRESHOLD_SECONDS ||
        queues.emailDelivery.failed > 0 ||
        queues.emailDelivery.uncertain > 0
      ) {
        reasons.push("queue_backlog:email_delivery");
      }
      if (
        queues.sessionNotice.oldestPendingSeconds >
          QUEUE_STALE_THRESHOLD_SECONDS ||
        queues.sessionNotice.failed > 0 ||
        queues.sessionNotice.blocked > 0
      ) {
        reasons.push("queue_backlog:session_notice");
      }
      if (
        queues.studentSignupNotice.oldestPendingSeconds >
          QUEUE_STALE_THRESHOLD_SECONDS ||
        queues.studentSignupNotice.failed > 0
      ) {
        reasons.push("queue_backlog:student_signup_notice");
      }
      if (
        queues.scheduledProgramRefresh.blocked > 0 ||
        queues.scheduledProgramRefresh.failed > 0 ||
        queues.scheduledProgramRefresh.due > 0
      ) {
        reasons.push("queue_backlog:scheduled_program_refresh");
      }
    }

    const degraded = reasons.length > 0;
    const ok = !shuttingDown && !degraded;

    return Response.json(
      {
        ok,
        degraded,
        shuttingDown,
        reasons,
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
  });
}
