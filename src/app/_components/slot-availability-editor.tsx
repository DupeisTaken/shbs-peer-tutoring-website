"use client";

import { useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatWeekday, minToHm } from "~/lib/time";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { FormActions, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatusToast } from "~/app/_components/ui/top-toast";

export type AvailabilitySlotOption = {
  id: string;
  label: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};

export type AvailabilitySyncState =
  | { status: "idle" | "refreshing" }
  | { status: "failed"; message: string };

/**
 * Shared day-grouped time-slot picker used by both tutor and tutee availability
 * editors. Owns access-denial concealment, query feedback, weekday grouping,
 * selection controls, CONFLICT reload actions, and post-save sync recovery.
 */
export function SlotAvailabilityEditor({
  slots,
  hasData,
  queryError,
  isFetching,
  denied,
  selected,
  minSelected = 0,
  ownPending,
  locked,
  cancelDisabled = locked,
  saved,
  saveError,
  saveErrorCode,
  sync,
  className = "space-y-3",
  emptyClassName = "muted",
  labels,
  onToggle,
  onSave,
  onCancel,
  onRetry,
  onRetrySync,
  onReloadConflict,
  onDismissFeedback,
}: {
  slots: AvailabilitySlotOption[];
  hasData: boolean;
  queryError: boolean;
  isFetching: boolean;
  denied: boolean;
  selected: string[];
  minSelected?: number;
  ownPending: boolean;
  locked: boolean;
  cancelDisabled?: boolean;
  saved: boolean;
  saveError: string | null;
  saveErrorCode?: string | null;
  sync: AvailabilitySyncState;
  className?: string;
  emptyClassName?: string;
  labels: {
    accessDenied: string;
    loading: string;
    loadFailed: string;
    refreshQueryFailed: string;
    empty: string;
    selectAtLeastOne?: string;
    save: string;
    saving: string;
    saved: string;
    cancel: string;
    retry: string;
    reload?: string;
    refreshFailed: string;
  };
  onToggle: (slotId: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onRetrySync: () => void;
  onReloadConflict?: () => void;
  onDismissFeedback?: () => void;
}) {
  const locale = useLocale();
  const errorRecovery = useTranslations("errorRecovery");
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));

  const slotsByDay = useMemo(() => {
    const map = new Map<number, AvailabilitySlotOption[]>();
    for (const slot of slots) {
      const arr = map.get(slot.dayOfWeek) ?? [];
      arr.push(slot);
      map.set(slot.dayOfWeek, arr);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [slots]);

  if (denied) {
    return (
      <StatePanel
        kind="denied"
        title={labels.accessDenied}
        action={
          <Button disabled={isFetching || ownPending} onClick={onRetry}>
            {labels.retry}
          </Button>
        }
      />
    );
  }

  const feedback = (
    <QueryFeedback
      hasData={hasData}
      loading={!hasData && !queryError}
      error={queryError && sync.status === "idle"}
      retrying={isFetching}
      loadingTitle={labels.loading}
      errorTitle={hasData ? labels.refreshQueryFailed : labels.loadFailed}
      retryLabel={labels.retry}
      onRetry={onRetry}
    />
  );

  if (!hasData) return feedback;
  if (slots.length === 0 && sync.status === "idle") {
    return (
      <>
        {feedback}
        {!queryError && <p className={emptyClassName}>{labels.empty}</p>}
      </>
    );
  }

  const belowMinimum = minSelected > 0 && selected.length < minSelected;

  return (
    <div className={className} aria-busy={ownPending}>
      {feedback}
      {slotsByDay.map(([day, daySlots]) => (
        <div key={day}>
          {/* Active grouping labels need body-text contrast, not disabled fading. */}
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
                // The visible control owns focus and pressed state, including keyboard selection.
                <ChoiceButton
                  key={slot.id}
                  selected={checked}
                  disabled={locked}
                  onClick={() => onToggle(slot.id)}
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

      {belowMinimum && labels.selectAtLeastOne && (
        <p role="alert" className="text-sm text-red-700">
          {labels.selectAtLeastOne}
        </p>
      )}

      <FormActions>
        <Button
          variant="primary"
          disabled={locked || belowMinimum}
          onClick={onSave}
        >
          {ownPending ? labels.saving : labels.save}
        </Button>
        <Button disabled={cancelDisabled} onClick={onCancel}>
          {labels.cancel}
        </Button>
        {saveErrorCode === "CONFLICT" && onReloadConflict && labels.reload && (
          <Button
            variant="secondary"
            disabled={ownPending}
            onClick={onReloadConflict}
          >
            {labels.reload}
          </Button>
        )}
        {saved && sync.status === "idle" && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={onDismissFeedback}
          >
            {labels.saved}
          </StatusToast>
        )}
        {saveError && (
          <StatusToast
            tone="error"
            announcement="alert"
            autoDismiss={!(saveErrorCode === "CONFLICT" && onReloadConflict)}
            onDismiss={
              saveErrorCode === "CONFLICT" && onReloadConflict
                ? undefined
                : onDismissFeedback
            }
          >
            {localizeAccountErrorOrFallback(
              saveError,
              locale,
              formatClientError(
                { message: saveError, data: { code: saveErrorCode } },
                recoveryText,
              ),
            )}
          </StatusToast>
        )}
      </FormActions>

      {sync.status === "failed" && (
        <div role="alert" className="space-y-2 text-sm text-red-700">
          <p>{labels.refreshFailed}</p>
          <p>
            {sync.message === labels.loadFailed ||
            sync.message === labels.refreshQueryFailed
              ? sync.message
              : localizeAccountErrorOrFallback(
                  sync.message,
                  locale,
                  formatClientError({ message: sync.message }, recoveryText),
                )}
          </p>
          <Button onClick={onRetrySync}>{labels.retry}</Button>
        </div>
      )}
    </div>
  );
}
