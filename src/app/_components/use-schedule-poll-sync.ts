"use client";

import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  type ReactNode,
} from "react";
import { api } from "~/trpc/react";

/** Active-tab revision-fingerprint poll interval (ms). */
export const SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS = 60_000;
/** Idle-tab adaptive ceiling (ms): backs off 60s -> 120s -> 300s when untouched. */
export const SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS = 300_000;
/** User inactivity threshold before adaptive backoff begins (ms). */
const USER_IDLE_THRESHOLD_MS = 120_000;
const SCHEDULE_POLL_CHANNEL = "shbs-schedule-poll-v1";
const SCHEDULE_SSE_LOCK = "shbs-schedule-sse-leader-v1";
const SSE_RETRY_STEPS_MS = [30_000, 60_000, 120_000] as const;
const SSE_POLL_RETRY_STEPS_MS = [5_000, 15_000, 30_000, 60_000] as const;
/** Initial retry delay (ms) after a failed fingerprint poll while SSE is live. */
export const SSE_POLL_RETRY_BASE_MS = SSE_POLL_RETRY_STEPS_MS[0];
/**
 * Server emits named `event: heartbeat` frames every 50s. If no server frame
 * arrives within 2.5x that cadence, treat the SSE stream as half-open/dead,
 * stop suppressing session-identity checks, and fall back to polling.
 */
export const SSE_SERVER_HEARTBEAT_TIMEOUT_MS = 125_000;
/**
 * Follower lease duration for a remote leader's live SSE stream. Renewed only
 * when the leader forwards an actual server liveness frame (`ready`/`heartbeat`/
 * `change`/`resync`), so a crashed or hung leader never freezes followers.
 */
export const SSE_FOLLOWER_LEASE_MS = 130_000;
const SSE_IDENTITY_VERIFIED_BASE_MS = SSE_SERVER_HEARTBEAT_TIMEOUT_MS - 15_000;

const WorkspacePanelVisibilityContext = createContext(true);

/** Lets tab-container workspaces (e.g. `TutorWorkspace`) pause polling in hidden panels. */
export function WorkspacePanelVisibilityProvider({
  visible,
  children,
}: {
  visible: boolean;
  children: ReactNode;
}) {
  return createElement(
    WorkspacePanelVisibilityContext.Provider,
    { value: visible },
    children,
  );
}

export function useWorkspacePanelVisible(): boolean {
  return useContext(WorkspacePanelVisibilityContext);
}

type PollFingerprint = {
  agenda: string;
  calendar: string;
  interviews?: string;
  meetings?: string;
};

type BroadcastPayload =
  | {
      type: "fp";
      key: string;
      fp: PollFingerprint;
      etag: string | null;
      at: number;
    }
  | { type: "sse-status"; live: boolean; leaseMs?: number }
  | { type: "sse-change"; key?: string }
  | { type: "sse-auth-revoked" };

function buildFingerprintUrl({
  role,
  includeRecurringSchedule,
  includeInterviews,
  includeMeetings,
}: {
  role: "tutor" | "tutee";
  includeRecurringSchedule: boolean;
  includeInterviews: boolean;
  includeMeetings: boolean;
}): string {
  const params = new URLSearchParams({ role });
  if (includeRecurringSchedule) params.set("r", "1");
  if (includeInterviews) params.set("i", "1");
  if (includeMeetings) params.set("m", "1");
  return `/api/schedule-fingerprint?${params.toString()}`;
}

function parseCompactFingerprint(raw: unknown): PollFingerprint | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.a !== "string" || typeof obj.c !== "string") return null;
  return {
    agenda: obj.a,
    calendar: obj.c,
    ...(typeof obj.i === "string" ? { interviews: obj.i } : {}),
    ...(typeof obj.m === "string" ? { meetings: obj.m } : {}),
  };
}

/**
 * Adaptive, cross-tab-coalesced revision-fingerprint poller per visible schedule tab.
 *
 * - Uses `/api/schedule-fingerprint` with HTTP `ETag` / `If-None-Match` so unchanged
 *   polls return `304 Not Modified` (0-byte body).
 * - Backs off adaptively from 60s -> 120s -> 300s when the tab is untouched, and
 *   resumes immediately on pointer/key interaction or returning to the panel/tab.
 * - Shares fresh fingerprints across sibling browser tabs via `BroadcastChannel` so
 *   multiple open tabs make at most 1 poll instead of N.
 * - Coalesces live identity verification with `TRPCReactProvider` to suppress redundant
 *   `/api/session-identity` heartbeats while still invalidating immediately on 401.
 */
export function useSchedulePollSync({
  role,
  includeRecurringSchedule = false,
  includeInterviews = false,
  includeMeetings = false,
  enabled = true,
  suppressAgenda = false,
  suppressInterviews = false,
  suppressMeetings = false,
}: {
  role: "tutor" | "tutee";
  includeRecurringSchedule?: boolean;
  includeInterviews?: boolean;
  includeMeetings?: boolean;
  enabled?: boolean;
  suppressAgenda?: boolean;
  suppressInterviews?: boolean;
  suppressMeetings?: boolean;
}) {
  const panelVisible = useWorkspacePanelVisible();
  const active = enabled && panelVisible;
  const utils = typeof api.useUtils === "function" ? api.useUtils() : undefined;

  const previousRef = useRef<PollFingerprint | undefined>(undefined);
  const etagRef = useRef<string | null>(null);
  const lastPollAtRef = useRef<number>(0);
  const lastActivityAtRef = useRef<number>(0);
  const idleStepRef = useRef<number>(0);
  const activeUrlRef = useRef<string | null>(null);

  const flagsRef = useRef({
    utils,
    includeInterviews,
    includeMeetings,
    suppressAgenda,
    suppressInterviews,
    suppressMeetings,
  });
  useEffect(() => {
    flagsRef.current = {
      utils,
      includeInterviews,
      includeMeetings,
      suppressAgenda,
      suppressInterviews,
      suppressMeetings,
    };
  }, [
    utils,
    includeInterviews,
    includeMeetings,
    suppressAgenda,
    suppressInterviews,
    suppressMeetings,
  ]);

  const url = buildFingerprintUrl({
    role,
    includeRecurringSchedule,
    includeInterviews,
    includeMeetings,
  });

  useEffect(() => {
    if (activeUrlRef.current !== url) {
      activeUrlRef.current = url;
      etagRef.current = null;
      previousRef.current = undefined;
      lastPollAtRef.current = 0;
    }
    if (!active || typeof window === "undefined" || typeof fetch !== "function") {
      return;
    }
    if (lastActivityAtRef.current === 0) {
      lastActivityAtRef.current = Date.now();
    }

    let disposed = false;
    let inFlight = false;
    let pendingResync = false;
    let needsCatchUpPoll = false;
    let sseReconnecting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let sseRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let sseLivenessTimer: ReturnType<typeof setTimeout> | undefined;
    let followerLeaseTimer: ReturnType<typeof setTimeout> | undefined;
    let eventSource: EventSource | null = null;
    let releaseLeaderLock: (() => void) | null = null;
    let leaderSseLive = false;
    let followerSseLive = false;
    let sseRetryStep = 0;
    let pollRetryStep = 0;
    let controller: AbortController | undefined;
    let channel: BroadcastChannel | null = null;

    const clearPollRetry = () => {
      clearTimeout(pollRetryTimer);
      pollRetryTimer = undefined;
      pollRetryStep = 0;
    };

    const isSseLive = () => leaderSseLive || followerSseLive;

    const postChannel = (payload: BroadcastPayload) => {
      if (!channel) return;
      try {
        channel.postMessage(payload);
      } catch {
        // Ignore BroadcastChannel closed/unsupported errors.
      }
    };

    const applyFingerprint = (next: PollFingerprint) => {
      const prev = previousRef.current;
      previousRef.current = next;
      const f = flagsRef.current;
      if (!prev || !f.utils) return;

      if (next.agenda !== prev.agenda && !f.suppressAgenda) {
        void f.utils.sessionPlanning?.agenda?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
        void f.utils.sessionPlanning?.history?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
      }
      if (next.calendar !== prev.calendar) {
        void f.utils.program?.schoolCalendar?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
        void f.utils.program?.calendar?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
      }
      if (
        f.includeInterviews &&
        next.interviews !== undefined &&
        prev.interviews !== undefined &&
        next.interviews !== prev.interviews &&
        !f.suppressInterviews
      ) {
        void f.utils.personalSchedule?.interviews?.invalidate?.(
          undefined,
          undefined,
          { cancelRefetch: false },
        );
        void f.utils.tutor?.myInterviews?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
      }
      if (
        f.includeMeetings &&
        next.meetings !== undefined &&
        prev.meetings !== undefined &&
        next.meetings !== prev.meetings &&
        !f.suppressMeetings
      ) {
        void f.utils.personalSchedule?.meetings?.invalidate?.(
          undefined,
          undefined,
          { cancelRefetch: false },
        );
        void f.utils.personalSchedule?.meetingDetail?.invalidate?.(
          undefined,
          undefined,
          { cancelRefetch: false },
        );
        void f.utils.tutor?.myMeetings?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
        void f.utils.tutor?.meetingPeriods?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
        void f.utils.tutor?.meetingRecords?.invalidate?.(undefined, undefined, {
          cancelRefetch: false,
        });
      }
    };

    const peekDelayMs = (advance: boolean) => {
      const now = Date.now();
      if (now - lastActivityAtRef.current < USER_IDLE_THRESHOLD_MS) {
        if (advance) idleStepRef.current = 0;
        return SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS;
      }
      const steps = [
        SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS * 2,
        SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS,
      ];
      const idx = Math.min(idleStepRef.current, steps.length - 1);
      if (advance) {
        idleStepRef.current = Math.min(idleStepRef.current + 1, steps.length - 1);
      }
      return steps[idx]!;
    };

    const emitIdentityVerified = (nextPollDelayMs: number) => {
      const deferMs = Math.min(
        Math.max(nextPollDelayMs + 15_000, SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS),
        SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS + 15_000,
      );
      window.dispatchEvent(
        new CustomEvent("session-identity-verified", { detail: { deferMs } }),
      );
    };

    const scheduleNext = () => {
      clearTimeout(timer);
      timer = undefined;
      if (disposed || document.visibilityState === "hidden" || isSseLive()) return 0;
      const delay = peekDelayMs(true);
      timer = setTimeout(() => {
        timer = undefined;
        void pollNow();
      }, delay);
      return delay;
    };

    const pollNow = async (force = false) => {
      if (disposed || document.visibilityState === "hidden") {
        return;
      }
      if (inFlight) {
        if (force) pendingResync = true;
        return;
      }
      const now = Date.now();
      // If a sibling tab broadcast a fresh fingerprint within the active window, skip our own HTTP poll.
      if (
        !force &&
        lastPollAtRef.current > 0 &&
        now - lastPollAtRef.current < SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS * 0.8
      ) {
        const nextDelay = scheduleNext();
        if (nextDelay > 0) emitIdentityVerified(nextDelay);
        return;
      }
      clearTimeout(pollRetryTimer);
      pollRetryTimer = undefined;
      inFlight = true;
      const localController = new AbortController();
      controller = localController;
      let verifiedLive = false;
      let unauthorized = false;
      let pollFailed = false;
      try {
        const response = await fetch(url, {
          cache: "no-store",
          signal: localController.signal,
          ...(etagRef.current
            ? { headers: { "If-None-Match": etagRef.current } }
            : {}),
        });
        if (disposed || localController.signal.aborted) return;
        if (response.status === 401) {
          unauthorized = true;
          needsCatchUpPoll = false;
          clearPollRetry();
          window.dispatchEvent(new Event("session-identity-invalidated"));
          return;
        }
        if (response.status === 304) {
          lastPollAtRef.current = Date.now();
          verifiedLive = true;
          needsCatchUpPoll = false;
          clearPollRetry();
          if (channel && previousRef.current) {
            try {
              const payload: BroadcastPayload = {
                type: "fp",
                key: url,
                fp: previousRef.current,
                etag: etagRef.current,
                at: lastPollAtRef.current,
              };
              channel.postMessage(payload);
            } catch {
              // Ignore BroadcastChannel closed/unsupported errors.
            }
          }
          return;
        }
        if (!response.ok) {
          pollFailed = true;
          return;
        }
        const parsed = parseCompactFingerprint(await response.json());
        if (disposed || localController.signal.aborted) return;
        if (!parsed) {
          pollFailed = true;
          return;
        }
        const etag = response.headers?.get?.("etag") ?? null;
        if (etag) etagRef.current = etag;
        lastPollAtRef.current = Date.now();
        verifiedLive = true;
        needsCatchUpPoll = false;
        clearPollRetry();
        applyFingerprint(parsed);
        if (channel) {
          try {
            const payload: BroadcastPayload = {
              type: "fp",
              key: url,
              fp: parsed,
              etag: etagRef.current,
              at: lastPollAtRef.current,
            };
            channel.postMessage(payload);
          } catch {
            // Ignore BroadcastChannel closed/unsupported errors.
          }
        }
      } catch {
        // Ignore transient network errors; retry cleanly on the next tick/backoff.
        if (!disposed && !localController.signal.aborted) {
          pollFailed = true;
        }
      } finally {
        if (controller === localController) {
          inFlight = false;
          controller = undefined;
        }
        if (disposed || localController.signal.aborted) return;
        if (pollFailed && (force || needsCatchUpPoll)) {
          needsCatchUpPoll = true;
        }
        const shouldResync = pendingResync;
        pendingResync = false;
        const isHidden = () => document.visibilityState === "hidden";
        if (shouldResync && !unauthorized && !isHidden()) {
          if (verifiedLive) {
            emitIdentityVerified(
              isSseLive()
                ? SSE_IDENTITY_VERIFIED_BASE_MS
                : peekDelayMs(false),
            );
          }
          void pollNow(true);
        } else if (pollFailed && !unauthorized && !isHidden() && isSseLive()) {
          // While SSE is live, scheduleNext() is intentionally suppressed, so a
          // transient 5xx/network failure must schedule an explicit bounded retry.
          const retryMs =
            SSE_POLL_RETRY_STEPS_MS[
              Math.min(pollRetryStep, SSE_POLL_RETRY_STEPS_MS.length - 1)
            ]!;
          pollRetryStep = Math.min(
            pollRetryStep + 1,
            SSE_POLL_RETRY_STEPS_MS.length - 1,
          );
          clearTimeout(pollRetryTimer);
          pollRetryTimer = setTimeout(() => {
            pollRetryTimer = undefined;
            if (!disposed && document.visibilityState !== "hidden") {
              void pollNow(true);
            }
          }, retryMs);
        } else {
          const nextDelay = scheduleNext();
          if (verifiedLive) {
            emitIdentityVerified(
              nextDelay > 0
                ? nextDelay
                : isSseLive()
                  ? SSE_IDENTITY_VERIFIED_BASE_MS
                  : peekDelayMs(false),
            );
          }
        }
      }
    };

    const clearFollowerLease = () => {
      clearTimeout(followerLeaseTimer);
      followerLeaseTimer = undefined;
      followerSseLive = false;
    };

    const stopSse = (broadcastOffline = true) => {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = undefined;
      clearTimeout(sseLivenessTimer);
      sseLivenessTimer = undefined;
      if (eventSource) {
        try {
          eventSource.close();
        } catch {
          // Ignore close errors.
        }
        eventSource = null;
      }
      const wasLeaderLive = leaderSseLive;
      leaderSseLive = false;
      // Release the leader lock BEFORE notifying sibling tabs so followers can
      // acquire leadership immediately upon receiving `sse-status: live=false`.
      if (releaseLeaderLock) {
        const release = releaseLeaderLock;
        releaseLeaderLock = null;
        release();
      }
      if (wasLeaderLive && broadcastOffline) {
        postChannel({ type: "sse-status", live: false });
      }
    };

    const scheduleSseReconnect = () => {
      clearTimeout(sseRetryTimer);
      const retryMs =
        SSE_RETRY_STEPS_MS[Math.min(sseRetryStep, SSE_RETRY_STEPS_MS.length - 1)]!;
      sseRetryStep = Math.min(sseRetryStep + 1, SSE_RETRY_STEPS_MS.length - 1);
      sseRetryTimer = setTimeout(() => {
        if (!disposed && document.visibilityState !== "hidden") {
          startSseIfLeader();
        }
      }, retryMs);
    };

    const openLeaderSse = () => {
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        typeof EventSource !== "function" ||
        eventSource
      ) {
        return;
      }
      const es = new EventSource("/api/schedule-events");
      eventSource = es;

      const armServerLivenessWatchdog = () => {
        clearTimeout(sseLivenessTimer);
        sseLivenessTimer = setTimeout(() => {
          if (disposed || eventSource !== es) return;
          // No server frame arrived within the heartbeat window: treat as a
          // half-open TCP/proxy stream, stop suppressing session checks, and
          // resume polling immediately while scheduling SSE reconnect.
          sseReconnecting = true;
          stopSse();
          void pollNow(true);
          scheduleSseReconnect();
        }, SSE_SERVER_HEARTBEAT_TIMEOUT_MS);
      };

      // Arm immediately so even a hung initial handshake falls back to polling.
      armServerLivenessWatchdog();

      const onVerifiedServerFrame = () => {
        if (disposed || eventSource !== es) return;
        clearFollowerLease();
        sseRetryStep = 0;
        leaderSseLive = true;
        clearTimeout(timer);
        timer = undefined;
        armServerLivenessWatchdog();
        postChannel({
          type: "sse-status",
          live: true,
          leaseMs: SSE_FOLLOWER_LEASE_MS,
        });
        if (document.visibilityState !== "hidden") {
          emitIdentityVerified(SSE_IDENTITY_VERIFIED_BASE_MS);
        }
      };

      es.addEventListener("ready", () => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame();
        const wasReconnecting = sseReconnecting;
        if (wasReconnecting) {
          sseReconnecting = false;
          needsCatchUpPoll = true;
        }
        // When reconnecting after an offline gap, queue a resync even if a
        // pre-reconnect poll is still in flight (its DB snapshot predates ready).
        if (
          (wasReconnecting && !pollRetryTimer) ||
          (needsCatchUpPoll && !inFlight && !pollRetryTimer)
        ) {
          void pollNow(true);
        }
      });
      es.addEventListener("heartbeat", onVerifiedServerFrame);
      const onServerPush = () => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame();
        needsCatchUpPoll = true;
        postChannel({ type: "sse-change", key: url });
        void pollNow(true);
      };
      es.addEventListener("change", onServerPush);
      es.addEventListener("resync", onServerPush);
      es.addEventListener("auth-revoked", () => {
        if (disposed || eventSource !== es) return;
        postChannel({ type: "sse-auth-revoked" });
        stopSse(false);
        window.dispatchEvent(new Event("session-identity-invalidated"));
      });
      es.onerror = () => {
        if (disposed || eventSource !== es) return;
        const alreadyNeededCatchUp = needsCatchUpPoll;
        // Mark an interrupted stream so reconnecting (`ready`) reconciles any
        // server changes missed while SSE was offline, even if a fallback poll
        // ran earlier during the outage or before the 60s poll interval elapsed.
        sseReconnecting = true;
        stopSse();
        if (alreadyNeededCatchUp && !inFlight && !pollRetryTimer) {
          void pollNow(true);
        } else if (!timer) {
          scheduleNext();
        }
        scheduleSseReconnect();
      };
    };

    const startSseIfLeader = () => {
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        typeof EventSource !== "function" ||
        eventSource ||
        releaseLeaderLock
      ) {
        return;
      }
      const locks = navigator.locks;
      if (locks && typeof locks.request === "function") {
        void locks
          .request(SCHEDULE_SSE_LOCK, { ifAvailable: true }, (lock) => {
            if (!lock || disposed || document.visibilityState === "hidden") {
              return;
            }
            return new Promise<void>((resolve) => {
              releaseLeaderLock = resolve;
              openLeaderSse();
              if (!eventSource && releaseLeaderLock === resolve) {
                releaseLeaderLock = null;
                resolve();
              }
            });
          })
          .catch(() => {
            openLeaderSse();
          });
      } else {
        openLeaderSse();
      }
    };

    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(SCHEDULE_POLL_CHANNEL);
        channel.onmessage = (event: MessageEvent<unknown>) => {
          const msg = event.data as Partial<BroadcastPayload> | null;
          if (!msg || disposed) return;
          if (msg.type === "sse-auth-revoked") {
            clearFollowerLease();
            stopSse();
            window.dispatchEvent(new Event("session-identity-invalidated"));
            return;
          }
          if (msg.type === "sse-status" && typeof msg.live === "boolean") {
            if (eventSource || document.visibilityState === "hidden") return;
            if (msg.live) {
              followerSseLive = true;
              clearTimeout(timer);
              timer = undefined;
              clearTimeout(followerLeaseTimer);
              const leaseMs =
                typeof msg.leaseMs === "number" &&
                Number.isFinite(msg.leaseMs) &&
                msg.leaseMs > 0
                  ? Math.min(msg.leaseMs, SSE_FOLLOWER_LEASE_MS)
                  : SSE_FOLLOWER_LEASE_MS;
              followerLeaseTimer = setTimeout(() => {
                if (disposed || eventSource || !followerSseLive) return;
                // Leader stopped renewing its server-backed heartbeat lease
                // (e.g. crashed tab or dead SSE): resume polling immediately and re-elect.
                followerSseLive = false;
                followerLeaseTimer = undefined;
                sseReconnecting = true;
                void pollNow(true);
                startSseIfLeader();
              }, leaseMs);
              emitIdentityVerified(Math.max(leaseMs - 15_000, 0));
              const wasReconnecting = sseReconnecting;
              if (wasReconnecting) {
                sseReconnecting = false;
                needsCatchUpPoll = true;
              }
              if (
                (wasReconnecting && !pollRetryTimer) ||
                (needsCatchUpPoll && !inFlight && !pollRetryTimer)
              ) {
                void pollNow(true);
              }
            } else {
              const wasFollowerLive = followerSseLive;
              clearFollowerLease();
              if (needsCatchUpPoll) {
                // Leader closed/failed before broadcasting the changed fingerprint.
                void pollNow(true);
              } else {
                if (wasFollowerLive) sseReconnecting = true;
                scheduleNext();
              }
              startSseIfLeader();
            }
            return;
          }
          if (msg.type === "sse-change") {
            // Mark catch-up pending so hidden tabs returning to foreground and
            // same-URL followers whose leader closes mid-poll never drop updates.
            needsCatchUpPoll = true;
            if (msg.key && msg.key === url) return;
            void pollNow(true);
            return;
          }
          if (msg.type !== "fp" || msg.key !== url || !msg.fp) return;
          clearPollRetry();
          if (typeof msg.at === "number" && msg.at > lastPollAtRef.current) {
            lastPollAtRef.current = msg.at;
          }
          if (msg.etag) etagRef.current = msg.etag;
          applyFingerprint(msg.fp);
          // Do not clear blind-interval flags while hidden: if the leader closes
          // before this tab becomes visible, returning visible must still reconcile.
          if (document.visibilityState === "hidden") return;
          needsCatchUpPoll = false;
          sseReconnecting = false;
          const nextDelay = scheduleNext();
          emitIdentityVerified(
            nextDelay > 0 ? nextDelay : SSE_IDENTITY_VERIFIED_BASE_MS,
          );
        };
      } catch {
        channel = null;
      }
    }

    const onActivity = () => {
      const now = Date.now();
      const wasIdle = now - lastActivityAtRef.current >= USER_IDLE_THRESHOLD_MS;
      lastActivityAtRef.current = now;
      idleStepRef.current = 0;
      if (
        !isSseLive() &&
        wasIdle &&
        now - lastPollAtRef.current >= SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS
      ) {
        void pollNow(true);
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timer);
        timer = undefined;
        clearTimeout(pollRetryTimer);
        pollRetryTimer = undefined;
        pendingResync = false;
        // Abort any in-flight poll from before hiding so its stale response
        // cannot clear `needsCatchUpPoll` after the stream was closed.
        if (controller) {
          const pending = controller;
          controller = undefined;
          inFlight = false;
          pending.abort();
        }
        clearFollowerLease();
        stopSse();
        // Closing SSE while hidden creates a blind interval; require one
        // catch-up fingerprint poll upon returning visible even if reconnect
        // delivers `ready` before the 60s polling interval.
        needsCatchUpPoll = true;
        sseReconnecting = false;
        return;
      }
      lastActivityAtRef.current = Date.now();
      idleStepRef.current = 0;
      startSseIfLeader();
      if (
        needsCatchUpPoll ||
        Date.now() - lastPollAtRef.current >= SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS
      ) {
        if (!inFlight) {
          void pollNow(true);
        }
      } else {
        scheduleNext();
      }
    };

    // Establish baseline fingerprint once on mount/panel return and open 1 leader SSE stream.
    void pollNow(lastPollAtRef.current > 0);
    startSseIfLeader();
    window.addEventListener("pointerdown", onActivity, { passive: true });
    window.addEventListener("keydown", onActivity, { passive: true });
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      disposed = true;
      pendingResync = false;
      needsCatchUpPoll = false;
      clearTimeout(timer);
      clearPollRetry();
      clearFollowerLease();
      stopSse();
      controller?.abort();
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore close errors.
        }
      }
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("keydown", onActivity);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, url]);
}
