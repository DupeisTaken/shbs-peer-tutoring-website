import type { HelpAccess } from "~/lib/help/access";
import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { toResponseBytes } from "~/server/binary-body";
import { getHelpAccess } from "~/server/help/access";
import {
  helpPrivateHeaders,
  permittedScreenshot,
  readScreenshot,
} from "~/server/help/assets";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HELP_IMAGES_WINDOW_MS = 60_000;
const HELP_IMAGES_MAX_PER_IP = 120;
const HELP_IMAGES_MAX_GLOBAL = 600;
const HELP_IMAGES_MAX_PER_USER = 120;
const HELP_IMAGE_ID_PATTERN = /^[a-z0-9-]{1,80}$/;

// Coalesce concurrent cold disk reads for identical screenshot files so bursts share
// one Buffer in flight without retaining a permanent RAM cache.
const inFlightScreenshotReads = new Map<string, Promise<Buffer>>();

function readScreenshotCoalesced(
  screenshot: NonNullable<ReturnType<typeof permittedScreenshot>>,
): Promise<Buffer> {
  const existing = inFlightScreenshotReads.get(screenshot.file);
  if (existing) return existing;
  const pending = readScreenshot(screenshot).finally(() => {
    if (inFlightScreenshotReads.get(screenshot.file) === pending) {
      inFlightScreenshotReads.delete(screenshot.file);
    }
  });
  inFlightScreenshotReads.set(screenshot.file, pending);
  return pending;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalize = (value: string) => value.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return ifNoneMatch
    .split(",")
    .some((candidate) => candidate.trim() === "*" || normalize(candidate) === expected);
}

const helpImageHeaders = {
  ...helpPrivateHeaders,
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; sandbox",
};

function rateLimitedResponse(retryAfterMs: number) {
  return new Response("Too many requests. Try again later.", {
    status: 429,
    headers: {
      ...helpImageHeaders,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withInFlightRequest(async () => {
    const { id } = await context.params;
    const locale = new URL(request.url).searchParams.get("locale") ?? "en";
    if (locale !== "en" && locale !== "zh")
      return new Response("Unsupported language", {
        status: 400,
        headers: helpImageHeaders,
      });
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`help-images:ip:${ip}`, {
      max: HELP_IMAGES_MAX_PER_IP,
      windowMs: HELP_IMAGES_WINDOW_MS,
      namespace: "public-endpoints",
    });
    if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfterMs);
    if (!HELP_IMAGE_ID_PATTERN.test(id))
      return new Response("Not found", {
        status: 404,
        headers: helpImageHeaders,
      });
    try {
      const session = await auth();
      let access: HelpAccess;
      if (session?.user?.id) {
        // Resolve live account status before granting an isolated authenticated bucket
        // so downgraded sessions stay bounded by the shared public global cap.
        access = await getHelpAccess(session);
        if (access.authenticated) {
          const userLimit = rateLimit(`help-images:user:${session.user.id}`, {
            max: HELP_IMAGES_MAX_PER_USER,
            windowMs: HELP_IMAGES_WINDOW_MS,
            namespace: "authenticated",
          });
          if (!userLimit.ok) return rateLimitedResponse(userLimit.retryAfterMs);
        } else {
          const globalPublicLimit = rateLimit("help-images:public:global", {
            max: HELP_IMAGES_MAX_GLOBAL,
            windowMs: HELP_IMAGES_WINDOW_MS,
            namespace: "public-endpoints",
          });
          if (!globalPublicLimit.ok)
            return rateLimitedResponse(globalPublicLimit.retryAfterMs);
        }
      } else {
        // Unauthenticated traffic is globally bounded before invoking getHelpAccess()
        // so public floods never incur downstream access lookups or disk reads.
        const globalPublicLimit = rateLimit("help-images:public:global", {
          max: HELP_IMAGES_MAX_GLOBAL,
          windowMs: HELP_IMAGES_WINDOW_MS,
          namespace: "public-endpoints",
        });
        if (!globalPublicLimit.ok)
          return rateLimitedResponse(globalPublicLimit.retryAfterMs);
        access = await getHelpAccess(session);
      }
      const screenshot = permittedScreenshot(id, access.audiences, locale);
      if (!screenshot)
        return new Response("Not found", {
          status: 404,
          headers: helpImageHeaders,
        });
      // Every request still runs live auth + audience allowlist checks above (`private, no-cache`
      // forces revalidation on every repeat visit and forbids shared caches), while matching ETag
      // returns `304 Not Modified` with 0 disk I/O and 0 transferred bytes.
      const etag = `"help-${screenshot.id}-${screenshot.locale}-${screenshot.sha256}"`;
      const successHeaders = {
        ...helpImageHeaders,
        "Cache-Control": "private, no-cache",
        ETag: etag,
      };
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: successHeaders,
        });
      }
      const bytes = toResponseBytes(await readScreenshotCoalesced(screenshot));
      return new Response(bytes, {
        headers: {
          ...successHeaders,
          "Content-Type": "image/jpeg",
          "Content-Length": String(bytes.byteLength),
        },
      });
    } catch {
      return new Response(
        "Screenshot temporarily unavailable. Reload this guide to try again.",
        {
          status: 503,
          headers: helpImageHeaders,
        },
      );
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response("Service shutting down", {
        status: 503,
        headers: helpImageHeaders,
      });
    }
    throw error;
  });
}
