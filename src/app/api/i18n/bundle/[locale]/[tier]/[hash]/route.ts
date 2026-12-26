import { trustedClientIp } from "~/server/auth/client-ip";
import {
  buildFallbackBundleScript,
  getCompiledClientI18nBundle,
  isKnownClientI18nLocale,
  type ClientI18nTier,
} from "~/server/i18n/client-bundle";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

const VALID_TIERS = new Set<ClientI18nTier>([
  "public",
  "signed-in",
  "admin",
  "account-review",
]);
const LOCALE_PATTERN = /^[a-zA-Z0-9_-]{2,20}$/;
const HASH_PATTERN = /^[a-f0-9]{16}$/;
const BUNDLE_WINDOW_MS = 60_000;
// A school shares one public IP; keep per-IP headroom for class cohorts and
// rolling-deploy retries (up to 4 attempts per client in `useI18nBundle`).
const BUNDLE_MAX_PER_IP = 600;
const BUNDLE_MAX_GLOBAL = 2_400;
const BUNDLE_MISS_MAX_PER_IP = 200;
const BUNDLE_MISS_MAX_GLOBAL = 600;

function throttledBundleResponse(retryAfterMs: number): Response {
  return new Response("Too many requests", {
    status: 429,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/**
 * Content-hashed external JavaScript locale bundle endpoint.
 *
 * - Matched hashes return `Cache-Control: public, max-age=31536000, immutable`
 *   (or `private, max-age=31536000, immutable` for `admin` and `account-review`)
 *   so repeat SSR page loads transfer 0 bytes for the base translation catalog.
 * - Rolling-deploy hash mismatches still return valid JS keyed to the requested
 *   `bundleId` with `Cache-Control: no-store` so hydration never breaks mid-deploy,
 *   subject to tighter miss rate limits to bound CPU/bandwidth amplification.
 * - Unknown locale slugs are rejected with 404 so arbitrary paths cannot allocate memory.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ locale: string; tier: string; hash: string }> },
) {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`i18n-bundle:ip:${ip}`, {
      max: BUNDLE_MAX_PER_IP,
      windowMs: BUNDLE_WINDOW_MS,
    });
    if (!ipLimit.ok) return throttledBundleResponse(ipLimit.retryAfterMs);

    const globalLimit = rateLimit("i18n-bundle:global", {
      max: BUNDLE_MAX_GLOBAL,
      windowMs: BUNDLE_WINDOW_MS,
    });
    if (!globalLimit.ok) {
      return throttledBundleResponse(globalLimit.retryAfterMs);
    }

    const { locale, tier, hash: rawHash } = await context.params;
    const hash = rawHash.endsWith(".js") ? rawHash.slice(0, -3) : rawHash;
    if (
      !LOCALE_PATTERN.test(locale) ||
      !VALID_TIERS.has(tier as ClientI18nTier) ||
      !HASH_PATTERN.test(hash) ||
      !(await isKnownClientI18nLocale(locale))
    ) {
      return new Response("Not found", {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const typedTier = tier as ClientI18nTier;
    const compiled = await getCompiledClientI18nBundle(locale, typedTier, {
      registerForSsr: false,
    });
    const exactMatch = hash === compiled.hash;
    if (!exactMatch) {
      const missIpLimit = rateLimit(`i18n-bundle:miss:ip:${ip}`, {
        max: BUNDLE_MISS_MAX_PER_IP,
        windowMs: BUNDLE_WINDOW_MS,
      });
      if (!missIpLimit.ok) {
        return throttledBundleResponse(missIpLimit.retryAfterMs);
      }
      const missGlobalLimit = rateLimit("i18n-bundle:miss:global", {
        max: BUNDLE_MISS_MAX_GLOBAL,
        windowMs: BUNDLE_WINDOW_MS,
      });
      if (!missGlobalLimit.ok) {
        return throttledBundleResponse(missGlobalLimit.retryAfterMs);
      }
    }

    const body = exactMatch
      ? compiled.scriptBody
      : buildFallbackBundleScript(`${locale}.${typedTier}.${hash}`, compiled);
    const cacheControl = exactMatch
      ? typedTier === "admin" || typedTier === "account-review"
        ? "private, max-age=31536000, immutable"
        : "public, max-age=31536000, immutable"
      : "no-store";

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": cacheControl,
      },
    });
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response("Service shutting down", {
        status: 503,
        headers: {
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    throw error;
  });
}
