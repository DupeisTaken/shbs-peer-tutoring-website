import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BODY_READ_TIMEOUT_MS } from "./bounded-request-body";
import {
  DEFAULT_TRPC_MAX_BODY_BYTES,
  EXTENDED_AUTH_BODY_PATHS,
  LARGE_TRANSFER_IN_FLIGHT_MAX,
  MAX_AUTH_IN_FLIGHT_PER_USER,
  MEDIUM_TRPC_MAX_BODY_BYTES,
  RECORD_TRANSFER_BODY_PATHS,
  RECORD_TRANSFER_MAX_BODY_BYTES,
  TRPC_AUTH_MAX_OPS_PER_USER,
  getIngressStats,
  hasVerifiedSessionCookie,
  ingressMaxBodyBytes,
  signupIngress,
  signupLane,
} from "./signup-ingress";

async function signedSessionCookie(
  cookieName = "authjs.session-token",
  opts: {
    secret?: string;
    maxAge?: number;
    sub?: string | null;
    chunks?: number;
    authTime?: number;
    role?: "ADMIN" | "HEAD" | "TUTOR" | "STUDENT";
  } = {},
): Promise<string> {
  const secret = opts.secret ?? process.env.AUTH_SECRET ?? "test-secret";
  const tokenPayload: Parameters<typeof encode>[0]["token"] = {
    role: opts.role ?? "ADMIN",
    tutorId: null,
    sessionVersion: 1,
    authTime: opts.authTime ?? Date.now(),
    ...(opts.sub !== null ? { sub: opts.sub ?? "staff-user-1" } : {}),
  };
  const value = await encode({
    token: tokenPayload,
    secret,
    salt: cookieName,
    maxAge: opts.maxAge,
  });
  if (opts.chunks && opts.chunks > 1) {
    const size = Math.ceil(value.length / opts.chunks);
    const parts: string[] = [];
    for (let i = 0; i < opts.chunks; i++) {
      parts.push(`${cookieName}.${i}=${value.slice(i * size, (i + 1) * size)}`);
    }
    return parts.join("; ");
  }
  return `${cookieName}=${value}`;
}
import {
  canonicalRateLimitMailbox,
  resetSignupBurstsForTest,
  signupNetwork,
  signupBurst,
} from "./signup-admission";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
  waitForInFlightRequests,
} from "./shutdown";
import { resetRateLimitsForTest } from "./rate-limit";

beforeEach(() => {
  resetSignupBurstsForTest();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetSignupBurstsForTest();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
it("classifies the public name-field configuration as a bounded signup read", () => {
  expect(signupLane("program.nameFieldPolicy")).toBe("read");
  expect(signupLane("program.nameFieldsForProfile")).toBeNull();
});
it("forwards a framework-proxied POST with its body, credentials and abort signal", async () => {
  const controller = new AbortController();
  const original = new Request("http://localhost/api/trpc/program.setCaptcha", {
    method: "POST",
    headers: { cookie: "session=test", "content-type": "application/json" },
    body: '{"enabled":true}',
    signal: controller.signal,
  });
  const proxied = new Proxy(original, {
    get: (target, key) => Reflect.get(target, key, target) as unknown,
  });
  const response = await signupIngress(proxied, async (request) => {
    expect(request.method).toBe("POST");
    expect(request.headers.get("cookie")).toBe("session=test");
    expect(await request.json()).toEqual({ enabled: true });
    controller.abort();
    expect(request.signal.aborted).toBe(true);
    return new Response("ok");
  });
  expect(response.status).toBe(200);
});
it("trusts only the explicitly enabled overwritten proxy header and normalizes networks", () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "false");
  expect(signupNetwork(new Headers({ "x-signup-client-ip": "1.2.3.4" }))).toBe(
    "unknown",
  );
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  expect(
    signupNetwork(
      new Headers({ "x-forwarded-for": "1.2.3.4", "x-real-ip": "2.3.4.5" }),
    ),
  ).toBe("unknown");
  for (const value of ["garbage", "1.2.3.4, 5.6.7.8", "fe80::1%eth0", ""])
    expect(signupNetwork(new Headers({ "x-signup-client-ip": value }))).toBe(
      "unknown",
    );
  expect(
    signupNetwork(new Headers({ "x-signup-client-ip": "::ffff:192.0.2.1" })),
  ).toBe("192.0.2.1");
  expect(
    signupNetwork(new Headers({ "x-signup-client-ip": "2001:0db8:0:0:12::1" })),
  ).toBe("2001:db8:0:0::/64");
});
it("classifies the legacy alias and reserves completion separately", () => {
  expect(signupLane("tutee.requestSignup")).toBe("mail");
  expect(signupLane("tutee.inspectSurvey")).toBe("complete");
  expect(signupLane("viewer.complete")).toBe("complete");
  expect(signupLane("crew.submitApplication")).toBe("mail");
  expect(signupLane("crew.requestStatus")).toBe("mail");
  expect(signupLane("crew.verifyApplication")).toBe("complete");
  expect(signupLane("crew.applicationStatus")).toBe("read");
  expect(signupLane("account.resetPassword")).toBeNull();
});
it.each([
  "crew.submitApplication",
  "crew.requestStatus",
  "crew.verifyApplication",
  "crew.applicationStatus",
])(
  "bounds %s request bodies before auth and durable business work",
  async (path) => {
    const handle = vi.fn(async () => new Response("ok"));
    const response = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        body: "x".repeat(32_769),
      }),
      handle,
    );
    expect(response.status).toBe(413);
    expect(handle).not.toHaveBeenCalled();
  },
);
it("rejects oversized declared and chunked bodies and batches before the handler", async () => {
  const handle = vi.fn(async () => new Response("ok"));
  const request = (path: string, body: string) =>
    new Request(`http://localhost/api/trpc/${path}`, { method: "POST", body });
  expect(
    (
      await signupIngress(
        request("tutee.submitSurvey", "x".repeat(32_769)),
        handle,
      )
    ).status,
  ).toBe(413);
  expect(
    (
      await signupIngress(
        request(Array(21).fill("tutee.signupOptions").join(","), "{}"),
        handle,
      )
    ).status,
  ).toBe(413);
  expect(handle).not.toHaveBeenCalled();
  expect(
    (await signupIngress(request("tutee.submitSurvey", "{malformed"), handle))
      .status,
  ).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});
it("counts individual batched operations and leaves another lane usable", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const handle = vi.fn(async () => new Response("ok"));
  const headers = { "x-signup-client-ip": "192.0.2.22" };
  for (let i = 0; i < 12; i++)
    expect(
      (
        await signupIngress(
          new Request(
            `http://localhost/api/trpc/${Array(20).fill("viewer.start").join(",")}`,
            { headers },
          ),
          handle,
        )
      ).status,
    ).toBe(200);
  const blocked = await signupIngress(
    new Request("http://localhost/api/trpc/viewer.start", { headers }),
    handle,
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBeTruthy();
  expect(
    (
      await signupIngress(
        new Request("http://localhost/api/trpc/viewer.complete", { headers }),
        handle,
      )
    ).status,
  ).toBe(200);
});
it("bounds rotating identities before durable work", () => {
  const now = Date.now() + 120_000;
  let accepted = 0;
  for (let i = 0; i < 1000; i++) {
    try {
      signupBurst("read", `rotating-${i}`, now);
      accepted++;
    } catch {
      /* expected admission rejection */
    }
  }
  expect(accepted).toBe(600);
});

it("classifies all public signup, invitation, registration, application, and history setup routes", () => {
  for (const path of [
    "accountInvitation.email",
    "accountInvitation.sendVerification",
    "accountInvitation.fromSurvey",
    "registration.sendEmailCode",
    "application.submit",
    "tuteeHistory.startAccount",
  ]) {
    expect(signupLane(path)).toBe("mail");
  }
  for (const path of [
    "accountInvitation.enter",
    "accountInvitation.verify",
    "accountInvitation.verifySurvey",
    "accountInvitation.complete",
    "registration.check",
    "registration.verifyEmail",
    "registration.complete",
    "tuteeHistory.verifyAccount",
    "tuteeHistory.completeAccount",
  ]) {
    expect(signupLane(path)).toBe("complete");
  }
  for (const path of [
    "tutee.signupBootstrap",
    "accountInvitation.inspect",
    "application.options",
    "application.policy",
    "studentWorkflow.policyStatus",
    "i18n.languages",
  ]) {
    expect(signupLane(path)).toBe("read");
  }
});

it("checks per-network limits before global so one blocked IP cannot exhaust global burst budget", () => {
  const now = Date.now();
  let ipAAccepted = 0;
  for (let i = 0; i < 700; i++) {
    try {
      signupBurst("mail", "192.0.2.10", now);
      ipAAccepted++;
    } catch {
      /* expected per-network throttle */
    }
  }
  expect(ipAAccepted).toBe(240);

  let ipBAccepted = 0;
  for (let i = 0; i < 240; i++) {
    signupBurst("mail", "192.0.2.11", now);
    ipBAccepted++;
  }
  expect(ipBAccepted).toBe(240);
});

it("exempts /api/trpc/health and isolates authenticated requests from public signup concurrency saturation", async () => {
  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });
  const pendingPublic: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingPublic.push(
      signupIngress(
        new Request("http://localhost/api/trpc/tutee.signupOptions"),
        hold,
      ),
    );
  }
  let completedPublic: Response[] = [];
  try {
    expect(releases).toHaveLength(32);

    // 33rd concurrent public request hits the public cap.
    const overflowPublic = await signupIngress(
      new Request("http://localhost/api/trpc/tutee.signupOptions"),
      async () => new Response("ok"),
    );
    expect(overflowPublic.status).toBe(429);
    expect(overflowPublic.headers.get("retry-after")).toBe("5");

    // Health check bypasses concurrency caps entirely.
    const health = await signupIngress(
      new Request("http://localhost/api/trpc/health"),
      async () => new Response("healthy"),
    );
    expect(health.status).toBe(200);

    // Authenticated requests (with verified Auth.js session cookie) use their own pool.
    for (const cookie of [
      await signedSessionCookie("authjs.session-token"),
      `theme=dark; ${await signedSessionCookie("__Secure-authjs.session-token")}`,
    ]) {
      const auth = await signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          headers: { cookie },
        }),
        async () => new Response("auth-ok"),
      );
      expect(auth.status).toBe(200);
    }
  } finally {
    for (const release of releases) release();
    completedPublic = await Promise.all(pendingPublic);
  }
  expect(completedPublic).toHaveLength(32);
  for (const response of completedPublic) {
    expect(response.status).toBe(200);
  }
});

it("routes unauthenticated requests on arbitrary or omitted paths to publicInFlight and 32 KiB body cap", async () => {
  const handle = vi.fn(async () => new Response("ok"));
  // Oversized unauthenticated body against a non-signup path is rejected at 32 KiB.
  const oversized = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      method: "POST",
      body: "x".repeat(32_769),
    }),
    handle,
  );
  expect(oversized.status).toBe(413);
  expect(handle).not.toHaveBeenCalled();

  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });
  const pendingUnauth: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingUnauth.push(
      signupIngress(
        new Request("http://localhost/api/trpc/unknown.unlistedPath"),
        hold,
      ),
    );
  }
  let completedUnauth: Response[] = [];
  try {
    expect(releases).toHaveLength(32);

    // 33rd unauthenticated request to a protected path is throttled by publicInFlight.
    const unauthOverflow = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users"),
      async () => new Response("ok"),
    );
    expect(unauthOverflow.status).toBe(429);
    expect(unauthOverflow.headers.get("retry-after")).toBe("5");

    // Authenticated traffic still has the full authInFlight pool available.
    const auth = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { cookie: await signedSessionCookie("authjs.session-token") },
      }),
      async () => new Response("auth-ok"),
    );
    expect(auth.status).toBe(200);
  } finally {
    for (const release of releases) release();
    completedUnauth = await Promise.all(pendingUnauth);
  }
  expect(completedUnauth).toHaveLength(32);
  for (const response of completedUnauth) {
    expect(response.status).toBe(200);
  }
});

it("recognizes verified chunked Auth.js session cookies for authInFlight isolation and procedure-scoped body caps", async () => {
  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });
  const pendingPublic: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingPublic.push(
      signupIngress(
        new Request("http://localhost/api/trpc/i18n.languages"),
        hold,
      ),
    );
  }
  try {
    expect(releases).toHaveLength(32);
    const chunkedCookies = [
      await signedSessionCookie("authjs.session-token", { chunks: 2 }),
      `NEXT_LOCALE=en; ${await signedSessionCookie("__Secure-authjs.session-token", { chunks: 2 })}`,
    ];
    for (const cookie of chunkedCookies) {
      // Scoped recordTransfer procedure accepts >32 KiB bodies under a verified chunked session.
      const transferRes = await signupIngress(
        new Request("http://localhost/api/trpc/recordTransfer.import", {
          method: "POST",
          headers: { cookie },
          body: "x".repeat(40_000),
        }),
        async () => new Response("chunked-auth-ok"),
      );
      expect(transferRes.status).toBe(200);

      // Ordinary authenticated procedure stays capped at 32 KiB even with a valid session.
      const ordinaryRes = await signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          method: "POST",
          headers: { cookie },
          body: "x".repeat(40_000),
        }),
        async () => new Response("should-not-run"),
      );
      expect(ordinaryRes.status).toBe(413);
    }
  } finally {
    for (const release of releases) release();
    await Promise.all(pendingPublic);
  }
});

it("tracks non-health requests in the shutdown drain barrier while skipping /api/trpc/health", async () => {
  let releaseHandler: (() => void) | undefined;
  const pending = signupIngress(
    new Request("http://localhost/api/trpc/tutee.signupOptions"),
    () =>
      new Promise<Response>((resolve) => {
        releaseHandler = () => resolve(new Response("ok"));
      }),
  );

  let drainPromise: ReturnType<typeof waitForInFlightRequests> | undefined;
  try {
    await vi.waitFor(() => {
      expect(releaseHandler).toBeTypeOf("function");
    });
    expect(getInFlightRequestCount()).toBe(1);

    let healthObservedCount = -1;
    const healthRes = await signupIngress(
      new Request("http://localhost/api/trpc/health"),
      async () => {
        healthObservedCount = getInFlightRequestCount();
        return new Response("healthy");
      },
    );
    expect(healthRes.status).toBe(200);
    expect(healthObservedCount).toBe(1);

    drainPromise = waitForInFlightRequests(5_000);
    releaseHandler?.();
    releaseHandler = undefined;
    const [res, drain] = await Promise.all([pending, drainPromise]);
    expect(res.status).toBe(200);
    expect(drain).toEqual({ drained: true, remaining: 0 });
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    releaseHandler?.();
    await Promise.allSettled([pending, ...(drainPromise ? [drainPromise] : [])]);
  }
});

it("fails closed with 400 when a client request body stream aborts mid-read and releases concurrency slots", async () => {
  const handle = vi.fn(async () => new Response("ok"));
  const abortingStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
      controller.error(new DOMException("Client disconnected", "AbortError"));
    },
  });
  const req = new Request("http://localhost/api/trpc/tutee.submitSurvey", {
    method: "POST",
    body: abortingStream,
    // Required by Node/Undici when passing a ReadableStream body.
    duplex: "half",
  } as RequestInit);

  const res = await signupIngress(req, handle);
  expect(res.status).toBe(400);
  expect(handle).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);
  const body = (await res.json()) as {
    error?: { json?: { message?: string; data?: { httpStatus?: number } } };
  };
  expect(body.error?.json?.message).toBe("Invalid request body");
  expect(body.error?.json?.data?.httpStatus).toBe(400);

  // Subsequent public request succeeds (slot was properly released).
  const next = await signupIngress(
    new Request("http://localhost/api/trpc/tutee.signupOptions"),
    handle,
  );
  expect(next.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});

it("returns 408 after the 5s body-read timeout, cancels stalled streams, and leaves zero lingering timers", async () => {
  vi.useFakeTimers();
  const handle = vi.fn(async () => new Response("ok"));
  const cancel = vi
    .fn()
    .mockRejectedValue(new Error("cancel rejected after timeout"));
  const stalledStream = new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never enqueues or closes (slowloris body).
    },
    cancel,
  });
  const req = new Request("http://localhost/api/trpc/tutee.submitSurvey", {
    method: "POST",
    body: stalledStream,
    duplex: "half",
  } as RequestInit);

  const pending = signupIngress(req, handle);
  await vi.advanceTimersByTimeAsync(DEFAULT_BODY_READ_TIMEOUT_MS - 1);
  expect(cancel).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(1);

  await vi.advanceTimersByTimeAsync(1);
  const res = await pending;
  await Promise.resolve();

  expect(res.status).toBe(408);
  expect(handle).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(getInFlightRequestCount()).toBe(0);
  const body = (await res.json()) as {
    error?: { json?: { message?: string; data?: { httpStatus?: number } } };
  };
  expect(body.error?.json?.message).toBe("Request timed out");
  expect(body.error?.json?.data?.httpStatus).toBe(408);

  // Subsequent public request succeeds (concurrency slot was released).
  const next = await signupIngress(
    new Request("http://localhost/api/trpc/tutee.signupOptions"),
    handle,
  );
  expect(next.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});

it("returns 413 on streamed oversize even when reader.cancel() rejects, with zero lingering timers", async () => {
  vi.useFakeTimers();
  const handle = vi.fn(async () => new Response("ok"));
  const cancel = vi
    .fn()
    .mockRejectedValue(new Error("cancel rejected after client disconnect"));
  const oversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32_769));
    },
    cancel,
  });
  const req = new Request("http://localhost/api/trpc/tutee.submitSurvey", {
    method: "POST",
    headers: { "content-length": "1" },
    body: oversizedStream,
    duplex: "half",
  } as RequestInit);

  const res = await signupIngress(req, handle);
  await Promise.resolve();

  expect(res.status).toBe(413);
  expect(handle).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(getInFlightRequestCount()).toBe(0);
  const body = (await res.json()) as {
    error?: { json?: { message?: string; data?: { httpStatus?: number } } };
  };
  expect(body.error?.json?.message).toBe("Request too large");
  expect(body.error?.json?.data?.httpStatus).toBe(413);

  // Subsequent public request succeeds (concurrency slot was released).
  const next = await signupIngress(
    new Request("http://localhost/api/trpc/tutee.signupOptions"),
    handle,
  );
  expect(next.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});

it("restricts /api/trpc/health exemption to bodyless GET and subjects POST /api/trpc/health to publicInFlight, body bounds, and shutdown tracking", async () => {
  const handle = vi.fn(async () => new Response("ok"));

  // Oversized POST /api/trpc/health is rejected with 413 before the handler runs.
  const oversizedHealthPost = await signupIngress(
    new Request("http://localhost/api/trpc/health", {
      method: "POST",
      body: "x".repeat(32_769),
    }),
    handle,
  );
  expect(oversizedHealthPost.status).toBe(413);
  expect(handle).not.toHaveBeenCalled();
  expect(getInFlightRequestCount()).toBe(0);

  // POST /api/trpc/health is tracked by withInFlightRequest while GET /api/trpc/health is not.
  let releasePost: (() => void) | undefined;
  const pendingPost = signupIngress(
    new Request("http://localhost/api/trpc/health", {
      method: "POST",
      body: "{}",
    }),
    () =>
      new Promise<Response>((resolve) => {
        releasePost = () => resolve(new Response("post-ok"));
      }),
  );
  try {
    await vi.waitFor(() => expect(releasePost).toBeTypeOf("function"));
    expect(getInFlightRequestCount()).toBe(1);

    let getHealthObserved = -1;
    const getHealth = await signupIngress(
      new Request("http://localhost/api/trpc/health"),
      async () => {
        getHealthObserved = getInFlightRequestCount();
        return new Response("healthy");
      },
    );
    expect(getHealth.status).toBe(200);
    expect(getHealthObserved).toBe(1);

    releasePost?.();
    releasePost = undefined;
    expect((await pendingPost).status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    releasePost?.();
    await Promise.allSettled([pendingPost]);
  }

  // Saturating publicInFlight throttles POST /api/trpc/health (429) while GET /api/trpc/health stays exempt (200).
  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });
  const pendingPublic: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingPublic.push(
      signupIngress(
        new Request("http://localhost/api/trpc/tutee.signupOptions"),
        hold,
      ),
    );
  }
  try {
    expect(releases).toHaveLength(32);

    const throttledHealthPost = await signupIngress(
      new Request("http://localhost/api/trpc/health", {
        method: "POST",
        body: "{}",
      }),
      handle,
    );
    expect(throttledHealthPost.status).toBe(429);
    expect(throttledHealthPost.headers.get("retry-after")).toBe("5");
    expect(handle).not.toHaveBeenCalled();

    const exemptHealthGet = await signupIngress(
      new Request("http://localhost/api/trpc/health"),
      async () => new Response("healthy"),
    );
    expect(exemptHealthGet.status).toBe(200);
  } finally {
    for (const release of releases) release();
    await Promise.all(pendingPublic);
  }
  expect(getInFlightRequestCount()).toBe(0);
});

it("does not bypass publicInFlight, authInFlight, or shutdown tracking for GET /api/trpc/health carrying content-length or transfer-encoding headers", async () => {
  const handle = vi.fn(async () => new Response("ok"));
  const bodyBearingHeaders: HeadersInit[] = [
    { "content-length": "12" },
    { "transfer-encoding": "chunked" },
  ];

  // Unauthenticated GET /api/trpc/health with body-bearing headers is throttled when publicInFlight is saturated.
  const publicReleases: Array<() => void> = [];
  const holdPublic = () =>
    new Promise<Response>((resolve) => {
      publicReleases.push(() => resolve(new Response("ok")));
    });
  const pendingPublic: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingPublic.push(
      signupIngress(
        new Request("http://localhost/api/trpc/tutee.signupOptions"),
        holdPublic,
      ),
    );
  }
  try {
    expect(publicReleases).toHaveLength(32);

    for (const headers of bodyBearingHeaders) {
      const throttled = await signupIngress(
        new Request("http://localhost/api/trpc/health", { headers }),
        handle,
      );
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("retry-after")).toBe("5");
    }
    expect(handle).not.toHaveBeenCalled();

    // Bodyless GET /api/trpc/health (including content-length: 0) still bypasses publicInFlight.
    const exempt = await signupIngress(
      new Request("http://localhost/api/trpc/health", {
        headers: { "content-length": "0" },
      }),
      async () => new Response("healthy"),
    );
    expect(exempt.status).toBe(200);
  } finally {
    for (const release of publicReleases) release();
    await Promise.allSettled(pendingPublic);
  }
  expect(getInFlightRequestCount()).toBe(0);

  // Cookie-bearing GET /api/trpc/health with body-bearing headers is throttled when authInFlight is saturated.
  const staffCookie = await signedSessionCookie("authjs.session-token");
  const secureStaffCookie = await signedSessionCookie(
    "__Secure-authjs.session-token",
  );
  const authReleases: Array<() => void> = [];
  const holdAuth = () =>
    new Promise<Response>((resolve) => {
      authReleases.push(() => resolve(new Response("ok")));
    });
  const pendingAuth: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    const userCookie = await signedSessionCookie("authjs.session-token", {
      sub: `staff-user-${Math.floor(i / MAX_AUTH_IN_FLIGHT_PER_USER)}`,
    });
    pendingAuth.push(
      signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          headers: { cookie: userCookie },
        }),
        holdAuth,
      ),
    );
  }
  try {
    await vi.waitFor(() => expect(authReleases).toHaveLength(32));

    const authBodyBearingHeaders: HeadersInit[] = [
      {
        cookie: staffCookie,
        "content-length": "12",
      },
      {
        cookie: secureStaffCookie,
        "transfer-encoding": "chunked",
      },
    ];
    for (const headers of authBodyBearingHeaders) {
      const throttled = await signupIngress(
        new Request("http://localhost/api/trpc/health", { headers }),
        handle,
      );
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("retry-after")).toBe("5");
    }
    expect(handle).not.toHaveBeenCalled();

    // Bodyless cookie-bearing GET /api/trpc/health still bypasses authInFlight.
    const exemptAuthHealth = await signupIngress(
      new Request("http://localhost/api/trpc/health", {
        headers: { cookie: staffCookie },
      }),
      async () => new Response("healthy"),
    );
    expect(exemptAuthHealth.status).toBe(200);
  } finally {
    for (const release of authReleases) release();
    await Promise.allSettled(pendingAuth);
  }
  expect(getInFlightRequestCount()).toBe(0);

  // When capacity is available, body-bearing GET /api/trpc/health is tracked by withInFlightRequest.
  for (const headers of bodyBearingHeaders) {
    let observedInFlight = -1;
    const res = await signupIngress(
      new Request("http://localhost/api/trpc/health", { headers }),
      async () => {
        observedInFlight = getInFlightRequestCount();
        return new Response("tracked");
      },
    );
    expect(res.status).toBe(200);
    expect(observedInFlight).toBe(1);
    expect(getInFlightRequestCount()).toBe(0);
  }
});

it("rate-limits unauthenticated non-signup tRPC bursts without affecting signed-in cookie traffic", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const handle = vi.fn(async () => new Response("ok"));
  for (let i = 0; i < 240; i++) {
    const res = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { "x-signup-client-ip": "192.0.2.120" },
      }),
      handle,
    );
    expect(res.status).toBe(200);
  }
  handle.mockClear();
  const blocked = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: { "x-signup-client-ip": "192.0.2.120" },
    }),
    handle,
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBeTruthy();
  expect(handle).not.toHaveBeenCalled();

  // Signed-in request from the same school IP bypasses unauthenticated tRPC throttling.
  const signedIn = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: {
        "x-signup-client-ip": "192.0.2.120",
        cookie: await signedSessionCookie("authjs.session-token"),
      },
    }),
    handle,
  );
  expect(signedIn.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});

it("rejects forged, expired, wrong-secret, salt-mismatched, and missing-sub cookies before buffering >32 KiB", async () => {
  const wrongSecret = await signedSessionCookie("authjs.session-token", {
    secret: "different-secret-value-not-configured",
  });
  const expired = await signedSessionCookie("authjs.session-token", {
    maxAge: -60,
  });
  const missingSub = await signedSessionCookie("authjs.session-token", {
    sub: null,
  });
  const rawStandard = await signedSessionCookie("authjs.session-token");
  const saltMismatched = rawStandard.replace(
    "authjs.session-token=",
    "__Secure-authjs.session-token=",
  );
  const forgedCookies = [
    "authjs.session-token=anything",
    "__Secure-authjs.session-token=dummy",
    "authjs.session-token=aaa.bbb.ccc.ddd.eee",
    "authjs.session-token.0=aaa.bbb; authjs.session-token.1=.ccc.ddd.eee",
    wrongSecret,
    expired,
    missingSub,
    saltMismatched,
  ];

  for (const cookie of forgedCookies) {
    expect(await hasVerifiedSessionCookie(cookie)).toBe(false);
    for (const path of [
      "admin.users",
      "home.setLayout",
      "admin.importCourseGroups",
      "recordTransfer.import",
      "recordTransfer.preview",
    ]) {
      const handle = vi.fn(async () => new Response("ok"));
      const res = await signupIngress(
        new Request(`http://localhost/api/trpc/${path}`, {
          method: "POST",
          headers: { cookie },
          body: "x".repeat(32_769),
        }),
        handle,
      );
      expect(res.status).toBe(413);
      expect(handle).not.toHaveBeenCalled();
    }
  }

  // Streamed body with spoofed content-length: 1 and forged cookie still aborts at 32 KiB.
  const handle = vi.fn(async () => new Response("ok"));
  const oversizedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32_769));
      controller.close();
    },
  });
  const streamedRes = await signupIngress(
    new Request("http://localhost/api/trpc/recordTransfer.import", {
      method: "POST",
      headers: {
        cookie: wrongSecret,
        "content-length": "1",
      },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit),
    handle,
  );
  expect(streamedRes.status).toBe(413);
  expect(handle).not.toHaveBeenCalled();
});

it("prevents forged cookies from starving authInFlight or bypassing trpc-unauth rate limits", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const fakeJwe = "authjs.session-token=aaa.bbb.ccc.ddd.eee";
  const validStaff = await signedSessionCookie("authjs.session-token");

  // 32 concurrent forged-cookie requests fill publicInFlight, never authInFlight.
  const forgedReleases: Array<() => void> = [];
  const holdForged = () =>
    new Promise<Response>((resolve) => {
      forgedReleases.push(() => resolve(new Response("ok")));
    });
  const pendingForged: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingForged.push(
      signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          headers: {
            cookie: fakeJwe,
            "x-signup-client-ip": "192.0.2.201",
          },
        }),
        holdForged,
      ),
    );
  }
  try {
    await vi.waitFor(() => expect(forgedReleases).toHaveLength(32));
    expect(getIngressStats().publicInFlight).toBe(32);
    expect(getIngressStats().authInFlight).toBe(0);

    // 33rd forged request is rejected with 429 in the public pool.
    const overflowForged = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: {
          cookie: fakeJwe,
          "x-signup-client-ip": "192.0.2.201",
        },
      }),
      async () => new Response("should-not-run"),
    );
    expect(overflowForged.status).toBe(429);

    // Verified staff session still succeeds immediately in the isolated authInFlight pool.
    const verifiedRes = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: {
          cookie: validStaff,
          "x-signup-client-ip": "192.0.2.201",
        },
      }),
      async () => new Response("staff-ok"),
    );
    expect(verifiedRes.status).toBe(200);
  } finally {
    for (const release of forgedReleases) release();
    await Promise.all(pendingForged);
  }

  // Forged cookies count against trpc-unauth:ip (240/min).
  resetRateLimitsForTest();
  const handle = vi.fn(async () => new Response("ok"));
  for (let i = 0; i < 240; i++) {
    const res = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: {
          cookie: i % 2 === 0 ? "authjs.session-token=dummy" : fakeJwe,
          "x-signup-client-ip": "192.0.2.202",
        },
      }),
      handle,
    );
    expect(res.status).toBe(200);
  }
  handle.mockClear();
  const blockedForged = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: {
        cookie: fakeJwe,
        "x-signup-client-ip": "192.0.2.202",
      },
    }),
    handle,
  );
  expect(blockedForged.status).toBe(429);
  expect(handle).not.toHaveBeenCalled();

  // Verified staff session from the same IP still succeeds.
  const staffAfterFlood = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: {
        cookie: validStaff,
        "x-signup-client-ip": "192.0.2.202",
      },
    }),
    handle,
  );
  expect(staffAfterFlood.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});

it("enforces procedure-scoped body limits for verified sessions and supports secret rotation and fail-closed missing secrets", async () => {
  const validStaff = await signedSessionCookie("authjs.session-token");

  // recordTransfer.{preview,import} get 10 MiB (10,485,760 bytes) at app ingress (Caddy enforces 10MB = 10,000,000 bytes upstream) only as single operations with verified auth.
  expect(RECORD_TRANSFER_MAX_BODY_BYTES).toBe(10 * 1_048_576);
  expect(LARGE_TRANSFER_IN_FLIGHT_MAX).toBe(1);
  for (const path of RECORD_TRANSFER_BODY_PATHS) {
    expect(ingressMaxBodyBytes([path], true)).toBe(RECORD_TRANSFER_MAX_BODY_BYTES);
    expect(ingressMaxBodyBytes([path], false)).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
    const okRes = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: { cookie: validStaff, "content-length": String(10_000_000) },
      }),
      async () => new Response("ok"),
    );
    expect(okRes.status).toBe(200);

    const tooBig = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: {
          cookie: validStaff,
          "content-length": String(RECORD_TRANSFER_MAX_BODY_BYTES + 1),
        },
      }),
      async () => new Response("should-not-run"),
    );
    expect(tooBig.status).toBe(413);
  }

  // Extended CMS/import/policy procedures get 2 MiB with verified auth.
  for (const path of EXTENDED_AUTH_BODY_PATHS) {
    expect(ingressMaxBodyBytes([path], true)).toBe(MEDIUM_TRPC_MAX_BODY_BYTES);
    expect(ingressMaxBodyBytes([path], false)).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
    const okRes = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: { cookie: validStaff },
        body: "x".repeat(65_536),
      }),
      async () => new Response("ok"),
    );
    expect(okRes.status).toBe(200);

    const tooBig = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: {
          cookie: validStaff,
          "content-length": String(MEDIUM_TRPC_MAX_BODY_BYTES + 1),
        },
      }),
      async () => new Response("should-not-run"),
    );
    expect(tooBig.status).toBe(413);
  }

  // Ordinary procedures and mixed batches stay capped at 32 KiB.
  for (const path of [
    "admin.users",
    "account.me",
    "recordTransfer.import,admin.users",
    "recordTransfer.import,tutee.signupOptions",
    "home.setLayout,admin.users",
  ]) {
    const okAtLimit = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: { cookie: validStaff },
        body: "x".repeat(DEFAULT_TRPC_MAX_BODY_BYTES),
      }),
      async () => new Response("ok"),
    );
    expect(okAtLimit.status).toBe(200);

    const overLimit = await signupIngress(
      new Request(`http://localhost/api/trpc/${path}`, {
        method: "POST",
        headers: { cookie: validStaff },
        body: "x".repeat(DEFAULT_TRPC_MAX_BODY_BYTES + 1),
      }),
      async () => new Response("should-not-run"),
    );
    expect(overLimit.status).toBe(413);
  }

  // Rotated AUTH_SECRET_1 tokens are accepted.
  vi.stubEnv("AUTH_SECRET_1", "rotated-secret-value-for-ingress-test");
  const rotatedCookie = await signedSessionCookie("authjs.session-token", {
    secret: "rotated-secret-value-for-ingress-test",
  });
  expect(await hasVerifiedSessionCookie(rotatedCookie)).toBe(true);

  // Missing secrets fail closed.
  vi.stubEnv("AUTH_SECRET", "");
  vi.stubEnv("AUTH_SECRET_1", "");
  vi.stubEnv("NEXTAUTH_SECRET", "");
  expect(await hasVerifiedSessionCookie(validStaff)).toBe(false);
});

it("bounds concurrent recordTransfer large-body operations to LARGE_TRANSFER_IN_FLIGHT_MAX and releases slots in finally", async () => {
  const validStaff = await signedSessionCookie("authjs.session-token");
  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("transfer-ok")));
    });

  const pending: Array<Promise<Response>> = [];
  for (let i = 0; i < LARGE_TRANSFER_IN_FLIGHT_MAX; i++) {
    pending.push(
      signupIngress(
        new Request("http://localhost/api/trpc/recordTransfer.import", {
          method: "POST",
          headers: { cookie: validStaff },
          body: "x".repeat(40_000),
        }),
        hold,
      ),
    );
  }
  try {
    await vi.waitFor(() =>
      expect(releases).toHaveLength(LARGE_TRANSFER_IN_FLIGHT_MAX),
    );

    const overflow = await signupIngress(
      new Request("http://localhost/api/trpc/recordTransfer.preview", {
        method: "POST",
        headers: { cookie: validStaff },
        body: "x".repeat(40_000),
      }),
      async () => new Response("should-not-run"),
    );
    expect(overflow.status).toBe(429);
    expect(overflow.headers.get("retry-after")).toBe("5");

    // Ordinary authenticated requests remain unaffected.
    const ordinary = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { cookie: validStaff },
      }),
      async () => new Response("ok"),
    );
    expect(ordinary.status).toBe(200);
  } finally {
    for (const release of releases) release();
    const settled = await Promise.all(pending);
    for (const res of settled) expect(res.status).toBe(200);
  }

  // Slot is released cleanly after completion.
  const retry = await signupIngress(
    new Request("http://localhost/api/trpc/recordTransfer.preview", {
      method: "POST",
      headers: { cookie: validStaff },
      body: "x".repeat(40_000),
    }),
    async () => new Response("retry-ok"),
  );
  expect(retry.status).toBe(200);
});

it("counts every non-signup operation in unauthenticated mixed batches against trpc-unauth limits", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const handle = vi.fn(async () => new Response("ok"));
  const headers = { "x-signup-client-ip": "192.0.2.210" };
  // 1 signup read op + 19 non-signup ops per batch -> 12 batches = 228 non-signup ops
  const mixedBatch = [
    "tutee.signupOptions",
    ...Array<string>(19).fill("admin.users"),
  ].join(",");
  for (let i = 0; i < 12; i++) {
    const res = await signupIngress(
      new Request(`http://localhost/api/trpc/${mixedBatch}`, { headers }),
      handle,
    );
    expect(res.status).toBe(200);
  }
  // Next batch adds 19 more non-signup ops (228 + 19 > 240) -> rejected with 429.
  handle.mockClear();
  const blocked = await signupIngress(
    new Request(`http://localhost/api/trpc/${mixedBatch}`, { headers }),
    handle,
  );
  expect(blocked.status).toBe(429);
  expect(handle).not.toHaveBeenCalled();
});

it("caps per-user authenticated concurrency at MAX_AUTH_IN_FLIGHT_PER_USER and enforces per-user op rate limits", async () => {
  const userACookie = await signedSessionCookie("authjs.session-token", {
    sub: "user-a",
  });
  const userBCookie = await signedSessionCookie("authjs.session-token", {
    sub: "user-b",
  });
  const releases: Array<() => void> = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });

  const pendingA = Array.from({ length: MAX_AUTH_IN_FLIGHT_PER_USER }, () =>
    signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { cookie: userACookie },
      }),
      hold,
    ),
  );
  try {
    await vi.waitFor(() =>
      expect(releases).toHaveLength(MAX_AUTH_IN_FLIGHT_PER_USER),
    );
    // User A's 7th concurrent request is throttled...
    const overflowA = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { cookie: userACookie },
      }),
      async () => new Response("should-not-run"),
    );
    expect(overflowA.status).toBe(429);
    // ...while User B still has full concurrency headroom.
    const okB = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { cookie: userBCookie },
      }),
      async () => new Response("ok-b"),
    );
    expect(okB.status).toBe(200);
  } finally {
    for (const release of releases) release();
    await Promise.all(pendingA);
  }

  // Per-user op cap counts every op in a batch (600 ops/min).
  resetRateLimitsForTest();
  const batch20 = Array(20).fill("admin.users").join(",");
  const handle = vi.fn(async () => new Response("ok"));
  for (let i = 0; i < TRPC_AUTH_MAX_OPS_PER_USER / 20; i++) {
    const res = await signupIngress(
      new Request(`http://localhost/api/trpc/${batch20}`, {
        headers: { cookie: userACookie },
      }),
      handle,
    );
    expect(res.status).toBe(200);
  }
  handle.mockClear();
  const opBlocked = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: { cookie: userACookie },
    }),
    handle,
  );
  expect(opBlocked.status).toBe(429);
  expect(handle).not.toHaveBeenCalled();

  // User B remains unaffected by User A's op limit.
  const okBAfter = await signupIngress(
    new Request("http://localhost/api/trpc/admin.users", {
      headers: { cookie: userBCookie },
    }),
    handle,
  );
  expect(okBAfter.status).toBe(200);
});

it("canonicalizes Gmail/Googlemail dot-aliases strictly for rate-limit keys while preserving non-Gmail domains", () => {
  expect(canonicalRateLimitMailbox("Alice.Smith@Gmail.COM")).toBe(
    "alicesmith@gmail.com",
  );
  expect(canonicalRateLimitMailbox("a.l.i.c.e.s.m.i.t.h@googlemail.com")).toBe(
    "alicesmith@gmail.com",
  );
  expect(canonicalRateLimitMailbox("alice.smith@school.edu")).toBe(
    "alice.smith@school.edu",
  );
  expect(canonicalRateLimitMailbox("alice.smith@outlook.com")).toBe(
    "alice.smith@outlook.com",
  );
  expect(canonicalRateLimitMailbox("opaque-token-123")).toBe(
    "opaque-token-123",
  );
});

it("rejects expired-authTime cookies and plain session cookies in production HTTPS before granting auth pool or body-cap tiers", async () => {
  const expiredAdminCookie = await signedSessionCookie(
    "__Secure-authjs.session-token",
    {
      role: "ADMIN",
      authTime: Date.now() - 8 * 24 * 60 * 60_000,
    },
  );
  expect(await hasVerifiedSessionCookie(expiredAdminCookie)).toBe(false);

  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "https://school.example.edu");
  const plainProdCookie = await signedSessionCookie("authjs.session-token", {
    role: "ADMIN",
  });
  const secureProdCookie = await signedSessionCookie(
    "__Secure-authjs.session-token",
    { role: "ADMIN" },
  );
  expect(await hasVerifiedSessionCookie(plainProdCookie)).toBe(false);
  expect(await hasVerifiedSessionCookie(secureProdCookie)).toBe(true);
});

it("scopes large-transfer slot and extended body caps by verified JWT role/canTranslate so students cannot starve admin imports", async () => {
  const studentCookie = await signedSessionCookie("authjs.session-token", {
    sub: "student-1",
    role: "STUDENT",
  });
  const translatorCookie = await encode({
    token: {
      sub: "translator-1",
      role: "STUDENT",
      tutorId: null,
      canTranslate: true,
      sessionVersion: 1,
      authTime: Date.now(),
    },
    secret: process.env.AUTH_SECRET ?? "test-secret",
    salt: "authjs.session-token",
  }).then((v) => `authjs.session-token=${v}`);
  const adminCookie = await signedSessionCookie("authjs.session-token", {
    sub: "admin-1",
    role: "ADMIN",
  });

  // Student gets 32 KiB cap (413) on recordTransfer.import and home.setLayout.
  expect(
    ingressMaxBodyBytes(["recordTransfer.import"], {
      userId: "student-1",
      role: "STUDENT",
      canTranslate: false,
    }),
  ).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
  expect(
    ingressMaxBodyBytes(["home.setLayout"], {
      userId: "student-1",
      role: "STUDENT",
      canTranslate: false,
    }),
  ).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);
  // Translator gets 2 MiB on translator paths only, not on admin-only paths.
  expect(
    ingressMaxBodyBytes(["localization.setString"], {
      userId: "translator-1",
      role: "STUDENT",
      canTranslate: true,
    }),
  ).toBe(MEDIUM_TRPC_MAX_BODY_BYTES);
  expect(
    ingressMaxBodyBytes(["home.setLayout"], {
      userId: "translator-1",
      role: "STUDENT",
      canTranslate: true,
    }),
  ).toBe(DEFAULT_TRPC_MAX_BODY_BYTES);

  const oversized = "x".repeat(DEFAULT_TRPC_MAX_BODY_BYTES + 128);
  const studentTransferRes = await signupIngress(
    new Request("http://localhost/api/trpc/recordTransfer.import", {
      method: "POST",
      headers: { cookie: studentCookie, "content-type": "application/json" },
      body: oversized,
    }),
    async () => new Response("should-not-run"),
  );
  expect(studentTransferRes.status).toBe(413);

  const translatorAllowedRes = await signupIngress(
    new Request("http://localhost/api/trpc/localization.setString", {
      method: "POST",
      headers: { cookie: translatorCookie, "content-type": "application/json" },
      body: oversized,
    }),
    async () => new Response("ok"),
  );
  expect(translatorAllowedRes.status).toBe(200);

  // Student hitting recordTransfer.import cannot hold the singleton large-transfer slot
  // and starve a concurrent ADMIN recordTransfer.preview.
  let releaseStudent!: () => void;
  let studentEntered = false;
  const pendingStudent = signupIngress(
    new Request("http://localhost/api/trpc/recordTransfer.import", {
      method: "POST",
      headers: { cookie: studentCookie, "content-type": "application/json" },
      body: "{}",
    }),
    async () => {
      studentEntered = true;
      await new Promise<void>((resolve) => {
        releaseStudent = resolve;
      });
      return new Response("forbidden", { status: 403 });
    },
  );
  try {
    await vi.waitFor(() => expect(studentEntered).toBe(true));
    const adminPreviewRes = await signupIngress(
      new Request("http://localhost/api/trpc/recordTransfer.preview", {
        method: "POST",
        headers: { cookie: adminCookie, "content-type": "application/json" },
        body: "{}",
      }),
      async () => new Response("ok-admin"),
    );
    expect(adminPreviewRes.status).toBe(200);
  } finally {
    releaseStudent();
    await pendingStudent;
  }
});

it("enforces per-user auth concurrency and op limits on mixed batches containing public signupLane procedures", async () => {
  const userCookie = await signedSessionCookie("authjs.session-token", {
    sub: "mixed-batch-user",
    role: "STUDENT",
  });
  const releases: (() => void)[] = [];
  const hold = () =>
    new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response("ok")));
    });

  const pending = Array.from({ length: MAX_AUTH_IN_FLIGHT_PER_USER }, () =>
    signupIngress(
      new Request(
        "http://localhost/api/trpc/i18n.languages,messaging.inboxPage?batch=1",
        { headers: { cookie: userCookie } },
      ),
      hold,
    ),
  );
  try {
    await vi.waitFor(() =>
      expect(releases).toHaveLength(MAX_AUTH_IN_FLIGHT_PER_USER),
    );
    expect(getIngressStats().authInFlight).toBe(MAX_AUTH_IN_FLIGHT_PER_USER);
    expect(getIngressStats().publicInFlight).toBe(0);

    const overflow = await signupIngress(
      new Request(
        "http://localhost/api/trpc/i18n.languages,messaging.inboxPage?batch=1",
        { headers: { cookie: userCookie } },
      ),
      async () => new Response("should-not-run"),
    );
    expect(overflow.status).toBe(429);
  } finally {
    for (const release of releases) release();
    await Promise.all(pending);
  }
});

it("keeps verified signed-in batches containing shared read signup-lane queries in the auth pool and exempt from unauthenticated IP bursts", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const sharedIp = "192.0.2.230";
  const validStaff = await signedSessionCookie("authjs.session-token", {
    sub: "staff-shared-ip",
  });

  // Exhaust unauthenticated IP burst limits (240/min) on the shared campus IP.
  const handle = vi.fn(async () => new Response("ok"));
  for (let i = 0; i < 240; i++) {
    const res = await signupIngress(
      new Request("http://localhost/api/trpc/admin.users", {
        headers: { "x-signup-client-ip": sharedIp },
      }),
      handle,
    );
    expect(res.status).toBe(200);
  }
  expect(
    (
      await signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          headers: { "x-signup-client-ip": sharedIp },
        }),
        handle,
      )
    ).status,
  ).toBe(429);

  // Also saturate publicInFlight completely.
  const publicReleases: Array<() => void> = [];
  const holdPublic = () =>
    new Promise<Response>((resolve) => {
      publicReleases.push(() => resolve(new Response("ok")));
    });
  const pendingPublic: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingPublic.push(
      signupIngress(
        new Request("http://localhost/api/trpc/tutee.signupOptions", {
          headers: { "x-signup-client-ip": "192.0.2.231" },
        }),
        holdPublic,
      ),
    );
  }
  try {
    await vi.waitFor(() => expect(publicReleases).toHaveLength(32));

    // Authenticated staff batch combining shared read signup-lane procedures with admin.* stays in auth pool.
    const staffBatch = await signupIngress(
      new Request(
        "http://localhost/api/trpc/program.profilePolicy,program.nameFieldPolicy,program.features,studentWorkflow.policyStatus,i18n.languages,admin.tutees,account.me?batch=1",
        {
          headers: {
            cookie: validStaff,
            "x-signup-client-ip": sharedIp,
          },
        },
      ),
      async () => new Response("staff-batch-ok"),
    );
    expect(staffBatch.status).toBe(200);

    // Signup mail/complete mutations still enter the public pool even with a verified cookie.
    const signedInSignupMail = await signupIngress(
      new Request("http://localhost/api/trpc/tutee.submitSurvey", {
        method: "POST",
        headers: {
          cookie: validStaff,
          "x-signup-client-ip": sharedIp,
        },
        body: "{}",
      }),
      async () => new Response("should-be-throttled"),
    );
    expect(signedInSignupMail.status).toBe(429);
  } finally {
    for (const release of publicReleases) release();
    await Promise.all(pendingPublic);
  }
});
