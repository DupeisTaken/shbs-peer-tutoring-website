"use client";

import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { useSessionAccessDenied } from "./session-view-state";
import { WarningIcon } from "./icons";
import {
  nameDraft,
  personNameEdit,
  unsplitLegacyName,
} from "~/lib/person-name";
import { signupSettings, missingTuteeFields } from "~/lib/signup-fields";
import {
  hasEnoughTuteeAvailabilitySlots,
  minimumTuteeAvailabilitySlots,
} from "~/lib/student-signup";
import { hasPhoneNumberDigits } from "~/lib/contact-preference";
import {
  DEFAULT_TUTEE_CONTACT_CONFIG,
  applyConfiguredContactMethod,
  configuredContactRequiresPhone,
  detectConfiguredContactMethod,
  resolveContactMethods,
} from "~/lib/signup-contact-config";
import { canReopenSubjectDrop } from "~/lib/subject-drop";
import { AvailabilitySlotPicker } from "./availability-slot-picker";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { TimedActionDialog } from "./timed-action-dialog";
import { ProfileDialog } from "./profile-dialog";
import { ConfiguredPersonNameFields as PersonNameFields } from "./person-name-fields";
import { FieldRequirement } from "./field-requirement";
import { OfferedGradeSelect, useProfilePolicy } from "./profile-policy";
import { Button, ChoiceButton } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { StatusToast } from "./ui/top-toast";
import {
  FormActions,
  FormSection,
  InlineNotice,
  StatePanel,
} from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { useDialogPending } from "./ui/modal";

type Snapshot = RouterOutputs["studentWorkflow"]["signup"];
type Answers = Snapshot["answers"];

function ContactMethodIcon({
  method,
  requiresPhone = false,
  className = "h-[15px] w-[15px]",
}: {
  method: string;
  requiresPhone?: boolean;
  className?: string;
}) {
  const iconKind =
    method === "email" ||
    method === "text" ||
    method === "call" ||
    method === "other"
      ? method
      : requiresPhone
        ? "call"
        : "text";
  switch (iconKind) {
    case "email":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className={className}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
        </svg>
      );
    case "text":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className={className}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      );
    case "call":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className={className}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
        </svg>
      );
    case "other":
      return (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className={className}
          fill="currentColor"
        >
          <circle cx="5" cy="12" r="1.75" />
          <circle cx="12" cy="12" r="1.75" />
          <circle cx="19" cy="12" r="1.75" />
        </svg>
      );
  }
}

/** Mount only when the owner opens the editor. Each opening owns one draft/version;
 * background reads cannot replace it, and a successful write is never replayed by Retry. */
export function StudentSignupEditor({
  requestId,
  onClose,
  managed = false,
  requestContext,
}: {
  requestId: string;
  onClose: () => void;
  managed?: boolean;
  /** Human source context from the owning list; never a technical request ID. */
  requestContext?: string;
}) {
  const t = useTranslations("signupEditing");
  return (
    <ProfileDialog
      title={t(managed ? "headEdit" : "title")}
      size="wide"
      tone={managed ? "warning" : "default"}
      onClose={onClose}
    >
      {requestContext && (
        <p className="mb-4 text-sm font-medium break-words">{requestContext}</p>
      )}
      <SignupEditorForm
        key={`${managed ? "managed" : "self"}:${requestId}`}
        requestId={requestId}
        managed={managed}
      />
    </ProfileDialog>
  );
}

export function SignupEditorForm({
  requestId,
  managed,
}: {
  requestId: string;
  managed: boolean;
}) {
  const t = useTranslations("signupEditing");
  const validationText = useTranslations("formValidation");
  const labels = useTranslations();
  const format = useFormatter();
  const emailHelpId = useId();
  const phoneHelpId = useId();
  const contactMethodsLabelId = useId();
  const preferredContactHelpId = useId();
  const subjectNotePrefix = useId();
  const [otherContactSelected, setOtherContactSelected] = useState(false);
  const preferredContactRef = useRef<HTMLInputElement>(null);
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const queryProcedure = managed
    ? api.studentWorkflow.managedSignup
    : api.studentWorkflow.signup;
  const [revokedState, setRevokedState] = useState(false);
  const query = queryProcedure.useQuery(
    { id: requestId },
    {
      enabled: !revokedState,
      refetchOnWindowFocus: false,
      retry: false,
    },
  );
  const options = api.tutee.signupOptions.useQuery();
  const profile = useProfilePolicy();
  const mutation = api.studentWorkflow.editSignup.useMutation();
  const headMutation = api.studentWorkflow.headEditSignup.useMutation();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<Answers | null>(null);
  const [overrideReason, setOverrideReason] = useState("");
  const [namesReady, setNamesReady] = useState(false);
  const [working, setWorking] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [acceptedVersion, setAcceptedVersion] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  const [review, setReview] = useState(false);
  const [approvalId, setApprovalId] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [hasAttempt, setHasAttempt] = useState(false);
  const admitted = useRef(false);
  const attempt = useRef<{
    clientKey: string;
    answers: Answers;
    reason?: string;
  } | null>(null);
  const busy = useDialogPending(
    working || reloading || mutation.isPending || headMutation.isPending,
  );
  const queryKey = trpcQueryKey(
    queryProcedure,
    ["studentWorkflow", managed ? "managedSignup" : "signup"],
    { id: requestId },
  );
  // Keep the draft/recovery owner, but conceal it until this exact read recovers.
  const revoked = useSessionAccessDenied({
    ...query,
    denialKey: `signup-editor:${managed ? "managed" : "self"}:${requestId}`,
    queryKey,
  });
  if (revokedState !== revoked) setRevokedState(revoked);
  useEffect(() => {
    if (!revoked) return;
    queryClient.removeQueries({
      queryKey: trpcQueryKey(
        managed
          ? api.studentWorkflow.managedSignup
          : api.studentWorkflow.signup,
        ["studentWorkflow", managed ? "managedSignup" : "signup"],
        { id: requestId },
      ),
    });
  }, [revoked, queryClient, managed, requestId]);

  // Seed once fresh data settles; while untouched, adopt background version updates cleanly.
  const canSeed =
    !snapshot && query.data && !query.isFetching && !query.error && !revoked;
  const cleanDrift =
    !!snapshot &&
    !!draft &&
    !!query.data &&
    !query.isFetching &&
    !query.error &&
    !revoked &&
    query.data.version !== snapshot.version &&
    !busy &&
    !hasAttempt &&
    !review &&
    !failure &&
    acceptedVersion === null &&
    !approvalId &&
    JSON.stringify(draft) === JSON.stringify(snapshot.answers);
  if (canSeed || cleanDrift) {
    setSnapshot(query.data);
    setDraft(query.data.answers);
  }
  const adopt = (fresh: Snapshot) => {
    setSnapshot(fresh);
    setDraft(fresh.answers);
    setOtherContactSelected(false);
    setOverrideReason("");
    attempt.current = null;
    setHasAttempt(false);
    setAcceptedVersion(null);
    setFailure(null);
  };
  const change = (patch: Partial<Answers>) => {
    setDraft((previous) => (previous ? { ...previous, ...patch } : previous));
    attempt.current = null;
    setHasAttempt(false);
    setSaved(false);
  };
  const refresh = async (version?: number) => {
    // Parent list and exact source are independent reads; both must settle before unlocking.
    const results = await Promise.allSettled([
      query.refetch(),
      managed
        ? Promise.all([
            invalidateAndReport(utils.studentWorkflow.adminRequests),
            invalidateAndReport(utils.admin.tutees),
            invalidateAndReport(utils.admin.pairings),
          ])
        : invalidateAndReport(utils.studentWorkflow.mine),
    ]);
    const first = results[0];
    if (
      first.status !== "fulfilled" ||
      first.value.error ||
      !first.value.data ||
      results[1].status !== "fulfilled" ||
      (version !== undefined && first.value.data.version < version)
    )
      throw new Error(t("refreshFailed"));
    adopt(first.value.data);
  };
  const reload = async () => {
    if (admitted.current || busy) return;
    admitted.current = true;
    setReloading(true);
    try {
      // An explicit Reload adopts nothing unless all authoritative prerequisites succeed.
      const [fresh, catalog, grades] = await Promise.all([
        query.refetch(),
        options.refetch(),
        profile.refetch(),
      ]);
      if (
        fresh.error ||
        !fresh.data ||
        catalog.error ||
        !catalog.data ||
        grades.error ||
        !grades.data
      )
        throw new Error(t("reloadFailed"));
      adopt(fresh.data);
      setSaved(false);
    } catch {
      setFailure(t("reloadFailed"));
    } finally {
      admitted.current = false;
      setReloading(false);
    }
  };
  const recover = async () => {
    if (admitted.current || busy || acceptedVersion === null) return;
    admitted.current = true;
    setReloading(true);
    try {
      await refresh(acceptedVersion);
      setSaved(true);
    } catch {
      setFailure(t("refreshFailed"));
    } finally {
      admitted.current = false;
      setReloading(false);
    }
  };
  const save = async (signedTicket?: string) => {
    if (admitted.current || blocked || !snapshot || !draft) return;
    if (managed && !signedTicket) {
      setReview(true);
      return;
    }
    admitted.current = true;
    setWorking(true);
    setFailure(null);
    if (!attempt.current) {
      attempt.current = {
        clientKey: crypto.randomUUID(),
        answers: structuredClone(draft),
        ...(managed ? { reason: overrideReason.trim() } : {}),
      };
      setHasAttempt(true);
    }
    try {
      const { reason, ...baseAttempt } = attempt.current;
      const input = {
        id: requestId,
        expectedVersion: snapshot.version,
        ...baseAttempt,
      };
      const receipt = managed
        ? await headMutation.mutateAsync({
            ...input,
            signedTicket: signedTicket!,
            releaseChangedAssignments: true,
            reason,
          })
        : await mutation.mutateAsync(input);
      setReview(false);
      // Mark accepted before any read. A failed synchronization permits only read recovery.
      setAcceptedVersion(receipt.version);
      try {
        await refresh(receipt.version);
        setSaved(true);
      } catch {
        setFailure(t("refreshFailed"));
      }
    } catch (error) {
      const queued = managed ? queuedApprovalId(error) : undefined;
      if (queued) {
        setApprovalId(queued);
        setReview(false);
      } else
        setFailure(error instanceof Error ? error.message : t("saveFailed"));
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };

  const readError = !!query.error || !!options.error || !!profile.error;
  const changed =
    !!snapshot && !!query.data && snapshot.version !== query.data.version;
  const authority = query.data ?? snapshot;
  const fields = options.data?.fields ?? signupSettings(null).tutee;
  const available = options.data?.slots ?? [];
  const locked = new Set(
    authority?.assignedSubjectIds ?? snapshot?.assignedSubjectIds ?? [],
  );
  const droppedIds = new Set(
    authority?.droppedSubjectIds ?? snapshot?.droppedSubjectIds ?? [],
  );
  const missing = draft
    ? missingTuteeFields({ ...draft, signatureName: "" }, fields).filter(
        (key) => key !== "signatureName",
      )
    : ["draft"];
  const effectiveSecondChoiceId =
    draft &&
    (fields.secondSubject !== "hidden" ||
      locked.has(draft.secondChoiceId ?? "") ||
      droppedIds.has(draft.secondChoiceId ?? "") ||
      Boolean(authority?.assignmentsUnresolved))
      ? draft.secondChoiceId
      : undefined;
  const draftChoiceIds = draft
    ? [draft.firstChoiceId, effectiveSecondChoiceId].filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
  const activeDroppedInDraft = [...droppedIds].filter((subjectId) =>
    draftChoiceIds.includes(subjectId),
  );
  const requiredSlotCount = minimumTuteeAvailabilitySlots(
    draftChoiceIds,
    activeDroppedInDraft,
  );
  const activeSlotIdSet = new Set(available.map((slot) => slot.id));
  const selectedActiveSlotIds = draft
    ? draft.slotIds.filter((slotId) => activeSlotIdSet.has(slotId))
    : [];
  const availabilityTooFew =
    !!draft &&
    !!options.data &&
    fields.availability === "required" &&
    !hasEnoughTuteeAvailabilitySlots(selectedActiveSlotIds, draftChoiceIds, {
      availabilityRequired: true,
      droppedSubjectIds: activeDroppedInDraft,
    });
  const missingReason = managed && !overrideReason.trim();
  const blocked =
    busy ||
    revoked ||
    readError ||
    !options.data ||
    !profile.data ||
    !namesReady ||
    !authority?.editable ||
    changed ||
    acceptedVersion !== null ||
    !!approvalId ||
    missing.length > 0 ||
    availabilityTooFew ||
    missingReason;
  if (revoked)
    return (
      <StatePanel
        kind="denied"
        title={t("denied")}
        action={
          <Button
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {t("retry")}
          </Button>
        }
      />
    );
  const feedback = (
    <QueryFeedback
      hasData={!!snapshot && !!options.data && !!profile.data}
      loading={!snapshot || !options.data || !profile.data}
      error={readError}
      retrying={query.isFetching || options.isFetching || profile.isFetching}
      loadingTitle={t("loading")}
      errorTitle={t("loadFailed")}
      retryLabel={t("retry")}
      onRetry={() => {
        void query.refetch();
        void options.refetch();
        void profile.refetch();
      }}
    />
  );
  if (!snapshot || !draft) return feedback;
  const droppedList =
    authority?.droppedSubjects ?? snapshot.droppedSubjects ?? [];
  const droppedById = new Map(
    droppedList.map((entry) => [entry.subjectId, entry]),
  );
  const droppedLockedIds = new Set(
    authority?.droppedLockedSubjectIds ??
      snapshot.droppedLockedSubjectIds ??
      [...droppedIds].filter((subjectId) => {
        const info = droppedById.get(subjectId);
        if (!info) return true;
        return !canReopenSubjectDrop({
          kind: "SUBJECT_DROP",
          state: "APPROVED",
          subjectId: info.subjectId,
          reopenEligibleAt: info.reopenEligibleAt,
          reopenedAt: null,
        });
      }),
  );
  const catalog = options.data?.subjects ?? [];
  const subjects = [
    ...catalog,
    ...snapshot.persistedSubjects.filter(
      (subject) => !catalog.some((active) => active.id === subject.id),
    ),
  ];
  const slots = [
    ...available,
    ...snapshot.persistedSlots.filter(
      (slot) => !available.some((active) => active.id === slot.id),
    ),
  ];
  const currentNames = nameDraft(draft);
  const legacyName = unsplitLegacyName(snapshot.answers);
  const builtinContactLabels = {
    email: labels("public.signup.contactMethods.email"),
    text: labels("public.signup.contactMethods.text"),
    call: labels("public.signup.contactMethods.call"),
    other: labels("public.signup.contactMethods.other"),
  };
  const contactConfig =
    options.data?.contactConfig ?? DEFAULT_TUTEE_CONTACT_CONFIG;
  const contactMethodOptions = resolveContactMethods(
    contactConfig,
    builtinContactLabels,
  );
  const phoneSamplePlaceholder = contactConfig.phoneSample.trim()
    ? contactConfig.phoneSample
    : labels("public.signup.placeholders.phone");
  const defaultContactSamplePlaceholder = contactConfig.contactSample.trim()
    ? contactConfig.contactSample
    : labels("public.signup.placeholders.preferredContact");
  const detectedContactMethod = detectConfiguredContactMethod(
    draft.preferredContact,
    contactMethodOptions,
    builtinContactLabels,
  );
  const selectedContactMethod =
    detectedContactMethod ??
    (otherContactSelected && contactMethodOptions.some((m) => m.isOther)
      ? "other"
      : null);
  const selectedContactOption =
    contactMethodOptions.find(
      (option) => option.id === selectedContactMethod,
    ) ?? null;
  const effectivePhone = fields.phone === "hidden" ? "" : (draft.phone ?? "");
  const contactNeedsPhone =
    fields.preferredContact !== "hidden" &&
    !effectivePhone.trim() &&
    !hasPhoneNumberDigits(draft.preferredContact) &&
    configuredContactRequiresPhone(
      draft.preferredContact,
      contactMethodOptions,
      selectedContactMethod,
    );
  const phoneMissing = fields.phone !== "hidden" && contactNeedsPhone;
  const inlinePhoneMissing = fields.phone === "hidden" && contactNeedsPhone;
  const subjectSelect = (
    key: "firstChoiceId" | "secondChoiceId",
    required: boolean,
  ) => {
    const savedId = snapshot.answers[key] ?? "";
    const selectedId = draft[key] ?? "";
    const assigned = !managed && locked.has(selectedId);
    const savedDropped = !managed && !assigned && droppedIds.has(savedId);
    const droppedLocked = savedDropped && droppedLockedIds.has(savedId);
    const droppedUnlocked = savedDropped && !droppedLocked;
    const droppedChanged = droppedUnlocked && selectedId !== savedId;
    const droppedInfo = droppedById.get(savedId) ?? droppedById.get(selectedId);
    const hasNotes =
      assigned ||
      droppedLocked ||
      droppedChanged ||
      (droppedUnlocked && !droppedChanged) ||
      (managed && droppedIds.has(selectedId));
    const noteId = `${subjectNotePrefix}-${key}-notes`;
    return (
      <div className="space-y-1">
        <label className="block space-y-1">
          <span className="label">
            {labels(
              key === "firstChoiceId"
                ? "public.signup.fields.firstChoice"
                : "signupFields.labels.secondSubject",
            )}
            <FieldRequirement state={required ? "required" : "optional"} />
          </span>
          <select
            className="select min-h-11 lg:min-h-10"
            value={selectedId}
            required={required}
            aria-describedby={hasNotes ? noteId : undefined}
            disabled={
              assigned || droppedLocked || authority?.subjectEditingBlocked
            }
            onChange={(event) =>
              change({ [key]: event.target.value || undefined })
            }
          >
            <option value="">
              {labels(
                key === "firstChoiceId"
                  ? "public.signup.placeholders.selectCourse"
                  : "public.signup.options.none",
              )}
            </option>
            {subjects.map((subject) => (
              <option
                key={subject.id}
                value={subject.id}
                disabled={!catalog.some((active) => active.id === subject.id)}
              >
                {subject.name}
              </option>
            ))}
          </select>
        </label>
        {hasNotes && (
          <div id={noteId} className="space-y-1">
            {assigned && <p className="muted text-xs">{t("assignedLocked")}</p>}
            {droppedLocked && (
              <p className="muted text-xs">
                {droppedInfo?.reopenEligibleAt
                  ? t("droppedLocked", {
                      date: format.dateTime(
                        new Date(droppedInfo.reopenEligibleAt),
                        { dateStyle: "medium", timeStyle: "short" },
                      ),
                    })
                  : t("droppedLockedGeneric")}
              </p>
            )}
            {droppedChanged && (
              <p className="text-xs font-medium text-amber-800">
                {t("droppedEditPriorityWarning")}
              </p>
            )}
            {droppedUnlocked && !droppedChanged && (
              <p className="muted text-xs">{t("droppedEditable")}</p>
            )}
            {managed && droppedIds.has(selectedId) && (
              <p className="muted text-xs">{t("managedDroppedNote")}</p>
            )}
          </div>
        )}
      </div>
    );
  };
  return (
    <>
      <form
        className="space-y-6"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {feedback}
        {managed ? (
          <InlineNotice tone="warning">{t("managedNotice")}</InlineNotice>
        ) : (
          <InlineNotice>{t("requestLocal")}</InlineNotice>
        )}
        {!authority?.editable && (
          <InlineNotice tone="warning">{t("readOnly")}</InlineNotice>
        )}
        {authority?.assignmentsUnresolved && (
          <InlineNotice tone="warning">{t("assignmentUnknown")}</InlineNotice>
        )}
        {changed && (
          <InlineNotice tone="warning" announcement="alert">
            {t("changed")}
          </InlineNotice>
        )}
        {approvalId && (
          <InlineNotice
            announcement="status"
            action={
              <Link
                className="link inline-flex min-h-11 items-center lg:min-h-8"
                href={`/admin/approvals?request=${encodeURIComponent(approvalId)}`}
              >
                {t("queued")}
              </Link>
            }
          >
            {t("queued")}
          </InlineNotice>
        )}
        {acceptedVersion !== null && (
          <InlineNotice
            tone="success"
            announcement="status"
            action={
              <Button disabled={busy} onClick={() => void recover()}>
                {t("retryRefresh")}
              </Button>
            }
          >
            {t("savedRefresh")}
          </InlineNotice>
        )}
        {saved && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => setSaved(false)}
          >
            {t("saved")}
          </StatusToast>
        )}
        {failure && (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => setFailure(null)}
          >
            {failure}
          </StatusToast>
        )}
        <fieldset
          className="min-w-0 space-y-6"
          disabled={
            busy ||
            !authority?.editable ||
            acceptedVersion !== null ||
            !!approvalId ||
            readError
          }
        >
          <FormSection title={labels("signupSections.identityTitle")}>
            <PersonNameFields
              accountType="STUDENT"
              value={currentNames}
              originalValue={nameDraft(snapshot.answers)}
              legacyName={legacyName}
              onPolicyAvailabilityChange={setNamesReady}
              onChange={(names) => {
                const identity = personNameEdit(
                  names,
                  nameDraft(snapshot.answers),
                  legacyName,
                );
                change({ ...identity.fields, englishName: identity.name });
              }}
            />
            <label className="block space-y-1">
              <span className="label">
                {t("originalEmailLabel")}{" "}
                <span className="badge-slate ml-2">{t("emailReadOnly")}</span>
              </span>
              <input
                className="input min-h-11 lg:min-h-10"
                value={snapshot.email}
                readOnly
                aria-describedby={emailHelpId}
              />
            </label>
            <p id={emailHelpId} className="muted text-sm">
              {t("emailFixed")}
            </p>
            {fields.gradeLevel !== "hidden" && (
              <div className="min-w-0 sm:max-w-xs">
                <label className="block space-y-1">
                  <span className="label">
                    {labels("public.signup.fields.gradeLevel")}
                    <FieldRequirement state={fields.gradeLevel} />
                  </span>
                  <OfferedGradeSelect
                    value={draft.gradeLevel ?? ""}
                    onChange={(gradeLevel) => change({ gradeLevel })}
                    offeredGrades={profile.offeredGrades}
                    required={fields.gradeLevel === "required"}
                    preserveLegacy
                  />
                </label>
              </div>
            )}
            {(fields.preferredContact !== "hidden" ||
              fields.phone !== "hidden") && (
              <div className="space-y-4">
                {fields.preferredContact !== "hidden" && (
                  <div className="space-y-1.5">
                    <p id={contactMethodsLabelId} className="label">
                      {labels("public.signup.contactMethodLabel")}
                      <FieldRequirement state="optional" />
                    </p>
                    <div
                      role="group"
                      aria-labelledby={contactMethodsLabelId}
                      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                    >
                      {contactMethodOptions.map((option) => (
                        <ChoiceButton
                          key={option.id}
                          size="standard"
                          selected={selectedContactMethod === option.id}
                          className="aria-pressed:ring-accent-500/25 aria-pressed:hover:border-accent-500 aria-pressed:hover:bg-accent-50 aria-pressed:hover:text-accent-800 w-full gap-2 px-3 py-2 text-sm transition-colors hover:border-slate-400 hover:bg-slate-50 hover:text-slate-900 aria-pressed:ring-1 motion-reduce:transition-none"
                          onClick={() => {
                            setOtherContactSelected(option.isOther);
                            change({
                              preferredContact: applyConfiguredContactMethod(
                                draft.preferredContact,
                                option,
                                contactMethodOptions,
                              ),
                            });
                            if (option.isOther) {
                              preferredContactRef.current?.focus();
                            }
                          }}
                        >
                          <ContactMethodIcon
                            method={option.id}
                            requiresPhone={option.requiresPhone}
                            className="h-[15px] w-[15px] shrink-0"
                          />
                          <span className="min-w-0 leading-snug break-words">
                            {option.label}
                          </span>
                        </ChoiceButton>
                      ))}
                    </div>
                  </div>
                )}
                {fields.phone !== "hidden" && (
                  <div className="min-w-0">
                    <label className="block space-y-1">
                      <span className="label">
                        {labels("public.signup.fields.phone")}
                        <FieldRequirement state={fields.phone} />
                      </span>
                      <input
                        type="tel"
                        autoComplete="tel"
                        className="input min-h-11 tabular-nums lg:min-h-10"
                        placeholder={phoneSamplePlaceholder}
                        maxLength={40}
                        required={fields.phone === "required"}
                        aria-describedby={phoneHelpId}
                        value={draft.phone ?? ""}
                        onChange={(event) =>
                          change({ phone: event.target.value })
                        }
                      />
                    </label>
                    <p
                      id={phoneHelpId}
                      className={
                        phoneMissing
                          ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                          : "muted mt-1.5 text-xs"
                      }
                    >
                      {phoneMissing && (
                        <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                      )}
                      <span className="min-w-0">
                        {labels(
                          phoneMissing
                            ? "public.signup.help.phoneNeededForContact"
                            : "public.signup.help.phone",
                        )}
                      </span>
                    </p>
                  </div>
                )}
                {fields.preferredContact !== "hidden" && (
                  <div className="min-w-0">
                    <label className="block space-y-1">
                      <span className="label">
                        {labels("signupFields.labels.preferredContact")}
                        <FieldRequirement state={fields.preferredContact} />
                      </span>
                      <input
                        ref={preferredContactRef}
                        className="input min-h-11 lg:min-h-10"
                        placeholder={
                          selectedContactOption &&
                          selectedContactOption.sample.length > 0
                            ? selectedContactOption.sample
                            : defaultContactSamplePlaceholder
                        }
                        maxLength={200}
                        required={fields.preferredContact === "required"}
                        aria-describedby={preferredContactHelpId}
                        value={draft.preferredContact}
                        onChange={(event) => {
                          const next = event.target.value;
                          if (next.trim()) {
                            const detected = detectConfiguredContactMethod(
                              next,
                              contactMethodOptions,
                              builtinContactLabels,
                            );
                            if (detected && detected !== "other") {
                              setOtherContactSelected(false);
                            }
                          }
                          change({ preferredContact: next });
                        }}
                      />
                    </label>
                    <p
                      id={preferredContactHelpId}
                      className={
                        inlinePhoneMissing
                          ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                          : "muted mt-1.5 text-xs"
                      }
                    >
                      {inlinePhoneMissing && (
                        <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                      )}
                      <span className="min-w-0">
                        {inlinePhoneMissing
                          ? labels("formValidation.includePhoneInContact")
                          : labels("public.signup.help.preferredContact")}
                      </span>
                    </p>
                  </div>
                )}
              </div>
            )}
          </FormSection>
          <FormSection title={labels("signupSections.subjectsTitle")}>
            <div className="grid gap-4 sm:grid-cols-2">
              {subjectSelect("firstChoiceId", true)}
              {(fields.secondSubject !== "hidden" ||
                locked.has(draft.secondChoiceId ?? "") ||
                droppedIds.has(draft.secondChoiceId ?? "") ||
                droppedIds.has(snapshot.answers.secondChoiceId ?? "")) &&
                subjectSelect(
                  "secondChoiceId",
                  fields.secondSubject === "required",
                )}
            </div>
          </FormSection>
          {fields.availability !== "hidden" && (
            <fieldset
              className="min-w-0 space-y-3"
              aria-describedby={
                availabilityTooFew
                  ? "student-signup-availability-error"
                  : undefined
              }
            >
              <legend className="section-title">
                {labels("signupFields.labels.availability")}
                <FieldRequirement state={fields.availability} />
              </legend>
              <p className="muted text-sm">{t("availabilityHelp")}</p>
              {!!options.data &&
                fields.availability === "required" &&
                requiredSlotCount > 1 && (
                  <p className="muted text-xs">
                    {labels("public.signup.help.multiSubjectAvailability", {
                      count: requiredSlotCount,
                    })}
                  </p>
                )}
              <AvailabilitySlotPicker
                slots={slots}
                selectedIds={draft.slotIds}
                invalid={availabilityTooFew}
                isSlotDisabled={(slot) =>
                  !available.some((active) => active.id === slot.id) &&
                  !draft.slotIds.includes(slot.id)
                }
                onToggle={(slotId) =>
                  change({
                    slotIds: draft.slotIds.includes(slotId)
                      ? draft.slotIds.filter((id) => id !== slotId)
                      : [...draft.slotIds, slotId],
                  })
                }
              />
              {availabilityTooFew && (
                <p
                  id="student-signup-availability-error"
                  role="alert"
                  className="text-sm text-red-700"
                >
                  {requiredSlotCount > 1
                    ? validationText("selectAtLeastSlotsForSubjects", {
                        count: requiredSlotCount,
                      })
                    : validationText("selectAtLeastOneSlot")}
                </p>
              )}
            </fieldset>
          )}
          <FormSection title={labels("signupSections.agreementTitle")}>
            <p className="muted text-sm">{t("evidenceFixed")}</p>
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="font-medium">
                  {labels("signupFields.labels.signatureName")}
                </dt>
                <dd>{snapshot.originalSignature || t("notProvided")}</dd>
              </div>
              <div>
                <dt className="font-medium">{t("policyRevision")}</dt>
                <dd className="break-all">{snapshot.originalPolicyRevision}</dd>
              </div>
            </dl>
          </FormSection>
          {managed && (
            <label className="block space-y-1">
              <span className="label">
                {t("managedReasonLabel")}
                <FieldRequirement state="required" />
              </span>
              <textarea
                className="input min-h-24 w-full"
                rows={3}
                maxLength={1000}
                required
                placeholder={t("managedReasonPlaceholder")}
                value={overrideReason}
                onChange={(event) => {
                  setOverrideReason(event.target.value);
                  attempt.current = null;
                  setHasAttempt(false);
                  setSaved(false);
                }}
              />
            </label>
          )}
        </fieldset>
        <FormActions>
          <Button type="submit" variant="primary" disabled={blocked}>
            {t(working ? "saving" : managed ? "headEdit" : "save")}
          </Button>
          <Button
            variant="secondary"
            disabled={busy || acceptedVersion !== null || !!approvalId}
            onClick={() => void reload()}
          >
            {t("reload")}
          </Button>
        </FormActions>
        <p className="muted text-xs">{t("reloadHelp")}</p>
        {review && (
          <TimedActionDialog
            action="SIGNUP_EDIT"
            target={requestId}
            title={t("headEdit")}
            message={t("headConsequences")}
            busy={working || headMutation.isPending}
            error={failure ?? undefined}
            hideInlineError
            canConfirm={!blocked}
            onCancel={() => setReview(false)}
            onConfirm={(ticket) => void save(ticket)}
          />
        )}
      </form>
      {!managed &&
        (Boolean(query.data?.isInvalid) || Boolean(query.data?.appeal)) && (
          <OwnedSignupAppeal
            request={query.data ?? snapshot}
            readBlocked={readError}
            onRefresh={async () => {
              // Refresh the card's appeal summary as well as this exact source,
              // while the answer draft remains owned by its separate editor.
              const [source, parent] = await Promise.allSettled([
                query.refetch(),
                invalidateAndReport(utils.studentWorkflow.mine),
              ]);
              if (source.status === "rejected")
                return { error: source.reason as unknown };
              return {
                data: source.value.data,
                error:
                  source.value.error ??
                  (parent.status === "rejected"
                    ? (parent.reason as unknown)
                    : undefined),
              };
            }}
          />
        )}
    </>
  );
}

/** The applicant's appeal is an independent draft/version scope. Refreshing it
 * must not replace the signup-answer draft or expose a staff-only screening note. */
function OwnedSignupAppeal({
  request,
  onRefresh,
  readBlocked,
}: {
  request: Snapshot;
  onRefresh: () => Promise<{ data?: Snapshot; error?: unknown }>;
  readBlocked: boolean;
}) {
  const t = useTranslations("signupAppeal");
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const mutation = api.studentWorkflow.appealOwnedSignup.useMutation();
  const [reason, setReason] = useState("");
  const [version, setVersion] = useState(request.invalidityVersion);
  const [working, setWorking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [submittedToast, setSubmittedToast] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [hasAttempt, setHasAttempt] = useState(false);
  const busy = useDialogPending(working || mutation.isPending);
  const admitted = useRef(false);
  const attempt = useRef<{ reason: string; clientKey: string } | null>(null);
  if (
    request.invalidityVersion !== version &&
    reason === "" &&
    !hasAttempt &&
    !accepted &&
    !failure &&
    !busy &&
    !readBlocked
  ) {
    setVersion(request.invalidityVersion);
  }
  const changed = request.invalidityVersion !== version;
  const refresh = async (adoptVersion = false) => {
    if (admitted.current || busy) return;
    admitted.current = true;
    setWorking(true);
    try {
      const fresh = await onRefresh();
      if (fresh.error || !fresh.data) throw new Error(t("loadFailed"));
      if (adoptVersion) {
        setVersion(fresh.data.invalidityVersion);
        attempt.current = null;
        setHasAttempt(false);
      }
      setRefreshFailed(false);
      setFailure(null);
    } catch {
      setRefreshFailed(true);
      setFailure(t("loadFailed"));
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const submit = async () => {
    if (
      admitted.current ||
      busy ||
      readBlocked ||
      changed ||
      accepted ||
      !request.canAppeal
    )
      return;
    if (!reason.trim()) {
      markAttempted();
      return;
    }
    admitted.current = true;
    setWorking(true);
    setFailure(null);
    if (!attempt.current) {
      attempt.current = {
        reason: reason.trim(),
        clientKey: crypto.randomUUID(),
      };
      setHasAttempt(true);
    }
    try {
      await mutation.mutateAsync({
        id: request.id,
        expectedInvalidityVersion: version,
        ...attempt.current,
      });
      setAccepted(true);
      setSubmittedToast(true);
      const fresh = await onRefresh();
      if (fresh.error) {
        setRefreshFailed(true);
        setFailure(t("loadFailed"));
      }
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t("saveFailed"));
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };
  const state = request.appeal?.state;
  return (
    <section className="mt-6 space-y-4 border-t border-slate-200 pt-6">
      <h3 className="section-title">{t("title")}</h3>
      <p className="muted text-sm">{t("help")}</p>
      {state && (
        <InlineNotice announcement="status">
          {t(
            state === "PENDING"
              ? "pending"
              : state === "ACCEPTED"
                ? "accepted"
                : "rejected",
          )}
        </InlineNotice>
      )}
      {request.appeal && (
        <blockquote className="rounded-lg bg-slate-50 p-3 text-sm break-words whitespace-pre-wrap">
          {request.appeal.reason}
        </blockquote>
      )}
      {submittedToast && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSubmittedToast(false)}
        >
          {t("submitted")}
        </StatusToast>
      )}
      {failure && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setFailure(null)}
        >
          {failure}
        </StatusToast>
      )}
      {(changed || refreshFailed) && (
        <InlineNotice
          tone="warning"
          action={
            <Button disabled={busy} onClick={() => void refresh(!accepted)}>
              {t(accepted ? "retry" : "reload")}
            </Button>
          }
        >
          {t(changed ? "changed" : "loadFailed")}
        </InlineNotice>
      )}
      {!accepted && request.canAppeal && state !== "PENDING" && (
        <form
          ref={containerRef}
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <fieldset
            className="space-y-4"
            disabled={busy || changed || readBlocked}
            aria-busy={working}
          >
            <div>
              <label className="block space-y-1">
                <span className="label">
                  {t("reason")}
                  <FieldRequirement state="required" />
                </span>
                <textarea
                  className="input min-h-32"
                  rows={4}
                  maxLength={2000}
                  required
                  aria-invalid={attempted && !reason.trim() ? true : undefined}
                  aria-describedby={
                    attempted && !reason.trim()
                      ? "owned-signup-appeal-reason-error"
                      : undefined
                  }
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                    attempt.current = null;
                    setHasAttempt(false);
                  }}
                />
              </label>
              <FieldError id="owned-signup-appeal-reason-error">
                {attempted && !reason.trim()
                  ? validationText("enterReason")
                  : null}
              </FieldError>
            </div>
            <FormActions>
              <Button type="submit" variant="primary">
                {t(working ? "submitting" : "submit")}
              </Button>
            </FormActions>
          </fieldset>
        </form>
      )}
      {!request.canAppeal && !request.appeal && (
        <p className="muted text-sm">{t("closed")}</p>
      )}
    </section>
  );
}
