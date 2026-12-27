"use client";

import Link from "next/link";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { keepPreviousData, QueryClientContext } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { Button } from "~/app/_components/ui/button";
import { FormActions, InlineNotice } from "~/app/_components/ui/patterns";
import { useFormValidation } from "~/app/_components/ui/form-validation";
import { FormPositionBar } from "~/app/_components/ui/form-position-bar";
import { isValidEmailAddress } from "~/lib/email-validation";
import {
  hasPersonNameErrors,
  useNameFieldPresentation,
} from "~/app/_components/person-name-fields";
import { nameDraft, fullPersonName } from "~/lib/person-name";
import { CaptchaError } from "~/app/_components/signup-captcha";
import { useProfilePolicy } from "~/app/_components/profile-policy";
import { useRecruitmentStatus } from "~/app/_components/recruitment-notice";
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
  configuredContactRequiresPhone,
  detectConfiguredContactMethod,
  resolveContactMethods,
} from "~/lib/signup-contact-config";
import { api } from "~/trpc/react";
import { useBranding } from "~/app/_components/branding-provider";
import { OnboardingRequiredNotice } from "~/app/_components/signed-in-signup-notice";
import { usePrefilledField } from "~/app/_components/use-prefilled-field";
import { SignupProgress } from "./signup-progress";
import {
  SignupTransitionNotice,
  useSignupClock,
} from "./signup-transition-notice";
import {
  publicSignupView,
  type PublicSignupTransition,
} from "~/lib/public-signup-transition";
import type { RecoverySignupDraft } from "~/lib/recovery-workflow";
import { useSignupSubmission } from "./use-signup-submission";
import {
  SignupAcknowledgementCard,
  SignupStatusBanners,
} from "./signup-status-panels";
import { SignupIdentitySection } from "./signup-identity-section";
import { SignupSubjectsSection } from "./signup-subjects-section";
import { SignupAvailabilitySection } from "./signup-availability-section";
import { SignupAgreementSection } from "./signup-agreement-section";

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
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const lastMirroredAtRef = useRef(0);
  const options = api.tutee.signupBootstrap.useQuery(
    { locale },
    {
      // Returning from the tutee workspace must recheck intake dates even while
      // the shared query cache considers the previous visit's options fresh.
      // Boundary transitions (opensAt/closesAt/pendingActivation) are scheduled
      // directly by useSignupClock + SignupTransitionNotice; idle tabs do not poll.
      refetchOnMount: "always",
      refetchInterval: false,
      placeholderData: keepPreviousData,
    },
  );
  // Latch once the initial post-mount bootstrap settles so subsequent locale
  // switches back to a cached, fresh locale (where TanStack Query v5 reports
  // isFetchedAfterMount === false) never remount or lock the form on "Loading…".
  const bootstrapReady = Boolean(
    options.isFetchedAfterMount &&
      !options.isPlaceholderData &&
      !options.isError &&
      options.data,
  );
  const [initialBootstrapSettled, setInitialBootstrapSettled] = useState(
    () => bootstrapReady,
  );
  if (!initialBootstrapSettled && bootstrapReady) {
    setInitialBootstrapSettled(true);
  }
  const bootstrapSettled = initialBootstrapSettled || bootstrapReady;
  // Mirror only successful post-mount reads into the legacy query key so sibling
  // observers (e.g. SignupIntro's disabled query) stay synchronized without
  // overwriting newer legacy options or resetting staleness on cached pre-mount data.
  useEffect(() => {
    if (
      !options.data ||
      !options.isFetchedAfterMount ||
      options.isPlaceholderData ||
      options.isFetching ||
      options.isError
    ) {
      return;
    }
    const updatedAt =
      typeof options.dataUpdatedAt === "number" ? options.dataUpdatedAt : 0;
    if (updatedAt > 0 && updatedAt <= lastMirroredAtRef.current) return;
    const {
      subjects,
      slots,
      fields,
      contactConfig,
      recruitment,
      transition,
      signupRestriction,
      signedInAccount,
    } = options.data;
    const mirrored = {
      subjects,
      slots,
      fields,
      contactConfig,
      recruitment,
      transition,
      signupRestriction,
      signedInAccount,
    };
    if (queryClient && updatedAt > 0) {
      const legacyKey = trpcQueryKey(api.tutee.signupOptions, [
        "tutee",
        "signupOptions",
      ]);
      const existingUpdatedAt =
        queryClient.getQueryState(legacyKey)?.dataUpdatedAt ?? 0;
      if (existingUpdatedAt > updatedAt) return;
      queryClient.setQueryData(legacyKey, mirrored, { updatedAt });
      lastMirroredAtRef.current = updatedAt;
      return;
    }
    utils.tutee.signupOptions.setData(undefined, mirrored);
    if (updatedAt > 0) lastMirroredAtRef.current = updatedAt;
  }, [
    options.data,
    options.dataUpdatedAt,
    options.isError,
    options.isFetchedAfterMount,
    options.isFetching,
    options.isPlaceholderData,
    queryClient,
    utils,
  ]);
  const transition = options.data?.transition ?? initialTransition;
  const transitionNow = useSignupClock(transition?.serverNow, transition);
  const signupView = transition
    ? publicSignupView(transition, transitionNow)
    : null;
  const [draftTerm, setDraftTerm] = useState(transition?.current ?? null);
  const [draftTermConfirmed, setDraftTermConfirmed] = useState(
    () =>
      bootstrapSettled &&
      !options.isPlaceholderData &&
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
    bootstrapSettled &&
    !options.isPlaceholderData &&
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
  const policy = {
    data: options.data?.policy,
    isError: options.isError,
    isFetching: options.isFetching,
    isLoading: options.isLoading,
    refetch: options.refetch,
  };
  const editing = useTranslations("signupEditing");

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
  const signedInAccount = options.data?.signedInAccount ?? null;
  const isSignedInReady = signedInAccount?.ready === true;
  const needsOnboarding = signedInAccount?.needsOnboarding === true;
  const hasOpenConfirmedRequest =
    isSignedInReady &&
    signedInAccount.hasOpenConfirmedRequest &&
    !recoveryDraft;
  const [gradeLevel, setGradeLevel] = usePrefilledField(
    recoveryDraft?.answers.gradeLevel ?? "",
    isSignedInReady ? signedInAccount.gradeLevel : undefined,
  );
  const [email, setEmail] = useState("");
  const emailInputRef = useRef<HTMLInputElement>(null);
  const focusEmailOnReturnRef = useRef(false);
  const [phone, setPhone] = usePrefilledField(
    recoveryDraft?.answers.phone ?? "",
    isSignedInReady ? signedInAccount.phone : undefined,
  );
  const [preferredContact, setPreferredContact] = usePrefilledField(
    recoveryDraft?.answers.preferredContact ?? "",
    isSignedInReady ? signedInAccount.preferredContact : undefined,
  );
  const [otherContactSelected, setOtherContactSelected] = useState(false);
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
    bootstrapSettled &&
      !options.isPlaceholderData &&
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

  const {
    captcha,
    working,
    holdDraft,
    acknowledgement,
    submitting,
    submitError,
    receiptError,
    sendSubmission,
    returnToEditing,
    editEmailAfterSubmission,
  } = useSignupSubmission({
    email,
    initialCaptchaSettings: options.data?.captcha,
    skipInitialCaptchaFetch: true,
    canSubmitNow:
      draftTermConfirmed &&
      bootstrapSettled &&
      !options.isPlaceholderData &&
      !options.isFetching &&
      !options.isError &&
      !policy.isError &&
      !readOnly,
  });

  const handleEditEmailAfterSubmission = useCallback(() => {
    if (editEmailAfterSubmission()) {
      focusEmailOnReturnRef.current = true;
    }
  }, [editEmailAfterSubmission]);

  useEffect(() => {
    if (!acknowledgement && focusEmailOnReturnRef.current) {
      focusEmailOnReturnRef.current = false;
      emailInputRef.current?.focus();
    }
  }, [acknowledgement]);

  const systemBlocked =
    (!isSignedInReady && !namePolicyReady) ||
    !draftTermConfirmed ||
    !bootstrapSettled ||
    Boolean(options.isPlaceholderData) ||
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
      <SignupAcknowledgementCard
        acknowledgement={acknowledgement}
        onEditEmail={handleEditEmailAfterSubmission}
      />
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
            }}
          >
            {t("survey.retry")}
          </button>
        </section>
      </div>
    );
  if (
    (!bootstrapSettled && !options.isError) ||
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
      <SignupStatusBanners
        hasRecoveryDraft={Boolean(recoveryDraft)}
        signupBlocked={signupBlocked}
        canOpenWorkspace={Boolean(signupRestriction?.canOpenWorkspace)}
        transition={transition}
        transitionNow={transitionNow}
        refreshRecruitment={refreshRecruitment}
        optionsIsError={options.isError}
        policyIsError={policy.isError}
        optionsIsFetching={options.isFetching}
        policyIsFetching={policy.isFetching}
        onRetryReads={() => {
          void options.refetch();
        }}
        periodChanged={periodChanged}
        draftTermLabel={draftTerm?.label ?? ""}
        working={working}
        holdDraft={holdDraft}
        reviewingPeriod={reviewingPeriod}
        periodReadFailed={periodReadFailed}
        onReviewPeriod={async () => {
          setReviewingPeriod(true);
          setPeriodReadFailed(false);
          try {
            const latest = await options.refetch();
            if (latest.error || !latest.data?.transition.current)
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
        readOnly={readOnly}
        status={status}
        missing={missing}
        signupView={signupView}
        recruitment={options.data?.recruitment}
        policyData={policy.data}
      />
      <form
        ref={containerRef}
        noValidate
        className="card relative space-y-7 p-6 sm:p-8"
        onInput={() => {
          if (!hasEnteredDraft) setHasEnteredDraft(true);
        }}
        onChange={() => {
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
            !bootstrapSettled ||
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
          <SignupIdentitySection
            isSignedInReady={isSignedInReady}
            signedInAccount={isSignedInReady ? signedInAccount : null}
            submitting={submitting}
            working={working}
            readOnly={readOnly}
            attempted={attempted}
            fields={fields}
            offeredGrades={profilePolicy.offeredGrades}
            names={names}
            onNamesChange={setNames}
            observeNamePolicy={observeNamePolicy}
            gradeLevel={gradeLevel}
            onGradeLevelChange={setGradeLevel}
            gradeInvalid={gradeInvalid}
            email={email}
            onEmailChange={setEmail}
            emailInputRef={emailInputRef}
            emailInvalid={emailInvalid}
            phone={phone}
            onPhoneChange={setPhone}
            phoneInvalid={phoneInvalid}
            phoneNeededByContact={phoneNeededByContact}
            phoneSamplePlaceholder={phoneSamplePlaceholder}
            preferredContact={preferredContact}
            onPreferredContactChange={setPreferredContact}
            preferredContactInvalid={preferredContactInvalid}
            preferredContactNeedsNumberInline={
              preferredContactNeedsNumberInline
            }
            contactMethodOptions={contactMethodOptions}
            builtinContactLabels={builtinContactLabels}
            selectedContactMethod={selectedContactMethod}
            selectedContactOption={selectedContactOption}
            defaultContactSamplePlaceholder={defaultContactSamplePlaceholder}
            onOtherContactSelectedChange={setOtherContactSelected}
            onMarkDraftEntered={() => setHasEnteredDraft(true)}
          />
          <SignupSubjectsSection
            courses={courses}
            fields={fields}
            firstChoiceId={firstChoiceId}
            onFirstChoiceChange={(next) => {
              setFirstChoiceId(next);
              // Removing an option does not clear a controlled select's
              // draft. Keep the posted second choice aligned with None;
              // required-second validation then requests a replacement.
              setSecondChoiceId((previous) =>
                previous === next ? "" : previous,
              );
            }}
            secondChoiceId={secondChoiceId}
            onSecondChoiceChange={setSecondChoiceId}
            attempted={attempted}
            firstChoiceInvalid={firstChoiceInvalid}
            secondChoiceInvalid={secondChoiceInvalid}
            removedSubjectCount={removedSubjectCount}
          />
          {/* Availability retains native checkbox selection and configured marking. */}
          {fields.availability !== "hidden" && (
            <SignupAvailabilitySection
              availabilityState={fields.availability}
              slots={slots}
              accountSlots={accountSlots}
              hasAccountAvailability={hasAccountAvailability}
              useAccountAvailability={useAccountAvailability}
              effectiveCustomSlotIds={effectiveCustomSlotIds}
              visibleRemovedSlotCount={visibleRemovedSlotCount}
              requiredSlotCount={requiredSlotCount}
              attempted={attempted}
              availabilityInvalid={availabilityInvalid}
              availabilityErrorText={availabilityErrorText}
              onUseAccountAvailability={() => setAvailabilityMode("account")}
              onChooseCustomAvailability={() => {
                if (!slotDraftTouched && slotIds.length === 0) {
                  setSlotIds(effectiveAccountSlotIds);
                }
                setAvailabilityMode("custom");
              }}
              onToggleSlot={toggleSlot}
            />
          )}
          <SignupAgreementSection
            appTitle={APP_TITLE}
            policyData={policy.data}
            agreed={agreed}
            agreedInvalid={agreedInvalid}
            onAgreedChange={(value) =>
              setAgreedRevision(value ? (policy.data?.revision ?? null) : null)
            }
            signatureState={fields.signatureName}
            signatureName={signatureName}
            onSignatureNameChange={setSignatureName}
            signatureInvalid={signatureInvalid}
            attempted={attempted}
          />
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
