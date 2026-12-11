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
const CHANGE_COALESCE_MS = 150;

export type SseClientHandle = {
  userId: string;
  controller: AbortController;
  send: (chunk: string) => void;
  close: () => void;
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

type SseHubState = typeof globalThis & {
  shbsSseWired?: boolean;
  shbsSseStreamsByUser?: Map<string, Set<SseClientHandle>>;
  shbsSseTotalStreams?: number;
  shbsSseGlobalCapRejections?: number;
  shbsSseUserCapRejections?: number;
  shbsSseChangeTimer?: ReturnType<typeof setTimeout>;
  shbsSsePendingModels?: Set<string>;
};

function getHubState(): SseHubState {
  return globalThis;
}

function getUserMap(): Map<string, Set<SseClientHandle>> {
  const s = getHubState();
  s.shbsSseStreamsByUser ??= new Map();
  return s.shbsSseStreamsByUser;
}

function broadcastAll(chunk: string): void {
  const map = getUserMap();
  for (const handles of map.values()) {
    for (const handle of [...handles]) {
      try {
        handle.send(chunk);
      } catch {
        handle.close();
      }
    }
  }
}

function flushCoalescedChanges(): void {
  const s = getHubState();
  s.shbsSseChangeTimer = undefined;
  const models = s.shbsSsePendingModels;
  if (!models?.size) return;
  const payload = [...models].slice(0, 8).join(",");
  models.clear();
  broadcastAll(`event: change\ndata: ${payload}\n\n`);
}

function ensureHubWired(): void {
  const s = getHubState();
  if (s.shbsSseWired) return;
  s.shbsSseWired = true;

  subscribeNotifyChannel("shbs_schedule", (model) => {
    if ((s.shbsSseTotalStreams ?? 0) <= 0) return;
    s.shbsSsePendingModels ??= new Set();
    s.shbsSsePendingModels.add(model || "schedule");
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
            handle.send("event: auth-revoked\ndata: 1\n\n");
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
        handle.send("event: auth-revoked\ndata: 1\n\n");
      } finally {
        handle.close();
      }
    }
  });

  subscribePgReconnect(() => {
    if ((s.shbsSseTotalStreams ?? 0) <= 0) return;
    broadcastAll("event: resync\ndata: 1\n\n");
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
    }
  };
}

export function resetSseHubForTest(): void {
  const s = getHubState();
  if (s.shbsSseChangeTimer) {
    clearTimeout(s.shbsSseChangeTimer);
    s.shbsSseChangeTimer = undefined;
  }
  s.shbsSsePendingModels?.clear();
  s.shbsSseStreamsByUser?.clear();
  s.shbsSseTotalStreams = 0;
  s.shbsSseGlobalCapRejections = 0;
  s.shbsSseUserCapRejections = 0;
  s.shbsSseWired = false;
  setSseActiveStreams(0);
}
