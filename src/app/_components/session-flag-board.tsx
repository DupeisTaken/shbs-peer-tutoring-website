"use client";
import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useFormatter, useTranslations } from "next-intl";
import Link from "next/link";
import { api, type RouterOutputs } from "~/trpc/react";
import { minToHm } from "~/lib/time";
import {
  SESSION_FLAG_FILTERS,
  type SessionFlagFilter,
} from "~/lib/session-flag-state";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { useReadOnly } from "./read-only";
import { Button, ChoiceButton } from "./ui/button";
import { Modal } from "./ui/modal";
import { FilterToolbar, InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { TableDetails } from "./ui/summary-table";
import { FieldRequirement } from "./field-requirement";
import { FieldError } from "./ui/form-validation";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { participantNameLabel } from "./participant-name";
import { useSafeLocale } from "./use-safe-locale";

type Flag = RouterOutputs["admin"]["sessionFlags"][number];
type Decision = "DISMISS" | "WARN" | "PENALIZE" | "ESCALATE";
const actions: {
  action: Decision;
  key: "dismiss" | "warn" | "penalize" | "escalate";
}[] = [
  { action: "DISMISS", key: "dismiss" },
  { action: "WARN", key: "warn" },
  { action: "PENALIZE", key: "penalize" },
  { action: "ESCALATE", key: "escalate" },
];

function formatFlagSummary(
  flag: Pick<Flag, "expected" | "observed" | "decisionNote">,
  t: ReturnType<typeof useTranslations<"admin.sessionFlags">>,
) {
  if (flag.expected < 0 || flag.observed < 0) {
    const trimmed = flag.decisionNote?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : t("submissionWarningFallback");
  }
  return t("discrepancy", {
    observed: flag.observed,
    expected: flag.expected,
  });
}

/** Filters change reads only. Drafts and accepted locks live above filtered rows;
 * hiding a record cannot discard its decision or replay an accepted operation. */
export function SessionFlagBoard() {
  const format = useFormatter();
  const t = useTranslations("admin.sessionFlags");
  const common = useTranslations("common");
  const names = useTranslations("participantNames");
  // Resolved decision context stays recorded; only the live pending identity needs a label fallback.
  const tutorLabel = (flag: Flag) =>
    flag.state === "PENDING"
      ? participantNameLabel(flag.tutor, undefined, names("unnamed"))
      : flag.tutor;
  const ui = useTranslations("uiPatterns");
  const locale = useSafeLocale();
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [accessDenied, setAccessDenied] = useState(false);
  const [filter, setFilter] = useSessionViewState<SessionFlagFilter>({
    id: "session-flags.filter.v1",
    initialState: "PENDING",
    parse: viewEnum(SESSION_FLAG_FILTERS),
    enabled: !accessDenied,
  });
  const flags = api.admin.sessionFlags.useQuery(
    { state: filter },
    { enabled: !accessDenied },
  );
  const [note, setNote] = useState<Record<string, string>>({});
  const [hours, setHours] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<{
    flag: Flag;
    action: Decision;
  } | null>(null);
  const [accepted, setAccepted] = useState<Record<string, string | true>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const admission = useRef(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.admin.sessionFlags),
        ...(utils.admin.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
        ...(utils.admin.adjustments
          ? [() => invalidateAndReport(utils.admin.adjustments)]
          : []),
        ...(utils.admin.periodSummary
          ? [() => invalidateAndReport(utils.admin.periodSummary)]
          : []),
        ...(utils.admin.sessions
          ? [() => invalidateAndReport(utils.admin.sessions)]
          : []),
        ...(utils.tutor?.myMonthlyTotal
          ? [() => invalidateAndReport(utils.tutor.myMonthlyTotal)]
          : []),
        ...(utils.schoolHours
          ? [() => invalidateAndReport(utils.schoolHours)]
          : []),
        ...(utils.monthlyHours
          ? [() => invalidateAndReport(utils.monthlyHours)]
          : []),
      ]);
      setRefreshFailed(false);
      setEditing(null);
    } catch {
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
      admission.current = false;
    }
  };
  const decide = api.admin.decideSessionFlag.useMutation({
    onSuccess: async (_result, input) => {
      setAccepted((current) => ({ ...current, [input.flagId]: true }));
      await refresh();
    },
    onError: (error, input) => {
      admission.current = false;
      const approvalId = error.data?.approvalId;
      if (approvalId)
        setAccepted((current) => ({ ...current, [input.flagId]: approvalId }));
    },
  });
  const pending = decide.isPending || refreshing;
  const denied = useSessionAccessDenied({
    ...flags,
    denialKey: "session-flags",
    queryKey: trpcQueryKey(api.admin.sessionFlags, ["admin", "sessionFlags"], {
      state: filter,
    }),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    // The filter reset can replace the failed query before commit. Evict from
    // the latched outcome so an older cached default cannot skip revocation.
    if (denied) {
      queryClient.removeQueries({
        queryKey: trpcProcedureKey(api.admin.sessionFlags, [
          "admin",
          "sessionFlags",
        ]),
        exact: false,
      });
    }
  }, [denied, queryClient]);
  useSessionPageScroll({
    id: "session-flags",
    scope: filter,
    ready: !!flags.data,
    enabled: !denied,
  });
  const list = denied ? [] : (flags.data ?? []);
  const submit = () => {
    if (
      editing?.flag.state !== "PENDING" ||
      accepted[editing.flag.id] ||
      readOnly ||
      pending ||
      flags.error ||
      admission.current
    )
      return;
    const { flag, action } = editing;
    const parsed = Number(hours[flag.id] ?? "0.5");
    // Preserve the existing default for empty, zero and nonnumeric penalty input.
    const penalty = Number.isFinite(parsed) && parsed > 0 ? parsed : 0.5;
    const noteText = (note[flag.id] ?? "").trim();
    if ((action === "PENALIZE" || action === "ESCALATE") && !noteText) return;
    admission.current = true;
    decide.mutate({
      flagId: flag.id,
      action,
      note: noteText ? noteText : undefined,
      penaltyHours: action === "PENALIZE" ? penalty : undefined,
    });
  };
  const actionKey = editing
    ? actions.find((entry) => entry.action === editing.action)!.key
    : "dismiss";
  const editId = editing?.flag.id ?? "";
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("title")}</h1>
        <p className="muted mt-1">{t("help")}</p>
      </div>
      <FilterToolbar label={t("filterLabel")}>
        <div className="flex flex-wrap gap-2">
          {SESSION_FLAG_FILTERS.map((value) => (
            <ChoiceButton
              key={value}
              selected={filter === value}
              disabled={denied}
              onClick={() => setFilter(value)}
            >
              {t(`states.${value}`)}
            </ChoiceButton>
          ))}
        </div>
      </FilterToolbar>
      {/* Denial can evict the failed query; its missing data is not a new load. */}
      {denied ? (
        <StatePanel
          kind="denied"
          title={localizeClientError(flags.error, locale, ui("loadFailed"))}
          action={
            <Button
              size="compact"
              disabled={pending}
              onClick={() => void flags.refetch()}
            >
              {ui("retry")}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={flags.data !== undefined}
          loading={flags.data === undefined && !flags.error}
          error={!!flags.error}
          retrying={pending || flags.isFetching}
          loadingTitle={common("loading")}
          errorTitle={localizeClientError(flags.error, locale, ui("loadFailed"))}
          retryLabel={ui("retry")}
          onRetry={() => void flags.refetch()}
        />
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={pending} onClick={() => void refresh()}>
              {ui("retry")}
            </Button>
          }
        >
          {t("refreshFailed")}
        </InlineNotice>
      )}
      <div className="space-y-3">
        {list.map((flag) => (
          <section key={flag.id} className="card space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  <span>
                    {tutorLabel(flag)} · {flag.subject}
                  </span>
                  <span
                    className={
                      flag.state === "PENDING" ? "badge-red" : "badge-slate"
                    }
                  >
                    {t(`states.${flag.state}`)}
                  </span>
                </p>
                <p className="muted mt-1 text-xs">
                  {t("context", {
                    room: flag.room ?? "—",
                    date: format.dateTime(new Date(flag.date), {
                      dateStyle: "medium",
                      timeZone: "UTC",
                    }),
                    start: minToHm(flag.startMin),
                    end: minToHm(flag.endMin),
                  })}
                </p>
                <p className="mt-1 text-sm">{formatFlagSummary(flag, t)}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <TableDetails
                  longReader
                  title={`${tutorLabel(flag)} · ${flag.subject}`}
                >
                  {(() => {
                    const isSubmissionWarning =
                      flag.expected < 0 || flag.observed < 0;
                    const hasDecisionNote = Boolean(flag.decisionNote?.trim());
                    return (
                      <>
                        <p
                          className={
                            isSubmissionWarning && hasDecisionNote
                              ? "whitespace-pre-wrap"
                              : undefined
                          }
                        >
                          {formatFlagSummary(flag, t)}
                        </p>
                        <p>{t(`states.${flag.state}`)}</p>
                        {!isSubmissionWarning && hasDecisionNote && (
                          <p className="whitespace-pre-wrap">
                            {flag.decisionNote}
                          </p>
                        )}
                      </>
                    );
                  })()}
                  {flag.resolvedAt && (
                    <p>
                      {t("resolved", {
                        name: flag.resolvedByName ?? "—",
                        date: format.dateTime(new Date(flag.resolvedAt), {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }),
                      })}
                    </p>
                  )}
                </TableDetails>
                {!readOnly &&
                  flag.state === "PENDING" &&
                  actions.map(({ action, key }) => (
                    <Button
                      key={action}
                      size="compact"
                      variant={action === "DISMISS" ? "secondary" : "danger"}
                      disabled={pending || !!flags.error || !!accepted[flag.id]}
                      aria-haspopup="dialog"
                      onClick={() => {
                        decide.reset();
                        setEditing({ flag, action });
                      }}
                    >
                      {t(key)}
                    </Button>
                  ))}
              </div>
            </div>
          </section>
        ))}
      </div>
      {flags.data && !flags.error && !denied && list.length === 0 && (
        <p className="muted">{t("empty")}</p>
      )}
      {!readOnly && !denied && editing && (
        <SessionFlagDecisionModal
          key={`${editing.flag.id}:${editing.action}`}
          flag={editing.flag}
          action={editing.action}
          actionKey={actionKey}
          tutorName={tutorLabel(editing.flag)}
          pending={pending}
          hasQueryError={!!flags.error}
          isAccepted={!!accepted[editing.flag.id]}
          noteValue={note[editId] ?? ""}
          onNoteChange={(value) =>
            setNote((current) => ({
              ...current,
              [editId]: value,
            }))
          }
          hoursValue={hours[editId] ?? "0.5"}
          onHoursChange={(value) =>
            setHours((current) => ({
              ...current,
              [editId]: value,
            }))
          }
          decideError={decide.error}
          refreshFailed={refreshFailed}
          onClose={() => {
            if (!pending) setEditing(null);
          }}
          onSubmit={submit}
          onRetryRefresh={() => void refresh()}
        />
      )}
    </div>
  );
}

type DecideFlagError = ReturnType<
  typeof api.admin.decideSessionFlag.useMutation
>["error"];

function SessionFlagDecisionModal({
  flag,
  action,
  actionKey,
  tutorName,
  pending,
  hasQueryError,
  isAccepted,
  noteValue,
  onNoteChange,
  hoursValue,
  onHoursChange,
  decideError,
  refreshFailed,
  onClose,
  onSubmit,
  onRetryRefresh,
}: {
  flag: Flag;
  action: Decision;
  actionKey: "dismiss" | "warn" | "penalize" | "escalate";
  tutorName: string;
  pending: boolean;
  hasQueryError: boolean;
  isAccepted: boolean;
  noteValue: string;
  onNoteChange: (value: string) => void;
  hoursValue: string;
  onHoursChange: (value: string) => void;
  decideError: DecideFlagError;
  refreshFailed: boolean;
  onClose: () => void;
  onSubmit: () => void;
  onRetryRefresh: () => void;
}) {
  const t = useTranslations("admin.sessionFlags");
  const common = useTranslations("common");
  const ui = useTranslations("uiPatterns");
  const interventions = useTranslations("admin.interventions");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const noteId = useId();
  const noteHintId = `${noteId}-hint`;
  const noteErrorId = `${noteId}-error`;
  const [noteTouched, setNoteTouched] = useState(false);
  const highConsequence = action === "PENALIZE" || action === "ESCALATE";
  const delay = useReviewDelay(
    highConsequence ? INTERVENTION_REVIEW_DELAY_MS : 0,
  );
  const noteMissing = highConsequence && noteValue.trim().length === 0;
  const showNoteError = noteMissing && noteTouched;
  return (
    <Modal
      title={`${t(actionKey)} · ${tutorName}`}
      description={interventions("confirmSessionFlagConsequence")}
      tone={action === "DISMISS" ? "default" : "warning"}
      busy={pending}
      onClose={onClose}
      footer={
        <>
          {!isAccepted && highConsequence && (
            <ReviewCountdown
              id={delay.descriptionId}
              remaining={delay.remaining}
            />
          )}
          <Button onClick={onClose} disabled={pending}>
            {common("close")}
          </Button>
          {!isAccepted && (
            <Button
              variant={action === "DISMISS" ? "secondary" : "danger"}
              disabled={
                pending || hasQueryError || noteMissing || delay.remaining > 0
              }
              aria-describedby={
                delay.remaining > 0 ? delay.descriptionId : undefined
              }
              onClick={() => {
                if (!noteMissing && delay.ready()) onSubmit();
              }}
            >
              <ReviewDelayLabel remaining={delay.remaining}>
                {t(actionKey)}
              </ReviewDelayLabel>
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        <p>
          {flag.subject} · {formatFlagSummary(flag, t)}
        </p>
        <fieldset
          disabled={pending || hasQueryError || isAccepted}
          className="space-y-3"
        >
          <div className="space-y-1">
            <div className="label flex items-baseline gap-1">
              <label htmlFor={noteId}>{t("notePlaceholder")}</label>
              <FieldRequirement
                state={highConsequence ? "required" : "optional"}
              />
            </div>
            <textarea
              id={noteId}
              className="input min-h-24 w-full"
              required={highConsequence}
              maxLength={500}
              aria-invalid={showNoteError ? true : undefined}
              aria-describedby={
                highConsequence
                  ? showNoteError
                    ? noteErrorId
                    : noteHintId
                  : undefined
              }
              value={noteValue}
              onBlur={() => setNoteTouched(true)}
              onChange={(event) => onNoteChange(event.target.value)}
            />
            {highConsequence && !showNoteError && (
              <p id={noteHintId} className="muted text-xs">
                {validationText("enterReason")}
              </p>
            )}
            <FieldError id={noteErrorId}>
              {showNoteError ? validationText("enterReason") : null}
            </FieldError>
          </div>
          {action === "PENALIZE" && (
            <label className="block">
              <span className="label">{t("penaltyHours")}</span>
              <input
                type="number"
                inputMode="decimal"
                step="0.25"
                min="0"
                max="24"
                className="input"
                value={hoursValue}
                onChange={(event) => onHoursChange(event.target.value)}
              />
            </label>
          )}
        </fieldset>
        {decideError &&
          (decideError.data?.approvalId ? (
            <InlineNotice tone="warning" announcement="status">
              <Link
                className="link"
                href={`/admin/approvals?request=${encodeURIComponent(decideError.data.approvalId)}`}
              >
                {t("queued")}
              </Link>
            </InlineNotice>
          ) : (
            <p role="alert" className="text-red-700">
              {localizeClientError(
                decideError,
                locale,
                formatClientError(decideError, (key) =>
                  errorRecovery(key.replace(/^errorRecovery\./, "")),
                ),
              )}
            </p>
          ))}
        {refreshFailed && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button disabled={pending} onClick={onRetryRefresh}>
                {ui("retry")}
              </Button>
            }
          >
            {t("refreshFailed")}
          </InlineNotice>
        )}
      </div>
    </Modal>
  );
}
