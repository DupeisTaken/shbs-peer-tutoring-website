import { createHmac, timingSafeEqual } from "node:crypto";
import { emailOrigin } from "./urls";
const PURPOSE = "shbs:request-invalidity-appeal:v1";
export const REQUEST_APPEAL_TOKEN_MAX = 512;
export const REQUEST_APPEAL_TTL_MS = 90 * 24 * 60 * 60_000;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function signingSecret() {
  const secret = process.env.AUTH_SECRET;
  if (!secret?.trim())
    throw new Error("Configure AUTH_SECRET for request appeal links.");
  return secret;
}

function previousCapabilitySecret(now: number): string | null {
  const previous = process.env.EMAIL_CAPABILITY_PREVIOUS_SECRET;
  const expiresRaw = process.env.EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT;
  if (!previous || previous.length < 32 || !expiresRaw) return null;
  const trimmed = expiresRaw.trim();
  if (!ISO_TIMESTAMP_RE.test(trimmed)) return null;
  const expiresAtMs = Date.parse(trimmed);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return null;
  return previous;
}

function sign(payload: string, secret = signingSecret()) {
  return createHmac("sha256", secret).update(`${PURPOSE}\n${payload}`).digest();
}
/** The token grants only a limited appeal/status capability. Retry keeps the
 * notice ID and its original expiry; no address, request data or account grant. */
export function requestAppealToken(id: string, createdAt: Date) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id))
    throw new Error("Invalid request notice identifier.");
  const payload = `v1.${id}.${Math.floor((createdAt.getTime() + REQUEST_APPEAL_TTL_MS) / 1000)}`;
  return `${payload}.${sign(payload).toString("base64url")}`;
}
export function verifyRequestAppealToken(token: string, now = Date.now()) {
  if (token.length > REQUEST_APPEAL_TOKEN_MAX) return null;
  const match =
    /^(v1\.([a-zA-Z0-9_-]{1,128})\.([0-9]{1,12}))\.([a-zA-Z0-9_-]{43})$/.exec(
      token,
    );
  if (!match || Number(match[3]) * 1000 <= now) return null;
  const actual = Buffer.from(match[4]!, "base64url");
  if (actual.toString("base64url") !== match[4]) return null;
  const expected = sign(match[1]!);
  if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
    return match[2]!;
  }
  const previous = previousCapabilitySecret(now);
  if (previous) {
    const previousExpected = sign(match[1]!, previous);
    if (
      actual.length === previousExpected.length &&
      timingSafeEqual(actual, previousExpected)
    ) {
      return match[2]!;
    }
  }
  return null;
}
/** Matches `verifyRequestAppealToken`'s exact whole-second expiry cutoff so
 * retries never sign or advertise an already-expired appeal capability. */
export function isRequestAppealWindowOpen(
  createdAt: Date,
  now = Date.now(),
): boolean {
  const expiresAtSec = Math.floor(
    (createdAt.getTime() + REQUEST_APPEAL_TTL_MS) / 1000,
  );
  return (
    Number.isFinite(expiresAtSec) &&
    expiresAtSec >= 0 &&
    expiresAtSec <= 999_999_999_999 &&
    expiresAtSec * 1000 > now
  );
}
export function requestAppealUrl(id: string, createdAt: Date) {
  return `${emailOrigin()}/request-appeal?token=${encodeURIComponent(requestAppealToken(id, createdAt))}`;
}
