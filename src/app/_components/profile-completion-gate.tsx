"use client";

import {
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { QueryClientContext } from "@tanstack/react-query";
import { signOutAction } from "~/app/_actions/auth";
import {
  broadcastSessionInvalidated,
  clearLocalSignOutInProgress,
  isNextRedirectError,
  markLocalSignOutInProgress,
} from "~/lib/client-server-action";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { LanguageSwitcher } from "~/app/_components/language-switcher";
import { PersonNameFields } from "~/app/_components/person-name-fields";
import {
  OfferedGradeSelect,
  ProfilePolicyError,
} from "~/app/_components/profile-policy";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { NativeDialog } from "~/app/_components/ui/modal";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { ScrollCueContainer } from "~/app/_components/ui/scroll-cue-container";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { WorkloadPreferenceChoices } from "~/app/_components/workload-preference-choices";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { hasOnlyPresentationQueryChanges } from "~/lib/gate-query-params";
import { graduationYear } from "~/lib/period";
import {
  isProfileCompletionDraftReady,
  isProfileCompletionFieldReady,
  type CompleteRequiredProfileInput,
  type CompletionAcademicStatus,
  type ProfileCompletionDraft,
  type RequiredProfileField,
} from "~/lib/profile-completion";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { formatWeekday, minToHm } from "~/lib/time";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { accountUsernameSchema } from "~/lib/username";
import { invalidateWorkloads } from "~/lib/workload-cache";
import { api, type RouterOutputs } from "~/trpc/react";

type CompletionSnapshot = NonNullable<
  RouterOutputs["account"]["profileCompletion"]
>;

const SKIP_PROFILE_COMPLETION_ROUTES = new Set([
  "/about",
  "/privacy",
  "/history",
  "/history/claim",
  "/signup",
  "/signup/account",
  "/register",
  "/register-account",
  "/tutee",
  "/tutee/account",
  "/tutee-signup",
  "/tutee-signup/account",
  "/tutee-signup/appeal",
  "/tutor",
  "/viewer",
  "/signin",
  "/onboarding/email",
  "/forgot-password",
  "/reset-password",
  "/unsubscribe",
  "/request-appeal",
  "/suspended",
  "/tutor-signup",
  "/crew-signup",
  "/crew",
  "/viewer-signup",
  "/ui-gallery",
]);

function shouldSkipProfileCompletion(path: string) {
  return (
    SKIP_PROFILE_COMPLETION_ROUTES.has(path) ||
    path === "/help" ||
    path.startsWith("/help/")
  );
}

function initialAcademicStatus(
  snapshot: CompletionSnapshot,
): CompletionAcademicStatus {
  if (
    snapshot.academic.status === "GRADUATED" ||
    snapshot.academic.status === "NOT_APPLICABLE"
  ) {
    return snapshot.academic.status;
  }
  return "REPORTED";
}

function initialGradeValue(snapshot: CompletionSnapshot): string {
  // Require a deliberate grade choice when academics are unknown or carried over from an earlier year.
  if (
    snapshot.academic.status !== "REPORTED" ||
    snapshot.academic.gradeLevel === null ||
    snapshot.academic.schoolYear !== snapshot.currentSchoolYear
  ) {
    return "";
  }
  return String(snapshot.academic.gradeLevel);
}

/** Global gate mounted for signed-in accounts. Automatically opens a non-dismissible
 * completion popup whenever required profile or active-tutor fields are missing. */
export function ProfileCompletionGate({
  deferred = false,
}: {
  /** Yield while another higher-priority gate (such as StudentPolicyGate) owns the modal layer. */
  deferred?: boolean;
} = {}) {
  const t = useTranslations("profileCompletion");
  const workflows = useTranslations("workflows");
  const [completedToast, setCompletedToast] = useState(false);
  const path = usePathname() ?? "";
  const search = useSearchParams()?.toString() ?? "";
  const skipGate = shouldSkipProfileCompletion(path);
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);
  const completionQueryKey = useMemo(
    () =>
      trpcQueryKey(api.account.profileCompletion, [
        "account",
        "profileCompletion",
      ]),
    [],
  );

  const status = api.account.profileCompletion.useQuery(undefined, {
    enabled: !skipGate && !deniedState,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const { refetch } = status;
  const denied = useSessionAccessDenied({
    ...status,
    denialKey: "profile-completion-gate",
    queryKey: completionQueryKey,
  });
  if (deniedState !== denied) setDeniedState(denied);

  const denialEvicted = useRef(false);
  useEffect(() => {
    if (!denied) {
      denialEvicted.current = false;
      return;
    }
    if (!denialEvicted.current) {
      denialEvicted.current = true;
      queryClient?.removeQueries({ queryKey: completionQueryKey });
    }
  }, [denied, queryClient, completionQueryKey]);

  const previousVisit = useRef({ path, search });
  useEffect(() => {
    const previous = previousVisit.current;
    previousVisit.current = { path, search };
    if (
      !skipGate &&
      !denied &&
      previous.path === path &&
      previous.search !== search &&
      !hasOnlyPresentationQueryChanges(previous.search, search)
    ) {
      void refetch({ cancelRefetch: false });
    }
  }, [path, search, skipGate, denied, refetch]);

  const [settledUserId, setSettledUserId] = useState<string | null>(null);
  const data = status.data;
  const incomplete =
    !skipGate &&
    !deferred &&
    !denied &&
    !status.error &&
    !!data &&
    !data.complete &&
    data.missing.length > 0;
  if (!incomplete && settledUserId !== null) {
    setSettledUserId(null);
  } else if (
    incomplete &&
    !status.isFetching &&
    settledUserId !== data.userId
  ) {
    setSettledUserId(data.userId);
  }

  const completedToastNode = completedToast ? (
    <StatusToast
      tone="success"
      announcement="status"
      onDismiss={() => setCompletedToast(false)}
    >
      {workflows("saved")}
    </StatusToast>
  ) : null;

  if (skipGate || deferred || denied) return completedToastNode;

  if (status.error) {
    return (
      <>
        {completedToastNode}
        <aside
          aria-label={t("title")}
          className="mx-auto mt-4 w-[calc(100%-2rem)] max-w-5xl"
        >
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                disabled={status.isFetching}
                onClick={() => void refetch()}
              >
                {t("retry")}
              </Button>
            }
          >
            {t("loadError")}
          </InlineNotice>
        </aside>
      </>
    );
  }

  if (!data || data.complete || data.missing.length === 0)
    return completedToastNode;
  if (settledUserId !== data.userId) return completedToastNode;

  return (
    <>
      {completedToastNode}
      <ProfileCompletionDialog
        key={data.userId}
        initial={data}
        latest={!status.isFetching ? data : undefined}
        onCompleted={() => setCompletedToast(true)}
      />
    </>
  );
}

export function ProfileCompletionDialog({
  initial,
  latest,
  onCompleted,
}: {
  initial: CompletionSnapshot;
  latest?: CompletionSnapshot;
  onCompleted?: () => void;
}) {
  const t = useTranslations("profileCompletion");
  const academicsText = useTranslations("academics");
  const accountProfileText = useTranslations("accountProfile");
  const workflowText = useTranslations("workflow");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const [signingOut, startSignOut] = useTransition();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const signOutSubmittingRef = useRef(false);
  const locale = useLocale();
  const router = useRouter();
  const utils = api.useUtils();

  const titleId = useId();
  const descriptionId = useId();
  const usernameId = useId();
  const usernameHelpId = useId();
  const usernameErrorId = useId();
  const academicStatusId = useId();
  const academicGradeId = useId();
  const academicGradeErrorId = useId();
  const availabilityHelpId = useId();
  const availabilityErrorId = useId();
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLDivElement>();

  // Retain the captured server snapshot so background refetches never clobber user input.
  const [snapshot, setSnapshot] = useState<CompletionSnapshot>(initial);
  const [username, setUsername] = useState(
    initial.suggestedUsername ?? initial.username ?? "",
  );
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [names, setNames] = useState(() => ({ ...initial.names }));
  const [academicStatus, setAcademicStatus] =
    useState<CompletionAcademicStatus>(() => initialAcademicStatus(initial));
  const [grade, setGrade] = useState(() => initialGradeValue(initial));
  const [slotIds, setSlotIds] = useState<string[]>(
    () => initial.tutor?.selectedSlotIds ?? [],
  );
  const [preferredSessions, setPreferredSessions] = useState<number | null>(
    () =>
      initial.missing.includes("preferredSessions")
        ? null
        : (initial.tutor?.preferredAssignedBlocks ?? null),
  );

  const [committed, setCommitted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const submitting = useRef(false);
  const releaseRefresh = useRef(false);

  const adoptSnapshot = (next: CompletionSnapshot) => {
    setSnapshot(next);
    setUsername(next.suggestedUsername ?? next.username ?? "");
    setUsernameTouched(false);
    setNames({ ...next.names });
    setAcademicStatus(initialAcademicStatus(next));
    setGrade(initialGradeValue(next));
    setSlotIds(next.tutor?.selectedSlotIds ?? []);
    setPreferredSessions(
      next.missing.includes("preferredSessions")
        ? null
        : (next.tutor?.preferredAssignedBlocks ?? null),
    );
    setReloadError(null);
    resetValidation();
  };

  const refreshAfterCommit = async () => {
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.account.profileCompletion),
        () => invalidateAndReport(utils.account.me),
        ...(snapshot.tutor
          ? [
              () => invalidateAndReport(utils.tutor.me),
              () => invalidateAndReport(utils.tutor.myProfile),
              () => invalidateAndReport(utils.tutor.myAvailability),
              () => invalidateAndReport(utils.tutor.workloadPreference),
              () => invalidateWorkloads(utils, true),
            ]
          : []),
        ...(releaseRefresh.current
          ? [
              () => invalidateAndReport(utils.tutor.myPairings),
              () => invalidateAndReport(utils.tutor.schedule),
              () => invalidateAndReport(utils.studentWorkflow.tutorRoster),
              () => invalidateAndReport(utils.sessionPlanning.agenda),
              () => invalidateAndReport(utils.pairingGroups.mine),
            ]
          : []),
      ]);
      releaseRefresh.current = false;
      router.refresh();
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
    }
  };

  const reloadFreshSnapshot = async () => {
    if (refreshing || submitting.current || committed) return;
    setRefreshing(true);
    setReloadError(null);
    try {
      const fresh = await utils.account.profileCompletion.fetch(undefined, {
        staleTime: 0,
      });
      if (fresh) {
        adoptSnapshot(fresh);
        save.reset();
      }
      await utils.account.profileCompletion.invalidate();
    } catch {
      setReloadError(t("reloadFailed"));
    } finally {
      setRefreshing(false);
    }
  };

  const save = api.account.completeRequiredProfile.useMutation({
    onSuccess: async (result) => {
      // Once committed, never replay the write on a failed follow-up refresh.
      setCommitted(true);
      onCompleted?.();
      releaseRefresh.current = (result?.released ?? 0) > 0;
      await refreshAfterCommit();
    },
    onSettled: () => {
      submitting.current = false;
    },
  });

  const initialUsername = snapshot.suggestedUsername ?? snapshot.username ?? "";
  const initialSlots = snapshot.tutor?.selectedSlotIds ?? [];
  const initialPreferred = snapshot.missing.includes("preferredSessions")
    ? null
    : (snapshot.tutor?.preferredAssignedBlocks ?? null);
  const isClean =
    !usernameTouched &&
    username === initialUsername &&
    names.firstName === snapshot.names.firstName &&
    names.lastName === snapshot.names.lastName &&
    names.preferredName === snapshot.names.preferredName &&
    names.alternativeNames === snapshot.names.alternativeNames &&
    academicStatus === initialAcademicStatus(snapshot) &&
    grade === initialGradeValue(snapshot) &&
    slotIds.length === initialSlots.length &&
    slotIds.every((id, index) => id === initialSlots[index]) &&
    preferredSessions === initialPreferred;
  if (
    latest?.userId === snapshot.userId &&
    (latest.profileVersion !== snapshot.profileVersion ||
      latest.tutor?.workloadPreferenceVersion !==
        snapshot.tutor?.workloadPreferenceVersion) &&
    isClean &&
    !committed &&
    !refreshing &&
    !save.isPending &&
    !save.error &&
    !reloadError
  ) {
    adoptSnapshot(latest);
  }

  const draft: ProfileCompletionDraft = {
    username,
    names,
    academicStatus,
    gradeLevel: academicStatus === "REPORTED" && grade ? Number(grade) : null,
    slotIds,
    preferredSessions,
  };

  const draftContext = {
    missing: snapshot.missing,
    nameFieldPolicy: snapshot.nameFieldPolicy,
    originalNames: snapshot.names,
    legacyName: snapshot.legacyName,
    currentSchoolYear: snapshot.currentSchoolYear,
    offeredGrades: snapshot.offeredGrades,
  };

  const fieldReadiness = useMemo(() => {
    const entries = snapshot.missing.map(
      (field) =>
        [
          field,
          isProfileCompletionFieldReady(field, draft, draftContext),
        ] as const,
    );
    return new Map<RequiredProfileField, boolean>(entries);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    snapshot,
    username,
    names,
    academicStatus,
    grade,
    slotIds,
    preferredSessions,
  ]);

  const readyCount = [...fieldReadiness.values()].filter(Boolean).length;
  const totalCount = snapshot.missing.length;
  const allReady = isProfileCompletionDraftReady(draft, draftContext);

  const slotsByDay = useMemo(() => {
    const slots = snapshot.tutor?.slots ?? [];
    const map = new Map<number, typeof slots>();
    for (const slot of slots) {
      const group = map.get(slot.dayOfWeek) ?? [];
      group.push(slot);
      map.set(slot.dayOfWeek, group);
    }
    return [...map.entries()].sort((a, b) => a[0] - b[0]);
  }, [snapshot.tutor?.slots]);

  const busy = save.isPending || refreshing;
  const controlsLocked = busy || committed;

  const usernameFormatInvalid =
    (usernameTouched || attempted) &&
    username.trim().length > 0 &&
    !accountUsernameSchema.safeParse(username).success;
  const usernameEmptyInvalid = attempted && username.trim().length === 0;
  const usernameErrorMessage = usernameEmptyInvalid
    ? validationText("enterUsername")
    : usernameFormatInvalid
      ? t("usernameInvalid")
      : null;

  const expectedGradYear =
    academicStatus === "REPORTED" &&
    snapshot.currentSchoolYear &&
    grade &&
    snapshot.offeredGrades.includes(Number(grade))
      ? graduationYear(Number(grade), snapshot.currentSchoolYear)
      : null;

  const toggleSlot = (id: string) => {
    if (controlsLocked) return;
    setSlotIds((current) =>
      current.includes(id)
        ? current.filter((slotId) => slotId !== id)
        : [...current, id],
    );
    save.reset();
  };

  const handleProceed = () => {
    if (controlsLocked || submitting.current) return;
    if (!allReady) {
      markAttempted();
      return;
    }
    submitting.current = true;
    const payload: CompleteRequiredProfileInput = {
      expectedProfileVersion: snapshot.profileVersion,
    };
    if (snapshot.missing.includes("username")) {
      payload.username = username.trim().toLowerCase();
    }
    if (snapshot.missing.includes("name")) {
      payload.name = {
        firstName: names.firstName,
        lastName: names.lastName,
        preferredName: names.preferredName || null,
        alternativeNames: names.alternativeNames || null,
      };
    }
    if (snapshot.missing.includes("academics")) {
      payload.academics = {
        status: academicStatus,
        gradeLevel:
          academicStatus === "REPORTED" && grade ? Number(grade) : null,
        expectedSchoolYear: snapshot.currentSchoolYear,
      };
    }
    if (snapshot.missing.includes("availability")) {
      payload.availability = { slotIds };
    }
    if (
      snapshot.missing.includes("preferredSessions") &&
      preferredSessions !== null &&
      snapshot.tutor
    ) {
      payload.preferredSessions = preferredSessions;
      payload.expectedWorkloadVersion =
        snapshot.tutor.workloadPreferenceVersion;
    }
    save.mutate(payload);
  };

  const renderSection = (field: RequiredProfileField) => {
    const ready = fieldReadiness.get(field) ?? false;
    const sectionInvalid = attempted && !ready;
    const cardClass = `rounded-xl border p-4 shadow-2xs transition-colors sm:p-5 ${
      ready
        ? "border-green-200/90 bg-green-50/25"
        : "border-slate-200 bg-white"
    }`;
    const badge = (
      <span
        className={
          ready
            ? "badge-green"
            : sectionInvalid
              ? "badge-red"
              : "badge-amber"
        }
      >
        {t(ready ? "sectionReady" : "sectionRequired")}
      </span>
    );

    switch (field) {
      case "username":
        return (
          <section key={field} className={cardClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {t("sections.username")}
              </h3>
              {badge}
            </div>
            <label className="label" htmlFor={usernameId}>
              {accountProfileText("username")}
              <FieldRequirement state="required" />
            </label>
            <input
              id={usernameId}
              className="input min-h-11 w-full lg:min-h-10"
              value={username}
              disabled={controlsLocked}
              required
              maxLength={64}
              pattern="[A-Za-z0-9]+"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              aria-invalid={usernameErrorMessage ? true : undefined}
              aria-describedby={
                usernameErrorMessage
                  ? `${usernameHelpId} ${usernameErrorId}`
                  : usernameHelpId
              }
              onBlur={() => setUsernameTouched(true)}
              onChange={(event) => {
                setUsername(event.target.value);
                save.reset();
              }}
            />
            <FieldError id={usernameErrorId}>{usernameErrorMessage}</FieldError>
            <p id={usernameHelpId} className="muted mt-1 text-xs">
              {t("usernameHelp")}
            </p>
          </section>
        );

      case "name":
        return (
          <section key={field} className={cardClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {t("sections.name")}
              </h3>
              {badge}
            </div>
            <PersonNameFields
              value={names}
              originalValue={snapshot.names}
              legacyName={snapshot.legacyName}
              states={snapshot.nameFieldPolicy}
              disabled={controlsLocked}
              showValidation={attempted}
              onChange={(next) => {
                setNames(next);
                save.reset();
              }}
            />
          </section>
        );

      case "academics": {
        const gradeInvalid =
          sectionInvalid && academicStatus === "REPORTED";
        return (
          <section key={field} className={cardClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {t("sections.academics")}
              </h3>
              {badge}
            </div>
            <div className="space-y-4">
              {snapshot.academic.status === "REPORTED" &&
                snapshot.academic.gradeLevel !== null &&
                snapshot.academic.schoolYear &&
                snapshot.academic.schoolYear !== snapshot.currentSchoolYear && (
                  <p className="rounded-md bg-amber-50 p-3 text-sm text-amber-900">
                    {t("previousAcademics", {
                      grade: snapshot.academic.gradeLevel,
                      year: snapshot.academic.schoolYear,
                      currentYear: snapshot.currentSchoolYear ?? "",
                    })}
                  </p>
                )}
              <div
                className={
                  academicStatus === "REPORTED"
                    ? "grid gap-4 sm:grid-cols-2"
                    : "space-y-4"
                }
              >
                <div className="min-w-0">
                  <label className="label" htmlFor={academicStatusId}>
                    {academicsText("status")}
                    <FieldRequirement state="required" />
                  </label>
                  <select
                    id={academicStatusId}
                    className="select min-h-11 w-full lg:min-h-10"
                    value={academicStatus}
                    disabled={controlsLocked}
                    onChange={(event) => {
                      setAcademicStatus(
                        event.target.value as CompletionAcademicStatus,
                      );
                      save.reset();
                    }}
                  >
                    <option value="REPORTED">
                      {academicsText("reported")}
                    </option>
                    <option value="GRADUATED">
                      {academicsText("graduated")}
                    </option>
                    <option value="NOT_APPLICABLE">
                      {academicsText("notApplicable")}
                    </option>
                  </select>
                </div>
                {academicStatus === "REPORTED" && (
                  <div className="min-w-0">
                    <label className="label" htmlFor={academicGradeId}>
                      {academicsText("grade")}
                      <FieldRequirement state="required" />
                    </label>
                    <div className="mt-1">
                      <OfferedGradeSelect
                        id={academicGradeId}
                        required
                        invalid={gradeInvalid}
                        describedBy={
                          gradeInvalid ? academicGradeErrorId : undefined
                        }
                        value={grade}
                        disabled={controlsLocked}
                        offeredGrades={snapshot.offeredGrades}
                        onChange={(nextGrade) => {
                          setGrade(nextGrade);
                          save.reset();
                        }}
                      />
                      <FieldError id={academicGradeErrorId}>
                        {gradeInvalid ? validationText("selectGrade") : null}
                      </FieldError>
                    </div>
                  </div>
                )}
              </div>
              {academicStatus === "REPORTED" && (
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-lg border border-slate-200/80 bg-white px-3.5 py-2.5 text-sm">
                  <p className="text-slate-600">
                    {snapshot.currentSchoolYear
                      ? academicsText("autoYear", {
                          year: snapshot.currentSchoolYear,
                        })
                      : academicsText("noCurrentYear")}
                  </p>
                  <p className="font-medium text-slate-800">
                    {expectedGradYear
                      ? academicsText("graduationValue", {
                          year: String(expectedGradYear),
                        })
                      : academicsText("graduationUnknown")}
                  </p>
                </div>
              )}
            </div>
          </section>
        );
      }

      case "availability":
        return (
          <section key={field} className={cardClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {t("sections.availability")}
              </h3>
              {badge}
            </div>
            <p id={availabilityHelpId} className="muted mb-3 text-sm">
              {t("availabilityHelp")}
              <FieldRequirement state="required" />
            </p>
            <div
              role="group"
              aria-label={t("sections.availability")}
              aria-describedby={
                sectionInvalid
                  ? `${availabilityHelpId} ${availabilityErrorId}`
                  : availabilityHelpId
              }
              data-invalid={sectionInvalid ? "true" : undefined}
              className={`space-y-3 ${sectionInvalid ? "field-group-invalid" : "field-group-surface"}`}
            >
              {slotsByDay.map(([day, daySlots]) => (
                <div key={day}>
                  <p className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
                    {formatWeekday(day, locale)}
                  </p>
                  <div
                    role="group"
                    aria-label={formatWeekday(day, locale)}
                    className="mt-1 flex flex-wrap gap-2"
                  >
                    {daySlots.map((slot) => {
                      const selected = slotIds.includes(slot.id);
                      return (
                        <ChoiceButton
                          key={slot.id}
                          selected={selected}
                          disabled={controlsLocked}
                          aria-describedby={
                            sectionInvalid ? availabilityErrorId : undefined
                          }
                          onClick={() => toggleSlot(slot.id)}
                        >
                          {slot.label}{" "}
                          <span
                            className={
                              selected
                                ? "text-current opacity-90 forced-colors:opacity-100"
                                : "text-slate-600 forced-colors:text-current"
                            }
                          >
                            ({minToHm(slot.startMin)}–{minToHm(slot.endMin)})
                          </span>
                        </ChoiceButton>
                      );
                    })}
                  </div>
                </div>
              ))}
              {sectionInvalid ? (
                <FieldError id={availabilityErrorId} className="mt-0">
                  {t("selectAtLeastOneSlot")}
                </FieldError>
              ) : (
                <p role="status" className="text-xs font-medium text-slate-600">
                  {slotIds.length > 0
                    ? t("slotsSelected", { count: slotIds.length })
                    : t("selectAtLeastOneSlot")}
                </p>
              )}
            </div>
          </section>
        );

      case "preferredSessions":
        return (
          <section key={field} className={cardClass}>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-slate-900">
                {t("sections.preferredSessions")}
              </h3>
              {badge}
            </div>
            <WorkloadPreferenceChoices
              value={preferredSessions}
              disabled={controlsLocked}
              invalid={sectionInvalid}
              hideHeading
              emptyLabel={t("selectPreferredSessions")}
              onChange={(next) => {
                setPreferredSessions(next);
                save.reset();
              }}
            />
          </section>
        );
    }
  };

  return (
    <NativeDialog
      labelledBy={titleId}
      describedBy={descriptionId}
      dismissible={false}
      busy={busy}
      onClose={() => {
        // Mandatory dialog stays open until all required fields are saved and refreshed.
      }}
      className="card fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%_-_2rem)] max-w-2xl overflow-hidden p-0 shadow-xl backdrop:bg-slate-900/50 focus:outline-hidden open:flex open:flex-col"
    >
      {(effectiveBusy) => (
        <>
          <div className="max-h-[38dvh] shrink-0 overflow-y-auto overscroll-contain border-b border-slate-200 bg-white px-5 pt-4 pb-3 sm:pt-5 sm:pb-4">
            <div className="flex items-start justify-between gap-3">
              <h2 id={titleId} className="section-title min-w-0">
                {t("title")}
              </h2>
              <div className="shrink-0">
                <LanguageSwitcher compactAtDesktop />
              </div>
            </div>
            <p id={descriptionId} className="muted mt-1.5 text-sm">
              {t("description")}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2">
              <p role="status" className="text-sm font-medium text-slate-800">
                {allReady
                  ? t("allReady")
                  : t("progress", { ready: readyCount, total: totalCount })}
              </p>
              <span className={allReady ? "badge-green" : "badge-slate"}>
                {readyCount}/{totalCount}
              </span>
            </div>
          </div>

          <ScrollCueContainer
            fadeSize="md"
            railEndClassName="end-1"
            className="min-h-0 flex-1 bg-slate-50/70"
            scrollClassName="space-y-4 px-5 py-4"
            syncKey={`${snapshot.userId}:${snapshot.missing.length}:${attempted}`}
          >
            <div ref={containerRef} className="space-y-4">
              {snapshot.missing.map((field) => renderSection(field))}
            </div>

            {save.error && save.error.data?.code === "CONFLICT" && (
              <InlineNotice
                tone="error"
                announcement="alert"
                action={
                  <Button
                    disabled={busy}
                    onClick={() => void reloadFreshSnapshot()}
                  >
                    {t("reload")}
                  </Button>
                }
              >
                <ProfilePolicyError message={save.error.message} />
              </InlineNotice>
            )}
            {save.error && save.error.data?.code !== "CONFLICT" && (
              <StatusToast
                tone="error"
                announcement="alert"
                onDismiss={() => save.reset?.()}
              >
                <ProfilePolicyError message={save.error.message} />
              </StatusToast>
            )}

            {reloadError && (
              <StatusToast
                tone="error"
                announcement="alert"
                onDismiss={() => setReloadError(null)}
              >
                {reloadError}
              </StatusToast>
            )}

            {signOutFailed && (
              <StatusToast
                tone="error"
                announcement="alert"
                onDismiss={() => setSignOutFailed(false)}
              >
                {errorRecovery("network")}
              </StatusToast>
            )}

            {refreshFailed && (
              <InlineNotice
                tone="error"
                announcement="alert"
                action={
                  <Button
                    disabled={refreshing}
                    onClick={() => void refreshAfterCommit()}
                  >
                    {t("retryRefresh")}
                  </Button>
                }
              >
                {t("refreshFailed")}
              </InlineNotice>
            )}
          </ScrollCueContainer>

          <fieldset
            disabled={effectiveBusy}
            className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-white px-5 py-3 sm:py-4"
          >
            <Button
              type="button"
              variant="secondary"
              disabled={busy || signingOut}
              onClick={() => {
                if (signOutSubmittingRef.current || signingOut) return;
                signOutSubmittingRef.current = true;
                setSignOutFailed(false);
                startSignOut(async () => {
                  markLocalSignOutInProgress();
                  try {
                    await signOutAction();
                    broadcastSessionInvalidated();
                  } catch (error) {
                    if (isNextRedirectError(error)) {
                      broadcastSessionInvalidated();
                      throw error;
                    }
                    clearLocalSignOutInProgress("failed");
                    setSignOutFailed(true);
                  } finally {
                    signOutSubmittingRef.current = false;
                  }
                });
              }}
            >
              {workflowText("signOut")}
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={controlsLocked}
              onClick={handleProceed}
            >
              {t(busy ? "saving" : "proceed")}
            </Button>
          </fieldset>
        </>
      )}
    </NativeDialog>
  );
}
