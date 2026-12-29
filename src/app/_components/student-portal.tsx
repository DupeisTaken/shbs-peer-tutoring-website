"use client";
import { RoomAllocationStatus } from "~/app/_components/room-allocation-status";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { pairingScheduleText } from "~/lib/pairing-schedule";
import { formText } from "~/lib/form-values";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { Button } from "./ui/button";
import { Pager } from "./ui/pager";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Modal } from "./ui/modal";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { StatusToast } from "./ui/top-toast";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewPage } from "~/lib/session-view-state";
import { ParticipantName } from "./participant-name";
import {
  ScheduleNotices,
  UrgentScheduleNoticeStrip,
} from "./schedule-notices";
import { SessionAgenda } from "./session-agenda";
import {
  parseServerNowMs,
  useServerBoundaryClockState,
} from "./use-server-clock";

/** Pending and valid cards may be appealed once while their school-day window is open. */
export function canSubmitCardAppeal({
  reviewStatus,
  hasExistingAppeal,
  deadline,
  now = new Date(),
}: {
  reviewStatus: "PENDING" | "VALID" | "INVALID";
  hasExistingAppeal: boolean;
  deadline: Date;
  now?: Date;
}) {
  return reviewStatus !== "INVALID" && !hasExistingAppeal && deadline >= now;
}

export function StudentPortal({
  view = "all",
  viewScope = "",
  departed = false,
}: {
  view?: "all" | "schedule" | "attendance" | "support";
  viewScope?: string;
  departed?: boolean;
}) {
  const programFormat = useFormatter();
  const locale = useLocale();
  const t = useTranslations("workflows");
  const recovery = useTranslations("participantRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const cardStatus = useTranslations("admin.cards.reviewStatus");
  const cardColor = useTranslations("tutor.attendance");
  const portal = useTranslations("tuteePortal");
  const attendance = useTranslations("tutor.attendance.tuteeStatusOpt");
  const scheduling = useTranslations("scheduling");
  const validation = useTranslations("formValidation");
  const appealFormId = useId();
  const appealBodyId = `${appealFormId}-body`;
  const appealBodyErrorId = `${appealFormId}-body-error`;
  const {
    formRef: appealFormRef,
    attempted: appealAttempted,
    markAttempted: markAppealAttempted,
    resetValidation: resetAppealValidation,
  } = useFormValidation<HTMLFormElement>();
  const queryClient = useQueryClient();
  const [deniedState, setDeniedState] = useState(false);
  const [page, setPage] = useSessionViewState({
    id: "student-session-page-v1",
    scope: `${viewScope}:${view}`,
    initialState: 0,
    parse: viewPage,
    enabled: !deniedState,
  });
  const [cardsPage, setCardsPage] = useSessionViewState({
    id: "student-cards-page-v1",
    scope: `${viewScope}:${view}`,
    initialState: 0,
    parse: viewPage,
    enabled: !deniedState,
  });
  const [appealsPage, setAppealsPage] = useSessionViewState({
    id: "student-appeals-page-v1",
    scope: `${viewScope}:${view}`,
    initialState: 0,
    parse: viewPage,
    enabled: !deniedState,
  });
  const queryInput = { page, cardsPage, appealsPage };
  const data = api.student.me.useQuery(queryInput, { enabled: !deniedState });
  const denied = useSessionAccessDenied({
    ...data,
    denialKey: "student-portal-me",
    queryKey: trpcQueryKey(api.student.me, ["student", "me"], queryInput),
  });
  if (deniedState !== denied) setDeniedState(denied);
  useSessionPageScroll({
    id: "student-portal-v1",
    scope: `${viewScope}:${view}:${page}:${cardsPage}:${appealsPage}`,
    ready: !!data.data,
    enabled: !denied,
  });
  useEffect(() => {
    if (!denied) return;
    // Revoke every cached page of this private feed, not unrelated participant reads.
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.student.me, ["student", "me"]),
    });
  }, [denied, queryClient]);
  const shared = api.student.feedbackSettings.useQuery(undefined, {
    enabled: view === "all" || view === "attendance",
  });
  const [appealingCard, setAppealingCard] = useState<string | null>(null);
  const [appealBody, setAppealBody] = useState("");
  const [appealSavedSeq, setAppealSavedSeq] = useState(0);
  const [acceptedAppeals, setAcceptedAppeals] = useState<Set<string>>(
    () => new Set(),
  );
  const submittingAppeal = useRef(false);
  const appeal = api.student.appeal.useMutation({
    onSuccess: (_result, variables) => {
      // Accepted writes are final even when the following read fails. Never offer a replay.
      setAcceptedAppeals((ids) => new Set(ids).add(variables.cardId));
      setAppealingCard(null);
      setAppealSavedSeq((value) => value + 1);
      resetAppealValidation();
      return data.refetch();
    },
    onSettled: () => {
      submittingAppeal.current = false;
    },
  });
  const serverNowMs = parseServerNowMs(data.data?.serverNow);
  const cardBoundaries = useMemo(
    () =>
      (data.data?.cards ?? []).flatMap((card) => {
        if (card.reviewStatus === "INVALID" || card.hasExistingAppeal)
          return [];
        const ms = new Date(card.deadline).getTime();
        // Appeal deadline is inclusive (`deadline >= now`), so eligibility flips at deadline + 1 ms.
        return Number.isFinite(ms) ? [ms + 1] : [];
      }),
    [data.data?.cards],
  );
  const {
    nowMs: clockNowMs,
    readNowMs: readClockNowMs,
    syncNow: syncClockNow,
  } = useServerBoundaryClockState(serverNowMs, cardBoundaries);
  const effectiveNow = useMemo(
    () => (clockNowMs === undefined ? undefined : new Date(clockNowMs)),
    [clockNowMs],
  );
  const retry = () => {
    void data.refetch();
  };
  const readBlocked = !!data.error || denied || !data.data;
  const feedback = (
    <QueryFeedback
      hasData={!!data.data}
      loading={!data.data && !data.error}
      error={!!data.error}
      retrying={data.isFetching}
      loadingTitle={recovery("loading")}
      errorTitle={recovery(data.data ? "refreshFailed" : "loadFailed")}
      retryLabel={recovery("retry")}
      onRetry={retry}
    />
  );
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button size="compact" disabled={data.isFetching} onClick={retry}>
            {recovery("retry")}
          </Button>
        }
      >
        {recovery("accessDeniedHelp")}
      </StatePanel>
    );
  if (!data.data && data.error) return feedback;
  const isInitialLoading = !data.data;
  const {
    schedule,
    sessions,
    sessionsMore,
    selfExcuses = [],
    cards,
    cardsMore,
    appeals,
    appealsMore,
  } = data.data ?? {
    schedule: [],
    sessions: [],
    sessionsMore: false,
    selfExcuses: [],
    cards: [],
    cardsMore: false,
    appeals: [],
    appealsMore: false,
  };
  const selectedCard = cards.find((card) => card.id === appealingCard);
  const appealAllowed =
    !readBlocked &&
    selectedCard &&
    !acceptedAppeals.has(selectedCard.id) &&
    canSubmitCardAppeal({ ...selectedCard, now: effectiveNow });
  const closeAppeal = () => {
    if (!appeal.isPending && !submittingAppeal.current) {
      appeal.reset?.();
      resetAppealValidation();
      setAppealingCard(null);
    }
  };
  const appealBodyInvalid = appealAttempted && !appealBody.trim();
  return (
    <div className="space-y-6">
      {feedback}
      {appealSavedSeq > 0 && (
        <StatusToast
          key={`appeal-saved-${appealSavedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setAppealSavedSeq(0)}
        >
          {t("saved")}
        </StatusToast>
      )}
      {appeal.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => appeal.reset?.()}
        >
          {localizeClientError(
            appeal.error,
            locale,
            formatClientError(appeal.error, (key) =>
              errorRecovery(key.replace(/^errorRecovery\./, "")),
            ),
          )}
        </StatusToast>
      )}
      {appealingCard && (
        <Modal
          title={t("appeal")}
          busy={appeal.isPending}
          onClose={closeAppeal}
          footer={
            <>
              <Button disabled={appeal.isPending} onClick={closeAppeal}>
                {t("cancel")}
              </Button>
              <Button
                type="submit"
                form={appealFormId}
                variant="primary"
                disabled={!appealAllowed || appeal.isPending}
              >
                {t("submit")}
              </Button>
            </>
          }
        >
          {/* A read failure leaves the appeal draft mounted and makes Retry reachable in the dialog. */}
          {feedback}
          {!appealAllowed &&
            !readBlocked &&
            selectedCard &&
            selectedCard.reviewStatus !== "INVALID" &&
            !selectedCard.hasExistingAppeal &&
            !acceptedAppeals.has(selectedCard.id) && (
              <InlineNotice tone="warning" announcement="status">
                {t("appealDeadlinePassed", {
                  date: programFormat.dateTime(selectedCard.deadline, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </InlineNotice>
            )}
          <form
            id={appealFormId}
            ref={appealFormRef}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (!appealAllowed || appeal.isPending || submittingAppeal.current)
                return;
              const liveNowMs = readClockNowMs();
              if (
                liveNowMs !== undefined &&
                selectedCard &&
                !canSubmitCardAppeal({
                  ...selectedCard,
                  now: new Date(liveNowMs),
                })
              ) {
                syncClockNow();
                return;
              }
              if (!appealBody.trim()) {
                markAppealAttempted();
                return;
              }
              resetAppealValidation();
              submittingAppeal.current = true;
              appeal.mutate({
                cardId: appealingCard,
                body: appealBody.trim(),
              });
            }}
          >
            <div>
              <label className="block space-y-1" htmlFor={appealBodyId}>
                <span className="label">{t("body")}</span>
                <textarea
                  id={appealBodyId}
                  data-dialog-autofocus
                  disabled={appeal.isPending}
                  className="textarea"
                  rows={3}
                  maxLength={2000}
                  aria-invalid={appealBodyInvalid || undefined}
                  aria-describedby={
                    appealBodyInvalid ? appealBodyErrorId : undefined
                  }
                  value={appealBody}
                  onChange={(event) => setAppealBody(event.target.value)}
                />
              </label>
              <FieldError id={appealBodyErrorId}>
                {appealBodyInvalid ? validation("enterMessage") : null}
              </FieldError>
            </div>
          </form>
        </Modal>
      )}
      {(view === "all" || view === "schedule") && (
        <section className="space-y-5">
          {!departed && (
            <>
              <UrgentScheduleNoticeStrip />
              <SessionAgenda role="tutee" />
            </>
          )}
          <ScheduleNotices />
          <div className="card space-y-4 p-4 sm:p-5">
            <h2 className="section-title">{portal("weeklyArrangements")}</h2>
            {isInitialLoading ? (
              <div className="space-y-2" aria-hidden="true">
                <div className="h-16 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
                <div className="h-16 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
              </div>
            ) : !schedule.length ? (
              <p className="muted">{portal("scheduleEmpty")}</p>
            ) : (
              schedule.map((p) => (
                <div key={p.id} className="space-y-1 rounded-lg bg-slate-50 p-4">
                  <p className="font-semibold">
                    {p.subject} ·{" "}
                    <ParticipantName
                      name={p.tutor.englishName}
                      username={p.tutor.user?.username}
                    />
                  </p>
                  <p className="muted">
                    {pairingScheduleText(p, scheduling("awaiting"), locale)}
                  </p>
                  <RoomAllocationStatus pairing={p} />
                </div>
              ))
            )}
          </div>
        </section>
      )}
      {(view === "all" || view === "attendance") && (
        <section className="card space-y-4 p-6">
          {view === "all" && (
            <h2 className="section-title">{t("attendance")}</h2>
          )}
          {shared.error ? (
            <InlineNotice
              tone="warning"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={shared.isFetching}
                  onClick={() => void shared.refetch()}
                >
                  {recovery("retry")}
                </Button>
              }
            >
              {t("feedbackVisibilityUnavailable")}
            </InlineNotice>
          ) : typeof shared.data === "boolean" ? (
            <p className="muted text-sm">
              {t(shared.data ? "sharedFeedback" : "privateFeedback")}
            </p>
          ) : (
            <p role="status" className="muted text-sm">
              {t("feedbackVisibilityLoading")}
            </p>
          )}
          {isInitialLoading ? (
            <div className="space-y-2" aria-hidden="true">
              <div className="h-20 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
              <div className="h-20 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
            </div>
          ) : (
            <>
              {!sessions.length && <p>{t("empty")}</p>}
              {sessions.map((row) => (
                <div
                  key={row.session.id}
                  className="rounded-lg border border-slate-200 p-4"
                >
                  <p className="font-medium">
                    {programFormat.dateTime(row.session.date, {
                      dateStyle: "medium",
                      timeZone: "UTC",
                    })}{" "}
                    · {row.session.pairing.subject} · {attendance(row.status)}
                  </p>
                  {row.absenceReason && (
                    <p className="muted mt-1 break-words text-sm">
                      {t("excuseReasonValue", { reason: row.absenceReason })}
                    </p>
                  )}
                  <FeedbackForm
                    sessionId={row.session.id}
                    initial={row.feedback}
                    readBlocked={readBlocked}
                  />
                </div>
              ))}
            </>
          )}
          <Pager
            label={t("attendance")}
            page={page}
            setPage={setPage}
            more={sessionsMore}
            disabled={isInitialLoading}
          />
          {selfExcuses.length > 0 && (
            <div className="space-y-3 border-t border-slate-200 pt-4">
              <h3 className="text-base font-semibold text-slate-900">
                {t("selfExcusedSessions")}
              </h3>
              {selfExcuses.map((excuse) => (
                <div
                  key={excuse.id}
                  className="space-y-1 rounded-lg border border-slate-200 p-4"
                >
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    <span>
                      {programFormat.dateTime(excuse.startsAt, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}{" "}
                      · {excuse.subjects.join(" + ")} · {excuse.tutorName}
                    </span>
                    <span
                      className={
                        excuse.status === "PENDING_TUTOR"
                          ? "badge-amber"
                          : excuse.status === "REJECTED"
                            ? "badge-red"
                            : "badge-slate"
                      }
                    >
                      {t(`selfExcuseStatus.${excuse.status}`)}
                    </span>
                  </p>
                  <p className="muted break-words text-sm">
                    {t("excuseReasonValue", { reason: excuse.reason })}
                  </p>
                  {excuse.reviewNote && (
                    <p className="muted break-words text-xs">
                      {t("selfExcuseReviewNote", { note: excuse.reviewNote })}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}
      {(view === "all" || view === "support") && (
        <>
          <section className="card space-y-4 p-6">
            <h2 className="section-title">{t("cards")}</h2>
            {isInitialLoading ? (
              <div className="space-y-2" aria-hidden="true">
                <div className="h-20 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
              </div>
            ) : (
              <>
                {!cards.length && <p className="muted">{t("empty")}</p>}
                {cards.map((card) => {
              const alreadyAppealed =
                card.hasExistingAppeal || acceptedAppeals.has(card.id);
              const canAppeal =
                !alreadyAppealed &&
                canSubmitCardAppeal({
                  reviewStatus: card.reviewStatus,
                  hasExistingAppeal: card.hasExistingAppeal,
                  deadline: card.deadline,
                  now: effectiveNow,
                });
              const formattedDeadline = programFormat.dateTime(card.deadline, {
                dateStyle: "medium",
                timeStyle: "short",
              });
              return (
                <div
                  key={card.id}
                  className="space-y-2 rounded-lg border border-slate-200 p-4"
                >
                  <p className="flex flex-wrap items-center gap-2 font-medium">
                    <span
                      className={
                        card.color === "RED" ? "badge-red" : "badge-amber"
                      }
                    >
                      {cardColor(card.color === "RED" ? "red" : "yellow")}
                    </span>
                    <span
                      className={
                        card.reviewStatus === "VALID"
                          ? "badge-green"
                          : card.reviewStatus === "INVALID"
                            ? "badge-slate"
                            : "badge-amber"
                      }
                    >
                      {cardStatus(card.reviewStatus)}
                    </span>
                  </p>
                  <p>{card.reason}</p>
                  {card.reviewStatus !== "INVALID" && !alreadyAppealed && (
                    <p className="muted text-xs">
                      {canAppeal
                        ? `${t("deadline")}: ${formattedDeadline}`
                        : t("appealDeadlinePassed", {
                            date: formattedDeadline,
                          })}
                    </p>
                  )}
                  {card.reviewStatus !== "INVALID" && (
                    <button
                      type="button"
                      className="btn-secondary mt-3"
                      disabled={
                        readBlocked || appeal.isPending || !canAppeal
                      }
                      onClick={() => {
                        if (readBlocked) return;
                        const liveNowMs = readClockNowMs();
                        if (
                          liveNowMs !== undefined &&
                          !canSubmitCardAppeal({
                            reviewStatus: card.reviewStatus,
                            hasExistingAppeal: card.hasExistingAppeal,
                            deadline: card.deadline,
                            now: new Date(liveNowMs),
                          })
                        ) {
                          syncClockNow();
                          return;
                        }
                        appeal.reset();
                        resetAppealValidation();
                        setAppealBody("");
                        setAppealingCard(card.id);
                      }}
                    >
                      {t("appeal")}
                    </button>
                  )}
                </div>
              );
            })}
              </>
            )}
            <Pager
              label={t("cards")}
              page={cardsPage}
              setPage={setCardsPage}
              more={cardsMore}
              disabled={isInitialLoading}
            />
          </section>
          <section className="card space-y-4 p-6">
            <h2 className="section-title">{t("appeals")}</h2>
            {isInitialLoading ? (
              <div className="space-y-2" aria-hidden="true">
                <div className="h-16 animate-pulse rounded-lg bg-slate-100 motion-reduce:animate-none" />
              </div>
            ) : !appeals.length ? (
              <p className="muted mt-2">{t("empty")}</p>
            ) : (
              <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
                {appeals.map((a) => (
                  <div key={a.id} className="space-y-1.5 py-3.5 last:pb-0">
                    <p>{a.body}</p>
                    <p className="muted">
                      <span
                        className={
                          a.state === "PENDING" ? "badge-amber" : "badge-slate"
                        }
                      >
                        {t(
                          a.state === "PENDING"
                            ? "pendingAppeals"
                            : "resolvedAppeals",
                        )}
                      </span>
                      {a.decision && <span className="ml-2">{a.decision}</span>}
                    </p>
                  </div>
                ))}
              </div>
            )}
            <Pager
              label={t("appeals")}
              page={appealsPage}
              setPage={setAppealsPage}
              more={appealsMore}
              disabled={isInitialLoading}
            />
          </section>
        </>
      )}
    </div>
  );
}
function FeedbackForm({
  sessionId,
  initial,
  readBlocked,
}: {
  sessionId: string;
  initial: { rating: number; body: string } | null;
  readBlocked: boolean;
}) {
  const t = useTranslations("workflows");
  const validation = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useLocale();
  const utils = api.useUtils();
  const fieldId = useId();
  const { formRef, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [errors, setErrors] = useState<{ rating?: boolean; body?: boolean }>(
    {},
  );
  const submitting = useRef(false);
  const dirty = useRef(false);
  const ratingRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const save = api.student.feedback.useMutation({
    onSuccess: () => {
      dirty.current = false;
      return utils.student.me.invalidate();
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  useEffect(() => {
    if (dirty.current) return;
    if (ratingRef.current) {
      ratingRef.current.value = String(initial?.rating ?? 4);
    }
    if (bodyRef.current) {
      bodyRef.current.value = initial?.body ?? "";
    }
  }, [initial?.rating, initial?.body]);
  const ratingErrorId = `${fieldId}-rating-error`;
  const bodyErrorId = `${fieldId}-body-error`;
  return (
    <details className="mt-3">
      <summary className="link cursor-pointer">{t("feedback")}</summary>
      <form
        ref={formRef}
        noValidate
        className="mt-3 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (readBlocked || save.isPending || submitting.current) return;
          const d = new FormData(e.currentTarget);
          const ratingRaw = formText(d, "rating").trim();
          const rating = Number(ratingRaw);
          const body = formText(d, "body");
          const ratingBad =
            !ratingRaw || !Number.isInteger(rating) || rating < 1 || rating > 5;
          const bodyBad = !body.trim();
          if (ratingBad || bodyBad) {
            setErrors({ rating: ratingBad, body: bodyBad });
            markAttempted();
            return;
          }
          setErrors({});
          resetValidation();
          submitting.current = true;
          save.mutate({
            sessionId,
            rating,
            body,
          });
        }}
      >
        {/* Freeze only this session's draft; uncontrolled fields survive failed saves and reads. */}
        <fieldset
          disabled={readBlocked || save.isPending}
          aria-busy={save.isPending}
          className="min-w-0 space-y-3"
          onChange={() => {
            dirty.current = true;
            // A receipt describes the submitted draft, not a later edit of these retained fields.
            if (!save.isPending && (save.isSuccess || save.error)) save.reset();
          }}
        >
          <div>
            <label className="block" htmlFor={`${fieldId}-rating`}>
              <span className="label">{t("rating")}</span>
              <input
                ref={ratingRef}
                id={`${fieldId}-rating`}
                className="input w-24"
                type="number"
                inputMode="numeric"
                name="rating"
                min={1}
                max={5}
                required
                aria-invalid={errors.rating ? true : undefined}
                aria-describedby={errors.rating ? ratingErrorId : undefined}
                defaultValue={initial?.rating ?? 4}
                onChange={() => {
                  if (errors.rating)
                    setErrors((prev) => ({ ...prev, rating: false }));
                }}
              />
            </label>
            <FieldError id={ratingErrorId}>
              {errors.rating ? validation("selectRating") : null}
            </FieldError>
          </div>
          <div>
            <label className="block" htmlFor={`${fieldId}-body`}>
              <span className="label">{t("body")}</span>
              <textarea
                ref={bodyRef}
                id={`${fieldId}-body`}
                name="body"
                defaultValue={initial?.body ?? ""}
                className="input w-full"
                maxLength={2000}
                required
                aria-invalid={errors.body ? true : undefined}
                aria-describedby={errors.body ? bodyErrorId : undefined}
                onChange={() => {
                  if (errors.body)
                    setErrors((prev) => ({ ...prev, body: false }));
                }}
              />
            </label>
            <FieldError id={bodyErrorId}>
              {errors.body ? validation("enterMessage") : null}
            </FieldError>
          </div>
          <button
            className="btn-primary"
            disabled={readBlocked || save.isPending}
          >
            {t("save")}
          </button>
        </fieldset>
        {save.isSuccess && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => save.reset?.()}
          >
            {t("saved")}
          </StatusToast>
        )}
        {save.error && (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => save.reset?.()}
          >
            {localizeClientError(
              save.error,
              locale,
              formatClientError(save.error, (key) =>
                errorRecovery(key.replace(/^errorRecovery\./, "")),
              ),
            )}
          </StatusToast>
        )}
      </form>
    </details>
  );
}
