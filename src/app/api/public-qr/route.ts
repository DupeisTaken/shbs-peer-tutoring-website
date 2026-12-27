import { trustedClientIp } from "~/server/auth/client-ip";
import { toResponseBytes } from "~/server/binary-body";
import {
  getCachedPublicQr,
  setCachedPublicQr,
} from "~/server/public-qr/cache";
import { publicQrOrigin } from "~/server/public-qr/origin";
import {
  renderPublicQrPng,
  type PublicQrDestination,
} from "~/server/public-qr/render";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PUBLIC_QR_WINDOW_MS = 15 * 60_000;
const PUBLIC_QR_MAX_PER_IP = 120;
const PUBLIC_QR_MAX_GLOBAL = 300;
const MAX_CONCURRENT_PUBLIC_QR_RENDERS = 4;
let activePublicQrRenders = 0;
const inFlightPublicQrRenders = new Map<
  string,
  Promise<{ png: Uint8Array; etag: string }>
>();

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return ifNoneMatch
    .split(",")
    .some((candidate) => candidate.trim() === "*" || normalize(candidate) === expected);
}

const PUBLIC_QR_CACHE_CONTROL =
  "public, max-age=3600, stale-while-revalidate=86400";

const destinations: Record<PublicQrDestination, string> = {
  tutor: "/tutor",
  tutee: "/tutee",
  crew: "/crew",
  site: "/",
};
const allowedParameters = new Set(["destination", "locale", "download"]);
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
};

function rateLimitedResponse(retryAfterMs: number) {
  return Response.json(
    { error: "Too many QR export requests. Please wait a moment and try again." },
    {
      status: 429,
      headers: {
        ...headers,
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );
}

/** These are public, read-only links. Recruitment and feature checks remain at
 * their destinations; exporting an image neither admits a participant nor writes settings. */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`public-qr:ip:${ip}`, {
      max: PUBLIC_QR_MAX_PER_IP,
      windowMs: PUBLIC_QR_WINDOW_MS,
    });
    if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfterMs);

    const params = new URL(request.url).searchParams;
    // Reject ambiguous or arbitrary inputs instead of silently selecting one URL.
    const invalidParameters = [...params.keys()].some(
      (key) => !allowedParameters.has(key) || params.getAll(key).length !== 1,
    );
    const destination = params.get("destination");
    const locale = params.get("locale") ?? "en";
    if (
      invalidParameters ||
      !destination ||
      !Object.hasOwn(destinations, destination) ||
      (locale !== "en" && locale !== "zh") ||
      (params.has("download") && params.get("download") !== "1")
    ) {
      return Response.json(
        { error: "Choose a valid public QR destination and image language." },
        { status: 400, headers },
      );
    }

    const globalLimit = rateLimit("public-qr:global", {
      max: PUBLIC_QR_MAX_GLOBAL,
      windowMs: PUBLIC_QR_WINDOW_MS,
    });
    if (!globalLimit.ok) return rateLimitedResponse(globalLimit.retryAfterMs);

    let origin: string;
    try {
      origin = publicQrOrigin();
    } catch {
      // Never reflect misconfigured credentials, internal hosts or parsing errors.
      return Response.json(
        {
          error:
            "QR export is unavailable. Ask the operator to configure AUTH_URL as the public HTTPS site origin.",
        },
        { status: 503, headers },
      );
    }

    const selected = destination as PublicQrDestination;
    const url = new URL(destinations[selected], origin).href;
    const cacheKey = `${url}|${selected}|${locale}`;
    const disposition = `${params.has("download") ? "attachment" : "inline"}; filename="shbs-${selected}-qr-${locale}.png"`;
    const cached = getCachedPublicQr(cacheKey);
    if (cached) {
      const cacheHeaders = {
        "Cache-Control": PUBLIC_QR_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'; sandbox",
        ETag: cached.etag,
        "Content-Disposition": disposition,
      };
      if (etagMatches(request.headers.get("if-none-match"), cached.etag)) {
        return new Response(null, { status: 304, headers: cacheHeaders });
      }
      return new Response(toResponseBytes(cached.png), {
        headers: {
          ...cacheHeaders,
          "Content-Type": "image/png",
          "Content-Length": String(cached.png.byteLength),
        },
      });
    }

    let pending = inFlightPublicQrRenders.get(cacheKey);
    if (!pending) {
      if (activePublicQrRenders >= MAX_CONCURRENT_PUBLIC_QR_RENDERS) {
        return Response.json(
          { error: "QR export is busy. Please wait a moment and try again." },
          { status: 503, headers: { ...headers, "Retry-After": "5" } },
        );
      }

      activePublicQrRenders++;
      pending = (async () => {
        try {
          const png = toResponseBytes(
            await renderPublicQrPng({
              url,
              destination: selected,
              locale,
            }),
          );
          const { etag } = setCachedPublicQr(cacheKey, png);
          return { png, etag };
        } finally {
          inFlightPublicQrRenders.delete(cacheKey);
          activePublicQrRenders--;
        }
      })();
      inFlightPublicQrRenders.set(cacheKey, pending);
    }

    try {
      const { png, etag } = await pending;
      const cacheHeaders = {
        "Cache-Control": PUBLIC_QR_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; frame-ancestors 'none'; sandbox",
        ETag: etag,
        "Content-Disposition": disposition,
      };
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers: cacheHeaders });
      }
      return new Response(toResponseBytes(png), {
        headers: {
          ...cacheHeaders,
          "Content-Type": "image/png",
          "Content-Length": String(png.byteLength),
        },
      });
    } catch {
      return Response.json(
        { error: "QR export is unavailable. Try again or contact the operator." },
        { status: 503, headers },
      );
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return Response.json(
        { error: "Service shutting down" },
        { status: 503, headers },
      );
    }
    throw error;
  });
}
