import { afterEach, expect, it, vi } from "vitest";
import {
  extractPendingTwoFactorFromHeader,
  HOST_PENDING_2FA_COOKIE,
  LEGACY_PENDING_2FA_COOKIE,
  parsePendingTwoFactorCookie,
  pendingTwoFactorCookieName,
  pendingTwoFactorCookieOptions,
  readPendingTwoFactorFromCookies,
  serializePendingTwoFactorCookie,
} from "./pending-two-factor";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("uses __Host-shbs-pending-2fa with Secure, HttpOnly, SameSite=Lax, Path=/, and no Domain in production HTTPS", () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "https://pt.example.test");

  expect(pendingTwoFactorCookieName()).toBe(HOST_PENDING_2FA_COOKIE);
  const options = pendingTwoFactorCookieOptions(600);
  expect(options).toEqual({
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: true,
    maxAge: 600,
  });
  expect("domain" in options).toBe(false);
});

it("preserves shbs-pending-2fa on HTTP development and local HTTP preview", () => {
  vi.stubEnv("NODE_ENV", "development");
  expect(pendingTwoFactorCookieName()).toBe(LEGACY_PENDING_2FA_COOKIE);
  expect(pendingTwoFactorCookieOptions(600).secure).toBe(false);

  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "http://localhost:3000");
  expect(pendingTwoFactorCookieName()).toBe(LEGACY_PENDING_2FA_COOKIE);
  expect(pendingTwoFactorCookieOptions(600).secure).toBe(false);
});

it("prefers __Host- cookie and falls back to legacy shbs-pending-2fa during rollout", () => {
  const header = `${LEGACY_PENDING_2FA_COOKIE}=legacy-val; ${HOST_PENDING_2FA_COOKIE}=host-val`;
  expect(extractPendingTwoFactorFromHeader(header)).toBe("host-val");
  expect(
    extractPendingTwoFactorFromHeader(`${LEGACY_PENDING_2FA_COOKIE}=legacy-val`),
  ).toBe("legacy-val");

  const map = new Map<string, string>([
    [LEGACY_PENDING_2FA_COOKIE, "legacy-val"],
  ]);
  const store = {
    get: (name: string) =>
      map.has(name) ? { value: map.get(name)! } : undefined,
  };
  expect(readPendingTwoFactorFromCookies(store)).toBe("legacy-val");
  map.set(HOST_PENDING_2FA_COOKIE, "host-val");
  expect(readPendingTwoFactorFromCookies(store)).toBe("host-val");
});

it("never accepts EMAIL_CAPABILITY_PREVIOUS_SECRET for pending 2FA cookies", () => {
  const now = Date.now();
  const payload = {
    userId: "user-1",
    sessionVersion: 1,
    codeRowId: "row-1",
    issuedAt: now,
    expiresAt: now + 60_000,
    resendCount: 0,
  };
  const oldSecret = "old-secret-at-least-32-characters-long!";
  vi.stubEnv("AUTH_SECRET", oldSecret);
  const raw = serializePendingTwoFactorCookie(payload);

  vi.stubEnv("EMAIL_CAPABILITY_PREVIOUS_SECRET", oldSecret);
  vi.stubEnv(
    "EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT",
    new Date(now + 300_000).toISOString(),
  );
  // Still parses with current env.AUTH_SECRET; tampered signature never falls back.
  expect(parsePendingTwoFactorCookie(raw, now)).toEqual(payload);
  expect(
    parsePendingTwoFactorCookie(raw.slice(0, -1) + (raw.endsWith("A") ? "B" : "A"), now),
  ).toBeNull();
});
