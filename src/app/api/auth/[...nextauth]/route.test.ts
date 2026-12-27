import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BODY_READ_TIMEOUT_MS } from "~/server/bounded-request-body";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const handlersMock = vi.hoisted(() => ({
  GET: vi.fn(),
  POST: vi.fn(),
}));

vi.mock("~/server/auth", () => ({
  handlers: handlersMock,
}));

import { GET, POST } from "./route";

beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});

it("fast-rejects POST requests with declared Content-Length over 16 KiB with 413 and no-store", async () => {
  const nullBodyReq = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      headers: { "content-length": String(16 * 1024 + 1) },
    },
  );
  const nullBodyRes = await POST(nullBodyReq);
  expect(nullBodyRes.status).toBe(413);
  expect(nullBodyRes.headers.get("cache-control")).toBe("no-store");
  expect(handlersMock.POST).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);

  const withBodyReq = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(16 * 1024 + 1),
      },
      body: "a".repeat(16 * 1024 + 1),
    },
  );
  const withBodyRes = await POST(withBodyReq);
  expect(withBodyRes.status).toBe(413);
  expect(withBodyRes.headers.get("cache-control")).toBe("no-store");
  expect(handlersMock.POST).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);
});

it("rejects streamed POST bodies over 16 KiB with 413, no-store, and zero lingering timers", async () => {
  vi.useFakeTimers();
  const cancel = vi
    .fn()
    .mockRejectedValue(new Error("cancel rejected after oversize"));
  const oversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(16 * 1024 + 1));
    },
    cancel,
  });
  const request = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      headers: { "content-length": "1" },
      body: oversizedStream,
      duplex: "half",
    },
  );

  const response = await POST(request);
  await Promise.resolve();

  expect(response.status).toBe(413);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(handlersMock.POST).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(getInFlightRequestCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("returns 408 after the 5s body-read timeout on stalled POST streams with zero lingering timers", async () => {
  vi.useFakeTimers();
  const cancel = vi
    .fn()
    .mockRejectedValue(new Error("cancel rejected after timeout"));
  const stalledStream = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueues or closes (slowloris body).
    },
    cancel,
  });
  const request = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      body: stalledStream,
      duplex: "half",
    },
  );

  const pending = POST(request);
  try {
    await vi.advanceTimersByTimeAsync(DEFAULT_BODY_READ_TIMEOUT_MS - 1);
    expect(cancel).not.toHaveBeenCalled();
    expect(getInFlightRequestCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    await Promise.resolve();

    expect(response.status).toBe(408);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(handlersMock.POST).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(getInFlightRequestCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await vi.advanceTimersByTimeAsync(DEFAULT_BODY_READ_TIMEOUT_MS);
    await Promise.allSettled([pending]);
  }
});

it("returns 400 with no-store when a POST body stream aborts mid-read", async () => {
  vi.useFakeTimers();
  const abortingStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("csrfToken=partial"));
      controller.error(new DOMException("Client disconnected", "AbortError"));
    },
  });
  const request = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      body: abortingStream,
      duplex: "half",
    },
  );

  const response = await POST(request);
  expect(response.status).toBe(400);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(handlersMock.POST).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("reconstructs and forwards normal POST bodies to handlers.POST with zero lingering timers", async () => {
  vi.useFakeTimers();
  const payload = "csrfToken=abc123&email=user%40school.example.test";
  handlersMock.POST.mockImplementationOnce(async (forwarded: NextRequest) => {
    expect(forwarded).toBeInstanceOf(NextRequest);
    expect(forwarded.url).toBe(
      "https://school.example.test/api/auth/callback/credentials",
    );
    expect(forwarded.method).toBe("POST");
    expect(forwarded.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(await forwarded.text()).toBe(payload);
    return new Response("signed-in", { status: 200 });
  });

  const request = new NextRequest(
    "https://school.example.test/api/auth/callback/credentials",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: payload,
    },
  );
  const response = await POST(request);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("signed-in");
  expect(handlersMock.POST).toHaveBeenCalledTimes(1);
  expect(getInFlightRequestCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("rate-limits excessive GET and POST auth boundary floods per IP with 429 and Retry-After while preserving school-NAT headroom", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  handlersMock.POST.mockImplementation(async () => new Response("ok", { status: 200 }));
  handlersMock.GET.mockImplementation(async () => new Response("ok", { status: 200 }));

  for (let i = 0; i < 600; i++) {
    const res = await POST(
      new NextRequest("https://school.example.test/api/auth/callback/credentials", {
        method: "POST",
        headers: { "x-signup-client-ip": "192.0.2.50" },
      }),
    );
    expect(res.status).toBe(200);
  }
  const blockedPost = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: { "x-signup-client-ip": "192.0.2.50" },
    }),
  );
  expect(blockedPost.status).toBe(429);
  expect(blockedPost.headers.get("retry-after")).toBeTruthy();
  expect(blockedPost.headers.get("cache-control")).toBe("no-store");
  expect(handlersMock.POST).toHaveBeenCalledTimes(600);

  // Another client IP remains unaffected.
  const otherIp = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: { "x-signup-client-ip": "192.0.2.51" },
    }),
  );
  expect(otherIp.status).toBe(200);

  for (let i = 0; i < 600; i++) {
    const res = await GET(
      new NextRequest("https://school.example.test/api/auth/csrf", {
        headers: { "x-signup-client-ip": "192.0.2.60" },
      }),
    );
    expect(res.status).toBe(200);
  }
  const blockedGet = await GET(
    new NextRequest("https://school.example.test/api/auth/csrf", {
      headers: { "x-signup-client-ip": "192.0.2.60" },
    }),
  );
  expect(blockedGet.status).toBe(429);
  expect(blockedGet.headers.get("retry-after")).toBeTruthy();
  expect(handlersMock.GET).toHaveBeenCalledTimes(600);
});

it("enforces Cache-Control: private, no-store and Vary: Cookie while preserving multiple Set-Cookie headers, status, and Location", async () => {
  const upstreamHeaders = new Headers({
    Location: "https://school.example.test/",
    Vary: "Accept-Encoding",
  });
  upstreamHeaders.append("Set-Cookie", "authjs.session-token=tok1; Path=/; HttpOnly");
  upstreamHeaders.append("Set-Cookie", "authjs.csrf-token=csrf1; Path=/; HttpOnly");
  handlersMock.POST.mockResolvedValueOnce(
    new Response(null, { status: 302, headers: upstreamHeaders }),
  );

  const res = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
    }),
  );
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://school.example.test/");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("vary")).toBe("Accept-Encoding, Cookie");
  expect(res.headers.getSetCookie()).toEqual([
    "authjs.session-token=tok1; Path=/; HttpOnly",
    "authjs.csrf-token=csrf1; Path=/; HttpOnly",
  ]);
});

it("rejects cross-origin Origin, non-same-origin Sec-Fetch-Site, and missing production Origin on POST before rate-limit charging", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");

  const crossSite = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: {
        origin: "https://school.example.test",
        "sec-fetch-site": "cross-site",
        "x-signup-client-ip": "192.0.2.90",
      },
    }),
  );
  expect(crossSite.status).toBe(403);

  const foreignOrigin = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: {
        origin: "https://other.example",
        "sec-fetch-site": "same-origin",
        "x-signup-client-ip": "192.0.2.90",
      },
    }),
  );
  expect(foreignOrigin.status).toBe(403);

  const missingOriginProd = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: {
        "x-signup-client-ip": "192.0.2.90",
      },
    }),
  );
  expect(missingOriginProd.status).toBe(403);
  expect(handlersMock.POST).not.toHaveBeenCalled();

  handlersMock.POST.mockResolvedValueOnce(new Response("ok", { status: 200 }));
  const validSameOrigin = await POST(
    new NextRequest("https://school.example.test/api/auth/callback/credentials", {
      method: "POST",
      headers: {
        origin: "https://school.example.test",
        "sec-fetch-site": "same-origin",
        "x-signup-client-ip": "192.0.2.90",
      },
    }),
  );
  expect(validSameOrigin.status).toBe(200);
  expect(handlersMock.POST).toHaveBeenCalledTimes(1);
});
