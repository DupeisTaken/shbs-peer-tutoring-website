import type { NextRequest } from "next/server";

/**
 * Match bodyless `GET /api/trpc/health` readiness probes across `src/proxy.ts`,
 * `src/app/api/trpc/[trpc]/route.ts`, and `src/server/signup-ingress.ts` so all
 * three layers enforce identical bypass semantics without predicate drift.
 */
export function isHealthProbeRequest(request: Request | NextRequest): boolean {
  if (
    request.method !== "GET" ||
    request.body ||
    request.headers.has("transfer-encoding")
  ) {
    return false;
  }
  const contentLength = request.headers.get("content-length")?.trim();
  if (contentLength && contentLength !== "0") {
    return false;
  }
  try {
    const pathname =
      "nextUrl" in request && request.nextUrl
        ? request.nextUrl.pathname
        : new URL(request.url).pathname;
    if (!pathname.startsWith("/api/trpc/")) {
      return false;
    }
    return decodeURIComponent(pathname.slice("/api/trpc/".length)) === "health";
  } catch {
    return false;
  }
}
