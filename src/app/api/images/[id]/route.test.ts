import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const findUnique = vi.hoisted(() => vi.fn());
vi.mock("~/server/db", () => ({
  db: { homeImage: { findUnique } },
}));

import { GET } from "./route";

beforeEach(() => {
  findUnique.mockReset();
  resetRateLimitsForTest("public-endpoints");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest("public-endpoints");
});

function imageRequest(id: string, ip = "198.51.100.10") {
  return new NextRequest(`https://school.example/api/images/${encodeURIComponent(id)}`, {
    headers: { "x-signup-client-ip": ip },
  });
}

it("serves images with nosniff and sandboxed CSP headers", async () => {
  findUnique.mockResolvedValue({
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    mimeType: "image/png",
    byteSize: 4,
  });
  const res = await GET(imageRequest("img_1"), {
    params: Promise.resolve({ id: "img_1" }),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Length")).toBe("4");
  expect(res.headers.get("Cache-Control")).toBe(
    "public, max-age=31536000, immutable",
  );
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(res.headers.get("ETag")).toBe('"img_1"');

  // Matching If-None-Match returns 304 without fetching the binary image payload.
  findUnique.mockReset();
  findUnique.mockResolvedValueOnce({ id: "img_1" });
  const conditionalReq = new NextRequest(
    "https://school.example/api/images/img_1",
    { headers: { "x-signup-client-ip": "198.51.100.10", "if-none-match": '"img_1"' } },
  );
  const notModified = await GET(conditionalReq, {
    params: Promise.resolve({ id: "img_1" }),
  });
  expect(notModified.status).toBe(304);
  expect(notModified.headers.get("ETag")).toBe('"img_1"');
  expect(notModified.headers.get("Cache-Control")).toBe(
    "public, max-age=31536000, immutable",
  );
  expect(notModified.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(notModified.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect((await notModified.arrayBuffer()).byteLength).toBe(0);
  expect(findUnique).toHaveBeenCalledWith({
    where: { id: "img_1" },
    select: { id: true },
  });
});

it("derives Content-Length from actual body bytes instead of stored byteSize", async () => {
  findUnique.mockResolvedValueOnce({
    data: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    mimeType: "image/png",
    byteSize: 999,
  });
  const largerStored = await GET(imageRequest("img_larger"), {
    params: Promise.resolve({ id: "img_larger" }),
  });
  expect(largerStored.status).toBe(200);
  expect(largerStored.headers.get("Content-Length")).toBe("4");
  expect((await largerStored.arrayBuffer()).byteLength).toBe(4);

  findUnique.mockResolvedValueOnce({
    data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
    mimeType: "image/png",
    byteSize: 1,
  });
  const smallerStored = await GET(imageRequest("img_smaller"), {
    params: Promise.resolve({ id: "img_smaller" }),
  });
  expect(smallerStored.status).toBe(200);
  expect(smallerStored.headers.get("Content-Length")).toBe("6");
  expect((await smallerStored.arrayBuffer()).byteLength).toBe(6);
});

it("rejects invalid image IDs without querying the database", async () => {
  const res = await GET(imageRequest("bad"), {
    params: Promise.resolve({ id: "../evil" }),
  });
  expect(res.status).toBe(404);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(findUnique).not.toHaveBeenCalled();
});

it("returns 404 with Cache-Control: no-store and security headers when image is missing", async () => {
  findUnique.mockResolvedValueOnce(null);
  const directRes = await GET(imageRequest("img_missing"), {
    params: Promise.resolve({ id: "img_missing" }),
  });
  expect(directRes.status).toBe(404);
  expect(directRes.headers.get("Cache-Control")).toBe("no-store");
  expect(directRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(directRes.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );

  findUnique.mockReset();
  findUnique.mockResolvedValueOnce(null);
  const conditionalReq = new NextRequest(
    "https://school.example/api/images/img_missing",
    {
      headers: {
        "x-signup-client-ip": "198.51.100.10",
        "if-none-match": '"img_missing"',
      },
    },
  );
  const conditionalRes = await GET(conditionalReq, {
    params: Promise.resolve({ id: "img_missing" }),
  });
  expect(conditionalRes.status).toBe(404);
  expect(conditionalRes.headers.get("Cache-Control")).toBe("no-store");
  expect(conditionalRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(conditionalRes.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(findUnique).toHaveBeenCalledWith({
    where: { id: "img_missing" },
    select: { id: true },
  });
});

it("fails closed with 503 and security headers when the database throws", async () => {
  findUnique.mockRejectedValueOnce(new Error("private postgres details"));
  const res = await GET(imageRequest("img_1"), {
    params: Promise.resolve({ id: "img_1" }),
  });
  expect(res.status).toBe(503);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(await res.text()).not.toContain("postgres");

  findUnique.mockRejectedValueOnce(new Error("private postgres details"));
  const conditionalReq = new NextRequest(
    "https://school.example/api/images/img_1",
    {
      headers: {
        "x-signup-client-ip": "198.51.100.10",
        "if-none-match": '"img_1"',
      },
    },
  );
  const conditionalRes = await GET(conditionalReq, {
    params: Promise.resolve({ id: "img_1" }),
  });
  expect(conditionalRes.status).toBe(503);
  expect(conditionalRes.headers.get("Cache-Control")).toBe("no-store");
  expect(conditionalRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(conditionalRes.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(await conditionalRes.text()).not.toContain("postgres");
});

it("rate-limits per IP before DB lookup and keeps global quota isolated from one blocked IP", async () => {
  findUnique.mockResolvedValue(null);
  for (let i = 0; i < 120; i++) {
    const res = await GET(imageRequest(`img_${i}`, "203.0.113.10"), {
      params: Promise.resolve({ id: `img_${i}` }),
    });
    expect(res.status).toBe(404);
  }
  findUnique.mockClear();
  const blocked = await GET(imageRequest("img_overflow", "203.0.113.10"), {
    params: Promise.resolve({ id: "img_overflow" }),
  });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("Cache-Control")).toBe("no-store");
  expect(blocked.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(blocked.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(findUnique).not.toHaveBeenCalled();

  // Another IP still succeeds.
  const healthy = await GET(imageRequest("img_ok", "198.51.100.77"), {
    params: Promise.resolve({ id: "img_ok" }),
  });
  expect(healthy.status).toBe(404);
  expect(findUnique).toHaveBeenCalledTimes(1);
});

it("rate-limits globally across distinct IPs without letting invalid IDs exhaust the global pool", async () => {
  findUnique.mockResolvedValue(null);
  // Invalid IDs across rotating IPs must not burn the global pool.
  for (let i = 0; i < 650; i++) {
    const res = await GET(imageRequest("bad", `192.0.2.${(i % 250) + 1}`), {
      params: Promise.resolve({ id: "../evil" }),
    });
    expect(res.status).toBe(404);
  }
  expect(findUnique).not.toHaveBeenCalled();

  // 600 valid-format requests across rotating IPs saturate the global pool.
  for (let i = 0; i < 600; i++) {
    const res = await GET(
      imageRequest(`img_${i}`, `198.51.100.${(i % 200) + 1}`),
      { params: Promise.resolve({ id: `img_${i}` }) },
    );
    expect(res.status).toBe(404);
  }
  findUnique.mockClear();
  const blocked = await GET(imageRequest("img_global_cap", "203.0.113.250"), {
    params: Promise.resolve({ id: "img_global_cap" }),
  });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  expect(blocked.headers.get("Cache-Control")).toBe("no-store");
  expect(blocked.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(blocked.headers.get("Content-Security-Policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'; sandbox",
  );
  expect(findUnique).not.toHaveBeenCalled();
});
