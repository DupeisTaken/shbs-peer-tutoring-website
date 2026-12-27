import { Client } from "pg";
import { utcDatabaseUrl } from "~/server/database-url";
import {
  extractSafeErrorMeta,
  logInfo,
  logWarn,
} from "~/server/observability/logger";
import {
  recordPgNotifyError,
  registerPgListenerMetricsProvider,
} from "~/server/observability/metrics";
import type { NotifyChannel, NotifyEntry } from "./model-channels";

const ALL_CHANNELS: readonly NotifyChannel[] = [
  "shbs_schedule",
  "shbs_workers",
  "shbs_auth_revoke",
  "shbs_i18n",
  "shbs_user_events",
];

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const STOP_TIMEOUT_MS = 2_000;

type ChannelListener = (payload: string) => void;
type ReconnectListener = () => void;

export interface PgListenerStatus {
  started: boolean;
  stopped: boolean;
  connected: boolean;
  hasConnectedOnce: boolean;
  disconnectCount: number;
  reconnectAttempts: number;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  disconnectedSeconds: number;
  publishErrors: number;
  subscriberErrors: number;
}

type RealtimeBusState = typeof globalThis & {
  shbsPgListenerStarted?: boolean;
  shbsPgListenerStopped?: boolean;
  shbsPgListenerConnected?: boolean;
  shbsPgListenerHasConnectedOnce?: boolean;
  shbsPgListenerInitialSettled?: boolean;
  shbsPgListenerNeedsInitialCatchUp?: boolean;
  shbsPgListenerReadyWaiters?: Set<(ready: boolean) => void>;
  shbsPgListenerClient?: Client;
  shbsPgListenerReconnectTimer?: ReturnType<typeof setTimeout>;
  shbsPgListenerReconnectAttempt?: number;
  shbsPgListenerDisconnectCount?: number;
  shbsPgListenerLastConnectedAt?: number;
  shbsPgListenerLastDisconnectedAt?: number;
  shbsPgListenerPublishErrors?: number;
  shbsPgListenerSubscriberErrors?: number;
  shbsPgChannelListeners?: Map<NotifyChannel, Set<ChannelListener>>;
  shbsPgReconnectListeners?: Set<ReconnectListener>;
};

function getState(): RealtimeBusState {
  return globalThis;
}

function getChannelMap(): Map<NotifyChannel, Set<ChannelListener>> {
  const s = getState();
  s.shbsPgChannelListeners ??= new Map();
  return s.shbsPgChannelListeners;
}

function getReconnectListeners(): Set<ReconnectListener> {
  const s = getState();
  s.shbsPgReconnectListeners ??= new Set();
  return s.shbsPgReconnectListeners;
}

function getReadyWaiters(): Set<(ready: boolean) => void> {
  const s = getState();
  s.shbsPgListenerReadyWaiters ??= new Set();
  return s.shbsPgListenerReadyWaiters;
}

function settleInitialReadyWaiters(ready: boolean): void {
  const s = getState();
  s.shbsPgListenerInitialSettled = true;
  const waiters = s.shbsPgListenerReadyWaiters;
  if (!waiters?.size) return;
  const snapshot = [...waiters];
  waiters.clear();
  for (const notify of snapshot) {
    notify(ready);
  }
}

/**
 * Wait up to `timeoutMs` for the initial PostgreSQL LISTEN handshake to settle.
 * Resolves immediately with zero timers when the listener is not started,
 * already stopped, already connected, or has already settled its initial attempt.
 */
export function waitForPgListenerReady(timeoutMs = 1_000): Promise<boolean> {
  const s = getState();
  if (s.shbsPgListenerStopped) {
    return Promise.resolve(false);
  }
  if (s.shbsPgListenerConnected) {
    return Promise.resolve(true);
  }
  if (
    !s.shbsPgListenerStarted ||
    s.shbsPgListenerInitialSettled ||
    timeoutMs <= 0
  ) {
    if (s.shbsPgListenerStarted && !s.shbsPgListenerHasConnectedOnce) {
      s.shbsPgListenerNeedsInitialCatchUp = true;
    }
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const waiters = getReadyWaiters();
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiters.delete(finish);
      resolve(ready);
    };
    const timer = setTimeout(() => {
      const current = getState();
      const connected = Boolean(current.shbsPgListenerConnected);
      if (
        !connected &&
        !current.shbsPgListenerStopped &&
        !current.shbsPgListenerHasConnectedOnce
      ) {
        current.shbsPgListenerNeedsInitialCatchUp = true;
      }
      finish(connected);
    }, timeoutMs);
    timer.unref?.();
    waiters.add(finish);
  });
}

/** True only when this Node process currently holds an active PostgreSQL LISTEN connection. */
export function isPgListenerConnected(): boolean {
  return Boolean(getState().shbsPgListenerConnected);
}

/** Snapshot of PG LISTEN/NOTIFY connection health and error counters. */
export function getPgListenerStatus(nowMs = Date.now()): PgListenerStatus {
  const s = getState();
  const started = Boolean(s.shbsPgListenerStarted);
  const stopped = Boolean(s.shbsPgListenerStopped);
  const connected = Boolean(s.shbsPgListenerConnected);
  const lastDisconnectedAt = s.shbsPgListenerLastDisconnectedAt ?? null;
  const disconnectedSeconds =
    connected || !started || lastDisconnectedAt === null
      ? 0
      : Math.max(0, Math.round(((nowMs - lastDisconnectedAt) / 1000) * 100) / 100);
  return {
    started,
    stopped,
    connected,
    hasConnectedOnce: Boolean(s.shbsPgListenerHasConnectedOnce),
    disconnectCount: s.shbsPgListenerDisconnectCount ?? 0,
    reconnectAttempts: s.shbsPgListenerReconnectAttempt ?? 0,
    lastConnectedAt: s.shbsPgListenerLastConnectedAt ?? null,
    lastDisconnectedAt,
    disconnectedSeconds,
    publishErrors: s.shbsPgListenerPublishErrors ?? 0,
    subscriberErrors: s.shbsPgListenerSubscriberErrors ?? 0,
  };
}

registerPgListenerMetricsProvider(() => getPgListenerStatus());

/** True when at least one in-process subscriber is attached to any notify channel. */
export function hasActiveNotifyListeners(): boolean {
  const map = getState().shbsPgChannelListeners;
  if (!map?.size) return false;
  for (const set of map.values()) {
    if (set.size > 0) return true;
  }
  return false;
}

/** Subscribe to a PG NOTIFY channel (shared across Next.js route bundles via globalThis). */
export function subscribeNotifyChannel(
  channel: NotifyChannel,
  listener: ChannelListener,
): () => void {
  const map = getChannelMap();
  let set = map.get(channel);
  if (!set) {
    set = new Set();
    map.set(channel, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) map.delete(channel);
  };
}

/** Subscribe to PG LISTEN reconnect/catch-up events (fires after a drop+reconnect or after a delayed/retried initial connect once startup moved on). */
export function subscribePgReconnect(listener: ReconnectListener): () => void {
  const set = getReconnectListeners();
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

export function dispatchLocalNotify(
  channel: NotifyChannel,
  payload: string,
): void {
  const listeners = getChannelMap().get(channel);
  if (!listeners?.size) return;
  for (const listener of [...listeners]) {
    try {
      listener(payload);
    } catch (error) {
      // Isolate individual subscriber failures so one handler never blocks fan-out.
      const s = getState();
      s.shbsPgListenerSubscriberErrors =
        (s.shbsPgListenerSubscriberErrors ?? 0) + 1;
      recordPgNotifyError("subscriber");
      logWarn("pg-listener", "subscriber_error", {
        channel,
        ...extractSafeErrorMeta(error),
      });
    }
  }
}

function dispatchReconnect(): void {
  const listeners = getReconnectListeners();
  if (!listeners.size) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      // Isolate individual reconnect failures.
      const s = getState();
      s.shbsPgListenerSubscriberErrors =
        (s.shbsPgListenerSubscriberErrors ?? 0) + 1;
      recordPgNotifyError("reconnect");
      logWarn(
        "pg-listener",
        "reconnect_listener_error",
        extractSafeErrorMeta(error),
      );
    }
  }
}

function dedupeEntries(entries: readonly NotifyEntry[]): NotifyEntry[] {
  if (entries.length <= 1) return [...entries];
  const seen = new Set<string>();
  const out: NotifyEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.channel}\0${entry.payload}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * Deliver committed mutation notifications immediately to in-process subscribers and
 * broadcast across all replicas via one batched PostgreSQL `pg_notify` statement.
 * Failures are swallowed so a notification hiccup can never fail a committed write.
 */
export async function publishPgNotifications(
  baseDb: unknown,
  entries: readonly NotifyEntry[],
): Promise<void> {
  const unique = dedupeEntries(entries);
  if (!unique.length) return;

  // Immediate local delivery gives 0ms latency on the originating replica even if
  // the dedicated listener is reconnecting (all downstream listeners are idempotent).
  for (const entry of unique) {
    dispatchLocalNotify(entry.channel, entry.payload);
  }

  // Skip cross-process SQL NOTIFY in unit tests or synthetic mock databases.
  if (process.env.VITEST || process.env.NODE_ENV === "test") return;
  const executor = baseDb as {
    $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  } | null;
  if (typeof executor?.$executeRawUnsafe !== "function") return;

  const channels = unique.map((e) => e.channel);
  const payloads = unique.map((e) => e.payload);
  try {
    await executor.$executeRawUnsafe(
      `SELECT pg_notify(c, p) FROM unnest($1::text[], $2::text[]) AS t(c, p)`,
      channels,
      payloads,
    );
  } catch (error) {
    // Primary commit is already durable; workers and clients keep bounded safety sweeps.
    const s = getState();
    s.shbsPgListenerPublishErrors = (s.shbsPgListenerPublishErrors ?? 0) + 1;
    recordPgNotifyError("publish");
    logWarn("pg-listener", "publish_error", {
      count: unique.length,
      ...extractSafeErrorMeta(error),
    });
  }
}

function scheduleReconnect(connectionString: string): void {
  const s = getState();
  if (s.shbsPgListenerStopped || s.shbsPgListenerReconnectTimer) return;
  const attempt = s.shbsPgListenerReconnectAttempt ?? 0;
  const delay = Math.min(
    RECONNECT_MAX_MS,
    RECONNECT_INITIAL_MS * 2 ** Math.min(attempt, 5),
  );
  s.shbsPgListenerReconnectAttempt = attempt + 1;
  s.shbsPgListenerReconnectTimer = setTimeout(() => {
    s.shbsPgListenerReconnectTimer = undefined;
    void connectListener(connectionString);
  }, delay);
  s.shbsPgListenerReconnectTimer.unref?.();
}

const noopErrorListener = () => undefined;

function detachClientListeners(client: Client): void {
  client.removeAllListeners();
  // Retain a no-op error listener so trailing socket errors emitted during or
  // after teardown never crash the process with `Unhandled 'error' event`.
  client.on("error", noopErrorListener);
}

async function connectListener(connectionString: string): Promise<void> {
  const s = getState();
  if (s.shbsPgListenerStopped) {
    settleInitialReadyWaiters(false);
    return;
  }

  const client = new Client({
    connectionString: utcDatabaseUrl(connectionString),
    application_name: "shbs-pg-listener",
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  });
  s.shbsPgListenerClient = client;

  let disconnected = false;
  const handleDisconnect = (
    reason: "error" | "end" | "connect_failed",
    error?: unknown,
  ) => {
    if (disconnected) return;
    disconnected = true;
    if (s.shbsPgListenerClient !== client) {
      detachClientListeners(client);
      void client.end().catch(() => undefined);
      return;
    }
    const wasConnected = Boolean(s.shbsPgListenerConnected);
    s.shbsPgListenerClient = undefined;
    s.shbsPgListenerConnected = false;
    if (!s.shbsPgListenerHasConnectedOnce && !s.shbsPgListenerStopped) {
      s.shbsPgListenerNeedsInitialCatchUp = true;
    }
    if (!s.shbsPgListenerInitialSettled) {
      settleInitialReadyWaiters(false);
    }
    s.shbsPgListenerLastDisconnectedAt = Date.now();
    s.shbsPgListenerDisconnectCount = (s.shbsPgListenerDisconnectCount ?? 0) + 1;
    if (error !== undefined) {
      recordPgNotifyError(reason === "connect_failed" ? "connect" : "client");
    }
    detachClientListeners(client);
    void client.end().catch(() => undefined);
    if (!s.shbsPgListenerStopped) {
      logWarn("pg-listener", "disconnected", {
        reason,
        wasConnected,
        disconnectCount: s.shbsPgListenerDisconnectCount,
        reconnectAttempt: s.shbsPgListenerReconnectAttempt ?? 0,
        ...(error !== undefined ? extractSafeErrorMeta(error) : {}),
      });
      scheduleReconnect(connectionString);
    }
  };

  client.on("notification", (msg) => {
    const channel = msg.channel as NotifyChannel;
    if (ALL_CHANNELS.includes(channel)) {
      dispatchLocalNotify(channel, msg.payload ?? "");
    }
  });
  client.on("error", (error) => {
    handleDisconnect("error", error);
  });
  client.on("end", () => {
    handleDisconnect("end");
  });

  try {
    await client.connect();
    if (disconnected) return;
    if (s.shbsPgListenerStopped || s.shbsPgListenerClient !== client) {
      detachClientListeners(client);
      await client.end().catch(() => undefined);
      return;
    }
    // Issue one batched LISTEN statement (zero concurrent client.query() overlap, 1 RTT).
    await client.query(
      ALL_CHANNELS.map((channel) => `LISTEN ${channel}`).join("; "),
    );
    if (disconnected) return;
    if (s.shbsPgListenerStopped || s.shbsPgListenerClient !== client) {
      detachClientListeners(client);
      await client.end().catch(() => undefined);
      return;
    }
    const wasReconnect = Boolean(s.shbsPgListenerHasConnectedOnce);
    const needsInitialCatchUp = Boolean(s.shbsPgListenerNeedsInitialCatchUp);
    s.shbsPgListenerHasConnectedOnce = true;
    s.shbsPgListenerNeedsInitialCatchUp = false;
    s.shbsPgListenerConnected = true;
    s.shbsPgListenerLastConnectedAt = Date.now();
    s.shbsPgListenerReconnectAttempt = 0;
    settleInitialReadyWaiters(true);
    logInfo("pg-listener", wasReconnect ? "reconnected" : "connected", {
      channels: ALL_CHANNELS.length,
      disconnectCount: s.shbsPgListenerDisconnectCount ?? 0,
    });
    if (wasReconnect || needsInitialCatchUp) {
      dispatchReconnect();
    }
  } catch (error) {
    if (disconnected) return;
    if (s.shbsPgListenerStopped || s.shbsPgListenerClient !== client) {
      detachClientListeners(client);
      await client.end().catch(() => undefined);
      return;
    }
    handleDisconnect("connect_failed", error);
  }
}

/** Start the dedicated non-pooled PostgreSQL LISTEN client once per Node process. */
export function startPgListener(connectionString?: string): boolean {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return false;
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) return false;
  const s = getState();
  if (s.shbsPgListenerStarted) return false;
  s.shbsPgListenerStarted = true;
  s.shbsPgListenerStopped = false;
  s.shbsPgListenerInitialSettled = false;
  s.shbsPgListenerNeedsInitialCatchUp = false;
  s.shbsPgListenerReconnectAttempt = 0;
  void connectListener(url);
  return true;
}

/**
 * Cleanly stop the PG listener during graceful shutdown.
 * Returns immediately with zero timers created if the listener was never started.
 */
export async function stopPgListener(): Promise<void> {
  const s = getState();
  s.shbsPgListenerStopped = true;
  s.shbsPgListenerConnected = false;
  s.shbsPgListenerNeedsInitialCatchUp = false;
  settleInitialReadyWaiters(false);
  if (s.shbsPgListenerReconnectTimer) {
    clearTimeout(s.shbsPgListenerReconnectTimer);
    s.shbsPgListenerReconnectTimer = undefined;
  }
  const client = s.shbsPgListenerClient;
  s.shbsPgListenerClient = undefined;
  s.shbsPgListenerStarted = false;
  if (!client) return;

  detachClientListeners(client);

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.end().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Test-only helper to reset global listener/subscriber state cleanly. */
export function resetNotifyBusForTest(): void {
  const s = getState();
  settleInitialReadyWaiters(false);
  if (s.shbsPgListenerReconnectTimer) {
    clearTimeout(s.shbsPgListenerReconnectTimer);
    s.shbsPgListenerReconnectTimer = undefined;
  }
  if (s.shbsPgListenerClient) {
    detachClientListeners(s.shbsPgListenerClient);
  }
  s.shbsPgListenerStarted = false;
  s.shbsPgListenerStopped = false;
  s.shbsPgListenerConnected = false;
  s.shbsPgListenerHasConnectedOnce = false;
  s.shbsPgListenerInitialSettled = false;
  s.shbsPgListenerNeedsInitialCatchUp = false;
  s.shbsPgListenerReadyWaiters?.clear();
  s.shbsPgListenerClient = undefined;
  s.shbsPgListenerReconnectAttempt = 0;
  s.shbsPgListenerDisconnectCount = 0;
  s.shbsPgListenerLastConnectedAt = undefined;
  s.shbsPgListenerLastDisconnectedAt = undefined;
  s.shbsPgListenerPublishErrors = 0;
  s.shbsPgListenerSubscriberErrors = 0;
  s.shbsPgChannelListeners?.clear();
  s.shbsPgReconnectListeners?.clear();
}

/** Test-only helper to simulate listener connection state in worker tests. */
export function setPgListenerConnectedForTest(connected: boolean): void {
  getState().shbsPgListenerConnected = connected;
}
