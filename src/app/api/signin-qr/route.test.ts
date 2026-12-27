import { it, expect, vi, afterEach, beforeEach } from "vitest";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import { resetPublicQrCacheForTest } from "~/server/public-qr/cache";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

const SANDBOX_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

beforeEach(() => {
  resetRateLimitsForTest("public-endpoints");
  resetPublicQrCacheForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetPublicQrCacheForTest();
});

it("downloads a real scannable PNG containing only the configured sign-in URL", async () => {
  vi.stubEnv("AUTH_URL", "https://tutoring.example.edu");
  const result = await GET(
    new Request("https://internal:3000/api/signin-qr?download=1&token=private"),
  );
  expect(result.headers.get("Content-Disposition")).toContain(
    'attachment; filename="student-signin.png"',
  );
  expect(result.headers.get("Content-Type")).toBe("image/png");
  expect(result.headers.get("ETag")).toMatch(/^"qr-[a-f0-9]{16}"$/);
  expect(result.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  const png = PNG.sync.read(Buffer.from(await result.arrayBuffer()));
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
  expect(decoded?.data).toBe("https://tutoring.example.edu/signin");
});

it("preserves the existing inline interface and identical download pixels", async () => {
  vi.stubEnv("AUTH_URL", "https://tutoring.example.edu");
  const inline = await GET(new Request("https://internal:3000/api/signin-qr"));
  const download = await GET(
    new Request("https://internal:3000/api/signin-qr?download=1"),
  );
  expect(inline.headers.get("Content-Disposition")).toBe(
    'inline; filename="student-signin.png"',
  );
  expect(inline.headers.get("Cache-Control")).toBe("private, max-age=3600");
  expect(inline.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(inline.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  expect(download.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  expect(inline.headers.get("ETag")).toBe(download.headers.get("ETag"));
  expect(Buffer.from(await inline.arrayBuffer())).toEqual(
    Buffer.from(await download.arrayBuffer()),
  );
});

it("caches rendered PNGs per origin and serves 304 Not Modified on matching If-None-Match", async () => {
  const spy = vi.spyOn(QRCode, "toBuffer").mockImplementation(
    (text: string | QRCode.QRCodeSegment[]) =>
      Promise.resolve(
        Buffer.from(`png:${typeof text === "string" ? text : ""}`),
      ) as never,
  );
  vi.stubEnv("AUTH_URL", "https://school-a.example.edu");

  const first = await GET(new Request("https://internal:3000/api/signin-qr"));
  expect(first.status).toBe(200);
  const etagA = first.headers.get("ETag")!;
  expect(etagA).toMatch(/^"qr-[a-f0-9]{16}"$/);
  expect(first.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  const firstBytes = Buffer.from(await first.arrayBuffer());
  expect(first.headers.get("Content-Length")).toBe(String(firstBytes.byteLength));
  expect(spy).toHaveBeenCalledTimes(1);

  // Repeat request (including ?download=1) hits the per-origin cache without re-rendering.
  const second = await GET(
    new Request("https://internal:3000/api/signin-qr?download=1"),
  );
  expect(second.status).toBe(200);
  expect(second.headers.get("ETag")).toBe(etagA);
  expect(second.headers.get("Content-Disposition")).toBe(
    'attachment; filename="student-signin.png"',
  );
  expect(Buffer.from(await second.arrayBuffer())).toEqual(firstBytes);
  expect(spy).toHaveBeenCalledTimes(1);

  // Exact, weak, comma-separated, and wildcard If-None-Match return 304 with 0-byte body.
  for (const ifNoneMatch of [
    etagA,
    `W/${etagA}`,
    `"qr-0000000000000000", W/${etagA}`,
    "*",
  ]) {
    const notModified = await GET(
      new Request("https://internal:3000/api/signin-qr", {
        headers: { "if-none-match": ifNoneMatch },
      }),
    );
    expect(notModified.status).toBe(304);
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);
    expect(notModified.headers.get("ETag")).toBe(etagA);
    expect(notModified.headers.get("Cache-Control")).toBe(
      "private, max-age=3600",
    );
    expect(notModified.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(notModified.headers.get("Content-Security-Policy")).toBe(
      SANDBOX_CSP,
    );
    expect(notModified.headers.get("Content-Disposition")).toBe(
      'inline; filename="student-signin.png"',
    );
  }
  expect(spy).toHaveBeenCalledTimes(1);

  // Non-matching ETag still returns 200 with full PNG body from cache.
  const mismatched = await GET(
    new Request("https://internal:3000/api/signin-qr", {
      headers: { "if-none-match": '"qr-0000000000000000"' },
    }),
  );
  expect(mismatched.status).toBe(200);
  expect(Buffer.from(await mismatched.arrayBuffer())).toEqual(firstBytes);
  expect(spy).toHaveBeenCalledTimes(1);

  // Different configured origin gets its own cache entry and ETag.
  vi.stubEnv("AUTH_URL", "https://school-b.example.edu");
  const originB = await GET(new Request("https://internal:3000/api/signin-qr"));
  expect(originB.status).toBe(200);
  expect(originB.headers.get("ETag")).not.toBe(etagA);
  expect(spy).toHaveBeenCalledTimes(2);

  // Returning to origin A still hits cache.
  vi.stubEnv("AUTH_URL", "https://school-a.example.edu");
  const originAAgain = await GET(
    new Request("https://internal:3000/api/signin-qr"),
  );
  expect(originAAgain.status).toBe(200);
  expect(originAAgain.headers.get("ETag")).toBe(etagA);
  expect(spy).toHaveBeenCalledTimes(2);
});

it("deduplicates concurrent renders for the same origin with single-flight", async () => {
  vi.stubEnv("AUTH_URL", "https://single-flight.example.edu");
  let resolveRender: ((buf: Buffer) => void) | undefined;
  const spy = vi.spyOn(QRCode, "toBuffer").mockImplementation(
    () =>
      new Promise<Buffer>((resolve) => {
        resolveRender = resolve;
      }) as never,
  );

  const req1 = GET(new Request("https://internal:3000/api/signin-qr"));
  const req2 = GET(
    new Request("https://internal:3000/api/signin-qr?download=1"),
  );
  const req3 = GET(new Request("https://internal:3000/api/signin-qr"));
  try {
    expect(spy).toHaveBeenCalledTimes(1);
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    resolveRender?.(fakePng);
    resolveRender = undefined;
    const [res1, res2, res3] = await Promise.all([req1, req2, req3]);
    expect([res1.status, res2.status, res3.status]).toEqual([200, 200, 200]);
    expect(res1.headers.get("Content-Disposition")).toBe(
      'inline; filename="student-signin.png"',
    );
    expect(res2.headers.get("Content-Disposition")).toBe(
      'attachment; filename="student-signin.png"',
    );
    expect(res1.headers.get("ETag")).toBe(res2.headers.get("ETag"));
    expect(res1.headers.get("ETag")).toBe(res3.headers.get("ETag"));
    expect(Buffer.from(await res1.arrayBuffer())).toEqual(fakePng);
    expect(Buffer.from(await res2.arrayBuffer())).toEqual(fakePng);
    expect(Buffer.from(await res3.arrayBuffer())).toEqual(fakePng);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    resolveRender?.(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await Promise.allSettled([req1, req2, req3]);
  }
});

it("recovers cleanly after a transient QRCode.toBuffer rejection without poisoning the in-flight map", async () => {
  vi.stubEnv("AUTH_URL", "https://recover.example.edu");
  let rejectFirst: ((err: Error) => void) | undefined;
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]);
  const spy = vi
    .spyOn(QRCode, "toBuffer")
    .mockImplementationOnce(
      () =>
        new Promise<Buffer>((_resolve, reject) => {
          rejectFirst = reject;
        }) as never,
    )
    .mockResolvedValueOnce(fakePng as never);

  const failed1 = GET(new Request("https://internal:3000/api/signin-qr"));
  const failed2 = GET(new Request("https://internal:3000/api/signin-qr"));
  try {
    expect(spy).toHaveBeenCalledTimes(1);
    rejectFirst?.(new Error("transient encoder failure"));
    rejectFirst = undefined;
    const [res1, res2] = await Promise.all([failed1, failed2]);
    for (const res of [res1, res2]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
    }

    // Subsequent request retries cleanly and populates the cache.
    const recovered = await GET(
      new Request("https://internal:3000/api/signin-qr"),
    );
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
    expect(Buffer.from(await recovered.arrayBuffer())).toEqual(fakePng);
    expect(spy).toHaveBeenCalledTimes(2);

    // Follow-up request hits cache.
    const cached = await GET(
      new Request("https://internal:3000/api/signin-qr"),
    );
    expect(cached.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    rejectFirst?.(new Error("cleanup"));
    await Promise.allSettled([failed1, failed2]);
  }
});

it("bounds concurrent in-flight renders across distinct origins and releases slots on settlement", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const resolvers: Array<() => void> = [];
  const rejectors: Array<(err: Error) => void> = [];
  vi.spyOn(QRCode, "toBuffer").mockImplementation(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        resolvers.push(() => resolve(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
        rejectors.push(reject);
      }) as never,
  );

  const inflight: Array<Promise<Response>> = [];
  let joinedInflight: Promise<Response> | undefined;
  let afterRelease: Promise<Response> | undefined;
  try {
    for (let n = 1; n <= 4; n++) {
      vi.stubEnv("AUTH_URL", `https://origin-${n}.example.edu`);
      inflight.push(
        GET(
          new Request("https://internal:3000/api/signin-qr", {
            headers: { "x-signup-client-ip": `198.51.100.${n}` },
          }),
        ),
      );
    }

    // Joining an already-in-flight origin does not consume an extra slot.
    vi.stubEnv("AUTH_URL", "https://origin-1.example.edu");
    joinedInflight = GET(
      new Request("https://internal:3000/api/signin-qr", {
        headers: { "x-signup-client-ip": "198.51.100.10" },
      }),
    );

    // A 5th distinct origin while 4 renders are active is rejected with 503 + Retry-After.
    vi.stubEnv("AUTH_URL", "https://origin-5.example.edu");
    const busy = await GET(
      new Request("https://internal:3000/api/signin-qr", {
        headers: { "x-signup-client-ip": "198.51.100.5" },
      }),
    );
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");
    expect(busy.headers.get("Cache-Control")).toBe("no-store");
    expect(busy.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
    expect(resolvers).toHaveLength(4);

    resolvers[0]!();
    resolvers[1]!();
    resolvers[2]!();
    rejectors[3]!(new Error("boom"));
    const results = await Promise.all([...inflight, joinedInflight]);
    expect(results.slice(0, 3).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results[3]?.status).toBe(503);
    expect(results[4]?.status).toBe(200);

    // Once slots are released, the 5th distinct origin can render and succeed.
    vi.stubEnv("AUTH_URL", "https://origin-5.example.edu");
    afterRelease = GET(
      new Request("https://internal:3000/api/signin-qr", {
        headers: { "x-signup-client-ip": "198.51.100.6" },
      }),
    );
    resolvers[4]!();
    expect((await afterRelease).status).toBe(200);
  } finally {
    resolvers.forEach((resolve) => resolve());
    await Promise.allSettled([
      ...inflight,
      ...(joinedInflight ? [joinedInflight] : []),
      ...(afterRelease ? [afterRelease] : []),
    ]);
  }
});

it("evicts oldest entries once the bounded QR cache fills", async () => {
  const spy = vi.spyOn(QRCode, "toBuffer").mockImplementation(
    (text: string | QRCode.QRCodeSegment[]) =>
      Promise.resolve(
        Buffer.from(`png:${typeof text === "string" ? text : ""}`),
      ) as never,
  );
  for (let i = 1; i <= 17; i++) {
    vi.stubEnv("AUTH_URL", `https://bounded-${i}.example.edu`);
    const res = await GET(new Request("https://internal:3000/api/signin-qr"));
    expect(res.status).toBe(200);
  }
  expect(spy).toHaveBeenCalledTimes(17);

  // Most recent origin stays cached.
  vi.stubEnv("AUTH_URL", "https://bounded-17.example.edu");
  expect(
    (await GET(new Request("https://internal:3000/api/signin-qr"))).status,
  ).toBe(200);
  expect(spy).toHaveBeenCalledTimes(17);

  // Oldest origin (1) was evicted once the 16-entry cache filled, so it re-renders.
  vi.stubEnv("AUTH_URL", "https://bounded-1.example.edu");
  expect(
    (await GET(new Request("https://internal:3000/api/signin-qr"))).status,
  ).toBe(200);
  expect(spy).toHaveBeenCalledTimes(18);
});

it("fails closed in production when AUTH_URL is missing or loopback instead of reflecting request origin", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "");
  const res = await GET(new Request("https://spoofed.example/api/signin-qr"));
  expect(res.status).toBe(503);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
});

it("rate-limits repeated requests per trusted IP", async () => {
  vi.stubEnv("AUTH_URL", "https://tutoring.example.edu");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  vi.spyOn(QRCode, "toBuffer").mockResolvedValue(
    Buffer.from([0x89, 0x50, 0x4e, 0x47]) as never,
  );
  const req = () =>
    new Request("https://internal:3000/api/signin-qr", {
      headers: { "x-signup-client-ip": "192.0.2.88" },
    });
  for (let i = 0; i < 60; i++) {
    expect((await GET(req())).status).toBe(200);
  }
  const blocked = await GET(req());
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBeTruthy();
  expect(blocked.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
});

it("fails closed with 503 JSON and no-store when QR rendering throws", async () => {
  vi.stubEnv("AUTH_URL", "https://tutoring.example.edu");
  vi.spyOn(QRCode, "toBuffer").mockRejectedValueOnce(
    new Error("internal-qrcode-path-secret"),
  );
  const res = await GET(new Request("https://internal:3000/api/signin-qr"));
  expect(res.status).toBe(503);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  expect(res.headers.get("Content-Type")).toContain("application/json");
  expect(await res.json()).toEqual({
    error: "QR export is unavailable. Try again or contact the operator.",
  });
});

it("enforces a global rate limit across distinct IPs without letting one IP drain global quota", async () => {
  vi.stubEnv("AUTH_URL", "https://tutoring.example.edu");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  vi.spyOn(QRCode, "toBuffer").mockResolvedValue(
    Buffer.from([0x89, 0x50, 0x4e, 0x47]) as never,
  );
  for (let i = 0; i < 300; i++) {
    const res = await GET(
      new Request("https://internal:3000/api/signin-qr", {
        headers: { "x-signup-client-ip": `198.51.100.${(i % 200) + 1}` },
      }),
    );
    expect(res.status).toBe(200);
  }
  const blocked = await GET(
    new Request("https://internal:3000/api/signin-qr", {
      headers: { "x-signup-client-ip": "203.0.113.250" },
    }),
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Cache-Control")).toBe("no-store");
  expect(blocked.headers.get("Content-Security-Policy")).toBe(SANDBOX_CSP);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
});
