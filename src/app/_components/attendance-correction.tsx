"use client";
import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { isNoActualSession } from "~/lib/attendance-submission";
import { api, type RouterInputs, type RouterOutputs } from "~/trpc/react";
import { FieldRequirement } from "./field-requirement";
import { FieldError, useFormValidation } from "./ui/form-validation";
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
const parseTimeMinutes = (value: string): number | null => {
  const match = /^(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
};

/** A merged block is corrected as one unit. Server derives totals and reconciles consequences. */
export function AttendanceCorrection({ id }: { id: string }) {
  const locale = useLocale();
  const t = useTranslations("corrections");
  const errorRecovery = useTranslations("errorRecovery");
  const [open, setOpen] = useState(true);
  const [closeRequested, setCloseRequested] = useState(false);
  const [reloading, setReloading] = useState(false);
  const reloadPending = useRef(false);
  const submitting = useRef(false);
  const disclosureGen = useRef(0);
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
  if (open && !closeRequested && !snapshot && records.data && rooms.data)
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
        const nextOpen = e.currentTarget.open;
        setOpen(nextOpen);
        if (!nextOpen) {
          disclosureGen.current += 1;
          setSnapshot(undefined);
          setCloseRequested(false);
          save.reset();
        } else {
          setCloseRequested(false);
        }
      }}
      className="text-start"
    >
      <summary
        className="focus-visible:ring-focus-ring inline-flex min-h-11 cursor-pointer items-center rounded-md px-1 py-2 text-sm font-medium text-slate-700 hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 lg:py-1"
        aria-disabled={busy}
        onClick={(event) => {
          if (busy) event.preventDefault();
          else if (!expanded && closeRequested) {
            disclosureGen.current += 1;
            setCloseRequested(false);
            setSnapshot(undefined);
            save.reset();
          }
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
            const gen = disclosureGen.current;
            reloadPending.current = true;
            setReloading(true);
            try {
              const result = await records.refetch();
              if (
                result.isSuccess &&
                result.data &&
                disclosureGen.current === gen
              ) {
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
          {localizeClientError(
            records.error,
            locale,
            formatClientError(records.error, (key) =>
              errorRecovery(key.replace(/^errorRecovery\./, "")),
            ),
          )}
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
  const validationText = useTranslations("formValidation");
  const common = useTranslations();
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [date, setDate] = useState(() => primary.date.toISOString().slice(0, 10));
  const [tutorStatus, setTutorStatus] = useState(primary.tutorStatus);
  const [tutorAbsentReason, setTutorAbsentReason] = useState(
    primary.tutorAbsentReason ?? "",
  );
  const [reason, setReason] = useState("");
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

  const parsedDate = date.trim() ? new Date(date) : null;
  const dateInvalid = !parsedDate || Number.isNaN(parsedDate.getTime());
  const dateError = attempted && dateInvalid;
  const tutorAbsentReasonMissing = tutorAbsent && !tutorAbsentReason.trim();
  const tutorAbsentReasonError = attempted && tutorAbsentReasonMissing;
  const missingTuteeReasonIds = new Set(
    !tutorAbsent
      ? students
          .filter((student) => {
            const st = tuteeStatuses[student.tuteeId] ?? student.status;
            return (
              st === "EXCUSED_ABSENT" &&
              !(tuteeReasons[student.tuteeId] ?? "").trim()
            );
          })
          .map((student) => student.tuteeId)
      : [],
  );
  const parsedStartMin = parseTimeMinutes(startTime);
  const parsedEndMin = parseTimeMinutes(endTime);
  const startTimeMissing = !noActualSession && parsedStartMin === null;
  const endTimeMissing = !noActualSession && parsedEndMin === null;
  const resolvedStartMin = noActualSession ? 0 : (parsedStartMin ?? 0);
  const resolvedEndMin = noActualSession
    ? 0
    : endTime === "00:00" &&
        (resolvedStartMin > 0 ||
          (primary.startMin === 0 && primary.endMin === 1440))
      ? 1440
      : (parsedEndMin ?? 0);
  const endTimeInvalidRange =
    !noActualSession &&
    !startTimeMissing &&
    !endTimeMissing &&
    resolvedEndMin <= resolvedStartMin;
  const startTimeError = attempted && startTimeMissing;
  const endTimeInvalid = endTimeMissing || endTimeInvalidRange;
  const endTimeError = attempted && endTimeInvalid;
  const missingRatingFields = new Set(
    anyTuteePresent ? ratings.filter((key) => !ratingValues[key]) : [],
  );
  const reasonMissing = !reason.trim();
  const reasonError = attempted && reasonMissing;

  return (
    <form
      ref={containerRef}
      noValidate
      className="warning-surface mt-3 rounded-lg border bg-white p-4 sm:p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy || reloading || closeRequested || !delay.ready()) return;
        if (
          !parsedDate ||
          dateInvalid ||
          tutorAbsentReasonMissing ||
          missingTuteeReasonIds.size > 0 ||
          startTimeMissing ||
          endTimeInvalid ||
          missingRatingFields.size > 0 ||
          reasonMissing
        ) {
          markAttempted();
          return;
        }
        resetValidation();
        const data = new FormData(e.currentTarget);
        const commentsValue =
          typeof data.get("comments") === "string"
            ? (data.get("comments") as string)
            : "";
        const parseRating = (key: (typeof ratings)[number]) =>
          noActualSession || !ratingValues[key]
            ? null
            : Number(ratingValues[key]);
        onSubmit({
          id: primary.id,
          expectedUpdatedAt: primary.updatedAt,
          reason: reason.trim(),
          date:
            date === primary.date.toISOString().slice(0, 10)
              ? primary.date
              : parsedDate,
          startMin: resolvedStartMin,
          endMin: resolvedEndMin,
          tutorStatus,
          tutorAbsentReason: tutorAbsent ? tutorAbsentReason.trim() || null : null,
          comments: commentsValue || null,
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
              <div className="space-y-1">
                <label
                  htmlFor={`correction-date-${primary.id}`}
                  className="label"
                >
                  {t("date")}
                </label>
                <input
                  id={`correction-date-${primary.id}`}
                  className="input"
                  name="date"
                  type="date"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  aria-invalid={dateError ? true : undefined}
                  aria-describedby={
                    dateError ? `correction-date-error-${primary.id}` : undefined
                  }
                />
                <FieldError id={`correction-date-error-${primary.id}`}>
                  {dateError ? validationText("selectDate") : null}
                </FieldError>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor={`correction-tutor-status-${primary.id}`}
                  className="label"
                >
                  {t("tutorStatus")}
                </label>
                <select
                  id={`correction-tutor-status-${primary.id}`}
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
              </div>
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
                  value={tutorAbsentReason}
                  onChange={(e) => setTutorAbsentReason(e.target.value)}
                  aria-invalid={tutorAbsentReasonError ? true : undefined}
                  aria-describedby={
                    tutorAbsentReasonError
                      ? `correction-tutor-absence-error-${primary.id}`
                      : undefined
                  }
                />
                <FieldError id={`correction-tutor-absence-error-${primary.id}`}>
                  {tutorAbsentReasonError
                    ? attendanceText("errors.absenceReason")
                    : null}
                </FieldError>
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
                  const tuteeReasonError =
                    attempted && missingTuteeReasonIds.has(s.tuteeId);
                  return (
                    <div
                      key={s.tuteeId}
                      className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:gap-2.5"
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
                        <div className="min-w-0 space-y-1 sm:min-w-52 sm:flex-1">
                          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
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
                              aria-invalid={
                                tuteeReasonError ? true : undefined
                              }
                              aria-describedby={
                                tuteeReasonError
                                  ? `correction-tutee-absence-error-${primary.id}-${s.tuteeId}`
                                  : undefined
                              }
                              value={tuteeReasons[s.tuteeId] ?? ""}
                              onChange={(e) =>
                                setTuteeReasons((current) => ({
                                  ...current,
                                  [s.tuteeId]: e.target.value,
                                }))
                              }
                            />
                          </div>
                          <FieldError
                            id={`correction-tutee-absence-error-${primary.id}-${s.tuteeId}`}
                          >
                            {tuteeReasonError
                              ? validationText("enterReason")
                              : null}
                          </FieldError>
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
              <div className="space-y-1">
                <label
                  htmlFor={`correction-start-${primary.id}`}
                  className="label"
                >
                  {t("start")}
                </label>
                <input
                  id={`correction-start-${primary.id}`}
                  className="input"
                  type="time"
                  name="start"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  aria-invalid={startTimeError ? true : undefined}
                  aria-describedby={
                    startTimeError
                      ? `correction-start-error-${primary.id}`
                      : undefined
                  }
                />
                <FieldError id={`correction-start-error-${primary.id}`}>
                  {startTimeError ? validationText("requiredField") : null}
                </FieldError>
              </div>
              <div className="space-y-1">
                <label
                  htmlFor={`correction-end-${primary.id}`}
                  className="label"
                >
                  {t("end")}
                </label>
                <input
                  id={`correction-end-${primary.id}`}
                  className="input"
                  type="time"
                  name="end"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  aria-invalid={endTimeError ? true : undefined}
                  aria-describedby={
                    endTimeError
                      ? `correction-end-error-${primary.id}`
                      : undefined
                  }
                />
                <FieldError id={`correction-end-error-${primary.id}`}>
                  {attempted && endTimeMissing
                    ? validationText("requiredField")
                    : attempted && endTimeInvalidRange
                      ? validationText("invalidTimeRange")
                      : null}
                </FieldError>
              </div>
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
                  const ratingMissing =
                    attempted && missingRatingFields.has(key);
                  const labelId = `correction-rating-${primary.id}-${key}-label`;
                  const errorId = `correction-rating-${primary.id}-${key}-error`;
                  const question = attendanceText(`rating.${key}`);
                  return (
                    <div
                      key={key}
                      role="radiogroup"
                      aria-labelledby={labelId}
                      aria-invalid={ratingMissing ? true : undefined}
                      aria-describedby={ratingMissing ? errorId : undefined}
                      data-invalid={ratingMissing ? "true" : undefined}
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
                              checked={ratingValues[key] === String(value)}
                              aria-label={`${question}: ${value} · ${attendanceText(`likert.${value}`)}`}
                              aria-describedby={
                                ratingMissing ? errorId : undefined
                              }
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
                      <FieldError
                        id={errorId}
                        className={ratingStyles.errorSlot}
                      >
                        {ratingMissing ? validationText("selectRating") : null}
                      </FieldError>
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
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              aria-invalid={reasonError ? true : undefined}
              aria-describedby={
                reasonError ? `correction-reason-error-${primary.id}` : undefined
              }
            />
            <FieldError id={`correction-reason-error-${primary.id}`}>
              {reasonError ? validationText("enterReason") : null}
            </FieldError>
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
                {localizeClientError(
                  saveError,
                  locale,
                  formatClientError(saveError, common),
                )}
              </p>
            ))}
        </div>
      </fieldset>
    </form>
  );
}
