"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useDialogPending } from "~/app/_components/ui/modal";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import {
  SlotAvailabilityEditor,
  type AvailabilitySyncState,
} from "~/app/_components/slot-availability-editor";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { invalidateAssignmentMatchingContext } from "~/lib/invalidate-matching-context";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { settleRefreshes } from "~/lib/settle-refreshes";

/**
 * Lets a tutor mark which catalog time slots they can teach. Slots are reference-only;
 * admins use availability when assigning tutees and building pairings.
 */
export function AvailabilityEditor({
  onPendingChange,
}: {
  onPendingChange?: (pending: boolean) => void;
} = {}) {
  const t = useTranslations();
  const query = api.tutor.myAvailability.useQuery();
  const utils = api.useUtils();
  const releaseRefresh = useRef(false);
  const admitted = useRef(false);
  // Follow live server data until editing starts; background refetches must not
  // replace an unsaved selection or a draft retained after a failed request.
  const [draft, setDraft] = useState<string[] | null>(null);
  const [sync, setSync] = useState<AvailabilitySyncState>({ status: "idle" });
  const selected = draft ?? query.data?.selectedSlotIds ?? [];

  const refreshSavedSelection = async () => {
    setSync({ status: "refreshing" });
    try {
      // The mutation returns a count and may filter inactive slots. Only a fresh
      // GET can tell us the accepted IDs; invalidation alone can swallow failure.
      await settleRefreshes([
        async () => {
          await query.refetch({ throwOnError: true });
        },
        () => invalidateAssignmentMatchingContext(utils),
        ...(releaseRefresh.current
          ? [
              () => invalidateAndReport(utils.tutor.myPairings),
              () => invalidateAndReport(utils.tutor.schedule),
              () => invalidateAndReport(utils.studentWorkflow.tutorRoster),
              () => invalidateAndReport(utils.sessionPlanning.agenda),
              () => invalidateAndReport(utils.pairingGroups.mine),
              () => invalidateWorkloads(utils, true),
            ]
          : []),
      ]);
      releaseRefresh.current = false;
      setDraft(null);
      setSync({ status: "idle" });
    } catch (error) {
      setSync({
        status: "failed",
        message:
          error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      });
    }
  };

  const save = api.tutor.setAvailability.useMutation({
    onSuccess: async (result) => {
      // A continuation release also changes mounted roster, agenda and workload
      // readers. Retain that read set after failure; Retry never replays the save.
      releaseRefresh.current = (result?.released ?? 0) > 0;
      try {
        await refreshSavedSelection();
      } finally {
        admitted.current = false;
      }
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  useEffect(() => {
    if (save.error) admitted.current = false;
  }, [save.error]);

  // After a successful write, keep the submitted selection visible but prevent
  // another write or Cancel from restoring a stale cache until refresh succeeds.
  const ownPending = save.isPending || sync.status === "refreshing";
  const denied = useSessionAccessDenied(query, {
    error: save.error,
    isSuccess: !save.error,
    isFetching: ownPending,
  });

  // Register only this form's write/sync so a dialog cannot dismiss mid-save while
  // independent sibling forms remain editable.
  useDialogPending(ownPending);
  useLayoutEffect(() => {
    onPendingChange?.(ownPending);
    return () => onPendingChange?.(false);
  }, [onPendingChange, ownPending]);

  const locked =
    save.isPending ||
    sync.status !== "idle" ||
    denied ||
    !!query.error ||
    !query.data;

  const slots = useMemo(() => query.data?.slots ?? [], [query.data]);

  const toggle = (id: string) => {
    if (locked) return;
    setDraft((current) => {
      const selection = current ?? query.data?.selectedSlotIds ?? [];
      return selection.includes(id)
        ? selection.filter((slotId) => slotId !== id)
        : [...selection, id];
    });
    save.reset();
  };

  // Transport recovery keeps the draft; a latched access denial conceals its UI
  // until a fresh successful read establishes authority again.
  const retry = () => {
    save.reset();
    if (sync.status !== "idle") void refreshSavedSelection();
    else void query.refetch();
  };

  return (
    <SlotAvailabilityEditor
      slots={slots}
      hasData={!!query.data}
      queryError={!!query.error}
      isFetching={query.isFetching}
      denied={denied}
      selected={selected}
      ownPending={ownPending}
      locked={locked}
      saved={save.isSuccess}
      saveError={save.error?.message ?? null}
      sync={sync}
      labels={{
        accessDenied: t("participantRecovery.accessDenied"),
        loading: t("tutor.availability.loading"),
        loadFailed: t("participantRecovery.loadFailed"),
        refreshQueryFailed: t("participantRecovery.refreshFailed"),
        empty: t("tutor.availability.empty"),
        save: t("tutor.availability.save"),
        saving: t("tutor.availability.saving"),
        saved: t("tutor.availability.saved"),
        cancel: t("uiPatterns.cancel"),
        retry: t("uiPatterns.retry"),
        refreshFailed: t("tutor.availability.refreshFailed"),
      }}
      onToggle={toggle}
      onSave={() => {
        if (locked || admitted.current) return;
        admitted.current = true;
        save.mutate({ slotIds: selected });
      }}
      onCancel={() => {
        setDraft(null);
        save.reset();
      }}
      onRetry={retry}
      onRetrySync={() => void refreshSavedSelection()}
      onDismissFeedback={() => save.reset?.()}
    />
  );
}
