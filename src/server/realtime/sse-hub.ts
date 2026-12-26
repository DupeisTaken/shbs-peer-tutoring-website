import { registerSseStream } from "~/server/shutdown";
import {
  recordSseRejection,
  setSseActiveStreams,
} from "~/server/observability/metrics";
import {
  subscribeNotifyChannel,
  subscribePgReconnect,
} from "./notify-bus";

export const SSE_MAX_STREAMS_PER_USER = 3;
export const SSE_MAX_GLOBAL_STREAMS = 1_000;
export const SSE_HEARTBEAT_INTERVAL_MS = 50_000;
export const SSE_SAFETY_AUTH_RECHECK_MS = 30 * 60_000;
const CHANGE_COALESCE_MS = 150;
const AUTH_RECHECK_CONCURRENCY = 8;

const sharedEncoder = new TextEncoder();

/** Pre-encoded static SSE frames shared across all streams (zero per-client encoding). */
export const SSE_READY_FRAME = sharedEncoder.encode("event: ready\ndata: 1\n\n");
export const SSE_CHANGE_FRAME = sharedEncoder.encode(
  "event: change\ndata: 1\n\n",
);
export const SSE_HEARTBEAT_FRAME = sharedEncoder.encode(
  "event: heartbeat\ndata: 1\n\n",
);
export const SSE_RESYNC_FRAME = sharedEncoder.encode(
  "event: resync\ndata: 1\n\n",
);
export const SSE_AUTH_REVOKED_FRAME = sharedEncoder.encode(
  "event: auth-revoked\ndata: 1\n\n",
);

export type SseAuthRecheckResult = {
  ok: boolean;
  isStaff?: boolean;
};

export type SseClientHandle = {
  userId: string;
  controller: AbortController;
  send: (frame: Uint8Array) => void;
  close: () => void;
  /** Optional deduplication key for shared periodic session safety rechecks. */
  recheckKey?: string;
  /**
   * Optional async session recheck; returns `{ ok: false }` when all streams in the
   * deduplicated group must be revoked, or `{ ok: true, isStaff }` so updated staff
   * entitlement is propagated to every stream in the group.
   */
  recheckAuth?: () => Promise<SseAuthRecheckResult>;
  /** Optional callback invoked on every stream in the group when `recheckAuth` returns `isStaff`. */
  onEntitlementChange?: (isStaff: boolean) => void;
};

export interface SseHubStats {
  activeStreams: number;
  activeUsers: number;
  maxGlobalStreams: number;
  maxStreamsPerUser: number;
  rejections: {
    globalCap: number;
    userCap: number;
  };
}

const STAFF_ONLY_SSE_MODELS = new Set([
  "approvalRequest",
  "tutorApplication",
  "schoolDeparture",
]);
const MEETING_SSE_MODELS = new Set(["tutorMeeting", "meetingAttendance"]);
const INTERVIEW_SSE_MODELS = new Set([
  "interviewAssignment",
  "interviewVote",
]);
const RECURRING_SSE_MODELS = new Set([
  "pairing",
  "pairingGroup",
  "pairingTutee",
]);

/**
 * Map internal Prisma model names onto coarse public bucket tokens so clients can
 * still skip irrelevant fingerprint polls (PR #1537) and non-staff streams strip
 * staff-only buckets (`staff`) without ever leaking internal Prisma model names
 * (such as `approvalRequest`, `interviewVote`, `schoolDeparture`, or
 * `studentProfileOwnership`) across role boundaries.
 */
function sseChangeBucket(model: string): string {
  if (!model || model === "*") return "*";
  if (STAFF_ONLY_SSE_MODELS.has(model)) return "staff";
  if (MEETING_SSE_MODELS.has(model)) return "meetings";
  if (INTERVIEW_SSE_MODELS.has(model)) return "interviews";
  if (RECURRING_SSE_MODELS.has(model)) return "recurring";
  return "schedule";
}

type SseHubState = typeof globalThis & {
  shbsSseWired?: boolean;
  shbsSseStreamsByUser?: Map<string, Set<SseClientHandle>>;
  shbsSseTotalStreams?: number;
  shbsSseGlobalCapRejections?: number;
  shbsSseUserCapRejections?: number;
  shbsSseChangeTimer?: ReturnType<typeof setTimeout>;
  shbsSseHeartbeatTimer?: ReturnType<typeof setInterval>;
  shbsSseAuthRecheckTimer?: ReturnType<typeof setInterval>;
  shbsSseAuthRecheckRunning?: boolean;
  shbsSsePendingBuckets?: Set<string>;
};

function getHubState(): SseHubState {
  return globalThis;
}

function getUserMap(): Map<string, Set<SseClientHandle>> {
  const s = getHubState();
  s.shbsSseStreamsByUser ??= new Map();
  return s.shbsSseStreamsByUser;
}

function broadcastAll(frame: Uint8Array): void {
  const map = getUserMap();
  for (const handles of map.values()) {
    for (const handle of [...handles]) {
      try {
        handle.send(frame);
      } catch {
        handle.close();
      }
    }
  }
}

function flushCoalescedChanges(): void {
  const s = getHubState();
  s.shbsSseChangeTimer = undefined;
  const buckets = s.shbsSsePendingBuckets;
  if (!buckets?.size) return;
  const payload = buckets.has("*") ? "*" : [...buckets].join(",");
  buckets.clear();
  broadcastAll(sharedEncoder.encode(`event: change\ndata: ${payload}\n\n`));
}

/**
 * Shared periodic safety auth recheck across all active SSE streams.
 * Deduplicates by `recheckKey` (so multi-tab users run 1 SQL query) and bounds
 * DB concurrency to `AUTH_RECHECK_CONCURRENCY` so 1,000 streams cannot stampede
 * the PostgreSQL connection pool.
 */
async function runSharedAuthRecheck(): Promise<void> {
  const s = getHubState();
  if (s.shbsSseAuthRecheckRunning) return;
  s.shbsSseAuthRecheckRunning = true;
  try {
    const groups = new Map<
      string,
      {
        recheckAuth: () => Promise<SseAuthRecheckResult>;
        handles: SseClientHandle[];
      }
    >();
    let anonymousSeq = 0;
    for (const handles of getUserMap().values()) {
      for (const handle of handles) {
        if (!handle.recheckAuth) continue;
        const key =
          handle.recheckKey ?? `${handle.userId}:#${++anonymousSeq}`;
        const existing = groups.get(key);
        if (existing) {
          existing.handles.push(handle);
        } else {
          groups.set(key, {
            recheckAuth: handle.recheckAuth,
            handles: [handle],
          });
        }
      }
    }
    const queue = [...groups.values()];
    if (queue.length === 0) return;

    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length) {
        const entry = queue[cursor++];
        if (!entry) break;
        let result: SseAuthRecheckResult = { ok: true };
        try {
          result = await entry.recheckAuth();
        } catch {
          // Transient DB error; next tick or client reconnect rechecks.
          continue;
        }
        if (!result.ok) {
          for (const handle of entry.handles) {
            try {
              handle.send(SSE_AUTH_REVOKED_FRAME);
            } finally {
              handle.close();
            }
          }
        } else if (typeof result.isStaff === "boolean") {
          for (const handle of entry.handles) {
            handle.onEntitlementChange?.(result.isStaff);
          }
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(AUTH_RECHECK_CONCURRENCY, queue.length) },
      () => worker(),
    );
    await Promise.all(workers);
  } finally {
    s.shbsSseAuthRecheckRunning = false;
  }
}

function startSharedTimers(): void {
  const s = getHubState();
  if (!s.shbsSseHeartbeatTimer) {
    s.shbsSseHeartbeatTimer = setInterval(() => {
      if ((s.shbsSseTotalStreams ?? 0) <= 0) {
        stopSharedTimers();
        return;
      }
      broadcastAll(SSE_HEARTBEAT_FRAME);
    }, SSE_HEARTBEAT_INTERVAL_MS);
    s.shbsSseHeartbeatTimer.unref?.();
  }
  if (!s.shbsSseAuthRecheckTimer) {
    s.shbsSseAuthRecheckTimer = setInterval(() => {
      if ((s.shbsSseTotalStreams ?? 0) <= 0) {
        stopSharedTimers();
        return;
      }
      void runSharedAuthRecheck();
    }, SSE_SAFETY_AUTH_RECHECK_MS);
    s.shbsSseAuthRecheckTimer.unref?.();
  }
}

function stopSharedTimers(): void {
  const s = getHubState();
  if (s.shbsSseHeartbeatTimer) {
    clearInterval(s.shbsSseHeartbeatTimer);
    s.shbsSseHeartbeatTimer = undefined;
  }
  if (s.shbsSseAuthRecheckTimer) {
    clearInterval(s.shbsSseAuthRecheckTimer);
    s.shbsSseAuthRecheckTimer = undefined;
  }
}

function ensureHubWired(): void {
  const s = getHubState();
  if (s.shbsSseWired) return;
  s.shbsSseWired = true;

  subscribeNotifyChannel("shbs_schedule", (model) => {
    if ((s.shbsSseTotalStreams ?? 0) <= 0) return;
    s.shbsSsePendingBuckets ??= new Set();
    s.shbsSsePendingBuckets.add(sseChangeBucket(model));
    if (!s.shbsSseChangeTimer) {
      s.shbsSseChangeTimer = setTimeout(flushCoalescedChanges, CHANGE_COALESCE_MS);
      s.shbsSseChangeTimer.unref?.();
    }
  });

  subscribeNotifyChannel("shbs_auth_revoke", (targetUserId) => {
    const map = getUserMap();
    if (targetUserId === "*") {
      for (const handles of map.values()) {
        for (const handle of [...handles]) {
          try {
            handle.send(SSE_AUTH_REVOKED_FRAME);
          } finally {
            handle.close();
          }
        }
      }
      return;
    }
    const handles = map.get(targetUserId);
    if (!handles?.size) return;
    for (const handle of [...handles]) {
      try {
        handle.send(SSE_AUTH_REVOKED_FRAME);
      } finally {
        handle.close();
      }
    }
  });

  subscribePgReconnect(() => {
    if ((s.shbsSseTotalStreams ?? 0) <= 0) return;
    broadcastAll(SSE_RESYNC_FRAME);
  });
}

export function getActiveSseStreamCount(): number {
  return getHubState().shbsSseTotalStreams ?? 0;
}

export function getSseStats(): SseHubStats {
  const s = getHubState();
  return {
    activeStreams: s.shbsSseTotalStreams ?? 0,
    activeUsers: s.shbsSseStreamsByUser?.size ?? 0,
    maxGlobalStreams: SSE_MAX_GLOBAL_STREAMS,
    maxStreamsPerUser: SSE_MAX_STREAMS_PER_USER,
    rejections: {
      globalCap: s.shbsSseGlobalCapRejections ?? 0,
      userCap: s.shbsSseUserCapRejections ?? 0,
    },
  };
}

/**
 * Admit a new SSE client under per-user and global concurrency caps and register
 * its AbortController with graceful shutdown. Returns null when over capacity.
 */
export function admitSseClient(
  handle: SseClientHandle,
): (() => void) | null {
  ensureHubWired();
  const s = getHubState();
  const map = getUserMap();
  const total = s.shbsSseTotalStreams ?? 0;
  const userSet = map.get(handle.userId);
  if (total >= SSE_MAX_GLOBAL_STREAMS) {
    s.shbsSseGlobalCapRejections = (s.shbsSseGlobalCapRejections ?? 0) + 1;
    recordSseRejection("global_cap");
    return null;
  }
  if (userSet && userSet.size >= SSE_MAX_STREAMS_PER_USER) {
    s.shbsSseUserCapRejections = (s.shbsSseUserCapRejections ?? 0) + 1;
    recordSseRejection("user_cap");
    return null;
  }

  let set = userSet;
  if (!set) {
    set = new Set();
    map.set(handle.userId, set);
  }
  set.add(handle);
  s.shbsSseTotalStreams = total + 1;
  setSseActiveStreams(s.shbsSseTotalStreams);
  startSharedTimers();
  const unregisterShutdown = registerSseStream(handle.controller);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    unregisterShutdown();
    const currentSet = map.get(handle.userId);
    if (currentSet?.delete(handle)) {
      if (currentSet.size === 0) map.delete(handle.userId);
      s.shbsSseTotalStreams = Math.max(0, (s.shbsSseTotalStreams ?? 1) - 1);
      setSseActiveStreams(s.shbsSseTotalStreams);
      if (s.shbsSseTotalStreams === 0) {
        stopSharedTimers();
      }
    }
  };
}

export function resetSseHubForTest(): void {
  const s = getHubState();
  if (s.shbsSseChangeTimer) {
    clearTimeout(s.shbsSseChangeTimer);
    s.shbsSseChangeTimer = undefined;
  }
  stopSharedTimers();
  s.shbsSseAuthRecheckRunning = false;
  s.shbsSsePendingBuckets?.clear();
  s.shbsSseStreamsByUser?.clear();
  s.shbsSseTotalStreams = 0;
  s.shbsSseGlobalCapRejections = 0;
  s.shbsSseUserCapRejections = 0;
  s.shbsSseWired = false;
  setSseActiveStreams(0);
}
