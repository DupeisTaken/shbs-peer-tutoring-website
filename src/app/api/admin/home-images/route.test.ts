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
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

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
  expect(await res.json()).toEqual({ error: "unavailable" });
  expect(mocks.createImage).not.toHaveBeenCalled();
});

it("rejects requests with missing or mismatched Origin header", async () => {
  const file = new File([PNG_BYTES], "ok.png", { type: "image/png" });
  const res = await POST(makeRequest(file, { Origin: "https://evil.example" }));
  expect(res.status).toBe(403);
  expectNoStoreHeaders(res);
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

  const missingTypeReq = new NextRequest(`${origin}/api/admin/home-images`, {
    method: "POST",
    headers: { Origin: origin },
  });
  const missingTypeRes = await POST(missingTypeReq);
  expect(missingTypeRes.status).toBe(400);
  expectNoStoreHeaders(missingTypeRes);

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

  const missingFileRes = await POST(makeRequest(null));
  expect(missingFileRes.status).toBe(400);
  expectNoStoreHeaders(missingFileRes);

  const emptyFile = new File([], "empty.png", { type: "image/png" });
  const emptyFileRes = await POST(makeRequest(emptyFile));
  expect(emptyFileRes.status).toBe(400);
  expectNoStoreHeaders(emptyFileRes);

  const svgFile = new File(
    [new TextEncoder().encode("<svg></svg>")],
    "vector.svg",
    { type: "image/svg+xml" },
  );
  const svgRes = await POST(makeRequest(svgFile));
  expect(svgRes.status).toBe(415);
  expectNoStoreHeaders(svgRes);

  // Larger than MAX_IMAGE_BYTES (2 MB) while still below MAX_MULTIPART_BYTES (2 MB + 64 KB).
  const oversizedFileBytes = new Uint8Array(2 * 1024 * 1024 + 1);
  oversizedFileBytes.set(PNG_BYTES);
  const oversizedFile = new File([oversizedFileBytes], "large.png", {
    type: "image/png",
  });
  const oversizedFileRes = await POST(makeRequest(oversizedFile));
  expect(oversizedFileRes.status).toBe(413);
  expectNoStoreHeaders(oversizedFileRes);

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
  expect(await authRes.json()).toEqual({ error: "unavailable" });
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
  expect(await txRes.json()).toEqual({ error: "unavailable" });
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
