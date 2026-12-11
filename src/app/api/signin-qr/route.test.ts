import { it, expect, vi, afterEach, beforeEach } from "vitest";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import QRCode from "qrcode";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

beforeEach(() => {
  resetRateLimitsForTest("public-endpoints");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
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
  expect(Buffer.from(await inline.arrayBuffer())).toEqual(
    Buffer.from(await download.arrayBuffer()),
  );
});

it("fails closed in production when AUTH_URL is missing or loopback instead of reflecting request origin", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "");
  const res = await GET(new Request("https://spoofed.example/api/signin-qr"));
  expect(res.status).toBe(503);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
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
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
});
