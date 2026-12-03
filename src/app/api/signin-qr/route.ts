import QRCode from "qrcode";
import { trustedClientIp } from "~/server/auth/client-ip";
import { publicQrOrigin } from "~/server/public-qr/origin";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

export const runtime = "nodejs";

const SIGNIN_QR_WINDOW_MS = 15 * 60_000;
const SIGNIN_QR_MAX_PER_IP = 60;
const SIGNIN_QR_MAX_GLOBAL = 300;
const errorHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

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
    const signinUrl = new URL("/signin", origin).href;
    let png: Buffer;
    try {
      png = await QRCode.toBuffer(signinUrl, {
        type: "png",
        width: 640,
        margin: 4,
        errorCorrectionLevel: "M",
      });
    } catch {
      return Response.json(
        { error: "QR export is unavailable. Try again or contact the operator." },
        { status: 503, headers: errorHeaders },
      );
    }
    return new Response(new Uint8Array(png), {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, max-age=3600",
        "Content-Disposition": `${requestUrl.searchParams.has("download") ? "attachment" : "inline"}; filename="student-signin.png"`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
