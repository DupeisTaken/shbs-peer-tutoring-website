import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { getHelpAccess } from "~/server/help/access";
import {
  helpPrivateHeaders,
  permittedScreenshot,
  readScreenshot,
} from "~/server/help/assets";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HELP_IMAGES_WINDOW_MS = 60_000;
const HELP_IMAGES_MAX_PER_IP = 120;
const HELP_IMAGES_MAX_GLOBAL = 600;
const HELP_IMAGES_MAX_PER_USER = 120;
const HELP_IMAGE_ID_PATTERN = /^[a-z0-9-]{1,80}$/;

function rateLimitedResponse(retryAfterMs: number) {
  return new Response("Too many requests. Try again later.", {
    status: 429,
    headers: {
      ...helpPrivateHeaders,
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
        headers: helpPrivateHeaders,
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
        headers: helpPrivateHeaders,
      });
    try {
      const session = await auth();
      if (session?.user?.id) {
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
      const access = await getHelpAccess();
      const screenshot = permittedScreenshot(id, access.audiences, locale);
      if (!screenshot)
        return new Response("Not found", {
          status: 404,
          headers: helpPrivateHeaders,
        });
      return new Response(new Uint8Array(await readScreenshot(screenshot)), {
        headers: {
          ...helpPrivateHeaders,
          "Content-Type": "image/jpeg",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    } catch {
      return new Response(
        "Screenshot temporarily unavailable. Reload this guide to try again.",
        {
          status: 503,
          headers: helpPrivateHeaders,
        },
      );
    }
  });
}
