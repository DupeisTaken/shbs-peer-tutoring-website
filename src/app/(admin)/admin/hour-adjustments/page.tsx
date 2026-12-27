"use client";
import {
  useSessionPageScroll,
  useSessionAccessDenied,
} from "~/app/_components/session-view-state";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { ParticipantName } from "~/app/_components/participant-name";

import { useTranslations } from "next-intl";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { useRef, useState } from "react";
import Link from "next/link";

import { api, type RouterOutputs } from "~/trpc/react";
import { currentMonth } from "~/lib/time";
import { useReadOnly } from "~/app/_components/read-only";
import {
  SummaryTable,
  TableActions,
  TableAction,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import styles from "./page.module.css";
import { visibleTutors } from "~/lib/tutor-visibility";
import { PastTutorsToggle } from "~/app/_components/past-tutors-toggle";
import { useActionReview } from "~/app/_components/ui/action-review";
import { CreationRiskDialog } from "~/app/_components/creation-risk-dialog";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "~/app/_components/use-review-delay";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatSchoolHours } from "~/lib/school-hours-format";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

const invalidateIfPresent = (target?: InvalidationTarget) =>
  target ? invalidateAndReport(target) : Promise.resolve();

export default function AdjustmentsPage() {
  const t = useTranslations();
  const locale = useSafeLocale();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const tutors = api.admin.tutors.useQuery();
  const [showPast, setShowPast] = useState(false);
  const list = api.admin.adjustments.useQuery({});
  const denied = useSessionAccessDenied(list, tutors);
  useSessionPageScroll({
    id: "hour-adjustments-v1",
    ready: list.data !== undefined && tutors.data !== undefined && !denied,
    enabled: !denied,
  });
  const admitted = useRef(false);
  const accepted = useRef(false);
  const [writing, setWriting] = useState(false);
  const [receipt, setReceipt] = useState<{ approvalId?: string } | null>(null);
  const [synchronizing, setSynchronizing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const refreshAdjustments = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.adjustments),
      () => invalidateIfPresent(utils.admin?.periodSummary),
      () => invalidateIfPresent(utils.tutor?.myMonthlyTotal),
      () => invalidateIfPresent(utils.schoolHours),
      () => invalidateIfPresent(utils.monthlyHours),
    ]);
  // Accepted writes retire the draft immediately. Recovery only refreshes reads,
  // including when an approval proposal was queued instead of applied.
  const recover = async () => {
    setSynchronizing(true);
    try {
      await refreshAdjustments();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      setSynchronizing(false);
    }
  };
  const accept = async (approvalId?: string) => {
    accepted.current = true;
    setReceipt({ approvalId });
    await recover();
  };
  const create = api.admin.createAdjustment.useMutation({
    onSuccess: () => accept(),
    onError: async (error) => {
      const approvalId = queuedApprovalId(error);
      if (approvalId) await accept(approvalId);
    },
    onSettled: () => {
      admitted.current = false;
      setWriting(false);
    },
  });
  const del = api.admin.deleteAdjustment.useMutation();
  const review = useActionReview();

  const [createGateOpen, setCreateGateOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [formGeneration, setFormGeneration] = useState(0);
  const [tutorId, setTutorId] = useState("");
  const [month, setMonth] = useState(currentMonth());
  const [type, setType] = useState<"PUNISHMENT" | "EXTRA">("EXTRA");
  const [amount, setAmount] = useState("1");
  const [reason, setReason] = useState("");
  const busy = writing || create.isPending || synchronizing;
  const sourceLabel = (kind: string) =>
    t(
      kind === "INDEPENDENT"
        ? "admin.adjustments.source.other"
        : kind === "INTERVIEW" || kind === "LIVE_INTERVIEW"
          ? "admin.adjustments.source.interview"
          : kind === "ORPHANED_INTERVIEW"
            ? "admin.adjustments.source.orphaned"
            : kind === "CONFLICTING_INTERVIEW"
              ? "admin.adjustments.source.conflicting"
              : "admin.adjustments.source.unresolved",
    );
  const startAnother = () => {
    if (busy || admitted.current || refreshFailed) return;
    accepted.current = false;
    setReceipt(null);
    setRefreshFailed(false);
    setTutorId("");
    setMonth(currentMonth());
    setType("EXTRA");
    setAmount("1");
    setReason("");
    setFormGeneration((generation) => generation + 1);
    create.reset();
  };

  // A stale cached adjustment cannot supply an authorized page position.
  if (denied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{t("admin.adjustments.title")}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.adjustments.title"),
          })}
          action={
            <Button
              disabled={list.isFetching || tutors.isFetching}
              onClick={() => {
                void list.refetch();
                void tutors.refetch();
              }}
            >
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      </div>
    );
  return (
    <div className={`space-y-6 ${styles.page}`}>
      {!readOnly && review.dialog}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="page-title">{t("admin.adjustments.title")}</h1>
          {!readOnly && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setCreateGateOpen(true)}
            >
              {t("admin.adjustments.create")}
            </Button>
          )}
        </div>
        <p className="muted mt-1 text-sm">{t("admin.adjustments.subtitle")}</p>
      </div>

      {!readOnly && createGateOpen && (
        <CreationRiskDialog
          kind="hourAdjustment"
          onCancel={() => setCreateGateOpen(false)}
          onContinue={() => {
            setCreateGateOpen(false);
            setFormGeneration((generation) => generation + 1);
            setCreateOpen(true);
          }}
        />
      )}

      {!readOnly && createOpen && (
        <ProfileDialog
          title={t("admin.adjustments.create")}
          tone="warning"
          pending={busy}
          onClose={() => {
            if (!busy && !admitted.current) setCreateOpen(false);
          }}
        >
          {receipt ? (
            <div className="space-y-3">
              <InlineNotice tone="success" announcement="status">
                {t(
                  receipt.approvalId
                    ? "actionReview.queued"
                    : "actionReview.applied",
                )}
                {receipt.approvalId && (
                  <Link
                    className="link ms-2"
                    href={`/admin/approvals?request=${encodeURIComponent(receipt.approvalId)}`}
                  >
                    {t("actionReview.viewRequest")}
                  </Link>
                )}
              </InlineNotice>
              {refreshFailed && (
                <InlineNotice
                  tone="warning"
                  announcement="status"
                  action={
                    <Button disabled={busy} onClick={() => void recover()}>
                      {t("actionReview.retry")}
                    </Button>
                  }
                >
                  {t("managementRecovery.refreshFailed", {
                    section: t("admin.adjustments.title"),
                  })}
                </InlineNotice>
              )}
              <Button disabled={busy || refreshFailed} onClick={startAnother}>
                {t("admin.adjustments.create")}
              </Button>
            </div>
          ) : (
            <CreateAdjustmentForm
              key={formGeneration}
              busy={busy}
              showPast={showPast}
              onShowPastChange={setShowPast}
              tutors={tutors.data ?? []}
              tutorId={tutorId}
              onTutorChange={setTutorId}
              month={month}
              onMonthChange={setMonth}
              type={type}
              onTypeChange={setType}
              amount={amount}
              onAmountChange={setAmount}
              reason={reason}
              onReasonChange={setReason}
              errorMessage={
                create.error
                  ? localizeClientError(
                      create.error,
                      locale,
                      formatClientError(create.error, (key) => t(key)),
                    )
                  : undefined
              }
              onSubmit={() => {
                if (readOnly || busy || admitted.current || accepted.current)
                  return;
                const amt = Number(amount);
                const trimmedReason = reason.trim();
                if (
                  tutorId &&
                  Number.isFinite(amt) &&
                  amt > 0 &&
                  trimmedReason
                ) {
                  admitted.current = true;
                  setWriting(true);
                  create.mutate({
                    tutorId,
                    month,
                    type,
                    amount: amt,
                    reason: trimmedReason,
                  });
                }
              }}
            />
          )}
        </ProfileDialog>
      )}

      <QueryFeedback
        hasData={list.data !== undefined}
        loading={list.isLoading}
        error={!!list.error}
        retrying={list.isFetching}
        loadingTitle={t("managementRecovery.loading", {
          section: t("admin.adjustments.title"),
        })}
        errorTitle={t(
          list.data === undefined
            ? "managementRecovery.loadFailed"
            : "managementRecovery.refreshFailed",
          { section: t("admin.adjustments.title") },
        )}
        errorDetail={list.error?.message}
        retryLabel={t("managementRecovery.retry", {
          section: t("admin.adjustments.title"),
        })}
        onRetry={() => void list.refetch()}
      />

      <div className="card">
        {/* Free-form reasons belong to the detail dialog; the month and amount stay easy to scan. */}
        <SummaryTable
          label={t("admin.adjustments.title")}
          className={styles.records}
        >
          <thead>
            <tr>
              <th scope="col" className={styles.tutor}>
                {t("admin.adjustments.table.tutor")}
              </th>
              <th scope="col">
                {t("admin.adjustments.table.month")}
              </th>
              <th scope="col" className={styles.type}>
                {t("admin.adjustments.table.type")}
              </th>
              <th scope="col" className="text-end">
                {t("admin.adjustments.table.amount")}
              </th>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {(list.data ?? []).map((a) => (
              <tr key={a.id}>
                <td className={styles.tutor}>
                  {a.tutor.englishName}
                </td>
                <td>
                  <time dateTime={a.month} className={styles.month}>
                    {a.month}
                  </time>
                </td>
                <td className={`text-slate-500 ${styles.type}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{t(`admin.adjustments.typeLabel.${a.type}`)}</span>
                    {a.source?.kind !== "INDEPENDENT" && (
                      <span className="badge-slate">
                        {sourceLabel(a.source?.kind ?? "UNRESOLVED_INTERVIEW")}
                      </span>
                    )}
                  </div>
                </td>
                <td className="text-end">
                  {/* Retain stored fractional hours in the list, details and review.
                      Keep the amount one token within the locally scrolling table. */}
                  <span className={styles.amount}>
                    {formatSchoolHours(a.amount)}
                  </span>
                </td>
                <TableActions>
                  <TableDetails
                    longReader
                    title={`${a.tutor.englishName} · ${a.month}`}
                  >
                    <dl className="space-y-2">
                      <dt className="font-semibold">
                        {t("admin.adjustments.table.type")}
                      </dt>
                      <dd>
                        {t(`admin.adjustments.typeLabel.${a.type}`)} ·{" "}
                        {formatSchoolHours(a.amount)}
                      </dd>
                      <dt className="font-semibold">
                        {t("admin.adjustments.table.reason")}
                      </dt>
                      <dd className="whitespace-pre-wrap">{a.reason ?? "—"}</dd>
                      <dt className="font-semibold">
                        {t("admin.adjustments.source.label")}
                      </dt>
                      <dd>
                        {sourceLabel(a.source?.kind ?? "UNRESOLVED_INTERVIEW")}
                      </dd>
                      {!readOnly && a.source?.kind !== "INDEPENDENT" && (
                        <dd className="text-sm">
                          {t(
                            a.source?.correctionHref
                              ? "admin.adjustments.source.help"
                              : "admin.adjustments.source.unavailable",
                          )}
                        </dd>
                      )}
                    </dl>
                  </TableDetails>
                  {!readOnly && a.source?.correctionHref && (
                    <Link
                      href={a.source.correctionHref}
                      prefetch={false}
                      className="table-action-link"
                      aria-label={`${t("admin.adjustments.source.correct")}: ${a.tutor.englishName}, ${a.month}`}
                    >
                      {t("admin.adjustments.source.correct")}
                    </Link>
                  )}
                  {!readOnly && a.source?.canDelete && (
                    <TableAction
                      onClick={() =>
                        review.open({
                          key: a.id,
                          title: t("admin.adjustments.review.title"),
                          description: t(
                            "admin.adjustments.review.consequence",
                          ),
                          confirmLabel: t("admin.adjustments.review.confirm"),
                          confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                          reason: {
                            label: t("actionReview.reasonLabel"),
                            placeholder: t("actionReview.reasonPlaceholder"),
                            required: true,
                          },
                          details: (
                            <div className="space-y-2 text-sm break-words">
                              <p className="font-semibold">
                                {a.tutor.englishName}
                              </p>
                              <p>
                                {a.month} ·{" "}
                                {t(`admin.adjustments.typeLabel.${a.type}`)} ·{" "}
                                {t("common.hoursCompact", {
                                  hours: formatSchoolHours(a.amount),
                                })}
                              </p>
                              <p className="whitespace-pre-wrap">
                                {a.reason ?? "—"}
                              </p>
                            </div>
                          ),
                          commit: (deleteReason) =>
                            del.mutateAsync({ id: a.id, reason: deleteReason }),
                          refresh: refreshAdjustments,
                          approvalId: queuedApprovalId,
                        })
                      }
                      disabled={
                        review.blocked(a.id) || !!list.error || list.isLoading
                      }
                      aria-label={`${t("admin.adjustments.table.delete")}: ${a.tutor.englishName}, ${a.month}`}
                      variant="danger"
                    >
                      {t("admin.adjustments.table.delete")}
                    </TableAction>
                  )}
                </TableActions>
              </tr>
            ))}
          </tbody>
        </SummaryTable>
      </div>
    </div>
  );
}

type TutorRow = RouterOutputs["admin"]["tutors"][number];

function CreateAdjustmentForm({
  busy,
  showPast,
  onShowPastChange,
  tutors,
  tutorId,
  onTutorChange,
  month,
  onMonthChange,
  type,
  onTypeChange,
  amount,
  onAmountChange,
  reason,
  onReasonChange,
  errorMessage,
  onSubmit,
}: {
  busy: boolean;
  showPast: boolean;
  onShowPastChange: (showPast: boolean) => void;
  tutors: TutorRow[];
  tutorId: string;
  onTutorChange: (tutorId: string) => void;
  month: string;
  onMonthChange: (month: string) => void;
  type: "PUNISHMENT" | "EXTRA";
  onTypeChange: (type: "PUNISHMENT" | "EXTRA") => void;
  amount: string;
  onAmountChange: (amount: string) => void;
  reason: string;
  onReasonChange: (reason: string) => void;
  errorMessage?: string;
  onSubmit: () => void;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  const amt = Number(amount);
  const monthInvalid = !/^\d{4}-(0[1-9]|1[0-2])$/.test(month.trim());
  const amountInvalid = !Number.isFinite(amt) || !(amt > 0);
  const reasonInvalid = !reason.trim();
  const hasFieldErrors =
    !tutorId || monthInvalid || amountInvalid || reasonInvalid;
  const waiting = !hasFieldErrors && delay.remaining > 0;
  return (
    <>
      <ReviewCountdown id={delay.descriptionId} remaining={delay.remaining} />
      <fieldset disabled={busy} className="space-y-4">
        <PastTutorsToggle showPast={showPast} onChange={onShowPastChange} />
        <form
          ref={containerRef}
          noValidate
          className={styles.form}
          onSubmit={(e) => {
            e.preventDefault();
            if (hasFieldErrors) {
              markAttempted();
              return;
            }
            if (!delay.ready()) return;
            resetValidation();
            onSubmit();
          }}
        >
          <div>
            <label className="block">
              <span className="label">
                {t("admin.adjustments.table.tutor")}
              </span>
              <select
                value={tutorId}
                aria-label={t("admin.adjustments.table.tutor")}
                aria-invalid={attempted && !tutorId ? true : undefined}
                aria-describedby={
                  attempted && !tutorId ? "adjustment-tutor-error" : undefined
                }
                onChange={(e) => onTutorChange(e.target.value)}
                className="select"
              >
                <option value="">
                  {t("admin.adjustments.form.tutorPlaceholder")}
                </option>
                {visibleTutors(tutors, showPast, [tutorId]).map((tu) => (
                  <option key={tu.id} value={tu.id}>
                    <ParticipantName
                      name={tu.englishName}
                      username={tu.username}
                    />
                  </option>
                ))}
              </select>
            </label>
            <FieldError id="adjustment-tutor-error">
              {attempted && !tutorId ? validationText("selectOption") : null}
            </FieldError>
          </div>
          <div>
            <label className="block">
              <span className="label">{t("admin.adjustments.table.month")}</span>
              <input
                type="month"
                required
                aria-label={t("admin.adjustments.table.month")}
                aria-invalid={attempted && monthInvalid ? true : undefined}
                aria-describedby={
                  attempted && monthInvalid
                    ? "adjustment-month-error"
                    : undefined
                }
                value={month}
                onChange={(e) => onMonthChange(e.target.value)}
                className="input"
              />
            </label>
            <FieldError id="adjustment-month-error">
              {attempted && monthInvalid ? validationText("selectDate") : null}
            </FieldError>
          </div>
          <label>
            <span className="label">{t("admin.adjustments.table.type")}</span>
            <select
              value={type}
              aria-label={t("admin.adjustments.table.type")}
              onChange={(e) =>
                onTypeChange(e.target.value as "PUNISHMENT" | "EXTRA")
              }
              className="select"
            >
              <option value="EXTRA">
                {t("admin.adjustments.form.typeExtra")}
              </option>
              <option value="PUNISHMENT">
                {t("admin.adjustments.form.typePunishment")}
              </option>
            </select>
          </label>
          <div>
            <label className="block">
              <span className="label">
                {t("admin.adjustments.table.amount")}
              </span>
              <input
                type="number"
                inputMode="decimal"
                aria-label={t("admin.adjustments.table.amount")}
                step="0.5"
                min="0"
                aria-invalid={attempted && amountInvalid ? true : undefined}
                aria-describedby={
                  attempted && amountInvalid
                    ? "adjustment-amount-error"
                    : undefined
                }
                value={amount}
                onChange={(e) => onAmountChange(e.target.value)}
                className="input"
              />
            </label>
            <FieldError id="adjustment-amount-error">
              {attempted && amountInvalid
                ? validationText("enterAmount")
                : null}
            </FieldError>
          </div>
          <div className={styles.reasonInput}>
            <label className="block">
              <span className="label">
                {t("admin.adjustments.table.reason")}
              </span>
              <input
                required
                value={reason}
                aria-label={t("admin.adjustments.table.reason")}
                aria-invalid={attempted && reasonInvalid ? true : undefined}
                aria-describedby={
                  attempted && reasonInvalid
                    ? "adjustment-reason-error"
                    : undefined
                }
                onChange={(e) => onReasonChange(e.target.value)}
                placeholder={t("admin.adjustments.form.reasonPlaceholder")}
                className="input"
              />
            </label>
            <FieldError id="adjustment-reason-error">
              {attempted && reasonInvalid
                ? validationText("enterReason")
                : null}
            </FieldError>
          </div>
          <button
            type="submit"
            className={`btn-danger ${styles.add}`}
            disabled={busy || waiting}
            aria-describedby={waiting ? delay.descriptionId : undefined}
          >
            <ReviewDelayLabel remaining={waiting ? delay.remaining : 0}>
              {t("admin.adjustments.form.add")}
            </ReviewDelayLabel>
          </button>
        </form>
      </fieldset>
      {errorMessage && (
        <p role="alert" className="text-red-700">
          {errorMessage}
        </p>
      )}
    </>
  );
}
