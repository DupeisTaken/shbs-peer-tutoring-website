import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BODY_READ_TIMEOUT_MS } from "~/server/bounded-request-body";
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
  resetShutdownStateForTest();
});

afterEach(() => {
  vi.useRealTimers();
  resetShutdownStateForTest();
});

it.each([
  ["GET", GET, handlersMock.GET],
  ["POST", POST, handlersMock.POST],
] as const)(
  "tracks %s in-flight requests and decrements count on settlement",
  async (method, routeHandler, delegate) => {
    let release: (() => void) | undefined;
    delegate.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          expect(getInFlightRequestCount()).toBe(1);
          release = () => resolve(new Response("ok", { status: 200 }));
        }),
    );

    const request = new NextRequest("https://school.example.test/api/auth/session", {
      method,
    });
    const pending = routeHandler(request);
    try {
      await vi.waitFor(() => expect(release).toBeDefined());
      expect(getInFlightRequestCount()).toBe(1);

      release!();
      release = undefined;
      const response = await pending;
      expect(response.status).toBe(200);
      expect(getInFlightRequestCount()).toBe(0);
    } finally {
      release?.();
      await Promise.allSettled([pending]);
    }
  },
);

it("decrements in-flight count when the underlying auth handler rejects", async () => {
  handlersMock.POST.mockRejectedValueOnce(new Error("auth handler failure"));
  const request = new NextRequest("https://school.example.test/api/auth/signin", {
    method: "POST",
  });
  await expect(POST(request)).rejects.toThrow("auth handler failure");
  expect(getInFlightRequestCount()).toBe(0);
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
