import { TRPCError } from "@trpc/server";
import { env } from "~/env";
import { databaseScope } from "~/server/db-scope";
import { logWarn } from "~/server/observability/logger";
import { recordTrpcRequest } from "~/server/observability/metrics";
import {
  isSerializationOrSnapshotConflict,
  serializationConflictError,
} from "~/server/transactions";

export type TimingMiddlewareResult =
  { ok: true; data: unknown } | { ok: false; error: TRPCError };

/**
 * Middleware that times procedure execution. The measurement starts *after* the optional
 * artificial dev delay, so the logged number is the procedure's real handler cost (DB +
 * compute) — what you'd see in production — not network/waterfall simulation.
 *
 * The artificial delay (the T3 starter's waterfall-detector) is opt-in via `TRPC_DEV_DELAY=true`;
 * it's off by default so local dev isn't slowed by 100–500ms on every call.
 */
export async function timingMiddleware<TResult extends TimingMiddlewareResult>({
  next,
  path,
  type,
  isDev,
}: {
  next: () => Promise<TResult>;
  path: string;
  type: "query" | "mutation" | "subscription";
  isDev: boolean;
}): Promise<TResult> {
  const devDelayEnabled =
    env.TRPC_DEV_DELAY === true || (env.TRPC_DEV_DELAY as unknown) === "true";
  if (
    isDev &&
    !process.env.VITEST &&
    process.env.NODE_ENV !== "test" &&
    devDelayEnabled
  ) {
    const waitMs = Math.floor(Math.random() * 400) + 100;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const start = Date.now();
  let result: TResult;
  try {
    result = await next();
  } catch (error) {
    const errMs = Date.now() - start;
    if (path !== "health") {
      recordTrpcRequest(path, type, false, errMs / 1000);
    }
    if (
      !isDev &&
      process.env.NODE_ENV !== "test" &&
      !process.env.VITEST &&
      errMs >= 1_000
    ) {
      logWarn("trpc", "slow_procedure", {
        path,
        type,
        ok: false,
        durationMs: errMs,
      });
    }
    if (
      !databaseScope.getStore() &&
      !(error instanceof TRPCError) &&
      isSerializationOrSnapshotConflict(error)
    ) {
      throw serializationConflictError(error);
    }
    throw error;
  }
  const ms = Date.now() - start;

  if (
    !result.ok &&
    !databaseScope.getStore() &&
    result.error.code === "INTERNAL_SERVER_ERROR" &&
    isSerializationOrSnapshotConflict(result.error.cause)
  ) {
    result = {
      ...result,
      error: serializationConflictError(result.error.cause),
    };
  }

  if (path !== "health") {
    recordTrpcRequest(path, type, result.ok, ms / 1000);
  }

  if (isDev) {
    console.log(
      `[trpc] ${type.padEnd(8)} ${path} ${result.ok ? "ok " : "ERR"} ${ms}ms`,
    );
  } else if (
    process.env.NODE_ENV !== "test" &&
    !process.env.VITEST &&
    ms >= 1_000
  ) {
    logWarn("trpc", "slow_procedure", {
      path,
      type,
      ok: result.ok,
      durationMs: ms,
    });
  }

  return result;
}
