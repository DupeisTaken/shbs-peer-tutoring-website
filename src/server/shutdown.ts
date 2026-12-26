import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

type HttpServerRequestStartMessage = {
  request?: IncomingMessage;
  response?: ServerResponse;
  server?: Server;
};

type ShutdownGlobalState = typeof globalThis & {
  shbsShuttingDown?: boolean;
  shbsAdmissionClosed?: boolean;
  shbsInFlightRequests?: number;
  shbsInFlightWaiters?: Set<() => void>;
  shbsInFlightScope?: AsyncLocalStorage<boolean>;
  shbsSseAbortControllers?: Set<AbortController>;
  shbsHttpShutdownListener?: (message: unknown) => void;
  shbsTrackedHttpServers?: Set<Server>;
};

export class ShutdownAdmissionClosedError extends Error {
  readonly statusCode = 503;

  constructor(message = "Service is shutting down") {
    super(message);
    this.name = "ShutdownAdmissionClosedError";
  }
}

const HTTP_SERVER_REQUEST_START_CHANNEL = "http.server.request.start";
const HTTP_SERVER_CLOSE_GRACE_MS = 1_000;

function getShutdownState(): ShutdownGlobalState {
  const state: ShutdownGlobalState = globalThis;
  return state;
}

function getTrackedHttpServers(): Set<Server> {
  const state = getShutdownState();
  state.shbsTrackedHttpServers ??= new Set();
  return state.shbsTrackedHttpServers;
}

/**
 * Exclude readiness probes and long-lived SSE streams from HTTP-level drain
 * tracking so `/api/trpc/health` and `/api/internal/status` continue answering
 * 503 during drain and SSE streams are aborted explicitly via `registerSseStream`.
 */
export function isExcludedFromHttpShutdownTracking(
  request: Pick<IncomingMessage, "method" | "url" | "headers"> | undefined,
): boolean {
  if (request?.method !== "GET" || !request.url) return false;
  const rawPath = request.url.split("?", 1)[0] ?? "";
  if (
    rawPath === "/api/schedule-events" ||
    rawPath === "/api/internal/status" ||
    rawPath === "/api/internal/metrics"
  ) {
    return true;
  }
  if (rawPath.startsWith("/api/trpc/")) {
    let suffix: string;
    try {
      suffix = decodeURIComponent(rawPath.slice("/api/trpc/".length));
    } catch {
      return false;
    }
    if (suffix !== "health") return false;
    const headers: Record<string, string | string[] | undefined> =
      request.headers ?? {};
    if (headers["transfer-encoding"] !== undefined) {
      return false;
    }
    const contentLength = headers["content-length"];
    const lengthText = Array.isArray(contentLength)
      ? contentLength[0]?.trim()
      : contentLength?.trim();
    if (lengthText && lengthText !== "0") {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Subscribe to Node's built-in `http.server.request.start` diagnostics channel
 * so EVERY incoming HTTP request — including App Router SSR page streams and
 * Route Handlers after their Web `Response` object resolves — stays counted in
 * `shbsInFlightRequests` until `ServerResponse` finishes flushing to the socket
 * (`finish`) or the client disconnects (`close`).
 */
export function installHttpServerShutdownTracker(): void {
  const state = getShutdownState();
  if (state.shbsHttpShutdownListener) return;

  const onRequestStart = (rawMessage: unknown) => {
    const message = rawMessage as HttpServerRequestStartMessage | null;
    const req = message?.request;
    const res = message?.response;
    const srv = message?.server;

    if (srv) {
      const servers = getTrackedHttpServers();
      if (!servers.has(srv)) {
        servers.add(srv);
        srv.once("close", () => {
          servers.delete(srv);
        });
      }
    }

    if (!res || isExcludedFromHttpShutdownTracking(req)) {
      return;
    }
    if (res.writableEnded || res.destroyed) {
      return;
    }

    const release = trackInFlightRequest();
    const done = () => {
      res.off("finish", done);
      res.off("close", done);
      release();
    };
    res.once("finish", done);
    res.once("close", done);
  };

  state.shbsHttpShutdownListener = onRequestStart;
  subscribe(HTTP_SERVER_REQUEST_START_CHANNEL, onRequestStart);
}

/**
 * Stop accepting new connections and close idle keep-alive sockets on any
 * observed Node `http.Server` after in-flight requests drain and admission
 * closes, and before shared DB/PG pools disconnect — ensuring completed
 * responses flush cleanly and late arrivals cannot enter during teardown.
 * Synchronous no-op (zero timers) when no `http.Server` was observed.
 */
export function closeTrackedHttpServers(
  timeoutMs = HTTP_SERVER_CLOSE_GRACE_MS,
): Promise<void> {
  const servers = getShutdownState().shbsTrackedHttpServers;
  if (!servers?.size) return Promise.resolve();

  const snapshot = [...servers];
  servers.clear();

  const closePromises = snapshot.map(
    (srv) =>
      new Promise<void>((resolve) => {
        if (!srv.listening) {
          resolve();
          return;
        }
        try {
          srv.close(() => resolve());
          srv.closeIdleConnections?.();
        } catch {
          resolve();
        }
      }),
  );

  if (timeoutMs <= 0) {
    return Promise.resolve();
  }

  const closeAll = Promise.allSettled(closePromises).then(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    closeAll,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        for (const srv of snapshot) {
          try {
            srv.closeAllConnections?.();
          } catch {
            /* ignore connection teardown errors */
          }
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });
}

function getInFlightWaiters(): Set<() => void> {
  const state = getShutdownState();
  state.shbsInFlightWaiters ??= new Set();
  return state.shbsInFlightWaiters;
}

function getInFlightScope(): AsyncLocalStorage<boolean> {
  const state = getShutdownState();
  state.shbsInFlightScope ??= new AsyncLocalStorage<boolean>();
  return state.shbsInFlightScope;
}

export function isShuttingDown(): boolean {
  return Boolean(getShutdownState().shbsShuttingDown);
}

export function markShuttingDown(): void {
  getShutdownState().shbsShuttingDown = true;
}

export function isShutdownAdmissionClosed(): boolean {
  return Boolean(getShutdownState().shbsAdmissionClosed);
}

/**
 * Stop admitting new top-level requests via `withInFlightRequest()` right before
 * shared database/listener pools begin closing. Already-admitted nested calls
 * continue until their enclosing request finishes.
 */
export function closeShutdownAdmission(): void {
  getShutdownState().shbsAdmissionClosed = true;
}

export function getInFlightRequestCount(): number {
  return getShutdownState().shbsInFlightRequests ?? 0;
}

/**
 * Increment the active HTTP request counter and return an idempotent release
 * callback. When the active count drops back to zero, all waiters awaiting
 * graceful drain are notified immediately.
 */
export function trackInFlightRequest(): () => void {
  const state = getShutdownState();
  state.shbsInFlightRequests = (state.shbsInFlightRequests ?? 0) + 1;
  let released = false;

  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (state.shbsInFlightRequests ?? 1) - 1);
    state.shbsInFlightRequests = next;
    if (next === 0 && state.shbsInFlightWaiters?.size) {
      const waiters = [...state.shbsInFlightWaiters];
      state.shbsInFlightWaiters.clear();
      for (const notify of waiters) {
        notify();
      }
    }
  };
}

/**
 * Run an HTTP handler inside the shared in-flight request barrier. Nested
 * invocations within the same async request context are deduplicated so a
 * single request is counted once.
 */
export async function withInFlightRequest<T>(
  fn: () => Promise<T> | T,
): Promise<T> {
  const scope = getInFlightScope();
  if (scope.getStore()) {
    return await fn();
  }
  if (isShutdownAdmissionClosed()) {
    throw new ShutdownAdmissionClosedError();
  }
  const release = trackInFlightRequest();
  try {
    return await scope.run(true, fn);
  } finally {
    release();
  }
}

export type InFlightDrainResult = {
  drained: boolean;
  remaining: number;
};

/**
 * Wait until all tracked in-flight HTTP requests finish or `timeoutMs` elapses.
 * The timeout timer is unref'd and always cleared once drained so it never
 * leaks or keeps the event loop alive.
 */
export function waitForInFlightRequests(
  timeoutMs: number,
): Promise<InFlightDrainResult> {
  const current = getInFlightRequestCount();
  if (current <= 0) {
    return Promise.resolve({ drained: true, remaining: 0 });
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ drained: false, remaining: current });
  }

  return new Promise<InFlightDrainResult>((resolve) => {
    const waiters = getInFlightWaiters();
    let settled = false;

    const onDrain = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters.delete(onDrain);
      resolve({ drained: true, remaining: 0 });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      waiters.delete(onDrain);
      const remaining = getInFlightRequestCount();
      resolve({ drained: remaining <= 0, remaining });
    }, timeoutMs);
    timer.unref?.();
    waiters.add(onDrain);
  });
}

function getSseControllers(): Set<AbortController> {
  const state = getShutdownState();
  state.shbsSseAbortControllers ??= new Set();
  return state.shbsSseAbortControllers;
}

/**
 * Register a long-lived SSE stream's AbortController outside `withInFlightRequest`
 * so graceful shutdown can close all open streams immediately without stalling drain.
 */
export function registerSseStream(controller: AbortController): () => void {
  if (isShuttingDown()) {
    controller.abort();
    return () => undefined;
  }
  const set = getSseControllers();
  set.add(controller);
  return () => {
    set.delete(controller);
  };
}

/** Abort every open SSE stream immediately when graceful shutdown begins. */
export function abortAllSseStreams(): void {
  const set = getShutdownState().shbsSseAbortControllers;
  if (!set?.size) return;
  const snapshot = [...set];
  set.clear();
  for (const controller of snapshot) {
    try {
      controller.abort();
    } catch {
      // Ignore already-aborted controllers.
    }
  }
}

export function resetShutdownStateForTest(): void {
  const state = getShutdownState();
  if (state.shbsHttpShutdownListener) {
    unsubscribe(
      HTTP_SERVER_REQUEST_START_CHANNEL,
      state.shbsHttpShutdownListener,
    );
    delete state.shbsHttpShutdownListener;
  }
  state.shbsTrackedHttpServers?.clear();
  delete state.shbsTrackedHttpServers;
  delete state.shbsShuttingDown;
  delete state.shbsAdmissionClosed;
  delete state.shbsInFlightRequests;
  state.shbsInFlightWaiters?.clear();
  delete state.shbsInFlightWaiters;
  state.shbsSseAbortControllers?.clear();
  delete state.shbsSseAbortControllers;
}
