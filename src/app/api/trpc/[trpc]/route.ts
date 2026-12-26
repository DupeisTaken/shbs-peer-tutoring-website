import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { isHealthProbeRequest } from "~/server/health-probe";
import { signupIngress } from "~/server/signup-ingress";
import {
  ShutdownAdmissionClosedError,
  trackInFlightRequest,
  withInFlightRequest,
} from "~/server/shutdown";
import { isStudentAbortReceiptPost } from "~/lib/student-abort-receipt-transport";

import { env } from "~/env";
import { appRouter } from "~/server/api/root";
import { createTRPCContext } from "~/server/api/trpc";
import { db } from "~/server/db";
import { safeErrorMeta } from "~/server/transactions";

/**
 * This wraps the `createTRPCContext` helper and provides the required context for the tRPC API when
 * handling a HTTP request (e.g. when you make requests from Client Components).
 */
const createContext = async (req: Request) => {
  // Bodyless GET /api/trpc/health readiness probes never need a session; skipping
  // auth() prevents cookie-bearing probes from running uncoalesced, unbounded DB
  // session lookups ahead of probeHealth().
  if (isHealthProbeRequest(req)) {
    return {
      db,
      session: null,
      headers: req.headers,
    };
  }
  return createTRPCContext({
    headers: req.headers,
  });
};

function isStreamingTrpcRequest(req: Request): boolean {
  const trpcAccept = req.headers.get("trpc-accept");
  if (trpcAccept !== null) {
    return trpcAccept === "application/jsonl";
  }
  const accept = req.headers.get("accept");
  if (!accept) return false;
  return accept
    .split(",")
    .some((token) => token.trim() === "application/jsonl");
}

/**
 * For `httpBatchStreamLink` (`application/jsonl`) requests, `fetchRequestHandler`
 * returns the streaming `Response` immediately while procedures are still running.
 * Retaining an independent drain reference per invoked procedure keeps graceful
 * shutdown waiting until every admitted streaming mutation/query settles.
 */
function wrapRouterForStreamingDrain<TRouter extends typeof appRouter>(
  router: TRouter,
): TRouter {
  const wrappedProcedures = new Proxy(router._def.procedures, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return new Proxy(value as (...args: unknown[]) => unknown, {
        apply(fn, thisArg, argArray) {
          const release = trackInFlightRequest();
          let handoffToPromise = false;
          try {
            const result = Reflect.apply(fn, thisArg, argArray);
            if (
              result !== null &&
              (typeof result === "object" || typeof result === "function") &&
              "then" in result &&
              typeof (result as PromiseLike<unknown>).then === "function"
            ) {
              handoffToPromise = true;
              return Promise.resolve(result).finally(() => {
                release();
              });
            }
            return result;
          } finally {
            if (!handoffToPromise) {
              release();
            }
          }
        },
      });
    },
  });
  const wrappedDef = new Proxy(router._def, {
    get(target, prop, receiver): unknown {
      if (prop === "procedures") return wrappedProcedures;
      const value: unknown = Reflect.get(target, prop, receiver);
      return value;
    },
  });
  return new Proxy(router, {
    get(target, prop, receiver): unknown {
      if (prop === "_def") return wrappedDef;
      const value: unknown = Reflect.get(target, prop, receiver);
      return value;
    },
  });
}

const handler = (incoming: Request) => {
  const healthProbe = isHealthProbeRequest(incoming);
  const run = () =>
    signupIngress(incoming, (req) =>
      fetchRequestHandler({
        endpoint: "/api/trpc",
        req,
        allowMethodOverride: isStudentAbortReceiptPost(req),
        router:
          !healthProbe && isStreamingTrpcRequest(req)
            ? wrapRouterForStreamingDrain(appRouter)
            : appRouter,
        createContext: () => createContext(req),
        responseMeta: () => ({
          headers: {
            "Cache-Control": "private, no-store",
            Vary: "Cookie",
          },
        }),
        onError: ({ path, error }) => {
          if (env.NODE_ENV === "development") {
            console.error(
              `❌ tRPC failed on ${path ?? "<no-path>"}: ${error.message}`,
            );
            return;
          }
          if (error.code === "INTERNAL_SERVER_ERROR") {
            console.error("[trpc] internal error", {
              path: path ?? "<no-path>",
              code: error.code,
              ...safeErrorMeta(error.cause ?? error),
            });
          }
        },
      }),
    );

  // Readiness probes must bypass the shutdown drain barrier so they return 503 immediately.
  if (isHealthProbeRequest(incoming)) return run();
  return withInFlightRequest(run).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return Response.json(
        { error: "Service shutting down" },
        {
          status: 503,
          headers: { "Cache-Control": "private, no-store" },
        },
      );
    }
    throw error;
  });
};

export { handler as GET, handler as POST };
