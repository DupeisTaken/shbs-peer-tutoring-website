"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { Button } from "./ui/button";
import { DisclosureSection } from "./ui/disclosure-section";
import { FieldError, useFormValidation } from "./ui/form-validation";
import {
  ChangeReview,
  FormSection,
  InlineNotice,
  StatePanel,
} from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useDialogPending } from "./ui/modal";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { CombineRecords } from "./combine-records";
import { HistoricalRecordInvitation } from "./historical-record-invitation";

/** The disclosure owns its permission recovery; absent authority never silently
 * looks like an unsupported archive. Retained lifetime preserves unfinished review. */
export function TutorHistorySection({
  tutorId,
  name,
  unified = false,
  historical = false,
}: {
  tutorId: string;
  name?: string;
  unified?: boolean;
  historical?: boolean;
}) {
  const t = useTranslations("tutorHistory");
  const combineText = useTranslations("combineRecords");
  const common = useTranslations("uiPatterns");
  const permissions = api.tutorHistory.permissions.useQuery();
  const [hadAccess, setHadAccess] = useState(false);
  const [hadCorrectionAccess, setHadCorrectionAccess] = useState(false);
  const [denialLatched, setDenialLatched] = useState(false);
  const denied =
    permissions.data?.canLink === false ||
    ["FORBIDDEN", "UNAUTHORIZED"].includes(permissions.error?.data?.code ?? "");
  // Once mounted, controllers retain drafts and accepted receipts while their
  // current permission still controls whether private evidence is visible.
  if (permissions.data?.canLink && !hadAccess) setHadAccess(true);
  if (
    permissions.data?.canLink &&
    permissions.data.canCorrectOwnership &&
    !hadCorrectionAccess
  )
    setHadCorrectionAccess(true);
  const nextDenial =
    denied ||
    (denialLatched &&
      !(permissions.data?.canLink && !permissions.error && !permissions.isFetching));
  if (denialLatched !== nextDenial) setDenialLatched(nextDenial);
  // Keep accepted/uncertain operations and correction drafts alive when the
  // permission reader refreshes. Denial conceals evidence without losing receipts.
  const concealed = nextDenial;
  return (
    <section className="mt-5 space-y-4 border-t border-slate-200 pt-4">
      {permissions.error && (
        <StatePanel
          kind="error"
          title={common("loadFailed")}
          action={
            <Button
              disabled={permissions.isFetching}
              onClick={() => void permissions.refetch()}
            >
              {common("retry")}
            </Button>
          }
        />
      )}
      {!permissions.data && !permissions.error && (
        <StatePanel kind="loading" title={t("loading")} />
      )}
      {(permissions.data?.canLink === true || hadAccess) && unified && (
        <CombineRecords
          canApply={permissions.data?.canCorrectOwnership ?? false}
          unavailable={!!permissions.error}
          accessDenied={concealed}
          initialSource={{ kind: "TUTOR", id: tutorId, name: name ?? tutorId }}
        />
      )}
      {/* Correcting one mistaken owner must not identify two unrelated people. */}
      {unified && historical && (permissions.data?.canLink === true || hadAccess) && (
        <DisclosureSection title={combineText("historySetup")} lifetime="retained">
          <HistoricalRecordInvitation
            sources={[{ kind: "TUTOR", id: tutorId }]}
            unavailable={!!permissions.error}
            accessDenied={concealed}
          />
        </DisclosureSection>
      )}
      {unified &&
        historical &&
        ((permissions.data?.canLink === true && permissions.data.canCorrectOwnership) ||
          hadCorrectionAccess) && (
          <DisclosureSection
            title={combineText("correctOwner")}
            lifetime="retained"
          >
            <p className="muted mb-4 text-sm">
              {combineText("correctOwnerHelp")}
            </p>
            <TutorHistoryLinkForm
              tutorId={tutorId}
              canCorrectOwnership={permissions.data?.canCorrectOwnership ?? false}
              unavailable={!!permissions.error}
              accessDenied={concealed || !permissions.data?.canCorrectOwnership}
            />
          </DisclosureSection>
        )}
      {permissions.data?.canLink && !unified && (
        <DisclosureSection title={t("title")} lifetime="retained">
          <TutorHistoryLinkForm
            tutorId={tutorId}
            canCorrectOwnership={permissions.data.canCorrectOwnership}
            unavailable={!!permissions.error}
          />
        </DisclosureSection>
      )}
    </section>
  );
}

export function TutorHistoryLinkForm({
  tutorId,
  canCorrectOwnership,
  unavailable = false,
  accessDenied = false,
}: {
  tutorId: string;
  canCorrectOwnership: boolean;
  unavailable?: boolean;
  accessDenied?: boolean;
}) {
  const t = useTranslations("tutorHistory");
  const common = useTranslations("uiPatterns");
  const validation = useTranslations("formValidation");
  const utils = api.useUtils();
  const accountLabelId = useId();
  const searchInputId = useId();
  const searchErrorId = `${searchInputId}-error`;
  const accountErrorId = `${accountLabelId}-error`;
  const reasonInputId = useId();
  const reasonErrorId = `${reasonInputId}-error`;
  const {
    formRef: searchFormRef,
    attempted: searchAttempted,
    markAttempted: markSearchAttempted,
    resetValidation: resetSearchValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: previewRef,
    attempted: previewAttempted,
    markAttempted: markPreviewAttempted,
    resetValidation: resetPreviewValidation,
  } = useFormValidation<HTMLDivElement>();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [userId, setUserId] = useState("");
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [preview, setPreview] = useState<
    RouterOutputs["tutorHistory"]["preview"] | null
  >(null);
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  // Synchronous admission protects both the network write and its refresh recovery.
  const submitting = useRef(false);
  const reviewingRef = useRef(false);
  const committed = useRef(false);
  const candidates = api.tutorHistory.candidates.useQuery(
    { search: query },
    { enabled: query.length >= 2 },
  );
  const resetReview = () => {
    setPreview(null);
    setAcknowledged(false);
    setPassword("");
    setError(null);
  };
  const refresh = async () => {
    setSyncing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.admin.tutors),
        () => invalidateAndReport(utils.admin.accounts),
        () => invalidateAndReport(utils.admin.accountDetails),
        () => invalidateAndReport(utils.tuteeHistory.myTutorRecords),
        () => invalidateAndReport(utils.tuteeHistory.myTutorDetails),
        () => invalidateAndReport(utils.historicalAcademics),
      ]);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setSyncing(false);
    }
  };
  const link = api.tutorHistory.link.useMutation({
    onSuccess: async () => {
      committed.current = true;
      setSaved(true);
      resetReview();
      await refresh();
    },
    onError: (failure) => {
      resetReview();
      setError(failure.message);
    },
    onSettled: () => {
      submitting.current = false;
    },
  });
  // Register owned work only; the aggregate disables this form during sibling saves.
  const busy = useDialogPending(link.isPending || syncing);
  const disabled = busy || reviewing || unavailable || accessDenied || saved;
  const errorText = (message: string) =>
    t.has(message) ? t(message) : t("failed");
  const searchInvalid = searchAttempted && search.trim().length < 2;
  const accountInvalid = previewAttempted && !userId;
  const reasonInvalid = previewAttempted && reason.trim().length < 10;
  return (
    <div className="space-y-4">
      {saved && (
        <StatusToast tone="success" announcement="status">
          {t("saved")}
        </StatusToast>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={busy} onClick={() => void refresh()}>
              {common("retry")}
            </Button>
          }
        >
          {t("refreshFailed")}
        </InlineNotice>
      )}
      {accessDenied ? (
        <StatePanel kind="denied" title={t("HISTORY_HEAD_REQUIRED")} />
      ) : (
        <FormSection
          title={t("existingAccount")}
          description={t("help")}
          disabled={disabled}
        >
          <form
            ref={searchFormRef}
            noValidate
            className="space-y-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (disabled || submitting.current || reviewingRef.current)
                return;
              if (search.trim().length < 2) {
                markSearchAttempted();
                return;
              }
              resetSearchValidation();
              resetPreviewValidation();
              setQuery(search.trim());
              setUserId("");
              resetReview();
            }}
          >
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-0 flex-1" htmlFor={searchInputId}>
                <span className="label">{t("searchAccount")}</span>
                <input
                  id={searchInputId}
                  className="input min-h-11 w-full lg:min-h-10"
                  aria-invalid={searchInvalid || undefined}
                  aria-describedby={searchInvalid ? searchErrorId : undefined}
                  value={search}
                  maxLength={100}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </label>
              <Button type="submit">{t("search")}</Button>
            </div>
            <FieldError id={searchErrorId}>
              {searchInvalid ? validation("minCharacters", { min: 2 }) : null}
            </FieldError>
          </form>
          {query && candidates.isFetching && !candidates.data && (
            <StatePanel kind="loading" title={t("loading")} />
          )}
          {candidates.error && (
            <StatePanel
              kind="error"
              title={common("loadFailed")}
              action={
                <Button
                  disabled={candidates.isFetching}
                  onClick={() => void candidates.refetch()}
                >
                  {common("retry")}
                </Button>
              }
            />
          )}
          {query && candidates.data?.length === 0 && (
            <StatePanel kind="empty" title={t("noAccounts")} />
          )}
          <div ref={previewRef} className="space-y-4">
            <div>
              <label className="block">
                <span id={accountLabelId} className="label">
                  {t("chooseAccount")}
                </span>
                <select
                  aria-labelledby={accountLabelId}
                  aria-invalid={accountInvalid || undefined}
                  aria-describedby={accountInvalid ? accountErrorId : undefined}
                  className="select min-h-11 w-full lg:min-h-10"
                  value={userId}
                  disabled={!candidates.data?.length || !!candidates.error}
                  onChange={(event) => {
                    setUserId(event.target.value);
                    resetReview();
                  }}
                >
                  <option value="">{t("chooseAccount")}</option>
                  {candidates.data?.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name ?? account.username ?? account.email} ·{" "}
                      {account.email}
                    </option>
                  ))}
                </select>
              </label>
              <FieldError id={accountErrorId}>
                {accountInvalid ? validation("selectOption") : null}
              </FieldError>
            </div>
            <div>
              <label className="block" htmlFor={reasonInputId}>
                <span className="label">{t("evidence")}</span>
                <textarea
                  id={reasonInputId}
                  className="input w-full"
                  rows={3}
                  aria-invalid={reasonInvalid || undefined}
                  aria-describedby={reasonInvalid ? reasonErrorId : undefined}
                  value={reason}
                  minLength={10}
                  maxLength={1000}
                  onChange={(event) => {
                    setReason(event.target.value);
                    resetReview();
                  }}
                />
              </label>
              <FieldError id={reasonErrorId}>
                {reasonInvalid
                  ? validation("minCharacters", { min: 10 })
                  : null}
              </FieldError>
            </div>
            <Button
              disabled={!!candidates.error}
              onClick={() => {
                if (
                  disabled ||
                  submitting.current ||
                  reviewingRef.current ||
                  committed.current
                )
                  return;
                if (!userId || reason.trim().length < 10) {
                  markPreviewAttempted();
                  return;
                }
                resetPreviewValidation();
                reviewingRef.current = true;
                setReviewing(true);
                resetReview();
                void utils.tutorHistory.preview
                  .fetch({ tutorId, userId })
                  .then(setPreview)
                  .catch((failure: unknown) => {
                    setError(
                      failure instanceof Error ? failure.message : "failed",
                    );
                  })
                  .finally(() => {
                    reviewingRef.current = false;
                    setReviewing(false);
                  });
              }}
            >
              {t("preview")}
            </Button>
          </div>
          {preview && (
            <ChangeReview
              title={t("reviewTitle")}
              evidence={
                <div className="space-y-2 break-words">
                  <p>
                    {t("summary", {
                      name: preview.record.name,
                      account: preview.account.email,
                    })}
                  </p>
                  <p className="muted text-sm">
                    {t("counts", {
                      sessions: preview.record.counts.sessions,
                      meetings: preview.record.counts.meetingAttendances,
                      amendments: preview.record.counts.adjustments,
                    })}
                  </p>
                  {preview.previousOwner && (
                    <p className="text-sm">
                      {t("previousOwner", {
                        account: preview.previousOwner.email,
                      })}
                    </p>
                  )}
                </div>
              }
              consequences={<p className="muted text-sm">{t("help")}</p>}
              acknowledgement={
                !preview.currentConflict &&
                !preview.alreadyLinked &&
                !preview.schoolHoursConflict &&
                (!preview.conflict || canCorrectOwnership) && (
                  <>
                    {preview.conflict && (
                      <>
                        <InlineNotice tone="warning">
                          {t("headCorrection")}
                        </InlineNotice>
                        <label className="block">
                          <span className="label">{t("password")}</span>
                          <input
                            className="input min-h-11 w-full lg:min-h-10"
                            type="password"
                            autoComplete="current-password"
                            maxLength={1024}
                            value={password}
                            onChange={(event) =>
                              setPassword(event.target.value)
                            }
                          />
                        </label>
                      </>
                    )}
                    <label className="flex min-h-11 items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        className="h-5 w-5 shrink-0"
                        checked={acknowledged}
                        onChange={(event) =>
                          setAcknowledged(event.target.checked)
                        }
                      />
                      {t("confirmIdentity")}
                    </label>
                  </>
                )
              }
              actions={
                preview.currentConflict ? (
                  <InlineNotice tone="warning">
                    {t("HISTORY_USE_MERGE")}
                  </InlineNotice>
                ) : preview.alreadyLinked ? (
                  <InlineNotice>{t("alreadyLinked")}</InlineNotice>
                ) : preview.schoolHoursConflict ? (
                  <InlineNotice tone="warning">
                    {t("HISTORY_SCHOOL_HOURS_CONFLICT")}
                  </InlineNotice>
                ) : preview.conflict && !canCorrectOwnership ? (
                  <InlineNotice tone="warning">
                    {t("HISTORY_HEAD_REQUIRED")}
                  </InlineNotice>
                ) : (
                  <Button
                    variant="primary"
                    disabled={!acknowledged || (preview.conflict && !password)}
                    onClick={() => {
                      if (
                        disabled ||
                        submitting.current ||
                        committed.current ||
                        !acknowledged
                      )
                        return;
                      submitting.current = true;
                      link.mutate({
                        tutorId,
                        userId,
                        fingerprint: preview.fingerprint,
                        reason,
                        acknowledged: true,
                        ...(preview.conflict
                          ? { confirmPassword: password }
                          : {}),
                      });
                    }}
                  >
                    {t("confirm")}
                  </Button>
                )
              }
            />
          )}
        </FormSection>
      )}
      {!accessDenied && error && (
        <InlineNotice tone="error" announcement="alert">
          {errorText(error)}
        </InlineNotice>
      )}
    </div>
  );
}
