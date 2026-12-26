import {
  inTransaction,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import type { RecoveryGenericDeliveryGuard } from "~/server/recovery/delivery-effects";
import { isReminderSourceBusy } from "./reminder-source-locks";

export type ReminderAdmissionOutcome = {
  terminal?: boolean;
  deferred?: boolean;
};

export type BoundedReminderSavepoint =
  | "reminder_admission_scope"
  | "account_requirements_admission_scope"
  | "weekly_schedule_admission_scope";

/**
 * Shared identity guard for periodic reminder deliveries (`account_requirements`
 * and `weekly_schedule`). Reused across both admission and completion so
 * ownership checks cannot drift between the two lifecycle phases.
 */
export const baseReminderIdentityGuard: RecoveryGenericDeliveryGuard = {
  async lock(tx) {
    await tx.$executeRaw`LOCK TABLE "RetiredHistoryOwnership", "HistoryRowOwnership" IN SHARE MODE`;
  },
  async withheld(tx, row) {
    if (!row.userId) return true;
    const account = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
      },
    });
    if (
      !account ||
      account.mergedIntoId ||
      account.recoveryVoidedAt ||
      account.suspendedAt
    ) {
      return true;
    }
    const decision = await tx.historyRowOwnership.findUnique({
      where: { entity_recordId: { entity: "EmailDelivery", recordId: row.id } },
    });
    return Boolean(decision && decision.readerUserId !== row.userId);
  },
};

async function executeSavepoint(
  tx: TransactionDb,
  action: "SAVEPOINT" | "RELEASE" | "ROLLBACK",
  savepoint: BoundedReminderSavepoint,
): Promise<void> {
  if (savepoint === "reminder_admission_scope") {
    if (action === "SAVEPOINT") {
      await tx.$executeRaw`SAVEPOINT reminder_admission_scope`;
    } else if (action === "RELEASE") {
      await tx.$executeRaw`RELEASE SAVEPOINT reminder_admission_scope`;
    } else {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT reminder_admission_scope`;
    }
    return;
  }
  if (savepoint === "account_requirements_admission_scope") {
    if (action === "SAVEPOINT") {
      await tx.$executeRaw`SAVEPOINT account_requirements_admission_scope`;
    } else if (action === "RELEASE") {
      await tx.$executeRaw`RELEASE SAVEPOINT account_requirements_admission_scope`;
    } else {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT account_requirements_admission_scope`;
    }
    return;
  }
  if (action === "SAVEPOINT") {
    await tx.$executeRaw`SAVEPOINT weekly_schedule_admission_scope`;
  } else if (action === "RELEASE") {
    await tx.$executeRaw`RELEASE SAVEPOINT weekly_schedule_admission_scope`;
  } else {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT weekly_schedule_admission_scope`;
  }
}

/**
 * Run a reminder admission callback inside a PostgreSQL savepoint with a bounded
 * 250ms transaction-local `lock_timeout`. Restores the caller's `lock_timeout`
 * on normal completion. On lock contention (`isReminderSourceBusy`), rolls back
 * the savepoint and defers only this worker's unchanged lease by 30 seconds
 * without spending an SMTP attempt.
 */
export async function runBoundedReminderAdmission<T>(
  db: DomainDb,
  options: {
    id: string;
    leaseUntil: Date;
    priorAttemptId: string | null;
    savepoint: BoundedReminderSavepoint;
    outcome?: ReminderAdmissionOutcome;
  },
  run: (tx: TransactionDb) => Promise<T | null>,
): Promise<T | null> {
  const { id, leaseUntil, priorAttemptId, savepoint, outcome } = options;
  return inTransaction(db, async (tx) => {
    // DomainDb also accepts a caller-owned transaction. A failed NOWAIT statement
    // aborts its current subtransaction; rollback must precede lease recovery.
    // The savepoint also releases a partial source-lock prefix and restores the
    // caller's lock_timeout when a try-lock reports ordinary contention.
    await executeSavepoint(tx, "SAVEPOINT", savepoint);
    try {
      const [previous] = await tx.$queryRaw<Array<{ timeout: string }>>`
        SELECT current_setting('lock_timeout') AS timeout`;
      await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;
      const result = await run(tx);
      await tx.$queryRaw`SELECT set_config('lock_timeout', ${previous?.timeout ?? "0"}, true)`;
      await executeSavepoint(tx, "RELEASE", savepoint);
      return result;
    } catch (error) {
      await executeSavepoint(tx, "ROLLBACK", savepoint);
      await executeSavepoint(tx, "RELEASE", savepoint);
      if (!isReminderSourceBusy(error)) throw error;
      if (outcome) outcome.deferred = true;
      // A source writer won the fence. Release only this worker's unchanged lease;
      // the next poll revalidates current state without spending an SMTP attempt.
      await tx.emailDelivery.updateMany({
        where: {
          id,
          status: "PENDING",
          leaseUntil,
          attemptId: priorAttemptId,
          attemptStartedAt: null,
        },
        data: { leaseUntil: null, availableAt: new Date(Date.now() + 30_000) },
      });
      return null;
    }
  });
}
