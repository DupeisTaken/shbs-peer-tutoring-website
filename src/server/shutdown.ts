import { AsyncLocalStorage } from "node:async_hooks";

type ShutdownGlobalState = typeof globalThis & {
  shbsShuttingDown?: boolean;
  shbsInFlightRequests?: number;
  shbsInFlightWaiters?: Set<() => void>;
  shbsInFlightScope?: AsyncLocalStorage<boolean>;
  shbsSseAbortControllers?: Set<AbortController>;
};

function getShutdownState(): ShutdownGlobalState {
  const state: ShutdownGlobalState = globalThis;
  return state;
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
  delete state.shbsShuttingDown;
  delete state.shbsInFlightRequests;
  state.shbsInFlightWaiters?.clear();
  delete state.shbsInFlightWaiters;
  state.shbsSseAbortControllers?.clear();
  delete state.shbsSseAbortControllers;
}
