"use client";

import { useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { formatWeekday, minToHm } from "~/lib/time";
import { minimumTuteeAvailabilitySlots } from "~/lib/student-signup";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { Button } from "~/app/_components/ui/button";
import { useDialogPending } from "~/app/_components/ui/modal";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import {
  SlotAvailabilityEditor,
  type AvailabilitySyncState,
} from "~/app/_components/slot-availability-editor";

/**
 * Focused time-availability editor for an open tutee request.
 * Uses the dedicated `studentWorkflow.editAvailability` mutation so tutees can
 * update free slots directly without opening the full signup-answers form.
 */
export function TuteeAvailabilityDialog({
  requestId,
  requestContext,
  initialSlotIds,
  currentVersion,
  requiredSlotCount = 1,
  onClose,
}: {
  requestId: string;
  requestContext?: string;
  initialSlotIds: string[];
  currentVersion: number;
  requiredSlotCount?: number;
  onClose: () => void;
}) {
  const t = useTranslations("tuteePortal.availability");
  const minSelected = Math.max(1, requiredSlotCount);
  return (
    <ProfileDialog title={t("title")} size="wide" onClose={onClose}>
      {requestContext && (
        <p className="mb-3 text-sm font-medium break-words">{requestContext}</p>
      )}
      <TuteeAvailabilityEditorForm
        key={requestId}
        requestId={requestId}
        initialSlotIds={initialSlotIds}
        currentVersion={currentVersion}
        requiredSlotCount={minSelected}
        onClose={onClose}
      />
    </ProfileDialog>
  );
}

function TuteeAvailabilityEditorForm({
  requestId,
  initialSlotIds,
  currentVersion,
  requiredSlotCount,
  onClose,
}: {
  requestId: string;
  initialSlotIds: string[];
  currentVersion: number;
  requiredSlotCount: number;
  onClose: () => void;
}) {
  const t = useTranslations("tuteePortal.availability");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const editingText = useTranslations("signupEditing");
  const utils = api.useUtils();
  const options = api.tutee.signupOptions.useQuery();

  // Retain the last confirmed save until the parent live query catches up so an
  // open dialog never snaps checkboxes back to a pre-save snapshot after saving.
  const [committed, setCommitted] = useState<{
    slotIds: string[];
    version: number;
  } | null>(null);
  // Capture the version atomically when editing begins so background refreshes
  // never advance expectedVersion underneath an unsaved dirty selection.
  const [draft, setDraft] = useState<{
    slotIds: string[];
    version: number;
  } | null>(null);
  const [sync, setSync] = useState<AvailabilitySyncState>({ status: "idle" });
  const admitted = useRef(false);
  const syncMode = useRef<"save" | "reload">("save");
  const submittedSlotIds = useRef<string[]>([]);

  if (committed && currentVersion >= committed.version) {
    setCommitted(null);
  }

  const effectiveVersion =
    committed && committed.version > currentVersion
      ? committed.version
      : currentVersion;
  const effectiveSlotIds =
    committed && committed.version > currentVersion
      ? committed.slotIds
      : initialSlotIds;

  const slots = useMemo(() => options.data?.slots ?? [], [options.data]);
  const activeSlotIds = useMemo(
    () => new Set(slots.map((slot) => slot.id)),
    [slots],
  );
  // Keep only active catalog slot IDs in the editor selection; editAvailability requires active slots.
  const baseSelected = useMemo(
    () =>
      options.data
        ? effectiveSlotIds.filter((slotId) => activeSlotIds.has(slotId))
        : effectiveSlotIds,
    [options.data, effectiveSlotIds, activeSlotIds],
  );
  const selected = draft ? draft.slotIds : baseSelected;
  const expectedVersion = draft ? draft.version : effectiveVersion;

  const refreshViews = async () => {
    await settleRefreshes([
      () => invalidateAndReport(utils.studentWorkflow.mine),
      () => invalidateAndReport(utils.tutee.signupOptions),
    ]);
  };

  const refreshSaved = async () => {
    syncMode.current = "save";
    setSync({ status: "refreshing" });
    try {
      await refreshViews();
      setDraft(null);
      setSync({ status: "idle" });
    } catch (error) {
      setSync({
        status: "failed",
        message: error instanceof Error ? error.message : ui("loadFailed"),
      });
    }
  };

  const reloadConflict = async () => {
    if (admitted.current || sync.status === "refreshing") return;
    admitted.current = true;
    syncMode.current = "reload";
    setSync({ status: "refreshing" });
    try {
      await refreshViews();
      setCommitted(null);
      setDraft(null);
      save.reset();
      setSync({ status: "idle" });
    } catch (error) {
      setSync({
        status: "failed",
        message: error instanceof Error ? error.message : ui("loadFailed"),
      });
    } finally {
      admitted.current = false;
    }
  };

  const save = api.studentWorkflow.editAvailability.useMutation({
    onSuccess: async (result, variables) => {
      const nextVersion =
        typeof result?.currentVersion === "number"
          ? result.currentVersion
          : expectedVersion + 1;
      setCommitted({
        slotIds: variables?.slotIds ?? submittedSlotIds.current,
        version: nextVersion,
      });
      await refreshSaved();
    },
    onError: (error) => {
      if (error.data?.code === "CONFLICT") {
        // Refresh cached views in the background; keep the conflicting draft
        // visible until the user explicitly reloads.
        void Promise.allSettled([
          utils.studentWorkflow.mine.invalidate(),
          utils.tutee.signupOptions.invalidate(),
        ]);
      }
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const ownPending = save.isPending || sync.status === "refreshing";
  const denied = useSessionAccessDenied(options, {
    error: save.error,
    isSuccess: !save.error,
    isFetching: ownPending,
  });
  useDialogPending(ownPending);

  const locked =
    ownPending ||
    sync.status !== "idle" ||
    denied ||
    !!options.error ||
    !options.data;

  const toggle = (slotId: string) => {
    if (locked) return;
    setDraft((current) => {
      const currentSelection = current?.slotIds ?? baseSelected;
      const version = current?.version ?? effectiveVersion;
      const nextSlots = currentSelection.includes(slotId)
        ? currentSelection.filter((id) => id !== slotId)
        : [...currentSelection, slotId];
      return { slotIds: nextSlots, version };
    });
    save.reset();
  };

  const retrySync = () => {
    if (syncMode.current === "reload") void reloadConflict();
    else void refreshSaved();
  };

  const retry = () => {
    save.reset();
    if (sync.status !== "idle") retrySync();
    else void options.refetch();
  };

  const availabilityRequired =
    (options.data?.fields?.availability ?? "required") === "required";
  const effectiveMinSelected = availabilityRequired
    ? Math.max(1, requiredSlotCount)
    : 1;

  return (
    <>
      <p className="muted mb-4 text-sm leading-relaxed">
        {t("help")}
        {effectiveMinSelected > 1 && (
          <>
            {" "}
            {t("multiSubjectHelp", { count: effectiveMinSelected })}
          </>
        )}
      </p>
      <SlotAvailabilityEditor
        slots={slots}
        hasData={!!options.data}
        queryError={!!options.error}
        isFetching={options.isFetching}
        denied={denied}
        selected={selected}
        minSelected={effectiveMinSelected}
        ownPending={ownPending}
        locked={locked}
        cancelDisabled={ownPending}
        saved={save.isSuccess}
        saveError={save.error?.message ?? null}
        saveErrorCode={save.error?.data?.code ?? null}
        localizeSaveError
        sync={sync}
        className="space-y-4"
        emptyClassName="muted text-sm"
        labels={{
          accessDenied: recovery("accessDenied"),
          loading: t("loading"),
          loadFailed: recovery("loadFailed"),
          refreshQueryFailed: recovery("refreshFailed"),
          empty: t("empty"),
          selectAtLeastOne:
            effectiveMinSelected > 1
              ? t("selectAtLeastForSubjects", { count: effectiveMinSelected })
              : t("selectAtLeastOne"),
          save: t("save"),
          saving: t("saving"),
          saved: t("saved"),
          cancel: ui("cancel"),
          retry: ui("retry"),
          reload: editingText("reload"),
          refreshFailed: t("refreshFailed"),
        }}
        onToggle={toggle}
        onSave={() => {
          if (
            locked ||
            selected.length < effectiveMinSelected ||
            admitted.current
          )
            return;
          admitted.current = true;
          submittedSlotIds.current = selected;
          save.mutate({
            id: requestId,
            slotIds: selected,
            expectedVersion,
          });
        }}
        onCancel={() => {
          setDraft(null);
          save.reset();
          onClose();
        }}
        onRetry={retry}
        onRetrySync={retrySync}
        onReloadConflict={() => void reloadConflict()}
        onDismissFeedback={() => save.reset?.()}
      />
    </>
  );
}

/**
 * Surfaces the tutee's time availability directly on the Schedule tab when they have
 * an open request for the current period, mirroring the Tutor Preferences card.
 */
export function TuteeScheduleAvailability() {
  const t = useTranslations("tuteePortal.availability");
  const locale = useLocale();
  const [deniedState, setDeniedState] = useState(false);
  const query = api.studentWorkflow.mine.useQuery(undefined, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied(query);
  if (deniedState !== denied) setDeniedState(denied);
  const [editingId, setEditingId] = useState<string | null>(null);

  if (denied || !query.data) return null;
  const activeRequests = query.data.filter((row) => row.state === "OPEN");
  if (!activeRequests.length) return null;

  const editing = activeRequests.find((row) => row.id === editingId) ?? null;

  return (
    <section className="space-y-4">
      {activeRequests.map((row) => {
        const subjectSummary = row.subjects
          .map((subject) => subject.name)
          .join(" · ");
        return (
          <div key={row.id} className="card space-y-4 p-4 sm:p-5">
            <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <h2 className="section-title">{t("title")}</h2>
                {activeRequests.length > 1 && subjectSummary && (
                  <p className="mt-0.5 text-sm font-medium text-slate-800">
                    {subjectSummary}
                  </p>
                )}
                <p className="muted mt-1 text-sm leading-relaxed">
                  {t("scheduleHelp")}
                </p>
              </div>
              <Button
                variant="secondary"
                className="min-h-11 shrink-0 gap-2 lg:min-h-10"
                disabled={query.isFetching}
                onClick={() => setEditingId(row.id)}
              >
                {t("edit")}
                <span aria-hidden="true">↗</span>
              </Button>
            </div>
            {row.slots.length > 0 ? (
              <ul className="grid gap-2 text-sm sm:grid-cols-2">
                {row.slots.map((slot) => (
                  <li key={slot.id}>
                    {formatWeekday(slot.dayOfWeek, locale)}{" "}
                    {minToHm(slot.startMin)}–{minToHm(slot.endMin)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted text-sm">{t("noneSelected")}</p>
            )}
          </div>
        );
      })}
      {editing && (
        <TuteeAvailabilityDialog
          key={editing.id}
          requestId={editing.id}
          requestContext={editing.subjects
            .map((subject) => subject.name)
            .join(" · ")}
          initialSlotIds={editing.slots.map((slot) => slot.id)}
          currentVersion={editing.currentVersion}
          requiredSlotCount={minimumTuteeAvailabilitySlots(
            editing.subjects.map((subject) => subject.id),
            (editing.droppedSubjects ?? []).map((drop) => drop.subjectId),
          )}
          onClose={() => setEditingId(null)}
        />
      )}
    </section>
  );
}
