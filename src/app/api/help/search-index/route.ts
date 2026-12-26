import type { HelpAccess } from "~/lib/help/access";
import { helpArticles } from "~/lib/help/catalogue";
import { buildHelpSearchText } from "~/lib/help/search-text";
import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { getHelpAccess } from "~/server/help/access";
import { helpPrivateHeaders } from "~/server/help/assets";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HELP_SEARCH_WINDOW_MS = 60_000;
const HELP_SEARCH_MAX_PER_IP = 60;
const HELP_SEARCH_MAX_GLOBAL = 300;
const HELP_SEARCH_MAX_PER_USER = 60;

function rateLimitedResponse(retryAfterMs: number) {
  return new Response("Too many requests. Try again later.", {
    status: 429,
    headers: {
      ...helpPrivateHeaders,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/**
 * Authorized full-text search index for `/help`, loaded once on search focus or first input.
 * Always resolves live permissions via `getHelpAccess()` and filters strictly by `access.audiences`
 * (NEVER `downloadableAudiences`), with `Cache-Control: private, no-store` and `Vary: Cookie`.
 */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    const locale = new URL(request.url).searchParams.get("locale") ?? "en";
    if (locale !== "en" && locale !== "zh") {
      return new Response("Unsupported language", {
        status: 400,
        headers: helpPrivateHeaders,
      });
    }

    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`help-search-index:ip:${ip}`, {
      max: HELP_SEARCH_MAX_PER_IP,
      windowMs: HELP_SEARCH_WINDOW_MS,
      namespace: "public-endpoints",
    });
    if (!ipLimit.ok) return rateLimitedResponse(ipLimit.retryAfterMs);

    try {
      const session = await auth();
      let access: HelpAccess;
      if (session?.user?.id) {
        // Resolve live account status before granting an isolated authenticated bucket
        // so downgraded sessions stay bounded by the shared public global cap.
        access = await getHelpAccess(session);
        if (access.authenticated) {
          const userLimit = rateLimit(
            `help-search-index:user:${session.user.id}`,
            {
              max: HELP_SEARCH_MAX_PER_USER,
              windowMs: HELP_SEARCH_WINDOW_MS,
              namespace: "authenticated",
            },
          );
          if (!userLimit.ok) return rateLimitedResponse(userLimit.retryAfterMs);
        } else {
          const globalPublicLimit = rateLimit(
            "help-search-index:public:global",
            {
              max: HELP_SEARCH_MAX_GLOBAL,
              windowMs: HELP_SEARCH_WINDOW_MS,
              namespace: "public-endpoints",
            },
          );
          if (!globalPublicLimit.ok)
            return rateLimitedResponse(globalPublicLimit.retryAfterMs);
        }
      } else {
        const globalPublicLimit = rateLimit("help-search-index:public:global", {
          max: HELP_SEARCH_MAX_GLOBAL,
          windowMs: HELP_SEARCH_WINDOW_MS,
          namespace: "public-endpoints",
        });
        if (!globalPublicLimit.ok)
          return rateLimitedResponse(globalPublicLimit.retryAfterMs);
        access = await getHelpAccess(session);
      }

      const index: Record<string, string> = {};
      for (const article of helpArticles) {
        if (!access.audiences.includes(article.audience)) continue;
        index[article.slug] = buildHelpSearchText(article, locale);
      }

      return Response.json(
        { locale, index },
        {
          status: 200,
          headers: helpPrivateHeaders,
        },
      );
    } catch {
      return new Response("Search index temporarily unavailable.", {
        status: 503,
        headers: helpPrivateHeaders,
      });
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response("Service shutting down", {
        status: 503,
        headers: helpPrivateHeaders,
      });
    }
    throw error;
  });
}
