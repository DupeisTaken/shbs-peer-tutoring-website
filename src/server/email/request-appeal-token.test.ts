import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  REQUEST_APPEAL_TTL_MS,
  requestAppealToken,
  verifyRequestAppealToken,
} from "./request-appeal-token";

const now = new Date("2026-10-09T00:00:00Z").getTime();
const createdAt = new Date(now);

beforeEach(() =>
  vi.stubEnv("AUTH_SECRET", "synthetic-appeal-secret-at-least-32-chars"),
);
afterEach(() => vi.unstubAllEnvs());

it("signs and verifies request appeal tokens within TTL and rejects expired or tampered tokens", () => {
  const token = requestAppealToken("notice-appeal-1", createdAt);
  expect(verifyRequestAppealToken(token, now)).toBe("notice-appeal-1");
  expect(
    verifyRequestAppealToken(token, now + REQUEST_APPEAL_TTL_MS - 1000),
  ).toBe("notice-appeal-1");
  expect(verifyRequestAppealToken(token, now + REQUEST_APPEAL_TTL_MS)).toBeNull();
  expect(
    verifyRequestAppealToken(token.replace("notice-appeal-1", "notice-2"), now),
  ).toBeNull();
});

it("supports scoped previous-key grace period during rotation and fails closed when expired or <32 chars", () => {
  const oldSecret = "previous-appeal-secret-at-least-32-chars!";
  const newSecret = "current-appeal-secret-at-least-32-chars!!";
  vi.stubEnv("AUTH_SECRET", oldSecret);
  const oldToken = requestAppealToken("notice-old", createdAt);

  vi.stubEnv("AUTH_SECRET", newSecret);
  expect(verifyRequestAppealToken(oldToken, now)).toBeNull();

  vi.stubEnv("EMAIL_CAPABILITY_PREVIOUS_SECRET", oldSecret);
  vi.stubEnv(
    "EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT",
    new Date(now + 60_000).toISOString(),
  );
  expect(verifyRequestAppealToken(oldToken, now)).toBe("notice-old");

  // Newly issued tokens always sign with primary AUTH_SECRET.
  const freshToken = requestAppealToken("notice-fresh", createdAt);
  vi.stubEnv("EMAIL_CAPABILITY_PREVIOUS_SECRET", "");
  expect(verifyRequestAppealToken(freshToken, now)).toBe("notice-fresh");

  // Expired grace window fails closed.
  vi.stubEnv("EMAIL_CAPABILITY_PREVIOUS_SECRET", oldSecret);
  vi.stubEnv(
    "EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT",
    new Date(now - 1).toISOString(),
  );
  expect(verifyRequestAppealToken(oldToken, now)).toBeNull();

  // Short previous secret (<32 chars) fails closed.
  vi.stubEnv("AUTH_SECRET", "too-short-secret");
  const shortToken = requestAppealToken("notice-short", createdAt);
  vi.stubEnv("AUTH_SECRET", newSecret);
  vi.stubEnv("EMAIL_CAPABILITY_PREVIOUS_SECRET", "too-short-secret");
  vi.stubEnv(
    "EMAIL_CAPABILITY_PREVIOUS_SECRET_EXPIRES_AT",
    new Date(now + 60_000).toISOString(),
  );
  expect(verifyRequestAppealToken(shortToken, now)).toBeNull();
});
