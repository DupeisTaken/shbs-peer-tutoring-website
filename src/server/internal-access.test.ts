import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  checkInternalAccess,
  resetInternalAccessForTest,
} from "./internal-access";

beforeEach(() => {
  resetRateLimitsForTest();
  resetInternalAccessForTest();
});

afterEach(() => {
  resetRateLimitsForTest();
  resetInternalAccessForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("checkInternalAccess", () => {
  it("emits a one-time production warning when OPS_METRICS_TOKEN is unset while keeping direct loopback allowed and blocking proxied requests", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("OPS_METRICS_TOKEN", "");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    expect(
      checkInternalAccess(new Request("http://127.0.0.1:3000/api/internal/metrics")),
    ).toBeNull();
    expect(
      checkInternalAccess(new Request("http://127.0.0.1:3000/api/internal/status")),
    ).toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain("ops_metrics_token_unset");

    const proxied = checkInternalAccess(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { "x-forwarded-for": "203.0.113.10" },
      }),
      { format: "json" },
    );
    expect(proxied?.status).toBe(404);
    expect(proxied?.headers.get("cache-control")).toBe("private, no-store");

    // Next.js 16 base-server.js populates x-forwarded-for even on direct loopback requests;
    // keep failing closed (404) when OPS_METRICS_TOKEN is unset in production.
    for (const loopbackIp of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      const loopbackForwarded = checkInternalAccess(
        new Request("http://127.0.0.1:3000/api/internal/status", {
          headers: { "x-forwarded-for": loopbackIp },
        }),
        { format: "json" },
      );
      expect(loopbackForwarded?.status, `loopback x-forwarded-for=${loopbackIp}`).toBe(404);
    }

    // Provisioning OPS_METRICS_TOKEN allows authenticated loopback requests with x-forwarded-for.
    vi.stubEnv("OPS_METRICS_TOKEN", "prod-ops-metrics-token-32-chars-ok");
    expect(
      checkInternalAccess(
        new Request("http://127.0.0.1:3000/api/internal/status", {
          headers: {
            "x-forwarded-for": "127.0.0.1",
            authorization: "Bearer prod-ops-metrics-token-32-chars-ok",
          },
        }),
        { format: "json" },
      ),
    ).toBeNull();
  });

  it("rate-limits excessive requests per IP before verifying tokens", () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    vi.stubEnv("OPS_METRICS_TOKEN", "ops-secret");

    for (let i = 0; i < 120; i++) {
      const res = checkInternalAccess(
        new Request("http://127.0.0.1:3000/api/internal/metrics", {
          headers: {
            "x-signup-client-ip": "192.0.2.99",
            authorization: "Bearer wrong",
          },
        }),
      );
      expect(res?.status).toBe(401);
    }

    const throttled = checkInternalAccess(
      new Request("http://127.0.0.1:3000/api/internal/metrics", {
        headers: {
          "x-signup-client-ip": "192.0.2.99",
          authorization: "Bearer ops-secret",
        },
      }),
      { format: "json" },
    );
    expect(throttled?.status).toBe(429);
    expect(throttled?.headers.get("retry-after")).toBeTruthy();
    expect(throttled?.headers.get("cache-control")).toBe("private, no-store");
  });
});
