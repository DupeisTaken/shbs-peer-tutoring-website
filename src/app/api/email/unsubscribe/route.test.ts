import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as UnsubscribeModule from "~/server/email/unsubscribe";
import { createUnsubscribeToken } from "~/server/email/unsubscribe-token";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
const service = vi.hoisted(() => ({ status: vi.fn(), unsubscribe: vi.fn() }));
vi.mock("~/server/email/unsubscribe", async (importOriginal) => {
  const actual = await importOriginal<typeof UnsubscribeModule>();
  return {
    ...actual,
    getUnsubscribeStatus: service.status,
    unsubscribeFromEmail: service.unsubscribe,
  };
});
import { GET, POST } from "./route";

const origin = "https://school.example.test";
let validToken = "";
beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimitsForTest("public-endpoints");
  resetShutdownStateForTest();
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", "test-unsubscribe-secret-value");
  validToken = createUnsubscribeToken("delivery-1");
  service.status.mockResolvedValue({ status: "ready", category: "messages" });
  service.unsubscribe.mockResolvedValue({
    status: "unsubscribed",
    category: "messages",
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
const post = (
  body: unknown = { token: validToken, scope: "category" },
  headers: HeadersInit = {},
) =>
  new Request(`${origin}/api/email/unsubscribe`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

it("GET returns no identity and never invokes a mutation", async () => {
  const response = await GET(
    new Request(
      `${origin}/api/email/unsubscribe?token=${encodeURIComponent(validToken)}`,
    ),
  );
  expect(await response.json()).toEqual({
    status: "ready",
    category: "messages",
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it.each(["category", "all"])(
  "accepts explicit same-origin confirmation for scope %s",
  async (scope) => {
    const response = await POST(post({ token: validToken, scope }));
    expect(response.status).toBe(200);
    expect(service.unsubscribe).toHaveBeenCalledWith(validToken, scope);
    expect(response.headers.get("cache-control")).toBe("no-store");
  },
);

it("accepts explicit same-origin confirmation for selected categories", async () => {
  const response = await POST(
    post({
      token: validToken,
      scope: "selected",
      categories: ["messages", "announcements"],
    }),
  );
  expect(response.status).toBe(200);
  expect(service.unsubscribe).toHaveBeenCalledWith(validToken, "selected", [
    "messages",
    "announcements",
  ]);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it("rejects forged tokens before touching token rate-limit buckets", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  for (let i = 0; i < 25; i++) {
    const forged = `v1.forged-${i}.9999999999.${"A".repeat(43)}`;
    const getRes = await GET(
      new Request(
        `${origin}/api/email/unsubscribe?token=${encodeURIComponent(forged)}`,
        { headers: { "x-signup-client-ip": `198.51.100.${i + 1}` } },
      ),
    );
    expect(getRes.status).toBe(400);
    const postRes = await POST(
      post(
        { token: forged, scope: "category" },
        { "x-signup-client-ip": `198.51.100.${i + 50}` },
      ),
    );
    expect(postRes.status).toBe(400);
  }
  expect(service.status).not.toHaveBeenCalled();
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it.each(["https://evil.example", "null", ""])(
  "rejects untrusted or missing Origin %s",
  async (value) => {
    expect((await POST(post(undefined, { Origin: value }))).status).toBe(403);
    expect(service.unsubscribe).not.toHaveBeenCalled();
  },
);

it.each([
  null,
  [],
  {},
  { token: "x", scope: "security" },
  { token: "x".repeat(513), scope: "all" },
  { token: "x", scope: "selected" },
  { token: "x", scope: "selected", categories: [] },
  { token: "x", scope: "selected", categories: ["security"] },
  { token: "x", scope: "selected", categories: ["messages", "messages"] },
  { token: "x", scope: "all", categories: ["messages"] },
])("rejects invalid input %#", async (body) => {
  expect((await POST(post(body))).status).toBe(400);
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it("rejects content types, oversized chunked bodies and malformed JSON without mutation", async () => {
  expect(
    (await POST(post(undefined, { "Content-Type": "text/plain" }))).status,
  ).toBe(415);
  expect(
    (await POST(post({ token: "x".repeat(3000), scope: "all" }))).status,
  ).toBe(413);
  const request = new Request(`${origin}/api/email/unsubscribe`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "{",
  });
  expect((await POST(request)).status).toBe(400);
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it("returns a safe retryable response when the database or configuration fails", async () => {
  service.status.mockRejectedValue(new Error("secret-address@example.test"));
  service.unsubscribe.mockRejectedValue(new Error("secret-token"));
  for (const response of [
    await GET(
      new Request(
        `${origin}/api/email/unsubscribe?token=${encodeURIComponent(validToken)}`,
      ),
    ),
    await POST(post()),
  ]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "unavailable" });
  }
});

it("rate-limits repeated requests per verified deliveryId and per trusted IP", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const limitedToken = createUnsubscribeToken("limited-delivery");
  for (let i = 0; i < 20; i++) {
    const res = await GET(
      new Request(
        `${origin}/api/email/unsubscribe?token=${encodeURIComponent(limitedToken)}`,
        {
          headers: { "x-signup-client-ip": `192.0.2.${i + 1}` },
        },
      ),
    );
    expect(res.status).toBe(200);
  }
  const blocked = await GET(
    new Request(
      `${origin}/api/email/unsubscribe?token=${encodeURIComponent(limitedToken)}`,
      {
        headers: { "x-signup-client-ip": "192.0.2.99" },
      },
    ),
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBeTruthy();
});

it("checks per-IP limits before the global bucket so one blocked IP cannot exhaust global quota", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  for (let i = 0; i < 650; i++) {
    const res = await GET(
      new Request(
        `${origin}/api/email/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(`flood-${i}`))}`,
        { headers: { "x-signup-client-ip": "203.0.113.77" } },
      ),
    );
    expect(res.status).toBe(i < 60 ? 200 : 429);
  }
  const otherIp = await GET(
    new Request(
      `${origin}/api/email/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken("healthy-delivery"))}`,
      { headers: { "x-signup-client-ip": "198.51.100.88" } },
    ),
  );
  expect(otherIp.status).toBe(200);
});

it("validates requests, tokens, and per-token limits before decrementing the global bucket", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  // 650 forged/invalid requests across rotating IPs must never exhaust unsubscribe:global.
  for (let i = 0; i < 650; i++) {
    const forged = `v1.forged-${i}.9999999999.${"A".repeat(43)}`;
    const ip = `192.0.2.${(i % 250) + 1}`;
    const res =
      i % 3 === 0
        ? await GET(
            new Request(
              `${origin}/api/email/unsubscribe?token=${encodeURIComponent(forged)}`,
              { headers: { "x-signup-client-ip": ip } },
            ),
          )
        : i % 3 === 1
          ? await POST(
              post(
                { token: forged, scope: "category" },
                { Origin: "https://evil.example", "x-signup-client-ip": ip },
              ),
            )
          : await POST(
              post(
                { token: forged, scope: "category" },
                { "x-signup-client-ip": ip },
              ),
            );
    expect(res.status).toBe(i % 3 === 1 ? 403 : 400);
  }
  expect(service.status).not.toHaveBeenCalled();
  expect(service.unsubscribe).not.toHaveBeenCalled();

  // 650 hits on a single valid token across rotating IPs hit per-token limit without exhausting global.
  const hotToken = createUnsubscribeToken("hot-delivery");
  for (let i = 0; i < 650; i++) {
    const res = await GET(
      new Request(
        `${origin}/api/email/unsubscribe?token=${encodeURIComponent(hotToken)}`,
        { headers: { "x-signup-client-ip": `198.51.100.${(i % 250) + 1}` } },
      ),
    );
    expect(res.status).toBe(i < 20 ? 200 : 429);
  }

  // A separate valid token from a fresh IP still succeeds.
  const healthy = await POST(
    post(
      { token: createUnsubscribeToken("healthy-after-flood"), scope: "all" },
      { "x-signup-client-ip": "203.0.113.200" },
    ),
  );
  expect(healthy.status).toBe(200);
});

it("fails closed with 400 when the POST body stream aborts or errors without calling service", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new DOMException("Stream aborted", "AbortError"));
    },
  });
  const request = new Request(`${origin}/api/email/unsubscribe`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const response = await POST(request);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ status: "invalid" });
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it("still returns 413 when cancelling an oversized POST stream rejects", async () => {
  const cancel = vi.fn().mockRejectedValue(new Error("cancel rejected"));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(2049)));
    },
    cancel,
  });
  const request = new Request(`${origin}/api/email/unsubscribe`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const response = await POST(request);
  expect(response.status).toBe(413);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(service.unsubscribe).not.toHaveBeenCalled();
});

it("returns 408 when a stalled POST body stream exceeds the bounded read timeout", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Stalled stream.
      },
      cancel,
    });
    const request = new Request(`${origin}/api/email/unsubscribe`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const pending = POST(request);
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await pending;
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ status: "invalid" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(service.unsubscribe).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("tracks in-flight requests across GET and POST and returns count to 0 after settlement", async () => {
  let releaseGet: (() => void) | undefined;
  service.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        expect(getInFlightRequestCount()).toBe(1);
        releaseGet = () => resolve({ status: "ready", category: "messages" });
      }),
  );
  const pendingGet = GET(
    new Request(
      `${origin}/api/email/unsubscribe?token=${encodeURIComponent(validToken)}`,
    ),
  );
  try {
    await vi.waitFor(() => expect(releaseGet).toBeDefined());
    expect(getInFlightRequestCount()).toBe(1);
    releaseGet!();
    releaseGet = undefined;
    expect((await pendingGet).status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    releaseGet?.();
    await Promise.allSettled([pendingGet]);
  }

  let releasePost: (() => void) | undefined;
  service.unsubscribe.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        expect(getInFlightRequestCount()).toBe(1);
        releasePost = () =>
          resolve({ status: "unsubscribed", category: "messages" });
      }),
  );
  const pendingPost = POST(post());
  try {
    await vi.waitFor(() => expect(releasePost).toBeDefined());
    expect(getInFlightRequestCount()).toBe(1);
    releasePost!();
    releasePost = undefined;
    expect((await pendingPost).status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    releasePost?.();
    await Promise.allSettled([pendingPost]);
  }
});
