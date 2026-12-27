"use client";
import { Button } from "~/app/_components/ui/button";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { WorkloadAssignmentConfirmation } from "~/app/_components/assignment-workload";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { isAssignableTutor } from "~/lib/assignment-qualification";
import {
  QualifiedTutorSelect,
  type AssignmentMatchingContext,
} from "~/app/_components/qualified-tutor-select";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { formatLocaleList } from "~/lib/locale-collator";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { StudentRequestBoard } from "./student-request-board";
import {
  DeclinedLegacySignupCard,
  LegacySignupDeclineActions,
  useLegacySignupDecline,
} from "./legacy-signup-decline";
import { SignupSourceBadge } from "~/app/_components/signup-source-badge";
import {
  requestEmailStatus,
  type RequestEmailOwner,
} from "./request-email-status";
import {
  RequestQueueFilter,
  REQUEST_QUEUE_FILTER_VALUES,
  matchesRequestQueueFilter,
  type RequestQueueFilterValue,
} from "./request-queue-filter";
import { useSignupInvalidity } from "~/app/_components/request-invalidity-controls";
import {
  InvalidityBadge,
  InvalidityNotice,
  type InvalidityRecord,
} from "~/app/_components/request-invalidity";

import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import { useIdlePollInterval } from "~/app/_components/use-idle-poll";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { useFormatter, useTranslations } from "next-intl";
import {
  isCurrentManualSignup,
  signupRequestGroup,
  signupSourceLabel,
} from "~/lib/signup-request-groups";

import { api } from "~/trpc/react";
import { REFERENCE_STALE_TIME } from "~/lib/query";
import { RequestContactTrigger } from "~/app/_components/request-contact-dialog";
import { RequestAccountDialog } from "~/app/_components/request-account-dialog";
import {
  ActionMenu,
  type ActionMenuItem,
} from "~/app/_components/ui/action-menu";
import {
  DisclosureIcon,
  FlagIcon,
  MailIcon,
  UserIcon,
  WarningIcon,
  XCircleIcon,
} from "~/app/_components/icons";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";
import { useReadOnly } from "~/app/_components/read-only";
import { DisclosureSection } from "~/app/_components/ui/disclosure-section";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";

type SlotLite = {
  id: string;
  label: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};

type PendingTutee = InvalidityRecord & {
  id: string;
  signupSource: string;
  unverified?: boolean;
  englishName: string;
  user?:
    | ({ id?: string | null; username: string | null } & RequestEmailOwner)
    | null;
  owner?: ({ id?: string | null } & RequestEmailOwner) | null;
  gradeLevel: string | null;
  email: string | null;
  phone: string | null;
  preferredContact: string | null;
  contactMissingPhone?: boolean | null;
  createdAt: Date;
  signupSubmittedAt: Date | null;
  updatedAt: Date;
  signedRulebook: boolean;
  signatureName: string | null;
  firstChoice: { id: string; name: string } | null;
  secondChoice: { id: string; name: string } | null;
  availabilities: { slot: SlotLite }[];
  /** Set when this pending signup matches a tutee punishment-removed this quarter (name/email/phone). */
  bannedMatch: { name: boolean; email: boolean; phone: boolean } | null;
};

function isUnverifiedSignupRequest(
  tutee: PendingTutee,
  readOnly: boolean,
): boolean {
  if (tutee.unverified) return true;
  if (readOnly) {
    // Observers receive masked email strings; never compare masked addresses.
    const owner = tutee.user ?? tutee.owner;
    return owner?.emailVerifiedAt === null;
  }
  return (
    requestEmailStatus(tutee.email, tutee.user ?? tutee.owner) === "unverified"
  );
}

function LegacyStaffActionMenu({
  tutee,
  displayName,
  emailStatus,
  fulfilled,
  assignPending,
  coordinator,
  onOpenAccount,
  onVerificationFeedback,
}: {
  tutee: PendingTutee;
  displayName: string;
  emailStatus: "verified" | "unverified" | "unknown" | null;
  fulfilled: boolean;
  assignPending: boolean;
  coordinator: boolean;
  onOpenAccount: () => void;
  onVerificationFeedback: (
    feedback: {
      kind: "sent" | "unavailable" | "error";
      message?: string;
    } | null,
  ) => void;
}) {
  const t = useTranslations();
  const decline = useLegacySignupDecline();
  const verifyAccount = api.admin.sendAccountVerification.useMutation({
    onMutate: () => onVerificationFeedback(null),
    onSuccess: (data) =>
      onVerificationFeedback({
        kind: data.emailed ? "sent" : "unavailable",
      }),
    onError: (error) =>
      onVerificationFeedback({ kind: "error", message: error.message }),
  });
  const invalidityAction = useSignupInvalidity({
    record: tutee,
    name: displayName,
    canFlag: !tutee.unverified && tutee.signupSource === "SELF_SERVICE",
    coordinator,
  });

  const verificationOwner = tutee.user ?? tutee.owner;
  const verificationUserId = verificationOwner?.id ?? null;
  const canResendLegacySetup =
    !tutee.isInvalid &&
    Boolean(verificationUserId) &&
    verificationOwner?.emailVerifiedAt === null &&
    (emailStatus === "unverified" || Boolean(tutee.unverified));
  const canDeclineLegacy =
    !fulfilled && !tutee.unverified && !tutee.isInvalid && Boolean(decline);

  const menuItems: ActionMenuItem[] = [
    {
      id: "view-account",
      label: t("admin.requests.viewAccount"),
      icon: <UserIcon className="h-3.5 w-3.5" />,
      opensDialog: true,
      onSelect: onOpenAccount,
    },
    ...(canResendLegacySetup && verificationUserId
      ? [
          {
            id: "resend-setup",
            label: t("admin.requests.resendSetupLink"),
            icon: <MailIcon className="h-3.5 w-3.5" />,
            disabled: verifyAccount.isPending,
            onSelect: () =>
              verifyAccount.mutate({ userId: verificationUserId }),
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
    ...(canDeclineLegacy && decline
      ? [
          {
            id: "decline",
            label: t("admin.requests.decline"),
            icon: <XCircleIcon className="h-3.5 w-3.5" />,
            tone: "danger" as const,
            separatorBefore: !invalidityAction,
            opensDialog: true,
            disabled: assignPending || decline.blocked(tutee),
            onSelect: () =>
              decline.open({
                id: tutee.id,
                updatedAt: tutee.updatedAt,
                name: displayName,
              }),
          },
        ]
      : []),
  ];

  return (
    <ActionMenu
      label={t("admin.requests.actions")}
      ariaLabel={`${t("admin.requests.actions")}: ${displayName}`}
      items={menuItems}
    />
  );
}

const EMPTY_ASSIGNED_MAP: ReadonlyMap<string, string> = new Map();
type LegacyRequestTutor = {
  id: string;
  englishName: string;
  user?: { username: string | null } | null;
};
const EMPTY_TUTORS: LegacyRequestTutor[] = [];

function LegacyChoiceAssignment({
  course,
  filled,
  tutors,
  value,
  assignPending,
  matchingContext,
  tuteeSlotIds,
  onChange,
  onAssign,
}: {
  course: { id: string; name: string } | null;
  filled: boolean;
  tutors: LegacyRequestTutor[];
  value: string;
  assignPending: boolean;
  matchingContext?: AssignmentMatchingContext;
  tuteeSlotIds: readonly string[];
  onChange: (value: string) => void;
  onAssign: (course: { id: string; name: string } | null) => void;
}) {
  const t = useTranslations();
  const errorId = useId();
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLDivElement>();
  const showError = attempted && filled && !value;
  return (
    <div ref={containerRef} className="min-w-0 lg:col-start-2 lg:row-span-4 lg:row-start-1 lg:grid lg:grid-rows-subgrid">
      <QualifiedTutorSelect
        className="lg:row-span-4 lg:row-start-1 lg:grid-rows-subgrid lg:[&_select]:self-center"
        labelClassName="block text-xs font-medium text-slate-600"
        invalid={showError}
        errorId={showError ? errorId : undefined}
        matchingContext={matchingContext}
        tuteeSlotIds={tuteeSlotIds}
        actions={
          <button
            type="button"
            className="btn-primary min-h-11 w-full sm:w-auto lg:min-h-10 lg:min-w-[7.5rem]"
            disabled={!filled || assignPending}
            onClick={() => {
              if (!filled || assignPending) return;
              if (!value) {
                markAttempted();
                return;
              }
              resetValidation();
              onAssign(course);
            }}
          >
            {assignPending
              ? t("admin.requests.assigning")
              : t("workflow.assign")}
          </button>
        }
        label={
          filled
            ? t("workflow.chooseTutor", {
                subject: course!.name,
              })
            : t("admin.requests.assignToTutor")
        }
        disabled={!filled || assignPending}
        subjectId={course?.id ?? ""}
        value={value}
        onChange={(nextValue) => {
          resetValidation();
          onChange(nextValue);
        }}
        tutors={tutors}
      />
      <FieldError id={errorId} className="lg:col-start-1">
        {showError ? t("formValidation.selectOption") : null}
      </FieldError>
    </div>
  );
}

const RequestCard = memo(function RequestCard({
  tutee,
  order,
  tutors,
  assigned,
  fulfilled,
  matchingContext,
  accountRole,
  onChanged,
  onFulfilled,
}: {
  tutee: PendingTutee;
  order: number;
  tutors: LegacyRequestTutor[];
  /** subject (course name) → tutor display name, for choices already assigned. */
  assigned: ReadonlyMap<string, string>;
  fulfilled: boolean;
  matchingContext?: AssignmentMatchingContext;
  accountRole: string | undefined;
  onChanged: () => Promise<unknown> | void;
  onFulfilled: (tuteeId: string) => void;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const displayName = participantNameLabel(
    tutee.englishName,
    tutee.user?.username,
    t("participantNames.unnamed"),
  );
  const format = useFormatter();
  const readOnly = useReadOnly();
  const missingPhone =
    !readOnly &&
    !tutee.phone?.trim() &&
    Boolean(
      tutee.contactMissingPhone ??
      contactPreferenceMissingPhone(tutee.preferredContact, tutee.phone),
    );
  // Never compare masked observer addresses or infer proof from intake eligibility.
  const emailStatus = readOnly
    ? null
    : requestEmailStatus(tutee.email, tutee.user ?? tutee.owner);
  const [accountOpen, setAccountOpen] = useState(false);
  const [verificationFeedback, setVerificationFeedback] = useState<{
    kind: "sent" | "unavailable" | "error";
    message?: string;
  } | null>(null);
  const [confirmCourse, setConfirmCourse] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [queuedApproval, setQueuedApproval] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const runRefresh = async () => {
    setRefreshing(true);
    try {
      await onChanged();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  };
  const assign = api.admin.assignSignup.useMutation({
    onSuccess: (data) => {
      setConfirmCourse(null);
      if (data.fulfilled) onFulfilled(tutee.id);
      return runRefresh();
    },
    onError: (error) => {
      const queued = queuedApprovalId(error);
      if (queued) {
        setQueuedApproval(queued);
        assign.reset();
        setConfirmCourse(null);
      }
      return Promise.resolve(onChanged()).catch(() => undefined); // refresh on a stale-write conflict
    },
  });
  const assignApprovalId = queuedApproval ?? queuedApprovalId(assign.error);
  const openConfirmation = (course: { id: string; name: string } | null) => {
    if (!course || !picks[course.name] || assign.isPending) return;
    assign.reset();
    setQueuedApproval(null);
    setConfirmCourse(course);
  };
  const closeConfirmation = () => {
    if (assign.isPending) return;
    assign.reset();
    setConfirmCourse(null);
  };

  const detailsId = useId();
  const choicesId = useId();
  // Collapse fulfilled requests by default; auto-collapse once a request becomes fulfilled.
  const [collapsed, setCollapsed] = useState(fulfilled);
  const [previousFulfilled, setPreviousFulfilled] = useState(fulfilled);
  // A newly fulfilled request closes once; a deliberate later expansion survives refreshes.
  if (previousFulfilled !== fulfilled) {
    setPreviousFulfilled(fulfilled);
    if (fulfilled) setCollapsed(true);
  }

  // Always show both choice positions; a position the tutee left blank renders grayed/disabled
  // so the request stays in the queue and the admin can still assign whatever was provided.
  const positions = [
    {
      key: "first",
      label: t("admin.requests.firstChoice"),
      course: tutee.firstChoice,
    },
    {
      key: "second",
      label: t("admin.requests.secondChoice"),
      course: tutee.secondChoice,
    },
  ];
  const [picks, setPicks] = useState<Record<string, string>>({});

  const assignmentPayload = confirmCourse
    ? {
        tuteeId: tutee.id,
        expectedUpdatedAt: tutee.updatedAt,
        assignments: [
          {
            subject: confirmCourse.name,
            subjectId: confirmCourse.id,
            tutorId: picks[confirmCourse.name] ?? "",
          },
        ],
      }
    : null;
  const legacySubjects = [
    tutee.firstChoice
      ? `${t("admin.requests.firstChoice")}: ${tutee.firstChoice.name}`
      : null,
    tutee.secondChoice
      ? `${t("admin.requests.secondChoice")}: ${tutee.secondChoice.name}`
      : null,
  ].filter((value): value is string => Boolean(value));
  const matchedBanFields = tutee.bannedMatch
    ? formatLocaleList(
        [
          tutee.bannedMatch.name ? t("admin.requests.banField.name") : null,
          tutee.bannedMatch.email ? t("admin.requests.banField.email") : null,
          tutee.bannedMatch.phone ? t("admin.requests.banField.phone") : null,
        ].filter((field): field is string => Boolean(field)),
        locale,
      )
    : "";
  const tuteeSlotIds = useMemo(
    () => tutee.availabilities.map((a) => a.slot.id),
    [tutee.availabilities],
  );
  const legacyStatusSummary = [
    fulfilled ? t("admin.requests.fulfilled") : null,
    tutee.isInvalid ? t("admin.requests.statusInvalid") : null,
    tutee.signedRulebook
      ? t("admin.requests.signed", { name: tutee.signatureName ?? "" })
      : t("admin.requests.notSigned"),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      id={`request-signup-${tutee.id}`}
      className={`card scroll-mt-6 overflow-hidden ${fulfilled ? "bg-slate-50/70" : ""}`}
    >
      {assignmentPayload && !tutee.isInvalid && (
        <WorkloadAssignmentConfirmation
          operation="admin.assignSignup"
          payload={assignmentPayload}
          onCancel={closeConfirmation}
          busy={assign.isPending}
          tutorId={picks[confirmCourse!.name] ?? ""}
          error={assignApprovalId ? undefined : assign.error?.message}
          onConfirm={(overrideTicket) =>
            assign.mutateAsync({ ...assignmentPayload, overrideTicket })
          }
        />
      )}
      {accountOpen && !readOnly && (
        <RequestAccountDialog
          name={displayName}
          tuteeId={tutee.id}
          onClose={() => setAccountOpen(false)}
        />
      )}
      <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5 md:flex-row md:items-center md:justify-between md:gap-4 lg:py-4">
        <div className="min-w-0 flex-1">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-1">
            {/* The small glyph sits inside a full touch target; its color override is row-local. */}
            <Button
              variant="ghost"
              size="compact"
              className="-ms-2.5 shrink-0 px-0 lg:-ms-2 lg:min-h-8 lg:min-w-8 [&>span]:text-slate-600"
              aria-expanded={!collapsed}
              aria-controls={`${detailsId} ${choicesId}`}
              aria-label={
                collapsed
                  ? t("admin.requests.expand")
                  : t("admin.requests.collapse")
              }
              onClick={() => setCollapsed((c) => !c)}
            >
              <DisclosureIcon open={!collapsed} />
            </Button>
            <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 pt-2.5 pb-0.5 text-[15px] leading-snug font-semibold text-slate-900 lg:min-h-8 lg:py-0">
              <span className="text-sm font-semibold text-slate-600 tabular-nums">
                #{order}
              </span>
              <ParticipantName
                name={tutee.englishName}
                username={tutee.user?.username}
              />
              {tutee.gradeLevel && (
                <span className="text-sm font-normal text-slate-600">
                  · {t("admin.requests.grade", { grade: tutee.gradeLevel })}
                </span>
              )}
              {fulfilled && (
                <span className="badge-green text-green-800">
                  {t("admin.requests.fulfilled")}
                </span>
              )}
              {tutee.isInvalid && <InvalidityBadge />}
              {tutee.bannedMatch && (
                <span
                  className="badge-red"
                  title={t("admin.requests.banFlagTitle", {
                    fields: matchedBanFields,
                  })}
                >
                  {t("admin.requests.banFlag")}
                  {matchedBanFields ? ` (${matchedBanFields})` : ""}
                </span>
              )}
              <SignupSourceBadge source={tutee.signupSource} />
            </p>
          </div>
          <div
            id={detailsId}
            hidden={collapsed}
            className="mt-1.5 space-y-1 md:ps-[38px] lg:mt-1 lg:ps-7"
          >
            {!collapsed && (
              <>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-600">
                  <span>
                    {t("admin.requests.submitted", {
                      when: format.dateTime(
                        new Date(tutee.signupSubmittedAt ?? tutee.createdAt),
                        { dateStyle: "medium", timeStyle: "short" },
                      ),
                    })}
                  </span>
                  <span aria-hidden="true" className="text-slate-300">
                    ·
                  </span>
                  <span>
                    {tutee.signedRulebook
                      ? t("admin.requests.signed", {
                          name: tutee.signatureName ?? "",
                        })
                      : t("admin.requests.notSigned")}
                  </span>
                </div>
                {tutee.bannedMatch && (
                  <p className="flex items-start gap-1.5 text-xs font-medium text-red-700">
                    <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-red-600" />
                    <span>
                      {t("admin.requests.banFlagTitle", {
                        fields: matchedBanFields,
                      })}
                    </span>
                  </p>
                )}
                {missingPhone && (
                  <p className="flex items-start gap-1.5 text-xs font-medium text-amber-800">
                    <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0 text-amber-700" />
                    <span>{t("admin.requests.missingPhoneHint")}</span>
                  </p>
                )}
                {tutee.availabilities.length > 0 && (
                  <div className="pt-1.5">
                    <p className="mb-1 text-xs font-medium text-slate-600">
                      {t("workflow.availability")}
                    </p>
                    <AvailabilitySummary
                      slots={tutee.availabilities.map((a) => a.slot)}
                      density="compact"
                    />
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-0.5 md:shrink-0 md:justify-end md:pt-0">
          <RequestContactTrigger
            name={displayName}
            phone={tutee.phone}
            contact={tutee.preferredContact}
            contactMissingPhone={tutee.contactMissingPhone}
            email={emailStatus ? tutee.email : null}
            emailStatus={emailStatus}
            slots={tutee.availabilities.map((a) => a.slot)}
            readOnly={readOnly}
            subjects={legacySubjects}
            gradeLevel={tutee.gradeLevel}
            sourceLabel={t(`workflow.${signupSourceLabel(tutee.signupSource)}`)}
            submittedAt={tutee.signupSubmittedAt ?? tutee.createdAt}
            statusSummary={legacyStatusSummary}
            onViewAccount={readOnly ? undefined : () => setAccountOpen(true)}
          />
          {!readOnly && (
            <LegacyStaffActionMenu
              tutee={tutee}
              displayName={displayName}
              emailStatus={emailStatus}
              fulfilled={fulfilled}
              assignPending={assign.isPending}
              coordinator={accountRole === "COORDINATOR"}
              onOpenAccount={() => setAccountOpen(true)}
              onVerificationFeedback={setVerificationFeedback}
            />
          )}
        </div>
      </div>
      {!readOnly &&
        emailStatus !== "verified" &&
        verificationFeedback &&
        verificationFeedback.kind !== "error" && (
          <p
            role="status"
            className="px-4 pb-4 text-sm text-slate-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {t(
              verificationFeedback.kind === "sent"
                ? "accountProfile.sent"
                : "accountProfile.deliveryUnavailable",
            )}
          </p>
        )}
      {!readOnly &&
        emailStatus !== "verified" &&
        verificationFeedback?.kind === "error" && (
          <p
            role="alert"
            className="px-4 pb-4 text-sm text-red-700 sm:px-5 lg:ps-12 lg:pe-5"
          >
            {localizeAccountErrorOrFallback(
              verificationFeedback.message,
              locale,
              t("errorRecovery.generic"),
            )}
          </p>
        )}

      {tutee.isInvalid && (
        <div className="px-4 pb-4 sm:px-5 lg:ps-12 lg:pe-5">
          <InvalidityNotice />
        </div>
      )}
      <div id={choicesId} hidden={collapsed}>
        {/* Assign each course choice to a tutor independently (workload shown in the dropdown). */}
        {!collapsed && tutee.unverified && (
          <div className="px-4 sm:px-5">
            <div className="muted space-y-2 border-t border-slate-200/80 py-4 lg:ps-7">
              <p>
                {t("admin.requests.firstChoice")}:{" "}
                {tutee.firstChoice?.name ?? "—"}
                {tutee.secondChoice
                  ? ` · ${t("admin.requests.secondChoice")}: ${tutee.secondChoice.name}`
                  : ""}
              </p>
              <p>{t("survey.awaitingHelp")}</p>
            </div>
          </div>
        )}
        {!collapsed && !tutee.unverified && (
          <div className="px-4 sm:px-5">
            <div className="border-t border-slate-200/80 py-4 lg:ps-7">
              <div className="divide-y divide-slate-200/75">
                {positions.map((p) => {
                  const filled = !!p.course;
                  const assignedTo = filled
                    ? assigned.get(p.course!.name)
                    : undefined;
                  const isAssigned = !!assignedTo;
                  const interactive =
                    !isAssigned && !readOnly && !tutee.isInvalid;
                  return (
                    <div
                      key={p.key}
                      className={
                        interactive
                          ? "grid min-w-0 gap-x-5 gap-y-0 py-4 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
                          : "grid min-w-0 items-center gap-x-5 gap-y-2 py-3.5 first:pt-0 last:pb-0 lg:grid-cols-[minmax(11rem,13.5rem)_minmax(0,1fr)]"
                      }
                    >
                      <div
                        className={`flex max-w-full min-w-0 flex-col lg:col-start-1 lg:self-center ${interactive ? "mb-2 lg:row-start-2 lg:mb-0" : ""}`}
                      >
                        <span
                          className={`text-sm wrap-anywhere whitespace-normal ${
                            filled
                              ? "font-semibold text-slate-900"
                              : "font-medium text-slate-500"
                          }`}
                        >
                          {filled
                            ? p.course!.name
                            : t("admin.requests.notProvided")}
                        </span>
                        <span className="text-xs text-slate-500">
                          {p.label}
                        </span>
                      </div>
                      {isAssigned ? (
                        <div className="min-w-0 lg:col-start-2">
                          <span className="badge-green">
                            {t("admin.requests.assignedTo", {
                              name: assignedTo,
                            })}
                          </span>
                        </div>
                      ) : readOnly || tutee.isInvalid ? (
                        filled && (
                          <span className="muted text-sm lg:col-start-2">
                            {t("admin.requests.assignToTutor")}
                          </span>
                        )
                      ) : (
                        <LegacyChoiceAssignment
                          course={p.course}
                          filled={filled}
                          tutors={tutors}
                          value={filled ? (picks[p.course!.name] ?? "") : ""}
                          assignPending={assign.isPending}
                          matchingContext={readOnly ? undefined : matchingContext}
                          tuteeSlotIds={tuteeSlotIds}
                          onChange={(value) => {
                            if (assign.isPending) return;
                            assign.reset();
                            setQueuedApproval(null);
                            setConfirmCourse(null);
                            if (filled)
                              setPicks((prev) => ({
                                ...prev,
                                [p.course!.name]: value,
                              }));
                          }}
                          onAssign={(course) => openConfirmation(course)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              {refreshFailed && (
                <div className="mt-4">
                  <InlineNotice
                    tone="warning"
                    announcement="alert"
                    action={
                      <Button
                        size="compact"
                        disabled={refreshing}
                        onClick={() => void runRefresh()}
                      >
                        {t("signupEditing.retryRefresh")}
                      </Button>
                    }
                  >
                    {t("signupEditing.savedRefresh")}
                  </InlineNotice>
                </div>
              )}
              {assignApprovalId ? (
                <div className="mt-4">
                  <QueuedApprovalNotice approvalId={assignApprovalId} />
                </div>
              ) : (
                assign.error && (
                  <p role="alert" className="mt-4 text-sm text-red-600">
                    {localizeAccountErrorOrFallback(
                      assign.error.message,
                      locale,
                      formatClientError(assign.error, t),
                    )}
                  </p>
                )
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

export default function RequestsPage() {
  const readOnly = useReadOnly();
  // Keep write admission above loading/denial branches. Evidence is rendered and
  // revoked by the authorized content; a denied read cannot erase an in-flight write.
  return readOnly ? (
    <RequestsPageContent />
  ) : (
    <LegacySignupDeclineActions>
      <RequestsPageContent />
    </LegacySignupDeclineActions>
  );
}

function RequestsPageContent() {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const readOnly = useReadOnly();
  const matchingContextQuery = api.admin.assignmentMatchingContext?.useQuery(
    undefined,
    { enabled: !readOnly },
  );
  const tuteesPollInterval = useIdlePollInterval({
    enabled: !readOnly,
    activeIntervalMs: 60_000,
    onResume: () => {
      void utils.admin.tutees.invalidate();
    },
  });
  const tutees = api.admin.tutees.useQuery(undefined, {
    refetchInterval: tuteesPollInterval,
    refetchIntervalInBackground: false,
  });
  const managed = api.studentWorkflow.adminRequests.useQuery(undefined, {
    enabled: !readOnly,
  });
  const legacyReviews = api.studentWorkflow.legacyReviews.useQuery(undefined, {
    enabled: !readOnly,
  });
  const account = api.account.me.useQuery();
  const tutors = api.admin.tutors.useQuery();
  const currentPeriod = api.admin.currentPeriod.useQuery(undefined, {
    staleTime: REFERENCE_STALE_TIME,
  });
  const pairings = api.admin.pairings.useQuery();
  const denied = useSessionAccessDenied(
    tutees,
    tutors,
    currentPeriod,
    pairings,
    ...(readOnly ? [] : [managed, legacyReviews, account]),
  );
  const decline = useLegacySignupDecline();
  const revokeDecline = decline?.revoke;
  useEffect(() => {
    if (denied) revokeDecline?.();
  }, [denied, revokeDecline]);
  const viewScope = currentPeriod.data?.termId ?? "no-active-period";
  // A pending read may be idle/paused during hydration, so isLoading alone is
  // not proof that this first period has resolved. Null is a known empty period.
  const periodLoading = currentPeriod.data === undefined;
  const [observerFilter, setObserverFilter] =
    useSessionViewState<RequestQueueFilterValue>({
      id: "requests.observer-filter.v1",
      initialState: "open",
      parse: viewEnum(REQUEST_QUEUE_FILTER_VALUES),
      enabled: readOnly && !denied,
      scope: viewScope,
    });
  useSessionPageScroll({
    id: "requests-observer",
    scope: JSON.stringify([viewScope, observerFilter]),
    ready: !!tutees.data && !!tutors.data && !!pairings.data && !periodLoading,
    enabled: readOnly && !denied,
  });

  const invalidate = useCallback(
    () =>
      settleRefreshes([
        () => invalidateAndReport(utils.admin.tutees),
        () => invalidateAndReport(utils.admin.pairings),
        () => invalidateWorkloads(utils, true),
      ]),
    [utils],
  );

  const hasPeriod = !!currentPeriod.data;

  // Retain newly fulfilled records until the shared board has reconciled their new group.
  const [retained, setRetained] = useState<Set<string>>(new Set());
  const onFulfilled = useCallback(
    (id: string) => setRetained((prev) => new Set(prev).add(id)),
    [],
  );

  const tutorRows = tutors.data;
  const tutorsById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof tutorRows>[number]>();
    for (const tutor of tutorRows ?? []) map.set(tutor.id, tutor);
    return map;
  }, [tutorRows]);

  const assignableTutors = useMemo<LegacyRequestTutor[]>(
    () =>
      (tutorRows ?? [])
        .filter(isAssignableTutor)
        .map((tu) => ({
          id: tu.id,
          englishName: tu.englishName,
          user: tu.user,
        })),
    [tutorRows],
  );

  const managedTuteeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of managed.data ?? []) {
      if (row.tuteeId) ids.add(row.tuteeId);
    }
    return ids;
  }, [managed.data]);

  // subject already assigned per tutee → tutor display name (from existing pairings).
  const assignedByTutee = useMemo(() => {
    const m = new Map<string, Map<string, string>>();
    const unnamed = t("participantNames.unnamed");
    for (const p of pairings.data ?? []) {
      const tutorName = participantNameLabel(
        p.tutor.englishName,
        tutorsById.get(p.tutorId)?.user?.username,
        unnamed,
      );
      for (const pt of p.tutees) {
        let inner = m.get(pt.tutee.id);
        if (!inner) {
          inner = new Map<string, string>();
          m.set(pt.tutee.id, inner);
        }
        inner.set(p.subject, tutorName);
      }
    }
    return m;
  }, [pairings.data, tutorsById, t]);

  // Include pending and newly fulfilled records; the board owns the mixed-source
  // queue's final group, priority order and visible numbering.
  const display = useMemo(
    () =>
      (tutees.data ?? [])
        .map((row) => ({
          ...row,
          // The observer API omits this private property completely. Narrow the
          // response before composing a local queue; never widen the API shape.
          signupDecline: "signupDecline" in row ? row.signupDecline : null,
        }))
        .filter((t2) => !managedTuteeIds.has(t2.id))
        .filter((t2) =>
          t2.signupDecline
            ? t2.signupDecline.termId === currentPeriod.data?.termId
            : isCurrentManualSignup(
                t2,
                currentPeriod.data?.termId,
                assignedByTutee.has(t2.id),
                retained.has(t2.id),
              ),
        )
        .sort(
          (a, b) =>
            +new Date(a.signupSubmittedAt ?? a.createdAt) -
            +new Date(b.signupSubmittedAt ?? b.createdAt),
        ),
    [
      tutees.data,
      managedTuteeIds,
      retained,
      currentPeriod.data?.termId,
      assignedByTutee,
    ],
  );

  const isFulfilled = useCallback(
    (tutee: PendingTutee) => {
      const assigned = assignedByTutee.get(tutee.id) ?? EMPTY_ASSIGNED_MAP;
      const provided = [
        tutee.firstChoice?.name,
        tutee.secondChoice?.name,
      ].filter((n): n is string => !!n);
      return provided.length > 0 && provided.every((c) => assigned.has(c));
    },
    [assignedByTutee],
  );

  const accountRole = account.data?.role;
  const additionalEntries = useMemo(
    () =>
      hasPeriod && !readOnly
        ? display.map((t2) => ({
            id: `manual-${t2.id}`,
            sourceId: t2.id,
            submittedAt: t2.signupDecline
              ? new Date(
                  t2.signupDecline.snapshot.source.signupSubmittedAt ??
                    t2.signupDecline.snapshot.source.createdAt,
                )
              : (t2.signupSubmittedAt ?? t2.createdAt),
            invalid: t2.signupDecline ? false : t2.isInvalid,
            unverified: t2.signupDecline
              ? false
              : isUnverifiedSignupRequest(t2, false),
            group: t2.signupDecline
              ? ("processed" as const)
              : signupRequestGroup(
                  "OPEN",
                  [t2.firstChoice?.name, t2.secondChoice?.name].filter(
                    (name): name is string => !!name,
                  ),
                  [...(assignedByTutee.get(t2.id)?.keys() ?? [])],
                  {
                    invalid: t2.isInvalid,
                    needsReview: t2.hasPendingInvalidityAppeal,
                  },
                ),
            content: (order: number) =>
              t2.signupDecline ? (
                <DeclinedLegacySignupCard
                  decline={t2.signupDecline}
                  order={order}
                />
              ) : (
                <RequestCard
                  tutee={t2}
                  order={order}
                  tutors={assignableTutors}
                  assigned={assignedByTutee.get(t2.id) ?? EMPTY_ASSIGNED_MAP}
                  fulfilled={isFulfilled(t2)}
                  matchingContext={matchingContextQuery}
                  accountRole={accountRole}
                  onChanged={invalidate}
                  onFulfilled={onFulfilled}
                />
              ),
          }))
        : [],
    [
      hasPeriod,
      readOnly,
      display,
      assignedByTutee,
      assignableTutors,
      isFulfilled,
      matchingContextQuery,
      accountRole,
      invalidate,
      onFulfilled,
    ],
  );

  const deniedError =
    tutees.error ??
    tutors.error ??
    currentPeriod.error ??
    pairings.error ??
    managed.error ??
    legacyReviews.error ??
    account.error;
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={t("managementRecovery.denied", {
          section: t("admin.requests.title"),
        })}
      >
        {deniedError
          ? localizeAccountErrorOrFallback(
              deniedError.message,
              locale,
              formatClientError(deniedError, t),
            )
          : undefined}
      </StatePanel>
    );
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("admin.requests.title")}</h1>
      </div>
      <DisclosureSection title={t("workflow.sourceGuide")} lifetime="lazy">
        <p className="muted text-sm">{t("workflow.sourceHelp")}</p>
      </DisclosureSection>

      {!periodLoading && !hasPeriod && (
        <p className="text-sm text-red-600">{t("admin.requests.noTerm")}</p>
      )}

      <QueryFeedback
        hasData={tutees.data !== undefined && currentPeriod.data !== undefined}
        loading={tutees.isLoading || currentPeriod.isLoading}
        error={!!tutees.error || !!currentPeriod.error}
        retrying={tutees.isFetching || currentPeriod.isFetching}
        loadingTitle={t("managementRecovery.loading", {
          section: t("admin.requests.title"),
        })}
        errorTitle={
          tutees.error || currentPeriod.error
            ? localizeAccountErrorOrFallback(
                (tutees.error ?? currentPeriod.error)?.message,
                locale,
                t("managementRecovery.loadFailed", {
                  section: t("admin.requests.title"),
                }),
              )
            : t("managementRecovery.loadFailed", {
                section: t("admin.requests.title"),
              })
        }
        retryLabel={t("uiPatterns.retry")}
        onRetry={() => {
          if (tutees.error || tutees.data === undefined) void tutees.refetch();
          if (currentPeriod.error || currentPeriod.data === undefined)
            void currentPeriod.refetch();
        }}
      />
      {!readOnly ? (
        <StudentRequestBoard
          viewScope={viewScope}
          viewScopeLoading={periodLoading}
          viewDenied={denied}
          additionalLoading={
            tutees.data === undefined ||
            managed.data === undefined ||
            pairings.data === undefined ||
            periodLoading
          }
          additionalEntries={additionalEntries}
        />
      ) : (
        <div className="space-y-4">
          <RequestQueueFilter
            value={observerFilter}
            onChange={setObserverFilter}
          />
          {hasPeriod &&
            display
              .filter((row) =>
                matchesRequestQueueFilter(
                  {
                    invalid: !!row.isInvalid,
                    unverified: isUnverifiedSignupRequest(row, true),
                  },
                  observerFilter,
                ),
              )
              .map((t2, i) => (
                <RequestCard
                  key={t2.id}
                  tutee={t2}
                  order={i + 1}
                  tutors={EMPTY_TUTORS}
                  assigned={assignedByTutee.get(t2.id) ?? EMPTY_ASSIGNED_MAP}
                  fulfilled={isFulfilled(t2)}
                  accountRole={accountRole}
                  onChanged={invalidate}
                  onFulfilled={onFulfilled}
                />
              ))}
        </div>
      )}
      {!denied && decline?.dialog}
    </div>
  );
}
