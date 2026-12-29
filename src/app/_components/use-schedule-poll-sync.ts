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
import { dispatchLocalWorkspaceSseEvent } from "./use-workspace-realtime";

/** Active-tab revision-fingerprint poll interval (ms). */
export const SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS = 60_000;
/** Idle-tab adaptive ceiling (ms): backs off 60s -> 120s -> 300s when untouched. */
export const SCHEDULE_POLL_IDLE_MAX_INTERVAL_MS = 300_000;
/** User inactivity threshold before adaptive backoff begins (ms). */
const USER_IDLE_THRESHOLD_MS = 120_000;
const SCHEDULE_POLL_CHANNEL = "shbs-schedule-poll-v1";
const SCHEDULE_SSE_LOCK = "shbs-schedule-sse-leader-v1";
const SSE_RETRY_STEPS_MS = [30_000, 60_000, 120_000] as const;
const LOCK_FAILOVER_RETRY_MS = [30, 120, 300] as const;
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
/** Bounded randomized jitter range (ms) applied to broadcast SSE `change` frames to flatten thundering herds. */
export const SSE_CHANGE_JITTER_MIN_MS = 200;
export const SSE_CHANGE_JITTER_MAX_MS = 1_200;

const INTERVIEW_ONLY_SSE_MODELS = new Set([
  "interviews",
  "staff",
  "tutorApplication",
  "interviewAssignment",
  "interviewVote",
  "approvalRequest",
]);

const MEETING_ONLY_SSE_MODELS = new Set([
  "meetings",
  "tutorMeeting",
  "meetingAttendance",
]);

const RECURRING_ONLY_SSE_MODELS = new Set([
  "recurring",
  "pairing",
  "pairingGroup",
  "pairingTutee",
]);

/**
 * Decide whether an SSE `change` frame's comma-separated model payload can affect
 * this hook's fingerprint buckets. Always returns true for `*` overflow tokens,
 * empty/unknown payloads, or any agenda/calendar/account model (fail-open).
 */
export function isSseChangeRelevant(
  data: unknown,
  flags: {
    includeInterviews: boolean;
    includeMeetings: boolean;
    includeRecurringSchedule?: boolean;
  },
): boolean {
  if (typeof data !== "string") return true;
  const models = data
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  if (models.length === 0) return true;
  for (const model of models) {
    if (model === "*") return true;
    if (MEETING_ONLY_SSE_MODELS.has(model)) {
      if (flags.includeMeetings) return true;
      continue;
    }
    if (INTERVIEW_ONLY_SSE_MODELS.has(model)) {
      if (flags.includeInterviews) return true;
      continue;
    }
    if (RECURRING_ONLY_SSE_MODELS.has(model)) {
      if (flags.includeRecurringSchedule) return true;
      continue;
    }
    return true;
  }
  return false;
}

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
  | {
      type: "sse-status";
      live: boolean;
      leaseMs?: number;
      kind?: "ready" | "heartbeat" | "change" | "resync";
    }
  | { type: "sse-change"; key?: string; data?: string; immediate?: boolean }
  | { type: "sse-user-change"; data?: string }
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

  const effectiveIncludeRecurring = role === "tutor" && includeRecurringSchedule;
  const flagsRef = useRef({
    utils,
    includeInterviews,
    includeMeetings,
    includeRecurringSchedule: effectiveIncludeRecurring,
    suppressAgenda,
    suppressInterviews,
    suppressMeetings,
  });
  useEffect(() => {
    flagsRef.current = {
      utils,
      includeInterviews,
      includeMeetings,
      includeRecurringSchedule: effectiveIncludeRecurring,
      suppressAgenda,
      suppressInterviews,
      suppressMeetings,
    };
  }, [
    utils,
    includeInterviews,
    includeMeetings,
    effectiveIncludeRecurring,
    suppressAgenda,
    suppressInterviews,
    suppressMeetings,
  ]);

  const url = buildFingerprintUrl({
    role,
    includeRecurringSchedule: effectiveIncludeRecurring,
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
    // Track monotonic change generations separately from blind-gap catch-up so:
    // 1. Routine `sse-status: live=true` broadcasts never cancel jitter or cause
    //    redundant same-URL follower polls awaiting the leader's `fp`.
    // 2. A poll that started BEFORE a newer `change` frame never marks that newer
    //    change covered when it completes, preserving recovery on SSE disconnect.
    let changeGeneration = 0;
    let coveredChangeGeneration = 0;
    let lastChangeReceivedAt = 0;
    let sseReconnecting = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let changeJitterTimer: ReturnType<typeof setTimeout> | undefined;
    let sseRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let sseLivenessTimer: ReturnType<typeof setTimeout> | undefined;
    let followerLeaseTimer: ReturnType<typeof setTimeout> | undefined;
    let lockRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let lockRetryAttempt = 0;
    let eventSource: EventSource | null = null;
    let releaseLeaderLock: (() => void) | null = null;
    let leaderLockPromise: Promise<void> | null = null;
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

    const clearChangeJitter = () => {
      clearTimeout(changeJitterTimer);
      changeJitterTimer = undefined;
    };

    const scheduleJitteredChangePoll = () => {
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        changeJitterTimer !== undefined
      ) {
        return;
      }
      const jitterMs =
        SSE_CHANGE_JITTER_MIN_MS +
        Math.floor(
          Math.random() *
            (SSE_CHANGE_JITTER_MAX_MS - SSE_CHANGE_JITTER_MIN_MS + 1),
        );
      changeJitterTimer = setTimeout(() => {
        changeJitterTimer = undefined;
        if (!disposed && document.visibilityState !== "hidden") {
          void pollNow(true);
        }
      }, jitterMs);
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
        const opts = { cancelRefetch: false } as const;
        void f.utils.sessionPlanning?.agenda?.invalidate?.(undefined, undefined, opts);
        void f.utils.sessionPlanning?.history?.invalidate?.(undefined, undefined, opts);
        void f.utils.tutor?.datedRoomSchedule?.invalidate?.(undefined, undefined, opts);
      }
      if (next.calendar !== prev.calendar) {
        const opts = { cancelRefetch: false } as const;
        void f.utils.program?.schoolCalendar?.invalidate?.(undefined, undefined, opts);
        void f.utils.program?.calendar?.invalidate?.(undefined, undefined, opts);
        void f.utils.tutor?.datedRoomSchedule?.invalidate?.(undefined, undefined, opts);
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
      // Never suppress polls if the wall clock jumped backward behind `lastPollAtRef.current`.
      if (
        !force &&
        lastPollAtRef.current > 0 &&
        now >= lastPollAtRef.current &&
        now - lastPollAtRef.current < SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS * 0.8
      ) {
        const nextDelay = scheduleNext();
        if (nextDelay > 0) emitIdentityVerified(nextDelay);
        return;
      }
      clearTimeout(pollRetryTimer);
      pollRetryTimer = undefined;
      clearChangeJitter();
      inFlight = true;
      const pollStartedAt = Date.now();
      const pollStartChangeGen = changeGeneration;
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
          coveredChangeGeneration = changeGeneration;
          clearChangeJitter();
          clearPollRetry();
          window.dispatchEvent(new Event("session-identity-invalidated"));
          return;
        }
        if (response.status === 304) {
          lastPollAtRef.current = Date.now();
          verifiedLive = true;
          coveredChangeGeneration = Math.max(
            coveredChangeGeneration,
            pollStartChangeGen,
          );
          if (changeGeneration <= coveredChangeGeneration) {
            needsCatchUpPoll = false;
          }
          clearPollRetry();
          if (channel && previousRef.current) {
            try {
              const payload: BroadcastPayload = {
                type: "fp",
                key: url,
                fp: previousRef.current,
                etag: etagRef.current,
                at: pollStartedAt,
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
        coveredChangeGeneration = Math.max(
          coveredChangeGeneration,
          pollStartChangeGen,
        );
        if (changeGeneration <= coveredChangeGeneration) {
          needsCatchUpPoll = false;
        }
        clearPollRetry();
        applyFingerprint(parsed);
        if (channel) {
          try {
            const payload: BroadcastPayload = {
              type: "fp",
              key: url,
              fp: parsed,
              etag: etagRef.current,
              at: pollStartedAt,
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

    const clearLockRetry = () => {
      clearTimeout(lockRetryTimer);
      lockRetryTimer = undefined;
      lockRetryAttempt = 0;
    };

    const clearFollowerLease = () => {
      clearTimeout(followerLeaseTimer);
      followerLeaseTimer = undefined;
      followerSseLive = false;
    };

    const stopSse = (broadcastOffline = true, onAfterAnnounce?: () => void) => {
      clearChangeJitter();
      clearTimeout(sseRetryTimer);
      sseRetryTimer = undefined;
      clearTimeout(sseLivenessTimer);
      sseLivenessTimer = undefined;
      clearLockRetry();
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
      const lockPromise = leaderLockPromise;
      leaderLockPromise = null;
      // Release the leader lock BEFORE notifying sibling tabs, and wait for the
      // Web Locks promise to settle so followers never lose `{ ifAvailable: true }`.
      if (releaseLeaderLock) {
        const release = releaseLeaderLock;
        releaseLeaderLock = null;
        release();
      }
      const finish = () => {
        if (wasLeaderLive && broadcastOffline) {
          postChannel({ type: "sse-status", live: false });
        }
        onAfterAnnounce?.();
      };
      if (wasLeaderLive && broadcastOffline && lockPromise) {
        void lockPromise.finally(finish);
      } else {
        finish();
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

      const onVerifiedServerFrame = (
        kind: "ready" | "heartbeat" | "change" | "resync",
      ) => {
        if (disposed || eventSource !== es) return;
        clearFollowerLease();
        clearLockRetry();
        sseRetryStep = 0;
        leaderSseLive = true;
        clearTimeout(timer);
        timer = undefined;
        armServerLivenessWatchdog();
        postChannel({
          type: "sse-status",
          live: true,
          leaseMs: SSE_FOLLOWER_LEASE_MS,
          kind,
        });
        // Heartbeats flow over an already-open socket without re-sending browser
        // cookies; only the initial cookie-authenticated `ready` handshake (or a
        // real HTTP fingerprint poll) should defer `/api/session-identity` checks.
        if (kind === "ready" && document.visibilityState !== "hidden") {
          emitIdentityVerified(SSE_IDENTITY_VERIFIED_BASE_MS);
        }
      };

      es.addEventListener("ready", () => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame("ready");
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
      es.addEventListener("heartbeat", () => onVerifiedServerFrame("heartbeat"));
      es.addEventListener("change", (event: Event) => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame("change");
        const data = (event as MessageEvent<unknown> | undefined)?.data;
        const dataStr = typeof data === "string" ? data : undefined;
        postChannel({
          type: "sse-change",
          key: url,
          ...(dataStr !== undefined ? { data: dataStr } : {}),
        });
        if (dataStr && !channel) {
          const tokens = dataStr.split(",").map((token) => token.trim());
          if (tokens.includes("*") || tokens.includes("staff")) {
            dispatchLocalWorkspaceSseEvent({ type: "staff-change" });
          }
        }
        if (!isSseChangeRelevant(data, flagsRef.current)) return;
        changeGeneration += 1;
        lastChangeReceivedAt = Date.now();
        scheduleJitteredChangePoll();
      });
      es.addEventListener("user-change", (event: Event) => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame("change");
        const data = (event as MessageEvent<unknown> | undefined)?.data;
        const dataStr = typeof data === "string" ? data : "";
        const topics = dataStr
          .split(",")
          .map((token) => token.trim())
          .filter(Boolean);
        if (!topics.length) return;
        if (channel) {
          postChannel({ type: "sse-user-change", data: dataStr });
        } else {
          dispatchLocalWorkspaceSseEvent({ type: "user-change", topics });
        }
      });
      es.addEventListener("resync", () => {
        if (disposed || eventSource !== es) return;
        onVerifiedServerFrame("resync");
        clearChangeJitter();
        changeGeneration += 1;
        lastChangeReceivedAt = Date.now();
        needsCatchUpPoll = true;
        if (channel) {
          postChannel({
            type: "sse-change",
            key: url,
            data: "*",
            immediate: true,
          });
        } else {
          dispatchLocalWorkspaceSseEvent({ type: "resync" });
        }
        void pollNow(true);
      });
      es.addEventListener("auth-revoked", () => {
        if (disposed || eventSource !== es) return;
        postChannel({ type: "sse-auth-revoked" });
        stopSse(false);
        window.dispatchEvent(new Event("session-identity-invalidated"));
      });
      es.onerror = () => {
        if (disposed || eventSource !== es) return;
        if (changeGeneration > coveredChangeGeneration) {
          needsCatchUpPoll = true;
        }
        const alreadyNeededCatchUp = needsCatchUpPoll;
        // Mark an interrupted stream so reconnecting (`ready`) reconciles any
        // server changes missed while SSE was offline, even if a fallback poll
        // ran earlier during the outage or before the 60s poll interval elapsed.
        sseReconnecting = true;
        stopSse();
        if (alreadyNeededCatchUp && inFlight) {
          pendingResync = true;
        } else if (alreadyNeededCatchUp && !inFlight && !pollRetryTimer) {
          void pollNow(true);
        } else if (!timer) {
          scheduleNext();
        }
        scheduleSseReconnect();
      };
    };

    const scheduleFailoverRetry = () => {
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        leaderSseLive ||
        followerSseLive ||
        lockRetryTimer !== undefined ||
        lockRetryAttempt >= LOCK_FAILOVER_RETRY_MS.length
      ) {
        return;
      }
      const delay = LOCK_FAILOVER_RETRY_MS[lockRetryAttempt++]!;
      lockRetryTimer = setTimeout(() => {
        lockRetryTimer = undefined;
        if (
          !disposed &&
          document.visibilityState !== "hidden" &&
          !leaderSseLive &&
          !followerSseLive
        ) {
          startSseIfLeader(true);
        }
      }, delay);
    };

    const startSseIfLeader = (retryOnContention = false) => {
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
        const pending = locks
          .request(SCHEDULE_SSE_LOCK, { ifAvailable: true }, (lock) => {
            if (!lock || disposed || document.visibilityState === "hidden") {
              if (!lock && retryOnContention) {
                scheduleFailoverRetry();
              }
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
        leaderLockPromise = pending;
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
              clearLockRetry();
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
                if (changeGeneration > coveredChangeGeneration) {
                  needsCatchUpPoll = true;
                }
                sseReconnecting = true;
                void pollNow(true);
                startSseIfLeader(true);
              }, leaseMs);
              if (msg.kind === "ready") {
                emitIdentityVerified(Math.max(leaseMs - 15_000, 0));
              }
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
              if (wasFollowerLive) sseReconnecting = true;
              if (changeGeneration > coveredChangeGeneration) {
                needsCatchUpPoll = true;
              }
              if (needsCatchUpPoll) {
                // Leader closed/failed before broadcasting the changed fingerprint.
                void pollNow(true);
              } else {
                scheduleNext();
              }
              startSseIfLeader(true);
            }
            return;
          }
          if (msg.type === "sse-change") {
            if (
              !msg.immediate &&
              !isSseChangeRelevant(msg.data, flagsRef.current)
            ) {
              return;
            }
            if (msg.immediate) {
              changeGeneration += 1;
              lastChangeReceivedAt = Date.now();
              needsCatchUpPoll = true;
              if (msg.key && msg.key === url) return;
              clearChangeJitter();
              void pollNow(true);
              return;
            }
            // Mark an ordinary pending change generation so hidden tabs returning
            // to foreground or followers whose leader closes mid-poll still reconcile,
            // without causing routine `sse-status: live=true` broadcasts to cancel jitter.
            changeGeneration += 1;
            lastChangeReceivedAt = Date.now();
            if (msg.key && msg.key === url) return;
            scheduleJitteredChangePoll();
            return;
          }
          if (msg.type !== "fp" || msg.key !== url || !msg.fp) return;
          if (typeof msg.at === "number" && msg.at < lastPollAtRef.current) {
            return;
          }
          if (typeof msg.at === "number" && msg.at > lastPollAtRef.current) {
            lastPollAtRef.current = msg.at;
          }
          if (msg.etag) etagRef.current = msg.etag;
          applyFingerprint(msg.fp);
          // Do not clear blind-interval flags while hidden: if the leader closes
          // before this tab becomes visible, returning visible must still reconcile.
          if (document.visibilityState === "hidden") return;
          const coversPendingChange =
            changeGeneration <= coveredChangeGeneration ||
            (typeof msg.at === "number" && msg.at >= lastChangeReceivedAt);
          if (coversPendingChange) {
            clearPollRetry();
            coveredChangeGeneration = changeGeneration;
            clearChangeJitter();
            needsCatchUpPoll = false;
            sseReconnecting = false;
          }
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
        clearChangeJitter();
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
        coveredChangeGeneration = changeGeneration;
        sseReconnecting = false;
        return;
      }
      const now = Date.now();
      lastActivityAtRef.current = now;
      idleStepRef.current = 0;
      startSseIfLeader();
      if (
        needsCatchUpPoll ||
        now < lastPollAtRef.current ||
        now - lastPollAtRef.current >= SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS
      ) {
        if (!inFlight) {
          void pollNow(true);
        }
      } else {
        scheduleNext();
      }
    };

    const onOnline = () => {
      if (disposed || document.visibilityState === "hidden") return;
      sseRetryStep = 0;
      clearTimeout(sseRetryTimer);
      sseRetryTimer = undefined;
      startSseIfLeader(true);
      if (!inFlight) {
        void pollNow(true);
      }
    };

    // Establish baseline fingerprint once on mount/panel return and open 1 leader SSE stream.
    void pollNow(lastPollAtRef.current > 0);
    startSseIfLeader();
    window.addEventListener("pointerdown", onActivity, { passive: true });
    window.addEventListener("keydown", onActivity, { passive: true });
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      disposed = true;
      pendingResync = false;
      needsCatchUpPoll = false;
      coveredChangeGeneration = changeGeneration;
      clearTimeout(timer);
      clearPollRetry();
      clearChangeJitter();
      clearFollowerLease();
      const chToClose = channel;
      stopSse(true, () => {
        if (chToClose) {
          try {
            chToClose.close();
          } catch {
            // Ignore close errors.
          }
        }
      });
      controller?.abort();
      window.removeEventListener("pointerdown", onActivity);
      window.removeEventListener("keydown", onActivity);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, url]);
}
