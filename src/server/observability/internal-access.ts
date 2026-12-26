import {
  checkInternalAccess,
  resetInternalAccessForTest,
} from "~/server/internal-access";

export { checkInternalAccess, resetInternalAccessForTest };

export type InternalOpsDenialFormat = "text" | "json";

/**
 * Enforce internal observability route access via the centralized guard in
 * `~/server/internal-access` (per-IP rate limit, constant-time Bearer auth,
 * one-time production unset-token warning, and fail-closed 404 on proxied
 * requests when `OPS_METRICS_TOKEN` is unset in production).
 */
export function requireInternalOpsAccess(
  request: Request,
  format: InternalOpsDenialFormat,
): Response | null {
  return checkInternalAccess(request, { format });
}
