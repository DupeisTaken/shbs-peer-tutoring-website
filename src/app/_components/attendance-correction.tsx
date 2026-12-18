"use client";
import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { localizeAccountError } from "~/lib/account-error-message";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { isNoActualSession } from "~/lib/attendance-submission";
import { api, type RouterInputs, type RouterOutputs } from "~/trpc/react";
import { FieldRequirement } from "./field-requirement";
import { useDialogPending } from "./ui/modal";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import ratingStyles from "./attendance-ratings.module.css";

const LIKERT_VALUES = [1, 2, 3, 4, 5] as const;

const ratings = [
  "ratingPreparedness",
  "ratingUnderstanding",
  "ratingParticipation",
  "ratingBehavior",
  "ratingProgress",
] as const;
const clock = (minutes: number) => {
  const normalized = minutes % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
};
const minutes = (value: string) => {
  const parts = value.split(":").map(Number);
  if (
    parts.length !== 2 ||
    !Number.isFinite(parts[0]) ||
    !Number.isFinite(parts[1])
  )
    return 0;
  return parts[0]! * 60 + parts[1]!;
};

/** A merged block is corrected as one unit. Server derives totals and reconciles consequences. */
export function AttendanceCorrection({ id }: { id: string }) {
  const locale = useLocale();
  const t = useTranslations("corrections");
  const [open, setOpen] = useState(true);
  const [closeRequested, setCloseRequested] = useState(false);
  const [reloading, setReloading] = useState(false);
  const reloadPending = useRef(false);
  const submitting = useRef(false);
  const utils = api.useUtils();
  const records = api.corrections.attendance.useQuery(
    { id },
    { enabled: open },
  );
  const rooms = api.admin.rooms.useQuery(undefined, { enabled: open });
  // The draft fields and expected version belong to this one editing session.
  // Background refreshes cannot replace either; reopening/reload is deliberate.
  const [snapshot, setSnapshot] = useState<typeof records.data>();
  const [draftRevision, setDraftRevision] = useState(0);
  if (open && !snapshot && records.data && rooms.data)
    setSnapshot(records.data);
  const save = api.corrections.correctAttendance.useMutation({
    onSettled: () => {
      submitting.current = false;
    },
    onSuccess: async () => {
      await Promise.all([
        utils.admin.sessions.invalidate(),
        utils.corrections.attendance.invalidate(),
        utils.admin.auditLog.invalidate(),
        utils.admin.auditLogPage.invalidate(),
      ]);
      setCloseRequested(true);
    },
  });
  const busy = useDialogPending(save.isPending);
  // A successful write can request collapse before mutation callbacks have settled.
  const expanded = open && (!closeRequested || busy);
  const primary = snapshot?.find(
    (s) => !s.mergeGroupId || s.mergeGroupId === s.id,
  );
  const students = [
    ...new Map(
      snapshot?.flatMap((s) => s.tutees).map((s) => [s.tuteeId, s]),
    ).values(),
  ];
  return (
    <details
      open={expanded}
      onToggle={(e) => {
        if (busy) {
          e.currentTarget.open = expanded;
          return;
        }
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setSnapshot(undefined);
      }}
      className="text-left"
    >
      <summary
        className="cursor-pointer text-sm font-medium text-slate-700 hover:text-slate-900"
        aria-disabled={busy}
        onClick={(event) => {
          if (busy) event.preventDefault();
          else if (!expanded) setCloseRequested(false);
        }}
      >
        {t("editAttendance")}
      </summary>
      {expanded && primary && rooms.data && (
        <AttendanceCorrectionForm
          key={draftRevision}
          primary={primary}
          students={students}
          rooms={rooms.data}
          roomsLoading={rooms.isLoading}
          busy={busy}
          reloading={reloading}
          closeRequested={closeRequested}
          saveError={save.error}
          onSubmit={(payload) => {
            if (
              busy ||
              submitting.current ||
              reloadPending.current ||
              closeRequested
            )
              return;
            submitting.current = true;
            save.mutate(payload);
          }}
          onReload={async () => {
            if (busy || submitting.current || reloadPending.current) return;
            // Freeze this draft while its explicit read can replace it; never register GET as a write.
            reloadPending.current = true;
            setReloading(true);
            try {
              const result = await records.refetch();
              if (result.isSuccess && result.data) {
                setSnapshot(result.data);
                setDraftRevision((revision) => revision + 1);
                save.reset();
              }
            } finally {
              reloadPending.current = false;
              setReloading(false);
            }
          }}
        />
      )}
      {expanded && records.error && (
        <p role="alert" className="mt-2 text-sm text-red-600">
          {localizeAccountError(records.error.message, locale)}
        </p>
      )}
    </details>
  );
}

type AttendanceSnapshot = RouterOutputs["corrections"]["attendance"][number];
type AttendanceRoom = RouterOutputs["admin"]["rooms"][number];
type AttendanceMutationInput = RouterInputs["corrections"]["correctAttendance"];
type AttendanceMutationError = ReturnType<
  typeof api.corrections.correctAttendance.useMutation
>["error"];

function AttendanceCorrectionForm({
  primary,
  students,
  rooms,
  roomsLoading,
  busy,
  reloading,
  closeRequested,
  saveError,
  onSubmit,
  onReload,
}: {
  primary: AttendanceSnapshot;
  students: AttendanceSnapshot["tutees"];
  rooms: AttendanceRoom[];
  roomsLoading: boolean;
  busy: boolean;
  reloading: boolean;
  closeRequested: boolean;
  saveError: AttendanceMutationError;
  onSubmit: (payload: AttendanceMutationInput) => void;
  onReload: () => Promise<void>;
}) {
  const locale = useLocale();
  const t = useTranslations("corrections");
  const attendanceText = useTranslations("tutor.attendance");
  const common = useTranslations();
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  const [tutorStatus, setTutorStatus] = useState(primary.tutorStatus);
  const [tutorAbsentReason, setTutorAbsentReason] = useState(
    primary.tutorAbsentReason ?? "",
  );
  const [tuteeStatuses, setTuteeStatuses] = useState<
    Record<string, AttendanceSnapshot["tutees"][number]["status"]>
  >(() =>
    Object.fromEntries(
      students.map((student) => [student.tuteeId, student.status]),
    ),
  );
  const [tuteeReasons, setTuteeReasons] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      students.map((student) => [student.tuteeId, student.absenceReason ?? ""]),
    ),
  );
  const [online, setOnline] = useState(primary.online);
  const [actualRoomId, setActualRoomId] = useState(primary.actualRoomId ?? "");
  const [ratingValues, setRatingValues] = useState<
    Record<(typeof ratings)[number], string>
  >(() => ({
    ratingPreparedness:
      primary.ratingPreparedness == null
        ? ""
        : String(primary.ratingPreparedness),
    ratingParticipation:
      primary.ratingParticipation == null
        ? ""
        : String(primary.ratingParticipation),
    ratingUnderstanding:
      primary.ratingUnderstanding == null
        ? ""
        : String(primary.ratingUnderstanding),
    ratingBehavior:
      primary.ratingBehavior == null ? "" : String(primary.ratingBehavior),
    ratingProgress:
      primary.ratingProgress == null ? "" : String(primary.ratingProgress),
  }));
  const plannedWindow = [
    primary.planningCohort,
    primary.timeSlot,
    primary.pairing,
  ].find((window) => window != null && window.endMin > window.startMin);
  const fallbackStartMin =
    primary.startMin === 0 && primary.endMin === 0 && plannedWindow
      ? plannedWindow.startMin
      : primary.startMin;
  const fallbackEndMin =
    primary.startMin === 0 && primary.endMin === 0 && plannedWindow
      ? plannedWindow.endMin
      : primary.endMin;
  const [startTime, setStartTime] = useState(() => clock(fallbackStartMin));
  const [endTime, setEndTime] = useState(() => clock(fallbackEndMin));

  const tutorAbsent = tutorStatus === "TUTOR_ABSENT";
  const anyTuteePresent =
    !tutorAbsent &&
    students.some(
      (student) => (tuteeStatuses[student.tuteeId] ?? student.status) === "PRESENT",
    );
  const noActualSession = isNoActualSession({
    tutorStatus,
    tuteeStatuses: students.map(
      (student) => tuteeStatuses[student.tuteeId] ?? student.status,
    ),
  });

  return (
    <form
      className="warning-surface mt-3 rounded-lg border bg-white p-4 sm:p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy || reloading || closeRequested || !delay.ready()) return;
        const data = new FormData(e.currentTarget);
        const value = (key: string) =>
          typeof data.get(key) === "string" ? (data.get(key) as string) : "";
        const submittedStartMin = noActualSession ? 0 : minutes(startTime);
        const submittedEndMin = noActualSession
          ? 0
          : endTime === "00:00" &&
              (submittedStartMin > 0 ||
                (primary.startMin === 0 && primary.endMin === 1440))
            ? 1440
            : minutes(endTime);
        const parseRating = (key: (typeof ratings)[number]) =>
          noActualSession || !ratingValues[key]
            ? null
            : Number(ratingValues[key]);
        onSubmit({
          id: primary.id,
          expectedUpdatedAt: primary.updatedAt,
          reason: value("reason"),
          date:
            value("date") === primary.date.toISOString().slice(0, 10)
              ? primary.date
              : new Date(value("date")),
          startMin: submittedStartMin,
          endMin: submittedEndMin,
          tutorStatus,
          tutorAbsentReason: tutorAbsent ? tutorAbsentReason.trim() || null : null,
          comments: value("comments") || null,
          online: noActualSession ? false : online,
          actualRoomId: noActualSession || online ? null : actualRoomId || null,
          ratingPreparedness: parseRating("ratingPreparedness"),
          ratingParticipation: parseRating("ratingParticipation"),
          ratingUnderstanding: parseRating("ratingUnderstanding"),
          ratingBehavior: parseRating("ratingBehavior"),
          ratingProgress: parseRating("ratingProgress"),
          tutees: students.map((s) => {
            const st = tuteeStatuses[s.tuteeId] ?? s.status;
            return {
              tuteeId: s.tuteeId,
              status: tutorAbsent ? "PRESENT" : st,
              absenceReason:
                !tutorAbsent && st === "EXCUSED_ABSENT"
                  ? (tuteeReasons[s.tuteeId] ?? "").trim() || null
                  : null,
            };
          }),
        });
      }}
    >
      <fieldset disabled={busy || reloading} className="min-w-0 space-y-5">
        <p className="muted text-sm">{t("attendanceHelp")}</p>

        {/* Session date, tutor status & per-tutee attendance */}
        <div className="space-y-4 border-t border-slate-200 pt-4">
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="label">{t("date")}</span>
                <input
                  className="input"
                  name="date"
                  type="date"
                  required
                  defaultValue={primary.date.toISOString().slice(0, 10)}
                />
              </label>
              <label className="block space-y-1">
                <span className="label">{t("tutorStatus")}</span>
                <select
                  className="select"
                  name="status"
                  value={tutorStatus}
                  onChange={(e) =>
                    setTutorStatus(e.target.value as typeof primary.tutorStatus)
                  }
                >
                  {["PRESENT", "RESCHEDULED", "EXTRA", "TUTOR_ABSENT"].map(
                    (s) => (
                      <option key={s} value={s}>
                        {attendanceText(`tutorStatusOpt.${s}`)}
                      </option>
                    ),
                  )}
                </select>
              </label>
            </div>
            {tutorAbsent && (
              <div className="space-y-1">
                <div className="flex items-baseline gap-1">
                  <label
                    htmlFor={`correction-tutor-absence-${primary.id}`}
                    className="label mb-0"
                  >
                    {t("absence")}
                  </label>
                  <FieldRequirement state="required" />
                </div>
                <input
                  id={`correction-tutor-absence-${primary.id}`}
                  className="input"
                  name="absence"
                  required
                  value={tutorAbsentReason}
                  onChange={(e) => setTutorAbsentReason(e.target.value)}
                />
              </div>
            )}
          </div>

          {/* Per-tutee attendance: compact rows with native selects + inline excused reason */}
          {!tutorAbsent && students.length > 0 && (
            <fieldset className="min-w-0 space-y-2">
              <legend className="label">
                {attendanceText("tuteeAttendance")}
              </legend>
              <div className="space-y-2.5">
                {students.map((s) => {
                  const status = tuteeStatuses[s.tuteeId] ?? s.status;
                  return (
                    <div
                      key={s.tuteeId}
                      className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-2.5"
                    >
                      <div className="flex max-w-full flex-wrap items-center gap-2.5 sm:shrink-0">
                        <span className="min-w-0 text-sm font-medium wrap-anywhere text-slate-800 sm:w-32">
                          {s.tutee.englishName}
                        </span>
                        <select
                          aria-label={`${s.tutee.englishName} ${t("studentStatus")}`}
                          className="select sm:field-auto min-w-0 sm:min-w-40"
                          name={`status-${s.tuteeId}`}
                          value={status}
                          onChange={(e) =>
                            setTuteeStatuses((current) => ({
                              ...current,
                              [s.tuteeId]: e.target.value as typeof s.status,
                            }))
                          }
                        >
                          {["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"].map(
                            (opt) => (
                              <option key={opt} value={opt}>
                                {attendanceText(`tuteeStatusOpt.${opt}`)}
                              </option>
                            ),
                          )}
                        </select>
                      </div>
                      {status === "EXCUSED_ABSENT" && (
                        <div className="flex min-w-0 flex-col gap-1 sm:min-w-52 sm:flex-1 sm:flex-row sm:items-center sm:gap-2">
                          <div className="relative flex shrink-0 items-baseline gap-1 sm:whitespace-nowrap">
                            <label
                              htmlFor={`correction-tutee-absence-${primary.id}-${s.tuteeId}`}
                              className="label mb-0 text-xs text-slate-600"
                            >
                              <span className="sr-only">
                                {s.tutee.englishName}{" "}
                              </span>
                              {t("absence")}
                            </label>
                            <span className="sm:sr-only">
                              <FieldRequirement state="required" />
                            </span>
                          </div>
                          <input
                            id={`correction-tutee-absence-${primary.id}-${s.tuteeId}`}
                            className="input min-w-0 flex-1"
                            name={`absence-${s.tuteeId}`}
                            required
                            value={tuteeReasons[s.tuteeId] ?? ""}
                            onChange={(e) =>
                              setTuteeReasons((current) => ({
                                ...current,
                                [s.tuteeId]: e.target.value,
                              }))
                            }
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </fieldset>
          )}
        </div>

        {/* Actual time & room (auto-hidden when no actual session occurred) */}
        {!noActualSession && (
          <div className="space-y-4 border-t border-slate-200 pt-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="label">{t("start")}</span>
                <input
                  className="input"
                  type="time"
                  name="start"
                  required
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                />
              </label>
              <label className="block space-y-1">
                <span className="label">{t("end")}</span>
                <input
                  className="input"
                  type="time"
                  name="end"
                  required
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                />
              </label>
            </div>
            <div className="space-y-1">
              <label className="label" htmlFor={`correction-room-${primary.id}`}>
                {t("room")}
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <select
                  id={`correction-room-${primary.id}`}
                  className="select field-auto min-w-48"
                  name="room"
                  disabled={online}
                  value={actualRoomId}
                  onChange={(e) => setActualRoomId(e.target.value)}
                >
                  <option value="">{t("none")}</option>
                  {rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
                <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700 lg:min-h-10">
                  <input
                    type="checkbox"
                    name="online"
                    checked={online}
                    onChange={(e) => setOnline(e.target.checked)}
                    className="accent-accent-600"
                  />
                  <span>{t("online")}</span>
                </label>
              </div>
            </div>
          </div>
        )}

        {/* Ratings: Willingness-to-Tutor quiet rows + recessed choice trays (without circles) */}
        {!noActualSession && (
          <div className="border-t border-slate-200 pt-4">
            <fieldset className="min-w-0">
              <legend className={ratingStyles.header}>
                <span className={ratingStyles.headerRow}>
                  <span className={ratingStyles.headerTitle}>
                    <span>{attendanceText("ratings")}</span>{" "}
                    <FieldRequirement
                      state={anyTuteePresent ? "required" : "optional"}
                    />
                  </span>
                  <span className={ratingStyles.scaleLegend}>
                    {LIKERT_VALUES.map((value) => (
                      <span key={value} className={ratingStyles.scaleItem}>
                        {value} · {attendanceText(`likert.${value}`)}
                      </span>
                    ))}
                  </span>
                </span>
              </legend>
              <div className={ratingStyles.list}>
                {ratings.map((key) => {
                  const labelId = `correction-rating-${primary.id}-${key}-label`;
                  const question = attendanceText(`rating.${key}`);
                  return (
                    <div
                      key={key}
                      role="radiogroup"
                      aria-labelledby={labelId}
                      className={ratingStyles.row}
                    >
                      <p id={labelId} className={ratingStyles.rowLabel}>
                        {question}
                      </p>
                      <div className={ratingStyles.choices}>
                        {LIKERT_VALUES.map((value) => (
                          <label
                            key={value}
                            title={attendanceText(`likert.${value}`)}
                            className={ratingStyles.choice}
                          >
                            <input
                              type="radio"
                              name={`${primary.id}-${key}`}
                              value={value}
                              required={anyTuteePresent}
                              checked={ratingValues[key] === String(value)}
                              aria-label={`${question}: ${value} · ${attendanceText(`likert.${value}`)}`}
                              onChange={() =>
                                setRatingValues((current) => ({
                                  ...current,
                                  [key]: String(value),
                                }))
                              }
                              className="sr-only"
                            />
                            {value}
                          </label>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>
          </div>
        )}

        {/* Comments & correction reason */}
        <div className="space-y-4 border-t border-slate-200 pt-4">
          <label className="block space-y-1">
            <span className="label">{t("comments")}</span>
            <textarea
              className="textarea"
              rows={2}
              name="comments"
              defaultValue={primary.comments ?? ""}
            />
          </label>
          <div className="space-y-1">
            <div className="flex items-baseline gap-1">
              <label
                htmlFor={`correction-reason-${primary.id}`}
                className="label mb-0"
              >
                {t("reason")}
              </label>
              <FieldRequirement state="required" />
            </div>
            <textarea
              id={`correction-reason-${primary.id}`}
              className="textarea"
              rows={2}
              name="reason"
              required
            />
          </div>
        </div>

        {/* Action bar */}
        <div className="space-y-3 border-t border-slate-200 pt-4">
          <p className="muted text-xs">{common("approvals.reversalHelp")}</p>
          <ReviewCountdown
            id={delay.descriptionId}
            remaining={delay.remaining}
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              className="btn-danger"
              disabled={busy || roomsLoading || delay.remaining > 0}
              aria-describedby={
                delay.remaining > 0 ? delay.descriptionId : undefined
              }
            >
              <ReviewDelayLabel remaining={delay.remaining}>
                {t("save")}
              </ReviewDelayLabel>
            </button>
            {saveError?.data?.code === "CONFLICT" &&
              !saveError.data.approvalId && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void onReload()}
                >
                  {common("academics.reload")}
                </button>
              )}
          </div>
          {saveError &&
            (saveError.data?.approvalId ? (
              <p role="status" className="text-sm text-amber-800">
                {common("approvals.queuedBody")}
              </p>
            ) : (
              <p role="alert" className="text-sm text-red-600">
                {localizeAccountError(saveError.message, locale)}
              </p>
            ))}
        </div>
      </fieldset>
    </form>
  );
}
