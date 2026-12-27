"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useForm, useWatch } from "react-hook-form";
import { useTranslations, useTimeZone } from "next-intl";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { api } from "~/trpc/react";
import { hmToMin, minToHm } from "~/lib/time";
import {
  attendanceRatingField,
  isNoActualSession,
} from "~/lib/attendance-submission";
import {
  isOddSessionTime,
  type AttendanceSubmissionWarning,
} from "~/lib/session-planning";
import { programDateTimeInput } from "~/lib/program-time";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { Modal } from "~/app/_components/ui/modal";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { InlineNotice } from "~/app/_components/ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { DisciplineSlots } from "~/app/_components/discipline-slots";
import { FieldRequirement } from "~/app/_components/field-requirement";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import {
  allowedTutorAttendanceStatuses,
  defaultTutorAttendanceStatus,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import type { AgendaCohort } from "~/app/_components/session-agenda";
import ratingStyles from "~/app/_components/attendance-ratings.module.css";

const TUTOR_STATUS_VALUES = ["PRESENT", "TUTOR_ABSENT"] as const;
const LIKERT_VALUES = [1, 2, 3, 4, 5] as const;
type TuteeStatus = "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
const RATING_FIELDS = [
  "ratingPreparedness",
  "ratingUnderstanding",
  "ratingParticipation",
  "ratingBehavior",
  "ratingProgress",
] as const;
const formSchema = z.object({
  pairingId: z.string().min(1),
  date: z.string().min(1),
  tutorStatus: z.enum(TUTOR_STATUS_VALUES),
  tutorAbsentReason: z.string().optional(),
  startTime: z.string().optional().default(""),
  endTime: z.string().optional().default(""),
  ratingPreparedness: attendanceRatingField,
  ratingParticipation: attendanceRatingField,
  ratingUnderstanding: attendanceRatingField,
  ratingBehavior: attendanceRatingField,
  ratingProgress: attendanceRatingField,
  comments: z.string().trim().min(1),
});
type FormValues = z.infer<typeof formSchema>;
type FormInputs = z.input<typeof formSchema>;
type CardColor = "" | "YELLOW" | "RED";
type CardEntry = { color: CardColor; reason: string };
type TuteeEntry = { status: TuteeStatus; reason: string };

/** The component remains mounted when its dialog closes. Its captured occurrence,
 * roster, actual fields and accepted receipt change only after explicit discard. */
export function AttendanceForm({
  occurrence,
  open,
  onClose,
  onBusyChange,
  onSaved,
  onRetry,
  onReload,
  onReady,
  portalTarget,
  readBlocked = false,
  hasNextOverdue = false,
  onOpenNextOverdue,
}: {
  occurrence: AgendaCohort;
  open: boolean;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  onSaved?: () => void;
  onRetry?: () => void;
  onReload?: () => void;
  onReady?: () => void;
  /** When supplied by an enclosing dialog owner, portal the form body into it
   * instead of mounting a second `<ProfileDialog>`. */
  portalTarget?: Element | null;
  readBlocked?: boolean;
  hasNextOverdue?: boolean;
  onOpenNextOverdue?: () => void;
}) {
  const t = useTranslations();
  const planning = useTranslations("sessionPlanning");
  const locale = useSafeLocale();
  const idPrefix = useId();
  const timeZone = useTimeZone();
  const nowHm = () => programDateTimeInput(new Date(), timeZone).slice(11);
  const router = useRouter();
  const utils = api.useUtils();
  const [snapshot] = useState(occurrence);
  const disciplineQuery = api.tutor.myTuteeDiscipline.useQuery();
  const roomsQuery = api.tutor.rooms.useQuery();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [totalsRefreshed, setTotalsRefreshed] = useState(false);
  const [cardsOpen, setCardsOpen] = useState(false);
  const [checkingWarnings, setCheckingWarnings] = useState(false);
  const [warningPrompt, setWarningPrompt] = useState<{
    payload: {
      cohortId: string;
      expectedCohortVersion: number;
      pairingId: string;
      date: Date;
      tutorStatus: (typeof TUTOR_STATUS_VALUES)[number];
      tutorAbsentReason: string | undefined;
      tutees: {
        tuteeId: string;
        status: TuteeStatus;
        absenceReason: string | undefined;
      }[];
      startMin: number;
      endMin: number;
      ratingPreparedness: number | undefined;
      ratingParticipation: number | undefined;
      ratingUnderstanding: number | undefined;
      ratingBehavior: number | undefined;
      ratingProgress: number | undefined;
      comments: string;
      actualRoomId: string | null;
      online: boolean;
      cards:
        | { tuteeId: string; color: "YELLOW" | "RED"; reason: string }[]
        | undefined;
    };
    warnings: { code: AttendanceSubmissionWarning; detail?: string }[];
    oddEditedTime: boolean;
    noActualSession: boolean;
    startLabel: string;
    endLabel: string;
  } | null>(null);
  const submissionState = useRef<"idle" | "checking" | "pending" | "saved">(
    "idle",
  );
  const features = api.program.features.useQuery().data;
  const refreshSavedTotals = async () => {
    const results = await Promise.allSettled([
      utils.tutor.myMonthlyTotal.fetch(undefined, { staleTime: 0 }),
      utils.tutor.mySessions.invalidate(
        undefined,
        { refetchType: "active" },
        { throwOnError: true },
      ),
      // Scope agenda invalidation to active queries so an inactive dual-role
      // `/student` agenda entry cannot reject with FORBIDDEN and trigger a
      // false refresh failure after the tutor agenda succeeds.
      utils.sessionPlanning.agenda.invalidate(
        undefined,
        { refetchType: "active" },
        { throwOnError: true },
      ),
    ]);
    // Refresh secondary tutor tabs without blocking dialog close or raising a
    // false totals-refresh error if a hidden background query transiently fails.
    void Promise.allSettled([
      ...(utils.sessionPlanning?.history?.invalidate
        ? [
            utils.sessionPlanning.history.invalidate(undefined, {
              refetchType: "active",
            }),
          ]
        : []),
      ...(utils.tuteeHistory?.myTutorRecords?.invalidate
        ? [
            utils.tuteeHistory.myTutorRecords.invalidate(undefined, {
              refetchType: "active",
            }),
          ]
        : []),
      ...(utils.tuteeHistory?.myTutorDetails?.invalidate
        ? [
            utils.tuteeHistory.myTutorDetails.invalidate(undefined, {
              refetchType: "active",
            }),
          ]
        : []),
      ...(utils.tutor?.myTuteeDiscipline?.invalidate
        ? [
            utils.tutor.myTuteeDiscipline.invalidate(undefined, {
              refetchType: "active",
            }),
          ]
        : []),
    ]);
    const failed = results.some((result) => result.status === "rejected");
    setRefreshFailed(failed);
    if (!failed) setTotalsRefreshed(true);
    router.refresh();
  };
  const [savedDismissed, setSavedDismissed] = useState(false);
  const submit = api.tutor.submitAttendance.useMutation({
    onSuccess: async () => {
      submissionState.current = "saved";
      setSavedDismissed(false);
      onSaved?.();
      await refreshSavedTotals();
    },
    onError: () => {
      if (submissionState.current === "pending")
        submissionState.current = "idle";
    },
  });
  const busy = submit.isPending || checkingWarnings;
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  useEffect(() => {
    onReady?.();
  }, [onReady]);
  const [tuteeState, setTuteeState] = useState<Record<string, TuteeEntry>>(() =>
    Object.fromEntries(
      snapshot.tutees.map((learner) => [
        learner.id,
        {
          status: defaultTutorAttendanceStatus(learner.excuse?.status),
          reason: learner.excuse?.reason ?? "",
        },
      ]),
    ),
  );
  const [cards, setCards] = useState<Record<string, CardEntry>>({});
  const [online, setOnline] = useState(snapshot.online);
  const [actualRoomId, setActualRoomId] = useState(snapshot.roomId ?? "");
  const [formError, setFormError] = useState<{
    id: number;
    message: string;
  } | null>(null);
  const formErrorSeq = useRef(0);
  const showFormError = (message: string) => {
    // Clear any earlier server rejection so dismissing this validation toast
    // does not resurface a stale `submit.error` banner.
    submit.reset();
    setFormError({ id: ++formErrorSeq.current, message });
  };
  const setTutee = (id: string, patch: Partial<TuteeEntry>) =>
    setTuteeState((current) => ({
      ...current,
      [id]: { status: "PRESENT", reason: "", ...current[id], ...patch },
    }));
  const setCard = (id: string, patch: Partial<CardEntry>) =>
    setCards((current) => ({
      ...current,
      [id]: { color: "", reason: "", ...current[id], ...patch },
    }));
  const {
    register,
    handleSubmit,
    control,
    setValue,
    clearErrors,
    formState: { errors },
  } = useForm<FormInputs, unknown, FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      pairingId: snapshot.primaryPairingId ?? "",
      date: snapshot.date,
      tutorStatus: "PRESENT",
      comments: "",
      startTime: minToHm(snapshot.startMin),
      endTime: minToHm(snapshot.endMin % 1440),
    },
  });
  const [
    tutorStatus,
    tutorAbsentReason,
    comments,
    startTime,
    endTime,
    ratingPreparedness,
    ratingParticipation,
    ratingUnderstanding,
    ratingBehavior,
    ratingProgress,
  ] = useWatch({
    control,
    name: [
      "tutorStatus",
      "tutorAbsentReason",
      "comments",
      "startTime",
      "endTime",
      "ratingPreparedness",
      "ratingParticipation",
      "ratingUnderstanding",
      "ratingBehavior",
      "ratingProgress",
    ],
  });
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  useEffect(() => {
    if (!open) {
      resetValidation();
      clearErrors();
    }
  }, [open, resetValidation, clearErrors]);
  const held = tutorStatus !== "TUTOR_ABSENT";
  const selectedPairing = { id: snapshot.primaryPairingId };
  const unionTutees = snapshot.tutees.map((learner) => ({
    tuteeId: learner.id,
    excuse: learner.excuse ?? null,
    tutee: {
      englishName: learner.name,
      user: null as { username: string | null } | null,
    },
  }));
  const effectiveTuteeStatuses = held
    ? unionTutees.map(
        (learner) =>
          tuteeState[learner.tuteeId]?.status ??
          defaultTutorAttendanceStatus(learner.excuse?.status),
      )
    : [];
  const noActualSession = isNoActualSession({
    tutorStatus,
    tuteeStatuses: effectiveTuteeStatuses,
  });
  const anyTuteePresent =
    held && effectiveTuteeStatuses.some((status) => status === "PRESENT");
  const ratingsByField: Record<(typeof RATING_FIELDS)[number], unknown> = {
    ratingPreparedness,
    ratingParticipation,
    ratingUnderstanding,
    ratingBehavior,
    ratingProgress,
  };
  const tutorAbsentReasonMissing =
    tutorStatus === "TUTOR_ABSENT" && !tutorAbsentReason?.trim();
  const startTimeMissing = !noActualSession && !startTime;
  const endTimeMissing = !noActualSession && !endTime;
  const endTimeInvalidRange = (() => {
    if (noActualSession || startTimeMissing || endTimeMissing) return false;
    const sMin = hmToMin(startTime ?? "");
    const eMin = endTime === "00:00" && sMin > 0 ? 1440 : hmToMin(endTime ?? "");
    return eMin <= sMin;
  })();
  const endTimeInvalid = endTimeMissing || endTimeInvalidRange;
  const missingRatingFields = new Set(
    anyTuteePresent
      ? RATING_FIELDS.filter((field) => !ratingsByField[field])
      : [],
  );
  const commentsMissing = !comments?.trim();
  const missingCardReasonTuteeIds = new Set(
    held && features?.DISCIPLINE
      ? unionTutees
          .filter((learner) => {
            const card = cards[learner.tuteeId];
            return (
              (card?.color === "YELLOW" || card?.color === "RED") &&
              !card.reason.trim()
            );
          })
          .map((learner) => learner.tuteeId)
      : [],
  );
  const hasCardDraftOrError =
    Object.values(cards).some(
      (card) =>
        card.color === "YELLOW" ||
        card.color === "RED" ||
        card.reason.trim().length > 0,
    ) ||
    (attempted && missingCardReasonTuteeIds.size > 0);
  if (hasCardDraftOrError && !cardsOpen) {
    setCardsOpen(true);
  }
  const standingByTutee = new Map(
    (disciplineQuery.data ?? []).map((item) => [item.tuteeId, item]),
  );
  const executeSubmit = (
    payload: NonNullable<typeof warningPrompt>["payload"],
  ) => {
    if (
      submissionState.current === "pending" ||
      submissionState.current === "saved" ||
      readBlocked
    )
      return;
    submissionState.current = "pending";
    onBusyChange?.(true);
    submit.mutate(payload);
  };
  const onSubmit = async (values: FormValues) => {
    if (
      submissionState.current !== "idle" ||
      busy ||
      submit.isSuccess ||
      readBlocked ||
      !snapshot.canRecordAttendance ||
      !snapshot.primaryPairingId
    )
      return;
    const status = values.tutorStatus;
    const tutorAbsent = status === "TUTOR_ABSENT";
    // When the tutor is absent, per-tutee attendance, room, ratings and cards
    // are hidden; ignore any stale edits retained from an earlier "held" state.
    const tutees: {
      tuteeId: string;
      status: TuteeStatus;
      absenceReason: string | undefined;
    }[] = unionTutees.map((learner) => {
      if (tutorAbsent) {
        return {
          tuteeId: learner.tuteeId,
          status: "PRESENT",
          absenceReason: undefined,
        };
      }
      const entry = tuteeState[learner.tuteeId] ?? {
        status: defaultTutorAttendanceStatus(learner.excuse?.status),
        reason: learner.excuse?.reason ?? "",
      };
      return {
        tuteeId: learner.tuteeId,
        status: entry.status,
        absenceReason:
          entry.status === "EXCUSED_ABSENT"
            ? (learner.excuse?.reason ?? (entry.reason.trim() || undefined))
            : undefined,
      };
    });
    if (tutorAbsent && !values.tutorAbsentReason?.trim()) {
      markAttempted();
      showFormError(t("tutor.attendance.errors.absenceReason"));
      return;
    }
    if (
      !tutorAbsent &&
      tutees.some(
        (learner) =>
          learner.status === "EXCUSED_ABSENT" && !learner.absenceReason,
      )
    ) {
      markAttempted();
      showFormError(t("tutor.attendance.errors.excusedReason"));
      return;
    }
    const sessionHeld =
      !tutorAbsent && tutees.some((learner) => learner.status === "PRESENT");
    if (sessionHeld && RATING_FIELDS.some((name) => values[name] == null)) {
      markAttempted();
      showFormError(t("tutor.attendance.errors.ratingsRequired"));
      return;
    }
    const unionIds = new Set(unionTutees.map((learner) => learner.tuteeId));
    const cardList = tutorAbsent
      ? []
      : Object.entries(cards)
          .filter(
            ([id, card]) =>
              unionIds.has(id) &&
              (card.color === "YELLOW" || card.color === "RED"),
          )
          .map(([tuteeId, card]) => ({
            tuteeId,
            color: card.color as "YELLOW" | "RED",
            reason: card.reason.trim(),
          }));
    if (cardList.some((card) => !card.reason)) {
      markAttempted();
      showFormError(t("tutor.attendance.errors.cardReason"));
      return;
    }
    const noSession = isNoActualSession({
      tutorStatus: status,
      tuteeStatuses: tutorAbsent ? [] : tutees.map((row) => row.status),
    });
    let startMin = 0;
    let endMin = 0;
    if (!noSession) {
      if (!values.startTime || !values.endTime) {
        markAttempted();
        showFormError(validationText("requiredField"));
        return;
      }
      startMin = hmToMin(values.startTime);
      endMin =
        values.endTime === "00:00" && startMin > 0
          ? 1440
          : hmToMin(values.endTime);
      if (endMin <= startMin) {
        markAttempted();
        // Canonical server error string localized across all locales by StatusToast.
        showFormError("End time must be after start time.");
        return;
      }
    }
    const startLabel = noSession ? "" : values.startTime;
    const endLabel = noSession ? "" : values.endTime;
    resetValidation();
    setFormError(null);
    const effectiveOnline = noSession ? false : online;
    const effectiveRoomId = noSession
      ? null
      : online
        ? null
        : actualRoomId || null;
    const payload = {
      cohortId: snapshot.id,
      expectedCohortVersion: snapshot.version,
      pairingId: snapshot.primaryPairingId,
      date: new Date(snapshot.date),
      tutorStatus: status,
      tutorAbsentReason: tutorAbsent
        ? values.tutorAbsentReason?.trim()
        : undefined,
      tutees,
      startMin,
      endMin,
      ratingPreparedness: noSession ? undefined : values.ratingPreparedness,
      ratingParticipation: noSession ? undefined : values.ratingParticipation,
      ratingUnderstanding: noSession ? undefined : values.ratingUnderstanding,
      ratingBehavior: noSession ? undefined : values.ratingBehavior,
      ratingProgress: noSession ? undefined : values.ratingProgress,
      comments: values.comments.trim(),
      actualRoomId: effectiveRoomId,
      online: effectiveOnline,
      cards: cardList.length ? cardList : undefined,
    };
    const oddEditedTime =
      !noSession &&
      endMin > startMin &&
      isOddSessionTime(startMin, endMin) &&
      (startMin !== snapshot.startMin || endMin !== snapshot.endMin);
    const checkWarningsUtil = utils.tutor?.checkAttendanceWarnings;
    if (!checkWarningsUtil) {
      if (oddEditedTime) {
        setWarningPrompt({
          payload,
          warnings: [],
          oddEditedTime: true,
          noActualSession: false,
          startLabel,
          endLabel,
        });
        return;
      }
      executeSubmit(payload);
      return;
    }
    submissionState.current = "checking";
    setCheckingWarnings(true);
    let serverWarnings: {
      code: AttendanceSubmissionWarning;
      detail?: string;
    }[] = [];
    try {
      if (tutees.length > 0 && (noSession || endMin > startMin)) {
        const checked = await checkWarningsUtil.fetch(
          {
            cohortId: payload.cohortId,
            expectedCohortVersion: payload.expectedCohortVersion,
            pairingId: payload.pairingId,
            date: payload.date,
            tutorStatus: payload.tutorStatus,
            tuteeStatuses: tutees.map((row) => row.status),
            startMin: payload.startMin,
            endMin: payload.endMin,
            tuteeIds: tutees.map((row) => row.tuteeId),
            actualRoomId: payload.actualRoomId,
            online: payload.online,
          },
          { staleTime: 0 },
        );
        serverWarnings = checked.warnings;
      }
    } catch {
      serverWarnings = [];
    } finally {
      setCheckingWarnings(false);
    }
    if (serverWarnings.length > 0 || oddEditedTime) {
      submissionState.current = "idle";
      setWarningPrompt({
        payload,
        warnings: serverWarnings,
        oddEditedTime,
        noActualSession: noSession,
        startLabel,
        endLabel,
      });
      return;
    }
    executeSubmit(payload);
  };
  if (!open) return null;
  const content = (
    <>
      {readBlocked && (
        <div className="mb-4">
          <InlineNotice
            tone="warning"
            announcement="alert"
            action={
              onRetry ? (
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={onRetry}
                >
                  {planning("retry")}
                </button>
              ) : undefined
            }
          >
            {planning("refreshFailed")}
          </InlineNotice>
        </div>
      )}
      <p className="muted mb-3 text-sm">{planning("attendanceContext")}</p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <p className="font-medium text-slate-900 tabular-nums">
          {snapshot.subjects.join(" + ")} · {snapshot.date} ·{" "}
          {minToHm(snapshot.startMin)}–{minToHm(snapshot.endMin)}
        </p>
        <span className="badge-slate">
          {planning(snapshot.kind === "EXTRA" ? "extra" : "regular")}
        </span>
        {snapshot.rescheduled && (
          <span className="badge">{planning("rescheduled")}</span>
        )}
      </div>
      <p className="muted mb-5 text-sm">{planning("actualHelp")}</p>
      <form
        ref={containerRef}
        noValidate
        onSubmit={(event) =>
          void handleSubmit(onSubmit, () => {
            markAttempted();
          })(event)
        }
      >
        <input type="hidden" {...register("pairingId")} />
        <input type="hidden" {...register("date")} />
        {roomsQuery.error && (
          <div role="alert" className="mb-3 space-y-2 text-sm text-red-700">
            <p>{t("tutor.tasks.loadError")}</p>
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => {
                if (roomsQuery.error) void roomsQuery.refetch();
              }}
            >
              {t("tutor.tasks.retry")}
            </button>
          </div>
        )}
        <fieldset
          disabled={busy || submit.isSuccess || readBlocked}
          aria-busy={busy}
          className="min-w-0 space-y-5"
        >
          {/* Attendance: tutor status + per-tutee rows */}
          <div className="space-y-4 border-t border-slate-200 pt-5">
            <div className="space-y-4">
              <label className="block space-y-1">
                <span className="label">{t("tutor.attendance.tutorStatus")}</span>
                <select
                  {...register("tutorStatus")}
                  className="select sm:field-auto sm:min-w-48"
                >
                  {TUTOR_STATUS_VALUES.map((status) => (
                    <option key={status} value={status}>
                      {planning(status === "PRESENT" ? "held" : "absence")}
                    </option>
                  ))}
                </select>
              </label>
              {tutorStatus === "TUTOR_ABSENT" && (
                <div className="space-y-1">
                  <label
                    htmlFor={`${idPrefix}-tutor-absent-reason`}
                    className="label"
                  >
                    {t("tutor.attendance.tutorAbsentReason")}{" "}
                    <FieldRequirement state="required" />
                  </label>
                  <input
                    id={`${idPrefix}-tutor-absent-reason`}
                    {...register("tutorAbsentReason")}
                    aria-invalid={
                      attempted && tutorAbsentReasonMissing ? true : undefined
                    }
                    aria-describedby={
                      attempted && tutorAbsentReasonMissing
                        ? `${idPrefix}-tutor-absent-error`
                        : undefined
                    }
                    className="input"
                  />
                  <FieldError id={`${idPrefix}-tutor-absent-error`}>
                    {attempted && tutorAbsentReasonMissing
                      ? t("tutor.attendance.errors.absenceReason")
                      : null}
                  </FieldError>
                </div>
              )}
            </div>

            {/* Per-tutee attendance: compact rows with self-excuse rules (manual EXCUSED_ABSENT removed) */}
            {selectedPairing && held && (
              <fieldset className="min-w-0">
                <legend className="label">
                  {t("tutor.attendance.tuteeAttendance")}
                </legend>
                <div className="mt-1 space-y-2.5">
                  {unionTutees.map((t2) => {
                    const entry = tuteeState[t2.tuteeId];
                    const status =
                      entry?.status ??
                      defaultTutorAttendanceStatus(t2.excuse?.status);
                    const allowed = allowedTutorAttendanceStatuses(
                      t2.excuse?.status,
                    );
                    const standing = standingByTutee.get(t2.tuteeId);
                    const tuteeLabel = participantNameLabel(
                      t2.tutee.englishName,
                      t2.tutee.user?.username,
                      t("participantNames.unnamed"),
                    );
                    const hasActiveExcuse =
                      isEffectiveTuteeExcuse(t2.excuse?.status) ||
                      t2.excuse?.status === "PENDING_TUTOR";
                    return (
                      <div
                        key={t2.tuteeId}
                        className="flex flex-col gap-2 rounded-md border border-slate-100 bg-slate-50/60 p-2.5 sm:flex-row sm:flex-wrap sm:items-start sm:gap-2.5 sm:border-0 sm:bg-transparent sm:p-0"
                      >
                        <div className="flex max-w-full flex-wrap items-center gap-2 sm:shrink-0">
                          <span className="min-w-0 text-sm font-medium wrap-anywhere text-slate-800 sm:w-28">
                            <ParticipantName
                              name={t2.tutee.englishName}
                              username={t2.tutee.user?.username}
                            />
                          </span>
                          {/* Card standing at a glance — meter only, no reasons. */}
                          {standing && (
                            <span
                              className="flex shrink-0 items-center gap-1"
                              title={
                                standing.removalPending
                                  ? t("tutor.discipline.removalPending")
                                  : t("tutor.discipline.standingTitle", {
                                      red: standing.validRed,
                                      yellow: standing.validYellow,
                                    })
                              }
                            >
                              <DisciplineSlots
                                validRed={standing.validRed}
                                validYellow={standing.validYellow}
                                size="sm"
                              />
                              {standing.removalPending && (
                                <span className="badge-red">
                                  {t("tutor.discipline.removalBadge")}
                                </span>
                              )}
                            </span>
                          )}
                          <select
                            aria-label={`${tuteeLabel} ${t("tutor.attendance.tuteeAttendance")}`}
                            className="select sm:field-auto min-w-0 sm:min-w-40"
                            value={status}
                            onChange={(e) =>
                              setTutee(t2.tuteeId, {
                                status: e.target.value as TuteeStatus,
                              })
                            }
                          >
                            {allowed.map((s) => (
                              <option key={s} value={s}>
                                {t2.excuse?.status === "PENDING_TUTOR" &&
                                s === "EXCUSED_ABSENT"
                                  ? t("tutor.attendance.approveLateExcuseOption")
                                  : t2.excuse?.status === "PENDING_TUTOR" &&
                                      s === "UNEXCUSED_ABSENT"
                                    ? t(
                                        "tutor.attendance.rejectLateExcuseOption",
                                      )
                                    : t(`tutor.attendance.tuteeStatusOpt.${s}`)}
                              </option>
                            ))}
                          </select>
                        </div>
                        {hasActiveExcuse && t2.excuse && (
                          <div className="min-w-0 basis-full rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                            <p className="font-medium text-slate-900">
                              {t2.excuse.status === "PENDING_TUTOR"
                                ? t("tutor.attendance.lateExcusePendingSummary")
                                : t("tutor.attendance.selfExcusedSummary")}
                            </p>
                            <p className="mt-0.5 break-words">
                              {t2.excuse.reason}
                            </p>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <p className="muted text-xs">
                    {t("tutor.attendance.selfExcuseHelp")}
                  </p>
                </div>
              </fieldset>
            )}
          </div>

          {/* Actual time & room (hidden when no actual session occurred) */}
          {!noActualSession && (
            <div className="space-y-4 border-t border-slate-200 pt-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor={`${idPrefix}-start`} className="label">
                    {t("tutor.attendance.start")}
                  </label>
                  <div className="flex gap-2">
                    <input
                      id={`${idPrefix}-start`}
                      type="time"
                      {...register("startTime")}
                      aria-invalid={
                        attempted && startTimeMissing ? true : undefined
                      }
                      aria-describedby={
                        attempted && startTimeMissing
                          ? `${idPrefix}-start-error`
                          : undefined
                      }
                      className="input min-w-0 flex-1"
                    />
                    <button
                      type="button"
                      aria-label={t("tutor.attendance.setStartNow")}
                      className="btn-secondary btn-sm shrink-0"
                      onClick={() => setValue("startTime", nowHm())}
                    >
                      {t("tutor.attendance.now")}
                    </button>
                  </div>
                  <FieldError id={`${idPrefix}-start-error`}>
                    {attempted && startTimeMissing
                      ? validationText("requiredField")
                      : null}
                  </FieldError>
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${idPrefix}-end`} className="label">
                    {t("tutor.attendance.end")}
                  </label>
                  <div className="flex gap-2">
                    <input
                      id={`${idPrefix}-end`}
                      type="time"
                      {...register("endTime")}
                      aria-invalid={
                        attempted && endTimeInvalid ? true : undefined
                      }
                      aria-describedby={
                        attempted && endTimeInvalid
                          ? `${idPrefix}-end-error`
                          : undefined
                      }
                      className="input min-w-0 flex-1"
                    />
                    <button
                      type="button"
                      aria-label={t("tutor.attendance.setEndNow")}
                      className="btn-secondary btn-sm shrink-0"
                      onClick={() => setValue("endTime", nowHm())}
                    >
                      {t("tutor.attendance.now")}
                    </button>
                  </div>
                  <FieldError id={`${idPrefix}-end-error`}>
                    {attempted && endTimeMissing
                      ? validationText("requiredField")
                      : attempted && endTimeInvalidRange
                        ? validationText("invalidTimeRange")
                        : null}
                  </FieldError>
                </div>
              </div>

              {/* Where the session ran — shown only when an actual session occurred. */}
              {selectedPairing && (
                <div className="space-y-1">
                  <label className="label" htmlFor={`${idPrefix}-room-used`}>
                    {t("tutor.attendance.roomUsed")}
                  </label>
                  <div className="flex flex-wrap items-center gap-3">
                    <select
                      id={`${idPrefix}-room-used`}
                      value={actualRoomId}
                      onChange={(e) => setActualRoomId(e.target.value)}
                      disabled={online}
                      className="select field-auto min-w-44"
                    >
                      <option value="">{t("tutor.attendance.roomUnset")}</option>
                      {(roomsQuery.data ?? []).map((rm) => (
                        <option key={rm.id} value={rm.id}>
                          {rm.name}
                        </option>
                      ))}
                    </select>
                    <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700 lg:min-h-10">
                      <input
                        type="checkbox"
                        checked={online}
                        onChange={(e) => setOnline(e.target.checked)}
                        className="accent-accent-600"
                      />
                      <span>{t("tutor.attendance.online")}</span>
                    </label>
                  </div>
                  <p className="muted text-xs">
                    {t("tutor.attendance.roomHelp")}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Ratings: Willingness-to-Tutor quiet rows + recessed choice trays (without circles) */}
          {!noActualSession && (
            <div className="border-t border-slate-200 pt-5">
              <fieldset className="min-w-0">
                <legend className={ratingStyles.header}>
                  <span className={ratingStyles.headerRow}>
                    <span className={ratingStyles.headerTitle}>
                      <span>{t("tutor.attendance.ratings")}</span>{" "}
                      <FieldRequirement
                        state={anyTuteePresent ? "required" : "optional"}
                      />
                    </span>
                    <span className={ratingStyles.scaleLegend}>
                      {LIKERT_VALUES.map((value) => (
                        <span key={value} className={ratingStyles.scaleItem}>
                          {value} · {t(`tutor.attendance.likert.${value}`)}
                        </span>
                      ))}
                    </span>
                  </span>
                </legend>
                <div className={ratingStyles.list}>
                  {RATING_FIELDS.map((name) => {
                    const ratingMissing =
                      attempted && missingRatingFields.has(name);
                    const labelId = `${idPrefix}-rating-${name}-label`;
                    const errorId = `${idPrefix}-rating-${name}-error`;
                    return (
                      <div
                        key={name}
                        role="radiogroup"
                        aria-labelledby={labelId}
                        aria-invalid={ratingMissing ? true : undefined}
                        aria-describedby={ratingMissing ? errorId : undefined}
                        data-invalid={ratingMissing ? "true" : undefined}
                        className={ratingStyles.row}
                      >
                        <p id={labelId} className={ratingStyles.rowLabel}>
                          {t(`tutor.attendance.rating.${name}`)}
                        </p>
                        <div className={ratingStyles.choices}>
                          {LIKERT_VALUES.map((value) => (
                            <label
                              key={value}
                              title={t(`tutor.attendance.likert.${value}`)}
                              className={ratingStyles.choice}
                            >
                              <input
                                type="radio"
                                value={value}
                                {...register(name)}
                                aria-label={`${t(`tutor.attendance.rating.${name}`)}: ${value} · ${t(`tutor.attendance.likert.${value}`)}`}
                                aria-describedby={
                                  ratingMissing ? errorId : undefined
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
                          {ratingMissing
                            ? validationText("selectRating")
                            : null}
                        </FieldError>
                      </div>
                    );
                  })}
                </div>
              </fieldset>
            </div>
          )}

          {/* Comments (required) */}
          <div className="space-y-1 border-t border-slate-200 pt-5">
            <label className="label" htmlFor={`${idPrefix}-comments`}>
              {t("tutor.attendance.comments")}{" "}
              <FieldRequirement state="required" />
            </label>
            <textarea
              {...register("comments")}
              id={`${idPrefix}-comments`}
              rows={3}
              aria-invalid={
                attempted && (commentsMissing || Boolean(errors.comments))
                  ? true
                  : undefined
              }
              aria-describedby={
                attempted && (commentsMissing || Boolean(errors.comments))
                  ? `${idPrefix}-comments-error`
                  : undefined
              }
              className="textarea"
            />
            <FieldError id={`${idPrefix}-comments-error`}>
              {attempted && (commentsMissing || Boolean(errors.comments))
                ? validationText("enterComment")
                : null}
            </FieldError>
          </div>

          {/* Disciplinary cards: collapsed inside a mounted disclosure that auto-opens for selections, reasons, or errors */}
          {selectedPairing && held && features?.DISCIPLINE && (
            <div className="border-t border-slate-200 pt-5">
              <DisclosureSection
                title={t("tutor.attendance.cardsTitle")}
                lifetime="mounted"
                open={cardsOpen}
                onOpenChange={setCardsOpen}
              >
                <fieldset className="min-w-0">
                  <legend className="sr-only">
                    {t("tutor.attendance.cardsTitle")}
                  </legend>
                  <p className="muted mb-3 text-xs">
                    {t("tutor.attendance.cardsHelp")}
                  </p>
                  <div className="space-y-2.5">
                    {unionTutees.map((t2) => {
                      const color = cards[t2.tuteeId]?.color ?? "";
                      const cardReasonMissing =
                        attempted && missingCardReasonTuteeIds.has(t2.tuteeId);
                      const tuteeLabel = participantNameLabel(
                        t2.tutee.englishName,
                        t2.tutee.user?.username,
                        t("participantNames.unnamed"),
                      );
                      return (
                        <div
                          key={t2.tuteeId}
                          className="flex flex-col gap-2 rounded-md border border-slate-100 bg-slate-50/60 p-2.5 sm:flex-row sm:flex-wrap sm:items-start sm:gap-2.5 sm:border-0 sm:bg-transparent sm:p-0"
                        >
                          <div className="flex max-w-full flex-wrap items-center gap-2 sm:shrink-0">
                            <span className="min-w-0 text-sm font-medium wrap-anywhere text-slate-800 sm:w-28">
                              <ParticipantName
                                name={t2.tutee.englishName}
                                username={t2.tutee.user?.username}
                              />
                            </span>
                            <select
                              aria-label={`${tuteeLabel} ${t("tutor.attendance.cardsTitle")}`}
                              className="select sm:field-auto min-w-0 sm:min-w-32"
                              value={color}
                              onChange={(e) =>
                                setCard(t2.tuteeId, {
                                  color: e.target.value as CardColor,
                                })
                              }
                            >
                              <option value="">
                                {t("tutor.attendance.noCard")}
                              </option>
                              <option value="YELLOW">
                                {t("tutor.attendance.yellow")}
                              </option>
                              <option value="RED">
                                {t("tutor.attendance.red")}
                              </option>
                            </select>
                          </div>
                          {(color === "YELLOW" || color === "RED") && (
                            <div className="min-w-0 space-y-1 sm:min-w-52 sm:flex-1">
                              <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
                                <label
                                  htmlFor={`${idPrefix}-card-${t2.tuteeId}-reason`}
                                  className="label relative mb-0 shrink-0 text-xs text-slate-600 sm:whitespace-nowrap"
                                >
                                  <span className="sr-only">{tuteeLabel} </span>
                                  {t("tutor.attendance.reasonRequired")}
                                  <span className="sm:sr-only">
                                    <FieldRequirement state="required" />
                                  </span>
                                </label>
                                <input
                                  id={`${idPrefix}-card-${t2.tuteeId}-reason`}
                                  className="input min-w-0 flex-1"
                                  aria-invalid={
                                    cardReasonMissing ? true : undefined
                                  }
                                  aria-describedby={
                                    cardReasonMissing
                                      ? `${idPrefix}-card-${t2.tuteeId}-error`
                                      : undefined
                                  }
                                  value={cards[t2.tuteeId]?.reason ?? ""}
                                  onChange={(e) =>
                                    setCard(t2.tuteeId, { reason: e.target.value })
                                  }
                                />
                              </div>
                              <FieldError
                                id={`${idPrefix}-card-${t2.tuteeId}-error`}
                              >
                                {cardReasonMissing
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
              </DisclosureSection>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-center gap-3 border-t border-slate-200 pt-5">
            <button
              type="submit"
              disabled={busy || readBlocked}
              className="btn-primary"
            >
              {busy
                ? t("tutor.attendance.submitting")
                : t("tutor.attendance.submit")}
            </button>
          </div>
        </fieldset>
        {submit.isSuccess && !savedDismissed && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => setSavedDismissed(true)}
          >
            {t("tutor.attendance.saved")}
          </StatusToast>
        )}
        {formError ? (
          <StatusToast
            key={formError.id}
            tone="error"
            announcement="alert"
            onDismiss={() => setFormError(null)}
          >
            {formError.message}
          </StatusToast>
        ) : (
          submit.error && (
            <StatusToast
              tone="error"
              announcement="alert"
              autoDismiss={!onReload}
              onDismiss={onReload ? undefined : () => submit.reset?.()}
            >
              {localizeAccountErrorOrFallback(
                submit.error.message,
                locale,
                formatClientError(submit.error, (key) => t(key)),
              )}
            </StatusToast>
          )
        )}
        {submit.isSuccess &&
          totalsRefreshed &&
          !refreshFailed &&
          hasNextOverdue &&
          onOpenNextOverdue && (
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                className="btn-primary"
                disabled={busy || readBlocked}
                onClick={onOpenNextOverdue}
              >
                {t("tutor.attendance.recordNextOverdue")}
              </button>
            </div>
          )}
        {refreshFailed && (
          <div className="mt-3">
            <InlineNotice
              tone="warning"
              announcement="alert"
              action={
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={() => void refreshSavedTotals()}
                >
                  {t("tutor.tasks.retry")}
                </button>
              }
            >
              {t("tutor.tasks.savedRefreshError")}
            </InlineNotice>
          </div>
        )}
        {submit.error && onReload && (
          <button
            type="button"
            className="btn-secondary mt-3"
            disabled={busy}
            onClick={onReload}
          >
            {planning("reload")}
          </button>
        )}
      </form>
      {warningPrompt && (
        <Modal
          tone="warning"
          title={planning("warningPopupTitle")}
          description={
            warningPrompt.noActualSession
              ? planning("warningPopupIntroNoSession", {
                  subjects: snapshot.subjects.join(" + "),
                  date: snapshot.date,
                })
              : planning("warningPopupIntro", {
                  subjects: snapshot.subjects.join(" + "),
                  date: snapshot.date,
                  start: warningPrompt.startLabel,
                  end: warningPrompt.endLabel,
                })
          }
          onClose={() => setWarningPrompt(null)}
          footer={
            <>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setWarningPrompt(null)}
              >
                {planning("warningPopupEdit")}
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={readBlocked || busy}
                onClick={() => {
                  const next = warningPrompt;
                  setWarningPrompt(null);
                  executeSubmit(next.payload);
                }}
              >
                {planning("warningPopupSubmit")}
              </button>
            </>
          }
        >
          <div className="space-y-3 text-sm">
            <ul className="list-disc space-y-1 pl-5">
              {warningPrompt.warnings.map((warning) => (
                <li key={warning.code}>
                  {warning.code === "overlapping_attendance" && warning.detail
                    ? planning("warningReason.overlapping_attendance_detail", {
                        session: warning.detail,
                      })
                    : planning(`warningReason.${warning.code}`)}
                </li>
              ))}
              {!warningPrompt.noActualSession && warningPrompt.oddEditedTime && (
                <li>
                  {planning("attendanceOddTimeWarning", {
                    start: warningPrompt.startLabel,
                    end: warningPrompt.endLabel,
                  })}
                </li>
              )}
            </ul>
            {warningPrompt.warnings.length > 0 && (
              <p className="text-amber-900">
                {planning("warningPopupHoldNote")}
              </p>
            )}
            <p className="font-medium">{planning("warningPopupQuestion")}</p>
          </div>
        </Modal>
      )}
    </>
  );
  if (portalTarget !== undefined) {
    return portalTarget ? createPortal(content, portalTarget) : null;
  }
  return (
    <ProfileDialog
      size="default"
      title={planning("attendanceTitle", {
        subjects: snapshot.subjects.join(" + "),
      })}
      pending={busy}
      onClose={() => {
        if (submissionState.current !== "pending" && !busy) onClose();
      }}
    >
      {content}
    </ProfileDialog>
  );
}
