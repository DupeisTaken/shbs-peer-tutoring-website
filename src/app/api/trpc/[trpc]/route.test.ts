import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import {
  closeShutdownAdmission,
  getInFlightRequestCount,
  resetShutdownStateForTest,
  waitForInFlightRequests,
} from "~/server/shutdown";

const routerControls = vi.hoisted(() => ({
  auth: vi.fn(async () => null),
  releaseSlow: null as (() => void) | null,
  releaseSlowMutation: null as (() => void) | null,
  rejectSlowMutation: null as ((err: Error) => void) | null,
  healthSawInFlightCount: -1,
}));

vi.mock("~/server/auth", () => ({ auth: routerControls.auth }));
vi.mock("~/server/api/root", () => {
  const t = initTRPC.create({ transformer: superjson });
  return {
    appRouter: t.router({
      ping: t.procedure.query(() => ({ ok: true })),
      echo: t.procedure.mutation(() => ({ echoed: true })),
      health: t.procedure.query(() => {
        routerControls.healthSawInFlightCount = getInFlightRequestCount();
        return { ok: true };
      }),
      slow: t.procedure.query(async () => {
        await new Promise<void>((resolve) => {
          routerControls.releaseSlow = resolve;
        });
        return { done: true };
      }),
      slowMutation: t.procedure.mutation(async () => {
        await new Promise<void>((resolve, reject) => {
          routerControls.releaseSlowMutation = resolve;
          routerControls.rejectSlowMutation = reject;
        });
        return { mutated: true };
      }),
      fail: t.procedure.query(() => {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Access denied.",
        });
      }),
      crash: t.procedure.query(() => {
        const err = Object.assign(
          new Error(
            "Database connection failed for postgres://admin:super-secret-password-9876@db.internal:5432/app",
          ),
          { code: "P2024" },
        );
        throw err;
      }),
    }),
  };
});

import { GET, POST } from "./route";

const varyTokens = (res: Response) =>
  (res.headers.get("vary") ?? "")
    .split(",")
    .map((token) => token.trim());

beforeEach(() => {
  resetShutdownStateForTest();
});

afterEach(() => {
  routerControls.auth.mockReset().mockResolvedValue(null);
  routerControls.releaseSlow = null;
  routerControls.releaseSlowMutation = null;
  routerControls.rejectSlowMutation = null;
  routerControls.healthSawInFlightCount = -1;
  resetShutdownStateForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("/api/trpc/[trpc] route", () => {
  it("sets Cache-Control: private, no-store and Vary: Cookie on GET responses", async () => {
    const res = await GET(new Request("http://localhost/api/trpc/ping"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(varyTokens(res)).toContain("Cookie");
  });

  it("sets Cache-Control: private, no-store and Vary: Cookie on POST responses", async () => {
    const res = await POST(
      new Request("http://localhost/api/trpc/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: null }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(varyTokens(res)).toContain("Cookie");
  });

  it("sets Cache-Control: private, no-store and Vary: Cookie on tRPC error responses", async () => {
    const res = await GET(new Request("http://localhost/api/trpc/fail"));
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(varyTokens(res)).toContain("Cookie");
  });

  it("tracks non-health requests in the shutdown barrier once while exempting /api/trpc/health", async () => {
    const healthRes = await GET(
      new Request("http://localhost/api/trpc/health"),
    );
    expect(healthRes.status).toBe(200);
    expect(routerControls.healthSawInFlightCount).toBe(0);
    expect(getInFlightRequestCount()).toBe(0);

    const pendingSlow = GET(new Request("http://localhost/api/trpc/slow"));
    try {
      await vi.waitFor(() => {
        expect(routerControls.releaseSlow).not.toBeNull();
      });
      expect(getInFlightRequestCount()).toBe(1);

      // Health probe running concurrently must not increment the drain counter.
      const concurrentHealth = await GET(
        new Request("http://localhost/api/trpc/health"),
      );
      expect(concurrentHealth.status).toBe(200);
      expect(routerControls.healthSawInFlightCount).toBe(1);
      expect(getInFlightRequestCount()).toBe(1);

      routerControls.releaseSlow?.();
      routerControls.releaseSlow = null;
      const slowRes = await pendingSlow;
      expect(slowRes.status).toBe(200);
      expect(getInFlightRequestCount()).toBe(0);
    } finally {
      routerControls.releaseSlow?.();
      routerControls.releaseSlow = null;
      await Promise.allSettled([pendingSlow]);
    }
  });

  it("subjects POST /api/trpc/health to body bounds and shutdown in-flight tracking while keeping GET /api/trpc/health exempt", async () => {
    const oversizedPost = await POST(
      new Request("http://localhost/api/trpc/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(32_769),
      }),
    );
    expect(oversizedPost.status).toBe(413);
    expect(getInFlightRequestCount()).toBe(0);

    let closeStream: (() => void) | undefined;
    const controlledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        closeStream = () => controller.close();
      },
    });
    const pendingHealthPost = POST(
      new Request("http://localhost/api/trpc/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: controlledStream,
        duplex: "half",
      } as RequestInit),
    );
    try {
      await vi.waitFor(() => {
        expect(getInFlightRequestCount()).toBe(1);
      });

      // Bodyless GET /api/trpc/health remains exempt and does not increment the barrier.
      const concurrentGetHealth = await GET(
        new Request("http://localhost/api/trpc/health"),
      );
      expect(concurrentGetHealth.status).toBe(200);
      expect(routerControls.healthSawInFlightCount).toBe(1);
      expect(getInFlightRequestCount()).toBe(1);

      closeStream?.();
      closeStream = undefined;
      const postRes = await pendingHealthPost;
      expect(postRes.status).toBe(405);
      expect(getInFlightRequestCount()).toBe(0);
    } finally {
      closeStream?.();
      closeStream = undefined;
      await Promise.allSettled([pendingHealthPost]);
    }
  });

  it("skips auth() and shutdown in-flight tracking for cookie-bearing GET /api/trpc/health", async () => {
    const cookieCases = [
      new Request("http://localhost/api/trpc/health", {
        headers: { cookie: "authjs.session-token=test-session" },
      }),
      new Request("https://school.example/api/trpc/health", {
        headers: { cookie: "__Secure-authjs.session-token=test-session" },
      }),
      new Request("http://localhost/api/trpc/%68ealth?batch=1", {
        headers: {
          cookie: "authjs.session-token=test-session",
          "content-length": "0",
        },
      }),
    ];

    for (const req of cookieCases) {
      routerControls.healthSawInFlightCount = -1;
      expect(getInFlightRequestCount()).toBe(0);
      const res = await GET(req);
      expect(res.status).toBe(200);
      expect(routerControls.healthSawInFlightCount).toBe(0);
      expect(getInFlightRequestCount()).toBe(0);
    }
    expect(routerControls.auth).not.toHaveBeenCalled();

    // Non-health cookie-bearing requests still resolve session via auth().
    const pingRes = await GET(
      new Request("http://localhost/api/trpc/ping", {
        headers: { cookie: "authjs.session-token=test-session" },
      }),
    );
    expect(pingRes.status).toBe(200);
    expect(routerControls.auth).toHaveBeenCalledTimes(1);
    expect(getInFlightRequestCount()).toBe(0);
  });

  it("does not bypass withInFlightRequest or auth() for GET /api/trpc/health carrying content-length or transfer-encoding headers", async () => {
    const nonBypassHeaders: HeadersInit[] = [
      {
        cookie: "authjs.session-token=test-session",
        "content-length": "12",
      },
      {
        cookie: "__Secure-authjs.session-token=test-session",
        "transfer-encoding": "chunked",
      },
    ];

    for (const headers of nonBypassHeaders) {
      routerControls.auth.mockClear();
      routerControls.healthSawInFlightCount = -1;

      let releaseAuth: (() => void) | undefined;
      let notifyAuthStarted!: () => void;
      const authStarted = new Promise<void>((resolve) => {
        notifyAuthStarted = resolve;
      });
      routerControls.auth.mockImplementationOnce(() => {
        notifyAuthStarted();
        return new Promise<null>((resolve) => {
          releaseAuth = () => resolve(null);
        });
      });

      const pending = GET(
        new Request("http://localhost/api/trpc/health", { headers }),
      );
      try {
        await authStarted;
        expect(routerControls.auth).toHaveBeenCalledTimes(1);
        expect(getInFlightRequestCount()).toBe(1);

        releaseAuth?.();
        releaseAuth = undefined;
        const res = await pending;
        expect(res.status).toBe(200);
        expect(routerControls.healthSawInFlightCount).toBe(1);
        expect(getInFlightRequestCount()).toBe(0);
      } finally {
        releaseAuth?.();
        await Promise.allSettled([pending]);
      }
    }
  });

  it("redacts INTERNAL_SERVER_ERROR logs in production via safeErrorMeta with zero secret leakage", async () => {
    vi.resetModules();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { GET: prodGET } = await import("./route");
    const res = await prodGET(new Request("http://localhost/api/trpc/crash"));

    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      "[trpc] internal error",
      expect.objectContaining({
        path: "crash",
        name: "Error",
        code: "P2024",
      }),
    );

    const serializedLogs = JSON.stringify(errorSpy.mock.calls);
    expect(serializedLogs).not.toContain("super-secret-password-9876");
    expect(serializedLogs).not.toContain("postgres://");
    expect(serializedLogs).not.toContain("Database connection failed");
  });

  it("returns 503 for new non-health requests once shutdown admission is closed while keeping GET /api/trpc/health exempt", async () => {
    closeShutdownAdmission();

    const rejected = await GET(new Request("http://localhost/api/trpc/ping"));
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get("cache-control")).toBe("private, no-store");
    expect(await rejected.json()).toEqual({ error: "Service shutting down" });
    expect(getInFlightRequestCount()).toBe(0);

    const health = await GET(new Request("http://localhost/api/trpc/health"));
    expect(health.status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  });

  it("holds shutdown drain open until streaming jsonl batch mutations settle", async () => {
    const res = await POST(
      new Request("http://localhost/api/trpc/slowMutation?batch=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "trpc-accept": "application/jsonl",
        },
        body: JSON.stringify({ "0": { json: null } }),
      }),
    );
    expect(res.status).toBe(200);

    const settlePendingMutation = () => {
      routerControls.releaseSlowMutation?.();
      routerControls.releaseSlowMutation = null;
      routerControls.rejectSlowMutation = null;
    };

    try {
      await vi.waitFor(() => {
        expect(routerControls.releaseSlowMutation).not.toBeNull();
      });

      // Response already returned, yet the mutation is still in flight and must block drain.
      expect(getInFlightRequestCount()).toBe(1);
      const earlyDrain = await waitForInFlightRequests(20);
      expect(earlyDrain).toEqual({ drained: false, remaining: 1 });

      const drainPromise = waitForInFlightRequests(1_000);
      routerControls.releaseSlowMutation?.();
      routerControls.releaseSlowMutation = null;

      expect(await drainPromise).toEqual({ drained: true, remaining: 0 });
      expect(getInFlightRequestCount()).toBe(0);
      const body = await res.text();
      expect(body).toContain('"mutated":true');
    } finally {
      settlePendingMutation();
    }

    // Rejecting streaming mutations must also release their drain reference.
    const failedRes = await POST(
      new Request("http://localhost/api/trpc/slowMutation?batch=1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "trpc-accept": "application/jsonl",
        },
        body: JSON.stringify({ "0": { json: null } }),
      }),
    );
    expect(failedRes.status).toBe(200);

    try {
      await vi.waitFor(() => {
        expect(routerControls.rejectSlowMutation).not.toBeNull();
      });
      expect(getInFlightRequestCount()).toBe(1);

      const drainPromise = waitForInFlightRequests(1_000);
      routerControls.rejectSlowMutation?.(new Error("mutation failed"));
      routerControls.rejectSlowMutation = null;

      expect(await drainPromise).toEqual({ drained: true, remaining: 0 });
      expect(getInFlightRequestCount()).toBe(0);
      await failedRes.text();
    } finally {
      settlePendingMutation();
    }
  });
});
