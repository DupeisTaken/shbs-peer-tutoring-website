import { db } from "~/server/db";
import { requireInternalOpsAccess } from "~/server/observability/internal-access";
import {
  getDbPoolMetrics,
  getEventLoopLagSnapshot,
} from "~/server/observability/metrics";
import {
  QUEUE_STALE_THRESHOLD_SECONDS,
  evaluateOperationalStatus,
  getQueueBacklogSnapshot,
} from "~/server/observability/queue-backlog";
import { getWorkersSnapshot } from "~/server/observability/worker-monitor";
import { getPgListenerStatus } from "~/server/realtime/notify-bus";
import { getSseStats } from "~/server/realtime/sse-hub";
import { getIngressStats } from "~/server/signup-ingress";
import { isShuttingDown, withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return withInFlightRequest(async () => {
    const denied = requireInternalOpsAccess(request, "json");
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
  });
}
