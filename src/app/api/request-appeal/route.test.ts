import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as RateLimitModule from "~/server/rate-limit";

const service = vi.hoisted(() => ({
  status: vi.fn(),
  submit: vi.fn(),
  limit: vi.fn<typeof RateLimitModule.rateLimit>(),
}));
vi.mock("~/server/email/request-appeal", async () => {
  const { z } = await import("zod");
  return {
    appealBody: z.string().trim().min(10).max(2000),
    requestAppealStatus: service.status,
    submitRequestAppeal: service.submit,
  };
});
const actualRateLimit = vi.hoisted(() => ({
  fn: null as typeof RateLimitModule.rateLimit | null,
}));
vi.mock("~/server/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof RateLimitModule>();
  actualRateLimit.fn = actual.rateLimit;
  return {
    ...actual,
    rateLimit: (...args: Parameters<typeof actual.rateLimit>) =>
      service.limit(...args),
  };
});
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import { requestAppealToken } from "~/server/email/request-appeal-token";
import { GET, POST } from "./route";

const origin = "https://school.example.test";
const body = "Please review this decision with the original evidence.";
let token: string;
beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", "request-appeal-route-test-secret");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  token = requestAppealToken("synthetic-notice", new Date());
  service.status.mockResolvedValue({
    status: "ready",
    kind: "tutor",
    recordedTime: "2026-09-01T06:17:00.000Z",
    timeZone: "Asia/Shanghai",
    appealStatus: null,
  });
  service.submit.mockResolvedValue({
    status: "submitted",
    appealStatus: "PENDING",
  });
  service.limit.mockImplementation((key, opts) => actualRateLimit.fn!(key, opts));
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
const post = (input: unknown = { token, body }, headers: HeadersInit = {}) =>
  new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "x-signup-client-ip": "198.51.100.10",
      ...headers,
    },
    body: JSON.stringify(input),
  });
const get = (value = token, ip = "198.51.100.10") =>
  new Request(
    `${origin}/api/request-appeal?token=${encodeURIComponent(value)}`,
    { headers: { "x-signup-client-ip": ip } },
  );
const onlyIpLimitKeys = () =>
  service.limit.mock.calls.every(([key]) =>
    key.startsWith("request-appeal:ip:"),
  );

it("mail-scanner GET reads safe status repeatedly without submitting or requiring an account", async () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await GET(get());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ready",
      kind: "tutor",
      recordedTime: "2026-09-01T06:17:00.000Z",
      timeZone: "Asia/Shanghai",
      appealStatus: null,
    });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  }
  expect(service.status).toHaveBeenCalledTimes(2);
  expect(service.submit).not.toHaveBeenCalled();
});

it("accepts explicit same-origin JSON, trims the appeal and returns immutable-submission outcomes", async () => {
  const response = await POST(
    post(
      { token, body: `  ${body}  ` },
      { "Content-Type": "Application/JSON; charset=utf-8" },
    ),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    status: "submitted",
    appealStatus: "PENDING",
  });
  expect(service.submit).toHaveBeenCalledWith(token, body);
  service.submit.mockResolvedValueOnce({ status: "already-submitted" });
  expect(await (await POST(post())).json()).toEqual({
    status: "already-submitted",
  });
});

it.each(["https://evil.example", `${origin}/path`, "null", ""])(
  "rejects untrusted Origin %s before service or token/global rate-limit access",
  async (value) => {
    const response = await POST(post(undefined, { Origin: value }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ status: "invalid" });
    expect(service.submit).not.toHaveBeenCalled();
    expect(onlyIpLimitKeys()).toBe(true);
  },
);

it("rejects an absent Origin and unsupported content types", async () => {
  const missing = post();
  missing.headers.delete("origin");
  expect((await POST(missing)).status).toBe(403);
  expect(
    (await POST(post(undefined, { "Content-Type": "text/plain" }))).status,
  ).toBe(415);
  expect(service.submit).not.toHaveBeenCalled();
});

it.each([
  null,
  [],
  {},
  { token: 7, body },
  { token: "", body },
  { token: "x".repeat(513), body },
  { token: "tampered", body },
  { body },
])(
  "rejects invalid envelopes/capabilities without allocating token or global throttling keys %#",
  async (input) => {
    expect((await POST(post(input))).status).toBe(400);
    expect(service.submit).not.toHaveBeenCalled();
    expect(onlyIpLimitKeys()).toBe(true);
  },
);

it.each([undefined, null, 1, "short", " ".repeat(30), "x".repeat(2001)])(
  "rejects invalid appeal text %#",
  async (value) => {
    expect((await POST(post({ token, body: value }))).status).toBe(400);
    expect(service.submit).not.toHaveBeenCalled();
  },
);

it("rejects malformed JSON and advertised oversized bodies before mutation", async () => {
  expect(
    (await POST(post(undefined, { "Content-Length": "12001" }))).status,
  ).toBe(413);
  const malformed = new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: "{",
  });
  expect((await POST(malformed)).status).toBe(400);
  expect(service.submit).not.toHaveBeenCalled();
  expect(onlyIpLimitKeys()).toBe(true);
});

it("bounds actual streamed UTF-8 bytes independently of Content-Length and cancels an oversized stream", async () => {
  const cancel = vi.fn();
  // No advertised length: a chunked caller cannot bypass the cap. The multibyte
  // content also prevents an accidental character-count limit from passing.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("申".repeat(4001)));
    },
    cancel,
  });
  const request = new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "Content-Length": "1",
    },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  expect((await POST(request)).status).toBe(413);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(service.submit).not.toHaveBeenCalled();
  expect(onlyIpLimitKeys()).toBe(true);
});

it("invalid GET tokens access neither status nor token/global throttling state", async () => {
  for (const value of ["", "x".repeat(513), token.replace("v1.", "v2.")]) {
    const response = await GET(get(value));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "invalid" });
  }
  expect(onlyIpLimitKeys()).toBe(true);
  expect(service.status).not.toHaveBeenCalled();
});

it.each(["ip", "global", "notice"] as const)(
  "returns distinct 429 Retry-After when %s throttling rejects a valid capability",
  async (scope) => {
    service.limit.mockImplementation((key) =>
      key ===
      (scope === "ip"
        ? "request-appeal:ip:198.51.100.10"
        : scope === "global"
          ? "request-appeal:global"
          : "request-appeal:synthetic-notice")
        ? { ok: false, remaining: 0, retryAfterMs: 1501 }
        : { ok: true, remaining: 10, retryAfterMs: 0 },
    );
    for (const response of [await GET(get()), await POST(post())]) {
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("2");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ status: "throttled" });
    }
    expect(service.status).not.toHaveBeenCalled();
    expect(service.submit).not.toHaveBeenCalled();
  },
);

it("enforces per-IP throttling before body reading, HMAC verification, and global quota", async () => {
  const floodIp = "203.0.113.77";
  for (let i = 0; i < 650; i++) {
    const response = await GET(get("invalid-token", floodIp));
    expect(response.status).toBe(i < 60 ? 400 : 429);
  }

  // Once per-IP is saturated, POST rejects before touching the request body stream.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ token, body })));
      controller.close();
    },
  });
  const getReaderSpy = vi.spyOn(stream, "getReader");
  const blockedRequest = new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "x-signup-client-ip": floodIp,
    },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const blockedPost = await POST(blockedRequest);
  expect(blockedPost.status).toBe(429);
  expect(blockedRequest.bodyUsed).toBe(false);
  expect(getReaderSpy).not.toHaveBeenCalled();

  // A different IP is unaffected and still succeeds.
  const healthyGet = await GET(get(token, "198.51.100.88"));
  expect(healthyGet.status).toBe(200);
  const healthyPost = await POST(
    post({ token, body }, { "x-signup-client-ip": "198.51.100.89" }),
  );
  expect(healthyPost.status).toBe(200);
});

it("checks per-token limit before global so one valid token cannot exhaust the global pool", async () => {
  const otherToken = requestAppealToken("other-notice", new Date());
  for (let i = 0; i < 650; i++) {
    // Rotate IPs so per-IP does not block; per-token caps at 30/min before global.
    const ip = `192.0.2.${(i % 250) + 1}`;
    const response = await GET(get(token, ip));
    expect(response.status).toBe(i < 30 ? 200 : 429);
  }
  const otherResponse = await GET(get(otherToken, "198.51.100.200"));
  expect(otherResponse.status).toBe(200);
  const otherPost = await POST(
    post(
      { token: otherToken, body },
      { "x-signup-client-ip": "198.51.100.201" },
    ),
  );
  expect(otherPost.status).toBe(200);
});

it("returns safe retryable 503 responses for service failures without leaking provider or participant text", async () => {
  service.status.mockRejectedValue(new Error("private-address@example.test"));
  service.submit.mockRejectedValue(new Error("private appeal evidence"));
  for (const response of [await GET(get()), await POST(post())]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: "unavailable" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
});

it("fails closed with 400 when the POST body stream aborts without hitting service or post-form rate limits", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new DOMException("Stream aborted", "AbortError"));
    },
  });
  const request = new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "x-signup-client-ip": "198.51.100.31",
    },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const response = await POST(request);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ status: "invalid" });
  expect(service.submit).not.toHaveBeenCalled();
  expect(onlyIpLimitKeys()).toBe(true);
});

it("still returns 413 when cancelling an oversized POST stream rejects", async () => {
  const cancel = vi.fn().mockRejectedValue(new Error("cancel rejected"));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("申".repeat(4001)));
    },
    cancel,
  });
  const request = new Request(`${origin}/api/request-appeal`, {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "application/json",
      "x-signup-client-ip": "198.51.100.32",
    },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  const response = await POST(request);
  expect(response.status).toBe(413);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(service.submit).not.toHaveBeenCalled();
  expect(onlyIpLimitKeys()).toBe(true);
});

it("returns 408 when a stalled POST body stream exceeds the bounded read timeout", async () => {
  vi.useFakeTimers();
  try {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // Stalled body stream.
      },
      cancel,
    });
    const request = new Request(`${origin}/api/request-appeal`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "x-signup-client-ip": "198.51.100.33",
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const pending = POST(request);
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await pending;
    expect(response.status).toBe(408);
    expect(await response.json()).toEqual({ status: "invalid" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(service.submit).not.toHaveBeenCalled();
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
        releaseGet = () =>
          resolve({
            status: "ready",
            kind: "tutor",
            recordedTime: "2026-09-01T06:17:00.000Z",
            timeZone: "Asia/Shanghai",
            appealStatus: null,
          });
      }),
  );
  const pendingGet = GET(get(token, "198.51.100.40"));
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
  service.submit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        expect(getInFlightRequestCount()).toBe(1);
        releasePost = () =>
          resolve({ status: "submitted", appealStatus: "PENDING" });
      }),
  );
  const pendingPost = POST(
    post({ token, body }, { "x-signup-client-ip": "198.51.100.41" }),
  );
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
