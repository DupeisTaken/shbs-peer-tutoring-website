"use client";

import { useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { formatWeekday, minToHm } from "~/lib/time";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { localizeAccountError } from "~/lib/account-error-message";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { useDialogPending } from "~/app/_components/ui/modal";
import { FormActions } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";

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
  onClose,
}: {
  requestId: string;
  requestContext?: string;
  initialSlotIds: string[];
  currentVersion: number;
  onClose: () => void;
}) {
  const t = useTranslations("tuteePortal.availability");
  return (
    <ProfileDialog title={t("title")} size="wide" onClose={onClose}>
      {requestContext && (
        <p className="mb-3 text-sm font-medium break-words">{requestContext}</p>
      )}
      <p className="muted mb-4 text-sm leading-relaxed">{t("help")}</p>
      <TuteeAvailabilityEditorForm
        key={requestId}
        requestId={requestId}
        initialSlotIds={initialSlotIds}
        currentVersion={currentVersion}
        onClose={onClose}
      />
    </ProfileDialog>
  );
}

function TuteeAvailabilityEditorForm({
  requestId,
  initialSlotIds,
  currentVersion,
  onClose,
}: {
  requestId: string;
  initialSlotIds: string[];
  currentVersion: number;
  onClose: () => void;
}) {
  const t = useTranslations("tuteePortal.availability");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const locale = useLocale();
  const utils = api.useUtils();
  const options = api.tutee.signupOptions.useQuery();

  const [draft, setDraft] = useState<string[] | null>(null);
  const [version, setVersion] = useState(currentVersion);
  const [sync, setSync] = useState<
    { status: "idle" | "refreshing" } | { status: "failed"; message: string }
  >({ status: "idle" });
  const admitted = useRef(false);

  const slots = useMemo(() => options.data?.slots ?? [], [options.data]);
  const activeSlotIds = useMemo(
    () => new Set(slots.map((slot) => slot.id)),
    [slots],
  );
  // Keep only active catalog slot IDs in the editor selection; editAvailability requires active slots.
  const baseSelected = useMemo(
    () =>
      options.data
        ? initialSlotIds.filter((slotId) => activeSlotIds.has(slotId))
        : initialSlotIds,
    [options.data, initialSlotIds, activeSlotIds],
  );
  const selected = draft ?? baseSelected;

  const slotsByDay = useMemo(() => {
    const map = new Map<number, typeof slots>();
    for (const slot of slots) {
      const arr = map.get(slot.dayOfWeek) ?? [];
      arr.push(slot);
      map.set(slot.dayOfWeek, arr);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [slots]);

  const refreshSaved = async () => {
    setSync({ status: "refreshing" });
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.studentWorkflow.mine),
        () => invalidateAndReport(utils.tutee.signupOptions),
      ]);
      setDraft(null);
      setSync({ status: "idle" });
    } catch (error) {
      setSync({
        status: "failed",
        message: error instanceof Error ? error.message : ui("loadFailed"),
      });
    }
  };

  const save = api.studentWorkflow.editAvailability.useMutation({
    onSuccess: async (result) => {
      if (typeof result?.currentVersion === "number") {
        setVersion(result.currentVersion);
      }
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const ownPending = save.isPending || sync.status === "refreshing";
  useDialogPending(ownPending);

  const locked =
    ownPending || sync.status !== "idle" || !!options.error || !options.data;

  const toggle = (slotId: string) => {
    if (locked) return;
    setDraft((current) => {
      const currentSelection = current ?? baseSelected;
      return currentSelection.includes(slotId)
        ? currentSelection.filter((id) => id !== slotId)
        : [...currentSelection, slotId];
    });
    save.reset();
  };

  const feedback = (
    <QueryFeedback
      hasData={!!options.data}
      loading={!options.data && !options.error}
      error={!!options.error && sync.status === "idle"}
      retrying={options.isFetching}
      loadingTitle={t("loading")}
      errorTitle={recovery(options.data ? "refreshFailed" : "loadFailed")}
      retryLabel={ui("retry")}
      onRetry={() => void options.refetch()}
    />
  );

  if (!options.data) return feedback;
  if (slots.length === 0 && sync.status === "idle") {
    return (
      <>
        {feedback}
        {!options.error && <p className="muted text-sm">{t("empty")}</p>}
      </>
    );
  }

  return (
    <div className="space-y-4" aria-busy={ownPending}>
      {feedback}
      {slotsByDay.map(([day, daySlots]) => (
        <div key={day}>
          <p className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
            {formatWeekday(day, locale)}
          </p>
          <div
            role="group"
            aria-label={formatWeekday(day, locale)}
            className="mt-1 flex flex-wrap gap-2"
          >
            {daySlots.map((slot) => {
              const checked = selected.includes(slot.id);
              return (
                <ChoiceButton
                  key={slot.id}
                  selected={checked}
                  disabled={locked}
                  onClick={() => toggle(slot.id)}
                >
                  {slot.label}{" "}
                  <span
                    className={
                      checked
                        ? "text-current opacity-90 forced-colors:opacity-100"
                        : "text-slate-600 forced-colors:text-current"
                    }
                  >
                    ({minToHm(slot.startMin)}–{minToHm(slot.endMin)})
                  </span>
                </ChoiceButton>
              );
            })}
          </div>
        </div>
      ))}

      {selected.length === 0 && (
        <p role="alert" className="text-sm text-red-700">
          {t("selectAtLeastOne")}
        </p>
      )}

      <FormActions>
        <Button
          variant="primary"
          disabled={locked || selected.length === 0}
          onClick={() => {
            if (locked || selected.length === 0 || admitted.current) return;
            admitted.current = true;
            save.mutate({
              id: requestId,
              slotIds: selected,
              expectedVersion: version,
            });
          }}
        >
          {ownPending ? t("saving") : t("save")}
        </Button>
        <Button
          disabled={ownPending}
          onClick={() => {
            setDraft(null);
            save.reset();
            onClose();
          }}
        >
          {ui("cancel")}
        </Button>
        {save.isSuccess && sync.status === "idle" && (
          <StatusToast tone="success" announcement="status">
            {t("saved")}
          </StatusToast>
        )}
        {save.error && (
          <StatusToast tone="error" announcement="alert">
            {localizeAccountError(save.error.message, locale)}
          </StatusToast>
        )}
      </FormActions>

      {sync.status === "failed" && (
        <div role="alert" className="space-y-2 text-sm text-red-700">
          <p>{t("refreshFailed")}</p>
          <p>{localizeAccountError(sync.message, locale)}</p>
          <Button onClick={() => void refreshSaved()}>{ui("retry")}</Button>
        </div>
      )}
    </div>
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
          onClose={() => setEditingId(null)}
        />
      )}
    </section>
  );
}
