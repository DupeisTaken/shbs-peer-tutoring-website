import type { DefaultSession, NextAuthConfig } from "next-auth";
import type { DefaultJWT } from "next-auth/jwt";

/**
 * App roles. Keep the shared configuration independent of the Prisma client.
 * The Next 16 Node proxy checks credential generations before using these callbacks.
 * Must match the `Role` enum in schema.prisma.
 */
export type Role =
  "STUDENT" | "VIEWER" | "CREW" | "TUTOR" | "COORDINATOR" | "ADMIN" | "HEAD";

/** Rolling idle window for Auth.js JWT cookies (7 days). */
export const SESSION_IDLE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** Absolute maximum lifetime from initial authentication for management roles (7 days). */
export const MANAGEMENT_SESSION_ABSOLUTE_MAX_MS = 7 * 24 * 60 * 60_000;
/** Absolute maximum lifetime from initial authentication for participant/viewer roles (30 days). */
export const PARTICIPANT_SESSION_ABSOLUTE_MAX_MS = 30 * 24 * 60 * 60_000;
/** Maximum permitted forward clock skew for `authTime` (5 minutes). */
const MAX_AUTH_TIME_FUTURE_SKEW_MS = 5 * 60_000;

export function sessionAbsoluteMaxAgeMs(role: Role | undefined | null): number {
  return role === "STUDENT" ||
    role === "VIEWER" ||
    role === "CREW" ||
    role === "TUTOR"
    ? PARTICIPANT_SESSION_ABSOLUTE_MAX_MS
    : MANAGEMENT_SESSION_ABSOLUTE_MAX_MS;
}

/** Fail-closed absolute session expiry check against immutable `authTime` (ms). */
export function isSessionAbsoluteExpired(
  authTime: unknown,
  role: Role,
  now = Date.now(),
): boolean {
  if (
    typeof authTime !== "number" ||
    !Number.isFinite(authTime) ||
    authTime <= 0
  ) {
    return true;
  }
  if (authTime > now + MAX_AUTH_TIME_FUTURE_SKEW_MS) {
    return true;
  }
  return now - authTime >= sessionAbsoluteMaxAgeMs(role);
}

/**
 * Module augmentation: attach resolved `role` + `tutorId` (and user id) to the session so the
 * server can authorize without extra lookups.
 */
declare module "next-auth" {
  interface User {
    /** Version read with the password/OTP evidence, never copied from a client request. */
    sessionVersion?: number;
  }
  interface Session extends DefaultSession {
    user: {
      id: string;
    } & DefaultSession["user"];
    role: Role;
    tutorId: string | null;
    /** Server-owned generations; client input never updates these values. */
    sessionVersion?: number;
    historyAccessRevision?: number;
    /** Live access-boundary state projected from PostgreSQL on every request. */
    suspended?: boolean;
    departed?: boolean;
    observerRevoked?: boolean;
    crewStatus?: string | null;
    canTranslate?: boolean;
    tuteeMember?: boolean;
    mustChangePassword?: boolean;
    emailVerified?: boolean;
  }
}

declare module "next-auth/jwt" {
  interface JWT extends DefaultJWT {
    /** Missing on pre-migration sessions, which must sign in again. */
    sessionVersion?: number;
    historyAccessRevision?: number;
    /** Immutable timestamp (ms since epoch) stamped at initial sign-in. */
    authTime?: number;
    role: Role;
    tutorId: string | null;
    suspended?: boolean;
    departed?: boolean;
    observerRevoked?: boolean;
    crewStatus?: string | null;
    canTranslate?: boolean;
    tuteeMember?: boolean;
    mustChangePassword?: boolean;
    emailVerified?: boolean;
  }
}

/**
 * Sanitize Auth.js `callbacks.redirect` targets to strictly same-origin URLs free
 * of protocol-relative (`//`), backslash (`/\`), control-character, or encoded
 * path-separator tricks, while preserving legitimate same-origin Auth.js redirects
 * (including `/signin?callbackUrl=%2F...` and `/signin?error=...` flows).
 */
export function sanitizeAuthRedirectUrl(url: string, baseUrl: string): string {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return baseUrl;
  }
  const fallback = base.origin;
  if (
    typeof url !== "string" ||
    !url ||
    /[\\\s\u0000-\u001f\u007f]/.test(url) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(url) ||
    url.startsWith("//")
  ) {
    return fallback;
  }
  try {
    const parsed = new URL(url, base);
    if (
      parsed.origin !== base.origin ||
      parsed.username ||
      parsed.password ||
      parsed.pathname.startsWith("//") ||
      /%(?:2f|5c)|%25(?:2f|5c)/i.test(parsed.pathname)
    ) {
      return fallback;
    }
    const decodedPathname = decodeURIComponent(parsed.pathname);
    if (
      decodedPathname.startsWith("//") ||
      /[\\\u0000-\u001f\u007f]/.test(decodedPathname)
    ) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

/**
 * Provider-independent base Auth.js config.
 *
 * Contains the proxy session configuration: the JWT session strategy, custom sign-in page,
 * and pure callbacks (`authorized`, `session`). The Credentials provider (whose `authorize`
 * touches the database to verify passwords) and the DB-backed `jwt` callback are added in
 * `index.ts`, which runs on the Node runtime only.
 *
 * The proxy does not need the Credentials provider to decode cookies, so it stays empty here.
 * Both the Node proxy and the full auth callbacks separately verify live session generations.
 *
 * @see https://authjs.dev/getting-started/providers/credentials
 */
export const authConfig = {
  providers: [],
  session: {
    strategy: "jwt",
    maxAge: SESSION_IDLE_MAX_AGE_SECONDS,
  },
  pages: {
    signIn: "/signin",
  },
  callbacks: {
    /** Used by the middleware: the landing, sign-in, and exact public signup pages are
     *  public; everything else requires sign-in. */
    authorized({ auth, request }) {
      const { pathname } = request.nextUrl;
      const PUBLIC = [
        "/",
        "/about",
        "/privacy",
        "/help",
        "/login",
        "/signin",
        "/signup",
        "/signup/account",
        "/tutor-signup",
        "/crew-signup",
        "/crew",
        "/viewer-signup",
        "/forgot-password",
        "/reset-password",
        // Signed email links let recipients opt out without an active session.
        "/unsubscribe",
        // Purpose-separated capability grants only this request appeal, never an account.
        "/request-appeal",
        "/register",
        "/register-account",
        "/tutee",
        "/tutee/account",
        "/tutee-signup",
        "/tutee-signup/account",
        // This exact mailbox-capability page must mount before its fragment is
        // consumed; adjacent routes still require an authenticated account.
        "/tutee-signup/appeal",
        "/tutor",
        "/viewer",
        "/history/claim",
      ];
      // Public landing-section detail pages (/p/<slug>) — the page itself gates unpublished ones.
      if (
        PUBLIC.includes(pathname) ||
        pathname.startsWith("/p/") ||
        pathname.startsWith("/help/")
      )
        return true;
      return !!auth?.user;
    },
    /** Keep Auth.js redirect destinations strictly same-origin and free of
     * double-slash, backslash, or control-character path tricks. */
    redirect({ url, baseUrl }) {
      return sanitizeAuthRedirectUrl(url, baseUrl);
    },
    /** Expose role + tutorId + live access-boundary state (decoded from the JWT) on the session. Pure — no DB access. */
    session({ session, token }) {
      session.user.id = token.sub ?? session.user.id;
      if (typeof token.email === "string") session.user.email = token.email;
      session.role = token.role;
      session.tutorId = token.tutorId;
      session.sessionVersion = token.sessionVersion;
      session.historyAccessRevision = token.historyAccessRevision ?? 0;
      const hasAccessBoundary =
        token.suspended !== undefined ||
        token.departed !== undefined ||
        token.observerRevoked !== undefined ||
        token.crewStatus !== undefined ||
        token.canTranslate !== undefined ||
        token.tuteeMember !== undefined ||
        token.mustChangePassword !== undefined ||
        token.emailVerified !== undefined;
      if (hasAccessBoundary) {
        session.suspended = Boolean(token.suspended);
        session.departed = Boolean(token.departed);
        session.observerRevoked = Boolean(token.observerRevoked);
        session.crewStatus =
          typeof token.crewStatus === "string" ? token.crewStatus : null;
        session.canTranslate = Boolean(token.canTranslate);
        session.tuteeMember = Boolean(token.tuteeMember);
        session.mustChangePassword = Boolean(token.mustChangePassword);
        session.emailVerified = Boolean(token.emailVerified);
      } else {
        delete session.suspended;
        delete session.departed;
        delete session.observerRevoked;
        delete session.crewStatus;
        delete session.canTranslate;
        delete session.tuteeMember;
        delete session.mustChangePassword;
        delete session.emailVerified;
      }
      return session;
    },
  },
} satisfies NextAuthConfig;
