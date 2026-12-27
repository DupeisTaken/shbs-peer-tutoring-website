import QRCode from "qrcode";
import { trustedClientIp } from "~/server/auth/client-ip";
import { toResponseBytes } from "~/server/binary-body";
import {
  getCachedPublicQr,
  setCachedPublicQr,
} from "~/server/public-qr/cache";
import { publicQrOrigin } from "~/server/public-qr/origin";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SIGNIN_QR_WINDOW_MS = 15 * 60_000;
const SIGNIN_QR_MAX_PER_IP = 60;
const SIGNIN_QR_MAX_GLOBAL = 300;
const MAX_CONCURRENT_SIGNIN_QR_RENDERS = 4;
const SIGNIN_QR_CACHE_CONTROL = "private, max-age=3600";
const SIGNIN_QR_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

type CachedSigninQr = {
  png: Uint8Array;
  etag: string;
};

const inFlightSigninQrRenders = new Map<string, Promise<CachedSigninQr>>();

const errorHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": SIGNIN_QR_CSP,
};

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return ifNoneMatch
    .split(",")
    .some(
      (candidate) =>
        candidate.trim() === "*" || normalize(candidate) === expected,
    );
}

function rateLimitedResponse(retryAfterMs: number) {
  return Response.json(
    { error: "Too many QR export requests. Please wait a moment and try again." },
    {
      status: 429,
      headers: {
        ...errorHeaders,
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );
}

function buildSigninQrResponse(
  request: Request,
  entry: CachedSigninQr,
  disposition: string,
): Response {
  const cacheHeaders = {
    "Cache-Control": SIGNIN_QR_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": SIGNIN_QR_CSP,
    ETag: entry.etag,
    "Content-Disposition": disposition,
  };
  if (etagMatches(request.headers.get("if-none-match"), entry.etag)) {
    return new Response(null, { status: 304, headers: cacheHeaders });
  }
  return new Response(toResponseBytes(entry.png), {
    headers: {
      ...cacheHeaders,
      "Content-Type": "image/png",
      "Content-Length": String(entry.png.byteLength),
    },
  });
}

function renderAndCacheSigninQr(
  cacheKey: string,
  signinUrl: string,
): Promise<CachedSigninQr> {
  let bufferPromise: Promise<Buffer>;
  try {
    bufferPromise = QRCode.toBuffer(signinUrl, {
      type: "png",
      width: 640,
      margin: 4,
      errorCorrectionLevel: "M",
    });
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error("QR generation failed"),
    );
  }
  return bufferPromise.then((buffer) =>
    setCachedPublicQr(cacheKey, toResponseBytes(buffer)),
  );
}

/** Same-origin sign-in QR, generated locally with a full quiet zone for reliable scanning. */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`signin-qr:ip:${ip}`, {
      max: SIGNIN_QR_MAX_PER_IP,
      windowMs: SIGNIN_QR_WINDOW_MS,
    });
    if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfterMs);

    const globalLimit = rateLimit("signin-qr:global", {
      max: SIGNIN_QR_MAX_GLOBAL,
      windowMs: SIGNIN_QR_WINDOW_MS,
    });
    if (!globalLimit.ok) return rateLimitedResponse(globalLimit.retryAfterMs);

    let origin: string;
    try {
      origin = publicQrOrigin();
    } catch {
      return Response.json(
        {
          error:
            "QR export is unavailable. Ask the operator to configure AUTH_URL as the public HTTPS site origin.",
        },
        { status: 503, headers: errorHeaders },
      );
    }

    const requestUrl = new URL(request.url);
    const disposition = `${requestUrl.searchParams.has("download") ? "attachment" : "inline"}; filename="student-signin.png"`;
    const cacheKey = `signin|${origin}`;
    const cached = getCachedPublicQr(cacheKey);
    if (cached) {
      return buildSigninQrResponse(request, cached, disposition);
    }

    // Deduplicate concurrent cold renders per origin so bursts only invoke QRCode.toBuffer once,
    // and clear the in-flight entry in finally so transient render errors never poison retries.
    let renderPromise = inFlightSigninQrRenders.get(cacheKey);
    if (!renderPromise) {
      if (inFlightSigninQrRenders.size >= MAX_CONCURRENT_SIGNIN_QR_RENDERS) {
        return Response.json(
          { error: "QR export is busy. Please wait a moment and try again." },
          { status: 503, headers: { ...errorHeaders, "Retry-After": "5" } },
        );
      }
      const signinUrl = new URL("/signin", origin).href;
      const pending: Promise<CachedSigninQr> = renderAndCacheSigninQr(
        cacheKey,
        signinUrl,
      ).finally(() => {
        if (inFlightSigninQrRenders.get(cacheKey) === pending) {
          inFlightSigninQrRenders.delete(cacheKey);
        }
      });
      inFlightSigninQrRenders.set(cacheKey, pending);
      renderPromise = pending;
    }

    try {
      const entry = await renderPromise;
      return buildSigninQrResponse(request, entry, disposition);
    } catch {
      return Response.json(
        { error: "QR export is unavailable. Try again or contact the operator." },
        { status: 503, headers: errorHeaders },
      );
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return Response.json(
        { error: "Service shutting down" },
        { status: 503, headers: errorHeaders },
      );
    }
    throw error;
  });
}
