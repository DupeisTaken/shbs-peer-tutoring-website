"use client";

import { useEffect, useRef } from "react";

export type WorkspaceRealtimeTopic = "notifications" | "messages" | "staff" | "resync";

export const WORKSPACE_SSE_CHANNEL = "shbs-schedule-poll-v1";
export const WORKSPACE_SSE_LOCK = "shbs-schedule-sse-leader-v1";
const WORKSPACE_LOCAL_EVENT = "shbs-workspace-sse-event";
const SSE_RETRY_STEPS_MS = [30_000, 60_000, 120_000] as const;
const LOCK_FAILOVER_RETRY_MS = [30, 120, 300] as const;
const SSE_SERVER_HEARTBEAT_TIMEOUT_MS = 125_000;
const SSE_FOLLOWER_LEASE_MS = 130_000;

export type WorkspaceSseEventDetail =
  | { type: "user-change"; topics: readonly string[] }
  | { type: "staff-change" }
  | { type: "resync" };

type SharedChannelPayload =
  | {
      type: "sse-status";
      live: boolean;
      leaseMs?: number;
      kind?: "ready" | "heartbeat" | "change" | "resync";
    }
  | { type: "sse-change"; key?: string; data?: string; immediate?: boolean }
  | { type: "sse-user-change"; data?: string }
  | { type: "sse-auth-revoked" };

function parseTokens(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);
}

/** Dispatch a local in-tab workspace SSE event (used by `useSchedulePollSync` when it owns the leader stream). */
export function dispatchLocalWorkspaceSseEvent(
  detail: WorkspaceSseEventDetail,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WORKSPACE_LOCAL_EVENT, { detail }));
}

type Subscriber = {
  topics: ReadonlySet<WorkspaceRealtimeTopic>;
  onEvent: (topic: WorkspaceRealtimeTopic) => void;
};

/**
 * Tab-local ref-counted manager that shares the single browser-wide
 * `/api/schedule-events` leader stream (`WORKSPACE_SSE_LOCK` + `BroadcastChannel`)
 * with `useSchedulePollSync` so non-schedule workspaces (`/admin/approvals`,
 * `/messages`, `NotificationBell`, sidebar queue counts) receive live push updates
 * without opening duplicate SSE connections.
 */
class WorkspaceRealtimeManager {
  private subscribers = new Set<Subscriber>();
  private started = false;
  private channel: BroadcastChannel | null = null;
  private eventSource: EventSource | null = null;
  private releaseLeaderLock: (() => void) | null = null;
  private leaderLockPromise: Promise<void> | null = null;
  private leaderSseLive = false;
  private followerSseLive = false;
  private sseReconnecting = false;
  private sseRetryStep = 0;
  private sseRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private sseLivenessTimer: ReturnType<typeof setTimeout> | undefined;
  private followerLeaseTimer: ReturnType<typeof setTimeout> | undefined;
  private lockRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private lockRetryAttempt = 0;

  subscribe(sub: Subscriber): () => void {
    this.subscribers.add(sub);
    if (!this.started && typeof window !== "undefined") {
      this.start();
    }
    return () => {
      this.subscribers.delete(sub);
      if (this.subscribers.size === 0 && this.started) {
        this.stop();
      }
    };
  }

  private emitTopic(topic: WorkspaceRealtimeTopic): void {
    for (const sub of [...this.subscribers]) {
      if (sub.topics.has(topic)) {
        try {
          sub.onEvent(topic);
        } catch {
          // Isolate individual subscriber failures.
        }
      }
    }
  }

  private dispatchDetail(detail: WorkspaceSseEventDetail): void {
    if (detail.type === "resync") {
      this.emitTopic("resync");
      return;
    }
    if (detail.type === "staff-change") {
      this.emitTopic("staff");
      return;
    }
    for (const token of detail.topics) {
      if (token === "notifications" || token === "messages") {
        this.emitTopic(token);
      }
    }
  }

  private postChannel(payload: SharedChannelPayload): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage(payload);
    } catch {
      // Ignore closed/unsupported BroadcastChannel errors.
    }
  }

  private clearLockRetry(): void {
    clearTimeout(this.lockRetryTimer);
    this.lockRetryTimer = undefined;
    this.lockRetryAttempt = 0;
  }

  private clearFollowerLease(): void {
    clearTimeout(this.followerLeaseTimer);
    this.followerLeaseTimer = undefined;
    this.followerSseLive = false;
  }

  private stopSse(broadcastOffline = true, onAfterAnnounce?: () => void): void {
    clearTimeout(this.sseRetryTimer);
    this.sseRetryTimer = undefined;
    clearTimeout(this.sseLivenessTimer);
    this.sseLivenessTimer = undefined;
    this.clearLockRetry();
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {
        // Ignore close errors.
      }
      this.eventSource = null;
    }
    const wasLeaderLive = this.leaderSseLive;
    this.leaderSseLive = false;
    const lockPromise = this.leaderLockPromise;
    this.leaderLockPromise = null;
    if (this.releaseLeaderLock) {
      const release = this.releaseLeaderLock;
      this.releaseLeaderLock = null;
      release();
    }
    const finish = () => {
      if (wasLeaderLive && broadcastOffline) {
        this.postChannel({ type: "sse-status", live: false });
      }
      onAfterAnnounce?.();
    };
    if (wasLeaderLive && broadcastOffline && lockPromise) {
      void lockPromise.finally(finish);
    } else {
      finish();
    }
  }

  private scheduleSseReconnect(): void {
    clearTimeout(this.sseRetryTimer);
    const delay =
      SSE_RETRY_STEPS_MS[
        Math.min(this.sseRetryStep, SSE_RETRY_STEPS_MS.length - 1)
      ]!;
    this.sseRetryStep = Math.min(
      this.sseRetryStep + 1,
      SSE_RETRY_STEPS_MS.length - 1,
    );
    this.sseRetryTimer = setTimeout(() => {
      this.sseRetryTimer = undefined;
      if (this.started && document.visibilityState !== "hidden") {
        this.startSseIfLeader();
      }
    }, delay);
  }

  private openLeaderSse(): void {
    if (
      !this.started ||
      document.visibilityState === "hidden" ||
      typeof EventSource !== "function" ||
      this.eventSource
    ) {
      return;
    }
    const es = new EventSource("/api/schedule-events");
    this.eventSource = es;

    const armLivenessWatchdog = () => {
      clearTimeout(this.sseLivenessTimer);
      this.sseLivenessTimer = setTimeout(() => {
        if (!this.started || this.eventSource !== es) return;
        this.sseReconnecting = true;
        this.stopSse();
        this.scheduleSseReconnect();
      }, SSE_SERVER_HEARTBEAT_TIMEOUT_MS);
    };
    armLivenessWatchdog();

    const onVerifiedServerFrame = (
      kind: "ready" | "heartbeat" | "change" | "resync",
    ) => {
      if (!this.started || this.eventSource !== es) return;
      this.clearFollowerLease();
      this.clearLockRetry();
      this.sseRetryStep = 0;
      this.leaderSseLive = true;
      armLivenessWatchdog();
      this.postChannel({
        type: "sse-status",
        live: true,
        leaseMs: SSE_FOLLOWER_LEASE_MS,
        kind,
      });
    };

    es.addEventListener("ready", () => {
      if (!this.started || this.eventSource !== es) return;
      onVerifiedServerFrame("ready");
      if (this.sseReconnecting) {
        this.sseReconnecting = false;
        this.emitTopic("resync");
      }
    });
    es.addEventListener("heartbeat", () => {
      onVerifiedServerFrame("heartbeat");
    });
    es.addEventListener("change", (event: Event) => {
      if (!this.started || this.eventSource !== es) return;
      onVerifiedServerFrame("change");
      const data = (event as MessageEvent<unknown> | undefined)?.data;
      const dataStr = typeof data === "string" ? data : undefined;
      this.postChannel({
        type: "sse-change",
        ...(dataStr !== undefined ? { data: dataStr } : {}),
      });
      const tokens = parseTokens(dataStr);
      if (tokens.includes("*") || tokens.includes("staff")) {
        this.emitTopic("staff");
      }
    });
    es.addEventListener("user-change", (event: Event) => {
      if (!this.started || this.eventSource !== es) return;
      onVerifiedServerFrame("change");
      const data = (event as MessageEvent<unknown> | undefined)?.data;
      const dataStr = typeof data === "string" ? data : "";
      const topics = parseTokens(dataStr);
      if (!topics.length) return;
      this.postChannel({ type: "sse-user-change", data: dataStr });
      this.dispatchDetail({ type: "user-change", topics });
    });
    es.addEventListener("resync", () => {
      if (!this.started || this.eventSource !== es) return;
      onVerifiedServerFrame("resync");
      this.postChannel({ type: "sse-change", data: "*", immediate: true });
      this.emitTopic("resync");
    });
    es.addEventListener("auth-revoked", () => {
      if (!this.started || this.eventSource !== es) return;
      this.postChannel({ type: "sse-auth-revoked" });
      this.stopSse(false);
      window.dispatchEvent(new Event("session-identity-invalidated"));
    });
    es.onerror = () => {
      if (!this.started || this.eventSource !== es) return;
      this.sseReconnecting = true;
      this.stopSse();
      this.scheduleSseReconnect();
    };
  }

  private scheduleFailoverRetry(): void {
    if (
      !this.started ||
      document.visibilityState === "hidden" ||
      this.leaderSseLive ||
      this.followerSseLive ||
      this.lockRetryTimer !== undefined ||
      this.lockRetryAttempt >= LOCK_FAILOVER_RETRY_MS.length
    ) {
      return;
    }
    const delay = LOCK_FAILOVER_RETRY_MS[this.lockRetryAttempt++]!;
    this.lockRetryTimer = setTimeout(() => {
      this.lockRetryTimer = undefined;
      if (
        this.started &&
        document.visibilityState !== "hidden" &&
        !this.leaderSseLive &&
        !this.followerSseLive
      ) {
        this.startSseIfLeader(true);
      }
    }, delay);
  }

  private startSseIfLeader(retryOnContention = false): void {
    if (
      !this.started ||
      document.visibilityState === "hidden" ||
      typeof EventSource !== "function" ||
      this.eventSource ||
      this.releaseLeaderLock
    ) {
      return;
    }
    const locks = navigator.locks;
    if (locks && typeof locks.request === "function") {
      const pending = locks
        .request(WORKSPACE_SSE_LOCK, { ifAvailable: true }, (lock) => {
          if (
            !lock ||
            !this.started ||
            document.visibilityState === "hidden"
          ) {
            if (!lock && retryOnContention) {
              this.scheduleFailoverRetry();
            }
            return;
          }
          return new Promise<void>((resolve) => {
            this.releaseLeaderLock = resolve;
            this.openLeaderSse();
            if (!this.eventSource && this.releaseLeaderLock === resolve) {
              this.releaseLeaderLock = null;
              resolve();
            }
          });
        })
        .catch(() => {
          this.openLeaderSse();
        });
      this.leaderLockPromise = pending;
    } else {
      this.openLeaderSse();
    }
  }

  private readonly onLocalEvent = (event: Event) => {
    if (!this.started) return;
    const detail = (event as CustomEvent<WorkspaceSseEventDetail>).detail;
    if (!detail) return;
    this.dispatchDetail(detail);
  };

  private readonly onVisible = () => {
    if (!this.started) return;
    if (document.visibilityState === "hidden") {
      this.clearFollowerLease();
      this.stopSse();
      this.sseReconnecting = true;
      return;
    }
    if (this.sseReconnecting) {
      this.sseReconnecting = false;
      this.emitTopic("resync");
    }
    this.startSseIfLeader(true);
  };

  private readonly onOnline = () => {
    if (!this.started || document.visibilityState === "hidden") return;
    this.sseRetryStep = 0;
    clearTimeout(this.sseRetryTimer);
    this.sseRetryTimer = undefined;
    this.startSseIfLeader(true);
    this.emitTopic("resync");
  };

  private start(): void {
    this.started = true;
    if (typeof BroadcastChannel === "function") {
      try {
        const ch = new BroadcastChannel(WORKSPACE_SSE_CHANNEL);
        this.channel = ch;
        ch.onmessage = (event: MessageEvent<unknown>) => {
          const msg = event.data as Partial<SharedChannelPayload> | null;
          if (!msg || !this.started) return;
          if (msg.type === "sse-auth-revoked") {
            this.clearFollowerLease();
            this.stopSse(false);
            window.dispatchEvent(new Event("session-identity-invalidated"));
            return;
          }
          if (msg.type === "sse-status" && typeof msg.live === "boolean") {
            if (this.eventSource || document.visibilityState === "hidden") {
              return;
            }
            if (msg.live) {
              this.clearLockRetry();
              this.followerSseLive = true;
              clearTimeout(this.followerLeaseTimer);
              const leaseMs =
                typeof msg.leaseMs === "number" &&
                Number.isFinite(msg.leaseMs) &&
                msg.leaseMs > 0
                  ? Math.min(msg.leaseMs, SSE_FOLLOWER_LEASE_MS)
                  : SSE_FOLLOWER_LEASE_MS;
              this.followerLeaseTimer = setTimeout(() => {
                if (!this.started || this.eventSource || !this.followerSseLive)
                  return;
                this.followerSseLive = false;
                this.followerLeaseTimer = undefined;
                this.sseReconnecting = true;
                this.startSseIfLeader(true);
              }, leaseMs);
              if (this.sseReconnecting) {
                this.sseReconnecting = false;
                this.emitTopic("resync");
              }
            } else {
              const wasFollower = this.followerSseLive;
              this.clearFollowerLease();
              if (wasFollower) this.sseReconnecting = true;
              this.startSseIfLeader(true);
            }
            return;
          }
          if (msg.type === "sse-user-change") {
            const topics = parseTokens(msg.data);
            if (topics.length) {
              this.dispatchDetail({ type: "user-change", topics });
            }
            return;
          }
          if (msg.type === "sse-change") {
            if (msg.immediate) {
              this.emitTopic("resync");
              return;
            }
            const tokens = parseTokens(msg.data);
            if (tokens.includes("*") || tokens.includes("staff")) {
              this.emitTopic("staff");
            }
          }
        };
      } catch {
        this.channel = null;
      }
    }

    window.addEventListener(WORKSPACE_LOCAL_EVENT, this.onLocalEvent);
    window.addEventListener("focus", this.onVisible);
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
    this.startSseIfLeader(false);
  }

  public dispose(): void {
    this.stop();
  }

  private stop(): void {
    this.started = false;
    this.clearFollowerLease();
    const ch = this.channel;
    const closeChannel = () => {
      if (this.channel === ch) {
        this.channel = null;
      }
      if (ch) {
        try {
          ch.close();
        } catch {
          // Ignore close errors.
        }
      }
    };
    this.stopSse(true, closeChannel);
    window.removeEventListener(WORKSPACE_LOCAL_EVENT, this.onLocalEvent);
    window.removeEventListener("focus", this.onVisible);
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisible);
  }
}

let sharedManager: WorkspaceRealtimeManager | null = null;

function getSharedManager(): WorkspaceRealtimeManager {
  sharedManager ??= new WorkspaceRealtimeManager();
  return sharedManager;
}

/**
 * Subscribe a signed-in UI component (`NotificationBell`, `/admin/approvals`,
 * sidebar queue counts, `MessageInbox`) to the shared browser-wide SSE stream
 * for live invalidation without opening extra `EventSource` connections.
 */
export function useWorkspaceRealtime({
  enabled = true,
  topics,
  onEvent,
}: {
  enabled?: boolean;
  topics: readonly WorkspaceRealtimeTopic[];
  onEvent: (topic: WorkspaceRealtimeTopic) => void;
}): void {
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  const topicKey = topics.join(",");
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const topicSet = new Set<WorkspaceRealtimeTopic>(
      topicKey
        .split(",")
        .filter(Boolean) as WorkspaceRealtimeTopic[],
    );
    if (topicSet.size === 0) return;
    return getSharedManager().subscribe({
      topics: topicSet,
      onEvent: (topic) => onEventRef.current(topic),
    });
  }, [enabled, topicKey]);
}

export function resetWorkspaceRealtimeForTest(): void {
  sharedManager?.dispose();
  sharedManager = null;
}
