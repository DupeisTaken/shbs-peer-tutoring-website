import type {
  CheckpointAdapterId,
  CheckpointPlan,
} from "~/server/recovery/checkpoint-contract";

export const adapters: CheckpointAdapterId[] = [
  "PARTICIPANT_TUTOR",
  "PARTICIPANT_TUTEE",
  "STUDENT_WORKFLOW",
  "STUDENT_QUARTER_WITHDRAWAL",
  "ATTENDANCE",
  "CARD",
  "PROGRAM_REFRESH",
];

export type Role = "ADMIN" | "HEAD" | "COORDINATOR";

export type RestoreIntent = {
  checkpointId: string;
  expectedFingerprint: string;
  clientKey: string;
  reason: string;
};

export type CheckpointReviewMemory = {
  reviewed?: CheckpointPlan;
  reason?: string;
  attempt?: RestoreIntent | null;
  pending?: boolean;
  uncertain?: boolean;
  error?: boolean;
  receiptId?: string;
  approvalId?: string;
};

export type RecoveryLedger = {
  generation: string;
  denied: boolean;
  denialRevision: number;
  deniedScopes: Record<string, string | null>;
  checkpoints: Record<string, CheckpointReviewMemory>;
};

export type RecoveryFeedbackLabels = {
  loadingTitle: string;
  errorTitle: string;
  retryLabel: string;
};

// This disabled, client-only query survives route/selection remounts. The
// identity-keyed TRPC provider owns and clears its QueryClient on actor, role or
// authority-generation changes. Never put this intent/reason in browser storage.
export const recoveryLedgerKey = [
  "checkpoint-recovery",
  "private-intent-ledger",
] as const;

export const createInitialRecoveryLedger = (): RecoveryLedger => ({
  generation: crypto.randomUUID(),
  denied: false,
  denialRevision: 0,
  deniedScopes: {},
  checkpoints: {},
});

export const newReviewMemory = (
  reviewed: CheckpointPlan,
): CheckpointReviewMemory => ({
  reviewed,
  reason: "",
  attempt: null,
  pending: false,
  uncertain: false,
  error: false,
});

export function recoveryErrorCode(error: unknown) {
  const data =
    error && typeof error === "object" && "data" in error ? error.data : null;
  return data && typeof data === "object" && "code" in data
    ? data.code
    : undefined;
}

export function recoveryApprovalId(error: unknown) {
  const data =
    error && typeof error === "object" && "data" in error ? error.data : null;
  return data && typeof data === "object" && "approvalId" in data
    ? data.approvalId
    : null;
}

const CERTAIN_RECOVERY_ERROR_CODES = [
  "BAD_REQUEST",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "CONFLICT",
  "PRECONDITION_FAILED",
];

export function isUncertainRecoveryErrorCode(code: unknown) {
  return !CERTAIN_RECOVERY_ERROR_CODES.includes(
    typeof code === "string" ? code : "",
  );
}

export function recordInspectedPlanInLedger(
  current: RecoveryLedger | undefined,
  generation: string,
  selectedPlan: CheckpointPlan,
): RecoveryLedger | undefined {
  if (current?.generation !== generation || current.denied) return current;
  const existing = current.checkpoints[selectedPlan.checkpointId];
  // Persist the first displayed review even before a reason is typed. A
  // fresh receipt replaces any stale preview/queue and retains only its ID.
  if (selectedPlan.receiptId) {
    if (existing?.receiptId === selectedPlan.receiptId) return current;
    return {
      ...current,
      checkpoints: {
        ...current.checkpoints,
        [selectedPlan.checkpointId]: { receiptId: selectedPlan.receiptId },
      },
    };
  }
  if (existing) return current;
  return {
    ...current,
    checkpoints: {
      ...current.checkpoints,
      [selectedPlan.checkpointId]: newReviewMemory(selectedPlan),
    },
  };
}

export function recordReadDenialInLedger(
  current: RecoveryLedger | undefined,
  generation: string,
  checkpointId: string,
  receiptId: string,
): RecoveryLedger | undefined {
  if (current?.generation !== generation) return current;
  if (
    current.denied &&
    Object.hasOwn(current.deniedScopes, checkpointId) &&
    current.deniedScopes[checkpointId] === (receiptId || null)
  )
    return current;
  return {
    ...current,
    denied: true,
    denialRevision: current.denialRevision + 1,
    deniedScopes: {
      ...current.deniedScopes,
      [checkpointId]: receiptId || null,
    },
  };
}

export function recordMutationDenialInLedger(
  current: RecoveryLedger,
  checkpointId: string,
  receiptId: string,
): RecoveryLedger {
  return {
    ...current,
    denied: true,
    denialRevision: current.denialRevision + 1,
    deniedScopes: {
      ...current.deniedScopes,
      [checkpointId]: receiptId || null,
    },
  };
}

export function latchConfirmedReceiptInLedger(
  current: RecoveryLedger | undefined,
  generation: string,
  checkpointId: string,
  confirmedReceiptId: string,
): RecoveryLedger | undefined {
  if (
    current?.generation !== generation ||
    current.denied ||
    current.checkpoints[checkpointId]?.receiptId === confirmedReceiptId
  )
    return current;
  return {
    ...current,
    checkpoints: {
      ...current.checkpoints,
      [checkpointId]: { receiptId: confirmedReceiptId },
    },
  };
}
