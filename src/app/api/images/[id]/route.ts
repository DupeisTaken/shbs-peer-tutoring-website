import { type NextRequest } from "next/server";

import { isSafeImageId } from "~/lib/page-blocks";
import { trustedClientIp } from "~/server/auth/client-ip";
import { toResponseBytes } from "~/server/binary-body";
import { db } from "~/server/db";
import { readHomeImageWithCache } from "~/server/home/image-cache";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

const IMAGE_WINDOW_MS = 60_000;
const IMAGE_MAX_PER_IP = 120;
const IMAGE_MAX_GLOBAL = 600;
const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
};
const errorHeaders = {
  ...securityHeaders,
  "Cache-Control": "no-store",
};

function notFoundResponse() {
  return new Response("Not found", {
    status: 404,
    headers: errorHeaders,
  });
}

function serviceUnavailableResponse() {
  return new Response("Service unavailable", {
    status: 503,
    headers: errorHeaders,
  });
}

function throttledResponse(retryAfterMs: number) {
  return new Response("Too many requests", {
    status: 429,
    headers: {
      ...errorHeaders,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return ifNoneMatch
    .split(",")
    .some((candidate) => candidate.trim() === "*" || normalize(candidate) === expected);
}

/**
 * Public image server for landing-page images stored in Postgres (`HomeImage`). Bytes are immutable
 * once uploaded, so they cache aggressively and respond `304 Not Modified` on `If-None-Match`
 * without reading the binary payload from PostgreSQL. Runs in the Node runtime (Prisma).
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
      return notFoundResponse();
    }

    const globalLimit = rateLimit("images:global", {
      max: IMAGE_MAX_GLOBAL,
      windowMs: IMAGE_WINDOW_MS,
      namespace: "public-endpoints",
    });
    if (!globalLimit.ok) return throttledResponse(globalLimit.retryAfterMs);

    const etag = `"${id}"`;
    if (etagMatches(req.headers.get("if-none-match"), etag)) {
      let exists: { id: string } | null;
      try {
        exists = await db.homeImage.findUnique({
          where: { id },
          select: { id: true },
        });
      } catch {
        return serviceUnavailableResponse();
      }
      if (!exists) {
        return notFoundResponse();
      }
      return new Response(null, {
        status: 304,
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
          ...securityHeaders,
          ETag: etag,
        },
      });
    }

    let image: { data: Uint8Array; mimeType: string } | null;
    try {
      image = await readHomeImageWithCache(id, () =>
        db.homeImage.findUnique({
          where: { id },
          select: { data: true, mimeType: true },
        }),
      );
    } catch {
      return serviceUnavailableResponse();
    }
    if (!image) {
      return notFoundResponse();
    }
    const body = toResponseBytes(image.data);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": image.mimeType,
        // Measure the actual payload rather than trusting stored byteSize metadata.
        "Content-Length": String(body.byteLength),
        // Immutable: a HomeImage row's bytes never change after upload.
        "Cache-Control": "public, max-age=31536000, immutable",
        ...securityHeaders,
        ETag: etag,
      },
    });
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return serviceUnavailableResponse();
    }
    throw error;
  });
}
