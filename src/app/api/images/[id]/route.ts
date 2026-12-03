import { type NextRequest } from "next/server";

import { isSafeImageId } from "~/lib/page-blocks";
import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

const IMAGE_WINDOW_MS = 60_000;
const IMAGE_MAX_PER_IP = 120;
const IMAGE_MAX_GLOBAL = 600;
const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};
const errorHeaders = {
  ...securityHeaders,
  "Cache-Control": "no-store",
};

function throttledResponse(retryAfterMs: number) {
  return new Response("Too many requests", {
    status: 429,
    headers: {
      ...errorHeaders,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/**
 * Public image server for landing-page images stored in Postgres (`HomeImage`). Bytes are immutable
 * once uploaded, so they cache aggressively. Runs in the Node runtime (Prisma).
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(req.headers);
    const ipLimit = rateLimit(`images:ip:${ip}`, {
      max: IMAGE_MAX_PER_IP,
      windowMs: IMAGE_WINDOW_MS,
      namespace: "public-endpoints",
    });
    if (!ipLimit.ok) return throttledResponse(ipLimit.retryAfterMs);

    const { id } = await params;
    if (!isSafeImageId(id)) {
      return new Response("Not found", {
        status: 404,
        headers: securityHeaders,
      });
    }

    const globalLimit = rateLimit("images:global", {
      max: IMAGE_MAX_GLOBAL,
      windowMs: IMAGE_WINDOW_MS,
      namespace: "public-endpoints",
    });
    if (!globalLimit.ok) return throttledResponse(globalLimit.retryAfterMs);

    let image: { data: Uint8Array; mimeType: string; byteSize: number } | null;
    try {
      image = await db.homeImage.findUnique({
        where: { id },
        select: { data: true, mimeType: true, byteSize: true },
      });
    } catch {
      return new Response("Service unavailable", {
        status: 503,
        headers: errorHeaders,
      });
    }
    if (!image) {
      return new Response("Not found", {
        status: 404,
        headers: securityHeaders,
      });
    }
    const body = new Uint8Array(image.data);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": image.mimeType,
        "Content-Length": String(image.byteSize),
        // Immutable: a HomeImage row's bytes never change after upload.
        "Cache-Control": "public, max-age=31536000, immutable",
        ...securityHeaders,
        ETag: `"${id}"`,
      },
    });
  });
}
