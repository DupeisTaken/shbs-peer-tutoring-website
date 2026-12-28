"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { StatusToast } from "./ui/top-toast";
import { TranslationReviewError } from "./translation-review-error";
import { ApprovalQueue } from "./management-actions/approval-queue";
import type {
  ActionFailureHandler,
  ApprovalActionFailure,
  ClearActionFailureHandler,
} from "./management-actions/types";

function LinkedQueue({
  reviewer,
  onActionFailure,
  onClearActionFailure,
}: {
  reviewer: boolean;
  onActionFailure: ActionFailureHandler;
  onClearActionFailure: ClearActionFailureHandler;
}) {
  const router = useRouter();
  const params = useSearchParams();
  // A banner or detail link starts a fresh list view rather than retaining hidden filters.
  return (
    <ApprovalQueue
      key={params.toString()}
      reviewer={reviewer}
      requestId={params.get("request") ?? undefined}
      allStatuses={params.get("status") === "all"}
      searchParams={params}
      onReplaceUrl={(url) => router.replace(url, { scroll: false })}
      onActionFailure={onActionFailure}
      onClearActionFailure={onClearActionFailure}
    />
  );
}

export function ManagementActions({
  reviewer,
  embedded = false,
}: {
  reviewer: boolean;
  embedded?: boolean;
}) {
  const t = useTranslations("approvals");
  const failureSeqRef = useRef(0);
  const mountedRef = useRef(false);
  const [actionFailures, setActionFailures] = useState<
    ApprovalActionFailure[]
  >([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reportActionFailure = useCallback(
    (requestId: string, action: "decide" | "cancel", message: string) => {
      const seq = ++failureSeqRef.current;
      const errorKey = `approval-${action}:${requestId}:${seq}`;
      if (!mountedRef.current) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("admin-save-result", {
              detail: { kind: "error", message, errorKey },
            }),
          );
        }
        return;
      }
      setActionFailures((current) => [
        ...current.filter((item) => item.requestId !== requestId),
        { id: seq, requestId, action, errorKey, message },
      ]);
    },
    [],
  );

  const clearActionFailure = useCallback((requestId: string) => {
    setActionFailures((current) => {
      const next = current.filter((item) => item.requestId !== requestId);
      return next.length === current.length ? current : next;
    });
  }, []);

  const dismissActionFailure = useCallback((id: number) => {
    setActionFailures((current) => current.filter((item) => item.id !== id));
  }, []);

  const failureToasts = actionFailures.map((failure) => (
    <StatusToast
      key={failure.errorKey}
      tone="error"
      announcement="alert"
      errorKey={failure.errorKey}
      onDismiss={() => dismissActionFailure(failure.id)}
    >
      <TranslationReviewError message={failure.message} />
    </StatusToast>
  ));

  if (embedded) {
    return (
      <>
        {failureToasts}
        <ApprovalQueue
          reviewer={reviewer}
          allStatuses={!reviewer}
          embedded
          onActionFailure={reportActionFailure}
          onClearActionFailure={clearActionFailure}
        />
      </>
    );
  }
  return (
    <>
      {failureToasts}
      <Suspense
        fallback={
          <p role="status" className="muted">
            {t("loading")}
          </p>
        }
      >
        <LinkedQueue
          reviewer={reviewer}
          onActionFailure={reportActionFailure}
          onClearActionFailure={clearActionFailure}
        />
      </Suspense>
    </>
  );
}
