import {
  isAbortErrorMessage,
  isTransportNetworkMessage,
  isUpstreamParseErrorMessage,
} from "./transport-error";

/**
 * Maps tRPC and transport errors to concise, plain-language localized recovery copy so
 * everyday UI surfaces never expose raw server stack strings or implementation jargon.
 * Feature-specific domain errors (e.g., validation rules or conflict prompts with custom
 * recovery flows) still take precedence when a caller handles them explicitly.
 */
export type ClientErrorLike =
  | {
      name?: string | null;
      message?: string | null;
      data?: { code?: string | null } | null;
    }
  | null
  | undefined;

const CODE_KEYS = {
  UNAUTHORIZED: "errorRecovery.unauthorized",
  FORBIDDEN: "errorRecovery.forbidden",
  NOT_FOUND: "errorRecovery.notFound",
  CONFLICT: "errorRecovery.conflict",
  TOO_MANY_REQUESTS: "errorRecovery.tooManyRequests",
  TIMEOUT: "errorRecovery.timeout",
  PRECONDITION_FAILED: "errorRecovery.preconditionFailed",
  BAD_REQUEST: "errorRecovery.badRequest",
  INTERNAL_SERVER_ERROR: "errorRecovery.internal",
} as const;

export type KnownErrorCode = keyof typeof CODE_KEYS;

export function errorRecoveryKey(error: ClientErrorLike | string): string {
  const obj = typeof error === "string" ? { message: error } : error;
  const code = obj?.data?.code;
  if (code && Object.hasOwn(CODE_KEYS, code)) {
    return CODE_KEYS[code as KnownErrorCode];
  }
  const msg = obj?.message ?? "";
  if (
    obj?.name === "AbortError" ||
    isTransportNetworkMessage(msg) ||
    isAbortErrorMessage(msg)
  ) {
    return "errorRecovery.network";
  }
  if (isUpstreamParseErrorMessage(msg)) {
    return "errorRecovery.internal";
  }
  return "errorRecovery.generic";
}

export function formatClientError(
  error: ClientErrorLike | string,
  t: (key: string) => string,
): string {
  return t(errorRecoveryKey(error));
}
