"use client";

import { useId, useMemo } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { pairingScheduleText } from "~/lib/pairing-schedule";
import { formatWeekday, minToHm } from "~/lib/time";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { ParticipantName } from "~/app/_components/participant-name";
import {
  canReopenSubjectDrop,
  canRequestSubjectDrop,
  requiresQuarterWithdrawal,
} from "~/lib/subject-drop";
import {
  parseServerNowMs,
  useServerBoundaryClock,
} from "~/app/_components/use-server-clock";
import type { StudentRequest } from "./use-current-requests";

export function CurrentRequestCard({
  row,
  requestRef,
  context,
  multiple,
  readBlocked,
  subjectRefreshBlocked,
  actionAccepted,
  onEdit,
  onEditAvailability,
  onAction,
  onSubjectDrop,
  onSubjectReopen,
}: {
  row: StudentRequest;
  requestRef: (node: HTMLElement | null) => void;
  context: string;
  multiple: boolean;
  readBlocked: boolean;
  subjectRefreshBlocked: boolean;
  actionAccepted: boolean;
  onEdit: () => void;
  onEditAvailability: () => void;
  onAction: (kind: "RECALL" | "ABORT") => void;
  onSubjectDrop: (pairing: StudentRequest["pairings"][number]) => void;
  onSubjectReopen: (
    drop: NonNullable<StudentRequest["droppedSubjects"]>[number],
  ) => void;
}) {
  const format = useFormatter();
  const locale = useLocale();
  const t = useTranslations("workflow");
  const signupEditing = useTranslations("signupEditing");
  const tuteeAvailability = useTranslations("tuteePortal.availability");
  const appeals = useTranslations("signupAppeal");
  const scheduling = useTranslations("scheduling");
  const headingId = useId();
  const submissionId = useId();
  const abortPending = row.reviews.some(
    (r) => r.kind === "STUDENT_ABORT" && r.state === "PENDING",
  );
  const droppedSubjects = useMemo(
    () => row.droppedSubjects ?? [],
    [row.droppedSubjects],
  );
  const droppedSubjectIds = droppedSubjects.map((drop) => drop.subjectId);
  const dropBoundaries = useMemo(
    () =>
      droppedSubjects.flatMap((drop) => {
        if (!drop.reopenEligibleAt) return [];
        const ms = new Date(drop.reopenEligibleAt).getTime();
        return Number.isFinite(ms) ? [ms] : [];
      }),
    [droppedSubjects],
  );
  const clockNowMs = useServerBoundaryClock(
    parseServerNowMs(row.serverNow),
    dropBoundaries,
  );
  const effectiveNow = useMemo(
    () => (clockNowMs === undefined ? undefined : new Date(clockNowMs)),
    [clockNowMs],
  );
  const pendingDropSubjectIds = row.reviews.flatMap((review) => {
    if (review.kind !== "SUBJECT_DROP" || review.state !== "PENDING") return [];
    if (review.subjectId) return [review.subjectId];
    const matchedPairing = row.pairings.find(
      (pairing) => pairing.id === review.pairingId,
    );
    const matchedSubject = matchedPairing
      ? row.subjects.find((subject) => subject.name === matchedPairing.subject)
      : undefined;
    return matchedSubject ? [matchedSubject.id] : [];
  });
  const choiceIds = row.subjects.map((subject) => subject.id);
  const needsWithdrawal = requiresQuarterWithdrawal(row);
  return (
    <article
      ref={requestRef}
      className="space-y-4"
      aria-labelledby={headingId}
      aria-describedby={submissionId}
    >
      <div className="card space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="badge-green">{t("verified")}</span>
            {row.editedAt && <span className="badge-slate">{t("edited")}</span>}
            {row.priorityAt && (
              <span className="badge-amber">{t("priorityResetBadge")}</span>
            )}
          </div>
          <Button
            variant="secondary"
            size="compact"
            disabled={readBlocked}
            aria-label={
              multiple ? `${signupEditing("edit")} · ${context}` : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={onEdit}
          >
            {signupEditing("edit")}
          </Button>
        </div>
        <h3 id={headingId} tabIndex={-1} className="text-lg font-semibold">
          {row.subjects.map((s) => s.name).join(" · ")}
        </h3>
        {multiple && row.name && <p className="text-sm">{row.name}</p>}
        <div id={submissionId} className="space-y-1">
          {row.priorityAt && (
            <p className="text-sm font-medium text-amber-800">
              {t("priorityReset", {
                time: format.dateTime(new Date(row.priorityAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
          )}
          <p className="muted text-sm">
            {t("priority", {
              time: format.dateTime(new Date(row.submittedAt), {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })}
          </p>
        </div>
        {(row.canAppeal || row.appeal) && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                variant="secondary"
                size="compact"
                disabled={readBlocked}
                aria-label={
                  multiple ? `${appeals("staffTitle")} · ${context}` : undefined
                }
                aria-describedby={`${headingId} ${submissionId}`}
                onClick={onEdit}
              >
                {appeals("action")}
              </Button>
            }
          >
            <p className="font-semibold">{appeals("title")}</p>
            <p className="mt-1">
              {row.appeal
                ? appeals(
                    row.appeal.state === "PENDING"
                      ? "pending"
                      : row.appeal.state === "ACCEPTED"
                        ? "accepted"
                        : "rejected",
                  )
                : appeals("help")}
            </p>
          </InlineNotice>
        )}
        <div className="border-t border-slate-100 pt-4">
          <h4 className="font-semibold">{t("assignments")}</h4>
          {row.pairings.length ? (
            <ul className="mt-2 divide-y divide-slate-100">
              {row.pairings.map((p) => {
                const matchedSubject = row.subjects.find(
                  (subject) => subject.name === p.subject,
                );
                const dropPending = row.reviews.some(
                  (review) =>
                    review.kind === "SUBJECT_DROP" &&
                    review.state === "PENDING" &&
                    (review.pairingId === p.id ||
                      (review.subjectId != null &&
                        review.subjectId === matchedSubject?.id)),
                );
                const canDrop =
                  !abortPending &&
                  !dropPending &&
                  !!matchedSubject &&
                  canRequestSubjectDrop(choiceIds, matchedSubject.id, [
                    ...droppedSubjectIds,
                    ...pendingDropSubjectIds,
                  ]);
                return (
                  <li
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-1 last:pb-0"
                  >
                    <div className="min-w-0">
                      <span className="font-medium">{p.subject}</span> ·{" "}
                      <ParticipantName
                        name={p.tutor.englishName}
                        username={p.tutor.user?.username}
                      />{" "}
                      · {pairingScheduleText(p, scheduling("awaiting"), locale)}
                    </div>
                    {dropPending ? (
                      <span className="badge-amber">
                        {t("subjectDropPending")}
                      </span>
                    ) : canDrop ? (
                      <Button
                        variant="danger"
                        size="compact"
                        disabled={
                          readBlocked || actionAccepted || subjectRefreshBlocked
                        }
                        aria-label={t("dropSubjectAria", {
                          subject: p.subject,
                        })}
                        onClick={() => onSubjectDrop(p)}
                      >
                        {t("dropSubjectAction")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted mt-2">{t("waitingMatch")}</p>
          )}
          {droppedSubjects.length > 0 && (
            <div className="mt-4 space-y-2 border-t border-slate-100 pt-4">
              <h5 className="text-sm font-semibold">
                {t("droppedSubjectsHeading")}
              </h5>
              <ul className="divide-y divide-slate-100">
                {droppedSubjects.map((drop) => {
                  const cooldownEnded = canReopenSubjectDrop(
                    {
                      kind: "SUBJECT_DROP",
                      state: "APPROVED",
                      subjectId: drop.subjectId,
                      reopenEligibleAt: drop.reopenEligibleAt,
                      reopenedAt: null,
                    },
                    effectiveNow,
                  );
                  const reopenable = !abortPending && cooldownEnded;
                  return (
                    <li
                      key={drop.reviewId}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm first:pt-1 last:pb-0"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {drop.subjectName}
                          </span>
                          <span className="badge-slate">
                            {t("subjectDroppedBadge")}
                          </span>
                        </div>
                        <p className="muted text-xs">
                          {cooldownEnded
                            ? t(
                                abortPending
                                  ? "subjectDropReopenBlockedByAbort"
                                  : "subjectDropReopenReady",
                              )
                            : drop.reopenEligibleAt
                              ? t("subjectDropLockedUntil", {
                                  date: format.dateTime(
                                    new Date(drop.reopenEligibleAt),
                                    { dateStyle: "medium", timeStyle: "short" },
                                  ),
                                })
                              : t("subjectDropLockedGeneric")}
                        </p>
                      </div>
                      {reopenable && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={
                              readBlocked ||
                              actionAccepted ||
                              subjectRefreshBlocked
                            }
                            aria-label={t("reopenSubjectAria", {
                              subject: drop.subjectName,
                            })}
                            onClick={() => onSubjectReopen(drop)}
                          >
                            {t("reopenSubjectAction")}
                          </Button>
                          <Button
                            variant="secondary"
                            size="compact"
                            disabled={
                              readBlocked ||
                              actionAccepted ||
                              subjectRefreshBlocked
                            }
                            onClick={onEdit}
                          >
                            {t("changeSubjectAction")}
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </div>
      <section className="card space-y-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h4 className="font-semibold">{t("availability")}</h4>
          <Button
            variant="secondary"
            size="compact"
            disabled={readBlocked}
            aria-label={
              multiple ? `${tuteeAvailability("edit")} · ${context}` : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={onEditAvailability}
          >
            {tuteeAvailability("edit")}
          </Button>
        </div>
        <p className="muted text-sm">{tuteeAvailability("cardHelp")}</p>
        <ul className="grid gap-2 text-sm sm:grid-cols-2">
          {row.slots.map((slot) => (
            <li key={slot.id}>
              {formatWeekday(slot.dayOfWeek, locale)} {minToHm(slot.startMin)}–
              {minToHm(slot.endMin)}
            </li>
          ))}
        </ul>
      </section>
      <section data-tone="warning" className="card warning-surface p-6">
        <h4 className="font-semibold">{t("participation")}</h4>
        <p className="mt-2 text-sm text-slate-600">
          {t(needsWithdrawal ? "abortHelp" : "recallHelp")}
        </p>
        {abortPending ? (
          <p
            role="status"
            tabIndex={-1}
            data-withdrawal-status
            className="mt-3 font-medium"
          >
            {t("abortPending")}
          </p>
        ) : (
          <button
            type="button"
            className="btn-danger btn-sm mt-4"
            disabled={readBlocked || actionAccepted}
            aria-label={
              multiple
                ? `${t(needsWithdrawal ? "applyAbort" : "recall")} · ${context}`
                : undefined
            }
            aria-describedby={`${headingId} ${submissionId}`}
            onClick={() => onAction(needsWithdrawal ? "ABORT" : "RECALL")}
          >
            {t(needsWithdrawal ? "applyAbort" : "recall")}
          </button>
        )}
      </section>
    </article>
  );
}
