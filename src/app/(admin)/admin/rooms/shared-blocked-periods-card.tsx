"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { formatWeekday, hmToMin, minToHm } from "~/lib/time";
import { DisclosureIcon } from "~/app/_components/icons";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import type { useActionReview } from "~/app/_components/ui/action-review";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  formatCompactWeekdaySpans,
  formatMergedTimeSpans,
  type SharedRoomRule,
  type SharedRoomRuleSpan,
} from "~/lib/room-schedule-summary";
import { RoomNotice } from "./room-notice";
import {
  COMPACT_CLASS,
  CONTROL_CLASS,
  EMPTY_BULK_DRAFT,
  WEEKDAYS,
  isValidTimeRange,
  type BulkDraft,
  type Feedback,
  type Room,
  type WriteError,
} from "./types";

export function SharedBlockedPeriodsCard({
  rooms,
  sharedRules,
  readOnly,
  coordinator,
  review,
  onChanged,
  onRefresh,
}: {
  rooms: Room[];
  sharedRules: SharedRoomRule[];
  readOnly: boolean;
  coordinator: boolean;
  review: ReturnType<typeof useActionReview>;
  onChanged: () => Promise<unknown>;
  onRefresh: () => Promise<unknown>;
}) {
  const rootT = useTranslations();
  const t = useTranslations("admin.rooms");
  const validationText = useTranslations("formValidation");
  const locale = useSafeLocale();
  const regionId = useId();
  const {
    formRef: bulkFormRef,
    attempted: bulkAttempted,
    markAttempted: markBulkAttempted,
    resetValidation: resetBulkValidation,
  } = useFormValidation<HTMLFormElement>();
  const timePlaceholder = t.has("timePlaceholder")
    ? t("timePlaceholder")
    : "HH:MM";
  const [rulesOpen, setRulesOpen] = useState(false);
  const [expandedRules, setExpandedRules] = useState<Record<string, boolean>>(
    {},
  );
  const [bulkDraft, setBulkDraft] = useState<BulkDraft | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const shortDay = (day: number) => formatWeekday(day, locale);
  const batchAdmittedRef = useRef(false);
  const onError = (error: WriteError) => {
    batchAdmittedRef.current = false;
    setFeedback(
      error.data?.approvalId
        ? { message: t("queued"), requestId: error.data.approvalId }
        : {
            message: localizeClientError(
              error,
              locale,
              formatClientError(error, (key) => rootT(key)),
            ),
            error: true,
          },
    );
  };
  const onBatchSuccess = async () => {
    try {
      setBulkDraft(null);
      setFeedback({ message: t("saved") });
      await onChanged();
    } finally {
      batchAdmittedRef.current = false;
    }
  };
  const onBatchSettled = () => {
    batchAdmittedRef.current = false;
  };
  const batchAdd = api.admin.batchCreateRoomUnavailabilities.useMutation({
    onSuccess: onBatchSuccess,
    onError,
    onSettled: onBatchSettled,
  });
  const batchUpdate = api.admin.batchUpdateRoomUnavailabilities.useMutation({
    onSuccess: onBatchSuccess,
    onError,
    onSettled: onBatchSettled,
  });
  const batchRemove = api.admin.batchDeleteRoomUnavailabilities.useMutation();
  const busy =
    batchAdd.isPending || batchUpdate.isPending || batchRemove.isPending;

  if (rooms.length === 0) return null;
  if (readOnly && sharedRules.length === 0) return null;

  const openBulkForm = () => {
    setFeedback(null);
    setBulkDraft({
      ...EMPTY_BULK_DRAFT,
      roomIds: rooms.map((room) => room.id),
    });
  };
  const openEditSpan = (rule: SharedRoomRule, span: SharedRoomRuleSpan) => {
    setFeedback(null);
    setBulkDraft({
      ids: span.blockIds,
      roomIds: [...rule.roomIds],
      daysOfWeek: [...span.daysOfWeek],
      start: minToHm(span.startMin),
      end: minToHm(span.endMin),
      reason: rule.reason ?? "",
    });
  };

  return (
    <section
      aria-label={t("sharedScheduleTitle")}
      className="card overflow-hidden p-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-base font-semibold text-slate-900">
            {t("sharedScheduleTitle")}
          </h2>
          <p className="text-sm text-slate-600">
            {sharedRules.length > 0
              ? t("sharedScheduleSummary", { count: sharedRules.length })
              : t("sharedScheduleEmpty")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && rooms.length >= 2 && (
            <button
              type="button"
              className={`btn-primary ${CONTROL_CLASS}`}
              disabled={busy}
              onClick={openBulkForm}
            >
              {coordinator ? t("requestBulkAddPeriod") : t("bulkAddPeriod")}
            </button>
          )}
          {sharedRules.length > 0 && (
            <button
              type="button"
              className={`btn-secondary gap-2 ${CONTROL_CLASS}`}
              aria-expanded={rulesOpen}
              aria-controls={rulesOpen ? regionId : undefined}
              onClick={() => setRulesOpen((open) => !open)}
            >
              <DisclosureIcon open={rulesOpen} />
              {rulesOpen ? t("hideSharedRules") : t("showSharedRules")}
            </button>
          )}
        </div>
      </div>

      {bulkDraft &&
        !readOnly &&
        (() => {
          const bulkTimeInvalid =
            bulkAttempted && !isValidTimeRange(bulkDraft.start, bulkDraft.end);
          const bulkTimeErrorId = `${regionId}-bulk-time-error`;
          return (
            <div className="border-t border-slate-200 bg-slate-50 p-4 sm:p-5">
              <form
                ref={bulkFormRef}
                noValidate
                aria-label={
                  bulkDraft.ids ? t("bulkEditTitle") : t("bulkAddTitle")
                }
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (batchAdmittedRef.current || busy) return;
                  if (
                    bulkDraft.roomIds.length === 0 ||
                    bulkDraft.daysOfWeek.length === 0
                  ) {
                    markBulkAttempted();
                    setFeedback({
                      message: t("selectRoomsAndDays"),
                      error: true,
                    });
                    return;
                  }
                  if (!isValidTimeRange(bulkDraft.start, bulkDraft.end)) {
                    markBulkAttempted();
                    setFeedback({ message: t("invalidRange"), error: true });
                    return;
                  }
                  const payload = {
                    roomIds: bulkDraft.roomIds,
                    daysOfWeek: [...bulkDraft.daysOfWeek].sort((a, b) => a - b),
                    startMin: hmToMin(bulkDraft.start),
                    endMin: hmToMin(bulkDraft.end),
                    reason: bulkDraft.reason.trim(),
                  };
                  batchAdmittedRef.current = true;
                  resetBulkValidation();
                  setFeedback(null);
                  if (bulkDraft.ids) {
                    batchUpdate.mutate({ ids: bulkDraft.ids, ...payload });
                  } else {
                    batchAdd.mutate(payload);
                  }
                }}
              >
                <h3 className="font-semibold text-slate-900">
                  {bulkDraft.ids ? t("bulkEditTitle") : t("bulkAddTitle")}
                </h3>
                <fieldset disabled={busy} className="space-y-4">
                  <legend className="sr-only">
                    {bulkDraft.ids ? t("bulkEditTitle") : t("bulkAddTitle")}
                  </legend>
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-800">
                        {t("bulkAddRoomsLabel")}
                      </span>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                          onClick={() =>
                            setBulkDraft({
                              ...bulkDraft,
                              roomIds: rooms.map((room) => room.id),
                            })
                          }
                        >
                          {t("selectAllRooms")}
                        </button>
                        <button
                          type="button"
                          className={`btn-ghost btn-sm ${COMPACT_CLASS}`}
                          onClick={() =>
                            setBulkDraft({ ...bulkDraft, roomIds: [] })
                          }
                        >
                          {t("clearRooms")}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {rooms.map((room) => {
                        const checked = bulkDraft.roomIds.includes(room.id);
                        return (
                          <label
                            key={room.id}
                            className={`flex min-h-11 max-w-full min-w-0 items-center gap-2 rounded-md border px-3 py-1.5 text-sm lg:min-h-8 ${
                              checked
                                ? "border-accent-400 bg-accent-50 text-slate-900"
                                : "border-slate-200 bg-white text-slate-700"
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="shrink-0"
                              checked={checked}
                              onChange={(event) => {
                                const next = event.target.checked
                                  ? [
                                      ...new Set([
                                        ...bulkDraft.roomIds,
                                        room.id,
                                      ]),
                                    ]
                                  : bulkDraft.roomIds.filter(
                                      (id) => id !== room.id,
                                    );
                                setBulkDraft({ ...bulkDraft, roomIds: next });
                              }}
                            />
                            <span className="min-w-0 [overflow-wrap:anywhere]">
                              {room.name}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-800">
                        {t("bulkAddDaysLabel")}
                      </span>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                          onClick={() =>
                            setBulkDraft({
                              ...bulkDraft,
                              daysOfWeek: [1, 2, 3, 4],
                            })
                          }
                        >
                          {t("weekdaysMonThu")}
                        </button>
                        <button
                          type="button"
                          className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                          onClick={() =>
                            setBulkDraft({
                              ...bulkDraft,
                              daysOfWeek: [1, 2, 3, 4, 5],
                            })
                          }
                        >
                          {t("weekdaysMonFri")}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {WEEKDAYS.map((day) => {
                        const checked = bulkDraft.daysOfWeek.includes(day);
                        return (
                          <label
                            key={day}
                            className={`flex min-h-11 items-center gap-2 rounded-md border px-3 py-1.5 text-sm lg:min-h-8 ${
                              checked
                                ? "border-accent-400 bg-accent-50 text-slate-900"
                                : "border-slate-200 bg-white text-slate-700"
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="shrink-0"
                              checked={checked}
                              onChange={(event) => {
                                const next = event.target.checked
                                  ? [...new Set([...bulkDraft.daysOfWeek, day])]
                                  : bulkDraft.daysOfWeek.filter(
                                      (d) => d !== day,
                                    );
                                setBulkDraft({
                                  ...bulkDraft,
                                  daysOfWeek: next,
                                });
                              }}
                            />
                            <span>{shortDay(day)}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                    <label className="min-w-0 text-sm font-medium">
                      {t("start")}
                      <input
                        required
                        type="time"
                        value={bulkDraft.start}
                        aria-invalid={bulkTimeInvalid || undefined}
                        onChange={(event) =>
                          setBulkDraft({
                            ...bulkDraft,
                            start: event.target.value,
                          })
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
                          value={bulkDraft.end}
                          placeholder={timePlaceholder}
                          aria-invalid={bulkTimeInvalid || undefined}
                          aria-describedby={
                            bulkTimeInvalid
                              ? `${regionId}-bulk-time-help ${bulkTimeErrorId}`
                              : `${regionId}-bulk-time-help`
                          }
                          onChange={(event) =>
                            setBulkDraft({
                              ...bulkDraft,
                              end: event.target.value,
                            })
                          }
                          className={`input mt-1 ${CONTROL_CLASS}`}
                        />
                      </label>
                      <FieldError id={bulkTimeErrorId}>
                        {bulkTimeInvalid
                          ? validationText("invalidTimeRange")
                          : null}
                      </FieldError>
                    </div>
                    <label className="min-w-0 text-sm font-medium">
                      {t("reasonLabel")}
                      <input
                        maxLength={200}
                        value={bulkDraft.reason}
                        onChange={(event) =>
                          setBulkDraft({
                            ...bulkDraft,
                            reason: event.target.value,
                          })
                        }
                        className={`input mt-1 ${CONTROL_CLASS}`}
                      />
                    </label>
                  </div>
                  <p
                    id={`${regionId}-bulk-time-help`}
                    className="text-sm text-slate-600"
                  >
                    {t("timeHelp")}
                  </p>
                </fieldset>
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
                        : t("bulkSavePeriod", {
                            rooms: bulkDraft.roomIds.length,
                          })}
                  </button>
                  <button
                    type="button"
                    className={`btn-secondary ${CONTROL_CLASS}`}
                    disabled={busy}
                    onClick={() => {
                      resetBulkValidation();
                      setBulkDraft(null);
                      setFeedback(null);
                    }}
                  >
                    {t("cancel")}
                  </button>
                </div>
              </form>
            </div>
          );
        })()}

      {rulesOpen && sharedRules.length > 0 && (
        <div id={regionId} className="border-t border-slate-200 p-4 sm:p-5">
          <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
            {sharedRules.map((rule, ruleIndex) => {
              const label = rule.reason ?? t("noReason");
              const schedule = formatMergedTimeSpans(rule.periods, shortDay);
              const scopeLabel = rule.allRooms
                ? t("allRoomsScope", { count: rule.roomIds.length })
                : t("someRoomsScope", { count: rule.roomIds.length });
              const singleSpan =
                rule.spans.length === 1 ? rule.spans[0]! : null;
              const isRuleExpanded = !!expandedRules[rule.key];
              const rulePanelId = `${regionId}-rule-${ruleIndex}`;
              return (
                <li key={rule.key} className="px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-[1_1_16rem] space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-slate-900">
                          {label}
                        </span>
                        <span className="badge-slate">{scopeLabel}</span>
                      </div>
                      <p className="text-sm text-slate-700 tabular-nums">
                        {schedule}
                      </p>
                      {!rule.allRooms && (
                        <p className="text-xs [overflow-wrap:anywhere] text-slate-600">
                          {rule.roomNames.join(", ")}
                        </p>
                      )}
                    </div>
                    {!readOnly && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {singleSpan ? (
                          <button
                            type="button"
                            className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                            disabled={busy}
                            onClick={() => openEditSpan(rule, singleSpan)}
                            aria-label={`${coordinator ? t("requestEdit") : t("editSharedRule")}: ${label}`}
                          >
                            {coordinator
                              ? t("requestEdit")
                              : t("editSharedRule")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`btn-secondary btn-sm gap-1.5 ${COMPACT_CLASS}`}
                            aria-expanded={isRuleExpanded}
                            aria-controls={
                              isRuleExpanded ? rulePanelId : undefined
                            }
                            onClick={() =>
                              setExpandedRules((prev) => ({
                                ...prev,
                                [rule.key]: !prev[rule.key],
                              }))
                            }
                          >
                            <DisclosureIcon open={isRuleExpanded} />
                            {isRuleExpanded
                              ? t("hideGroup")
                              : t("editSharedPeriods", {
                                  count: rule.spans.length,
                                })}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`btn-danger btn-sm ${COMPACT_CLASS}`}
                          disabled={
                            busy || review.blocked(`shared:${rule.key}`)
                          }
                          onClick={() =>
                            review.open({
                              key: `shared:${rule.key}`,
                              title: t("confirmRemoveSharedTitle", {
                                reason: label,
                                count: rule.roomIds.length,
                              }),
                              description: coordinator
                                ? t("confirmRequestRemoveSharedDescription", {
                                    periods: rule.blockIds.length,
                                    rooms: rule.roomIds.length,
                                  })
                                : t("confirmRemoveSharedDescription", {
                                    periods: rule.blockIds.length,
                                    rooms: rule.roomIds.length,
                                  }),
                              confirmLabel: coordinator
                                ? t("submitRequest")
                                : t("confirmRemoveButton"),
                              details: (
                                <p className="text-sm text-slate-700 tabular-nums">
                                  {schedule}
                                </p>
                              ),
                              commit: () =>
                                batchRemove.mutateAsync({ ids: rule.blockIds }),
                              refresh: onRefresh,
                              approvalId: queuedApprovalId,
                            })
                          }
                        >
                          {coordinator
                            ? t("requestRemoveSharedRule", {
                                count: rule.roomIds.length,
                              })
                            : t("removeSharedRule", {
                                count: rule.roomIds.length,
                              })}
                        </button>
                      </div>
                    )}
                  </div>

                  {!singleSpan && isRuleExpanded && !readOnly && (
                    <ul
                      id={rulePanelId}
                      className="mt-2.5 grid gap-1.5 border-t border-slate-100 pt-2.5 sm:grid-cols-2"
                    >
                      {rule.spans.map((span) => {
                        const spanText = `${formatCompactWeekdaySpans(span.daysOfWeek, shortDay)} ${minToHm(span.startMin)}–${minToHm(span.endMin)}`;
                        return (
                          <li
                            key={span.key}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm"
                          >
                            <span className="font-medium text-slate-800 tabular-nums">
                              {spanText}
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                className={`btn-secondary btn-sm ${COMPACT_CLASS}`}
                                disabled={busy}
                                onClick={() => openEditSpan(rule, span)}
                                aria-label={`${coordinator ? t("requestEdit") : t("editSharedRule")}: ${label} ${spanText}`}
                              >
                                {coordinator
                                  ? t("requestEdit")
                                  : t("editSharedRule")}
                              </button>
                              <button
                                type="button"
                                className={`btn-ghost btn-sm text-red-700 ${COMPACT_CLASS}`}
                                disabled={
                                  busy ||
                                  review.blocked(`shared-span:${span.key}`)
                                }
                                onClick={() =>
                                  review.open({
                                    key: `shared-span:${span.key}`,
                                    title: t("confirmRemoveSharedTitle", {
                                      reason: label,
                                      count: rule.roomIds.length,
                                    }),
                                    description: coordinator
                                      ? t(
                                          "confirmRequestRemoveSharedDescription",
                                          {
                                            periods: span.blockIds.length,
                                            rooms: rule.roomIds.length,
                                          },
                                        )
                                      : t("confirmRemoveSharedDescription", {
                                          periods: span.blockIds.length,
                                          rooms: rule.roomIds.length,
                                        }),
                                    confirmLabel: coordinator
                                      ? t("submitRequest")
                                      : t("confirmRemoveButton"),
                                    details: (
                                      <p className="text-sm text-slate-700 tabular-nums">
                                        {spanText}
                                      </p>
                                    ),
                                    commit: () =>
                                      batchRemove.mutateAsync({
                                        ids: span.blockIds,
                                      }),
                                    refresh: onRefresh,
                                    approvalId: queuedApprovalId,
                                  })
                                }
                              >
                                {coordinator
                                  ? t("requestRemove")
                                  : t("removePeriod")}
                              </button>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <RoomNotice feedback={feedback} onDismiss={() => setFeedback(null)} />
    </section>
  );
}
