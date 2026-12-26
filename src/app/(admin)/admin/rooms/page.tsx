"use client";

import Link from "next/link";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { formatWeekday, hmToMin, minToHm } from "~/lib/time";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { DisclosureIcon } from "~/app/_components/icons";
import { useReadOnly } from "~/app/_components/read-only";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { RoomOrderEditor } from "~/app/_components/room-order-editor";
import { PatrolOrderSection } from "~/app/_components/patrol-order-section";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  buildSharedBlockCounts,
  formatCompactWeekdaySpans,
  formatMergedTimeSpans,
  groupRoomBlocksByDay,
  groupRoomBlocksByReason,
  summarizeRoomCatalogSlots,
  summarizeSharedRoomRules,
  type SharedRoomRule,
  type SharedRoomRuleSpan,
} from "~/lib/room-schedule-summary";

type Block = {
  id: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  reason: string | null;
};
type CatalogSlot = {
  id: string;
  label: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  active: boolean;
};
type Room = {
  id: string;
  name: string;
  restrictToAllowedSlots?: boolean;
  allowedSlots?: readonly { slotId: string }[];
  unavailabilities: Block[];
};
type AvailabilityDraft = {
  restrictToAllowedSlots: boolean;
  allowedSlotIds: string[];
};
type Draft = {
  id?: string;
  dayOfWeek: number;
  start: string;
  end: string;
  reason: string;
};
type BulkDraft = {
  ids?: string[];
  roomIds: string[];
  daysOfWeek: number[];
  start: string;
  end: string;
  reason: string;
};
type Feedback = { message: string; error?: boolean; requestId?: string } | null;
type WriteError = {
  message: string;
  data?: { approvalId?: string | null; code?: string | null } | null;
};

const EMPTY: Draft = { dayOfWeek: 1, start: "12:00", end: "13:00", reason: "" };
const EMPTY_BULK: BulkDraft = {
  roomIds: [],
  daysOfWeek: [1, 2, 3, 4],
  start: "19:00",
  end: "21:00",
  reason: "",
};
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const control = "min-h-11 lg:min-h-10";
const compact = "min-h-11 lg:min-h-8";

function isValidTimeRange(start: string, end: string): boolean {
  return (
    TIME_PATTERN.test(start) &&
    (TIME_PATTERN.test(end) || end === "24:00") &&
    hmToMin(end) > hmToMin(start)
  );
}

function Notice({
  feedback,
  onDismiss,
}: {
  feedback: Feedback;
  onDismiss: () => void;
}) {
  const t = useTranslations("admin.rooms");
  if (!feedback) return null;
  if (feedback.requestId) {
    return (
      <StatusToast
        tone="warning"
        announcement="status"
        onDismiss={onDismiss}
        action={
          <Link
            className="link text-xs font-semibold"
            href={`/admin/approvals?request=${encodeURIComponent(feedback.requestId)}`}
            onClick={onDismiss}
          >
            {t("viewRequest")}
          </Link>
        }
      >
        {feedback.message}
      </StatusToast>
    );
  }
  return (
    <StatusToast
      tone={feedback.error ? "error" : "success"}
      announcement={feedback.error ? "alert" : "status"}
      onDismiss={onDismiss}
    >
      {feedback.message}
    </StatusToast>
  );
}

function SharedBlockedPeriodsCard({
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
  const t = useTranslations("admin.rooms");
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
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
  const onError = (error: WriteError) =>
    setFeedback(
      error.data?.approvalId
        ? { message: t("queued"), requestId: error.data.approvalId }
        : { message: error.message, error: true },
    );
  const onBatchSuccess = async () => {
    setBulkDraft(null);
    setFeedback({ message: t("saved") });
    await onChanged();
  };
  const batchAdd = api.admin.batchCreateRoomUnavailabilities.useMutation({
    onSuccess: onBatchSuccess,
    onError,
  });
  const batchUpdate = api.admin.batchUpdateRoomUnavailabilities.useMutation({
    onSuccess: onBatchSuccess,
    onError,
  });
  const batchRemove = api.admin.batchDeleteRoomUnavailabilities.useMutation();
  const busy =
    batchAdd.isPending || batchUpdate.isPending || batchRemove.isPending;

  if (rooms.length === 0) return null;
  if (readOnly && sharedRules.length === 0) return null;

  const openBulkForm = () => {
    setFeedback(null);
    setBulkDraft({
      ...EMPTY_BULK,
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
              className={`btn-primary ${control}`}
              disabled={busy}
              onClick={openBulkForm}
            >
              {coordinator ? t("requestBulkAddPeriod") : t("bulkAddPeriod")}
            </button>
          )}
          {sharedRules.length > 0 && (
            <button
              type="button"
              className={`btn-secondary gap-2 ${control}`}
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

      {bulkDraft && !readOnly && (() => {
        const bulkTimeInvalid =
          bulkAttempted &&
          !isValidTimeRange(bulkDraft.start, bulkDraft.end);
        const bulkTimeErrorId = `${regionId}-bulk-time-error`;
        return (
        <div className="border-t border-slate-200 bg-slate-50 p-4 sm:p-5">
          <form
            ref={bulkFormRef}
            noValidate
            aria-label={bulkDraft.ids ? t("bulkEditTitle") : t("bulkAddTitle")}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              if (
                bulkDraft.roomIds.length === 0 ||
                bulkDraft.daysOfWeek.length === 0
              ) {
                markBulkAttempted();
                setFeedback({ message: t("selectRoomsAndDays"), error: true });
                return;
              }
              if (!isValidTimeRange(bulkDraft.start, bulkDraft.end)) {
                markBulkAttempted();
                setFeedback({ message: t("invalidRange"), error: true });
                return;
              }
              resetBulkValidation();
              setFeedback(null);
              const payload = {
                roomIds: bulkDraft.roomIds,
                daysOfWeek: [...bulkDraft.daysOfWeek].sort((a, b) => a - b),
                startMin: hmToMin(bulkDraft.start),
                endMin: hmToMin(bulkDraft.end),
                reason: bulkDraft.reason.trim(),
              };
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
                      className={`btn-secondary btn-sm ${compact}`}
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
                      className={`btn-ghost btn-sm ${compact}`}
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
                        className={`flex min-h-11 items-center gap-2 rounded-md border px-3 py-1.5 text-sm lg:min-h-8 ${
                          checked
                            ? "border-accent-400 bg-accent-50 text-slate-900"
                            : "border-slate-200 bg-white text-slate-700"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(event) => {
                            const next = event.target.checked
                              ? [...new Set([...bulkDraft.roomIds, room.id])]
                              : bulkDraft.roomIds.filter(
                                  (id) => id !== room.id,
                                );
                            setBulkDraft({ ...bulkDraft, roomIds: next });
                          }}
                        />
                        <span>{room.name}</span>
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
                      className={`btn-secondary btn-sm ${compact}`}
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
                      className={`btn-secondary btn-sm ${compact}`}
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
                          checked={checked}
                          onChange={(event) => {
                            const next = event.target.checked
                              ? [...new Set([...bulkDraft.daysOfWeek, day])]
                              : bulkDraft.daysOfWeek.filter((d) => d !== day);
                            setBulkDraft({ ...bulkDraft, daysOfWeek: next });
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
                      setBulkDraft({ ...bulkDraft, start: event.target.value })
                    }
                    className={`input mt-1 ${control}`}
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
                        setBulkDraft({ ...bulkDraft, end: event.target.value })
                      }
                      className={`input mt-1 ${control}`}
                    />
                  </label>
                  <FieldError id={bulkTimeErrorId}>
                    {bulkTimeInvalid ? validationText("invalidTimeRange") : null}
                  </FieldError>
                </div>
                <label className="min-w-0 text-sm font-medium">
                  {t("reasonLabel")}
                  <input
                    maxLength={200}
                    value={bulkDraft.reason}
                    onChange={(event) =>
                      setBulkDraft({ ...bulkDraft, reason: event.target.value })
                    }
                    className={`input mt-1 ${control}`}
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
                className={`btn-primary ${control}`}
                disabled={busy}
              >
                {busy
                  ? t("saving")
                  : coordinator
                    ? t("submitRequest")
                    : t("bulkSavePeriod", { rooms: bulkDraft.roomIds.length })}
              </button>
              <button
                type="button"
                className={`btn-secondary ${control}`}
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
            {sharedRules.map((rule) => {
              const label = rule.reason ?? t("noReason");
              const schedule = formatMergedTimeSpans(rule.periods, shortDay);
              const scopeLabel = rule.allRooms
                ? t("allRoomsScope", { count: rule.roomIds.length })
                : t("someRoomsScope", { count: rule.roomIds.length });
              const singleSpan =
                rule.spans.length === 1 ? rule.spans[0]! : null;
              const isRuleExpanded = !!expandedRules[rule.key];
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
                        <p className="text-xs text-slate-600">
                          {rule.roomNames.join(", ")}
                        </p>
                      )}
                    </div>
                    {!readOnly && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {singleSpan ? (
                          <button
                            type="button"
                            className={`btn-secondary btn-sm ${compact}`}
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
                            className={`btn-secondary btn-sm gap-1.5 ${compact}`}
                            aria-expanded={isRuleExpanded}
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
                          className={`btn-danger btn-sm ${compact}`}
                          disabled={busy || review.blocked(`shared:${rule.key}`)}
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
                    <ul className="mt-2.5 grid gap-1.5 border-t border-slate-100 pt-2.5 sm:grid-cols-2">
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
                                className={`btn-secondary btn-sm ${compact}`}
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
                                className={`btn-ghost btn-sm text-red-700 ${compact}`}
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

      <Notice feedback={feedback} onDismiss={() => setFeedback(null)} />
    </section>
  );
}

/** A single editor per room preserves drafts on failure. A queued proposal is
 * feedback only: it never changes the list of live blocked periods. */
function RoomCard({
  room,
  roomsVersion,
  slots,
  sharedCounts,
  readOnly,
  coordinator,
  onChanged,
  onDeleted,
  onReloadRooms,
  review,
  orderControls,
}: {
  room: Room;
  roomsVersion: number;
  slots: CatalogSlot[];
  sharedCounts: ReadonlyMap<string, number>;
  readOnly: boolean;
  coordinator: boolean;
  onChanged: () => Promise<unknown>;
  onDeleted: () => Promise<unknown>;
  onReloadRooms: () => Promise<Room[]>;
  review: ReturnType<typeof useActionReview>;
  orderControls?: ReactNode;
}) {
  const t = useTranslations("admin.rooms");
  const validationText = useTranslations("formValidation");
  const recovery = useTranslations("managementRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const academics = useTranslations("academics");
  const format = useFormatter();
  const locale = useLocale();
  const regionId = useId();
  const draftDaySelectRef = useRef<HTMLSelectElement>(null);
  const {
    formRef: periodFormRef,
    attempted: periodAttempted,
    markAttempted: markPeriodAttempted,
    resetValidation: resetPeriodValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    formRef: renameFormRef,
    attempted: renameAttempted,
    markAttempted: markRenameAttempted,
    resetValidation: resetRenameValidation,
  } = useFormValidation<HTMLFormElement>();
  const timePlaceholder = t.has("timePlaceholder")
    ? t("timePlaceholder")
    : "HH:MM";
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"reason" | "day">("reason");
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    {},
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftOpen = draft !== null;
  useEffect(() => {
    if (draftOpen) {
      draftDaySelectRef.current?.focus();
    }
  }, [draftOpen]);
  const [availDraft, setAvailDraft] = useState<AvailabilityDraft | null>(null);
  const [removing, setRemoving] = useState<Block | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [preSaveSync, setPreSaveSync] = useState<{
    propName: string;
    version: number;
  } | null>(null);
  const [nameBaseline, setNameBaseline] = useState(room.name);
  const [name, setName] = useState(room.name);
  const [renameConflict, setRenameConflict] = useState(false);
  const [renameRefreshing, setRenameRefreshing] = useState(false);
  const [reloadingName, setReloadingName] = useState(false);
  const [renameReloadFailedVersion, setRenameReloadFailedVersion] = useState<
    number | null
  >(null);
  const pendingRenameRef = useRef<{
    committed: string;
    fromProp: string;
    fromVersion: number;
  } | null>(null);
  const renameAdmittedRef = useRef(false);
  const reloadNameInFlightRef = useRef(false);

  const savedRestrict = room.restrictToAllowedSlots ?? false;
  const savedAllowedIds = (room.allowedSlots ?? []).map((entry) => entry.slotId);
  const currentRestrict = availDraft?.restrictToAllowedSlots ?? savedRestrict;
  const currentAllowedIds = availDraft?.allowedSlotIds ?? savedAllowedIds;
  const allowedSet = new Set(currentAllowedIds);
  const availDirty =
    availDraft !== null &&
    (availDraft.restrictToAllowedSlots !== savedRestrict ||
      [...new Set(availDraft.allowedSlotIds)].sort().join(",") !==
        [...new Set(savedAllowedIds)].sort().join(","));

  const savedSlotSummary = useMemo(
    () => summarizeRoomCatalogSlots(room, slots),
    [room, slots],
  );
  const draftSlotSummary = useMemo(
    () =>
      summarizeRoomCatalogSlots(room, slots, {
        restrictToAllowedSlots: currentRestrict,
        allowedSlotIds: currentAllowedIds,
      }),
    [room, slots, currentRestrict, currentAllowedIds],
  );
  const reasonGroups = useMemo(
    () => groupRoomBlocksByReason(room.unavailabilities, sharedCounts),
    [room.unavailabilities, sharedCounts],
  );
  const dayGroups = useMemo(
    () => groupRoomBlocksByDay(room.unavailabilities),
    [room.unavailabilities],
  );

  const shortDay = (day: number) => formatWeekday(day, locale);
  const dayName = (day: number) =>
    format.dateTime(new Date(Date.UTC(2026, 0, 4 + day)), {
      weekday: "long",
      timeZone: "UTC",
    });
  const onError = (error: WriteError) =>
    setFeedback(
      error.data?.approvalId
        ? { message: t("queued"), requestId: error.data.approvalId }
        : { message: error.message, error: true },
    );
  const onSuccess = async () => {
    setDraft(null);
    setAvailDraft(null);
    setRemoving(null);
    setFeedback({ message: t("saved") });
    await onChanged();
  };
  const updateAvailability = api.admin.updateRoomAvailability.useMutation({
    onSuccess,
    onError,
  });
  const add = api.admin.createRoomUnavailability.useMutation({
    onSuccess,
    onError,
  });
  const edit = api.admin.updateRoomUnavailability.useMutation({
    onSuccess,
    onError,
  });
  const remove = api.admin.deleteRoomUnavailability.useMutation({
    onSuccess,
    onError,
  });
  const rename = api.admin.updateRoom.useMutation({
    onSuccess: async () => {
      const pending = pendingRenameRef.current;
      pendingRenameRef.current = null;
      setRenameConflict(false);
      setRenameReloadFailedVersion(null);
      if (pending !== null) {
        setPreSaveSync({
          propName: pending.fromProp,
          version: pending.fromVersion,
        });
        setNameBaseline(pending.committed);
        setName(pending.committed);
      }
      setFeedback({ message: t("saved") });
      setRenameRefreshing(true);
      try {
        await onChanged();
      } catch {
        // Refresh errors surface via the parent rooms query alert without replaying the rename.
      } finally {
        renameAdmittedRef.current = false;
        setRenameRefreshing(false);
      }
    },
    onError: (error: WriteError) => {
      pendingRenameRef.current = null;
      renameAdmittedRef.current = false;
      if (!error.data?.approvalId && error.data?.code === "CONFLICT") {
        setRenameConflict(true);
        setRenameReloadFailedVersion(null);
        return;
      }
      onError(error);
    },
  });
  const deleteRoom = api.admin.deleteRoom.useMutation();
  const busy =
    updateAvailability.isPending ||
    add.isPending ||
    edit.isPending ||
    remove.isPending ||
    rename.isPending ||
    deleteRoom.isPending;

  const nameDirty = name !== nameBaseline;
  if (
    preSaveSync !== null &&
    (room.name !== preSaveSync.propName || roomsVersion !== preSaveSync.version)
  ) {
    setPreSaveSync(null);
  }
  const waitingForPostSaveProp =
    preSaveSync !== null &&
    room.name === preSaveSync.propName &&
    roomsVersion === preSaveSync.version;
  if (
    !waitingForPostSaveProp &&
    !nameDirty &&
    !renameConflict &&
    !rename.isPending &&
    !renameRefreshing &&
    room.name !== nameBaseline
  ) {
    setNameBaseline(room.name);
    setName(room.name);
  }

  if (
    renameReloadFailedVersion !== null &&
    roomsVersion !== renameReloadFailedVersion
  ) {
    setRenameReloadFailedVersion(null);
  }
  const renameReloadFailed =
    renameReloadFailedVersion !== null &&
    roomsVersion === renameReloadFailedVersion;

  const reloadRoomName = async () => {
    if (
      busy ||
      renameRefreshing ||
      reloadingName ||
      review.blocked(room.id) ||
      renameAdmittedRef.current ||
      reloadNameInFlightRef.current
    )
      return;
    const preReloadPropName = room.name;
    const preReloadVersion = roomsVersion;
    reloadNameInFlightRef.current = true;
    setReloadingName(true);
    setRenameReloadFailedVersion(null);
    try {
      const latestRooms = await onReloadRooms();
      const latest = latestRooms.find((entry) => entry.id === room.id);
      if (latest) {
        setPreSaveSync(
          latest.name === preReloadPropName
            ? null
            : { propName: preReloadPropName, version: preReloadVersion },
        );
        setNameBaseline(latest.name);
        setName(latest.name);
      }
      setRenameConflict(false);
      setFeedback(null);
      rename.reset?.();
    } catch {
      setRenameReloadFailedVersion(preReloadVersion);
    } finally {
      reloadNameInFlightRef.current = false;
      setReloadingName(false);
    }
  };

  const begin = (block?: Block) => {
    setRemoving(null);
    setFeedback(null);
    setDraft(
      block
        ? {
            id: block.id,
            dayOfWeek: block.dayOfWeek,
            start: minToHm(block.startMin),
            end: minToHm(block.endMin),
            reason: block.reason ?? "",
          }
        : { ...EMPTY },
    );
  };

  const renderBlockActions = (block: Block) =>
    !readOnly ? (
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={`btn-secondary btn-sm ${compact}`}
          disabled={busy}
          onClick={() => begin(block)}
          aria-label={`${coordinator ? t("requestEdit") : t("editPeriod")}: ${dayName(block.dayOfWeek)} ${minToHm(block.startMin)}`}
        >
          {coordinator ? t("requestEdit") : t("editPeriod")}
        </button>
        <button
          type="button"
          className={`btn-ghost btn-sm text-red-700 ${compact}`}
          disabled={busy}
          onClick={() => {
            setRemoving(block);
            setDraft(null);
            setFeedback(null);
          }}
          aria-label={`${coordinator ? t("requestRemove") : t("removePeriod")}: ${dayName(block.dayOfWeek)} ${minToHm(block.startMin)}`}
        >
          {coordinator ? t("requestRemove") : t("removePeriod")}
        </button>
      </div>
    ) : null;

  return (
    <article className="card overflow-hidden p-0" aria-label={room.name}>
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-semibold break-words text-slate-900">
            {room.name}
          </h2>
          <p className="text-sm text-slate-600">
            <span>
              {savedRestrict
                ? t("allowedSlotCount", { count: savedAllowedIds.length })
                : t("allSlotsAllowed")}
            </span>
            {savedSlotSummary.activeTotal > 0 && (
              <>
                <span aria-hidden="true"> · </span>
                <span className="tabular-nums">
                  {t("openSlotSummary", {
                    open: savedSlotSummary.openCount,
                    total: savedSlotSummary.activeTotal,
                  })}
                </span>
              </>
            )}
            <span aria-hidden="true"> · </span>
            <span>
              {room.unavailabilities.length
                ? t("blockCount", { count: room.unavailabilities.length })
                : t("noBlocks")}
            </span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {orderControls}
          <button
            type="button"
            className={`btn-secondary gap-2 ${control}`}
            aria-expanded={open}
            aria-controls={open ? regionId : undefined}
            onClick={() => setOpen(!open)}
          >
            <DisclosureIcon open={open} />
            {open
              ? t("hidePeriods")
              : readOnly
                ? t("viewPeriods")
                : t("editDetails")}
          </button>
        </div>
      </div>

      {open && (
        <div
          id={regionId}
          className="space-y-5 border-t border-slate-200 p-4 sm:p-5"
        >
          <section className="space-y-3" aria-label={t("availableSlotsTitle")}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <h3 className="font-semibold text-slate-900">
                  {t("availableSlotsTitle")}
                </h3>
                {!readOnly && (
                  <Link
                    href="/admin/time-slots"
                    className={`link inline-flex items-center text-sm ${compact}`}
                  >
                    {t("manageTimeSlots")}
                  </Link>
                )}
              </div>
              <fieldset
                disabled={readOnly || busy}
                className="flex flex-wrap items-center gap-x-4 gap-y-1"
              >
                <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-800 lg:min-h-8">
                  <input
                    type="radio"
                    name={`room-slot-mode-${room.id}`}
                    checked={!currentRestrict}
                    onChange={() => {
                      setFeedback(null);
                      setAvailDraft({
                        restrictToAllowedSlots: false,
                        allowedSlotIds: currentAllowedIds,
                      });
                    }}
                  />
                  {t("allSlotsOption")}
                </label>
                <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-800 lg:min-h-8">
                  <input
                    type="radio"
                    name={`room-slot-mode-${room.id}`}
                    checked={currentRestrict}
                    onChange={() => {
                      setFeedback(null);
                      setAvailDraft({
                        restrictToAllowedSlots: true,
                        allowedSlotIds: currentAllowedIds,
                      });
                    }}
                  />
                  {t("selectedSlotsOption")}
                </label>
              </fieldset>
            </div>

            {!currentRestrict ? (
              draftSlotSummary.visibleSlots.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap gap-1.5">
                    {draftSlotSummary.visibleSlots.map(
                      ({ slot, blocked, reasons }) => {
                        const blockedText = reasons.length
                          ? t("slotBlockedWithReason", {
                              reason: reasons.join(", "),
                            })
                          : t("slotBlockedBadge");
                        const pillContent = (
                          <>
                            <span
                              className={
                                blocked
                                  ? "font-medium line-through decoration-slate-400"
                                  : "font-medium"
                              }
                            >
                              {slot.label}
                            </span>
                            <span className="text-slate-600 tabular-nums">
                              {shortDay(slot.dayOfWeek)}{" "}
                              {minToHm(slot.startMin)}–{minToHm(slot.endMin)}
                            </span>
                            {blocked && (
                              <span className="rounded bg-slate-200/80 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                                {blockedText}
                              </span>
                            )}
                          </>
                        );
                        const pillClass = `inline-flex flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1 text-left text-xs ${
                          blocked
                            ? "border-slate-200 bg-slate-100 text-slate-600"
                            : "border-slate-200 bg-white text-slate-800"
                        }`;
                        if (readOnly) {
                          return (
                            <span
                              key={slot.id}
                              data-slot-state={blocked ? "blocked" : "open"}
                              className={pillClass}
                            >
                              {pillContent}
                            </span>
                          );
                        }
                        return (
                          <button
                            key={slot.id}
                            type="button"
                            disabled={busy}
                            data-slot-state={blocked ? "blocked" : "open"}
                            className={`${pillClass} ${compact} cursor-pointer transition-colors hover:border-accent-400 hover:bg-accent-50/40`}
                            onClick={() => {
                              setFeedback(null);
                              // Clicking a slot in "All catalog time slots" mode immediately switches to
                              // custom slot selection with all other active slots kept enabled.
                              setAvailDraft({
                                restrictToAllowedSlots: true,
                                allowedSlotIds: draftSlotSummary.visibleSlots
                                  .filter((entry) => entry.slot.id !== slot.id)
                                  .map((entry) => entry.slot.id),
                              });
                            }}
                          >
                            {pillContent}
                          </button>
                        );
                      },
                    )}
                  </div>
                  <div className="space-y-0.5 text-xs text-slate-600">
                    {draftSlotSummary.blockedCount > 0 && (
                      <p>
                        {t("filteredByBlocksHint", {
                          count: draftSlotSummary.blockedCount,
                        })}
                      </p>
                    )}
                    {!readOnly && <p>{t("toggleSlotAvailability")}</p>}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-slate-600">{t("noCatalogSlots")}</p>
              )
            ) : (
              <fieldset
                disabled={readOnly || busy}
                className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3"
              >
                {!readOnly && draftSlotSummary.visibleSlots.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm text-slate-600">
                      {t("selectedSlotsSummary", {
                        selected: currentAllowedIds.length,
                        total: draftSlotSummary.visibleSlots.length,
                      })}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={`btn-secondary btn-sm ${compact}`}
                        disabled={busy}
                        onClick={() =>
                          setAvailDraft({
                            restrictToAllowedSlots: true,
                            allowedSlotIds: draftSlotSummary.visibleSlots.map(
                              (entry) => entry.slot.id,
                            ),
                          })
                        }
                      >
                        {t("selectAllSlots")}
                      </button>
                      <button
                        type="button"
                        className={`btn-ghost btn-sm ${compact}`}
                        disabled={busy}
                        onClick={() =>
                          setAvailDraft({
                            restrictToAllowedSlots: true,
                            allowedSlotIds: [],
                          })
                        }
                      >
                        {t("clearAllSlots")}
                      </button>
                    </div>
                  </div>
                )}
                {draftSlotSummary.visibleSlots.length === 0 ? (
                  <p className="text-sm text-slate-600">{t("noCatalogSlots")}</p>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {draftSlotSummary.visibleSlots.map(
                      ({ slot, blocked, reasons }) => {
                        const checked = allowedSet.has(slot.id);
                        const blockedText = reasons.length
                          ? t("slotBlockedWithReason", {
                              reason: reasons.join(", "),
                            })
                          : t("slotBlockedBadge");
                        return (
                          <label
                            key={slot.id}
                            data-slot-state={blocked ? "blocked" : "open"}
                            className={`flex min-h-11 items-start gap-2 rounded-md border px-3 py-2 text-sm ${
                              blocked
                                ? "border-slate-200 bg-slate-100 text-slate-600"
                                : "border-slate-200 bg-white text-slate-800"
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={checked}
                              onChange={(event) => {
                                const next = event.target.checked
                                  ? [...new Set([...currentAllowedIds, slot.id])]
                                  : currentAllowedIds.filter(
                                      (id) => id !== slot.id,
                                    );
                                setAvailDraft({
                                  restrictToAllowedSlots: true,
                                  allowedSlotIds: next,
                                });
                              }}
                            />
                            <span className="min-w-0 space-y-0.5 break-words">
                              <span className="block">
                                <span
                                  className={
                                    blocked
                                      ? "font-medium line-through decoration-slate-400"
                                      : "font-medium"
                                  }
                                >
                                  {slot.label}
                                </span>{" "}
                                <span className="text-slate-600 tabular-nums">
                                  {shortDay(slot.dayOfWeek)}{" "}
                                  {minToHm(slot.startMin)}–
                                  {minToHm(slot.endMin)}
                                </span>
                              </span>
                              {blocked && (
                                <span className="inline-block rounded bg-slate-200/80 px-1.5 py-0.5 text-xs font-medium text-slate-700">
                                  {blockedText}
                                </span>
                              )}
                            </span>
                          </label>
                        );
                      },
                    )}
                  </div>
                )}
                {draftSlotSummary.blockedCount > 0 && (
                  <p className="text-xs text-slate-600">
                    {t("filteredByBlocksHint", {
                      count: draftSlotSummary.blockedCount,
                    })}
                  </p>
                )}
              </fieldset>
            )}

            {!readOnly && availDirty && (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`btn-primary ${control}`}
                  disabled={busy}
                  onClick={() => {
                    setFeedback(null);
                    updateAvailability.mutate({
                      roomId: room.id,
                      restrictToAllowedSlots: currentRestrict,
                      allowedSlotIds: currentRestrict ? currentAllowedIds : [],
                    });
                  }}
                >
                  {busy
                    ? t("saving")
                    : coordinator
                      ? t("submitRequest")
                      : t("saveAvailability")}
                </button>
                <button
                  type="button"
                  className={`btn-secondary ${control}`}
                  disabled={busy}
                  onClick={() => {
                    setAvailDraft(null);
                    setFeedback(null);
                  }}
                >
                  {t("cancel")}
                </button>
              </div>
            )}
          </section>

          <div className="space-y-3 border-t border-slate-200 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3">
                <h3 className="font-semibold text-slate-900">
                  {t("unavailablePeriods")}
                </h3>
                {room.unavailabilities.length >= 2 && (
                  <div
                    role="group"
                    aria-label={t("unavailablePeriods")}
                    className="flex flex-wrap gap-1.5"
                  >
                    <ChoiceButton
                      selected={viewMode === "reason"}
                      onClick={() => setViewMode("reason")}
                    >
                      {t("groupByReason")}
                    </ChoiceButton>
                    <ChoiceButton
                      selected={viewMode === "day"}
                      onClick={() => setViewMode("day")}
                    >
                      {t("groupByDay")}
                    </ChoiceButton>
                  </div>
                )}
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className={`btn-primary ${control}`}
                  disabled={busy}
                  onClick={() => begin()}
                >
                  {coordinator ? t("requestAdd") : t("addPeriod")}
                </button>
              )}
            </div>

            {room.unavailabilities.length === 0 ? (
              <p className="rounded-lg border border-dashed border-slate-300 p-3.5 text-sm text-slate-600">
                {t("noBlocksHelp")}
              </p>
            ) : viewMode === "reason" ? (
              <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200">
                {reasonGroups.map((group) => {
                  const label = group.reason ?? t("noReason");
                  const isSingle = group.blocks.length === 1;
                  const singleBlock = isSingle ? group.blocks[0]! : null;
                  const isGroupOpen = !!expandedGroups[group.key];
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
                            className={`btn-secondary btn-sm gap-1.5 ${compact}`}
                            aria-expanded={isGroupOpen}
                            onClick={() =>
                              setExpandedGroups((prev) => ({
                                ...prev,
                                [group.key]: !prev[group.key],
                              }))
                            }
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
                        <ul className="mt-2.5 grid gap-1.5 border-t border-slate-100 pt-2.5 sm:grid-cols-2">
                          {group.blocks.map((block) => (
                            <li
                              key={block.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-sm"
                            >
                              <span className="font-medium text-slate-800 tabular-nums">
                                {shortDay(block.dayOfWeek)}{" "}
                                {minToHm(block.startMin)}–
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

            {draft && !readOnly && (() => {
              const periodTimeInvalid =
                periodAttempted &&
                !isValidTimeRange(draft.start, draft.end);
              const periodTimeErrorId = `${regionId}-period-time-error`;
              return (
              <form
                ref={periodFormRef}
                noValidate
                aria-label={draft.id ? t("editPeriod") : t("addPeriod")}
                className="space-y-4 rounded-lg border border-slate-300 bg-slate-50 p-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy) return;
                  if (!isValidTimeRange(draft.start, draft.end)) {
                    markPeriodAttempted();
                    setFeedback({ message: t("invalidRange"), error: true });
                    return;
                  }
                  resetPeriodValidation();
                  setFeedback(null);
                  const input = {
                    dayOfWeek: draft.dayOfWeek,
                    startMin: hmToMin(draft.start),
                    endMin: hmToMin(draft.end),
                    reason: draft.reason.trim(),
                  };
                  if (draft.id) edit.mutate({ id: draft.id, ...input });
                  else add.mutate({ roomId: room.id, ...input });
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
                        setDraft({
                          ...draft,
                          dayOfWeek: Number(event.target.value),
                        })
                      }
                      className={`select mt-1 ${control}`}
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
                        setDraft({ ...draft, start: event.target.value })
                      }
                      className={`input mt-1 ${control}`}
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
                          setDraft({ ...draft, end: event.target.value })
                        }
                        className={`input mt-1 ${control}`}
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
                        setDraft({ ...draft, reason: event.target.value })
                      }
                      className={`input mt-1 ${control}`}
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
                    className={`btn-primary ${control}`}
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
                    className={`btn-secondary ${control}`}
                    disabled={busy}
                    onClick={() => {
                      resetPeriodValidation();
                      setDraft(null);
                      setFeedback(null);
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
                    className={`btn-danger ${control}`}
                    disabled={busy}
                    onClick={() => {
                      setFeedback(null);
                      remove.mutate({ id: removing.id });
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
                    className={`btn-secondary ${control}`}
                    disabled={busy}
                    onClick={() => {
                      setRemoving(null);
                      setFeedback(null);
                    }}
                  >
                    {t("cancel")}
                  </button>
                </div>
              </div>
            )}
            <Notice feedback={feedback} onDismiss={() => setFeedback(null)} />
          </div>

          {!readOnly && (
            <details className="border-t border-slate-200 pt-3">
              <summary
                className={`cursor-pointer content-center text-sm text-slate-600 ${compact}`}
              >
                {t("roomSettings")}
              </summary>
              <form
                ref={renameFormRef}
                noValidate
                className="mt-3 flex flex-wrap items-start gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const trimmed = name.trim();
                  if (
                    busy ||
                    renameRefreshing ||
                    reloadingName ||
                    review.blocked(room.id) ||
                    renameAdmittedRef.current ||
                    reloadNameInFlightRef.current ||
                    trimmed === nameBaseline
                  )
                    return;
                  if (!trimmed) {
                    markRenameAttempted();
                    return;
                  }
                  resetRenameValidation();
                  setFeedback(null);
                  setRenameReloadFailedVersion(null);
                  renameAdmittedRef.current = true;
                  pendingRenameRef.current = {
                    committed: trimmed,
                    fromProp: room.name,
                    fromVersion: roomsVersion,
                  };
                  rename.mutate({
                    id: room.id,
                    name: trimmed,
                    expectedName: nameBaseline,
                  });
                }}
              >
                <div className="min-w-0 flex-1">
                  <label className="block min-w-0 text-sm font-medium">
                    {t("colName")}
                    <input
                      className={`input mt-1 ${control}`}
                      value={name}
                      aria-invalid={
                        renameAttempted && !name.trim() ? true : undefined
                      }
                      aria-describedby={
                        renameAttempted && !name.trim()
                          ? `${regionId}-rename-error`
                          : undefined
                      }
                      disabled={
                        busy ||
                        renameRefreshing ||
                        reloadingName ||
                        review.blocked(room.id)
                      }
                      onChange={(event) => setName(event.target.value)}
                      required
                    />
                  </label>
                  <FieldError id={`${regionId}-rename-error`}>
                    {renameAttempted && !name.trim()
                      ? validationText("enterName")
                      : null}
                  </FieldError>
                </div>
                <button
                  type="submit"
                  className={`btn-secondary mt-6 ${control}`}
                  disabled={
                    busy ||
                    renameRefreshing ||
                    reloadingName ||
                    review.blocked(room.id) ||
                    name.trim() === nameBaseline
                  }
                >
                  {coordinator ? t("requestRename") : t("renameRoom")}
                </button>
                <button
                  type="button"
                  className={`btn-ghost mt-6 text-red-700 ${control}`}
                  disabled={busy || review.blocked(room.id)}
                  onClick={() =>
                    review.open({
                      key: room.id,
                      title: t("confirmDeleteRoom", { name: room.name }),
                      description: t(
                        coordinator
                          ? "deleteRequestConsequence"
                          : "deleteConsequence",
                      ),
                      confirmLabel: coordinator
                        ? t("submitRequest")
                        : t("deleteRoom"),
                      commit: () => deleteRoom.mutateAsync({ id: room.id }),
                      refresh: onDeleted,
                      approvalId: queuedApprovalId,
                    })
                  }
                >
                  {coordinator ? t("requestDeleteRoom") : t("deleteRoom")}
                </button>
              </form>
              {renameConflict && (
                <div className="mt-3 space-y-2">
                  <InlineNotice
                    tone="warning"
                    announcement={feedback?.error ? "status" : "alert"}
                    action={
                      <Button
                        size="compact"
                        disabled={
                          busy ||
                          renameRefreshing ||
                          reloadingName ||
                          review.blocked(room.id)
                        }
                        onClick={() => void reloadRoomName()}
                      >
                        {academics("reload")}
                      </Button>
                    }
                  >
                    {errorRecovery("conflict")}
                  </InlineNotice>
                  {renameReloadFailed && (
                    <p role="alert" className="text-sm text-red-600">
                      {recovery("refreshFailed", { section: t("title") })}
                    </p>
                  )}
                </div>
              )}
            </details>
          )}
        </div>
      )}
    </article>
  );
}

export default function RoomsPage() {
  const t = useTranslations("admin.rooms");
  const recovery = useTranslations("managementRecovery");
  const viewer = useReadOnly();
  const utils = api.useUtils();
  // Deleting a room or shared rule can remove its card; review & recovery belong to the list.
  const review = useActionReview();
  const rooms = api.admin.rooms.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const timeSlots = api.admin.timeSlots.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const me = api.account.me.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const features = api.program.features.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const denied = useSessionAccessDenied(rooms, timeSlots, me);
  useSessionPageScroll({
    id: "rooms-v1",
    ready: !!rooms.data && !!me.data,
    enabled: !denied,
  });
  const coordinator = me.data?.role === "COORDINATOR";
  const readOnly =
    viewer ||
    !me.data ||
    !["ADMIN", "HEAD", "COORDINATOR"].includes(me.data.role);
  // The management booking grid and crew patrol order consume room changes;
  // invalidate both so Pairings and Patrol Order stay in sync after live writes.
  const invalidate = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.rooms),
      ...(utils.admin.patrolOrder
        ? [() => invalidateAndReport(utils.admin.patrolOrder)]
        : []),
    ]);
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [name, setName] = useState("");
  const [feedback, setFeedback] = useState<Feedback>(null);
  const create = api.admin.createRoom.useMutation({
    onSuccess: async () => {
      setName("");
      resetValidation();
      setFeedback({ message: t("saved") });
      await invalidate();
    },
    onError: (error) =>
      setFeedback(
        error.data?.approvalId
          ? { message: t("queued"), requestId: error.data.approvalId }
          : { message: error.message, error: true },
      ),
  });

  const roomList = useMemo(() => rooms.data ?? [], [rooms.data]);
  const sharedCounts = useMemo(
    () => buildSharedBlockCounts(roomList),
    [roomList],
  );
  const sharedRules = useMemo(
    () => summarizeSharedRoomRules(roomList),
    [roomList],
  );

  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("denied", { section: t("title") })}
      />
    );

  const reloadRooms = async (): Promise<Room[]> => {
    const result = await rooms.refetch();
    if (!result?.isSuccess || !result.data) {
      throw new Error(
        result?.error?.message ??
          recovery("loadFailed", { section: t("title") }),
      );
    }
    return result.data;
  };

  const renderRoom = (room: Room, orderControls?: ReactNode) => (
    <RoomCard
      key={room.id}
      room={room}
      roomsVersion={rooms.dataUpdatedAt ?? 0}
      slots={timeSlots.data ?? []}
      sharedCounts={sharedCounts}
      readOnly={readOnly}
      coordinator={coordinator}
      review={review}
      orderControls={orderControls}
      onChanged={invalidate}
      onReloadRooms={reloadRooms}
      onDeleted={() =>
        settleRefreshes([
          () => invalidateAndReport(utils.admin.rooms),
          ...(utils.admin.patrolOrder
            ? [() => invalidateAndReport(utils.admin.patrolOrder)]
            : []),
        ])
      }
    />
  );

  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-1 max-w-3xl">{t("description")}</p>
      </div>
      <p className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-600">
        {readOnly
          ? t("viewerHelp")
          : coordinator
            ? t("coordinatorHelp")
            : t("adminHelp")}
      </p>
      {!readOnly && (
        <form
          ref={containerRef}
          noValidate
          className="flex flex-wrap items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (create.isPending) return;
            if (!name.trim()) {
              markAttempted();
              return;
            }
            setFeedback(null);
            create.mutate({ name: name.trim() });
          }}
        >
          <div className="min-w-0">
            <label className="block min-w-0 text-sm font-medium">
              {t("namePlaceholder")}
              <input
                required
                aria-invalid={attempted && !name.trim() ? true : undefined}
                aria-describedby={
                  attempted && !name.trim() ? "room-create-name-error" : undefined
                }
                value={name}
                onChange={(event) => setName(event.target.value)}
                className={`input mt-1 ${control}`}
              />
            </label>
            <FieldError id="room-create-name-error">
              {attempted && !name.trim() ? validationText("enterName") : null}
            </FieldError>
          </div>
          <button
            type="submit"
            className={`btn-primary mt-6 ${control}`}
            disabled={create.isPending}
          >
            {coordinator ? t("requestAddRoom") : t("addRoom")}
          </button>
        </form>
      )}
      <Notice feedback={feedback} onDismiss={() => setFeedback(null)} />
      {(rooms.isLoading || me.isLoading) && (
        <p role="status" className="muted">
          {t("loading")}
        </p>
      )}
      {(rooms.error ?? timeSlots.error ?? me.error) && (
        <div role="alert" className="space-y-2 text-sm text-red-700">
          <p>
            {rooms.error?.message ??
              timeSlots.error?.message ??
              me.error?.message}
          </p>
          <button
            type="button"
            className={`btn-secondary ${control}`}
            onClick={() => {
              void rooms.refetch();
              void timeSlots.refetch();
              void me.refetch();
            }}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {roomList.length >= 2 && (
        <SharedBlockedPeriodsCard
          rooms={roomList}
          sharedRules={sharedRules}
          readOnly={readOnly}
          coordinator={coordinator}
          review={review}
          onChanged={invalidate}
          onRefresh={() => invalidateAndReport(utils.admin.rooms)}
        />
      )}
      <div className="space-y-4">
        {rooms.data &&
        !readOnly &&
        ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data?.role ?? "") ? (
          <RoomOrderEditor
            rooms={rooms.data}
            canEdit={!rooms.error && !me.error}
            canApply={["HEAD", "ADMIN"].includes(me.data?.role ?? "")}
            onRefresh={async () => {
              const result = await rooms.refetch();
              if (!result.isSuccess)
                throw new Error(result.error?.message ?? t("loading"));
              await settleRefreshes([
                () => invalidateAndReport(utils.tutor.rooms),
                () => invalidateAndReport(utils.tutor.schedule),
              ]);
              return result.data;
            }}
          >
            {renderRoom}
          </RoomOrderEditor>
        ) : (
          rooms.data?.map((room) => renderRoom(room))
        )}
      </div>
      {rooms.data?.length === 0 && (
        <p className="card p-6 text-sm text-slate-500">{t("empty")}</p>
      )}
      {features.data?.CREW && <PatrolOrderSection />}
    </div>
  );
}
