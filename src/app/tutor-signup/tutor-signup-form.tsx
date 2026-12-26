"use client";
import { Button } from "~/app/_components/ui/button";
import {
  FormSection,
  FormActions,
  InlineNotice,
} from "~/app/_components/ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { FormPositionBar } from "~/app/_components/ui/form-position-bar";
import { isValidEmailAddress } from "~/lib/email-validation";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { nameDraft, fullPersonName } from "~/lib/person-name";

import { FieldRequirement } from "~/app/_components/field-requirement";

import { useCallback, useRef, useState } from "react";
import {
  SignupTransitionNotice,
  useSignupClock,
} from "~/app/signup/signup-transition-notice";
import { publicSignupView } from "~/lib/public-signup-transition";
import Link from "next/link";
import {
  RecruitmentNotice,
  useRecruitmentStatus,
} from "~/app/_components/recruitment-notice";
import { useLocale, useTranslations } from "next-intl";

import {
  signupSettings,
  fieldMissing,
  subjectFieldKey,
  normalizeTutorSubject,
  missingTutorSubject,
  hasEnoughDistinctSubjects,
  changeTutorSubjectRow,
} from "~/lib/signup-fields";
import {
  ProfilePolicyHint,
  ProfilePolicyError,
} from "~/app/_components/profile-policy";
import { api } from "~/trpc/react";
import { useBranding } from "~/app/_components/branding-provider";
import { PolicyAgreement } from "~/app/_components/policy-agreement";
import {
  OnboardingRequiredNotice,
  SignedInPrefilledNameFields,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";

type CourseRow = {
  subjectId: string;
  taken: boolean | undefined;
  grade: string;
  hasApScore: boolean | undefined;
  apScore: string;
  selfStudied: boolean | undefined;
  selfStudyNote: string;
};

const emptyRow: CourseRow = {
  subjectId: "",
  taken: undefined,
  grade: "",
  hasApScore: undefined,
  apScore: "",
  selfStudied: undefined,
  selfStudyNote: "",
};

export function TutorSignupForm() {
  const { APP_TITLE } = useBranding();
  const t = useTranslations();
  const locale = useLocale();
  // Boundary transitions (opensAt/closesAt/pendingActivation) are scheduled
  // directly by useSignupClock + SignupTransitionNotice; idle tabs do not poll.
  const options = api.application.options.useQuery(undefined, {
    refetchInterval: false,
  });
  const policy = api.application.policy.useQuery({ locale });
  const admitted = useRef(false);
  const submit = api.application.submit.useMutation({
    onSettled: () => {
      admitted.current = false;
    },
  });
  const submitSignedIn = api.application.submitSignedIn.useMutation({
    onSettled: () => {
      admitted.current = false;
    },
  });
  const signedInAccount = options.data?.signedInAccount ?? null;
  const isSignedInReady = signedInAccount?.ready === true;
  const needsOnboarding = signedInAccount?.needsOnboarding === true;
  const alreadyActiveTutor =
    isSignedInReady &&
    Boolean(signedInAccount.tutorId) &&
    signedInAccount.tutorStatus === "ACTIVE" &&
    !signedInAccount.tutorAccessRevoked;
  const tutorRevoked =
    isSignedInReady &&
    Boolean(signedInAccount.tutorId) &&
    signedInAccount.tutorAccessRevoked;
  const hasPendingApplication =
    isSignedInReady && signedInAccount.hasPendingApplication;
  const transition = options.data?.transition;
  const transitionNow = useSignupClock(transition?.serverNow, transition);
  const signupView = transition
    ? publicSignupView(transition, transitionNow)
    : null;
  const { refetch: refetchOptions } = options;
  const refreshRecruitment = useCallback(() => {
    void refetchOptions();
  }, [refetchOptions]);

  const [names, setNames] = useState(() => nameDraft());
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    hasLatinFields,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const validationText = useTranslations("formValidation");
  const name = fullPersonName(names);
  const [email, setEmail] = useState("");
  const [preferredContact, setPreferredContact] = useState("");
  const [preferredContactTouched, setPreferredContactTouched] = useState(false);
  if (
    isSignedInReady &&
    signedInAccount.preferredContact &&
    !preferredContactTouched &&
    !preferredContact
  ) {
    setPreferredContact(signedInAccount.preferredContact);
    setPreferredContactTouched(true);
  }
  const [rows, setRows] = useState<CourseRow[]>(
    Array.from({ length: 3 }, () => ({ ...emptyRow })),
  );
  const [agreedRevision, setAgreedRevision] = useState<string | null>(null);
  const agreed =
    !!policy.data?.revision && agreedRevision === policy.data.revision;

  const courses = options.data?.subjects ?? [];
  const fields = options.data?.fields ?? signupSettings(null).tutor;
  const [removedSubjectCount, setRemovedSubjectCount] = useState(0);
  const optionsReady = Boolean(
    !options.isLoading &&
      !options.isFetching &&
      !options.isError &&
      options.data &&
      Array.isArray(options.data.subjects),
  );
  if (optionsReady) {
    const activeCourseIds = new Set(courses.map((c) => c.id));
    const retiredCount = rows.filter(
      (row, idx) =>
        fields[subjectFieldKey(idx)] !== "hidden" &&
        Boolean(row.subjectId) &&
        !activeCourseIds.has(row.subjectId),
    ).length;
    if (retiredCount > 0) {
      setRows(
        rows.map((row, idx) =>
          fields[subjectFieldKey(idx)] !== "hidden" &&
          row.subjectId &&
          !activeCourseIds.has(row.subjectId)
            ? changeTutorSubjectRow(row, "", emptyRow)
            : row,
        ),
      );
      setRemovedSubjectCount(removedSubjectCount + retiredCount);
    }
  }

  const setRow = (i: number, patch: Partial<CourseRow>) =>
    setRows((rs) => rs.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const visibleRows = rows.filter(
    (_, i) => fields[subjectFieldKey(i)] !== "hidden",
  );
  const chosen = visibleRows.map((r) => r.subjectId).filter(Boolean);
  const requiredSubjectsComplete = rows.every(
    (row, i) => !fieldMissing(fields, subjectFieldKey(i), row.subjectId),
  );
  const qualificationsComplete = visibleRows
    .filter((r) => r.subjectId)
    .every((row) => {
      const isAp =
        courses.find((c) => c.id === row.subjectId)?.level?.apScored ?? false;
      return (
        missingTutorSubject(
          normalizeTutorSubject(row, fields, isAp),
          fields,
          isAp,
        ).length === 0
      );
    });
  const status = useRecruitmentStatus(options.data?.recruitment);
  const missing = [
    ...(!hasEnoughDistinctSubjects(courses, "tutor", fields)
      ? ["subjects"]
      : []),

    ...(!policy.data?.body?.trim() || !policy.data?.revision ? ["policy"] : []),
  ];
  const submitting = submit.isPending || submitSignedIn.isPending;
  const submitError = submitSignedIn.error ?? submit.error;
  const readOnly = status !== "open" || missing.length > 0;
  const systemBlocked =
    (!isSignedInReady && !namePolicyReady) ||
    readOnly ||
    options.isError ||
    policy.isError ||
    !policy.data?.revision ||
    submitting;
  const namesInvalid =
    !isSignedInReady && hasPersonNameErrors(names, nameFieldStates);
  const emailInvalid = !isSignedInReady && !isValidEmailAddress(email);
  const preferredContactInvalid = fieldMissing(
    fields,
    "preferredContact",
    preferredContact,
  );
  const duplicateSubjects = new Set(chosen).size !== chosen.length;
  const subjectsInvalid =
    !requiredSubjectsComplete ||
    !qualificationsComplete ||
    chosen.length < 1 ||
    duplicateSubjects;
  const agreedInvalid = !agreed;
  const hasFieldIssues =
    namesInvalid ||
    emailInvalid ||
    preferredContactInvalid ||
    subjectsInvalid ||
    agreedInvalid;
  const canSubmit = !systemBlocked && !hasFieldIssues;

  if (submitSignedIn.isSuccess && isSignedInReady) {
    return (
      <div className="card p-8 text-center">
        <h2 className="text-xl font-semibold text-slate-900">
          {t("public.tutorSignup.successTitle")}
        </h2>
        <p className="muted mt-2">
          {t("public.signedInSignup.tutorSuccessBody", {
            name: signedInAccount.name,
            email: signedInAccount.email,
          })}
        </p>
        <p className="muted mt-4">{t("public.applicationRetryNotice")}</p>
      </div>
    );
  }

  if (submit.isSuccess) {
    return (
      <div className="card p-8 text-center">
        <h2 className="text-xl font-semibold text-slate-900">
          {t("public.tutorSignup.successTitle")}
        </h2>
        <p className="muted mt-2">
          {t("public.tutorSignup.successBody", {
            name: name.trim(),
            email: email.trim(),
          })}
        </p>
        <p className="muted mt-4">{t("public.applicationRetryNotice")}</p>
        <p className="muted mt-4">
          {t("public.tutorSignup.journey.registerHelp")}
        </p>
        <Link
          href="/register"
          className="btn-secondary mt-4 min-h-11 lg:min-h-10"
        >
          {t("public.tutorSignup.haveCode")}
        </Link>
      </div>
    );
  }

  // An empty picker or an unreadable policy is not an actionable application form.
  // Keep retry local to these reads; submitting again is never the recovery action.
  if ((options.isError && !options.data) || (policy.isError && !policy.data))
    return (
      <section className="card space-y-4 p-6">
        <p role="alert">{t("public.tutorSignup.loadFailed")}</p>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            void options.refetch();
            void policy.refetch();
          }}
        >
          {t("survey.retry")}
        </button>
      </section>
    );
  if (
    (options.isLoading && !options.data) ||
    (policy.isLoading && !policy.data)
  )
    return (
      <p role="status" className="card p-6">
        {t("workflows.loading")}
      </p>
    );
  if (needsOnboarding) {
    return <OnboardingRequiredNotice />;
  }
  if (alreadyActiveTutor) {
    return (
      <InlineNotice
        tone="info"
        announcement="status"
        action={
          <Link href="/dashboard" className="btn-primary">
            {t("public.signedInSignup.openTutorDashboard")}
          </Link>
        }
      >
        <p>{t("public.signedInSignup.tutorAlreadyActive")}</p>
      </InlineNotice>
    );
  }
  if (tutorRevoked) {
    return (
      <InlineNotice tone="warning" announcement="status">
        <p>{t("public.signedInSignup.tutorRevoked")}</p>
      </InlineNotice>
    );
  }
  if (hasPendingApplication) {
    return (
      <div className="space-y-4">
        <SignedInSignupNotice
          name={signedInAccount.name}
          email={signedInAccount.email}
          returnTo="/tutor-signup"
        />
        <InlineNotice tone="info" announcement="status">
          <p>{t("public.signedInSignup.tutorPendingApplication")}</p>
        </InlineNotice>
      </div>
    );
  }
  return (
    <div className="space-y-5">
      {/* Cached prerequisites and controlled drafts stay mounted during recovery. */}
      {(options.isError || policy.isError) && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              onClick={() => {
                void options.refetch();
                void policy.refetch();
              }}
            >
              {t("survey.retry")}
            </Button>
          }
        >
          {t("public.signupFormLoadFailed")}
        </InlineNotice>
      )}
      {readOnly && (
        <>
          {transition && (
            <SignupTransitionNotice
              audience="tutor"
              data={transition}
              now={transitionNow}
              refresh={refreshRecruitment}
              verified={!options.isError}
            />
          )}
          <RecruitmentNotice
            status={status}
            missing={missing}
            window={
              signupView?.next
                ? undefined
                : signupView?.state === "currentScheduled" &&
                    options.data?.recruitment
                  ? {
                      ...options.data.recruitment,
                      opensAt: null,
                      previewUrl: null,
                    }
                  : options.data?.recruitment
            }
            policy={policy.data}
          />
        </>
      )}
      <form
        ref={containerRef}
        noValidate
        className="card relative p-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (admitted.current || systemBlocked || !policy.data) return;
          if (!canSubmit) {
            markAttempted();
            return;
          }
          admitted.current = true;
          const normalizedSubjects = rows.map((row, i) =>
            fields[subjectFieldKey(i)] === "hidden"
              ? { subjectId: "" }
              : normalizeTutorSubject(
                  row,
                  fields,
                  courses.find((c) => c.id === row.subjectId)?.level
                    ?.apScored ?? false,
                ),
          );
          const contactValue =
            fields.preferredContact === "hidden"
              ? ""
              : preferredContact.trim();
          if (isSignedInReady) {
            submitSignedIn.mutate({
              agreed: true,
              policyRevision: policy.data.revision,
              preferredContact: contactValue,
              subjects: normalizedSubjects,
            });
            return;
          }
          submit.mutate({
            ...names,
            name: name.trim(),
            email: email.trim(),
            agreed: true,
            policyRevision: policy.data.revision,
            preferredContact: contactValue,
            // Keep all three positions so a hidden second choice cannot shift the third.
            subjects: normalizedSubjects,
          });
        }}
      >
        <FormPositionBar
          formRef={containerRef}
          sections={[
            {
              id: "tutor-signup-identity",
              label: t("signupSections.identityTitle"),
            },
            {
              id: "tutor-signup-subjects",
              label: t("signupSections.subjectsTitle"),
            },
            {
              id: "tutor-signup-agreement",
              label: t("signupSections.agreementTitle"),
            },
          ]}
        />
        {/* Native fieldset prevents mouse, keyboard and assistive-input edits in preview mode. */}
        <fieldset
          disabled={readOnly || submitting}
          aria-busy={submitting}
          className="min-w-0 space-y-6"
          aria-label={t("recruitment.responses")}
        >
          <FormSection
            id="tutor-signup-identity"
            title={t("signupSections.identityTitle")}
          >
            {isSignedInReady && (
              <>
                <SignedInSignupNotice
                  name={signedInAccount.name}
                  email={signedInAccount.email}
                  returnTo="/tutor-signup"
                  disabled={submitting}
                />
                {signedInAccount.role === "VIEWER" && (
                  <InlineNotice tone="info" announcement="status">
                    {t("public.signedInSignup.viewerToTutorNote")}
                  </InlineNotice>
                )}
              </>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                {isSignedInReady ? (
                  <SignedInPrefilledNameFields
                    accountType="TUTOR"
                    account={signedInAccount}
                  />
                ) : (
                  <PersonNameFields
                    onPolicyAvailabilityChange={observeNamePolicy}
                    accountType="TUTOR"
                    value={names}
                    onChange={setNames}
                    showValidation={attempted}
                  />
                )}
              </div>
              <div className="min-w-0">
                <label className="block space-y-1">
                  <span className="label">
                    {t("public.tutorSignup.fields.email")}
                    <FieldRequirement state="required" />
                  </span>
                  <input
                    type="email"
                    className="input min-h-11 lg:min-h-10"
                    value={isSignedInReady ? signedInAccount.email : email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    spellCheck={false}
                    required
                    readOnly={isSignedInReady}
                    aria-invalid={
                      !isSignedInReady && attempted && emailInvalid
                        ? true
                        : undefined
                    }
                    aria-describedby={
                      !isSignedInReady && attempted && emailInvalid
                        ? "tutor-signup-email-error"
                        : undefined
                    }
                  />
                </label>
                <FieldError id="tutor-signup-email-error">
                  {!isSignedInReady && attempted && emailInvalid
                    ? validationText("enterValidEmail")
                    : null}
                </FieldError>
              </div>
            </div>

            {!isSignedInReady && hasLatinFields && <ProfilePolicyHint />}

            {fields.preferredContact !== "hidden" && (
              <div>
                <label className="block space-y-1">
                  <span className="label">
                    {t("signupFields.labels.preferredContact")}
                    <FieldRequirement state={fields.preferredContact} />
                  </span>
                  <input
                    className="input min-h-11 lg:min-h-10"
                    value={preferredContact}
                    onChange={(e) => {
                      setPreferredContactTouched(true);
                      setPreferredContact(e.target.value);
                    }}
                    placeholder={t(
                      "public.tutorSignup.placeholders.preferredContact",
                    )}
                    required={fields.preferredContact === "required"}
                    aria-invalid={
                      attempted && preferredContactInvalid ? true : undefined
                    }
                    aria-describedby={
                      attempted && preferredContactInvalid
                        ? "tutor-signup-contact-help tutor-signup-contact-error"
                        : "tutor-signup-contact-help"
                    }
                  />
                </label>
                <span
                  id="tutor-signup-contact-help"
                  className="muted mt-1 block text-xs"
                >
                  {t("public.tutorSignup.help.preferredContact")}
                </span>
                <FieldError id="tutor-signup-contact-error">
                  {attempted && preferredContactInvalid
                    ? validationText("requiredField")
                    : null}
                </FieldError>
              </div>
            )}
          </FormSection>
          <FormSection
            id="tutor-signup-subjects"
            title={t("signupSections.subjectsTitle")}
          >
            <div>
              {removedSubjectCount > 0 && (
                <div className="mb-3">
                  <InlineNotice tone="warning" announcement="status">
                    {t("public.signup.help.removedUnavailableSubjects", {
                      count: removedSubjectCount,
                    })}
                  </InlineNotice>
                </div>
              )}
              <p className="muted mb-2">
                {t("public.tutorSignup.coursesHelp")}
              </p>
              <div className="space-y-3">
                {rows.map((row, i) => {
                  if (fields[subjectFieldKey(i)] === "hidden") return null;
                  const usedElsewhere = rows
                    .filter(
                      (_, idx) =>
                        idx !== i && fields[subjectFieldKey(idx)] !== "hidden",
                    )
                    .map((r) => r.subjectId);
                  const selected = courses.find((c) => c.id === row.subjectId);
                  // Preview includes conditional AP questions without requiring a subject selection.
                  const isAp = readOnly || (selected?.level?.apScored ?? false);
                  const subjectMissing =
                    fieldMissing(fields, subjectFieldKey(i), row.subjectId) ||
                    (i === 0 && chosen.length === 0);
                  const subjectDuplicated =
                    Boolean(row.subjectId) &&
                    usedElsewhere.includes(row.subjectId);
                  const rowMissingFields = row.subjectId
                    ? new Set(
                        missingTutorSubject(
                          normalizeTutorSubject(row, fields, isAp),
                          fields,
                          isAp,
                        ),
                      )
                    : new Set<string>();
                  const rowHasError =
                    attempted &&
                    (subjectMissing ||
                      subjectDuplicated ||
                      rowMissingFields.size > 0);
                  return (
                    <fieldset
                      key={i}
                      className={`min-w-0 space-y-3 rounded-lg border p-3 transition-colors ${
                        rowHasError
                          ? "border-red-400 bg-red-50/30"
                          : "border-slate-200"
                      }`}
                    >
                      <legend className="sr-only">
                        {selected
                          ? `${t(`signupFields.labels.${subjectFieldKey(i)}`)} — ${selected.name}`
                          : t(`signupFields.labels.${subjectFieldKey(i)}`)}
                      </legend>
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-end gap-2">
                          <label className="min-w-0 flex-1 space-y-1">
                            <span className="label">
                              {t(`signupFields.labels.${subjectFieldKey(i)}`)}
                              <FieldRequirement
                                state={fields[subjectFieldKey(i)]}
                              />
                            </span>
                            <select
                              className="select min-h-11 w-full max-w-full min-w-0 lg:min-h-10"
                              aria-invalid={
                                attempted &&
                                (subjectMissing || subjectDuplicated)
                                  ? true
                                  : undefined
                              }
                              aria-describedby={
                                [
                                  selected ? `tutor-subject-${i}` : null,
                                  attempted &&
                                  (subjectMissing || subjectDuplicated)
                                    ? `tutor-subject-${i}-error`
                                    : null,
                                ]
                                  .filter(Boolean)
                                  .join(" ") || undefined
                              }
                              required={
                                fields[subjectFieldKey(i)] === "required"
                              }
                              value={row.subjectId}
                              onChange={(e) =>
                                // Clear all subject-specific qualification evidence whenever
                                // the chosen subject changes so prior course details never carry over.
                                setRows((rs) =>
                                  rs.map((r, idx) =>
                                    idx === i
                                      ? changeTutorSubjectRow(
                                          r,
                                          e.target.value,
                                          emptyRow,
                                        )
                                      : r,
                                  ),
                                )
                              }
                            >
                              <option value="">
                                {t(
                                  "public.tutorSignup.placeholders.selectCourse",
                                )}
                              </option>
                              {courses
                                .filter(
                                  (c) =>
                                    c.id === row.subjectId ||
                                    !usedElsewhere.includes(c.id),
                                )
                                .map((c) => (
                                  <option key={c.id} value={c.id}>
                                    {c.name}
                                    {c.level ? ` (${c.level.name})` : ""}
                                  </option>
                                ))}
                            </select>
                          </label>
                          {selected?.level && (
                            <span className="badge-slate mb-2">
                              {selected.level.name}
                            </span>
                          )}
                        </div>
                        <FieldError id={`tutor-subject-${i}-error`}>
                          {attempted && subjectDuplicated
                            ? validationText("duplicateSubject")
                            : attempted && subjectMissing
                              ? validationText("selectSubject")
                              : null}
                        </FieldError>
                        {/* Native selects cannot wrap a long selected label; keep the complete name readable. */}
                        {selected && (
                          <p
                            id={`tutor-subject-${i}`}
                            className="muted w-full min-w-0 text-xs break-words"
                          >
                            {selected.name}
                          </p>
                        )}
                      </div>

                      {/* Required flags ask for an answer, never require a positive qualification. */}
                      {(readOnly || row.subjectId) && (
                        <div className="flex flex-wrap items-start gap-3">
                          {(
                            ["taken", "hasApScore", "selfStudied"] as const
                          ).map((key) => {
                            if (
                              fields[key] === "hidden" ||
                              (key === "hasApScore" && !isAp)
                            )
                              return null;
                            const qualMissing =
                              attempted && rowMissingFields.has(key);
                            if (fields[key] === "required") {
                              return (
                                <div key={key} className="min-w-0">
                                  <label className="flex min-h-11 flex-wrap items-center gap-2 text-sm">
                                    <span>
                                      {t(`public.tutorSignup.qual.${key}`)}
                                      <FieldRequirement state={fields[key]} />
                                    </span>
                                    <select
                                      className="select min-h-11 lg:min-h-10"
                                      required
                                      aria-label={t(
                                        `public.tutorSignup.qual.${key}`,
                                      )}
                                      aria-invalid={
                                        qualMissing ? true : undefined
                                      }
                                      aria-describedby={
                                        qualMissing
                                          ? `tutor-subject-${i}-${key}-error`
                                          : undefined
                                      }
                                      value={
                                        row[key] == null ? "" : String(row[key])
                                      }
                                      onChange={(e) =>
                                        setRow(i, {
                                          [key]:
                                            e.target.value === ""
                                              ? undefined
                                              : e.target.value === "true",
                                        })
                                      }
                                    >
                                      <option value="">
                                        {t("signupFields.answer")}
                                      </option>
                                      <option value="true">
                                        {t("signupFields.yes")}
                                      </option>
                                      <option value="false">
                                        {t("signupFields.no")}
                                      </option>
                                    </select>
                                  </label>
                                  <FieldError
                                    id={`tutor-subject-${i}-${key}-error`}
                                  >
                                    {qualMissing
                                      ? validationText("selectOption")
                                      : null}
                                  </FieldError>
                                </div>
                              );
                            }
                            return (
                              <label
                                key={key}
                                className="flex min-h-11 flex-wrap items-center gap-2 text-sm"
                              >
                                <span>
                                  {t(`public.tutorSignup.qual.${key}`)}
                                  <FieldRequirement state={fields[key]} />
                                </span>
                                <input
                                  type="checkbox"
                                  checked={row[key] ?? false}
                                  onChange={(e) =>
                                    setRow(i, { [key]: e.target.checked })
                                  }
                                />
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {/* Detail boxes — each appears only when its tick is set. */}
                      {(readOnly || row.subjectId) &&
                        fields.taken !== "hidden" &&
                        fields.grade !== "hidden" &&
                        (readOnly || row.taken) && (
                          <div>
                            <label className="block space-y-1">
                              <span className="label">
                                {t("public.tutorSignup.fields.grade")}
                                <FieldRequirement state={fields.grade} />
                              </span>
                              <input
                                className="input min-h-11 w-full lg:min-h-10"
                                required={fields.grade === "required"}
                                aria-invalid={
                                  attempted && rowMissingFields.has("grade")
                                    ? true
                                    : undefined
                                }
                                aria-describedby={
                                  attempted && rowMissingFields.has("grade")
                                    ? `tutor-subject-${i}-grade-error`
                                    : undefined
                                }
                                value={row.grade}
                                onChange={(e) =>
                                  setRow(i, { grade: e.target.value })
                                }
                                placeholder={t(
                                  "public.tutorSignup.placeholders.grade",
                                )}
                              />
                            </label>
                            <FieldError id={`tutor-subject-${i}-grade-error`}>
                              {attempted && rowMissingFields.has("grade")
                                ? validationText("requiredField")
                                : null}
                            </FieldError>
                          </div>
                        )}

                      {(readOnly || row.subjectId) &&
                        isAp &&
                        fields.hasApScore !== "hidden" &&
                        fields.apScore !== "hidden" &&
                        (readOnly || row.hasApScore) && (
                          <div>
                            <label className="block space-y-1">
                              <span className="label">
                                {t("public.tutorSignup.fields.apScore")}
                                <FieldRequirement state={fields.apScore} />
                              </span>
                              <input
                                className="input min-h-11 w-full lg:min-h-10"
                                required={fields.apScore === "required"}
                                aria-invalid={
                                  attempted && rowMissingFields.has("apScore")
                                    ? true
                                    : undefined
                                }
                                aria-describedby={
                                  attempted && rowMissingFields.has("apScore")
                                    ? `tutor-subject-${i}-ap-error`
                                    : undefined
                                }
                                value={row.apScore}
                                onChange={(e) =>
                                  setRow(i, { apScore: e.target.value })
                                }
                                placeholder={t(
                                  "public.tutorSignup.placeholders.apScore",
                                )}
                              />
                            </label>
                            <FieldError id={`tutor-subject-${i}-ap-error`}>
                              {attempted && rowMissingFields.has("apScore")
                                ? validationText("requiredField")
                                : null}
                            </FieldError>
                          </div>
                        )}

                      {(readOnly || row.subjectId) &&
                        fields.selfStudied !== "hidden" &&
                        fields.selfStudyNote !== "hidden" &&
                        (readOnly || row.selfStudied) && (
                          <div>
                            <label className="block space-y-1">
                              <span className="label">
                                {t("public.tutorSignup.fields.selfStudyNote")}
                                <FieldRequirement
                                  state={fields.selfStudyNote}
                                />
                              </span>
                              <textarea
                                className="textarea w-full"
                                rows={2}
                                required={fields.selfStudyNote === "required"}
                                aria-invalid={
                                  attempted &&
                                  rowMissingFields.has("selfStudyNote")
                                    ? true
                                    : undefined
                                }
                                aria-describedby={
                                  attempted &&
                                  rowMissingFields.has("selfStudyNote")
                                    ? `tutor-subject-${i}-selfstudy-error`
                                    : undefined
                                }
                                value={row.selfStudyNote}
                                onChange={(e) =>
                                  setRow(i, { selfStudyNote: e.target.value })
                                }
                                placeholder={t(
                                  "public.tutorSignup.placeholders.selfStudyNote",
                                )}
                              />
                            </label>
                            <FieldError
                              id={`tutor-subject-${i}-selfstudy-error`}
                            >
                              {attempted &&
                              rowMissingFields.has("selfStudyNote")
                                ? validationText("requiredField")
                                : null}
                            </FieldError>
                          </div>
                        )}
                    </fieldset>
                  );
                })}
              </div>
            </div>
          </FormSection>
          <FormSection
            id="tutor-signup-agreement"
            title={t("signupSections.agreementTitle")}
          >
            {/* Policy agreement (gated on reading the policy) */}
            <PolicyAgreement
              key={policy.data?.revision}
              messageKey="public.tutorSignup.agree"
              appTitle={APP_TITLE}
              policy={policy.data}
              checked={agreed}
              invalid={attempted && agreedInvalid}
              errorMessage={
                attempted && agreedInvalid
                  ? validationText("agreePolicy")
                  : undefined
              }
              onChange={(value) =>
                setAgreedRevision(
                  value ? (policy.data?.revision ?? null) : null,
                )
              }
            />
          </FormSection>

          {submitError && (
            <p role="alert" className="text-sm text-red-600">
              <ProfilePolicyError message={submitError.message} />
            </p>
          )}

          <FormActions>
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={systemBlocked}
            >
              {submitting
                ? t("public.tutorSignup.submitting")
                : t("public.tutorSignup.submit")}
            </Button>
          </FormActions>
        </fieldset>
      </form>
    </div>
  );
}
