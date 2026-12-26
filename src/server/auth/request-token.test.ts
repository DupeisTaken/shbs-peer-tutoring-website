import { encode, type JWT } from "next-auth/jwt";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Role } from "./config";
import { hasSessionCookie, readRequestSessionToken } from "./request-token";

const PLAIN_COOKIE = "authjs.session-token";
const SECURE_COOKIE = "__Secure-authjs.session-token";
const HOST_COOKIE = "__Host-authjs.session-token";

function getTestSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET must be defined by src/test/setup.ts");
  }
  return secret;
}

async function createSessionJwt({
  cookieName = PLAIN_COOKIE,
  secret = getTestSecret(),
  maxAge = 3600,
  token,
}: {
  cookieName?: string;
  secret?: string;
  maxAge?: number;
  token: {
    sub?: string;
    role?: Role;
    tutorId?: string | null;
    sessionVersion?: number;
  };
}): Promise<string> {
  const payload: JWT = {
    role: token.role ?? "TUTOR",
    tutorId: token.tutorId ?? null,
    sessionVersion: token.sessionVersion ?? 1,
    ...(token.sub !== undefined ? { sub: token.sub } : {}),
  };
  return encode({
    secret,
    salt: cookieName,
    maxAge,
    token: payload,
  });
}

function requestWithCookie(cookie?: string): Request {
  return new Request(
    "http://localhost:3000/admin",
    cookie === undefined ? undefined : { headers: { cookie } },
  );
}

describe("hasSessionCookie", () => {
  it("returns false when the Cookie header is absent or empty", () => {
    expect(hasSessionCookie(requestWithCookie())).toBe(false);
    expect(hasSessionCookie(requestWithCookie(""))).toBe(false);
  });

  it("returns false for unrelated, malformed, or lookalike cookie names", () => {
    expect(
      hasSessionCookie(
        requestWithCookie(
          "NEXT_LOCALE=en; =unnamed; x-authjs.session-token=1; __Evil-authjs.session-token=1; authjs.session-token.extra=1; authjs.session-token.=1; authjs.session-token.01=1",
        ),
      ),
    ).toBe(false);
  });

  it.each([
    `${PLAIN_COOKIE}=opaque`,
    `${SECURE_COOKIE}=opaque`,
    `${HOST_COOKIE}=opaque`,
    `NEXT_LOCALE=zh; ${PLAIN_COOKIE}.0=part0; ${PLAIN_COOKIE}.1=part1`,
    `${SECURE_COOKIE}.0=part0; theme=dark`,
    `${HOST_COOKIE}.0=part0; ${HOST_COOKIE}.1=part1`,
  ])("returns true when a matching session cookie is present: %s", (cookie) => {
    expect(hasSessionCookie(requestWithCookie(cookie))).toBe(true);
  });
});

describe("readRequestSessionToken", () => {
  it("returns null when the Cookie header is absent or contains no session cookies", async () => {
    expect(await readRequestSessionToken(requestWithCookie())).toBeNull();
    expect(
      await readRequestSessionToken(requestWithCookie("NEXT_LOCALE=en; theme=light")),
    ).toBeNull();
  });

  it("decodes a valid plain authjs.session-token JWT", async () => {
    const jwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      token: {
        sub: "user-plain",
        role: "ADMIN",
        tutorId: null,
        sessionVersion: 3,
      },
    });

    const decoded = await readRequestSessionToken(
      requestWithCookie(`NEXT_LOCALE=en; ${PLAIN_COOKIE}=${jwt}`),
    );

    expect(decoded).toMatchObject({
      sub: "user-plain",
      role: "ADMIN",
      tutorId: null,
      sessionVersion: 3,
    });
  });

  it("decodes a valid __Secure-authjs.session-token JWT", async () => {
    const jwt = await createSessionJwt({
      cookieName: SECURE_COOKIE,
      token: {
        sub: "user-secure",
        role: "HEAD",
        tutorId: null,
        sessionVersion: 5,
      },
    });

    const decoded = await readRequestSessionToken(
      requestWithCookie(`${SECURE_COOKIE}=${jwt}`),
    );

    expect(decoded).toMatchObject({
      sub: "user-secure",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 5,
    });
  });

  it("prefers __Host- over __Secure- over plain authjs.session-token regardless of header order", async () => {
    const plainJwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      token: { sub: "plain-user", role: "TUTOR", tutorId: "t-1" },
    });
    const secureJwt = await createSessionJwt({
      cookieName: SECURE_COOKIE,
      token: { sub: "secure-user", role: "ADMIN", tutorId: null },
    });
    const hostJwt = await createSessionJwt({
      cookieName: HOST_COOKIE,
      token: { sub: "host-user", role: "HEAD", tutorId: null },
    });

    const plainFirst = await readRequestSessionToken(
      requestWithCookie(`${PLAIN_COOKIE}=${plainJwt}; ${SECURE_COOKIE}=${secureJwt}`),
    );
    const secureFirst = await readRequestSessionToken(
      requestWithCookie(`${SECURE_COOKIE}=${secureJwt}; ${PLAIN_COOKIE}=${plainJwt}`),
    );
    const hostLast = await readRequestSessionToken(
      requestWithCookie(
        `${PLAIN_COOKIE}=${plainJwt}; ${SECURE_COOKIE}=${secureJwt}; ${HOST_COOKIE}=${hostJwt}`,
      ),
    );

    expect(plainFirst?.sub).toBe("secure-user");
    expect(plainFirst?.role).toBe("ADMIN");
    expect(secureFirst?.sub).toBe("secure-user");
    expect(secureFirst?.role).toBe("ADMIN");
    expect(hostLast?.sub).toBe("host-user");
    expect(hostLast?.role).toBe("HEAD");
  });

  it("falls back to __Secure- or plain authjs.session-token when higher-priority cookie is invalid", async () => {
    const plainJwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      token: { sub: "fallback-user", role: "COORDINATOR", tutorId: null },
    });

    const decoded = await readRequestSessionToken(
      requestWithCookie(
        `${HOST_COOKIE}=bad-host; ${SECURE_COOKIE}=corrupted.jwt.value; ${PLAIN_COOKIE}=${plainJwt}`,
      ),
    );

    expect(decoded).toMatchObject({
      sub: "fallback-user",
      role: "COORDINATOR",
    });
  });

  it.each([PLAIN_COOKIE, SECURE_COOKIE, HOST_COOKIE] as const)(
    "reassembles and decodes chunked .0/.1 cookies for %s",
    async (cookieName) => {
      const jwt = await createSessionJwt({
        cookieName,
        token: {
          sub: `chunked-${cookieName}`,
          role: "TUTOR",
          tutorId: "tutor-42",
          sessionVersion: 2,
        },
      });
      const midpoint = Math.floor(jwt.length / 2);
      const part0 = jwt.slice(0, midpoint);
      const part1 = jwt.slice(midpoint);

      const decoded = await readRequestSessionToken(
        requestWithCookie(
          `${cookieName}.1=${part1}; NEXT_LOCALE=zh; ${cookieName}.0=${part0}`,
        ),
      );

      expect(decoded).toMatchObject({
        sub: `chunked-${cookieName}`,
        role: "TUTOR",
        tutorId: "tutor-42",
        sessionVersion: 2,
      });
    },
  );

  it("returns null for malformed, wrong-secret, expired, or subjectless JWTs", async () => {
    const wrongSecretJwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      secret: "completely-different-secret",
      token: { sub: "wrong-secret-user" },
    });
    const expiredJwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      maxAge: -60,
      token: { sub: "expired-user" },
    });
    const subjectlessJwt = await createSessionJwt({
      cookieName: PLAIN_COOKIE,
      token: { sub: undefined, role: "VIEWER", tutorId: null },
    });

    expect(
      await readRequestSessionToken(
        requestWithCookie(`${PLAIN_COOKIE}=not-a-valid-jwe`),
      ),
    ).toBeNull();
    expect(
      await readRequestSessionToken(
        requestWithCookie(`${PLAIN_COOKIE}=${wrongSecretJwt}`),
      ),
    ).toBeNull();
    expect(
      await readRequestSessionToken(
        requestWithCookie(`${PLAIN_COOKIE}=${expiredJwt}`),
      ),
    ).toBeNull();
    expect(
      await readRequestSessionToken(
        requestWithCookie(`${PLAIN_COOKIE}=${subjectlessJwt}`),
      ),
    ).toBeNull();
  });

  it("rejects plain authjs.session-token cookies in production HTTPS while accepting __Secure- and __Host-", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH_URL", "https://school.example.edu");
    try {
      const plainJwt = await createSessionJwt({
        cookieName: PLAIN_COOKIE,
        token: { sub: "plain-user", role: "TUTOR" },
      });
      const secureJwt = await createSessionJwt({
        cookieName: SECURE_COOKIE,
        token: { sub: "secure-user", role: "TUTOR" },
      });
      const hostJwt = await createSessionJwt({
        cookieName: HOST_COOKIE,
        token: { sub: "host-user", role: "HEAD" },
      });

      expect(
        await readRequestSessionToken(
          requestWithCookie(`${PLAIN_COOKIE}=${plainJwt}`),
        ),
      ).toBeNull();
      expect(
        await readRequestSessionToken(
          requestWithCookie(`${SECURE_COOKIE}=${secureJwt}`),
        ),
      ).toMatchObject({ sub: "secure-user" });
      expect(
        await readRequestSessionToken(
          requestWithCookie(`${HOST_COOKIE}=${hostJwt}`),
        ),
      ).toMatchObject({ sub: "host-user" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});
