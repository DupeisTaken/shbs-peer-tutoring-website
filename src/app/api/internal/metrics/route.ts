import { requireInternalOpsAccess } from "~/server/observability/internal-access";
import { db } from "~/server/db";
import { renderPrometheusMetrics } from "~/server/observability/metrics";
import { getQueueBacklogSnapshot } from "~/server/observability/queue-backlog";
import {
  ShutdownAdmissionClosedError,
  isShuttingDown,
  withInFlightRequest,
} from "~/server/shutdown";

export const dynamic = "force-dynamic";

function renderMetricsResponse(): Response {
  const body = renderPrometheusMetrics();
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  const denied = requireInternalOpsAccess(request, "text");
  if (denied) return denied;

  if (isShuttingDown()) {
    return renderMetricsResponse();
  }

  return withInFlightRequest(async () => {
    if (!isShuttingDown()) {
      await getQueueBacklogSnapshot(db);
    }
    return renderMetricsResponse();
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return renderMetricsResponse();
    }
    throw error;
  });
}
