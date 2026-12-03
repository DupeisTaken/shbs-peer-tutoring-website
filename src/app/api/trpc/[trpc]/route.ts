import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { isHealthProbeRequest } from "~/server/health-probe";
import { signupIngress } from "~/server/signup-ingress";
import { withInFlightRequest } from "~/server/shutdown";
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

const handler = (incoming: Request) => {
  const run = () =>
    signupIngress(incoming, (req) =>
      fetchRequestHandler({
        endpoint: "/api/trpc",
        req,
        allowMethodOverride: isStudentAbortReceiptPost(req),
        router: appRouter,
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
  return isHealthProbeRequest(incoming) ? run() : withInFlightRequest(run);
};

export { handler as GET, handler as POST };
