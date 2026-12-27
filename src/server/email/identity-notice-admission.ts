import {
  effectiveNotificationPreference,
  isNotificationCategory,
  legacyNotificationTopic,
  notificationCategory,
  notificationLockFor,
} from "~/lib/notification-categories";
import { isSchoolCalendarNotification } from "~/lib/notification-events";
import { notificationOwnershipWhere } from "../history-row-ownership";
import type { EmailDelivery } from "../../../generated/prisma";
import { schoolCalendarEmailEligible } from "../school-calendar-notifications";
import type { DomainDb } from "../transactions";
import { validateEventReminder } from "./event-reminders";
import {
  canReceiveAnnouncementNotice,
  canReceiveTutorInterviewNotice,
  eligibleReviewRecipient,
  isAnnouncementEvent,
  isTutorInterviewEvent,
  notificationEmailDetail,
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

function createIdentityGuard(options?: {
  requireProgramSettings?: boolean;
}): RecoveryGenericDeliveryGuard {
  return {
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
        typeof row.destination === "string" ? row.destination : null;
      const essential = row.category === "security";
      if (
        !account ||
        account.mergedIntoId ||
        account.recoveryVoidedAt ||
        account.suspendedAt ||
        (row.category === "review" &&
          typeof account.role === "string" &&
          !eligibleReviewRecipient(account, row.event)) ||
        (isTutorInterviewEvent(row.event) &&
          !canReceiveTutorInterviewNotice(account)) ||
        (isAnnouncementEvent(row.event) &&
          !canReceiveAnnouncementNotice(account, destination)) ||
        (!essential &&
          !isAnnouncementEvent(row.event) &&
          typeof row.event === "string" &&
          notificationEmailDetail(row.event, row.context) &&
          destination?.startsWith("/admin") &&
          typeof account.role === "string" &&
          !["HEAD", "ADMIN", "COORDINATOR"].includes(account.role))
      )
        return true;
      const decision = await tx.historyRowOwnership.findUnique({
        where: {
          entity_recordId: { entity: "EmailDelivery", recordId: row.id },
        },
      });
      if (decision && decision.readerUserId !== row.userId) return true;
      if (row.sourceNotificationId) {
        const ownedNotification = await tx.notification.count({
          where: {
            id: row.sourceNotificationId,
            recoveryWithdrawnAt: null,
            AND: [await notificationOwnershipWhere(tx, row.userId)],
          },
        });
        if (!ownedNotification) return true;
      }
      // Re-verify live program settings, category preferences, verified recipient
      // ownership, and school-calendar eligibility inside the admission transaction
      // so changes committed after initial queue preflight cannot leak mail.
      if (typeof tx.programSettings?.findUnique === "function") {
        const settings = await tx.programSettings.findUnique({
          where: { id: "program" },
          select: {
            emailNotificationsEnabled: true,
            notificationLocks: true,
          },
        });
        if (settings !== null || options?.requireProgramSettings) {
          if (!essential && !settings?.emailNotificationsEnabled) return true;
          const deliveryAccount = await tx.user.findUnique({
            where: { id: row.userId },
            select: {
              email: true,
              emailSecondaryRecipients: true,
              emailReviewRequests: true,
              emailEventReminders: true,
              emailMessages: true,
              emailInfo: true,
              notificationPreferences: {
                select: {
                  category: true,
                  badgeEnabled: true,
                  emailEnabled: true,
                },
              },
              emails: {
                select: {
                  email: true,
                  verifiedAt: true,
                },
              },
            },
          });
          if (!deliveryAccount) return true;
          if (typeof deliveryAccount.emailInfo === "boolean") {
            const review = row.category === "review";
            const reminder = row.category === "reminder";
            const topic = isNotificationCategory(row.preferenceTopic)
              ? row.preferenceTopic
              : (legacyNotificationTopic(row.category ?? "") ??
                notificationCategory(row.event, undefined, destination));
            const preference = essential
              ? true
              : isNotificationCategory(row.preferenceTopic)
                ? effectiveNotificationPreference(
                    deliveryAccount,
                    topic,
                    deliveryAccount.notificationPreferences,
                    settings?.notificationLocks,
                  ).emailEnabled
                : notificationLockFor(settings?.notificationLocks, topic)
                    .emailLocked ||
                  (review
                    ? deliveryAccount.emailReviewRequests
                    : reminder
                      ? deliveryAccount.emailEventReminders
                      : row.category === "messages"
                        ? deliveryAccount.emailMessages
                        : deliveryAccount.emailInfo);
            if (!preference) return true;
          }
          if (Array.isArray(deliveryAccount.emails)) {
            const recipient =
              typeof row.recipient === "string" ? row.recipient : null;
            const owned =
              recipient !== null &&
              deliveryAccount.emails.some(
                (address) =>
                  address.email === recipient &&
                  address.verifiedAt !== null &&
                  (address.email === deliveryAccount.email ||
                    deliveryAccount.emailSecondaryRecipients),
              );
            if (!owned && !row.previousPrimary) return true;
          }
        }
      }
      if (
        typeof row.event === "string" &&
        isSchoolCalendarNotification(row.event) &&
        typeof tx.schoolCalendarDay?.findUnique === "function"
      ) {
        const calendarEligible = await schoolCalendarEmailEligible(
          tx,
          {
            event: row.event,
            context: row.context ?? null,
            userId: row.userId,
          },
          new Date(),
          { skipLock: true },
        );
        if (!calendarEligible) return true;
      }
      return false;
    },
  };
}

const identityGuard = createIdentityGuard();

type IdentityNoticeAdmissionOptions = {
  requireProgramSettings?: boolean;
  outcome?: ReminderAdmissionOutcome;
};

function isIdentityNoticeAdmissionOptions(
  value: ReminderAdmissionOutcome | IdentityNoticeAdmissionOptions | undefined,
): value is IdentityNoticeAdmissionOptions {
  return (
    value !== undefined &&
    ("requireProgramSettings" in value || "outcome" in value)
  );
}

/** One transaction and attempt: ownership tables, all exact causal roots, then
 * the delivery row. Independent notices receive the same identity check. */
export function admitIdentityNotice(
  db: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  outcome?: ReminderAdmissionOutcome,
  options?: { requireProgramSettings?: boolean },
): Promise<string | null>;
export function admitIdentityNotice(
  db: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  options: IdentityNoticeAdmissionOptions,
): Promise<string | null>;
export async function admitIdentityNotice(
  db: DomainDb,
  id: string,
  leaseUntil: Date,
  priorAttemptId: string | null,
  outcomeOrOptions?: ReminderAdmissionOutcome | IdentityNoticeAdmissionOptions,
  options?: { requireProgramSettings?: boolean },
): Promise<string | null> {
  const outcome: ReminderAdmissionOutcome | undefined =
    isIdentityNoticeAdmissionOptions(outcomeOrOptions)
      ? outcomeOrOptions.outcome
      : outcomeOrOptions;
  const requireProgramSettings = Boolean(
    options?.requireProgramSettings ??
      (isIdentityNoticeAdmissionOptions(outcomeOrOptions)
        ? outcomeOrOptions.requireProgramSettings
        : false),
  );
  const guard = requireProgramSettings
    ? createIdentityGuard({ requireProgramSettings: true })
    : identityGuard;
  const admitted = await admitRecoveryGenericDelivery(
    db,
    id,
    leaseUntil,
    priorAttemptId,
    guard,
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
