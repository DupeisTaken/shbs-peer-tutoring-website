"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import * as nextIntl from "next-intl";
import { useTranslations } from "next-intl";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { FieldRequirement } from "../field-requirement";
import { Button } from "./button";
import { FieldError } from "./form-validation";
import { Modal } from "./modal";
import { InlineNotice } from "./patterns";
import { QueuedApprovalNotice } from "../queued-approval-notice";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "../use-review-delay";

const useSafeLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

export type ReviewedAction = {
  key: string;
  title: string;
  description: string;
  confirmLabel: string;
  /** Non-destructive reviews may use the primary accent; destructive stays default. */
  confirmVariant?: "primary" | "danger";
  /** Optional dialog surface tone; destructive reviews default to the amber warning wrap. */
  tone?: "default" | "warning";
  /** Optional local reading pause; does not replace a server confirmation ticket. */
  confirmDelayMs?: number;
  /** Optional feature-owned summary of a completed write, separate from read recovery. */
  renderResult?: (result: unknown) => ReactNode;
  /** A successful request may queue work without applying the eventual change. */
  successMessage?: string;
  details?: ReactNode;
  /** Optional justification prompt captured before committing a last-resort intervention. */
  reason?: {
    label: string;
    placeholder?: string;
    required?: boolean;
    minLength?: number;
    maxLength?: number;
  };
  /** Current feature recovery when the opener and remaining parent are unavailable. */
  returnFocusFallback?: () => HTMLElement | null;
  /** The feature supplies an authorized mutation with its original payload. */
  commit: (reason?: string) => Promise<unknown>;
  /** Read-only recovery; never put another mutation in this callback. */
  refresh: () => Promise<unknown>;
  /** Only the feature may recognize an existing proposal instead of an error. */
  approvalId?: (error: unknown) => string | undefined;
  /** Features retain translated guidance for their own stable server error codes. */
  renderError?: (message: string) => ReactNode;
  /** Reversible membership changes may become meaningful again after a fresh read. */
  repeatAfterRefresh?: boolean;
  /** Optional cleanup invoked once when the review closes, revokes, or unmounts without acceptance. */
  onCancel?: () => void;
  /** Set false for one-shot server confirmation tickets that cannot be replayed
   * after a failed commit, or pass a predicate that decides per failure. */
  allowRetry?: boolean | ((error: unknown) => boolean);
};

/** Compose the existing modal around a named consequence. Features retain all
 * authorization, tickets and mutation payloads; stronger domain reviews stay separate. */
export function useActionReview(options?: { suppressErrorAlert?: boolean }) {
  const suppressErrorAlert = options?.suppressErrorAlert ?? false;
  const [action, setAction] = useState<ReviewedAction | null>(null);
  const [blockedKeys, setBlockedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [generation, setGeneration] = useState(0);
  const generationNow = useRef(0);
  const pendingGenerations = useRef(new Set<number>());
  const blockedNow = useRef<ReadonlySet<string>>(new Set());
  const needsRefreshNow = useRef(false);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [closedRefreshAlert, setClosedRefreshAlert] = useState(false);
  const open = useCallback((next: ReviewedAction) => {
    if (
      !pendingGenerations.current.size &&
      !needsRefreshNow.current &&
      !blockedNow.current.has(next.key)
    ) {
      // A recovered reversible action can reuse its domain key. Each deliberate
      // opening needs a fresh dialog lifetime, including after inline recovery.
      generationNow.current += 1;
      setGeneration(generationNow.current);
      setAction(next);
      setModalOpen(true);
      setClosedRefreshAlert(false);
    }
  }, []);
  /** Explicit authoritative revocation conceals evidence, not an admitted server
   * write. Old generations may finish and block their accepted key, but cannot
   * restore evidence or change the state of a subsequently authorized review. */
  const revoke = useCallback(() => {
    generationNow.current += 1;
    setGeneration(generationNow.current);
    setAction(null);
    needsRefreshNow.current = false;
    setNeedsRefresh(false);
    setModalOpen(false);
    setClosedRefreshAlert(false);
  }, []);
  const activeModalOpen = Boolean(action) && modalOpen;
  const activeClosedRefreshAlert = Boolean(action) && closedRefreshAlert;
  const alertActive =
    activeModalOpen || (activeClosedRefreshAlert && !suppressErrorAlert);
  const blocked = useCallback(
    (key: string) => busy || needsRefresh || blockedKeys.has(key),
    [busy, needsRefresh, blockedKeys],
  );
  return {
    open,
    revoke,
    busy,
    /** True while the review modal is open or its closed inline notice still owns an error alert. */
    alertActive,
    blocked,
    dialog: action ? (
      <ActionReview
        key={`${generation}:${action.key}`}
        action={action}
        suppressErrorAlert={suppressErrorAlert}
        onClose={() => {
          if (generationNow.current === generation) {
            setAction(null);
            setModalOpen(false);
            setClosedRefreshAlert(false);
          }
        }}
        onBusy={(pending) => {
          if (pending) pendingGenerations.current.add(generation);
          else pendingGenerations.current.delete(generation);
          setBusy(pendingGenerations.current.size > 0);
        }}
        onSurfaceStateChange={(next) => {
          if (generationNow.current === generation) {
            setModalOpen(next.modalOpen);
            setClosedRefreshAlert(next.closedRefreshAlert);
          }
        }}
        onRecovery={(failed) => {
          if (generationNow.current !== generation) return;
          needsRefreshNow.current = failed;
          setNeedsRefresh(failed);
          if (!failed && action.repeatAfterRefresh) {
            const next = new Set(blockedNow.current);
            next.delete(action.key);
            blockedNow.current = next;
            setBlockedKeys(next);
          }
        }}
        onAccepted={() => {
          const next = new Set(blockedNow.current).add(action.key);
          blockedNow.current = next;
          setBlockedKeys(next);
        }}
      />
    ) : null,
  };
}

function ActionReview({
  action,
  suppressErrorAlert = false,
  onClose,
  onBusy,
  onAccepted,
  onRecovery,
  onSurfaceStateChange,
}: {
  action: ReviewedAction;
  suppressErrorAlert?: boolean;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onAccepted: () => void;
  onRecovery: (failed: boolean) => void;
  onSurfaceStateChange?: (state: {
    modalOpen: boolean;
    closedRefreshAlert: boolean;
  }) => void;
}) {
  const t = useTranslations("actionReview");
  const validationText = useTranslations("formValidation");
  const locale = useSafeLocale();
  const reasonId = useId();
  const reasonHintId = `${reasonId}-hint`;
  const reasonErrorId = `${reasonId}-error`;
  const delay = useReviewDelay(action.confirmDelayMs);
  const [reasonValue, setReasonValue] = useState("");
  const [reasonTouched, setReasonTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [writeResult, setWriteResult] = useState<unknown>();
  const [approvalId, setApprovalId] = useState<string>();
  const [error, setError] = useState<string>();
  const [retryBlocked, setRetryBlocked] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [closed, setClosed] = useState(false);
  const admitted = useRef(false);
  const retryBlockedNow = useRef(false);
  const acceptedNow = useRef(false);
  const cancelledNow = useRef(false);
  const pendingNow = useRef(false);
  const refreshInFlight = useRef(false);
  const unmounted = useRef(false);
  const onCancelRef = useRef(action.onCancel);
  useLayoutEffect(() => {
    onCancelRef.current = action.onCancel;
  }, [action.onCancel]);
  const notifyCancelOnce = useCallback(() => {
    if (acceptedNow.current || cancelledNow.current) return;
    cancelledNow.current = true;
    onCancelRef.current?.();
  }, []);
  // Track open-modal and closed-modal refresh-failure state separately so outer
  // hosts can suppress the closed inline alert without dropping an open modal.
  const modalOpen = !closed;
  const closedRefreshAlert = closed && accepted && !approvalId && refreshFailed;
  const onSurfaceStateChangeRef = useRef(onSurfaceStateChange);
  useLayoutEffect(() => {
    onSurfaceStateChangeRef.current = onSurfaceStateChange;
  }, [onSurfaceStateChange]);
  useLayoutEffect(() => {
    onSurfaceStateChangeRef.current?.({ modalOpen, closedRefreshAlert });
  }, [modalOpen, closedRefreshAlert]);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      if (!admitted.current && !acceptedNow.current) notifyCancelOnce();
      onSurfaceStateChangeRef.current?.({
        modalOpen: false,
        closedRefreshAlert: false,
      });
    };
  }, [notifyCancelOnce]);
  const pending = (value: boolean) => {
    pendingNow.current = value;
    if (!unmounted.current) setBusy(value);
    onBusy(value);
  };
  const refresh = async () => {
    if (refreshInFlight.current || unmounted.current) return;
    refreshInFlight.current = true;
    pending(true);
    if (!unmounted.current) setRefreshFailed(false);
    try {
      await action.refresh();
      onRecovery(false);
    } catch {
      if (!unmounted.current) setRefreshFailed(true);
      onRecovery(true);
    } finally {
      refreshInFlight.current = false;
      pending(false);
    }
  };
  const trimmedReason = reasonValue.trim();
  const reasonRequired = action.reason?.required === true;
  const reasonMinLength = action.reason?.minLength ?? (reasonRequired ? 1 : 0);
  const reasonInvalid =
    action.reason !== undefined &&
    ((reasonRequired && trimmedReason.length < Math.max(1, reasonMinLength)) ||
      (trimmedReason.length > 0 &&
        reasonMinLength > 0 &&
        trimmedReason.length < reasonMinLength));
  const showReasonHint = action.reason !== undefined && reasonMinLength > 1;
  const showReasonError =
    reasonInvalid && (reasonTouched || trimmedReason.length > 0);
  const reasonErrorText = showReasonError
    ? trimmedReason.length === 0
      ? validationText("enterReason")
      : validationText("minCharacters", { min: reasonMinLength })
    : null;
  const commit = async () => {
    // React disabled state arrives on the next render. This guard also excludes
    // two submissions in the same event turn and all replays after acceptance.
    if (
      admitted.current ||
      retryBlockedNow.current ||
      !delay.ready() ||
      reasonInvalid ||
      retryBlocked
    )
      return;
    admitted.current = true;
    pending(true);
    setError(undefined);
    retryBlockedNow.current = false;
    setRetryBlocked(false);
    try {
      const result = await action.commit(
        action.reason
          ? trimmedReason.length > 0
            ? trimmedReason
            : undefined
          : undefined,
      );
      if (!unmounted.current) setWriteResult(result);
    } catch (failure) {
      const queued = action.approvalId?.(failure);
      if (queued) {
        acceptedNow.current = true;
        if (!unmounted.current) {
          setAccepted(true);
          setApprovalId(queued);
        }
        onAccepted();
      } else {
        let canRetry = action.allowRetry !== false;
        if (typeof action.allowRetry === "function") {
          try {
            canRetry = action.allowRetry(failure);
          } catch {
            canRetry = false;
          }
        }
        retryBlockedNow.current = !canRetry;
        if (!unmounted.current) {
          setError(
            failure instanceof Error && failure.message
              ? failure.message
              : t("failed"),
          );
          setRetryBlocked(!canRetry);
        }
        admitted.current = false;
      }
      pending(false);
      return;
    }
    acceptedNow.current = true;
    if (!unmounted.current) setAccepted(true);
    onAccepted();
    if (unmounted.current) {
      pending(false);
      return;
    }
    await refresh();
  };
  const result = accepted ? (
    approvalId ? (
      <QueuedApprovalNotice approvalId={approvalId}>
        <p>{t("queued")}</p>
      </QueuedApprovalNotice>
    ) : (
      <InlineNotice
        tone={refreshFailed ? "warning" : "success"}
        announcement={
          refreshFailed
            ? closed && suppressErrorAlert
              ? undefined
              : "alert"
            : "status"
        }
        action={
          refreshFailed ? (
            <Button disabled={busy} onClick={() => void refresh()}>
              {t("retry")}
            </Button>
          ) : closed ? (
            <Button size="compact" onClick={onClose}>
              {t("close")}
            </Button>
          ) : undefined
        }
      >
        <p>
          {refreshFailed
            ? t("refreshFailed")
            : (action.successMessage ?? t("applied"))}
        </p>
        {action.renderResult?.(writeResult)}
      </InlineNotice>
    )
  ) : null;
  // Closing a failed synchronization must leave its read-only recovery reachable.
  // The accepted key remains blocked for the lifetime of this page instance.
  const close = () => {
    if (pendingNow.current) return;
    if (accepted && refreshFailed) setClosed(true);
    else {
      if (!acceptedNow.current) notifyCancelOnce();
      onClose();
    }
  };
  if (closed) return result;
  const tone =
    action.tone ??
    ((action.confirmVariant ?? "danger") === "danger" ? "warning" : "default");
  return (
    <Modal
      title={action.title}
      description={action.description}
      busy={busy}
      tone={tone}
      returnFocusFallback={action.returnFocusFallback}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          {!accepted && !retryBlocked && (action.confirmDelayMs ?? 0) > 0 && (
            <ReviewCountdown
              id={delay.descriptionId}
              remaining={delay.remaining}
            />
          )}
          <Button data-dialog-autofocus onClick={close}>
            {t(accepted ? "close" : "cancel")}
          </Button>
          {!accepted && !retryBlocked && (
            <Button
              variant={action.confirmVariant ?? "danger"}
              disabled={delay.remaining > 0 || reasonInvalid}
              aria-describedby={
                delay.remaining > 0 ? delay.descriptionId : undefined
              }
              onClick={() => void commit()}
            >
              <ReviewDelayLabel remaining={delay.remaining}>
                {action.confirmLabel}
              </ReviewDelayLabel>
            </Button>
          )}
        </>
      }
    >
      {action.details}
      {!accepted && action.reason && (
        <div className="space-y-1">
          <label htmlFor={reasonId} className="label">
            {action.reason.label}
            {action.reason.required ? (
              <FieldRequirement state="required" />
            ) : (
              <FieldRequirement state="optional" />
            )}
          </label>
          <textarea
            id={reasonId}
            className="input min-h-24"
            rows={3}
            required={action.reason.required}
            minLength={action.reason.minLength}
            maxLength={action.reason.maxLength ?? 1000}
            placeholder={action.reason.placeholder}
            aria-invalid={showReasonError ? true : undefined}
            aria-describedby={
              [
                showReasonHint && !showReasonError ? reasonHintId : null,
                showReasonError ? reasonErrorId : null,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
            value={reasonValue}
            disabled={busy || retryBlocked}
            onBlur={() => setReasonTouched(true)}
            onChange={(event) => setReasonValue(event.target.value)}
          />
          {showReasonHint && !showReasonError && (
            <p id={reasonHintId} className="muted text-xs">
              {validationText("minCharacters", { min: reasonMinLength })}
            </p>
          )}
          <FieldError id={reasonErrorId}>{reasonErrorText}</FieldError>
        </div>
      )}
      {error && (
        <InlineNotice tone="error" announcement="alert">
          {action.renderError
            ? action.renderError(error)
            : localizeAccountErrorOrFallback(error, locale, t("failed"))}
        </InlineNotice>
      )}
      {result}
    </Modal>
  );
}
