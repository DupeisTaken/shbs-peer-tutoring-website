"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import type {
  CheckpointAdapterId,
  CheckpointPlan,
} from "~/server/recovery/checkpoint-contract";
import { Button } from "./ui/button";
import { QueryFeedback } from "./ui/query-feedback";
import { useSessionAccessDenied } from "./session-view-state";
import {
  CheckpointCaptureForm,
  CheckpointLookupForm,
  SavedCheckpointsSection,
} from "./checkpoint-recovery/checkpoint-capture-form";
import {
  createInitialRecoveryLedger,
  isUncertainRecoveryErrorCode,
  latchConfirmedReceiptInLedger,
  newReviewMemory,
  recordInspectedPlanInLedger,
  recordMutationDenialInLedger,
  recordReadDenialInLedger,
  recoveryApprovalId,
  recoveryErrorCode,
  recoveryLedgerKey,
  type CheckpointReviewMemory,
  type RecoveryLedger,
  type RestoreIntent,
  type Role,
} from "./checkpoint-recovery/checkpoint-ledger";
import {
  CheckpointReceiptPanel,
  RecoveryDeliveryConsequences,
  RecoveryOwnerFollowUp,
} from "./checkpoint-recovery/checkpoint-receipt-panel";
import { CheckpointReview } from "./checkpoint-recovery/checkpoint-review";

export { RecoveryDeliveryConsequences, RecoveryOwnerFollowUp };

export function CheckpointRecovery({
  role,
  initialCheckpoint = "",
  initialReceipt = "",
}: {
  role: Role;
  initialCheckpoint?: string;
  initialReceipt?: string;
}) {
  const t = useTranslations("checkpointRecovery");
  const formId = useId();
  const queryClient = useQueryClient();
  const utils = api.useUtils();
  const ledger = useQuery<RecoveryLedger>({
    queryKey: recoveryLedgerKey,
    queryFn: skipToken,
    initialData: createInitialRecoveryLedger,
    staleTime: Infinity,
    gcTime: Infinity,
  }).data;
  // skipToken deliberately has no fetch fallback. If the identity cache cannot
  // provide its initialized ledger, fail closed rather than inventing a scope.
  if (!ledger) throw new Error("Recovery intent cache is unavailable.");
  const updateLedger = (
    update: (current: RecoveryLedger) => RecoveryLedger,
  ) => {
    const result = queryClient.setQueryData<RecoveryLedger>(
      recoveryLedgerKey,
      (current) =>
        current?.generation === ledger.generation ? update(current) : current,
    );
    return result?.generation === ledger.generation ? result : undefined;
  };
  const updateMemory = (
    id: string,
    plan: CheckpointPlan,
    update: (current: CheckpointReviewMemory) => CheckpointReviewMemory,
  ) => {
    const result = updateLedger((current) => ({
      ...current,
      checkpoints: {
        ...current.checkpoints,
        [id]: update(current.checkpoints[id] ?? newReviewMemory(plan)),
      },
    }));
    return result?.checkpoints[id];
  };
  const invalidateOutcome = (id: string, resultReceiptId?: string) => {
    if (
      queryClient.getQueryData<RecoveryLedger>(recoveryLedgerKey)
        ?.generation !== ledger.generation
    )
      return;
    void (async () => {
      await Promise.all([
        utils.recovery.checkpoints.invalidate(),
        utils.recovery.inspectCheckpoint.invalidate({ checkpointId: id }),
        ...(resultReceiptId
          ? [utils.recovery.receipt.invalidate({ id: resultReceiptId })]
          : []),
      ]);
    })().catch(() => {
      // A failed read cannot erase a committed receipt or release a queued intent.
    });
  };
  const [adapter, setAdapter] =
    useState<CheckpointAdapterId>("PARTICIPANT_TUTOR");
  const [sourceId, setSourceId] = useState("");
  const [captureAccepted, setCaptureAccepted] = useState(false);
  const [captureToast, setCaptureToast] = useState(false);
  const [captureFailed, setCaptureFailed] = useState(false);
  const captureLock = useRef(false);
  const [checkpointId, setCheckpointId] = useState(initialCheckpoint);
  const [lookup, setLookup] = useState(initialCheckpoint);
  const [cursors, setCursors] = useState<string[]>([]);
  const [checkingAccess, setCheckingAccess] = useState(false);
  const accessCheck = useRef(false);
  const list = api.recovery.checkpoints.useQuery(
    { cursor: cursors.at(-1) },
    { retry: false },
  );
  const inspect = api.recovery.inspectCheckpoint.useQuery(
    { checkpointId },
    { enabled: !!checkpointId, retry: false },
  );
  const selectedPlan =
    inspect.data?.checkpointId === checkpointId ? inspect.data : undefined;
  useEffect(() => {
    if (!selectedPlan || inspect.isError) return;
    queryClient.setQueryData<RecoveryLedger>(recoveryLedgerKey, (current) =>
      recordInspectedPlanInLedger(current, ledger.generation, selectedPlan),
    );
  }, [
    selectedPlan,
    inspect.isError,
    queryClient,
    ledger.generation,
    ledger.denied,
  ]);
  const receiptId =
    ledger.checkpoints[checkpointId]?.receiptId ??
    selectedPlan?.receiptId ??
    (checkpointId === initialCheckpoint ? initialReceipt : "");
  const receipt = api.recovery.receipt.useQuery(
    { id: receiptId },
    { enabled: !!receiptId, retry: false },
  );
  const confirmedReceiptId =
    receiptId &&
    receipt.isSuccess &&
    !receipt.isError &&
    receipt.data?.id === receiptId &&
    receipt.data.checkpoint?.id === checkpointId
      ? receiptId
      : undefined;
  const capture = api.recovery.captureCheckpoint.useMutation();
  const restore = api.recovery.restoreCheckpoint.useMutation();
  const readDenied = useSessionAccessDenied(
    list,
    ...(checkpointId ? [inspect] : []),
    ...(receiptId ? [receipt] : []),
  );
  useEffect(() => {
    if (!readDenied) return;
    queryClient.setQueryData<RecoveryLedger>(recoveryLedgerKey, (current) =>
      recordReadDenialInLedger(
        current,
        ledger.generation,
        checkpointId,
        receiptId,
      ),
    );
  }, [readDenied, checkpointId, receiptId, queryClient, ledger.generation]);
  const denied = readDenied || ledger.denied;
  useLayoutEffect(() => {
    if (!confirmedReceiptId || denied) return;
    // A URL is not evidence. Only the successful exact receipt/checkpoint read
    // latches completion, synchronously before selection/navigation can remount.
    queryClient.setQueryData<RecoveryLedger>(recoveryLedgerKey, (current) =>
      latchConfirmedReceiptInLedger(
        current,
        ledger.generation,
        checkpointId,
        confirmedReceiptId,
      ),
    );
  }, [confirmedReceiptId, checkpointId, denied, queryClient, ledger.generation]);
  const recordMutationDenial = (error: unknown) => {
    const code = recoveryErrorCode(error);
    if (code !== "FORBIDDEN" && code !== "UNAUTHORIZED") return;
    updateLedger((current) =>
      recordMutationDenialInLedger(current, checkpointId, receiptId),
    );
  };
  const retryAccess = async () => {
    if (accessCheck.current) return;
    accessCheck.current = true;
    setCheckingAccess(true);
    const current = queryClient.getQueryData<RecoveryLedger>(recoveryLedgerKey);
    const revision = current?.denialRevision;
    try {
      // Previously successful caches cannot release a mutation denial. Re-read
      // every visible private scope, including an accepted write's receipt.
      const results = await Promise.all([
        list.refetch(),
        ...(checkpointId ? [inspect.refetch()] : []),
        ...(receiptId ? [receipt.refetch()] : []),
        ...Object.entries(current?.deniedScopes ?? {}).flatMap(
          ([id, deniedReceipt]) => [
            ...(id && id !== checkpointId
              ? [
                  utils.recovery.inspectCheckpoint
                    .fetch({ checkpointId: id }, { staleTime: 0 })
                    .then(() => ({ isSuccess: true })),
                ]
              : []),
            ...(deniedReceipt && deniedReceipt !== receiptId
              ? [
                  utils.recovery.receipt
                    .fetch({ id: deniedReceipt }, { staleTime: 0 })
                    .then(() => ({ isSuccess: true })),
                ]
              : []),
          ],
        ),
      ]);
      if (results.every((result) => result.isSuccess))
        updateLedger((current) =>
          current.denialRevision === revision
            ? { ...current, denied: false, deniedScopes: {} }
            : current,
        );
    } catch {
      // Failed authority reads keep the private surface concealed.
    } finally {
      accessCheck.current = false;
      setCheckingAccess(false);
    }
  };
  const busy =
    capture.isPending ||
    restore.isPending ||
    Object.values(ledger.checkpoints).some((entry) => entry.pending);
  const feedback = {
    loadingTitle: t("loading"),
    errorTitle: t("loadFailed"),
    retryLabel: t("retry"),
  };
  const handleCaptureSubmit = () => {
    if (busy || captureAccepted || captureLock.current) return;
    captureLock.current = true;
    setCaptureFailed(false);
    void capture
      .mutateAsync({ adapter, sourceId: sourceId.trim() })
      .then(
        (saved) => {
          setCaptureAccepted(true);
          setCaptureToast(true);
          setCheckpointId(saved.checkpointId);
          setLookup(saved.checkpointId);
          void list.refetch();
        },
        (error) => {
          recordMutationDenial(error);
          setCaptureFailed(true);
        },
      )
      .finally(() => {
        captureLock.current = false;
      });
  };
  const handleApply = async (
    currentPlan: CheckpointPlan,
    input: RestoreIntent,
  ) => {
    const currentLedger =
      queryClient.getQueryData<RecoveryLedger>(recoveryLedgerKey);
    const prior = currentLedger?.checkpoints[input.checkpointId];
    // Recheck the synchronous cache, not a child's possibly stale render.
    // Generation checks also discard late completions after identity reset.
    if (
      currentLedger?.generation !== ledger.generation ||
      currentLedger.denied ||
      denied
    )
      throw new Error("Recovery authority must be rechecked.");
    if (confirmedReceiptId && input.checkpointId === checkpointId) {
      updateMemory(input.checkpointId, currentPlan, () => ({
        receiptId: confirmedReceiptId,
      }));
      return { receiptId: confirmedReceiptId };
    }
    if (prior?.receiptId) return { receiptId: prior.receiptId };
    if (prior?.approvalId || prior?.pending)
      throw new Error("This checkpoint already has a submitted intent.");
    if (
      prior?.uncertain &&
      JSON.stringify(prior.attempt) !== JSON.stringify(input)
    )
      throw new Error("The exact uncertain recovery intent must be retained.");
    const plan = prior?.reviewed ?? currentPlan;
    updateMemory(input.checkpointId, plan, (entry) => ({
      ...entry,
      attempt: input,
      pending: true,
      error: false,
    }));
    try {
      const result = await restore.mutateAsync(input);
      updateMemory(input.checkpointId, plan, (entry) =>
        entry.receiptId ? entry : { receiptId: result.receiptId },
      );
      invalidateOutcome(input.checkpointId, result.receiptId);
      return result;
    } catch (error) {
      recordMutationDenial(error);
      const approvalId = recoveryApprovalId(error);
      const code = recoveryErrorCode(error);
      updateMemory(input.checkpointId, plan, (entry) =>
        entry.receiptId || entry.approvalId
          ? entry
          : typeof approvalId === "string"
            ? { approvalId }
            : {
                ...entry,
                pending: false,
                error: true,
                uncertain: isUncertainRecoveryErrorCode(code),
              },
      );
      if (typeof approvalId === "string") invalidateOutcome(input.checkpointId);
      // Fetch new evidence after a stale preview without adopting it or
      // changing the reason/retry key. Adoption remains explicit below.
      if (code === "CONFLICT") invalidateOutcome(input.checkpointId);
      throw error;
    }
  };
  return (
    <section
      className="min-w-0 space-y-5 border-t border-slate-200 pt-8"
      aria-labelledby={`${formId}-title`}
    >
      <div>
        <h2 id={`${formId}-title`} className="page-title">
          {t("title")}
        </h2>
        <p className="muted mt-2 max-w-3xl">{t("intro")}</p>
      </div>
      {denied ? (
        <div className="space-y-3">
          <p role="alert">{t("denied")}</p>
          <Button
            disabled={busy || checkingAccess}
            onClick={() => void retryAccess()}
          >
            {t("retry")}
          </Button>
        </div>
      ) : (
        <>
          <CheckpointCaptureForm
            formId={formId}
            role={role}
            adapter={adapter}
            sourceId={sourceId}
            busy={busy}
            capturePending={capture.isPending}
            captureAccepted={captureAccepted}
            captureToast={captureToast}
            captureFailed={captureFailed}
            onAdapterChange={setAdapter}
            onSourceIdChange={setSourceId}
            onSubmitCapture={handleCaptureSubmit}
            onDismissCaptureToast={() => setCaptureToast(false)}
            onCaptureAgain={() => {
              setCaptureAccepted(false);
              setCaptureToast(false);
              setCaptureFailed(false);
            }}
          />
          <SavedCheckpointsSection
            feedback={feedback}
            data={list.data}
            isLoading={list.isLoading}
            isError={list.isError}
            isFetching={list.isFetching}
            busy={busy}
            hasPrevious={cursors.length > 0}
            onRetry={() => {
              void list.refetch();
            }}
            onSelect={(id) => {
              setCheckpointId(id);
              setLookup(id);
            }}
            onPrevious={() => setCursors((values) => values.slice(0, -1))}
            onNext={(nextCursor) =>
              setCursors((values) => [...values, nextCursor])
            }
          />
          <CheckpointLookupForm
            formId={formId}
            lookup={lookup}
            busy={busy}
            onLookupChange={setLookup}
            onSubmitLookup={(trimmed) => {
              if (trimmed === checkpointId) void inspect.refetch();
              else setCheckpointId(trimmed);
            }}
          />
          {checkpointId && (
            <QueryFeedback
              {...feedback}
              hasData={!!inspect.data}
              loading={inspect.isLoading}
              error={inspect.isError}
              retrying={inspect.isFetching}
              onRetry={() => {
                void inspect.refetch();
              }}
            />
          )}
        </>
      )}
      {selectedPlan && (
        <CheckpointReview
          key={checkpointId}
          incoming={selectedPlan}
          denied={denied}
          role={role}
          fetching={inspect.isFetching}
          failedRead={inspect.isError}
          pending={busy}
          confirmedReceiptId={confirmedReceiptId}
          memory={ledger.checkpoints[checkpointId]}
          onMemoryChange={(update) =>
            updateMemory(checkpointId, selectedPlan, update)
          }
          onApply={(input) => handleApply(selectedPlan, input)}
        />
      )}
      {!denied && receiptId && (
        <CheckpointReceiptPanel
          checkpointId={checkpointId}
          receiptId={receiptId}
          feedback={feedback}
          data={receipt.data}
          isLoading={receipt.isLoading}
          isError={receipt.isError}
          isFetching={receipt.isFetching}
          onRetry={() => {
            void receipt.refetch();
          }}
        />
      )}
    </section>
  );
}
