import { getToken, type JWT } from "next-auth/jwt";
import { authConfig } from "./config";
import { shouldUseSecureCookiePrefix } from "./pending-two-factor";
import {
  configuredAuthSecrets,
  extractSessionCookieCandidates,
  isSecureSessionCookieName,
  parseSessionCookieNames,
} from "./session-cookies";

function resolveAuthSecret(): string | string[] | null {
  const secrets = configuredAuthSecrets(
    "secret" in authConfig ? (authConfig as { secret?: string | string[] }).secret : undefined,
  );
  if (secrets.length === 0) return null;
  return secrets.length === 1 ? secrets[0]! : secrets;
}

export function hasSessionCookie(request: Request): boolean {
  return parseSessionCookieNames(request.headers.get("cookie")).length > 0;
}

/**
 * Decode and cryptographically verify the Auth.js session JWT directly from the
 * incoming HTTP Cookie header with zero database queries. Callers MUST still
 * verify live `sessionVersion`, `mergedIntoId`, `recoveryVoidedAt`, and
 * `historyAccessRevision` against Postgres before authorizing any response.
 */
export async function readRequestSessionToken(
  request: Request,
): Promise<JWT | null> {
  const candidates = extractSessionCookieCandidates(
    request.headers.get("cookie"),
  );
  const secret = resolveAuthSecret();
  if (!candidates || !secret) {
    return null;
  }
  const requireSecure = shouldUseSecureCookiePrefix();
  for (const candidate of candidates) {
    if (requireSecure && !isSecureSessionCookieName(candidate.cookieName)) {
      continue;
    }
    try {
      const token = await getToken({
        req: { headers: new Headers({ cookie: candidate.cookieHeader }) },
        cookieName: candidate.cookieName,
        secret,
      });
      if (token && typeof token.sub === "string" && token.sub.length > 0) {
        return token;
      }
    } catch {
      // Fail closed on decryption/format errors and check any remaining namespace.
    }
  }
  return null;
}
