import { describe, expect, it } from "vitest";
import {
  extractPendingTwoFactorFromHeader,
  parsePendingTwoFactorCookie,
  PENDING_2FA_COOKIE,
  PENDING_2FA_MAX_LIFETIME_MS,
  PENDING_2FA_MAX_RESENDS,
  serializePendingTwoFactorCookie,
} from "./pending-two-factor";

describe("pending 2FA cookie", () => {
  const issuedAt = Date.now();
  const sample = {
    userId: "user-123",
    sessionVersion: 2,
    codeRowId: "code-row-abc",
    expiresAt: issuedAt + 600_000,
    issuedAt,
    resendCount: 0,
  };

  it("round-trips a signed payload and rejects tampering, expiry, lifetime cap, or resend cap", () => {
    const raw = serializePendingTwoFactorCookie(sample);
    expect(parsePendingTwoFactorCookie(raw, issuedAt + 1_000)).toEqual(sample);

    // Tampered payload
    const [payload, sig] = raw.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...sample, userId: "victim-999" }),
      "utf8",
    ).toString("base64url");
    expect(parsePendingTwoFactorCookie(`${forgedPayload}.${sig}`)).toBeNull();

    // Tampered signature
    expect(
      parsePendingTwoFactorCookie(`${payload}.${sig!.slice(0, -2)}AA`),
    ).toBeNull();

    // Expired
    expect(
      parsePendingTwoFactorCookie(raw, sample.expiresAt + 1),
    ).toBeNull();

    // Exceeds absolute lifetime cap from issuedAt
    const extended = serializePendingTwoFactorCookie({
      ...sample,
      expiresAt: issuedAt + PENDING_2FA_MAX_LIFETIME_MS + 60_000,
    });
    expect(parsePendingTwoFactorCookie(extended, issuedAt + 1_000)).toBeNull();

    // Exceeds max resends
    const tooManyResends = serializePendingTwoFactorCookie({
      ...sample,
      resendCount: PENDING_2FA_MAX_RESENDS + 1,
    });
    expect(
      parsePendingTwoFactorCookie(tooManyResends, issuedAt + 1_000),
    ).toBeNull();
  });

  it("extracts the pending cookie value from a Cookie header", () => {
    const raw = serializePendingTwoFactorCookie(sample);
    const extracted = extractPendingTwoFactorFromHeader(
      `theme=dark; ${PENDING_2FA_COOKIE}=${encodeURIComponent(raw)}; other=1`,
    );
    expect(extracted).toBe(raw);
    expect(extractPendingTwoFactorFromHeader("theme=dark")).toBeNull();
  });
});
