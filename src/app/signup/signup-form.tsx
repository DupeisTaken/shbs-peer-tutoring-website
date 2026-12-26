"use client";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { WarningIcon } from "~/app/_components/icons";
import Link from "next/link";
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

import {
  useSignupCaptcha,
  CaptchaError,
} from "~/app/_components/signup-captcha";

import { FieldRequirement } from "~/app/_components/field-requirement";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useProfilePolicy,
  OfferedGradeSelect,
} from "~/app/_components/profile-policy";
import {
  RecruitmentNotice,
  useRecruitmentStatus,
} from "~/app/_components/recruitment-notice";
import { useLocale, useTranslations } from "next-intl";

import {
  signupSettings,
  normalizeTuteeFields,
  missingTuteeFields,
  requiredSignupSubjectCount,
  hasEnoughDistinctSubjects,
  reconcileSelectedIds,
} from "~/lib/signup-fields";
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
import { api, type RouterInputs } from "~/trpc/react";
import { AvailabilitySlotPicker } from "~/app/_components/availability-slot-picker";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import { useBranding } from "~/app/_components/branding-provider";
import { PolicyAgreement } from "~/app/_components/policy-agreement";
import {
  OnboardingRequiredNotice,
  SignedInPrefilledNameFields,
  SignedInSignupNotice,
} from "~/app/_components/signed-in-signup-notice";
import { SignupProgress } from "./signup-progress";
import { SurveyVerification } from "./survey-verification";
import { SignupEmailField } from "./signup-email-field";
import {
  SignupTransitionNotice,
  useSignupClock,
} from "./signup-transition-notice";
import {
  publicSignupView,
  type PublicSignupTransition,
} from "~/lib/public-signup-transition";
import type { RecoverySignupDraft } from "~/lib/recovery-workflow";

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

const DETERMINISTIC_REJECTION_CODES = new Set([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_SUPPORTED",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "PAYLOAD_TOO_LARGE",
  "UNPROCESSABLE_CONTENT",
  "TOO_MANY_REQUESTS",
  "PARSE_ERROR",
]);

function isDeterministicClientRejection(error: unknown): boolean {
  const data = (
    error as { data?: { code?: string; httpStatus?: number } } | null
  )?.data;
  if (!data) return false;
  if (
    typeof data.httpStatus === "number" &&
    data.httpStatus >= 400 &&
    data.httpStatus < 500
  ) {
    return true;
  }
  return (
    typeof data.code === "string" &&
    DETERMINISTIC_REJECTION_CODES.has(data.code)
  );
}

export function SignupForm({
  initialTransition,
  recoveryDraft,
}: {
  initialTransition?: PublicSignupTransition;
  recoveryDraft?: RecoverySignupDraft;
} = {}) {
  const { APP_TITLE } = useBranding();
  const t = useTranslations();
  const profilePolicy = useProfilePolicy();
  const locale = useLocale();
  const options = api.tutee.signupOptions.useQuery(undefined, {
    // Returning from the tutee workspace must recheck intake dates even while
    // the shared query cache considers the previous visit's options fresh.
    // Boundary transitions (opensAt/closesAt/pendingActivation) are scheduled
    // directly by useSignupClock + SignupTransitionNotice; idle tabs do not poll.
    refetchOnMount: "always",
    refetchInterval: false,
  });
  const transition = options.data?.transition ?? initialTransition;
  const transitionNow = useSignupClock(transition?.serverNow, transition);
  const signupView = transition
    ? publicSignupView(transition, transitionNow)
    : null;
  const transitionText = useTranslations("signupTransition");
  const [draftTerm, setDraftTerm] = useState(transition?.current ?? null);
  const [draftTermConfirmed, setDraftTermConfirmed] = useState(
    () =>
      !!options.isFetchedAfterMount &&
      !options.isFetching &&
      !options.isError &&
      !!transition?.current,
  );
  const [hasEnteredDraft, setHasEnteredDraft] = useState(() =>
    Boolean(recoveryDraft),
  );
  const [agreedRevision, setAgreedRevision] = useState<string | null>(null);
  const [reviewingPeriod, setReviewingPeriod] = useState(false);
  const [periodReadFailed, setPeriodReadFailed] = useState(false);
  // Adopt the first fresh post-mount period only while the form is untouched;
  // if the user already started entering answers or agreed to policy under a
  // different cached term, lock onto that draft term and surface periodChanged.
  if (
    !draftTermConfirmed &&
    options.isFetchedAfterMount &&
    !options.isFetching &&
    !options.isError &&
    transition?.current
  ) {
    const termDiffered =
      !!draftTerm && draftTerm.termId !== transition.current.termId;
    if (!termDiffered || (!hasEnteredDraft && agreedRevision === null)) {
      setDraftTerm(transition.current);
    }
    setDraftTermConfirmed(true);
  }
  const periodChanged =
    draftTermConfirmed &&
    !!draftTerm &&
    draftTerm.termId !== transition?.current?.termId;
  const { refetch: refetchRecruitment } = options;
  const refreshRecruitment = useCallback(() => {
    void refetchRecruitment();
  }, [refetchRecruitment]);
  const policy = api.tutee.surveyPolicy.useQuery({ locale });
  const submit = api.tutee.submitSurvey.useMutation();
  const submitSignedIn = api.tutee.submitSignedInSurvey.useMutation();
  const recoverReceipt = api.tutee.signupReceipt.useMutation();
  const recoverSignedInReceipt = api.tutee.signedInSignupReceipt.useMutation();
  type CapturedSubmission =
    | {
        mode: "public";
        clientKey: string;
        answers: Omit<
          RouterInputs["tutee"]["submitSurvey"],
          "captchaGrant" | "clientKey"
        >;
      }
    | {
        mode: "signedIn";
        email: string;
        clientKey: string;
        answers: Omit<
          RouterInputs["tutee"]["submitSignedInSurvey"],
          "clientKey"
        >;
      };
  const attempt = useRef<CapturedSubmission | null>(null);
  const admitted = useRef(false);
  const [working, setWorking] = useState(false);
  const [held, setHeld] = useState(false);
  const [dispatched, setDispatched] = useState(false);
  const [acknowledgement, setAcknowledgement] = useState<{
    email: string;
    emailSent: boolean;
    confirmed?: boolean;
    intentId?: string;
    recoveryDraftState?: "CONSUMED" | "PENDING_REVIEW" | "UNAVAILABLE";
  } | null>(null);
  const submissionAllowed = useRef(false);
  const editing = useTranslations("signupEditing");

  /** Retry carries exactly the original intent and answers. Receipt recovery uses POST
   * to keep personal answers out of URLs, and does not consume CAPTCHA or mail budgets. */
  const sendSubmission = async (captured?: CapturedSubmission) => {
    if (admitted.current) return;
    const retry = !captured;
    const submission = captured ?? attempt.current;
    if (!submission) return;
    admitted.current = true;
    attempt.current = submission;
    if (captured) setDispatched(false);
    setWorking(true);
    setHeld(true);
    try {
      if (submission.mode === "signedIn") {
        if (retry) {
          const saved = await recoverSignedInReceipt.mutateAsync({
            clientKey: submission.clientKey,
            answers: submission.answers,
          });
          if (saved) {
            setAcknowledgement({
              ...saved,
              email: submission.email,
              emailSent: false,
              confirmed: true,
            });
            return;
          }
        }
        if (!submissionAllowed.current) return;
        setDispatched(true);
        const saved = await submitSignedIn.mutateAsync({
          ...submission.answers,
          clientKey: submission.clientKey,
        });
        setAcknowledgement({
          ...saved,
          email: submission.email,
          emailSent: false,
          confirmed: true,
        });
        return;
      }
      if (retry) {
        const saved = await recoverReceipt.mutateAsync({
          clientKey: submission.clientKey,
          answers: submission.answers,
        });
        if (saved) {
          setAcknowledgement({ ...saved, email: submission.answers.email });
          return;
        }
      }
      // Receipt recovery remains available after eligibility changes. A missing
      // receipt never authorizes another write while the current read is blocked.
      if (!submissionAllowed.current) return;
      await captcha.run(async (captchaGrant) => {
        if (!submissionAllowed.current) return;
        // Once a feature write is dispatched, a missing reply can mean success.
        // CAPTCHA cancellation on a later retry must keep this intent frozen.
        setDispatched(true);
        const saved = await submit.mutateAsync({
          ...submission.answers,
          clientKey: submission.clientKey,
          captchaGrant,
        });
        setAcknowledgement({ ...saved, email: submission.answers.email });
        return saved;
      });
    } catch (err) {
      // Deterministic 4xx server rejections did not commit; release the held draft so the user
      // can correct fields and submit a fresh intent without getting trapped in a frozen fieldset.
      // Ambiguous failures (network drop / 5xx) keep the captured snapshot and key for receipt recovery.
      if (isDeterministicClientRejection(err)) {
        attempt.current = null;
        setHeld(false);
        setDispatched(false);
      }
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };

  /** Returning to editing first resolves the held intent. A failed recovery leaves
   * the draft frozen; a confirmed absence keeps fields and starts a new deliberate intent. */
  const returnToEditing = async () => {
    if (
      admitted.current ||
      working ||
      captcha.pending ||
      submit.isPending ||
      submitSignedIn.isPending ||
      !attempt.current
    )
      return;
    admitted.current = true;
    setWorking(true);
    const captured = attempt.current;
    const clearHeldState = () => {
      attempt.current = null;
      setHeld(false);
      setDispatched(false);
      submit.reset?.();
      submitSignedIn.reset?.();
      recoverReceipt.reset?.();
      recoverSignedInReceipt.reset?.();
    };
    try {
      if (captured.mode === "signedIn") {
        const saved = await recoverSignedInReceipt.mutateAsync({
          clientKey: captured.clientKey,
          answers: captured.answers,
        });
        if (saved) {
          setAcknowledgement({
            ...saved,
            email: captured.email,
            emailSent: false,
            confirmed: true,
          });
        } else {
          clearHeldState();
        }
        return;
      }
      const saved = await recoverReceipt.mutateAsync({
        clientKey: captured.clientKey,
        answers: captured.answers,
      });
      if (saved)
        setAcknowledgement({ ...saved, email: captured.answers.email });
      else {
        clearHeldState();
      }
    } catch {
      /* Ambiguous recovery must not abandon a possibly committed intent. */
    } finally {
      admitted.current = false;
      setWorking(false);
    }
  };

  const [names, setNames] = useState(() => nameDraft(recoveryDraft?.answers));
  const {
    ready: namePolicyReady,
    states: nameFieldStates,
    observe: observeNamePolicy,
  } = useNameFieldPresentation();
  const { containerRef, attempted, markAttempted } =
    useFormValidation<HTMLFormElement>();
  const validationText = useTranslations("formValidation");
  const englishName = fullPersonName(names);
  const [gradeLevel, setGradeLevel] = useState(
    recoveryDraft?.answers.gradeLevel ?? "",
  );
  const [gradeTouched, setGradeTouched] = useState(
    Boolean(recoveryDraft?.answers.gradeLevel),
  );
  const signedInAccount = options.data?.signedInAccount ?? null;
  const isSignedInReady = signedInAccount?.ready === true;
  const needsOnboarding = signedInAccount?.needsOnboarding === true;
  const hasOpenConfirmedRequest =
    isSignedInReady &&
    signedInAccount.hasOpenConfirmedRequest &&
    !recoveryDraft;
  if (
    isSignedInReady &&
    signedInAccount.gradeLevel &&
    !gradeTouched &&
    !gradeLevel
  ) {
    setGradeLevel(signedInAccount.gradeLevel);
    setGradeTouched(true);
  }
  const [email, setEmail] = useState("");
  const emailInputRef = useRef<HTMLInputElement>(null);
  const focusEmailOnReturnRef = useRef(false);
  const captcha = useSignupCaptcha("tutee.submit", email);
  // A cancelled/rejected initial challenge never dispatched a feature write, so
  // its draft can reopen immediately. Ambiguous writes require receipt recovery.
  const holdDraft = held && (dispatched || working || captcha.pending);

  /** Escape hatch when the applicant notices an email typo on the OTP step while
   * SignupForm still owns the draft. Resets submission state without calling
   * returnToEditing(); deliberate resubmission generates a fresh UUID clientKey
   * and fresh single-use CAPTCHA grant. */
  const editEmailAfterSubmission = useCallback(() => {
    if (
      admitted.current ||
      working ||
      captcha.pending ||
      submit.isPending ||
      submitSignedIn.isPending
    ) {
      return;
    }
    attempt.current = null;
    setAcknowledgement(null);
    setHeld(false);
    setDispatched(false);
    submit.reset?.();
    submitSignedIn.reset?.();
    recoverReceipt.reset?.();
    recoverSignedInReceipt.reset?.();
    focusEmailOnReturnRef.current = true;
  }, [
    working,
    captcha.pending,
    submit,
    submitSignedIn,
    recoverReceipt,
    recoverSignedInReceipt,
  ]);

  useEffect(() => {
    if (!acknowledgement && focusEmailOnReturnRef.current) {
      focusEmailOnReturnRef.current = false;
      emailInputRef.current?.focus();
    }
  }, [acknowledgement]);
  const [phone, setPhone] = useState(recoveryDraft?.answers.phone ?? "");
  const [phoneTouched, setPhoneTouched] = useState(
    Boolean(recoveryDraft?.answers.phone),
  );
  const [preferredContact, setPreferredContact] = useState(
    recoveryDraft?.answers.preferredContact ?? "",
  );
  const [preferredContactTouched, setPreferredContactTouched] = useState(
    Boolean(recoveryDraft?.answers.preferredContact),
  );
  const [otherContactSelected, setOtherContactSelected] = useState(false);
  const preferredContactRef = useRef<HTMLInputElement>(null);
  if (isSignedInReady && signedInAccount.phone && !phoneTouched && !phone) {
    setPhone(signedInAccount.phone);
    setPhoneTouched(true);
  }
  if (
    isSignedInReady &&
    signedInAccount.preferredContact &&
    !preferredContactTouched &&
    !preferredContact
  ) {
    setPreferredContact(signedInAccount.preferredContact);
    setPreferredContactTouched(true);
  }
  const [firstChoiceId, setFirstChoiceId] = useState(
    recoveryDraft?.answers.firstChoiceId ?? "",
  );
  const [secondChoiceId, setSecondChoiceId] = useState(
    recoveryDraft?.answers.secondChoiceId ?? "",
  );
  const [slotIds, setSlotIds] = useState<string[]>(
    recoveryDraft?.answers.slotIds ?? [],
  );
  const [slotDraftTouched, setSlotDraftTouched] = useState(
    Boolean(recoveryDraft?.answers.slotIds?.length),
  );
  const [availabilityMode, setAvailabilityMode] = useState<
    "account" | "custom"
  >(() => (recoveryDraft?.answers.slotIds?.length ? "custom" : "account"));
  const accountSlotIds = useMemo(
    () => (isSignedInReady ? (signedInAccount.accountSlotIds ?? []) : []),
    [isSignedInReady, signedInAccount],
  );
  const [signatureName, setSignatureName] = useState("");
  const agreed =
    !!policy.data?.revision && agreedRevision === policy.data.revision;

  const fields = options.data?.fields ?? signupSettings(null).tutee;
  const courses = useMemo(() => options.data?.subjects ?? [], [options.data]);
  const slots = useMemo(() => options.data?.slots ?? [], [options.data]);
  const optionsReady = Boolean(
    options.isFetchedAfterMount &&
      !options.isFetching &&
      !options.isError &&
      options.data,
  );
  const activeSlotIds = useMemo(() => slots.map((s) => s.id), [slots]);
  const activeCourseIdSet = useMemo(
    () => new Set(courses.map((c) => c.id)),
    [courses],
  );
  const [removedSlotCount, setRemovedSlotCount] = useState(0);
  const [accountRemovedSlotCount, setAccountRemovedSlotCount] = useState(0);
  const [seenAccountSlotIds, setSeenAccountSlotIds] = useState<string[] | null>(
    null,
  );
  const [noticedRetiredAccountSlotIds, setNoticedRetiredAccountSlotIds] =
    useState<string[]>([]);
  const [removedSubjectCount, setRemovedSubjectCount] = useState(0);

  // Reconcile draft selections only against a settled, successful current options read
  // so loading/failed fetches never drop entered or restored draft answers.
  const canReconcileSlots =
    optionsReady &&
    fields.availability !== "hidden" &&
    Array.isArray(options.data?.slots);
  const accountSlotReconciliation = useMemo(
    () =>
      canReconcileSlots
        ? reconcileSelectedIds(accountSlotIds, activeSlotIds)
        : null,
    [accountSlotIds, activeSlotIds, canReconcileSlots],
  );
  const effectiveAccountSlotIds = useMemo(
    () =>
      accountSlotReconciliation
        ? accountSlotReconciliation.validIds
        : accountSlotIds,
    [accountSlotIds, accountSlotReconciliation],
  );
  const hasAccountAvailability =
    isSignedInReady && effectiveAccountSlotIds.length > 0;
  const useAccountAvailability =
    hasAccountAvailability && availabilityMode === "account";

  const unnoticedRetiredAccountIds =
    canReconcileSlots && isSignedInReady
      ? [
          ...new Set([
            ...(accountSlotReconciliation?.removedIds ?? []),
            ...(seenAccountSlotIds !== null
              ? reconcileSelectedIds(seenAccountSlotIds, activeSlotIds)
                  .removedIds
              : []),
          ]),
        ].filter((id) => !noticedRetiredAccountSlotIds.includes(id))
      : [];
  const noticedAccountRetirement =
    canReconcileSlots &&
    isSignedInReady &&
    availabilityMode === "account" &&
    unnoticedRetiredAccountIds.length > 0;
  if (canReconcileSlots && isSignedInReady) {
    const nextSeen = effectiveAccountSlotIds;
    const seenChanged =
      seenAccountSlotIds?.length !== nextSeen.length ||
      seenAccountSlotIds.some((id, idx) => id !== nextSeen[idx]);
    if (seenChanged) {
      setSeenAccountSlotIds(nextSeen);
    }
    if (noticedAccountRetirement) {
      setNoticedRetiredAccountSlotIds([
        ...noticedRetiredAccountSlotIds,
        ...unnoticedRetiredAccountIds,
      ]);
      setAccountRemovedSlotCount(
        accountRemovedSlotCount + unnoticedRetiredAccountIds.length,
      );
    }
  }

  const slotReconciliation = canReconcileSlots
    ? reconcileSelectedIds(slotIds, activeSlotIds)
    : null;
  if (slotReconciliation?.removedIds.length) {
    setSlotIds(slotReconciliation.validIds);
    // Only warn about custom slot removals when custom availability is active;
    // hidden custom drafts are cleaned silently while viewing Account Availability
    // (including the render on which Account Availability loses its last slot).
    if (!useAccountAvailability && !noticedAccountRetirement) {
      setRemovedSlotCount(
        removedSlotCount + slotReconciliation.removedIds.length,
      );
    }
  }
  const effectiveCustomSlotIds = slotReconciliation
    ? slotReconciliation.validIds
    : slotIds;
  const effectiveSlotIds = useAccountAvailability
    ? effectiveAccountSlotIds
    : effectiveCustomSlotIds;
  const visibleRemovedSlotCount = useAccountAvailability
    ? accountRemovedSlotCount
    : accountRemovedSlotCount + removedSlotCount;

  const firstChoiceRetired =
    optionsReady &&
    Array.isArray(options.data?.subjects) &&
    Boolean(firstChoiceId) &&
    !activeCourseIdSet.has(firstChoiceId);
  const secondChoiceRetired =
    optionsReady &&
    Array.isArray(options.data?.subjects) &&
    fields.secondSubject !== "hidden" &&
    Boolean(secondChoiceId) &&
    !activeCourseIdSet.has(secondChoiceId);
  if (firstChoiceRetired || secondChoiceRetired) {
    const retiredCount =
      (firstChoiceRetired ? 1 : 0) + (secondChoiceRetired ? 1 : 0);
    if (firstChoiceRetired) setFirstChoiceId("");
    if (secondChoiceRetired) setSecondChoiceId("");
    setRemovedSubjectCount(removedSubjectCount + retiredCount);
  }

  const optionalValues = {
    gradeLevel,
    phone,
    preferredContact,
    secondChoiceId,
    slotIds: effectiveSlotIds,
    signatureName,
  };
  const accountSlots = useMemo(() => {
    const selected = new Set(effectiveAccountSlotIds);
    return slots.filter((s) => selected.has(s.id));
  }, [effectiveAccountSlotIds, slots]);

  const toggleSlot = (id: string) => {
    setHasEnteredDraft(true);
    setSlotDraftTouched(true);
    setSlotIds((cur) =>
      cur.includes(id) ? cur.filter((s) => s !== id) : [...cur, id],
    );
  };

  const status = useRecruitmentStatus(options.data?.recruitment);
  const signupRestriction = options.data?.signupRestriction;
  const signupBlocked = signupRestriction?.blocked ?? false;
  const requiredSubjects = requiredSignupSubjectCount("tutee", fields);
  const distinctActiveSlotCount = new Set(
    slots.map((s) => s.id.trim()).filter(Boolean),
  ).size;
  const missing = [
    ...(!hasEnoughDistinctSubjects(courses, "tutee", fields)
      ? ["subjects"]
      : []),
    ...(fields.availability === "required" &&
    distinctActiveSlotCount < requiredSubjects
      ? ["slots"]
      : []),
    ...(!policy.data?.body?.trim() || !policy.data?.revision ? ["policy"] : []),
  ];
  const readOnly =
    status !== "open" ||
    missing.length > 0 ||
    !draftTerm ||
    periodChanged ||
    reviewingPeriod ||
    signupBlocked;
  useLayoutEffect(() => {
    submissionAllowed.current =
      draftTermConfirmed &&
      !!options.isFetchedAfterMount &&
      !options.isFetching &&
      !options.isError &&
      !policy.isError &&
      !readOnly;
  }, [
    draftTermConfirmed,
    options.isFetchedAfterMount,
    options.isFetching,
    options.isError,
    policy.isError,
    readOnly,
  ]);
  const submitError = submitSignedIn.error ?? submit.error;
  const receiptError = recoverSignedInReceipt.error ?? recoverReceipt.error;
  const submitting = submit.isPending || submitSignedIn.isPending;
  const systemBlocked =
    (!isSignedInReady && !namePolicyReady) ||
    !draftTermConfirmed ||
    !options.isFetchedAfterMount ||
    options.isFetching ||
    readOnly ||
    options.isError ||
    policy.isError ||
    !policy.data?.revision ||
    submitting ||
    working ||
    holdDraft ||
    captcha.pending;
  const namesInvalid =
    !isSignedInReady && hasPersonNameErrors(names, nameFieldStates);
  const gradeInvalid =
    fields.gradeLevel !== "hidden" &&
    ((fields.gradeLevel === "required" && !gradeLevel.trim()) ||
      (Boolean(gradeLevel) &&
        !profilePolicy.offeredGrades.includes(Number(gradeLevel))));
  const builtinContactLabels = useMemo(
    () => ({
      email: t("public.signup.contactMethods.email"),
      text: t("public.signup.contactMethods.text"),
      call: t("public.signup.contactMethods.call"),
      other: t("public.signup.contactMethods.other"),
    }),
    [t],
  );
  const contactConfig =
    options.data?.contactConfig ?? DEFAULT_TUTEE_CONTACT_CONFIG;
  const contactMethodOptions = useMemo(
    () => resolveContactMethods(contactConfig, builtinContactLabels),
    [contactConfig, builtinContactLabels],
  );
  const phoneSamplePlaceholder = contactConfig.phoneSample.trim()
    ? contactConfig.phoneSample
    : t("public.signup.placeholders.phone");
  const defaultContactSamplePlaceholder = contactConfig.contactSample.trim()
    ? contactConfig.contactSample
    : t("public.signup.placeholders.preferredContact");
  const detectedContactMethod =
    fields.preferredContact !== "hidden"
      ? detectConfiguredContactMethod(
          preferredContact,
          contactMethodOptions,
          builtinContactLabels,
        )
      : null;
  const selectedContactMethod =
    detectedContactMethod ??
    (otherContactSelected && contactMethodOptions.some((m) => m.isOther)
      ? "other"
      : null);
  const selectedContactOption =
    contactMethodOptions.find(
      (option) => option.id === selectedContactMethod,
    ) ?? null;
  // Hidden phone prefills are stripped by normalizeTuteeFields on submit, so
  // validation must treat hidden phone as unavailable rather than satisfied.
  const effectivePhone = fields.phone === "hidden" ? "" : phone;
  const contactNeedsPhone =
    fields.preferredContact !== "hidden" &&
    !effectivePhone.trim() &&
    !hasPhoneNumberDigits(preferredContact) &&
    configuredContactRequiresPhone(
      preferredContact,
      contactMethodOptions,
      selectedContactMethod,
    );
  const phoneNeededByContact = fields.phone !== "hidden" && contactNeedsPhone;
  const emailInvalid = !isSignedInReady && !isValidEmailAddress(email);
  const phoneInvalid =
    (fields.phone === "required" || phoneNeededByContact) && !phone.trim();
  const preferredContactNeedsNumberInline =
    fields.phone === "hidden" && contactNeedsPhone;
  const preferredContactInvalid =
    (fields.preferredContact === "required" && !preferredContact.trim()) ||
    preferredContactNeedsNumberInline;
  const firstChoiceInvalid = !firstChoiceId;
  const secondChoiceInvalid =
    fields.secondSubject === "required" && !secondChoiceId;
  const demandedChoiceIds = [
    firstChoiceId,
    fields.secondSubject !== "hidden" ? secondChoiceId : "",
  ].filter(Boolean);
  const requiredSlotCount = minimumTuteeAvailabilitySlots(demandedChoiceIds);
  const availabilityInvalid = !hasEnoughTuteeAvailabilitySlots(
    effectiveSlotIds,
    demandedChoiceIds,
    { availabilityRequired: fields.availability === "required" },
  );
  const availabilityErrorText =
    requiredSlotCount > 1
      ? validationText("selectAtLeastSlotsForSubjects", {
          count: requiredSlotCount,
        })
      : validationText("selectAtLeastOneSlot");
  const agreedInvalid = !agreed;
  const signatureInvalid =
    fields.signatureName === "required" && !signatureName.trim();
  const hasFieldIssues =
    namesInvalid ||
    gradeInvalid ||
    emailInvalid ||
    phoneInvalid ||
    preferredContactInvalid ||
    firstChoiceInvalid ||
    secondChoiceInvalid ||
    availabilityInvalid ||
    agreedInvalid ||
    signatureInvalid ||
    missingTuteeFields(normalizeTuteeFields(optionalValues, fields), fields)
      .length > 0;
  const canSubmit = !systemBlocked && !hasFieldIssues;

  if (acknowledgement) {
    return (
      <div className="card space-y-4 p-5 sm:p-8">
        {acknowledgement.recoveryDraftState &&
          acknowledgement.recoveryDraftState !== "CONSUMED" && (
            <InlineNotice tone="warning" announcement="status">
              {t("recoveryWorkflow.adoptionPending")}
            </InlineNotice>
          )}
        {acknowledgement.confirmed ? (
          <div className="mx-auto max-w-md space-y-4 text-left">
            <h2 className="text-xl font-semibold text-slate-900">
              {t("public.signedInSignup.tuteeConfirmedTitle")}
            </h2>
            <p className="text-sm [overflow-wrap:anywhere] text-slate-700">
              {t("public.signedInSignup.tuteeConfirmedBody", {
                email: acknowledgement.email,
              })}
            </p>
            <div className="pt-2">
              <Link href="/student?view=requests" className="btn-primary">
                {t("tuteePortal.viewMyRequests")}
              </Link>
            </div>
          </div>
        ) : (
          <SurveyVerification
            email={acknowledgement.email}
            intentId={acknowledgement.intentId}
            emailSent={acknowledgement.emailSent}
            focusOnMount
            onEditEmail={editEmailAfterSubmission}
          />
        )}
      </div>
    );
  }

  // Distinguish pending reads and configuration gaps from a usable signup form.
  // These reads load the form, not an existing submitted survey.
  if ((options.isError && !options.data) || (policy.isError && !policy.data))
    return (
      <div className="space-y-5">
        {transition && (
          <SignupTransitionNotice
            data={transition}
            now={transitionNow}
            refresh={refreshRecruitment}
            verified={!options.isError}
          />
        )}
        <section className="card space-y-4 p-6">
          <p role="alert">{t("public.signupFormLoadFailed")}</p>
          <button
            type="button"
            className="btn-secondary"
            disabled={options.isFetching || policy.isFetching}
            onClick={() => {
              void options.refetch();
              void policy.refetch();
            }}
          >
            {t("survey.retry")}
          </button>
        </section>
      </div>
    );
  if (
    (!options.isFetchedAfterMount && !options.isError) ||
    (options.isLoading && !options.data) ||
    (policy.isLoading && !policy.data)
  )
    return (
      <div className="space-y-5">
        {transition && (
          <SignupTransitionNotice
            data={transition}
            now={transitionNow}
            refresh={refreshRecruitment}
            verified={!options.isError}
          />
        )}
        <p role="status" className="card p-6">
          {t("workflows.loading")}
        </p>
      </div>
    );
  if (needsOnboarding) {
    return <OnboardingRequiredNotice />;
  }
  if (hasOpenConfirmedRequest) {
    return (
      <InlineNotice
        announcement="status"
        action={
          <Link href="/student?view=requests" className="btn-primary">
            {t("tuteePortal.viewMyRequests")}
          </Link>
        }
      >
        <p>{t("public.signedInSignup.tuteeAlreadyOpen")}</p>
      </InlineNotice>
    );
  }
  return (
    <div className="space-y-5">
      {recoveryDraft && (
        <InlineNotice announcement="status">
          {t("recoveryWorkflow.review")}
        </InlineNotice>
      )}
      {signupBlocked && (
        <InlineNotice
          announcement="status"
          action={
            signupRestriction?.canOpenWorkspace ? (
              <Link href="/student?view=requests" className="btn-secondary">
                {t("tuteePortal.viewMyRequests")}
              </Link>
            ) : undefined
          }
        >
          {t(
            transition?.current?.kind === "semester"
              ? "workflow.semesterCopy.abortFinal"
              : "workflow.abortFinal",
          )}
        </InlineNotice>
      )}
      {transition && (
        <SignupTransitionNotice
          data={transition}
          now={transitionNow}
          refresh={refreshRecruitment}
          verified={!options.isError}
        />
      )}
      {periodChanged && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              disabled={working || holdDraft || reviewingPeriod}
              onClick={async () => {
                setReviewingPeriod(true);
                setPeriodReadFailed(false);
                try {
                  const [latest, latestPolicy] = await Promise.all([
                    options.refetch(),
                    policy.refetch(),
                  ]);
                  if (
                    latest.error ||
                    latestPolicy.error ||
                    !latest.data?.transition.current
                  )
                    throw new Error("read failed");
                  // The explicit review retains answers but makes the new period and consent deliberate.
                  setDraftTerm(latest.data.transition.current);
                  setDraftTermConfirmed(true);
                  setAgreedRevision(null);
                } catch {
                  setPeriodReadFailed(true);
                } finally {
                  setReviewingPeriod(false);
                }
              }}
            >
              {transitionText("reviewPeriod", {
                period: transition?.current?.label ?? "",
              })}
            </Button>
          }
        >
          {transitionText("periodChanged", { period: draftTerm?.label ?? "" })}
        </InlineNotice>
      )}
      {periodReadFailed && (
        <InlineNotice tone="error" announcement="alert">
          {transitionText("reviewFailed")}
        </InlineNotice>
      )}
      {/* Cached prerequisites and controlled drafts stay mounted during recovery. */}
      {(options.isError || policy.isError) && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              disabled={options.isFetching || policy.isFetching}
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
      {readOnly && !signupBlocked && (
        <RecruitmentNotice
          status={status}
          missing={missing}
          // The opening card already owns this date/link; retain the closing deadline below.
          window={
            signupView?.next
              ? undefined
              : signupView?.state === "currentScheduled" &&
                  !options.isError &&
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
      )}
      <form
        ref={containerRef}
        noValidate
        className="card relative space-y-7 p-6 sm:p-8"
        onInputCapture={() => {
          if (!hasEnteredDraft) setHasEnteredDraft(true);
        }}
        onChangeCapture={() => {
          if (!hasEnteredDraft) setHasEnteredDraft(true);
        }}
        onSubmit={(e) => {
          e.preventDefault();
          if (systemBlocked || !policy.data || !draftTerm) return;
          if (!canSubmit) {
            markAttempted();
            return;
          }
          const policyRevision = policy.data.revision;
          const recoveryReference = recoveryDraft
            ? {
                recoveryDraft: {
                  draftId: recoveryDraft.draftId,
                  expectedVersion: recoveryDraft.version,
                },
              }
            : {};
          if (isSignedInReady) {
            const normalized = normalizeTuteeFields(
              {
                expectedTermId: draftTerm.termId,
                policyRevision,
                phone: phone.trim() || undefined,
                preferredContact: preferredContact.trim(),
                gradeLevel: gradeLevel.trim() || undefined,
                firstChoiceId,
                secondChoiceId: secondChoiceId || undefined,
                slotIds: effectiveSlotIds,
                signatureName: signatureName.trim(),
                agreed: true as const,
              },
              fields,
            );
            void sendSubmission({
              mode: "signedIn",
              email: signedInAccount.email,
              clientKey: crypto.randomUUID(),
              answers: {
                ...normalized,
                ...recoveryReference,
              },
            });
            return;
          }
          void sendSubmission({
            mode: "public",
            clientKey: crypto.randomUUID(),
            answers: {
              ...normalizeTuteeFields(
                {
                  ...names,
                  expectedTermId: draftTerm.termId,
                  englishName: englishName.trim(),
                  email: email.trim(),
                  policyRevision,
                  phone: phone.trim() || undefined,
                  preferredContact: preferredContact.trim(),
                  gradeLevel: gradeLevel.trim() || undefined,
                  firstChoiceId,
                  secondChoiceId: secondChoiceId || undefined,
                  slotIds: effectiveSlotIds,
                  signatureName: signatureName.trim(),
                  agreed: true as const,
                },
                fields,
              ),
              ...recoveryReference,
            },
          });
        }}
      >
        {!isSignedInReady && (
          <SignupProgress current={0} title={t("survey.stepSubmit")} />
        )}
        <FormPositionBar
          formRef={containerRef}
          sections={[
            {
              id: "tutee-signup-identity",
              label: t("signupSections.identityTitle"),
            },
            {
              id: "tutee-signup-subjects",
              label: t("signupSections.subjectsTitle"),
            },
            ...(fields.availability !== "hidden"
              ? [
                  {
                    id: "tutee-signup-availability",
                    label: t("signupFields.labels.availability"),
                  },
                ]
              : []),
            {
              id: "tutee-signup-agreement",
              label: t("signupSections.agreementTitle"),
            },
          ]}
        />
        {/* Native fieldset prevents mouse, keyboard and assistive-input edits in preview mode. */}
        <fieldset
          disabled={
            !options.isFetchedAfterMount ||
            options.isError ||
            policy.isError ||
            readOnly ||
            submitting ||
            working ||
            holdDraft ||
            captcha.pending
          }
          aria-busy={submitting || working}
          className="min-w-0 space-y-7"
          aria-label={t("recruitment.responses")}
        >
          <FormSection
            id="tutee-signup-identity"
            title={t("signupSections.identityTitle")}
          >
            {isSignedInReady && (
              <>
                <SignedInSignupNotice
                  name={signedInAccount.name}
                  email={signedInAccount.email}
                  returnTo="/tutee-signup"
                  disabled={submitting || working}
                />
                {signedInAccount.role === "VIEWER" && (
                  <InlineNotice tone="info" announcement="status">
                    {t("public.signedInSignup.viewerToTuteeNote")}
                  </InlineNotice>
                )}
              </>
            )}
            <div className="space-y-4">
              {isSignedInReady ? (
                <SignedInPrefilledNameFields
                  accountType="STUDENT"
                  account={signedInAccount}
                />
              ) : (
                <PersonNameFields
                  onPolicyAvailabilityChange={observeNamePolicy}
                  accountType="STUDENT"
                  value={names}
                  onChange={setNames}
                  showValidation={attempted}
                />
              )}
              <div
                className={
                  fields.gradeLevel !== "hidden"
                    ? "grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] [&_.label]:min-h-11 [&_.label]:content-center lg:[&_.label]:min-h-0"
                    : "min-w-0"
                }
              >
                {fields.gradeLevel !== "hidden" && (
                  <div className="min-w-0">
                    <label className="block space-y-1">
                      <span className="label">
                        {t("public.signup.fields.gradeLevel")}
                        <FieldRequirement state={fields.gradeLevel} />
                      </span>
                      <OfferedGradeSelect
                        required={fields.gradeLevel === "required"}
                        invalid={attempted && gradeInvalid}
                        describedBy={
                          attempted && gradeInvalid
                            ? "signup-grade-error"
                            : undefined
                        }
                        value={gradeLevel}
                        onChange={(next) => {
                          setGradeTouched(true);
                          setGradeLevel(next);
                        }}
                        offeredGrades={profilePolicy.offeredGrades}
                      />
                    </label>
                    <FieldError id="signup-grade-error">
                      {attempted && gradeInvalid
                        ? validationText("selectGrade")
                        : null}
                    </FieldError>
                  </div>
                )}
                <SignupEmailField
                  value={isSignedInReady ? signedInAccount.email : email}
                  onChange={setEmail}
                  disabled={readOnly}
                  readOnly={isSignedInReady}
                  inputRef={emailInputRef}
                  invalid={!isSignedInReady && attempted && emailInvalid}
                  errorMessage={
                    !isSignedInReady && attempted && emailInvalid
                      ? validationText("enterValidEmail")
                      : undefined
                  }
                />
              </div>
            </div>

            {/* Flush reach-methods group keeps every form input on one vertical rail. */}
            {(fields.preferredContact !== "hidden" ||
              fields.phone !== "hidden") && (
              <div className="space-y-4">
                {fields.preferredContact !== "hidden" && (
                  <div className="space-y-1.5">
                    <p id="signup-contact-methods-label" className="label">
                      {t("public.signup.contactMethodLabel")}
                      <FieldRequirement state="optional" />
                    </p>
                    <div
                      role="group"
                      aria-labelledby="signup-contact-methods-label"
                      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                    >
                      {contactMethodOptions.map((option) => (
                        <ChoiceButton
                          key={option.id}
                          size="standard"
                          selected={selectedContactMethod === option.id}
                          className="aria-pressed:ring-accent-500/25 aria-pressed:hover:border-accent-500 aria-pressed:hover:bg-accent-50 aria-pressed:hover:text-accent-800 w-full gap-2 px-3 py-2 text-sm transition-colors hover:border-slate-400 hover:bg-slate-50 hover:text-slate-900 aria-pressed:ring-1 motion-reduce:transition-none"
                          onClick={() => {
                            setHasEnteredDraft(true);
                            setPreferredContactTouched(true);
                            setOtherContactSelected(option.isOther);
                            setPreferredContact((current) =>
                              applyConfiguredContactMethod(
                                current,
                                option,
                                contactMethodOptions,
                              ),
                            );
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
                        {t("public.signup.fields.phone")}
                        <FieldRequirement
                          state={
                            phoneNeededByContact ? "required" : fields.phone
                          }
                        />
                      </span>
                      <input
                        type="tel"
                        autoComplete="tel"
                        maxLength={40}
                        className="input min-h-11 tabular-nums lg:min-h-10"
                        placeholder={phoneSamplePlaceholder}
                        required={
                          fields.phone === "required" || phoneNeededByContact
                        }
                        aria-invalid={
                          attempted && phoneInvalid ? true : undefined
                        }
                        aria-describedby={
                          attempted && phoneInvalid
                            ? phoneNeededByContact
                              ? "signup-phone-error"
                              : "signup-phone-help signup-phone-error"
                            : "signup-phone-help"
                        }
                        value={phone}
                        onChange={(e) => {
                          setPhoneTouched(true);
                          setPhone(e.target.value);
                        }}
                      />
                    </label>
                    {!(attempted && phoneInvalid && phoneNeededByContact) && (
                      <span
                        id="signup-phone-help"
                        className={
                          phoneNeededByContact
                            ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                            : "muted mt-1.5 block text-xs"
                        }
                      >
                        {phoneNeededByContact && (
                          <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                        )}
                        <span className="min-w-0">
                          {t(
                            phoneNeededByContact
                              ? "public.signup.help.phoneNeededForContact"
                              : "public.signup.help.phone",
                          )}
                        </span>
                      </span>
                    )}
                    <FieldError id="signup-phone-error">
                      {attempted && phoneInvalid
                        ? validationText(
                            phoneNeededByContact
                              ? "enterPhoneForContact"
                              : "requiredField",
                          )
                        : null}
                    </FieldError>
                  </div>
                )}

                {fields.preferredContact !== "hidden" && (
                  <div className="min-w-0">
                    <label className="block space-y-1">
                      <span className="label">
                        {t("signupFields.labels.preferredContact")}
                        <FieldRequirement state={fields.preferredContact} />
                      </span>
                      <input
                        ref={preferredContactRef}
                        className="input min-h-11 lg:min-h-10"
                        maxLength={200}
                        value={preferredContact}
                        onChange={(e) => {
                          setPreferredContactTouched(true);
                          const next = e.target.value;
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
                          setPreferredContact(next);
                        }}
                        placeholder={
                          selectedContactOption &&
                          selectedContactOption.sample.length > 0
                            ? selectedContactOption.sample
                            : defaultContactSamplePlaceholder
                        }
                        required={fields.preferredContact === "required"}
                        aria-invalid={
                          attempted && preferredContactInvalid
                            ? true
                            : undefined
                        }
                        aria-describedby={
                          attempted && preferredContactInvalid
                            ? preferredContactNeedsNumberInline
                              ? "signup-preferred-contact-error"
                              : "signup-preferred-contact-help signup-preferred-contact-error"
                            : "signup-preferred-contact-help"
                        }
                      />
                    </label>
                    {!(
                      attempted &&
                      preferredContactInvalid &&
                      preferredContactNeedsNumberInline
                    ) && (
                      <span
                        id="signup-preferred-contact-help"
                        className={
                          preferredContactNeedsNumberInline
                            ? "mt-1.5 flex items-start gap-1.5 border-l-2 border-amber-500 pl-2.5 text-xs font-medium text-amber-900"
                            : "muted mt-1.5 block text-xs"
                        }
                      >
                        {preferredContactNeedsNumberInline && (
                          <WarningIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                        )}
                        <span className="min-w-0">
                          {preferredContactNeedsNumberInline
                            ? validationText("includePhoneInContact")
                            : t("public.signup.help.preferredContact")}
                        </span>
                      </span>
                    )}
                    <FieldError id="signup-preferred-contact-error">
                      {attempted && preferredContactInvalid
                        ? validationText(
                            preferredContactNeedsNumberInline
                              ? "includePhoneInContact"
                              : "requiredField",
                          )
                        : null}
                    </FieldError>
                  </div>
                )}
              </div>
            )}
          </FormSection>
          <div className="border-t border-slate-200/75 pt-7">
            <FormSection
              id="tutee-signup-subjects"
              title={t("signupSections.subjectsTitle")}
            >
              {removedSubjectCount > 0 && (
                <InlineNotice tone="warning" announcement="status">
                  {t("public.signup.help.removedUnavailableSubjects", {
                    count: removedSubjectCount,
                  })}
                </InlineNotice>
              )}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="min-w-0">
                  <label className="block space-y-1">
                    <span className="label">
                      {t("public.signup.fields.firstChoice")}
                      <FieldRequirement state="required" />
                    </span>
                    <select
                      className="select min-h-11 lg:min-h-10"
                      value={firstChoiceId}
                      aria-invalid={
                        attempted && firstChoiceInvalid ? true : undefined
                      }
                      aria-describedby={
                        attempted && firstChoiceInvalid
                          ? "signup-first-choice-error"
                          : undefined
                      }
                      onChange={(e) => {
                        const next = e.target.value;
                        setFirstChoiceId(next);
                        // Removing an option does not clear a controlled select's
                        // draft. Keep the posted second choice aligned with None;
                        // required-second validation then requests a replacement.
                        setSecondChoiceId((previous) =>
                          previous === next ? "" : previous,
                        );
                      }}
                      required
                    >
                      <option value="">
                        {t("public.signup.placeholders.selectCourse")}
                      </option>
                      {courses.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <FieldError id="signup-first-choice-error">
                    {attempted && firstChoiceInvalid
                      ? validationText("selectSubject")
                      : null}
                  </FieldError>
                </div>
                {fields.secondSubject !== "hidden" && (
                  <div className="min-w-0">
                    <label className="block space-y-1">
                      <span className="label">
                        {t("signupFields.labels.secondSubject")}
                        <FieldRequirement state={fields.secondSubject} />
                      </span>
                      <select
                        className="select min-h-11 lg:min-h-10"
                        required={fields.secondSubject === "required"}
                        aria-invalid={
                          attempted && secondChoiceInvalid ? true : undefined
                        }
                        aria-describedby={
                          attempted && secondChoiceInvalid
                            ? "signup-second-choice-error"
                            : undefined
                        }
                        value={secondChoiceId}
                        onChange={(e) => setSecondChoiceId(e.target.value)}
                      >
                        <option value="">
                          {t("public.signup.options.none")}
                        </option>
                        {courses
                          .filter((c) => c.id !== firstChoiceId)
                          .map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <FieldError id="signup-second-choice-error">
                      {attempted && secondChoiceInvalid
                        ? validationText("selectSubject")
                        : null}
                    </FieldError>
                  </div>
                )}
              </div>
            </FormSection>
          </div>
          {/* Availability retains native checkbox selection and configured marking. */}
          {fields.availability !== "hidden" && (
            <div className="border-t border-slate-200/75 pt-7">
              <fieldset
                id="tutee-signup-availability"
                aria-describedby={
                  attempted && availabilityInvalid
                    ? "signup-availability-error"
                    : undefined
                }
                className="min-w-0 space-y-3 scroll-mt-24 focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
              >
                <legend
                  tabIndex={-1}
                  className="section-title focus:outline-hidden focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4"
                >
                  {t("signupFields.labels.availability")}
                  <FieldRequirement state={fields.availability} />
                </legend>
                {visibleRemovedSlotCount > 0 && (
                  <InlineNotice tone="warning" announcement="status">
                    {t("public.signup.help.removedUnavailableSlots", {
                      count: visibleRemovedSlotCount,
                    })}
                  </InlineNotice>
                )}
                {fields.availability === "required" &&
                  slots.length > 0 &&
                  requiredSlotCount > 1 && (
                    <p className="muted text-xs">
                      {t("public.signup.help.multiSubjectAvailability", {
                        count: requiredSlotCount,
                      })}
                    </p>
                  )}
                {slots.length === 0 ? (
                  <p className="muted mt-1">{t("public.signup.noSlots")}</p>
                ) : (
                  <>
                    {hasAccountAvailability && (
                      <div className="space-y-2">
                        <div
                          role="group"
                          aria-label={t(
                            "public.signedInSignup.availabilityChoiceLabel",
                          )}
                          className="flex flex-wrap gap-2"
                        >
                          <ChoiceButton
                            selected={useAccountAvailability}
                            onClick={() => setAvailabilityMode("account")}
                          >
                            {t("public.signedInSignup.useAccountAvailability")}
                          </ChoiceButton>
                          <ChoiceButton
                            selected={!useAccountAvailability}
                            onClick={() => {
                              if (!slotDraftTouched && slotIds.length === 0) {
                                setSlotIds(effectiveAccountSlotIds);
                              }
                              setAvailabilityMode("custom");
                            }}
                          >
                            {t("public.signedInSignup.chooseDifferentTimes")}
                          </ChoiceButton>
                        </div>
                        <p className="muted text-xs">
                          {t(
                            useAccountAvailability
                              ? "public.signedInSignup.useAccountAvailabilityHelp"
                              : "public.signedInSignup.chooseDifferentTimesHelp",
                          )}
                        </p>
                      </div>
                    )}
                    {useAccountAvailability ? (
                      <div
                        data-invalid={
                          attempted && availabilityInvalid ? "true" : undefined
                        }
                        className={`mt-2 space-y-2 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-accent-500 focus-visible:ring-offset-4 ${
                          attempted && availabilityInvalid
                            ? "field-group-invalid"
                            : "field-group-surface"
                        }`}
                      >
                        <AvailabilitySummary
                          slots={accountSlots}
                          density="relaxed"
                          showLabels
                        />
                        <FieldError id="signup-availability-error">
                          {attempted && availabilityInvalid
                            ? availabilityErrorText
                            : null}
                        </FieldError>
                      </div>
                    ) : (
                      <div className="mt-2 space-y-1.5">
                        <AvailabilitySlotPicker
                          slots={slots}
                          selectedIds={effectiveCustomSlotIds}
                          onToggle={toggleSlot}
                          invalid={attempted && availabilityInvalid}
                        />
                        <FieldError id="signup-availability-error">
                          {attempted && availabilityInvalid
                            ? availabilityErrorText
                            : null}
                        </FieldError>
                      </div>
                    )}
                  </>
                )}
              </fieldset>
            </div>
          )}

          {/* Policy agreement (gated on reading the policy) + signature */}
          <div className="border-t border-slate-200/75 pt-7">
            <FormSection
              id="tutee-signup-agreement"
              title={t("signupSections.agreementTitle")}
            >
              <PolicyAgreement
                key={policy.data?.revision}
                messageKey="public.signup.agree"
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
              {fields.signatureName !== "hidden" && (
                <div>
                  <label className="block space-y-1">
                    <span className="label">
                      {t("signupFields.labels.signatureName")}
                      <FieldRequirement state={fields.signatureName} />
                    </span>
                    <input
                      className="input min-h-11 lg:min-h-10"
                      value={signatureName}
                      onChange={(e) => setSignatureName(e.target.value)}
                      placeholder={t("public.signup.placeholders.signature")}
                      required={fields.signatureName === "required"}
                      aria-invalid={
                        attempted && signatureInvalid ? true : undefined
                      }
                      aria-describedby={
                        attempted && signatureInvalid
                          ? "signup-signature-error"
                          : undefined
                      }
                    />
                  </label>
                  <FieldError id="signup-signature-error">
                    {attempted && signatureInvalid
                      ? validationText("enterSignature")
                      : null}
                  </FieldError>
                </div>
              )}
            </FormSection>
          </div>

          <FormActions>
            <Button
              type="submit"
              variant="primary"
              className="w-full"
              disabled={systemBlocked}
            >
              {submitting
                ? t("public.signup.submitting")
                : isSignedInReady
                  ? t("public.signedInSignup.tuteeSubmit")
                  : t("public.signup.submit")}
            </Button>
          </FormActions>
        </fieldset>
        {submitError && (
          <p role="alert" className="text-sm text-red-700">
            <CaptchaError error={submitError} />
          </p>
        )}
        {/* Freeze the captured application draft, but keep the challenge's own
            Verify/Cancel/Retry controls outside the disabled form controls. */}
        {captcha.panel}
        {holdDraft && !acknowledgement && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={working || captcha.pending}
                  onClick={() => void sendSubmission()}
                >
                  {editing("recoverSubmission")}
                </Button>
                <Button
                  variant="secondary"
                  disabled={working || captcha.pending || submitting}
                  onClick={() => void returnToEditing()}
                >
                  {editing("returnToEditing")}
                </Button>
              </div>
            }
          >
            {editing("submissionHeld")}
          </InlineNotice>
        )}
        {receiptError && (
          <p role="alert" className="text-sm text-red-700">
            <CaptchaError error={receiptError} />
          </p>
        )}
      </form>
    </div>
  );
}
