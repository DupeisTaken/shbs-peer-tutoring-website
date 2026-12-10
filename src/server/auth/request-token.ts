import NextAuth, { type NextAuthConfig } from "next-auth";
import { getToken, type JWT } from "next-auth/jwt";
import { authConfig } from "./config";

const SESSION_COOKIE_PATTERN =
  /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/;

let cachedSecret: NextAuthConfig["secret"] | undefined;
function resolveAuthSecret(): NextAuthConfig["secret"] {
  if (cachedSecret !== undefined) return cachedSecret;
  const runtimeAuthConfig: NextAuthConfig = { ...authConfig };
  NextAuth(runtimeAuthConfig);
  cachedSecret =
    runtimeAuthConfig.secret ??
    process.env.AUTH_SECRET ??
    process.env.NEXTAUTH_SECRET;
  return cachedSecret;
}

function parseCookieNames(cookieHeader: string): string[] {
  const names: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (SESSION_COOKIE_PATTERN.test(name)) {
      names.push(name);
    }
  }
  return names;
}

export function hasSessionCookie(request: Request): boolean {
  const cookieHeader = request.headers.get("cookie");
  return !!cookieHeader && parseCookieNames(cookieHeader).length > 0;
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
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  const matchedNames = parseCookieNames(cookieHeader);
  const secret = resolveAuthSecret();
  if (!matchedNames.length || !secret || (Array.isArray(secret) && !secret.length)) {
    return null;
  }
  const baseNames = new Set(
    matchedNames.map((name) => name.replace(/\.\d+$/, "")),
  );
  // Prefer the __Secure- cookie name when both are present, matching Auth.js.
  const ordered = [...baseNames].sort((a, b) =>
    a.startsWith("__Secure-") === b.startsWith("__Secure-")
      ? 0
      : a.startsWith("__Secure-")
        ? -1
        : 1,
  );
  for (const cookieName of ordered) {
    const token = await getToken({
      req: { headers: new Headers({ cookie: cookieHeader }) },
      cookieName,
      secret,
    });
    if (token?.sub) return token;
  }
  return null;
}
