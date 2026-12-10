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

/** Lightweight revision-fingerprint poll interval for active visible schedule tabs. */
export const SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS = 60_000;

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

/**
 * Single revision-fingerprint poller per visible schedule tab.
 *
 * Replaces blind 30s/60s full-payload polling of `sessionPlanning.agenda`,
 * `personalSchedule.interviews`, `personalSchedule.meetings`, and
 * `program.schoolCalendar` with one ~95-byte digest check per minute,
 * invalidating only the specific query bucket whose digest actually changed.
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
  const pollProcedure = api.sessionPlanning?.pollFingerprint;
  const hasPollHook = typeof pollProcedure?.useQuery === "function";

  const query = hasPollHook
    ? pollProcedure.useQuery(
        {
          role,
          ...(includeRecurringSchedule ? { includeRecurringSchedule: true } : {}),
          ...(includeInterviews ? { includeInterviews: true } : {}),
          ...(includeMeetings ? { includeMeetings: true } : {}),
        },
        {
          enabled: active,
          refetchInterval: active ? SCHEDULE_POLL_FINGERPRINT_INTERVAL_MS : false,
          refetchIntervalInBackground: false,
          staleTime: 0,
        },
      )
    : undefined;

  const previousRef = useRef<PollFingerprint | undefined>(undefined);
  const wasActiveRef = useRef(active);

  // When a hidden panel becomes visible again, run one cheap fingerprint check
  // immediately instead of waiting for the next 60s interval.
  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!wasActive && active && query && typeof query.refetch === "function") {
      void query.refetch();
    }
  }, [active, query]);

  const data: PollFingerprint | undefined = query?.data;
  useEffect(() => {
    if (!data) return;
    const prev = previousRef.current;
    previousRef.current = data;
    if (!prev || !utils) return;

    if (data.agenda !== prev.agenda && !suppressAgenda) {
      void utils.sessionPlanning?.agenda?.invalidate?.();
      void utils.sessionPlanning?.history?.invalidate?.();
    }
    if (data.calendar !== prev.calendar) {
      void utils.program?.schoolCalendar?.invalidate?.();
    }
    if (
      includeInterviews &&
      data.interviews !== undefined &&
      prev.interviews !== undefined &&
      data.interviews !== prev.interviews &&
      !suppressInterviews
    ) {
      void utils.personalSchedule?.interviews?.invalidate?.();
    }
    if (
      includeMeetings &&
      data.meetings !== undefined &&
      prev.meetings !== undefined &&
      data.meetings !== prev.meetings &&
      !suppressMeetings
    ) {
      void utils.personalSchedule?.meetings?.invalidate?.();
    }
  }, [
    data,
    utils,
    includeInterviews,
    includeMeetings,
    suppressAgenda,
    suppressInterviews,
    suppressMeetings,
  ]);
}
