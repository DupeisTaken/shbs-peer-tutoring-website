import { afterEach, describe, expect, it, vi } from "vitest";

import { env } from "~/env";
import { timingMiddleware } from "./timing";

describe("timingMiddleware dev delay guard", () => {
  const originalEnvDelay = (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY;
  const originalVitest = process.env.VITEST;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY = originalEnvDelay;
    if (originalVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = originalVitest;
    (process.env as { NODE_ENV?: string }).NODE_ENV = originalNodeEnv;
    vi.restoreAllMocks();
  });

  it("does not sleep when SKIP_ENV_VALIDATION leaves TRPC_DEV_DELAY as raw string 'false'", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY = "false";
    delete process.env.VITEST;
    (process.env as { NODE_ENV?: string }).NODE_ENV = "development";

    const result = await timingMiddleware({
      next: async () => ({ ok: true as const, data: "ok" }),
      path: "health",
      type: "query",
      isDev: true,
    });

    expect(result).toEqual({ ok: true, data: "ok" });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it("never injects artificial dev delay under Vitest/test mode even if TRPC_DEV_DELAY is true", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY = true;
    process.env.VITEST = "true";

    const result = await timingMiddleware({
      next: async () => ({ ok: true as const, data: "ok" }),
      path: "health",
      type: "query",
      isDev: true,
    });

    expect(result).toEqual({ ok: true, data: "ok" });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it("never injects artificial dev delay when NODE_ENV=test even with VITEST unset", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY = true;
    delete process.env.VITEST;
    (process.env as { NODE_ENV?: string }).NODE_ENV = "test";

    const result = await timingMiddleware({
      next: async () => ({ ok: true as const, data: "ok" }),
      path: "health",
      type: "query",
      isDev: true,
    });

    expect(result).toEqual({ ok: true, data: "ok" });
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it.each([true, "true"] as const)(
    "preserves opt-in artificial delay in non-test development when TRPC_DEV_DELAY=%s",
    async (flagValue) => {
      const delays: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        cb: (...args: unknown[]) => void,
        ms?: number,
      ) => {
        delays.push(ms ?? 0);
        cb();
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout);
      (env as { TRPC_DEV_DELAY: unknown }).TRPC_DEV_DELAY = flagValue;
      delete process.env.VITEST;
      (process.env as { NODE_ENV?: string }).NODE_ENV = "development";

      const result = await timingMiddleware({
        next: async () => ({ ok: true as const, data: "ok" }),
        path: "health",
        type: "query",
        isDev: true,
      });

      expect(result).toEqual({ ok: true, data: "ok" });
      expect(delays).toHaveLength(1);
      expect(delays[0]).toBeGreaterThanOrEqual(100);
      expect(delays[0]).toBeLessThan(500);
    },
  );
});
