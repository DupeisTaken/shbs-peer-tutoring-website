import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPACT_JWE_RE,
  MAX_SESSION_COOKIE_CHUNKS,
  MAX_SESSION_COOKIE_VALUE_BYTES,
  configuredAuthSecrets,
  extractSessionCookieCandidates,
  isSecureSessionCookieName,
  parseSessionCookieNames,
} from "./session-cookies";

const SAMPLE_JWE = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIn0..ivpart1234.cipher5678.tag9012";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("session-cookies", () => {
  it("recognizes __Host-, __Secure-, and plain session cookie names and orders candidates by priority", () => {
    const header = [
      `authjs.session-token=${SAMPLE_JWE}`,
      `__Secure-authjs.session-token=${SAMPLE_JWE}`,
      `__Host-authjs.session-token=${SAMPLE_JWE}`,
    ].join("; ");

    expect(parseSessionCookieNames(header)).toEqual([
      "authjs.session-token",
      "__Secure-authjs.session-token",
      "__Host-authjs.session-token",
    ]);

    const candidates = extractSessionCookieCandidates(header);
    expect(candidates?.map((c) => c.cookieName)).toEqual([
      "__Host-authjs.session-token",
      "__Secure-authjs.session-token",
      "authjs.session-token",
    ]);
    expect(isSecureSessionCookieName("__Host-authjs.session-token")).toBe(true);
    expect(isSecureSessionCookieName("__Secure-authjs.session-token")).toBe(true);
    expect(isSecureSessionCookieName("authjs.session-token")).toBe(false);
  });

  it("rejects non-JWE syntax, non-contiguous chunks, >16 chunks, mixed single+chunk, and >16 KiB values", () => {
    expect(COMPACT_JWE_RE.test(SAMPLE_JWE)).toBe(true);
    expect(COMPACT_JWE_RE.test("not-a-jwe")).toBe(false);
    expect(extractSessionCookieCandidates(null)).toBeNull();
    expect(extractSessionCookieCandidates("authjs.session-token=not-a-jwe")).toBeNull();
    expect(
      extractSessionCookieCandidates(
        `authjs.session-token.0=${SAMPLE_JWE.slice(0, 20)}; authjs.session-token.2=${SAMPLE_JWE.slice(20)}`,
      ),
    ).toBeNull();
    expect(
      extractSessionCookieCandidates(
        `authjs.session-token=${SAMPLE_JWE}; authjs.session-token.0=abc`,
      ),
    ).toBeNull();

    // >16 chunks rejected
    const tooManyChunks = Array.from(
      { length: MAX_SESSION_COOKIE_CHUNKS + 1 },
      (_, i) => `authjs.session-token.${i}=aaa`,
    ).join("; ");
    expect(extractSessionCookieCandidates(tooManyChunks)).toBeNull();

    // >16 KiB value rejected
    const oversizedJwe = `aaa..bbb.${"c".repeat(MAX_SESSION_COOKIE_VALUE_BYTES)}.ddd`;
    expect(
      extractSessionCookieCandidates(`authjs.session-token=${oversizedJwe}`),
    ).toBeNull();

    // Malformed percent encoding rejected
    expect(
      extractSessionCookieCandidates("authjs.session-token=%E0%A4%A"),
    ).toBeNull();
  });

  it("reassembles out-of-order contiguous chunks up to bounds", () => {
    const mid = Math.floor(SAMPLE_JWE.length / 2);
    const candidates = extractSessionCookieCandidates(
      `__Host-authjs.session-token.1=${SAMPLE_JWE.slice(mid)}; __Host-authjs.session-token.0=${SAMPLE_JWE.slice(0, mid)}`,
    );
    expect(candidates).toHaveLength(1);
    expect(candidates![0]).toMatchObject({
      cookieName: "__Host-authjs.session-token",
      rawNames: [
        "__Host-authjs.session-token.0",
        "__Host-authjs.session-token.1",
      ],
    });
  });

  it("resolves configured auth secrets in rotation order", () => {
    vi.stubEnv("AUTH_SECRET", "primary");
    vi.stubEnv("AUTH_SECRET_2", "second");
    vi.stubEnv("AUTH_SECRET_1", "first");
    expect(configuredAuthSecrets()).toEqual(["primary", "first", "second"]);

    vi.stubEnv("AUTH_SECRET", "");
    vi.stubEnv("AUTH_SECRET_1", "");
    vi.stubEnv("AUTH_SECRET_2", "");
    vi.stubEnv("NEXTAUTH_SECRET", "legacy");
    expect(configuredAuthSecrets()).toEqual(["legacy"]);

    expect(configuredAuthSecrets(["explicit-1", "explicit-2"])).toEqual([
      "explicit-1",
      "explicit-2",
    ]);
  });
});
