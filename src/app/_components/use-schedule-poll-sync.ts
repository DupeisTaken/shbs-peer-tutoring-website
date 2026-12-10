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

type BroadcastPayload = {
  type: "fp";
  key: string;
  fp: PollFingerprint;
  etag: string | null;
  at: number;
};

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
  const inFlightRef = useRef<boolean>(false);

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
    if (!active || typeof window === "undefined" || typeof fetch !== "function") {
      return;
    }
    if (lastActivityAtRef.current === 0) {
      lastActivityAtRef.current = Date.now();
    }

    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let channel: BroadcastChannel | null = null;

    const applyFingerprint = (next: PollFingerprint) => {
      const prev = previousRef.current;
      previousRef.current = next;
      const f = flagsRef.current;
      if (!prev || !f.utils) return;

      if (next.agenda !== prev.agenda && !f.suppressAgenda) {
        void f.utils.sessionPlanning?.agenda?.invalidate?.();
        void f.utils.sessionPlanning?.history?.invalidate?.();
      }
      if (next.calendar !== prev.calendar) {
        void f.utils.program?.schoolCalendar?.invalidate?.();
      }
      if (
        f.includeInterviews &&
        next.interviews !== undefined &&
        prev.interviews !== undefined &&
        next.interviews !== prev.interviews &&
        !f.suppressInterviews
      ) {
        void f.utils.personalSchedule?.interviews?.invalidate?.();
      }
      if (
        f.includeMeetings &&
        next.meetings !== undefined &&
        prev.meetings !== undefined &&
        next.meetings !== prev.meetings &&
        !f.suppressMeetings
      ) {
        void f.utils.personalSchedule?.meetings?.invalidate?.();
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
      if (disposed || document.visibilityState === "hidden") return 0;
      const delay = peekDelayMs(true);
      timer = setTimeout(() => {
        void pollNow();
      }, delay);
      return delay;
    };

    const pollNow = async (force = false) => {
      if (disposed || inFlightRef.current || document.visibilityState === "hidden") {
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
      inFlightRef.current = true;
      controller = new AbortController();
      let verifiedLive = false;
      try {
        const response = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
          ...(etagRef.current
            ? { headers: { "If-None-Match": etagRef.current } }
            : {}),
        });
        if (disposed || controller.signal.aborted) return;
        if (response.status === 401) {
          window.dispatchEvent(new Event("session-identity-invalidated"));
          return;
        }
        if (response.status === 304) {
          lastPollAtRef.current = Date.now();
          verifiedLive = true;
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
        if (!response.ok) return;
        const parsed = parseCompactFingerprint(await response.json());
        if (disposed || !parsed) return;
        const etag = response.headers?.get?.("etag") ?? null;
        if (etag) etagRef.current = etag;
        lastPollAtRef.current = Date.now();
        verifiedLive = true;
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
        // Ignore transient network errors; next scheduled tick retries cleanly.
      } finally {
        inFlightRef.current = false;
        const nextDelay = scheduleNext();
        if (verifiedLive) {
          emitIdentityVerified(
            nextDelay > 0 ? nextDelay : peekDelayMs(false),
          );
        }
      }
    };

    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(SCHEDULE_POLL_CHANNEL);
        channel.onmessage = (event: MessageEvent<unknown>) => {
          const msg = event.data as Partial<BroadcastPayload> | null;
          if (msg?.type !== "fp" || msg.key !== url || !msg.fp) return;
          if (typeof msg.at === "number" && msg.at > lastPollAtRef.current) {
            lastPollAtRef.current = msg.at;
          }
          if (msg.etag) etagRef.current = msg.etag;
          applyFingerprint(msg.fp);
          const nextDelay = scheduleNext();
          emitIdentityVerified(
            nextDelay > 0 ? nextDelay : peekDelayMs(false),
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
        wasIdle &&
        now - lastPollAtRef.current >= SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS
      ) {
        void pollNow(true);
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        clearTimeout(timer);
        return;
      }
      lastActivityAtRef.current = Date.now();
      idleStepRef.current = 0;
      if (Date.now() - lastPollAtRef.current >= SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS) {
        void pollNow(true);
      } else {
        scheduleNext();
      }
    };

    // Establish baseline fingerprint once on mount/panel return (or reuse fresh sibling broadcast).
    void pollNow(lastPollAtRef.current > 0);
    window.addEventListener("pointerdown", onActivity, { passive: true });
    window.addEventListener("keydown", onActivity, { passive: true });
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      disposed = true;
      clearTimeout(timer);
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
