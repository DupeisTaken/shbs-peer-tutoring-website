"use client";

import { useEffect, useId, useRef } from "react";
import { useTranslations } from "next-intl";
import { minToHm } from "~/lib/time";
import { DisclosureIcon } from "~/app/_components/icons";
import { ChoiceButton } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import {
  formatMergedTimeSpans,
  type groupRoomBlocksByDay,
  type groupRoomBlocksByReason,
} from "~/lib/room-schedule-summary";
import { RoomNotice } from "./room-notice";
import {
  COMPACT_CLASS,
  CONTROL_CLASS,
  WEEKDAYS,
  isValidTimeRange,
  type Block,
  type Draft,
  type Feedback,
} from "./types";

export function RoomBlocksSection({
  regionId,
  unavailabilities,
  reasonGroups,
  dayGroups,
  viewMode,
  onViewModeChange,
  expandedGroups,
  onToggleGroup,
  draft,
  onDraftChange,
  removing,
  onRemovingChange,
  feedback,
  onFeedbackChange,
  readOnly,
  coordinator,
  busy,
  isWritePending,
  shortDay,
  dayName,
  onBegin,
  onSaveDraft,
  onConfirmRemove,
}: {
  regionId: string;
  unavailabilities: Block[];
  reasonGroups: ReturnType<typeof groupRoomBlocksByReason>;
  dayGroups: ReturnType<typeof groupRoomBlocksByDay>;
  viewMode: "reason" | "day";
  onViewModeChange: (mode: "reason" | "day") => void;
  expandedGroups: Record<string, boolean>;
  onToggleGroup: (key: string) => void;
  draft: Draft | null;
  onDraftChange: (draft: Draft | null) => void;
  removing: Block | null;
  onRemovingChange: (block: Block | null) => void;
  feedback: Feedback;
  onFeedbackChange: (feedback: Feedback) => void;
  readOnly: boolean;
  coordinator: boolean;
  busy: boolean;
  isWritePending?: () => boolean;
  shortDay: (day: number) => string;
  dayName: (day: number) => string;
  onBegin: (block?: Block) => void;
  onSaveDraft: (draft: Draft) => void;
  onConfirmRemove: (blockId: string) => void;
}) {
  const t = useTranslations("admin.rooms");
  const validationText = useTranslations("formValidation");
  const listIdPrefix = useId();
  const draftDaySelectRef = useRef<HTMLSelectElement>(null);
  const writeBlocked = () => busy || Boolean(isWritePending?.());
  const {
    formRef: periodFormRef,
    attempted: periodAttempted,
    markAttempted: markPeriodAttempted,
    resetValidation: resetPeriodValidation,
  } = useFormValidation<HTMLFormElement>();
  const timePlaceholder = t.has("timePlaceholder")
    ? t("timePlaceholder")
    : "HH:MM";
  const draftOpen = draft !== null;
  useEffect(() => {
    if (draftOpen) {
      draftDaySelectRef.current?.focus();
    }
  }, [draftOpen]);

  const renderBlockActions = (block: Block) =>
    !readOnly ? (
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
          disabled={busy}
          onClick={() => {
            if (writeBlocked()) return;
            onBegin(block);
          }}
          aria-label={`${coordinator ? t("requestEdit") : t("editPeriod")}: ${dayName(block.dayOfWeek)} ${minToHm(block.startMin)}`}
        >
          {coordinator ? t("requestEdit") : t("editPeriod")}
        </button>
        <button
          type="button"
          className={`btn-ghost btn-sm text-red-700 ${COMPACT_CLASS}`}
          disabled={busy}
          onClick={() => {
            if (writeBlocked()) return;
            onRemovingChange(block);
            onDraftChange(null);
            onFeedbackChange(null);
          }}
          aria-label={`${coordinator ? t("requestRemove") : t("removePeriod")}: ${dayName(block.dayOfWeek)} ${minToHm(block.startMin)}`}
        >
          {coordinator ? t("requestRemove") : t("removePeriod")}
        </button>
      </div>
    ) : null;

  return (
    <div className="space-y-3 border-t border-slate-200 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-semibold text-slate-900">
            {t("unavailablePeriods")}
          </h3>
          {unavailabilities.length >= 2 && (
            <div
              role="group"
              aria-label={t("unavailablePeriods")}
              className="flex flex-wrap gap-1.5"
            >
              <ChoiceButton
                selected={viewMode === "reason"}
                onClick={() => onViewModeChange("reason")}
              >
                {t("groupByReason")}
              </ChoiceButton>
              <ChoiceButton
                selected={viewMode === "day"}
                onClick={() => onViewModeChange("day")}
              >
                {t("groupByDay")}
              </ChoiceButton>
            </div>
          )}
        </div>
        {!readOnly && (
          <button
            type="button"
            className={`btn-primary ${CONTROL_CLASS}`}
            disabled={busy}
            onClick={() => {
              if (writeBlocked()) return;
              onBegin();
            }}
          >
            {coordinator ? t("requestAdd") : t("addPeriod")}
          </button>
        )}
      </div>

      {unavailabilities.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 p-3.5 text-sm text-slate-600">
          {t("noBlocksHelp")}
        </p>
      ) : viewMode === "reason" ? (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
          {reasonGroups.map((group, groupIndex) => {
            const label = group.reason ?? t("noReason");
            const isSingle = group.blocks.length === 1;
            const singleBlock = isSingle ? group.blocks[0]! : null;
            const isGroupOpen = !!expandedGroups[group.key];
            const groupListId = `${listIdPrefix}-group-${groupIndex}`;
            return (
              <li key={group.key} className="px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-[1_1_14rem] space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-900">
                        {label}
                      </span>
                      {group.sharedRoomCount >= 2 && (
                        <span className="badge-slate">
                          {t("sharedBadge", {
                            count: group.sharedRoomCount,
                          })}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-slate-700 tabular-nums">
                      {formatMergedTimeSpans(group.blocks, shortDay)}
                    </p>
                  </div>
                  {singleBlock ? (
                    renderBlockActions(singleBlock)
                  ) : !readOnly ? (
                    <button
                      type="button"
                      className={`btn-secondary btn-sm gap-1.5 ${COMPACT_CLASS}`}
                      aria-expanded={isGroupOpen}
                      aria-controls={isGroupOpen ? groupListId : undefined}
                      onClick={() => onToggleGroup(group.key)}
                    >
                      <DisclosureIcon open={isGroupOpen} />
                      {isGroupOpen
                        ? t("hideGroup")
                        : t("manageGroup", {
                            count: group.blocks.length,
                          })}
                    </button>
                  ) : null}
                </div>

                {!isSingle && isGroupOpen && !readOnly && (
                  <ul
                    id={groupListId}
                    className="mt-2.5 grid gap-1.5 border-t border-slate-100 pt-2.5 sm:grid-cols-2"
                  >
                    {group.blocks.map((block) => (
                      <li
                        key={block.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm"
                      >
                        <span className="font-medium text-slate-800 tabular-nums">
                          {shortDay(block.dayOfWeek)} {minToHm(block.startMin)}–
                          {minToHm(block.endMin)}
                        </span>
                        {renderBlockActions(block)}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
          {dayGroups.map((group) => (
            <li key={group.dayOfWeek} className="space-y-2 px-3.5 py-2.5">
              <p className="text-sm font-semibold text-slate-900">
                {dayName(group.dayOfWeek)}
              </p>
              <ul className="grid gap-1.5 sm:grid-cols-2">
                {group.blocks.map((block) => (
                  <li
                    key={block.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-slate-800 tabular-nums">
                        {minToHm(block.startMin)}–{minToHm(block.endMin)}
                      </span>
                      <span className="ml-2 text-slate-600">
                        {block.reason ?? t("noReason")}
                      </span>
                    </div>
                    {renderBlockActions(block)}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}

      {draft &&
        !readOnly &&
        (() => {
          const periodTimeInvalid =
            periodAttempted && !isValidTimeRange(draft.start, draft.end);
          const periodTimeErrorId = `${regionId}-period-time-error`;
          return (
            <form
              ref={periodFormRef}
              noValidate
              aria-label={draft.id ? t("editPeriod") : t("addPeriod")}
              className="space-y-4 rounded-lg border border-slate-300 bg-slate-50 p-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (writeBlocked()) return;
                if (!isValidTimeRange(draft.start, draft.end)) {
                  markPeriodAttempted();
                  onFeedbackChange({ message: t("invalidRange"), error: true });
                  return;
                }
                resetPeriodValidation();
                onFeedbackChange(null);
                onSaveDraft(draft);
              }}
            >
              <h4 className="font-semibold">
                {draft.id ? t("editPeriod") : t("addPeriod")}
              </h4>
              <fieldset
                disabled={busy}
                className="grid min-w-0 gap-3 sm:grid-cols-3"
              >
                <legend className="sr-only">
                  {draft.id ? t("editPeriod") : t("addPeriod")}
                </legend>
                <label className="min-w-0 text-sm font-medium">
                  {t("day")}
                  <select
                    ref={draftDaySelectRef}
                    aria-label={t("day")}
                    value={draft.dayOfWeek}
                    onChange={(event) =>
                      onDraftChange({
                        ...draft,
                        dayOfWeek: Number(event.target.value),
                      })
                    }
                    className={`select mt-1 ${CONTROL_CLASS}`}
                  >
                    {WEEKDAYS.map((day) => (
                      <option key={day} value={day}>
                        {dayName(day)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="min-w-0 text-sm font-medium">
                  {t("start")}
                  <input
                    required
                    type="time"
                    value={draft.start}
                    aria-invalid={periodTimeInvalid || undefined}
                    onChange={(event) =>
                      onDraftChange({ ...draft, start: event.target.value })
                    }
                    className={`input mt-1 ${CONTROL_CLASS}`}
                  />
                </label>
                <div className="min-w-0">
                  <label className="block min-w-0 text-sm font-medium">
                    {t("end")}
                    <input
                      required
                      type="text"
                      value={draft.end}
                      placeholder={timePlaceholder}
                      aria-invalid={periodTimeInvalid || undefined}
                      aria-describedby={
                        periodTimeInvalid
                          ? `${regionId}-time-help ${periodTimeErrorId}`
                          : `${regionId}-time-help`
                      }
                      onChange={(event) =>
                        onDraftChange({ ...draft, end: event.target.value })
                      }
                      className={`input mt-1 ${CONTROL_CLASS}`}
                    />
                  </label>
                  <FieldError id={periodTimeErrorId}>
                    {periodTimeInvalid
                      ? validationText("invalidTimeRange")
                      : null}
                  </FieldError>
                </div>
                <label className="min-w-0 text-sm font-medium sm:col-span-3">
                  {t("reasonLabel")}
                  <input
                    maxLength={200}
                    value={draft.reason}
                    onChange={(event) =>
                      onDraftChange({ ...draft, reason: event.target.value })
                    }
                    className={`input mt-1 ${CONTROL_CLASS}`}
                  />
                </label>
              </fieldset>
              <p
                id={`${regionId}-time-help`}
                className="text-sm text-slate-600"
              >
                {t("timeHelp")}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className={`btn-primary ${CONTROL_CLASS}`}
                  disabled={busy}
                >
                  {busy
                    ? t("saving")
                    : coordinator
                      ? t("submitRequest")
                      : t("savePeriod")}
                </button>
                <button
                  type="button"
                  className={`btn-secondary ${CONTROL_CLASS}`}
                  disabled={busy}
                  onClick={() => {
                    if (writeBlocked()) return;
                    resetPeriodValidation();
                    onDraftChange(null);
                    onFeedbackChange(null);
                  }}
                >
                  {t("cancel")}
                </button>
              </div>
            </form>
          );
        })()}

      {removing && !readOnly && (
        <div className="space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
          <p className="text-sm text-amber-950">
            {coordinator ? t("confirmRequestRemove") : t("confirmRemove")}{" "}
            <strong>
              {dayName(removing.dayOfWeek)} {minToHm(removing.startMin)}–
              {minToHm(removing.endMin)}
            </strong>
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={`btn-danger ${CONTROL_CLASS}`}
              disabled={busy}
              onClick={() => {
                if (writeBlocked()) return;
                onFeedbackChange(null);
                onConfirmRemove(removing.id);
              }}
            >
              {busy
                ? t("saving")
                : coordinator
                  ? t("submitRequest")
                  : t("confirmRemoveButton")}
            </button>
            <button
              type="button"
              className={`btn-secondary ${CONTROL_CLASS}`}
              disabled={busy}
              onClick={() => {
                if (writeBlocked()) return;
                onRemovingChange(null);
                onFeedbackChange(null);
              }}
            >
              {t("cancel")}
            </button>
          </div>
        </div>
      )}
      <RoomNotice feedback={feedback} onDismiss={() => onFeedbackChange(null)} />
    </div>
  );
}
