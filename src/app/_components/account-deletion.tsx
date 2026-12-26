"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError, type ClientErrorLike } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useSafeLocale } from "./use-safe-locale";
import { Modal } from "./ui/modal";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { DisclosureSection } from "./ui/disclosure-section";
import { participantNameLabel } from "./participant-name";
import { FieldRequirement } from "./field-requirement";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";

type Preview = RouterOutputs["admin"]["previewDeleteUser"];
type Target = { id: string; name: string };
type DeletionMode = "user" | "crew";
type DeletionInput = {
  userId: string;
  fingerprint: string;
  confirmPassword: string;
  reason?: string;
};
type DeletionMutation = {
  isPending: boolean;
  mutate: (input: DeletionInput) => void;
};
type DeletionCallbacks = {
  onSuccess: (_result: unknown, variables: DeletionInput) => Promise<void> | void;
  onError: (failure: { message: string; data?: { code?: string | null } | null }) => void;
  onSettled: () => void;
};

/** One list-owned controller survives row removal and idle dismissal. The password
 * and reviewed fingerprint are feature drafts; accepted writes recover by reads. */
export function AccountDeletion({
  target,
  onClose,
  onDeleted,
  onRecoveryChange,
  mode = "user",
}: {
  target: Target | null;
  onClose: () => void;
  onDeleted: (id: string) => void;
  onRecoveryChange?: (blocked: boolean) => void;
  mode?: DeletionMode;
}) {
  const t = useTranslations("accountDeletion");
  const utils = api.useUtils();
  const [refreshError, setRefreshError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [accepted, setAccepted] = useState<Target | null>(null);
  const admission = useRef<object | null>(null);
  const [admitted, setAdmitted] = useState(false);
  // The list owns the write lease as well as its receipt. Replacing a keyed
  // target editor must not admit another deletion while its predecessor settles.
  function acquireAdmission() {
    if (admission.current || refreshing || refreshError) return null;
    const lease = {};
    admission.current = lease;
    setAdmitted(true);
    return () => {
      if (admission.current !== lease) return;
      admission.current = null;
      setAdmitted(false);
    };
  }
  async function refreshList() {
    onRecoveryChange?.(true);
    setRefreshing(true);
    setRefreshError(false);
    try {
      if (mode === "crew") {
        await settleRefreshes([
          () => invalidateAndReport(utils.admin.crewRoster),
          () => invalidateAndReport(utils.admin.crewSummary),
        ]);
      } else {
        await invalidateAndReport(utils.admin.accounts);
      }
      onRecoveryChange?.(false);
    } catch {
      setRefreshError(true);
    } finally {
      setRefreshing(false);
    }
  }
  const saved = !!accepted && accepted.id === target?.id;
  const ReviewComponent =
    mode === "crew" ? CrewDeletionReview : UserDeletionReview;
  return (
    <>
      {accepted && (
        <InlineNotice
          tone="success"
          announcement="status"
          action={
            refreshError ? (
              <Button disabled={refreshing} onClick={() => void refreshList()}>
                {t("retryList")}
              </Button>
            ) : undefined
          }
        >
          <p>{t("saved", { name: accepted.name })}</p>
          {refreshError && <p>{t("savedRefreshFailed")}</p>}
        </InlineNotice>
      )}
      {target && (
        <ReviewComponent
          key={target.id}
          target={target}
          saved={saved}
          refreshing={refreshing}
          recoveryBlocked={refreshError}
          admitted={admitted}
          acquireAdmission={acquireAdmission}
          isAdmitted={() => admission.current !== null}
          onClose={onClose}
          onAccepted={async (done) => {
            setAccepted(done);
            onDeleted(done.id);
            await refreshList();
          }}
        />
      )}
    </>
  );
}

type ReviewProps = {
  target: Target;
  saved: boolean;
  refreshing: boolean;
  recoveryBlocked: boolean;
  admitted: boolean;
  acquireAdmission: () => (() => void) | null;
  isAdmitted: () => boolean;
  onClose: () => void;
  onAccepted: (target: Target) => Promise<void>;
};

function UserDeletionReview(props: ReviewProps) {
  return (
    <AccountDeletionReview
      {...props}
      useDeleteMutation={(callbacks) =>
        api.admin.deleteUser.useMutation(callbacks)
      }
    />
  );
}

function CrewDeletionReview(props: ReviewProps) {
  return (
    <AccountDeletionReview
      {...props}
      useDeleteMutation={(callbacks) =>
        api.admin.deleteCrewMember.useMutation(callbacks)
      }
    />
  );
}

/** A dialog opening owns its password and fingerprint. Remounting on target change
 * also isolates late reads; the parent alone owns accepted-write recovery. */
function AccountDeletionReview({
  target,
  saved,
  refreshing,
  recoveryBlocked,
  admitted,
  acquireAdmission,
  isAdmitted,
  onClose,
  onAccepted,
  useDeleteMutation,
}: ReviewProps & {
  useDeleteMutation: (callbacks: DeletionCallbacks) => DeletionMutation;
}) {
  const t = useTranslations("accountDeletion");
  const actionReview = useTranslations("actionReview");
  const common = useTranslations();
  const locale = useSafeLocale();
  const formId = useId();
  const passwordId = useId();
  const reasonId = useId();
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  const releaseAdmission = useRef<(() => void) | null>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const initialFocus = useRef(true);
  const focusMoved = useRef(false);
  const [snapshot, setSnapshot] = useState<Preview | null>(null);
  const [password, setPassword] = useState("");
  const [reason, setReason] = useState("");
  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= 5;
  const [error, setError] = useState<ClientErrorLike>(null);
  const [stale, setStale] = useState(false);
  const [accessDenied, setAccessDenied] = useState(false);
  const selectedId = target.id;
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const query = api.admin.previewDeleteUser.useQuery(
    { userId: selectedId ?? "" },
    {
      enabled: !!selectedId,
      staleTime: 0,
      refetchOnMount: "always",
      refetchOnWindowFocus: false,
    },
  );
  const denied = ["FORBIDDEN", "UNAUTHORIZED"].includes(
    query.error?.data?.code ?? "",
  );
  // Adopt only an initial fresh read. Background updates cannot silently replace
  // an existing review; explicit Reload owns replacement of the version snapshot.
  if (denied && !accessDenied) {
    setAccessDenied(true);
    setSnapshot(null);
  } else if (
      !snapshot &&
      !accessDenied &&
      query.data?.target.id === selectedId &&
      !query.isFetching &&
      !query.error
  ) {
    setSnapshot(query.data);
  }
  const review = snapshot?.target.id === selectedId ? snapshot : null;
  useEffect(() => {
    if (!selectedId || review) return;
    const moved = () => {
      focusMoved.current = true;
    };
    window.addEventListener("keydown", moved, true);
    window.addEventListener("pointerdown", moved, true);
    return () => {
      window.removeEventListener("keydown", moved, true);
      window.removeEventListener("pointerdown", moved, true);
    };
  }, [selectedId, review]);
  useEffect(() => {
    if (!review || !initialFocus.current) return;
    initialFocus.current = false;
    // Async data mounts after NativeDialog's first focus pass. Focus the password
    // only when the user has not begun keyboard/pointer exploration of the review.
    if (!focusMoved.current && document.activeElement?.closest("dialog"))
      passwordInput.current?.focus();
  }, [review]);
  const deletion = useDeleteMutation({
    onSuccess: async (_result, variables) => {
      const done = {
        id: variables.userId,
        name: participantNameLabel(
          review?.target.name ?? target?.name,
          review?.target.username,
          common("participantNames.unnamed"),
        ),
      };
      setPassword("");
      setReason("");
      await onAccepted(done);
    },
    onError: (failure) => {
      setError(failure);
      if (
        failure.data?.code === "CONFLICT" ||
        failure.data?.code === "NOT_FOUND"
      )
        setStale(true);
    },
    onSettled: () => {
      releaseAdmission.current?.();
      releaseAdmission.current = null;
    },
  });
  const pending = admitted || deletion.isPending || refreshing;
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const fresh =
    !!review &&
    !recoveryBlocked &&
    !accessDenied &&
    !query.error &&
    !query.isFetching &&
    !stale &&
    query.data?.fingerprint === review.fingerprint;
  async function reload() {
    if (isAdmitted() || pending || saved) return;
    const result = await query.refetch();
    if (!selectedId || !result.data) return;
    if (
      !isAdmitted() &&
      active.current &&
      !result.error &&
      result.data.target.id === selectedId
    ) {
      setAccessDenied(false);
      setSnapshot(result.data);
      setError(null);
      setStale(false);
      setPassword("");
      resetValidation();
    }
  }
  return (
        <Modal
          title={common("admin.users.confirm.deleteTitle")}
          description={
            denied || accessDenied
              ? undefined
              : t("intro", { name: target.name })
          }
          busy={pending}
          onClose={() => {
            if (!isAdmitted() && !pending) onClose();
          }}
          wide
          tone="warning"
          footer={
            <>
              {!saved && !denied && !accessDenied && (
                <ReviewCountdown
                  id={delay.descriptionId}
                  remaining={delay.remaining}
                />
              )}
              <Button
                onClick={() => {
                  if (!isAdmitted() && !pending) onClose();
                }}
              >
                {common(saved ? "common.close" : "admin.users.confirm.cancel")}
              </Button>
              {!saved && !denied && !accessDenied && (
                <Button
                  variant="danger"
                  type="submit"
                  form={formId}
                  disabled={
                    pending ||
                    !fresh ||
                    !!review?.blockers.length ||
                    delay.remaining > 0
                  }
                  aria-describedby={
                    delay.remaining > 0 ? delay.descriptionId : undefined
                  }
                >
                  {pending ? (
                    common("admin.users.confirm.working")
                  ) : (
                    <ReviewDelayLabel remaining={delay.remaining}>
                      {common("admin.users.delete")}
                    </ReviewDelayLabel>
                  )}
                </Button>
              )}
            </>
          }
        >
          {!saved && (
            <>
              <QueryFeedback
                hasData={!!review && !denied && !accessDenied}
                loading={!review && !query.error && !accessDenied}
                error={!!query.error}
                retrying={query.isFetching || pending}
                loadingTitle={t("loading")}
                errorTitle={t("readFailed")}
                retryLabel={t("reload")}
                onRetry={() => void reload()}
              />
              {accessDenied && !query.error && (
                <InlineNotice
                  tone="warning"
                  action={
                    <Button
                      disabled={query.isFetching || pending}
                      onClick={() => void reload()}
                    >
                      {t("reload")}
                    </Button>
                  }
                >
                  {t("readFailed")}
                </InlineNotice>
              )}
              {review && !denied && !accessDenied && (
                <div className="space-y-4">
                  <p className="font-medium break-all">
                    {review.target.email} ·{" "}
                    <span translate="no">@{review.target.username ?? "—"}</span>
                  </p>
                  <p className="muted text-sm">{t("consequences")}</p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    {(["removed", "retained"] as const).map((kind) => (
                      <section
                        key={kind}
                        className="rounded-lg border border-slate-200 p-3"
                      >
                        <h3 className="text-sm font-semibold">{t(kind)}</h3>
                        <dl className="mt-2 space-y-1 text-sm">
                          {Object.entries(review[kind])
                            .filter(([, count]) => count > 0)
                            .map(([key, count]) => (
                              <div
                                key={key}
                                className="flex justify-between gap-3"
                              >
                                <dt>{t(`counts.${key}`)}</dt>
                                <dd className="font-semibold tabular-nums">
                                  {count}
                                </dd>
                              </div>
                            ))}
                          {!Object.values(review[kind]).some(
                            (count) => count > 0,
                          ) && <p className="muted">{t("noRecords")}</p>}
                        </dl>
                      </section>
                    ))}
                  </div>
                  <DisclosureSection title={t("fullCounts")} lifetime="lazy">
                    <dl className="grid gap-2 text-sm sm:grid-cols-2">
                      {Object.entries({
                        ...review.removed,
                        ...review.retained,
                      }).map(([key, count]) => (
                        <div key={key} className="flex justify-between gap-3">
                          <dt>{t(`counts.${key}`)}</dt>
                          <dd className="tabular-nums">{count}</dd>
                        </div>
                      ))}
                    </dl>
                  </DisclosureSection>
                  {review.blockers.length > 0 && (
                    <div
                      role="alert"
                      className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900"
                    >
                      <h3 className="font-semibold">{t("blocked")}</h3>
                      <ul className="mt-2 list-disc space-y-1 pl-5">
                        {review.blockers.map((key) => (
                          <li key={key}>{t(`blockers.${key}`)}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {(stale ||
                    (query.data &&
                      query.data.fingerprint !== review.fingerprint)) && (
                    <InlineNotice
                      tone="warning"
                      action={
                        <Button
                          disabled={pending || query.isFetching}
                          onClick={() => void reload()}
                        >
                          {t("reload")}
                        </Button>
                      }
                    >
                      {t("changed")}
                    </InlineNotice>
                  )}
                  <form
                    ref={containerRef}
                    noValidate
                    id={formId}
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (
                        isAdmitted() ||
                        pending ||
                        !fresh ||
                        !review ||
                        review.blockers.length ||
                        !delay.ready()
                      )
                        return;
                      if (!password || !reasonValid) {
                        markAttempted();
                        return;
                      }
                      const release = acquireAdmission();
                      if (!release) return;
                      releaseAdmission.current = release;
                      setError(null);
                      deletion.mutate({
                        userId: review.target.id,
                        fingerprint: review.fingerprint,
                        confirmPassword: password,
                        reason: trimmedReason,
                      });
                    }}
                  >
                    <fieldset
                      disabled={pending || !fresh || !!review.blockers.length}
                      className="space-y-3"
                    >
                      <div className="space-y-1">
                        <label className="label" htmlFor={passwordId}>
                          {common("admin.users.confirm.passwordLabel")}
                        </label>
                        <input
                          id={passwordId}
                          type="password"
                          required
                          data-dialog-autofocus
                          autoComplete="current-password"
                          ref={passwordInput}
                          placeholder={common(
                            "admin.users.confirm.passwordPlaceholder",
                          )}
                          aria-invalid={
                            attempted && !password ? true : undefined
                          }
                          aria-describedby={
                            attempted && !password
                              ? `${passwordId}-error`
                              : undefined
                          }
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          className="input w-full"
                        />
                        <FieldError id={`${passwordId}-error`}>
                          {attempted && !password
                            ? validationText("enterPassword")
                            : null}
                        </FieldError>
                      </div>
                      <div className="space-y-1">
                        <label className="label" htmlFor={reasonId}>
                          {actionReview("reasonLabel")}
                          <FieldRequirement state="required" />
                        </label>
                        <textarea
                          id={reasonId}
                          required
                          minLength={5}
                          maxLength={500}
                          rows={2}
                          placeholder={actionReview("reasonPlaceholder")}
                          aria-invalid={
                            attempted && !reasonValid ? true : undefined
                          }
                          aria-describedby={
                            attempted && !reasonValid
                              ? `${reasonId}-error`
                              : undefined
                          }
                          value={reason}
                          onChange={(event) => setReason(event.target.value)}
                          className="textarea w-full"
                        />
                        <FieldError id={`${reasonId}-error`}>
                          {attempted && !reasonValid
                            ? trimmedReason
                              ? validationText("minCharacters", { min: 5 })
                              : validationText("enterReason")
                            : null}
                        </FieldError>
                      </div>
                    </fieldset>
                    {error && (
                      <p role="alert" className="mt-2 text-sm text-red-700">
                        {localizeAccountErrorOrFallback(
                          error.message,
                          locale,
                          formatClientError(error, common),
                        )}
                      </p>
                    )}
                  </form>
                </div>
              )}
            </>
          )}
          {saved && (
            <p role="status">
              {t("saved", { name: target.name })}
            </p>
          )}
        </Modal>
  );
}
