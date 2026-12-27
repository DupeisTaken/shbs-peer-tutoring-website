import { notificationOwnershipWhere } from "../history-row-ownership";
import type { EmailDelivery } from "../../../generated/prisma";
import type { DomainDb } from "../transactions";
import { validateEventReminder } from "./event-reminders";
import {
  canReceiveAnnouncementNotice,
  canReceiveTutorInterviewNotice,
  isAnnouncementEvent,
  isTutorInterviewEvent,
} from "./notification-policy";
import {
  lockEventReminderSource,
  type LockedReminderSourceContext,
} from "./reminder-source-locks";
import {
  runBoundedReminderAdmission,
  type ReminderAdmissionOutcome,
} from "./reminder-admission";
import {
  admitRecoveryGenericDelivery,
  finishRecoveryGenericDelivery,
  type RecoveryGenericDeliveryGuard,
} from "../recovery/delivery-effects";

const identityGuard: RecoveryGenericDeliveryGuard = {
  async lock(tx) {
    await tx.$executeRaw`LOCK TABLE "RetiredHistoryOwnership", "HistoryRowOwnership" IN SHARE MODE`;
  },
  async withheld(tx, row) {
    if (!row.userId) return true;
    const account = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        role: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
        tutorAccessRevoked: true,
        schoolDeparture: { select: { reason: true } },
        tutor: { select: { status: true } },
      },
    });
    const destination =
      "destination" in row && typeof row.destination === "string"
        ? row.destination
        : null;
    if (
      !account ||
      account.mergedIntoId ||
      account.recoveryVoidedAt ||
      account.suspendedAt ||
      (isTutorInterviewEvent(row.event) &&
        !canReceiveTutorInterviewNotice(account)) ||
      (isAnnouncementEvent(row.event) &&
        !canReceiveAnnouncementNotice(account, destination))
    )
      return true;
    const decision = await tx.historyRowOwnership.findUnique({
      where: { entity_recordId: { entity: "EmailDelivery", recordId: row.id } },
    });
    if (decision && decision.readerUserId !== row.userId) return true;
    if (!row.sourceNotificationId) return false; // Legacy provenance is not invented.
    return !(await tx.notification.count({
      where: {
        id: row.sourceNotificationId,
        recoveryWithdrawnAt: null,
        AND: [await notificationOwnershipWhere(tx, row.userId)],
      },
    }));
  },
};

/** One transaction and attempt: ownership tables, all exact causal roots, then
 * the delivery row. Independent notices receive the same identity check. */
export async function admitIdentityNotice(
  db: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  outcome?: ReminderAdmissionOutcome,
) {
  const admitted = await admitRecoveryGenericDelivery(
    db,
    id,
    leaseUntil,
    priorAttemptId,
    identityGuard,
    outcome,
  );
  return admitted && !admitted.independent ? admitted.attemptId : null;
}

/** Reminder source/recipient eligibility and the exact transport stamp share one
 * transaction. The early dispatcher check is only an inexpensive rejection.
 */
type ReminderSelection = Pick<
  EmailDelivery,
  | "userId"
  | "recipient"
  | "event"
  | "reminderKey"
  | "context"
  | "category"
  | "preferenceTopic"
  | "destination"
>;
function reminderSelection(row: ReminderSelection) {
  return JSON.stringify([
    row.userId,
    row.recipient,
    row.event,
    row.reminderKey,
    row.category,
    row.preferenceTopic,
    row.destination,
    row.context,
  ]);
}
export type { ReminderAdmissionOutcome };
export async function admitReminderNotice(
  db: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  expected?: ReminderSelection,
  outcome?: ReminderAdmissionOutcome,
) {
  return runBoundedReminderAdmission(
    db,
    {
      id,
      leaseUntil,
      priorAttemptId,
      savepoint: "reminder_admission_scope",
      outcome,
    },
    async (tx) => {
      let preparedSelection: string | undefined;
      let sourcePresent = false;
      const lockedContext: LockedReminderSourceContext = {};
      const admitted = await admitRecoveryGenericDelivery(
        tx,
        id,
        leaseUntil,
        priorAttemptId,
        {
          ...identityGuard,
          async withheld(client, row) {
            const isWithheld = await identityGuard.withheld(client, row);
            if (isWithheld && outcome) outcome.terminal = true;
            return isWithheld;
          },
          async prepare(client, deliveryId) {
            const row = await client.emailDelivery.findUnique({
              where: { id: deliveryId },
            });
            if (
              row?.status === "PENDING" &&
              !row.attemptStartedAt &&
              row.leaseUntil?.getTime() === leaseUntil.getTime() &&
              row.attemptId === priorAttemptId &&
              (!expected ||
                reminderSelection(row) === reminderSelection(expected))
            ) {
              preparedSelection = reminderSelection(row);
              sourcePresent = await lockEventReminderSource(
                client,
                row,
                lockedContext,
              );
            }
          },
          eligible: async (client, row) => {
            const ok =
              sourcePresent && preparedSelection === reminderSelection(row)
                ? lockedContext.cohort
                  ? await validateEventReminder(client, row, undefined, {
                      preloadedCohort: lockedContext.cohort,
                    })
                  : await validateEventReminder(client, row)
                : false;
            if (!ok && outcome) outcome.terminal = true;
            return ok;
          },
        },
        outcome,
      );
      return admitted && !admitted.independent ? admitted.attemptId : null;
    },
  );
}

/** Exact late acceptance can settle uncertainty after ownership changed; no
 * completion authorizes another send or copies content to the new reader. */
export async function finishIdentityNotice(
  db: DomainDb,
  id: string,
  attemptId: string,
  accepted: boolean,
) {
  return finishRecoveryGenericDelivery(
    db,
    id,
    attemptId,
    accepted,
    identityGuard,
  );
}
