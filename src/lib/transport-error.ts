/**
 * Narrow client-side transport / network error message classifiers shared across
 * error-mapping helpers while keeping each caller's tRPC, `AbortError`, and HTTP
 * status precedence intact.
 */

const TRANSPORT_NETWORK_MESSAGE_RE =
  /failed to fetch|networkerror|load failed|network request failed/i;

const ABORT_ERROR_MESSAGE_RE =
  /signal is aborted|aborted without reason|the user aborted a request|operation was aborted|fetch is aborted|aborterror/i;

/** True when a browser fetch/transport error message indicates a network failure. */
export function isTransportNetworkMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && TRANSPORT_NETWORK_MESSAGE_RE.test(message);
}

/** True when an error message indicates an aborted fetch/request signal. */
export function isAbortErrorMessage(
  message: string | null | undefined,
): boolean {
  return typeof message === "string" && ABORT_ERROR_MESSAGE_RE.test(message);
}
