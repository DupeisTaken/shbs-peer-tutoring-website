import type { ReactNode } from "react";
import type { RouterOutputs } from "~/trpc/react";
import {
  isCohortInHistoryAgenda,
  isCohortInUpcomingAgenda,
  type ScheduleView,
  type SchedulePreviewItem,
} from "~/lib/schedule-overview";
import { programDateKey } from "~/lib/program-time";
import { EXTRA_SOURCE_PLAN_KIND } from "~/lib/session-planning";
import type { SessionPlanTime } from "../session-plan-time";

export type Agenda = RouterOutputs["sessionPlanning"]["agenda"];
export type AgendaCohort = Agenda["cohorts"][number];
export type ExcuseSummaryData =
  RouterOutputs["sessionPlanning"]["tuteeExcuseSummary"];

export type SupplementalScheduleEvent = {
  id: string;
  startsAt: Date;
  content: ReactNode;
};

export type SessionOverview = {
  canAddExtra: boolean;
  extraSourceUnavailable: boolean;
  extraClosedAfterEndDate?: string | null;
  openExtra: () => void;
  items: (SchedulePreviewItem & {
    title: string;
    detail: string;
    action: ReactNode;
  })[];
};

export type PlanningRequest = Agenda["requests"][number];
export type Suggestion = Agenda["suggestions"][number];
export type ExtraPairingSource = NonNullable<
  Agenda["extraPairingSources"]
>[number];

export type ExtraSourceCohort = AgendaCohort & {
  pausedOnly: boolean;
  sourcePairingId: string | undefined;
};

export type Editor = {
  mode: "suggest" | "propose" | "alternative" | "cancel";
  cohort: AgendaCohort;
  request?: PlanningRequest;
  suggestion?: Suggestion;
  kind?: "RESCHEDULE" | "EXTRA";
  pausedOnly?: boolean;
  sourcePairingId?: string;
};

export type EditorValue = SessionPlanTime & {
  scope: "ONE" | "ALL";
  tuteeId?: string;
  roomId: string | null;
  online: boolean;
  clientKey: string;
};

export type DecisionReviewState = {
  request: PlanningRequest;
  decision: "ACCEPT" | "REJECT" | "SPLIT" | "FORMALIZE_SPLIT";
  clientKey: string;
};

export type NewScheduleReviewState = {
  cohort: AgendaCohort;
  move: NonNullable<AgendaCohort["newScheduleMove"]>;
  clientKey: string;
};

export type ExcuseEditorState = {
  cohort: AgendaCohort;
  expectedCohortVersion: number;
  expectedExcuseVersion: number | null;
  step: "summary" | "form";
  reason: string;
  attempted: boolean;
};

export type ExcuseReviewState = {
  cohort: AgendaCohort;
  tuteeName: string;
  excuseId: string;
  expectedVersion: number;
  expectedCohortVersion: number;
  reason: string;
  decision: "APPROVE" | "REJECT";
  note: string;
};

export function exceptionCohort(cohort: AgendaCohort): AgendaCohort {
  return {
    ...cohort,
    tutees: (cohort.pausedTutees ?? []).map((person) => ({
      ...person,
      excuse: null,
    })),
  };
}

export function pairingExtraSourceToCohort(
  source: ExtraPairingSource,
): AgendaCohort {
  return {
    id: `pairing:${source.primaryPairingId}`,
    planId: "",
    version: 1,
    date: source.defaultDate,
    startMin: source.defaultStartMin,
    endMin: source.defaultStartMin + 45,
    startsAt: new Date(0),
    endsAt: new Date(0),
    roomId: source.roomId,
    roomName: source.roomName,
    online: false,
    kind: EXTRA_SOURCE_PLAN_KIND,
    rescheduled: false,
    schoolClosed: false,
    unavailable: false,
    status: "CANCELLED",
    subjects: source.subjects,
    pairingIds: source.pairingIds,
    primaryPairingId: source.primaryPairingId,
    recurringSchedule: source.recurringSchedule,
    tutorId: "",
    tutorName: "",
    tutees: source.tutees.map((person) => ({ ...person, excuse: null })),
    needsAttendance: false,
    canRecordAttendance: false,
  };
}

export function cohortLabel(cohort: AgendaCohort, fallback: string) {
  // Unavailable arrangements can omit subjects; every reader still needs a label.
  return cohort.subjects.join(" + ") || fallback;
}

export function isConflictError(failure: unknown): boolean {
  if (!failure || typeof failure !== "object") return false;
  const data = (failure as { data?: { code?: unknown } }).data;
  if (data?.code === "CONFLICT") return true;
  return failure instanceof Error && failure.message === "CONFLICT";
}

/** Parse a stored YYYY-MM-DD program calendar date in UTC so display never shifts days. */
export function parseCalendarDate(dateKey: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const parsed = new Date(`${dateKey}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === dateKey
    ? parsed
    : null;
}

export function buildExtraSources({
  cohorts,
  extraPairingSources,
  extraWindowAllowed,
  termEndDate,
  now,
}: {
  cohorts: AgendaCohort[];
  extraPairingSources: ExtraPairingSource[];
  extraWindowAllowed: boolean;
  termEndDate: string | null;
  now: Date;
}): ExtraSourceCohort[] {
  if (!extraWindowAllowed) return [];
  const normalExtraSources = cohorts.filter(
    (cohort) =>
      cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
      cohort.status === "SCHEDULED" &&
      cohort.startsAt > now &&
      (!termEndDate || cohort.date <= termEndDate) &&
      !cohort.unavailable &&
      !!cohort.primaryPairingId &&
      cohort.tutees.length > 0,
  );
  // Active pairings/groups without a future scheduled regular session covering
  // their full active roster (e.g., during a multi-week school holiday break
  // while the quarter continues, or when a regular occurrence was partially
  // cancelled) remain selectable for proposing extra sessions.
  const regularNormalExtraSources = normalExtraSources.filter(
    (cohort) => cohort.kind === "REGULAR",
  );
  const pairingExtraSources = extraPairingSources.filter(
    (source) =>
      !regularNormalExtraSources.some(
        (cohort) =>
          source.pairingIds.every((id) => cohort.pairingIds.includes(id)) &&
          source.tutees.every((person) =>
            cohort.tutees.some((member) => member.id === person.id),
          ),
      ),
  );
  return [
    ...normalExtraSources.map((cohort) => ({
      ...cohort,
      pausedOnly: false,
      sourcePairingId: undefined as string | undefined,
    })),
    ...pairingExtraSources.map((source) => ({
      ...pairingExtraSourceToCohort(source),
      pausedOnly: false,
      sourcePairingId: source.primaryPairingId,
    })),
    ...cohorts
      .filter(
        (cohort) =>
          cohort.canArrangeException &&
          (!termEndDate || cohort.date <= termEndDate),
      )
      .map((cohort) => ({
        ...cohort,
        tutees: (cohort.pausedTutees ?? []).map((p) => ({
          ...p,
          excuse: null,
        })),
        tutoringPaused: true,
        pausedOnly: true,
        sourcePairingId: undefined as string | undefined,
      })),
  ];
}

export function mergeAgendaCohorts(
  cohorts: AgendaCohort[],
  pastCohorts: AgendaCohort[],
): AgendaCohort[] {
  const pastById = new Map(pastCohorts.map((row) => [row.id, row]));
  const merged = new Map<string, AgendaCohort>();
  for (const row of pastCohorts) merged.set(row.id, row);
  for (const cohort of cohorts) {
    const captured =
      cohort.status === "CANCELLED" ? pastById.get(cohort.id) : undefined;
    merged.set(
      cohort.id,
      captured
        ? {
            ...cohort,
            subjects: captured.subjects,
            tutees: captured.tutees,
          }
        : cohort,
    );
  }
  return [...merged.values()];
}

export function buildAgendaTimeline({
  data,
  allCohorts,
  otherEvents,
  unifiedView,
  view,
  preview,
  linkedCohortId,
  tab,
  now,
}: {
  data: Agenda;
  allCohorts: AgendaCohort[];
  otherEvents: readonly SupplementalScheduleEvent[];
  unifiedView: boolean;
  view: ScheduleView;
  preview: boolean;
  linkedCohortId: string | null;
  tab: "week" | "needsAttendance";
  now: Date;
}) {
  const visible = unifiedView
    ? allCohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
          (view === "all" ||
            (view === "history"
              ? isCohortInHistoryAgenda(cohort, now)
              : isCohortInUpcomingAgenda(cohort, now, {
                  start: data.windowStart,
                  end: data.windowEnd,
                }))),
      )
    : data.cohorts.filter(
        (cohort) =>
          cohort.kind !== EXTRA_SOURCE_PLAN_KIND &&
          ((!preview && cohort.id === linkedCohortId) ||
            // Suppressed sources still support extras and retained history, but do
            // not represent a confirmed lesson or an attendance duty in this list.
            (!cohort.tutoringPaused &&
              (cohort.status === "SCHEDULED" ||
                (!preview && cohort.status === "RECORDED")) &&
              (tab === "needsAttendance"
                ? cohort.needsAttendance
                : cohort.needsAttendance ||
                  (cohort.date >= data.windowStart &&
                    cohort.date <= data.windowEnd)))),
      );
  const shown = preview ? visible.slice(0, 3) : visible;
  // Historical rows never grant write authority. An overlapping stable agenda row
  // wins by ID so an unfinished attendance draft still uses its captured source.
  return [
    ...shown.map((cohort) => ({
      id: `session:${cohort.id}`,
      startsAt: cohort.startsAt,
      cohort,
    })),
    ...(unifiedView || tab === "week"
      ? otherEvents.filter((event) => {
          if (unifiedView) return true;
          const date = programDateKey(event.startsAt, data.timeZone);
          return date >= data.windowStart && date <= data.windowEnd;
        })
      : []),
  ].sort(
    (a, b) =>
      (unifiedView && view !== "upcoming" ? -1 : 1) *
        (a.startsAt.getTime() - b.startsAt.getTime()) ||
      a.id.localeCompare(b.id),
  );
}

export function resolveReloadedEditor(
  editor: Editor,
  freshData: Agenda,
): Editor | null {
  if (
    (editor.mode === "propose" || editor.mode === "cancel") &&
    !freshData.canTutorWrite
  ) {
    return null;
  }
  if (editor.sourcePairingId) {
    const latestSource = (freshData.extraPairingSources ?? []).find(
      (item) =>
        item.primaryPairingId === editor.sourcePairingId ||
        item.pairingIds.includes(editor.sourcePairingId!),
    );
    if (!latestSource) return null;
    return {
      ...editor,
      cohort: pairingExtraSourceToCohort(latestSource),
      sourcePairingId: latestSource.primaryPairingId,
    };
  }
  const cohort = freshData.cohorts.find((item) => item.id === editor.cohort.id);
  const request = editor.request
    ? freshData.requests.find((item) => item.id === editor.request!.id)
    : undefined;
  const suggestion = editor.suggestion
    ? freshData.suggestions.find((item) => item.id === editor.suggestion!.id)
    : undefined;
  if (editor.suggestion && !suggestion) {
    // The suggestion became obsolete (e.g. a group split bumped the cohort
    // version). Close the stale Formalize modal so the tutor sees the
    // refreshed agenda instead of retrying an impossible suggestion ID.
    return null;
  }
  if ((editor.request && !request) || !cohort) return null;
  if (
    editor.mode === "alternative" &&
    (request?.status !== "PENDING" ||
      !request.currentOffer?.canReject ||
      request.kind === "CANCEL" ||
      (request.scope === "ONE" && request.stage >= 3) ||
      cohort.unavailable)
  ) {
    return null;
  }
  if (
    editor.mode === "propose" &&
    editor.kind === "EXTRA" &&
    (freshData.extraSessionWindow?.allowed === false ||
      (!!freshData.extraSessionWindow?.endDate &&
        cohort.date > freshData.extraSessionWindow.endDate))
  ) {
    return null;
  }
  if (
    editor.pausedOnly &&
    (cohort.unavailable ||
      !cohort.canArrangeException ||
      !cohort.pausedTutees?.length)
  ) {
    // The tutoring pause was lifted or the exception audience disappeared.
    // Close the stale paused modal instead of reloading an empty roster.
    return null;
  }
  if (
    !editor.pausedOnly &&
    editor.mode !== "alternative" &&
    (cohort.unavailable ||
      cohort.status !== "SCHEDULED" ||
      !cohort.tutees.length ||
      new Date(cohort.startsAt).getTime() <= Date.now() ||
      (editor.mode === "cancel" &&
        (cohort.kind !== "EXTRA" ||
          freshData.requests.some(
            (item) =>
              item.cohortId === cohort.id &&
              item.kind !== "EXTRA" &&
              (item.status === "PENDING" ||
                item.status === "SPLIT_REQUESTED"),
          ))))
  ) {
    return null;
  }
  return {
    ...editor,
    cohort: editor.pausedOnly ? exceptionCohort(cohort) : cohort,
    request,
    suggestion,
  };
}

export function isCancelEditorBlocked(
  editor: Editor,
  data: Agenda,
  now: Date,
): boolean {
  if (editor.mode !== "cancel") return false;
  return (
    !data.canTutorWrite ||
    !data.cohorts.some(
      (cohort) =>
        cohort.id === editor.cohort.id &&
        cohort.kind === "EXTRA" &&
        cohort.status === "SCHEDULED" &&
        cohort.startsAt > now &&
        !cohort.unavailable,
    ) ||
    data.requests.some(
      (request) =>
        request.cohortId === editor.cohort.id &&
        request.kind !== "EXTRA" &&
        (request.status === "PENDING" || request.status === "SPLIT_REQUESTED"),
    )
  );
}
