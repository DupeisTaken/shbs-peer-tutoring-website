import {
  buildFallbackBundleScript,
  getCompiledClientI18nBundle,
  type ClientI18nTier,
} from "~/server/i18n/client-bundle";
import { withInFlightRequest } from "~/server/shutdown";

const VALID_TIERS = new Set<ClientI18nTier>(["public", "signed-in", "admin"]);
const LOCALE_PATTERN = /^[a-zA-Z0-9_-]{2,20}$/;
const HASH_PATTERN = /^[a-f0-9]{16}$/;

/**
 * Content-hashed external JavaScript locale bundle endpoint.
 *
 * - Matched hashes return `Cache-Control: public, max-age=31536000, immutable`
 *   (or `private, max-age=31536000, immutable` for `admin`) so repeat SSR page
 *   loads transfer 0 bytes for the 118–227 KB base translation catalog.
 * - Rolling-deploy hash mismatches still return valid JS keyed to the requested
 *   `bundleId` with `Cache-Control: no-store` so hydration never breaks mid-deploy.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ locale: string; tier: string; hash: string }> },
) {
  return withInFlightRequest(async () => {
    const { locale, tier, hash: rawHash } = await context.params;
    const hash = rawHash.endsWith(".js") ? rawHash.slice(0, -3) : rawHash;
    if (
      !LOCALE_PATTERN.test(locale) ||
      !VALID_TIERS.has(tier as ClientI18nTier) ||
      !HASH_PATTERN.test(hash)
    ) {
      return new Response("Not found", {
        status: 404,
        headers: { "Cache-Control": "no-store" },
      });
    }

    const typedTier = tier as ClientI18nTier;
    const compiled = await getCompiledClientI18nBundle(locale, typedTier);
    const exactMatch = hash === compiled.hash;
    const body = exactMatch
      ? compiled.scriptBody
      : buildFallbackBundleScript(`${locale}.${typedTier}.${hash}`, compiled);
    const cacheControl = exactMatch
      ? typedTier === "admin"
        ? "private, max-age=31536000, immutable"
        : "public, max-age=31536000, immutable"
      : "no-store";

    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": cacheControl,
      },
    });
  });
}
