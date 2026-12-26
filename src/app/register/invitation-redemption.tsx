"use client";
import { CodeInput } from "~/app/_components/ui/code-field";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import {
  localizedSnapshot,
  policySnapshotDocuments,
} from "~/lib/policy-evidence";
import { formatWeekday, minToHm } from "~/lib/time";
import {
  ConfiguredPersonNameFields as PersonNameFields,
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { nameDraft } from "~/lib/person-name";
import { participantNameLabel } from "~/app/_components/participant-name";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { RegistrationProgress } from "~/app/_components/registration-progress";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import { FormActions, InlineNotice } from "~/app/_components/ui/patterns";
import { SignupError } from "~/app/_components/signup-error";
import { AcademicError } from "~/app/_components/academic-error";
import {
  OfferedGradeSelect,
  ProfilePolicyLoadError,
  useProfilePolicy,
} from "~/app/_components/profile-policy";
import { invitationSignIn, switchInvitationAccount } from "./actions";
import { SignupProgress } from "../signup/signup-progress";
import { SigninAccess } from "../signup/signin-access";

/** A proof-bound review shows the posted request separately from canonical account
 * identity. Consent uses the saved snapshot, never a newly edited policy document. */
export function InvitationSignupReview({
  request,
}: {
  request: NonNullable<
    RouterOutputs["accountInvitation"]["review"]["signupRequest"]
  >;
}) {
  const t = useTranslations("signupEditing");
  const labels = useTranslations();
  const locale = useLocale();
  const format = useFormatter();
  const answers = request.answers;
  const document = localizedSnapshot(
    policySnapshotDocuments(request.policySnapshot),
    locale,
  );
  const subject = (id: string | undefined) =>
    id
      ? (request.subjects.find((value) => value.id === id)?.name ?? id)
      : undefined;
  const fields: ReadonlyArray<
    readonly [string, string | null | undefined, boolean]
  > = [
      [t("submittedName"), answers.englishName, false],
      [t("submittedFirstName"), answers.firstName, false],
      [t("submittedLastName"), answers.lastName, false],
      [t("submittedPreferredName"), answers.preferredName, false],
      [t("submittedAlternativeNames"), answers.alternativeNames, false],
      [t("submittedLatinName"), answers.preferredLatinName, false],
      [labels("survey.emailLabel"), answers.email ?? undefined, true],
      [labels("public.signup.fields.gradeLevel"), answers.gradeLevel ?? undefined, false],
      [labels("public.signup.fields.phone"), answers.phone ?? undefined, false],
      [
        labels("signupFields.labels.preferredContact"),
        answers.preferredContact,
        false,
      ],
      [
        labels("public.signup.fields.firstChoice"),
        subject(answers.firstChoiceId),
        true,
      ],
      [
        labels("public.signup.fields.secondChoice"),
        subject(answers.secondChoiceId),
        false,
      ],
    ];
  const visibleFields = fields.filter(
    ([, value, required]) => required || Boolean(value?.trim()),
  );
  return (
    <section
      aria-label={t("replacementReview")}
      className="border-accent-200 bg-accent-50/40 space-y-4 rounded-lg border p-4"
    >
      <div>
        <h2 className="font-semibold">{t("replacementReview")}</h2>
        <p className="muted mt-1 text-sm">{t("replacementHelp")}</p>
      </div>
      <p className="text-sm">
        {t("originalPriority", {
          date: format.dateTime(new Date(request.originalPriority), {
            dateStyle: "medium",
            timeStyle: "short",
          }),
        })}
      </p>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        {visibleFields.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="font-medium">{label}</dt>
            <dd className="break-words whitespace-pre-wrap">
              {value?.trim().length ? value : t("notProvided")}
            </dd>
          </div>
        ))}
      </dl>
      <div>
        <h3 className="text-sm font-medium">
          {labels("signupFields.labels.availability")}
        </h3>
        <ul className="mt-1 space-y-1 text-sm">
          {answers.slotIds.map((id) => {
            const slot = request.slots.find((value) => value.id === id);
            return (
              <li key={id}>
                {slot
                  ? `${formatWeekday(slot.dayOfWeek, locale)} ${minToHm(slot.startMin)}–${minToHm(slot.endMin)}${slot.label ? ` · ${slot.label}` : ""}`
                  : id}
              </li>
            );
          })}
        </ul>
        {!answers.slotIds.length && (
          <p className="text-sm">{t("notProvided")}</p>
        )}
      </div>
      <div className="border-accent-200 border-t pt-3">
        <h3 className="text-sm font-medium">{t("submittedConsent")}</h3>
        {answers.signatureName?.trim() && (
          <p className="mt-1 text-sm break-words">{answers.signatureName}</p>
        )}
        {document ? (
          <div className="mt-2 space-y-1">
            <p className="text-sm font-medium text-slate-900">
              {document.title}
            </p>
            <details>
              <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-slate-700 lg:min-h-8">
                {t("viewSavedPolicy")}
              </summary>
              <div className="mt-2 space-y-2">
                <p className="text-sm break-words whitespace-pre-wrap">
                  {document.body}
                </p>
                <p className="muted text-xs break-all">
                  {t("policyRevision")}: {answers.policyRevision}
                </p>
              </div>
            </details>
          </div>
        ) : (
          <details className="mt-2">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-slate-700 lg:min-h-8">
              {t("policyRevision")}
            </summary>
            <p className="muted mt-1 text-xs break-all">
              {t("policyRevision")}: {answers.policyRevision}
            </p>
          </details>
        )}
      </div>
    </section>
  );
}

/** One credential editor for every invited account. Proof/password drafts stay in memory;
 * a committed write remains locked while session synchronization is recovered separately. */
type InvitationRedemptionProps = {
  invitationId: string;
  signedIn?: boolean;
  focusOnMount?: boolean;
  initialProof?: string;
  initialEmail?: string;
  onBack?: () => void;
};
export function InvitationRedemption(props: InvitationRedemptionProps) {
  return <InvitationRedemptionFlow key={props.invitationId} {...props} />;
}

/** Route each completed invitation straight to its authorized workspace instead of
 * bouncing non-tutors through /dashboard -> / -> destination. */
export function invitationDestination(
  kind: string | undefined,
  invitationId: string,
): string {
  switch (kind) {
    case "HISTORY":
      return `/history/claim?invitation=${invitationId}`;
    case "VIEWER":
    case "ADMIN":
    case "COORDINATOR":
      return "/admin";
    case "CREW":
      return "/patrol";
    case "TUTEE":
      return "/student";
    case "TUTOR":
      return "/dashboard";
    default:
      return "/";
  }
}

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

function InvitationRedemptionFlow({
  invitationId,
  signedIn = false,
  focusOnMount = false,
  initialProof = "",
  initialEmail = "",
  onBack,
}: InvitationRedemptionProps) {
  const t = useTranslations("accountInvitation");
  const survey = useTranslations("survey");
  const participantText = useTranslations("participantNames");
  const validationText = useTranslations("formValidation");
  const router = useOptionalRouter();
  const utils = api.useUtils();
  const policy = useProfilePolicy();
  const {
    containerRef: reviewFormRef,
    attempted: reviewAttempted,
    markAttempted: markReviewAttempted,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: verifyFormRef,
    attempted: verifyAttempted,
    markAttempted: markVerifyAttempted,
  } = useFormValidation<HTMLFormElement>();
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [proof, setProof] = useState(initialProof);
  const [names, setNames] = useState(() => nameDraft());
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const [grade, setGrade] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [seeded, setSeeded] = useState(false);
  const [loginFailed, setLoginFailed] = useState(false);
  const [mfaGate, setMfaGate] = useState(false);
  const [signedInAfterCompletion, setSignedInAfterCompletion] = useState(false);
  const [completedLogin, setCompletedLogin] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [sessionPending, startSession] = useTransition();
  const admitted = useRef(false);
  const verifying = useRef(false);
  const newlyCompletedRef = useRef(false);
  const navigatedRef = useRef(false);
  const { mutateAsync: readReview, isPending: reading } =
    api.accountInvitation.review.useMutation();
  const [reviewData, setReviewData] = useState<
    RouterOutputs["accountInvitation"]["review"] | undefined
  >();
  const [reviewError, setReviewError] = useState<Error | null>(null);
  const readSequence = useRef(0);
  const loadReview = useCallback(
    (recipientProof: string) => {
      const sequence = ++readSequence.current;
      // Subscribe to the POST read's settlement. Its observer owns pending state;
      // only the response belonging to this opening may update private evidence.
      return readReview({
        invitationId,
        ...(recipientProof ? { proof: recipientProof } : {}),
      }).then(
        (fresh) => {
          if (sequence === readSequence.current) {
            setReviewData(fresh);
            setReviewError(null);
          }
        },
        (error: unknown) => {
          if (sequence === readSequence.current) {
            const code =
              typeof error === "object" && error !== null && "data" in error
                ? (error.data as { code?: string } | null)?.code
                : undefined;
            // An authoritative denial removes private preview data. Transport errors
            // retain the draft but block dependent writes until a successful read.
            if (
              code &&
              [
                "BAD_REQUEST",
                "UNAUTHORIZED",
                "FORBIDDEN",
                "NOT_FOUND",
              ].includes(code)
            )
              setReviewData(undefined);
            setReviewError(
              error instanceof Error ? error : new Error("Review failed"),
            );
          }
        },
      );
    },
    [readReview, invitationId],
  );
  useEffect(() => {
    // Proof-bearing mounts and verifications run login() -> loadReview() serially so
    // they do not fire duplicate concurrent inspectAccountInvitation transactions.
    const sequenceOwner = readSequence;
    if (signedIn && !proof) void loadReview("");
    return () => {
      sequenceOwner.current++;
    };
  }, [proof, signedIn, loadReview]);
  const info = reviewData;
  // Adopt the initial identity once. Background recovery never replaces a local draft.
  if (info && !seeded) {
    setNames(nameDraft(info));
    setGrade(info.gradeLevel == null ? "" : String(info.gradeLevel));
    setSeeded(true);
  }
  const effectiveProof = proof || (info?.completionProof ?? "");
  const loginSequence = useRef(0);
  function login(
    recipientProof: string,
    { afterComplete = false }: { afterComplete?: boolean } = {},
  ) {
    const sequence = ++loginSequence.current;
    setLoginFailed(false);
    setMfaGate(false);
    setSigningIn(true);
    startSession(async () => {
      try {
        const result = await invitationSignIn({
          invitationId,
          proof: recipientProof,
        });
        if (sequence !== loginSequence.current) return;
        setLoginFailed(!result.signedIn);
        setMfaGate(Boolean(result.mfaRequired));
        setCompletedLogin(Boolean(result.completedLogin));
        if (afterComplete && result.signedIn && !result.mfaRequired) {
          setSignedInAfterCompletion(true);
        }
      } catch {
        if (sequence === loginSequence.current) setLoginFailed(true);
      } finally {
        if (sequence === loginSequence.current) {
          await loadReview(recipientProof);
          if (sequence === loginSequence.current) setSigningIn(false);
        }
      }
    });
  }
  const verify = api.accountInvitation.verify.useMutation({
    onSuccess: ({ proof: verified }) => {
      // Verification exposes no source kind before its proof-authorized review.
      // Discard only the continuation snapshot; its next read decides eligibility.
      void utils.studentWorkflow.continuationStatus
        .reset()
        .catch(() => undefined);
      setProof(verified);
      login(verified);
    },
    onSettled: () => {
      verifying.current = false;
    },
  });
  const complete = api.accountInvitation.complete.useMutation({
    onSuccess: () => {
      newlyCompletedRef.current = true;
      setSignedInAfterCompletion(false);
      if (info?.kind === "TUTEE")
        void utils.studentWorkflow.continuationStatus
          .reset()
          .catch(() => undefined);
      setPassword("");
      setConfirm("");
      login(effectiveProof, { afterComplete: true });
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const resumedLogin = useRef(false);
  useEffect(() => {
    if (initialProof && !resumedLogin.current) {
      resumedLogin.current = true;
      login(initialProof);
      return;
    }
    if (
      !proof &&
      info?.kind === "LOGIN" &&
      !info.requiresSignIn &&
      !info.needsPassword &&
      !info.completed &&
      !resumedLogin.current
    ) {
      resumedLogin.current = true;
      login(info.completionProof);
    }
  });
  const saved =
    complete.isSuccess || info?.completed === true || completedLogin;
  const sessionEstablishing = signingIn || sessionPending;
  const busy =
    verify.isPending || complete.isPending || sessionEstablishing || reading;
  const step = saved ? 2 : info ? 1 : 0;
  const titles = [t("enterCode"), t("reviewTitle"), t("doneTitle")];
  const completedKind = complete.data?.kind ?? info?.kind;
  const academicConfirmationRequired =
    complete.data?.academicConfirmationRequired === true ||
    info?.academicConfirmationRequired === true;
  // Auto-continue to /student strictly for newly completed, confirmed TUTEE flows
  // with settled explicit sign-in, completed review, and no academic/MFA/recovery gate.
  const shouldAutoNavigateStudent =
    saved &&
    completedKind === "TUTEE" &&
    signedInAfterCompletion &&
    !sessionEstablishing &&
    !loginFailed &&
    !mfaGate &&
    !reading &&
    !reviewError &&
    info?.completed === true &&
    !academicConfirmationRequired;
  useEffect(() => {
    if (
      !shouldAutoNavigateStudent ||
      !newlyCompletedRef.current ||
      navigatedRef.current ||
      !router
    ) {
      return;
    }
    navigatedRef.current = true;
    router.replace("/student");
  }, [shouldAutoNavigateStudent, router]);
  const nextHref = invitationDestination(completedKind, invitationId);
  const signInUrl = `/signin?callbackUrl=${encodeURIComponent(`/register?invitation=${invitationId}`)}`;
  const postSaveSignInUrl = `/signin?callbackUrl=${encodeURIComponent(nextHref)}`;
  const error = complete.error ?? verify.error ?? reviewError;
  const editableIdentity = Boolean(
    info &&
    !info.acceptedIdentity &&
    !info.existing &&
    ["TUTOR", "CREW", "ADMIN", "COORDINATOR"].includes(info.kind),
  );
  const previewFailed = Boolean(info && reviewError);
  const reviewSystemBlocked =
    busy ||
    previewFailed ||
    (editableIdentity && !namePolicyReady) ||
    Boolean(editableIdentity && (policy.isLoading || policy.error));
  const namesInvalid =
    editableIdentity &&
    hasPersonNameErrors(names, nameFieldStates, {
      legacyName: info?.legacyName,
    });
  const passwordInvalid = Boolean(info?.needsPassword && password.length < 8);
  const confirmInvalid = Boolean(
    info?.needsPassword && (!confirm || password !== confirm),
  );
  const reviewedInvalid = !reviewed;
  const reviewHasIssues =
    namesInvalid || passwordInvalid || confirmInvalid || reviewedInvalid;
  const verifyEmailInvalid = !isValidEmailAddress(email);
  const verifyCodeInvalid = !code.trim();
  return (
    <div className="space-y-5">
      {!saved && info?.signupRequest ? (
        <SignupProgress
          current={2}
          title={survey("stepReview")}
          focusOnMount={focusOnMount}
          busy={busy}
        />
      ) : (
        <RegistrationProgress
          steps={titles}
          current={step}
          title={titles[step]!}
          busy={busy}
          focusOnMount={focusOnMount}
        />
      )}
      {saved ? (
        <section className="space-y-4" aria-live="polite">
          <p>{t("saved")}</p>
          {(complete.data?.academicConfirmationRequired === true ||
            info?.academicConfirmationRequired === true) && (
            <InlineNotice tone="warning" announcement="status">
              <AcademicError
                message="ACADEMIC_CONFIRMATION_REQUIRED"
                selfService
              />
            </InlineNotice>
          )}
          <p className="muted text-sm">
            {t(completedKind === "HISTORY" ? "historyNext" : "nextHelp")}
          </p>
          {!sessionEstablishing && loginFailed && (
            <InlineNotice tone="warning" announcement="alert">
              <p>{t("savedLoginFailed")}</p>
            </InlineNotice>
          )}
          {sessionEstablishing ? (
            <Button type="button" variant="primary" className="w-full" disabled>
              {t("continue")}
            </Button>
          ) : (
            <Link
              className="btn-primary w-full text-center"
              prefetch={false}
              href={loginFailed ? postSaveSignInUrl : nextHref}
            >
              {t(loginFailed ? "signIn" : "continue")}
            </Link>
          )}
          {completedKind === "TUTEE" && (
            <SigninAccess signedIn={!sessionEstablishing && !loginFailed} />
          )}
        </section>
      ) : info ? (
        <form
          ref={reviewFormRef}
          noValidate
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (reviewSystemBlocked || admitted.current) return;
            if (reviewHasIssues) {
              markReviewAttempted();
              return;
            }
            admitted.current = true;
            complete.mutate({
              invitationId,
              proof: effectiveProof,
              reviewed: true,
              firstName: editableIdentity ? names.firstName : info.firstName,
              lastName: editableIdentity ? names.lastName : info.lastName,
              preferredName: editableIdentity
                ? names.preferredName
                : info.preferredName,
              alternativeNames: editableIdentity
                ? names.alternativeNames
                : info.alternativeNames,
              gradeLevel: editableIdentity
                ? grade
                  ? Number(grade)
                  : null
                : info.gradeLevel,
              ...(info.needsPassword ? { password } : {}),
            });
          }}
        >
          <fieldset
            disabled={busy || previewFailed}
            aria-busy={busy}
            className="min-w-0 space-y-5"
          >
            <div className="rounded-xl border border-slate-200/90 bg-slate-50/80 p-4 break-words">
              <span className="badge bg-accent-100 text-accent-800">
                {t(`kind.${info.kind}`)}
              </span>
              <p className="mt-2.5 text-base font-semibold text-slate-900">
                {participantNameLabel(
                  info.name || `${info.firstName} ${info.lastName}`.trim(),
                  null,
                  participantText("unnamed"),
                )}
              </p>
              <p className="mt-0.5 text-sm break-all text-slate-600">
                {info.email}
              </p>
              <p className="mt-3 border-t border-slate-200/80 pt-2.5 text-xs leading-5 text-slate-600">
                {t(info.existing ? "preserveIdentity" : "newAccount")}
              </p>
            </div>
            {info.signupRequest && (
              <InvitationSignupReview request={info.signupRequest} />
            )}
            {info.requiresSignIn && info.existing && !info.needsPassword ? (
              <InlineNotice tone="warning">
                <div className="space-y-3">
                  <p>
                    {t(info.mfaRequired ? "mfaRequired" : "signInRequired")}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Link className="btn-primary" href={signInUrl}>
                      {t("signIn")}
                    </Link>
                    {signedIn && (
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={() =>
                          startSession(() =>
                            switchInvitationAccount(invitationId),
                          )
                        }
                      >
                        {t("switchAccount")}
                      </Button>
                    )}
                  </div>
                </div>
              </InlineNotice>
            ) : (
              <>
                {editableIdentity && (
                  <>
                    <ProfilePolicyLoadError
                      error={policy.error}
                      onRetry={() => void policy.refetch()}
                    />
                    <PersonNameFields
                      onPolicyAvailabilityChange={observeNamePolicy}
                      accountType={
                        info.kind === "CREW"
                          ? "CREW"
                          : info.kind === "ADMIN"
                            ? "ADMIN"
                            : info.kind === "COORDINATOR"
                              ? "COORDINATOR"
                              : "TUTOR"
                      }
                      value={names}
                      onChange={setNames}
                      legacyName={info.legacyName}
                      showValidation={reviewAttempted}
                    />
                    {!info.existing && (
                      <label className="block">
                        <span className="label">
                          {t("grade")}
                          <FieldRequirement state="optional" />
                        </span>
                        <OfferedGradeSelect
                          value={grade}
                          onChange={setGrade}
                          offeredGrades={policy.offeredGrades}
                        />
                      </label>
                    )}
                  </>
                )}
                {info.needsPassword && (
                  <div className="space-y-4">
                    <div>
                      <label className="block">
                        <span className="label">
                          {t("password")}
                          <FieldRequirement state="required" />
                        </span>
                        <input
                          className="input"
                          type="password"
                          autoComplete="new-password"
                          required
                          minLength={8}
                          maxLength={200}
                          aria-invalid={
                            reviewAttempted && passwordInvalid
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            reviewAttempted && passwordInvalid
                              ? "invitation-password-error"
                              : undefined
                          }
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                        />
                      </label>
                      <FieldError id="invitation-password-error">
                        {reviewAttempted && passwordInvalid
                          ? password.length === 0
                            ? validationText("enterPassword")
                            : validationText("passwordMinLength", { min: 8 })
                          : null}
                      </FieldError>
                    </div>
                    <div>
                      <label className="block">
                        <span className="label">
                          {t("confirmPassword")}
                          <FieldRequirement state="required" />
                        </span>
                        <input
                          className="input"
                          type="password"
                          autoComplete="new-password"
                          required
                          minLength={8}
                          maxLength={200}
                          aria-invalid={
                            (confirm && password !== confirm) ||
                            (reviewAttempted && confirmInvalid)
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            (confirm && password !== confirm) ||
                            (reviewAttempted && confirmInvalid)
                              ? "invitation-confirm-error"
                              : undefined
                          }
                          value={confirm}
                          onChange={(event) => setConfirm(event.target.value)}
                        />
                      </label>
                      {((confirm && password !== confirm) ||
                        (reviewAttempted && confirmInvalid)) && (
                        <FieldError id="invitation-confirm-error">
                          {!confirm
                            ? validationText("enterPassword")
                            : t("mismatch")}
                        </FieldError>
                      )}
                    </div>
                  </div>
                )}
                {!(info.kind === "LOGIN" && !info.needsPassword) && (
                  <>
                    <div
                      data-invalid={
                        reviewAttempted && reviewedInvalid ? "true" : undefined
                      }
                      className={
                        reviewAttempted && reviewedInvalid
                          ? "field-group-invalid rounded-xl"
                          : "rounded-xl border border-slate-200 bg-white px-3.5 py-2.5"
                      }
                    >
                      <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm leading-6 text-slate-700">
                        <input
                          className="mt-1.5"
                          type="checkbox"
                          required
                          aria-invalid={
                            reviewAttempted && reviewedInvalid
                              ? true
                              : undefined
                          }
                          aria-describedby={
                            reviewAttempted && reviewedInvalid
                              ? "invitation-review-error"
                              : undefined
                          }
                          checked={reviewed}
                          onChange={(event) =>
                            setReviewed(event.target.checked)
                          }
                        />
                        {t(
                          info.kind === "LOGIN"
                            ? "reviewLogin"
                            : "reviewAccess",
                        )}
                      </label>
                      <FieldError id="invitation-review-error">
                        {reviewAttempted && reviewedInvalid
                          ? validationText("confirmReview")
                          : null}
                      </FieldError>
                    </div>
                    <Button
                      type="submit"
                      variant="primary"
                      className="w-full"
                      disabled={
                        (editableIdentity && !namePolicyReady) ||
                        Boolean(
                          editableIdentity &&
                          (policy.isLoading || policy.error),
                        )
                      }
                    >
                      {t("accept")}
                    </Button>
                  </>
                )}
                {info.kind === "LOGIN" &&
                  !info.needsPassword &&
                  loginFailed && (
                    <div role="alert" className="space-y-3">
                      <p>{t("signInRequired")}</p>
                      <div className="flex flex-wrap items-center gap-3">
                        <Link className="link" href={signInUrl}>
                          {t("signIn")}
                        </Link>
                        <Button
                          type="button"
                          variant="secondary"
                          onClick={() => login(effectiveProof)}
                        >
                          {t("retry")}
                        </Button>
                      </div>
                    </div>
                  )}
              </>
            )}
          </fieldset>
        </form>
      ) : (
        <form
          ref={verifyFormRef}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || verifying.current) return;
            if (verifyEmailInvalid || verifyCodeInvalid) {
              markVerifyAttempted();
              return;
            }
            verifying.current = true;
            verify.mutate({ invitationId, email: email.trim(), code });
          }}
        >
          <fieldset
            disabled={busy}
            aria-busy={busy}
            className="min-w-0 space-y-4"
          >
            <p className="muted text-sm">{t("codeHelp")}</p>
            <div>
              <label className="block">
                <span className="label">
                  {t("email")}
                  <FieldRequirement state="required" />
                </span>
                <input
                  className="input"
                  type="email"
                  autoComplete="email"
                  spellCheck={false}
                  required
                  maxLength={254}
                  aria-invalid={
                    verifyAttempted && verifyEmailInvalid ? true : undefined
                  }
                  aria-describedby={
                    verifyAttempted && verifyEmailInvalid
                      ? "invitation-verify-email-error"
                      : undefined
                  }
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <FieldError id="invitation-verify-email-error">
                {verifyAttempted && verifyEmailInvalid
                  ? validationText("enterValidEmail")
                  : null}
              </FieldError>
            </div>
            <div>
              <CodeInput
                purpose="email"
                value={code}
                onValueChange={setCode}
                aria-invalid={
                  Boolean(error) || (verifyAttempted && verifyCodeInvalid)
                }
                aria-describedby={
                  [
                    error ? "invitation-redemption-error" : null,
                    verifyAttempted && verifyCodeInvalid
                      ? "invitation-verify-code-error"
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              />
              <FieldError id="invitation-verify-code-error">
                {verifyAttempted && verifyCodeInvalid
                  ? validationText("enterCode")
                  : null}
              </FieldError>
            </div>
            <FormActions>
              <Button type="submit">{t("verify")}</Button>
              {onBack ? (
                <Button variant="secondary" onClick={onBack}>
                  {t("back")}
                </Button>
              ) : (
                <Link className="link" href="/register">
                  {t("back")}
                </Link>
              )}
            </FormActions>
          </fieldset>
        </form>
      )}
      {error && (
        <div
          role="alert"
          id="invitation-redemption-error"
          className="space-y-2 text-sm text-red-700"
        >
          <SignupError error={error} />
          <p>{t("recovery")}</p>
          <div className="flex flex-wrap items-center gap-3">
            {reviewError && (proof || signedIn) && (
              <Button variant="secondary" onClick={() => void loadReview(proof)}>
                {t("retry")}
              </Button>
            )}
            <Link className="link" href="/register">
              {t("restart")}
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
