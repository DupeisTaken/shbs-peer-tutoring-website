import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { IsolatedPgInstance } from "./pg-docker";
import {
  detectLockDagViolations,
  type RunningNextServer,
} from "./server-process";
import {
  buildTrpcBatchUrl,
  computeLinearSlopePerMinute,
  roundMetric,
  summarizeLatencies,
} from "./stats";
import type {
  MemorySoakSample,
  SseFanoutWaveResult,
  SseMutationFanoutWaveResult,
  SseReconnectWaveResult,
  SseSoakReport,
} from "./types";

async function invokeTrpcMutation<T = unknown>(options: {
  baseUrl: string;
  authOrigin: string;
  path: string;
  input?: unknown;
  cookie: string;
  clientIp: string;
}): Promise<{ ok: boolean; status: number; data?: T; latencyMs: number }> {
  const started = performance.now();
  const payload =
    options.input === undefined
      ? { "0": { json: null, meta: { values: ["undefined"] } } }
      : { "0": { json: options.input } };
  try {
    const res = await fetch(
      `${options.baseUrl}/api/trpc/${options.path}?batch=1`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: options.cookie,
          origin: options.authOrigin,
          referer: `${options.authOrigin}/admin`,
          "x-signup-client-ip": options.clientIp,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      },
    );
    const text = await res.text();
    const latencyMs = roundMetric(performance.now() - started);
    if (res.status !== 200) {
      return { ok: false, status: res.status, latencyMs };
    }
    const parsed: unknown = JSON.parse(text);
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      typeof parsed[0] !== "object" ||
      parsed[0] === null ||
      "error" in parsed[0]
    ) {
      return { ok: false, status: 500, latencyMs };
    }
    const entry = parsed[0] as { result?: { data?: { json?: T } } };
    return {
      ok: true,
      status: res.status,
      data: entry.result?.data?.json,
      latencyMs,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      latencyMs: roundMetric(performance.now() - started),
    };
  }
}

interface LiveSseClient {
  index: number;
  cookie: string;
  clientIp: string;
  abortController: AbortController;
  connected: boolean;
  closed: boolean;
  readyPromise: Promise<void>;
  closePromise: Promise<void>;
  onEvent: (
    listener: (eventName: string, data: string, receivedAtMs: number) => void,
  ) => () => void;
  disconnect: () => void;
}

export function openSseClient(options: {
  baseUrl: string;
  index: number;
  cookie: string;
  clientIp: string;
}): LiveSseClient {
  const abortController = new AbortController();
  const listeners = new Set<
    (eventName: string, data: string, receivedAtMs: number) => void
  >();
  let connected = false;
  let closed = false;
  let resolveReady: (() => void) | undefined;
  let rejectReady: ((err: Error) => void) | undefined;

  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const emitFrame = (rawFrame: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of rawFrame.split(/\r?\n/)) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    const data = dataLines.join("\n");
    const now = performance.now();
    if (eventName === "ready" && !connected) {
      connected = true;
      resolveReady?.();
    }
    for (const listener of [...listeners]) {
      listener(eventName, data, now);
    }
  };

  const closePromise = (async () => {
    try {
      const res = await fetch(`${options.baseUrl}/api/schedule-events`, {
        method: "GET",
        headers: {
          cookie: options.cookie,
          accept: "text/event-stream",
          "x-signup-client-ip": options.clientIp,
        },
        signal: abortController.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(
          `SSE connect #${options.index} failed with HTTP ${res.status}`,
        );
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let match = /\r?\n\r?\n/.exec(buffer);
        while (match) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          if (frame.trim()) {
            emitFrame(frame);
          }
          match = /\r?\n\r?\n/.exec(buffer);
        }
      }
      if (!connected) {
        rejectReady?.(
          new Error(`SSE stream #${options.index} ended before ready frame`),
        );
      }
    } catch (error) {
      if (!connected) {
        rejectReady?.(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    } finally {
      closed = true;
    }
  })();

  return {
    index: options.index,
    cookie: options.cookie,
    clientIp: options.clientIp,
    abortController,
    get connected() {
      return connected;
    },
    get closed() {
      return closed;
    },
    readyPromise,
    closePromise,
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    disconnect() {
      abortController.abort();
    },
  };
}

function bytesToMiB(bytes: number): number {
  return roundMetric(bytes / (1024 * 1024), 2);
}

export async function runSseFanoutAndMemorySoak(options: {
  server: RunningNextServer;
  pg: IsolatedPgInstance;
  sseCookies: readonly string[];
  adminCookie: string;
  adminCookies?: readonly string[];
  tutorCookie?: string;
  soakSeconds: number;
  sampleIntervalSeconds?: number;
  lockDagAssertEnabled?: boolean;
}): Promise<SseSoakReport> {
  const { server, pg, sseCookies, adminCookie, tutorCookie } = options;
  const adminCookiePool =
    options.adminCookies && options.adminCookies.length > 0
      ? options.adminCookies
      : [adminCookie];
  const targetClients = sseCookies.length;
  const sampleIntervalSeconds = options.sampleIntervalSeconds ?? 5;
  const lockDagAssertEnabled = options.lockDagAssertEnabled ?? true;
  const clients: LiveSseClient[] = [];

  try {
    // 1. Connect all N concurrent SSE clients in bounded parallel batches.
    const connectStart = performance.now();
    const connectBatchSize = 25;
    for (let offset = 0; offset < targetClients; offset += connectBatchSize) {
      const slice = sseCookies.slice(offset, offset + connectBatchSize);
      const batch = slice.map((cookie, idx) => {
        const globalIdx = offset + idx;
        return openSseClient({
          baseUrl: server.baseUrl,
          index: globalIdx,
          cookie,
          clientIp: `10.77.${Math.floor(globalIdx / 200)}.${(globalIdx % 200) + 1}`,
        });
      });
      clients.push(...batch);
      await Promise.all(
        batch.map((c) =>
          Promise.race([
            c.readyPromise,
            delay(15_000, undefined, { ref: false }).then(() => {
              throw new Error(`SSE client #${c.index} ready timeout`);
            }),
          ]).catch(() => undefined),
        ),
      );
    }
    const connectDurationMs = roundMetric(performance.now() - connectStart);
    const connectedClients = clients.filter(
      (c) => c.connected && !c.closed,
    ).length;

    await delay(200);
    const afterConnectStatus = await server.fetchStatus();

    // 2. Measure 5 real PostgreSQL NOTIFY -> SSE fanout waves across all connected clients.
    const fanoutWaves: SseFanoutWaveResult[] = [];
    const totalFanoutWaves = 5;
    for (let wave = 1; wave <= totalFanoutWaves; wave++) {
      const activeClients = clients.filter((c) => c.connected && !c.closed);
      const latenciesMs: number[] = [];
      const delivered = new Set<number>();
      let resolveAll: (() => void) | undefined;
      const allReceivedPromise = new Promise<void>((resolve) => {
        resolveAll = resolve;
      });
      const unsubscribers: Array<() => void> = [];

      const waveStart = performance.now();
      for (const client of activeClients) {
        const unsub = client.onEvent((eventName, _data, receivedAtMs) => {
          if (eventName !== "change") return;
          if (delivered.has(client.index)) return;
          delivered.add(client.index);
          latenciesMs.push(Math.max(0, receivedAtMs - waveStart));
          if (delivered.size === activeClients.length) {
            resolveAll?.();
          }
        });
        unsubscribers.push(unsub);
      }

      await pg.sendPgNotify("shbs_schedule", `sessionPlan`);
      await Promise.race([
        allReceivedPromise,
        delay(5_000, undefined, { ref: false }),
      ]);
      const waveDuration = performance.now() - waveStart;
      for (const unsub of unsubscribers) unsub();

      const deliveredClients = delivered.size;
      const expectedClients = activeClients.length;
      fanoutWaves.push({
        wave,
        expectedClients,
        deliveredClients,
        deliveryRate:
          expectedClients > 0
            ? roundMetric(deliveredClients / expectedClients, 4)
            : 0,
        latency: summarizeLatencies(latenciesMs, {
          okCount: deliveredClients,
          errorCount: expectedClients - deliveredClients,
          statusCounts: {
            "200": deliveredClients,
            ...(expectedClients > deliveredClients
              ? { timeout: expectedClients - deliveredClients }
              : {}),
          },
          durationMs: waveDuration,
        }),
      });
      // Wait >250ms between waves so CHANGE_COALESCE_MS=150ms cleanly resets.
      await delay(300);
    }

    // 2b. Measure 3 real authenticated HTTP tRPC mutations -> Prisma model-channels ->
    // PG NOTIFY shbs_schedule -> 100-client SSE fanout delivery (with SHBS_LOCK_DAG_ASSERT=1).
    const mutationFanoutWaves: SseMutationFanoutWaveResult[] = [];
    for (let wave = 1; wave <= 3; wave++) {
      const activeClients = clients.filter((c) => c.connected && !c.closed);
      const latenciesMs: number[] = [];
      const delivered = new Set<number>();
      let resolveAll: (() => void) | undefined;
      const allReceivedPromise = new Promise<void>((resolve) => {
        resolveAll = resolve;
      });
      const unsubscribers: Array<() => void> = [];

      const waveStart = performance.now();
      for (const client of activeClients) {
        unsubscribers.push(
          client.onEvent((eventName, _data, receivedAtMs) => {
            if (eventName !== "change") return;
            if (delivered.has(client.index)) return;
            delivered.add(client.index);
            latenciesMs.push(Math.max(0, receivedAtMs - waveStart));
            if (delivered.size === activeClients.length) {
              resolveAll?.();
            }
          }),
        );
      }

      const roomName = `BenchSSE-Wave-${wave}-${Date.now().toString(36)}`;
      const createRes = await invokeTrpcMutation<{ id?: string }>({
        baseUrl: server.baseUrl,
        authOrigin: server.authOrigin,
        path: "admin.createRoom",
        input: { name: roomName },
        cookie: adminCookie,
        clientIp: `10.78.0.${wave}`,
      });

      await Promise.race([
        allReceivedPromise,
        delay(5_000, undefined, { ref: false }),
      ]);
      const waveDuration = performance.now() - waveStart;
      for (const unsub of unsubscribers) unsub();

      // Clean up the temporary room so catalog state stays tidy.
      if (createRes.ok && createRes.data?.id) {
        await invokeTrpcMutation({
          baseUrl: server.baseUrl,
          authOrigin: server.authOrigin,
          path: "admin.deleteRoom",
          input: { id: createRes.data.id },
          cookie: adminCookie,
          clientIp: `10.78.0.${wave + 10}`,
        });
      }

      const deliveredClients = delivered.size;
      const expectedClients = activeClients.length;
      mutationFanoutWaves.push({
        wave,
        mutationPath: "admin.createRoom",
        mutationStatus: createRes.status,
        mutationLatencyMs: createRes.latencyMs,
        expectedClients,
        deliveredClients,
        deliveryRate:
          expectedClients > 0
            ? roundMetric(deliveredClients / expectedClients, 4)
            : 0,
        latency: summarizeLatencies(latenciesMs, {
          okCount: deliveredClients,
          errorCount: expectedClients - deliveredClients,
          statusCounts: {
            "200": deliveredClients,
            ...(expectedClients > deliveredClients
              ? { timeout: expectedClients - deliveredClients }
              : {}),
          },
          durationMs: waveDuration,
        }),
      });
      // Allow the cleanup deleteRoom NOTIFY + CHANGE_COALESCE_MS=150ms window to flush
      // cleanly before starting the next mutation wave.
      await delay(500);
    }

    // 3. Reconnect/jitter test: randomly cycle 30% of clients across 3 waves.
    const reconnectWaves: SseReconnectWaveResult[] = [];
    const cycleCount = Math.max(1, Math.floor(targetClients * 0.3));
    for (let wave = 1; wave <= 3; wave++) {
      const waveStart = performance.now();
      const startIdx = ((wave - 1) * cycleCount) % targetClients;
      const indices: number[] = [];
      for (let i = 0; i < cycleCount; i++) {
        indices.push((startIdx + i) % targetClients);
      }

      // Disconnect chosen subset with jittered timing.
      await Promise.all(
        indices.map(async (idx, pos) => {
          await delay((pos % 10) * 15);
          const existing = clients[idx];
          existing?.disconnect();
          if (existing) {
            await Promise.race([
              existing.closePromise,
              delay(2_000, undefined, { ref: false }),
            ]);
          }
        }),
      );

      // Reconnect with realistic client reconnect jitter (40-240ms).
      let reconnectedOk = 0;
      let failedReconnects = 0;
      await Promise.all(
        indices.map(async (idx, pos) => {
          await delay(40 + ((pos * 37) % 200));
          const cookie = sseCookies[idx]!;
          const replacement = openSseClient({
            baseUrl: server.baseUrl,
            index: idx,
            cookie,
            clientIp: `10.77.${Math.floor(idx / 200)}.${(idx % 200) + 1}`,
          });
          clients[idx] = replacement;
          try {
            await Promise.race([
              replacement.readyPromise,
              delay(15_000, undefined, { ref: false }).then(() => {
                throw new Error("reconnect timeout");
              }),
            ]);
            reconnectedOk += 1;
          } catch {
            failedReconnects += 1;
          }
        }),
      );

      await delay(250);
      const waveStatus = await server.fetchStatus();
      reconnectWaves.push({
        wave,
        cycledClients: indices.length,
        reconnectedOk,
        failedReconnects,
        activeStreamsAfter: waveStatus.sse.activeStreams,
        durationMs: roundMetric(performance.now() - waveStart),
      });
    }

    // 4. Chaos PG LISTEN backend drop -> automatic reconnect + SSE `resync` fanout.
    const statusBeforeDrop = await server.fetchStatus();
    const activeForResync = clients.filter((c) => c.connected && !c.closed);
    const resyncReceived = new Set<number>();
    let resolveResyncAll: (() => void) | undefined;
    const resyncAllPromise = new Promise<void>((resolve) => {
      resolveResyncAll = resolve;
    });
    const resyncUnsubs: Array<() => void> = [];
    for (const client of activeForResync) {
      resyncUnsubs.push(
        client.onEvent((eventName) => {
          if (eventName !== "resync") return;
          resyncReceived.add(client.index);
          if (resyncReceived.size === activeForResync.length) {
            resolveResyncAll?.();
          }
        }),
      );
    }

    const dropStart = performance.now();
    const terminatedBackends = await pg.terminatePgListenerBackend();
    await Promise.race([
      resyncAllPromise,
      delay(15_000, undefined, { ref: false }),
    ]);
    let reconnected = false;
    let disconnectCountAfter = statusBeforeDrop.pgListener.disconnectCount;
    const reconnectDeadline = Date.now() + 15_000;
    while (Date.now() < reconnectDeadline) {
      const st = await server.fetchStatus();
      disconnectCountAfter = st.pgListener.disconnectCount;
      if (
        st.pgListener.connected &&
        st.pgListener.disconnectCount >
          statusBeforeDrop.pgListener.disconnectCount
      ) {
        reconnected = true;
        break;
      }
      await delay(200);
    }
    const reconnectDurationMs = roundMetric(performance.now() - dropStart);
    for (const unsub of resyncUnsubs) unsub();

    const pgDropResync = {
      terminatedBackends,
      reconnected,
      reconnectDurationMs,
      disconnectCountBefore: statusBeforeDrop.pgListener.disconnectCount,
      disconnectCountAfter,
      expectedClients: activeForResync.length,
      resyncReceivedClients: resyncReceived.size,
      resyncDeliveryRate:
        activeForResync.length > 0
          ? roundMetric(resyncReceived.size / activeForResync.length, 4)
          : 0,
    };

    // 5. Multi-minute sustained RSS/Heap soak under continuous HTTP + tRPC + real mutations + SSE churn.
    const soakSeconds = Math.max(15, options.soakSeconds);
    const samples: MemorySoakSample[] = [];
    let backgroundRequestsSent = 0;
    let backgroundRequestErrors = 0;
    let backgroundMutationsSent = 0;
    let backgroundMutationErrors = 0;
    let backgroundFanoutsSent = 0;
    let soakActive = true;

    const adminBatchUrl = buildTrpcBatchUrl(server.baseUrl, [
      { path: "admin.dashboardSummary" },
      { path: "admin.activityFeed" },
    ]);
    const shellBatchUrl = buildTrpcBatchUrl(server.baseUrl, [
      { path: "account.me" },
      { path: "notification.unreadCount" },
      {
        path: "messaging.inboxPage",
        input: { page: 0, unreadOnly: false },
      },
    ]);

    const captureSample = async (elapsedSec: number) => {
      const st = await server.fetchStatus();
      samples.push({
        elapsedSec: roundMetric(elapsedSec, 1),
        rssMiB: bytesToMiB(st.runtime.memoryBytes.rss),
        heapUsedMiB: bytesToMiB(st.runtime.memoryBytes.heapUsed),
        heapTotalMiB: bytesToMiB(st.runtime.memoryBytes.heapTotal),
        externalMiB: bytesToMiB(st.runtime.memoryBytes.external),
        eventLoopP95Ms: roundMetric(st.runtime.eventLoopLagMs.p95Ms, 2),
        eventLoopMaxMs: roundMetric(st.runtime.eventLoopLagMs.maxMs, 2),
        sseActiveStreams: st.sse.activeStreams,
        sseActiveUsers: st.sse.activeUsers,
        dbPoolTotal: st.dbPool?.total ?? 0,
        dbPoolActive: st.dbPool?.active ?? 0,
        dbPoolIdle: st.dbPool?.idle ?? 0,
        dbPoolWaiting: st.dbPool?.waiting ?? 0,
        dbPoolErrorsTotal: st.dbPool?.errorsTotal ?? 0,
      });
    };

    const soakStartedAt = performance.now();
    await captureSample(0);
    const soakAbort = new AbortController();

    // Background mixed HTTP + tRPC workload (4 concurrent steady workers distributed
    // across distinct staff accounts to stay within TRPC_AUTH_MAX_OPS_PER_USER=600/min).
    const httpLoadWorkers = Array.from({ length: 4 }, (_, workerIdx) =>
      (async () => {
        let iter = 0;
        while (soakActive) {
          iter += 1;
          const choice = (iter + workerIdx) % 4;
          const url =
            choice === 0
              ? `${server.baseUrl}/`
              : choice === 1
                ? `${server.baseUrl}/about`
                : choice === 2
                  ? adminBatchUrl
                  : shellBatchUrl;
          const headers: Record<string, string> = {
            "x-signup-client-ip": `10.88.${workerIdx}.${(iter % 200) + 1}`,
          };
          if (choice >= 2) {
            headers.cookie =
              adminCookiePool[(iter + workerIdx) % adminCookiePool.length]!;
          }
          try {
            const res = await fetch(url, {
              headers,
              signal: AbortSignal.timeout(15_000),
            });
            await res.arrayBuffer();
            backgroundRequestsSent += 1;
            if (res.status !== 200) backgroundRequestErrors += 1;
          } catch {
            backgroundRequestsSent += 1;
            backgroundRequestErrors += 1;
          }
          await delay(180, undefined, {
            signal: soakAbort.signal,
            ref: false,
          }).catch(() => undefined);
        }
      })(),
    );

    // Dedicated authenticated mutation worker exercising advisory locks
    // (`SHBS_LOCK_DAG_ASSERT=1`) and real `NOTIFY shbs_schedule` fanout under load.
    const mutationWorker = (async () => {
      let mutIter = 0;
      while (soakActive) {
        mutIter += 1;
        const ip = `10.89.${Math.floor(mutIter / 200) % 200}.${(mutIter % 200) + 1}`;
        const op = mutIter % 3;
        if (op === 1) {
          const roomName = `BenchSoakRoom-${mutIter}-${Date.now().toString(36)}`;
          const created = await invokeTrpcMutation<{ id?: string }>({
            baseUrl: server.baseUrl,
            authOrigin: server.authOrigin,
            path: "admin.createRoom",
            input: { name: roomName },
            cookie: adminCookie,
            clientIp: ip,
          });
          backgroundMutationsSent += 1;
          if (!created.ok || !created.data?.id) {
            backgroundMutationErrors += 1;
          } else {
            const deleted = await invokeTrpcMutation({
              baseUrl: server.baseUrl,
              authOrigin: server.authOrigin,
              path: "admin.deleteRoom",
              input: { id: created.data.id },
              cookie: adminCookie,
              clientIp: ip,
            });
            backgroundMutationsSent += 1;
            if (!deleted.ok) backgroundMutationErrors += 1;
          }
        } else if (op === 2 && tutorCookie) {
          const refreshed = await invokeTrpcMutation({
            baseUrl: server.baseUrl,
            authOrigin: server.authOrigin,
            path: "sessionPlanning.refreshSchedule",
            cookie: tutorCookie,
            clientIp: ip,
          });
          backgroundMutationsSent += 1;
          if (!refreshed.ok) backgroundMutationErrors += 1;
        } else {
          const marked = await invokeTrpcMutation({
            baseUrl: server.baseUrl,
            authOrigin: server.authOrigin,
            path: "notification.markAllRead",
            cookie: adminCookie,
            clientIp: ip,
          });
          backgroundMutationsSent += 1;
          if (!marked.ok) backgroundMutationErrors += 1;
        }
        await delay(650, undefined, {
          signal: soakAbort.signal,
          ref: false,
        }).catch(() => undefined);
      }
    })();

    // Periodic PG NOTIFY + rolling SSE reconnect churn every 10 seconds during soak.
    const sseChurnLoop = (async () => {
      let churnCursor = 0;
      while (soakActive) {
        await delay(10_000, undefined, {
          signal: soakAbort.signal,
          ref: false,
        }).catch(() => undefined);
        if (!soakActive) break;
        try {
          await pg.sendPgNotify("shbs_schedule", "sessionPlan");
          backgroundFanoutsSent += 1;
        } catch {
          /* ignore transient errors */
        }
        // Cycle 5 SSE streams each tick to detect listener/closure retention leaks.
        for (let k = 0; k < Math.min(5, targetClients); k++) {
          if (!soakActive) break;
          const idx = (churnCursor + k) % targetClients;
          const oldClient = clients[idx];
          oldClient?.disconnect();
          if (oldClient) {
            await Promise.race([
              oldClient.closePromise,
              delay(1_500, undefined, { ref: false }),
            ]);
          }
          const replacement = openSseClient({
            baseUrl: server.baseUrl,
            index: idx,
            cookie: sseCookies[idx]!,
            clientIp: `10.77.${Math.floor(idx / 200)}.${(idx % 200) + 1}`,
          });
          clients[idx] = replacement;
          await Promise.race([
            replacement.readyPromise,
            delay(5_000, undefined, { ref: false }),
          ]).catch(() => undefined);
        }
        churnCursor = (churnCursor + 5) % Math.max(1, targetClients);
      }
    })();

    // Sample status every `sampleIntervalSeconds` until `soakSeconds` elapses.
    // Always stop and await background loops in `finally` even if a status probe fails.
    try {
      while (true) {
        const elapsedSec = (performance.now() - soakStartedAt) / 1000;
        if (elapsedSec >= soakSeconds) break;
        const waitMs = Math.min(
          sampleIntervalSeconds * 1000,
          Math.max(200, (soakSeconds - elapsedSec) * 1000),
        );
        await delay(waitMs);
        await captureSample((performance.now() - soakStartedAt) / 1000);
      }
    } finally {
      soakActive = false;
      soakAbort.abort();
      await Promise.allSettled([
        ...httpLoadWorkers,
        mutationWorker,
        sseChurnLoop,
      ]);
    }

    // Disconnect ALL SSE clients and confirm server drops activeStreams/activeUsers cleanly to 0.
    for (const c of clients) c.disconnect();
    await Promise.all(
      clients.map((c) =>
        Promise.race([c.closePromise, delay(3_000, undefined, { ref: false })]),
      ),
    );
    await delay(1_500);
    const postDrainStatus = await server.fetchStatus();

    // Compute warmup-adjusted regression slopes (skip initial ~33% warmup samples
    // on full soaks so V8's initial old-space page-commit step settles before
    // measuring steady-state RSS/heap slopes).
    const warmupSkip =
      samples.length >= 10
        ? Math.floor(samples.length * 0.33)
        : samples.length >= 6
          ? Math.floor(samples.length * 0.2)
          : 0;
    const steadySamples = samples.slice(warmupSkip);
    const firstSteady = steadySamples[0] ?? samples[0]!;
    const lastSteady =
      steadySamples[steadySamples.length - 1] ?? samples[samples.length - 1]!;

    const rssSlopeMiBPerMin = computeLinearSlopePerMinute(
      steadySamples.map((s) => ({ elapsedSec: s.elapsedSec, value: s.rssMiB })),
    );
    const heapUsedSlopeMiBPerMin = computeLinearSlopePerMinute(
      steadySamples.map((s) => ({
        elapsedSec: s.elapsedSec,
        value: s.heapUsedMiB,
      })),
    );
    const peakRssMiB = Math.max(...samples.map((s) => s.rssMiB));
    const peakHeapUsedMiB = Math.max(...samples.map((s) => s.heapUsedMiB));
    const maxEventLoopP95Ms = Math.max(...samples.map((s) => s.eventLoopP95Ms));
    const peakDbPoolTotal = Math.max(...samples.map((s) => s.dbPoolTotal));
    const peakDbPoolActive = Math.max(...samples.map((s) => s.dbPoolActive));
    const peakDbPoolWaiting = Math.max(...samples.map((s) => s.dbPoolWaiting));
    const dbPoolErrorsTotal = Math.max(
      0,
      ...samples.map((s) => s.dbPoolErrorsTotal),
      postDrainStatus.dbPool?.errorsTotal ?? 0,
    );
    const lockDagViolationsDetected = detectLockDagViolations(
      server.getLogs(),
    ).length;

    return {
      targetClients,
      connectedClients,
      connectDurationMs,
      activeStreamsReported: afterConnectStatus.sse.activeStreams,
      activeUsersReported: afterConnectStatus.sse.activeUsers,
      lockDagAssertEnabled,
      lockDagViolationsDetected,
      fanoutWaves,
      mutationFanoutWaves,
      reconnectWaves,
      pgDropResync,
      soak: {
        durationSeconds: soakSeconds,
        sampleIntervalSeconds,
        samples,
        backgroundRequestsSent,
        backgroundRequestErrors,
        backgroundMutationsSent,
        backgroundMutationErrors,
        backgroundFanoutsSent,
        warmupRssMiB: firstSteady.rssMiB,
        endRssMiB: lastSteady.rssMiB,
        peakRssMiB,
        rssDeltaMiB: roundMetric(lastSteady.rssMiB - firstSteady.rssMiB, 2),
        rssSlopeMiBPerMin,
        warmupHeapUsedMiB: firstSteady.heapUsedMiB,
        endHeapUsedMiB: lastSteady.heapUsedMiB,
        peakHeapUsedMiB,
        heapUsedDeltaMiB: roundMetric(
          lastSteady.heapUsedMiB - firstSteady.heapUsedMiB,
          2,
        ),
        heapUsedSlopeMiBPerMin,
        maxEventLoopP95Ms,
        peakDbPoolTotal,
        peakDbPoolActive,
        peakDbPoolWaiting,
        dbPoolErrorsTotal,
        postDrainSseActiveStreams: postDrainStatus.sse.activeStreams,
        postDrainSseActiveUsers: postDrainStatus.sse.activeUsers,
        postDrainRssMiB: bytesToMiB(postDrainStatus.runtime.memoryBytes.rss),
        postDrainHeapUsedMiB: bytesToMiB(
          postDrainStatus.runtime.memoryBytes.heapUsed,
        ),
      },
    };
  } finally {
    for (const c of clients) {
      c.disconnect();
    }
    await Promise.all(
      clients.map((c) =>
        Promise.race([c.closePromise, delay(2_000, undefined, { ref: false })]),
      ),
    );
  }
}
