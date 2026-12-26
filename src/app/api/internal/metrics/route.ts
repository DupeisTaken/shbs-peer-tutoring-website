import { requireInternalOpsAccess } from "~/server/observability/internal-access";
import { db } from "~/server/db";
import { renderPrometheusMetrics } from "~/server/observability/metrics";
import { getQueueBacklogSnapshot } from "~/server/observability/queue-backlog";
import { withInFlightRequest } from "~/server/shutdown";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return withInFlightRequest(async () => {
    const denied = requireInternalOpsAccess(request, "text");
    if (denied) return denied;

    await getQueueBacklogSnapshot(db);
    const body = renderPrometheusMetrics();
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "Cache-Control": "private, no-store",
      },
    });
  });
}
