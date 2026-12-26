"use client";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum, viewSearch } from "~/lib/session-view-state";
import { participantNameLabel } from "~/app/_components/participant-name";
import {
  pairingScheduleText,
  pairingScheduleSortValue,
} from "~/lib/pairing-schedule";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey } from "~/lib/program-time";

function formatCalendarDate(date: string, locale: string) {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return date;
  return new Intl.DateTimeFormat(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}
import {
  WorkloadAssignmentConfirmation,
  AssignmentWorkloadFeedback,
  useAssignmentWorkloads,
} from "~/app/_components/assignment-workload";
import type { WorkloadProposal } from "~/lib/tutor-workload";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import { pairingEntries } from "~/lib/pairing-groups";
import { compare, SortHeader, useSort, type Sort } from "~/app/_components/sortable";

import Link from "next/link";
import { PairingRoomSummary } from "./room-summary";
import { RoomAllocationStatus } from "~/app/_components/room-allocation-status";
import { FilterToolbar, InlineNotice } from "~/app/_components/ui/patterns";

import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { QualifiedTutorSelect } from "~/app/_components/qualified-tutor-select";
import { useLocale, useTranslations } from "next-intl";

import { api, type RouterOutputs } from "~/trpc/react";
import { formatWeekday, minToHm } from "~/lib/time";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { RoomGrid } from "~/app/_components/room-grid";
import { useReadOnly } from "~/app/_components/read-only";
import {
  SummaryTable,
  TableActions,
  TableAction,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { ChoiceButton, Button } from "~/app/_components/ui/button";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import {
  buildPersonSearchTerms,
  matchesNormalizedSearchTerms,
  matchesPersonSearch,
  normalizeSearchText,
} from "~/lib/person-search";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";

import { useActionReview } from "~/app/_components/ui/action-review";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { queuedApprovalId } from "~/lib/approval-outcome";

const PAIRING_FILTERS = ["active", "pending", "needsRoom", "all"] as const;
type PairingFilter = (typeof PAIRING_FILTERS)[number];

type PairingForm = {
  id: string | null;
  tutorId: string;
  roomId: string;
  roomMode: "AUTO" | "FIXED" | "NONE" | "LEGACY";
  expectedRoomVersion?: number;
  originalRoomMode?: string;
  releaseRoomToAuto: boolean;
  originalAssignment?: string;
  timeSlotId: string;
  subject: string;
  tuteeIds: string[];
};

const EMPTY: PairingForm = {
  id: null,
  tutorId: "",
  roomId: "",
  roomMode: "AUTO",
  releaseRoomToAuto: false,
  timeSlotId: "",
  subject: "",
  tuteeIds: [],
};
const accessDenied = (error: { data?: { code?: string } | null } | null) =>
  error?.data?.code === "FORBIDDEN" || error?.data?.code === "UNAUTHORIZED";

type PairingRow = RouterOutputs["admin"]["pairings"][number];
type PairingTuteeRow = RouterOutputs["admin"]["tutees"][number];
type PairingPlanEntry = ReturnType<typeof pairingEntries<PairingRow>>[number];
type PairingTableEntry = Omit<PairingPlanEntry, "primary" | "pairings"> & {
  primary: PairingRow;
  pairings: PairingRow[];
  active: boolean;
  sharedSubject: boolean;
  sharedRoster: boolean;
};

function assignmentKey(
  value: Pick<PairingForm, "tutorId" | "subject" | "timeSlotId" | "tuteeIds">,
) {
  return JSON.stringify([
    value.tutorId,
    value.subject,
    value.timeSlotId,
    [...value.tuteeIds].sort(),
  ]);
}

function loadPairingForm(p: PairingRow): PairingForm {
  const value = {
    id: p.id,
    tutorId: p.tutorId,
    roomId: p.roomId ?? "",
    roomMode: p.roomMode,
    originalRoomMode: p.roomMode,
    expectedRoomVersion: p.roomVersion,
    releaseRoomToAuto: false,
    timeSlotId: p.timeSlotId ?? "",
    subject: p.subject,
    tuteeIds: p.tutees.map((entry) => entry.tuteeId),
  };
  return { ...value, originalAssignment: assignmentKey(value) };
}

function formatPairingPersonName(
  person:
    | {
        englishName: string;
        username?: string | null;
        user?: { username?: string | null } | null;
        owner?: { username?: string | null } | null;
      }
    | undefined,
  unnamed: string,
  missingId?: string,
) {
  return person
    ? participantNameLabel(
        person.englishName,
        person.owner?.username ?? person.user?.username ?? person.username,
        unnamed,
      )
    : (missingId ?? unnamed);
}

export default function PairingsPage() {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const unnamed = t("participantNames.unnamed");
  // Presentation reads already projected handles; selected IDs, raw search and writes remain authoritative.
  const personName = useCallback(
    (
      person:
        | {
            englishName: string;
            username?: string | null;
            user?: { username?: string | null } | null;
            owner?: { username?: string | null } | null;
          }
        | undefined,
      missingId?: string,
    ) => formatPairingPersonName(person, unnamed, missingId),
    [unnamed],
  );
  const locale = useLocale();
  const sort = useSort();

  const readOnly = useReadOnly();
  const workloadText = useTranslations("tutorWorkload");
  const workloads = useAssignmentWorkloads(!readOnly);
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [denialLatch, setDenialLatch] = useState(false);
  const pairings = api.admin.pairings.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const tutors = api.admin.tutors.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const subjects = api.admin.subjects.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const tutees = api.admin.tutees.useQuery(undefined, {
    enabled: !denialLatch,
  });
  const rooms = api.admin.rooms.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
    enabled: !denialLatch,
  });
  const timeSlots = api.admin.timeSlots.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
    enabled: !denialLatch,
  });
  const reads = [
    { query: pairings, section: t("admin.pairings.title") },
    { query: tutors, section: t("admin.tutors.title") },
    { query: subjects, section: t("admin.courses.title") },
    { query: tutees, section: t("admin.tutees.title") },
    { query: rooms, section: t("admin.rooms.title") },
    { query: timeSlots, section: t("admin.timeslots.title") },
  ];
  const authorizationDenied = reads.some(({ query }) =>
    accessDenied(query.error),
  );
  const denied = useSessionAccessDenied(
    pairings,
    tutors,
    subjects,
    tutees,
    rooms,
    timeSlots,
  );
  if (denialLatch !== denied) setDenialLatch(denied);
  useEffect(() => {
    if (authorizationDenied) {
      // Conceal this feature on revoked authority, evicting only denied query families.
      if (accessDenied(pairings.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.pairings, undefined, "query"),
        });
      if (accessDenied(tutors.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.tutors, undefined, "query"),
        });
      if (accessDenied(subjects.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.subjects, undefined, "query"),
        });
      if (accessDenied(tutees.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.tutees, undefined, "query"),
        });
      if (accessDenied(rooms.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.rooms, undefined, "query"),
        });
      if (accessDenied(timeSlots.error))
        queryClient.removeQueries({
          queryKey: getQueryKey(api.admin.timeSlots, undefined, "query"),
        });
    }
  }, [
    authorizationDenied,
    pairings.error,
    tutors.error,
    subjects.error,
    tutees.error,
    rooms.error,
    timeSlots.error,
    queryClient,
  ]);
  const hasData = reads.every(({ query }) => query.data !== undefined);
  const readErrors = reads.filter(({ query }) => query.error);
  const readBlocked = !hasData || readErrors.length > 0;
  const [pairingFilter, setPairingFilter, reconcilePairingFilter] =
    useSessionViewState<PairingFilter>({
      id: "pairings.filter.v1",
      initialState: "all",
      parse: viewEnum(PAIRING_FILTERS),
      enabled: !denied && !authorizationDenied,
    });
  const [pairingSearch, setPairingSearch, reconcilePairingSearch] =
    useSessionViewState({
      id: "pairings.search.v1",
      initialState: "",
      parse: viewSearch,
      enabled: !denied && !authorizationDenied,
    });
  useSessionPageScroll({
    id: "pairings-v1",
    scope: JSON.stringify([pairingFilter, pairingSearch]),
    ready: hasData,
    enabled: !denied && !authorizationDenied,
  });
  const section =
    (readErrors.length
      ? readErrors
      : reads.filter(({ query }) => query.data === undefined)
    )
      .map(({ section }) => section)
      .join(", ") || t("admin.pairings.title");
  const retry = () => {
    for (const { query } of reads)
      if (query.error || query.data === undefined || denied)
        void query.refetch();
  };
  const readFeedback = (
    <QueryFeedback
      hasData={hasData}
      loading={!hasData}
      error={readErrors.length > 0}
      retrying={reads.some(({ query }) => query.isFetching)}
      loadingTitle={t("managementRecovery.loading", { section })}
      errorTitle={t(
        hasData
          ? "managementRecovery.refreshFailed"
          : "managementRecovery.loadFailed",
        { section },
      )}
      retryLabel={t("managementRecovery.retry", { section })}
      onRetry={retry}
    />
  );

  const create = api.admin.createPairing.useMutation();
  const update = api.admin.updatePairing.useMutation();
  const retryRoom = api.admin.retryRoomAllocation.useMutation();
  const autoAssignRooms = api.admin.autoAssignUnassignedRooms.useMutation();
  const setRoom = api.admin.setPairingRoom.useMutation();

  const del = api.admin.deletePairing.useMutation();
  const cancelAssignment = api.assignment.cancel.useMutation();
  const review = useActionReview();
  const revokeReview = review.revoke;
  // Concealing a denied page must also release its captured private evidence.
  // The shared controller retains admitted writes and accepted replay guards.
  useEffect(() => {
    if (denied || authorizationDenied || readOnly) revokeReview();
  }, [denied, authorizationDenied, readOnly, revokeReview]);

  // Creation and row editing have independent owners: opening an edit cannot overwrite a draft.
  const [createDraft, setCreateDraft] = useState<PairingForm>(EMPTY);
  const [editDraft, setEditDraft] = useState<PairingForm | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createReason, setCreateReason] = useState("");
  const [creationRiskOpen, setCreationRiskOpen] = useState(false);
  const editorFieldIds = useId();
  const {
    containerRef: editorValidationRef,
    attempted: editorAttempted,
    markAttempted: markEditorAttempted,
    resetValidation: resetEditorValidation,
  } = useFormValidation<HTMLFieldSetElement>();
  const form = editDraft ?? createDraft;
  const setForm = (next: SetStateAction<PairingForm>) => {
    if (editDraft)
      setEditDraft((current) =>
        typeof next === "function" ? next(current!) : next,
      );
    else setCreateDraft(next);
  };
  const [confirming, setConfirming] = useState(false);
  const arrivalSequence = useRef(0);
  const [arrival, setArrival] = useState<
    (NotificationRecordArrival & { selected?: boolean }) | null
  >(null);
  // Queue the validated location before reads settle so a user gesture can cancel
  // an unfinished arrival. Only the authorized matching row may reveal after commit.
  useEffect(() => {
    const resolve = () => {
      const hash = window.location.hash;
      setArrival(
        /^#[a-zA-Z0-9_-]{1,128}$/.test(hash)
          ? {
              hash,
              pathname: window.location.pathname,
              sequence: ++arrivalSequence.current,
            }
          : null,
      );
    };
    resolve();
    window.addEventListener("hashchange", resolve);
    return () => window.removeEventListener("hashchange", resolve);
  }, []);
  const arrivalKnown =
    !!arrival &&
    (pairings.data ?? []).some((row) => "#" + row.id === arrival.hash);
  if (arrival && (denied || authorizationDenied)) setArrival(null);
  else if (
    arrival &&
    !arrival.selected &&
    arrivalKnown &&
    !readBlocked &&
    !reads.some(({ query }) => query.isFetching)
  ) {
    // Consume an arrival once; later reads must not undo deliberate filtering.
    reconcilePairingFilter("all");
    reconcilePairingSearch("");
    setArrival({ ...arrival, selected: true });
  }
  useNotificationRecordReveal(
    arrival,
    hasData &&
      !readBlocked &&
      !denied &&
      !authorizationDenied &&
      arrivalKnown &&
      pairingFilter === "all" &&
      pairingSearch === "",
    (cancelled) =>
      setArrival((current) =>
        current?.sequence === cancelled.sequence ? null : current,
      ),
  );

  const [working, setWorking] = useState(false);
  const [writing, setWriting] = useState(false);
  const [completed, setCompleted] = useState<{
    outcome?: string;
    queued?: string;
  } | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [writeError, setWriteError] = useState<string>();
  const admitted = useRef(false);
  // A transport failure may hide a committed create; retain its receipt key
  // until an explicit new draft so retry cannot create a second pairing.
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  // The complete authorized read group settles before unlocking. Recovery never
  // invokes a scheduling mutation or silently adopts a new draft version.
  const refresh = useCallback(async () => {
    setWorking(true);
    setRefreshFailed(false);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.admin.pairings),
        () => invalidateAndReport(utils.admin.rooms),
        () => invalidateAndReport(utils.admin.timeSlots),
        () => invalidateAndReport(utils.notification.list),
        () => invalidateAndReport(utils.notification.unreadCount),
        () => invalidateAndReport(utils.tutor.myPairings),
        () => invalidateAndReport(utils.tutor.schedule),
        () => invalidateAndReport(utils.student.me),
        () => invalidateAndReport(utils.studentWorkflow.mine),
        () => invalidateAndReport(utils.pairingGroups.mine),
        () => invalidateAndReport(utils.sessionPlanning.agenda),
        () => invalidateWorkloads(utils, true),
      ]);
      return true;
    } catch {
      setRefreshFailed(true);
      return false;
    } finally {
      setWorking(false);
    }
  }, [utils]);
  const locked =
    readBlocked ||
    working ||
    !!completed ||
    refreshFailed ||
    !!pairings.error ||
    !!rooms.error ||
    !!timeSlots.error;
  // Room operations on one explicit member affect its complete reservation unit.
  const groupSubjectsByGroupId = useMemo(() => {
    const subjectsByGroup = new Map<string, string[]>();
    for (const member of pairings.data ?? []) {
      if (!member.groupId) continue;
      let list = subjectsByGroup.get(member.groupId);
      if (!list) {
        list = [];
        subjectsByGroup.set(member.groupId, list);
      }
      list.push(member.subject);
    }
    const joined = new Map<string, string>();
    for (const [groupId, list] of subjectsByGroup) {
      joined.set(groupId, list.join(" + "));
    }
    return joined;
  }, [pairings.data]);
  const groupSubjects = useCallback(
    (p: PairingRow) =>
      p.groupId ? groupSubjectsByGroupId.get(p.groupId) : undefined,
    [groupSubjectsByGroupId],
  );
  // Only persisted membership forms a lesson; matching clocks never imply a group.
  const pairingsById = useMemo(
    () => new Map((pairings.data ?? []).map((p) => [p.id, p])),
    [pairings.data],
  );
  const planEntries = useMemo(
    () =>
      pairingEntries(
        (pairings.data ?? []).map((pairing) => ({
          ...pairing,
          // Eligibility uses live coverage; the management summary retains the full
          // authorized roster, including inactive enrollment evidence.
          tutees: pairing.tutees.filter(
            (student) => student.tutee.status !== "INACTIVE",
          ),
        })),
      ),
    [pairings.data],
  );
  const groupByPairingId = useMemo(() => {
    const map = new Map<string, PairingPlanEntry>();
    for (const entry of planEntries) {
      if (!entry.groupId) continue;
      for (const p of entry.pairings) map.set(p.id, entry);
    }
    return map;
  }, [planEntries]);
  const assignableTutors = useMemo(
    () => (tutors.data ?? []).filter(isAssignableTutor),
    [tutors.data],
  );
  const groupOf = useCallback(
    (pairingId: string) => groupByPairingId.get(pairingId),
    [groupByPairingId],
  );
  const roomOnly = !!form.id && form.originalAssignment === assignmentKey(form);
  const reloadDraft = async () => {
    if (working || !form.id) return;
    setWorking(true);
    try {
      const result = await pairings.refetch({ throwOnError: true });
      const row = result.data?.find((p) => p.id === form.id);
      if (!row) throw new Error(a("readFailed"));
      setForm(loadPairingForm(row));
      setWriteError(undefined);
      admitted.current = false;
    } catch (error) {
      setWriteError(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking(false);
    }
  };
  const resetEditor = () => {
    setConfirming(false);
    resetEditorValidation();
    if (editDraft) setEditDraft(null);
    else {
      setCreateDraft(EMPTY);
      setCreateReason("");
      setCreateOpen(false);
      setCreateKey(crypto.randomUUID());
    }
    setCompleted(null);
    setWriteError(undefined);
    admitted.current = false;
  };
  const editing = editDraft !== null;

  const set = <K extends keyof PairingForm>(k: K, v: PairingForm[K]) => {
    setConfirming(false);
    setForm((f) => ({ ...f, [k]: v }));
  };

  const activeSlots = (timeSlots.data ?? []).filter(
    (s) => s.active || s.id === form.timeSlotId,
  );

  const originalPairing = pairings.data?.find(
    (pairing) => pairing.id === form.id,
  );
  const retainsAssignment =
    !!originalPairing &&
    originalPairing.tutorId === form.tutorId &&
    originalPairing.subject === form.subject &&
    form.tuteeIds.every((id) =>
      originalPairing.tutees.some((row) => row.tuteeId === id),
    );
  const selectedSubject = subjects.data?.find(
    (subject) => subject.name === form.subject,
  );
  const selectedSlot = timeSlots.data?.find(
    (slot) => slot.id === form.timeSlotId,
  );
  const hasCurrentRoster = form.tuteeIds.some((id) => {
    const row =
      (tutees.data ?? []).find((person) => person.id === id) ??
      originalPairing?.tutees.find((entry) => entry.tuteeId === id)?.tutee;
    return !!row && row.status !== "INACTIVE";
  });
  const proposals: WorkloadProposal[] = [
    {
      replacingPairingId: form.id ?? undefined,
      block:
        selectedSlot &&
        hasCurrentRoster &&
        (originalPairing?.termId ?? workloads.data?.termId)
          ? {
              id: form.id ?? "proposed-pairing",
              termId: originalPairing?.termId ?? workloads.data!.termId!,
              // Mirror the server's retained-group rule so an unchanged group
              // does not appear as an extra independent block in workload advice.
              groupId:
                originalPairing?.groupId &&
                groupOf(originalPairing.id)?.groupStatus !== "needsRepair" &&
                originalPairing.tutorId === form.tutorId &&
                originalPairing.timeSlotId === form.timeSlotId &&
                originalPairing.roomMode === form.roomMode &&
                (form.roomMode !== "FIXED" ||
                  originalPairing.roomId === form.roomId)
                  ? originalPairing.groupId
                  : null,
              scheduleConfirmed: true,
              dayOfWeek: selectedSlot.dayOfWeek,
              startMin: selectedSlot.startMin,
              endMin: selectedSlot.endMin,
            }
          : undefined,
    },
  ];
  const base = {
    ...(form.id ? {} : { clientKey: createKey }),
    tutorId: form.tutorId,
    roomId: form.roomMode === "FIXED" ? form.roomId || undefined : undefined,
    roomMode: form.roomMode === "LEGACY" ? undefined : form.roomMode,
    releaseRoomToAuto: form.releaseRoomToAuto,
    timeSlotId: form.timeSlotId,
    subject: form.subject,
    subjectId: selectedSubject?.id,
    tuteeIds: form.tuteeIds,
  };
  const payload = form.id
    ? {
        ...base,
        id: form.id,
        expectedRoomVersion: form.expectedRoomVersion,
        roomId:
          form.roomMode === "LEGACY"
            ? undefined
            : form.roomMode === "FIXED"
              ? form.roomId || null
              : null,
      }
    : base;
  const submit = async (overrideTicket?: string, prepared = false) => {
    // A background reference read cannot revoke an already prepared domain review.
    // New room-only saves stay read-gated; current authority, duplicate admission
    // and accepted-write synchronization locks apply to both paths.
    const preparedReview = prepared && confirming;
    if (
      readOnly ||
      denied ||
      authorizationDenied ||
      admitted.current ||
      working ||
      !!completed ||
      refreshFailed ||
      (!preparedReview && locked) ||
      (form.id && (!roomOnly || form.roomMode === "LEGACY"))
    )
      return;
    admitted.current = true;
    setWorking(true);
    setWriting(true);
    setWriteError(undefined);
    try {
      const result =
        roomOnly && form.id && form.roomMode !== "LEGACY"
          ? await setRoom.mutateAsync({
              id: form.id,
              roomMode: form.roomMode,
              roomId: form.roomMode === "FIXED" ? form.roomId : null,
              expectedRoomVersion: form.expectedRoomVersion!,
              releaseRoomToAuto: form.releaseRoomToAuto,
            })
          : await create.mutateAsync({
              ...base,
              overrideTicket,
              reason: createReason.trim(),
            });
      setCompleted({ outcome: result.roomOutcome });
      setConfirming(false);
      await refresh();
    } catch (error) {
      const queued = queuedApprovalId(error);
      if (queued) {
        setCompleted({ queued });
        setConfirming(false);
        await refresh();
      } else {
        setWriteError(error instanceof Error ? error.message : String(error));
        admitted.current = false;
        throw error; // Timed review may retry the same failed write; accepted outcomes never replay.
      }
    } finally {
      setWriting(false);
      setWorking(false);
    }
  };
  const { needsRoomReservations, unassignedRooms, unassignedReservations } =
    useMemo(() => {
      const needsKeys = new Set<string>();
      const unassigned: PairingRow[] = [];
      const reservations = new Map<string, PairingRow[]>();
      for (const p of pairings.data ?? []) {
        const key = p.groupId ? "group:" + p.groupId : "pairing:" + p.id;
        if (p.roomNeedsAssignment) needsKeys.add(key);
        if (
          p.scheduleConfirmed &&
          !p.room &&
          !p.roomId &&
          (p.roomMode === "AUTO" || p.roomMode === "LEGACY")
        ) {
          unassigned.push(p);
          let members = reservations.get(key);
          if (!members) {
            members = [];
            reservations.set(key, members);
          }
          members.push(p);
        }
      }
      return {
        needsRoomReservations: needsKeys.size,
        unassignedRooms: unassigned,
        unassignedReservations: reservations,
      };
    }, [pairings.data]);
  const error = writeError;
  // Filter and sort complete reservation units so a saved group's members stay
  // together, including when only one member needs a room or carries a deep link.
  const deferredPairingSearch = useDeferredValue(pairingSearch);
  // Never defer notification arrival reveals; only defer interactive search typing.
  const effectivePairingSearch = arrival
    ? pairingSearch
    : deferredPairingSearch;
  const entries = useMemo<PairingTableEntry[]>(() => {
    const rosterKey = (p: PairingRow) =>
      JSON.stringify(
        [...new Set(p.tutees.map((student) => student.tuteeId))].sort(),
      );
    const needle = effectivePairingSearch.trim();
    return planEntries
      .map((entry) => {
        const primary = pairingsById.get(entry.primary.id)!;
        const members = entry.pairings.map((p) => pairingsById.get(p.id)!);
        // Enrollment order does not change whether subjects share a roster.
        const primaryRosterKey = rosterKey(primary);
        return {
          ...entry,
          primary,
          pairings: members,
          // An explicit no-physical-room choice resolves the room requirement.
          active: members.every(
            (p) => p.scheduleConfirmed && (p.roomMode === "NONE" || !!p.room),
          ),
          sharedSubject: members.every((p) => p.subject === primary.subject),
          sharedRoster: members.every((p) => rosterKey(p) === primaryRosterKey),
        };
      })
      .filter((entry) => {
        switch (pairingFilter) {
          case "active":
            return entry.active;
          case "pending":
            return !entry.active;
          case "needsRoom":
            return entry.pairings.some((p) => p.roomNeedsAssignment);
          default:
            return true;
        }
      })
      .filter((entry) => {
        if (!needle) return true;
        // Match any member (tutor, tutee, subject, or room) while keeping complete saved groups intact.
        return entry.pairings.some(
          (member) =>
            matchesPersonSearch(member.tutor, needle, [
              member.subject,
              member.room?.name,
            ]) ||
            member.tutees.some((student) =>
              matchesPersonSearch(student.tutee, needle, []),
            ),
        );
      });
  }, [planEntries, pairingsById, pairingFilter, effectivePairingSearch]);
  const sortedEntries = useMemo(() => {
    if (sort.dir === "none") return entries;
    const entrySortValue = (entry: PairingTableEntry): string | number => {
      const p = entry.primary;
      switch (sort.key) {
        case "tutor":
          return personName(p.tutor);
        case "subject":
          return entry.sharedSubject
            ? p.subject
            : entry.pairings.map((member) => member.subject).join(" / ");
        case "when":
          return pairingScheduleSortValue(p);
        case "room":
          return p.scheduleConfirmed ? (p.room?.name ?? "") : "";
        case "tutees":
          return (entry.sharedRoster ? [p] : entry.pairings)
            .flatMap((member) =>
              member.tutees
                .map((student) => personName(student.tutee))
                .sort((a, b) => compare(a, b, locale)),
            )
            .join(" / ");
        default:
          return "";
      }
    };
    const direction = sort.dir === "asc" ? 1 : -1;
    return entries
      .map((entry, position) => ({
        entry,
        position,
        value: entrySortValue(entry),
      }))
      .sort((a, b) => {
        const unknown = Number(a.value === "") - Number(b.value === "");
        return (
          unknown ||
          compare(a.value, b.value, locale) * direction ||
          a.position - b.position
        );
      })
      .map(({ entry }) => entry);
  }, [entries, sort.dir, sort.key, personName, locale]);

  const roomGridProps = useMemo(() => {
    if (
      rooms.data === undefined ||
      timeSlots.data === undefined ||
      pairings.data === undefined
    ) {
      return null;
    }
    return {
      viewScope: [...new Set(pairings.data.map((pairing) => pairing.termId))]
        .sort()
        .join(","),
      rooms: rooms.data.map((r) => ({
        id: r.id,
        name: r.name,
        restrictToAllowedSlots: r.restrictToAllowedSlots,
        allowedSlots: r.allowedSlots,
      })),
      slots: timeSlots.data.filter((s) => s.active),
      pairings: pairings.data,
      blocks: rooms.data.flatMap((r) => r.unavailabilities),
    };
  }, [rooms.data, timeSlots.data, pairings.data]);

  const { open: openReview, blocked: isReviewBlocked } = review;
  const retryRoomMutateAsync = retryRoom.mutateAsync;
  const deletePairingMutateAsync = del.mutateAsync;
  const handleEditPairing = useCallback(
    (p: PairingRow) => {
      setConfirming(false);
      resetEditorValidation();
      setEditDraft(loadPairingForm(p));
    },
    [resetEditorValidation],
  );
  const handleTuteeIdsChange = useCallback(
    (nextIds: string[]) => {
      setConfirming(false);
      if (editing) {
        setEditDraft((current) =>
          current ? { ...current, tuteeIds: nextIds } : current,
        );
      } else {
        setCreateDraft((current) => ({ ...current, tuteeIds: nextIds }));
      }
    },
    [editing],
  );
  const handleRetryRoom = useCallback(
    (p: PairingRow) => {
      openReview({
        key: "room:" + p.id,
        title: a("retryAllocation"),
        description: a("retryHelp"),
        confirmLabel: a("retryAllocation"),
        confirmVariant: "primary",
        details: (
          <p>
            {personName(p.tutor)} · {p.subject}
            {groupSubjects(p) && (
              <span className="mt-2 block">
                {a("groupScope", {
                  subjects: groupSubjects(p)!,
                })}
              </span>
            )}
          </p>
        ),
        commit: () =>
          retryRoomMutateAsync({
            id: p.id,
            expectedRoomVersion: p.roomVersion,
          }),
        refresh: async () => {
          if (!(await refresh())) throw new Error(a("readFailed"));
        },
        approvalId: queuedApprovalId,
        repeatAfterRefresh: true,
      });
    },
    [openReview, a, personName, groupSubjects, retryRoomMutateAsync, refresh],
  );
  const handleDeletePairing = useCallback(
    (p: PairingRow) => {
      openReview({
        key: p.id,
        title: t("actionReview.pairingTitle"),
        description: t("actionReview.pairingHelp"),
        confirmLabel: t("admin.pairings.delete"),
        confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
        reason: {
          label: t("actionReview.reasonLabel"),
          placeholder: t("actionReview.reasonPlaceholder"),
          required: true,
        },
        details: (
          <p>
            {personName(p.tutor)} · {p.subject}
            <br />
            {p.tutees.map((entry) => personName(entry.tutee)).join(", ")}
          </p>
        ),
        commit: (reason) => deletePairingMutateAsync({ id: p.id, reason }),
        refresh: async () => {
          if (!(await refresh())) throw new Error(a("readFailed"));
        },
        approvalId: queuedApprovalId,
      });
    },
    [openReview, t, personName, deletePairingMutateAsync, refresh, a],
  );

  const subjectMissing = !retainsAssignment && !form.subject;
  const subjectInactive =
    !retainsAssignment &&
    form.subject !== "" &&
    (!selectedSubject?.active || selectedSubject.level?.active === false);
  const tutorMissing = !form.tutorId;
  const timeSlotMissing =
    (!roomOnly || form.roomMode === "LEGACY") && !form.timeSlotId;
  const fixedRoomMissing = form.roomMode === "FIXED" && !form.roomId;
  const createReasonMissing = !editing && !createReason.trim();
  const hasOrdinaryValidationErrors =
    subjectMissing ||
    tutorMissing ||
    timeSlotMissing ||
    fixedRoomMissing ||
    createReasonMissing;
  const safetyGateDisabled =
    readBlocked ||
    locked ||
    subjectInactive ||
    (form.originalRoomMode === "FIXED" &&
      form.roomMode === "AUTO" &&
      !form.releaseRoomToAuto);
  const subjectErrorId = `${editorFieldIds}-subject-err`;
  const tutorErrorId = `${editorFieldIds}-tutor-err`;
  const roomErrorId = `${editorFieldIds}-room-err`;
  const slotErrorId = `${editorFieldIds}-slot-err`;
  const reasonErrorId = `${editorFieldIds}-reason-err`;

  // Creation and row editing share the same fields, validation and confirmation ticket flow.
  const editor = (
    <fieldset
      ref={editorValidationRef}
      disabled={locked}
      className={editing ? "min-w-0 space-y-3" : "card min-w-0 p-5"}
    >
      {!editing && (
        <h2 className="section-title">{t("admin.pairings.newPairing")}</h2>
      )}

      <p className="muted mt-1">{t("admin.pairings.slotHelp")}</p>
      {originalPairing && groupSubjects(originalPairing) && (
        <InlineNotice>
          {a("groupScope", { subjects: groupSubjects(originalPairing)! })}
        </InlineNotice>
      )}
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <Select
            label={t("admin.pairings.subject")}
            value={form.subject}
            invalid={editorAttempted && subjectMissing}
            errorId={
              editorAttempted && subjectMissing ? subjectErrorId : undefined
            }
            onChange={(value) => set("subject", value)}
            options={[
              { value: "", label: "—" },
              ...(!selectedSubject && form.subject
                ? [{ value: form.subject, label: form.subject }]
                : []),
              ...(subjects.data ?? [])
                .filter(
                  (subject) =>
                    (subject.active && subject.level?.active !== false) ||
                    subject.name === form.subject,
                )
                .map((subject) => ({
                  value: subject.name,
                  label: subject.name,
                })),
            ]}
          />
          <FieldError id={subjectErrorId}>
            {editorAttempted && subjectMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
        <div>
          <QualifiedTutorSelect
            label={t("admin.pairings.tutor")}
            value={form.tutorId}
            subjectId={selectedSubject?.id ?? ""}
            invalid={editorAttempted && tutorMissing}
            errorId={editorAttempted && tutorMissing ? tutorErrorId : undefined}
            onChange={(value) => set("tutorId", value)}
            tutors={assignableTutors}
            retainedTutor={originalPairing?.tutor}
          />
          <FieldError id={tutorErrorId}>
            {editorAttempted && tutorMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
        <Select
          label={a("modeLabel")}
          value={form.roomMode}
          onChange={(v) => {
            set("roomMode", v as PairingForm["roomMode"]);
            set("releaseRoomToAuto", false);
          }}
          options={[
            ...(form.roomMode === "LEGACY"
              ? [{ value: "LEGACY", label: a("mode.LEGACY") }]
              : []),
            ...["AUTO", "FIXED", "NONE"].map((value) => ({
              value,
              label: a(`mode.${value}`),
            })),
          ]}
        />
        {form.roomMode === "FIXED" && (
          <div>
            <Select
              label={a("room")}
              value={form.roomId}
              invalid={editorAttempted && fixedRoomMissing}
              errorId={
                editorAttempted && fixedRoomMissing ? roomErrorId : undefined
              }
              onChange={(v) => set("roomId", v)}
              options={[
                { value: "", label: "—" },
                ...(rooms.data ?? []).map((r) => ({
                  value: r.id,
                  label: r.name,
                })),
              ]}
            />
            <FieldError id={roomErrorId}>
              {editorAttempted && fixedRoomMissing
                ? t("formValidation.selectOption")
                : null}
            </FieldError>
          </div>
        )}
        <div>
          <Select
            label={t("admin.pairings.timeSlot")}
            value={form.timeSlotId}
            invalid={editorAttempted && timeSlotMissing}
            errorId={
              editorAttempted && timeSlotMissing ? slotErrorId : undefined
            }
            onChange={(v) => set("timeSlotId", v)}
            options={[
              {
                value: "",
                label: editing
                  ? t("scheduling.noLinkedSlot")
                  : t("admin.pairings.selectSlot"),
              },
              ...activeSlots.map((s) => ({
                value: s.id,
                label: `${s.label} · ${formatWeekday(s.dayOfWeek, locale)} ${minToHm(s.startMin)}–${minToHm(s.endMin)}`,
              })),
            ]}
          />
          <FieldError id={slotErrorId}>
            {editorAttempted && timeSlotMissing
              ? t("formValidation.selectOption")
              : null}
          </FieldError>
        </div>
      </div>

      <p className="muted mt-3">{a("modeHelp")}</p>
      {form.originalRoomMode === "FIXED" && form.roomMode === "AUTO" && (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
          <p>{a("releaseHelp")}</p>
          <label className="mt-2 flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={form.releaseRoomToAuto}
              onChange={(e) => set("releaseRoomToAuto", e.target.checked)}
            />
            {a("release")}
          </label>
        </div>
      )}
      <PairingTuteePicker
        tutees={tutees.data ?? EMPTY_TUTEE_ROWS}
        originalPairing={originalPairing}
        selectedIds={form.tuteeIds}
        onChange={handleTuteeIdsChange}
        personName={personName}
      />

      {!editing && (
        <div className="mt-3">
          <label className="block space-y-1">
            <span className="label">
              {t("actionReview.reasonLabel")}
              <FieldRequirement state="required" />
            </span>
            <textarea
              name="reason"
              required
              maxLength={1000}
              rows={3}
              placeholder={t("actionReview.reasonPlaceholder")}
              value={createReason}
              aria-invalid={editorAttempted && createReasonMissing ? true : undefined}
              aria-describedby={
                editorAttempted && createReasonMissing
                  ? reasonErrorId
                  : undefined
              }
              onChange={(event) => setCreateReason(event.target.value)}
              className="input min-h-24 w-full"
            />
          </label>
          <FieldError id={reasonErrorId}>
            {editorAttempted && createReasonMissing
              ? t("formValidation.enterReason")
              : null}
          </FieldError>
        </div>
      )}

      <div className="mt-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => {
            if (safetyGateDisabled) return;
            if (hasOrdinaryValidationErrors) {
              markEditorAttempted();
              return;
            }
            resetEditorValidation();
            if (roomOnly && form.roomMode !== "LEGACY")
              void submit().catch(() => undefined);
            else setConfirming(true);
          }}
          disabled={safetyGateDisabled}
          className="btn-primary min-h-11 lg:min-h-10"
        >
          {editing
            ? t("admin.pairings.saveChanges")
            : t("admin.pairings.createPairing")}
        </button>

        {error && (
          <span role="alert" className="text-sm text-red-600">
            {error}
          </span>
        )}
      </div>
    </fieldset>
  );

  const saveNotices = (
    <div className="space-y-3">
      {completed && (
        <InlineNotice
          tone={
            completed.queued || completed.outcome === "UNAVAILABLE"
              ? "warning"
              : "success"
          }
          announcement="status"
        >
          {completed.queued ? (
            <>
              {a("queued")}{" "}
              <Link
                className="link"
                href={`/admin/approvals?request=${encodeURIComponent(completed.queued)}`}
              >
                {a("review")}
              </Link>
            </>
          ) : (
            a(`outcome.${completed.outcome ?? "UNASSIGNED"}`)
          )}
        </InlineNotice>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={() => void refresh()}>
              {a("retryRefresh")}
            </Button>
          }
        >
          {completed ? a("savedRefreshFailed") : a("readFailed")}
        </InlineNotice>
      )}
      {(pairings.error ?? rooms.error ?? timeSlots.error) && !refreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={() => void refresh()}>
              {a("retryRefresh")}
            </Button>
          }
        >
          {a("readFailed")}
        </InlineNotice>
      )}
    </div>
  );

  if (denied || authorizationDenied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{t("admin.pairings.title")}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.pairings.title"),
          })}
          action={
            <Button
              size="compact"
              disabled={reads.some(({ query }) => query.isFetching)}
              onClick={retry}
            >
              {t("managementRecovery.retry", {
                section: t("admin.pairings.title"),
              })}
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">{t("admin.pairings.title")}</h1>
        {!readOnly && hasData && (
          <Button
            variant="secondary"
            aria-haspopup="dialog"
            disabled={working || refreshFailed || readBlocked}
            onClick={() => {
              if (working || refreshFailed || readBlocked) return;
              if (completed) resetEditor();
              setCreationRiskOpen(true);
            }}
          >
            {t("admin.pairings.newPairing")}
          </Button>
        )}
      </div>
      {readFeedback}
      {!editing && !createOpen && saveNotices}
      {!readOnly && (
        <>
          <p className="muted text-sm">{workloadText("staffHelp")}</p>
          <AssignmentWorkloadFeedback />
        </>
      )}

      {/* Entry consent never replaces the assignment review or its server ticket. */}
      {!readOnly && hasData && creationRiskOpen && (
        <CreationRiskDialog
          kind="pairing"
          continueDisabled={locked}
          onCancel={() => setCreationRiskOpen(false)}
          onContinue={() => {
            if (locked) return false;
            setCreationRiskOpen(false);
            setCreateOpen(true);
          }}
        />
      )}

      {/* Slot × room schedule grid */}
      <PairingsRoomSchedule
        hasData={hasData}
        viewEnabled={!denied && !authorizationDenied}
        roomGridProps={roomGridProps}
      />

      {!readOnly && hasData && (editing || createOpen) && (
        <ProfileDialog
          title={t(
            editing
              ? "admin.pairings.editPairing"
              : "admin.pairings.newPairing",
          )}
          size="wide"
          tone={!editing || !roomOnly ? "warning" : "default"}
          pending={writing || review.busy}
          onClose={() => {
            if (writing || confirming || review.busy) return;
            if (completed && !refreshFailed) {
              resetEditor();
              return;
            }
            if (editing) setEditDraft(null);
            else setCreateOpen(false);
          }}
        >
          {editing && (
            <div className="mb-3">
              <InlineNotice tone="warning">
                {t("admin.interventions.staffPairingNotice")}
              </InlineNotice>
            </div>
          )}
          {readFeedback}
          {saveNotices}
          {editor}
          {error && !completed && editing && (
            <Button disabled={working} onClick={() => void reloadDraft()}>
              {a("reload")}
            </Button>
          )}
        </ProfileDialog>
      )}

      {confirming && (
        <WorkloadAssignmentConfirmation
          operation={editing ? "admin.updatePairing" : "admin.createPairing"}
          payload={payload}
          onConfirm={async (ticket) => {
            if (editing) {
              setConfirming(false);
              let ticketLive = Boolean(ticket);
              const cancelLiveTicket = () => {
                if (!ticket || !ticketLive) return;
                ticketLive = false;
                cancelAssignment.mutate({ ticket });
              };
              const captured = {
                ...base,
                id: form.id!,
                expectedRoomVersion: form.expectedRoomVersion,
                roomId:
                  form.roomMode === "LEGACY"
                    ? undefined
                    : form.roomMode === "FIXED"
                      ? form.roomId || null
                      : null,
                overrideTicket: ticket,
              };
              review.open({
                key: `pairing-override:${form.id}:${form.expectedRoomVersion ?? "none"}:${assignmentKey(form)}:${form.roomMode}:${form.roomId}`,
                title: t("admin.interventions.confirmPairingOverrideTitle"),
                description: t("admin.interventions.confirmPairingOverride"),
                confirmLabel: t("admin.pairings.saveChanges"),
                confirmVariant: "primary",
                tone: "warning",
                confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                allowRetry: !ticket,
                onCancel: cancelLiveTicket,
                reason: {
                  label: t("actionReview.reasonLabel"),
                  placeholder: t("actionReview.reasonPlaceholder"),
                  required: true,
                },
                commit: async (reason) => {
                  if (
                    readOnly ||
                    denied ||
                    authorizationDenied ||
                    admitted.current ||
                    working ||
                    !!completed ||
                    refreshFailed
                  ) {
                    throw new Error(t("actionReview.failed"));
                  }
                  if (ticket && !ticketLive) {
                    throw new Error(
                      t("assignmentQualification.confirmationExpired"),
                    );
                  }
                  admitted.current = true;
                  setWorking(true);
                  setWriting(true);
                  setWriteError(undefined);
                  try {
                    const result = await update.mutateAsync({
                      ...captured,
                      reason,
                    });
                    ticketLive = false;
                    setCompleted({ outcome: result.roomOutcome });
                    return result.roomOutcome;
                  } catch (err) {
                    const queued = queuedApprovalId(err);
                    if (queued) {
                      ticketLive = false;
                      setCompleted({ queued });
                    } else {
                      admitted.current = false;
                      cancelLiveTicket();
                    }
                    throw err;
                  } finally {
                    setWriting(false);
                    setWorking(false);
                  }
                },
                renderResult: (outcome) =>
                  typeof outcome === "string" ? (
                    <p>{a(`outcome.${outcome}`)}</p>
                  ) : null,
                refresh: async () => {
                  if (!(await refresh())) throw new Error(a("readFailed"));
                },
                approvalId: queuedApprovalId,
                repeatAfterRefresh: true,
              });
              return;
            }
            return submit(ticket, true);
          }}
          onCancel={() => setConfirming(false)}
          busy={working}
          error={error}
          tutorId={form.tutorId}
          proposals={proposals}
        />
      )}
      <FilterToolbar
        label={a("filter")}
        summary={a("summaryLegend")}
        actions={
          <>
            {!readOnly && (
              <Button
                size="compact"
                disabled={
                  readBlocked ||
                  working ||
                  refreshFailed ||
                  review.blocked("room:all") ||
                  !unassignedRooms.length ||
                  unassignedRooms.length > 500
                }
                onClick={() =>
                  review.open({
                    key: "room:all",
                    title: a("autoAssignAll"),
                    description: a("autoAssignHelp"),
                    confirmLabel: a("autoAssignAll"),
                    confirmVariant: "primary",
                    details: (
                      <div className="space-y-3">
                        <p>
                          {a("autoAssignCount", {
                            count: unassignedReservations.size,
                          })}
                        </p>
                        <ul className="max-h-60 list-inside list-disc space-y-3 overflow-y-auto">
                          {[...unassignedReservations].map(([key, members]) => (
                            <li key={key}>
                              {personName(members[0]!.tutor)} ·{" "}
                              {members.map((p) => p.subject).join(" / ")}
                              <span className="block text-sm text-slate-600">
                                {pairingScheduleText(
                                  members[0]!,
                                  t("scheduling.awaiting"),
                                  locale,
                                )}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ),
                    commit: async () => {
                      const result = await autoAssignRooms.mutateAsync({
                        targets: unassignedRooms.map((p) => ({
                          id: p.id,
                          expectedRoomVersion: p.roomVersion,
                        })),
                      });
                      return a("autoAssignResult", result);
                    },
                    renderResult: (result) =>
                      typeof result === "string" ? <p>{result}</p> : null,
                    refresh: async () => {
                      if (!(await refresh())) throw new Error(a("readFailed"));
                    },
                    approvalId: queuedApprovalId,
                    repeatAfterRefresh: true,
                  })
                }
              >
                {a("autoAssignAll")}
              </Button>
            )}
            <Button
              size="compact"
              disabled={working}
              onClick={() => void refresh()}
            >
              {a("refresh")}
            </Button>
          </>
        }
      >
        {PAIRING_FILTERS.map((filter) => (
          <ChoiceButton
            key={filter}
            selected={pairingFilter === filter}
            onClick={() => {
              setArrival(null);
              setPairingFilter(filter);
            }}
          >
            {filter === "needsRoom"
              ? a("needsRoomReservations", { count: needsRoomReservations })
              : a(filter)}
          </ChoiceButton>
        ))}
        <label className="min-w-0 flex-1 basis-52">
          <span className="sr-only">{t("admin.pairings.searchPairings")}</span>
          <input
            type="search"
            className="input control-compact w-full"
            aria-label={t("admin.pairings.searchPairings")}
            placeholder={t("admin.pairings.searchPlaceholder")}
            value={pairingSearch}
            onChange={(event) => {
              setArrival(null);
              setPairingSearch(event.target.value);
            }}
          />
        </label>
      </FilterToolbar>
      {!readOnly && unassignedRooms.length > 500 && (
        <InlineNotice tone="warning">{a("autoAssignLimit")}</InlineNotice>
      )}
      {pairings.data && entries.length === 0 && (
        <StatePanel
          kind="empty"
          title={
            pairings.data.length > 0 &&
            (pairingFilter !== "all" || pairingSearch.trim() !== "")
              ? a("noMatches")
              : a("empty")
          }
          action={
            pairings.data.length > 0 &&
            (pairingFilter !== "all" || pairingSearch.trim() !== "") ? (
              <Button
                size="compact"
                onClick={() => {
                  setPairingFilter("all");
                  setPairingSearch("");
                }}
              >
                {t("admin.summary.resetFilters")}
              </Button>
            ) : undefined
          }
        />
      )}
      {/* Pairing-level facts stay in the summary. Allocation intent belongs in
          details; tutor-wide workload advice stays beside assignment decisions. */}
      <PairingsTable
        sortedEntries={sortedEntries}
        sort={sort}
        groupByPairingId={groupByPairingId}
        readOnly={readOnly}
        locked={locked}
        readBlocked={readBlocked}
        working={working}
        refreshFailed={refreshFailed}
        locale={locale}
        personName={personName}
        isReviewBlocked={isReviewBlocked}
        onEdit={handleEditPairing}
        onRetryRoom={handleRetryRoom}
        onDelete={handleDeletePairing}
      />
      {!readOnly && review.dialog}
    </div>
  );
}

const EMPTY_TUTEE_ROWS: readonly PairingTuteeRow[] = [];

const PairingTuteePicker = memo(function PairingTuteePicker({
  tutees,
  originalPairing,
  selectedIds,
  onChange,
  personName,
}: {
  tutees: readonly PairingTuteeRow[];
  originalPairing: PairingRow | undefined;
  selectedIds: readonly string[];
  onChange: (nextIds: string[]) => void;
  personName: (
    person:
      | {
          englishName: string;
          username?: string | null;
          user?: { username?: string | null } | null;
          owner?: { username?: string | null } | null;
        }
      | undefined,
    missingId?: string,
  ) => string;
}) {
  const t = useTranslations();
  const [tuteeSearch, setTuteeSearch] = useState("");
  const deferredSearch = useDeferredValue(tuteeSearch);
  const indexedTutees = useMemo(
    () =>
      tutees.map((person) => ({
        person,
        terms: buildPersonSearchTerms(person),
      })),
    [tutees],
  );
  const tuteesById = useMemo(
    () => new Map(tutees.map((row) => [row.id, row])),
    [tutees],
  );
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const visibleTutees = useMemo(() => {
    const needle = normalizeSearchText(deferredSearch);
    if (!needle) return tutees;
    return indexedTutees
      .filter((entry) => matchesNormalizedSearchTerms(entry.terms, needle))
      .map((entry) => entry.person);
  }, [tutees, indexedTutees, deferredSearch]);

  return (
    <fieldset className="mt-3">
      <legend className="label">{t("admin.pairings.tutees")}</legend>
      <label className="mt-2 block">
        <span className="label">{t("admin.pairings.searchTutees")}</span>
        <input
          type="search"
          className="input w-full"
          value={tuteeSearch}
          onChange={(event) => setTuteeSearch(event.target.value)}
        />
      </label>
      <p className="muted mt-2 text-sm" role="status">
        {t("admin.pairings.selectedTutees", { count: selectedIds.length })}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {selectedIds.map((id) => {
          const person =
            tuteesById.get(id) ??
            originalPairing?.tutees.find((row) => row.tuteeId === id)?.tutee;
          return (
            <Button
              key={id}
              size="compact"
              aria-label={t("admin.pairings.removeSelected", {
                name: personName(person, id),
              })}
              onClick={() =>
                onChange(selectedIds.filter((selected) => selected !== id))
              }
            >
              {personName(person, id)} ×
            </Button>
          );
        })}
      </div>
      {/* Filtering changes visibility, never selection. Keep long names readable in a bounded list. */}
      <PairingTuteeChecklist
        visibleTutees={visibleTutees}
        selectedIds={selectedIds}
        selectedIdSet={selectedIdSet}
        personName={personName}
        onChange={onChange}
      />
    </fieldset>
  );
});

const PairingTuteeChecklist = memo(function PairingTuteeChecklist({
  visibleTutees,
  selectedIds,
  selectedIdSet,
  personName,
  onChange,
}: {
  visibleTutees: readonly PairingTuteeRow[];
  selectedIds: readonly string[];
  selectedIdSet: ReadonlySet<string>;
  personName: (
    person:
      | {
          englishName: string;
          username?: string | null;
          user?: { username?: string | null } | null;
          owner?: { username?: string | null } | null;
        }
      | undefined,
    missingId?: string,
  ) => string;
  onChange: (nextIds: string[]) => void;
}) {
  return (
    <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-slate-200 p-2">
      {visibleTutees.map((person) => (
        <label
          key={person.id}
          className="flex min-h-11 items-center gap-3 rounded px-2 py-2 text-sm [overflow-wrap:anywhere]"
        >
          <input
            type="checkbox"
            checked={selectedIdSet.has(person.id)}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...selectedIds, person.id]
                  : selectedIds.filter((id) => id !== person.id),
              )
            }
          />
          {personName(person)}
        </label>
      ))}
    </div>
  );
});

const PairingsRoomSchedule = memo(function PairingsRoomSchedule({
  hasData,
  viewEnabled,
  roomGridProps,
}: {
  hasData: boolean;
  viewEnabled: boolean;
  roomGridProps: {
    viewScope: string;
    rooms: {
      id: string;
      name: string;
      restrictToAllowedSlots: boolean;
      allowedSlots: RouterOutputs["admin"]["rooms"][number]["allowedSlots"];
    }[];
    slots: RouterOutputs["admin"]["timeSlots"];
    pairings: PairingRow[];
    blocks: RouterOutputs["admin"]["rooms"][number]["unavailabilities"];
  } | null;
}) {
  const t = useTranslations();
  return (
    <DisclosureSection
      title={t("admin.pairings.roomSchedule")}
      lifetime="retained"
    >
      {roomGridProps && (
        <RoomGrid
          catalogReady={hasData}
          viewEnabled={viewEnabled}
          viewScope={roomGridProps.viewScope}
          rooms={roomGridProps.rooms}
          slots={roomGridProps.slots}
          pairings={roomGridProps.pairings}
          blocks={roomGridProps.blocks}
        />
      )}
    </DisclosureSection>
  );
});

const PairingsTable = memo(function PairingsTable({
  sortedEntries,
  sort,
  groupByPairingId,
  readOnly,
  locked,
  readBlocked,
  working,
  refreshFailed,
  locale,
  personName,
  isReviewBlocked,
  onEdit,
  onRetryRoom,
  onDelete,
}: {
  sortedEntries: readonly PairingTableEntry[];
  sort: Sort;
  groupByPairingId: ReadonlyMap<string, PairingPlanEntry>;
  readOnly: boolean;
  locked: boolean;
  readBlocked: boolean;
  working: boolean;
  refreshFailed: boolean;
  locale: string;
  personName: (
    person:
      | {
          englishName: string;
          username?: string | null;
          user?: { username?: string | null } | null;
          owner?: { username?: string | null } | null;
        }
      | undefined,
    missingId?: string,
  ) => string;
  isReviewBlocked: (key: string) => boolean;
  onEdit: (pairing: PairingRow) => void;
  onRetryRoom: (pairing: PairingRow) => void;
  onDelete: (pairing: PairingRow) => void;
}) {
  const t = useTranslations();
  const a = useTranslations("roomAllocation");
  const todayKey = programDateKey(new Date(), DEFAULT_TIME_ZONE);
  return (
    <div className="card overflow-hidden">
      <SummaryTable label={t("admin.pairings.title")}>
        <thead>
          <tr>
            <SortHeader sort={sort} sortKey="tutor">
              {t("admin.pairings.colTutor")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="subject">
              {t("admin.pairings.colSubject")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="when">
              {t("admin.pairings.colWhen")}
            </SortHeader>
            <SortHeader sort={sort} sortKey="room">
              {t("admin.pairings.colRoom")}
            </SortHeader>
            <SortHeader
              sort={sort}
              sortKey="tutees"
              className="whitespace-nowrap"
            >
              {t("admin.pairings.colTutees")}
            </SortHeader>
            <th scope="col" className="table-actions-heading">
              {t("tablePatterns.actions")}
            </th>
          </tr>
        </thead>
        {sortedEntries.map((entry) => (
          <tbody
            key={entry.id}
            data-pairing-group={entry.groupId ?? undefined}
            className="border-b border-slate-100 last:border-b-0"
          >
            {/* Keep saved members adjacent, but repeat each member's own facts
                  so its trailing actions always have a complete row context. */}
            {entry.pairings.map((p) => {
              const groupEntry = groupByPairingId.get(p.id);
              return (
                <tr
                  key={p.id}
                  id={p.id}
                  className="scroll-mt-24 target:bg-amber-50 target:outline-2 target:outline-amber-600"
                >
                  <td className="font-medium text-slate-900">
                    {personName(p.tutor)}
                  </td>
                  <td>{p.subject}</td>
                  <td data-sort-value={pairingScheduleSortValue(p)}>
                    {pairingScheduleText(p, t("scheduling.awaiting"), locale)}
                    {p.scheduleConfirmed &&
                      p.scheduleEffectiveFrom &&
                      p.scheduleEffectiveFrom > todayKey && (
                        <span className="mt-0.5 block text-xs text-slate-600">
                          {t("scheduling.takesEffectOn", {
                            date: formatCalendarDate(
                              p.scheduleEffectiveFrom,
                              locale,
                            ),
                          })}
                        </span>
                      )}
                  </td>
                  <td
                    data-sort-value={
                      p.scheduleConfirmed ? (p.room?.name ?? "") : ""
                    }
                  >
                    <PairingRoomSummary pairing={p} />
                  </td>
                  <td>
                    {p.tutees.length ? (
                      <ul className="space-y-1">
                        {p.tutees.map((student) => (
                          <li key={student.tuteeId}>
                            {personName(student.tutee)}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      "—"
                    )}
                  </td>
                  <TableActions>
                    <TableDetails title={`${personName(p.tutor)} · ${p.subject}`}>
                      {groupEntry &&
                        (() => {
                          const roster = [
                            ...new Map(
                              groupEntry.pairings.flatMap((member) =>
                                member.tutees.map(
                                  (student) =>
                                    [student.tuteeId, student] as const,
                                ),
                              ),
                            ).values(),
                          ];
                          return (
                            <section className="space-y-3 rounded-lg border border-slate-200 p-3">
                              <h3 className="font-semibold break-all">
                                {t("pairingGroups.reference", {
                                  id: groupEntry.groupId!,
                                })}
                              </h3>
                              <p>
                                {t(
                                  `pairingGroups.status.${groupEntry.groupStatus ?? "needsRepair"}`,
                                )}
                              </p>
                              {groupEntry.groupStatus === "needsRepair" && (
                                <InlineNotice tone="warning">
                                  {t("pairingGroups.needsRepair")}
                                </InlineNotice>
                              )}
                              <dl className="space-y-2 text-sm">
                                <div>
                                  <dt className="label">
                                    {t("pairingGroups.primary")}
                                  </dt>
                                  <dd>{groupEntry.primary.subject}</dd>
                                </div>
                                <div>
                                  <dt className="label">
                                    {t("pairingGroups.members")}
                                  </dt>
                                  <dd>
                                    {[
                                      ...new Set(
                                        groupEntry.pairings.map(
                                          (member) => member.subject,
                                        ),
                                      ),
                                    ].join(" + ")}
                                  </dd>
                                </div>
                              </dl>
                              <h4 className="font-medium">
                                {t("pairingGroups.combinedRoster")}
                              </h4>
                              <ul className="space-y-2 text-sm">
                                {roster.map((student) => (
                                  <li key={student.tuteeId}>
                                    <p>{personName(student.tutee)}</p>
                                    <p className="muted">
                                      {groupEntry.pairings
                                        .filter((member) =>
                                          member.tutees.some(
                                            (item) =>
                                              item.tuteeId === student.tuteeId,
                                          ),
                                        )
                                        .map((member) => member.subject)
                                        .filter(
                                          (subject, index, all) =>
                                            all.indexOf(subject) === index,
                                        )
                                        .join(", ")}
                                    </p>
                                  </li>
                                ))}
                              </ul>
                            </section>
                          );
                        })()}
                      <dl className="space-y-3">
                        <div>
                          <dt className="label">{t("admin.pairings.colWhen")}</dt>
                          <dd>
                            {pairingScheduleText(
                              p,
                              t("scheduling.awaiting"),
                              locale,
                            )}
                            {p.scheduleConfirmed &&
                              p.scheduleEffectiveFrom &&
                              p.scheduleEffectiveFrom > todayKey && (
                                <span className="mt-0.5 block text-xs text-slate-600">
                                  {t("scheduling.takesEffectOn", {
                                    date: formatCalendarDate(
                                      p.scheduleEffectiveFrom,
                                      locale,
                                    ),
                                  })}
                                </span>
                              )}
                          </dd>
                        </div>
                        <div>
                          <dt className="label">{t("admin.pairings.colSlot")}</dt>
                          <dd>{p.timeSlot?.label ?? "—"}</dd>
                        </div>
                        <div>
                          <dt className="label">{t("admin.pairings.colRoom")}</dt>
                          <dd>
                            <RoomAllocationStatus pairing={p} />
                          </dd>
                        </div>
                      </dl>
                      <h3 className="font-semibold">
                        {t("admin.pairings.colTutees")}
                      </h3>
                      <ul className="list-inside list-disc">
                        {p.tutees.map((student) => (
                          <li key={student.tuteeId}>
                            {personName(student.tutee)}
                          </li>
                        ))}
                      </ul>
                    </TableDetails>
                    {!readOnly && (
                      <>
                        <TableAction
                          aria-label={`${t("admin.pairings.edit")}: ${personName(p.tutor)} · ${p.subject}`}
                          disabled={locked}
                          onClick={() => onEdit(p)}
                        >
                          {t("admin.pairings.edit")}
                        </TableAction>
                        {p.roomNeedsAssignment && (
                          <TableAction
                            disabled={
                              readBlocked ||
                              working ||
                              refreshFailed ||
                              isReviewBlocked("room:" + p.id)
                            }
                            onClick={() => onRetryRoom(p)}
                          >
                            {a("retryAllocation")}
                          </TableAction>
                        )}
                        <TableAction
                          variant="danger"
                          disabled={
                            readBlocked ||
                            isReviewBlocked(p.id) ||
                            working ||
                            refreshFailed
                          }
                          onClick={() => onDelete(p)}
                        >
                          {t("admin.pairings.delete")}
                        </TableAction>
                      </>
                    )}
                  </TableActions>
                </tr>
              );
            })}
          </tbody>
        ))}
      </SummaryTable>
    </div>
  );
});

function Select({
  label,
  value,
  onChange,
  options,
  invalid = false,
  errorId,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
  invalid?: boolean;
  errorId?: string;
}) {
  return (
    <label className="space-y-1 text-sm">
      <span className="label">{label}</span>
      <select
        aria-label={label}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={errorId}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="select min-h-11 lg:min-h-10"
      >
        {!options.some((o) => o.value === "") && <option value="">—</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
