import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HelpAudience } from "~/lib/help/types";
import type * as HelpAssets from "~/server/help/assets";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

const mock = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  read: vi.fn(),
  captures: [
    {
      id: "public-screen",
      file: "public-screen.en.jpg",
      route: "/signin",
      locale: "en",
      capturedAt: "2026-11-15T16:00:00Z",
      viewport: { width: 1440, height: 1000 },
      role: "PUBLIC",
      sha256: "synthetic",
    },
    {
      id: "head-detail",
      file: "head-detail.en.jpg",
      route: "/admin/users",
      locale: "en",
      capturedAt: "2026-11-15T16:00:00Z",
      viewport: { width: 1440, height: 1000 },
      role: "HEAD",
      sha256: "synthetic",
    },
    {
      id: "unbound-detail",
      file: "unbound-detail.en.jpg",
      route: "/admin/users",
      locale: "en",
      capturedAt: "2026-11-15T16:00:00Z",
      viewport: { width: 1440, height: 1000 },
      role: "HEAD",
      sha256: "synthetic",
    },
    {
      id: "head-screen",
      file: "head-screen.en.jpg",
      route: "/admin/users",
      locale: "en",
      capturedAt: "2026-11-15T16:00:00Z",
      viewport: { width: 1440, height: 1000 },
      role: "HEAD",
      sha256: "synthetic",
    },
  ],
}));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ auth: mock.auth }));
vi.mock("~/server/help/access", () => ({ getHelpAccess: mock.access }));
vi.mock("~/lib/help/catalogue", () => ({
  helpArticles: [
    { audience: "public", steps: [{ screenshot: "public-screen" }] },
    {
      audience: "head",
      steps: [
        {
          screenshot: "head-screen",
          supplementaryScreenshots: ["head-detail"],
        },
      ],
    },
  ],
}));
vi.mock("~/lib/help/screenshots", () => ({
  getHelpScreenshot: (id: string, locale: string) =>
    mock.captures.find(
      (capture) => capture.id === id && capture.locale === locale,
    ) ??
    mock.captures.find(
      (capture) => capture.id === id && capture.locale === "en",
    ),
}));
vi.mock("~/server/help/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof HelpAssets>()),
  readScreenshot: mock.read,
}));

const request = (id: string, query = "", headers?: HeadersInit) =>
  GET(
    new Request(
      `https://school.example/api/help/images/${encodeURIComponent(id)}${query}`,
      headers ? { headers } : undefined,
    ),
    { params: Promise.resolve({ id }) },
  );
function expectPrivate(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Vary")).toBe("Cookie");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}
function expectPrivateRevalidated(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("private, no-cache");
  expect(response.headers.get("ETag")).toBeTruthy();
  expect(response.headers.get("Vary")).toBe("Cookie");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
  mock.auth.mockResolvedValue(null);
  mock.access.mockResolvedValue({
    audiences: ["public"] as HelpAudience[],
    downloadableAudiences: ["public"] as HelpAudience[],
    canDownload: false,
    authenticated: false,
  });
  mock.read.mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
});

it("serves the exact permitted public image bytes without requiring a login and supports 304 ETag revalidation", async () => {
  const response = await request("public-screen");
  expect(response.status).toBe(200);
  expectPrivateRevalidated(response);
  expect(response.headers.get("Content-Type")).toBe("image/jpeg");
  expect(response.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(Buffer.from(await response.arrayBuffer())).toEqual(
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  );
  expect(mock.read).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "public-screen",
      file: "public-screen.en.jpg",
    }),
  );

  // Repeat request with matching ETag returns 304 with 0 bytes and 0 disk reads.
  const etag = response.headers.get("ETag")!;
  mock.read.mockClear();
  const revalidated = await request("public-screen", "", {
    "if-none-match": etag,
  });
  expect(revalidated.status).toBe(304);
  expectPrivateRevalidated(revalidated);
  expect((await revalidated.arrayBuffer()).byteLength).toBe(0);
  expect(mock.read).not.toHaveBeenCalled();
});

it("returns the same missing response for restricted and unknown IDs without reading any bytes", async () => {
  for (const id of [
    "head-screen",
    "unknown-screen",
    "../private",
    "public-screen/../../private",
    "__proto__",
  ]) {
    const response = await request(id);
    expect(response.status).toBe(404);
    expectPrivate(response);
    expect(await response.text()).toBe("Not found");
  }
  expect(mock.read).not.toHaveBeenCalled();
});

it("does not infer Head image access from staff or Admin audiences", async () => {
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "staff", "admin"],
    downloadableAudiences: ["public", "account", "staff", "admin"],
    canDownload: true,
    authenticated: true,
  });
  expect((await request("head-screen")).status).toBe(404);
  expect(mock.read).not.toHaveBeenCalled();
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "staff", "admin", "head"],
    downloadableAudiences: ["public", "account", "staff", "admin", "head"],
    canDownload: true,
    authenticated: true,
  });
  expect((await request("head-screen")).status).toBe(200);
  expect(mock.read).toHaveBeenCalledTimes(1);
});

it("protects supplemental images through the same live article allowlist and rejects unbound receipts", async () => {
  expect((await request("head-detail")).status).toBe(404);
  mock.access.mockResolvedValue({
    audiences: ["public", "head"],
    downloadableAudiences: ["public", "head"],
    canDownload: true,
    authenticated: true,
  });
  const allowed = await request("head-detail");
  expect(allowed.status).toBe(200);
  const headEtag = allowed.headers.get("ETag")!;
  expect((await request("unbound-detail")).status).toBe(404);
  // Revocation still returns 404 even when the client sends a previously valid ETag.
  mock.access.mockResolvedValue({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  const revoked = await request("head-detail", "", {
    "if-none-match": headEtag,
  });
  expect(revoked.status).toBe(404);
  expectPrivate(revoked);
  expect(mock.read).toHaveBeenCalledTimes(1);
});

it.each(["fr", "EN", "", "../en"])(
  "rejects unsupported image locale %s before account or file reads",
  async (locale) => {
    const response = await request(
      "public-screen",
      `?locale=${encodeURIComponent(locale)}`,
    );
    expect(response.status).toBe(400);
    expectPrivate(response);
    expect(mock.access).not.toHaveBeenCalled();
    expect(mock.read).not.toHaveBeenCalled();
  },
);

it("allows the Chinese edition to use its reviewed English fallback", async () => {
  expect((await request("public-screen", "?locale=zh")).status).toBe(200);
  expect(mock.read).toHaveBeenCalledWith(
    expect.objectContaining({ locale: "en" }),
  );
});

it("returns private actionable 503 guidance without leaking an asset path", async () => {
  mock.read.mockRejectedValueOnce(
    new Error("ENOENT E:\\private-server\\internal-file.jpg"),
  );
  const response = await request("public-screen");
  expect(response.status).toBe(503);
  expectPrivate(response);
  const message = await response.text();
  expect(message).toContain("Reload this guide");
  expect(message).not.toContain("private-server");
  expect(message).not.toContain("ENOENT");
});

it("fails closed with private 503 guidance when live access cannot be resolved", async () => {
  mock.access.mockRejectedValueOnce(
    new Error("Database unavailable on private-server.internal"),
  );
  const response = await request("public-screen");
  expect(response.status).toBe(503);
  expectPrivate(response);
  expect(await response.text()).not.toContain("private-server");
  expect(mock.read).not.toHaveBeenCalled();
});

it("rate-limits help images per IP before access or file reads and preserves global budget for other IPs", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const floodHeaders = { "x-signup-client-ip": "198.51.100.10" };
  for (let i = 0; i < 120; i++) {
    expect((await request("public-screen", "", floodHeaders)).status).toBe(200);
  }
  mock.access.mockClear();
  mock.read.mockClear();

  const blocked = await request("public-screen", "", floodHeaders);
  expect(blocked.status).toBe(429);
  expectPrivate(blocked);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  expect(mock.access).not.toHaveBeenCalled();
  expect(mock.read).not.toHaveBeenCalled();

  const otherIp = await request("public-screen", "", {
    "x-signup-client-ip": "198.51.100.11",
  });
  expect(otherIp.status).toBe(200);
});

it("rate-limits help images globally across distinct IPs before access or file reads", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  for (let i = 0; i < 600; i++) {
    const ip = `192.0.2.${(i % 200) + 1}`;
    expect(
      (await request("public-screen", "", { "x-signup-client-ip": ip })).status,
    ).toBe(200);
  }
  mock.access.mockClear();
  mock.read.mockClear();

  const blocked = await request("public-screen", "", {
    "x-signup-client-ip": "203.0.113.99",
  });
  expect(blocked.status).toBe(429);
  expectPrivate(blocked);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  expect(mock.access).not.toHaveBeenCalled();
  expect(mock.read).not.toHaveBeenCalled();
});

it("rejects syntactically invalid IDs with 404 before charging global quota or calling auth/access", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const invalidIds = [
    "../private",
    "__proto__",
    "UPPERCASE-ID",
    "a".repeat(81),
  ];
  for (let i = 0; i < 650; i++) {
    const id = invalidIds[i % invalidIds.length]!;
    const ip = `192.0.2.${(i % 200) + 1}`;
    const res = await request(id, "", { "x-signup-client-ip": ip });
    expect(res.status).toBe(404);
    expectPrivate(res);
  }
  expect(mock.auth).not.toHaveBeenCalled();
  expect(mock.access).not.toHaveBeenCalled();
  expect(mock.read).not.toHaveBeenCalled();

  // Global unauthenticated quota remains intact for a valid public image ID.
  const healthy = await request("public-screen", "", {
    "x-signup-client-ip": "203.0.113.50",
  });
  expect(healthy.status).toBe(200);
});

it("isolates authenticated users into per-user authenticated buckets when public global quota is exhausted", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  for (let i = 0; i < 600; i++) {
    const ip = `192.0.2.${(i % 200) + 1}`;
    expect(
      (await request("public-screen", "", { "x-signup-client-ip": ip })).status,
    ).toBe(200);
  }
  const blockedPublic = await request("public-screen", "", {
    "x-signup-client-ip": "203.0.113.60",
  });
  expect(blockedPublic.status).toBe(429);

  // Authenticated user is isolated from help-images:public:global and uses help-images:user:<id>.
  mock.auth.mockResolvedValue({ user: { id: "staff-user-1" } });
  mock.access.mockResolvedValue({
    audiences: ["public", "head"],
    downloadableAudiences: ["public", "head"],
    canDownload: true,
    authenticated: true,
  });
  for (let i = 0; i < 120; i++) {
    const ip = `198.51.100.${(i % 100) + 1}`;
    const res = await request("head-screen", "", { "x-signup-client-ip": ip });
    expect(res.status).toBe(200);
  }
  mock.read.mockClear();
  const userBlocked = await request("head-screen", "", {
    "x-signup-client-ip": "203.0.113.61",
  });
  expect(userBlocked.status).toBe(429);
  expectPrivate(userBlocked);
  expect(mock.read).not.toHaveBeenCalled();

  // Another authenticated user still succeeds.
  mock.auth.mockResolvedValue({ user: { id: "staff-user-2" } });
  const otherUser = await request("head-screen", "", {
    "x-signup-client-ip": "203.0.113.62",
  });
  expect(otherUser.status).toBe(200);
});

it("routes downgraded sessions to the public global image bucket instead of isolated per-user quota", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  // Exhaust the 600-request global public cap across downgraded sessions with raw session.user.id.
  mock.auth.mockResolvedValue({ user: { id: "suspended-user-1" } });
  mock.access.mockResolvedValue({
    audiences: ["public", "account"],
    downloadableAudiences: ["public", "account"],
    canDownload: false,
    authenticated: false,
  });
  for (let i = 0; i < 600; i++) {
    const ip = `192.0.2.${(i % 200) + 1}`;
    expect(
      (await request("public-screen", "", { "x-signup-client-ip": ip })).status,
    ).toBe(200);
  }

  // Another downgraded session (e.g. unverified / mustChangePassword / stale revision) is blocked
  // by help-images:public:global instead of getting a fresh per-user bucket.
  mock.read.mockClear();
  mock.auth.mockResolvedValue({ user: { id: "unverified-user-2" } });
  mock.access.mockResolvedValue({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  const blockedDowngraded = await request("public-screen", "", {
    "x-signup-client-ip": "203.0.113.80",
  });
  expect(blockedDowngraded.status).toBe(429);
  expectPrivate(blockedDowngraded);
  expect(mock.read).not.toHaveBeenCalled();

  // A verified live non-suspended account remains isolated in help-images:user:<id>.
  mock.auth.mockResolvedValue({ user: { id: "verified-staff-1" } });
  mock.access.mockResolvedValue({
    audiences: ["public", "head"],
    downloadableAudiences: ["public", "head"],
    canDownload: true,
    authenticated: true,
  });
  const verified = await request("head-screen", "", {
    "x-signup-client-ip": "203.0.113.81",
  });
  expect(verified.status).toBe(200);
  expect(mock.read).toHaveBeenCalledTimes(1);
});
