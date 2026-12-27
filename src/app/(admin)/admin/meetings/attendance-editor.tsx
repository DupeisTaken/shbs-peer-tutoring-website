"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useMeetingPeriodBusy } from "~/app/_components/meeting-period-sections";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { FormActions, InlineNotice } from "~/app/_components/ui/patterns";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { localizeClientError } from "~/lib/account-error-message";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatClientError } from "~/lib/client-error-message";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { getMeetingAutoExemption } from "~/lib/meeting-quarter";
import { api } from "~/trpc/react";
import { invalidateMeetingAttendance } from "./meeting-cache";
import type { MeetingStatus, TutorOption } from "./meeting-types";

/** The statuses an admin picks directly. EXEMPT (X) is auto-applied to inactive tutors
 *  and tutors who did not yet have an account when the meeting occurred;
 *  EXCUSED_ABSENT comes only from a tutor's self-excuse and shows as a read-only badge. */
const ATTENDANCE_OPTIONS = [
  { value: "PRESENT", labelKey: "admin.meetings.status.present" },
  {
    value: "UNEXCUSED_ABSENT",
    labelKey: "admin.meetings.status.unexcusedAbsent",
  },
] as const;

export function AttendanceEditor({
  meetingId,
  meetingDate,
  readOnly,
  tutors,
  current,
  onBusyChange,
}: {
  meetingId: string;
  meetingDate: Date;
  readOnly: boolean;
  tutors: TutorOption[];
  current: Record<string, string>;
  onBusyChange: (id: string, pending: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const interventions = useTranslations("admin.interventions");
  const utils = api.useUtils();
  const overrideReview = useActionReview();
  // Store only unsaved local edits so incoming server updates (especially
  // live self-excused EXCUSED_ABSENT rows) reconcile without clobbering
  // unrelated dirty selections.
  const [edits, setEdits] = useState<
    Record<string, { status: MeetingStatus; base: string | undefined }>
  >({});
  const reconciledEdits = useMemo(() => {
    const next: Record<string, MeetingStatus> = {};
    for (const [id, entry] of Object.entries(edits)) {
      if (
        current[id] === "EXCUSED_ABSENT" ||
        current[id] !== entry.base ||
        current[id] === entry.status
      ) {
        continue;
      }
      next[id] = entry.status;
    }
    return next;
  }, [edits, current]);
  const effectiveStatus = (id: string): MeetingStatus | undefined =>
    current[id] === "EXCUSED_ABSENT"
      ? "EXCUSED_ABSENT"
      : (reconciledEdits[id] ?? (current[id] as MeetingStatus | undefined));
  const correctsRecordedAttendance = Object.entries(current).some(
    ([id, status]) => {
      if (status === "EXCUSED_ABSENT") return false;
      const next = effectiveStatus(id);
      return !!next && next !== status;
    },
  );
  const admitted = useRef(false);
  const refreshInFlight = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const refreshAttendance = () => invalidateMeetingAttendance(utils);
  const refreshSaved = async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await refreshAttendance();
      setEdits({});
      setRefreshFailed(false);
      admitted.current = false;
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
      refreshInFlight.current = false;
    }
  };
  const save = api.admin.recordMeetingAttendance.useMutation({
    onSuccess: refreshSaved,
    onError: () => {
      admitted.current = false;
    },
  });
  const saveCorrection = api.admin.recordMeetingAttendance.useMutation();
  const pending = save.isPending || refreshing || overrideReview.busy;
  useMeetingPeriodBusy(pending);
  useEffect(() => {
    onBusyChange(meetingId, pending);
    return () => onBusyChange(meetingId, false);
  }, [meetingId, pending, onBusyChange]);

  const now = new Date();
  const autoExemptNoAccountIds = new Set<string>();
  for (const tu of tutors) {
    if (current[tu.id]) continue;
    if (
      getMeetingAutoExemption(tu, meetingDate, now) === "no_account_at_meeting"
    ) {
      autoExemptNoAccountIds.add(tu.id);
    }
  }

  const editableUnmarkedIds = tutors
    .filter(
      (tu) =>
        tu.active &&
        !autoExemptNoAccountIds.has(tu.id) &&
        current[tu.id] !== "EXCUSED_ABSENT" &&
        !effectiveStatus(tu.id),
    )
    .map((tu) => tu.id);

  const statusBadgeForRecorded = (status: string) => {
    if (status === "PRESENT")
      return { cls: "badge-green", label: t("admin.meetings.status.present") };
    if (status === "EXCUSED_ABSENT")
      return {
        cls: "badge-amber",
        label: t("admin.meetings.status.excusedAbsent"),
      };
    if (status === "UNEXCUSED_ABSENT")
      return {
        cls: "badge-red",
        label: t("admin.meetings.status.unexcusedAbsent"),
      };
    return { cls: "badge-slate", label: t("admin.meetings.exempt") };
  };

  return (
    <div className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5 sm:p-4">
      {!readOnly && overrideReview.dialog}
      {!readOnly && editableUnmarkedIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={pending || refreshFailed}
            onClick={() => {
              setEdits((previous) => {
                const next = { ...previous };
                for (const id of editableUnmarkedIds) {
                  if (current[id] === "EXCUSED_ABSENT") continue;
                  next[id] = { status: "PRESENT", base: current[id] };
                }
                return next;
              });
              save.reset();
            }}
          >
            {t("admin.meetings.markAllPresent")}
          </Button>
        </div>
      )}

      {/* Narrow rows put choices beneath names; grid items and long labels can shrink
          without clipping. Desktop keeps the compact name/choices arrangement. */}
      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80 bg-white">
        {tutors.map((tu) => {
          // Inactive tutors are read-only; recorded evidence stays visible, unrecorded shows Exempt (X).
          if (!tu.active) {
            const recorded = current[tu.id];
            const badge = recorded
              ? statusBadgeForRecorded(recorded)
              : { cls: "badge-slate", label: t("admin.meetings.exempt") };
            return (
              <div
                key={tu.id}
                className="flex min-h-11 min-w-0 flex-col items-start justify-between gap-2 px-3 py-2 text-sm text-slate-600 sm:flex-row sm:items-center lg:min-h-8"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <ParticipantName
                    name={tu.englishName}
                    username={tu.username}
                  />
                </span>
                <div className="flex min-h-11 flex-wrap items-center gap-2 lg:min-h-8">
                  <span className="text-xs text-slate-600">
                    {t("admin.meetings.exemptInactive")}
                  </span>
                  <span className={badge.cls}>{badge.label}</span>
                </div>
              </div>
            );
          }

          // Active tutors who did not yet have an account when this meeting happened
          // are automatically marked Exempt (X) as read-only unless attendance was already recorded.
          if (autoExemptNoAccountIds.has(tu.id)) {
            return (
              <div
                key={tu.id}
                className="flex min-h-11 min-w-0 flex-col items-start justify-between gap-2 px-3 py-2 text-sm text-slate-600 sm:flex-row sm:items-center lg:min-h-8"
              >
                <span className="min-w-0 [overflow-wrap:anywhere] text-slate-700">
                  <ParticipantName
                    name={tu.englishName}
                    username={tu.username}
                  />
                </span>
                <div className="flex min-h-11 flex-wrap items-center gap-2 lg:min-h-8">
                  <span className="text-xs text-slate-600">
                    {t("admin.meetings.exemptNoAccount")}
                  </span>
                  <span className="badge-slate">
                    {t("admin.meetings.exempt")}
                  </span>
                </div>
              </div>
            );
          }

          const value = effectiveStatus(tu.id);
          // A self-excused tutor (EXCUSED_ABSENT) is shown as a read-only badge, not editable here.
          if (current[tu.id] === "EXCUSED_ABSENT") {
            return (
              <div
                key={tu.id}
                className="flex min-h-11 min-w-0 flex-col items-start justify-between gap-2 px-3 py-2 text-sm sm:flex-row sm:items-center lg:min-h-8"
              >
                <span className="min-w-0 [overflow-wrap:anywhere] text-slate-700">
                  <ParticipantName
                    name={tu.englishName}
                    username={tu.username}
                  />
                </span>
                <div className="flex min-h-11 items-center lg:min-h-8">
                  <span className="badge-amber">
                    {t("admin.meetings.status.excusedAbsent")}
                  </span>
                </div>
              </div>
            );
          }

          return (
            <div
              key={tu.id}
              className="flex min-h-11 min-w-0 flex-col items-start justify-between gap-2 px-3 py-2 text-sm sm:flex-row sm:items-center lg:min-h-8"
            >
              <span className="min-w-0 font-medium [overflow-wrap:anywhere] text-slate-800">
                <ParticipantName name={tu.englishName} username={tu.username} />
              </span>
              <div
                role="group"
                aria-label={t("uiPatterns.attendanceFor", {
                  name: participantNameLabel(
                    tu.englishName,
                    tu.username,
                    t("participantNames.unnamed"),
                  ),
                })}
                className="flex min-h-11 max-w-full flex-wrap items-center gap-1 sm:justify-end lg:min-h-8"
              >
                {ATTENDANCE_OPTIONS.map((opt) => (
                  <ChoiceButton
                    key={opt.value}
                    selected={value === opt.value}
                    className="max-w-full [overflow-wrap:anywhere]"
                    disabled={readOnly || pending || refreshFailed}
                    onClick={() => {
                      if (current[tu.id] === "EXCUSED_ABSENT") return;
                      setEdits((previous) => {
                        if (current[tu.id] === opt.value) {
                          const rest = { ...previous };
                          delete rest[tu.id];
                          return rest;
                        }
                        return {
                          ...previous,
                          [tu.id]: { status: opt.value, base: current[tu.id] },
                        };
                      });
                      save.reset();
                    }}
                  >
                    {t(opt.labelKey)}
                  </ChoiceButton>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {correctsRecordedAttendance && (
        <>
          <InlineNotice tone="warning">
            {interventions("staffMeetingOverrideWarning")}
          </InlineNotice>
          <p className="muted text-sm">{t("approvals.reversalHelp")}</p>
        </>
      )}
      {!readOnly && (
        <FormActions>
          <Button
            type="button"
            variant={correctsRecordedAttendance ? "danger" : "primary"}
            onClick={() => {
              if (admitted.current || pending || refreshFailed || readOnly)
                return;
              const entries: { tutorId: string; status: MeetingStatus }[] = [];
              for (const tu of tutors) {
                if (!tu.active) continue;
                if (current[tu.id] === "EXCUSED_ABSENT") continue;
                if (autoExemptNoAccountIds.has(tu.id)) {
                  // Persist the automatic exemption so tutor history and reports reflect it.
                  entries.push({ tutorId: tu.id, status: "EXEMPT" });
                  continue;
                }
                const status = effectiveStatus(tu.id);
                if (status && status !== "EXCUSED_ABSENT") {
                  entries.push({ tutorId: tu.id, status });
                }
              }
              if (correctsRecordedAttendance) {
                const reviewKey = `meeting-override:${meetingId}`;
                if (overrideReview.blocked(reviewKey)) return;
                overrideReview.open({
                  key: reviewKey,
                  title: interventions("confirmMeetingOverrideTitle"),
                  description: interventions("confirmMeetingOverride"),
                  confirmLabel: t("admin.meetings.correctAttendance"),
                  confirmVariant: "danger",
                  tone: "warning",
                  confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                  reason: {
                    label: t("actionReview.reasonLabel"),
                    placeholder: t("actionReview.reasonPlaceholder"),
                    required: true,
                  },
                  commit: (reason) =>
                    saveCorrection.mutateAsync({ meetingId, entries, reason }),
                  refresh: async () => {
                    await refreshAttendance();
                    setEdits({});
                  },
                  approvalId: queuedApprovalId,
                  repeatAfterRefresh: true,
                });
                return;
              }
              admitted.current = true;
              save.mutate({ meetingId, entries });
            }}
            disabled={
              pending ||
              refreshFailed ||
              (correctsRecordedAttendance &&
                overrideReview.blocked(`meeting-override:${meetingId}`))
            }
          >
            {save.isPending
              ? t("admin.meetings.saving")
              : t(
                  correctsRecordedAttendance
                    ? "admin.meetings.correctAttendance"
                    : "admin.meetings.saveAttendance",
                )}
          </Button>
          <Button
            disabled={pending || refreshFailed}
            onClick={() => {
              setEdits({});
              save.reset();
            }}
          >
            {t("uiPatterns.cancel")}
          </Button>
        </FormActions>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={refreshing} onClick={() => void refreshSaved()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        >
          {t("admin.meetings.refreshFailed")}
        </InlineNotice>
      )}
      {save.isSuccess && (
        <StatusToast tone="success" announcement="status">
          {t("admin.meetings.saved")}
        </StatusToast>
      )}
      {save.error?.data?.approvalId && (
        <StatusToast tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </StatusToast>
      )}
      {save.error && !save.error.data?.approvalId && (
        <StatusToast tone="error" announcement="alert">
          {localizeClientError(
            save.error,
            locale,
            formatClientError(save.error, (key) => t(key)),
          )}
        </StatusToast>
      )}
    </div>
  );
}
