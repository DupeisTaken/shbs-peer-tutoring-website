import { loggerLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "~/server/api/root";

export function createClientLoggerLink() {
  const isDevelopment = process.env.NODE_ENV === "development";
  return loggerLink<AppRouter>({
    enabled: (op) => {
      if (op.direction === "down" && op.result instanceof TRPCClientError) {
        const data = op.result.data;
        // These named editors own inline rejection/queued-approval recovery.
        // Console errors would raise Next's overlay over their recovery controls.
        if (
          (data?.path === "pairingGroups.save" &&
            (data.code === "BAD_REQUEST" || data.code === "CONFLICT")) ||
          (data?.path === "admin.declineSignup" &&
            (data.code === "BAD_REQUEST" ||
              data.code === "CONFLICT" ||
              data.code === "PRECONDITION_FAILED"))
        )
          return false;
      }
      return (
        isDevelopment ||
        (op.direction === "down" && op.result instanceof Error)
      );
    },
    ...(isDevelopment
      ? {}
      : {
          // In production, emit strictly an allowlisted diagnostic tuple without
          // `op.input` or raw payloads/errors that could expose credentials or PII.
          logger: (opts) => {
            if (opts.direction !== "down") return;
            const code =
              opts.result instanceof TRPCClientError
                ? (opts.result.data?.code ?? "CLIENT_ERROR")
                : "CLIENT_ERROR";
            console.error("[trpc]", {
              path: opts.path,
              type: opts.type,
              code,
            });
          },
        }),
  });
}
