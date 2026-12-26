"use client";

import { memo, useCallback, useId, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import type { AssignmentMatchingContext } from "~/app/_components/qualified-tutor-select";
import { Button } from "~/app/_components/ui/button";
import { useReadOnly } from "~/app/_components/read-only";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { SignupSourceBadge } from "~/app/_components/signup-source-badge";
import {
  DisclosureIcon,
  FlagIcon,
  MailIcon,
  PencilIcon,
  UserIcon,
  WarningIcon,
} from "~/app/_components/icons";
import {
  ActionMenu,
  type ActionMenuItem,
} from "~/app/_components/ui/action-menu";
import { RequestContactTrigger } from "~/app/_components/request-contact-dialog";
import { RequestAccountDialog } from "~/app/_components/request-account-dialog";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";
import { useStudentRequestInvalidity } from "~/app/_components/request-invalidity-controls";
import {
  InvalidityBadge,
  InvalidityNotice,
} from "~/app/_components/request-invalidity";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import {
  DynamicChunkBoundary,
  DynamicLoadingStatus,
} from "~/app/_components/ui/dynamic-boundary";
import { signupSourceLabel } from "~/lib/signup-request-groups";
import { canReopenSubjectDrop } from "~/lib/subject-drop";
import {
  parseServerNowMs,
  useServerBoundaryClock,
} from "~/app/_components/use-server-clock";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { AssignedSubject, Assignment } from "./request-assignment";
import type {
  AssignmentEntry,
  ResendFeedback,
  Row,
  Tutor,
} from "./board-types";

const createSignupEditorForm = () =>
  dynamic(
    () =>
      import("~/app/_components/student-signup-editor").then(
        (module) => module.SignupEditorForm,
      ),
    { loading: (props) => <DynamicLoadingStatus {...props} /> },
  );
const InitialSignupEditorForm = createSignupEditorForm();

/** Staff-only header menu for self-service signup requests. Mounted strictly
 * when `!readOnly` so observer views never construct private mutation hooks. */
function SurveyStaffActionMenu({
  row,
  displayName,
  management,
  coordinator,
  onOpenAccount,
  onEditAnswers,
  onResendFeedback,
}: {
  row: Row;
  displayName: string;
  management: boolean;
  coordinator: boolean;
  onOpenAccount: () => void;
  onEditAnswers: () => void;
  onResendFeedback: (feedback: ResendFeedback | null) => void;
}) {
  const requests = useTranslations("admin.requests");
  const editing = useTranslations("signupEditing");
  const utils = api.useUtils();
  const resend = api.studentWorkflow.resend.useMutation({
    onMutate: () => onResendFeedback(null),
    onSuccess: (data) => {
      onResendFeedback({ kind: data.emailSent ? "sent" : "failed" });
      void utils.studentWorkflow.adminRequests.invalidate();
    },
    onError: (error) =>
      onResendFeedback({ kind: "error", message: error.message }),
  });
  const invalidityAction = useStudentRequestInvalidity({
    record: row,
    name: displayName,
    canFlag: row.state === "OPEN" || row.isInvalid,
    coordinator,
  });

  const menuItems: ActionMenuItem[] = [
    {
      id: "view-account",
      label: requests("viewAccount"),
      icon: <UserIcon className="h-3.5 w-3.5" />,
      opensDialog: true,
      onSelect: onOpenAccount,
    },
    ...(row.state === "OPEN" && !row.confirmedAt
      ? [
          {
            id: "resend-setup",
            label: requests("resendSetupLink"),
            icon: <MailIcon className="h-3.5 w-3.5" />,
            disabled: resend.isPending || row.isInvalid,
            onSelect: () => resend.mutate({ id: row.id }),
          },
        ]
      : []),
    ...(management
      ? [
          {
            id: "edit-answers",
            label: editing("edit"),
            icon: <PencilIcon className="h-3.5 w-3.5" />,
            opensDialog: true,
            onSelect: onEditAnswers,
          },
        ]
      : []),
    ...(invalidityAction
      ? [
          {
            id: "flag-invalid",
            label: invalidityAction.label,
            icon: <FlagIcon className="h-3.5 w-3.5" />,
            separatorBefore: true,
            opensDialog: true,
            onSelect: invalidityAction.open,
          },
        ]
      : []),
  ];

  return (
    <ActionMenu
      label={requests("actions")}
      ariaLabel={`${requests("actions")}: ${displayName}`}
      items={menuItems}
    />
  );
}

export const RequestCard = memo(function RequestCard({
  row,
  tutors,
  tutorOptionLabel,
  order,
  matchingContext,
  returnFocusFallback,
  accountRole,
}: {
  row: Row;
  tutors: Tutor[];
  tutorOptionLabel: (id: string) => string;
  order: number;
  matchingContext?: AssignmentMatchingContext;
  returnFocusFallback?: () => HTMLElement | null;
  accountRole: string | undefined;
}) {
  const format = useFormatter();
  const locale = useSafeLocale();
  const t = useTranslations("workflow");
  const requests = useTranslations("admin.requests");
  const editing = useTranslations("signupEditing");
  const survey = useTranslations("survey");
  const appeals = useTranslations("signupAppeal");
  const names = useTranslations("participantNames");
  const errorRecovery = useTranslations("errorRecovery");
  const displayName = participantNameLabel(
    row.name,
    row.username,
    names("unnamed"),
  );
  const readOnly = useReadOnly();
  const missingPhone =
    !readOnly &&
    !row.phone?.trim() &&
    Boolean(
      row.contactMissingPhone ??
      contactPreferenceMissingPhone(row.contact, row.phone),
    );
  const [editRiskOpen, setEditRiskOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [resendFeedback, setResendFeedback] = useState<ResendFeedback | null>(
    null,
  );
  const detailsId = useId();
  const choicesId = useId();
  const droppedSubjects = useMemo(
    () => row.droppedSubjects ?? [],
    [row.droppedSubjects],
  );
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
  const activeSubjects = row.subjects.filter(
    (subject) =>
      !droppedSubjects.some(
        (drop) =>
          drop.subjectId === subject.id || drop.subjectName === subject.name,
      ),
  );
  const fulfilled =
    row.state === "OPEN" &&
    activeSubjects.length > 0 &&
    activeSubjects.every((subject) =>
      row.pairings.some((pairing) => pairing.subject === subject.name),
    );
  const [collapsed, setCollapsed] = useState(fulfilled);
  const [previousFulfilled, setPreviousFulfilled] = useState(fulfilled);
  // Close only on the fulfillment transition; reopening survives background reads.
  if (previousFulfilled !== fulfilled) {
    setPreviousFulfilled(fulfilled);
    if (fulfilled) setCollapsed(true);
  }
  // Fresh write feedback must remain discoverable even after automatic collapse.
  const revealDetails = useCallback(() => setCollapsed(false), []);
  const management =
    !!accountRole && ["HEAD", "ADMIN", "COORDINATOR"].includes(accountRole);
  const statusSummary = [
    survey(row.confirmedAt ? "requestConfirmed" : "requestIncomplete"),
    row.isInvalid ? requests("statusInvalid") : null,
    row.state !== "OPEN"
      ? row.state === "INVALID_REJECTED"
        ? appeals("rejectedTitle")
        : t(`state.${row.state}`)
      : null,
    row.editedAt ? t("edited") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // Subject controllers survive assignment arrival; pairing controllers survive
  // edited choices regrouping. Keep both in one flat keyed list so neither an
  // admitted review nor an accepted write's delivery/recovery state is discarded.
  const assignmentEntries: AssignmentEntry[] =
    row.subjects.flatMap<AssignmentEntry>((subject) => {
      const pairings = row.pairings.filter(
        (pairing) => pairing.subject === subject.name,
      );
      const drop = droppedSubjects.find(
        (entry) =>
          entry.subjectId === subject.id || entry.subjectName === subject.name,
      );
      if (drop && pairings.length === 0) {
        return [{ kind: "dropped", subject, drop }];
      }
      return [
        { kind: "subject", subject, assigned: pairings.length > 0 },
        ...pairings.map((pairing) => ({ kind: "assigned" as const, pairing })),
      ];
    });
  assignmentEntries.push(
    ...row.pairings
      .filter(
        (pairing) =>
          !row.subjects.some((subject) => subject.name === pairing.subject),
      )
      .map((pairing) => ({ kind: "assigned" as const, pairing })),
  );
  return (
    <article
      id={`request-survey-${row.id}`}
      className={`card scroll-mt-6 overflow-hidden ${fulfilled ? "bg-slate-50/70" : ""}`}
    >
      <header className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 md:flex-row md:items-center md:justify-between md:gap-4 lg:py-4">
        <div className="min-w-0 flex-1">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-1">
            <Button
              variant="ghost"
              size="compact"
              className="-ms-2.5 shrink-0 px-0 lg:-ms-2 lg:min-h-8 lg:min-w-8 [&>span]:text-slate-600"
              aria-expanded={!collapsed}
              aria-controls={`${detailsId} ${choicesId}`}
              aria-label={requests(collapsed ? "expand" : "collapse")}
              onClick={() => setCollapsed((current) => !current)}
            >
              <DisclosureIcon open={!collapsed} />
            </Button>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 pt-2.5 pb-0.5 lg:min-h-8 lg:py-0">
              <span className="text-sm font-semibold text-slate-600 tabular-nums">
                #{order}
              </span>
              <h3 className="text-[15px] leading-snug font-semibold break-words text-slate-900">
                <ParticipantName name={row.name} username={row.username} />
              </h3>
              {row.gradeLevel && (
                <span className="text-sm font-normal text-slate-600">
                  · {requests("grade", { grade: row.gradeLevel })}
                </span>
              )}
              {fulfilled && (
                <span className="badge-green text-green-800">
                  {requests("fulfilled")}
                </span>
              )}
              {/* confirmedAt records final account review, not intermediate mailbox proof. */}
              <span className={row.confirmedAt ? "badge-green" : "badge-amber"}>
                {survey(
                  row.confirmedAt ? "requestConfirmed" : "requestIncomplete",
                )}
              </span>
              {row.isInvalid && <InvalidityBadge />}
              {row.priorityAt && (
                <span className="badge-amber">{t("priorityResetBadge")}</span>
              )}
              <SignupSourceBadge source="SELF_SERVICE" />
              {row.state !== "OPEN" && (
                <span className="badge-slate">
                  {row.state === "INVALID_REJECTED"
                    ? appeals("rejectedTitle")
                    : t(`state.${row.state}`)}
                </span>
              )}
              {row.editedAt && (
                <span className="badge-slate">{t("edited")}</span>
              )}
            </div>
          </div>
          <div
            id={detailsId}
            hidden={collapsed}
            className="mt-1.5 space-y-1 md:ps-[38px] lg:mt-1 lg:ps-7"
          >
            {row.priorityAt && (
              <p className="text-xs font-medium text-amber-800">
                {t("priorityReset", {
                  time: format.dateTime(new Date(row.priorityAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
            )}
            <p className="text-xs text-slate-600">
              {t("priority", {
                time: format.dateTime(new Date(row.submittedAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
            {missingPhone && (
              <p className="flex items-start gap-1.5 text-xs font-medium text-amber-800">
                <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700" />
                <span>{requests("missingPhoneHint")}</span>
              </p>
            )}
            {!row.confirmedAt && row.state === "OPEN" && !row.isInvalid && (
              <p className="pt-0.5 text-sm text-slate-600">
                {survey("incompleteHelp")}
              </p>
            )}
            {row.slots.length > 0 && (
              <div className="pt-1.5">
                <p className="mb-1 text-xs font-medium text-slate-600">
                  {t("availability")}
                </p>
                <AvailabilitySummary slots={row.slots} density="compact" />
              </div>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-0.5 md:shrink-0 md:justify-end md:pt-0">
          <RequestContactTrigger
            name={displayName}
            phone={row.phone}
            contact={row.contact}
            contactMissingPhone={row.contactMissingPhone}
            email={row.email}
            slots={row.slots}
            readOnly={readOnly}
            subjects={row.subjects.map((subject) => subject.name)}
            gradeLevel={row.gradeLevel}
            sourceLabel={t(signupSourceLabel("SELF_SERVICE"))}
            submittedAt={row.submittedAt}
            editedAt={row.editedAt}
            priorityAt={row.priorityAt}
            statusSummary={statusSummary}
            onViewAccount={readOnly ? undefined : () => setAccountOpen(true)}
            onEditAnswers={
              management && !readOnly ? () => setEditRiskOpen(true) : undefined
            }
          />
          {!readOnly && (
            <SurveyStaffActionMenu
              row={row}
              displayName={displayName}
              management={management}
              coordinator={accountRole === "COORDINATOR"}
              onOpenAccount={() => setAccountOpen(true)}
              onEditAnswers={() => setEditRiskOpen(true)}
              onResendFeedback={setResendFeedback}
            />
          )}
        </div>
      </header>
      {!readOnly &&
        row.state === "OPEN" &&
        !row.confirmedAt &&
        resendFeedback &&
        resendFeedback.kind !== "error" && (
          <p
            role="status"
            className="px-4 pb-4 text-sm text-slate-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {t(resendFeedback.kind === "sent" ? "resendSent" : "resendFailed")}
          </p>
        )}
      {!readOnly &&
        row.state === "OPEN" &&
        !row.confirmedAt &&
        resendFeedback?.kind === "error" && (
          <p
            role="alert"
            className="px-4 pb-4 text-sm text-red-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {localizeAccountErrorOrFallback(
              resendFeedback.message,
              locale,
              errorRecovery("generic"),
            )}
          </p>
        )}
      {row.isInvalid && (
        <div className="px-4 pb-4 sm:px-5 lg:ps-12 lg:pe-5">
          <InvalidityNotice />
        </div>
      )}
      {accountOpen && !readOnly && (
        <RequestAccountDialog
          name={displayName}
          surveyId={row.id}
          tuteeId={row.tuteeId ?? undefined}
          onClose={() => setAccountOpen(false)}
        />
      )}
      {editRiskOpen && (
        <CreationRiskDialog
          kind="signupEdit"
          onCancel={() => setEditRiskOpen(false)}
          onContinue={() => {
            setEditRiskOpen(false);
            setEditorOpen(true);
          }}
        />
      )}
      {editorOpen && (
        <ProfileDialog
          title={editing("headEdit")}
          size="wide"
          tone="warning"
          onClose={() => setEditorOpen(false)}
        >
          <DynamicChunkBoundary
            initialLoader={InitialSignupEditorForm}
            createLoader={createSignupEditorForm}
            render={(LoadedSignupEditorForm) => (
              <LoadedSignupEditorForm
                key={`managed:${row.id}`}
                requestId={row.id}
                managed
              />
            )}
          />
        </ProfileDialog>
      )}
      {/* Hiding mounted details preserves drafts, admitted reviews and read recovery. */}
      <div id={choicesId} hidden={collapsed}>
        {!row.confirmedAt && row.verificationDueAt && row.state === "OPEN" && (
          <div className="px-4 pb-4 sm:px-5 lg:ps-12 lg:pe-5">
            <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              {t("deadline", {
                time: format.dateTime(new Date(row.verificationDueAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
          </div>
        )}
        <div className="px-4 sm:px-5">
          <div className="border-t border-slate-200/80 py-4 lg:ps-7">
            {row.state === "OPEN" ? (
              <div className="divide-y divide-slate-200/75">
                {assignmentEntries.map((entry) =>
                  entry.kind === "subject" ? (
                    <Assignment
                      key={`subject:${entry.subject.id}`}
                      row={row}
                      subject={entry.subject}
                      tutors={tutors}
                      tutorOptionLabel={tutorOptionLabel}
                      assigned={entry.assigned}
                      matchingContext={matchingContext}
                      onAttention={revealDetails}
                      returnFocusFallback={returnFocusFallback}
                    />
                  ) : entry.kind === "dropped" ? (
                    (() => {
                      const cooldownEnded = canReopenSubjectDrop(
                        {
                          kind: "SUBJECT_DROP",
                          state: "APPROVED",
                          subjectId: entry.drop.subjectId,
                          reopenEligibleAt: entry.drop.reopenEligibleAt,
                          reopenedAt: null,
                        },
                        effectiveNow,
                      );
                      return (
                        <div
                          key={`dropped:${entry.subject.id}`}
                          role="group"
                          aria-label={entry.subject.name}
                          className="grid min-w-0 items-center gap-x-5 gap-y-2 py-3.5 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
                        >
                          <span className="max-w-full min-w-0 text-sm font-semibold wrap-anywhere whitespace-normal text-slate-900">
                            {entry.subject.name}
                          </span>
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <span className="badge-slate">
                              {t("subjectDroppedBadge")}
                            </span>
                            {cooldownEnded ? (
                              <span className="muted text-xs">
                                {t("subjectDropCooldownEnded")}
                              </span>
                            ) : (
                              entry.drop.reopenEligibleAt && (
                                <span className="muted text-xs">
                                  {t("subjectDropLockedUntil", {
                                    date: format.dateTime(
                                      new Date(entry.drop.reopenEligibleAt),
                                      {
                                        dateStyle: "medium",
                                        timeStyle: "short",
                                      },
                                    ),
                                  })}
                                </span>
                              )
                            )}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <AssignedSubject
                      key={`pairing:${entry.pairing.id}`}
                      row={row}
                      pairing={entry.pairing}
                      canRelease={management && !readOnly}
                      proposal={
                        !["HEAD", "ADMIN"].includes(accountRole ?? "")
                      }
                      onAttention={revealDetails}
                      returnFocusFallback={returnFocusFallback}
                    />
                  ),
                )}
              </div>
            ) : (
              <p className="muted text-sm">
                {row.state === "INVALID_REJECTED"
                  ? appeals("rejected")
                  : t(row.state === "ABORTED" ? "abortFinal" : "closedFinal")}
              </p>
            )}
            {row.reviews.some((r) => r.state !== "PENDING") && (
              <details className="mt-4 border-t border-slate-100 pt-3 text-sm">
                <summary className="min-h-11 cursor-pointer py-3 text-slate-600 lg:min-h-0 lg:py-0">
                  {t("reviewHistory")}
                </summary>
                <ul className="mt-3 space-y-2">
                  {row.reviews
                    .filter((r) => r.state !== "PENDING")
                    .map((r) => (
                      <li key={r.id}>
                        {t(
                          r.kind === "STUDENT_ABORT"
                            ? "applyAbort"
                            : r.kind === "SUBJECT_DROP"
                              ? "applySubjectDrop"
                              : "scheduleReject",
                        )}
                        {r.kind === "SUBJECT_DROP" && r.subjectName
                          ? ` (${r.subjectName})`
                          : ""}{" "}
                        · {t(`reviewState.${r.state}`)}
                        <p className="muted">{r.reason}</p>
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </div>
        </div>
      </div>
    </article>
  );
});
