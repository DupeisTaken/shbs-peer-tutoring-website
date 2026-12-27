import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { emailOrigin } from "~/server/email/urls";
import { isHealthProbeRequest } from "~/server/health-probe";
import {
  DEFAULT_TRPC_MAX_BODY_BYTES,
  signupIngress,
} from "~/server/signup-ingress";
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

const PERIMETER_REJECT_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie",
  "X-Content-Type-Options": "nosniff",
} as const;

function rejectPerimeter(
  req: Request,
  status: 400 | 403 | 415 | 503,
  message: string,
): Response {
  const code =
    status === 403
      ? "FORBIDDEN"
      : status === 400 || status === 415
        ? "BAD_REQUEST"
        : "INTERNAL_SERVER_ERROR";
  const payload = {
    error: {
      json: {
        message,
        code: status === 403 ? -32003 : -32600,
        data: { code, httpStatus: status },
      },
    },
  };
  let isBatch = false;
  try {
    isBatch =
      new URL(req.url).searchParams.get("batch") === "1" &&
      req.headers.get("trpc-accept") !== "application/jsonl" &&
      req.headers.get("accept") !== "application/jsonl";
  } catch {
    isBatch = false;
  }
  return Response.json(isBatch ? [payload] : payload, {
    status,
    headers: PERIMETER_REJECT_HEADERS,
  });
}

/**
 * Enforce browser same-origin and JSON media-type perimeter ahead of `signupIngress`:
 * - POST: reject any present `Sec-Fetch-Site !== "same-origin"` (403); require `Origin`
 *   matching `emailOrigin()` (or `new URL(req.url).origin` in non-prod when `AUTH_URL`
 *   is unset) (403); require `Content-Type` media type `application/json` (415).
 * - GET: reject `Sec-Fetch-Site` of `"cross-site"` or `"same-site"` (403), allowing
 *   absent `Sec-Fetch-Site` for health probes and server/test callers.
 */
function checkTrpcPerimeter(req: Request): Response | null {
  const method = req.method.toUpperCase();
  const rawFetchSite = req.headers.get("sec-fetch-site");
  const fetchSite = rawFetchSite?.trim().toLowerCase() ?? null;

  if (method === "GET" || method === "HEAD") {
    if (fetchSite === "cross-site" || fetchSite === "same-site") {
      return rejectPerimeter(req, 403, "Forbidden");
    }
    return null;
  }

  if (method === "POST") {
    if (rawFetchSite !== null && fetchSite !== "same-origin") {
      return rejectPerimeter(req, 403, "Forbidden");
    }
    const originHeader = req.headers.get("origin")?.trim();
    if (!originHeader) {
      return rejectPerimeter(req, 403, "Forbidden");
    }
    const isProduction = process.env.NODE_ENV === "production";
    const hasConfiguredAuthUrl = Boolean(process.env.AUTH_URL?.trim());
    const allowedOrigins = new Set<string>();
    try {
      allowedOrigins.add(emailOrigin());
    } catch {
      if (isProduction) {
        return rejectPerimeter(req, 503, "Service unavailable");
      }
    }
    if (!isProduction && !hasConfiguredAuthUrl) {
      try {
        allowedOrigins.add(new URL(req.url).origin);
      } catch {
        // Ignore malformed URL; fail closed below.
      }
    }
    if (!allowedOrigins.has(originHeader)) {
      return rejectPerimeter(req, 403, "Forbidden");
    }
    const contentType = req.headers.get("content-type");
    const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return rejectPerimeter(req, 415, "Unsupported Media Type");
    }
  }

  return null;
}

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
  const perimeterError = checkTrpcPerimeter(incoming);
  if (perimeterError) return Promise.resolve(perimeterError);

  const healthProbe = isHealthProbeRequest(incoming);
  const run = () =>
    signupIngress(incoming, async (req) => {
      let validatedReq = req;
      if (req.method.toUpperCase() === "POST" && req.body) {
        const rawBytes = new Uint8Array(await req.arrayBuffer());
        // Pre-validate standard-size JSON POST bodies so malformed JSON cannot
        // execute zero-input mutations or partial batches (207). Large payloads
        // (>32 KiB) are restricted by ingress to procedures with required Zod
        // input schemas that always parse JSON inside tRPC, avoiding double-parsing
        // multi-megabyte transfer archives.
        if (
          rawBytes.byteLength > 0 &&
          rawBytes.byteLength <= DEFAULT_TRPC_MAX_BODY_BYTES
        ) {
          try {
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBytes));
          } catch {
            return rejectPerimeter(req, 400, "Invalid JSON request body");
          }
        }
        validatedReq = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          signal: req.signal,
          body: rawBytes,
        });
      }
      return fetchRequestHandler({
        endpoint: "/api/trpc",
        req: validatedReq,
        allowMethodOverride: isStudentAbortReceiptPost(validatedReq),
        router:
          !healthProbe && isStreamingTrpcRequest(validatedReq)
            ? wrapRouterForStreamingDrain(appRouter)
            : appRouter,
        createContext: () => createContext(validatedReq),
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
      });
    });

  // Readiness probes must bypass the shutdown drain barrier so they return 503 immediately.
  if (healthProbe) return run();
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
