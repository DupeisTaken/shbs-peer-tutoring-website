import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_BODY_READ_TIMEOUT_MS } from "./bounded-request-body";
import { signupIngress, signupLane } from "./signup-ingress";
import {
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

    // Authenticated requests (with Auth.js session cookie) use their own pool.
    for (const cookie of [
      "authjs.session-token=test-session",
      "theme=dark; __Secure-authjs.session-token=test-session",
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
        headers: { cookie: "authjs.session-token=staff-session" },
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

it("recognizes chunked Auth.js session cookies for authInFlight isolation and the 32 MiB body cap", async () => {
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
    for (const cookie of [
      "authjs.session-token.0=chunk-zero; authjs.session-token.1=chunk-one",
      "NEXT_LOCALE=en; __Secure-authjs.session-token.0=chunk-zero",
    ]) {
      const response = await signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          method: "POST",
          headers: { cookie },
          body: "x".repeat(40_000),
        }),
        async () => new Response("chunked-auth-ok"),
      );
      expect(response.status).toBe(200);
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
  const authReleases: Array<() => void> = [];
  const holdAuth = () =>
    new Promise<Response>((resolve) => {
      authReleases.push(() => resolve(new Response("ok")));
    });
  const pendingAuth: Array<Promise<Response>> = [];
  for (let i = 0; i < 32; i++) {
    pendingAuth.push(
      signupIngress(
        new Request("http://localhost/api/trpc/admin.users", {
          headers: { cookie: "authjs.session-token=staff-session" },
        }),
        holdAuth,
      ),
    );
  }
  try {
    expect(authReleases).toHaveLength(32);

    const authBodyBearingHeaders: HeadersInit[] = [
      {
        cookie: "authjs.session-token=staff-session",
        "content-length": "12",
      },
      {
        cookie: "__Secure-authjs.session-token=staff-session",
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
        headers: { cookie: "authjs.session-token=staff-session" },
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
        cookie: "authjs.session-token=staff-session",
      },
    }),
    handle,
  );
  expect(signedIn.status).toBe(200);
  expect(handle).toHaveBeenCalledTimes(1);
});
