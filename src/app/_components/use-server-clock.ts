"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Parse a server-reported instant (`Date`, ISO string, or epoch ms) into finite epoch ms. */
export function parseServerNowMs(
  serverNow: Date | string | number | null | undefined,
): number | undefined {
  if (serverNow == null) return undefined;
  const ms =
    serverNow instanceof Date
      ? serverNow.getTime()
      : typeof serverNow === "number"
        ? serverNow
        : Date.parse(serverNow);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Advance a server-reported instant using monotonic `performance.now()` deltas
 * and trigger a re-render only as each boundary instant is reached (plus on
 * window focus / visibility wake). Returns `undefined` when no server anchor is
 * supplied, avoiding false expiry against skewed client clocks or fixed tests.
 *
 * Also returns `readNowMs()` for live click/submit guards before a throttled
 * timer fires and `syncNow()` to flush that elapsed instant into state.
 */
export function useServerBoundaryClockState(
  serverNowMs: number | undefined,
  boundariesMs: readonly number[],
): {
  nowMs: number | undefined;
  readNowMs: () => number | undefined;
  syncNow: () => number | undefined;
} {
  const anchorMs =
    serverNowMs !== undefined && Number.isFinite(serverNowMs)
      ? serverNowMs
      : undefined;
  const [clock, setClock] = useState<{
    anchor: number | undefined;
    elapsed: number;
  }>({ anchor: anchorMs, elapsed: 0 });
  if (clock.anchor !== anchorMs) {
    setClock({ anchor: anchorMs, elapsed: 0 });
  }
  const origin = useRef<{ anchor: number; started: number } | null>(null);

  const nowMs =
    anchorMs === undefined
      ? undefined
      : anchorMs + (clock.anchor === anchorMs ? clock.elapsed : 0);

  const nextBoundary =
    nowMs === undefined
      ? undefined
      : boundariesMs.reduce<number | undefined>(
          (earliest, boundary) =>
            Number.isFinite(boundary) &&
            boundary > nowMs &&
            (earliest === undefined || boundary < earliest)
              ? boundary
              : earliest,
          undefined,
        );

  useEffect(() => {
    if (anchorMs === undefined) {
      origin.current = null;
      return;
    }
    if (origin.current?.anchor !== anchorMs) {
      origin.current = { anchor: anchorMs, started: performance.now() };
    }
    if (nextBoundary === undefined) return;
    const started = origin.current.started;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (timer !== undefined) clearTimeout(timer);
      const elapsed = Math.max(0, performance.now() - started);
      const now = anchorMs + elapsed;
      if (now >= nextBoundary) {
        setClock({ anchor: anchorMs, elapsed });
        return;
      }
      timer = setTimeout(
        check,
        Math.min(Math.max(1, nextBoundary - now), 60_000),
      );
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [anchorMs, nextBoundary]);

  const readNowMs = useCallback(() => {
    if (anchorMs === undefined) return undefined;
    if (origin.current?.anchor !== anchorMs) return anchorMs;
    return anchorMs + Math.max(0, performance.now() - origin.current.started);
  }, [anchorMs]);

  const syncNow = useCallback(() => {
    if (anchorMs === undefined) return undefined;
    const elapsed =
      origin.current?.anchor === anchorMs
        ? Math.max(0, performance.now() - origin.current.started)
        : 0;
    setClock({ anchor: anchorMs, elapsed });
    return anchorMs + elapsed;
  }, [anchorMs]);

  return { nowMs, readNowMs, syncNow };
}

/**
 * Advance a server-reported instant using monotonic `performance.now()` deltas
 * and trigger a re-render only as each boundary instant is reached (plus on
 * window focus / visibility wake). Returns `undefined` when no server anchor is
 * supplied, avoiding false expiry against skewed client clocks or fixed tests.
 */
export function useServerBoundaryClock(
  serverNowMs: number | undefined,
  boundariesMs: readonly number[],
): number | undefined {
  return useServerBoundaryClockState(serverNowMs, boundariesMs).nowMs;
}
