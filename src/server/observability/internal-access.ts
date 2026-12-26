import { createHash, timingSafeEqual } from "node:crypto";

export const PROXY_FORWARDING_HEADERS = [
  "x-signup-client-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
] as const;

export function hasProxyForwardingHeaders(request: Request): boolean {
  return PROXY_FORWARDING_HEADERS.some((name) =>
    Boolean(request.headers.get(name)?.trim()),
  );
}

export type InternalOpsDenialFormat = "text" | "json";

function deniedResponse(
  status: 401 | 404,
  message: "Unauthorized" | "Not Found",
  format: InternalOpsDenialFormat,
): Response {
  const headers = { "Cache-Control": "private, no-store" };
  return format === "json"
    ? Response.json({ error: message }, { status, headers })
    : new Response(message, { status, headers });
}

/**
 * Enforce internal observability route access:
 * - When `OPS_METRICS_TOKEN` is set, require a constant-time matching `Bearer` token.
 * - When unset in production, reject any request carrying reverse-proxy forwarding
 *   headers with 404 while still allowing direct container-local scrapes.
 */
export function requireInternalOpsAccess(
  request: Request,
  format: InternalOpsDenialFormat,
): Response | null {
  const expected = process.env.OPS_METRICS_TOKEN?.trim();
  if (!expected) {
    if (
      process.env.NODE_ENV === "production" &&
      hasProxyForwardingHeaders(request)
    ) {
      return deniedResponse(404, "Not Found", format);
    }
    return null;
  }
  const header = request.headers.get("authorization");
  if (!header) {
    return deniedResponse(401, "Unauthorized", format);
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) {
    return deniedResponse(401, "Unauthorized", format);
  }
  const providedHash = createHash("sha256").update(match[1], "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(providedHash, expectedHash)) {
    return deniedResponse(401, "Unauthorized", format);
  }
  return null;
}
