import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "~/server/db";
import { renderPrometheusMetrics } from "~/server/observability/metrics";
import { getQueueBacklogSnapshot } from "~/server/observability/queue-backlog";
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
      return new Response("Not Found", {
        status: 404,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    return null;
  }
  const header = request.headers.get("authorization");
  if (!header) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  const providedHash = createHash("sha256").update(match[1], "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(providedHash, expectedHash)) {
    return new Response("Unauthorized", {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  return null;
}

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
  const denied = checkInternalAccess(request);
  if (denied) return denied;

  if (isShuttingDown()) {
    return renderMetricsResponse();
  }

  return withInFlightRequest(async () => {
    if (!isShuttingDown()) {
      await getQueueBacklogSnapshot(db);
    }
    return renderMetricsResponse();
  });
}
