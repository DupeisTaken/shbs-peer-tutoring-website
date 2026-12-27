"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useTranslations } from "next-intl";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { formatLocaleList } from "~/lib/locale-collator";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { viewEnum, viewSearch } from "~/lib/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { api } from "~/trpc/react";
import {
  PAIRING_FILTERS,
  accessDenied,
  type PairingFilter,
} from "./pairing-helpers";

export function usePairingsData() {
  const t = useTranslations();
  const locale = useSafeLocale();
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
  const anyFetching = reads.some(({ query }) => query.isFetching);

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
    formatLocaleList(
      (readErrors.length
        ? readErrors
        : reads.filter(({ query }) => query.data === undefined)
      ).map(({ section }) => section),
      locale,
    ) || t("admin.pairings.title");

  const retry = () => {
    for (const { query } of reads)
      if (query.error || query.data === undefined || denied)
        void query.refetch();
  };

  const create = api.admin.createPairing.useMutation();
  const update = api.admin.updatePairing.useMutation();
  const retryRoom = api.admin.retryRoomAllocation.useMutation();
  const autoAssignRooms = api.admin.autoAssignUnassignedRooms.useMutation();
  const setRoom = api.admin.setPairingRoom.useMutation();
  const del = api.admin.deletePairing.useMutation();
  const cancelAssignment = api.assignment.cancel.useMutation();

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
    !anyFetching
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

  const selectPairingFilter = useCallback(
    (filter: PairingFilter) => {
      setArrival(null);
      setPairingFilter(filter);
    },
    [setPairingFilter],
  );
  const updatePairingSearch = useCallback(
    (value: string) => {
      setArrival(null);
      setPairingSearch(value);
    },
    [setPairingSearch],
  );
  const resetPairingFilters = useCallback(() => {
    setArrival(null);
    setPairingFilter("all");
    setPairingSearch("");
  }, [setPairingFilter, setPairingSearch]);

  // The complete authorized read group settles before unlocking. Recovery never
  // invokes a scheduling mutation or silently adopts a new draft version.
  const refreshQueries = useCallback(
    () =>
      settleRefreshes([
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
      ]),
    [utils],
  );

  return {
    pairings,
    tutors,
    subjects,
    tutees,
    rooms,
    timeSlots,
    authorizationDenied,
    denied,
    hasData,
    readErrors,
    readBlocked,
    anyFetching,
    section,
    retry,
    pairingFilter,
    selectPairingFilter,
    pairingSearch,
    updatePairingSearch,
    resetPairingFilters,
    hasArrival: !!arrival,
    mutations: {
      create,
      update,
      retryRoom,
      autoAssignRooms,
      setRoom,
      del,
      cancelAssignment,
    },
    refreshQueries,
  };
}
