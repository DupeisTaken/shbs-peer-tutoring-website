/**
 * Narrow client-side transport / network error message classifiers shared across
 * error-mapping helpers while keeping each caller's tRPC, `AbortError`, and HTTP
 * status precedence intact.
 */

const TRANSPORT_NETWORK_MESSAGE_RE =
  /failed to fetch|networkerror|load failed|network request failed/i;

const BROWSER_TRANSPORT_NETWORK_MESSAGE_RE =
  /failed to fetch|networkerror|(?<![a-z])load failed|network request failed/i;

const ABORT_ERROR_MESSAGE_RE =
  /signal is aborted|aborted without reason|the user aborted a request|operation was aborted|fetch is aborted|aborterror/i;

const UPSTREAM_PARSE_ERROR_MESSAGE_RE =
  /unexpected token|is not valid json|unable to transform response|unexpected end of json|json\.parse|^\s*unknown error\s*$|^\s*<!doctype|^\s*<html/i;

/** True when a browser fetch/transport error message indicates a network failure. */
export function isTransportNetworkMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && TRANSPORT_NETWORK_MESSAGE_RE.test(message);
}

/**
 * Stricter browser transport classifier for user-facing error localizers so
 * ordinary domain strings such as `"Reload failed"` are not misclassified as
 * WebKit's `"Load failed"` transport exception.
 */
export function isBrowserTransportNetworkMessage(
  message: string | null | undefined,
): boolean {
  return (
    typeof message === "string" &&
    BROWSER_TRANSPORT_NETWORK_MESSAGE_RE.test(message)
  );
}

/** True when an error message indicates an aborted fetch/request signal. */
export function isAbortErrorMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && ABORT_ERROR_MESSAGE_RE.test(message);
}

/**
 * True when a client error message comes from parsing a non-JSON upstream/proxy
 * error page (such as a 502/503 HTML response) or an opaque tRPC transform error.
 */
export function isUpstreamParseErrorMessage(
  message: string | null | undefined,
): boolean {
  return (
    typeof message === "string" && UPSTREAM_PARSE_ERROR_MESSAGE_RE.test(message)
  );
}
