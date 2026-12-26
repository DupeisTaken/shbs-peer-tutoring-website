import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type * as HomeImagesModule from "~/server/home/images";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  findUser: vi.fn(),
  createImage: vi.fn(),
  createAudit: vi.fn(),
}));

vi.mock("~/server/home/images", async (importOriginal) => {
  const actual = await importOriginal<typeof HomeImagesModule>();
  return { ...actual, authorizeHomeEditor: mocks.authorize };
});

vi.mock("~/server/db", () => ({
  db: {
    $transaction: async <T>(
      fn: (tx: {
        $executeRaw: typeof mocks.executeRaw;
        $queryRaw: typeof mocks.queryRaw;
        user: { findUnique: typeof mocks.findUser };
        homeImage: { create: typeof mocks.createImage };
        auditLog: { create: typeof mocks.createAudit };
      }) => Promise<T>,
    ) =>
      fn({
        $executeRaw: mocks.executeRaw,
        $queryRaw: mocks.queryRaw,
        user: { findUnique: mocks.findUser },
        homeImage: { create: mocks.createImage },
        auditLog: { create: mocks.createAudit },
      }),
  },
}));

import { POST } from "./route";

const origin = "https://school.example.edu";
// Minimal structurally valid 1x1 transparent PNG (passes magic-byte + IHDR/IDAT/IEND + CRC checks).
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function makeRequest(
  file: File | null,
  headers: Record<string, string> = {},
): NextRequest {
  const form = new FormData();
  if (file) form.set("file", file);
  return new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: { Origin: origin, ...headers },
    body: form,
  });
}

function expectNoStoreHeaders(res: Response) {
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Vary")).toBe("Cookie");
}

function liveActor(overrides: Record<string, unknown> = {}) {
  return {
    id: "admin-1",
    name: "Admin User",
    username: "admin1",
    role: "ADMIN",
    canTranslate: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    sessionVersion: 2,
    historyAccessRevision: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
  vi.stubEnv("AUTH_URL", origin);
  mocks.authorize.mockResolvedValue({
    ok: true,
    userId: "admin-1",
    name: "Admin User",
    role: "ADMIN",
    canDirectUpload: true,
  });
  mocks.executeRaw.mockResolvedValue(1);
  mocks.queryRaw.mockResolvedValue([{ id: "admin-1" }]);
  mocks.findUser.mockResolvedValue(liveActor());
  mocks.createImage.mockResolvedValue({
    id: "img_abc123",
    alt: null,
    byteSize: PNG_BYTES.byteLength,
    createdAt: new Date("2026-11-27T00:00:00Z"),
  });
  mocks.createAudit.mockResolvedValue({ id: "audit-1" });
});

afterEach(() => {
  resetRateLimitsForTest();
  resetShutdownStateForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("returns 503 with no-store and nosniff when AUTH_URL origin configuration is invalid", async () => {
  vi.stubEnv("AUTH_URL", "not-a-valid-url");
  const file = new File([PNG_BYTES], "ok.png", { type: "image/png" });
  const res = await POST(makeRequest(file));
  expect(res.status).toBe(503);
  expectNoStoreHeaders(res);
  expect(await res.json()).toEqual({ code: "UNAVAILABLE", error: "unavailable" });
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("rejects requests with missing or mismatched Origin header", async () => {
  const file = new File([PNG_BYTES], "ok.png", { type: "image/png" });
  const res = await POST(makeRequest(file, { Origin: "https://evil.example" }));
  expect(res.status).toBe(403);
  expectNoStoreHeaders(res);
  expect(await res.json()).toEqual({ code: "FORBIDDEN", error: "forbidden" });
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("restricts direct image uploads to ADMIN/HEAD (rejects coordinators and unauthenticated callers)", async () => {
  mocks.authorize.mockResolvedValueOnce({
    ok: true,
    userId: "coord-1",
    name: "Coordinator",
    role: "COORDINATOR",
    canDirectUpload: false,
  });
  const file = new File([PNG_BYTES], "ok.png", { type: "image/png" });
  const coordRes = await POST(makeRequest(file));
  expect(coordRes.status).toBe(403);
  expectNoStoreHeaders(coordRes);

  mocks.authorize.mockResolvedValueOnce({
    ok: false,
    userId: null,
    name: null,
    role: null,
    canDirectUpload: false,
  });
  const unauthRes = await POST(makeRequest(file));
  expect(unauthRes.status).toBe(403);
  expectNoStoreHeaders(unauthRes);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("rejects oversized Content-Length before parsing formData", async () => {
  const req = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Length": String(10 * 1024 * 1024),
    },
  });
  const res = await POST(req);
  expect(res.status).toBe(413);
  expectNoStoreHeaders(res);
  expect(await res.json()).toMatchObject({ code: "TOO_LARGE" });
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("attaches no-store and nosniff on validation error responses (400, 413, 415)", async () => {
  const invalidLengthReq = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: { Origin: origin, "Content-Length": "not-a-number" },
  });
  const invalidLengthRes = await POST(invalidLengthReq);
  expect(invalidLengthRes.status).toBe(400);
  expectNoStoreHeaders(invalidLengthRes);
  expect(await invalidLengthRes.json()).toEqual({
    code: "BAD_REQUEST",
    error: "invalid content-length",
  });

  const missingTypeReq = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: { Origin: origin },
  });
  const missingTypeRes = await POST(missingTypeReq);
  expect(missingTypeRes.status).toBe(400);
  expectNoStoreHeaders(missingTypeRes);
  expect(await missingTypeRes.json()).toEqual({
    code: "BAD_REQUEST",
    error: "expected multipart form data",
  });

  const malformedMultipartReq = new NextRequest(
    `${origin}/api/admin/home-images`,
    {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "multipart/form-data; boundary=----broken",
      },
      body: "not-valid-multipart",
    },
  );
  const malformedMultipartRes = await POST(malformedMultipartReq);
  expect(malformedMultipartRes.status).toBe(400);
  expectNoStoreHeaders(malformedMultipartRes);
  expect(await malformedMultipartRes.json()).toEqual({
    code: "BAD_REQUEST",
    error: "expected multipart form data",
  });

  const missingFileRes = await POST(makeRequest(null));
  expect(missingFileRes.status).toBe(400);
  expectNoStoreHeaders(missingFileRes);
  expect(await missingFileRes.json()).toEqual({
    code: "MISSING_FILE",
    error: "missing file",
  });

  const emptyFile = new File([], "empty.png", { type: "image/png" });
  const emptyFileRes = await POST(makeRequest(emptyFile));
  expect(emptyFileRes.status).toBe(400);
  expectNoStoreHeaders(emptyFileRes);
  expect(await emptyFileRes.json()).toEqual({
    code: "EMPTY_FILE",
    error: "empty file",
  });

  const svgFile = new File(
    [new TextEncoder().encode("<svg></svg>")],
    "vector.svg",
    { type: "image/svg+xml" },
  );
  const svgRes = await POST(makeRequest(svgFile));
  expect(svgRes.status).toBe(415);
  expectNoStoreHeaders(svgRes);
  expect(await svgRes.json()).toMatchObject({ code: "UNSUPPORTED_TYPE" });

  // Larger than MAX_IMAGE_BYTES (2 MB) while still below MAX_MULTIPART_BYTES (2 MB + 64 KB).
  const oversizedFileBytes = new Uint8Array(2 * 1024 * 1024 + 1);
  oversizedFileBytes.set(PNG_BYTES);
  const oversizedFile = new File([oversizedFileBytes], "large.png", {
    type: "image/png",
  });
  const oversizedFileRes = await POST(makeRequest(oversizedFile));
  expect(oversizedFileRes.status).toBe(413);
  expectNoStoreHeaders(oversizedFileRes);
  expect(await oversizedFileRes.json()).toMatchObject({ code: "TOO_LARGE" });

  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("rejects oversized chunked multipart bodies without Content-Length before formData parsing", async () => {
  let chunksSent = 0;
  const chunk = new Uint8Array(256 * 1024);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksSent++;
      if (chunksSent > 20) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
  const req = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "multipart/form-data; boundary=----test-boundary",
    },
    body: stream,
    duplex: "half",
  });
  const res = await POST(req);
  expect(res.status).toBe(413);
  expectNoStoreHeaders(res);
  expect(await res.json()).toMatchObject({ code: "TOO_LARGE" });
  // Aborted as soon as MAX_MULTIPART_BYTES (2MB + 64KB) was exceeded, not after reading all 20 chunks.
  expect(chunksSent).toBeLessThan(12);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("rejects spoofed MIME types whose magic bytes do not match an allowed raster image", async () => {
  const fakePng = new File(
    [new TextEncoder().encode("<svg onload=alert(1)></svg>")],
    "evil.png",
    { type: "image/png" },
  );
  const res = await POST(makeRequest(fakePng));
  expect(res.status).toBe(415);
  expectNoStoreHeaders(res);
  const body = (await res.json()) as { code?: string; error?: string };
  expect(body.code).toBe("UNSUPPORTED_TYPE");
  expect(body.error).toMatch(/^unsupported type/i);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("includes structured error codes alongside error messages for malformed, oversized-dimension, and excessive-frame images", async () => {
  // Truncated/malformed PNG -> 400 with code: "MALFORMED"
  const malformedPng = new File(
    [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    "broken.png",
    { type: "image/png" },
  );
  const malformedRes = await POST(makeRequest(malformedPng));
  expect(malformedRes.status).toBe(400);
  expectNoStoreHeaders(malformedRes);
  const malformedBody = (await malformedRes.json()) as { code?: string; error?: string };
  expect(malformedBody.code).toBe("MALFORMED");
  expect(typeof malformedBody.error).toBe("string");

  // Oversized dimension GIF (5000x100) -> 400 with code: "DIMENSIONS_EXCEEDED"
  const hugeGif = new Uint8Array(14);
  hugeGif.set(Buffer.from("GIF89a", "ascii"), 0);
  new DataView(hugeGif.buffer).setUint16(6, 5000, true);
  new DataView(hugeGif.buffer).setUint16(8, 100, true);
  hugeGif[13] = 0x3b;
  const dimRes = await POST(
    makeRequest(new File([hugeGif], "huge.gif", { type: "image/gif" })),
  );
  expect(dimRes.status).toBe(400);
  expectNoStoreHeaders(dimRes);
  const dimBody = (await dimRes.json()) as { code?: string; error?: string };
  expect(dimBody.code).toBe("DIMENSIONS_EXCEEDED");
  expect(dimBody.error).toMatch(/dimensions exceed/i);

  // Excessively animated GIF (121 frames) -> 400 with code: "FRAMES_EXCEEDED"
  const gifParts: Uint8Array[] = [
    Uint8Array.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
    ]),
  ];
  for (let i = 0; i < 121; i += 1) {
    gifParts.push(
      Uint8Array.from([
        0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        0x02, 0x01, 0x44, 0x00,
      ]),
    );
  }
  gifParts.push(Uint8Array.from([0x3b]));
  const framesRes = await POST(
    makeRequest(new File([Buffer.concat(gifParts)], "long.gif", { type: "image/gif" })),
  );
  expect(framesRes.status).toBe(400);
  expectNoStoreHeaders(framesRes);
  const framesBody = (await framesRes.json()) as { code?: string; error?: string };
  expect(framesBody.code).toBe("FRAMES_EXCEEDED");
  expect(framesBody.error).toMatch(/maximum allowed frames/i);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("accepts a valid PNG upload and records an AuditLog entry", async () => {
  const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
  const res = await POST(makeRequest(file));
  expect(res.status).toBe(200);
  expectNoStoreHeaders(res);
  expect(await res.json()).toMatchObject({
    id: "img_abc123",
    url: "/api/images/img_abc123",
  });
  expect(mocks.createAudit).toHaveBeenCalledOnce();
  expect(mocks.createAudit.mock.calls[0]?.[0]).toMatchObject({
    data: {
      userId: "admin-1",
      entity: "HomeImage",
      entityId: "img_abc123",
      operation: "home.uploadImage",
    },
  });
});

it("accepts an image/apng declared upload and stores canonical image/png mimeType", async () => {
  const apngFile = new File([PNG_BYTES], "anim.apng", { type: "image/apng" });
  const okRes = await POST(makeRequest(apngFile));
  expect(okRes.status).toBe(200);
  expectNoStoreHeaders(okRes);
  expect(mocks.createImage.mock.calls[0]?.[0]).toMatchObject({
    data: { mimeType: "image/png" },
  });

  // Spoofed SVG declared as image/apng is rejected with 415 UNSUPPORTED_TYPE.
  const spoofed = new File(
    [new TextEncoder().encode("<svg></svg>")],
    "evil.apng",
    { type: "image/apng" },
  );
  const badRes = await POST(makeRequest(spoofed));
  expect(badRes.status).toBe(415);
  expectNoStoreHeaders(badRes);
  expect(await badRes.json()).toMatchObject({ code: "UNSUPPORTED_TYPE" });
});

it("returns 408 when a stalled upload stream exceeds the bounded read timeout", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Stalled upload stream.
      },
      cancel,
    });
    const req = new NextRequest(`${origin}/api/admin/home-images`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "multipart/form-data; boundary=----test-boundary",
      },
      body: stream,
      duplex: "half",
    });
    const pending = POST(req);
    await vi.advanceTimersByTimeAsync(5_000);
    const res = await pending;
    expect(res.status).toBe(408);
    expectNoStoreHeaders(res);
    expect(await res.json()).toEqual({
      code: "TIMEOUT",
      error: "request body read timed out",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(mocks.createImage).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("returns 400 when the upload body stream aborts", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new DOMException("Stream aborted", "AbortError"));
    },
  });
  const req = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "multipart/form-data; boundary=----test-boundary",
    },
    body: stream,
    duplex: "half",
  });
  const res = await POST(req);
  expect(res.status).toBe(400);
  expectNoStoreHeaders(res);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("acquires identity:username-namespace then User FOR SHARE and records live actor.role and name/username fallback", async () => {
  const events: string[] = [];
  mocks.executeRaw.mockImplementation(
    async (parts: TemplateStringsArray, key?: string) => {
      const sql = parts.join("?").trim();
      events.push(
        sql.includes("pg_advisory_xact_lock")
          ? `advisory:${key ?? "?"}`
          : "namespace-guard",
      );
      return 1;
    },
  );
  mocks.queryRaw.mockImplementation(
    async (parts: TemplateStringsArray, id?: string) => {
      const sql = parts.join("?").trim();
      const mode = sql.includes("FOR SHARE") ? "FOR SHARE" : "OTHER";
      events.push(`user:${id ?? "?"}:${mode}`);
      return [{ id: id ?? "admin-1" }];
    },
  );
  // Pre-stream editor snapshot has stale role/name; live DB row is promoted to HEAD with null name.
  mocks.authorize.mockResolvedValueOnce({
    ok: true,
    userId: "admin-1",
    name: "Stale Name",
    role: "ADMIN",
    canDirectUpload: true,
  });
  mocks.findUser.mockImplementationOnce(async () => {
    events.push("user.findUnique");
    return liveActor({
      name: null,
      username: "head_live",
      role: "HEAD",
    });
  });
  mocks.createImage.mockImplementationOnce(async () => {
    events.push("homeImage.create");
    return {
      id: "img_live",
      alt: null,
      byteSize: PNG_BYTES.byteLength,
      createdAt: new Date("2026-11-27T00:00:00Z"),
    };
  });
  mocks.createAudit.mockImplementationOnce(async () => {
    events.push("auditLog.create");
    return { id: "audit-live" };
  });

  const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
  const res = await POST(makeRequest(file));

  expect(res.status).toBe(200);
  expectNoStoreHeaders(res);
  expect(events).toEqual([
    "advisory:identity:username-namespace",
    "namespace-guard",
    "user:admin-1:FOR SHARE",
    "user.findUnique",
    "homeImage.create",
    "auditLog.create",
  ]);
  expect(mocks.createImage).toHaveBeenCalledOnce();
  expect(mocks.createImage.mock.calls[0]?.[0]).toMatchObject({
    data: { createdByName: "head_live" },
  });
  expect(mocks.createAudit).toHaveBeenCalledOnce();
  expect(mocks.createAudit.mock.calls[0]?.[0]).toMatchObject({
    data: {
      userId: "admin-1",
      userName: "head_live",
      operation: "home.uploadImage",
      details: {
        actorRole: "HEAD",
        outcome: "APPLIED",
      },
    },
  });
});

it.each([
  { label: "demoted to COORDINATOR", actor: liveActor({ role: "COORDINATOR" }) },
  { label: "demoted to TUTOR", actor: liveActor({ role: "TUTOR" }) },
  { label: "stripped of canTranslate", actor: liveActor({ canTranslate: false }) },
  { label: "suspended mid-upload", actor: liveActor({ suspendedAt: new Date("2026-11-27T00:00:00Z") }) },
  { label: "merged mid-upload", actor: liveActor({ mergedIntoId: "survivor-1" }) },
  { label: "recovery-voided mid-upload", actor: liveActor({ recoveryVoidedAt: new Date("2026-11-27T00:00:00Z") }) },
  { label: "email unverified mid-upload", actor: liveActor({ emailVerifiedAt: null }) },
  { label: "mustChangePassword mid-upload", actor: liveActor({ mustChangePassword: true }) },
  { label: "deleted mid-upload", actor: null },
])(
  "rejects with 403 and writes zero HomeImage/AuditLog rows when editor is $label",
  async ({ actor }) => {
    mocks.findUser.mockResolvedValueOnce(actor);
    const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
    const res = await POST(makeRequest(file));

    expect(res.status).toBe(403);
    expectNoStoreHeaders(res);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.createImage).not.toHaveBeenCalled();
    expect(mocks.createAudit).not.toHaveBeenCalled();
  },
);

it("returns sanitized JSON 503 with no-store, nosniff, and redacted safeErrorMeta logging on DB failures", async () => {
  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);

  const authErr = Object.assign(
    new Error("postgres://admin:secret-auth-pw@db.internal:5432/app"),
    { code: "P1001" },
  );
  mocks.authorize.mockRejectedValueOnce(authErr);
  const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
  const authRes = await POST(makeRequest(file));

  expect(authRes.status).toBe(503);
  expectNoStoreHeaders(authRes);
  expect(await authRes.json()).toEqual({ code: "UNAVAILABLE", error: "unavailable" });
  expect(errorSpy).toHaveBeenCalledWith(
    "[home-images] Upload failed unexpectedly",
    { name: "Error", code: "P1001" },
  );

  errorSpy.mockClear();
  const txErr = Object.assign(
    new Error("deadlock on HomeImage with secret-tx-token-999"),
    { code: "P2024" },
  );
  mocks.createImage.mockRejectedValueOnce(txErr);
  const txRes = await POST(makeRequest(file));

  expect(txRes.status).toBe(503);
  expectNoStoreHeaders(txRes);
  expect(await txRes.json()).toEqual({ code: "UNAVAILABLE", error: "unavailable" });
  expect(errorSpy).toHaveBeenCalledWith(
    "[home-images] Upload failed unexpectedly",
    { name: "Error", code: "P2024" },
  );

  const logged = JSON.stringify(errorSpy.mock.calls);
  expect(logged).not.toContain("secret-auth-pw");
  expect(logged).not.toContain("secret-tx-token-999");
  expect(logged).not.toContain("postgres://");
  expect(getInFlightRequestCount()).toBe(0);
});

it("rate-limits excessive upload attempts per IP and sets no-store and nosniff", async () => {
  mocks.authorize.mockResolvedValue({
    ok: false,
    userId: null,
    name: null,
    role: null,
    canDirectUpload: false,
  });
  for (let i = 0; i < 60; i++) {
    const res = await POST(
      new NextRequest(`${origin}/api/admin/home-images`, {
        method: "POST",
        headers: { Origin: origin },
      }),
    );
    expect(res.status).toBe(403);
    expectNoStoreHeaders(res);
  }
  mocks.authorize.mockClear();
  const throttled = await POST(
    new NextRequest(`${origin}/api/admin/home-images`, {
      method: "POST",
      headers: { Origin: origin },
    }),
  );
  expect(throttled.status).toBe(429);
  expect(throttled.headers.get("retry-after")).toBeTruthy();
  expectNoStoreHeaders(throttled);
  expect(await throttled.json()).toEqual({
    code: "RATE_LIMITED",
    error: "too many requests",
  });
  expect(mocks.authorize).not.toHaveBeenCalled();
});

it("rate-limits excessive upload attempts per user and sets no-store and nosniff", async () => {
  const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
  for (let i = 0; i < 30; i++) {
    const res = await POST(makeRequest(file));
    expect(res.status).toBe(200);
    expectNoStoreHeaders(res);
  }
  mocks.createImage.mockClear();
  const throttled = await POST(makeRequest(file));
  expect(throttled.status).toBe(429);
  expect(throttled.headers.get("retry-after")).toBeTruthy();
  expectNoStoreHeaders(throttled);
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("bypasses unauthenticated IP throttling for verified session cookies and enforces sessionVersion + historyAccessRevision in FOR SHARE", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const secret = process.env.AUTH_SECRET!;
  const jwt = await encode({
    secret,
    salt: "authjs.session-token",
    token: {
      sub: "admin-1",
      role: "ADMIN",
      tutorId: null,
      sessionVersion: 2,
      historyAccessRevision: 1,
    },
  });
  const sharedIpHeaders = { "x-signup-client-ip": "192.0.2.150" };

  // Exhaust unauthenticated IP bucket from the shared campus NAT.
  mocks.authorize.mockResolvedValue({
    ok: false,
    userId: null,
    name: null,
    role: null,
    canDirectUpload: false,
  });
  for (let i = 0; i < 60; i++) {
    const res = await POST(
      new NextRequest(`${origin}/api/admin/home-images`, {
        method: "POST",
        headers: { Origin: origin, ...sharedIpHeaders },
      }),
    );
    expect(res.status).toBe(403);
  }
  const unauthBlocked = await POST(
    new NextRequest(`${origin}/api/admin/home-images`, {
      method: "POST",
      headers: { Origin: origin, ...sharedIpHeaders },
    }),
  );
  expect(unauthBlocked.status).toBe(429);

  // Verified signed-in admin on the same shared IP still uploads cleanly.
  mocks.authorize.mockResolvedValue({
    ok: true,
    userId: "admin-1",
    name: "Admin User",
    role: "ADMIN",
    canDirectUpload: true,
  });
  const file = new File([PNG_BYTES], "hero.png", { type: "image/png" });
  const okRes = await POST(
    makeRequest(file, {
      ...sharedIpHeaders,
      Cookie: `authjs.session-token=${jwt}`,
    }),
  );
  expect(okRes.status).toBe(200);
  expectNoStoreHeaders(okRes);

  // Mid-upload sessionVersion bump fails closed with 403 and zero writes.
  mocks.createImage.mockClear();
  mocks.createAudit.mockClear();
  mocks.findUser.mockResolvedValueOnce(liveActor({ sessionVersion: 3 }));
  const staleVer = await POST(
    makeRequest(file, {
      ...sharedIpHeaders,
      Cookie: `authjs.session-token=${jwt}`,
    }),
  );
  expect(staleVer.status).toBe(403);
  expect(mocks.createImage).not.toHaveBeenCalled();
  expect(mocks.createAudit).not.toHaveBeenCalled();

  // Mid-upload historyAccessRevision bump fails closed with 403 and zero writes.
  mocks.findUser.mockResolvedValueOnce(liveActor({ historyAccessRevision: 2 }));
  const staleHist = await POST(
    makeRequest(file, {
      ...sharedIpHeaders,
      Cookie: `authjs.session-token=${jwt}`,
    }),
  );
  expect(staleHist.status).toBe(403);
  expect(mocks.createImage).not.toHaveBeenCalled();
  expect(mocks.createAudit).not.toHaveBeenCalled();
});
