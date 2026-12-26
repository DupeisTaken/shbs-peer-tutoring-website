"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useFormatter, useTimeZone, useTranslations } from "next-intl";
import { parseProgramDateTime, programDateTimeInput } from "~/lib/program-time";
import { TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE } from "~/lib/tutor-promotion";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Modal, useDialogPending } from "./ui/modal";
import { FormSection, InlineNotice } from "./ui/patterns";
import { useActionReview } from "./ui/action-review";

export type InterviewApprovalSubjectIntent = {
  subjectId?: string;
  taken?: boolean;
  grade?: string | null;
  subject: {
    id?: string;
    name: string;
    active?: boolean;
    level?: { name: string; active?: boolean } | null;
  };
};
export type InterviewApprovalEvidence = {
  id: string;
  name: string;
  type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
  updatedAt: Date;
  panel: { tutorId: string; name: string; attended: boolean }[];
  interviewCompletedAt: Date | null;
  interviewDurationMin: number | null;
  subjectIntents?: InterviewApprovalSubjectIntent[];
};
export type InterviewApprovalInput = {
  comment: string;
  expectedUpdatedAt: Date;
  retainRecordedService?: true;
  approvedSubjectIds?: string[];
  completion: {
    completedAt: Date;
    durationMin: number;
    attendedTutorIds: string[];
  };
};
export type InterviewApprovalDraft = {
  evidence: InterviewApprovalEvidence;
  comment: string;
  date: string;
  duration: string;
  attended: string[];
  approvedSubjectIds?: string[];
};

type EligibleSubject = {
  id: string;
  name: string;
  grade: string | null;
};

function eligibleInitialSubjects(
  record: InterviewApprovalEvidence,
): EligibleSubject[] {
  if (record.type !== "INITIAL" || !record.subjectIntents?.length) return [];
  const seen = new Set<string>();
  const subjects: EligibleSubject[] = [];
  for (const intent of record.subjectIntents) {
    const id = intent.subjectId ?? intent.subject.id;
    if (!id || seen.has(id)) continue;
    if (
      intent.subject.active === false ||
      intent.subject.level?.active === false
    )
      continue;
    seen.add(id);
    subjects.push({
      id,
      name: intent.subject.name,
      grade: intent.grade ?? null,
    });
  }
  return subjects;
}

/** Each caller owns authorization and the mutation. This shared interview feature
 * owns a captured evidence draft; votes never imply physical attendance. */
export function InterviewApprovalDialog({
  evidence,
  initialComment,
  initialEvidence,
  initialDraft,
  authorized,
  canApprove,
  canRetrySubmitted = false,
  commit,
  refresh,
  reload,
  onClose,
}: {
  evidence: InterviewApprovalEvidence;
  initialComment: string;
  initialEvidence?: InterviewApprovalEvidence;
  initialDraft?: InterviewApprovalDraft;
  authorized: boolean;
  canApprove: boolean;
  /** Only an already submitted payload may replay against a now-accepted record. */
  canRetrySubmitted?: boolean;
  commit: (input: InterviewApprovalInput) => Promise<unknown>;
  refresh: () => Promise<unknown>;
  reload: () => Promise<InterviewApprovalEvidence>;
  onClose: (draft?: InterviewApprovalDraft) => void;
}) {
  const t = useTranslations("interviewApproval");
  const all = useTranslations();
  const format = useFormatter();
  const timeZone = useTimeZone();
  const formId = useId();
  const createDraft = (
    record: InterviewApprovalEvidence,
    comment: string,
  ): InterviewApprovalDraft => {
    const subjects = eligibleInitialSubjects(record);
    return {
      evidence: record,
      comment,
      date: record.interviewCompletedAt
        ? programDateTimeInput(record.interviewCompletedAt, timeZone)
        : "",
      duration:
        record.interviewDurationMin === null
          ? ""
          : String(record.interviewDurationMin),
      attended: record.interviewCompletedAt
        ? record.panel
            .filter((person) => person.attended)
            .map((person) => person.tutorId)
        : [],
      ...(subjects.length > 0
        ? { approvedSubjectIds: subjects.map((subject) => subject.id) }
        : {}),
    };
  };
  const [draft, setDraft] = useState(
    () =>
      initialDraft ?? createDraft(initialEvidence ?? evidence, initialComment),
  );
  const [error, setError] = useState("");
  const [commitAttempted, setCommitAttempted] = useState(false);
  const {
    formRef: validationFormRef,
    attempted: validationAttempted,
    markAttempted: markValidationAttempted,
    resetValidation,
  } = useFormValidation<HTMLFormElement>();
  const [reloading, setReloading] = useState(false);
  const [saved, setSaved] = useState(false);
  // State owns rendered immutable evidence; the ref only guards event-time replay.
  const [submittedSnapshot, setSubmittedSnapshot] =
    useState<InterviewApprovalInput | null>(null);
  const submittedNow = useRef<InterviewApprovalInput | null>(null);
  const review = useActionReview();
  const permission = useRef({ authorized, canApprove, canRetrySubmitted });
  useLayoutEffect(() => {
    permission.current = { authorized, canApprove, canRetrySubmitted };
  }, [authorized, canApprove, canRetrySubmitted]);
  const reloadInFlight = useRef(false);
  const writing = useRef(false);
  const finished = useRef(false);
  const finish = () => {
    if (!finished.current) {
      finished.current = true;
      onClose();
    }
  };
  const recorded = !!draft.evidence.interviewCompletedAt;
  // Recorded qualification approval grants eligibility without a service write;
  // its instructions and receipt must describe that same retained-service mode.
  const retainRecordedService = recorded && draft.evidence.type !== "INITIAL";
  const retryOnly = !canApprove && canRetrySubmitted && !!submittedSnapshot;
  const canSubmit = canApprove || retryOnly;
  // A delayed ACCEPTED read may arrive after the user edited a failed draft.
  // Both fields and review must show the exact replay, never those later edits.
  const visibleDraft =
    retryOnly && submittedSnapshot
      ? {
          ...draft,
          comment: submittedSnapshot.comment,
          date: programDateTimeInput(
            submittedSnapshot.completion.completedAt,
            timeZone,
          ),
          duration: String(submittedSnapshot.completion.durationMin),
          attended: submittedSnapshot.completion.attendedTutorIds,
          approvedSubjectIds: submittedSnapshot.approvedSubjectIds ?? [],
        }
      : draft;
  const hours = Number(visibleDraft.duration) / 60;
  const number = (value: number) =>
    format.number(value, { maximumFractionDigits: 4 });
  const update = (values: Partial<InterviewApprovalDraft>) =>
    setDraft((current) => ({ ...current, ...values }));

  const revokeReview = review.revoke;
  useEffect(() => {
    if (!authorized) revokeReview();
  }, [authorized, revokeReview]);

  const reloadDraft = async () => {
    if (reloadInFlight.current || review.busy) return;
    reloadInFlight.current = true;
    setReloading(true);
    setError("");
    try {
      const current = await reload();
      setDraft(createDraft(current, ""));
      setCommitAttempted(false);
      resetValidation();
      submittedNow.current = null;
      setSubmittedSnapshot(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("unavailable"));
    } finally {
      reloadInFlight.current = false;
      setReloading(false);
    }
  };
  const openReview = () => {
    if (
      !authorized ||
      !canSubmit ||
      saved ||
      reloading ||
      review.blocked(evidence.id)
    )
      return;
    setError("");
    try {
      // Preserve seconds/milliseconds on recorded evidence instead of reparsing
      // the minute-precision display and accidentally requesting a correction.
      const input: InterviewApprovalInput =
        retryOnly && submittedSnapshot
          ? submittedSnapshot
          : {
              comment: draft.comment.trim(),
              expectedUpdatedAt: draft.evidence.updatedAt,
              ...(retainRecordedService
                ? { retainRecordedService: true as const }
                : {}),
              ...(draft.evidence.type === "INITIAL" &&
              (draft.approvedSubjectIds?.length ?? 0) > 0
                ? { approvedSubjectIds: [...(draft.approvedSubjectIds ?? [])] }
                : {}),
              completion: {
                completedAt:
                  draft.evidence.interviewCompletedAt ??
                  parseProgramDateTime(draft.date, timeZone),
                durationMin: Number(draft.duration),
                attendedTutorIds: [...draft.attended],
              },
            };
      const { completedAt, durationMin, attendedTutorIds } = input.completion;
      if (
        !Number.isFinite(completedAt.getTime()) ||
        completedAt > new Date() ||
        !Number.isInteger(durationMin) ||
        durationMin < 1 ||
        durationMin > 480 ||
        (!input.retainRecordedService && !attendedTutorIds.length) ||
        !input.comment
      ) {
        throw new Error(all("interviewReview.invalidEvidence"));
      }
      resetValidation();
      const selectedSubjects =
        draft.evidence.type === "INITIAL"
          ? eligibleInitialSubjects(draft.evidence).filter((subject) =>
              (input.approvedSubjectIds ?? []).includes(subject.id),
            )
          : [];
      review.open({
        key: evidence.id,
        title: t("title", { name: draft.evidence.name }),
        description: t(
          retainRecordedService
            ? "effectsRetained"
            : draft.evidence.type === "INITIAL"
              ? "effectsInitial"
              : "effectsQualification",
        ),
        confirmLabel: t(
          retainRecordedService ? "confirmRetained" : "confirm",
        ),
        confirmVariant: "primary",
        details: (
          <div className="space-y-3 text-sm">
            <p>
              {all("interviewReview.reviewDate", {
                date: format.dateTime(completedAt, {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
                minutes: durationMin,
              })}
            </p>
            {selectedSubjects.length > 0 && (
              <p>
                {t("subjectsReview", {
                  subjects: selectedSubjects
                    .map((subject) => subject.name)
                    .join(", "),
                })}
              </p>
            )}
            <p className="break-words whitespace-pre-wrap">{input.comment}</p>
            {recorded && (
              <InlineNotice>
                {t(
                  input.retainRecordedService ? "retainedService" : "recorded",
                )}
              </InlineNotice>
            )}
            {!input.retainRecordedService && (
              <>
                <ul className="space-y-2">
                  {draft.evidence.panel
                    .filter((person) =>
                      attendedTutorIds.includes(person.tutorId),
                    )
                    .map((person) => (
                      <li
                        key={person.tutorId}
                        className="flex flex-wrap justify-between gap-2 border-b border-slate-100 py-2"
                      >
                        <span>{person.name}</span>
                        <span>
                          {all("interviewReview.credit", {
                            hours: number(durationMin / 60),
                          })}
                        </span>
                      </li>
                    ))}
                </ul>
                <p className="font-semibold">
                  {all("interviewReview.total", {
                    hours: number((durationMin / 60) * attendedTutorIds.length),
                  })}
                </p>
              </>
            )}
          </div>
        ),
        commit: async () => {
          // A lost response may be followed by an ACCEPTED cache update. Permit
          // only the exact captured replay; the server verifies its no-op result.
          if (
            !permission.current.authorized ||
            (!permission.current.canApprove &&
              !(
                permission.current.canRetrySubmitted &&
                submittedNow.current === input
              ))
          )
            throw new Error(t("unavailable"));
          writing.current = true;
          submittedNow.current = input;
          setSubmittedSnapshot(input);
          setCommitAttempted(true);
          try {
            const result = await commit(input);
            setSaved(true);
            return result;
          } catch (caught) {
            writing.current = false;
            throw caught;
          }
        },
        refresh: async () => {
          try {
            await refresh();
            // The caller keeps a saved receipt; releasing its retained row only
            // after every read succeeds also handles the closed inline recovery.
            finish();
          } finally {
            writing.current = false;
          }
        },
        renderResult: () => (
          <p>{t(retainRecordedService ? "savedRetained" : "saved")}</p>
        ),
        // This refusal belongs to promotion, not the review framework. Keep the
        // failed evidence editable while explaining the independent Head action.
        renderError: (message) =>
          message === TUTOR_ACCESS_REVOKED_PROMOTION_MESSAGE
            ? t("tutoringAccessRevoked")
            : message,
      });
    } catch (caught) {
      markValidationAttempted();
      setError(
        caught instanceof Error
          ? caught.message
          : all("interviewReview.invalidEvidence"),
      );
    }
  };
  const closeEditor = () => {
    if (!review.busy && !writing.current && !reloadInFlight.current)
      onClose(draft);
  };
  if (!authorized) return null;
  return (
    <>
      {!saved && (
        <Modal
          wide
          title={t("title", { name: draft.evidence.name })}
          description={t(retainRecordedService ? "helpRetained" : "help")}
          busy={review.busy || reloading}
          onClose={closeEditor}
          footer={
            <>
              <Button onClick={closeEditor}>{all("common.cancel")}</Button>
              <Button
                variant="primary"
                type="submit"
                form={formId}
                disabled={!canSubmit}
              >
                {t(retainRecordedService ? "reviewRetained" : "review")}
              </Button>
            </>
          }
        >
          <form
            ref={validationFormRef}
            id={formId}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              openReview();
            }}
          >
            <ApprovalFields
              draft={visibleDraft}
              update={update}
              recorded={recorded}
              retainRecordedService={retainRecordedService}
              retryOnly={retryOnly}
              showValidation={validationAttempted}
            />
          </form>
          {!retainRecordedService &&
            !!visibleDraft.duration &&
            Number.isFinite(hours) && (
              <p className="my-3 text-sm font-semibold">
                {t("hours", {
                  minutes: Number(visibleDraft.duration),
                  hours: number(hours),
                })}
              </p>
            )}
          {recorded && (
            <InlineNotice>
              {t(retainRecordedService ? "retainedService" : "recorded")}
            </InlineNotice>
          )}
          {!canSubmit && (
            <InlineNotice tone="warning">{t("waitingVotes")}</InlineNotice>
          )}
          {!retryOnly &&
            (commitAttempted ||
              draft.evidence.updatedAt.getTime() !==
                evidence.updatedAt.getTime()) && (
              <InlineNotice tone="warning">
                {/* Keep the explicit replace-draft action from squeezing long
                    translated recovery guidance into a narrow mobile column. */}
                <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="min-w-0 sm:flex-1">{t("changed")}</p>
                  <Button
                    className="max-w-full whitespace-normal sm:shrink-0"
                    disabled={reloading}
                    onClick={() => void reloadDraft()}
                  >
                    {t("reload")}
                  </Button>
                </div>
              </InlineNotice>
            )}
          {error && (
            <InlineNotice tone="error" announcement="alert">
              {error}
            </InlineNotice>
          )}
        </Modal>
      )}
      {review.dialog}
    </>
  );
}

function ApprovalFields({
  draft,
  update,
  recorded,
  retainRecordedService,
  retryOnly,
  showValidation,
}: {
  draft: InterviewApprovalDraft;
  update: (values: Partial<InterviewApprovalDraft>) => void;
  recorded: boolean;
  retainRecordedService: boolean;
  retryOnly: boolean;
  showValidation: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const timeZone = useTimeZone();
  const fieldId = useId();
  // Read ancestor/nested pending state without registering that aggregate again.
  const busy = useDialogPending(false);
  const dateMissing = !recorded && !draft.date.trim();
  const dateInvalidRange =
    !recorded &&
    !dateMissing &&
    (() => {
      try {
        const parsed = parseProgramDateTime(draft.date, timeZone);
        return !Number.isFinite(parsed.getTime()) || parsed > new Date();
      } catch {
        return true;
      }
    })();
  const dateInvalid = dateMissing || dateInvalidRange;
  const durationNum = Number(draft.duration);
  const durationMissing = !recorded && !draft.duration.trim();
  const durationInvalidRange =
    !recorded &&
    !durationMissing &&
    (!Number.isInteger(durationNum) || durationNum < 1 || durationNum > 480);
  const durationInvalid = durationMissing || durationInvalidRange;
  const attendedInvalid =
    !recorded && !retainRecordedService && draft.attended.length === 0;
  const commentInvalid = !draft.comment.trim();
  const initialSubjects = eligibleInitialSubjects(draft.evidence);
  return (
    <FormSection
      title={t("interviewReview.evidence")}
      busy={busy}
      disabled={retryOnly}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="block">
            <span className="label">{t("workflows.interviewComplete")}</span>
            <input
              data-dialog-autofocus
              required
              type="datetime-local"
              className="input w-full"
              aria-invalid={showValidation && dateInvalid ? true : undefined}
              aria-describedby={
                showValidation && dateInvalid ? `${fieldId}-date-err` : undefined
              }
              value={draft.date}
              disabled={recorded || busy}
              onChange={(event) => update({ date: event.target.value })}
            />
          </label>
          <FieldError id={`${fieldId}-date-err`}>
            {showValidation && dateInvalid
              ? dateMissing
                ? validationText("selectDate")
                : validationText("enterPastDate")
              : null}
          </FieldError>
        </div>
        <div>
          <label className="block">
            <span className="label">{t("workflows.duration")}</span>
            <input
              required
              type="number"
              inputMode="numeric"
              min={1}
              max={480}
              step={1}
              className="input w-full"
              aria-invalid={showValidation && durationInvalid ? true : undefined}
              aria-describedby={
                showValidation && durationInvalid
                  ? `${fieldId}-duration-err`
                  : undefined
              }
              value={draft.duration}
              disabled={recorded || busy}
              onChange={(event) => update({ duration: event.target.value })}
            />
          </label>
          <FieldError id={`${fieldId}-duration-err`}>
            {showValidation && durationInvalid
              ? durationMissing
                ? validationText("requiredField")
                : validationText("enterDurationRange", { min: 1, max: 480 })
              : null}
          </FieldError>
        </div>
      </div>
      {/* Current panel membership cannot reconstruct all original attendees after
          repair. The server validates the preserved source ledger separately. */}
      {!retainRecordedService && (
        <fieldset
          disabled={recorded || busy}
          data-invalid={showValidation && attendedInvalid ? "true" : undefined}
          className={
            showValidation && attendedInvalid
              ? "field-group-invalid"
              : undefined
          }
        >
          <legend className="label">{t("workflows.attended")}</legend>
          <p className="muted mb-2 text-sm">
            {t("interviewApproval.attendanceHelp")}
          </p>
          <div className="space-y-1">
            {draft.evidence.panel.map((person) => (
              <label
                key={person.tutorId}
                className="flex min-h-11 items-center gap-2 lg:min-h-8"
              >
                <input
                  type="checkbox"
                  checked={draft.attended.includes(person.tutorId)}
                  onChange={(event) =>
                    update({
                      attended: event.target.checked
                        ? [...draft.attended, person.tutorId]
                        : draft.attended.filter((id) => id !== person.tutorId),
                    })
                  }
                />
                {person.name}
              </label>
            ))}
          </div>
          <FieldError id={`${fieldId}-attended-err`}>
            {showValidation && attendedInvalid
              ? validationText("selectOption")
              : null}
          </FieldError>
        </fieldset>
      )}
      {initialSubjects.length > 0 && (
        <fieldset disabled={busy}>
          <legend className="label">{t("interviewApproval.subjectsLabel")}</legend>
          <p className="muted mb-2 text-sm">
            {t("interviewApproval.subjectsHelp")}
          </p>
          <div className="space-y-1">
            {initialSubjects.map((subject) => (
              <label
                key={subject.id}
                className="flex min-h-11 items-center gap-2 lg:min-h-8"
              >
                <input
                  type="checkbox"
                  checked={(draft.approvedSubjectIds ?? []).includes(
                    subject.id,
                  )}
                  onChange={(event) => {
                    const current = draft.approvedSubjectIds ?? [];
                    update({
                      approvedSubjectIds: event.target.checked
                        ? [...current, subject.id]
                        : current.filter((id) => id !== subject.id),
                    });
                  }}
                />
                <span>{subject.name}</span>
                {subject.grade && (
                  <span className="badge-slate text-xs">{subject.grade}</span>
                )}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div>
        <label className="block">
          <span className="label">{t("qualificationRequests.decisionNote")}</span>
          <textarea
            required
            maxLength={500}
            className="textarea w-full"
            aria-invalid={showValidation && commentInvalid ? true : undefined}
            aria-describedby={
              showValidation && commentInvalid
                ? `${fieldId}-comment-err`
                : undefined
            }
            value={draft.comment}
            onChange={(event) => update({ comment: event.target.value })}
          />
        </label>
        <FieldError id={`${fieldId}-comment-err`}>
          {showValidation && commentInvalid
            ? validationText("enterReason")
            : null}
        </FieldError>
      </div>
    </FormSection>
  );
}
