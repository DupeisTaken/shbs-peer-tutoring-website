"use client";

import { useCallback, useRef, useState } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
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
import {
  SignupTransitionNotice,
  useSignupClock,
} from "~/app/signup/signup-transition-notice";
import { publicSignupView } from "~/lib/public-signup-transition";
import { resolveRecruitmentNoticeWindow } from "~/lib/recruitment-notice-window";
import {
  RecruitmentNotice,
  useRecruitmentStatus,
} from "~/app/_components/recruitment-notice";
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
  SignedInPrefilledNameFields,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";
import { usePrefilledField } from "~/app/_components/use-prefilled-field";
import {
  clearRetiredTutorSubjectRows,
  emptyRow,
  TutorSubjectPicker,
  type CourseRow,
} from "./tutor-subject-picker";
import {
  TutorSignupGateView,
  TutorSignupSuccessView,
} from "./tutor-signup-status-panels";

export function TutorSignupForm() {
  const { APP_TITLE } = useBranding();
  const t = useTranslations();
  const locale = useLocale();
  // Boundary transitions (opensAt/closesAt/pendingActivation) are scheduled
  // directly by useSignupClock + SignupTransitionNotice; idle tabs do not poll.
  const options = api.application.options.useQuery(undefined, {
    refetchInterval: false,
  });
  const policy = api.application.policy.useQuery(
    { locale },
    { placeholderData: keepPreviousData },
  );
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
  const [preferredContact, setPreferredContact] = usePrefilledField(
    "",
    isSignedInReady ? signedInAccount.preferredContact : undefined,
  );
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
    const reconciled = clearRetiredTutorSubjectRows(
      rows,
      activeCourseIds,
      fields,
    );
    if (reconciled.retiredCount > 0) {
      setRows(reconciled.rows);
      setRemovedSubjectCount(removedSubjectCount + reconciled.retiredCount);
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
    Boolean(policy.isPlaceholderData) ||
    Boolean(policy.isFetching) ||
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
      <TutorSignupSuccessView
        signedIn
        name={signedInAccount.name}
        email={signedInAccount.email}
      />
    );
  }

  if (submit.isSuccess) {
    return (
      <TutorSignupSuccessView
        signedIn={false}
        name={name.trim()}
        email={email.trim()}
      />
    );
  }

  // An empty picker or an unreadable policy is not an actionable application form.
  // Keep retry local to these reads; submitting again is never the recovery action.
  if ((options.isError && !options.data) || (policy.isError && !policy.data)) {
    return (
      <TutorSignupGateView
        kind="loadError"
        onRetry={() => {
          void options.refetch();
          void policy.refetch();
        }}
      />
    );
  }
  if (
    (options.isLoading && !options.data) ||
    (policy.isLoading && !policy.data)
  ) {
    return <TutorSignupGateView kind="loading" />;
  }
  if (needsOnboarding) return <TutorSignupGateView kind="needsOnboarding" />;
  if (alreadyActiveTutor) return <TutorSignupGateView kind="alreadyActive" />;
  if (tutorRevoked) return <TutorSignupGateView kind="revoked" />;
  if (hasPendingApplication) {
    return (
      <TutorSignupGateView
        kind="pendingApplication"
        account={signedInAccount}
      />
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
            window={resolveRecruitmentNoticeWindow({
              signupView,
              recruitment: options.data?.recruitment,
              verified: !options.isError,
            })}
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
                    onChange={(e) => setPreferredContact(e.target.value)}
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
          <TutorSubjectPicker
            rows={rows}
            courses={courses}
            fields={fields}
            chosen={chosen}
            readOnly={readOnly}
            attempted={attempted}
            removedSubjectCount={removedSubjectCount}
            onSelectSubject={(index, subjectId) =>
              // Clear all subject-specific qualification evidence whenever
              // the chosen subject changes so prior course details never carry over.
              setRows((rs) =>
                rs.map((r, idx) =>
                  idx === index
                    ? changeTutorSubjectRow(r, subjectId, emptyRow)
                    : r,
                ),
              )
            }
            onPatchRow={setRow}
          />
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
