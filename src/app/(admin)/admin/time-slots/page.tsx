"use client";
import { invalidateWorkloads } from "~/lib/workload-cache";

import { DismissibleNotice } from "~/app/_components/dismissible-notice";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useLocale, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { formatWeekday, hmToMin, minToHm } from "~/lib/time";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { useReadOnly } from "~/app/_components/read-only";
import {
  SummaryTable,
  TableActions,
  TableAction,
} from "~/app/_components/ui/summary-table";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { Modal } from "~/app/_components/ui/modal";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { useActionReview } from "~/app/_components/ui/action-review";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { InlineNotice } from "~/app/_components/ui/patterns";

const EMPTY = { label: "", dayOfWeek: 1, startTime: "15:30", endTime: "16:30" };

// Clock fields are explicit values: a cleared start must never become midnight.
// Match room-unavailability editing, including the supported end-of-day boundary.
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
function validSlotDraft(draft: typeof EMPTY) {
  return (
    draft.label.trim().length > 0 &&
    CLOCK.test(draft.startTime) &&
    (CLOCK.test(draft.endTime) || draft.endTime === "24:00") &&
    hmToMin(draft.endTime) > hmToMin(draft.startTime)
  );
}

type SlotDraft = typeof EMPTY & {
  id: string;
  active: boolean;
  preserveHistory: boolean;
};

export default function TimeSlotsPage() {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const locale = useLocale();
  const {
    containerRef: createFormRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: editFieldsetRef,
    attempted: editAttempted,
    markAttempted: markEditAttempted,
    resetValidation: resetEditValidation,
  } = useFormValidation<HTMLFieldSetElement>();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [accessDenied, setAccessDenied] = useState(false);
  const slots = api.admin.timeSlots.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
    enabled: !accessDenied,
  });
  const accessState = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });
  const denied = useSessionAccessDenied(accessState(slots));
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (denied) {
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.timeSlots, undefined, "query"),
      });
    }
  }, [denied, queryClient]);
  const readBlocked = slots.data === undefined || !!slots.error;
  useSessionPageScroll({
    id: "time-slots-v1",
    ready: slots.data !== undefined,
    enabled: !denied,
  });
  const section = t("admin.timeslots.title");
  const readFeedback = (
    <QueryFeedback
      hasData={slots.data !== undefined}
      loading={slots.data === undefined && !slots.error}
      error={!!slots.error}
      retrying={slots.isFetching}
      loadingTitle={t("managementRecovery.loading", { section })}
      errorTitle={t(
        slots.data === undefined
          ? "managementRecovery.loadFailed"
          : "managementRecovery.refreshFailed",
        { section },
      )}
      retryLabel={t("managementRecovery.retry", { section })}
      onRetry={() => void slots.refetch()}
    />
  );
  const [form, setForm] = useState(EMPTY);
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<SlotDraft | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [synchronizing, setSynchronizing] = useState(false);
  const admitted = useRef(false);
  const acceptedTarget = useRef<"create" | "edit" | null>(null);

  const invalidate = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.timeSlots),
      () => invalidateAndReport(utils.admin.pairings),
      () => invalidateAndReport(utils.tutor.myPairings),
      () => invalidateAndReport(utils.tutor.schedule),
      () => invalidateAndReport(utils.student.me),
      () => invalidateAndReport(utils.notification.list),
      () => invalidateAndReport(utils.notification.unreadCount),
      () => invalidateAndReport(utils.studentWorkflow.mine),
      () => invalidateAndReport(utils.pairingGroups.mine),
      () =>
        utils.sessionPlanning?.agenda
          ? invalidateAndReport(utils.sessionPlanning.agenda)
          : Promise.resolve(),
      () => invalidateWorkloads(utils, true),
    ]);
  // Catalogue edits can allocate several rooms. An accepted write must never
  // be retried merely because one of its authorized schedule readers failed.
  const recover = async () => {
    setSynchronizing(true);
    try {
      await invalidate();
      setRefreshFailed(false);
      if (acceptedTarget.current === "create") {
        setForm(EMPTY);
        setCreateOpen(false);
      } else if (acceptedTarget.current === "edit") setEditing(null);
      acceptedTarget.current = null;
    } catch {
      setRefreshFailed(true);
    } finally {
      setSynchronizing(false);
    }
  };
  const create = api.admin.createTimeSlot.useMutation({
    onSuccess: async () => {
      acceptedTarget.current = "create";
      await recover();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const update = api.admin.updateTimeSlot.useMutation({
    onSuccess: async () => {
      acceptedTarget.current = "edit";
      await recover();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const del = api.admin.deleteTimeSlot.useMutation();
  const review = useActionReview();
  const blocked =
    readBlocked ||
    synchronizing ||
    refreshFailed ||
    create.isPending ||
    update.isPending;
  const proposalId = queuedApprovalId(create.error ?? update.error);
  const editingIsValid = editing !== null && validSlotDraft(editing);
  const syncFeedback = refreshFailed && (
    <InlineNotice
      tone="warning"
      announcement="status"
      action={
        <Button disabled={synchronizing} onClick={() => void recover()}>
          {t("roomAllocation.retryRefresh")}
        </Button>
      }
    >
      {t("roomAllocation.savedRefreshFailed")}
    </InlineNotice>
  );
  if (denied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{section}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button
              size="compact"
              disabled={slots.isFetching}
              onClick={() => void slots.refetch()}
            >
              {t("managementRecovery.retry", { section })}
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="page-title">{t("admin.timeslots.title")}</h1>
          {!readOnly && (
            <Button
              variant="primary"
              disabled={blocked}
              onClick={() => setCreateOpen(true)}
            >
              {t("admin.timeslots.addSlot")}
            </Button>
          )}
        </div>
        <p className="muted mt-1">{t("admin.timeslots.description")}</p>
      </div>
      {!createOpen && !editing && syncFeedback}

      {proposalId && (
        <InlineNotice tone="warning" announcement="status">
          {t("approvals.queuedBody")}{" "}
          <Link
            className="link"
            href={`/admin/approvals?request=${encodeURIComponent(proposalId)}`}
          >
            {t("approvals.viewRequest")}
          </Link>
        </InlineNotice>
      )}
      {readFeedback}

      {
        <DismissibleNotice
          noticeId="time-slot-propagation-v1"
          title={t("admin.timeslots.propagationTitle")}
          helpLabel={t("admin.timeslots.reopenHelp")}
          dismissLabel={t("approvals.dismiss")}
        >
          <p className="mt-0.5 text-sky-800">
            {t("admin.timeslots.propagationNote")}
          </p>
        </DismissibleNotice>
      }

      {!readOnly && createOpen && (() => {
        const createLabelInvalid = !form.label.trim();
        const createStartInvalid = !CLOCK.test(form.startTime);
        const createEndFormatInvalid =
          !CLOCK.test(form.endTime) && form.endTime !== "24:00";
        const createRangeInvalid =
          !createStartInvalid &&
          !createEndFormatInvalid &&
          hmToMin(form.endTime) <= hmToMin(form.startTime);
        const createEndInvalid = createEndFormatInvalid || createRangeInvalid;
        return (
        <ProfileDialog
          title={t("admin.timeslots.addSlot")}
          pending={create.isPending}
          onClose={() => {
            resetCreateValidation();
            setCreateOpen(false);
          }}
        >
          {syncFeedback}
          <form
            ref={createFormRef}
            noValidate
            className="card flex flex-wrap items-start gap-3 p-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (readOnly || blocked || admitted.current) return;
              if (!validSlotDraft(form)) {
                markCreateAttempted();
                return;
              }
              admitted.current = true;
              resetCreateValidation();
              create.mutate({
                label: form.label.trim(),
                dayOfWeek: form.dayOfWeek,
                startMin: hmToMin(form.startTime),
                endMin: hmToMin(form.endTime),
              });
            }}
          >
            <fieldset disabled={blocked} className="contents">
              <div>
                <label className="block space-y-1">
                  <span className="label">{t("admin.timeslots.label")}</span>
                  <input
                    value={form.label}
                    aria-invalid={
                      createAttempted && createLabelInvalid ? true : undefined
                    }
                    aria-describedby={
                      createAttempted && createLabelInvalid
                        ? "slot-create-label-error"
                        : undefined
                    }
                    onChange={(e) =>
                      setForm((f) => ({ ...f, label: e.target.value }))
                    }
                    placeholder={t("admin.timeslots.labelPlaceholder")}
                    className="input field-auto min-w-44"
                  />
                </label>
                <FieldError id="slot-create-label-error">
                  {createAttempted && createLabelInvalid
                    ? validationText("enterName")
                    : null}
                </FieldError>
              </div>
              <label className="space-y-1">
                <span className="label">{t("admin.timeslots.day")}</span>
                <select
                  value={form.dayOfWeek}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      dayOfWeek: Number(e.target.value),
                    }))
                  }
                  className="select field-auto min-w-32"
                >
                  {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                    <option key={d} value={d}>
                      {formatWeekday(d, locale)}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <label className="block space-y-1">
                  <span className="label">{t("admin.timeslots.start")}</span>
                  <input
                    type="time"
                    required
                    aria-invalid={
                      createAttempted && createStartInvalid ? true : undefined
                    }
                    aria-describedby={
                      createAttempted && createStartInvalid
                        ? "slot-create-start-error"
                        : undefined
                    }
                    value={form.startTime}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, startTime: e.target.value }))
                    }
                    className="input field-auto min-w-28"
                  />
                </label>
                <FieldError id="slot-create-start-error">
                  {createAttempted && createStartInvalid
                    ? validationText("requiredField")
                    : null}
                </FieldError>
              </div>
              <div>
                <label className="block space-y-1">
                  <span className="label">{t("admin.timeslots.end")}</span>
                  <input
                    type="text"
                    required
                    placeholder="HH:MM"
                    aria-invalid={
                      createAttempted && createEndInvalid ? true : undefined
                    }
                    aria-describedby={
                      createAttempted && createEndInvalid
                        ? "slot-create-time-help slot-create-end-error"
                        : "slot-create-time-help"
                    }
                    value={form.endTime}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, endTime: e.target.value }))
                    }
                    className="input field-auto min-w-28"
                  />
                </label>
                <FieldError id="slot-create-end-error">
                  {createAttempted && createEndInvalid
                    ? createRangeInvalid
                      ? validationText("invalidTimeRange")
                      : validationText("requiredField")
                    : null}
                </FieldError>
              </div>
              <button className="btn-primary mt-6" disabled={blocked}>
                {t("admin.timeslots.addSlot")}
              </button>
            </fieldset>
          </form>
          <p id="slot-create-time-help" className="muted text-sm">
            {t("admin.rooms.timeHelp")}
          </p>
        </ProfileDialog>
        );
      })()}
      {!readOnly && !proposalId && (create.error ?? update.error) && (
        <p className="text-sm text-red-600">
          {(create.error ?? update.error)?.message}
        </p>
      )}

      <div className="card overflow-hidden">
        <SummaryTable sortable label={t("admin.timeslots.title")}>
          <thead>
            <tr>
              <th>{t("admin.timeslots.colLabel")}</th>
              <th>{t("admin.timeslots.colDay")}</th>
              <th>{t("admin.timeslots.colTime")}</th>
              <th>{t("admin.timeslots.colActive")}</th>
              {!readOnly && (
                <th className="table-actions-heading">
                  {t("tablePatterns.actions")}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {(slots.data ?? []).map((s) => (
              <tr key={s.id}>
                <td className="font-medium text-slate-900">{s.label}</td>
                <td data-sort-value={s.dayOfWeek}>
                  {formatWeekday(s.dayOfWeek, locale)}
                </td>
                <td
                  data-sort-value={s.startMin * 1441 + s.endMin}
                  className="font-mono text-slate-700"
                >
                  {minToHm(s.startMin)}–{minToHm(s.endMin)}
                </td>
                <td>
                  {t(
                    s.active
                      ? "courseCatalogue.active"
                      : "courseCatalogue.inactive",
                  )}
                </td>
                {!readOnly && (
                  <TableActions>
                    {!readOnly && (
                      <>
                        <TableAction
                          aria-label={`${t("admin.timeslots.edit")}: ${s.label}`}
                          disabled={blocked}
                          onClick={() => {
                            update.reset();
                            setEditing({
                              id: s.id,
                              label: s.label,
                              dayOfWeek: s.dayOfWeek,
                              startTime: minToHm(s.startMin),
                              endTime: minToHm(s.endMin),
                              active: s.active,
                              preserveHistory: true,
                            });
                          }}
                        >
                          {t("admin.timeslots.edit")}
                        </TableAction>
                        <TableAction
                          variant="danger"
                          disabled={blocked || review.blocked(s.id)}
                          onClick={() => {
                            if (
                              admitted.current ||
                              blocked ||
                              readOnly ||
                              review.blocked(s.id)
                            )
                              return;
                            review.open({
                              key: s.id,
                              title: t("actionReview.slotTitle", {
                                name: s.label,
                              }),
                              description: t("actionReview.slotHelp"),
                              confirmLabel: t("admin.timeslots.delete"),
                              details: (
                                <p>
                                  {formatWeekday(s.dayOfWeek, locale)} ·{" "}
                                  {minToHm(s.startMin)}–{minToHm(s.endMin)}
                                </p>
                              ),
                              commit: () => del.mutateAsync({ id: s.id }),
                              refresh: () =>
                                settleRefreshes([
                                  () =>
                                    invalidateAndReport(utils.admin.timeSlots),
                                  () =>
                                    invalidateAndReport(utils.admin.pairings),
                                  () =>
                                    invalidateAndReport(utils.tutor.myPairings),
                                  () =>
                                    invalidateAndReport(utils.tutor.schedule),
                                  () => invalidateWorkloads(utils, true),
                                  () => invalidateAndReport(utils.student.me),
                                  () =>
                                    invalidateAndReport(
                                      utils.studentWorkflow.mine,
                                    ),
                                  () =>
                                    invalidateAndReport(
                                      utils.pairingGroups.mine,
                                    ),
                                  () =>
                                    invalidateAndReport(
                                      utils.notification.list,
                                    ),
                                  () =>
                                    invalidateAndReport(
                                      utils.notification.unreadCount,
                                    ),
                                ]),
                              approvalId: queuedApprovalId,
                            });
                          }}
                        >
                          {t("admin.timeslots.delete")}
                        </TableAction>
                      </>
                    )}
                  </TableActions>
                )}
              </tr>
            ))}
            {!slots.error && slots.data?.length === 0 && (
              <tr>
                <td colSpan={5} className="text-slate-500">
                  {t("admin.timeslots.empty")}
                </td>
              </tr>
            )}
          </tbody>
        </SummaryTable>
      </div>
      {/* One editor owns the entire draft; summary rows never become input grids. */}
      {!readOnly && editing && (() => {
        const editLabelInvalid = !editing.label.trim();
        const editStartInvalid = !CLOCK.test(editing.startTime);
        const editEndFormatInvalid =
          !CLOCK.test(editing.endTime) && editing.endTime !== "24:00";
        const editRangeInvalid =
          !editStartInvalid &&
          !editEndFormatInvalid &&
          hmToMin(editing.endTime) <= hmToMin(editing.startTime);
        const editEndInvalid = editEndFormatInvalid || editRangeInvalid;
        return (
        <Modal
          title={`${t("admin.timeslots.edit")}: ${editing.label}`}
          wide
          busy={update.isPending}
          onClose={() => {
            update.reset();
            resetEditValidation();
            setEditing(null);
          }}
          footer={
            <>
              <Button
                data-dialog-autofocus
                disabled={update.isPending}
                onClick={() => {
                  update.reset();
                  resetEditValidation();
                  setEditing(null);
                }}
              >
                {t("admin.timeslots.cancel")}
              </Button>
              <Button
                variant="primary"
                disabled={blocked}
                onClick={() => {
                  if (readOnly || blocked || admitted.current) return;
                  if (!editingIsValid) {
                    markEditAttempted();
                    return;
                  }

                  admitted.current = true;
                  resetEditValidation();
                  update.mutate({
                    id: editing.id,
                    label: editing.label.trim(),
                    dayOfWeek: editing.dayOfWeek,
                    startMin: hmToMin(editing.startTime),
                    endMin: hmToMin(editing.endTime),
                    active: editing.active,
                    preserveHistory: editing.preserveHistory,
                  });
                }}
              >
                {t(
                  update.isPending
                    ? "admin.timeslots.saving"
                    : "admin.timeslots.save",
                )}
              </Button>
            </>
          }
        >
          {readFeedback}
          {syncFeedback}
          <p className="muted mb-4">{t("admin.timeslots.propagationNote")}</p>
          <fieldset
            ref={editFieldsetRef}
            disabled={blocked}
            className="grid min-w-0 gap-4 sm:grid-cols-2"
          >
            <div>
              <label className="block">
                <span className="label">{t("admin.timeslots.label")}</span>
                <input
                  className="input"
                  required
                  aria-invalid={
                    editAttempted && editLabelInvalid ? true : undefined
                  }
                  aria-describedby={
                    editAttempted && editLabelInvalid
                      ? "slot-edit-label-error"
                      : undefined
                  }
                  value={editing.label}
                  onChange={(event) =>
                    setEditing({ ...editing, label: event.target.value })
                  }
                />
              </label>
              <FieldError id="slot-edit-label-error">
                {editAttempted && editLabelInvalid
                  ? validationText("enterName")
                  : null}
              </FieldError>
            </div>
            <label>
              <span className="label">{t("admin.timeslots.day")}</span>
              <select
                className="select"
                value={editing.dayOfWeek}
                onChange={(event) =>
                  setEditing({
                    ...editing,
                    dayOfWeek: Number(event.target.value),
                  })
                }
              >
                {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                  <option key={day} value={day}>
                    {formatWeekday(day, locale)}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <label className="block">
                <span className="label">{t("admin.timeslots.start")}</span>
                <input
                  className="input"
                  type="time"
                  required
                  aria-invalid={
                    editAttempted && editStartInvalid ? true : undefined
                  }
                  aria-describedby={
                    editAttempted && editStartInvalid
                      ? "slot-edit-start-error"
                      : undefined
                  }
                  value={editing.startTime}
                  onChange={(event) =>
                    setEditing({ ...editing, startTime: event.target.value })
                  }
                />
              </label>
              <FieldError id="slot-edit-start-error">
                {editAttempted && editStartInvalid
                  ? validationText("requiredField")
                  : null}
              </FieldError>
            </div>
            <div>
              <label className="block">
                <span className="label">{t("admin.timeslots.end")}</span>
                <input
                  className="input"
                  type="text"
                  required
                  placeholder="HH:MM"
                  aria-invalid={
                    editAttempted && editEndInvalid ? true : undefined
                  }
                  aria-describedby={
                    editAttempted && editEndInvalid
                      ? "slot-edit-time-help slot-edit-end-error"
                      : "slot-edit-time-help"
                  }
                  value={editing.endTime}
                  onChange={(event) =>
                    setEditing({ ...editing, endTime: event.target.value })
                  }
                />
              </label>
              <FieldError id="slot-edit-end-error">
                {editAttempted && editEndInvalid
                  ? editRangeInvalid
                    ? validationText("invalidTimeRange")
                    : validationText("requiredField")
                  : null}
              </FieldError>
            </div>
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={editing.active}
                onChange={(event) =>
                  setEditing({ ...editing, active: event.target.checked })
                }
              />
              {t("admin.timeslots.colActive")}
            </label>
            <div className="space-y-1 sm:col-span-2">
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  aria-describedby="slot-edit-scope-help"
                  checked={editing.preserveHistory}
                  onChange={(event) =>
                    setEditing({
                      ...editing,
                      preserveHistory: event.target.checked,
                    })
                  }
                />
                {t("admin.timeslots.preserveHistory")}
              </label>
              <p id="slot-edit-scope-help" className="muted text-sm">
                {t(
                  editing.preserveHistory
                    ? "admin.timeslots.preserveHistoryHelp"
                    : "admin.timeslots.correctHistoryHelp",
                )}
              </p>
            </div>
          </fieldset>
          <p id="slot-edit-time-help" className="muted mt-2 text-sm">
            {t("admin.rooms.timeHelp")}
          </p>
          {proposalId && (
            <InlineNotice tone="warning" announcement="status">
              {t("approvals.queuedBody")}{" "}
              <Link
                className="link"
                href={`/admin/approvals?request=${encodeURIComponent(proposalId)}`}
              >
                {t("approvals.viewRequest")}
              </Link>
            </InlineNotice>
          )}
          {update.error && !proposalId && (
            <p role="alert" className="mt-3 text-sm text-red-700">
              {update.error.message}
            </p>
          )}
        </Modal>
        );
      })()}
    </div>
  );
}
