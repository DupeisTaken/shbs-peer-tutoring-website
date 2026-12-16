"use client";

import { useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { ProfileDialog } from "./profile-dialog";
import { ContactSummary } from "./contact-summary";
import {
  AvailabilitySummary,
  type AvailabilitySlot,
} from "./availability-summary";
import { ArrowRightIcon, MailIcon } from "./icons";
import { Button } from "./ui/button";

export type RequestDetailsTriggerProps = {
  /** Student display name for the dialog title. */
  name: string;
  phone?: string | null;
  contact?: string | null;
  contactMissingPhone?: boolean | null;
  email?: string | null;
  /** Optional legacy email verification status shown inline inside the dialog. */
  emailStatus?: "verified" | "unverified" | "unknown" | null;
  slots: readonly AvailabilitySlot[];
  readOnly: boolean;
  /** Optional Submission snapshot shown at the top of Signup Details. */
  subjects?: readonly string[];
  gradeLevel?: string | null;
  sourceLabel?: string | null;
  submittedAt?: Date | string | null;
  editedAt?: Date | string | null;
  priorityAt?: Date | string | null;
  statusSummary?: string | null;
  /** Optional footer shortcuts (staff-only; closes this sheet before opening target). */
  onViewAccount?: () => void;
  onEditAnswers?: () => void;
};

/**
 * Compact header `Details` text-action trigger + lazy-mounted `ProfileDialog`
 * for inspecting a tutee's Submission, Contact, and Availability snapshot on
 * `/admin/requests` without crowding the matching cards. Observers (`readOnly`)
 * receive only non-PII Submission and Availability details.
 */
export function RequestContactTrigger({
  name,
  phone,
  contact,
  contactMissingPhone,
  email,
  emailStatus,
  slots,
  readOnly,
  subjects,
  gradeLevel,
  sourceLabel,
  submittedAt,
  editedAt,
  priorityAt,
  statusSummary,
  onViewAccount,
  onEditAnswers,
}: RequestDetailsTriggerProps) {
  const t = useTranslations();
  const format = useFormatter();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    email: string;
    state: "copied" | "error";
  } | null>(null);

  const trimmedEmail = !readOnly && email?.trim() ? email.trim() : null;
  const currentCopyState =
    trimmedEmail && copyFeedback?.email === trimmedEmail
      ? copyFeedback.state
      : null;

  const emailStatusText =
    !readOnly && emailStatus
      ? t("workflow.emailStatus", {
          status: t(
            emailStatus === "verified"
              ? "admin.requests.emailVerifiedShort"
              : emailStatus === "unverified"
                ? "admin.requests.emailUnverifiedShort"
                : "admin.requests.emailUnknownShort",
          ),
        })
      : null;

  const cleanSubjects = (subjects ?? []).filter((s) => s.trim().length > 0);
  const gradeAndSource = [
    gradeLevel?.trim()
      ? t("admin.requests.grade", { grade: gradeLevel.trim() })
      : null,
    sourceLabel?.trim() ? sourceLabel.trim() : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const formattedSubmitted = submittedAt
    ? format.dateTime(new Date(submittedAt), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;
  const formattedEdited = editedAt
    ? format.dateTime(new Date(editedAt), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;
  const formattedPriority = priorityAt
    ? format.dateTime(new Date(priorityAt), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;

  const hasSubmissionFacts = Boolean(
    cleanSubjects.length ||
    Boolean(gradeAndSource) ||
    Boolean(formattedSubmitted) ||
    Boolean(statusSummary?.trim()),
  );

  const showFooter = !readOnly && Boolean(onViewAccount ?? onEditAnswers);

  const openDialog = () => {
    openRef.current = true;
    setCopyFeedback(null);
    setOpen(true);
  };

  const closeDialog = () => {
    openRef.current = false;
    setOpen(false);
    setCopyFeedback(null);
  };

  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={openDialog}
        className="link focus-visible:ring-accent-500 -mx-1 inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8"
      >
        {t("admin.requests.details")}
      </button>
      {open && (
        <ProfileDialog
          size="compact"
          onClose={closeDialog}
          title={t("admin.requests.signupDetailsTitle", { name })}
        >
          <div className="space-y-5 text-sm">
            {hasSubmissionFacts && (
              <section className="min-w-0 space-y-2.5">
                <h3 className="text-sm font-semibold text-slate-900">
                  {t("admin.requests.submissionSection")}
                </h3>
                <dl className="grid grid-cols-1 gap-x-5 gap-y-2.5 sm:grid-cols-2">
                  {cleanSubjects.length > 0 && (
                    <div className="min-w-0">
                      <dt className="text-xs text-slate-500">
                        {t("admin.requests.subjectsRequested")}
                      </dt>
                      <dd className="mt-0.5 font-medium break-words text-slate-900">
                        {cleanSubjects.join(", ")}
                      </dd>
                    </div>
                  )}
                  {gradeAndSource && (
                    <div className="min-w-0">
                      <dt className="text-xs text-slate-500">
                        {t("admin.requests.gradeAndSource")}
                      </dt>
                      <dd className="mt-0.5 font-medium break-words text-slate-900">
                        {gradeAndSource}
                      </dd>
                    </div>
                  )}
                  {formattedSubmitted && (
                    <div className="min-w-0">
                      <dt className="text-xs text-slate-500">
                        {t("admin.requests.submittedLabel")}
                      </dt>
                      <dd className="mt-0.5 font-medium text-slate-900 tabular-nums">
                        {formattedSubmitted}
                        {formattedEdited && (
                          <span className="mt-0.5 block text-xs font-normal text-slate-500 tabular-nums">
                            {t("admin.requests.editedAtLabel", {
                              when: formattedEdited,
                            })}
                          </span>
                        )}
                        {formattedPriority && (
                          <span className="mt-0.5 block text-xs font-normal text-amber-800 tabular-nums">
                            {t("workflow.priorityReset", {
                              time: formattedPriority,
                            })}
                          </span>
                        )}
                      </dd>
                    </div>
                  )}
                  {statusSummary?.trim() && (
                    <div className="min-w-0">
                      <dt className="text-xs text-slate-500">
                        {t("admin.requests.statusLabel")}
                      </dt>
                      <dd className="mt-0.5 font-medium break-words text-slate-900">
                        {statusSummary}
                      </dd>
                    </div>
                  )}
                </dl>
              </section>
            )}

            {!readOnly && (
              <section
                className={
                  hasSubmissionFacts
                    ? "min-w-0 border-t border-slate-200/80 pt-4"
                    : "min-w-0"
                }
              >
                <ContactSummary
                  phone={phone}
                  contact={contact}
                  contactMissingPhone={contactMissingPhone}
                  density="relaxed"
                  emailRow={
                    trimmedEmail ? (
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="flex min-w-0 items-start gap-2 text-slate-800">
                            <MailIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
                            <span className="min-w-0 [overflow-wrap:anywhere] select-all">
                              {trimmedEmail}
                            </span>
                          </p>
                          <Button
                            type="button"
                            size="compact"
                            variant="secondary"
                            onClick={async () => {
                              try {
                                if (!navigator.clipboard)
                                  throw new Error("Clipboard unavailable");
                                await navigator.clipboard.writeText(
                                  trimmedEmail,
                                );
                                if (openRef.current) {
                                  setCopyFeedback({
                                    email: trimmedEmail,
                                    state: "copied",
                                  });
                                }
                              } catch {
                                if (openRef.current) {
                                  setCopyFeedback({
                                    email: trimmedEmail,
                                    state: "error",
                                  });
                                }
                              }
                            }}
                          >
                            {t("accountProfile.copyEmail")}
                          </Button>
                        </div>
                        {emailStatusText && (
                          <p className="pl-5.5 text-xs text-slate-600">
                            {emailStatusText}
                          </p>
                        )}
                        {currentCopyState && (
                          <p
                            role="status"
                            className="pl-5.5 text-xs text-slate-600"
                          >
                            {t(
                              currentCopyState === "copied"
                                ? "accountProfile.copied"
                                : "accountProfile.copyError",
                            )}
                          </p>
                        )}
                      </div>
                    ) : (
                      <p className="flex items-start gap-2 text-slate-600">
                        <MailIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
                        <span>{t("accountProfile.noEmail")}</span>
                      </p>
                    )
                  }
                />
              </section>
            )}

            <section
              className={
                !readOnly || hasSubmissionFacts
                  ? "border-t border-slate-200/80 pt-4"
                  : undefined
              }
            >
              <AvailabilitySummary
                slots={slots}
                heading={t("workflow.availability")}
                density="relaxed"
              />
            </section>

            {showFooter && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200/80 pt-3.5">
                {onViewAccount ? (
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => {
                      closeDialog();
                      onViewAccount();
                    }}
                    className="link focus-visible:ring-accent-500 -mx-1 inline-flex min-h-11 items-center gap-1 rounded-sm px-1 text-sm font-medium focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8"
                  >
                    <span>{t("admin.requests.viewAccount")}</span>
                    <ArrowRightIcon className="h-3.5 w-3.5 shrink-0" />
                  </button>
                ) : (
                  <span />
                )}
                {onEditAnswers && (
                  <Button
                    type="button"
                    size="compact"
                    variant="secondary"
                    aria-haspopup="dialog"
                    onClick={() => {
                      closeDialog();
                      onEditAnswers();
                    }}
                  >
                    {t("signupEditing.edit")}
                  </Button>
                )}
              </div>
            )}
          </div>
        </ProfileDialog>
      )}
    </>
  );
}
